//! 内容分成几条流的页：改其中一个原有对象，别的对象不许跟着变，存盘重开也不变。

use std::path::Path;
use std::sync::Arc;

use magpdf_content::PdfDocument;
use magpdf_content::pdf::object::PdfObject;
use magpdf_content::pdf::pages::walk_pages;
use pdfium_sys::{Bitmap, Document, Library, Matrix, RenderOptions, Rgba};

use crate::compare::{Thresholds, compare};
use crate::component::{ComponentKind, ComponentSpec};
use crate::edit::{EditError, ObjectId, Paint, Session, ShapeSpec, ZOrder};
use magpdf_ipc::messages::{LineDash, ShapeKind};

mod order;

const RED: [u8; 3] = [255, 0, 0];
const GREEN: [u8; 3] = [0, 255, 0];
const BLUE: [u8; 3] = [0, 0, 255];
const WHITE: [u8; 3] = [255, 255, 255];

/// 一页 200×200，内容是 `streams` 这几条流，资源里有字体 `/F1`、渐变 `/Sh1`。
fn file(streams: &[&str]) -> Vec<u8> {
    let contents: Vec<String> = (0..streams.len())
        .map(|i| format!("{} 0 R", 6 + i))
        .collect();
    let mut objects = vec![
        "<< /Type /Catalog /Pages 2 0 R >>".to_owned(),
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned(),
        format!(
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Font << /F1 4 0 R \
             >> /Shading << /Sh1 5 0 R >> >> /Contents [{}] >>",
            contents.join(" ")
        ),
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>".to_owned(),
        "<< /ShadingType 2 /ColorSpace /DeviceRGB /Coords [0 0 200 0] /Function << /FunctionType 2 \
         /Domain [0 1] /C0 [1 0 0] /C1 [0 0 1] /N 1 >> /Extend [true true] >>"
            .to_owned(),
    ];
    objects.extend(
        streams
            .iter()
            .map(|data| format!("<< /Length {} >>\nstream\n{data}\nendstream", data.len())),
    );
    let mut out = b"%PDF-1.7\n".to_vec();
    let mut offsets = Vec::new();
    for (index, object) in objects.iter().enumerate() {
        offsets.push(out.len());
        out.extend(format!("{} 0 obj\n{object}\nendobj\n", index + 1).into_bytes());
    }
    let xref = out.len();
    let size = objects.len() + 1;
    out.extend(format!("xref\n0 {size}\n0000000000 65535 f \n").into_bytes());
    for offset in offsets {
        out.extend(format!("{offset:010} 00000 n \n").into_bytes());
    }
    out.extend(
        format!("trailer\n<< /Size {size} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n").into_bytes(),
    );
    out
}

fn with_lib(f: impl FnOnce(&Library)) {
    let _guard = crate::pdfium_lock::lock();
    f(&Library::init().unwrap());
}

fn open<'lib>(lib: &'lib Library, bytes: Vec<u8>) -> Session<'lib> {
    Session::from_document(lib, Document::load_bytes(lib, bytes, None).unwrap())
}

fn ids(session: &mut Session<'_>) -> Vec<ObjectId> {
    session.objects(0).unwrap().iter().map(|o| o.id).collect()
}

fn picture(doc: &Document<'_>) -> Bitmap {
    let page = doc.load_page(0).unwrap();
    page.render(RenderOptions::dpi(72.0)).unwrap()
}

/// 现在的画面：内存里的、按内容流重新解析的、完整保存和增量保存重开的，都要一样。
#[track_caller]
fn seen(lib: &Library, session: &Session<'_>) -> Bitmap {
    let live = {
        let page = session.doc.keep_page(0).unwrap();
        page.render(RenderOptions::dpi(72.0)).unwrap()
    };
    let load = |bytes| picture(&Document::load_shared(lib, bytes, None).unwrap());
    let full = session.save_full().unwrap().bytes;
    let appended = session.save_incremental().unwrap().bytes;
    assert_same(&picture(&session.doc), &live, "重新解析");
    assert_same(&load(full), &live, "完整保存");
    assert_same(&load(appended), &live, "增量保存");
    live
}

#[track_caller]
fn assert_same(got: &Bitmap, want: &Bitmap, what: &str) {
    let thresholds = Thresholds::default();
    let result = compare(want, got, &thresholds);
    assert!(result.passes(&thresholds), "{what}：{result:?}");
}

/// 页面坐标 `(x, y)` 处的颜色（RGB）。
fn at(bitmap: &Bitmap, x: u32, y: u32) -> [u8; 3] {
    let [b, g, r, _] = bitmap.pixel(x, bitmap.height() - 1 - y);
    [r, g, b]
}

fn right(by: f32) -> Matrix {
    Matrix {
        e: by,
        ..Matrix::IDENTITY
    }
}

/// 页面各条内容流解码后的字节。
fn contents(bytes: Arc<Vec<u8>>) -> Vec<Vec<u8>> {
    let pdf = PdfDocument::load_shared(bytes).unwrap();
    let info = walk_pages(&pdf).into_iter().next().flatten().unwrap();
    info.contents
        .stream_numbers()
        .into_iter()
        .map(|number| match pdf.object(number) {
            Some(PdfObject::Stream(stream)) => pdf.decode_stream(&stream),
            _ => panic!("{number} 不是流"),
        })
        .collect()
}

fn stamp() -> ComponentSpec {
    ComponentSpec {
        kind: ComponentKind::Text,
        content: "ORIGINAL".to_owned(),
        size: 14.0,
        ec_level: None,
        color: None,
        border: None,
        date_format: None,
        checkbox: None,
        extra: Default::default(),
    }
}

/// 每一种接着用的状态：第一条流里的方块往右挪 20，第二条流里的东西原样留着。
#[test]
fn what_a_later_stream_takes_over_survives_changing_an_earlier_one() {
    let box_a = "10 10 40 40 re f";
    for (what, first, second, spot, color) in [
        (
            "填充色",
            format!("1 0 0 rg {box_a}"),
            "100 100 50 50 re f",
            (125, 125),
            RED,
        ),
        (
            "描边色、线宽",
            format!("0 1 0 RG 20 w {box_a}"),
            "100 125 m 180 125 l S",
            (140, 132),
            GREEN,
        ),
        (
            "拆在两条流里的操作数",
            format!("0 0 1 rg {box_a} 100 100 50"),
            "50 re f",
            (125, 125),
            BLUE,
        ),
        (
            "没关上的 q 里的剪切",
            format!("{box_a} q 100 100 50 50 re W n 1 0 0 rg"),
            "0 60 200 140 re f Q",
            (90, 125),
            WHITE,
        ),
        (
            "坐标变换",
            format!("{box_a} q 1 0 0 1 100 100 cm 0 0 1 rg"),
            "0 0 50 50 re f Q",
            (125, 125),
            BLUE,
        ),
        (
            "文字块、字体",
            format!("{box_a} 1 0 0 rg BT /F1 60 Tf 100 100 Td"),
            "(III) Tj ET",
            (108, 120),
            RED,
        ),
    ] {
        with_lib(|lib| {
            let mut session = open(lib, file(&[&first, second]));
            let all = ids(&mut session);
            let before = seen(lib, &session);
            assert_eq!(at(&before, spot.0, spot.1), color, "{what}：样本本身");
            session.transform(&all[..1], right(20.0)).unwrap();
            let after = seen(lib, &session);
            assert_eq!(
                at(&after, spot.0, spot.1),
                color,
                "{what}：第二条流里的变了"
            );
            assert_eq!(at(&after, 15, 30), WHITE, "{what}：挪走了");
            assert_eq!(ids(&mut session), all, "{what}：编号没变");
            session.undo().unwrap();
            assert_same(&seen(lib, &session), &before, what);
            session.redo().unwrap();
            assert_same(&seen(lib, &session), &after, what);
        });
    }
}

/// 不只是移动：删除、改颜色、调层级都一样。
#[test]
fn deleting_recoloring_and_reordering_leave_the_rest_alone() {
    type Edit = fn(&mut Session<'_>, &[ObjectId]);
    let edits: [(&str, Edit, [u8; 3]); 3] = [
        ("删除", |s, all| drop(s.delete(&all[..1]).unwrap()), WHITE),
        (
            "改颜色",
            |s, all| {
                let blue = Rgba {
                    r: 0,
                    g: 0,
                    b: 255,
                    a: 255,
                };
                s.set_fill(&all[..1], blue).unwrap();
            },
            BLUE,
        ),
        (
            "上移一层",
            |s, all| drop(s.reorder(&all[..1], ZOrder::Forward).unwrap()),
            RED,
        ),
    ];
    for (what, edit, first) in edits {
        with_lib(|lib| {
            let mut session = open(
                lib,
                file(&[
                    "1 0 0 rg 10 10 40 40 re f 0 1 0 rg 5 60 20 20 re f",
                    "100 100 50 50 re f 60 10 20 20 re f",
                ]),
            );
            let all = ids(&mut session);
            let before = seen(lib, &session);
            edit(&mut session, &all);
            let after = seen(lib, &session);
            assert_eq!(at(&after, 125, 125), GREEN, "{what}");
            assert_eq!(at(&after, 70, 20), GREEN, "{what}");
            assert_eq!(at(&after, 30, 30), first, "{what}");
            session.undo().unwrap();
            assert_same(&seen(lib, &session), &before, what);
        });
    }
}

/// 语料库里操作数拆在两条流里的样本：每个对象都原地“挪”一下。
#[test]
fn the_sample_with_split_operands_keeps_every_object() {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../tests/corpus/synthetic/struct-multi-stream-q.pdf");
    let bytes = std::fs::read(path).unwrap();
    with_lib(|lib| {
        for z in 0..4 {
            let mut session = open(lib, bytes.clone());
            let all = ids(&mut session);
            assert_eq!(all.len(), 4);
            let before = seen(lib, &session);
            session.transform(&all[z..=z], right(0.0)).unwrap();
            assert_same(&seen(lib, &session), &before, &format!("第 {z} 个"));
        }
    });
}

/// 只往页面上加东西：原来的几条流一个字节也不动；加上去的再改、再删也不动它们。
#[test]
fn adding_to_the_page_leaves_the_original_streams_untouched() {
    with_lib(|lib| {
        let streams = ["1 0 0 rg 10 10 40 40 re f", "100 100 50 50 re f"];
        let mut session = open(lib, file(&streams));
        let (id, _) = session.place_component(0, &stamp(), (20.0, 180.0)).unwrap();
        session.transform(&[id], right(5.0)).unwrap();
        let untouched = |session: &Session<'_>| {
            let written = contents(session.save_full().unwrap().bytes);
            streams
                .iter()
                .zip(&written)
                .all(|(a, b)| a.as_bytes() == b.trim_ascii())
        };
        assert!(untouched(&session));
        assert!(session.untangled.is_empty());
        // 改了原有对象才重写，加上去的还在
        let all = ids(&mut session);
        let before = seen(lib, &session);
        session.set_fill_rgb(&all[..1], 255, 0, 0).unwrap();
        assert!(!untouched(&session));
        assert_same(&seen(lib, &session), &before, "盖了章再改");
        assert_eq!(ids(&mut session), all);
    });
}

/// 原来的内容末尾留着没关上的 `q`、剪切、变换、透明度：加上去的东西不受它们影响。
#[test]
fn what_the_page_leaves_open_does_not_reach_what_is_added() {
    for (what, tail) in [
        ("剪切", "q 100 100 20 20 re W n"),
        ("没有 q 的剪切", "100 100 20 20 re W n"),
        ("变换", "q 0.5 0 0 0.5 30 30 cm"),
        ("没有 q 的变换", "0.5 0 0 0.5 30 30 cm"),
        ("颜色、线宽", "0 1 0 rg 0 1 0 RG 9 w 2 Tr"),
        ("文字块", "BT /F1 40 Tf 3 Tr 50 50 Td"),
    ] {
        with_lib(|lib| {
            let first = format!("1 0 0 rg 10 10 40 40 re f {tail}");
            for streams in [vec![first.as_str()], vec!["0 0 1 rg", first.as_str()]] {
                let mut session = open(lib, file(&streams));
                session.place_component(0, &stamp(), (20.0, 180.0)).unwrap();
                let now = seen(lib, &session);
                let dark = (20..120)
                    .flat_map(|x| (160..185).map(move |y| (x, y)))
                    .filter(|&(x, y)| at(&now, x, y)[0] < 100)
                    .count();
                assert!(dark > 100, "{what}：字没画出来（{dark}）");
                assert_eq!(at(&now, 30, 30), RED, "{what}");
            }
        });
    }
}

/// 蓝色实心矩形，页面显示坐标（左上角原点）。
fn blue(from: (f32, f32), to: (f32, f32)) -> ShapeSpec {
    ShapeSpec {
        kind: ShapeKind::Rect,
        from,
        to,
        radius: 0.0,
        fill: Some(Paint::Rgb(BLUE)),
        stroke: None,
        line_width: 1.0,
        dash: LineDash::Solid,
        opacity: 1.0,
    }
}

/// 内容里画东西的操作符（`n` 不算）。
fn paints(data: &[u8]) -> bool {
    data.split(u8::is_ascii_whitespace).any(|word| {
        [
            &b"f"[..],
            b"F",
            b"f*",
            b"S",
            b"s",
            b"B",
            b"B*",
            b"b",
            b"b*",
            b"sh",
            b"Do",
        ]
        .contains(&word)
    })
}

/// 原来的内容末尾有没画完的路径（连着剪切也一样）：往上加的图形不和它并在一起画出来；撤销以后存盘，页面和原来一样，
/// 只多一条结束那条路径的流。
#[test]
fn a_dangling_path_is_ended_before_anything_is_added() {
    let red = "1 0 0 rg 10 10 40 40 re f";
    let rect = format!("{red} 0 0 200 200 re");
    let clip = format!("{red} 0 0 50 50 re W");
    let lines = format!("{red} 100 10 m 190 100 l 100 190 l h");
    let clipped = format!("{red} q 100 100 20 20 re W n 0 0 200 200 re");
    for (what, streams) in [
        ("矩形", vec![rect.as_str()]),
        ("连剪切", vec![clip.as_str()]),
        ("折线", vec![lines.as_str()]),
        ("没关上的剪切里", vec![clipped.as_str()]),
        ("单独一条流", vec![red, "0 0 200 200 re"]),
    ] {
        with_lib(|lib| {
            let bytes = file(&streams);
            let original = picture(&Document::load_bytes(lib, bytes.clone(), None).unwrap());
            let mut session = open(lib, bytes);
            session
                .insert_shape(0, &blue((100.0, 40.0), (160.0, 100.0)))
                .unwrap();
            let now = seen(lib, &session);
            assert_eq!(at(&now, 130, 130), BLUE, "{what}");
            assert_eq!(at(&now, 30, 30), RED, "{what}");
            for (x, y) in [(80, 80), (120, 40), (180, 20), (20, 180)] {
                assert_eq!(at(&now, x, y), WHITE, "{what} ({x}, {y})");
            }
            session.undo().unwrap();
            assert_same(&seen(lib, &session), &original, what);
            // 原来的流一个字节没动，后面只有结束路径的一条，什么也不画（剪切没关上的页前后再套 `q`、`Q`）
            let written = contents(session.save_full().unwrap().bytes);
            let kept: Vec<&[u8]> = written
                .iter()
                .map(|data| data.trim_ascii())
                .filter(|data| !matches!(*data, b"q" | b"Q" | b"q 1 0 0 1 0 0 cm"))
                .collect();
            assert_eq!(kept.len(), streams.len() + 1, "{what}：{kept:?}");
            for (stream, data) in streams.iter().zip(&kept) {
                assert_eq!(*data, stream.as_bytes(), "{what}");
            }
            let ending = kept.last().unwrap();
            assert!(!paints(ending), "{what}");
            assert!(
                ending
                    .split(u8::is_ascii_whitespace)
                    .any(|word| word == b"n"),
                "{what}"
            );
        });
    }
}

/// 粘贴走的是另一条路（先 `fence` 再核对），悬着路径的页照样贴得上；抽出来的页里没有找不到的图形状态名字。
#[test]
fn pasting_and_extracting_work_on_a_page_with_a_dangling_path() {
    with_lib(|lib| {
        let mut session = open(lib, file(&["1 0 0 rg 10 10 40 40 re f 0 0 200 200 re"]));
        let all = ids(&mut session);
        let clip = session.copy(&all).unwrap();
        session.paste(0, &clip, Some((130.0, 130.0))).unwrap();
        let now = seen(lib, &session);
        assert_eq!(at(&now, 130, 130), RED);
        assert_eq!(at(&now, 80, 80), WHITE);

        let extracted = Arc::new(session.extract_pages(&[0]).unwrap());
        let pdf = PdfDocument::load_shared(Arc::clone(&extracted)).unwrap();
        let info = walk_pages(&pdf).into_iter().next().flatten().unwrap();
        let states = info
            .resources
            .as_ref()
            .and_then(|resources| pdf.resolve(resources.get(b"ExtGState")))
            .and_then(|states| states.as_dict().cloned())
            .unwrap_or_default();
        let mut used = 0;
        for data in contents(Arc::clone(&extracted)) {
            let words: Vec<&[u8]> = data
                .split(u8::is_ascii_whitespace)
                .filter(|word| !word.is_empty())
                .collect();
            for pair in words.windows(2).filter(|pair| pair[1] == b"gs") {
                used += 1;
                let name = pair[0].strip_prefix(b"/").unwrap();
                assert!(
                    states.get(name).is_some(),
                    "{}",
                    String::from_utf8_lossy(name)
                );
            }
        }
        assert!(used > 0);
    });
}

/// 末尾没有悬着路径的页：试探过后内容流一个字节不多（没有多生成结束路径的那一次）。
#[test]
fn a_page_without_a_dangling_path_gets_nothing_extra() {
    for tail in [
        "",
        "f",
        "S",
        "n",
        "0 0 10 10 re f",
        "100 100 m",
        "100 100 10 10 re W n Q q",
        "f W",
        "BT /F1 12 Tf (x) Tj ET",
    ] {
        with_lib(|lib| {
            let first = format!("q 1 0 0 rg 10 10 40 40 re f {tail} Q");
            let mut session = open(lib, file(&[&first]));
            session.fence(0).unwrap();
            let written = contents(session.save_full().unwrap().bytes);
            assert_eq!(written.len(), 1, "{tail}");
            assert_eq!(written[0].trim_ascii(), first.as_bytes(), "{tail}");
        });
    }
}

/// 有渐变的页：整页重写以后还能调层级（内存里渐变对象的包围盒没有走样）。
#[test]
fn a_page_with_a_shading_can_still_be_reordered() {
    with_lib(|lib| {
        let mut session = open(
            lib,
            file(&[
                "0 1 0 rg 10 10 40 40 re f q 60 60 80 80 re W n /Sh1 sh Q",
                "150 150 30 30 re f",
            ]),
        );
        let all = ids(&mut session);
        session.transform(&all[..1], right(10.0)).unwrap();
        session.reorder(&all[..1], ZOrder::Forward).unwrap();
        let now = seen(lib, &session);
        assert_eq!(at(&now, 165, 165), GREEN);
        assert_ne!(at(&now, 100, 100), WHITE);
    });
}

/// 过不了校验的页照旧不许改原有对象，也不重写。
#[test]
fn a_page_that_only_takes_additions_is_not_rewritten() {
    with_lib(|lib| {
        let mut session = open(
            lib,
            file(&["1 0 0 rg 10 10 40 40 re f", "100 100 50 50 re f"]),
        );
        session.fidelity.insert(0, Some("试验"));
        let all = ids(&mut session);
        assert!(matches!(
            session.transform(&all[..1], right(5.0)),
            Err(EditError::PageNotEditable { .. })
        ));
        let (id, _) = session.place_component(0, &stamp(), (20.0, 180.0)).unwrap();
        session.delete(&[id]).unwrap();
        assert!(session.untangled.is_empty());
    });
}

/// 样本库逐个试：第一页上原地“挪”一个原有对象（所在的内容流要重写），画面不许变。
#[test]
fn touching_any_object_in_the_corpus_changes_nothing() {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/corpus/synthetic");
    let mut names: Vec<_> = std::fs::read_dir(dir)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "pdf"))
        .collect();
    names.sort();
    let mut bad = Vec::new();
    let mut tried = 0;
    with_lib(|lib| {
        for path in names {
            let bytes = std::fs::read(&path).unwrap();
            let Ok(doc) = Document::load_bytes(lib, bytes.clone(), None) else {
                continue;
            };
            drop(doc);
            let mut session = open(lib, bytes.clone());
            let all = ids(&mut session);
            let before = picture(&session.doc);
            for z in [0, all.len() / 2, all.len().saturating_sub(1)] {
                let mut session = open(lib, bytes.clone());
                let all = ids(&mut session);
                let Some(&id) = all.get(z) else { continue };
                if session.transform(&[id], right(0.0)).is_err() {
                    continue;
                }
                tried += 1;
                let thresholds = Thresholds::default();
                let same = compare(&before, &picture(&session.doc), &thresholds);
                if !same.passes(&thresholds) || ids(&mut session) != all {
                    bad.push(format!("{} 第 {z} 个", path.file_name().unwrap().display()));
                }
            }
        }
    });
    assert!(tried > 100, "只试了 {tried} 个");
    assert!(bad.is_empty(), "{bad:#?}");
}
