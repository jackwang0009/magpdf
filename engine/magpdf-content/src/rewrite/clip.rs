//! 剪切路径编辑（引擎的 `edit.setClip`）要的两份单页文件。
//!
//! - [`clip_probe`]：按给的形状剪切之后画一个盖住整页的黑色矩形。PDFium 解析出来的那个矩形带着这条剪切，
//!   套到别的对象上用（`FPDFPage_InsertClipPath`）；渲染出来就是剪切露出的范围。
//! - [`strip_clips`]：把单页文件内容流里的 `W`、`W*` 全去掉，让 PDFium 重新解析出不带剪切的对象。

use std::fmt::Write as _;

use crate::content::parser::{Element, StreamParser};
use crate::map::{Detail, ObjKind, map_page};
use crate::pdf::object::{PdfDict, PdfObject, PdfStreamRef};
use crate::pdf::pages::walk_pages;
use crate::pdf::reader::PdfDocument;
use crate::pdf::writer::IncrementalWriter;

/// 盖住整页的矩形：从 `-COVER` 到 `COVER`。页面最大 14400 pt。
const COVER: f32 = 20_000.0;

/// 剪切路径里的一步（页面坐标）。
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum ClipOp {
    Move(f32, f32),
    Line(f32, f32),
    Curve([f32; 6]),
    Close,
}

/// 单页文件：页面框是 `media`、`crop`（`[左, 下, 右, 上]`），旋转 `rotate` 个 90°，内容是按 `path`（`even_odd`
/// 时用奇偶规则）剪切之后画一个盖住整页的黑色矩形。坐标保留三位小数：`FPDFPage_InsertClipPath` 按 C++ 流的默认
/// 写法写数，很小的数会写成 `1e-05` 这样的指数写法，PDF 读不了。
pub fn clip_probe(
    media: [f32; 4],
    crop: [f32; 4],
    rotate: i32,
    path: &[ClipOp],
    even_odd: bool,
) -> Vec<u8> {
    let mut content = String::new();
    let number = |content: &mut String, value: f32| {
        // 加 0 把 -0 变成 0
        let rounded = (f64::from(value) * 1000.0).round() / 1000.0 + 0.0;
        let _ = write!(content, "{rounded} ");
    };
    for op in path {
        let (values, name): (&[f32], &str) = match op {
            ClipOp::Move(x, y) => (&[*x, *y], "m"),
            ClipOp::Line(x, y) => (&[*x, *y], "l"),
            ClipOp::Curve(points) => (points, "c"),
            ClipOp::Close => (&[], "h"),
        };
        for &value in values {
            number(&mut content, value);
        }
        content.push_str(name);
        content.push('\n');
    }
    content.push_str(if even_odd { "W* n\n" } else { "W n\n" });
    let _ = write!(content, "{0} {0} {1} {1} re f", -COVER, 2.0 * COVER);

    let rect = |r: [f32; 4]| format!("[{} {} {} {}]", r[0], r[1], r[2], r[3]);
    let objects = [
        "<< /Type /Catalog /Pages 2 0 R >>".to_owned(),
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned(),
        format!(
            "<< /Type /Page /Parent 2 0 R /MediaBox {} /CropBox {} /Rotate {} /Resources << >> /Contents 4 0 R >>",
            rect(media),
            rect(crop),
            (rotate.rem_euclid(4)) * 90,
        ),
        format!(
            "<< /Length {} >>\nstream\n{content}\nendstream",
            content.len()
        ),
    ];
    let mut file = String::from("%PDF-1.7\n");
    let offsets: Vec<usize> = objects
        .iter()
        .enumerate()
        .map(|(i, object)| {
            let at = file.len();
            let _ = write!(file, "{} 0 obj\n{object}\nendobj\n", i + 1);
            at
        })
        .collect();
    let xref = file.len();
    let size = objects.len() + 1;
    let _ = write!(file, "xref\n0 {size}\n0000000000 65535 f \n");
    for offset in offsets {
        let _ = writeln!(file, "{offset:010} 00000 n ");
    }
    let _ = write!(
        file,
        "trailer\n<< /Size {size} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n"
    );
    file.into_bytes()
}

/// 去掉第一页内容流里的 `W`、`W*`（这条剪切就剩一条什么也不做的 `路径 n`），别的一个字节不改。读不了、解释不下去、
/// 去掉之后对象对不上时返回 `None`。表单里面的剪切不动。
pub fn strip_clips(bytes: Vec<u8>) -> Option<Vec<u8>> {
    let doc = PdfDocument::load(bytes).ok()?;
    let info = walk_pages(&doc).into_iter().next().flatten()?;
    if info.number == 0 {
        return None;
    }
    let map = map_page(&doc, &info);
    if map.blocked.is_some() {
        return None;
    }
    // 内联图像的数据整段跳过：里面的字节可以是任何东西
    let inline: Vec<_> = map
        .objects
        .iter()
        .filter(|object| {
            object.kind == ObjKind::Image
                && matches!(&object.detail, Detail::Image(image) if image.inline)
        })
        .map(|object| object.op.clone())
        .collect();
    let mut data = map.content.data.clone();
    let mut parser = StreamParser::new(&map.content.data);
    loop {
        match parser.next_element() {
            Element::EndOfData => break,
            Element::Keyword => {}
            _ => continue,
        }
        if parser.word() == b"BI"
            && let Some(image) = inline.iter().find(|span| span.start == parser.start())
        {
            parser.set_pos(image.end);
        } else if matches!(parser.word(), b"W" | b"W*") {
            data.get_mut(parser.start()..parser.pos())?.fill(b' ');
        }
    }

    let mut writer = IncrementalWriter::new(&doc);
    let number = writer.add(PdfObject::Stream(PdfStreamRef {
        dict: PdfDict::new(),
        data,
        span: (0, 0),
    }));
    let PdfObject::Dict(mut page) = doc.object(info.number)? else {
        return None;
    };
    page.set(b"Contents", PdfObject::Ref(number, 0));
    writer.replace(info.number, PdfObject::Dict(page)).ok()?;
    let patched = writer.finish().ok()?;

    let check = PdfDocument::load(patched.clone()).ok()?;
    let info = walk_pages(&check).into_iter().next().flatten()?;
    let after = map_page(&check, &info);
    (after.blocked.is_none()
        && after.objects.len() == map.objects.len()
        && after.objects.iter().all(|o| o.params.clip_paths.is_empty()))
    .then_some(patched)
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::*;
    use crate::pdf::reader::tests::{CATALOG, PAGES, build};

    fn objects(bytes: &[u8]) -> Vec<(ObjKind, usize)> {
        let doc = PdfDocument::load(bytes.to_vec()).unwrap();
        let info = walk_pages(&doc).into_iter().next().flatten().unwrap();
        let map = map_page(&doc, &info);
        assert_eq!(map.blocked, None);
        map.objects
            .iter()
            .map(|o| (o.kind, o.params.clip_paths.len()))
            .collect()
    }

    #[test]
    fn clips_are_taken_out_and_inline_image_data_is_left_alone() {
        // 内联图像的数据里正好有一个 `W`
        let content = "q 0 0 10 10 re W n 0 0 5 5 re W* n 1 1 2 2 re f Q\n\
                       q 0 0 8 8 re W n BI /W 1 /H 1 /CS /G /BPC 8 ID W EI Q";
        let page = "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Contents 4 0 R >>";
        let stream = format!(
            "<< /Length {} >>\nstream\n{content}\nendstream",
            content.len()
        );
        let bytes = build(&[(1, CATALOG), (2, PAGES), (3, page), (4, &stream)], "");
        assert_eq!(objects(&bytes), [(ObjKind::Path, 2), (ObjKind::Image, 1)]);
        let stripped = strip_clips(bytes).expect("去得掉");
        assert_eq!(
            objects(&stripped),
            [(ObjKind::Path, 0), (ObjKind::Image, 0)]
        );
        let doc = PdfDocument::load_shared(Arc::new(stripped)).unwrap();
        let info = walk_pages(&doc).into_iter().next().flatten().unwrap();
        let map = map_page(&doc, &info);
        assert!(
            map.content.data.windows(7).any(|w| w == b"ID W EI"),
            "图像数据没动"
        );
    }

    #[test]
    fn the_probe_page_has_the_shape_as_its_only_clip() {
        let path = [
            ClipOp::Move(10.0, 10.0),
            ClipOp::Curve([20.0, 0.000_001, 30.0, 40.0, 50.0, 10.0]),
            ClipOp::Line(10.0, 60.0),
            ClipOp::Close,
        ];
        let bytes = clip_probe(
            [0.0, 0.0, 200.0, 300.0],
            [5.0, 5.0, 195.0, 295.0],
            1,
            &path,
            true,
        );
        assert_eq!(objects(&bytes), [(ObjKind::Path, 1)]);
        let doc = PdfDocument::load(bytes).unwrap();
        let info = walk_pages(&doc).into_iter().next().flatten().unwrap();
        let map = map_page(&doc, &info);
        let clip = &map.objects[0].params.clip_paths[0];
        assert!(clip.even_odd);
        assert_eq!(clip.ops[1].1[1], 0.0, "很小的数写成 0");
    }
}
