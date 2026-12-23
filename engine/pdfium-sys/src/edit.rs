//! 编辑相关的封装（P0 V08 "改一行字"）：文字对象读写、新建字体与文字对象、字形度量、路径对象。
//!
//! 只追加新类型和新方法，不改动已有函数的签名与行为（《工程规范》5：`pdfium-sys` 由多个 agent 共用）。
//! 用到的公共 API 都在上游 `fpdf_edit.h`：`FPDFText_SetCharcodes`、`FPDFText_SetText`、
//! `FPDFText_LoadFont`、`FPDFText_LoadCidType2Font`、`FPDFPageObj_CreateTextObj`、
//! `FPDFPageObj_CreateNewPath`/`FPDFPath_MoveTo`/`FPDFPath_LineTo`/`FPDFPath_BezierTo`/`FPDFPath_Close`、
//! `FPDFPage_InsertObjectAtIndex`、`FPDFFont_GetGlyphWidth`、`FPDFFont_GetAscent`/`Descent`。

use std::ffi::c_int;

use crate::error::{Error, Result};
use crate::font::Font;
use crate::geom::{Matrix, Rgba};
use crate::object::{ObjectKind, PageObject, TextRenderMode};
use crate::page::Page;
use crate::raw;

/// 新建字体时 PDFium 的字体类型：`FPDF_FONT_TRUETYPE`（TrueType 轮廓，PDF 里作 CIDFontType2）。
pub const FONT_TYPE_TRUETYPE: c_int = raw::FPDF_FONT_TRUETYPE as c_int;
/// 新建字体时 PDFium 的字体类型：`FPDF_FONT_TYPE1`（CFF 轮廓同样被接受，PDF 里作 CIDFontType0）。
pub const FONT_TYPE_TYPE1: c_int = raw::FPDF_FONT_TYPE1 as c_int;

/// `FPDFText_LoadFont` / `FPDFText_LoadCidType2Font` 返回的字体句柄，调用方拥有。
///
/// 它已经登记在文档里（字体字典是文档的间接对象）；新建文字对象时交给 PDFium，
/// 用完后由 [`Drop`] 调 `FPDFFont_Close` 释放引用。
#[derive(Debug)]
pub struct LoadedFont<'doc> {
    handle: raw::FPDF_FONT,
    _doc: &'doc (),
}

impl<'doc> LoadedFont<'doc> {
    /// 标准 14 字体之一（`FPDFText_LoadStandardFont`），比如 `Helvetica`。不嵌入字体数据，只认 WinAnsi 编码里的字。
    pub fn load_standard(doc: &'doc crate::Document<'_>, name: &str) -> Result<Self> {
        let name = std::ffi::CString::new(name)?;
        // SAFETY: doc 的句柄有效；name 是以 NUL 结尾的字符串，调用期间有效。
        let handle = unsafe { raw::FPDFText_LoadStandardFont(doc.raw_handle(), name.as_ptr()) };
        if handle.is_null() {
            return Err(Error::PageObject);
        }
        Ok(Self { handle, _doc: &() })
    }

    /// 整个字体文件作为复合字体（Type0 + Identity-H 字符码）加载。
    ///
    /// PDFium 内部（`LoadCompositeFont`）按字体的 cmap 生成 ToUnicode、按 GID 作为 CID 并生成 W 数组。
    /// **它嵌入传入的全部字体数据**，调用方必须先子集化。
    pub fn load_composite(doc: &'doc crate::Document<'_>, data: &[u8], cff: bool) -> Result<Self> {
        let Ok(size) = u32::try_from(data.len()) else {
            return Err(Error::PageObject);
        };
        let font_type = if cff {
            FONT_TYPE_TYPE1
        } else {
            FONT_TYPE_TRUETYPE
        };
        // SAFETY: doc 的句柄有效；data 在调用期间有效且长度与 size 一致；PDFium 会复制字体数据。
        let handle =
            unsafe { raw::FPDFText_LoadFont(doc.raw_handle(), data.as_ptr(), size, font_type, 1) };
        if handle.is_null() {
            return Err(Error::PageObject);
        }
        Ok(Self { handle, _doc: &() })
    }

    /// 作为 CIDFontType2 加载，自带 ToUnicode CMap 与 CIDToGIDMap（`LoadCustomCompositeFont`）。
    ///
    /// PDFium 按 CIDToGIDMap 的每一项生成 W 数组；字符码 = CID，取字形时查 CIDToGIDMap。
    /// `to_unicode` 会被补上结尾 NUL。CFF 字体经这条路加载后会被当作 TrueType 描述，不要用于 CFF。
    pub fn load_cid_type2(
        doc: &'doc crate::Document<'_>,
        data: &[u8],
        to_unicode: &[u8],
        cid_to_gid_map: &[u8],
    ) -> Result<Self> {
        let (Ok(size), Ok(map_size)) = (
            u32::try_from(data.len()),
            u32::try_from(cid_to_gid_map.len()),
        ) else {
            return Err(Error::PageObject);
        };
        let mut cmap = to_unicode.to_vec();
        if cmap.last() != Some(&0) {
            cmap.push(0);
        }
        // SAFETY: doc 有效；data、cmap、cid_to_gid_map 在调用期间有效，长度与参数一致。
        let handle = unsafe {
            raw::FPDFText_LoadCidType2Font(
                doc.raw_handle(),
                data.as_ptr(),
                size,
                cmap.as_ptr().cast(),
                cid_to_gid_map.as_ptr(),
                map_size,
            )
        };
        if handle.is_null() {
            return Err(Error::PageObject);
        }
        Ok(Self { handle, _doc: &() })
    }
}

impl Drop for LoadedFont<'_> {
    fn drop(&mut self) {
        // SAFETY: handle 由本类型拥有，只关闭一次；文档的寿命覆盖本类型（借用关系）。
        unsafe { raw::FPDFFont_Close(self.handle) }
    }
}

impl PageObject<'_> {
    /// 设置字符码序列（`FPDFText_SetCharcodes`）。
    ///
    /// 每个字符码的字节宽度由字体决定：Type0/Identity-H 下 PDFium 按 2 字节写（一个 CID），
    /// 简单字体按单字节写。PDFium 只接受字体编码里合法的字符码，非法值丢弃。
    pub fn set_charcodes(&self, charcodes: &[u32]) -> bool {
        // SAFETY: handle 是有效对象；charcodes 在调用期间有效。
        unsafe {
            raw::FPDFText_SetCharcodes(self.raw_handle(), charcodes.as_ptr(), charcodes.len()) != 0
        }
    }

    /// 设置每个字的位置（`FPDFText_SetPositions`，上游的实验接口）：`positions` 是除第一个字以外每个字的位置，
    /// 从文字对象的原点量起，沿基线方向，单位是文字空间（字号乘字的进距，不含文字矩阵的缩放）。字数是 N 时要给 N-1 个值，
    /// 所以只有一个字的对象设不了。成功返回 `true`。
    pub fn set_char_positions(&self, positions: &[f32]) -> bool {
        // SAFETY: handle 是有效对象；positions 在调用期间有效，长度和传进去的 count 一致。
        unsafe {
            raw::FPDFText_SetPositions(self.raw_handle(), positions.as_ptr(), positions.len()) != 0
        }
    }

    /// 按 Unicode 设置文字（`FPDFText_SetText`），PDFium 用字体的 ToUnicode/cmap 反查字符码。
    pub fn set_text(&self, text: &str) -> Result<()> {
        let wide: Vec<u16> = text.encode_utf16().chain(std::iter::once(0)).collect();
        // SAFETY: handle 有效；wide 以 0 结尾且在调用期间有效。
        let ok = unsafe { raw::FPDFText_SetText(self.raw_handle(), wide.as_ptr()) };
        if ok == 0 {
            Err(Error::PageObject)
        } else {
            Ok(())
        }
    }

    /// 文字对象的字号（`FPDFTextObj_GetFontSize`）。
    pub fn font_size(&self) -> Option<f32> {
        let mut size = 0f32;
        // SAFETY: handle 有效，size 是有效的输出位置。
        let ok = unsafe { raw::FPDFTextObj_GetFontSize(self.raw_handle(), &mut size) };
        (ok != 0).then_some(size)
    }

    /// 设置字号（`FPDFTextObj_SetFontSize`）。上游已有，不需要 `MAG_` 扩展。
    pub fn set_font_size(&self, size: f32) -> Result<()> {
        // SAFETY: handle 有效。
        let ok = unsafe { raw::FPDFTextObj_SetFontSize(self.raw_handle(), size) };
        if ok == 0 {
            Err(Error::PageObject)
        } else {
            Ok(())
        }
    }

    /// 设置渲染模式（`FPDFTextObj_SetTextRenderMode`）。
    pub fn set_text_render_mode(&self, mode: TextRenderMode) -> Result<()> {
        let raw_mode = match mode {
            TextRenderMode::Fill => raw::FPDF_TEXTRENDERMODE_FILL,
            TextRenderMode::Stroke => raw::FPDF_TEXTRENDERMODE_STROKE,
            TextRenderMode::FillStroke => raw::FPDF_TEXTRENDERMODE_FILL_STROKE,
            TextRenderMode::Invisible => raw::FPDF_TEXTRENDERMODE_INVISIBLE,
            TextRenderMode::FillClip => raw::FPDF_TEXTRENDERMODE_FILL_CLIP,
            TextRenderMode::StrokeClip => raw::FPDF_TEXTRENDERMODE_STROKE_CLIP,
            TextRenderMode::FillStrokeClip => raw::FPDF_TEXTRENDERMODE_FILL_STROKE_CLIP,
            TextRenderMode::Clip => raw::FPDF_TEXTRENDERMODE_CLIP,
        };
        // SAFETY: handle 有效；模式是 PDFium 定义的取值。
        let ok = unsafe { raw::FPDFTextObj_SetTextRenderMode(self.raw_handle(), raw_mode) };
        if ok == 0 {
            Err(Error::PageObject)
        } else {
            Ok(())
        }
    }

    /// 新建文字对象（`FPDFPageObj_CreateTextObj`），尚未插入页面。
    pub fn new_text(
        page: &Page<'_>,
        font: &LoadedFont<'_>,
        font_size: f32,
        position: Matrix,
    ) -> Result<PageObject<'static>> {
        // SAFETY: page 所属文档与 font 的句柄有效。
        let handle = unsafe {
            raw::FPDFPageObj_CreateTextObj(page.document().raw_handle(), font.handle, font_size)
        };
        if handle.is_null() {
            return Err(Error::PageObject);
        }
        // SAFETY: handle 是新对象，尚未归页面所有；寿命由调用方保证（插入页面或销毁）。
        let obj = unsafe { PageObject::from_raw(handle) };
        obj.set_matrix(position)?;
        Ok(obj)
    }

    /// 用文档里已经有的一份字体（另一个文字对象正在用的，[`PageObject::font`]）新建文字对象，尚未插入页面。
    /// 改字第 1 级（用原字体）用它：不嵌新字体，生成内容流时沿用原来的字体资源。
    pub fn new_text_with_font(
        page: &Page<'_>,
        font: &Font<'_>,
        font_size: f32,
        position: Matrix,
    ) -> Result<PageObject<'static>> {
        // SAFETY: page 所属文档有效；font 是这份文档里某个文字对象正在用的字体，调用期间有效
        //（新对象会自己持有一个引用）。
        let handle = unsafe {
            raw::FPDFPageObj_CreateTextObj(
                page.document().raw_handle(),
                font.raw_font_handle(),
                font_size,
            )
        };
        if handle.is_null() {
            return Err(Error::PageObject);
        }
        // SAFETY: handle 是新对象，尚未归页面所有；寿命由调用方保证（插入页面或销毁）。
        let obj = unsafe { PageObject::from_raw(handle) };
        obj.set_matrix(position)?;
        Ok(obj)
    }

    /// 是否文字对象。
    pub fn is_text(&self) -> bool {
        self.kind() == ObjectKind::Text
    }

    /// 新建路径对象（`FPDFPageObj_CreateNewPath`），以 `(x, y)` 为起点。
    pub fn new_path(x: f32, y: f32) -> Option<Self> {
        // SAFETY: 只创建对象，不涉及外部句柄。
        let handle = unsafe { raw::FPDFPageObj_CreateNewPath(x, y) };
        // SAFETY: handle 非空时是新对象，尚未归页面所有。
        (!handle.is_null()).then(|| unsafe { PageObject::from_raw(handle) })
    }

    /// 新子路径起点：PDFium 的公共 API 没有 `MoveTo`，这里用"闭合当前子路径 + 从 `(x, y)` 起笔"实现。
    pub fn start_subpath(&self, x: f32, y: f32) -> Result<()> {
        // SAFETY: handle 有效且是路径对象；点与上一子路径重叠，不改变外观。
        let ok = unsafe { raw::FPDFPath_Close(self.raw_handle()) };
        if ok == 0 {
            return Err(Error::PageObject);
        }
        self.line_to(x, y)
    }

    /// 新起一条子路径（`FPDFPath_MoveTo`）。
    pub fn move_to(&self, x: f32, y: f32) -> Result<()> {
        // SAFETY: handle 有效且是路径对象。
        if unsafe { raw::FPDFPath_MoveTo(self.raw_handle(), x, y) } == 0 {
            return Err(Error::PageObject);
        }
        Ok(())
    }

    /// 加一层标记内容（`FPDFPageObj_AddMark`），带几个字符串参数（`FPDFPageObjMark_SetStringParam`）。
    /// 生成内容流时写成 `/名字 << 参数 >> BDC … EMC`，存盘之后重新打开还在。值按 UTF-8 字节写：PDFium 的
    /// `GetParamStringValue`（[`PageObject::mark_string`]）读的时候也按 UTF-8 解，中文能原样读回来
    ///（写成带 BOM 的 UTF-16BE 反而读不回来，试过）。
    pub fn add_string_mark(
        &self,
        doc: &crate::Document<'_>,
        name: &str,
        params: &[(&str, &str)],
    ) -> Result<()> {
        let name = std::ffi::CString::new(name)?;
        // SAFETY: handle 有效；name 以 NUL 结尾。返回的标记归对象所有。
        let mark = unsafe { raw::FPDFPageObj_AddMark(self.raw_handle(), name.as_ptr()) };
        if mark.is_null() {
            return Err(Error::PageObject);
        }
        for (key, value) in params {
            let (key, value) = (
                std::ffi::CString::new(*key)?,
                std::ffi::CString::new(*value)?,
            );
            // SAFETY: 文档、对象、标记的句柄都有效；key、value 以 NUL 结尾。
            let ok = unsafe {
                raw::FPDFPageObjMark_SetStringParam(
                    doc.raw_handle(),
                    self.raw_handle(),
                    mark,
                    key.as_ptr(),
                    value.as_ptr(),
                )
            };
            if ok == 0 {
                return Err(Error::PageObject);
            }
        }
        Ok(())
    }

    /// 第一层叫 `name` 的标记内容里，参数 `key` 的字符串值。没有这层标记或这个参数时为 `None`。
    pub fn mark_string(&self, name: &str, key: &str) -> Option<String> {
        let key = std::ffi::CString::new(key).ok()?;
        let mark = self.named_mark(name)?;
        utf16_out(|buffer, len, out| {
            // SAFETY: mark 有效；key 以 NUL 结尾；buffer 为空或指向 len 字节的可写内存。
            unsafe {
                raw::FPDFPageObjMark_GetParamStringValue(mark, key.as_ptr(), buffer, len, out)
            }
        })
    }

    /// 对象身上有没有叫 `name` 的标记内容（`BDC`/`BMC` 的标签，比如可选内容的 `OC`）。
    pub fn has_mark(&self, name: &str) -> bool {
        self.named_mark(name).is_some()
    }

    /// 改第一层叫 `name` 的标记内容里参数 `key` 的字符串值（`FPDFPageObjMark_SetStringParam`），
    /// 原来没有这个参数就加上。没有这层标记时报错。
    pub fn set_mark_string(
        &self,
        doc: &crate::Document<'_>,
        name: &str,
        key: &str,
        value: &str,
    ) -> Result<()> {
        let (key, value) = (std::ffi::CString::new(key)?, std::ffi::CString::new(value)?);
        let mark = self.named_mark(name).ok_or(Error::PageObject)?;
        // SAFETY: 文档、对象、标记的句柄都有效；key、value 以 NUL 结尾。
        let ok = unsafe {
            raw::FPDFPageObjMark_SetStringParam(
                doc.raw_handle(),
                self.raw_handle(),
                mark,
                key.as_ptr(),
                value.as_ptr(),
            )
        };
        if ok == 0 {
            return Err(Error::PageObject);
        }
        Ok(())
    }

    /// 去掉第一层叫 `name` 的标记内容里的参数 `key`（`FPDFPageObjMark_RemoveParam`）。没有这层标记时报错；
    /// 本来就没有这个参数时什么也不做。
    pub fn remove_mark_param(&self, name: &str, key: &str) -> Result<()> {
        let mark = self.named_mark(name).ok_or(Error::PageObject)?;
        if self.mark_string(name, key).is_none() {
            return Ok(());
        }
        let key = std::ffi::CString::new(key)?;
        // SAFETY: 对象、标记的句柄都有效；key 以 NUL 结尾。
        let ok = unsafe { raw::FPDFPageObjMark_RemoveParam(self.raw_handle(), mark, key.as_ptr()) };
        if ok == 0 {
            return Err(Error::PageObject);
        }
        Ok(())
    }

    /// 去掉第一层叫 `name` 的标记内容（`FPDFPageObj_RemoveMark`）。没有这层时什么也不做。
    pub fn remove_mark(&self, name: &str) -> Result<()> {
        let Some(mark) = self.named_mark(name) else {
            return Ok(());
        };
        // SAFETY: 对象、标记的句柄都有效。
        if unsafe { raw::FPDFPageObj_RemoveMark(self.raw_handle(), mark) } == 0 {
            return Err(Error::PageObject);
        }
        Ok(())
    }

    /// 身上的标记内容只留 `keep` 认的几层（按名字），别的摘掉。解析出来的几个对象可能共用同一份标记清单（见
    /// [`PageObject::clear_marks`]），共用的几个要按同一个标准摘。
    pub fn retain_marks(&self, keep: impl Fn(&str) -> bool) -> Result<()> {
        let names = self.mark_names();
        // 从里往外摘，外面几层的序号不变
        for (index, name) in (0u32..).zip(&names).collect::<Vec<_>>().into_iter().rev() {
            if keep(name) {
                continue;
            }
            // SAFETY: handle 有效；index 在层数范围内，返回的标记归对象所有。
            let mark = unsafe { raw::FPDFPageObj_GetMark(self.raw_handle(), index) };
            if mark.is_null() {
                return Err(Error::PageObject);
            }
            // SAFETY: 对象、标记的句柄都有效。
            if unsafe { raw::FPDFPageObj_RemoveMark(self.raw_handle(), mark) } == 0 {
                return Err(Error::PageObject);
            }
        }
        Ok(())
    }

    /// 把身上的标记内容全摘掉。解析出来的几个对象可能共用同一份标记清单，从一个上面摘掉，别的也跟着没了。
    pub fn clear_marks(&self) -> Result<()> {
        loop {
            // SAFETY: handle 有效。
            if unsafe { raw::FPDFPageObj_CountMarks(self.raw_handle()) } <= 0 {
                return Ok(());
            }
            // SAFETY: 上面数到至少一层；返回的标记归对象所有。
            let mark = unsafe { raw::FPDFPageObj_GetMark(self.raw_handle(), 0) };
            if mark.is_null() {
                return Err(Error::PageObject);
            }
            // SAFETY: 对象、标记的句柄都有效。
            let ok = unsafe { raw::FPDFPageObj_RemoveMark(self.raw_handle(), mark) };
            if ok == 0 {
                return Err(Error::PageObject);
            }
        }
    }

    /// 把标记内容换成和 `source` 一样的几层（`FPDFPageObj_AddExistingMark`，两个对象要在同一份文档里）。
    /// 接过来的是同一份标记：按页面资源名字写的（`/OC /名字 BDC`）还按那个名字写。
    pub fn copy_marks_from(&self, source: &PageObject<'_>) -> Result<()> {
        self.clear_marks()?;
        // SAFETY: source 有效。
        let count = unsafe { raw::FPDFPageObj_CountMarks(source.raw_handle()) };
        for index in 0..u32::try_from(count).unwrap_or(0) {
            // SAFETY: index 在范围内；返回的标记归 source 所有。
            let mark = unsafe { raw::FPDFPageObj_GetMark(source.raw_handle(), index) };
            if mark.is_null() {
                return Err(Error::PageObject);
            }
            // SAFETY: 对象、标记的句柄都有效；接过来之后两边共用这份标记的数据。
            let ok = unsafe { raw::FPDFPageObj_AddExistingMark(self.raw_handle(), mark) };
            if ok == 0 {
                return Err(Error::PageObject);
            }
        }
        Ok(())
    }

    /// 身上几层标记内容的名字，从外到内（读不出名字的记空串）。
    pub fn mark_names(&self) -> Vec<String> {
        // SAFETY: handle 有效。
        let count = unsafe { raw::FPDFPageObj_CountMarks(self.raw_handle()) };
        (0..u32::try_from(count).unwrap_or(0))
            .map(|index| {
                // SAFETY: index 在范围内；返回的标记归对象所有。
                let mark = unsafe { raw::FPDFPageObj_GetMark(self.raw_handle(), index) };
                if mark.is_null() {
                    return String::new();
                }
                utf16_out(|buffer, len, out| {
                    // SAFETY: mark 有效；buffer 为空或指向 len 字节的可写内存。
                    unsafe { raw::FPDFPageObjMark_GetName(mark, buffer, len, out) }
                })
                .unwrap_or_default()
            })
            .collect()
    }

    /// 第一层叫 `name` 的标记内容。返回的标记归对象所有。
    fn named_mark(&self, name: &str) -> Option<raw::FPDF_PAGEOBJECTMARK> {
        // SAFETY: handle 有效。
        let count = unsafe { raw::FPDFPageObj_CountMarks(self.raw_handle()) };
        (0..u32::try_from(count).unwrap_or(0)).find_map(|index| {
            // SAFETY: index 在范围内；返回的标记归对象所有。
            let mark = unsafe { raw::FPDFPageObj_GetMark(self.raw_handle(), index) };
            if mark.is_null() {
                return None;
            }
            let named = utf16_out(|buffer, len, out| {
                // SAFETY: mark 有效；buffer 为空或指向 len 字节的可写内存。
                unsafe { raw::FPDFPageObjMark_GetName(mark, buffer, len, out) }
            });
            (named.as_deref() == Some(name)).then_some(mark)
        })
    }

    /// 直线到 `(x, y)`（`FPDFPath_LineTo`）。
    pub fn line_to(&self, x: f32, y: f32) -> Result<()> {
        // SAFETY: handle 有效且是路径对象。
        if unsafe { raw::FPDFPath_LineTo(self.raw_handle(), x, y) } == 0 {
            return Err(Error::PageObject);
        }
        Ok(())
    }

    /// 三次贝塞尔曲线（`FPDFPath_BezierTo`）。
    pub fn bezier_to(&self, x1: f32, y1: f32, x2: f32, y2: f32, x3: f32, y3: f32) -> Result<()> {
        // SAFETY: handle 有效且是路径对象。
        let ok = unsafe { raw::FPDFPath_BezierTo(self.raw_handle(), x1, y1, x2, y2, x3, y3) };
        if ok == 0 {
            return Err(Error::PageObject);
        }
        Ok(())
    }

    /// 路径的填充规则。`winding` 为真时用非零缠绕，否则用奇偶规则；`stroke` 决定是否描边。
    pub fn set_path_fill(&self, winding: bool, stroke: bool) -> Result<()> {
        if self.kind() != ObjectKind::Path {
            return Err(Error::PageObject);
        }
        let mode: c_int = if winding { 2 } else { 1 };
        // SAFETY: handle 是路径对象；fillmode 取 PDFium 的 ALTERNATE(1) / WINDING(2)。
        let ok = unsafe { raw::FPDFPath_SetDrawMode(self.raw_handle(), mode, i32::from(stroke)) };
        if ok == 0 {
            Err(Error::PageObject)
        } else {
            Ok(())
        }
    }

    /// 路径只描边。线宽为 PDF 用户空间的点数。
    pub fn set_path_stroke(&self, width: f32, color: Rgba) -> Result<()> {
        if self.kind() != ObjectKind::Path || !width.is_finite() || width <= 0.0 {
            return Err(Error::PageObject);
        }
        // SAFETY: handle 有效且是路径对象，线宽是已校验的正值。
        let ok = unsafe {
            raw::FPDFPath_SetDrawMode(self.raw_handle(), raw::FPDF_FILLMODE_NONE as c_int, 1) != 0
                && raw::FPDFPageObj_SetStrokeWidth(self.raw_handle(), width) != 0
        };
        if !ok {
            return Err(Error::PageObject);
        }
        self.set_stroke_color(color)
    }

    /// 闭合当前子路径（`FPDFPath_Close`）。
    pub fn close_path(&self) -> Result<()> {
        // SAFETY: handle 有效且是路径对象。
        if unsafe { raw::FPDFPath_Close(self.raw_handle()) } == 0 {
            return Err(Error::PageObject);
        }
        Ok(())
    }
}

/// 调两次取 UTF-16LE 字符串的 PDFium 接口：先问要多少字节，再取。`call(buffer, 字节数, 输出的字节数)`。
fn utf16_out(
    call: impl Fn(*mut raw::FPDF_WCHAR, std::ffi::c_ulong, *mut std::ffi::c_ulong) -> raw::FPDF_BOOL,
) -> Option<String> {
    let mut needed: std::ffi::c_ulong = 0;
    if call(std::ptr::null_mut(), 0, &mut needed) == 0 || needed < 2 {
        return None;
    }
    let mut buffer = vec![0u16; usize::try_from(needed).ok()?.div_ceil(2)];
    let len = std::ffi::c_ulong::try_from(buffer.len() * 2).ok()?;
    if call(buffer.as_mut_ptr(), len, &mut needed) == 0 {
        return None;
    }
    let end = buffer.iter().position(|&c| c == 0).unwrap_or(buffer.len());
    Some(String::from_utf16_lossy(&buffer[..end]))
}

impl Font<'_> {
    /// 给定字号下的字形进距（`FPDFFont_GetGlyphWidth`；输入是该字体编码里的**字符码**，
    /// PDFium 内部先把它映射到字形）。
    pub fn glyph_width(&self, charcode: u32, font_size: f32) -> Option<f32> {
        let mut w = 0f32;
        // SAFETY: handle 有效；w 是有效的输出位置。
        let ok = unsafe {
            raw::FPDFFont_GetGlyphWidth(self.raw_font_handle(), charcode, font_size, &mut w)
        };
        (ok != 0).then_some(w)
    }

    /// ascent，单位同 `font_size`；PDFium 沿用 FreeType 的坐标，向上为负。
    pub fn ascent(&self, font_size: f32) -> Option<f32> {
        let mut v = 0f32;
        // SAFETY: handle 有效；v 是有效输出位置。
        let ok = unsafe { raw::FPDFFont_GetAscent(self.raw_font_handle(), font_size, &mut v) };
        (ok != 0).then_some(v)
    }

    /// descent，向下为正。
    pub fn descent(&self, font_size: f32) -> Option<f32> {
        let mut v = 0f32;
        // SAFETY: handle 有效；v 是有效输出位置。
        let ok = unsafe { raw::FPDFFont_GetDescent(self.raw_font_handle(), font_size, &mut v) };
        (ok != 0).then_some(v)
    }
}

impl Page<'_> {
    /// 在指定位置插入对象（`FPDFPage_InsertObjectAtIndex`）；插入后对象归页面所有。
    pub fn insert_object_at(&self, object: PageObject<'_>, index: usize) -> Result<()> {
        // SAFETY: page 与 object 的句柄有效；插入后所有权转移给页面，调用方不得再销毁。
        let ok = unsafe {
            raw::FPDFPage_InsertObjectAtIndex(self.raw_page_handle(), object.raw_handle(), index)
        };
        if ok == 0 {
            return Err(Error::PageObject);
        }
        Ok(())
    }

    /// 销毁一个尚未插入页面的对象（`FPDFPageObj_Destroy`）。
    pub fn destroy_object(&self, object: PageObject<'_>) {
        // SAFETY: object 未插入页面，所有权在调用方；只销毁一次。
        unsafe { raw::FPDFPageObj_Destroy(object.raw_handle()) }
    }
}

// ---- 一层一层地读写标记内容（编组、对象的名字和锁定） ----

/// 身上的一层标记内容，指向 PDFium 里的清单项。拿着它的对象（或者接过它的对象）还在、没把它摘掉时才有效：摘清单
/// 之前，还要接着用的项先接到一个临时对象上留住。
#[derive(Debug, Clone, Copy)]
pub struct ContentMark<'a> {
    handle: raw::FPDF_PAGEOBJECTMARK,
    _object: std::marker::PhantomData<&'a ()>,
}

/// 标记内容里一个参数的值。
#[derive(Debug, Clone, PartialEq)]
pub enum MarkValue {
    /// 字符串：原始字节（内容流里写的字节，没按任何编码转过）。
    Bytes(Vec<u8>),
    Number(f32),
    /// 别的类型（`FPDF_OBJECT_*`），读不出值。
    Other(u32),
}

impl ContentMark<'_> {
    /// 这一项的身份：同一项接在几个对象上，拿到的一样。只用来比对。
    pub fn id(&self) -> usize {
        self.handle as usize
    }

    /// 标签名（`/名字 … BDC` 的名字）。读不出来是空串。
    pub fn name(&self) -> String {
        short_utf16(|buffer, len, out| {
            // SAFETY: handle 有效；buffer 指向 len 字节的可写内存。
            unsafe { raw::FPDFPageObjMark_GetName(self.handle, buffer, len, out) }
        })
        .unwrap_or_default()
    }

    /// 标签名是 `names` 里的第几个。名字只取一次、不分配内存：一页几千个对象时逐层查用它。
    pub fn name_among(&self, names: &[&str]) -> Option<usize> {
        let mut buffer = [0u16; 32];
        let mut needed: std::ffi::c_ulong = 0;
        // SAFETY: handle 有效；buffer 指向 64 字节的可写内存。
        let ok = unsafe {
            raw::FPDFPageObjMark_GetName(self.handle, buffer.as_mut_ptr(), 64, &mut needed)
        };
        // 比缓冲区还长的名字不是我们要找的
        if ok == 0 || needed > 64 {
            return None;
        }
        let length = usize::try_from(needed / 2).ok()?.saturating_sub(1);
        let tag = buffer.get(..length)?;
        names
            .iter()
            .position(|name| name.encode_utf16().eq(tag.iter().copied()))
    }

    /// 字符串参数 `key` 的原始字节；没有这个参数、或者不是字符串时是 `None`。
    pub fn string(&self, key: &std::ffi::CStr) -> Option<Vec<u8>> {
        let mut small = [0u8; 64];
        let mut needed: std::ffi::c_ulong = 0;
        // SAFETY: handle 有效；key 以 NUL 结尾；small 指向 64 字节的可写内存。
        let ok = unsafe {
            raw::FPDFPageObjMark_GetParamBlobValue(
                self.handle,
                key.as_ptr(),
                small.as_mut_ptr(),
                64,
                &mut needed,
            )
        };
        if ok == 0 {
            return None;
        }
        let length = usize::try_from(needed).ok()?;
        if let Some(value) = small.get(..length) {
            return Some(value.to_vec());
        }
        let mut buffer = vec![0u8; length];
        // SAFETY: 同上，buffer 指向 needed 字节的可写内存。
        let ok = unsafe {
            raw::FPDFPageObjMark_GetParamBlobValue(
                self.handle,
                key.as_ptr(),
                buffer.as_mut_ptr(),
                needed,
                &mut needed,
            )
        };
        (ok != 0).then_some(buffer)
    }

    /// 数值参数 `key`；没有这个参数、或者不是数时是 `None`。
    pub fn number(&self, key: &std::ffi::CStr) -> Option<f32> {
        let mut value = 0f32;
        // SAFETY: handle 有效；key 以 NUL 结尾；value 是有效的输出位置。
        let ok = unsafe {
            raw::FPDFPageObjMark_GetParamFloatValue(self.handle, key.as_ptr(), &mut value)
        };
        (ok != 0).then_some(value)
    }

    /// 参数字典里的键。
    pub fn keys(&self) -> Vec<String> {
        // SAFETY: handle 有效。
        let count = unsafe { raw::FPDFPageObjMark_CountParams(self.handle) };
        (0..u32::try_from(count).unwrap_or(0))
            .filter_map(|index| {
                short_utf16(|buffer, len, out| {
                    // SAFETY: handle 有效；buffer 指向 len 字节的可写内存。
                    unsafe {
                        raw::FPDFPageObjMark_GetParamKey(self.handle, index, buffer, len, out)
                    }
                })
            })
            .collect()
    }

    /// 参数 `key` 的值；没有这个参数时是 `None`。
    pub fn value(&self, key: &str) -> Option<MarkValue> {
        let key = std::ffi::CString::new(key).ok()?;
        // SAFETY: handle 有效；key 以 NUL 结尾。
        let kind = unsafe { raw::FPDFPageObjMark_GetParamValueType(self.handle, key.as_ptr()) };
        match u32::try_from(kind).ok()? {
            raw::FPDF_OBJECT_UNKNOWN => None,
            raw::FPDF_OBJECT_STRING => self.string(&key).map(MarkValue::Bytes),
            raw::FPDF_OBJECT_NUMBER => self.number(&key).map(MarkValue::Number),
            other => Some(MarkValue::Other(other)),
        }
    }
}

impl PageObject<'_> {
    /// 身上有几层标记内容。
    pub fn mark_count(&self) -> u32 {
        // SAFETY: handle 有效。
        u32::try_from(unsafe { raw::FPDFPageObj_CountMarks(self.raw_handle()) }).unwrap_or(0)
    }

    /// 从外到内第 `index` 层（从 0 数）。
    pub fn mark_at(&self, index: u32) -> Option<ContentMark<'_>> {
        // SAFETY: handle 有效；超出范围时返回空指针。
        let handle = unsafe { raw::FPDFPageObj_GetMark(self.raw_handle(), index) };
        (!handle.is_null()).then_some(ContentMark {
            handle,
            _object: std::marker::PhantomData,
        })
    }

    /// 身上各层标记内容，从外到内。
    pub fn marks(&self) -> impl Iterator<Item = ContentMark<'_>> {
        (0..self.mark_count()).filter_map(|index| self.mark_at(index))
    }

    /// 在最里面加一层没有参数的标记内容，返回它（`FPDFPageObj_AddMark`）。身上的清单和别的对象共用时，它们也跟着
    /// 多这一层。
    pub fn push_mark(&self, name: &str) -> Result<ContentMark<'_>> {
        let name = std::ffi::CString::new(name)?;
        // SAFETY: handle 有效；name 以 NUL 结尾。返回的标记归对象所有。
        let handle = unsafe { raw::FPDFPageObj_AddMark(self.raw_handle(), name.as_ptr()) };
        if handle.is_null() {
            return Err(Error::PageObject);
        }
        Ok(ContentMark {
            handle,
            _object: std::marker::PhantomData,
        })
    }

    /// 在最里面接上一层已有的标记内容，两边共用这一项（`FPDFPageObj_AddExistingMark`）。
    pub fn push_existing_mark(&self, mark: ContentMark<'_>) -> Result<()> {
        // SAFETY: 对象、标记的句柄都有效。
        if unsafe { raw::FPDFPageObj_AddExistingMark(self.raw_handle(), mark.handle) } == 0 {
            return Err(Error::PageObject);
        }
        Ok(())
    }

    /// 把身上的一层摘掉（`FPDFPageObj_RemoveMark`）。
    pub fn remove_mark_item(&self, mark: ContentMark<'_>) -> Result<()> {
        // SAFETY: 对象、标记的句柄都有效。
        if unsafe { raw::FPDFPageObj_RemoveMark(self.raw_handle(), mark.handle) } == 0 {
            return Err(Error::PageObject);
        }
        Ok(())
    }

    /// 给身上的这一层写字符串参数（按字面量 `(…)` 写出，`FPDFPageObjMark_SetStringParam`）。
    pub fn set_mark_text(
        &self,
        doc: &crate::Document<'_>,
        mark: ContentMark<'_>,
        key: &str,
        value: &str,
    ) -> Result<()> {
        let (key, value) = (std::ffi::CString::new(key)?, std::ffi::CString::new(value)?);
        // SAFETY: 文档、对象、标记的句柄都有效；key、value 以 NUL 结尾。
        let ok = unsafe {
            raw::FPDFPageObjMark_SetStringParam(
                doc.raw_handle(),
                self.raw_handle(),
                mark.handle,
                key.as_ptr(),
                value.as_ptr(),
            )
        };
        if ok == 0 {
            return Err(Error::PageObject);
        }
        Ok(())
    }

    /// 给身上的这一层写字节串参数（按十六进制 `<…>` 写出，`FPDFPageObjMark_SetBlobParam`）。
    pub fn set_mark_bytes(
        &self,
        doc: &crate::Document<'_>,
        mark: ContentMark<'_>,
        key: &str,
        value: &[u8],
    ) -> Result<()> {
        let key = std::ffi::CString::new(key)?;
        let Ok(len) = std::ffi::c_ulong::try_from(value.len()) else {
            return Err(Error::PageObject);
        };
        // SAFETY: 文档、对象、标记的句柄都有效；key 以 NUL 结尾；value 指向 len 字节。
        let ok = unsafe {
            raw::FPDFPageObjMark_SetBlobParam(
                doc.raw_handle(),
                self.raw_handle(),
                mark.handle,
                key.as_ptr(),
                value.as_ptr(),
                len,
            )
        };
        if ok == 0 {
            return Err(Error::PageObject);
        }
        Ok(())
    }

    /// 给身上的这一层写数值参数：整数写成整数（`FPDFPageObjMark_SetIntParam`），带小数的按小数写
    /// （`FPDFPageObjMark_SetFloatParam`）。
    pub fn set_mark_number(
        &self,
        doc: &crate::Document<'_>,
        mark: ContentMark<'_>,
        key: &str,
        value: f32,
    ) -> Result<()> {
        let key = std::ffi::CString::new(key)?;
        // 2^24 以内的整数 f32 都能精确表示
        let whole = value.fract() == 0.0 && value.abs() < 16_777_216.0;
        // SAFETY: 文档、对象、标记的句柄都有效；key 以 NUL 结尾。
        let ok = unsafe {
            if whole {
                raw::FPDFPageObjMark_SetIntParam(
                    doc.raw_handle(),
                    self.raw_handle(),
                    mark.handle,
                    key.as_ptr(),
                    value as c_int,
                )
            } else {
                raw::FPDFPageObjMark_SetFloatParam(
                    doc.raw_handle(),
                    self.raw_handle(),
                    mark.handle,
                    key.as_ptr(),
                    value,
                )
            }
        };
        if ok == 0 {
            return Err(Error::PageObject);
        }
        Ok(())
    }

    /// 去掉身上这一层的参数 `key`。本来就没有时什么也不做。
    pub fn remove_mark_key(&self, mark: ContentMark<'_>, key: &str) -> Result<()> {
        if mark.value(key).is_none() {
            return Ok(());
        }
        let key = std::ffi::CString::new(key)?;
        // SAFETY: 对象、标记的句柄都有效；key 以 NUL 结尾。
        let ok = unsafe {
            raw::FPDFPageObjMark_RemoveParam(self.raw_handle(), mark.handle, key.as_ptr())
        };
        if ok == 0 {
            return Err(Error::PageObject);
        }
        Ok(())
    }
}

/// 同 [`utf16_out`]，名字、键这类很短的字符串一次就取回来。
fn short_utf16(
    call: impl Fn(*mut raw::FPDF_WCHAR, std::ffi::c_ulong, *mut std::ffi::c_ulong) -> raw::FPDF_BOOL,
) -> Option<String> {
    let mut buffer = [0u16; 32];
    let mut needed: std::ffi::c_ulong = 0;
    if call(buffer.as_mut_ptr(), 64, &mut needed) == 0 || needed < 2 {
        return None;
    }
    if needed > 64 {
        return utf16_out(call);
    }
    let end = buffer.iter().position(|&c| c == 0).unwrap_or(buffer.len());
    Some(String::from_utf16_lossy(&buffer[..end]))
}
