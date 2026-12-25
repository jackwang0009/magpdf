//! 对象在哪个 PDF 图层（可选内容组）里（《接口协议》`obj.list` 的 `layer`，方案 4.3）。
//!
//! 两种写法都认：标记内容 `/OC /名字 BDC … EMC`，和图像、内容组字典自己的 `/OC`；几层套着时取最里面那一层
//! （`XObject` 自己的比外面的标记靠里）。大多数时候 PDFium 给的标记参数里就有组的名字；成员字典（`OCMD`）、
//! 名字写成间接引用的、`XObject` 自己带 `/OC` 的，要把这一页导出来解内容流（[`super::reading`]）。

use magpdf_content::PdfDocument;
use magpdf_content::content::parser::{Element, StreamParser, name_decode};
use magpdf_content::map::{MappedObject, ObjKind, PageMap};
use magpdf_content::pdf::noprint;
use magpdf_content::pdf::object::{PdfDict, PdfObject};
use magpdf_content::pdf::pages::PageInfo;
use pdfium_sys::{ContentMark, ObjectKind};

use super::grouping::Meta;

/// 没有名字的组。
pub(super) const UNNAMED: &str = "未命名图层";
/// 可见性表达式（`/VE`）最多往里看几层。
const EXPRESSION_DEPTH: usize = 8;

/// 一层 `/OC` 标记从 PDFium 给的参数里能读出什么。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum MarkLayer {
    Named(String),
    /// 成员字典、间接写的名字：要解内容流。
    Unknown,
}

impl MarkLayer {
    /// `None`：没有属性（`/OC BMC`），不算图层；本软件的不打印图层也不算（那是对象的 `noPrint`）。
    pub(super) fn read(mark: ContentMark<'_>) -> Option<Self> {
        if mark.value(noprint::GROUP).is_some() {
            return None;
        }
        if let Some(name) = mark.string(c"Name") {
            return Some(Self::Named(text_string(&name)));
        }
        let keys = mark.keys();
        if keys.is_empty() {
            None
        } else if keys
            .iter()
            .any(|key| matches!(key.as_str(), "OCGs" | "VE" | "Name"))
        {
            Some(Self::Unknown)
        } else {
            Some(Self::Named(UNNAMED.to_owned()))
        }
    }
}

/// 这个对象的图层名要不要解内容流才知道。`xobjects`：文件里有自己带 `/OC` 的图像、内容组。
pub(super) fn needs_parse(meta: &Meta, kind: ObjectKind, xobjects: bool) -> bool {
    meta.layer == Some(MarkLayer::Unknown)
        || (xobjects && matches!(kind, ObjectKind::Form | ObjectKind::Image))
}

/// 对象的图层名。`parsed` 是这一页解内容流的结果（用不着解时是 `None`）。套打底图不给。
pub(super) fn name_of(meta: &Meta, z: usize, parsed: Option<&[Option<String>]>) -> Option<String> {
    if meta.is_backdrop() {
        return None;
    }
    parsed
        .and_then(|names| names.get(z).cloned().flatten())
        .or_else(|| match meta.layer.as_ref()? {
            MarkLayer::Named(name) => Some(name.clone()),
            MarkLayer::Unknown => Some(UNNAMED.to_owned()),
        })
}

/// 照内容流找每个页面对象所在的最里层图层。下标是层级。
pub(super) fn content_layers(
    pdf: &PdfDocument,
    info: &PageInfo,
    map: &PageMap,
) -> Vec<Option<String>> {
    let resources = info.resources.clone().unwrap_or_default();
    let properties = dict(pdf, resources.get(b"Properties")).unwrap_or_default();
    // （位置, 从这里起最里层的图层）
    let mut marks: Vec<(usize, Option<String>)> = vec![(0, None)];
    let mut stack: Vec<Option<String>> = Vec::new();
    let innermost = |stack: &[Option<String>]| stack.iter().rev().find_map(Clone::clone);
    let mut parser = StreamParser::new(&map.content.data);
    let mut names: [Option<Vec<u8>>; 2] = [None, None];
    loop {
        match parser.next_element() {
            Element::EndOfData => break,
            Element::Name => {
                names.rotate_left(1);
                names[1] = Some(name_decode(parser.word().get(1..).unwrap_or_default()));
                continue;
            }
            Element::Keyword => match parser.word() {
                // 内联图像的数据不能当内容解
                b"BI" => {
                    if let Some(image) = map.objects.iter().find(|o| o.op.start == parser.start()) {
                        parser.set_pos(image.op.end);
                    }
                }
                b"BDC" => {
                    let layer = match &names {
                        [Some(tag), Some(name)] if tag == b"OC" => properties
                            .get(name)
                            .and_then(|value| layer_name(pdf, value)),
                        _ => None,
                    };
                    stack.push(layer);
                    marks.push((parser.pos(), innermost(&stack)));
                }
                b"BMC" => stack.push(None),
                b"EMC" => {
                    stack.pop();
                    marks.push((parser.pos(), innermost(&stack)));
                }
                _ => {}
            },
            _ => {}
        }
        names = [None, None];
    }
    map.objects
        .iter()
        .map(|object| {
            xobject_layer(pdf, &resources, map, object).or_else(|| {
                let after = marks.partition_point(|&(at, _)| at <= object.op.start);
                marks[after.saturating_sub(1)].1.clone()
            })
        })
        .collect()
}

/// `Do` 画的图像、内容组自己字典上的 `/OC`。
fn xobject_layer(
    pdf: &PdfDocument,
    resources: &PdfDict,
    map: &PageMap,
    object: &MappedObject,
) -> Option<String> {
    if !matches!(object.kind, ObjKind::Form | ObjKind::Image) {
        return None;
    }
    let operands = map.content.data.get(object.op_operands..object.op.end)?;
    let mut parser = StreamParser::new(operands);
    if parser.next_element() != Element::Name {
        return None;
    }
    let name = name_decode(parser.word().get(1..).unwrap_or_default());
    let xobjects = dict(pdf, resources.get(b"XObject"))?;
    let xobject = dict(pdf, xobjects.get(&name))?;
    layer_name(pdf, xobject.get(b"OC")?)
}

/// 可选内容组或者成员字典的名字，成员字典取第一个组的。成员字典一个组也没有、本软件的不打印图层时是 `None`。
fn layer_name(pdf: &PdfDocument, value: &PdfObject) -> Option<String> {
    let layer = dict(pdf, Some(value))?;
    let group = if layer.get(b"Type").and_then(PdfObject::as_name) == Some(b"OCMD") {
        first_group(pdf, &layer)?
    } else {
        layer
    };
    if group.get(noprint::GROUP.as_bytes()).is_some() {
        return None;
    }
    Some(match pdf.resolve(group.get(b"Name")) {
        Some(PdfObject::Str(name)) => text_string(&name),
        _ => UNNAMED.to_owned(),
    })
}

/// 成员字典里的第一个组：`/OCGs`，没有时从可见性表达式 `/VE` 里找。
fn first_group(pdf: &PdfDocument, membership: &PdfDict) -> Option<PdfDict> {
    let listed = match pdf.resolve(membership.get(b"OCGs")) {
        Some(PdfObject::Array(groups)) => groups.iter().find_map(|group| dict(pdf, Some(group))),
        Some(group) => group.as_dict().cloned(),
        None => None,
    };
    listed.or_else(|| in_expression(pdf, membership.get(b"VE")?, 0))
}

fn in_expression(pdf: &PdfDocument, value: &PdfObject, depth: usize) -> Option<PdfDict> {
    if depth > EXPRESSION_DEPTH {
        return None;
    }
    match pdf.resolve(Some(value))? {
        PdfObject::Array(items) => items
            .iter()
            .find_map(|item| in_expression(pdf, item, depth + 1)),
        other => other.as_dict().cloned(),
    }
}

/// 解开一层引用以后的字典（流取它的字典）。
fn dict(pdf: &PdfDocument, value: Option<&PdfObject>) -> Option<PdfDict> {
    pdf.resolve(value)?.as_dict().cloned()
}

/// PDF 的文本串（ISO 32000-1 7.9.2.2）：`FE FF` 开头是 UTF-16BE，`EF BB BF` 开头是 UTF-8；别的先按 UTF-8 认
/// （不少软件不写开头的标记），认不出的按 `PDFDocEncoding`。空的、只有空字符的算没有名字。
fn text_string(bytes: &[u8]) -> String {
    let text = if let Some(wide) = bytes.strip_prefix(&[0xFE, 0xFF]) {
        let units: Vec<u16> = wide
            .as_chunks::<2>()
            .0
            .iter()
            .map(|&pair| u16::from_be_bytes(pair))
            .collect();
        String::from_utf16_lossy(&units)
    } else {
        let plain = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes);
        match std::str::from_utf8(plain) {
            Ok(text) => text.to_owned(),
            Err(_) => plain.iter().map(|&byte| doc_encoded(byte)).collect(),
        }
    };
    let text = text.trim_end_matches('\0');
    if text.is_empty() {
        UNNAMED.to_owned()
    } else {
        text.to_owned()
    }
}

/// `PDFDocEncoding`（ISO 32000-1 附录 D.2）里一个字节对应的字。
fn doc_encoded(byte: u8) -> char {
    const LOW: [char; 8] = ['˘', 'ˇ', 'ˆ', '˙', '˝', '˛', '˚', '˜'];
    const HIGH: [char; 33] = [
        '•', '†', '‡', '…', '—', '–', 'ƒ', '⁄', '‹', '›', '−', '‰', '„', '“', '”', '‘', '’', '‚',
        '™', 'ﬁ', 'ﬂ', 'Ł', 'Œ', 'Š', 'Ÿ', 'Ž', 'ı', 'ł', 'œ', 'š', 'ž', '\u{FFFD}', '€',
    ];
    match byte {
        0x18..=0x1F => LOW[usize::from(byte - 0x18)],
        0x80..=0xA0 => HIGH[usize::from(byte - 0x80)],
        _ => char::from(byte),
    }
}

#[cfg(test)]
mod tests;
