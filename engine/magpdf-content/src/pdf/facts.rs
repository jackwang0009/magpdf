//! 打开文件时从里面看出来的几件事：带不带无障碍标签、有没有能填的表单域、图像和内容组自己带不带 `/OC`。

use super::object::{PdfDict, PdfObject};
use super::pages::walk_pages;
use super::reader::{EntryLocation, PdfDocument};

/// 批注标志（ISO 32000-1 表 165）。
const HIDDEN: i64 = 2;
const PRINT: i64 = 4;
const NO_VIEW: i64 = 32;

/// 目录里看得出来的几件事。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct CatalogFacts {
    /// 目录里有 `/StructTreeRoot`。
    pub tagged: bool,
    /// 表单（`/AcroForm`）里有至少一个能显示的域。
    pub form_fields: bool,
    /// 表单要求阅读器重新生成域的外观（`/NeedAppearances`）。
    pub need_appearances: bool,
}

/// 读不到目录（加了密、目录在解不开的对象流里，或者文件坏了）时是 `None`。
pub fn catalog_facts(doc: &PdfDocument) -> Option<CatalogFacts> {
    let root = doc.root()?;
    let form = dict(doc, root.get(b"AcroForm"));
    Some(CatalogFacts {
        tagged: dict(doc, root.get(b"StructTreeRoot")).is_some(),
        form_fields: form.as_ref().is_some_and(|form| has_fields(doc, form)),
        need_appearances: form.as_ref().is_some_and(|form| {
            doc.resolve(form.get(b"NeedAppearances")) == Some(PdfObject::Bool(true))
        }),
    })
}

/// 有图像、内容组自己的字典上写着 `/OC`（归在可选内容组里）。流对象不会放进对象流，加了密也看得到字典。
pub fn has_layered_xobjects(doc: &PdfDocument) -> bool {
    doc.live_entries().into_iter().any(|(number, _, location)| {
        matches!(location, EntryLocation::Offset(_))
            && doc.source(number).is_some_and(mentions_oc)
            && matches!(doc.object_uncached(number), Some(PdfObject::Stream(stream))
            if stream.dict.get(b"OC").is_some()
                && matches!(
                    stream.dict.get(b"Subtype").and_then(PdfObject::as_name),
                    Some(b"Form" | b"Image")
                ))
    })
}

/// `data` 从一个对象的开头起：它的字典里有没有写 `/OC`。只扫字节，扫到流数据或者 `endobj` 为止，省得把每个
/// 对象都解析一遍。名字里用 `#xx` 写的看不准，也算有，解析以后再认。
fn mentions_oc(data: &[u8]) -> bool {
    let delimiter =
        |byte: Option<&u8>| byte.is_none_or(|b| b.is_ascii_whitespace() || b"/<>[]()%".contains(b));
    for (at, &byte) in data.iter().enumerate() {
        let rest = &data[at..];
        match byte {
            b'/' if rest.starts_with(b"/OC") && delimiter(rest.get(3)) => return true,
            b'#' => return true,
            b's' if rest.starts_with(b"stream") && data[..at].trim_ascii_end().ends_with(b">>") => {
                return false;
            }
            b'e' if rest.starts_with(b"endobj") => return false,
            _ => {}
        }
    }
    false
}

/// 表单里有域，并且页面上有能显示的控件：没有 `Hidden`，打印或者屏幕上至少显示得出来一样。
fn has_fields(doc: &PdfDocument, form: &PdfDict) -> bool {
    let fields = doc.resolve(form.get(b"Fields"));
    if fields
        .as_ref()
        .and_then(PdfObject::as_array)
        .is_none_or(<[_]>::is_empty)
    {
        return false;
    }
    walk_pages(doc).into_iter().flatten().any(|page| {
        let annots = doc.resolve(page.dict.get(b"Annots"));
        annots
            .as_ref()
            .and_then(PdfObject::as_array)
            .into_iter()
            .flatten()
            .filter_map(|annot| dict(doc, Some(annot)))
            .any(|annot| is_widget(&annot) && shows(doc, &annot))
    })
}

fn is_widget(annot: &PdfDict) -> bool {
    annot.get(b"Subtype").and_then(PdfObject::as_name) == Some(b"Widget")
}

fn shows(doc: &PdfDocument, annot: &PdfDict) -> bool {
    let flags = doc
        .resolve(annot.get(b"F"))
        .and_then(|flags| flags.as_int())
        .unwrap_or(0);
    flags & HIDDEN == 0 && (flags & PRINT != 0 || flags & NO_VIEW == 0)
}

/// 解开一层引用以后的字典（流取它的字典）。
fn dict(doc: &PdfDocument, value: Option<&PdfObject>) -> Option<PdfDict> {
    doc.resolve(value)?.as_dict().cloned()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pdf(objects: &[&str]) -> PdfDocument {
        let mut out = b"%PDF-1.7\n".to_vec();
        let mut offsets = Vec::new();
        for (i, body) in objects.iter().enumerate() {
            offsets.push(out.len());
            out.extend(format!("{} 0 obj\n{body}\nendobj\n", i + 1).into_bytes());
        }
        let xref = out.len();
        out.extend(format!("xref\n0 {}\n0000000000 65535 f \n", objects.len() + 1).into_bytes());
        for offset in offsets {
            out.extend(format!("{offset:010} 00000 n \n").into_bytes());
        }
        out.extend(
            format!(
                "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n",
                objects.len() + 1
            )
            .into_bytes(),
        );
        PdfDocument::load(out).unwrap()
    }

    const PAGES: &str = "<< /Type /Pages /Kids [3 0 R] /Count 1 >>";

    fn page(extra: &str) -> String {
        format!("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] {extra} >>")
    }

    #[test]
    fn a_tagged_file_with_a_form_field_is_recognised() {
        let doc = pdf(&[
            "<< /Type /Catalog /Pages 2 0 R /StructTreeRoot 5 0 R /AcroForm << /Fields [4 0 R] /NeedAppearances true >> >>",
            PAGES,
            &page("/Annots [4 0 R]"),
            "<< /Type /Annot /Subtype /Widget /FT /Tx /F 4 /Rect [0 0 10 10] >>",
            "<< /Type /StructTreeRoot >>",
        ]);
        assert_eq!(
            catalog_facts(&doc),
            Some(CatalogFacts {
                tagged: true,
                form_fields: true,
                need_appearances: true,
            })
        );
    }

    #[test]
    fn forms_without_a_visible_field_do_not_count() {
        // 没有表单、表单里没有域、控件藏着、只有 NoView 又不打印的控件，都不算
        for (catalog, annot) in [
            ("<< /Type /Catalog /Pages 2 0 R >>", "/F 4"),
            (
                "<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [] >> >>",
                "/F 4",
            ),
            (
                "<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [4 0 R] >> >>",
                "/F 6",
            ),
            (
                "<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [4 0 R] >> >>",
                "/F 32",
            ),
        ] {
            let doc = pdf(&[
                catalog,
                PAGES,
                &page("/Annots [4 0 R]"),
                &format!("<< /Type /Annot /Subtype /Widget /FT /Tx {annot} /Rect [0 0 10 10] >>"),
            ]);
            let facts = catalog_facts(&doc).unwrap();
            assert!(!facts.form_fields, "{catalog} {annot}");
            assert!(!facts.tagged && !facts.need_appearances);
        }
        // 打印不出来但屏幕上看得见的算能显示
        let doc = pdf(&[
            "<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [4 0 R] >> >>",
            PAGES,
            &page("/Annots [4 0 R]"),
            "<< /Type /Annot /Subtype /Widget /FT /Tx /F 0 /Rect [0 0 10 10] >>",
        ]);
        assert!(catalog_facts(&doc).unwrap().form_fields);
    }

    #[test]
    fn xobjects_with_their_own_layer_are_found() {
        let plain = pdf(&[
            "<< /Type /Catalog /Pages 2 0 R /OCProperties << /OCGs [4 0 R] >> >>",
            PAGES,
            &page("/Resources << /Properties << /L 4 0 R >> >>"),
            "<< /Type /OCG /Name (a) >>",
            "<< /Type /XObject /Subtype /Form /BBox [0 0 1 1] /Length 3 >>\nstream\n/OC\nendstream",
        ]);
        assert!(!has_layered_xobjects(&plain));
        for dict in ["/OC 4 0 R", "/O#43 4 0 R"] {
            let layered = pdf(&[
                "<< /Type /Catalog /Pages 2 0 R >>",
                PAGES,
                &page(""),
                "<< /Type /OCG /Name (a) >>",
                &format!(
                    "<< /Type /XObject /Subtype /Form /BBox [0 0 1 1] {dict} /Length 1 >>\nstream\n \nendstream"
                ),
            ]);
            assert!(has_layered_xobjects(&layered), "{dict}");
        }
    }
}
