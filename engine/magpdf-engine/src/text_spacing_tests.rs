//! 文本组件的字距（`extra.tracking`）、首行缩进（`extra.indent`）。和字体有关的测试，机器上没有要用的字体时打印
//! 一句说明就跳过。

use std::sync::Arc;

use magpdf_content::PdfDocument;
use magpdf_content::pdf::object::PdfObject;
use magpdf_text::fontfile::FontFace;
use magpdf_text::fontmatch::FontLibrary;
use pdfium_sys::{Document, Library, ObjectKind, SaveFlags};

use crate::component::{ComponentKind, ComponentSpec, OwnedValue};
use crate::edit::{ObjectId, ObjectSummary, Session};
use crate::number_check::check_numbers;

// ---- 公用的小工具 ----

fn text(content: &str, size: f32) -> ComponentSpec {
    ComponentSpec {
        kind: ComponentKind::Text,
        content: content.to_owned(),
        size,
        ec_level: None,
        color: None,
        border: None,
        date_format: None,
        checkbox: None,
        extra: Default::default(),
    }
}

fn number(mut spec: ComponentSpec, key: &str, value: f32) -> ComponentSpec {
    spec.extra
        .insert(key.to_owned(), OwnedValue::Number(f64::from(value)));
    spec
}

fn string(mut spec: ComponentSpec, key: &str, value: &str) -> ComponentSpec {
    spec.extra
        .insert(key.to_owned(), OwnedValue::Str(value.to_owned()));
    spec
}

fn tracked(spec: ComponentSpec, tracking: i32) -> ComponentSpec {
    number(spec, "tracking", tracking as f32)
}

/// 一页 600×400 的空文档。
fn with_page(f: impl FnOnce(&Library, &mut Session<'_>)) {
    let _guard = crate::pdfium_lock::lock();
    let lib = Library::init().expect("PDFium");
    let mut session = Session::create(&lib).expect("空文档");
    session.add_blank_page(600.0, 400.0).expect("空白页");
    f(&lib, &mut session);
}

fn place(session: &mut Session<'_>, spec: &ComponentSpec, at: (f32, f32)) -> ObjectId {
    session.place_component(0, spec, at).expect("置入").0
}

fn summary(session: &mut Session<'_>, id: ObjectId) -> ObjectSummary {
    session
        .objects(0)
        .unwrap()
        .into_iter()
        .find(|object| object.id == id)
        .expect("对象还在")
}

/// 存盘以后内容组的 `/BBox` 的宽（内容组自己的坐标）。页面上只有一个组件时用。
fn form_width(session: &mut Session<'_>) -> f32 {
    let doc = PdfDocument::load(saved(session)).expect("能解析");
    let boxes: Vec<Vec<f64>> = doc
        .live_entries()
        .into_iter()
        .filter_map(|(number, _, _)| match doc.object(number) {
            Some(PdfObject::Stream(stream))
                if stream.dict.get(b"Subtype").and_then(PdfObject::as_name)
                    == Some(b"Form".as_slice()) =>
            {
                doc.resolve(stream.dict.get(b"BBox"))
            }
            _ => None,
        })
        .map(|bbox| {
            let values = bbox.as_array().expect("BBox 是数组");
            values.iter().filter_map(PdfObject::as_f64).collect()
        })
        .collect();
    assert_eq!(boxes.len(), 1, "只有一个内容组");
    (boxes[0][2] - boxes[0][0]) as f32
}

/// 装着这款字体时的字体面。
fn face(family: &str) -> Option<Arc<FontFace>> {
    let lib = FontLibrary::shared();
    let resolved = lib.resolve(family, false, false).ok()?;
    lib.face(resolved.candidate).ok()
}

/// 装着中文的系统字体的族名；一款都没有时跳过。
fn chinese_family() -> Option<&'static str> {
    let lib = FontLibrary::shared();
    let found = ["黑体", "宋体", "微软雅黑"]
        .into_iter()
        .find(|name| lib.find_family(name).is_some());
    if found.is_none() {
        eprintln!("跳过：这台机器上没有黑体、宋体、微软雅黑");
    }
    found
}

/// 页面上一个个字（PDFium 补出来的空格、换行也在内）按“复制文字”读出来的各行，结尾空格去掉。
fn copied(session: &mut Session<'_>) -> Vec<String> {
    let page = session.page(0).unwrap();
    let chars = page.text().unwrap();
    let all: String = (0..chars.char_count())
        .filter_map(|i| chars.unicode(i).and_then(char::from_u32))
        .collect();
    all.split("\r\n")
        .map(|line| line.trim_end().to_owned())
        .collect()
}

/// 页面上画出来的字（不算补的）：字、基线起点。
fn glyphs(session: &mut Session<'_>) -> Vec<(char, f32, f32)> {
    let page = session.page(0).unwrap();
    let chars = page.text().unwrap();
    (0..chars.char_count())
        .filter(|&i| !chars.is_generated(i))
        .filter_map(|i| {
            let c = chars.unicode(i).and_then(char::from_u32)?;
            let (x, y) = chars.char_origin(i)?;
            Some((c, x as f32, y as f32))
        })
        .collect()
}

/// 页面上第一个内容组里的文字对象个数。
fn text_objects_inside(session: &mut Session<'_>) -> usize {
    let page = session.page(0).unwrap();
    let form = page
        .objects()
        .find(|object| object.kind() == ObjectKind::Form)
        .expect("组件是一个内容组");
    form.form_objects()
        .filter(|object| object.kind() == ObjectKind::Text)
        .count()
}

/// 页面上第一个内容组里第一个文字对象的字体名。
fn inside_font(session: &mut Session<'_>) -> String {
    let page = session.page(0).unwrap();
    let form = page
        .objects()
        .find(|object| object.kind() == ObjectKind::Form)
        .expect("组件是一个内容组");
    let text = form
        .form_objects()
        .find(|object| object.kind() == ObjectKind::Text)
        .expect("里面有文字");
    text.font().map(|font| font.base_name()).expect("有字体")
}

/// 一份文件里画图用的流（页面内容流和内容组的内容流，解压后）。
fn content_streams(bytes: Vec<u8>) -> Vec<String> {
    let doc = PdfDocument::load(bytes).expect("能解析");
    let mut found = Vec::new();
    for (number, _, _) in doc.live_entries() {
        if let Some(PdfObject::Stream(stream)) = doc.object(number) {
            let text = String::from_utf8_lossy(&doc.decode_stream(&stream)).into_owned();
            if text.contains(" Tm ") || text.contains(" Do ") {
                found.push(text);
            }
        }
    }
    found
}

fn saved(session: &mut Session<'_>) -> Vec<u8> {
    session
        .document()
        .save_to_vec(SaveFlags::NO_INCREMENTAL)
        .unwrap()
}

// ---- 字距、缩进是 0 ----

/// 两项都给 0，和不给生成的内容一个字节不差，标记里也不记。
#[test]
fn zero_tracking_and_indent_write_the_same_bytes_as_leaving_them_out() {
    let mut specs = vec![
        text("MSKU1234565\n  second line", 12.0),
        string(text("BOLD Arial", 14.0), "font", "Arial"),
        number(
            text("a boxed line that wraps around", 10.0),
            "boxWidth",
            60.0,
        ),
    ];
    if chinese_family().is_some() {
        specs.push(text("提单号 ABC\nSHIPPER", 12.0));
        specs.push(number(
            text("收货人：上海市浦东新区", 10.0),
            "boxWidth",
            60.0,
        ));
    }
    let make = |zeros: bool| {
        let mut made = Vec::new();
        with_page(|_, session| {
            for (index, spec) in specs.iter().enumerate() {
                let spec = if zeros {
                    number(number(spec.clone(), "tracking", 0.0), "indent", 0.0)
                } else {
                    spec.clone()
                };
                place(session, &spec, (20.0, 390.0 - 60.0 * index as f32));
            }
            made = content_streams(saved(session));
        });
        made
    };
    let without = make(false);
    assert!(!without.is_empty());
    assert!(
        without
            .iter()
            .all(|stream| !stream.contains("tracking") && !stream.contains("indent"))
    );
    assert_eq!(make(true), without);
}

// ---- 字距 ----

/// 每个字后面多空出字距，一行最后一个字后面不空；一行还是一个文字对象。自动字体的 ASCII 行换成进距一样的 Arial。
#[test]
fn tracking_spaces_out_every_character_but_adds_nothing_after_the_last() {
    let Some(arial) = face("Arial") else {
        eprintln!("跳过：这台机器上没有 Arial");
        return;
    };
    let advance = |c: char| f32::from(arial.advance_1000(arial.glyph_for_char(c).unwrap()));
    let content = "MSKU 1234565";
    for tracking in [200, -100] {
        with_page(|_, session| {
            place(
                session,
                &tracked(text(content, 20.0), tracking),
                (20.0, 300.0),
            );
            let found = glyphs(session);
            let read: String = found.iter().map(|g| g.0).collect();
            assert_eq!(read, content, "{tracking}");
            for pair in found.windows(2) {
                let step = pair[1].1 - pair[0].1;
                let expected = (advance(pair[0].0) + tracking as f32) * 0.02;
                assert!(
                    (step - expected).abs() < 0.05,
                    "{tracking} {:?}：{step} 应该是 {expected}",
                    pair[0].0
                );
            }
            assert_eq!(text_objects_inside(session), 1);
            let font = inside_font(session);
            assert!(font.contains("Arial"), "{font}");
            // 内容组的左边是放置的位置，右边到最后一个字的进距为止，后面不再加字距
            assert!((found[0].1 - 20.0).abs() < 0.01, "{found:?}");
            let last = found.last().unwrap();
            let width = last.1 + advance(last.0) * 0.02 - 20.0;
            let form = form_width(session);
            assert!((form - width).abs() < 0.1, "{tracking}：{form} {width}");
        });
    }
}

/// 中文行（黑体一类）一样：字距按字宽加在每个字后面。
#[test]
fn tracked_chinese_text_uses_the_same_fonts_with_wider_glyphs() {
    if chinese_family().is_none() {
        return;
    }
    with_page(|_, session| {
        place(
            session,
            &tracked(text("提单号上海仓库", 20.0), 150),
            (20.0, 300.0),
        );
        let found = glyphs(session);
        assert_eq!(
            found.iter().map(|g| g.0).collect::<String>(),
            "提单号上海仓库"
        );
        for pair in found.windows(2) {
            let step = pair[1].1 - pair[0].1;
            // 汉字一个字一个 em：20 × 1.15 = 23；宋体、黑体的字体单位是 1/256 em，差不到 0.1
            assert!((step - 23.0).abs() < 0.1, "{step}");
        }
    });
}

/// 带字距的编号，复制出来是整的、查找查得到：字距在参数范围（−200 到 500）里任意取都一样。
#[test]
fn tracked_numbers_are_copied_and_searched_as_whole_words() {
    let content = "MSKU1234565\nAWB 999-12345675\nCSQU3054383 000111";
    let mut fonts = vec![None, Some("Arial"), Some("Times New Roman")];
    fonts.extend(chinese_family().map(Some));
    for font in fonts {
        if font.is_some_and(|name| face(name).is_none()) {
            eprintln!("跳过：这台机器上没有 {font:?}");
            continue;
        }
        for tracking in [-200, -100, 50, 139, 200, 500] {
            for boxed in [false, true] {
                let mut spec = tracked(text(content, 12.0), tracking);
                if let Some(name) = font {
                    spec = string(spec, "font", name);
                }
                if boxed {
                    spec = number(spec, "boxWidth", 500.0);
                }
                with_page(|_, session| {
                    place(session, &spec, (20.0, 300.0));
                    let what = format!("{font:?} {tracking} 有框={boxed}");
                    assert_eq!(
                        copied(session),
                        content.split('\n').collect::<Vec<_>>(),
                        "{what}"
                    );
                    let page = session.page(0).unwrap();
                    let chars = page.text().unwrap();
                    for word in ["MSKU1234565", "999-12345675", "CSQU3054383", "000111"] {
                        assert_eq!(chars.find_all(word, true).len(), 1, "{what} {word}");
                    }
                });
            }
        }
    }
}

/// `text.checkNumbers` 不查组件里的字；解散以后，带字距的错号照样认得出。
#[test]
fn check_numbers_finds_wrong_numbers_in_tracked_text_after_dissolving() {
    let content = "CNTR NO: CSQU3054380\nAWB 999-12345670";
    for tracking in [-200, 0, 200, 500] {
        with_page(|_, session| {
            let id = place(
                session,
                &tracked(text(content, 12.0), tracking),
                (20.0, 300.0),
            );
            let check = |session: &mut Session<'_>| -> Vec<String> {
                let page = session.page(0).unwrap();
                check_numbers(&page, &[])
                    .unwrap()
                    .into_iter()
                    .map(|wrong| wrong.text)
                    .collect()
            };
            assert!(check(session).is_empty(), "组件里的不查");
            session.dissolve(&[id]).unwrap();
            assert_eq!(
                check(session),
                ["CSQU3054380", "999-12345670"],
                "字距 {tracking}"
            );
        });
    }
}

/// 有框时按加了字距的宽换行：不加字距放得下的一行，加了放不下就换行；最后一个字后面的字距不算。
#[test]
fn boxed_text_wraps_by_the_tracked_width() {
    if face("Arial").is_none() {
        eprintln!("跳过：这台机器上没有 Arial");
        return;
    }
    // Arial 里 ABCDE 是 3.445 个字号；字号 10、字距 200 是 34.45 + 4 × 2 = 42.45 pt
    let lines = |width: f32, tracking: i32| {
        let mut found = Vec::new();
        with_page(|_, session| {
            let spec = number(tracked(text("ABCDE", 10.0), tracking), "boxWidth", width);
            place(session, &spec, (20.0, 300.0));
            found = copied(session);
        });
        found
    };
    assert_eq!(lines(40.0, 0), ["ABCDE"]);
    assert_eq!(lines(40.0, 200), ["ABCD", "E"]);
    assert_eq!(lines(43.0, 200), ["ABCDE"]);
}

/// 斜体、粗体加字距用对应的 Arial 字体。
#[test]
fn tracked_bold_italic_text_uses_the_matching_arial() {
    if FontLibrary::shared().resolve("Arial", true, true).is_err() {
        eprintln!("跳过：这台机器上没有 Arial 粗斜体");
        return;
    }
    with_page(|_, session| {
        let mut spec = tracked(text("MSKU1234565", 12.0), 100);
        spec.extra.insert("bold".to_owned(), OwnedValue::Bool(true));
        spec.extra
            .insert("italic".to_owned(), OwnedValue::Bool(true));
        place(session, &spec, (20.0, 300.0));
        let font = inside_font(session);
        assert!(font.contains("Bold") && font.contains("Italic"), "{font}");
    });
}

// ---- 首行缩进 ----

/// 第一行的起点。
fn starts(session: &mut Session<'_>) -> Vec<f32> {
    let mut rows: Vec<(f32, f32)> = Vec::new();
    for (_, x, y) in glyphs(session) {
        match rows.iter_mut().find(|row| (row.0 - y).abs() < 0.5) {
            Some(row) => row.1 = row.1.min(x),
            None => rows.push((y, x)),
        }
    }
    rows.sort_by(|a, b| b.0.total_cmp(&a.0));
    rows.into_iter().map(|(_, x)| x).collect()
}

fn assert_close(found: &[f32], expected: &[f32], what: &str) {
    assert!(
        found.len() == expected.len()
            && found
                .iter()
                .zip(expected)
                .all(|(a, b)| (a - b).abs() < 0.05),
        "{what}：{found:?} 应该是 {expected:?}"
    );
}

/// 没有框：每一行就是一段，都右移；居中时缩进照样占宽度；内容组从放置的位置起，包住缩进。
#[test]
fn without_a_box_every_line_is_indented_and_the_indent_counts_in_the_width() {
    with_page(|_, session| {
        // Helvetica 里 A 是 0.667 个字号，10 pt 时 6.67
        let spec = number(text("AAAA\nA", 10.0), "indent", 30.0);
        place(session, &spec, (20.0, 300.0));
        assert_close(&starts(session), &[50.0, 50.0], "靠左");
        let width = form_width(session);
        assert!((width - (30.0 + 4.0 * 6.67)).abs() < 0.05, "{width}");
    });
    with_page(|_, session| {
        let spec = string(
            number(text("AAAA\nA", 10.0), "indent", 30.0),
            "align",
            "center",
        );
        place(session, &spec, (20.0, 300.0));
        assert_close(&starts(session), &[50.0, 50.0 + 1.5 * 6.67], "居中");
    });
    with_page(|_, session| {
        let spec = string(
            number(text("AAAA\nA", 10.0), "indent", 30.0),
            "align",
            "right",
        );
        place(session, &spec, (20.0, 300.0));
        assert_close(&starts(session), &[50.0, 50.0 + 3.0 * 6.67], "靠右");
    });
}

/// 有框：只有每段的第一行缩进；框放不下缩进和一个字时缩进减小；缩进在靠右时不挪字。
#[test]
fn in_a_box_only_the_first_line_of_each_paragraph_is_indented() {
    with_page(|_, session| {
        let content = "AAAA AAAA AAAA\nAAAA";
        let spec = number(
            number(text(content, 10.0), "boxWidth", 60.0),
            "indent",
            20.0,
        );
        place(session, &spec, (20.0, 300.0));
        // 第一段：缩进 20，放得下 “AAAA”（26.68），下一行不缩进放两个词
        assert_close(&starts(session), &[40.0, 20.0, 40.0], "靠左");
        assert_eq!(copied(session), ["AAAA", "AAAA AAAA", "AAAA"]);
    });
    with_page(|_, session| {
        // 框宽 30，缩进 60：缩进按 30 − 6.67 算，第一行放一个字
        let spec = number(number(text("AAAA", 10.0), "boxWidth", 30.0), "indent", 60.0);
        place(session, &spec, (20.0, 300.0));
        assert_close(&starts(session), &[20.0 + 30.0 - 6.67, 20.0], "框很窄");
        assert_eq!(copied(session), ["A", "AAA"]);
    });
    with_page(|_, session| {
        let spec = string(
            number(
                number(text("AAAA\nAA", 10.0), "boxWidth", 100.0),
                "indent",
                20.0,
            ),
            "align",
            "right",
        );
        place(session, &spec, (20.0, 300.0));
        assert_close(
            &starts(session),
            &[120.0 - 4.0 * 6.67, 120.0 - 2.0 * 6.67],
            "靠右",
        );
    });
}

/// 缩小字号时缩进不跟着缩。
#[test]
fn shrinking_the_size_keeps_the_indent() {
    with_page(|_, session| {
        // 一行高：(0.72 + 0.21) × 字号；框高 10 只放得下一行
        let spec = number(
            number(
                number(text("AAAAAAAAAA", 10.0), "boxWidth", 100.0),
                "boxHeight",
                10.0,
            ),
            "indent",
            40.0,
        );
        let spec = string(spec, "overflow", "shrink");
        let id = place(session, &spec, (20.0, 300.0));
        let state = summary(session, id).text_box.expect("有框");
        // 40 + 10 × 0.667 × 9 = 100.03 放不下，8.5 时 96.7
        assert_eq!((state.size, state.overflow), (8.5, false));
        assert_close(&starts(session), &[60.0], "缩小以后");
    });
}

// ---- 存盘、改参数 ----

#[test]
fn tracking_and_indent_survive_saving_and_updating() {
    with_page(|lib, session| {
        let spec = number(tracked(text("MSKU1234565", 12.0), 200), "indent", 36.0);
        let id = place(session, &spec, (20.0, 300.0));
        let placed = session.component(id).expect("读得回来");
        assert_eq!(
            placed.extra.get("tracking"),
            Some(&OwnedValue::Number(200.0))
        );
        assert_eq!(placed.extra.get("indent"), Some(&OwnedValue::Number(36.0)));
        // 同样的参数什么也不做
        let version = session.version();
        session.update_component(id, &spec).unwrap();
        assert_eq!(session.version(), version);
        let bytes = session.save_full().expect("能存").bytes;
        let doc = Document::load_shared(lib, bytes, None).expect("重新打开");
        let mut reopened = Session::from_document(lib, doc);
        let found = reopened.objects(0).unwrap();
        let again = found[0].component.as_ref().expect("还是组件");
        assert_eq!(
            again.extra.get("tracking"),
            Some(&OwnedValue::Number(200.0))
        );
        assert_eq!(again.extra.get("indent"), Some(&OwnedValue::Number(36.0)));
        assert_eq!(copied(&mut reopened), ["MSKU1234565"]);
    });
}
