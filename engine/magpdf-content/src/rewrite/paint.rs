//! 给单页文件里指定的对象写上颜色：CMYK、灰度、专色这些 PDFium 的接口设不了的颜色这么写
//! 进去，再让 PDFium 重新解析。
//!
//! 在绘制操作符紧前面插设色操作符（`g`/`rg`/`k`、`G`/`RG`/`K`，文件里定义的颜色空间是
//! `/名字 cs … scn`、`/名字 CS … SCN`），这时内容流里原来的设色都被它盖掉。定义连同它引用的对象加进
//! 页面资源的 `/ColorSpace`。路径构造和绘制之间插别的操作符不合规范，这份文件只用来给 PDFium 解析。
//!
//! PDFium 解析出来的对象记着自己在页面 `/Contents` 的第几条流里，摘下再插进别的页也记着；这里可以让
//! 第 i 个对象落在指定的那条流上（中间没有对象的流是空的）。

use std::collections::HashMap;

use crate::map::{MappedObject, ObjKind, map_page};
use crate::pdf::closure::Closure;
use crate::pdf::object::{PdfDict, PdfObject, PdfStreamRef, encode_name};
use crate::pdf::pages::walk_pages;
use crate::pdf::reader::PdfDocument;
use crate::pdf::writer::{IncrementalWriter, format_real};

/// 要写的颜色空间。
#[derive(Debug, Clone, Copy)]
pub enum Ink<'a> {
    Gray,
    Rgb,
    Cmyk,
    /// 文件里定义的颜色空间，连它引用的对象。
    Defined(&'a Closure),
}

/// 一种颜色：颜色空间和分量。
#[derive(Debug, Clone)]
pub struct InkColor<'a> {
    pub ink: Ink<'a>,
    pub components: Vec<f32>,
}

/// 一个对象要写上的颜色；`None` 的那一样不动。
#[derive(Debug, Clone, Default)]
pub struct ObjectInks<'a> {
    pub fill: Option<InkColor<'a>>,
    pub stroke: Option<InkColor<'a>>,
}

/// 写不进去。
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum PaintError {
    #[error("临时页读不了")]
    Unreadable,
    #[error("临时页上的对象对不上")]
    Mismatch,
}

/// 只有一条路径的单页文件，[`write_inks`] 给它写上颜色，打开读一下就知道这种颜色看起来什么样。
pub fn probe_page() -> Vec<u8> {
    const CONTENT: &str = "0 0 10 10 re f";
    let objects = [
        "<< /Type /Catalog /Pages 2 0 R >>".to_owned(),
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned(),
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] /Contents 4 0 R /Resources << >> >>"
            .to_owned(),
        format!(
            "<< /Length {} >>\nstream\n{CONTENT}\nendstream",
            CONTENT.len()
        ),
    ];
    let mut out = b"%PDF-1.7\n".to_vec();
    let mut offsets = Vec::with_capacity(objects.len());
    for (number, body) in (1..).zip(&objects) {
        offsets.push(out.len());
        out.extend_from_slice(format!("{number} 0 obj\n{body}\nendobj\n").as_bytes());
    }
    let xref = out.len();
    let size = objects.len() + 1;
    out.extend_from_slice(format!("xref\n0 {size}\n0000000000 65535 f \n").as_bytes());
    for offset in offsets {
        out.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes());
    }
    out.extend_from_slice(
        format!("trailer\n<< /Size {size} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n").as_bytes(),
    );
    out
}

/// 在单页文件 `bytes` 里给第 i 个页面对象写上 `inks[i]`。页面上的对象要正好 `inks.len()` 个、都是
/// 路径。`streams[i]` 是第 i 个对象要在的内容流（从 0 数，从小到大）。返回追加了改动的文件。
pub fn write_inks(
    bytes: Vec<u8>,
    inks: &[ObjectInks<'_>],
    streams: &[usize],
) -> Result<Vec<u8>, PaintError> {
    let doc = PdfDocument::load(bytes).map_err(|_| PaintError::Unreadable)?;
    let info = walk_pages(&doc)
        .into_iter()
        .next()
        .flatten()
        .filter(|info| info.number != 0)
        .ok_or(PaintError::Unreadable)?;
    let map = map_page(&doc, &info);
    if map.blocked.is_some()
        || map.objects.len() != inks.len()
        || streams.len() != inks.len()
        || streams.windows(2).any(|pair| pair[0] > pair[1])
        || map.objects.iter().any(|o| o.kind != ObjKind::Path)
    {
        return Err(PaintError::Mismatch);
    }

    let mut writer = IncrementalWriter::new(&doc);
    let mut next = writer.next_number();
    let mut resources = info.resources.clone().unwrap_or_default();
    let mut spaces = resources
        .get(b"ColorSpace")
        .and_then(|v| doc.deref(v))
        .and_then(|v| v.as_dict().cloned())
        .unwrap_or_default();
    // 同一个定义只加一份
    let mut named: HashMap<&[u8], Vec<u8>> = HashMap::new();
    let mut suffix = 0;
    let data = &map.content.data;
    let mut patched = Vec::with_capacity(data.len() + 64 * inks.len());
    let mut copied_to = 0;
    // 每个对象的绘制操作符在 `patched` 里结束的地方
    let mut ends = Vec::with_capacity(inks.len());
    for (object, ink) in map.objects.iter().zip(inks) {
        let mut text = Vec::new();
        for (color, stroke) in [(&ink.fill, false), (&ink.stroke, true)] {
            let Some(color) = color else { continue };
            let name = match color.ink {
                Ink::Defined(closure) => Some(match named.get(closure.key()) {
                    Some(name) => name.clone(),
                    None => {
                        let name = loop {
                            let name = format!("MagCS{suffix}").into_bytes();
                            suffix += 1;
                            if spaces.get(&name).is_none() {
                                break name;
                            }
                        };
                        let (root, objects) = closure.renumbered(next);
                        next += objects.len() as u32;
                        for (number, object) in objects {
                            writer.insert(number, 0, object);
                        }
                        // 定义要是间接对象：生成器认得出是同一个，不会每画一次复制一份
                        let root = match root {
                            PdfObject::Ref(..) => root,
                            direct => {
                                writer.insert(next, 0, direct);
                                next += 1;
                                PdfObject::Ref(next - 1, 0)
                            }
                        };
                        spaces.set(&name, root);
                        named.insert(closure.key(), name.clone());
                        name
                    }
                }),
                _ => None,
            };
            operator(&mut text, color, name.as_deref(), stroke);
        }
        let at = paint_at(object);
        let end = object.op.end.min(data.len());
        if at < copied_to || end < at {
            return Err(PaintError::Mismatch);
        }
        patched.extend_from_slice(&data[copied_to..at]);
        patched.extend_from_slice(&text);
        patched.extend_from_slice(&data[at..end]);
        copied_to = end;
        ends.push(patched.len());
    }
    patched.extend_from_slice(&data[copied_to..]);

    // 按对象要在的流切开
    let last = streams.last().copied().unwrap_or(0);
    let mut contents = Vec::with_capacity(last + 1);
    let mut start = 0;
    for stream in 0..=last {
        let end = if stream == last {
            patched.len()
        } else {
            streams
                .iter()
                .zip(&ends)
                .filter(|(s, _)| **s <= stream)
                .map(|(_, &end)| end)
                .next_back()
                .unwrap_or(start)
        };
        writer.insert(
            next,
            0,
            PdfObject::Stream(PdfStreamRef {
                dict: PdfDict::new(),
                data: patched[start..end].to_vec(),
                span: (0, 0),
            }),
        );
        contents.push(PdfObject::Ref(next, 0));
        next += 1;
        start = end;
    }

    let page = doc.object(info.number).ok_or(PaintError::Unreadable)?;
    let PdfObject::Dict(mut page) = page else {
        return Err(PaintError::Unreadable);
    };
    page.set(b"Contents", PdfObject::Array(contents));
    if !named.is_empty() {
        resources.set(b"ColorSpace", PdfObject::Dict(spaces));
        match page.get(b"Resources") {
            // 资源字典单独成对象时改那个对象
            Some(&PdfObject::Ref(number, _)) => writer
                .replace(number, PdfObject::Dict(resources))
                .map_err(|_| PaintError::Unreadable)?,
            _ => page.set(b"Resources", PdfObject::Dict(resources)),
        }
    }
    writer
        .replace(info.number, PdfObject::Dict(page))
        .map_err(|_| PaintError::Unreadable)?;
    writer.finish().map_err(|_| PaintError::Unreadable)
}

/// 设色操作符插在哪里：绘制操作符（连它的操作数）紧前面。
fn paint_at(object: &MappedObject) -> usize {
    object.op_operands.min(object.op.start)
}

fn operator(out: &mut Vec<u8>, color: &InkColor<'_>, name: Option<&[u8]>, stroke: bool) {
    out.push(b'\n');
    if let Some(name) = name {
        out.push(b'/');
        out.extend_from_slice(&encode_name(name));
        out.extend_from_slice(if stroke { b" CS " } else { b" cs " });
    }
    for component in &color.components {
        out.extend_from_slice(format_real(f64::from(*component)).as_bytes());
        out.push(b' ');
    }
    let op: &[u8] = match (color.ink, stroke) {
        (Ink::Gray, false) => b"g",
        (Ink::Gray, true) => b"G",
        (Ink::Rgb, false) => b"rg",
        (Ink::Rgb, true) => b"RG",
        (Ink::Cmyk, false) => b"k",
        (Ink::Cmyk, true) => b"K",
        (Ink::Defined(_), false) => b"scn",
        (Ink::Defined(_), true) => b"SCN",
    };
    out.extend_from_slice(op);
    out.push(b'\n');
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::*;
    use crate::map::{PaintColor, PaintSpace};
    use crate::pdf::closure::Limits;
    use crate::pdf::reader::tests::{CATALOG, PAGES, build};

    fn page_with(content: &str) -> Vec<u8> {
        let page = "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Contents 4 0 R \
                    /Resources 6 0 R >>";
        let stream = format!(
            "<< /Length {} >>\nstream\n{content}\nendstream",
            content.len()
        );
        build(
            &[
                (1, CATALOG),
                (2, PAGES),
                (3, page),
                (4, &stream),
                (6, "<< /ColorSpace << /MagCS0 /DeviceGray >> >>"),
                (7, "[/Separation /PANTONE#20185 /DeviceCMYK 8 0 R]"),
                (
                    8,
                    "<< /FunctionType 2 /Domain [0 1] /C0 [0 0 0 0] /C1 [0 1 1 0] /N 1 >>",
                ),
            ],
            "",
        )
    }

    fn colors(bytes: &[u8]) -> (PdfDocument, Vec<(PaintColor, PaintColor, usize)>) {
        let doc = PdfDocument::load(bytes.to_vec()).unwrap();
        let info = walk_pages(&doc).remove(0).unwrap();
        let map = map_page(&doc, &info);
        assert_eq!(map.blocked, None);
        let colors = map
            .objects
            .iter()
            .map(|o| {
                (
                    (*o.fill_color).clone(),
                    (*o.stroke_color).clone(),
                    map.content.segment_of(o.op.end - 1).unwrap(),
                )
            })
            .collect();
        (doc, colors)
    }

    #[test]
    fn colors_are_written_right_before_each_object_is_painted() {
        let original = page_with(
            "q 1 0 0 rg 0 1 0 RG 10 10 20 20 re B Q q 0 0 1 rg 40 40 m 50 50 l 60 40 l f Q",
        );
        let source = PdfDocument::load(original.clone()).unwrap();
        let spot = Closure::copy(&source, &PdfObject::Ref(7, 0), Limits::COLOR_SPACE).unwrap();
        let inks = [
            ObjectInks {
                fill: Some(InkColor {
                    ink: Ink::Cmyk,
                    components: vec![0.1, 0.2, 0.3, 0.4],
                }),
                stroke: Some(InkColor {
                    ink: Ink::Defined(&spot),
                    components: vec![0.5],
                }),
            },
            ObjectInks {
                fill: Some(InkColor {
                    ink: Ink::Defined(&spot),
                    components: vec![0.25],
                }),
                stroke: None,
            },
        ];
        let written = write_inks(original.clone(), &inks, &[0, 2]).unwrap();
        let (doc, colors) = colors(&written);
        assert_eq!(colors[0].0, PaintColor::cmyk(0.1, 0.2, 0.3, 0.4));
        assert_eq!(colors[1].1, PaintColor::gray(0.0), "没写描边的照旧");
        assert_eq!((colors[0].2, colors[1].2), (0, 2), "各在要的那条内容流里");
        let defined = |color: &PaintColor| match &color.space {
            PaintSpace::Defined(entry) => Arc::clone(entry),
            other => panic!("{other:?}"),
        };
        for (color, tint) in [(&colors[0].1, 0.5), (&colors[1].0, 0.25)] {
            assert_eq!(color.components, [tint]);
            let copy = Closure::copy(&doc, &defined(color), Limits::COLOR_SPACE).unwrap();
            assert_eq!(copy.key(), spot.key());
        }
        // 同一个定义只加一份，原来的同名条目不碰
        let info = walk_pages(&doc).remove(0).unwrap();
        let spaces = info.resources.unwrap();
        let spaces = doc
            .deref(spaces.get(b"ColorSpace").unwrap())
            .unwrap()
            .as_dict()
            .cloned()
            .unwrap();
        assert_eq!(spaces.len(), 2);
        assert_eq!(
            spaces.get(b"MagCS0"),
            Some(&PdfObject::Name(b"DeviceGray".to_vec()))
        );
        assert_eq!(
            write_inks(original, &inks, &[1, 0]),
            Err(PaintError::Mismatch),
            "流序号要从小到大"
        );
    }

    #[test]
    fn an_object_count_that_does_not_match_is_refused() {
        let bytes = page_with("10 10 20 20 re f");
        assert_eq!(write_inks(bytes, &[], &[]), Err(PaintError::Mismatch));
    }

    #[test]
    fn the_probe_page_takes_any_color() {
        let inks = [ObjectInks {
            fill: Some(InkColor {
                ink: Ink::Cmyk,
                components: vec![0.0, 1.0, 1.0, 0.0],
            }),
            stroke: None,
        }];
        let written = write_inks(probe_page(), &inks, &[0]).unwrap();
        let (_, colors) = colors(&written);
        assert_eq!(colors[0].0, PaintColor::cmyk(0.0, 1.0, 1.0, 0.0));
    }
}
