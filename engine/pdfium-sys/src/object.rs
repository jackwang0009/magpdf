use std::ffi::{c_int, c_uint, c_ulong};
use std::marker::PhantomData;

use crate::error::{Error, Result};
use crate::font::Font;
use crate::geom::{Matrix, Rect, Rgba};
use crate::page::DetachedObject;
use crate::raw;

/// 页面对象类型，对应 `FPDF_PAGEOBJ_*`。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ObjectKind {
    Text,
    Path,
    Image,
    Shading,
    Form,
    Unknown,
}

impl ObjectKind {
    fn from_raw(v: i32) -> Self {
        match u32::try_from(v).unwrap_or(u32::MAX) {
            raw::FPDF_PAGEOBJ_TEXT => Self::Text,
            raw::FPDF_PAGEOBJ_PATH => Self::Path,
            raw::FPDF_PAGEOBJ_IMAGE => Self::Image,
            raw::FPDF_PAGEOBJ_SHADING => Self::Shading,
            raw::FPDF_PAGEOBJ_FORM => Self::Form,
            _ => Self::Unknown,
        }
    }
}

/// 文字渲染模式（`Tr` 操作符），对应 `FPDF_TEXTRENDERMODE_*`。
///
/// `Invisible`（`Tr 3`）常见于扫描件的 OCR 文字层（方案 4.3、6.2）；`*Clip` 模式的文字块
/// 要整体当作一个对象（方案 2.3 第 3 条）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TextRenderMode {
    Fill,
    Stroke,
    FillStroke,
    Invisible,
    FillClip,
    StrokeClip,
    FillStrokeClip,
    Clip,
}

impl TextRenderMode {
    fn from_raw(v: raw::FPDF_TEXT_RENDERMODE) -> Option<Self> {
        Some(match v {
            raw::FPDF_TEXTRENDERMODE_FILL => Self::Fill,
            raw::FPDF_TEXTRENDERMODE_STROKE => Self::Stroke,
            raw::FPDF_TEXTRENDERMODE_FILL_STROKE => Self::FillStroke,
            raw::FPDF_TEXTRENDERMODE_INVISIBLE => Self::Invisible,
            raw::FPDF_TEXTRENDERMODE_FILL_CLIP => Self::FillClip,
            raw::FPDF_TEXTRENDERMODE_STROKE_CLIP => Self::StrokeClip,
            raw::FPDF_TEXTRENDERMODE_FILL_STROKE_CLIP => Self::FillStrokeClip,
            raw::FPDF_TEXTRENDERMODE_CLIP => Self::Clip,
            _ => return None,
        })
    }

    /// 字形是否不会画出来（`Tr 3` 与 `Tr 7`）。
    pub fn is_invisible(self) -> bool {
        matches!(self, Self::Invisible | Self::Clip)
    }

    /// 是否把字形加入剪切路径（`Tr 4`–`Tr 7`）。
    pub fn is_clip(self) -> bool {
        matches!(
            self,
            Self::FillClip | Self::StrokeClip | Self::FillStrokeClip | Self::Clip
        )
    }
}

/// 路径怎么填充，对应 `FPDF_FILLMODE_*`。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FillMode {
    /// 不填充
    None,
    /// 奇偶规则（`f*`）
    EvenOdd,
    /// 非零缠绕（`f`）
    Winding,
}

impl FillMode {
    fn raw(self) -> c_int {
        let mode = match self {
            Self::None => raw::FPDF_FILLMODE_NONE,
            Self::EvenOdd => raw::FPDF_FILLMODE_ALTERNATE,
            Self::Winding => raw::FPDF_FILLMODE_WINDING,
        };
        mode as c_int
    }
}

/// 线帽（`J`），对应 `FPDF_LINECAP_*`。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum LineCap {
    Butt,
    Round,
    Square,
}

/// 线段接头（`j`），对应 `FPDF_LINEJOIN_*`。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum LineJoin {
    Miter,
    Round,
    Bevel,
}

/// 路径里的一段：`MoveTo` 起一条子路径，`LineTo` 画到这一点，曲线是连着的三个 `BezierTo`（两个控制点、终点）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SegmentKind {
    MoveTo,
    LineTo,
    BezierTo,
}

/// 路径上的一个点（对象自己的坐标，还没乘对象矩阵）。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PathSegment {
    pub kind: SegmentKind,
    pub x: f32,
    pub y: f32,
    /// 画完这一点接着闭合子路径（`h`）
    pub close: bool,
}

/// 页面上的一个对象（文字、路径、图像、渐变或 Form XObject）。
///
/// 非拥有句柄：对象归页面（或其所在的 Form）所有，寿命由 `'page` 约束。
#[derive(Clone, Copy)]
pub struct PageObject<'page> {
    handle: raw::FPDF_PAGEOBJECT,
    _marker: PhantomData<&'page ()>,
}

impl std::fmt::Debug for PageObject<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PageObject")
            .field("kind", &self.kind())
            .field("bounds", &self.bounds())
            .finish()
    }
}

impl PageObject<'_> {
    /// # Safety
    /// `handle` 必须是属于某个仍然存活的页面或 Form 的有效对象句柄。
    pub(crate) unsafe fn from_raw(handle: raw::FPDF_PAGEOBJECT) -> Self {
        Self {
            handle,
            _marker: PhantomData,
        }
    }

    pub(crate) fn raw_handle(&self) -> raw::FPDF_PAGEOBJECT {
        self.handle
    }

    /// 句柄的不透明标识：同一页面存活期间，指向同一个对象的句柄返回相同的值。
    ///
    /// 只用于在同一页面内判断"是不是同一个对象"（例如把字符归到所属的文字对象，方案 5.1），
    /// 页面关闭后没有意义，也不能跨页面、跨进程比较或持久化。
    pub fn handle_id(&self) -> usize {
        self.handle as usize
    }

    pub fn kind(&self) -> ObjectKind {
        // SAFETY: handle 有效。
        ObjectKind::from_raw(unsafe { raw::FPDFPageObj_GetType(self.handle) })
    }

    /// 文字对象的渲染模式；非文字对象或 PDFium 不认识的模式返回 `None`。
    pub fn text_render_mode(&self) -> Option<TextRenderMode> {
        if self.kind() != ObjectKind::Text {
            return None;
        }
        // SAFETY: handle 是有效的文字对象；非文字对象时 PDFium 返回 UNKNOWN，上面已排除。
        TextRenderMode::from_raw(unsafe { raw::FPDFTextObj_GetTextRenderMode(self.handle) })
    }

    /// 路径怎么画：（填不填充，描不描边）。非路径对象返回 `None`。
    pub fn path_draw_mode(&self) -> Option<(bool, bool)> {
        self.path_modes()
            .map(|(fill, stroke)| (fill != FillMode::None, stroke))
    }

    /// 路径的填充规则和描不描边。非路径对象返回 `None`。
    pub fn path_modes(&self) -> Option<(FillMode, bool)> {
        if self.kind() != ObjectKind::Path {
            return None;
        }
        let (mut fill, mut stroke): (c_int, raw::FPDF_BOOL) = (0, 0);
        // SAFETY: handle 是有效的路径对象，两个输出指针有效。
        let ok = unsafe { raw::FPDFPath_GetDrawMode(self.handle, &mut fill, &mut stroke) };
        if ok == 0 {
            return None;
        }
        let fill = match u32::try_from(fill).unwrap_or(raw::FPDF_FILLMODE_NONE) {
            raw::FPDF_FILLMODE_ALTERNATE => FillMode::EvenOdd,
            raw::FPDF_FILLMODE_WINDING => FillMode::Winding,
            _ => FillMode::None,
        };
        Some((fill, stroke != 0))
    }

    /// 改路径的画法（`FPDFPath_SetDrawMode`）：填充规则，描不描边。非路径对象报错。
    pub fn set_draw_mode(&self, fill: FillMode, stroke: bool) -> Result<()> {
        if self.kind() != ObjectKind::Path {
            return Err(Error::PageObject);
        }
        // SAFETY: handle 是有效的路径对象，填充规则取 PDFium 定义的值。
        let ok = unsafe {
            raw::FPDFPath_SetDrawMode(self.handle, fill.raw(), raw::FPDF_BOOL::from(stroke))
        };
        ok_or_page_object(ok)
    }

    /// 线宽，对象自己的坐标里（还没乘对象矩阵）。
    pub fn stroke_width(&self) -> Option<f32> {
        let mut width = 0f32;
        // SAFETY: handle 有效，width 是有效的输出位置。
        let ok = unsafe { raw::FPDFPageObj_GetStrokeWidth(self.handle, &mut width) };
        (ok != 0).then_some(width)
    }

    /// 改线宽（`w`），不能是负的。这几个改画法的接口不重算包围盒，插回页面（或 [`PageObject::mark_modified`]）时才算。
    pub fn set_stroke_width(&self, width: f32) -> Result<()> {
        if !width.is_finite() {
            return Err(Error::PageObject);
        }
        // SAFETY: handle 有效。
        ok_or_page_object(unsafe { raw::FPDFPageObj_SetStrokeWidth(self.handle, width) })
    }

    /// 线帽（`J`）。
    pub fn line_cap(&self) -> Option<LineCap> {
        // SAFETY: handle 有效。
        let cap = unsafe { raw::FPDFPageObj_GetLineCap(self.handle) };
        match u32::try_from(cap).ok()? {
            raw::FPDF_LINECAP_BUTT => Some(LineCap::Butt),
            raw::FPDF_LINECAP_ROUND => Some(LineCap::Round),
            raw::FPDF_LINECAP_PROJECTING_SQUARE => Some(LineCap::Square),
            _ => None,
        }
    }

    pub fn set_line_cap(&self, cap: LineCap) -> Result<()> {
        let cap = match cap {
            LineCap::Butt => raw::FPDF_LINECAP_BUTT,
            LineCap::Round => raw::FPDF_LINECAP_ROUND,
            LineCap::Square => raw::FPDF_LINECAP_PROJECTING_SQUARE,
        };
        // SAFETY: handle 有效，线帽取 PDFium 定义的值。
        ok_or_page_object(unsafe { raw::FPDFPageObj_SetLineCap(self.handle, cap as c_int) })
    }

    /// 线段接头（`j`）。
    pub fn line_join(&self) -> Option<LineJoin> {
        // SAFETY: handle 有效。
        let join = unsafe { raw::FPDFPageObj_GetLineJoin(self.handle) };
        match u32::try_from(join).ok()? {
            raw::FPDF_LINEJOIN_MITER => Some(LineJoin::Miter),
            raw::FPDF_LINEJOIN_ROUND => Some(LineJoin::Round),
            raw::FPDF_LINEJOIN_BEVEL => Some(LineJoin::Bevel),
            _ => None,
        }
    }

    pub fn set_line_join(&self, join: LineJoin) -> Result<()> {
        let join = match join {
            LineJoin::Miter => raw::FPDF_LINEJOIN_MITER,
            LineJoin::Round => raw::FPDF_LINEJOIN_ROUND,
            LineJoin::Bevel => raw::FPDF_LINEJOIN_BEVEL,
        };
        // SAFETY: handle 有效，接头取 PDFium 定义的值。
        ok_or_page_object(unsafe { raw::FPDFPageObj_SetLineJoin(self.handle, join as c_int) })
    }

    /// 虚线数组和起始相位（`d`），实线是空数组。
    pub fn dash(&self) -> Option<(Vec<f32>, f32)> {
        // SAFETY: handle 有效。
        let count = unsafe { raw::FPDFPageObj_GetDashCount(self.handle) };
        let mut pattern = vec![0f32; usize::try_from(count).ok()?];
        if !pattern.is_empty() {
            // SAFETY: handle 有效，pattern 有 count 个位置。
            let ok = unsafe {
                raw::FPDFPageObj_GetDashArray(self.handle, pattern.as_mut_ptr(), pattern.len())
            };
            if ok == 0 {
                return None;
            }
        }
        let mut phase = 0f32;
        // SAFETY: handle 有效，phase 是有效的输出位置。
        let ok = unsafe { raw::FPDFPageObj_GetDashPhase(self.handle, &mut phase) };
        (ok != 0).then_some((pattern, phase))
    }

    pub fn set_dash(&self, pattern: &[f32], phase: f32) -> Result<()> {
        // SAFETY: handle 有效；pattern 在调用期间有效，长度和传进去的个数一致（个数为 0 时 PDFium 不读指针）。
        let ok = unsafe {
            raw::FPDFPageObj_SetDashArray(self.handle, pattern.as_ptr(), pattern.len(), phase)
        };
        ok_or_page_object(ok)
    }

    /// 路径上的点，按画的先后（`FPDFPath_GetPathSegment`），对象自己的坐标。非路径对象、读不出来返回 `None`。
    pub fn path_segments(&self) -> Option<Vec<PathSegment>> {
        if self.kind() != ObjectKind::Path {
            return None;
        }
        // SAFETY: handle 是有效的路径对象。
        let count = unsafe { raw::FPDFPath_CountSegments(self.handle) };
        (0..count.max(0))
            .map(|index| {
                // SAFETY: index 在 [0, CountSegments) 里；返回的线段归路径对象，不需要释放。
                let segment = unsafe { raw::FPDFPath_GetPathSegment(self.handle, index) };
                if segment.is_null() {
                    return None;
                }
                let (mut x, mut y) = (0f32, 0f32);
                // SAFETY: segment 有效，x、y 是有效的输出位置。
                let read = unsafe { raw::FPDFPathSegment_GetPoint(segment, &mut x, &mut y) };
                // SAFETY: segment 有效。
                let kind = unsafe { raw::FPDFPathSegment_GetType(segment) };
                // SAFETY: segment 有效。
                let close = unsafe { raw::FPDFPathSegment_GetClose(segment) };
                let kind = match u32::try_from(kind).ok()? {
                    raw::FPDF_SEGMENT_MOVETO => SegmentKind::MoveTo,
                    raw::FPDF_SEGMENT_LINETO => SegmentKind::LineTo,
                    raw::FPDF_SEGMENT_BEZIERTO => SegmentKind::BezierTo,
                    _ => return None,
                };
                (read != 0).then_some(PathSegment {
                    kind,
                    x,
                    y,
                    close: close != 0,
                })
            })
            .collect()
    }

    /// 对象在页面坐标里的包围盒。
    pub fn bounds(&self) -> Option<Rect> {
        let mut r = Rect::default();
        // SAFETY: handle 有效，四个输出指针均指向有效的 f32。
        let ok = unsafe {
            raw::FPDFPageObj_GetBounds(
                self.handle,
                &mut r.left,
                &mut r.bottom,
                &mut r.right,
                &mut r.top,
            )
        };
        (ok != 0).then_some(r)
    }

    /// 对象矩阵。文字、图像、Form 对象有自己的矩阵；路径对象返回其变换矩阵。
    pub fn matrix(&self) -> Option<Matrix> {
        let mut m = raw::FS_MATRIX {
            a: 0.0,
            b: 0.0,
            c: 0.0,
            d: 0.0,
            e: 0.0,
            f: 0.0,
        };
        // SAFETY: handle 有效，m 是有效的输出位置。
        let ok = unsafe { raw::FPDFPageObj_GetMatrix(self.handle, &mut m) };
        (ok != 0).then(|| Matrix::from_fs(m))
    }

    pub fn set_matrix(&self, matrix: Matrix) -> Result<()> {
        let m = matrix.to_fs();
        // SAFETY: handle 有效，m 在调用期间有效。
        let ok = unsafe { raw::FPDFPageObj_SetMatrix(self.handle, &m) };
        if ok == 0 {
            Err(Error::PageObject)
        } else {
            Ok(())
        }
    }

    /// 将对象与下面的内容按正片叠底混合。
    pub fn set_multiply_blend(&self) {
        // SAFETY: 页面对象有效，混合模式是静态的 NUL 结尾 PDF 名称。
        unsafe { raw::FPDFPageObj_SetBlendMode(self.handle, c"Multiply".as_ptr()) };
    }

    /// 在现有矩阵上叠加一个变换。
    ///
    /// 使用 `FPDFPageObj_Transform`（六个 double），改过的对象会被置脏。路径对象只把矩阵接到对象矩阵上，
    /// 路径点不动：线宽、虚线跟着矩阵一起缩放。
    pub fn transform(&self, matrix: Matrix) -> Result<()> {
        // SAFETY: handle 有效；该 API 无返回值。
        unsafe {
            raw::FPDFPageObj_Transform(
                self.handle,
                matrix.a as f64,
                matrix.b as f64,
                matrix.c as f64,
                matrix.d as f64,
                matrix.e as f64,
                matrix.f as f64,
            );
        }
        Ok(())
    }

    /// 把对象标记为"已修改"，使 [`Page::generate_content`](crate::Page::generate_content) 重写它所在的内容流。
    ///
    /// 公共 API 没有直接的 `SetDirty`，这里用单位矩阵变换触发（PDFium 在 `FPDFPageObj_Transform*` 里置脏）。
    /// 往返测试（P0 计划 V02）依赖这一点，应在报告里核对保存后的内容流确实被重写。
    pub fn mark_modified(&self) -> Result<()> {
        self.transform(Matrix::IDENTITY)
    }

    pub fn fill_color(&self) -> Option<Rgba> {
        let (mut r, mut g, mut b, mut a): (c_uint, c_uint, c_uint, c_uint) = (0, 0, 0, 0);
        // SAFETY: handle 有效，四个输出指针有效。
        let ok =
            unsafe { raw::FPDFPageObj_GetFillColor(self.handle, &mut r, &mut g, &mut b, &mut a) };
        (ok != 0).then(|| to_rgba(r, g, b, a))
    }

    pub fn set_fill_color(&self, color: Rgba) -> Result<()> {
        // SAFETY: handle 有效。
        let ok = unsafe {
            raw::FPDFPageObj_SetFillColor(
                self.handle,
                color.r.into(),
                color.g.into(),
                color.b.into(),
                color.a.into(),
            )
        };
        if ok == 0 {
            Err(Error::PageObject)
        } else {
            Ok(())
        }
    }

    pub fn stroke_color(&self) -> Option<Rgba> {
        let (mut r, mut g, mut b, mut a): (c_uint, c_uint, c_uint, c_uint) = (0, 0, 0, 0);
        // SAFETY: handle 有效，四个输出指针有效。
        let ok =
            unsafe { raw::FPDFPageObj_GetStrokeColor(self.handle, &mut r, &mut g, &mut b, &mut a) };
        (ok != 0).then(|| to_rgba(r, g, b, a))
    }

    pub fn set_stroke_color(&self, color: Rgba) -> Result<()> {
        // SAFETY: handle 有效。
        let ok = unsafe {
            raw::FPDFPageObj_SetStrokeColor(
                self.handle,
                color.r.into(),
                color.g.into(),
                color.b.into(),
                color.a.into(),
            )
        };
        if ok == 0 {
            Err(Error::PageObject)
        } else {
            Ok(())
        }
    }

    /// 对象是否带透明（混合模式、透明度、软蒙版），拖动预览时需要区别处理（方案 3.2）。
    pub fn has_transparency(&self) -> bool {
        // SAFETY: handle 有效。
        unsafe { raw::FPDFPageObj_HasTransparency(self.handle) != 0 }
    }

    /// 文字对象使用的字体；非文字对象或字体缺失时返回 `None`。
    pub fn font(&self) -> Option<Font<'_>> {
        if self.kind() != ObjectKind::Text {
            return None;
        }
        // SAFETY: handle 是有效的文字对象；返回的是 PDFium 内部持有的非拥有引用。
        let font = unsafe { raw::FPDFTextObj_GetFont(self.handle) };
        // SAFETY: font 非空时归该文字对象所有，寿命由返回值的生命周期约束在本对象之内。
        (!font.is_null()).then(|| unsafe { Font::from_raw(font) })
    }

    /// 所属标记内容的 MCID，没有时返回 `None`。
    pub fn marked_content_id(&self) -> Option<i32> {
        // SAFETY: handle 有效。
        let id = unsafe { raw::FPDFPageObj_GetMarkedContentID(self.handle) };
        (id >= 0).then_some(id)
    }

    /// Form XObject 内部的对象数量；非 Form 对象返回 0。
    pub fn form_object_count(&self) -> usize {
        if self.kind() != ObjectKind::Form {
            return 0;
        }
        // SAFETY: handle 是有效的 Form 对象。
        let n = unsafe { raw::FPDFFormObj_CountObjects(self.handle) };
        usize::try_from(n).unwrap_or(0)
    }

    /// 取 Form XObject 内部第 `index` 个对象。
    pub fn form_object(&self, index: usize) -> Option<PageObject<'_>> {
        if self.kind() != ObjectKind::Form {
            return None;
        }
        let idx = c_ulong::try_from(index).ok()?;
        // SAFETY: handle 是有效的 Form 对象；越界时返回 NULL。
        let obj = unsafe { raw::FPDFFormObj_GetObject(self.handle, idx) };
        // SAFETY: obj 非空时归该 Form 所有，寿命不超过它。
        (!obj.is_null()).then(|| unsafe { PageObject::from_raw(obj) })
    }

    /// 遍历 Form XObject 内部的对象（一层，不递归）。
    pub fn form_objects(&self) -> impl Iterator<Item = PageObject<'_>> + '_ {
        (0..self.form_object_count()).filter_map(move |i| self.form_object(i))
    }

    /// 把 Form 里的一个子对象摘出来（`FPDFFormObj_RemoveObject`），所有权交给调用方。
    ///
    /// `self` 必须是 Form 对象，`child` 必须是用 [`PageObject::form_object`] 从它里面取到的子对象，
    /// 否则返回错误。摘下之后：
    ///
    /// - 这个 Form 少了一个子对象，之后的子对象下标往前挪，之前取到的下标要重新取；
    /// - 传进来的 `child`（以及它的拷贝）不能再用，要用返回的 [`DetachedObject`]；
    /// - 子对象的矩阵、剪切路径还是它在 Form 里的坐标（Form 空间）。移到页面上要自己乘 Form 对象的矩阵，
    ///   路径点、文字位置用 [`PageObject::transform`]，剪切路径用 [`PageObject::transform_clip_path`]；
    /// - 子对象不再依赖这份 Form 所在的页面：页面关掉之后它仍然可以插进别的页面。
    ///
    /// 只在内存里摘：Form 的内容流不会跟着改，`FPDFPage_GenerateContent` 也不会重写它。
    pub fn form_remove_object(&self, child: PageObject<'_>) -> Result<DetachedObject> {
        if self.kind() != ObjectKind::Form {
            return Err(Error::PageObject);
        }
        let child = child.raw_handle();
        // SAFETY: self 是有效的 Form 对象，child 是调用方从它里面取到的子对象；
        // 成功时所有权交给调用方，失败时什么也没变。
        let ok = unsafe { raw::FPDFFormObj_RemoveObject(self.handle, child) };
        if ok == 0 {
            return Err(Error::PageObject);
        }
        // SAFETY: child 已从 Form 摘下，不再属于任何页面或 Form，由 DetachedObject 接管并负责销毁。
        Ok(DetachedObject::adopt(unsafe {
            PageObject::from_raw(child)
        }))
    }

    /// 变换对象的剪切路径（`FPDFPageObj_TransformClipPath`），不动对象本身。
    ///
    /// [`PageObject::transform`] 只动对象自己的路径点和矩阵，剪切路径不跟着走；把对象从一个坐标系
    /// 搬到另一个坐标系（比如把 Form 里的子对象搬到页面上）时，两个都要变换，对象才还在原来的剪切里面。
    /// 对象没有剪切路径时什么也不做。剪切路径是几个对象共用的数据，这里只改这个对象自己的那一份。
    pub fn transform_clip_path(&self, matrix: Matrix) {
        // SAFETY: handle 有效；该 API 无返回值，对象没有剪切路径时直接返回。
        unsafe {
            raw::FPDFPageObj_TransformClipPath(
                self.handle,
                f64::from(matrix.a),
                f64::from(matrix.b),
                f64::from(matrix.c),
                f64::from(matrix.d),
                f64::from(matrix.e),
                f64::from(matrix.f),
            );
        }
    }

    /// 对象的剪切路径有几条（`FPDFClipPath_CountPaths`）。没有剪切时是 0。
    ///
    /// PDFium 解析内容流时会去掉包得住对象的单个矩形剪切，所以 0 不等于内容流里没有写剪切。
    pub fn clip_path_count(&self) -> usize {
        // SAFETY: handle 有效；返回的剪切路径归对象所在的页面，不需要释放，没有剪切时是 NULL。
        let clip = unsafe { raw::FPDFPageObj_GetClipPath(self.handle) };
        if clip.is_null() {
            return 0;
        }
        // SAFETY: clip 非空且有效。
        let count = unsafe { raw::FPDFClipPath_CountPaths(clip) };
        usize::try_from(count).unwrap_or(0)
    }

    /// 逐条读出剪切路径的点（`FPDFClipPath_GetPathSegment`），坐标系和对象的路径点一样；没有剪切时是空的。
    /// 读不出来的点当作曲线上的点（按“不是矩形”处理）。
    pub fn clip_paths(&self) -> Vec<Vec<ClipPoint>> {
        // SAFETY: handle 有效；返回的剪切路径归对象所在的页面，不需要释放，没有剪切时是 NULL。
        let clip = unsafe { raw::FPDFPageObj_GetClipPath(self.handle) };
        if clip.is_null() {
            return Vec::new();
        }
        // SAFETY: clip 非空且有效。
        let paths = unsafe { raw::FPDFClipPath_CountPaths(clip) };
        (0..paths.max(0))
            .map(|path| {
                // SAFETY: clip 有效，path 在 [0, CountPaths) 里。
                let segments = unsafe { raw::FPDFClipPath_CountPathSegments(clip, path) };
                (0..segments.max(0))
                    .map(|index| {
                        // SAFETY: path、index 都在范围内；返回的线段归剪切路径，不需要释放。
                        let segment =
                            unsafe { raw::FPDFClipPath_GetPathSegment(clip, path, index) };
                        let (mut x, mut y) = (0f32, 0f32);
                        // SAFETY: segment 非空时有效，x、y 是有效的输出位置。
                        let read = !segment.is_null()
                            && unsafe { raw::FPDFPathSegment_GetPoint(segment, &mut x, &mut y) }
                                != 0;
                        let kind = if read {
                            // SAFETY: 上面读到了点，segment 非空且有效。
                            unsafe { raw::FPDFPathSegment_GetType(segment) }
                        } else {
                            raw::FPDF_SEGMENT_UNKNOWN
                        };
                        ClipPoint {
                            x,
                            y,
                            starts: u32::try_from(kind)
                                .is_ok_and(|k| k == raw::FPDF_SEGMENT_MOVETO),
                            curve: !u32::try_from(kind).is_ok_and(|k| {
                                k == raw::FPDF_SEGMENT_MOVETO || k == raw::FPDF_SEGMENT_LINETO
                            }),
                        }
                    })
                    .collect()
            })
            .collect()
    }

    /// 所有剪切路径的点（含曲线的控制点）的外接矩形，坐标系和对象的路径点一样。
    /// 没有剪切路径（或者里面一个点也读不到）时返回 `None`。
    ///
    /// 只看点的范围，不求剪切路径的交集，也不判断路径是不是闭合：够用来判断“剪切跟着对象搬过没有”。
    pub fn clip_path_bounds(&self) -> Option<Rect> {
        // SAFETY: handle 有效；返回的剪切路径归对象所在的页面，不需要释放，没有剪切时是 NULL。
        let clip = unsafe { raw::FPDFPageObj_GetClipPath(self.handle) };
        if clip.is_null() {
            return None;
        }
        // SAFETY: clip 非空且有效。
        let paths = unsafe { raw::FPDFClipPath_CountPaths(clip) };
        let mut bounds: Option<Rect> = None;
        for path in 0..paths.max(0) {
            // SAFETY: clip 有效，path 在 [0, CountPaths) 里。
            let segments = unsafe { raw::FPDFClipPath_CountPathSegments(clip, path) };
            for index in 0..segments.max(0) {
                // SAFETY: path、index 都在范围内；返回的线段归剪切路径，不需要释放。
                let segment = unsafe { raw::FPDFClipPath_GetPathSegment(clip, path, index) };
                if segment.is_null() {
                    continue;
                }
                let (mut x, mut y) = (0f32, 0f32);
                // SAFETY: segment 非空且有效，x、y 是有效的输出位置。
                let ok = unsafe { raw::FPDFPathSegment_GetPoint(segment, &mut x, &mut y) };
                if ok == 0 {
                    continue;
                }
                bounds = Some(match bounds {
                    None => Rect {
                        left: x,
                        bottom: y,
                        right: x,
                        top: y,
                    },
                    Some(b) => Rect {
                        left: b.left.min(x),
                        bottom: b.bottom.min(y),
                        right: b.right.max(x),
                        top: b.top.max(y),
                    },
                });
            }
        }
        bounds
    }
}

/// 剪切路径里的一个点（[`PageObject::clip_paths`]）。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ClipPoint {
    pub x: f32,
    pub y: f32,
    /// 起一条新的子路径（`MoveTo`）。
    pub starts: bool,
    /// 贝塞尔曲线上的点（控制点或终点）。
    pub curve: bool,
}

fn ok_or_page_object(ok: raw::FPDF_BOOL) -> Result<()> {
    if ok == 0 {
        Err(Error::PageObject)
    } else {
        Ok(())
    }
}

fn to_rgba(r: c_uint, g: c_uint, b: c_uint, a: c_uint) -> Rgba {
    let clamp = |v: c_uint| u8::try_from(v.min(255)).unwrap_or(255);
    Rgba {
        r: clamp(r),
        g: clamp(g),
        b: clamp(b),
        a: clamp(a),
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use super::ObjectKind;
    use crate::{Document, Library, Matrix, Rect};

    /// 同一进程只能有一个 Library，用到 PDFium 的测试串行跑。
    static SERIAL: Mutex<()> = Mutex::new(());

    /// 拼一份交叉引用表正确的 PDF：对象号从 1 开始，按顺序给。
    fn build_pdf(objects: &[Vec<u8>]) -> Vec<u8> {
        let mut out = b"%PDF-1.7\n".to_vec();
        let mut offsets = Vec::new();
        for (index, body) in objects.iter().enumerate() {
            offsets.push(out.len());
            out.extend_from_slice(format!("{} 0 obj\n", index + 1).as_bytes());
            out.extend_from_slice(body);
            out.extend_from_slice(b"\nendobj\n");
        }
        let xref = out.len();
        out.extend_from_slice(format!("xref\n0 {}\n", objects.len() + 1).as_bytes());
        out.extend_from_slice(b"0000000000 65535 f \n");
        for offset in offsets {
            out.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes());
        }
        out.extend_from_slice(
            format!(
                "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n",
                objects.len() + 1
            )
            .as_bytes(),
        );
        out
    }

    fn stream(dict: &str, data: &[u8]) -> Vec<u8> {
        let mut body = format!("<< {dict} /Length {} >>\nstream\n", data.len()).into_bytes();
        body.extend_from_slice(data);
        body.extend_from_slice(b"\nendstream");
        body
    }

    /// 一页 200×100，页面上把 `/Fm1` 放大一倍画在 (10, 5)，外面包着一层可选内容的标记内容（`/OC … BDC`）。
    /// Form 的 BBox 是 40×20，里面三个路径：红块、蓝块、一块被 `(5,5)-(15,15)` 剪切的绿块（第 2 个子对象）。
    fn sample() -> Vec<u8> {
        build_pdf(&[
            b"<< /Type /Catalog /Pages 2 0 R >>".to_vec(),
            b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_vec(),
            b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Contents 4 0 R \
              /Resources << /XObject << /Fm1 5 0 R >> /Properties << /MC0 6 0 R >> >> >>"
                .to_vec(),
            stream("", b"/OC /MC0 BDC q 2 0 0 2 10 5 cm /Fm1 Do Q EMC"),
            stream(
                "/Type /XObject /Subtype /Form /BBox [0 0 40 20]",
                b"1 0 0 rg 0 0 20 10 re f 0 0 1 rg 20 10 20 10 re f \
                  q 5 5 10 10 re W n 0 1 0 rg 0 0 40 20 re f Q",
            ),
            b"<< /Type /OCG /Name (Layer) >>".to_vec(),
        ])
    }

    fn translate(e: f32, f: f32) -> Matrix {
        Matrix {
            e,
            f,
            ..Matrix::IDENTITY
        }
    }

    fn close(a: f32, b: f32) -> bool {
        (a - b).abs() < 0.01
    }

    #[test]
    fn a_removed_child_is_owned_by_the_caller_and_leaves_the_form() {
        let _guard = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let lib = Library::init().expect("PDFium");
        let doc = Document::load_bytes(&lib, sample(), None).expect("打开");
        let page = doc.keep_page(0).expect("页");
        let form = page.object(0).expect("Form");
        assert_eq!(form.kind(), ObjectKind::Form);
        assert_eq!(form.form_object_count(), 3);
        // 外面的标记内容在 Form 对象身上，不在它里面的子对象身上。
        assert!(form.has_mark("OC"));
        assert!(!form.has_mark("MagComponent"));
        assert!(!form.form_object(0).expect("子对象").has_mark("OC"));

        let child = form.form_object(1).expect("子对象");
        let child_bounds = child.bounds().expect("范围");
        let mut detached = form.form_remove_object(child).expect("摘出来");
        assert_eq!(form.form_object_count(), 2);
        // 摘出来的对象在 Form 空间里：蓝块 (20,10)-(40,20)，还没乘 Form 对象的矩阵。
        let bounds = detached.as_object().bounds().expect("范围");
        assert!(close(bounds.left, child_bounds.left) && close(bounds.left, 20.0));
        assert!(close(bounds.top, 20.0));

        // 插进页面：成为页面上的普通对象，画在 Form 后面一层。
        page.attach(&mut detached, 1).expect("插入");
        assert_eq!(page.object_count(), 2);
        let inserted = page.object(1).expect("新对象");
        assert_eq!(inserted.kind(), ObjectKind::Path);
        assert_eq!(page.object(0).expect("Form").form_object_count(), 2);
    }

    #[test]
    fn removing_from_a_non_form_or_a_stranger_fails() {
        let _guard = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let lib = Library::init().expect("PDFium");
        let doc = Document::load_bytes(&lib, sample(), None).expect("打开");
        let page = doc.keep_page(0).expect("页");
        let form = page.object(0).expect("Form");
        let other = doc.load_page(0).expect("另一份");
        let other_form = other.object(0).expect("Form");
        let stranger = other_form.form_object(0).expect("子对象");
        // 子对象不在这个 Form 里：PDFium 不认，什么也不变。
        assert!(form.form_remove_object(stranger).is_err());
        assert_eq!(form.form_object_count(), 3);
        assert_eq!(other_form.form_object_count(), 3);
        // 路径对象不是 Form。
        let child = form.form_object(0).expect("子对象");
        assert!(child.form_remove_object(child).is_err());
        assert_eq!(form.form_object_count(), 3);
    }

    #[test]
    fn two_parses_of_one_page_hold_independent_forms() {
        let _guard = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let lib = Library::init().expect("PDFium");
        let doc = Document::load_bytes(&lib, sample(), None).expect("打开");
        let page = doc.keep_page(0).expect("页");
        let main_form = page.object(0).expect("Form");
        {
            let other = doc.load_page(0).expect("另一份");
            let other_form = other.object(0).expect("Form");
            assert_eq!(other_form.form_object_count(), 3);
            while other_form.form_object_count() > 0 {
                let child = other_form.form_object(0).expect("子对象");
                other_form.form_remove_object(child).expect("摘");
            }
        }
        // 另一份关掉之后，主页上的 Form 仍是完整的。
        assert_eq!(main_form.form_object_count(), 3);
        assert_eq!(page.object_count(), 1);
    }

    #[test]
    fn the_clip_path_moves_only_when_it_is_transformed_with_the_object() {
        let _guard = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let lib = Library::init().expect("PDFium");
        let doc = Document::load_bytes(&lib, sample(), None).expect("打开");
        let page = doc.load_page(0).expect("页");
        let form = page.object(0).expect("Form");
        // 红块、蓝块都在 BBox 里面，没有剪切路径；绿块被 (5,5)-(15,15) 剪切。
        assert_eq!(form.form_object(0).expect("红块").clip_path_count(), 0);
        assert!(
            form.form_object(0)
                .expect("红块")
                .clip_path_bounds()
                .is_none()
        );
        let green = form.form_object(2).expect("绿块");
        assert!(green.clip_path_count() >= 1);
        let clip = green.clip_path_bounds().expect("剪切范围");
        assert!(close(clip.left, 5.0) && close(clip.bottom, 5.0), "{clip:?}");
        assert!(close(clip.right, 15.0) && close(clip.top, 15.0), "{clip:?}");

        let matrix = form.matrix().expect("Form 矩阵");
        assert!(close(matrix.a, 2.0) && close(matrix.e, 10.0) && close(matrix.f, 5.0));
        let detached = form.form_remove_object(green).expect("摘出来");
        let child = detached.as_object();
        child.transform(matrix).expect("变换");
        // 只变换对象：剪切路径还在 Form 空间里。
        let unmoved: Rect = child.clip_path_bounds().expect("剪切范围");
        assert!(
            close(unmoved.left, 5.0) && close(unmoved.right, 15.0),
            "{unmoved:?}"
        );
        child.transform_clip_path(matrix);
        let moved = child.clip_path_bounds().expect("剪切范围");
        // 先放大一倍再平移 (10, 5)：(5,5)-(15,15) 变成 (20,15)-(40,35)。
        assert!(
            close(moved.left, 20.0) && close(moved.bottom, 15.0),
            "{moved:?}"
        );
        assert!(
            close(moved.right, 40.0) && close(moved.top, 35.0),
            "{moved:?}"
        );
        // 对象自己也在页面坐标里：整块绿色 (0,0)-(40,20) 变成 (10,5)-(90,45)。
        let bounds = child.bounds().expect("范围");
        assert!(
            close(bounds.left, 10.0) && close(bounds.right, 90.0),
            "{bounds:?}"
        );
        // 再平移一次：剪切跟着走，其余的对象不受影响。
        child.transform_clip_path(translate(100.0, 0.0));
        let shifted = child.clip_path_bounds().expect("剪切范围");
        assert!(
            close(shifted.left, 120.0) && close(shifted.right, 140.0),
            "{shifted:?}"
        );
        assert_eq!(form.form_object(1).expect("蓝块").clip_path_count(), 0);
    }
}
