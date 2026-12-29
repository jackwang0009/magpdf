//! 批注和表单域。
//!
//! PDFium 渲染页面时不画表单域（Widget 批注），`FPDF_ANNOT` 只画别的批注；要打出表单域，只能先在打印用的副本上
//! 把它们画进页面内容（[`Page::flatten_for_print`]）。没有外观流（`/AP`）的表单域由表单环境
//! （[`FormEnvironment`]）按域的值生成一个，这要改文档。

use std::ffi::{CStr, c_int, c_ulong};
use std::marker::PhantomData;

use crate::document::Document;
use crate::error::{Error, Result};
use crate::geom::Rect;
use crate::page::Page;
use crate::raw;

/// 页面上的一个批注。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Annotation {
    /// 是表单域（Widget）。
    pub widget: bool,
    /// 有外观流（`/AP`）。
    pub has_appearance: bool,
    /// `/F` 的各个标志位（`raw::FPDF_ANNOT_FLAG_*`）。
    pub flags: u32,
}

impl Annotation {
    /// 是屏幕上要画的表单域：照 `/F`，`Hidden`、`NoView` 的不画，不看 `Print`。
    pub fn shown_on_screen(&self) -> bool {
        self.widget && self.flags & (raw::FPDF_ANNOT_FLAG_HIDDEN | raw::FPDF_ANNOT_FLAG_NOVIEW) == 0
    }
}

impl Page<'_> {
    /// 页面上的批注，按 `/Annots` 里的先后。打不开的算“不是表单域、有外观”。
    pub fn annotations(&self) -> Vec<Annotation> {
        // SAFETY: 页面句柄有效。
        let count = unsafe { raw::FPDFPage_GetAnnotCount(self.raw_handle()) };
        (0..count.max(0))
            .map(|index| {
                // SAFETY: 页面句柄有效，index 在范围内；拿到的批注句柄读完就关掉，键名以 NUL 结尾。
                unsafe {
                    let annot = raw::FPDFPage_GetAnnot(self.raw_handle(), index);
                    if annot.is_null() {
                        return Annotation {
                            widget: false,
                            has_appearance: true,
                            flags: 0,
                        };
                    }
                    let widget = u32::try_from(raw::FPDFAnnot_GetSubtype(annot))
                        == Ok(raw::FPDF_ANNOT_WIDGET);
                    let has_appearance = raw::FPDFAnnot_HasKey(annot, c"AP".as_ptr()) != 0;
                    let flags = u32::try_from(raw::FPDFAnnot_GetFlags(annot)).unwrap_or(0);
                    raw::FPDFPage_CloseAnnot(annot);
                    Annotation {
                        widget,
                        has_appearance,
                        flags,
                    }
                }
            })
            .collect()
    }

    /// 删掉第 `index` 个批注。
    pub fn remove_annotation(&self, index: usize) -> Result<()> {
        let index = c_int::try_from(index).map_err(|_| Error::PageObject)?;
        // SAFETY: 页面句柄有效；超出范围时 PDFium 返回 false。
        let ok = unsafe { raw::FPDFPage_RemoveAnnot(self.raw_handle(), index) };
        if ok == 0 {
            Err(Error::PageObject)
        } else {
            Ok(())
        }
    }

    /// 把要打印的批注和表单域（带“打印”标志、没有隐藏的）画进页面内容，页面上的批注全部去掉。原来的内容和页面
    /// 对象不动，新画的排在最后；这个页面句柄看不到新内容，要重新加载页面。
    pub fn flatten_for_print(&self) -> Result<()> {
        // SAFETY: 页面句柄有效。
        let result = unsafe { raw::FPDFPage_Flatten(self.raw_handle(), raw::FLAT_PRINT as c_int) };
        if u32::try_from(result) == Ok(raw::FLATTEN_FAIL) {
            Err(Error::PageObject)
        } else {
            Ok(())
        }
    }
}

/// PDFium 画带批注的页面时，给没有外观流的这几种现做一个（`CPDF_GenerateAP::GenerateAnnotAP`；弹出框要打开了才画，
/// 不算）。
pub const fn generates_appearance(subtype: u32) -> bool {
    matches!(
        subtype,
        raw::FPDF_ANNOT_CIRCLE
            | raw::FPDF_ANNOT_FREETEXT
            | raw::FPDF_ANNOT_HIGHLIGHT
            | raw::FPDF_ANNOT_INK
            | raw::FPDF_ANNOT_SQUARE
            | raw::FPDF_ANNOT_SQUIGGLY
            | raw::FPDF_ANNOT_STRIKEOUT
            | raw::FPDF_ANNOT_TEXT
            | raw::FPDF_ANNOT_UNDERLINE
    )
}

/// 页面上打开着的一个批注（`FPDFPage_GetAnnot`），丢掉时关掉。读写的是批注字典本身，改完页面内容不用重新生成。
pub struct Annot<'page> {
    handle: raw::FPDF_ANNOTATION,
    /// 句柄里记着页面，不能比页面活得长。
    _page: PhantomData<&'page ()>,
}

impl std::fmt::Debug for Annot<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Annot").finish_non_exhaustive()
    }
}

impl Drop for Annot<'_> {
    fn drop(&mut self) {
        // SAFETY: handle 非空，只在这里关一次。
        unsafe { raw::FPDFPage_CloseAnnot(self.handle) };
    }
}

impl<'page> Annot<'page> {
    fn new(handle: raw::FPDF_ANNOTATION) -> Option<Self> {
        (!handle.is_null()).then_some(Self {
            handle,
            _page: PhantomData,
        })
    }

    /// 种类（`raw::FPDF_ANNOT_*`）。
    pub fn subtype(&self) -> u32 {
        // SAFETY: handle 有效。
        let subtype = unsafe { raw::FPDFAnnot_GetSubtype(self.handle) };
        u32::try_from(subtype).unwrap_or(raw::FPDF_ANNOT_UNKNOWN)
    }

    /// `/F`，没有时是 0。
    pub fn flags(&self) -> i32 {
        // SAFETY: handle 有效。
        unsafe { raw::FPDFAnnot_GetFlags(self.handle) }
    }

    /// 写 `/F`。
    pub fn set_flags(&self, flags: i32) -> Result<()> {
        // SAFETY: handle 有效。
        check(unsafe { raw::FPDFAnnot_SetFlags(self.handle, flags) })
    }

    /// `/Rect` 里写的四个数，照原来的次序（不保证左下角在前）。
    pub fn rect(&self) -> Option<Rect> {
        let mut rect = raw::FS_RECTF {
            left: 0.0,
            top: 0.0,
            right: 0.0,
            bottom: 0.0,
        };
        // SAFETY: handle 有效，rect 是可写的。
        let ok = unsafe { raw::FPDFAnnot_GetRect(self.handle, &mut rect) };
        (ok != 0).then_some(Rect {
            left: rect.left,
            bottom: rect.bottom,
            right: rect.right,
            top: rect.top,
        })
    }

    /// 写 `/Rect`，四个数照给的写。不动外观流。
    pub fn set_rect(&self, rect: Rect) -> Result<()> {
        let rect = raw::FS_RECTF {
            left: rect.left,
            top: rect.top,
            right: rect.right,
            bottom: rect.bottom,
        };
        // SAFETY: handle 有效，rect 在调用期间有效。
        check(unsafe { raw::FPDFAnnot_SetRect(self.handle, &rect) })
    }

    pub fn has_key(&self, key: &CStr) -> bool {
        // SAFETY: handle 有效，键名以 NUL 结尾。
        unsafe { raw::FPDFAnnot_HasKey(self.handle, key.as_ptr()) != 0 }
    }

    /// 键上写的值是哪一种（`raw::FPDF_OBJECT_*`），没有这个键时是 `FPDF_OBJECT_UNKNOWN`。
    pub fn value_type(&self, key: &CStr) -> u32 {
        // SAFETY: handle 有效，键名以 NUL 结尾。
        let kind = unsafe { raw::FPDFAnnot_GetValueType(self.handle, key.as_ptr()) };
        u32::try_from(kind).unwrap_or(raw::FPDF_OBJECT_UNKNOWN)
    }

    /// 字符串、名字写的文字；没有、不是这两种时是空串。
    pub fn string(&self, key: &CStr) -> String {
        // SAFETY: handle 有效，键名以 NUL 结尾；缓冲区是空指针时只返回要多少字节。
        let bytes = unsafe {
            raw::FPDFAnnot_GetStringValue(self.handle, key.as_ptr(), std::ptr::null_mut(), 0)
        };
        let Ok(bytes) = usize::try_from(bytes) else {
            return String::new();
        };
        if bytes <= 2 {
            return String::new();
        }
        let mut buffer = vec![0u16; bytes.div_ceil(2)];
        let Ok(length) = c_ulong::try_from(buffer.len() * 2) else {
            return String::new();
        };
        // SAFETY: 同上，缓冲区的长度是 length 个字节。
        unsafe {
            raw::FPDFAnnot_GetStringValue(self.handle, key.as_ptr(), buffer.as_mut_ptr(), length)
        };
        let end = buffer.iter().position(|&c| c == 0).unwrap_or(buffer.len());
        String::from_utf16_lossy(&buffer[..end])
    }

    /// 把键的值写成字符串（没有这个键时加上）。
    pub fn set_string(&self, key: &CStr, value: &str) -> Result<()> {
        let wide: Vec<u16> = value.encode_utf16().chain([0]).collect();
        // SAFETY: handle 有效，键名以 NUL 结尾，wide 以 0 结尾且在调用期间有效。
        check(unsafe { raw::FPDFAnnot_SetStringValue(self.handle, key.as_ptr(), wide.as_ptr()) })
    }

    /// 键上指着的另一个批注（`/Popup`、`/IRT`）。指的字典要写着 `/Type /Annot`，没写时是 `None`。
    pub fn linked(&self, key: &CStr) -> Option<Annot<'page>> {
        // SAFETY: handle 有效，键名以 NUL 结尾；返回的句柄由新的 Annot 关掉。
        Annot::new(unsafe { raw::FPDFAnnot_GetLinkedAnnot(self.handle, key.as_ptr()) })
    }

    /// 有画得出来的正常外观（`/AP` 的 `N`；分状态的照 `/AS` 挑），而且流不是空的。
    pub fn has_normal_appearance(&self) -> bool {
        let normal = raw::FPDF_ANNOT_APPEARANCEMODE_NORMAL as c_int;
        // SAFETY: handle 有效；缓冲区是空指针时只返回要多少字节（含结尾的两个零字节）。
        let bytes = unsafe { raw::FPDFAnnot_GetAP(self.handle, normal, std::ptr::null_mut(), 0) };
        bytes > 2
    }

    /// `/QuadPoints` 的各个四边形，每个按 `x1 y1 x2 y2 x3 y3 x4 y4`。只有链接和四种文字标记批注读得到。
    pub fn quads(&self) -> Vec<[f32; 8]> {
        // SAFETY: handle 有效。
        let count = unsafe { raw::FPDFAnnot_CountAttachmentPoints(self.handle) };
        (0..count)
            .filter_map(|index| {
                let mut quad = raw::FS_QUADPOINTSF {
                    x1: 0.0,
                    y1: 0.0,
                    x2: 0.0,
                    y2: 0.0,
                    x3: 0.0,
                    y3: 0.0,
                    x4: 0.0,
                    y4: 0.0,
                };
                // SAFETY: handle 有效，index 在范围内，quad 是可写的。
                let ok =
                    unsafe { raw::FPDFAnnot_GetAttachmentPoints(self.handle, index, &mut quad) };
                (ok != 0).then_some([
                    quad.x1, quad.y1, quad.x2, quad.y2, quad.x3, quad.y3, quad.x4, quad.y4,
                ])
            })
            .collect()
    }

    /// 改第 `index` 个四边形。
    pub fn set_quad(&self, index: usize, quad: [f32; 8]) -> Result<()> {
        let [x1, y1, x2, y2, x3, y3, x4, y4] = quad;
        let quad = raw::FS_QUADPOINTSF {
            x1,
            y1,
            x2,
            y2,
            x3,
            y3,
            x4,
            y4,
        };
        // SAFETY: handle 有效，quad 在调用期间有效；超出范围时 PDFium 返回 false。
        check(unsafe { raw::FPDFAnnot_SetAttachmentPoints(self.handle, index, &quad) })
    }
}

/// PDFium 的 `FPDF_BOOL` 返回值。
fn check(ok: raw::FPDF_BOOL) -> Result<()> {
    if ok == 0 {
        Err(Error::PageObject)
    } else {
        Ok(())
    }
}

impl Page<'_> {
    /// `/Annots` 里有几项。
    pub fn annot_count(&self) -> usize {
        // SAFETY: 页面句柄有效。
        let count = unsafe { raw::FPDFPage_GetAnnotCount(self.raw_handle()) };
        usize::try_from(count).unwrap_or(0)
    }

    /// 打开 `/Annots` 里的第 `index` 项；超出范围、不是字典时是 `None`。
    pub fn annot(&self, index: usize) -> Option<Annot<'_>> {
        let index = c_int::try_from(index).ok()?;
        // SAFETY: 页面句柄有效；超出范围时 PDFium 返回空指针。返回的句柄由 Annot 关掉。
        Annot::new(unsafe { raw::FPDFPage_GetAnnot(self.raw_handle(), index) })
    }

    /// `annot` 在这一页 `/Annots` 里的序号（按字典认）；不在里面时是 `None`。
    pub fn annot_index(&self, annot: &Annot<'_>) -> Option<usize> {
        // SAFETY: 页面句柄和批注句柄都有效。
        let index = unsafe { raw::FPDFPage_GetAnnotIndex(self.raw_handle(), annot.handle) };
        usize::try_from(index).ok()
    }

    /// 页面上有没有画页面时要带上 `FPDF_ANNOT` 才看得见的批注：不是表单域（另外画）、弹出框（不画）的，没藏起来，
    /// 有外观流、或者 PDFium 会现做一个。
    pub fn draws_annotations(&self) -> bool {
        let hidden = (raw::FPDF_ANNOT_FLAG_HIDDEN | raw::FPDF_ANNOT_FLAG_NOVIEW) as i32;
        (0..self.annot_count()).any(|index| {
            self.annot(index).is_some_and(|annot| {
                let subtype = annot.subtype();
                !matches!(subtype, raw::FPDF_ANNOT_WIDGET | raw::FPDF_ANNOT_POPUP)
                    && annot.flags() & hidden == 0
                    && (annot.has_key(c"AP") || generates_appearance(subtype))
            })
        })
    }
}

impl Document<'_> {
    /// XFA 表单（整份是 XFA，或者 XFA 叠在 AcroForm 上）。
    pub fn is_xfa(&self) -> bool {
        // SAFETY: 文档句柄有效。
        let kind = unsafe { raw::FPDF_GetFormType(self.raw_handle()) };
        matches!(
            u32::try_from(kind),
            Ok(raw::FORMTYPE_XFA_FULL | raw::FORMTYPE_XFA_FOREGROUND)
        )
    }
}

/// 表单环境。载入页面时按域的值给没有外观流的表单域生成一个；表单字典要求重画（`/NeedAppearances`）时全部重画。
/// 改的是文档本身，只用在打印用的副本上。
pub struct FormEnvironment<'doc> {
    handle: raw::FPDF_FORMHANDLE,
    /// PDFium 一直拿着这个结构的指针，要和环境一起活着。
    _info: Box<raw::FPDF_FORMFILLINFO>,
    _document: PhantomData<&'doc ()>,
}

impl std::fmt::Debug for FormEnvironment<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FormEnvironment").finish_non_exhaustive()
    }
}

impl<'doc> FormEnvironment<'doc> {
    pub fn new(document: &'doc Document<'_>) -> Result<Self> {
        // SAFETY: 全零是合法的取值：回调都是空指针，版本号下面填。载入页面生成外观用不着回调。
        let mut info: Box<raw::FPDF_FORMFILLINFO> = Box::new(unsafe { std::mem::zeroed() });
        info.version = 2;
        // SAFETY: 文档句柄有效；info 在堆上，和返回的环境一起活着。
        let handle =
            unsafe { raw::FPDFDOC_InitFormFillEnvironment(document.raw_handle(), &mut *info) };
        if handle.is_null() {
            return Err(Error::PageObject);
        }
        Ok(Self {
            handle,
            _info: info,
            _document: PhantomData,
        })
    }

    /// 给这一页上的表单域生成缺的外观。
    pub fn generate_appearances(&self, page: &Page<'_>) {
        // SAFETY: 页面和环境属于同一份文档（调用方保证），都有效；载入后马上关掉，生成的外观已经写进文档。
        unsafe {
            raw::FORM_OnAfterLoadPage(page.raw_handle(), self.handle);
            raw::FORM_OnBeforeClosePage(page.raw_handle(), self.handle);
        }
    }
}

impl Drop for FormEnvironment<'_> {
    fn drop(&mut self) {
        // SAFETY: handle 是本类型建的环境，只退出一次；文档还开着（生命周期保证）。
        unsafe { raw::FPDFDOC_ExitFormFillEnvironment(self.handle) };
    }
}
