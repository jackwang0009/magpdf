//! 批注和表单域。
//!
//! PDFium 渲染页面时不画表单域（Widget 批注），`FPDF_ANNOT` 只画别的批注；要打出表单域，只能先在打印用的副本上
//! 把它们画进页面内容（[`Page::flatten_for_print`]）。没有外观流（`/AP`）的表单域由表单环境
//! （[`FormEnvironment`]）按域的值生成一个，这要改文档。

use std::ffi::c_int;
use std::marker::PhantomData;

use crate::document::Document;
use crate::error::{Error, Result};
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
