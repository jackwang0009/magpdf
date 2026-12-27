//! 复制、粘贴、复制对象（《接口协议》6.5 `clipboard.copy`、`edit.paste`、`edit.duplicate`）。
//!
//! 复制：把这一页单独导出一份，只留选中的对象（其余摘掉），留下的都标记改过——它们所在的内容流照对象整条重写，
//! 不靠别的流里的状态——生成内容流，另存成一页的 PDF 放在内存里。字体、图像、颜色空间、图形状态字典跟着走，原来的
//! 文档以后改成什么样、关不关都不受影响。这一页要和原页面上只画这几个对象画得一样，颜色、图形状态、文字状态逐个
//! 对得上，否则不复制。
//!
//! 粘贴：把剪贴板那一页的内容整个套一层 `q 矩阵 cm … Q`：挪到要放的位置；两页转的角度不一样时一起转，显示出来和
//! 原来一个朝向。套在内容外面，而不是解析完逐个对象乘矩阵：剪切、软蒙版跟着一起摆（逐个乘矩阵时软蒙版留在原地）。
//! 图案按页面默认坐标摆放、不跟 `cm` 走，图案自己的矩阵另乘一次。前面垫上和目标页内容流条数一样多的流，解析出来的
//! 对象记着的流序号就排在目标页原有内容后面，生成时原来的流一个字节也不动。对象经 [`Document::take_objects`] 搬过来，
//! 只留本软件自己的标记内容（名字带上，锁不带；整组复制的编组换新的 `/ID`，只复制了一部分的组去掉），接在页面最上层。
//!
//! 接上以后核对：原来的内容流没变、用得着的资源没少；新加对象的颜色、图形状态、文字状态和套了矩阵的剪贴板页一样；
//! 画出来和剪贴板页按摆放矩阵对过去一样。对不上就整步撤回。原来内容末尾漏到后面的状态（虚线、字距）让画面对不上时，
//! 给原来的内容套一层 `q … Q` 再试一次——只在这一页还没改过时这样做（套了以后流序号后移，撤销记录里摘下来的对象会插
//! 错地方）。
//!
//! PDFium 生成内容流时会从页面资源里删掉页面对象没记着的字体、图像、图形状态。没带自己资源的内容组借用页面资源的，
//! 粘之前就拒绝；前面生成的流开头那个默认图形状态被删掉的，存盘时补回去（见 [`crate::save`]）。

use std::collections::{BTreeSet, HashSet};
use std::ops::Range;
use std::sync::Arc;

use magpdf_components::template::Vars;
use magpdf_content::PdfDocument;
use magpdf_content::content::Content;
use magpdf_content::content::parser::{Element, StreamParser, name_decode};
use magpdf_content::map::ops::{OpDiff, compare_pages};
use magpdf_content::map::{DocResources, MappedObject, PageMap, map_content, map_page};
use magpdf_content::pdf::closure::{Closure, Limits};
use magpdf_content::pdf::noprint;
use magpdf_content::pdf::object::{PdfDict, PdfObject, PdfStreamRef, encode_name};
use magpdf_content::pdf::pages::{PageInfo, walk_pages};
use magpdf_content::pdf::writer::IncrementalWriter;
use pdfium_sys::{
    Bitmap, ClipBoxes, ClipPoint, Document, HiddenObjects, LayerFilter, Library, Matrix, Page,
    PageGeometry, PageObject, Rect, RenderOptions, SaveFlags, render_with_matrix,
};

use super::grouping::{GROUP_MARK, complete_groups, drop_print_layer, paste_marks};
use super::repaint::{painted_keys, same_color};
use super::{
    Atom, Change, ChangeLog, EditError, Groups, KEPT_PAGES, Labels, Meta, ObjectId, PageView,
    Result, SHAPE_MARK, Session, fidelity_render, page_ids, page_metas, summary, union,
};
use crate::component::{self, ComponentSpec, FIELD_NAME_MARK, TAB_MARK};
use crate::image_component;
use crate::ocr_layer::{self, is_ocr_layer};
use crate::overlay::is_backdrop;
use crate::scan_page::concat;
use crate::serial_component;

/// 剪贴板里最多放这么大（单页 PDF 的字节数）。
const MAX_BYTES: usize = 256 << 20;
/// 摆放矩阵里面多套几层 `q`：剪贴板内容里有多出来的 `Q` 时，弹掉的是这几层，矩阵还在。
const GUARD: usize = 16;
/// 两张画面上超过容差、又在对方 3×3 邻域里找不到差不多颜色的像素最多这么多个。
const MAX_MISMATCH: usize = 16;
/// 画面比对时每个通道差这么多以内算一样（按预乘后的颜色）。
const TOLERANCE: u8 = 24;
/// 剪切路径的点差这么多以内算一样（pt）。
const CLIP_TOLERANCE: f32 = 0.05;
/// 图层字典最多引用这么多东西。
const LAYER_LIMITS: Limits = Limits {
    objects: 256,
    depth: 16,
    bytes: 1 << 20,
};

const CHANGED: &str = "复制后外观会变，不能复制这几个对象";
const TOO_BIG: &str = "选中的内容太大，不能复制";
const OCR_TEXT: &str = "识别出的文字层不能复制";
const APART: &str = "只能复制同一页上的对象";
const SERIAL: &str = "这一页已经有序号组件了，一页只能放一个";
const NO_LAYER: &str = "这几个对象在图层里，目标页上没有这个图层，只能粘回原来那一页";
const OWN_LAYER: &str = "这几个对象自带图层设置，在本文档里复制会脱离图层，不能复制";

fn argument(message: &str) -> EditError {
    EditError::Argument(message.to_owned())
}

fn changed() -> EditError {
    argument(CHANGED)
}

/// 几对名字：图层属性名和图层字典的内容，或者原名和新名。
type Pairs = Vec<(Vec<u8>, Vec<u8>)>;

/// 复制出来的对象。和原来的文档没有关系了：原文件改了、关了都照样能粘。
pub struct Clipboard {
    /// 单页 PDF：原来那一页只留下选中的对象。
    data: Arc<Vec<u8>>,
    /// 几个对象
    count: usize,
    /// 外框（看得见的部分），复制时原页面的 PDF 用户空间
    bounds: Rect,
    /// 复制时原页面的旋转、可见区域
    geometry: PageGeometry,
    /// 从哪份文档复制的（[`Session`] 的编号）
    source: u64,
    /// 内容里按页面资源名字引用的图层：名字和图层字典的内容。
    layers: Pairs,
    /// 有对象自己带着图层设置（图像、表单字典上的 `/OC`，或者表单里面的图层）。
    own_layers: bool,
    /// 里面有序号组件时它给出的变量。
    serial: Option<Vars>,
    /// 整组复制了的编组的 `/ID`：粘出来编成新的一组。
    groups: BTreeSet<String>,
}

impl Clipboard {
    /// 几个对象。
    pub fn count(&self) -> usize {
        self.count
    }

    /// 外框（看得见的部分），原页面的 PDF 用户空间。
    pub fn bounds(&self) -> Rect {
        self.bounds
    }
}

impl std::fmt::Debug for Clipboard {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Clipboard")
            .field("count", &self.count)
            .field("bytes", &self.data.len())
            .field("bounds", &self.bounds)
            .finish_non_exhaustive()
    }
}

impl Session<'_> {
    /// 把这几个对象（同一页上，顺序随意，按页面上的层级复制）复制出来。文档不变。
    ///
    /// 复制不了的：套打底图（[`EditError::Locked`]）、识别出的文字层、不在同一页上的；复制出来画面会变的。
    pub fn copy(&mut self, ids: &[ObjectId]) -> Result<Clipboard> {
        if ids.is_empty() {
            return Err(EditError::NoTarget);
        }
        if ids.iter().collect::<BTreeSet<_>>().len() != ids.len() {
            return Err(argument("ids 里有重复的对象"));
        }
        self.doc.release_pages(KEPT_PAGES);
        let mut targets = Vec::with_capacity(ids.len());
        let mut page = None;
        for &id in ids {
            let (at, z) = self.locate(id)?;
            if page.is_some_and(|page| page != at) {
                return Err(argument(APART));
            }
            page = Some(at);
            targets.push((z, id));
        }
        let Some(page) = page else {
            return Err(EditError::NoTarget);
        };
        targets.sort_unstable_by_key(|&(z, _)| z);
        let (geometry, bounds, serial, total, groups) = {
            let page_obj = self.doc.keep_page(page)?;
            let view = PageView::of(page, &page_obj);
            // 整组复制的组粘出来还是一组
            let chosen = targets.iter().map(|&(z, _)| z).collect();
            let groups = complete_groups(&page_metas(&page_obj), &chosen);
            let mut clips = ClipBoxes::default();
            let mut bounds: Option<Rect> = None;
            let mut serial = None;
            for &(z, id) in &targets {
                let object = page_obj.object(z).ok_or(EditError::NoObject(id))?;
                if is_backdrop(&object) {
                    return Err(EditError::Locked);
                }
                if is_ocr_layer(&object) {
                    return Err(argument(OCR_TEXT));
                }
                if let Some(vars) = ComponentSpec::read(&object).and_then(|spec| spec.serial_vars())
                {
                    serial = Some(vars);
                }
                let labels = Labels {
                    meta: &Meta::read(&object),
                    groups: &Groups::default(),
                    layers: None,
                };
                let shown = summary(id, z, &object, &view, false, &mut clips, labels)
                    .bounds
                    .or(view.page_box);
                bounds = match (bounds, shown) {
                    (Some(a), Some(b)) => Some(union(a, b)),
                    (a, b) => a.or(b),
                };
            }
            (
                geometry_of(&page_obj, page),
                bounds.ok_or_else(changed)?,
                serial,
                page_obj.object_count(),
                groups,
            )
        };

        let keep: Vec<usize> = targets.iter().map(|&(z, _)| z).collect();
        let source = self.export_page(page)?;
        let data = Arc::new(tidy(extract(self.lib, &source, &keep, total)?)?);
        if data.len() > max_bytes() {
            return Err(argument(TOO_BIG));
        }
        let source = Arc::new(source);
        // 图层都显示着比：隐藏图层里的对象两边都画不出来的话，比了等于没比
        if !looks_copied(
            self.lib,
            &without_layers(&source)?,
            &keep,
            &without_layers(&data)?,
        )? || !same_state(&source, &keep, &data)?
        {
            return Err(changed());
        }
        let (layers, own_layers) = layers_of(&source, &data)?;
        Ok(Clipboard {
            data,
            count: keep.len(),
            bounds,
            geometry,
            source: self.instance,
            layers,
            own_layers,
            serial,
            groups,
        })
    }

    /// 把剪贴板里的对象粘到第 `page` 页最上面。`at`（PDF 用户空间）是外框中心要放的地方；不给就原位粘贴：离页面
    /// 左上角的距离（按显示出来的样子）和复制时一样。返回新对象的编号，从下到上。
    pub fn paste(
        &mut self,
        page: usize,
        clip: &Clipboard,
        at: Option<(f32, f32)>,
    ) -> Result<(Vec<ObjectId>, Change)> {
        if at.is_some_and(|(x, y)| !(x.is_finite() && y.is_finite())) {
            return Err(argument("位置要是数"));
        }
        // 坏页打不开，先查写不写得了
        self.writable(page)?;
        let geometry = self.doc.page_geometry(page)?;
        let mut placement = in_place(&clip.geometry, &geometry)?;
        if let Some((x, y)) = at {
            let bounds = clip.bounds;
            let (cx, cy) = placement.apply(
                (bounds.left + bounds.right) / 2.0,
                (bounds.bottom + bounds.top) / 2.0,
            );
            placement = concat(Matrix::translation(x - cx, y - cy), placement);
        }
        self.put_clipboard(&geometry, clip, placement, |n| format!("粘贴 {n} 个对象"))
    }

    /// 把这几个对象原样再来一份，挪 `offset`（PDF 用户空间），放在页面最上面。不动剪贴板。返回新对象的编号，
    /// 从下到上。
    pub fn duplicate(
        &mut self,
        ids: &[ObjectId],
        offset: (f32, f32),
    ) -> Result<(Vec<ObjectId>, Change)> {
        if !(offset.0.is_finite() && offset.1.is_finite()) {
            return Err(argument("偏移要是数"));
        }
        let clip = self.copy(ids)?;
        let placement = Matrix::translation(offset.0, offset.1);
        self.put_clipboard(&clip.geometry, &clip, placement, |n| {
            format!("创建 {n} 个副本")
        })
    }

    /// 摆到 `geometry` 那一页上。`placement` 把复制时原页面上的点搬到这一页上。`label` 按对象数写撤销列表里的步骤名。
    fn put_clipboard(
        &mut self,
        geometry: &PageGeometry,
        clip: &Clipboard,
        placement: Matrix,
        label: fn(usize) -> String,
    ) -> Result<(Vec<ObjectId>, Change)> {
        let page = geometry.index;
        let same_document = clip.source == self.instance;
        if same_document && clip.own_layers {
            return Err(argument(OWN_LAYER));
        }
        self.doc.release_pages(KEPT_PAGES);
        if clip.serial.is_some()
            && serial_component::find_serial(&self.doc.keep_page(page)?).is_some()
        {
            return Err(argument(SERIAL));
        }
        // 这一页从没改过时，核对不过可以给原来的内容套一层 `q … Q` 再试
        let mut may_wrap = !self.fenced.contains(&page) && !self.untangled.contains(&page);
        // 打开时补不了的（加了密等）往这一页上什么都写不了
        self.writable(page)?;
        // 生成过内容流的页，要删的早删了；没生成过的，连试着加东西（`fence`）都会删
        if may_wrap && Streams::of(&self.export_page(page)?)?.forms_need_page_resources() {
            return Err(changed());
        }
        self.fence(page)?;
        loop {
            if let Some(done) = self.try_put(geometry, clip, placement, same_document, label)? {
                return Ok(done);
            }
            if !may_wrap {
                return Err(changed());
            }
            may_wrap = false;
            // 没有内容的页套不上，也不会有漏到后面的状态
            self.doc
                .keep_page(page)?
                .wrap_content()
                .map_err(|_| changed())?;
            self.reload(page);
        }
    }

    /// 摆上去、核对；核对不过时撤回，返回 `None`。
    fn try_put(
        &mut self,
        geometry: &PageGeometry,
        clip: &Clipboard,
        placement: Matrix,
        same_document: bool,
        label: fn(usize) -> String,
    ) -> Result<Option<(Vec<ObjectId>, Change)>> {
        let page = geometry.index;
        // 按现在的内容流重新解析：内存里走样的状态不带进来
        self.reload(page);
        let before = Streams::of(&self.export_page(page)?)?;
        // 换一份文档粘贴：图层跟不过去，粘出来的总是看得见
        let (renames, data) = if same_document {
            (
                renamed_layers(&clip.layers, &before)?,
                Arc::clone(&clip.data),
            )
        } else {
            (Vec::new(), without_layers(&clip.data)?)
        };
        let placed = Arc::new(placed_copy(
            &data,
            placement,
            geometry,
            before.streams.len(),
            &renames,
        )?);
        let source = Document::load_shared(self.lib, Arc::clone(&placed), None)
            .map_err(EditError::Source)?;
        let objects = self.doc.take_objects(&source, 0)?;
        drop(source);
        if objects.len() != clip.count {
            return Err(changed());
        }
        for object in &objects {
            prune_marks(&object.as_object(), same_document)?;
        }
        // 名字带上，锁不带；整组复制的编成新的一组
        let target = page_metas(&self.doc.keep_page(page)?);
        paste_marks(&self.doc, &objects, &clip.groups, &target)?;
        let hidden = objects
            .iter()
            .any(|object| Meta::read(&object.as_object()).no_print);

        let follow = match &clip.serial {
            Some(vars) => self.follow_serial(page, None, vars)?,
            None => Vec::new(),
        };
        let count = self.doc.keep_page(page)?.object_count();
        let _ = page_ids(&mut self.ids, &mut self.next_id, page, count);
        let mut ids = Vec::with_capacity(clip.count);
        let mut atoms = Vec::with_capacity(clip.count);
        for (i, object) in objects.into_iter().enumerate() {
            self.next_id += 1;
            let id = ObjectId(self.next_id);
            ids.push(id);
            atoms.push(Atom::Insert {
                id,
                slot: (page, count + i),
                object: Some(object),
            });
        }
        // 跟着序号重新生成的组件要重记校验值；粘过来的照原样带着原来的
        let regenerated: Vec<ObjectId> = follow
            .iter()
            .flat_map(|atom| atom.changed_objects(true))
            .copied()
            .collect();
        // 先记成新加的：撤回时就不会把页面当成改原有内容来理顺（见 `Session::prepare_streams`）
        self.created.extend(ids.iter().copied());
        let mut log = ChangeLog::default();
        let done = self.apply_all(&mut atoms, &mut log).and_then(|()| {
            if !self.check_put(page, &before, clip, &placed, placement)? {
                return Ok(false);
            }
            // 序号变了，这一页引用 {n}、{N} 的组件跟着变，和放序号组件一样
            let mut follow = follow;
            self.apply_all(&mut follow, &mut log)?;
            atoms.append(&mut follow);
            Ok(true)
        });
        if !matches!(done, Ok(true)) {
            // `apply_all` 失败时自己撤干净了
            if ids.iter().any(|&id| self.locate(id).is_ok()) {
                self.run(&mut atoms, false, &mut ChangeLog::default())?;
            }
            for id in &ids {
                self.created.remove(id);
            }
            self.reload(page);
            return done.map(|_| None);
        }
        self.reload(page);
        if hidden {
            self.hides_on(page);
        }
        self.stamp(&regenerated);
        // 资源是按份复制过来的，存盘时把内容相同的并起来
        self.copied_resources = true;
        self.record(label(clip.count), atoms);
        Ok(Some((ids, log.finish(self.version))))
    }

    /// 接上以后的核对（见本模块说明）。`before` 是接之前的目标页，`placed` 是套了摆放矩阵的剪贴板页。
    fn check_put(
        &self,
        page: usize,
        before: &Streams,
        clip: &Clipboard,
        placed: &Arc<Vec<u8>>,
        placement: Matrix,
    ) -> Result<bool> {
        #[cfg(test)]
        if tests::fail_check() {
            return Ok(false);
        }
        let bytes = self.export_page(page)?;
        let after = Streams::of(&bytes)?;
        if !after.keeps(before, !self.doc.is_encrypted()) {
            return Ok(false);
        }
        let (placed_pdf, placed_info) = parsed(placed)?;
        let want = map_page(&placed_pdf, &placed_info);
        if want.blocked.is_some() {
            return Ok(false);
        }
        let got = map_page(&after.pdf, &after.info);
        // 原页面解释不全时只解释新加的那一条流
        let got = if got.blocked.is_none() {
            got.objects
        } else {
            let data = after.streams.last().cloned().unwrap_or_default();
            let resources = DocResources::new(&after.pdf, after.info.resources.clone());
            map_content(Content::from_single(0, data), &resources).objects
        };
        let Some(first) = got.len().checked_sub(clip.count) else {
            return Ok(false);
        };
        if !same_ops(&placed_pdf, &want.objects, &after.pdf, &got[first..]) {
            return Ok(false);
        }
        // 图层都显示着比（理由同复制时）
        looks_placed(
            self.lib,
            placed,
            &without_layers(&clip.data)?,
            placement,
            &without_layers(&Arc::new(bytes))?,
            clip.count,
        )
    }
}

/// 页面几何（和 [`Document::page_geometry`] 一样），从已经打开的页面上读。
fn geometry_of(page_obj: &Page<'_>, index: usize) -> PageGeometry {
    PageGeometry {
        index,
        width: page_obj.width(),
        height: page_obj.height(),
        rotation: page_obj.rotation(),
        bounds: page_obj.bounding_box(),
    }
}

/// 原位粘贴的摆放矩阵：离两页左上角的距离按显示出来的样子一样。
fn in_place(source: &PageGeometry, target: &PageGeometry) -> Result<Matrix> {
    let from = source.display_matrix();
    let to = target.display_matrix().and_then(Matrix::inverse);
    match (from, to) {
        (Some(from), Some(to)) => Ok(concat(to, from)),
        _ => Err(changed()),
    }
}

/// 单页文件 `page` 里只留下 `keep`（从下往上的序号）这几个对象，生成内容流，另存成一页的文件。`total` 是这一页应有的
/// 对象个数。
fn extract(lib: &Library, page: &[u8], keep: &[usize], total: usize) -> Result<Vec<u8>> {
    let doc = Document::load_bytes(lib, page.to_vec(), None).map_err(EditError::Source)?;
    {
        let page_obj = doc.load_page(0)?;
        if page_obj.object_count() != total {
            return Err(changed());
        }
        let mut kept = keep.iter().copied().peekable();
        let mut removed = 0;
        for z in 0..total {
            if kept.next_if_eq(&z).is_some() {
                let object = page_obj
                    .object(z - removed)
                    .ok_or(pdfium_sys::Error::PageObject)?;
                // 不打印图层按页面资源名字引用，粘到别处就指不到了：去掉，私有记号照旧
                drop_print_layer(&doc, &object)?;
                object.mark_modified()?;
            } else {
                drop(page_obj.detach_at(z - removed)?);
                removed += 1;
            }
        }
        page_obj.generate_content()?;
    }
    let single = Document::create(lib)?;
    single.import_page(&doc, 0)?;
    Ok(single.save_to_vec(SaveFlags::NO_INCREMENTAL)?)
}

/// 收拾剪贴板页：
/// - 图像按名字引用的页面颜色空间（`/ColorSpace /CS0`）换成直接引用：换一页以后同一个名字可能没有，也可能是别的颜色
///   空间。图像是页面内容自己引用的，内容组有自己的资源，跟着内容组走。
/// - 内容开头设默认图形状态的那一句去掉：页面开头本来就是默认状态。带着它，粘过去的每个对象都多写一句 `gs`，目标页
///   那条新流开头设的默认状态反倒没有对象记着，下次生成内容流时就从资源里删掉了。
fn tidy(data: Vec<u8>) -> Result<Vec<u8>> {
    let (pdf, info) = parsed(&data)?;
    let entries = |category: &[u8]| {
        pdf.resolve(info.resources.as_ref()?.get(category))?
            .as_dict()
            .cloned()
    };
    let mut writer = IncrementalWriter::new(&pdf);
    let content = Content::read(&pdf, &info.contents);
    let states = entries(b"ExtGState").unwrap_or_default();
    if let Some(range) = default_state(&pdf, &content.data, &states) {
        let mut kept = content.data.clone();
        kept.splice(range, *b" ");
        let stream = PdfObject::Stream(PdfStreamRef {
            dict: PdfDict::new(),
            data: kept,
            span: (0, 0),
        });
        let number = writer.add(stream);
        let Some(PdfObject::Dict(mut page)) = pdf.object(info.number) else {
            return Err(changed());
        };
        page.set(b"Contents", PdfObject::Ref(number, 0));
        writer
            .replace(info.number, PdfObject::Dict(page))
            .map_err(|_| changed())?;
    }
    let xobjects = entries(b"XObject").unwrap_or_default();
    let spaces = entries(b"ColorSpace").unwrap_or_default();
    for (_, value) in xobjects.iter() {
        let PdfObject::Ref(number, _) = value else {
            continue;
        };
        let Some(PdfObject::Stream(mut image)) = pdf.object(*number) else {
            continue;
        };
        if image.dict.get(b"Subtype").and_then(PdfObject::as_name) != Some(b"Image") {
            continue;
        }
        let Some(space) = image
            .dict
            .get(b"ColorSpace")
            .and_then(PdfObject::as_name)
            .and_then(|name| spaces.get(name))
        else {
            continue;
        };
        image.dict.set(b"ColorSpace", space.clone());
        writer
            .replace(*number, PdfObject::Stream(image))
            .map_err(|_| changed())?;
    }
    if writer.is_empty() {
        return Ok(data);
    }
    writer.finish().map_err(|_| changed())
}

/// 内容开头（第一个对象的 `q` 之前）设默认图形状态的 `/名字 gs` 在哪里。
fn default_state(pdf: &PdfDocument, data: &[u8], states: &PdfDict) -> Option<Range<usize>> {
    let mut parser = StreamParser::new(data);
    let mut depth = 0_u32;
    let mut last: Option<(usize, Vec<u8>)> = None;
    loop {
        match parser.next_element() {
            Element::EndOfData => return None,
            Element::Name => {
                last = Some((parser.start(), name_decode(&parser.word()[1..])));
                continue;
            }
            Element::Keyword if parser.word() == b"q" => {
                depth += 1;
                if depth > 1 {
                    return None;
                }
            }
            Element::Keyword if parser.word() == b"gs" => {
                let (start, name) = last.take()?;
                return states
                    .get(&name)
                    .is_some_and(|state| is_default_state(pdf, state))
                    .then(|| start..parser.pos());
            }
            _ => {}
        }
        last = None;
    }
}

/// 只把透明度、混合模式设回默认值的图形状态字典（PDFium 生成内容流时开头写的那种）。
fn is_default_state(pdf: &PdfDocument, state: &PdfObject) -> bool {
    let Some(state) = pdf.resolve(Some(state)) else {
        return false;
    };
    let Some(state) = state.as_dict() else {
        return false;
    };
    state.iter().all(|(key, value)| {
        let value = pdf.resolve(Some(value));
        match key {
            b"Type" => true,
            b"ca" | b"CA" => value.as_ref().and_then(PdfObject::as_f64) == Some(1.0),
            b"BM" => value.as_ref().and_then(PdfObject::as_name) == Some(b"Normal"),
            _ => false,
        }
    })
}

/// 单页文件读出来的对象层和页面。
fn parsed(bytes: &[u8]) -> Result<(PdfDocument, PageInfo)> {
    let pdf = PdfDocument::load(bytes.to_vec()).map_err(|_| changed())?;
    let info = walk_pages(&pdf)
        .into_iter()
        .next()
        .flatten()
        .ok_or_else(changed)?;
    Ok((pdf, info))
}

fn transparent(options: RenderOptions) -> RenderOptions {
    RenderOptions {
        background: 0,
        ..options
    }
}

/// 剪贴板页画出来和原页面上只画这几个对象一样，剪切路径逐个对得上。
fn looks_copied(
    lib: &Library,
    page: &Arc<Vec<u8>>,
    keep: &[usize],
    clip: &Arc<Vec<u8>>,
) -> Result<bool> {
    let original = Document::load_shared(lib, Arc::clone(page), None).map_err(EditError::Source)?;
    let page_obj = original.load_page(0)?;
    let options = transparent(fidelity_render(&page_obj));
    let copied = Document::load_shared(lib, Arc::clone(clip), None).map_err(EditError::Source)?;
    let copied_page = copied.load_page(0)?;
    let all: Vec<usize> = (0..copied_page.object_count()).collect();
    if !same_clips(&page_obj, keep, &copied_page, &all) {
        return Ok(false);
    }
    let want = {
        let _hidden = HiddenObjects::apply(&page_obj, LayerFilter::Only(keep))?;
        page_obj.render(options)?
    };
    let got = copied_page.render(options)?;
    Ok(same_picture(&want, &got))
}

/// 剪贴板页上的对象和原页面上这几个对象，画它们时生效的颜色、图形状态、文字状态、文字剪切逐个一样。原页面解释不全
/// 时只靠画面比。
fn same_state(page: &[u8], keep: &[usize], clip: &[u8]) -> Result<bool> {
    let (source_pdf, source_info) = parsed(page)?;
    let source = map_page(&source_pdf, &source_info);
    if source.blocked.is_some() {
        return Ok(true);
    }
    let Some(originals) = keep
        .iter()
        .map(|&z| source.objects.get(z).cloned())
        .collect::<Option<Vec<_>>>()
    else {
        return Ok(true);
    };
    let (clip_pdf, clip_info) = parsed(clip)?;
    let copied = map_page(&clip_pdf, &clip_info);
    Ok(copied.blocked.is_none() && same_ops(&source_pdf, &originals, &clip_pdf, &copied.objects))
}

/// 两组对象一一对应：种类、画它们用的颜色、图形状态、文字状态、文字剪切都一样。路径剪切另用 [`same_clips`] 比：
/// 这里记的是操作符里写的坐标（变换之前的），写法不同、摆过位置就对不上。
fn same_ops(
    a_pdf: &PdfDocument,
    a: &[MappedObject],
    b_pdf: &PdfDocument,
    b: &[MappedObject],
) -> bool {
    let page = |objects: &[MappedObject]| PageMap {
        content: Content::default(),
        objects: objects
            .iter()
            .cloned()
            .map(|mut object| {
                object.params.clip_paths = Arc::default();
                object
            })
            .collect(),
        operators: 0,
        blocked: None,
    };
    compare_pages(&page(a), &page(b)) == Some(OpDiff::default())
        && a.iter().zip(b).all(|(x, y)| {
            let (fill_x, stroke_x) = painted_keys(a_pdf, x);
            let (fill_y, stroke_y) = painted_keys(b_pdf, y);
            same_color(fill_x.as_ref(), fill_y.as_ref())
                && same_color(stroke_x.as_ref(), stroke_y.as_ref())
        })
}

/// 两页上两组对象一一对应，剪切路径一样：按 PDFium 读出来的页面坐标比。包得住对象的单个矩形剪切不算——画不画它都
/// 一样，PDFium 解析时有的去掉、有的留着。
fn same_clips(a: &Page<'_>, a_objects: &[usize], b: &Page<'_>, b_objects: &[usize]) -> bool {
    let clips = |page: &Page<'_>, index: usize| {
        let object = page.object(index)?;
        let bounds = object.bounds();
        let mut paths = object.clip_paths();
        paths.retain(|path| !bounds.is_some_and(|bounds| encloses(path, bounds)));
        Some(paths)
    };
    let same = |p: &ClipPoint, q: &ClipPoint| {
        (p.starts, p.curve) == (q.starts, q.curve)
            && (p.x - q.x).abs() < CLIP_TOLERANCE
            && (p.y - q.y).abs() < CLIP_TOLERANCE
    };
    a_objects.len() == b_objects.len()
        && a_objects.iter().zip(b_objects).all(|(&x, &y)| {
            let (Some(p), Some(q)) = (clips(a, x), clips(b, y)) else {
                return false;
            };
            p.len() == q.len()
                && p.iter()
                    .zip(&q)
                    .all(|(p, q)| p.len() == q.len() && p.iter().zip(q).all(|(p, q)| same(p, q)))
        })
}

/// 这条剪切是横平竖直的矩形，又包得住 `bounds`。
fn encloses(path: &[ClipPoint], bounds: Rect) -> bool {
    let close = |a: f32, b: f32| (a - b).abs() < CLIP_TOLERANCE;
    let across = |v: fn(&ClipPoint) -> f32| {
        path.iter()
            .map(v)
            .fold((f32::MAX, f32::MIN), |(low, high), v| {
                (low.min(v), high.max(v))
            })
    };
    let ((left, right), (bottom, top)) = (across(|p| p.x), across(|p| p.y));
    (4..=5).contains(&path.len())
        && path.iter().all(|p| {
            !p.curve
                && (close(p.x, left) || close(p.x, right))
                && (close(p.y, bottom) || close(p.y, top))
        })
        && left <= bounds.left + CLIP_TOLERANCE
        && bottom <= bounds.bottom + CLIP_TOLERANCE
        && right >= bounds.right - CLIP_TOLERANCE
        && top >= bounds.top - CLIP_TOLERANCE
}

/// 两张透明底的画面一样：按预乘后的颜色比，超过容差、又在对方 3×3 邻域里找不到差不多颜色的像素不超过
/// [`MAX_MISMATCH`] 个。邻域是留给摆放矩阵的浮点舍入：边缘落在像素边界上时可能差一个像素。
fn same_picture(a: &Bitmap, b: &Bitmap) -> bool {
    let (width, height) = (a.width(), a.height());
    if (width, height) != (b.width(), b.height()) {
        return false;
    }
    let ink = |bitmap: &Bitmap, x: u32, y: u32| {
        let [blue, green, red, alpha] = bitmap.pixel(x, y);
        let mul = |c: u8| (u16::from(c) * u16::from(alpha) / 255) as u8;
        [mul(blue), mul(green), mul(red), alpha]
    };
    let close = |p: [u8; 4], q: [u8; 4]| p.iter().zip(q).all(|(x, y)| x.abs_diff(y) <= TOLERANCE);
    let found = |p: [u8; 4], other: &Bitmap, x: u32, y: u32| {
        (y.saturating_sub(1)..=(y + 1).min(height - 1)).any(|y| {
            (x.saturating_sub(1)..=(x + 1).min(width - 1)).any(|x| close(p, ink(other, x, y)))
        })
    };
    let mut missed = 0;
    for y in 0..height {
        if a.row(y) == b.row(y) {
            continue;
        }
        for x in 0..width {
            let (p, q) = (ink(a, x, y), ink(b, x, y));
            if close(p, q) || (found(p, b, x, y) && found(q, a, x, y)) {
                continue;
            }
            missed += 1;
            if missed > MAX_MISMATCH {
                return false;
            }
        }
    }
    true
}

/// 新加的 `added` 个对象（`page` 是接上以后的目标页，单页文件）剪切路径和套了摆放矩阵的剪贴板页 `placed` 一样，
/// 画出来和剪贴板页按摆放矩阵对过去画出来一样。
fn looks_placed(
    lib: &Library,
    placed: &Arc<Vec<u8>>,
    clip: &Arc<Vec<u8>>,
    placement: Matrix,
    page: &Arc<Vec<u8>>,
    added: usize,
) -> Result<bool> {
    let after = Document::load_shared(lib, Arc::clone(page), None).map_err(EditError::Source)?;
    let page_obj = after.load_page(0)?;
    let total = page_obj.object_count();
    let Some(first) = total.checked_sub(added) else {
        return Ok(false);
    };
    let new: Vec<usize> = (first..total).collect();
    let placed = Document::load_shared(lib, Arc::clone(placed), None).map_err(EditError::Source)?;
    let placed_page = placed.load_page(0)?;
    let all: Vec<usize> = (0..placed_page.object_count()).collect();
    if !same_clips(&placed_page, &all, &page_obj, &new) {
        return Ok(false);
    }
    let options = transparent(fidelity_render(&page_obj));
    let width = (page_obj.width() * options.scale).round().max(1.0);
    let height = (page_obj.height() * options.scale).round().max(1.0);
    let scale = Matrix {
        a: width / page_obj.width(),
        d: height / page_obj.height(),
        ..Matrix::IDENTITY
    };
    let (width, height) = (width as u32, height as u32);
    let got = {
        let _hidden = HiddenObjects::apply(&page_obj, LayerFilter::Only(&new))?;
        render_with_matrix(&page_obj, width, height, scale, options.flags, 0)?
    };
    let source = Document::load_shared(lib, Arc::clone(clip), None).map_err(EditError::Source)?;
    let source_page = source.load_page(0)?;
    // 剪贴板页显示出来的点 → 原页面上 → 摆过去 → 目标页显示出来的点 → 像素
    let back = geometry_of(&source_page, 0)
        .display_matrix()
        .and_then(Matrix::inverse);
    let shown = geometry_of(&page_obj, 0).display_matrix();
    let (Some(back), Some(shown)) = (back, shown) else {
        return Ok(false);
    };
    let mapping = concat(scale, concat(shown, concat(placement, back)));
    let want = render_with_matrix(&source_page, width, height, mapping, options.flags, 0)?;
    Ok(same_picture(&want, &got))
}

/// 目标页现在的内容流和资源名。
struct Streams {
    pdf: PdfDocument,
    info: PageInfo,
    /// 各条内容流解码后的字节
    streams: Vec<Vec<u8>>,
    /// （资源类别, 名字）
    names: BTreeSet<(Vec<u8>, Vec<u8>)>,
}

impl Streams {
    fn of(bytes: &[u8]) -> Result<Self> {
        let (pdf, info) = parsed(bytes)?;
        let content = Content::read(&pdf, &info.contents);
        let streams = content
            .segments
            .iter()
            .map(|segment| content.data[segment.start..segment.end].to_vec())
            .collect();
        let mut names = BTreeSet::new();
        if let Some(resources) = &info.resources {
            for (category, value) in resources.iter() {
                if let Some(entries) = pdf
                    .resolve(Some(value))
                    .as_ref()
                    .and_then(PdfObject::as_dict)
                {
                    names.extend(
                        entries
                            .iter()
                            .map(|(name, _)| (category.to_vec(), name.to_vec())),
                    );
                }
            }
        }
        Ok(Self {
            pdf,
            info,
            streams,
            names,
        })
    }

    /// 原来的流一个字节没变，后面只多了一条；资源里少了的名字原来的内容里没有用到。
    ///
    /// `droppable`：设默认图形状态的名字可以少。PDFium 生成内容流时删掉没有对象记着的图形状态，以前生成的流开头设默认
    /// 状态的那一句可能正好在里面。没有对象记着它，删了画出来不变；存盘时把名字补回去（见 [`crate::save`]），加密的
    /// 文档补不了。
    fn keeps(&self, before: &Self, droppable: bool) -> bool {
        let old = before.streams.len();
        if self.streams.len() != old + 1 || self.streams[..old] != before.streams[..] {
            return false;
        }
        let mut lost = before
            .names
            .iter()
            .filter(|name| !self.names.contains(*name))
            .peekable();
        if lost.peek().is_none() {
            return true;
        }
        let used = names_in(&before.streams.concat());
        let states = before
            .info
            .resources
            .as_ref()
            .and_then(|resources| before.pdf.resolve(resources.get(b"ExtGState")));
        let harmless = |category: &[u8], name: &[u8]| {
            droppable
                && category == b"ExtGState"
                && states
                    .as_ref()
                    .and_then(PdfObject::as_dict)
                    .and_then(|states| states.get(name))
                    .is_some_and(|state| is_default_state(&before.pdf, state))
        };
        lost.all(|(category, name)| !used.contains(name) || harmless(category, name))
    }

    /// 页面资源里有没有只给内容组用的东西：没带自己资源的内容组用页面的资源，PDFium 生成内容流时看不见它们在用，会从
    /// 页面资源里删掉字体、图形状态、图像，那个内容组就画坏了。
    fn forms_need_page_resources(&self) -> bool {
        let inherited = self.inherited_names();
        if inherited.is_empty() {
            return false;
        }
        let used = names_in(&self.streams.concat());
        self.names.iter().any(|(category, name)| {
            matches!(category.as_slice(), b"ExtGState" | b"Font" | b"XObject")
                && inherited.contains(name)
                && !used.contains(name)
        })
    }

    /// 没带自己资源的内容组里出现的名字。
    fn inherited_names(&self) -> HashSet<Vec<u8>> {
        let entries = self
            .info
            .resources
            .as_ref()
            .and_then(|resources| self.pdf.resolve(resources.get(b"XObject")));
        let mut names = HashSet::new();
        for (_, value) in entries
            .as_ref()
            .and_then(PdfObject::as_dict)
            .into_iter()
            .flat_map(PdfDict::iter)
        {
            if let Some(PdfObject::Stream(form)) = self.pdf.resolve(Some(value))
                && form.dict.get(b"Subtype").and_then(PdfObject::as_name) == Some(b"Form")
                && form.dict.get(b"Resources").is_none()
            {
                names.extend(names_in(&self.pdf.decode_stream(&form)));
            }
        }
        names
    }
}

/// 内容里出现的所有名字。
fn names_in(data: &[u8]) -> HashSet<Vec<u8>> {
    let mut parser = StreamParser::new(data);
    let mut names = HashSet::new();
    loop {
        match parser.next_element() {
            Element::EndOfData => return names,
            Element::Name => {
                names.insert(name_decode(&parser.word()[1..]));
            }
            _ => {}
        }
    }
}

/// 只留本软件自己的标记内容（同一份文档里粘贴时还有图层的 `/OC`）：结构标记的 `MCID` 不能两处共用，按页面资源名字写
/// 的属性换了页就指到别处。组件不带字段名、填写顺序，骑缝章分片当普通图片。
fn prune_marks(object: &PageObject<'_>, layers: bool) -> pdfium_sys::Result<()> {
    object.retain_marks(|name| {
        name == component::MARK
            || name == image_component::MARK
            || name == SHAPE_MARK
            || name == GROUP_MARK
            || name == ocr_layer::MARK
            || (layers && name == "OC")
    })?;
    if object.has_mark(component::MARK) {
        object.remove_mark_param(component::MARK, FIELD_NAME_MARK)?;
        object.remove_mark_param(component::MARK, TAB_MARK)?;
    }
    if object.has_mark(image_component::MARK) {
        object.remove_mark_param(image_component::MARK, image_component::MARK_GROUP)?;
        object.remove_mark_param(image_component::MARK, image_component::MARK_PART)?;
    }
    Ok(())
}

/// 页面资源 `/Properties` 这一类里的内容。
fn properties(pdf: &PdfDocument, resources: Option<&PdfDict>) -> Option<PdfDict> {
    pdf.resolve(resources?.get(b"Properties"))?
        .as_dict()
        .cloned()
}

/// 图层字典的内容（连同它引用到的东西），两份文件里同一个图层的一样。
fn layer_key(pdf: &PdfDocument, value: &PdfObject) -> Option<Vec<u8>> {
    Closure::copy(pdf, value, LAYER_LIMITS).map(|closure| closure.key().to_vec())
}

/// 是不是图层（可选内容组或者成员字典）。
fn is_layer(pdf: &PdfDocument, value: &PdfObject) -> bool {
    pdf.resolve(Some(value))
        .as_ref()
        .and_then(PdfObject::as_dict)
        .and_then(|dict| dict.get(b"Type"))
        .and_then(PdfObject::as_name)
        .is_some_and(|kind| kind == b"OCG" || kind == b"OCMD")
}

/// 是不是本软件的不打印图层：它跟着私有记号走，写文件时重新接上，不算对象自带的图层设置。
fn is_print_group(pdf: &PdfDocument, value: &PdfObject) -> bool {
    pdf.resolve(Some(value))
        .as_ref()
        .and_then(PdfObject::as_dict)
        .is_some_and(|dict| dict.get(noprint::GROUP.as_bytes()).is_some())
}

/// 内容流里 `/OC /名字 BDC` 的名字：在流里的位置和解码后的名字。内联图像的数据跳过。
fn layer_references(map: &PageMap) -> Vec<(Range<usize>, Vec<u8>)> {
    let mut parser = StreamParser::new(&map.content.data);
    let mut last: [Option<(Range<usize>, Vec<u8>)>; 2] = [None, None];
    let mut found = Vec::new();
    loop {
        match parser.next_element() {
            Element::EndOfData => return found,
            Element::Name => {
                last.rotate_left(1);
                let name = name_decode(&parser.word()[1..]);
                last[1] = Some((parser.start()..parser.pos(), name));
                continue;
            }
            Element::Keyword if parser.word() == b"BI" => {
                if let Some(image) = map.objects.iter().find(|o| o.op.start == parser.start()) {
                    parser.set_pos(image.op.end);
                }
            }
            Element::Keyword if parser.word() == b"BDC" => {
                if let [Some((_, tag)), Some(name)] = &last
                    && tag == b"OC"
                {
                    found.push(name.clone());
                }
            }
            _ => {}
        }
        last = [None, None];
    }
}

/// 剪贴板页里按名字引用的图层和各自的内容（在原页面的资源里查），以及有没有对象自带图层设置。
fn layers_of(page: &[u8], clip: &[u8]) -> Result<(Pairs, bool)> {
    let (source_pdf, source_info) = parsed(page)?;
    let (clip_pdf, clip_info) = parsed(clip)?;
    let names: BTreeSet<Vec<u8>> = layer_references(&map_page(&clip_pdf, &clip_info))
        .into_iter()
        .map(|(_, name)| name)
        .collect();
    let layers = match properties(&source_pdf, source_info.resources.as_ref()) {
        Some(entries) => names
            .into_iter()
            .filter_map(|name| {
                let key = layer_key(&source_pdf, entries.get(&name)?)?;
                Some((name, key))
            })
            .collect(),
        None => Vec::new(),
    };
    Ok((
        layers,
        has_own_layers(&clip_pdf, clip_info.resources.as_ref()),
    ))
}

/// 有没有对象自带图层设置：图像、表单字典上的 `/OC`，或者表单资源里引用的图层。
fn has_own_layers(pdf: &PdfDocument, resources: Option<&PdfDict>) -> bool {
    let mut seen = HashSet::new();
    let mut queue: Vec<PdfDict> = resources.cloned().into_iter().collect();
    // 页面自己的 `/Properties` 是按名字引用的标记内容用的，另外处理
    let mut on_page = true;
    while let Some(resources) = queue.pop() {
        if !on_page
            && properties(pdf, Some(&resources)).is_some_and(|entries| {
                entries
                    .iter()
                    .any(|(_, value)| is_layer(pdf, value) && !is_print_group(pdf, value))
            })
        {
            return true;
        }
        on_page = false;
        let Some(xobjects) = pdf.resolve(resources.get(b"XObject")) else {
            continue;
        };
        for (_, value) in xobjects.as_dict().into_iter().flat_map(PdfDict::iter) {
            if let PdfObject::Ref(number, _) = value
                && !seen.insert(*number)
            {
                continue;
            }
            let Some(PdfObject::Stream(stream)) = pdf.resolve(Some(value)) else {
                continue;
            };
            if stream.dict.get(b"OC").is_some() {
                return true;
            }
            if let Some(inner) = pdf.resolve(stream.dict.get(b"Resources"))
                && let Some(inner) = inner.as_dict()
            {
                queue.push(inner.clone());
            }
        }
    }
    false
}

/// 同一份文档里粘贴：剪贴板内容按名字引用的图层，换成目标页资源里同一个图层的名字。目标页上没有这个图层时不能粘。
/// 返回要换的（原名, 新名）。
fn renamed_layers(layers: &[(Vec<u8>, Vec<u8>)], target: &Streams) -> Result<Pairs> {
    if layers.is_empty() {
        return Ok(Vec::new());
    }
    let entries = properties(&target.pdf, target.info.resources.as_ref()).unwrap_or_default();
    let keys: Vec<(&[u8], Option<Vec<u8>>)> = entries
        .iter()
        .map(|(name, value)| (name, layer_key(&target.pdf, value)))
        .collect();
    let matches = |key: &[u8], value: &Option<Vec<u8>>| value.as_deref() == Some(key);
    let mut renames = Vec::new();
    for (name, key) in layers {
        if keys
            .iter()
            .any(|(n, k)| *n == name.as_slice() && matches(key, k))
        {
            continue;
        }
        let (other, _) = keys
            .iter()
            .find(|(_, k)| matches(key, k))
            .ok_or_else(|| argument(NO_LAYER))?;
        renames.push((name.clone(), other.to_vec()));
    }
    Ok(renames)
}

/// 内容里按名字引用图层的地方换成新名字。
fn renamed(map: &PageMap, renames: &[(Vec<u8>, Vec<u8>)]) -> Vec<u8> {
    let mut data = map.content.data.clone();
    if renames.is_empty() {
        return data;
    }
    // 从后往前换，前面的位置不变
    for (range, name) in layer_references(map).into_iter().rev() {
        if let Some((_, other)) = renames.iter().find(|(old, _)| *old == name) {
            let mut written = vec![b'/'];
            written.extend(encode_name(other));
            data.splice(range, written);
        }
    }
    data
}

/// 套上摆放矩阵的剪贴板页：页面框、旋转照目标页 `geometry`，内容流前面垫 `pads` 条，图层名字按 `renames` 换。
fn placed_copy(
    data: &Arc<Vec<u8>>,
    placement: Matrix,
    geometry: &PageGeometry,
    pads: usize,
    renames: &[(Vec<u8>, Vec<u8>)],
) -> Result<Vec<u8>> {
    let pdf = PdfDocument::load_shared(Arc::clone(data)).map_err(|_| changed())?;
    let info = walk_pages(&pdf)
        .into_iter()
        .next()
        .flatten()
        .filter(|info| info.number != 0)
        .ok_or_else(changed)?;
    let content = renamed(&map_page(&pdf, &info), renames);
    let mut writer = IncrementalWriter::new(&pdf);
    let stream = |data: Vec<u8>| {
        PdfObject::Stream(PdfStreamRef {
            dict: PdfDict::new(),
            data,
            span: (0, 0),
        })
    };
    let mut contents: Vec<PdfObject> = (0..pads)
        .map(|_| PdfObject::Ref(writer.add(stream(b"q Q\n".to_vec())), 0))
        .collect();
    let Matrix { a, b, c, d, e, f } = placement;
    let mut wrapped = format!("q {a} {b} {c} {d} {e} {f} cm {}\n", "q ".repeat(GUARD)).into_bytes();
    wrapped.extend(content);
    wrapped.extend(format!("\n{}\n", "Q ".repeat(GUARD + 1)).into_bytes());
    contents.push(PdfObject::Ref(writer.add(stream(wrapped)), 0));

    let Some(PdfObject::Dict(mut page)) = pdf.object(info.number) else {
        return Err(changed());
    };
    page.set(b"Contents", PdfObject::Array(contents));
    let mut resources = info.resources.clone().unwrap_or_default();
    let mut new_resources = false;
    // 图层名字在内容里换过了，资源里的名字一起换：找不到属性的标记内容 PDFium 解析时丢掉
    if !renames.is_empty()
        && let Some(entries) = properties(&pdf, Some(&resources))
    {
        let renamed = PdfDict::from_entries(entries.iter().map(|(name, value)| {
            let name = renames
                .iter()
                .find(|(old, _)| old == name)
                .map_or(name, |(_, new)| new.as_slice());
            (name.to_vec(), value.clone())
        }));
        resources.set(b"Properties", PdfObject::Dict(renamed));
        new_resources = true;
    }
    if placement != Matrix::IDENTITY
        && let Some(patterns) = moved_patterns(&pdf, &mut writer, &resources, placement)
    {
        resources.set(b"Pattern", PdfObject::Dict(patterns));
        new_resources = true;
    }
    if new_resources {
        page.set(b"Resources", PdfObject::Dict(resources));
    }
    let bounds = geometry.bounds.ok_or_else(changed)?;
    let area = [bounds.left, bounds.bottom, bounds.right, bounds.top]
        .map(|v| PdfObject::Real(f64::from(v)));
    page.set(b"MediaBox", PdfObject::Array(area.to_vec()));
    page.set(b"CropBox", PdfObject::Array(area.to_vec()));
    page.set(
        b"Rotate",
        PdfObject::Int(i64::from(geometry.rotation.rem_euclid(4)) * 90),
    );
    writer
        .replace(info.number, PdfObject::Dict(page))
        .map_err(|_| changed())?;
    writer.finish().map_err(|_| changed())
}

/// 图案按页面默认坐标摆放，`cm` 搬不动它：页面资源里的图案矩阵各乘一次摆放矩阵。返回换好的图案资源；没有图案时
/// 返回 `None`。
fn moved_patterns(
    pdf: &PdfDocument,
    writer: &mut IncrementalWriter<'_>,
    resources: &PdfDict,
    placement: Matrix,
) -> Option<PdfDict> {
    let patterns = pdf.resolve(resources.get(b"Pattern"))?;
    let patterns = patterns.as_dict()?;
    let move_by = |dict: &mut PdfDict| {
        let own = pdf
            .resolve(dict.get(b"Matrix"))
            .and_then(|matrix| {
                let values: Vec<f64> = matrix
                    .as_array()?
                    .iter()
                    .filter_map(|v| pdf.resolve(Some(v))?.as_f64())
                    .collect();
                let [a, b, c, d, e, f] = <[f64; 6]>::try_from(values).ok()?;
                Some(Matrix {
                    a: a as f32,
                    b: b as f32,
                    c: c as f32,
                    d: d as f32,
                    e: e as f32,
                    f: f as f32,
                })
            })
            .unwrap_or(Matrix::IDENTITY);
        let Matrix { a, b, c, d, e, f } = concat(placement, own);
        let matrix = [a, b, c, d, e, f].map(|v| PdfObject::Real(f64::from(v)));
        dict.set(b"Matrix", PdfObject::Array(matrix.to_vec()));
    };
    let mut moved = PdfDict::new();
    for (name, value) in patterns.iter() {
        let object = match pdf.resolve(Some(value))? {
            PdfObject::Dict(mut dict) => {
                move_by(&mut dict);
                PdfObject::Dict(dict)
            }
            PdfObject::Stream(mut stream) => {
                move_by(&mut stream.dict);
                PdfObject::Stream(stream)
            }
            other => other,
        };
        moved.set(name, PdfObject::Ref(writer.add(object), 0));
    }
    Some(moved)
}

/// 去掉图层以后的单页文件：图像、表单字典上的 `/OC` 去掉，图层字典（`OCG`、`OCMD`）换成一个没有默认状态的组——
/// 查看、打印都显示。本软件的不打印图层照旧（查看时本来就显示，打印时该不显示）。
fn without_layers(data: &Arc<Vec<u8>>) -> Result<Arc<Vec<u8>>> {
    let pdf = PdfDocument::load_shared(Arc::clone(data)).map_err(|_| changed())?;
    let mut writer = IncrementalWriter::new(&pdf);
    for (number, _, _) in pdf.live_entries() {
        let Some(mut object) = pdf.object(number) else {
            continue;
        };
        if drop_layers(&mut object, 0) {
            writer.replace(number, object).map_err(|_| changed())?;
        }
    }
    if writer.is_empty() {
        return Ok(Arc::clone(data));
    }
    writer.finish().map(Arc::new).map_err(|_| changed())
}

/// 把对象里的图层设置去掉，改过返回 `true`。
fn drop_layers(object: &mut PdfObject, depth: usize) -> bool {
    if depth > 32 {
        return false;
    }
    let dict = match object {
        PdfObject::Array(items) => {
            return items
                .iter_mut()
                .fold(false, |any, item| drop_layers(item, depth + 1) | any);
        }
        PdfObject::Dict(dict) => dict,
        PdfObject::Stream(stream) => {
            let had = stream.dict.get(b"OC").is_some();
            stream.dict.remove(b"OC");
            return stream
                .dict
                .values_mut()
                .fold(had, |any, value| drop_layers(value, depth + 1) | any);
        }
        _ => return false,
    };
    let kind = dict.get(b"Type").and_then(PdfObject::as_name);
    if matches!(kind, Some(b"OCG" | b"OCMD")) && dict.get(noprint::GROUP.as_bytes()).is_none() {
        *dict = PdfDict::from_entries([
            (b"Type".to_vec(), PdfObject::Name(b"OCG".to_vec())),
            (b"Name".to_vec(), PdfObject::Str(b"MagPDF".to_vec())),
        ]);
        return true;
    }
    dict.values_mut()
        .fold(false, |any, value| drop_layers(value, depth + 1) | any)
}

fn max_bytes() -> usize {
    #[cfg(test)]
    if let Some(limit) = tests::LIMIT.get() {
        return limit;
    }
    MAX_BYTES
}

#[cfg(test)]
mod tests;
