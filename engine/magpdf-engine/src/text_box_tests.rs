//! 套打字段在引擎层的测试：有框的文本（换行、缩小字号、框的包围盒、空格子）、`comp.update` 的 `at`、字段名和
//! 填写顺序。和字体有关的测试，机器上没有要用的字体时打印一句说明就跳过。

use std::sync::Arc;

use magpdf_content::PdfDocument;
use magpdf_content::pdf::object::PdfObject;
use magpdf_text::fontmatch::{Family, FontLibrary};
use pdfium_sys::{Bitmap, Document, Library, Matrix, Rect, RenderFlags, RenderOptions, SaveFlags};

use crate::batch::{SerialBatch, generate};
use crate::component::{
    BoxMarks, ComponentKind, ComponentSpec, FieldMarks, OwnedValue, PT_PER_MM, Placement,
};
use crate::edit::{BoxState, EditError, HitMode, ObjectId, ObjectSummary, Session};
use crate::overlay::{Base, BaseCut, create};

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

fn kind(kind: ComponentKind) -> ComponentSpec {
    ComponentSpec {
        kind,
        content: kind.default_content(),
        size: kind.default_size(),
        ..text("", 12.0)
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

/// 有框的文本：框宽 `width`、框高 `height`（pt，0 是不限高）。
fn boxed(content: &str, size: f32, width: f32, height: f32) -> ComponentSpec {
    number(
        number(text(content, size), "boxWidth", width),
        "boxHeight",
        height,
    )
}

fn shrink(spec: ComponentSpec, min_size: f32) -> ComponentSpec {
    number(string(spec, "overflow", "shrink"), "minSize", min_size)
}

/// 一页 300×200 的空文档。
fn with_page(f: impl FnOnce(&Library, &mut Session<'_>)) {
    let _guard = crate::pdfium_lock::lock();
    let lib = Library::init().expect("PDFium");
    let mut session = Session::create(&lib).expect("空文档");
    session.add_blank_page(300.0, 200.0).expect("空白页");
    f(&lib, &mut session);
}

fn summary(session: &mut Session<'_>, id: ObjectId) -> ObjectSummary {
    session
        .objects(0)
        .unwrap()
        .into_iter()
        .find(|object| object.id == id)
        .expect("对象还在")
}

fn bounds(session: &mut Session<'_>, id: ObjectId) -> Rect {
    summary(session, id).bounds.expect("有包围盒")
}

fn box_state(session: &mut Session<'_>, id: ObjectId) -> BoxState {
    summary(session, id).text_box.expect("有框")
}

fn assert_rect(actual: Rect, expected: [f32; 4], what: &str) {
    let [left, bottom, right, top] = expected;
    assert!(
        (actual.left - left).abs() < 0.01
            && (actual.bottom - bottom).abs() < 0.01
            && (actual.right - right).abs() < 0.01
            && (actual.top - top).abs() < 0.01,
        "{what}：{actual:?} 应该是 {expected:?}"
    );
}

/// 页面上的字按基线分行（从上到下）：每行第一个字的 x、基线 y 和这一行的字（结尾空格去掉）。
fn lines(session: &mut Session<'_>) -> Vec<(f32, f32, String)> {
    let page = session.page(0).unwrap();
    let chars = page.text().unwrap();
    let mut rows: Vec<(f32, Vec<(f32, char)>)> = Vec::new();
    for index in 0..chars.char_count() {
        if chars.is_generated(index) {
            continue;
        }
        let Some(c) = chars.unicode(index).and_then(char::from_u32) else {
            continue;
        };
        let Some((x, y)) = chars.char_origin(index) else {
            continue;
        };
        let (x, y) = (x as f32, y as f32);
        match rows.iter_mut().find(|(row, _)| (row - y).abs() < 0.5) {
            Some((_, row)) => row.push((x, c)),
            None => rows.push((y, vec![(x, c)])),
        }
    }
    rows.sort_by(|a, b| b.0.total_cmp(&a.0));
    rows.into_iter()
        .map(|(y, mut row)| {
            row.sort_by(|a, b| a.0.total_cmp(&b.0));
            let text: String = row.iter().map(|&(_, c)| c).collect();
            (row[0].0, y, text.trim_end().to_owned())
        })
        .collect()
}

/// 页面上每个字按进距占的左右范围里最靠左和最靠右的。
fn extent(session: &mut Session<'_>) -> (f32, f32) {
    let page = session.page(0).unwrap();
    let chars = page.text().unwrap();
    (0..chars.char_count())
        .filter(|&i| !chars.is_generated(i))
        .filter_map(|i| chars.loose_char_box(i))
        .fold((f32::MAX, f32::MIN), |(left, right), b| {
            (left.min(b.left), right.max(b.right))
        })
}

fn render(session: &mut Session<'_>, scale: f32) -> Bitmap {
    session
        .page(0)
        .unwrap()
        .render(RenderOptions {
            scale,
            ..RenderOptions::default()
        })
        .unwrap()
}

/// 深色像素的个数，和其中落在 `area`（300×200 页上的 PDF 坐标）外面超过 1 px 的个数。
fn ink(bitmap: &Bitmap, scale: f32, area: Rect) -> (usize, usize) {
    let (left, right) = (area.left * scale - 1.0, area.right * scale + 1.0);
    let (top, bottom) = (
        (200.0 - area.top) * scale - 1.0,
        (200.0 - area.bottom) * scale + 1.0,
    );
    let (mut all, mut outside) = (0, 0);
    for y in 0..bitmap.height() {
        for x in 0..bitmap.width() {
            let [b, g, r, _] = bitmap.pixel(x, y);
            if r.min(g).min(b) >= 200 {
                continue;
            }
            all += 1;
            let (cx, cy) = (x as f32 + 0.5, y as f32 + 0.5);
            if cx < left || cx > right || cy < top || cy > bottom {
                outside += 1;
            }
        }
    }
    (all, outside)
}

fn reopen<'lib>(lib: &'lib Library, bytes: Arc<Vec<u8>>) -> Session<'lib> {
    let doc = Document::load_shared(lib, bytes, None).expect("重新打开");
    Session::from_document(lib, doc)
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

/// 自动字体写中文要一款覆盖这些字的黑体一类字体，没有时跳过。
fn has_chinese_auto() -> bool {
    let lib = FontLibrary::shared();
    let found = lib
        .ranked(Family::Hei, 400, false)
        .into_iter()
        .any(|candidate| {
            lib.face(candidate).is_ok_and(|face| {
                magpdf_text::fontfile::coverage(&face, "收货人上海提单号很长")
                    .missing
                    .is_empty()
            })
        });
    if !found {
        eprintln!("跳过：这台机器上没有能写中文的字体");
    }
    found
}

// ---- 换行 ----

#[test]
fn boxed_text_wraps_between_words_and_reports_the_box() {
    with_page(|_, session| {
        let content = "SHIPPER: MAGPDF INTERNATIONAL FREIGHT CO., LTD. SHANGHAI CHINA";
        let (id, _) = session
            .place_component(0, &boxed(content, 10.0, 100.0, 0.0), (20.0, 180.0))
            .unwrap();
        let found = lines(session);
        assert!(found.len() >= 3, "{found:?}");
        // 按词换行：各行用空格接起来就是原文
        let joined: Vec<&str> = found.iter().map(|(_, _, line)| line.as_str()).collect();
        assert_eq!(joined.join(" "), content);
        assert!(
            found.iter().all(|(x, ..)| (x - 20.0).abs() < 0.01),
            "{found:?}"
        );
        let (left, right) = extent(session);
        assert!(left > 19.9 && right <= 120.01, "{left} {right}");
        // 第一行从框顶往下排（大写字母的高约 0.72–0.74 个字号），行距 1.2 个字号
        let ascent = (180.0 - found[0].1) / 10.0;
        assert!((0.72..0.75).contains(&ascent), "{ascent}");
        assert!((found[0].1 - found[1].1 - 12.0).abs() < 0.01, "{found:?}");
        // 包围盒是框：框宽，高是文字排出来的高
        let height = (ascent + (found.len() - 1) as f32 * 1.2 + 0.21) * 10.0;
        assert_rect(
            bounds(session, id),
            [20.0, 180.0 - height, 120.0, 180.0],
            "框",
        );
        assert_eq!(
            box_state(session, id),
            BoxState {
                size: 10.0,
                overflow: false,
                scale: Some(1.0)
            }
        );
    });
}

#[test]
fn boxed_text_aligns_inside_the_box() {
    for (align, fraction) in [("center", 0.5), ("right", 1.0)] {
        with_page(|_, session| {
            let spec = string(boxed("ONE\nTHREE FOUR", 12.0, 150.0, 0.0), "align", align);
            session.place_component(0, &spec, (20.0, 180.0)).unwrap();
            let page = session.page(0).unwrap();
            let chars = page.text().unwrap();
            // 每一行第一个字和最后一个字按进距占的范围
            let mut spans: Vec<(f32, f32, f32)> = Vec::new();
            for index in 0..chars.char_count() {
                if chars.is_generated(index) {
                    continue;
                }
                let (Some(b), Some((_, y))) =
                    (chars.loose_char_box(index), chars.char_origin(index))
                else {
                    continue;
                };
                let y = y as f32;
                match spans.iter_mut().find(|span| (span.0 - y).abs() < 0.5) {
                    Some(span) => (span.1, span.2) = (span.1.min(b.left), span.2.max(b.right)),
                    None => spans.push((y, b.left, b.right)),
                }
            }
            assert_eq!(spans.len(), 2, "{align}");
            for (_, left, right) in spans {
                let slack = 150.0 - (right - left);
                assert!(
                    (left - 20.0 - slack * fraction).abs() < 0.05,
                    "{align}：{left}..{right}"
                );
            }
        });
    }
}

#[test]
fn manual_newlines_and_indents_are_kept_in_a_box() {
    with_page(|_, session| {
        let spec = boxed("ITEMS:\n\n    1. PLASTIC PARTS", 12.0, 250.0, 0.0);
        session.place_component(0, &spec, (20.0, 180.0)).unwrap();
        let found = lines(session);
        // PDFium 取文字时把连着的空格并成一个，缩进看 “1” 的位置
        let text: Vec<&str> = found.iter().map(|(_, _, line)| line.trim_start()).collect();
        assert_eq!(text, ["ITEMS:", "1. PLASTIC PARTS"]);
        // 空行照样占一行
        assert!(
            (found[0].1 - found[1].1 - 2.0 * 14.4).abs() < 0.01,
            "{found:?}"
        );
        let page = session.page(0).unwrap();
        let chars = page.text().unwrap();
        let one = (0..chars.char_count())
            .find(|&i| chars.unicode(i) == Some(u32::from('1')))
            .expect("有 1");
        let (x, _) = chars.char_origin(one).expect("有位置");
        // Helvetica 的空格宽 0.278 个字号
        let indent = x as f32 - 20.0;
        assert!((indent - 4.0 * 0.278 * 12.0).abs() < 0.01, "{indent}");
    });
}

#[test]
fn chinese_text_wraps_between_characters_and_avoids_punctuation_at_line_starts() {
    if !has_chinese_auto() {
        return;
    }
    with_page(|_, session| {
        let content =
            "收货人：上海市浦东新区张江高科技园区博云路二号浦软大厦，三楼收发室（周一至周五）。";
        let (id, _) = session
            .place_component(0, &boxed(content, 10.0, 100.0, 0.0), (20.0, 180.0))
            .unwrap();
        let found = lines(session);
        let joined: String = found.iter().map(|(_, _, line)| line.as_str()).collect();
        assert_eq!(joined, content);
        for (_, _, line) in &found {
            let first = line.chars().next().unwrap();
            let last = line.chars().last().unwrap();
            assert!(line.chars().count() <= 10, "{line}");
            assert!(!"，。；：！？、）】》”’%".contains(first), "{line}");
            assert!(!"（【《“‘".contains(last), "{line}");
        }
        let (_, right) = extent(session);
        assert!(right <= 120.01, "{right}");
        assert_eq!(box_state(session, id).size, 10.0);
    });
}

/// 选了字体时换行、量宽也按这款字体：中英混排，英文按词、中文按字。
#[test]
fn a_chosen_font_wraps_mixed_text_inside_the_box() {
    let Some(family) = chinese_family() else {
        return;
    };
    let latin = FontLibrary::shared().find_family("Arial").map(|_| "Arial");
    for font in std::iter::once(family).chain(latin) {
        with_page(|_, session| {
            let content = "提单号 BILL OF LADING 上海仓库 CONTAINER NUMBER";
            let spec = string(boxed(content, 10.0, 90.0, 0.0), "font", font);
            session.place_component(0, &spec, (20.0, 180.0)).unwrap();
            let found = lines(session);
            assert!(found.len() >= 3, "{font}：{found:?}");
            let squashed: String = found
                .iter()
                .flat_map(|(_, _, line)| line.chars())
                .filter(|c| !c.is_whitespace())
                .collect();
            let expected: String = content.chars().filter(|c| !c.is_whitespace()).collect();
            assert_eq!(squashed, expected, "{font}");
            // 英文单词不拆开
            for word in ["BILL", "LADING", "CONTAINER", "NUMBER"] {
                assert!(
                    found.iter().any(|(_, _, line)| line.contains(word)),
                    "{font}：{word} 被拆开了 {found:?}"
                );
            }
            let (_, right) = extent(session);
            assert!(right <= 110.01, "{font}：{right}");
        });
        // 选了字体的空格子、只有空白的格子照样能放、能改
        with_page(|_, session| {
            let empty = string(boxed("", 10.0, 90.0, 0.0), "font", font);
            let (id, _) = session.place_component(0, &empty, (20.0, 180.0)).unwrap();
            assert_rect(
                bounds(session, id),
                [20.0, 180.0 - 0.93 * 10.0, 110.0, 180.0],
                "空格子",
            );
            let blank = ComponentSpec {
                content: " \n\u{3000}".to_owned(),
                ..empty.clone()
            };
            session.update_component(id, &blank).unwrap();
            assert!(lines(session).is_empty(), "{font}");
            assert!(!box_state(session, id).overflow, "{font}");
        });
    }
}

// ---- 缩小字号 ----

/// “MAGPDF-2026-000123”在 Helvetica 里宽 10.504 个字号；第一行的顶是 G 的 0.737 个字号。
const CODE: &str = "MAGPDF-2026-000123";

#[test]
fn shrinking_picks_the_largest_step_that_fits_and_grows_back_with_shorter_content() {
    with_page(|_, session| {
        // 框宽 60、框高 10：一行放不下两行的高，要缩到一行放得下
        let spec = shrink(boxed(CODE, 20.0, 60.0, 10.0), 4.0);
        let (id, _) = session.place_component(0, &spec, (20.0, 180.0)).unwrap();
        assert_eq!(box_state(session, id).size, 5.5);
        assert!(!box_state(session, id).overflow);
        assert_eq!(lines(session).len(), 1);
        assert_rect(bounds(session, id), [20.0, 170.0, 80.0, 180.0], "框");
        // 框高 20：两行放得下的最大一档
        let taller = shrink(boxed(CODE, 20.0, 60.0, 20.0), 4.0);
        session.update_component(id, &taller).unwrap();
        assert_eq!(box_state(session, id).size, 9.0);
        assert_eq!(lines(session).len(), 2);
        // 内容改短了变回大字号；组件的参数还是给的字号
        let short = ComponentSpec {
            content: "A1".to_owned(),
            ..taller.clone()
        };
        session.update_component(id, &short).unwrap();
        assert_eq!(box_state(session, id).size, 20.0);
        assert_eq!(session.component(id).unwrap().size, 20.0);
    });
}

#[test]
fn text_that_does_not_fit_at_the_minimum_size_is_drawn_at_it_and_marked() {
    with_page(|_, session| {
        for (size, min, used) in [(20.0, 8.0, 8.0), (6.0, 8.0, 6.0)] {
            let spec = shrink(boxed(CODE, size, 60.0, 10.0), min);
            let (id, _) = session.place_component(0, &spec, (20.0, 180.0)).unwrap();
            let state = box_state(session, id);
            assert_eq!((state.size, state.overflow), (used, true), "{size} {min}");
            // 照样画出来（框外的不裁），包围盒还是框
            assert_rect(bounds(session, id), [20.0, 170.0, 80.0, 180.0], "框");
            assert_eq!(
                lines(session)
                    .iter()
                    .map(|(_, _, line)| line.as_str())
                    .collect::<String>(),
                CODE
            );
            session.delete(&[id]).unwrap();
        }
        // 只提醒：字号不变；不处理：不检查
        for (overflow, marked) in [("warn", true), ("none", false)] {
            let spec = string(boxed(CODE, 20.0, 60.0, 10.0), "overflow", overflow);
            let (id, _) = session.place_component(0, &spec, (20.0, 180.0)).unwrap();
            let state = box_state(session, id);
            assert_eq!((state.size, state.overflow), (20.0, marked), "{overflow}");
            session.delete(&[id]).unwrap();
        }
    });
}

#[test]
fn rendered_ink_of_fitting_text_stays_inside_the_box() {
    let mut cases = vec![(
        "Typography jumps (gq) [py] |Wj| quickly over the lazy dog until it has to shrink a little",
        false,
    )];
    if has_chinese_auto() {
        cases.push((
            "收货人：上海市浦东新区张江高科技园区博云路二号浦软大厦三楼收发室（周一至周五收货）",
            true,
        ));
    }
    for (content, chinese) in cases {
        with_page(|_, session| {
            let spec = shrink(boxed(content, 16.0, 120.0, 45.0), 4.0);
            let (id, _) = session.place_component(0, &spec, (20.0, 180.0)).unwrap();
            let state = box_state(session, id);
            assert!(!state.overflow && state.size < 16.0, "{chinese}：{state:?}");
            let area = bounds(session, id);
            for scale in [2.0, 4.0] {
                let (all, outside) = ink(&render(session, scale), scale, area);
                assert!(all > 500, "{chinese}：{all}");
                assert_eq!(outside, 0, "{chinese}，放大 {scale}：框外有墨迹");
            }
        });
    }
}

// ---- 没有框的文本和以前一样 ----

/// 一份文件里画图用的流：页面的内容流和 Form 的内容（解压后）。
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

/// 把数换成 `#`（字形包围盒和这台机器上替 Helvetica 画字的字体有关）。
fn without_numbers(stream: &str) -> String {
    stream
        .split(' ')
        .map(|token| {
            if token.parse::<f64>().is_ok() {
                "#"
            } else {
                token
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

/// 记校验值（《私有数据格式》4.5）以后有两处和基准不一样，比之前两边都去掉：组件标记里多了 `hash`；记完要再生成
/// 一次内容流，PDFium 每生成一次给内容组换一个资源名。别的一个字节都要一样。
fn without_hash_and_form_names(stream: &str) -> String {
    let mut text = stream.to_owned();
    if let Some(at) = text.find("/hash(") {
        // `/hash(`、32 位十六进制、`)`
        let value = &text[at + 6..at + 38];
        assert!(value.bytes().all(|b| b.is_ascii_hexdigit()), "{value}");
        assert_eq!(&text[at + 38..at + 39], ")");
        text.replace_range(at..at + 39, "");
    }
    text.split(' ')
        .map(|token| {
            if token.starts_with("/FXX") {
                "/FXX"
            } else {
                token
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

/// 加框的几个参数之前，同样三个组件生成的内容流（量基准的机器上的 arial.ttf 是 1047208 字节）。
const BEFORE_BOXES: [&str; 6] = [
    "q\n0 0 0 RG 0 0 0 rg 1 w 0 J 0 j\n/FXE1 gs q 0 0 0 rg 0 G BT 1 0 0 1 0 .132 Tm /FXF1 12 Tf 0 Tr [<48656C6C6F20576F726C64>] TJ ET Q\nQ\n",
    "q\n0 0 0 RG 0 0 0 rg 1 w 0 J 0 j\n/FXE1 gs /MagComponent <</content(Hello World)/extra.align(left)/extra.bold(false)/extra.font()/extra.italic(false)/extra.lineHeight(1.2)/formHeight(8.772)/size(12)/type(text)>> BDC\nq 1 0 0 1 20 171.228 cm /FXX4 Do Q\nEMC\nQ\n",
    "q\n0 0 0 RG 0 0 0 rg 1 w 0 J 0 j\n/FXE1 gs q 0 0 0 rg 0 G BT 1 0 0 1 24.724998 45.11 Tm /FXF1 10 Tf 0 Tr [<534849505045523A>] TJ ET Q\nq 0 0 0 rg 0 G BT 1 0 0 1 0 30.11 Tm /FXF1 10 Tf 0 Tr [<20204D414750444620434F2E2C204C54442E>] TJ ET Q\nq 0 0 0 rg 0 G BT 1 0 0 1 21.95 .11000061 Tm /FXF1 10 Tf 0 Tr [<5348414E47484149>] TJ ET Q\nQ\n",
    "q\n0 0 0 RG 0 0 0 rg 1 w 0 J 0 j\n/FXE1 gs /MagComponent <</content(SHIPPER:\\n  MAGPDF CO., LTD.\\n\\nSHANGHAI)/extra.align(center)/extra.bold(false)/extra.font()/extra.italic(false)/extra.lineHeight(1.5)/formHeight(52.39)/size(10)/type(text)>> BDC\nq 1 0 0 1 20 97.61 cm /FXX5 Do Q\nEMC\nQ\n",
    "q\n0 0 0 RG 0 0 0 rg 1 w 0 J 0 j\n/FXE1 gs q .7764706 .15686275 .15686275 rg 0 G BT 1 0 0 1 0 2.926 Tm /FXF1 14 Tf 0 Tr [<426F6C64206A67>] TJ ET Q\nQ\n",
    "q\n0 0 0 RG 0 0 0 rg 1 w 0 J 0 j\n/FXE1 gs /MagComponent <</color(#C62828)/content(Bold jg)/extra.align(left)/extra.bold(true)/extra.font()/extra.italic(true)/extra.lineHeight(1.2)/formHeight(13.0060005)/size(14)/type(text)>> BDC\nq 1 0 0 1 20 66.994 cm /FXX6 Do Q\nEMC\nQ\n",
];

#[test]
fn text_without_a_box_writes_the_same_content_as_before_boxes_existed() {
    let _guard = crate::pdfium_lock::lock();
    let lib = Library::init().expect("PDFium");
    let mut session = Session::create(&lib).unwrap();
    session.add_blank_page(200.0, 200.0).unwrap();
    session
        .place_component(0, &text("Hello World", 12.0), (20.0, 180.0))
        .unwrap();
    // 框宽 0 时框的其他参数给了也不起作用
    let multi = string(
        number(
            string(
                number(
                    text("SHIPPER:\n  MAGPDF CO., LTD.\n\nSHANGHAI", 10.0),
                    "lineHeight",
                    1.5,
                ),
                "align",
                "center",
            ),
            "boxHeight",
            30.0,
        ),
        "overflow",
        "shrink",
    );
    session.place_component(0, &multi, (20.0, 150.0)).unwrap();
    let mut styled = text("Bold jg", 14.0);
    styled
        .extra
        .insert("bold".to_owned(), OwnedValue::Bool(true));
    styled
        .extra
        .insert("italic".to_owned(), OwnedValue::Bool(true));
    styled.color = Some("#C62828".to_owned());
    session.place_component(0, &styled, (20.0, 80.0)).unwrap();
    let bytes = session
        .document()
        .save_to_vec(SaveFlags::NO_INCREMENTAL)
        .unwrap();
    let made = content_streams(bytes);
    // 三个组件都记了校验值
    let stamped: usize = made.iter().map(|s| s.matches("/hash(").count()).sum();
    assert_eq!(stamped, 3);
    let comparable = |list: &[String]| -> Vec<String> {
        list.iter()
            .map(|s| without_hash_and_form_names(s))
            .collect()
    };
    let made = comparable(&made);
    let before = comparable(&BEFORE_BOXES.map(str::to_owned));
    let same_fonts = std::fs::metadata(r"C:\Windows\Fonts\arial.ttf")
        .is_ok_and(|metadata| metadata.len() == 1_047_208);
    if same_fonts {
        assert_eq!(made, before);
    } else {
        let numbers_hidden =
            |list: &[String]| -> Vec<String> { list.iter().map(|s| without_numbers(s)).collect() };
        assert_eq!(numbers_hidden(&made), numbers_hidden(&before));
    }
}

// ---- 空格子 ----

#[test]
fn an_empty_boxed_text_is_a_clickable_field_that_survives_saving() {
    with_page(|lib, session| {
        let empty = boxed("", 12.0, 80.0, 20.0);
        let (id, _) = session.place_component(0, &empty, (20.0, 180.0)).unwrap();
        let area = [20.0, 160.0, 100.0, 180.0];
        assert_rect(bounds(session, id), area, "置入");
        // 不限高时至少一行高
        let one_line = boxed("", 12.0, 80.0, 0.0);
        let (low, _) = session
            .place_component(0, &one_line, (20.0, 100.0))
            .unwrap();
        assert_rect(
            bounds(session, low),
            [20.0, 100.0 - 0.93 * 12.0, 100.0, 100.0],
            "不限高",
        );
        let hit = session.hit_test(0, 60.0, 170.0, HitMode::Top).unwrap();
        assert_eq!(hit.iter().map(|o| o.id).collect::<Vec<_>>(), [id]);
        assert_eq!(
            box_state(session, id),
            BoxState {
                size: 12.0,
                overflow: false,
                scale: Some(1.0)
            }
        );
        assert!(lines(session).is_empty());
        let (dark, _) = ink(&render(session, 2.0), 2.0, Rect::default());
        assert_eq!(dark, 0, "什么都不画");

        // 空格子照样能移动、删除、撤销
        session
            .transform(&[id], Matrix::translation(10.0, -5.0))
            .unwrap();
        assert_rect(bounds(session, id), [30.0, 155.0, 110.0, 175.0], "移动");
        session.undo().unwrap();
        session.delete(&[id]).unwrap();
        session.undo().unwrap();
        assert_rect(bounds(session, id), area, "撤销删除");

        let check = |mut reopened: Session<'_>, what: &str| {
            let objects = reopened.objects(0).unwrap();
            assert_eq!(objects.len(), 2, "{what}");
            assert_rect(objects[0].bounds.unwrap(), area, what);
            assert_eq!(objects[0].component.as_ref().unwrap().content, "", "{what}");
            assert!(objects[0].text_box.is_some(), "{what}");
            let hit = reopened.hit_test(0, 60.0, 170.0, HitMode::Top).unwrap();
            assert_eq!(hit.len(), 1, "{what}");
            assert!(lines(&mut reopened).is_empty(), "{what}");

            // 重开之后照样能往空格子里填字、起名字（原有对象要过保真校验）
            let ids: Vec<ObjectId> = objects.iter().map(|object| object.id).collect();
            reopened
                .update_component(ids[0], &boxed("MAGPDF", 12.0, 80.0, 20.0))
                .unwrap_or_else(|error| panic!("{what}：{error}"));
            reopened.set_field(ids[1], "收货人").unwrap();
            let mut again = reopen(lib, reopened.save_full().unwrap().bytes);
            let objects = again.objects(0).unwrap();
            assert_eq!(objects.len(), 2, "{what}");
            assert_eq!(
                objects[0].component.as_ref().unwrap().content,
                "MAGPDF",
                "{what}"
            );
            assert_eq!(objects[1].field, named("收货人"), "{what}");
            let found = lines(&mut again);
            assert_eq!(found.len(), 1, "{what}：{found:?}");
            assert_eq!(found[0].2, "MAGPDF", "{what}");
        };
        check(reopen(lib, session.save_full().unwrap().bytes), "完整保存");

        // 增量保存：打开一份空白文件，放一个空格子，追加保存
        let mut blank = Session::create(lib).unwrap();
        blank.add_blank_page(300.0, 200.0).unwrap();
        let mut again = reopen(lib, blank.save_full().unwrap().bytes);
        again.place_component(0, &empty, (20.0, 180.0)).unwrap();
        again.place_component(0, &one_line, (20.0, 100.0)).unwrap();
        let saved = again.save_incremental().unwrap();
        assert!(saved.appended.is_some(), "走的是增量保存");
        check(reopen(lib, saved.bytes), "增量保存");
    });
}

// ---- 锚点 ----

/// 框的左上角现在在页面上哪一点。
fn box_anchor(session: &mut Session<'_>, id: ObjectId) -> (f32, f32) {
    let z = summary(session, id).z;
    let page = session.page(0).unwrap();
    let object = page.object(z).unwrap();
    let marks = BoxMarks::read(&object).expect("有框");
    object.matrix().unwrap().apply(marks.left, marks.top)
}

fn assert_point(actual: (f32, f32), expected: (f32, f32), what: &str) {
    assert!(
        (actual.0 - expected.0).abs() < 0.01 && (actual.1 - expected.1).abs() < 0.01,
        "{what}：{actual:?} 应该是 {expected:?}"
    );
}

#[test]
fn the_box_corner_stays_put_on_rotated_pages_and_after_free_transforms() {
    with_page(|_, session| {
        session.rotate_pages(&[0], 1).unwrap();
        let spec = shrink(boxed("italic jg overhang", 12.0, 80.0, 40.0), 4.0);
        let (id, _) = session.place_component(0, &spec, (150.0, 100.0)).unwrap();
        assert_point(box_anchor(session, id), (150.0, 100.0), "置入");
        // 在转过的页上摆正了：显示方向上没转过
        assert_eq!(box_state(session, id).scale, Some(1.0));
        let italic = ComponentSpec {
            content: "something a lot longer than before, so it wraps".to_owned(),
            ..spec.clone()
        };
        let mut italic = string(italic, "align", "right");
        italic
            .extra
            .insert("italic".to_owned(), OwnedValue::Bool(true));
        session.update_component(id, &italic).unwrap();
        assert_point(box_anchor(session, id), (150.0, 100.0), "改参数");

        // 等比放大 1.5 倍（绕原点）：scale 跟着变
        session.transform(&[id], Matrix::scale(1.5, 1.5)).unwrap();
        assert_eq!(box_state(session, id).scale, Some(1.5));
        let anchor = box_anchor(session, id);
        session.update_component(id, &spec).unwrap();
        assert_point(box_anchor(session, id), anchor, "缩放过改参数");
        assert_eq!(box_state(session, id).scale, Some(1.5));

        // 再转 30°：不给 scale，改参数框的左上角还是不动
        let (sin, cos) = 30_f32.to_radians().sin_cos();
        session
            .transform(
                &[id],
                Matrix {
                    a: cos,
                    b: sin,
                    c: -sin,
                    d: cos,
                    e: 200.0,
                    f: -50.0,
                },
            )
            .unwrap();
        assert_eq!(box_state(session, id).scale, None);
        let anchor = box_anchor(session, id);
        let wider = number(spec.clone(), "boxWidth", 140.0);
        session.update_component(id, &wider).unwrap();
        assert_point(box_anchor(session, id), anchor, "转过改参数");
        // 包围盒是框四个角的外接矩形，左上角在里面
        let area = bounds(session, id);
        assert!(area.contains(anchor.0, anchor.1), "{area:?} {anchor:?}");

        // 两个方向缩放不一样、镜像：不给 scale
        for matrix in [Matrix::scale(2.0, 1.0), Matrix::scale(-1.0, 1.0)] {
            let (other, _) = session.place_component(0, &spec, (100.0, 100.0)).unwrap();
            session.transform(&[other], matrix).unwrap();
            assert_eq!(box_state(session, other).scale, None, "{matrix:?}");
        }
    });
}

/// 加框、去框都保留左上角。
#[test]
fn adding_and_removing_the_box_keeps_the_corner() {
    with_page(|_, session| {
        let plain = string(text("SHIPPER\nMAGPDF", 12.0), "align", "center");
        let (id, _) = session.place_component(0, &plain, (20.0, 180.0)).unwrap();
        let before = bounds(session, id);
        let spec = number(plain.clone(), "boxWidth", 100.0);
        session.update_component(id, &spec).unwrap();
        assert_point(box_anchor(session, id), (20.0, 180.0), "加框");
        assert!((bounds(session, id).width() - 100.0).abs() < 0.01);
        session.update_component(id, &plain).unwrap();
        let after = bounds(session, id);
        assert_rect(
            after,
            [before.left, before.bottom, before.right, before.top],
            "去框",
        );
        assert!(summary(session, id).text_box.is_none());
    });
}

#[test]
fn update_with_a_new_anchor_moves_and_resizes_in_one_step() {
    with_page(|_, session| {
        let spec = boxed("WIDE BOX TEXT THAT WRAPS", 12.0, 80.0, 0.0);
        let (id, _) = session.place_component(0, &spec, (20.0, 180.0)).unwrap();
        let start = bounds(session, id);
        let version = session.version();
        let history = session.history().entries.len();

        // 参数、位置都和现在一样：什么也不做
        for at in [None, Some((20.0, 180.0))] {
            let change = session.update_component_at(id, &spec, at).unwrap();
            assert!(
                change.pages.is_empty() && change.version == version,
                "{at:?}"
            );
        }
        assert_eq!(session.history().entries.len(), history);

        // 只挪
        session
            .update_component_at(id, &spec, Some((50.0, 150.0)))
            .unwrap();
        assert_eq!(session.version(), version + 1);
        let moved = bounds(session, id);
        assert_rect(
            moved,
            [50.0, 150.0 - start.height(), 130.0, 150.0],
            "挪过去",
        );
        assert_eq!(
            session.history().entries.last().unwrap().label,
            "改文本参数"
        );

        // 拖框的左边：同时改框宽和锚点
        let wider = number(spec.clone(), "boxWidth", 120.0);
        session
            .update_component_at(id, &wider, Some((10.0, 150.0)))
            .unwrap();
        let resized = bounds(session, id);
        assert!(
            (resized.left - 10.0).abs() < 0.01
                && (resized.top - 150.0).abs() < 0.01
                && (resized.width() - 120.0).abs() < 0.01,
            "{resized:?}"
        );
        session.undo().unwrap();
        assert_rect(
            bounds(session, id),
            [50.0, moved.bottom, 130.0, 150.0],
            "撤销",
        );
        session.undo().unwrap();
        assert_rect(
            bounds(session, id),
            [start.left, start.bottom, start.right, start.top],
            "撤销两步",
        );
        session.redo().unwrap();
        assert_rect(
            bounds(session, id),
            [50.0, moved.bottom, 130.0, 150.0],
            "重做",
        );

        assert!(matches!(
            session.update_component_at(id, &spec, Some((f32::NAN, 0.0))),
            Err(EditError::Argument(_))
        ));
    });
}

/// 没有框的文本、日期、条码这些挪锚点：放到新锚点上，和直接在那里置入一样。转过方向的页也一样。
#[test]
fn other_components_move_to_the_new_anchor_too() {
    for quarters in [0, 1] {
        with_page(|_, session| {
            if quarters != 0 {
                session.rotate_pages(&[0], quarters).unwrap();
            }
            for spec in [
                boxed("Hello World", 12.0, 40.0, 0.0),
                text("Hello\nWorld", 12.0),
                kind(ComponentKind::Date),
                kind(ComponentKind::Code128),
                kind(ComponentKind::Qr),
                kind(ComponentKind::Checkbox),
            ] {
                let what = format!("{:?}，转 {quarters}", spec.kind);
                let (there, _) = session.place_component(0, &spec, (150.0, 120.0)).unwrap();
                let expected = bounds(session, there);
                let (id, _) = session.place_component(0, &spec, (20.0, 180.0)).unwrap();
                session
                    .update_component_at(id, &spec, Some((150.0, 120.0)))
                    .unwrap();
                let moved = bounds(session, id);
                assert_rect(
                    moved,
                    [expected.left, expected.bottom, expected.right, expected.top],
                    &what,
                );
                let z = summary(session, id).z;
                let page = session.page(0).unwrap();
                let object = page.object(z).unwrap();
                let anchor = Placement::of(&page, &object, &spec).unwrap().anchor();
                assert_point(anchor, (150.0, 120.0), &what);
            }
        });
    }
}

// ---- 套打底图上 ----

/// 底图上的有框文本：打印只出这些字，屏幕上底图看得见。
#[test]
fn on_a_backdrop_only_the_boxed_text_prints() {
    let _guard = crate::pdfium_lock::lock();
    let lib = Library::init().expect("PDFium");
    let form = "1 0 0 rg 20 200 60 60 re f 0 0 1 rg 120 20 60 60 re f";
    let source = minimal_pdf(&[
        "<< /Type /Catalog /Pages 2 0 R >>".to_owned(),
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned(),
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 300] /Contents 4 0 R >>".to_owned(),
        format!("<< /Length {} >>\nstream\n{form}\nendstream", form.len()),
    ]);
    let base = Base::open(&lib, source).expect("打开底图");
    let cut = BaseCut {
        page: 0,
        crop: [0.0, 0.0, 200.0, 300.0],
        scale: 1.0,
    };
    let made = create(&lib, &base, &cut).expect("新建");
    // 先存一个空格子，重开之后再填
    let mut template = reopen(&lib, Arc::new(made));
    template
        .place_component(0, &boxed("", 12.0, 100.0, 30.0), (20.0, 100.0))
        .unwrap();
    let mut session = reopen(&lib, template.save_full().unwrap().bytes);
    let empty = session.objects(0).unwrap()[1].id;
    session
        .update_component(empty, &boxed("", 12.0, 120.0, 30.0))
        .expect("底图页上能改空格子");
    session.delete(&[empty]).unwrap();
    let spec = shrink(boxed("CONSIGNEE: MAGPDF CO., LTD.", 12.0, 100.0, 30.0), 4.0);
    let (id, _) = session.place_component(0, &spec, (20.0, 150.0)).unwrap();
    session.set_field(id, "收货人").unwrap();
    // 底图起不了名字、排不进顺序
    let backdrop = session.objects(0).unwrap()[0].id;
    assert!(matches!(
        session.set_field(backdrop, "底图"),
        Err(EditError::Locked)
    ));
    assert!(matches!(
        session.set_tab_order(0, &[id, backdrop]),
        Err(EditError::Locked)
    ));
    let saved = session.save_full().unwrap();
    let reopened = reopen(&lib, saved.bytes);
    let page = reopened.document().page(0).unwrap();
    let render = |flags| {
        page.render(RenderOptions {
            scale: 2.0,
            flags,
            ..RenderOptions::default()
        })
        .unwrap()
    };
    let colored = |bitmap: &Bitmap| {
        (0..bitmap.height())
            .flat_map(|y| (0..bitmap.width()).map(move |x| (x, y)))
            .filter(|&(x, y)| {
                let [b, g, r, _] = bitmap.pixel(x, y);
                r.max(g).max(b) - r.min(g).min(b) > 96
            })
            .count()
    };
    let printed = render(RenderFlags::PRINTING.union(RenderFlags::ANNOT));
    assert_eq!(colored(&printed), 0, "底图打不出来");
    let area = Rect {
        left: 20.0,
        bottom: 120.0,
        right: 120.0,
        top: 150.0,
    };
    // `ink` 按 200 pt 高的页换算坐标，这一页高 300 pt
    let shifted = Rect {
        bottom: area.bottom - 100.0,
        top: area.top - 100.0,
        ..area
    };
    let (all, outside) = ink(&printed, 2.0, shifted);
    assert!(all > 200, "{all}");
    assert_eq!(outside, 0, "打出来的只有框里的字");
    assert!(
        colored(&render(RenderFlags::ANNOT)) > 1000,
        "屏幕上看得见底图"
    );
}

// ---- 字段名和填写顺序 ----

fn field(session: &mut Session<'_>, id: ObjectId) -> Option<FieldMarks> {
    summary(session, id).field
}

fn named(name: &str) -> Option<FieldMarks> {
    Some(FieldMarks {
        name: Some(name.to_owned()),
        tab: None,
    })
}

fn tab_of(session: &mut Session<'_>, id: ObjectId) -> Option<u32> {
    field(session, id).and_then(|field| field.tab)
}

fn last_label(session: &Session<'_>) -> String {
    session.history().entries.last().unwrap().label.clone()
}

#[test]
fn field_names_are_set_cleared_undone_and_checked() {
    with_page(|_, session| {
        let (id, _) = session
            .place_component(0, &boxed("", 12.0, 80.0, 0.0), (20.0, 180.0))
            .unwrap();
        assert_eq!(field(session, id), None);
        let version = session.version();
        let change = session.set_field(id, "  收货人 (CONSIGNEE)\\ ").unwrap();
        assert_eq!(change.version, version + 1);
        assert_eq!(change.pages[0].modified, [id]);
        assert_eq!(field(session, id), named("收货人 (CONSIGNEE)\\"));
        assert_eq!(last_label(session), "改字段名称");
        // 一样的名字不记
        let history = session.history().entries.len();
        let change = session.set_field(id, "收货人 (CONSIGNEE)\\").unwrap();
        assert!(change.pages.is_empty());
        assert_eq!(session.history().entries.len(), history);

        session.undo().unwrap();
        assert_eq!(field(session, id), None);
        session.redo().unwrap();
        assert_eq!(field(session, id), named("收货人 (CONSIGNEE)\\"));
        // 空的是去掉名字
        session.set_field(id, "   ").unwrap();
        assert_eq!(field(session, id), None);
        session.undo().unwrap();
        assert!(field(session, id).is_some());

        for bad in ["换\n行", "x\u{7}", &"长".repeat(41)] {
            assert!(
                matches!(session.set_field(id, bad), Err(EditError::Argument(_))),
                "{bad:?}"
            );
        }
        session.set_field(id, &"长".repeat(40)).unwrap();

        // 序号和文字章不是字段
        for spec in [kind(ComponentKind::Serial), kind(ComponentKind::TextStamp)] {
            let (other, _) = session.place_component(0, &spec, (150.0, 100.0)).unwrap();
            assert!(
                matches!(session.set_field(other, "x"), Err(EditError::Argument(_))),
                "{:?}",
                spec.kind
            );
        }
        assert!(matches!(
            session.set_field(ObjectId(999), "x"),
            Err(EditError::NoObject(_))
        ));
    });
}

#[test]
fn tab_order_numbers_the_listed_fields_of_one_page() {
    with_page(|_, session| {
        let ids: Vec<ObjectId> = [
            boxed("", 12.0, 80.0, 0.0),
            kind(ComponentKind::Date),
            kind(ComponentKind::Checkbox),
        ]
        .into_iter()
        .zip([(20.0, 180.0), (20.0, 120.0), (20.0, 60.0)])
        .map(|(spec, at)| session.place_component(0, &spec, at).unwrap().0)
        .collect();
        let [a, b, c] = ids[..] else { unreachable!() };
        let (serial, _) = session
            .place_component(0, &kind(ComponentKind::Serial), (200.0, 180.0))
            .unwrap();
        let tabs = |session: &mut Session<'_>| [a, b, c].map(|id| tab_of(session, id));

        let version = session.version();
        let change = session.set_tab_order(0, &[c, a]).unwrap();
        assert_eq!(change.version, version + 1);
        let mut modified = change.pages[0].modified.clone();
        modified.sort();
        assert_eq!(modified, [a, c]);
        assert_eq!(tabs(session), [Some(2), None, Some(1)]);
        assert_eq!(last_label(session), "设置填写顺序");
        // 一样的顺序不记
        assert!(session.set_tab_order(0, &[c, a]).unwrap().pages.is_empty());
        assert_eq!(session.version(), version + 1);
        session.undo().unwrap();
        assert_eq!(tabs(session), [None, None, None]);
        session.redo().unwrap();
        assert_eq!(tabs(session), [Some(2), None, Some(1)]);
        // 没列出来的字段去掉编号
        session.set_field(c, "勾选").unwrap();
        session.set_tab_order(0, &[a]).unwrap();
        assert_eq!(tabs(session), [Some(1), None, None]);
        assert_eq!(field(session, c), named("勾选"));

        let other_page = {
            session.add_blank_page(100.0, 100.0).unwrap();
            let (id, _) = session
                .place_component(1, &kind(ComponentKind::Date), (10.0, 90.0))
                .unwrap();
            id
        };
        let version = session.version();
        for bad in [vec![], vec![a, a], vec![serial], vec![a, other_page]] {
            assert!(
                matches!(session.set_tab_order(0, &bad), Err(EditError::Argument(_))),
                "{bad:?}"
            );
        }
        assert!(matches!(
            session.set_tab_order(0, &[ObjectId(999)]),
            Err(EditError::NoObject(_))
        ));
        let many: Vec<ObjectId> = (1..=501).map(ObjectId).collect();
        assert!(matches!(
            session.set_tab_order(0, &many),
            Err(EditError::Argument(_))
        ));
        assert_eq!(session.version(), version, "出错时文档不变");
        assert_eq!(tabs(session), [Some(1), None, None]);
    });
}

/// 名字和编号跟着组件走：改参数、撤销重做、移动、序号变了跟着重新生成、存盘重开。
#[test]
fn field_marks_follow_the_component() {
    with_page(|lib, session| {
        let (id, _) = session
            .place_component(0, &boxed("NO.{n}", 12.0, 80.0, 0.0), (20.0, 180.0))
            .unwrap();
        session.set_field(id, "箱号").unwrap();
        session.set_tab_order(0, &[id]).unwrap();
        let expected = Some(FieldMarks {
            name: Some("箱号".to_owned()),
            tab: Some(1),
        });
        session
            .update_component(id, &boxed("NO.{n} 改过", 12.0, 100.0, 30.0))
            .unwrap();
        assert_eq!(field(session, id), expected, "改参数");
        session.undo().unwrap();
        assert_eq!(field(session, id), expected, "撤销改参数");
        session.redo().unwrap();
        session
            .transform(&[id], Matrix::translation(10.0, -5.0))
            .unwrap();
        assert_eq!(field(session, id), expected, "移动");
        session
            .place_component(0, &kind(ComponentKind::Serial), (200.0, 180.0))
            .unwrap();
        assert_eq!(field(session, id), expected, "序号变了重新生成");
        let mut reopened = reopen(lib, session.save_full().unwrap().bytes);
        let objects = reopened.objects(0).unwrap();
        assert_eq!(objects[0].field, expected, "存盘重开");
        // 存盘重开之后照样能改
        let id = objects[0].id;
        reopened.set_field(id, "新名字").unwrap();
        reopened.set_tab_order(0, &[id]).unwrap();
        let mut again = reopen(lib, reopened.save_full().unwrap().bytes);
        assert_eq!(
            again.objects(0).unwrap()[0].field,
            Some(FieldMarks {
                name: Some("新名字".to_owned()),
                tab: Some(1),
            })
        );
    });
}

/// 只能叠加内容的页上：原来就有的组件改不了名字和顺序，本次新加的可以。
#[test]
fn original_fields_on_an_overlay_only_page_keep_their_marks() {
    let _guard = crate::pdfium_lock::lock();
    let lib = Library::init().expect("PDFium");
    // 两页共用一条内容流：保真校验不过；流里是一个旧的文本组件
    let content = "/MagComponent << /type (text) /content (Hello) /size (12) >> BDC \
                   BT 0 0 0 rg /F1 12 Tf 1 0 0 1 20 78 Tm (Hello) Tj ET EMC";
    let page = "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] \
                /Resources << /Font << /F1 6 0 R >> >> /Contents 5 0 R >>";
    let pdf = minimal_pdf(&[
        "<< /Type /Catalog /Pages 2 0 R >>".to_owned(),
        "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>".to_owned(),
        page.to_owned(),
        page.to_owned(),
        format!(
            "<< /Length {} >>\nstream\n{content}\nendstream",
            content.len()
        ),
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_owned(),
    ]);
    let doc = Document::load_bytes(&lib, pdf, None).unwrap();
    let mut session = Session::from_document(&lib, doc);
    let old = session.objects(0).unwrap()[0].id;
    for refused in [
        session.set_field(old, "x"),
        session.set_tab_order(0, &[old]),
    ] {
        assert!(matches!(
            refused,
            Err(EditError::PageNotEditable { page: 0, .. })
        ));
    }
    let (new, _) = session
        .place_component(0, &kind(ComponentKind::Date), (20.0, 50.0))
        .unwrap();
    session.set_field(new, "日期").unwrap();
    session.set_tab_order(0, &[new]).unwrap();
    assert_eq!(tab_of(&mut session, new), Some(1));
}

fn minimal_pdf(objects: &[String]) -> Vec<u8> {
    let mut out = b"%PDF-1.7\n".to_vec();
    let mut offsets = Vec::new();
    for (index, body) in objects.iter().enumerate() {
        offsets.push(out.len());
        out.extend_from_slice(format!("{} 0 obj\n{body}\nendobj\n", index + 1).as_bytes());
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

// ---- 批量生成 ----

/// 批量生成时按每一张自己的内容缩小字号；字段名和编号带过去。
/// “PALLET-9”宽 4.613 个字号，框宽 95 时 20 pt 放得下；“PALLET-10”要缩到 18 pt。
#[test]
fn a_batch_shrinks_each_label_and_carries_the_field_marks() {
    with_page(|lib, session| {
        let spec = shrink(boxed("PALLET-{n}", 20.0, 95.0, 25.0), 4.0);
        let (id, _) = session.place_component(0, &spec, (20.0, 180.0)).unwrap();
        session.set_field(id, "托盘号").unwrap();
        session.set_tab_order(0, &[id]).unwrap();
        let source = session.extract_pages(session.pages()).unwrap();
        let made = generate(
            lib,
            source,
            SerialBatch {
                total: 2,
                start: 9,
                step: 1,
            },
            |_, _| true,
        )
        .unwrap();
        let mut out = reopen(lib, Arc::new(made.bytes));
        for (page, (content, size)) in [("PALLET-9", 20.0), ("PALLET-10", 18.0)]
            .into_iter()
            .enumerate()
        {
            let label = out
                .objects(page)
                .unwrap()
                .into_iter()
                .find(|o| o.component.is_some())
                .expect("随序号变的组件");
            assert_eq!(label.component.unwrap().content, content);
            assert_eq!(label.text_box.map(|b| b.size), Some(size), "{content}");
            assert_rect(label.bounds.unwrap(), [20.0, 155.0, 115.0, 180.0], content);
            assert_eq!(
                label.field,
                Some(FieldMarks {
                    name: Some("托盘号".to_owned()),
                    tab: Some(1)
                })
            );
        }
    });
}

// ---- 速度 ----

/// 500 个字、最小字号 1、框 5 mm：缩到底（近 400 档）加画出来不超过 50 ms（发布构建里量）。
#[test]
fn an_extreme_box_is_laid_out_quickly() {
    with_page(|_, session| {
        let chinese = has_chinese_auto();
        let content: String = if chinese {
            // 500 个不同的汉字
            (0..500_u32)
                .filter_map(|i| char::from_u32(0x4e00 + i))
                .collect()
        } else {
            "abcdefghij ".repeat(50).chars().take(500).collect()
        };
        let spec = shrink(
            boxed(&content, 200.0, 5.0 * PT_PER_MM, 5.0 * PT_PER_MM),
            1.0,
        );
        // 第一次要扫一遍系统字体，不算
        let warm = boxed(if chinese { "中" } else { "a" }, 12.0, 50.0, 0.0);
        session.place_component(0, &warm, (20.0, 180.0)).unwrap();
        let mut best = std::time::Duration::MAX;
        for _ in 0..3 {
            let started = std::time::Instant::now();
            let (id, _) = session.place_component(0, &spec, (100.0, 100.0)).unwrap();
            best = best.min(started.elapsed());
            assert_eq!(box_state(session, id).size, 1.0);
            session.delete(&[id]).unwrap();
        }
        eprintln!("500 字缩到最小：{best:?}");
        if !cfg!(debug_assertions) {
            assert!(best.as_millis() <= 50, "{best:?}");
        }
    });
}
