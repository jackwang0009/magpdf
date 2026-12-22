//! 借一页临时页改对象：套剪切、放到指定的内容流；借一份草稿文档复制对象；读对象剪切的范围。
//!
//! PDFium 的公开接口读得到对象的剪切路径，也能变换它，但不能给对象设一条新的；对象记着自己写在页面 `/Contents`
//! 的第几条流里（摘下再插回别的页也记着），这个序号也改不了。能改这两样的只有重新解析：在文档末尾临时加一页，
//! 对象放上去生成内容流，用 `FPDFPage_TransFormWithClip`（在整页内容流最前面加一条 `q x y w h re W* n`、最后面
//! 加一条 ` Q`，之后解析出来的对象流序号加 1）套矩形剪切、垫流，用 `FPDFPage_InsertClipPath`（在最前面插一条
//! `路径 W n` 的流，序号同样加 1）套任意形状的剪切，重新解析出来摘下，最后删掉临时页。
//!
//! 复制对象是另一回事：同一个图像 XObject 解析出来的对象共用一份图像（PDFium 按对象号缓存），换其中一个的像素，
//! 别的跟着变；把带着直接写在页面资源里的图形状态字典的对象放到别的页上生成内容，PDFium 会给那个字典另分对象
//! 号，原页面以后从资源里摘掉又放回它时会崩。所以复制走草稿文档：页面导过去、做成 Form XObject 导回来（资源连同
//! 图像流全是新的一份），再把里面的对象摘出来。

use std::collections::HashMap;
use std::ffi::c_int;
use std::ptr;

use crate::object::{ClipPoint, clip_path_points};
use crate::{DetachedObject, Document, Error, Matrix, Page, PageObject, Rect, Result, raw};

/// 垫流用的大矩形：比任何页面都大，解析时因为包得住对象会被去掉。
const EVERYTHING: Rect = Rect {
    left: -1.0e6,
    bottom: -1.0e6,
    right: 1.0e6,
    top: 1.0e6,
};

/// 复制对象时草稿页至少这么大（PDF 页面的上限）。
const LARGE: f32 = 14_400.0;

impl Document<'_> {
    /// 把 `object` 重新解析一遍，让它写在第 `stream` 条内容流里（从 0 数）；给了 `clip` 时同时套上这个矩形剪切
    /// （坐标和对象一样，和对象原来的剪切一起起作用）。`clip` 包得住整个对象时 PDFium 解析时会把它去掉。
    /// 只能套矩形；要斜的，套好之后对剪切做变换（[`crate::PageObject::transform_clip_path`]）。
    ///
    /// 返回的是重新解析出来的对象，图像流、字体还是文档里原来那一份。按页面资源名字写的标记内容
    /// （`/OC /名字 BDC`）会丢，要从原来的对象接回来（[`crate::PageObject::copy_marks_from`]）。
    pub fn place_in_stream(
        &self,
        mut object: DetachedObject,
        stream: usize,
        clip: Option<Rect>,
    ) -> Result<DetachedObject> {
        let (mut placed, wraps) = self.with_temp_page(100.0, 100.0, |index, page| {
            page.attach(&mut object, 0)?;
            page.generate_content()?;
            let mut wraps = 0;
            if let Some(rect) = clip {
                wrap(page, rect)?;
                wraps = 1;
            }
            while wraps < stream {
                wrap(page, EVERYTHING)?;
                wraps += 1;
            }
            Ok((self.reparse_only(index)?, wraps))
        })?;
        // 只有 `stream` 是 0 又套了剪切时序号多了 1：挪到一张空页上再解析一次，回到第 0 条
        if wraps > stream {
            placed = self.with_temp_page(100.0, 100.0, |index, page| {
                page.attach(&mut placed, 0)?;
                page.generate_content()?;
                self.reparse_only(index)
            })?;
        }
        Ok(placed)
    }

    /// 复制第 `page` 页上第 `index` 个对象（从 0 数）：图像流、图形状态字典全另是一份，原来的页面一点不动。
    /// 剪切和原来一样。复制出来的对象写在第 0 条内容流里（用 [`Document::place_in_stream`] 放回去）；按页面资源
    /// 名字写的标记内容会丢，同上。
    ///
    /// 做成 Form 时页面框变成 `/BBox`、页面矩阵变成 `/Matrix`，都会落到对象上：草稿页放到很大、不旋转，伸到页面
    /// 左下方外面的整页挪进来、摘出来以后挪回去。
    pub fn clone_object(&self, page: usize, index: usize) -> Result<DetachedObject> {
        let (count, extent) = {
            let parsed = self.load_page(page)?;
            let object = parsed.object(index).ok_or(Error::PageObject)?;
            let bounds = object.bounds().ok_or(Error::PageObject)?;
            (
                parsed.object_count(),
                union(bounds, object.clip_path_bounds()),
            )
        };
        let dx = (1.0 - extent.left).max(0.0).ceil();
        let dy = (1.0 - extent.bottom).max(0.0).ceil();
        let scratch = self.create_scratch()?;
        scratch.import_page(self, page)?;
        {
            let copy = scratch.load_page(0)?;
            let width = LARGE.max(extent.right + dx + 1.0);
            let height = LARGE.max(extent.top + dy + 1.0);
            let handle = copy.raw_page_handle();
            // SAFETY: 草稿页句柄有效；改的是草稿页自己的页面字典。
            unsafe {
                raw::FPDFPage_SetRotation(handle, 0);
                raw::FPDFPage_SetMediaBox(handle, 0.0, 0.0, width, height);
                raw::FPDFPage_SetCropBox(handle, 0.0, 0.0, width, height);
            }
            if dx > 0.0 || dy > 0.0 {
                shift_content(&copy, dx, dy)?;
            }
        }
        let xobject = self.xobject_from_page(&scratch, 0)?;
        let form = xobject.new_form()?;
        let form = form.as_object();
        let child = match form.form_object(index) {
            Some(child) if form.form_object_count() == count => child,
            _ => return Err(Error::PageObject),
        };
        let copy = form.form_remove_object(child)?;
        if dx > 0.0 || dy > 0.0 {
            let back = Matrix::translation(-dx, -dy);
            copy.as_object().transform(back)?;
            copy.as_object().transform_clip_path(back);
        }
        Ok(copy)
    }

    /// 把 `source` 第 `index` 页导进来，上面的对象按层级从下到上全摘出来，再删掉导进来的那一页。对象
    /// 用到的资源（字体、颜色空间……）留在本文档里。
    pub fn take_objects(&self, source: &Document<'_>, index: usize) -> Result<Vec<DetachedObject>> {
        let at = self.page_count();
        let last = c_int::try_from(at).map_err(|_| Error::PageObject)?;
        self.import_page(source, index)?;
        let detach = || {
            let page = self.load_page(at)?;
            let mut objects = (0..page.object_count())
                .rev()
                .map(|z| page.detach_at(z))
                .collect::<Result<Vec<_>>>()?;
            objects.reverse();
            Ok(objects)
        };
        let result = detach();
        // SAFETY: 文档有效；删的是刚才导进来、加在最后的那一页，它的句柄已经关了，别的页序号不变。
        unsafe { raw::FPDFPage_Delete(self.raw_handle(), last) };
        result
    }

    /// 在文档末尾临时加一页交给 `f`（页序号、页面），做完删掉。
    pub fn with_temp_page<T>(
        &self,
        width: f32,
        height: f32,
        f: impl FnOnce(usize, &Page<'_>) -> Result<T>,
    ) -> Result<T> {
        let index = self.page_count();
        let last = c_int::try_from(index).map_err(|_| Error::PageObject)?;
        let page = self.add_blank_page(index, width, height)?;
        let result = f(index, &page);
        drop(page);
        // SAFETY: 文档有效；删的是刚才加在最后的临时页，它的句柄都关了，别的页序号不变。
        unsafe { raw::FPDFPage_Delete(self.raw_handle(), last) };
        result
    }

    /// 重新解析第 `index` 页（临时页），上面应该正好一个对象，摘下来。
    fn reparse_only(&self, index: usize) -> Result<DetachedObject> {
        let parsed = self.load_page(index)?;
        if parsed.object_count() != 1 {
            return Err(Error::PageObject);
        }
        parsed.detach_at(0)
    }

    /// 把原来在同一条内容流里的几个对象（按层级从下到上）放到一张临时页上重新解析，让它们写在第 `stream` 条
    /// 内容流里，按原来的先后返回。临时页的 MediaBox、CropBox 照 `media`、`crop` 设：没有剪切的渐变对象包围盒
    /// 就是页面的框，要和原来的页面一样。给了 `clip` 时把那个对象的剪切路径套在它们外面，和各自原来的剪切一起
    /// 起作用（它至少要有一条剪切路径）。
    ///
    /// 返回的对象不带标记内容，要从原来的对象接回来（[`crate::PageObject::copy_marks_from`]）。摆上临时页之前
    /// 先全摘掉：临时页上没有按名字引用的属性资源（`/OC /名字 BDC`），认不出的 `BDC` 不进栈、配对的 `EMC` 照样
    /// 出栈，标记会串到别的对象上。
    pub fn reparse_in_stream(
        &self,
        mut objects: Vec<DetachedObject>,
        stream: usize,
        media: Rect,
        crop: Rect,
        clip: Option<&PageObject<'_>>,
    ) -> Result<Vec<DetachedObject>> {
        let count = objects.len();
        for object in &objects {
            object.as_object().clear_marks()?;
        }
        let (mut placed, written) = self.with_temp_page(100.0, 100.0, |index, page| {
            set_boxes(page, media, crop);
            attach_all(page, &mut objects)?;
            page.generate_content()?;
            let mut written = 0;
            if let Some(source) = clip {
                insert_clip(page, source)?;
                written = 1;
            }
            while written < stream {
                wrap(page, EVERYTHING)?;
                written += 1;
            }
            Ok((self.reparse_all(index, count)?, written))
        })?;
        // `stream` 是 0 又套了剪切时序号多了 1：挪到一张空页上再解析一次，回到第 0 条
        if written > stream {
            placed = self.with_temp_page(100.0, 100.0, |index, page| {
                set_boxes(page, media, crop);
                attach_all(page, &mut placed)?;
                page.generate_content()?;
                self.reparse_all(index, count)
            })?;
        }
        Ok(placed)
    }

    /// 重新解析第 `index` 页（临时页），上面应该正好 `count` 个对象，按层级从下到上全摘下来。
    fn reparse_all(&self, index: usize, count: usize) -> Result<Vec<DetachedObject>> {
        let parsed = self.load_page(index)?;
        if parsed.object_count() != count {
            return Err(Error::PageObject);
        }
        let mut objects = (0..count)
            .rev()
            .map(|z| parsed.detach_at(z))
            .collect::<Result<Vec<_>>>()?;
        objects.reverse();
        Ok(objects)
    }
}

fn set_boxes(page: &Page<'_>, media: Rect, crop: Rect) {
    let handle = page.raw_page_handle();
    // SAFETY: 页面句柄有效；改的是临时页自己的页面字典。
    unsafe {
        raw::FPDFPage_SetMediaBox(handle, media.left, media.bottom, media.right, media.top);
        raw::FPDFPage_SetCropBox(handle, crop.left, crop.bottom, crop.right, crop.top);
    }
}

fn attach_all(page: &Page<'_>, objects: &mut [DetachedObject]) -> Result<()> {
    for (at, object) in objects.iter_mut().enumerate() {
        page.attach(object, at)?;
    }
    Ok(())
}

/// 把 `source` 的剪切路径写在页面整个内容流前面（不套 `q … Q`），对页面上所有对象起作用。
fn insert_clip(page: &Page<'_>, source: &PageObject<'_>) -> Result<()> {
    // PDFium 不检查剪切是不是空的，没有剪切路径时会崩
    if source.clip_path_count() == 0 {
        return Err(Error::PageObject);
    }
    // SAFETY: source 有效；返回的剪切路径归对象所有，下面只读。
    let clip = unsafe { raw::FPDFPageObj_GetClipPath(source.raw_handle()) };
    if clip.is_null() {
        return Err(Error::PageObject);
    }
    // SAFETY: 页面句柄有效；clip 上面确认过有路径。
    unsafe { raw::FPDFPage_InsertClipPath(page.raw_page_handle(), clip) };
    Ok(())
}

/// 读剪切范围时记下读过的路径。同一个 `q W n … Q` 里的对象共用同一份剪切路径，点多的剪切只用读一遍。
/// 只在页面没有改过的一段时间里有效。
#[derive(Debug, Default)]
pub struct ClipBoxes {
    /// （路径第一个点的地址，点数）→ 这条路径的外接矩形。
    paths: HashMap<(usize, c_int), Option<Rect>>,
}

impl PageObject<'_> {
    /// 对象的剪切露出的范围的外接矩形：各条剪切路径外框（曲线按极值点算）的交集，坐标系和
    /// [`PageObject::bounds`] 一样。没有剪切时是 `None`；什么都不露出时返回的矩形宽或高是 0 或负数。
    /// 文字剪切不算。
    pub fn clip_box(&self, cache: &mut ClipBoxes) -> Option<Rect> {
        // SAFETY: handle 有效；返回的剪切路径归对象所有，没有剪切时是 NULL 或者空的。
        let clip = unsafe { raw::FPDFPageObj_GetClipPath(self.raw_handle()) };
        if clip.is_null() {
            return None;
        }
        // SAFETY: clip 非空且有效。
        let paths = unsafe { raw::FPDFClipPath_CountPaths(clip) };
        let mut area: Option<Rect> = None;
        for path in 0..paths.max(0) {
            // SAFETY: clip 有效，path 在 [0, CountPaths) 里。
            let segments = unsafe { raw::FPDFClipPath_CountPathSegments(clip, path) };
            // SAFETY: 同上；越界时返回 NULL。
            let first = unsafe { raw::FPDFClipPath_GetPathSegment(clip, path, 0) };
            let bounds = if first.is_null() {
                // 空路径：什么都不露出
                Some(Rect::default())
            } else {
                *cache
                    .paths
                    .entry((first as usize, segments))
                    .or_insert_with(|| outline(&clip_path_points(clip, path)))
            };
            let Some(bounds) = bounds else { continue };
            area = Some(area.map_or(bounds, |a| Rect {
                left: a.left.max(bounds.left),
                bottom: a.bottom.max(bounds.bottom),
                right: a.right.min(bounds.right),
                top: a.top.min(bounds.top),
            }));
        }
        area
    }
}

/// 路径经过的地方的外接矩形，曲线按极值点算（控制点可能在曲线外面很远）。
fn outline(points: &[ClipPoint]) -> Option<Rect> {
    let first = points.first()?;
    let mut x = (first.x, first.x);
    let mut y = (first.y, first.y);
    let widen = |range: &mut (f32, f32), v: f32| *range = (range.0.min(v), range.1.max(v));
    let mut at = (first.x, first.y);
    let mut rest = points;
    while let Some((point, after)) = rest.split_first() {
        let to = match rest {
            [c1, c2, to, ..] if c1.curve && c2.curve && to.curve && !c1.starts => {
                for v in cubic_extremes(at.0, c1.x, c2.x, to.x) {
                    widen(&mut x, v);
                }
                for v in cubic_extremes(at.1, c1.y, c2.y, to.y) {
                    widen(&mut y, v);
                }
                rest = &rest[3..];
                to
            }
            _ => {
                rest = after;
                point
            }
        };
        widen(&mut x, to.x);
        widen(&mut y, to.y);
        at = (to.x, to.y);
    }
    Some(Rect {
        left: x.0,
        bottom: y.0,
        right: x.1,
        top: y.1,
    })
}

/// 三次贝塞尔曲线一个分量在两端之间取到极值的地方（端点另算）。
fn cubic_extremes(p0: f32, p1: f32, p2: f32, p3: f32) -> impl Iterator<Item = f32> {
    // 导数是 a·t² + b·t + c（约掉了 3）
    let a = p3 - 3.0 * p2 + 3.0 * p1 - p0;
    let b = 2.0 * (p2 - 2.0 * p1 + p0);
    let c = p1 - p0;
    let roots = if a.abs() < 1e-6 {
        [-c / b, f32::NAN]
    } else {
        let root = (b * b - 4.0 * a * c).sqrt();
        [(-b + root) / (2.0 * a), (-b - root) / (2.0 * a)]
    };
    // 没有根时是 NaN，比较不成立，去掉了
    roots
        .into_iter()
        .filter(|t| (0.0..=1.0).contains(t))
        .map(move |t| {
            let s = 1.0 - t;
            s * s * s * p0 + 3.0 * s * s * t * p1 + 3.0 * s * t * t * p2 + t * t * t * p3
        })
}

impl Page<'_> {
    /// 在页面整个内容流前面加一条 `q`、后面加一条 `Q`，中间原来的流不动。页面对象记着的流序号就对不上了：之后要
    /// 关掉这一页重新加载，在这之前从这一页摘下来的对象不能再插回来。
    pub fn wrap_content(&self) -> Result<()> {
        shift_content(self, 0.0, 0.0)
    }
}

/// 在页面整个内容流外面套一层 `q rect re W* n … Q`。
fn wrap(page: &Page<'_>, rect: Rect) -> Result<()> {
    let rect = raw::FS_RECTF {
        left: rect.left,
        top: rect.top,
        right: rect.right,
        bottom: rect.bottom,
    };
    // SAFETY: 页面句柄有效；rect 在调用期间有效；矩阵可以是空的，表示不变换。
    let ok = unsafe { raw::FPDFPage_TransFormWithClip(page.raw_page_handle(), ptr::null(), &rect) };
    if ok == 0 {
        return Err(Error::PageObject);
    }
    Ok(())
}

/// 把页面整个内容挪 `(dx, dy)`（外面套一层 `q 1 0 0 1 dx dy cm … Q`）。
fn shift_content(page: &Page<'_>, dx: f32, dy: f32) -> Result<()> {
    let matrix = raw::FS_MATRIX {
        a: 1.0,
        b: 0.0,
        c: 0.0,
        d: 1.0,
        e: dx,
        f: dy,
    };
    // SAFETY: 页面句柄有效；matrix 在调用期间有效；剪切矩形可以是空的，表示不剪。
    let ok =
        unsafe { raw::FPDFPage_TransFormWithClip(page.raw_page_handle(), &matrix, ptr::null()) };
    if ok == 0 {
        return Err(Error::PageObject);
    }
    Ok(())
}

/// 两个矩形都包住的最小矩形。
fn union(a: Rect, b: Option<Rect>) -> Rect {
    b.map_or(a, |b| Rect {
        left: a.left.min(b.left),
        bottom: a.bottom.min(b.bottom),
        right: a.right.max(b.right),
        top: a.top.max(b.top),
    })
}
