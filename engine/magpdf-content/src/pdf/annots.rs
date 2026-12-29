//! 批注和表单域控件的移动、删除。
//!
//! PDFium 的公开接口只改得了批注的 `/Rect`、`/F` 和字符串键：会话里移动就挪 `/Rect`，删除就加上 Hidden，做过什么记在
//! 批注字典的私有键 [`KEY`] 上（值的写法见 [`Mark`]）。凡是从会话的文档写出去的字节过一遍 [`apply`]：删掉的真的从
//! `/Annots` 和表单域树里拿掉（连同它的弹出框和回复），挪过的把别的几何量补齐，私有键全部去掉。加了密的文件照样改
//!（[`Crypt`]）。

use std::collections::btree_map::Entry;
use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::sync::Arc;

use super::crypt::Crypt;
use super::object::{PdfDict, PdfObject};
use super::overlay::contains;
use super::pages::{PageInfo, walk_pages};
use super::reader::{EntryLocation, PdfDocument};
use super::writer::{IncrementalWriter, WriteError};

/// 会话里记在批注字典上的私有键（不带斜杠）。
pub const KEY: &str = "MagAnnot";
/// 表单域树最多往下走几层。
const MAX_DEPTH: usize = 64;

#[derive(Debug, thiserror::Error)]
pub enum AnnotsError {
    #[error("写批注的改动时文件读不了：{0}")]
    Read(#[from] super::Error),
    #[error("这份加密的文件推不出密钥，批注的改动写不进去")]
    Crypt,
    #[error("这份加密的文件里有解不开的对象流，批注的改动写不进去")]
    ObjectStreams,
    #[error(transparent)]
    Write(#[from] WriteError),
}

/// 私有键的值：`""`、`M dx dy`、`D f`、`M dx dy D f`。
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct Mark {
    /// `/Rect` 比别的几何量多挪了多少（PDF 用户空间）。没挪过是 `None`。
    pub moved: Option<(f64, f64)>,
    /// 删掉了：里面是删之前 `/F` 的值，原来没有 `/F` 是 `None`。没删是外面的 `None`。
    pub deleted: Option<Option<i64>>,
}

impl Mark {
    /// 认不出来的是 `None`；空串是什么都没有的 `Mark`。数可以带正负号、小数点前后可以缺一边，记号之间可以不止
    /// 一个空格。
    pub fn parse(text: &[u8]) -> Option<Self> {
        let mut words = text
            .split(|&byte| byte == b' ')
            .filter(|word| !word.is_empty())
            .peekable();
        let mut mark = Self::default();
        if words.next_if_eq(&&b"M"[..]).is_some() {
            mark.moved = Some((decimal(words.next()?)?, decimal(words.next()?)?));
        }
        if words.next_if_eq(&&b"D"[..]).is_some() {
            let flags = words.next()?;
            mark.deleted = Some(match flags {
                b"-" => None,
                _ => Some(std::str::from_utf8(flags).ok()?.parse().ok()?),
            });
        }
        words.next().is_none().then_some(mark)
    }
}

impl fmt::Display for Mark {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let mut between = "";
        if let Some((dx, dy)) = self.moved {
            write!(f, "M {} {}", written(dx), written(dy))?;
            between = " ";
        }
        match self.deleted {
            Some(Some(flags)) => write!(f, "{between}D {flags}"),
            Some(None) => write!(f, "{between}D -"),
            None => Ok(()),
        }
    }
}

/// 读一个十进制小数：带不带正负号都行，小数点前后可以缺一边；不认指数、`inf`、`nan`。
fn decimal(word: &[u8]) -> Option<f64> {
    let unsigned = word
        .strip_prefix(b"-")
        .or_else(|| word.strip_prefix(b"+"))
        .unwrap_or(word);
    if !unsigned
        .iter()
        .all(|&byte| byte.is_ascii_digit() || byte == b'.')
    {
        return None;
    }
    // 两个小数点、一个数字也没有的，下面读不出来
    let value: f64 = std::str::from_utf8(word).ok()?.parse().ok()?;
    value.is_finite().then_some(value)
}

/// 写一个数：最多 6 位小数，去掉末尾的 0，不用指数写法。
fn written(value: f64) -> String {
    if !value.is_finite() {
        return "0".to_owned();
    }
    // 指定了小数位数的写法总带小数点，也从不用指数
    let text = format!("{value:.6}");
    let text = text.trim_end_matches('0').trim_end_matches('.');
    if text == "-0" { "0" } else { text }.to_owned()
}

/// `bytes` 里有没有提到这个键（键名不加密；PDFium 写出的文件里字典不压缩，原样出现）。
pub fn mentioned(bytes: &[u8]) -> bool {
    contains(bytes, KEY.as_bytes())
}

/// 写文件时那一遍，`bytes` 是 PDFium 刚写出的一份：
///
/// - 带 `D` 的批注从所有页的 `/Annots` 里拿掉，连同它的弹出框（`/Popup` 指的、`/Parent` 指着它的）和回复（`/IRT`
///   指着它的，一层一层往下）；是表单域的控件时从表单域树里拿掉，控件都去掉了的域也去掉，`/CO` 跟着改。它自己的
///   `/F` 改回删之前的样子。
/// - 只带 `M`、位移不是零的：别的坐标和它的弹出框的 `/Rect` 加上位移（`/Rect`、`/AP` PDFium 已经改好）。
/// - 带键的字典（挂没挂在页上都算）全部去掉 [`KEY`]；不在任何页的 `/Annots` 里的只去掉键。
///
/// `password`：打开文件的口令（没有给空串）。改动追加成一节增量更新；没有带键的字典时返回 `None`。
pub fn apply(bytes: &Arc<Vec<u8>>, password: &str) -> Result<Option<Vec<u8>>, AnnotsError> {
    if !mentioned(bytes) {
        return Ok(None);
    }
    let pdf = PdfDocument::load_shared(Arc::clone(bytes))?;
    let mut editor = Editor::new(&pdf);
    let lists = editor.annot_lists();
    let found = marked(&pdf, &lists);
    if found.is_empty() {
        return Ok(None);
    }
    // 键名不加密、值是密文：有要改的了才推密钥
    let crypt = match pdf.encrypt {
        Some(_) => Some(Crypt::open(&pdf, password).ok_or(AnnotsError::Crypt)?),
        None => None,
    };
    if crypt.is_some() && unreadable_objects(&pdf) {
        return Err(AnnotsError::ObjectStreams);
    }
    let marks: BTreeMap<Place, Mark> = found
        .into_iter()
        .map(|(place, value)| {
            let mark = mark_of(&pdf, crypt.as_ref(), place.owner, &value);
            (place, mark)
        })
        .collect();
    // 先照原来的样子看清楚哪些要拿掉，再动手改
    let removal = removal(&pdf, &lists, &marks);
    let shown: BTreeSet<&Place> = lists
        .iter()
        .flat_map(|list| list.items.iter().map(|item| &item.place))
        .collect();
    for (place, &mark) in &marks {
        // 不在任何页上的（比如删掉的页上的）只去掉键
        let mark = if shown.contains(place) {
            mark
        } else {
            Mark::default()
        };
        editor.settle(place, mark);
    }
    editor.remove_annots(&lists, &removal);
    let widgets = removal
        .numbers
        .iter()
        .copied()
        .filter(|&number| is_widget(&pdf, number))
        .collect();
    editor.remove_fields(&widgets);
    editor.finish()
}

/// 往对象里面走的一步。
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
enum Step {
    Key(Vec<u8>),
    Index(usize),
}

impl Step {
    fn key(key: &[u8]) -> Self {
        Self::Key(key.to_vec())
    }
}

/// 一个值写在哪：从 `owner` 号对象起依次走 `steps`（不经间接引用）。
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
struct Place {
    owner: u32,
    steps: Vec<Step>,
}

impl Place {
    fn object(owner: u32) -> Self {
        Self {
            owner,
            steps: Vec::new(),
        }
    }

    fn child(&self, step: Step) -> Self {
        let mut steps = self.steps.clone();
        steps.push(step);
        Self {
            owner: self.owner,
            steps,
        }
    }
}

fn descend<'o>(object: &'o PdfObject, steps: &[Step]) -> Option<&'o PdfObject> {
    steps.iter().try_fold(object, |value, step| match step {
        Step::Key(key) => value.as_dict()?.get(key),
        Step::Index(index) => value.as_array()?.get(*index),
    })
}

fn descend_mut<'o>(object: &'o mut PdfObject, steps: &[Step]) -> Option<&'o mut PdfObject> {
    let mut value = object;
    for step in steps {
        value = match step {
            Step::Key(key) => match value {
                PdfObject::Dict(dict) => dict.get_mut(key)?,
                PdfObject::Stream(stream) => stream.dict.get_mut(key)?,
                _ => return None,
            },
            Step::Index(index) => match value {
                PdfObject::Array(items) => items.get_mut(*index)?,
                _ => return None,
            },
        };
    }
    Some(value)
}

/// 一页（或者几页共用）的 `/Annots` 数组。
struct AnnotList {
    /// 数组写在哪。
    at: Place,
    /// `/Annots` 指着它的页字典。
    pages: BTreeSet<Place>,
    items: Vec<Item>,
}

/// `/Annots` 里的一项。
struct Item {
    /// 批注字典写在哪：间接的是它自己的对象，直接写的是数组里的这一项。
    place: Place,
    /// 间接批注的对象号。
    number: Option<u32>,
    dict: Option<PdfDict>,
}

/// `dict` 里 `key` 指着的对象号。
fn reference(dict: &PdfDict, key: &[u8]) -> Option<u32> {
    dict.get(key)?.as_ref().map(|(number, _)| number)
}

fn subtype(dict: &PdfDict) -> Option<&[u8]> {
    dict.get(b"Subtype").and_then(PdfObject::as_name)
}

fn is_widget(pdf: &PdfDocument, number: u32) -> bool {
    pdf.object(number)
        .is_some_and(|object| object.as_dict().and_then(subtype) == Some(b"Widget".as_slice()))
}

/// 带 [`KEY`] 的字典（直接写着的，不跟引用）在哪、键的值是什么。只解析字节里提到过这个键的对象，外加页上的批注。
fn marked(pdf: &PdfDocument, lists: &[AnnotList]) -> BTreeMap<Place, PdfObject> {
    let entries = pdf.live_entries();
    let mut starts: Vec<usize> = entries
        .iter()
        .filter_map(|&(_, _, location)| match location {
            EntryLocation::Offset(offset) => Some(offset),
            EntryLocation::InStream { .. } => None,
        })
        .collect();
    starts.sort_unstable();
    let mut candidates = BTreeSet::new();
    let mut packed: BTreeMap<u32, Vec<u32>> = BTreeMap::new();
    for &(number, _, location) in &entries {
        match location {
            EntryLocation::Offset(offset) => {
                // 从这个对象开头看到下一个对象开头
                let Some(source) = pdf.source(number) else {
                    continue;
                };
                let next = starts.get(starts.partition_point(|&start| start <= offset));
                let length = next.map_or(source.len(), |&next| (next - offset).min(source.len()));
                if mentioned(&source[..length]) {
                    candidates.insert(number);
                }
            }
            EntryLocation::InStream { stream, .. } => {
                packed.entry(stream).or_default().push(number);
            }
        }
    }
    for (stream, numbers) in packed {
        if let Some(PdfObject::Stream(stream)) = pdf.object_uncached(stream)
            && mentioned(&pdf.decode_stream(&stream))
        {
            candidates.extend(numbers);
        }
    }
    // 页上的批注本来就读过了，不靠扫字节
    for list in lists {
        candidates.insert(list.at.owner);
        candidates.extend(list.items.iter().filter_map(|item| item.number));
    }
    let mut found = BTreeMap::new();
    for number in candidates {
        if let Some(object) = pdf.object_uncached(number) {
            search(&object, &mut Place::object(number), &mut found);
        }
    }
    found
}

/// `value`（连同里面套着的）里带键的字典记进 `found`。
fn search(value: &PdfObject, place: &mut Place, found: &mut BTreeMap<Place, PdfObject>) {
    if let Some(dict) = value.as_dict() {
        if let Some(mark) = dict.get(KEY.as_bytes()) {
            found.insert(place.clone(), mark.clone());
        }
        for (key, inner) in dict.iter() {
            place.steps.push(Step::key(key));
            search(inner, place, found);
            place.steps.pop();
        }
    } else if let PdfObject::Array(items) = value {
        for (index, inner) in items.iter().enumerate() {
            place.steps.push(Step::Index(index));
            search(inner, place, found);
            place.steps.pop();
        }
    }
}

/// 有放在对象流里、又读不出来的对象。加了密的文件里对象流读写层解不开，看不全就不能改（PDFium 完整存出来的文件
/// 没有对象流）。
fn unreadable_objects(pdf: &PdfDocument) -> bool {
    pdf.live_entries().into_iter().any(|(number, _, location)| {
        matches!(location, EntryLocation::InStream { .. }) && pdf.object(number).is_none()
    })
}

/// 键的值读成 [`Mark`]，认不出来的当什么都没有。`owner`：写着这个字典的对象（加了密的文件按它解）。
fn mark_of(pdf: &PdfDocument, crypt: Option<&Crypt>, owner: u32, value: &PdfObject) -> Mark {
    let (holder, value) = match value {
        &PdfObject::Ref(number, _) => (number, pdf.object(number)),
        other => (owner, Some(other.clone())),
    };
    let Some(PdfObject::Str(mut text)) = value else {
        return Mark::default();
    };
    // 对象流里的字符串不单独加密
    if let Some(crypt) = crypt
        && !pdf.is_compressed(holder)
    {
        text = crypt.decrypt_string(holder, pdf.generation(holder), &text);
    }
    Mark::parse(&text).unwrap_or_default()
}

/// 要从 `/Annots` 里拿掉的批注。
#[derive(Default)]
struct Removal {
    /// 间接批注的对象号。
    numbers: BTreeSet<u32>,
    /// 直接写在数组里的：第几个数组的第几项。
    direct: BTreeSet<(usize, usize)>,
}

/// 带 `D` 的批注，连同它的弹出框和回复（一层一层往下，成环的只算一次）。
fn removal(pdf: &PdfDocument, lists: &[AnnotList], marks: &BTreeMap<Place, Mark>) -> Removal {
    let mut removal = Removal::default();
    // 号 → 跟着它走的项：回复它的、`/Parent` 指着它的弹出框
    let mut followers: BTreeMap<u32, Vec<(usize, usize)>> = BTreeMap::new();
    let mut queue = Vec::new();
    for (l, list) in lists.iter().enumerate() {
        for (i, item) in list.items.iter().enumerate() {
            let Some(dict) = &item.dict else {
                continue;
            };
            if let Some(target) = reference(dict, b"IRT") {
                followers.entry(target).or_default().push((l, i));
            }
            if subtype(dict) == Some(b"Popup".as_slice())
                && let Some(parent) = reference(dict, b"Parent")
            {
                followers.entry(parent).or_default().push((l, i));
            }
            if marks
                .get(&item.place)
                .is_some_and(|mark| mark.deleted.is_some())
            {
                match item.number {
                    Some(number) => queue.push(number),
                    None => {
                        removal.direct.insert((l, i));
                        queue.extend(reference(dict, b"Popup"));
                    }
                }
            }
        }
    }
    while let Some(number) = queue.pop() {
        if !removal.numbers.insert(number) {
            continue;
        }
        if let Some(dict) = pdf.object(number).as_ref().and_then(PdfObject::as_dict) {
            queue.extend(reference(dict, b"Popup"));
        }
        for &(l, i) in followers.get(&number).into_iter().flatten() {
            let item = &lists[l].items[i];
            match item.number {
                Some(follower) => queue.push(follower),
                None => {
                    if removal.direct.insert((l, i))
                        && let Some(dict) = &item.dict
                    {
                        queue.extend(reference(dict, b"Popup"));
                    }
                }
            }
        }
    }
    removal
}

struct Editor<'a> {
    pdf: &'a PdfDocument,
    /// 改过的对象。
    edits: BTreeMap<u32, PdfObject>,
}

impl<'a> Editor<'a> {
    fn new(pdf: &'a PdfDocument) -> Self {
        Self {
            pdf,
            edits: BTreeMap::new(),
        }
    }

    /// `place` 处现在的值（改过的话是改过之后的）。
    fn value(&self, place: &Place) -> Option<PdfObject> {
        match self.edits.get(&place.owner) {
            Some(object) => descend(object, &place.steps).cloned(),
            None => descend(&self.pdf.object(place.owner)?, &place.steps).cloned(),
        }
    }

    /// 解开一层引用。
    fn resolve(&self, value: &PdfObject) -> Option<PdfObject> {
        match value {
            &PdfObject::Ref(number, _) => self.value(&Place::object(number)),
            other => Some(other.clone()),
        }
    }

    /// 从 `place` 往里走一步，那里是引用时换到引用的对象上。
    fn follow(&self, place: &Place, step: Step) -> Place {
        let next = place.child(step);
        match self.value(&next) {
            Some(PdfObject::Ref(number, _)) => Place::object(number),
            _ => next,
        }
    }

    /// 改 `place` 处的值；那里什么也没有时不动。
    fn update(&mut self, place: &Place, change: impl FnOnce(&mut PdfObject)) {
        let object = match self.edits.entry(place.owner) {
            Entry::Occupied(entry) => entry.into_mut(),
            Entry::Vacant(entry) => match self.pdf.object(place.owner) {
                Some(object) if descend(&object, &place.steps).is_some() => entry.insert(object),
                _ => return,
            },
        };
        if let Some(value) = descend_mut(object, &place.steps) {
            change(value);
        }
    }

    fn update_dict(&mut self, place: &Place, change: impl FnOnce(&mut PdfDict)) {
        self.update(place, |value| match value {
            PdfObject::Dict(dict) => change(dict),
            PdfObject::Stream(stream) => change(&mut stream.dict),
            _ => {}
        });
    }

    fn set(&mut self, place: &Place, new: PdfObject) {
        self.update(place, |value| *value = new);
    }

    /// 页字典写在哪。一般是它自己的对象；直接写在 `/Kids` 里的照页树的路径从目录走过去。
    fn page_place(&self, page: &PageInfo) -> Option<Place> {
        if page.number != 0 {
            return Some(Place::object(page.number));
        }
        let (root, _) = self.pdf.trailer_dict().get(b"Root")?.as_ref()?;
        let mut at = self.follow(&Place::object(root), Step::key(b"Pages"));
        for step in &page.path {
            let kids = self.follow(&at, Step::key(b"Kids"));
            at = self.follow(&kids, Step::Index(step.kid));
        }
        Some(at)
    }

    /// 各页的 `/Annots` 数组，几页共用的只列一次。
    fn annot_lists(&self) -> Vec<AnnotList> {
        let mut lists: BTreeMap<Place, AnnotList> = BTreeMap::new();
        for page in walk_pages(self.pdf).into_iter().flatten() {
            let Some(page_place) = self.page_place(&page) else {
                continue;
            };
            let at = self.follow(&page_place, Step::key(b"Annots"));
            let Some(PdfObject::Array(items)) = self.value(&at) else {
                continue;
            };
            lists
                .entry(at.clone())
                .or_insert_with(|| AnnotList {
                    items: items
                        .iter()
                        .enumerate()
                        .map(|(index, item)| self.item(&at, index, item))
                        .collect(),
                    pages: BTreeSet::new(),
                    at,
                })
                .pages
                .insert(page_place);
        }
        lists.into_values().collect()
    }

    fn item(&self, list: &Place, index: usize, value: &PdfObject) -> Item {
        let number = value.as_ref().map(|(number, _)| number);
        Item {
            place: number.map_or_else(|| list.child(Step::Index(index)), Place::object),
            number,
            dict: self
                .resolve(value)
                .and_then(|value| value.as_dict().cloned()),
        }
    }

    /// 照记号收拾一个带键的字典：删掉的 `/F` 改回去，挪过的补齐坐标；键去掉。
    fn settle(&mut self, place: &Place, mark: Mark) {
        match (mark.deleted, mark.moved) {
            (Some(flags), _) => self.update_dict(place, |dict| match flags {
                Some(flags) => dict.set(b"F", PdfObject::Int(flags)),
                None => dict.remove(b"F"),
            }),
            (None, Some((dx, dy))) if (dx, dy) != (0.0, 0.0) => self.shift(place, dx, dy),
            _ => {}
        }
        self.update_dict(place, |dict| dict.remove(KEY.as_bytes()));
    }

    /// 挪过的批注：`/Rect` PDFium 已经挪好，别的坐标和它弹出框的 `/Rect` 跟上。
    fn shift(&mut self, place: &Place, dx: f64, dy: f64) {
        let Some(dict) = self.value(place).and_then(|value| value.as_dict().cloned()) else {
            return;
        };
        let array = |value: &PdfObject| match self.resolve(value) {
            Some(PdfObject::Array(items)) => Some(items),
            _ => None,
        };
        let mut moved: Vec<(&[u8], PdfObject)> = Vec::new();
        for key in [&b"QuadPoints"[..], b"L", b"Vertices", b"CL"] {
            if let Some(points) = dict.get(key).and_then(array) {
                moved.push((key, PdfObject::Array(self.shifted(&points, dx, dy))));
            }
        }
        // 这两个是一串坐标数组
        for key in [&b"InkList"[..], b"Path"] {
            let Some(paths) = dict.get(key).and_then(array) else {
                continue;
            };
            let paths = paths
                .iter()
                .map(|path| match array(path) {
                    Some(points) => PdfObject::Array(self.shifted(&points, dx, dy)),
                    None => path.clone(),
                })
                .collect();
            moved.push((key, PdfObject::Array(paths)));
        }
        // 原来是间接对象的数组换成直接写的，那个对象别处可能还用着，不动它
        self.update_dict(place, |dict| {
            for (key, value) in moved {
                dict.set(key, value);
            }
        });
        let popup = match dict.get(b"Popup") {
            Some(&PdfObject::Ref(number, _)) => Place::object(number),
            Some(PdfObject::Dict(_)) => place.child(Step::key(b"Popup")),
            _ => return,
        };
        // 指着自己的（坏文件）不再挪一遍
        if popup == *place {
            return;
        }
        let rect = self.value(&popup.child(Step::key(b"Rect")));
        if let Some(PdfObject::Array(rect)) = rect.and_then(|rect| self.resolve(&rect)) {
            let rect = PdfObject::Array(self.shifted(&rect, dx, dy));
            self.update_dict(&popup, |dict| dict.set(b"Rect", rect));
        }
    }

    /// 一串坐标：偶数项（从 0 数）加 `dx`、奇数项加 `dy`；不是数的那一项不动。
    fn shifted(&self, points: &[PdfObject], dx: f64, dy: f64) -> Vec<PdfObject> {
        points
            .iter()
            .enumerate()
            .map(|(index, point)| {
                let offset = if index % 2 == 0 { dx } else { dy };
                let Some(number) = self.resolve(point).filter(PdfObject::is_number) else {
                    return point.clone();
                };
                match number.as_f64() {
                    Some(value) if offset != 0.0 => PdfObject::Real(value + offset),
                    _ => number,
                }
            })
            .collect()
    }

    /// 从各页的 `/Annots` 里拿掉 `removal` 里的；一项不剩的去掉这个键。
    fn remove_annots(&mut self, lists: &[AnnotList], removal: &Removal) {
        for (l, list) in lists.iter().enumerate() {
            let keep: Vec<bool> = list
                .items
                .iter()
                .enumerate()
                .map(|(i, item)| {
                    !item
                        .number
                        .is_some_and(|number| removal.numbers.contains(&number))
                        && !removal.direct.contains(&(l, i))
                })
                .collect();
            if keep.iter().all(|&keep| keep) {
                continue;
            }
            // 照现在的数组挑：里面直接写着的批注字典已经收拾过了
            let Some(PdfObject::Array(items)) = self.value(&list.at) else {
                continue;
            };
            let left: Vec<PdfObject> = items
                .into_iter()
                .zip(keep)
                .filter_map(|(item, keep)| keep.then_some(item))
                .collect();
            let empty = left.is_empty();
            self.set(&list.at, PdfObject::Array(left));
            if empty {
                for page in &list.pages {
                    self.update_dict(page, |dict| dict.remove(b"Annots"));
                }
            }
        }
    }

    /// 这几个控件从表单域树里去掉，控件都去掉了的域也去掉（一层一层往上），`/CO` 跟着改。
    fn remove_fields(&mut self, widgets: &BTreeSet<u32>) {
        if widgets.is_empty() {
            return;
        }
        let Some((root, _)) = self
            .pdf
            .trailer_dict()
            .get(b"Root")
            .and_then(PdfObject::as_ref)
        else {
            return;
        };
        let form = self.follow(&Place::object(root), Step::key(b"AcroForm"));
        let fields = self.follow(&form, Step::key(b"Fields"));
        let mut removed = widgets.clone();
        if self.prune(&fields, &mut removed, &mut BTreeSet::new(), 0) {
            self.set(&fields, PdfObject::Array(Vec::new()));
        }
        let order = self.follow(&form, Step::key(b"CO"));
        if let Some(PdfObject::Array(items)) = self.value(&order) {
            let left: Vec<PdfObject> = items
                .iter()
                .filter(|item| {
                    item.as_ref()
                        .is_none_or(|(number, _)| !removed.contains(&number))
                })
                .cloned()
                .collect();
            if left.len() != items.len() {
                self.set(&order, PdfObject::Array(left));
            }
        }
    }

    /// 收拾写在 `place` 处的一串域（或控件）：去掉了的控件、控件都去掉了的域从里面拿掉，这样的域记进 `removed`。
    /// 返回是不是本来有项、现在一项不剩：这时数组不改，整个域都要去掉。
    fn prune(
        &mut self,
        place: &Place,
        removed: &mut BTreeSet<u32>,
        visited: &mut BTreeSet<u32>,
        depth: usize,
    ) -> bool {
        let Some(PdfObject::Array(items)) = self.value(place) else {
            return false;
        };
        let mut keep = Vec::with_capacity(items.len());
        for (index, item) in items.iter().enumerate() {
            keep.push(match *item {
                PdfObject::Ref(number, _) if removed.contains(&number) => false,
                PdfObject::Ref(number, _) if depth < MAX_DEPTH && visited.insert(number) => {
                    let kids = self.follow(&Place::object(number), Step::key(b"Kids"));
                    let emptied = self.prune(&kids, removed, visited, depth + 1);
                    if emptied {
                        removed.insert(number);
                    }
                    !emptied
                }
                PdfObject::Dict(_) if depth < MAX_DEPTH => {
                    let field = place.child(Step::Index(index));
                    let kids = self.follow(&field, Step::key(b"Kids"));
                    !self.prune(&kids, removed, visited, depth + 1)
                }
                _ => true,
            });
        }
        if keep.iter().all(|&keep| keep) {
            return false;
        }
        if keep.iter().all(|&keep| !keep) {
            return true;
        }
        if let Some(PdfObject::Array(items)) = self.value(place) {
            let left = items
                .into_iter()
                .zip(keep)
                .filter_map(|(item, keep)| keep.then_some(item))
                .collect();
            self.set(place, PdfObject::Array(left));
        }
        false
    }

    fn finish(self) -> Result<Option<Vec<u8>>, AnnotsError> {
        if self.edits.is_empty() {
            return Ok(None);
        }
        let mut writer = IncrementalWriter::new(self.pdf);
        for (number, object) in self.edits {
            writer.replace(number, object)?;
        }
        Ok(Some(writer.finish()?))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pdf::crypt::testing::{HANDLERS, Handler, ID, encryption};
    use crate::pdf::reader::tests::{CATALOG, PAGES, build};

    fn page(annots: &str) -> String {
        format!("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Annots {annots} >>")
    }

    /// 1 号目录、2 号页树、3 号页（`/Annots` 照给的写），别的对象照给的。
    fn one_page(annots: &str, objects: &[(u32, &str)]) -> Vec<u8> {
        let page = page(annots);
        let mut all = vec![(1, CATALOG), (2, PAGES), (3, page.as_str())];
        all.extend_from_slice(objects);
        build(&all, "")
    }

    fn run(bytes: &[u8], password: &str) -> Result<Option<Vec<u8>>, AnnotsError> {
        apply(&Arc::new(bytes.to_vec()), password)
    }

    /// 过一遍，查总该成立的几件事：结果读得了、交叉引用不用重建、页数不变、没有对象还带着键、再过一遍什么都不改。
    fn applied(bytes: &[u8], password: &str) -> PdfDocument {
        let out = run(bytes, password).expect("能处理").expect("要改");
        assert!(out.starts_with(bytes), "追加一节增量更新");
        let before = PdfDocument::load(bytes.to_vec()).unwrap();
        let after = PdfDocument::load(out.clone()).unwrap();
        assert!(!after.rebuilt);
        assert_eq!(walk_pages(&after).len(), walk_pages(&before).len());
        for (number, _, _) in after.live_entries() {
            let mut found = BTreeMap::new();
            if let Some(object) = after.object(number) {
                search(&object, &mut Place::object(number), &mut found);
            }
            assert!(found.is_empty(), "{number} 号对象还带着键");
        }
        assert_eq!(run(&out, password).unwrap(), None, "再过一遍什么都不改");
        after
    }

    fn load(bytes: &[u8]) -> PdfDocument {
        PdfDocument::load(bytes.to_vec()).unwrap()
    }

    fn dict(doc: &PdfDocument, number: u32) -> PdfDict {
        doc.object(number).unwrap().as_dict().unwrap().clone()
    }

    fn array(doc: &PdfDocument, value: Option<&PdfObject>) -> Vec<PdfObject> {
        match doc.resolve(value) {
            Some(PdfObject::Array(items)) => items,
            other => panic!("不是数组：{other:?}"),
        }
    }

    /// 这个键的数组里的数（引用解开）。
    fn numbers(doc: &PdfDocument, dict: &PdfDict, key: &[u8]) -> Vec<f64> {
        array(doc, dict.get(key))
            .iter()
            .map(|item| doc.resolve(Some(item)).unwrap().as_f64().unwrap())
            .collect()
    }

    /// 第 `page` 页 `/Annots` 里的对象号（直接写着的记 0）；没有这个键是 `None`。
    fn annots(doc: &PdfDocument, page: usize) -> Option<Vec<u32>> {
        let info = walk_pages(doc).swap_remove(page).unwrap();
        let value = info.dict.get(b"Annots")?;
        Some(
            array(doc, Some(value))
                .iter()
                .map(|item| item.as_ref().map_or(0, |(number, _)| number))
                .collect(),
        )
    }

    /// 第 `page` 页 `/Annots` 的第 `index` 项。
    fn annot(doc: &PdfDocument, page: usize, index: usize) -> PdfDict {
        let info = walk_pages(doc).swap_remove(page).unwrap();
        let item = array(doc, info.dict.get(b"Annots"))[index].clone();
        doc.resolve(Some(&item)).unwrap().as_dict().unwrap().clone()
    }

    fn id_entry() -> String {
        let id: String = ID.iter().map(|byte| format!("{byte:02X}")).collect();
        format!("/ID [<{id}> <{id}>]")
    }

    fn hex(bytes: &[u8]) -> String {
        bytes.iter().map(|byte| format!("{byte:02X}")).collect()
    }

    /// 交叉引用流的文件：`plain` 直接写着，`packed` 装进一条对象流（没压缩；给了 `crypt` 时对象流加密）。
    fn with_object_stream(
        plain: &[(u32, &str)],
        packed: &[(u32, &str)],
        crypt: Option<&Crypt>,
        trailer: &str,
    ) -> Vec<u8> {
        let archive = plain
            .iter()
            .chain(packed)
            .map(|&(number, _)| number)
            .max()
            .unwrap()
            + 1;
        let xref = archive + 1;
        let mut out = b"%PDF-1.7\n".to_vec();
        let mut offsets = BTreeMap::new();
        let mut push = |out: &mut Vec<u8>, number: u32, body: &[u8]| {
            offsets.insert(number, out.len());
            out.extend_from_slice(format!("{number} 0 obj\n").as_bytes());
            out.extend_from_slice(body);
            out.extend_from_slice(b"\nendobj\n");
        };
        for &(number, body) in plain {
            push(&mut out, number, body.as_bytes());
        }
        let (mut header, mut body) = (String::new(), String::new());
        for &(number, object) in packed {
            header.push_str(&format!("{number} {} ", body.len()));
            body.push_str(object);
            body.push('\n');
        }
        let mut data = format!("{header}{body}").into_bytes();
        if let Some(crypt) = crypt {
            data = crypt.encrypt_stream(archive, 0, &data);
        }
        let mut stream = format!(
            "<< /Type /ObjStm /N {} /First {} /Length {} >>\nstream\n",
            packed.len(),
            header.len(),
            data.len()
        )
        .into_bytes();
        stream.extend(data);
        stream.extend_from_slice(b"\nendstream");
        push(&mut out, archive, &stream);
        let start = out.len();
        offsets.insert(xref, start);
        let mut rows = Vec::new();
        for number in 0..=xref {
            let index = packed.iter().position(|&(packed, _)| packed == number);
            let (kind, second, third) = match (offsets.get(&number), index) {
                (Some(&offset), _) => (1u8, offset as u32, 0u8),
                (None, Some(index)) => (2, archive, index as u8),
                (None, None) => (0, 0, 0),
            };
            rows.push(kind);
            rows.extend_from_slice(&second.to_be_bytes());
            rows.push(third);
        }
        out.extend_from_slice(
            format!(
                "{xref} 0 obj\n<< /Type /XRef /Size {} /W [1 4 1] /Root 1 0 R {trailer} /Length {} >>\nstream\n",
                xref + 1,
                rows.len()
            )
            .as_bytes(),
        );
        out.extend(rows);
        out.extend_from_slice(
            format!("\nendstream\nendobj\nstartxref\n{start}\n%%EOF\n").as_bytes(),
        );
        out
    }

    #[test]
    fn marks_from_the_contract_round_trip() {
        let mark = |moved, deleted| Mark { moved, deleted };
        for (text, expected) in [
            ("M 12.5 -3", mark(Some((12.5, -3.0)), None)),
            ("D 4", mark(None, Some(Some(4)))),
            ("D -", mark(None, Some(None))),
            ("M 0.25 100 D 28", mark(Some((0.25, 100.0)), Some(Some(28)))),
            ("", Mark::default()),
        ] {
            assert_eq!(Mark::parse(text.as_bytes()), Some(expected), "{text}");
            assert_eq!(expected.to_string(), text);
        }
    }

    #[test]
    fn marks_accept_loose_spellings_and_reject_the_rest() {
        for (text, moved) in [
            ("M .5 3.", (0.5, 3.0)),
            ("M +1 -0", (1.0, 0.0)),
            ("  M   -.25  +2.  ", (-0.25, 2.0)),
        ] {
            let mark = Mark::parse(text.as_bytes()).expect(text);
            assert_eq!(mark.moved, Some(moved), "{text}");
            assert_eq!(mark.deleted, None);
        }
        for (text, flags) in [("D +4", Some(4)), ("D   -", None), ("D 004", Some(4))] {
            let mark = Mark::parse(text.as_bytes()).expect(text);
            assert_eq!(mark.deleted, Some(flags), "{text}");
        }
        assert_eq!(Mark::parse(b"   "), Some(Mark::default()));
        for text in [
            "x",
            "M",
            "M 1",
            "M 1 2 3",
            "M a 2",
            "M 1e3 2",
            "M 1 2e-3",
            "M inf 0",
            "M nan 0",
            "M . 1",
            "M 1.2.3 0",
            "M --1 0",
            "M +-1 0",
            "M - 0",
            "D",
            "D x",
            "D 4.5",
            "D --",
            "D 4 M 1 2",
            "M 1 2 D",
            "M 1 2 M 1 2",
            "D 4 5",
            "D 4 D 4",
            "m 1 2",
            "M\t1\t2",
            "M 1 2D 4",
            "M1 2",
        ] {
            assert_eq!(Mark::parse(text.as_bytes()), None, "{text}");
        }
    }

    #[test]
    fn tiny_and_huge_moves_are_written_without_exponents() {
        for (moved, text) in [
            ((0.000_000_1, -0.000_000_1), "M 0 0"),
            ((-0.0, 0.0), "M 0 0"),
            ((0.000_001, -0.000_002), "M 0.000001 -0.000002"),
            (
                (1e20, -123_456_789.125),
                "M 100000000000000000000 -123456789.125",
            ),
            ((100.0, 1.5), "M 100 1.5"),
            ((f64::NAN, f64::INFINITY), "M 0 0"),
        ] {
            let mark = Mark {
                moved: Some(moved),
                deleted: None,
            };
            assert_eq!(mark.to_string(), text);
            assert!(Mark::parse(text.as_bytes()).is_some(), "{text}");
        }
    }

    #[test]
    fn files_without_marks_are_left_alone() {
        let plain = one_page("[4 0 R]", &[(4, "<< /Subtype /Square /Rect [0 0 1 1] >>")]);
        assert_eq!(run(&plain, "").unwrap(), None);
        // 字节里提到了这个名字，但没有哪个字典带着它
        let text = one_page(
            "[4 0 R]",
            &[(4, "<< /Subtype /Square /Contents (MagAnnot) >>")],
        );
        assert!(mentioned(&text));
        assert_eq!(run(&text, "").unwrap(), None);
    }

    #[test]
    fn marks_that_change_nothing_only_lose_the_key() {
        for value in [
            "()",
            "(nonsense)",
            "(M 0 0)",
            "(M 0 -0)",
            "(M 1e5 0)",
            "/Name",
            "12",
            "5 0 R",
        ] {
            let annot = format!(
                "<< /Type /Annot /Subtype /Line /Rect [0 0 1 1] /L [1 2 3 4] /F 4 /MagAnnot {value} >>"
            );
            let bytes = one_page("[4 0 R]", &[(4, &annot), (5, "(M 0 0)")]);
            let before = load(&bytes);
            let doc = applied(&bytes, "");
            let mut expected = dict(&before, 4);
            expected.remove(KEY.as_bytes());
            assert_eq!(dict(&doc, 4), expected, "{value}");
            for number in [1, 2, 3, 5] {
                assert_eq!(doc.object(number), before.object(number), "{value}");
            }
        }
    }

    #[test]
    fn moving_shifts_the_other_coordinates_and_the_popup() {
        let highlight = "<< /Type /Annot /Subtype /Highlight /Rect [20 20 60 40] \
             /QuadPoints [1 2 3 4 (x) 6 12 0 R 8] /RD [1 1 1 1] /AP << /N 14 0 R >> \
             /Popup 9 0 R /MagAnnot (M 10 -5) >>";
        let line = "<< /Type /Annot /Subtype /Line /Rect [0 0 1 1] /L 10 0 R /LL 5 /CO [1 2] \
             /Popup << /Subtype /Popup /Rect [0 0 1 1] >> /MagAnnot (M 10 -5) >>";
        let polygon = "<< /Type /Annot /Subtype /Polygon /Rect [0 0 1 1] \
             /Vertices [0 0 10.25 0] /MagAnnot (M 0.5 -0.25) >>";
        let callout = "<< /Type /Annot /Subtype /FreeText /Rect [0 0 1 1] /CL [1 1 2 2 3 3] \
             /BS << /W 2 >> /MagAnnot (M 10 -5) >>";
        let ink = "<< /Type /Annot /Subtype /Ink /Rect [0 0 1 1] /InkList [[1 1 2 2] 11 0 R 7] \
             /MagAnnot (M 10 -5) >>";
        let path = "<< /Type /Annot /Subtype /PolyLine /Rect [0 0 1 1] \
             /Path [[1 1] [2 2 3 3 4 4]] /MagAnnot (M 10 -5) >>";
        let bytes = one_page(
            "[4 0 R 5 0 R 6 0 R 7 0 R 8 0 R 9 0 R 13 0 R]",
            &[
                (4, highlight),
                (5, line),
                (6, polygon),
                (7, callout),
                (8, ink),
                (
                    9,
                    "<< /Subtype /Popup /Rect [100 100 150 130] /Parent 4 0 R >>",
                ),
                (10, "[0 0 50 50]"),
                (11, "[7 7 8 8]"),
                (12, "100"),
                (13, path),
                (
                    14,
                    "<< /Subtype /Form /BBox [0 0 40 20] /Length 0 >>\nstream\n\nendstream",
                ),
            ],
        );
        let before = load(&bytes);
        let doc = applied(&bytes, "");
        assert_eq!(annots(&doc, 0), annots(&before, 0));

        let highlight = dict(&doc, 4);
        let quads = array(&doc, highlight.get(b"QuadPoints"));
        assert_eq!(quads[4], PdfObject::Str(b"x".to_vec()));
        let rest: Vec<f64> = quads.iter().filter_map(PdfObject::as_f64).collect();
        assert_eq!(rest, [11.0, -3.0, 13.0, -1.0, 1.0, 110.0, 3.0]);
        for key in [&b"Rect"[..], b"RD", b"AP", b"Popup"] {
            assert_eq!(highlight.get(key), dict(&before, 4).get(key));
        }
        assert_eq!(doc.object(14), before.object(14));
        assert_eq!(
            numbers(&doc, &dict(&doc, 9), b"Rect"),
            [110.0, 95.0, 160.0, 125.0]
        );

        let line = dict(&doc, 5);
        assert!(matches!(line.get(b"L"), Some(PdfObject::Array(_))));
        assert_eq!(numbers(&doc, &line, b"L"), [10.0, -5.0, 60.0, 45.0]);
        assert_eq!(doc.object(10), before.object(10), "原来的数组没动");
        for key in [&b"Rect"[..], b"LL", b"CO"] {
            assert_eq!(line.get(key), dict(&before, 5).get(key));
        }
        let Some(PdfObject::Dict(popup)) = line.get(b"Popup") else {
            panic!("直接写着的弹出框")
        };
        assert_eq!(numbers(&doc, popup, b"Rect"), [10.0, -5.0, 11.0, -4.0]);

        assert_eq!(
            numbers(&doc, &dict(&doc, 6), b"Vertices"),
            [0.5, -0.25, 10.75, -0.25]
        );
        let callout = dict(&doc, 7);
        assert_eq!(
            numbers(&doc, &callout, b"CL"),
            [11.0, -4.0, 12.0, -3.0, 13.0, -2.0]
        );
        assert_eq!(callout.get(b"BS"), dict(&before, 7).get(b"BS"));

        let paths = |doc: &PdfDocument, dict: &PdfDict, key: &[u8]| -> Vec<Vec<f64>> {
            array(doc, dict.get(key))
                .iter()
                .map(|path| match path {
                    PdfObject::Array(points) => {
                        points.iter().filter_map(PdfObject::as_f64).collect()
                    }
                    other => vec![-other.as_f64().unwrap()],
                })
                .collect()
        };
        // 不是数组的那一项（7）不动
        assert_eq!(
            paths(&doc, &dict(&doc, 8), b"InkList"),
            [
                vec![11.0, -4.0, 12.0, -3.0],
                vec![17.0, 2.0, 18.0, 3.0],
                vec![-7.0]
            ]
        );
        assert_eq!(doc.object(11), before.object(11));
        assert_eq!(
            paths(&doc, &dict(&doc, 13), b"Path"),
            [vec![11.0, -4.0], vec![12.0, -3.0, 13.0, -2.0, 14.0, -1.0]]
        );
    }

    #[test]
    fn deleted_annotations_are_taken_out_of_every_annots_array() {
        let direct = "<< /Type /Annot /Subtype /Square /Rect [0 0 1 1] /F 2 /MagAnnot (D -) >>";
        let first = page(&format!("[4 0 R 5 0 R {direct} 6 0 R]"));
        let bytes = build(
            &[
                (1, CATALOG),
                (2, "<< /Type /Pages /Kids [3 0 R 8 0 R] /Count 2 >>"),
                (3, &first),
                (4, "<< /Subtype /Square /F 6 /MagAnnot (D 4) >>"),
                (5, "<< /Subtype /Square /F 2 /MagAnnot (D -) >>"),
                (6, "<< /Subtype /Square /F 4 >>"),
                (
                    7,
                    "<< /Subtype /Line /L [0 0 5 5] /F 6 /MagAnnot (M 5 5 D 4) >>",
                ),
                (8, &page("10 0 R")),
                (10, "[7 0 R]"),
            ],
            "",
        );
        let before = load(&bytes);
        let doc = applied(&bytes, "");
        assert_eq!(annots(&doc, 0), Some(vec![6]));
        assert_eq!(annots(&doc, 1), None, "一个不剩就去掉 /Annots");
        assert_eq!(doc.object(10), Some(PdfObject::Array(Vec::new())));
        assert_eq!(dict(&doc, 4).get(b"F"), Some(&PdfObject::Int(4)));
        assert_eq!(dict(&doc, 5).get(b"F"), None);
        assert_eq!(dict(&doc, 6), dict(&before, 6));
        // 又挪又删的照删除处理
        assert_eq!(dict(&doc, 7).get(b"F"), Some(&PdfObject::Int(4)));
        assert_eq!(numbers(&doc, &dict(&doc, 7), b"L"), [0.0, 0.0, 5.0, 5.0]);
    }

    #[test]
    fn popups_and_replies_follow_the_deleted_annotation() {
        let direct = "<< /Subtype /Text /IRT 9 0 R /Popup 14 0 R >>";
        let bytes = one_page(
            &format!(
                "[9 0 R 4 0 R 5 0 R 6 0 R 7 0 R 8 0 R 10 0 R 11 0 R 12 0 R {direct} 14 0 R 15 0 R 16 0 R]"
            ),
            &[
                (4, "<< /Subtype /Text /Popup 5 0 R /MagAnnot (D -) >>"),
                (5, "<< /Subtype /Popup /Parent 4 0 R >>"),
                (6, "<< /Subtype /Popup /Parent 4 0 R >>"),
                (7, "<< /Subtype /Text /IRT 4 0 R /Popup 8 0 R >>"),
                (8, "<< /Subtype /Popup >>"),
                // 回复的回复，写在回复前面
                (9, "<< /Subtype /Text /IRT 7 0 R >>"),
                (10, "<< /Subtype /Popup /Parent 9 0 R >>"),
                (11, "<< /Subtype /Text /Popup 12 0 R >>"),
                (12, "<< /Subtype /Popup /Parent 11 0 R >>"),
                (14, "<< /Subtype /Popup >>"),
                (15, "<< /Subtype /Square /Parent 4 0 R >>"),
                (16, "<< /Subtype /Text /IRT 11 0 R >>"),
            ],
        );
        let before = load(&bytes);
        let doc = applied(&bytes, "");
        assert_eq!(annots(&doc, 0), Some(vec![11, 12, 15, 16]));
        for number in [5, 6, 7, 8, 9, 10, 11, 12, 14, 15, 16] {
            assert_eq!(doc.object(number), before.object(number), "{number}");
        }
    }

    #[test]
    fn widgets_leave_the_field_tree() {
        let widget = |parent: u32, mark: &str| {
            format!("<< /Subtype /Widget /Parent {parent} 0 R /F 6 {mark} >>")
        };
        let (six, seven) = (widget(5, "/MagAnnot (D -)"), widget(5, ""));
        let (ten, eleven) = (widget(9, "/MagAnnot (D 4)"), widget(9, "/MagAnnot (D 4)"));
        let page = page("[4 0 R 6 0 R 7 0 R 10 0 R 11 0 R 12 0 R 13 0 R]");
        let bytes = build(
            &[
                (1, "<< /Type /Catalog /Pages 2 0 R /AcroForm 20 0 R >>"),
                (2, PAGES),
                (3, &page),
                (
                    4,
                    "<< /Subtype /Widget /FT /Tx /T (a) /F 6 /MagAnnot (D 4) >>",
                ),
                (5, "<< /FT /Btn /T (b) /Kids [6 0 R 7 0 R] >>"),
                (6, &six),
                (7, &seven),
                (8, "<< /T (c) /Kids [9 0 R] >>"),
                (
                    9,
                    "<< /FT /Tx /T (d) /Parent 8 0 R /Kids [10 0 R 11 0 R] >>",
                ),
                (10, &ten),
                (11, &eleven),
                (12, "<< /Subtype /Widget /FT /Tx /T (e) /F 4 >>"),
                // 不在域树里的孤儿控件
                (13, "<< /Subtype /Widget /F 6 /MagAnnot (D 4) >>"),
                (
                    20,
                    "<< /Fields [4 0 R 5 0 R 8 0 R 12 0 R] /CO [4 0 R 9 0 R 8 0 R 5 0 R 12 0 R] \
                     /DA (/Helv 0 Tf) >>",
                ),
            ],
            "",
        );
        let before = load(&bytes);
        let doc = applied(&bytes, "");
        assert_eq!(annots(&doc, 0), Some(vec![7, 12]));
        let form = dict(&doc, 20);
        let refs = |items: &[u32]| {
            Some(PdfObject::Array(
                items.iter().map(|&n| PdfObject::Ref(n, 0)).collect(),
            ))
        };
        assert_eq!(form.get(b"Fields").cloned(), refs(&[5, 12]));
        assert_eq!(form.get(b"CO").cloned(), refs(&[5, 12]));
        assert_eq!(form.get(b"DA"), dict(&before, 20).get(b"DA"));
        assert_eq!(dict(&doc, 5).get(b"Kids").cloned(), refs(&[7]));
        for number in [1, 12] {
            assert_eq!(doc.object(number), before.object(number));
        }
    }

    #[test]
    fn field_arrays_written_inline_or_as_objects_are_both_pruned() {
        let deleted = "<< /Subtype /Widget /MagAnnot (D -) >>";
        let page = page("[4 0 R 6 0 R 24 0 R 25 0 R 26 0 R]");
        let bytes = build(
            &[
                (
                    1,
                    "<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields 21 0 R /CO 22 0 R >> >>",
                ),
                (2, PAGES),
                (3, &page),
                (4, deleted),
                (5, "<< /T (a) /Kids 23 0 R >>"),
                (6, deleted),
                (
                    21,
                    "[5 0 R << /T (x) /Kids [24 0 R 25 0 R] >> << /T (y) /Kids [26 0 R] >>]",
                ),
                (22, "[5 0 R]"),
                (23, "[4 0 R 6 0 R]"),
                (24, "<< /Subtype /Widget >>"),
                (25, deleted),
                (26, deleted),
            ],
            "",
        );
        let doc = applied(&bytes, "");
        assert_eq!(annots(&doc, 0), Some(vec![24]));
        let fields = array(&doc, Some(&PdfObject::Ref(21, 0)));
        let [PdfObject::Dict(x)] = &fields[..] else {
            panic!("只剩直接写着的 x：{fields:?}")
        };
        assert_eq!(
            x.get(b"Kids"),
            Some(&PdfObject::Array(vec![PdfObject::Ref(24, 0)]))
        );
        assert_eq!(array(&doc, Some(&PdfObject::Ref(22, 0))), Vec::new());
    }

    #[test]
    fn widgets_in_a_file_without_a_form_are_only_taken_off_the_page() {
        let direct = "<< /Subtype /Widget /F 2 /MagAnnot (D -) >>";
        let bytes = one_page(
            &format!("[4 0 R {direct}]"),
            &[(4, "<< /Subtype /Widget /F 6 /MagAnnot (D 4) >>")],
        );
        let before = load(&bytes);
        let doc = applied(&bytes, "");
        assert_eq!(annots(&doc, 0), None);
        assert_eq!(doc.object(1), before.object(1));
    }

    #[test]
    fn marked_dictionaries_off_the_pages_only_lose_the_key() {
        let page = page("[4 0 R]");
        let bytes = build(
            &[
                (
                    1,
                    "<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [9 0 R] >> >>",
                ),
                (2, PAGES),
                (3, &page),
                (4, "<< /Subtype /Square /MagAnnot () >>"),
                (9, "<< /Subtype /Widget /F 6 /MagAnnot (D 4) >>"),
                (
                    10,
                    "<< /Stuff << /Inner [<< /L [0 0 1 1] /MagAnnot (M 1 1) >>] >> >>",
                ),
            ],
            "",
        );
        let before = load(&bytes);
        let doc = applied(&bytes, "");
        let mut expected = dict(&before, 9);
        expected.remove(KEY.as_bytes());
        assert_eq!(dict(&doc, 9), expected);
        assert_eq!(doc.object(1), before.object(1));
        let inner = dict(&doc, 10);
        let Some(PdfObject::Dict(stuff)) = inner.get(b"Stuff") else {
            panic!("Stuff")
        };
        let [PdfObject::Dict(line)] = &array(&doc, stuff.get(b"Inner"))[..] else {
            panic!("Inner")
        };
        assert_eq!(numbers(&doc, line, b"L"), [0.0, 0.0, 1.0, 1.0]);
    }

    #[test]
    fn an_annotation_on_several_pages_is_handled_once() {
        let pages = "<< /Type /Pages /Kids [3 0 R 8 0 R 9 0 R] /Count 3 >>";
        let first = page("[5 0 R]");
        let shared = page("10 0 R");
        let bytes = build(
            &[
                (1, CATALOG),
                (2, pages),
                (3, &first),
                (
                    5,
                    "<< /Subtype /Line /L [0 0 10 10] /Popup 7 0 R /MagAnnot (M 1 2) >>",
                ),
                (6, "<< /Subtype /Square /MagAnnot (D -) >>"),
                (7, "<< /Subtype /Popup /Rect [0 0 5 5] >>"),
                (8, &shared),
                (9, &shared),
                (10, "[5 0 R 6 0 R]"),
            ],
            "",
        );
        let doc = applied(&bytes, "");
        assert_eq!(numbers(&doc, &dict(&doc, 5), b"L"), [1.0, 2.0, 11.0, 12.0]);
        assert_eq!(numbers(&doc, &dict(&doc, 7), b"Rect"), [1.0, 2.0, 6.0, 7.0]);
        for page in 0..3 {
            assert_eq!(annots(&doc, page), Some(vec![5]), "第 {page} 页");
        }
    }

    #[test]
    fn broken_files_do_not_crash() {
        let pages = "<< /Type /Pages /Kids [3 0 R 8 0 R 9 0 R] /Count 3 >>";
        let first = page("[null 12 99 0 R (x) 4 0 R 5 0 R 6 0 R 7 0 R 13 0 R 12 0 R]");
        let (second, third) = (page("<< /Not /Array >>"), page("42"));
        let bytes = build(
            &[
                (
                    1,
                    "<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [10 0 R] >> >>",
                ),
                (2, pages),
                (3, &first),
                // 没有 /Subtype；弹出框和回复成环
                (4, "<< /Popup 5 0 R /MagAnnot (D -) >>"),
                (5, "<< /Subtype /Popup /IRT 6 0 R >>"),
                (
                    6,
                    "<< /IRT 5 0 R /QuadPoints /Nope /InkList [1 2] /MagAnnot (M 1 1) >>",
                ),
                (7, "<< /Popup 7 0 R /IRT 7 0 R /MagAnnot (D 4) >>"),
                (8, &second),
                (9, &third),
                // 域树成环
                (10, "<< /Kids [11 0 R] >>"),
                (11, "<< /Kids [10 0 R 12 0 R] >>"),
                (12, "<< /Subtype /Widget /MagAnnot (D -) >>"),
                // 弹出框指着自己
                (
                    13,
                    "<< /Subtype /Line /L [0 0 1 1] /Rect [0 0 1 1] /Popup 13 0 R /MagAnnot (M 1 1) >>",
                ),
            ],
            "",
        );
        let before = load(&bytes);
        let doc = applied(&bytes, "");
        let info = walk_pages(&doc).swap_remove(0).unwrap();
        let left = array(&doc, info.dict.get(b"Annots"));
        assert_eq!(
            left,
            [
                PdfObject::Null,
                PdfObject::Int(12),
                PdfObject::Ref(99, 0),
                PdfObject::Str(b"x".to_vec()),
                PdfObject::Ref(13, 0),
            ]
        );
        for number in [8, 9] {
            assert_eq!(doc.object(number), before.object(number));
        }
        assert_eq!(
            dict(&doc, 6).get(b"QuadPoints"),
            dict(&before, 6).get(b"QuadPoints")
        );
        assert_eq!(numbers(&doc, &dict(&doc, 6), b"InkList"), [1.0, 2.0]);
        assert_eq!(numbers(&doc, &dict(&doc, 13), b"L"), [1.0, 1.0, 2.0, 2.0]);
        assert_eq!(
            numbers(&doc, &dict(&doc, 13), b"Rect"),
            [0.0, 0.0, 1.0, 1.0]
        );
        assert_eq!(
            dict(&doc, 11).get(b"Kids"),
            Some(&PdfObject::Array(vec![PdfObject::Ref(10, 0)]))
        );
    }

    #[test]
    fn very_deep_field_trees_stop_at_the_limit() {
        let depth = MAX_DEPTH as u32 + 20;
        let fields: Vec<String> = (0..depth)
            .map(|i| format!("<< /Kids [{} 0 R] >>", 101 + i))
            .collect();
        let widget = 100 + depth;
        let page = page(&format!("[{widget} 0 R]"));
        let mut objects = vec![
            (
                1,
                "<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [100 0 R] >> >>",
            ),
            (2, PAGES),
            (3, page.as_str()),
            (widget, "<< /Subtype /Widget /MagAnnot (D -) >>"),
        ];
        objects.extend((100..).zip(fields.iter().map(String::as_str)));
        let doc = applied(&build(&objects, ""), "");
        assert_eq!(annots(&doc, 0), None);
    }

    #[test]
    fn pages_written_inside_the_page_tree_are_edited_there() {
        let pages = "<< /Type /Pages /Count 1 /Kids \
             [<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Annots [3 0 R] >>] >>";
        let bytes = build(
            &[
                (1, CATALOG),
                (2, pages),
                (3, "<< /Subtype /Square /F 2 /MagAnnot (D -) >>"),
            ],
            "",
        );
        let doc = applied(&bytes, "");
        assert_eq!(annots(&doc, 0), None);
        assert_eq!(dict(&doc, 3).get(b"F"), None);
    }

    #[test]
    fn encrypted_files_are_edited_without_touching_the_other_strings() {
        for handler in HANDLERS {
            let (encrypt, crypt) = encryption(handler, "user", "owner");
            let sealed = |number: u32, text: &str| crypt.encrypt_string(number, 0, text.as_bytes());
            let written = |number: u32, text: &str| hex(&sealed(number, text));
            // 直接写在页的 /Annots 里的批注，字符串按页对象加密
            let direct = format!(
                "<< /Subtype /Line /L [0 0 1 1] /Contents <{}> /MagAnnot <{}> >>",
                written(3, "direct"),
                written(3, "M 3 4")
            );
            let page = page(&format!("[4 0 R {direct}]"));
            let deleted = format!(
                "<< /Subtype /Text /F 2 /Contents <{}> /MagAnnot <{}> >>",
                written(4, "gone"),
                written(4, "D -")
            );
            let other = format!("<< /Title <{}> >>", written(5, "other"));
            let bytes = build(
                &[
                    (1, CATALOG),
                    (2, PAGES),
                    (3, &page),
                    (4, &deleted),
                    (5, &other),
                    (6, &encrypt),
                ],
                &format!("/Encrypt 6 0 R {}", id_entry()),
            );
            for wrong in ["", "wrong"] {
                assert!(
                    matches!(run(&bytes, wrong), Err(AnnotsError::Crypt)),
                    "{handler:?}"
                );
            }
            for password in ["user", "owner"] {
                let doc = applied(&bytes, password);
                assert!(Crypt::open(&doc, password).is_some(), "{handler:?}");
                assert_eq!(annots(&doc, 0), Some(vec![0]), "{handler:?}");
                let line = annot(&doc, 0, 0);
                assert_eq!(numbers(&doc, &line, b"L"), [3.0, 4.0, 4.0, 5.0]);
                assert_eq!(
                    line.get(b"Contents"),
                    Some(&PdfObject::Str(sealed(3, "direct"))),
                    "{handler:?}"
                );
                let gone = dict(&doc, 4);
                assert_eq!(gone.get(b"F"), None);
                assert_eq!(
                    gone.get(b"Contents"),
                    Some(&PdfObject::Str(sealed(4, "gone")))
                );
                assert_eq!(
                    dict(&doc, 5).get(b"Title"),
                    Some(&PdfObject::Str(sealed(5, "other")))
                );
            }
        }
    }

    #[test]
    fn dictionaries_inside_object_streams_are_found_and_written_back() {
        let direct = "<< /Subtype /Square /F 2 /MagAnnot (D -) >>";
        let page = page(&format!("[4 0 R {direct} 5 0 R]"));
        let bytes = with_object_stream(
            &[(1, CATALOG), (2, PAGES)],
            &[
                (3, &page),
                (4, "<< /Subtype /Line /L [0 0 1 1] /MagAnnot (M 1 1) >>"),
                (5, "<< /Subtype /Square /F 6 /MagAnnot (D 4) >>"),
                // 不在任何页上
                (6, "<< /Subtype /Square /MagAnnot () >>"),
            ],
            None,
            "",
        );
        assert!(load(&bytes).is_compressed(3));
        let doc = applied(&bytes, "");
        assert!(doc.is_compressed(3));
        assert_eq!(annots(&doc, 0), Some(vec![4]));
        assert_eq!(numbers(&doc, &dict(&doc, 4), b"L"), [1.0, 1.0, 2.0, 2.0]);
        assert_eq!(dict(&doc, 5).get(b"F"), Some(&PdfObject::Int(4)));
    }

    #[test]
    fn encrypted_files_with_unreadable_objects_are_refused() {
        let (encrypt, crypt) = encryption(Handler::Rc4, "", "owner");
        let annot = format!(
            "<< /Subtype /Square /MagAnnot <{}> >>",
            hex(&crypt.encrypt_string(4, 0, b"D -"))
        );
        let page = page("[4 0 R]");
        let bytes = with_object_stream(
            &[
                (1, CATALOG),
                (2, PAGES),
                (3, &page),
                (4, &annot),
                (5, &encrypt),
            ],
            &[(6, "<< /Subtype /Popup >>")],
            Some(&crypt),
            &format!("/Encrypt 5 0 R {}", id_entry()),
        );
        assert!(matches!(run(&bytes, ""), Err(AnnotsError::ObjectStreams)));
    }
}
