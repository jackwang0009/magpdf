//! 编组、对象的名字和锁定（《接口协议》6.5 `edit.group`、`edit.ungroup`、`edit.regroup`、`edit.setMeta`，
//! 《文件私有数据格式规范》第 4.2、5 节）。
//!
//! 都记在对象身上的标记内容里，跟着文件走：
//! - 组里每个对象外面套一层 `/MagGroup << /ID /Name /Lock >>`，最外层的组写在最外面。同一页上 `/ID` 一样的就是
//!   同一组，不管是不是同一段标记内容（PDFium 改过、换过的对象会自己成一段）；同一组几份属性不一样时，以最上面那个
//!   对象身上的为准。没有 `/ID` 的 `/MagGroup` 不当编组。
//! - 对象自己的名字、锁定、不打印是最里面一层 `/MagPDF << /Name /Lock /NoPrint >>`。不打印的对象在写出的文件里
//!   另外包着 `/OC /MagPDFNoPrint BDC … EMC`（[`noprint`]），读进来以后这一层也认作不打印，恢复打印时一起去掉。
//!
//! 改法：页面上的对象不原地改标记——解析时同一段 `BDC … EMC` 里的几个对象共用一份标记清单，从一个上面加、摘，
//! 别的也跟着变（带标签 PDF 的 `/P MCID`、按页面资源名字写的 `/OC` 常常是几个对象一段）。要改的对象从同一页的
//! 另一份解析里取一个同样的，把它身上的清单换成想要的一串：原来的层还是接页面上那一项（生成内容流时按项是不是
//! 同一个决定要不要分段，接原来的项，和旁边照旧是一段），新的、改过的层是临时对象上新建的项。然后用
//! [`Atom::Replace`] 换上去，原对象整个留给撤销，撤销就和改之前一模一样。
//!
//! 改完按内容流重新解析核对：对象的先后、种类、样子、剪切都没变，每个对象身上的标记正是要的那些（没改的对象原样），
//! 页面文字和画面不变。对不上就撤回。
//!
//! 锁定：用户锁（自己锁着，或在锁着的组里）在各个修改命令的开头查（[`Session::ensure_not_locked`]）；套打底图照旧
//! 在 [`Session::apply`] 里查。撤销、重做不查。

use std::cmp::Reverse;
use std::collections::btree_map::Entry;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::hash::{BuildHasher, RandomState};

use magpdf_content::map::PageMap;
use magpdf_content::map::ops::{OpDiff, compare_pages};
use magpdf_content::pdf::noprint;
use magpdf_content::pdf::overlay::ROLE as BACKDROP_ROLE;
use magpdf_ipc::messages::{GroupInfo, OBJECT_NAME_MAX_CHARS};
use pdfium_sys::{Bitmap, ContentMark, DetachedObject, Document, MarkValue, Page, PageObject};

use super::layers::MarkLayer;
use super::set_clip::Look;
use super::shape::SHAPE_MARK;
use super::text_clips::ClipLayout;
use super::{
    Atom, Change, ChangeLog, EditError, KEPT_PAGES, ObjectId, Result, Session, ZOrder, page_shape,
    same_shapes,
};
use crate::compare::{Thresholds, compare};
use crate::{component, image_component, ocr_layer};

/// 编组的标记名。
pub(super) const GROUP_MARK: &str = "MagGroup";
/// 对象自己的名字、锁定记在这一层（和 OCR 文字层、套打底图同一个名字）。
const OWN_MARK: &str = ocr_layer::MARK;
/// 认得的标记名，[`Meta::read`] 按下标分。
const NAMES: [&str; 5] = [
    GROUP_MARK,
    OWN_MARK,
    component::MARK,
    image_component::MARK,
    SHAPE_MARK,
];
/// [`Meta::read`] 认的标记名：上面那几个，再加可选内容的 `/OC`。
const READ_NAMES: [&str; 6] = [
    GROUP_MARK,
    OWN_MARK,
    component::MARK,
    image_component::MARK,
    SHAPE_MARK,
    "OC",
];
/// 改完核对不过时给用户看的说明。
const UNKEPT: &str = "改完对不上原来的样子，外观会变，没有改";
/// 私有标记里记不打印的键（同 [`noprint::KEY`]）。
const NO_PRINT: &std::ffi::CStr = c"NoPrint";

fn argument(message: impl Into<String>) -> EditError {
    EditError::Argument(message.into())
}

fn broken() -> EditError {
    EditError::Pdfium(pdfium_sys::Error::PageObject)
}

// ---- 读 ----

/// 对象身上的一层编组。
#[derive(Debug, Clone)]
pub(super) struct GroupLayer {
    /// 从外到内第几层标记。
    at: u32,
    pub(super) id: String,
    name: Option<String>,
    locked: bool,
}

/// 一个对象身上本软件记的东西。
#[derive(Debug, Clone, Default)]
pub(super) struct Meta {
    /// 编组，从最外层到最里层。
    pub(super) groups: Vec<GroupLayer>,
    /// 自己的名字（`/MagPDF`，几层都写了的以里面的为准）。
    pub(super) name: Option<String>,
    /// 自己锁着。
    pub(super) locked: bool,
    /// 不打印：`/MagPDF` 记着 `/NoPrint`，或者在本软件的不打印图层里。
    pub(super) no_print: bool,
    /// 第一层 `/MagPDF` 的 `/Role`（OCR 文字层、套打底图）。
    role: Option<Vec<u8>>,
    /// 带着组件、图片组件、画的图形的标记。
    pub(super) component: bool,
    pub(super) image: bool,
    pub(super) drawn: bool,
    /// 身上最里面一层 `/OC`（见 [`super::layers`]）。
    pub(super) layer: Option<MarkLayer>,
}

impl Meta {
    pub(super) fn read(object: &PageObject<'_>) -> Self {
        let mut meta = Self::default();
        let mut own_seen = false;
        for at in 0..object.mark_count() {
            let Some(mark) = object.mark_at(at) else {
                continue;
            };
            match mark.name_among(&READ_NAMES) {
                Some(0) => {
                    let Some(id) = mark.string(c"ID").filter(|id| !id.is_empty()) else {
                        continue;
                    };
                    meta.groups.push(GroupLayer {
                        at,
                        id: decode_text(&id),
                        name: read_name(mark),
                        locked: read_flag(mark, c"Lock"),
                    });
                }
                Some(1) => {
                    if !own_seen {
                        meta.role = mark.string(c"Role");
                        own_seen = true;
                    }
                    if let Some(name) = read_name(mark) {
                        meta.name = Some(name);
                    }
                    meta.locked |= read_flag(mark, c"Lock");
                    meta.no_print |= read_flag(mark, NO_PRINT);
                }
                Some(2) => meta.component = true,
                Some(3) => meta.image = true,
                Some(4) => meta.drawn = true,
                Some(5) if is_print_layer(mark) => meta.no_print = true,
                Some(5) => meta.layer = MarkLayer::read(mark).or(meta.layer.take()),
                _ => {}
            }
        }
        meta
    }

    /// 识别文字层（和 [`ocr_layer::is_ocr_layer`] 一样的判法）。
    pub(super) fn is_ocr_text(&self) -> bool {
        self.role.as_deref() == Some(ocr_layer::ROLE.as_bytes())
    }

    /// 套打底图（和 [`crate::overlay::is_backdrop`] 一样的判法）。
    pub(super) fn is_backdrop(&self) -> bool {
        self.role.as_deref() == Some(BACKDROP_ROLE.as_bytes())
    }
}

fn read_name(mark: ContentMark<'_>) -> Option<String> {
    mark.string(c"Name")
        .map(|bytes| decode_text(&bytes))
        .filter(|name| !name.is_empty())
}

/// `/Lock`、`/NoPrint` 写字符串 `(1)`；别的软件按整数 1 写的也认。
fn read_flag(mark: ContentMark<'_>, key: &std::ffi::CStr) -> bool {
    match mark.string(key) {
        Some(value) => value == b"1",
        None => mark.number(key).is_some_and(|value| value != 0.0),
    }
}

/// 身上有没有别的软件的图层标记（本软件的不打印图层不算）。
pub(super) fn has_foreign_layer(object: &PageObject<'_>) -> bool {
    object
        .marks()
        .any(|mark| mark.name_among(&["OC"]).is_some() && !is_print_layer(mark))
}

/// 这层标记是不是本软件的不打印图层（写文件时套上的）。
fn is_print_layer(mark: ContentMark<'_>) -> bool {
    mark.name_among(&["OC"]).is_some() && mark.value(noprint::GROUP).is_some()
}

/// 标记里的文本串：带 `FE FF` 的按 UTF-16BE，别的按 UTF-8（本软件只写 ASCII 和 UTF-16BE）。
fn decode_text(bytes: &[u8]) -> String {
    if let Some(wide) = bytes.strip_prefix(&[0xFE, 0xFF]) {
        let units: Vec<u16> = wide
            .as_chunks::<2>()
            .0
            .iter()
            .map(|&pair| u16::from_be_bytes(pair))
            .collect();
        return String::from_utf16_lossy(&units);
    }
    let plain = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes);
    String::from_utf8_lossy(plain).into_owned()
}

/// 一页上每个对象身上记的东西，下标是层级。
pub(super) fn page_metas(page: &Page<'_>) -> Vec<Meta> {
    (0..page.object_count())
        .map(|z| {
            page.object(z)
                .map(|object| Meta::read(&object))
                .unwrap_or_default()
        })
        .collect()
}

/// 一页上各个组的名字、锁定：按 `/ID` 认组，同一组几份不一样时以最上面那个对象身上的为准。
#[derive(Debug, Default)]
pub(super) struct Groups<'a>(HashMap<&'a str, &'a GroupLayer>);

impl<'a> Groups<'a> {
    /// `metas` 从下到上：后面的盖掉前面的。
    pub(super) fn of(metas: &'a [Meta]) -> Self {
        Self(
            metas
                .iter()
                .flat_map(|meta| &meta.groups)
                .map(|layer| (layer.id.as_str(), layer))
                .collect(),
        )
    }

    /// 这一层所在的组现在的属性。
    fn top<'b>(&'b self, layer: &'b GroupLayer) -> &'b GroupLayer {
        self.0.get(layer.id.as_str()).copied().unwrap_or(layer)
    }

    /// 这个对象锁着：自己锁着，或在锁着的组里。
    pub(super) fn locks(&self, meta: &Meta) -> bool {
        meta.locked || meta.groups.iter().any(|layer| self.top(layer).locked)
    }

    /// 摘要里的编组，从最外层到最里层。
    pub(super) fn info(&self, meta: &Meta) -> Vec<GroupInfo> {
        let mut info: Vec<GroupInfo> = Vec::with_capacity(meta.groups.len());
        for layer in &meta.groups {
            if info.iter().any(|group| group.id == layer.id) {
                continue;
            }
            let top = self.top(layer);
            info.push(GroupInfo {
                id: layer.id.clone(),
                name: top.name.clone(),
                locked: top.locked.then_some(true),
            });
        }
        info
    }
}

// ---- 写 ----

/// 要写进标记的一个值。
#[derive(Debug, Clone, PartialEq)]
enum Param {
    /// 字面量串 `(…)`，只放 ASCII。
    Text(String),
    /// 十六进制串 `<…>`。
    Bytes(Vec<u8>),
    Number(f32),
}

/// 原来是字符串的值照抄：都是可打印的 ASCII 时写字面量串（本软件写的都这样），别的写十六进制串。
fn bytes_param(bytes: Vec<u8>) -> Param {
    match String::from_utf8(bytes) {
        Ok(text) if text.bytes().all(|byte| (0x20..0x7f).contains(&byte)) => Param::Text(text),
        Ok(text) => Param::Bytes(text.into_bytes()),
        Err(error) => Param::Bytes(error.into_bytes()),
    }
}

/// 名字：纯 ASCII 写字面量串，别的写带 `FE FF` 的 UTF-16BE。
fn name_param(name: &str) -> Param {
    if name.is_ascii() {
        return Param::Text(name.to_owned());
    }
    let mut bytes = vec![0xFE, 0xFF];
    bytes.extend(name.encode_utf16().flat_map(u16::to_be_bytes));
    Param::Bytes(bytes)
}

/// 名字、锁定、不打印三个键。锁定、不打印写 `(1)`。
fn own_params(name: Option<&str>, locked: bool, no_print: bool) -> Vec<(String, Param)> {
    let mut params = Vec::new();
    if let Some(name) = name {
        params.push(("Name".to_owned(), name_param(name)));
    }
    if locked {
        params.push(("Lock".to_owned(), Param::Text("1".to_owned())));
    }
    if no_print {
        params.push((noprint::KEY.to_owned(), Param::Text("1".to_owned())));
    }
    params
}

/// 对象自己那一层记的几样。
const OWN_KEYS: [&str; 3] = ["Name", "Lock", noprint::KEY];

/// 这一项里名字、锁定、不打印以外的键，照抄到新的一项上。
fn other_params(mark: ContentMark<'_>) -> Result<Vec<(String, Param)>> {
    let mut params = Vec::new();
    for key in mark.keys() {
        if OWN_KEYS.contains(&key.as_str()) {
            continue;
        }
        let value = match mark.value(&key) {
            Some(MarkValue::Bytes(bytes)) => bytes_param(bytes),
            Some(MarkValue::Number(number)) => Param::Number(number),
            _ => {
                return Err(argument(
                    "对象身上的标记里有认不出的内容，改名字、锁定会弄丢它，没有改",
                ));
            }
        };
        params.push((key, value));
    }
    Ok(params)
}

/// 新建、改过的标记先记在一个不进页面的对象上，再接到要改的对象上。几个对象接同一项，生成内容流时挨着的写成一段。
struct Spares {
    holder: DetachedObject,
    /// 建好的几项的名字和参数，下标是在 `holder` 身上第几层。
    made: Vec<(String, Vec<(String, Param)>)>,
}

impl Spares {
    fn new() -> pdfium_sys::Result<Self> {
        let path = PageObject::new_path(0.0, 0.0).ok_or(pdfium_sys::Error::PageObject)?;
        Ok(Self {
            holder: DetachedObject::adopt(path),
            made: Vec::new(),
        })
    }

    /// 要这样一项：建过一样的就用那一项。返回它是第几层。
    fn item(
        &mut self,
        doc: &Document<'_>,
        name: &str,
        params: Vec<(String, Param)>,
    ) -> pdfium_sys::Result<u32> {
        let same = |(made, list): &(String, Vec<(String, Param)>)| made == name && *list == params;
        let count = |at: usize| u32::try_from(at).map_err(|_| pdfium_sys::Error::PageObject);
        if let Some(at) = self.made.iter().position(same) {
            return count(at);
        }
        let at = count(self.made.len())?;
        let holder = self.holder.as_object();
        let mark = holder.push_mark(name)?;
        for (key, value) in &params {
            match value {
                Param::Text(text) => holder.set_mark_text(doc, mark, key, text)?,
                Param::Bytes(bytes) => holder.set_mark_bytes(doc, mark, key, bytes)?,
                Param::Number(number) => holder.set_mark_number(doc, mark, key, *number)?,
            }
        }
        self.made.push((name.to_owned(), params));
        Ok(at)
    }
}

/// 换上去的清单里的一层。
#[derive(Debug, Clone, Copy)]
enum Item {
    /// 页面上这个对象原来的第几层。
    Keep(u32),
    /// [`Spares`] 里的第几项。
    Spare(u32),
    /// 页面上第 `z` 个对象身上的第 `at` 层：挪进它那一组时接组里现有的那一项，挨着的照旧写成一段。
    Shared { z: usize, at: u32 },
}

/// 一个要换清单的对象。
struct Relabel {
    id: ObjectId,
    z: usize,
    items: Vec<Item>,
}

/// `edit.regroup` 里归属要变的一个对象。
struct Moved {
    z: usize,
    /// 身上要去掉的组（`from` 和它外面的各层）。
    dropped: Vec<String>,
    /// 换上的 `into` 外面各层和 `into`，从外到内。
    into: Vec<Item>,
}

/// 身上的层原样留着。
fn keep_all(object: &PageObject<'_>) -> Vec<Item> {
    (0..object.mark_count()).map(Item::Keep).collect()
}

/// 新组套在身上已有的组和本软件别的标记外面：插在它们最外面那一层前头。别人的标记（`/OC`、`/P`……）留在外面。
fn outer_position(object: &PageObject<'_>, meta: &Meta) -> usize {
    let ours = (0..object.mark_count()).find(|&at| {
        object
            .mark_at(at)
            .and_then(|mark| mark.name_among(&NAMES[1..]))
            .is_some()
    });
    let grouped = meta.groups.first().map(|layer| layer.at);
    let at = [ours, grouped]
        .into_iter()
        .flatten()
        .min()
        .unwrap_or_else(|| object.mark_count());
    at as usize
}

/// 对象自己的名字、锁定、不打印换成 `name`、`locked`、`no_print` 之后的清单。记着这几样的 `/MagPDF`（最里面那
/// 一层）换成照样带着别的键的新一项，什么都没有、也没有别的键时整层去掉；没有这样的层时在最里面加一层。恢复打印
/// 时不打印图层的标记一起去掉（要打印的对象不能还留在里面）。
fn own_layers(
    doc: &Document<'_>,
    object: &PageObject<'_>,
    name: Option<&str>,
    locked: bool,
    no_print: bool,
    spares: &mut Spares,
) -> Result<Vec<Item>> {
    let marks: Vec<ContentMark<'_>> = object.marks().collect();
    let carrying: Vec<usize> = (0..marks.len())
        .filter(|&at| {
            let mark = marks[at];
            mark.name_among(&[OWN_MARK]).is_some()
                && OWN_KEYS.iter().any(|key| mark.value(key).is_some())
        })
        .collect();
    let home = carrying.last().copied();
    let mut items = Vec::with_capacity(marks.len() + 1);
    for (at, &mark) in marks.iter().enumerate() {
        if !no_print && is_print_layer(mark) {
            continue;
        }
        if !carrying.contains(&at) {
            items.push(Item::Keep(u32::try_from(at).map_err(|_| broken())?));
            continue;
        }
        let mut params = other_params(mark)?;
        if Some(at) == home {
            params.extend(own_params(name, locked, no_print));
        }
        if !params.is_empty() {
            items.push(Item::Spare(spares.item(doc, OWN_MARK, params)?));
        }
    }
    if home.is_none() {
        let params = own_params(name, locked, no_print);
        if !params.is_empty() {
            items.push(Item::Spare(spares.item(doc, OWN_MARK, params)?));
        }
    }
    Ok(items)
}

// ---- 换对象的命令带着标记走 ----

/// 把 `object` 身上的清单换成 `items`。里面可能有它自己身上的项，摘之前先都接到一个临时对象上留住。身上的清单和
/// 别的对象共用时，它们一起换。
fn set_layers(object: &PageObject<'_>, items: &[ContentMark<'_>]) -> pdfium_sys::Result<()> {
    let holder = PageObject::new_path(0.0, 0.0).ok_or(pdfium_sys::Error::PageObject)?;
    let holder = DetachedObject::adopt(holder);
    let keep = holder.as_object();
    for &mark in items {
        keep.push_existing_mark(mark)?;
    }
    object.clear_marks()?;
    for &mark in items {
        object.push_existing_mark(mark)?;
    }
    Ok(())
}

/// 换上去的对象 `made` 带上原来的对象 `from` 身上的各层标记内容（编组、名字和锁定、`/OC`、`/P`……），接的是 `from`
/// 上的同一项，和旁边照旧写成一段。名字在 `renewed` 里的层是新对象自己写的（组件、图片标记），用 `made` 上的、
/// 放在原来同名那一层的位置；原来没有的放在 `/MagPDF` 外面。
pub(super) fn carry_marks(
    from: &PageObject<'_>,
    made: &PageObject<'_>,
    renewed: &[&str],
) -> pdfium_sys::Result<()> {
    let new: Vec<ContentMark<'_>> = made
        .marks()
        .filter(|mark| mark.name_among(renewed).is_some())
        .collect();
    let mut used = vec![false; new.len()];
    let mut items = Vec::new();
    for mark in from.marks() {
        let Some(which) = mark.name_among(renewed) else {
            items.push(mark);
            continue;
        };
        let same =
            (0..new.len()).find(|&at| !used[at] && new[at].name_among(renewed) == Some(which));
        if let Some(at) = same {
            used[at] = true;
            items.push(new[at]);
        }
    }
    // 原来没有的几层插在 `/MagPDF` 外面
    let at = items
        .iter()
        .position(|mark| mark.name_among(&[OWN_MARK]).is_some())
        .unwrap_or(items.len());
    let added: Vec<ContentMark<'_>> = new
        .iter()
        .zip(&used)
        .filter(|(_, used)| !**used)
        .map(|(&mark, _)| mark)
        .collect();
    items.splice(at..at, added);
    set_layers(made, &items)
}

/// 拆开内容组：原来 Form 身上的编组套到子对象身上，放在它自己那些标记的外面。子对象之间共用清单时，已经套过的
/// 不再套。
pub(super) fn wrap_in_groups(
    form: &PageObject<'_>,
    child: &PageObject<'_>,
) -> pdfium_sys::Result<()> {
    let groups: Vec<ContentMark<'_>> = form
        .marks()
        .filter(|mark| mark.name_among(&[GROUP_MARK]).is_some() && mark.string(c"ID").is_some())
        .collect();
    if groups.is_empty() {
        return Ok(());
    }
    let own: Vec<ContentMark<'_>> = child.marks().collect();
    if own.len() >= groups.len() && own.iter().zip(&groups).all(|(a, b)| a.id() == b.id()) {
        return Ok(());
    }
    let items: Vec<ContentMark<'_>> = groups.iter().chain(&own).copied().collect();
    set_layers(child, &items)
}

/// 复制的这些对象（层级）把哪几个组在这一页上的对象都带上了。
pub(super) fn complete_groups(metas: &[Meta], chosen: &BTreeSet<usize>) -> BTreeSet<String> {
    let mut complete: BTreeSet<String> = chosen
        .iter()
        .filter_map(|&z| metas.get(z))
        .flat_map(|meta| meta.groups.iter().map(|layer| layer.id.clone()))
        .collect();
    for (z, meta) in metas.iter().enumerate() {
        if !chosen.contains(&z) {
            for layer in &meta.groups {
                complete.remove(&layer.id);
            }
        }
    }
    complete
}

/// 粘出来的对象身上的编组、名字和锁定：名字带上，锁不带；整组复制的（`complete`）换成新的 `/ID`（套组照套），
/// 只复制了一部分的组去掉。`objects` 是从剪贴板取出来、还没插进页面的对象，`target` 是要粘到的那一页。
pub(super) fn paste_marks(
    doc: &Document<'_>,
    objects: &[DetachedObject],
    complete: &BTreeSet<String>,
    target: &[Meta],
) -> pdfium_sys::Result<()> {
    let mut renamed: HashMap<String, String> = HashMap::new();
    // 几个对象可能共用一项：改一次就够；要摘的记下来，每个对象都摘
    let mut seen = HashSet::new();
    let mut removed = HashSet::new();
    for object in objects {
        let object = object.as_object();
        for mark in object.marks() {
            if !seen.insert(mark.id()) {
                continue;
            }
            match mark.name_among(&[GROUP_MARK, OWN_MARK]) {
                Some(0) => {
                    let old = mark.string(c"ID").map(|id| decode_text(&id));
                    let Some(old) = old.filter(|old| complete.contains(old)) else {
                        removed.insert(mark.id());
                        continue;
                    };
                    let new = match renamed.get(&old) {
                        Some(new) => new.clone(),
                        None => {
                            let new = loop {
                                let new = new_group_id(target);
                                if !renamed.values().any(|used| *used == new) {
                                    break new;
                                }
                            };
                            renamed.insert(old, new.clone());
                            new
                        }
                    };
                    object.set_mark_text(doc, mark, "ID", &new)?;
                    object.remove_mark_key(mark, "Lock")?;
                }
                Some(1) => {
                    object.remove_mark_key(mark, "Lock")?;
                    if mark.keys().is_empty() {
                        removed.insert(mark.id());
                    }
                }
                _ => {}
            }
        }
    }
    for object in objects {
        let object = object.as_object();
        loop {
            let Some(mark) = object.marks().find(|mark| removed.contains(&mark.id())) else {
                break;
            };
            object.remove_mark_item(mark)?;
        }
    }
    Ok(())
}

/// 一个对象身上编组、名字和锁定的几层的内容，给另一份文档里新生成的对象照着抄（批量生成）。
#[derive(Debug, Clone, Default)]
pub(crate) struct LayerCopy {
    /// `/MagGroup`，从外到内。
    groups: Vec<Vec<(String, Param)>>,
    /// 带名字、锁定、不打印的 `/MagPDF`。
    own: Vec<Vec<(String, Param)>>,
}

impl LayerCopy {
    pub(crate) fn of(object: &PageObject<'_>) -> Self {
        let mut copy = Self::default();
        for mark in object.marks() {
            let params = || {
                mark.keys()
                    .into_iter()
                    .filter_map(|key| {
                        let value = match mark.value(&key)? {
                            MarkValue::Bytes(bytes) => bytes_param(bytes),
                            MarkValue::Number(number) => Param::Number(number),
                            MarkValue::Other(_) => return None,
                        };
                        Some((key, value))
                    })
                    .collect()
            };
            match mark.name_among(&[GROUP_MARK, OWN_MARK]) {
                Some(0) if mark.string(c"ID").is_some() => copy.groups.push(params()),
                Some(1) if OWN_KEYS.iter().any(|key| mark.value(key).is_some()) => {
                    copy.own.push(params());
                }
                _ => {}
            }
        }
        copy
    }

    /// 套到 `made` 身上：编组在它已有的标记外面，名字、锁定、不打印在最里面。
    pub(crate) fn apply(
        &self,
        doc: &Document<'_>,
        made: &PageObject<'_>,
    ) -> pdfium_sys::Result<()> {
        if self.groups.is_empty() && self.own.is_empty() {
            return Ok(());
        }
        let mut spares = Spares::new()?;
        let mut outer = Vec::with_capacity(self.groups.len());
        for params in &self.groups {
            outer.push(spares.item(doc, GROUP_MARK, params.clone())?);
        }
        let mut inner = Vec::with_capacity(self.own.len());
        for params in &self.own {
            inner.push(spares.item(doc, OWN_MARK, params.clone())?);
        }
        let holder = spares.holder.as_object();
        let mut items = Vec::new();
        for at in outer {
            items.push(holder.mark_at(at).ok_or(pdfium_sys::Error::PageObject)?);
        }
        items.extend(made.marks());
        for at in inner {
            items.push(holder.mark_at(at).ok_or(pdfium_sys::Error::PageObject)?);
        }
        set_layers(made, &items)
    }
}

/// 8 位小写十六进制，和这一页上已有的组都不一样。
pub(super) fn new_group_id(metas: &[Meta]) -> String {
    let random = RandomState::new();
    let mut salt = 0_u64;
    loop {
        // 只要低 32 位
        let id = format!("{:08x}", random.hash_one(salt) & 0xffff_ffff);
        if metas
            .iter()
            .all(|meta| meta.groups.iter().all(|layer| layer.id != id))
        {
            return id;
        }
        salt += 1;
    }
}

/// `name`、`locked`、`no_print` 至少给一个。名称去掉控制字符和首尾空白，空的是去掉名字（`Some(None)`）。
fn checked_meta(
    name: Option<&str>,
    locked: Option<bool>,
    no_print: Option<bool>,
) -> Result<Option<Option<String>>> {
    if name.is_none() && locked.is_none() && no_print.is_none() {
        return Err(argument("名称、锁定至少给一样"));
    }
    name.map(|name| {
        let cleaned: String = name.chars().filter(|c| !c.is_control()).collect();
        let cleaned = cleaned.trim();
        if cleaned.chars().count() > OBJECT_NAME_MAX_CHARS as usize {
            return Err(argument(format!("名称最长 {OBJECT_NAME_MAX_CHARS} 个字")));
        }
        Ok((!cleaned.is_empty()).then(|| cleaned.to_owned()))
    })
    .transpose()
}

/// 对象所在的组，从最外层到最里层；同一个 `/ID` 套着几层的只算一次。
fn chain(meta: &Meta) -> Vec<&str> {
    let mut chain: Vec<&str> = Vec::with_capacity(meta.groups.len());
    for layer in &meta.groups {
        if !chain.contains(&layer.id.as_str()) {
            chain.push(&layer.id);
        }
    }
    chain
}

/// 身上的清单里把 `from` 和它外面的各层去掉（`dropped` 是这些组的标识），在原来最外面那一层的位置换上 `into`。
fn moved_layers(
    object: &PageObject<'_>,
    meta: &Meta,
    dropped: &[String],
    into: &[Item],
) -> Vec<Item> {
    let outer = outer_position(object, meta);
    let gone: Vec<u32> = meta
        .groups
        .iter()
        .filter(|layer| dropped.contains(&layer.id))
        .map(|layer| layer.at)
        .collect();
    let kept: Vec<u32> = (0..object.mark_count())
        .filter(|at| !gone.contains(at))
        .collect();
    let split = kept.partition_point(|&at| (at as usize) < outer);
    let mut items: Vec<Item> = kept.into_iter().map(Item::Keep).collect();
    items.splice(split..split, into.iter().copied());
    items
}

/// 去掉重复的编号，先后照旧。
fn distinct(ids: &[ObjectId]) -> Vec<ObjectId> {
    let mut seen = BTreeSet::new();
    ids.iter().copied().filter(|id| seen.insert(*id)).collect()
}

/// `edit.regroup` 的各项检查，过了给出归属要变的对象。
fn plan_regroup(
    metas: &[Meta],
    chosen: &BTreeSet<usize>,
    from: Option<&str>,
    into: Option<&str>,
) -> Result<Vec<Moved>> {
    let at = |z: usize| metas.get(z).ok_or_else(broken);
    for &z in chosen {
        let meta = at(z)?;
        if meta.is_backdrop() {
            return Err(EditError::Locked);
        }
        if meta.is_ocr_text() {
            return Err(argument("识别出来的文字层不能编组"));
        }
    }
    // 各个对象要去掉的几层（到 `from` 为止），和跟着它走的里面的小组
    let mut dropped = Vec::with_capacity(chosen.len());
    let mut moving: BTreeSet<&str> = BTreeSet::new();
    for &z in chosen {
        let groups = chain(at(z)?);
        let depth = match from {
            Some(from) => match groups.iter().position(|&id| id == from) {
                Some(depth) => depth + 1,
                None => return Err(argument("这些对象不在这一组里")),
            },
            None => 0,
        };
        moving.extend(&groups[depth..]);
        dropped.push((z, groups[..depth].to_vec()));
    }
    let left_out = metas
        .iter()
        .enumerate()
        .any(|(z, meta)| !chosen.contains(&z) && chain(meta).iter().any(|id| moving.contains(id)));
    if left_out {
        return Err(argument("编组里的对象要一起选上"));
    }
    // `into` 和它外面各层，取组里最上面那个对象身上的
    let path: Vec<&str> = match into {
        Some(into) => {
            let Some(top) = metas
                .iter()
                .rev()
                .map(chain)
                .find(|chain| chain.contains(&into))
            else {
                return Err(argument("没有这个编组"));
            };
            let depth = top.iter().position(|&id| id == into).ok_or_else(broken)?;
            top[..=depth].to_vec()
        }
        None => Vec::new(),
    };
    if from != into && path.iter().any(|id| moving.contains(id)) {
        return Err(argument("不能把编组放进它自己里面"));
    }
    let groups = Groups::of(metas);
    for &z in chosen {
        if groups.locks(at(z)?) {
            return Err(EditError::UserLocked);
        }
    }
    let locked = metas
        .iter()
        .flat_map(|meta| &meta.groups)
        .any(|layer| path.contains(&layer.id.as_str()) && groups.top(layer).locked);
    if locked {
        return Err(EditError::UserLocked);
    }
    // `into` 各层接组里现有的那一项：每一组取最上面那个对象身上的（名字、锁定以它为准）
    let shared = path
        .iter()
        .map(|&id| {
            metas
                .iter()
                .enumerate()
                .rev()
                .find_map(|(z, meta)| {
                    let layer = meta.groups.iter().rev().find(|layer| layer.id == id)?;
                    Some(Item::Shared { z, at: layer.at })
                })
                .ok_or_else(broken)
        })
        .collect::<Result<Vec<_>>>()?;
    Ok(dropped
        .into_iter()
        .filter(|(z, gone)| {
            let old = metas.get(*z).map(chain).unwrap_or_default();
            let new: Vec<&str> = path.iter().chain(&old[gone.len()..]).copied().collect();
            new != old
        })
        .map(|(z, gone)| Moved {
            z,
            dropped: gone.into_iter().map(str::to_owned).collect(),
            into: shared.clone(),
        })
        .collect())
}

// ---- 核对 ----

/// 一层标记内容的名字和参数。
type Layer = (String, Vec<(String, MarkValue)>);

fn dump(mark: ContentMark<'_>) -> Layer {
    let params = mark
        .keys()
        .into_iter()
        .filter_map(|key| {
            let value = mark.value(&key)?;
            Some((key, value))
        })
        .collect();
    (mark.name(), params)
}

/// 两份清单一样（数值容许写读之间的舍入）。
fn same_layers(a: &[Layer], b: &[Layer]) -> bool {
    let same_value = |a: &MarkValue, b: &MarkValue| match (a, b) {
        (MarkValue::Number(a), MarkValue::Number(b)) => (a - b).abs() <= 1e-4 * a.abs().max(1.0),
        _ => a == b,
    };
    a.len() == b.len()
        && a.iter().zip(b).all(|((name_a, a), (name_b, b))| {
            name_a == name_b
                && a.len() == b.len()
                && a.iter()
                    .zip(b)
                    .all(|((key_a, a), (key_b, b))| key_a == key_b && same_value(a, b))
        })
}

fn same_picture(a: &Bitmap, b: &Bitmap) -> bool {
    let thresholds = Thresholds::default();
    compare(a, b, &thresholds).passes(&thresholds)
}

/// 改标记之前（之后）一页的样子。
struct PageState {
    looks: Vec<Look>,
    /// 每个对象身上的清单，下标是层级。
    layers: Vec<Vec<Layer>>,
    text: Vec<u32>,
    /// 按内容流解释的结果；解释不下去的页没有。
    map: Option<PageMap>,
    exported: Bitmap,
    live: Bitmap,
}

/// 一页换完清单以后要对上的东西。
struct Check {
    page: usize,
    before: PageState,
    /// 换完以后每个对象应有的清单。
    expected: Vec<Vec<Layer>>,
    /// 换上去的对象是页面上第几个。
    replaced: Vec<usize>,
}

impl Session<'_> {
    /// 用户锁定的对象（自己锁着，或在锁着的组里）改不了：各个修改命令在开头查。套打底图另在 [`Session::apply`] 里
    /// 查；撤销、重做不查。
    pub(super) fn ensure_not_locked(&self, ids: &[ObjectId]) -> Result<()> {
        let mut pages: BTreeMap<usize, Vec<usize>> = BTreeMap::new();
        for &id in ids {
            let (page, z) = self.locate(id)?;
            pages.entry(page).or_default().push(z);
        }
        for (page, list) in pages {
            let page_obj = self.doc.keep_page(page)?;
            let metas: Vec<Meta> = list
                .iter()
                .filter_map(|&z| page_obj.object(z))
                .map(|object| Meta::read(&object))
                .collect();
            let mut locked = metas.iter().any(|meta| meta.locked);
            // 组的属性要看整页才知道
            if !locked && metas.iter().any(|meta| !meta.groups.is_empty()) {
                let all = page_metas(&page_obj);
                let groups = Groups::of(&all);
                locked = metas.iter().any(|meta| groups.locks(meta));
            }
            if locked {
                return Err(EditError::UserLocked);
            }
        }
        Ok(())
    }

    /// 把这几个对象（同一页上，至少两个）编成一组，套在它们已有的组外面；碰到已有的组要把那一组在这一页上的对象
    /// 都带上。上下顺序不变，中间夹着别的对象也行。返回新组的标识。
    pub fn group(&mut self, ids: &[ObjectId]) -> Result<(String, Change)> {
        let ids = distinct(ids);
        if ids.len() < 2 {
            return Err(argument("至少要选两个对象才能编组"));
        }
        self.doc.release_pages(KEPT_PAGES);
        let mut page = None;
        for &id in &ids {
            let (at, _) = self.locate(id)?;
            if page.replace(at).is_some_and(|other| other != at) {
                return Err(argument("只能把同一页上的对象编成一组"));
            }
        }
        let Some(page) = page else {
            return Err(EditError::NoTarget);
        };
        {
            let page_obj = self.doc.keep_page(page)?;
            let metas = page_metas(&page_obj);
            let mut chosen = BTreeSet::new();
            for &id in &ids {
                chosen.insert(self.locate(id)?.1);
            }
            for &z in &chosen {
                if metas[z].is_backdrop() {
                    return Err(EditError::Locked);
                }
                if metas[z].is_ocr_text() {
                    return Err(argument("识别出来的文字层不能编组"));
                }
            }
            let groups = Groups::of(&metas);
            if chosen.iter().any(|&z| groups.locks(&metas[z])) {
                return Err(EditError::UserLocked);
            }
            let touched: BTreeSet<&str> = chosen
                .iter()
                .flat_map(|&z| &metas[z].groups)
                .map(|layer| layer.id.as_str())
                .collect();
            let left_out = metas.iter().enumerate().any(|(z, meta)| {
                !chosen.contains(&z)
                    && meta
                        .groups
                        .iter()
                        .any(|layer| touched.contains(layer.id.as_str()))
            });
            if left_out {
                return Err(argument("编组里的对象要一起选上"));
            }
        }
        self.prepare_marking(page, &ids)?;
        let mut spares = Spares::new()?;
        let (group, list) = {
            let page_obj = self.doc.keep_page(page)?;
            let metas = page_metas(&page_obj);
            let group = new_group_id(&metas);
            let new = spares.item(
                &self.doc,
                GROUP_MARK,
                vec![("ID".to_owned(), Param::Text(group.clone()))],
            )?;
            let mut list = Vec::with_capacity(ids.len());
            for &id in &ids {
                let (_, z) = self.locate(id)?;
                let object = page_obj.object(z).ok_or(EditError::NoObject(id))?;
                let mut items = keep_all(&object);
                items.insert(outer_position(&object, &metas[z]), Item::Spare(new));
                list.push(Relabel { id, z, items });
            }
            (group, list)
        };
        let label = format!("编组 {} 个对象", list.len());
        let change = self.relabel(label, vec![(page, list)], &spares)?;
        Ok((group, change))
    }

    /// 去掉这几个对象各自最外层的组：整组都去掉，不用把成员写全。一个都不在组里报错。
    pub fn ungroup(&mut self, ids: &[ObjectId]) -> Result<Change> {
        let ids = distinct(ids);
        if ids.is_empty() {
            return Err(EditError::NoTarget);
        }
        self.doc.release_pages(KEPT_PAGES);
        let mut picked: BTreeMap<usize, Vec<usize>> = BTreeMap::new();
        for &id in &ids {
            let (page, z) = self.locate(id)?;
            picked.entry(page).or_default().push(z);
        }
        // 每页要去掉的组、要改的对象
        let mut pages: Vec<(usize, BTreeSet<String>, Vec<ObjectId>)> = Vec::new();
        for (page, chosen) in picked {
            let page_obj = self.doc.keep_page(page)?;
            let metas = page_metas(&page_obj);
            let outer: BTreeSet<String> = chosen
                .iter()
                .filter_map(|&z| metas[z].groups.first())
                .map(|layer| layer.id.clone())
                .collect();
            if outer.is_empty() {
                continue;
            }
            let groups = Groups::of(&metas);
            let ids_of_page = self.ids.get(&page).ok_or_else(broken)?;
            let mut members = Vec::new();
            for (z, meta) in metas.iter().enumerate() {
                if !meta.groups.iter().any(|layer| outer.contains(&layer.id)) {
                    continue;
                }
                if meta.is_backdrop() {
                    return Err(EditError::Locked);
                }
                if meta.is_ocr_text() {
                    return Err(argument("识别出来的文字层不能改编组"));
                }
                if groups.locks(meta) {
                    return Err(EditError::UserLocked);
                }
                members.push(*ids_of_page.get(z).ok_or_else(broken)?);
            }
            pages.push((page, outer, members));
        }
        if pages.is_empty() {
            return Err(argument("选中的对象不在编组里"));
        }
        let mut plans = Vec::with_capacity(pages.len());
        for (page, outer, members) in pages {
            self.prepare_marking(page, &members)?;
            let page_obj = self.doc.keep_page(page)?;
            let metas = page_metas(&page_obj);
            let mut list = Vec::with_capacity(members.len());
            for id in members {
                let (_, z) = self.locate(id)?;
                let object = page_obj.object(z).ok_or(EditError::NoObject(id))?;
                let gone: Vec<u32> = metas[z]
                    .groups
                    .iter()
                    .filter(|layer| outer.contains(&layer.id))
                    .map(|layer| layer.at)
                    .collect();
                let items = (0..object.mark_count())
                    .filter(|at| !gone.contains(at))
                    .map(Item::Keep)
                    .collect();
                list.push(Relabel { id, z, items });
            }
            plans.push((page, list));
        }
        self.relabel("取消编组".to_owned(), plans, &Spares::new()?)
    }

    /// 改这几个对象自己的名字、锁定（`name`、`locked` 至少给一个，`name` 是空串去掉名字）。和现在一样时什么也不做，
    /// 版本号不变。锁着的对象也能改（解锁就靠它）。
    pub fn set_meta(
        &mut self,
        ids: &[ObjectId],
        name: Option<&str>,
        locked: Option<bool>,
    ) -> Result<Change> {
        self.set_meta_with_print(ids, name, locked, None)
    }

    /// 同 [`Self::set_meta`]，还能设为不打印（`no_print` 为真）、恢复打印。锁着的对象照样能改（不改它的样子）。
    pub fn set_meta_with_print(
        &mut self,
        ids: &[ObjectId],
        name: Option<&str>,
        locked: Option<bool>,
        no_print: Option<bool>,
    ) -> Result<Change> {
        let name = checked_meta(name, locked, no_print)?;
        let only_print = name.is_none() && locked.is_none();
        let ids = distinct(ids);
        if ids.is_empty() {
            return Err(EditError::NoTarget);
        }
        self.doc.release_pages(KEPT_PAGES);
        let mut picked = Vec::with_capacity(ids.len());
        let mut pages = BTreeSet::new();
        for &id in &ids {
            let (page, z) = self.locate(id)?;
            pages.insert(page);
            picked.push((z, id));
        }
        let (Some(&page), 1) = (pages.first(), pages.len()) else {
            return Err(argument("只能一起改同一页上的对象"));
        };
        // 和现在不一样、要改的对象，连同改成什么样
        let mut changing = Vec::new();
        {
            let page_obj = self.doc.keep_page(page)?;
            for (z, id) in picked {
                let object = page_obj.object(z).ok_or(EditError::NoObject(id))?;
                let meta = Meta::read(&object);
                if meta.is_backdrop() {
                    return Err(EditError::Locked);
                }
                if meta.is_ocr_text() {
                    return Err(argument(if only_print {
                        "识别出来的文字层不能设为不打印"
                    } else {
                        "识别出来的文字层不能改名字、锁定"
                    }));
                }
                let new_name = name.clone().unwrap_or_else(|| meta.name.clone());
                let new_locked = locked.unwrap_or(meta.locked);
                let new_no_print = no_print.unwrap_or(meta.no_print);
                if new_name != meta.name
                    || new_locked != meta.locked
                    || new_no_print != meta.no_print
                {
                    changing.push((id, new_name, new_locked, new_no_print));
                }
            }
        }
        if changing.is_empty() {
            return Ok(self.unchanged());
        }
        let targets: Vec<ObjectId> = changing.iter().map(|(id, ..)| *id).collect();
        self.prepare_marking(page, &targets)?;
        let mut spares = Spares::new()?;
        let mut list = Vec::with_capacity(changing.len());
        {
            let page_obj = self.doc.keep_page(page)?;
            for (id, new_name, new_locked, new_no_print) in changing {
                let (_, z) = self.locate(id)?;
                let object = page_obj.object(z).ok_or(EditError::NoObject(id))?;
                let items = own_layers(
                    &self.doc,
                    &object,
                    new_name.as_deref(),
                    new_locked,
                    new_no_print,
                    &mut spares,
                )?;
                list.push(Relabel { id, z, items });
            }
        }
        let count = list.len();
        let label = match (&name, locked) {
            (None, None) if no_print == Some(true) => "设为不打印".to_owned(),
            (None, None) => "恢复打印".to_owned(),
            (None, Some(true)) => format!("锁定 {count} 个对象"),
            (None, _) => format!("解锁 {count} 个对象"),
            (Some(_), None) => "改对象名称".to_owned(),
            (Some(_), Some(_)) => "改对象名称和锁定".to_owned(),
        };
        let change = self.relabel(label, vec![(page, list)], &spares)?;
        if no_print == Some(true) {
            self.hides_on(page);
        }
        Ok(change)
    }

    /// 改第 `page` 页上一个编组的名字、锁定，组里每个对象身上的那一层一起改。和现在（以最上面那个对象的为准）一样
    /// 时什么也不做。
    pub fn set_group_meta(
        &mut self,
        page: usize,
        group: &str,
        name: Option<&str>,
        locked: Option<bool>,
    ) -> Result<Change> {
        let name = checked_meta(name, locked, None)?;
        self.doc.release_pages(KEPT_PAGES);
        let (members, new_name, new_locked) = {
            let page_obj = self.doc.keep_page(page)?;
            let count = page_obj.object_count();
            let ids = super::page_ids(&mut self.ids, &mut self.next_id, page, count);
            let metas = page_metas(&page_obj);
            let members: Vec<usize> = (0..metas.len())
                .filter(|&z| metas[z].groups.iter().any(|layer| layer.id == group))
                .collect();
            let current = members
                .last()
                .and_then(|&z| metas[z].groups.iter().rev().find(|layer| layer.id == group));
            let Some(current) = current else {
                return Err(argument("没有这个编组"));
            };
            for &z in &members {
                if metas[z].is_backdrop() {
                    return Err(EditError::Locked);
                }
                if metas[z].is_ocr_text() {
                    return Err(argument("识别出来的文字层不能改编组"));
                }
            }
            let new_name = name.clone().unwrap_or_else(|| current.name.clone());
            let new_locked = locked.unwrap_or(current.locked);
            if new_name == current.name && new_locked == current.locked {
                return Ok(self.unchanged());
            }
            let members: Vec<ObjectId> = members.iter().map(|&z| ids[z]).collect();
            (members, new_name, new_locked)
        };
        self.prepare_marking(page, &members)?;
        let mut spares = Spares::new()?;
        let list = {
            let page_obj = self.doc.keep_page(page)?;
            let metas = page_metas(&page_obj);
            // 新的一项：最上面那个对象身上那一层的键（`/ID` 在内），名字、锁定换掉
            let &top = members.last().ok_or_else(broken)?;
            let (_, top) = self.locate(top)?;
            let at = metas[top]
                .groups
                .iter()
                .rev()
                .find(|layer| layer.id == group)
                .ok_or_else(broken)?
                .at;
            let object = page_obj.object(top).ok_or_else(broken)?;
            let mut params = other_params(object.mark_at(at).ok_or_else(broken)?)?;
            params.extend(own_params(new_name.as_deref(), new_locked, false));
            let new = spares.item(&self.doc, GROUP_MARK, params)?;
            let mut list = Vec::with_capacity(members.len());
            for &id in &members {
                let (_, z) = self.locate(id)?;
                let object = page_obj.object(z).ok_or(EditError::NoObject(id))?;
                let layers: Vec<u32> = metas[z]
                    .groups
                    .iter()
                    .filter(|layer| layer.id == group)
                    .map(|layer| layer.at)
                    .collect();
                let mut items = Vec::new();
                for at in 0..object.mark_count() {
                    if layers.first() == Some(&at) {
                        items.push(Item::Spare(new));
                    } else if !layers.contains(&at) {
                        items.push(Item::Keep(at));
                    }
                }
                list.push(Relabel { id, z, items });
            }
            list
        };
        let label = match (&name, locked) {
            (None, Some(true)) => "锁定编组",
            (None, _) => "解锁编组",
            (Some(_), None) => "改编组名称",
            (Some(_), Some(_)) => "改编组名称和锁定",
        };
        self.relabel(label.to_owned(), vec![(page, list)], &spares)
    }

    /// 换标记之前：改原有对象的页要过保真校验；内容分成几条流的页先理顺（要重新解析，赶在取另一份解析之前）。
    fn prepare_marking(&mut self, page: usize, targets: &[ObjectId]) -> Result<()> {
        if targets.iter().all(|id| self.created.contains(id)) {
            return Ok(());
        }
        if let Some(reason) = self.check_fidelity(page)? {
            return Err(EditError::PageNotEditable { page, reason });
        }
        self.untangle(page)
    }

    /// 按 `plans`（每页要换清单的对象）换标记内容，核对过了记成一步撤销；核对不过全部撤回。
    fn relabel(
        &mut self,
        label: String,
        plans: Vec<(usize, Vec<Relabel>)>,
        spares: &Spares,
    ) -> Result<Change> {
        let mut log = ChangeLog::default();
        let atoms = self.relabel_atoms(plans, spares, &mut log)?;
        self.record(label, atoms);
        Ok(log.finish(self.version))
    }

    /// [`Self::relabel`] 换上去、核对过的那几步，还没记进撤销栈；核对不过全部撤回。
    fn relabel_atoms(
        &mut self,
        plans: Vec<(usize, Vec<Relabel>)>,
        spares: &Spares,
        log: &mut ChangeLog,
    ) -> Result<Vec<Atom>> {
        let mut atoms = Vec::new();
        let mut checks = Vec::with_capacity(plans.len());
        for (page, list) in plans {
            checks.push(self.swap_in(page, &list, spares, &mut atoms)?);
        }
        self.apply_all(&mut atoms, log)?;
        let checked = checks.iter().try_fold(true, |ok, check| {
            Ok::<_, EditError>(ok && self.verify_relabel(check)?)
        });
        if !matches!(checked, Ok(true)) {
            self.run(&mut atoms, false, &mut ChangeLog::default())?;
            checked?;
            return Err(argument(UNKEPT));
        }
        Ok(atoms)
    }

    /// 图层面板拖进、拖出编组（《接口协议》6.5 `edit.regroup`）：`ids`（同一页上）里每个对象的组层是“外层 … →
    /// `from` → 更里面的小组”，把 `from` 和它外面的各层换成“`into` 外面的各层 → `into`”，更里面的小组原样跟着走；同时
    /// 照 [`ZOrder::Index`] 放到第 `index` 层。一步撤销。归属不变（`from`、`into` 一样）时就是调层级，同
    /// [`Self::reorder`]；归属、顺序都没变时什么也不做。组里最后一个对象拿走以后组就没有了（标记跟着对象走）。
    pub fn regroup(
        &mut self,
        ids: &[ObjectId],
        from: Option<&str>,
        into: Option<&str>,
        index: usize,
    ) -> Result<Change> {
        let ids = distinct(ids);
        if ids.is_empty() {
            return Err(EditError::NoTarget);
        }
        self.doc.release_pages(KEPT_PAGES);
        let mut pages = BTreeSet::new();
        let mut chosen = BTreeSet::new();
        for &id in &ids {
            let (page, z) = self.locate(id)?;
            pages.insert(page);
            chosen.insert(z);
        }
        let (Some(&page), 1) = (pages.first(), pages.len()) else {
            return Err(argument("只能挪同一页上的对象"));
        };
        let plan = {
            let page_obj = self.doc.keep_page(page)?;
            let metas = page_metas(&page_obj);
            plan_regroup(&metas, &chosen, from, into)?
        };
        if from == into || plan.is_empty() {
            return self.reorder(&ids, ZOrder::Index(index));
        }
        let before = self.ids.get(&page).cloned().ok_or_else(broken)?;
        let selected: BTreeSet<ObjectId> = ids.iter().copied().collect();
        let after = self.arrange_above_backdrop(page, ZOrder::Index(index), &before, &selected)?;
        let reordering = after != before;
        // 挪层级和 `edit.zOrder` 一样：这一页要过保真校验（新加的对象也一样），内容分成几条流的页先理顺——要赶在
        // 换标记之前，摘下来等着撤销的对象记着老的流序号
        let mut clips: Option<ClipLayout> = None;
        if reordering {
            if let Some(reason) = self.check_fidelity(page)? {
                return Err(EditError::PageNotEditable { page, reason });
            }
            self.untangle(page)?;
            clips = self.clip_layout(page)?.filter(|layout| !layout.is_empty());
        } else {
            self.prepare_marking(page, &ids)?;
        }
        let list = {
            let page_obj = self.doc.keep_page(page)?;
            let metas = page_metas(&page_obj);
            let mut list = Vec::with_capacity(plan.len());
            for moved in &plan {
                let z = moved.z;
                let object = page_obj.object(z).ok_or_else(broken)?;
                let meta = metas.get(z).ok_or_else(broken)?;
                let items = moved_layers(&object, meta, &moved.dropped, &moved.into);
                let id = *before.get(z).ok_or_else(broken)?;
                list.push(Relabel { id, z, items });
            }
            list
        };
        let mut log = ChangeLog::default();
        let mut atoms = self.relabel_atoms(vec![(page, list)], &Spares::new()?, &mut log)?;
        if reordering {
            let moved: Vec<ObjectId> = before
                .iter()
                .copied()
                .filter(|id| selected.contains(id))
                .collect();
            let order = Atom::Reorder {
                page,
                moved,
                before,
                after,
            };
            if let Err(error) = self.reorder_checked(order, clips.as_ref(), &mut log, &mut atoms) {
                self.run(&mut atoms, false, &mut ChangeLog::default())?;
                return Err(error);
            }
        }
        let label = if into.is_some() {
            "移进编组"
        } else {
            "移出编组"
        };
        self.record(label.to_owned(), atoms);
        Ok(log.finish(self.version))
    }

    /// `edit.regroup` 换过归属以后挪层级的那一步（[`Atom::Reorder`]）：做完照 `edit.zOrder` 核对层级写对了、文字剪切
    /// 没丢，另核对各个对象身上的标记原样跟着走；过了记进 `atoms`，不过撤回这一步（前面的几步由调用方撤）。
    fn reorder_checked(
        &mut self,
        mut order: Atom,
        clips: Option<&ClipLayout>,
        log: &mut ChangeLog,
        atoms: &mut Vec<Atom>,
    ) -> Result<()> {
        let Atom::Reorder {
            page,
            ref before,
            ref after,
            ..
        } = order
        else {
            return Err(broken());
        };
        // 挪之前各个对象身上的标记，挪完按新的先后应该一样
        let kept: HashMap<ObjectId, Vec<Layer>> = before
            .iter()
            .copied()
            .zip(self.page_layers(page)?)
            .collect();
        let after = after.clone();
        self.apply(&mut order, true, log)?;
        if let Err(error) = self.check_reordered(page, &after, &kept, clips) {
            self.apply(&mut order, false, &mut ChangeLog::default())?;
            return Err(error);
        }
        atoms.push(order);
        Ok(())
    }

    /// 按内容流重新解析这一页，各个对象身上的清单，下标是层级。
    fn page_layers(&self, page: usize) -> Result<Vec<Vec<Layer>>> {
        let fresh = self.doc.load_page(page)?;
        Ok(fresh
            .objects()
            .map(|object| object.marks().map(dump).collect())
            .collect())
    }

    fn check_reordered(
        &mut self,
        page: usize,
        after: &[ObjectId],
        kept: &HashMap<ObjectId, Vec<Layer>>,
        clips: Option<&ClipLayout>,
    ) -> Result<()> {
        if !self.order_written(page)? {
            return Err(EditError::OrderNotWritten { page });
        }
        if let Some(clips) = clips
            && self.clip_layout(page)?.as_ref() != Some(clips)
        {
            return Err(argument("这样调整层级会丢掉文字剪切，没有改"));
        }
        let now = self.page_layers(page)?;
        let same = now.len() == after.len()
            && after
                .iter()
                .zip(&now)
                .all(|(id, now)| kept.get(id).is_some_and(|was| same_layers(was, now)));
        if !same {
            return Err(argument(UNKEPT));
        }
        Ok(())
    }

    /// 从另一份解析里取出换好清单的对象，排成换上去的几步；返回换完要核对的东西。
    fn swap_in(
        &self,
        page: usize,
        list: &[Relabel],
        spares: &Spares,
        atoms: &mut Vec<Atom>,
    ) -> Result<Check> {
        let live = self.doc.keep_page(page)?;
        let fresh = self.doc.load_page(page)?;
        if !same_shapes(&page_shape(&fresh), &page_shape(&live)) {
            return Err(argument(UNKEPT));
        }
        // 先读，后面换清单会连着改这份解析里别的对象
        let before = self.page_state(page, &fresh)?;
        let holder = spares.holder.as_object();
        let objects = list
            .iter()
            .map(|relabel| {
                live.object(relabel.z)
                    .ok_or(EditError::NoObject(relabel.id))
            })
            .collect::<Result<Vec<_>>>()?;
        // 借别的对象身上的项时，那个对象要活到换完
        let mut lenders: BTreeMap<usize, PageObject<'_>> = BTreeMap::new();
        for item in list.iter().flat_map(|relabel| &relabel.items) {
            if let Item::Shared { z, .. } = *item
                && let Entry::Vacant(slot) = lenders.entry(z)
            {
                slot.insert(live.object(z).ok_or_else(broken)?);
            }
        }
        let wanted = list
            .iter()
            .zip(&objects)
            .map(|(relabel, object)| {
                relabel
                    .items
                    .iter()
                    .map(|&item| {
                        match item {
                            Item::Keep(at) => object.mark_at(at),
                            Item::Spare(at) => holder.mark_at(at),
                            Item::Shared { z, at } => {
                                lenders.get(&z).and_then(|lender| lender.mark_at(at))
                            }
                        }
                        .ok_or_else(broken)
                    })
                    .collect::<Result<Vec<_>>>()
            })
            .collect::<Result<Vec<_>>>()?;
        let mut expected = before.layers.clone();
        for (relabel, marks) in list.iter().zip(&wanted) {
            *expected.get_mut(relabel.z).ok_or_else(broken)? =
                marks.iter().map(|&mark| dump(mark)).collect();
        }
        let copies = take_relabelled(&self.doc, page, fresh, list, &wanted)?;
        atoms.extend(
            list.iter()
                .zip(copies)
                .map(|(relabel, copy)| Atom::Replace {
                    id: relabel.id,
                    spare: Some(copy),
                }),
        );
        Ok(Check {
            page,
            before,
            expected,
            replaced: list.iter().map(|relabel| relabel.z).collect(),
        })
    }

    /// 这一页现在的样子，`fresh` 是按内容流重新解析的一份。
    fn page_state(&self, page: usize, fresh: &Page<'_>) -> Result<PageState> {
        let looks = fresh.objects().map(|object| Look::of(&object)).collect();
        let layers = fresh
            .objects()
            .map(|object| {
                let layers: Vec<Layer> = object.marks().map(dump).collect();
                layers
            })
            .collect();
        let text = {
            let text = fresh.text()?;
            (0..text.char_count())
                .filter_map(|at| text.unicode(at))
                .collect()
        };
        Ok(PageState {
            looks,
            layers,
            text,
            map: self.parse_page(page)?.map(|(_, _, map)| map),
            exported: self.render_exported(page)?,
            live: self.render_live(page)?,
        })
    }

    /// 换完以后核对：除了要换的那几个对象的清单，别的什么都没变。
    fn verify_relabel(&mut self, check: &Check) -> Result<bool> {
        #[cfg(test)]
        if tests::fail_check() {
            return Ok(false);
        }
        let Check {
            page,
            before,
            expected,
            replaced,
        } = check;
        let page = *page;
        let after = {
            let fresh = self.doc.load_page(page)?;
            self.page_state(page, &fresh)?
        };
        if after.looks.len() != before.looks.len()
            || !before
                .looks
                .iter()
                .zip(&after.looks)
                .all(|(a, b)| a.same_but_marks(b))
            || !expected
                .iter()
                .zip(&after.layers)
                .all(|(a, b)| same_layers(a, b))
            || before.text != after.text
        {
            return Ok(false);
        }
        if let (Some(a), Some(b)) = (&before.map, &after.map)
            && compare_pages(a, b) != Some(OpDiff::default())
        {
            return Ok(false);
        }
        // 换上去的网格渐变和插进页面的重剪过的对象一样，内存里的包围盒记成剪切的外框
        if !self.order_written_after(page, replaced)?
            || !same_picture(&before.exported, &after.exported)
        {
            return Ok(false);
        }
        if same_picture(&before.live, &after.live) {
            return Ok(true);
        }
        // 内存里走样的，关掉按内容流重新解析一份再比
        self.reload(page);
        Ok(same_picture(&before.live, &self.render_live(page)?))
    }
}

/// 从第二份解析里摘出换好清单的对象，顺序和 `list` 一样。解析时共用一份清单的几个对象要换成不一样的清单时，
/// 分几次解析。
fn take_relabelled(
    doc: &Document<'_>,
    page: usize,
    first: Page<'_>,
    list: &[Relabel],
    wanted: &[Vec<ContentMark<'_>>],
) -> Result<Vec<DetachedObject>> {
    let ids = |marks: &[ContentMark<'_>]| marks.iter().map(|mark| mark.id()).collect::<Vec<_>>();
    let goal: Vec<Vec<usize>> = wanted.iter().map(|marks| ids(marks)).collect();
    let mut taken: Vec<Option<DetachedObject>> = list.iter().map(|_| None).collect();
    let mut rest: Vec<usize> = (0..list.len()).collect();
    let mut parsed = Some(first);
    while !rest.is_empty() {
        let source = match parsed.take() {
            Some(source) => source,
            None => doc.load_page(page)?,
        };
        let object = |i: usize| {
            source
                .object(list[i].z)
                .ok_or(EditError::NoObject(list[i].id))
        };
        let current = |i: usize| -> Result<Vec<usize>> {
            Ok(object(i)?.marks().map(|mark| mark.id()).collect())
        };
        // 换之前先记下各个目标的清单：一样的可能是同一份，换了一个另一个跟着变
        let shared = rest
            .iter()
            .map(|&i| current(i))
            .collect::<Result<Vec<_>>>()?;
        let mut claimed: HashMap<&[usize], &[usize]> = HashMap::new();
        let (mut now, mut later) = (Vec::new(), Vec::new());
        for (&i, key) in rest.iter().zip(&shared) {
            match claimed.get(key.as_slice()) {
                Some(&other) if other != goal[i].as_slice() => later.push(i),
                _ => {
                    claimed.insert(key.as_slice(), goal[i].as_slice());
                    now.push(i);
                }
            }
        }
        for &i in &now {
            if current(i)? != goal[i] {
                let target = object(i)?;
                target.clear_marks()?;
                for &mark in &wanted[i] {
                    target.push_existing_mark(mark)?;
                }
            }
        }
        // 从上往下摘，下面的序号不变
        now.sort_unstable_by_key(|&i| Reverse(list[i].z));
        for i in now {
            taken[i] = Some(source.detach_at(list[i].z)?);
        }
        rest = later;
    }
    taken
        .into_iter()
        .collect::<Option<Vec<_>>>()
        .ok_or_else(broken)
}

// ---- 解散组件（[`super::dissolve`]）----

/// 给拆开组件拆出来的对象补标记（在插进页面之前）。`group` 给了就把它们编成一组，套在它们原有的组里面、自己的标记
/// 外面，名称、锁定记在组上；没给（只有一个对象）时记在对象自己身上。`no_print`：原来的组件不打印，每个对象自己
/// 记上。
pub(super) fn dress_dissolved(
    doc: &Document<'_>,
    children: &[DetachedObject],
    group: Option<&str>,
    name: Option<&str>,
    locked: bool,
    no_print: bool,
) -> Result<()> {
    let mut spares = Spares::new()?;
    if let Some(group) = group {
        let mut params = vec![("ID".to_owned(), Param::Text(group.to_owned()))];
        params.extend(own_params(name, locked, false));
        let at = spares.item(doc, GROUP_MARK, params)?;
        let holder = spares.holder.as_object();
        let added = holder.mark_at(at).ok_or_else(broken)?;
        for child in children {
            let object = child.as_object();
            let mut marks: Vec<ContentMark<'_>> = object.marks().collect();
            // 几个子对象共用一份标记清单时，前一个套上以后这里就有了
            if marks.iter().any(|mark| mark.id() == added.id()) {
                continue;
            }
            let inside = marks
                .iter()
                .rposition(|mark| mark.name_among(&[GROUP_MARK]).is_some())
                .map_or(0, |at| at + 1);
            marks.insert(inside, added);
            set_layers(&object, &marks)?;
        }
    } else if name.is_some() || locked {
        for child in children {
            let object = child.as_object();
            let kept = no_print || Meta::read(&object).no_print;
            set_own(doc, &object, name, locked, kept, &mut spares)?;
        }
        return Ok(());
    }
    if no_print {
        hide_children(doc, children)?;
    }
    Ok(())
}

/// 把这几个还没插进页面的对象记上不打印，名字、锁定照旧。
pub(super) fn hide_children(doc: &Document<'_>, children: &[DetachedObject]) -> Result<()> {
    let mut spares = Spares::new()?;
    for child in children {
        let object = child.as_object();
        let meta = Meta::read(&object);
        // 几个对象共用一份标记清单时，前一个记上以后这里就有了
        if !meta.no_print {
            set_own(
                doc,
                &object,
                meta.name.as_deref(),
                meta.locked,
                true,
                &mut spares,
            )?;
        }
    }
    Ok(())
}

/// 去掉对象身上不打印图层的标记（写文件时照私有记号另套）；只有图层标记、没记号的先记上。返回这个对象是不是不
/// 打印。用在标记要搬到别处的地方：按页面资源名字写的标记换了地方就指不到组了。
pub(super) fn drop_print_layer(doc: &Document<'_>, object: &PageObject<'_>) -> Result<bool> {
    let meta = Meta::read(object);
    if !object.marks().any(is_print_layer) {
        return Ok(meta.no_print);
    }
    let mut spares = Spares::new()?;
    let recorded = object
        .marks()
        .any(|mark| mark.name_among(&[OWN_MARK]).is_some() && read_flag(mark, NO_PRINT));
    if !recorded {
        set_own(
            doc,
            object,
            meta.name.as_deref(),
            meta.locked,
            true,
            &mut spares,
        )?;
    }
    let items: Vec<ContentMark<'_>> = object
        .marks()
        .filter(|&mark| !is_print_layer(mark))
        .collect();
    set_layers(object, &items)?;
    Ok(true)
}

/// 对象自己那一层换成 `name`、`locked`、`no_print`（见 [`own_layers`]），直接改在这个对象上。
fn set_own(
    doc: &Document<'_>,
    object: &PageObject<'_>,
    name: Option<&str>,
    locked: bool,
    no_print: bool,
    spares: &mut Spares,
) -> Result<()> {
    let items = own_layers(doc, object, name, locked, no_print, spares)?;
    let holder = spares.holder.as_object();
    let marks = items
        .iter()
        .map(|&item| {
            match item {
                Item::Keep(at) => object.mark_at(at),
                Item::Spare(at) => holder.mark_at(at),
                // 自己那一层不从别的对象身上接
                Item::Shared { .. } => None,
            }
            .ok_or_else(broken)
        })
        .collect::<Result<Vec<_>>>()?;
    set_layers(object, &marks)?;
    Ok(())
}

impl Session<'_> {
    /// 去掉对象身上的 `/MagComponent`（字段名、填写顺序也记在里面），别的标记照旧，对象本身不变。换上去的几步接在
    /// `atoms` 后面，变化记进 `log`。换完按内容流重新解析核对（见本模块的说明），对不上就撤回、报错。
    pub(super) fn strip_component(
        &mut self,
        id: ObjectId,
        atoms: &mut Vec<Atom>,
        log: &mut ChangeLog,
    ) -> Result<()> {
        let (page, _) = self.locate(id)?;
        self.prepare_marking(page, &[id])?;
        let (z, items) = {
            let (_, z) = self.locate(id)?;
            let page_obj = self.doc.keep_page(page)?;
            let object = page_obj.object(z).ok_or(EditError::NoObject(id))?;
            let items = (0..object.mark_count())
                .filter(|&at| {
                    object
                        .mark_at(at)
                        .is_none_or(|mark| mark.name_among(&[component::MARK]).is_none())
                })
                .map(Item::Keep)
                .collect();
            (z, items)
        };
        let spares = Spares::new()?;
        let mut swapped = Vec::new();
        let check = self.swap_in(page, &[Relabel { id, z, items }], &spares, &mut swapped)?;
        self.apply_all(&mut swapped, log)?;
        if !matches!(self.verify_relabel(&check), Ok(true)) {
            self.run(&mut swapped, false, &mut ChangeLog::default())?;
            return Err(argument(UNKEPT));
        }
        atoms.append(&mut swapped);
        Ok(())
    }
}

#[cfg(test)]
mod perf;
#[cfg(test)]
mod tests;
