//! 打印和屏幕上的表单域（《接口协议》12.3 的 `annotations`）。
//!
//! PDFium 渲染页面时不画表单域（见 [`pdfium_sys`] 的 `flatten_for_print`）：打印“文档和批注”“仅表单域内容”要在打印用的
//! 副本上把它们画进页面内容；屏幕上（画布、缩略图、导出图片）另做一份只有表单域的页叠上去（[`screen_layer`]）。
//! 没有外观流的域先由表单环境按域的值生成（[`crate::edit::Session::extract_pages_for_print`]）。打开着的文档不动。

use magpdf_content::PdfDocument;
use magpdf_content::pdf::object::{PdfDict, PdfObject};
use magpdf_content::pdf::pages::walk_pages;
use magpdf_content::pdf::writer::IncrementalWriter;
use magpdf_ipc::messages::PrintAnnotations;
use pdfium_sys::raw::{
    FPDF_ANNOT_FLAG_HIDDEN, FPDF_ANNOT_FLAG_INVISIBLE, FPDF_ANNOT_FLAG_NOVIEW,
    FPDF_ANNOT_FLAG_PRINT,
};
use pdfium_sys::{
    Document, FormEnvironment, Library, Page, Placement, RenderFlags, Rotation, SaveFlags,
    render_placed,
};

use crate::edit::{EditError, Result};

/// 打这一页要不要另做一份打印副本：“仅表单域内容”总要；“文档和批注”只在页面上有表单域时。
pub fn needs_copy(page: &Page<'_>, annotations: PrintAnnotations) -> bool {
    match annotations {
        PrintAnnotations::DocOnly => false,
        PrintAnnotations::DocAndAnnots => page.annotations().iter().any(|a| a.widget),
        PrintAnnotations::FormsOnly => true,
    }
}

/// 把打印副本 `document` 里的表单域（“文档和批注”时连同别的批注）画进页面内容，返回存出来的新一份；没有要动的页
/// 时是 `None`。`document` 会被改，只能给副本。
///
/// “仅表单域内容”时页面原来的内容和别的批注都删掉，只剩表单域画上去的东西；页面对象的序号也就和原来对不上了。
/// “文档和批注”时原来的内容和对象的序号不变，画进去的排在后面。
pub fn flatten(
    document: &Document<'_>,
    annotations: PrintAnnotations,
) -> pdfium_sys::Result<Option<Vec<u8>>> {
    let mut pages = Vec::new();
    for index in 0..document.page_count() {
        if needs_copy(&document.load_page(index)?, annotations) {
            pages.push(index);
        }
    }
    if pages.is_empty() {
        return Ok(None);
    }
    flatten_pages(document, &pages, annotations == PrintAnnotations::FormsOnly)
        .map_err(|(_, error)| error)?;
    Ok(Some(document.save_to_vec(SaveFlags::NO_INCREMENTAL)?))
}

/// 把 `document` 里 `pages` 这几页的批注和表单域照打印的样子画进页面内容，页面上的批注随之去掉：没有外观流的表单域
/// 先按值生成，没有外观流的高亮这些照画布上的样子补一个，再压平。`forms_only` 时先删掉页面原来的内容和表单域以外的
/// 批注。做不成时返回是哪一页（从 0 数）。打印和拼版（[`crate::impose`]）共用。
pub(crate) fn flatten_pages(
    document: &Document<'_>,
    pages: &[usize],
    forms_only: bool,
) -> std::result::Result<(), (usize, pdfium_sys::Error)> {
    let Some(&first) = pages.first() else {
        return Ok(());
    };
    {
        let forms = FormEnvironment::new(document).map_err(|error| (first, error))?;
        for &index in pages {
            let page = document.load_page(index).map_err(|error| (index, error))?;
            forms.generate_appearances(&page);
        }
    }
    for &index in pages {
        let failed = |error| (index, error);
        let page = document.load_page(index).map_err(failed)?;
        if forms_only {
            keep_only_forms(&page).map_err(failed)?;
        } else {
            add_missing_appearances(&page).map_err(failed)?;
        }
        page.flatten_for_print().map_err(failed)?;
    }
    Ok(())
}

/// 屏幕上画表单域用的一层：`source` 第 `page` 页上要显示的表单域（`/F` 里没有 `Hidden`、`NoView`，不看 `Print`）画进
/// 一份只有一页的文件，页面尺寸、旋转和原页一样，没有别的内容；没有要画的时是 `None`。`source` 里的表单域要已经有外观
///（缺的调用方先生成）。
pub fn screen_layer(lib: &Library, source: &Document<'_>, page: usize) -> Result<Option<Vec<u8>>> {
    let single = Document::create(lib)?;
    single.import_page(source, page)?;
    let Some(bytes) = only_shown_widgets(single.save_to_vec(SaveFlags::NO_INCREMENTAL)?)? else {
        return Ok(None);
    };
    let copy = Document::load_bytes(lib, bytes, None).map_err(EditError::Source)?;
    copy.load_page(0)?.flatten_for_print()?;
    // 页面内容和图片这些已经没人引用，另存时丢掉：缓存里只留表单域画出来的东西
    Ok(Some(copy.save_to_vec(SaveFlags::NO_INCREMENTAL)?))
}

/// 单页文件里只留下屏幕上要画的表单域：页面内容和资源去掉（不让 PDFium 再解析一遍），批注只剩这些表单域，标志改成
/// “打印”（压平只认它）。一个都没有时是 `None`。
fn only_shown_widgets(bytes: Vec<u8>) -> Result<Option<Vec<u8>>> {
    let broken = || EditError::Pdfium(pdfium_sys::Error::PageObject);
    let pdf = PdfDocument::load(bytes).map_err(|_| broken())?;
    let info = walk_pages(&pdf)
        .into_iter()
        .next()
        .flatten()
        .filter(|info| info.number != 0)
        .ok_or_else(broken)?;
    let annots = pdf
        .resolve(info.dict.get(b"Annots"))
        .and_then(|annots| annots.as_array().map(<[PdfObject]>::to_vec))
        .unwrap_or_default();
    let mut writer = IncrementalWriter::new(&pdf);
    let mut kept = Vec::new();
    for entry in annots {
        let Some(mut annot) = pdf
            .resolve(Some(&entry))
            .and_then(|annot| annot.as_dict().cloned())
        else {
            continue;
        };
        if let Some(flags) = shown_widget_flags(&pdf, &annot) {
            let flags = (flags & !FPDF_ANNOT_FLAG_INVISIBLE) | FPDF_ANNOT_FLAG_PRINT;
            annot.set(b"F", PdfObject::Int(i64::from(flags)));
            let object = PdfObject::Dict(annot);
            kept.push(match entry {
                PdfObject::Ref(number, generation) => {
                    writer.replace(number, object).map_err(|_| broken())?;
                    PdfObject::Ref(number, generation)
                }
                _ => PdfObject::Ref(writer.add(object), 0),
            });
        }
    }
    if kept.is_empty() {
        return Ok(None);
    }
    let mut dict = info.dict.clone();
    dict.remove(b"Contents");
    dict.set(b"Resources", PdfObject::Dict(PdfDict::new()));
    dict.set(b"Annots", PdfObject::Array(kept));
    writer
        .replace(info.number, PdfObject::Dict(dict))
        .map_err(|_| broken())?;
    writer.finish().map(Some).map_err(|_| broken())
}

/// 屏幕上要画的表单域的 `/F`；别的批注、隐藏的表单域是 `None`。
fn shown_widget_flags(pdf: &PdfDocument, annot: &PdfDict) -> Option<u32> {
    let widget = pdf
        .resolve(annot.get(b"Subtype"))
        .is_some_and(|subtype| subtype.as_name() == Some(b"Widget"));
    let flags = pdf
        .resolve(annot.get(b"F"))
        .and_then(|flags| flags.as_int())
        .map_or(0, |flags| flags as u32);
    (widget && flags & (FPDF_ANNOT_FLAG_HIDDEN | FPDF_ANNOT_FLAG_NOVIEW) == 0).then_some(flags)
}

/// 去掉页面内容和表单域以外的批注。
fn keep_only_forms(page: &Page<'_>) -> pdfium_sys::Result<()> {
    // 从头上一个个摘：PDFium 按指针从头找，摘第一个最省
    while page.object_count() > 0 {
        page.detach_at(0)?;
    }
    page.generate_content()?;
    for (index, annotation) in page.annotations().into_iter().enumerate().rev() {
        if !annotation.widget {
            page.remove_annotation(index)?;
        }
    }
    Ok(())
}

/// PDFium 画别的批注（高亮、方框这些）时才给没有外观流的补一个，画进内容之前先画一小张让它补上。
fn add_missing_appearances(page: &Page<'_>) -> pdfium_sys::Result<()> {
    let placement = Placement {
        x: 0,
        y: 0,
        width: 16,
        height: 16,
    };
    render_placed(
        page,
        16,
        16,
        placement,
        Rotation::None,
        RenderFlags::PRINTING.union(RenderFlags::ANNOT),
        0xFFFF_FFFF,
    )?;
    Ok(())
}

#[cfg(test)]
mod tests;
