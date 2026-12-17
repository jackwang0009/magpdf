//! 改字之后的读回核对（`magpdf_text::verify`）：生成的文字对象放进页面之前先读回来，和要写的字对得上才交出去；
//! 对不上的换更稳的办法重新生成，都不行就报错、文档一点没动。
//!
//! 每个用例对应真实样本里发现的一类“写进去的字读回来不是要写的”（《改字之后读回核对》任务书里的 13 次）：
//! - 嵌入了整份字体、ToUnicode 只给用过的几个字写了映射（`annotation_highlight_long_content.pdf`、`annotation_ink_multiple.pdf`）：
//!   PDFium 按 ToUnicode 反查字符码，没映射的字写成字符码 0，读回来是 U+0000；
//! - 没嵌入的 TrueType 字体，字符码是 WinAnsi，可系统里的同名字体的字形编号恰好是“字符码减 29”（`bug_601362.pdf` 的 Calibri、
//!   `feature_linearized_loading.pdf` 的 Tahoma）：按字形编号写字符码，读回来每个字都差 29；
//! - 空白：连续的空格 PDFium 读出来只剩一个，控制字符换成空格（`bug_1388_2.pdf`、`control_characters.pdf`）；
//! - 版面：字距巨大（`bug_547706.pdf`）、一个字另成对象的间隙被读成空格（`bug_554790604.pdf`）、斜着的行（`rotated_text.pdf`）：
//!   字本身是对的，不能被误拒绝。
//!
//! 不是每一类都能用现做的 PDF 原样重现；重现不了的在 `corpus.rs`（`MAGPDF_LINE_CORPUS`）里有硬断言。

use std::fmt::Write as _;
use std::sync::Arc;

use magpdf_text::FontFace;
use magpdf_text::fontmatch::FontLibrary;
use magpdf_text::verify::{Back, ReadBack, read_back, same_text};
use pdfium_sys::{Document, Library, Page, PageObject};

use super::support::*;
use crate::edit::{EditError, FontRequest, ObjectId, Session, TextScope};

/// 一页 PDF，内容流是 `stream`；`objects` 从 5 号对象开始，`F1` 指第一个。
fn pdf_with_objects(width: f32, height: f32, stream: &str, objects: &[Vec<u8>]) -> Vec<u8> {
    let mut all: Vec<Vec<u8>> = vec![
        b"<< /Type /Catalog /Pages 2 0 R >>".to_vec(),
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_vec(),
        format!(
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {width} {height}] \
             /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>"
        )
        .into_bytes(),
        stream_object("", stream.as_bytes()),
    ];
    all.extend(objects.iter().cloned());
    minimal_pdf(&all)
}

fn stream_object(dict: &str, data: &[u8]) -> Vec<u8> {
    let mut out = format!("<< {dict} /Length {} >>\nstream\n", data.len()).into_bytes();
    out.extend_from_slice(data);
    out.extend_from_slice(b"\nendstream");
    out
}

/// 系统里的一款普通 TrueType 字体（不是 `.ttc`，整个文件能原样嵌进 PDF）。
fn system_face(names: &[&str]) -> Option<(Arc<FontFace>, String)> {
    let lib = FontLibrary::shared();
    names.iter().find_map(|name| {
        let resolved = lib.resolve(name, false, false).ok()?;
        let face = lib.face(resolved.candidate).ok()?;
        (face.data().starts_with(&[0, 1, 0, 0])).then(|| (face, (*name).to_owned()))
    })
}

fn unicode_cmap(pairs: &[(u16, char)]) -> String {
    let mut chars = String::new();
    for (code, ch) in pairs {
        writeln!(chars, "<{code:04X}> <{:04X}>", u32::from(*ch)).unwrap();
    }
    format!(
        "/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n\
         /CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n\
         /CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n\
         1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n\
         {} beginbfchar\n{chars}endbfchar\nendcmap\n\
         CMapName currentdict /CMap defineresource pop\nend\nend\n",
        pairs.len()
    )
}

/// 嵌入整份字体的 Type0（Identity-H）字体，页面上写 `shown`；ToUnicode 只给 `mapped` 里的字写映射。
fn embedded_type0_pdf(face: &FontFace, shown: &str, mapped: &str) -> Option<Vec<u8>> {
    let name = face.postscript_name();
    let codes: Vec<u16> = shown
        .chars()
        .map(|c| face.glyph_for_char(c))
        .collect::<Option<_>>()?;
    let hex: String = codes.iter().map(|code| format!("{code:04X}")).collect();
    let mut widths = String::new();
    for c in ' '..='~' {
        if let Some(gid) = face.glyph_for_char(c) {
            write!(widths, "{gid} [{}] ", face.advance_1000(gid)).unwrap();
        }
    }
    let pairs: Vec<(u16, char)> = mapped
        .chars()
        .map(|c| face.glyph_for_char(c).map(|gid| (gid, c)))
        .collect::<Option<_>>()?;
    let objects = vec![
        format!(
            "<< /Type /Font /Subtype /Type0 /BaseFont /ABCDEE+{name} /Encoding /Identity-H \
             /DescendantFonts [6 0 R] /ToUnicode 8 0 R >>"
        )
        .into_bytes(),
        format!(
            "<< /Type /Font /Subtype /CIDFontType2 /BaseFont /ABCDEE+{name} \
             /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> \
             /FontDescriptor 7 0 R /DW 1000 /W [{widths}] /CIDToGIDMap /Identity >>"
        )
        .into_bytes(),
        format!(
            "<< /Type /FontDescriptor /FontName /ABCDEE+{name} /Flags 32 \
             /FontBBox [-665 -325 2000 1006] /ItalicAngle 0 /Ascent 905 /Descent -212 \
             /CapHeight 716 /StemV 80 /FontFile2 9 0 R >>"
        )
        .into_bytes(),
        stream_object("", unicode_cmap(&pairs).as_bytes()),
        stream_object(&format!("/Length1 {}", face.data().len()), face.data()),
    ];
    Some(pdf_with_objects(
        300.0,
        100.0,
        &format!("BT /F1 12 Tf 20 50 Td <{hex}> Tj ET"),
        &objects,
    ))
}

/// 没嵌入的 TrueType 字体（WinAnsi 编码，字宽按系统里同名字体的写进 `/Widths`），页面上写 `text`。
fn plain_truetype_pdf(face: &FontFace, name: &str, text: &str) -> Vec<u8> {
    let widths: Vec<String> = (32u8..=126)
        .map(|code| {
            face.glyph_for_char(char::from(code))
                .map_or(0, |gid| face.advance_1000(gid))
                .to_string()
        })
        .collect();
    let font = format!(
        "<< /Type /Font /Subtype /TrueType /BaseFont /{name} /FirstChar 32 /LastChar 126 \
         /Widths [{}] /Encoding /WinAnsiEncoding \
         /FontDescriptor << /Type /FontDescriptor /FontName /{name} /Flags 32 \
         /FontBBox [-665 -325 2000 1006] /ItalicAngle 0 /Ascent 905 /Descent -212 \
         /CapHeight 716 /StemV 80 >> >>",
        widths.join(" ")
    );
    one_font_pdf(&font, &format!("BT /F1 12 Tf 20 50 Td ({text}) Tj ET"))
}

/// 改完以后这一行各个对象读到的字连起来，去掉空白（对象之间 PDFium 生成的空格不在对象自己的字里）。
fn objects_text(session: &mut Session<'_>, ids: &[ObjectId]) -> String {
    ids.iter()
        .map(|&id| without_spaces(&session.text_info(id).unwrap().text))
        .collect()
}

/// 缺字体、缺能写这些字的字体时跳过：说一句，当作没跑。
fn refused_for_lack_of_fonts(error: &EditError) -> bool {
    matches!(error, EditError::Text(message) if message.contains("找不到"))
}

// ---- PDFium 读字时自己改的几处：核对的规则是照这些写的，这里用 PDFium 实测 ----

/// 做一页：一个标准字体（Helvetica，不嵌入）加自带的 ToUnicode，字符码 0x61–0x67（a–g，字体里有这些字形）读成连字 U+FB00–U+FB06，
/// 0x68 读成全角的 Ａ（U+FF21），0x69 读成软连字符（U+00AD）；0x41、0x20、0x42 照旧是 A、空格、B。每串字符码一个文字对象。
/// 字符码要选字体里有字形的：PDFium 按字形的包围盒算对象的宽度，没有字形的字符码（0x01 之类）组成的对象宽度是 0，整个被跳过、
/// 一个字也读不到。
fn odd_unicode_pdf(codes: &[&str]) -> Vec<u8> {
    let pairs: Vec<(u16, char)> = vec![
        (0x61, '\u{FB00}'),
        (0x62, '\u{FB01}'),
        (0x63, '\u{FB02}'),
        (0x64, '\u{FB03}'),
        (0x65, '\u{FB04}'),
        (0x66, '\u{FB05}'),
        (0x67, '\u{FB06}'),
        (0x68, '\u{FF21}'),
        (0x69, '\u{00AD}'),
    ];
    let cmap = unicode_cmap(&pairs);
    let stream: String = codes
        .iter()
        .enumerate()
        .map(|(i, hex)| {
            format!(
                "BT /F1 12 Tf 1 0 0 1 20 {} Tm <{hex}> Tj ET\n",
                280 - 20 * i
            )
        })
        .collect();
    let widths = vec!["500"; 256].join(" ");
    let objects = vec![
        format!(
            "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /FirstChar 0 /LastChar 255 \
             /Widths [{widths}] /ToUnicode 6 0 R >>"
        )
        .into_bytes(),
        stream_object("", cmap.as_bytes()),
    ];
    pdf_with_objects(300.0, 300.0, &stream, &objects)
}

/// 把页面上的文字对象都摘下来，放进草稿页读一遍，返回每个对象读到的字（`Back` 序列）。
fn read_page_objects(pdf: Vec<u8>) -> Vec<Vec<Back>> {
    let _guard = crate::pdfium_lock::lock();
    let lib = Library::init().expect("PDFium");
    let doc = Document::load_bytes(&lib, pdf, None).expect("打开");
    let page = doc.page(0).expect("第 0 页");
    let mut objects: Vec<PageObject<'static>> = Vec::new();
    while page.object_count() > 0 {
        let detached = page.detach_at(0).expect("摘下");
        objects.push(detached.release().expect("还给我"));
    }
    let ReadBack { objects, texts } = read_back(&doc, &page, objects).expect("读回来");
    assert_eq!(objects.len(), texts.len());
    destroy(&page, objects);
    texts
}

fn destroy(page: &Page<'_>, objects: Vec<PageObject<'static>>) {
    for object in objects {
        page.destroy_object(object);
    }
}

/// 连字拆成几个字读出来、全角字符原样读、连续的空格抽成一个：`same_text` 的规则就是这样写的。
#[test]
fn pdfium_reads_back_what_the_comparison_rules_assume() {
    let pdf = odd_unicode_pdf(&[
        "61", "62", "63", "64", "65", "66", "67", "68", "69", "412042", "41202020", "4142",
    ]);
    let texts = read_page_objects(pdf);
    eprintln!("读回来的各个对象：{texts:#?}");
    assert_eq!(texts.len(), 12, "每个字符码一个对象");
    let ligatures = [
        ('\u{FB00}', "ff"),
        ('\u{FB01}', "fi"),
        ('\u{FB02}', "fl"),
        ('\u{FB03}', "ffi"),
        ('\u{FB04}', "ffl"),
        ('\u{FB05}', "\u{17F}t"),
        ('\u{FB06}', "st"),
    ];
    for (i, (ligature, pieces)) in ligatures.iter().enumerate() {
        let read: String = texts[i]
            .iter()
            .filter_map(|b| char::from_u32(b.unicode))
            .collect();
        assert_eq!(&read, pieces, "{ligature:?} 读回来是拆开的");
        assert!(same_text(&[*ligature], &texts[i]), "{ligature:?}");
        // 反过来，要写的是拆开的两三个字、读回来也是这几个字：也一样（读出来的就是拆开的）
        let wanted: Vec<char> = pieces.chars().collect();
        assert!(same_text(&wanted, &texts[i]), "{pieces:?}");
    }
    // 全角字符 PDFium 原样读，不归一化
    assert!(same_text(&['\u{FF21}'], &texts[7]), "{:?}", texts[7]);
    assert!(!same_text(&['A'], &texts[7]), "半角的 A 不是全角的 Ａ");
    // 软连字符在句中原样读
    assert!(same_text(&['\u{AD}'], &texts[8]), "{:?}", texts[8]);
    // “A B”写成一个空格也好、两个空格也好，读回来的空白按“有没有”比
    assert!(same_text(&['A', ' ', 'B'], &texts[9]));
    assert!(same_text(&['A', ' ', ' ', 'B'], &texts[9]));
    assert!(!same_text(&['A', 'B'], &texts[9]), "有没有空格是要比的");
    // “A”后面三个空格：行尾的空白不比
    assert!(same_text(&['A'], &texts[10]), "{:?}", texts[10]);
    assert!(same_text(&['A', 'B'], &texts[11]));
}

// ---- 写错字的两类：核对抓住、换办法重写 ----

/// 嵌了整份字体，ToUnicode 只给 `Test` 四个字写了映射：补一个 `x` 时 PDFium 按 ToUnicode 反查不到字符码，写成 0，读回来是
/// U+0000。核对不过，换这款字体自己的整字体重新生成（第 2 级，同一款字体，不算换字体）。
#[test]
fn a_font_whose_tounicode_lacks_the_new_character_is_rewritten_from_the_full_font() {
    let Some((face, _)) = system_face(&["Arial", "Tahoma", "Verdana"]) else {
        skip("这台机器上没有 Arial、Tahoma、Verdana");
        return;
    };
    let Some(pdf) = embedded_type0_pdf(&face, "Test", "Test") else {
        skip("字体里缺 Test 几个字");
        return;
    };
    with_pdf(pdf, |lib, session| {
        let id = text_ids(session)[0];
        assert_eq!(line(session, id).text, "Test");
        settle(session);
        let snapshot = Snapshot::take(session);
        let version = session.version();

        let outcome = edit_line(session, id, "Testx");
        assert_eq!(outcome.tier, 2, "{outcome:?}");
        assert!(!outcome.font_replaced && outcome.substituted.is_empty());
        assert_eq!(objects_text(session, &outcome.ids), "Testx");
        assert_eq!(line(session, id).text, "Testx");
        assert_eq!(session.version(), version + 1, "一步，版本号只加一次");
        assert_saved_line(lib, session, "Testx", &["Testx"]);

        // 范围是这一个对象（属性面板的文字框）也一样
        session.undo().unwrap();
        snapshot.assert_same(session, "撤销之后", false);
        let (_, outcome) = session.set_text(id, "Testx").unwrap();
        assert_eq!(outcome.tier, 2, "{outcome:?}");
        assert_eq!(objects_text(session, &outcome.ids), "Testx");
        session.undo().unwrap();
        snapshot.assert_same(session, "撤销之后", false);

        // ToUnicode 有映射的字照旧：第 1 级写得对，不用换办法
        let (_, outcome) = session.set_text(id, "Tset").unwrap();
        assert_eq!(outcome.tier, 1, "{outcome:?}");
        assert_eq!(objects_text(session, &outcome.ids), "Tset");
    });
}

/// 没嵌入的 Tahoma（WinAnsi 编码）：按系统字体的字形编号当字符码写，每个字都差 29（“The”读成“7KH”）。核对不过，换系统里同名字体
/// 做的子集（第 2 级）；只改字号、换字体不改字的那条路（`set_text_font`）同样核对，字不能变。
#[test]
fn a_plain_truetype_font_read_as_glyph_ids_is_rewritten_from_the_system_twin() {
    let Some((face, name)) = system_face(&["Tahoma", "Verdana", "Calibri"]) else {
        skip("这台机器上没有 Tahoma、Verdana、Calibri");
        return;
    };
    let pdf = plain_truetype_pdf(&face, &name, "Test file.");
    with_pdf(pdf.clone(), |lib, session| {
        let id = text_ids(session)[0];
        assert_eq!(line(session, id).text, "Test file.");
        settle(session);
        let snapshot = Snapshot::take(session);
        let outcome = edit_line(session, id, "Test file.x");
        assert!(!outcome.font_replaced && outcome.substituted.is_empty());
        assert_eq!(objects_text(session, &outcome.ids), "Testfile.x");
        assert_eq!(line(session, id).text, "Test file.x");
        assert_saved_line(lib, session, "Test file.x", &["file.x"]);
        session.undo().unwrap();
        snapshot.assert_same(session, "撤销之后", false);
    });
    with_pdf(pdf, |_, session| {
        let id = text_ids(session)[0];
        let before = session.text_info(id).unwrap();
        let (_, now) = session.set_text_font(id, None, Some(16.0)).unwrap();
        assert!((now.size - 16.0).abs() < 0.01, "{now:?}");
        let after = session.text_info(id).unwrap();
        assert_eq!(after.text, before.text, "改字号不能把字改了");
        assert_eq!(after.text, "Test file.");
    });
}

// ---- 不能误拒绝的几类：字是对的 ----

/// 连续的空格、控制字符：PDFium 把连续空格读成一个、控制字符换成空格，核对按“有没有空白”比，不当成写错。
/// 两份都是真实样本里的写法（`bug_1388_2.pdf`：WinAnsi 的 TrueType，`[(X \037 X)] TJ`；`control_characters.pdf`：Times-Roman，
/// `(Hello\002\003, world!)`）。
#[test]
fn double_spaces_and_control_characters_are_not_rejected() {
    const TIMES_NEW_ROMAN: &str = "<< /Type /Font /Subtype /TrueType /BaseFont /TimesNewRomanPSMT \
                                   /Encoding /WinAnsiEncoding >>";
    for (font, stream, old, plain) in [
        (TIMES_NEW_ROMAN, "[(X \\037 X)] TJ", "X \u{1f} X", "XX"),
        (
            TIMES,
            "(Hello\\002\\003, world!) Tj",
            "Hello\u{2}\u{3}, world!",
            "Hello,world!",
        ),
    ] {
        let pdf = one_font_pdf(font, &format!("BT /F1 12 Tf 40 50 Td {stream} ET"));
        with_pdf(pdf, |_, session| {
            let id = text_ids(session)[0];
            assert_eq!(session.text_info(id).unwrap().text, old);
            let wanted = format!("{}x", line(session, id).text);
            let outcome = edit_line(session, id, &wanted);
            assert_eq!(outcome.tier, 1, "{outcome:?}");
            assert!(!outcome.font_replaced && outcome.substituted.is_empty());
            let text: String = objects_text(session, &outcome.ids)
                .chars()
                .filter(|c| !c.is_control())
                .collect();
            assert_eq!(text, format!("{plain}x"));
        });
    }
}

/// `[(1)-12288.9(2)] TJ`、36 pt：两个字隔着一大段字距。补一个字：字是对的（“12x”），第 1 级，核对不误拒绝。
#[test]
fn a_huge_kerning_gap_does_not_confuse_the_check() {
    let pdf = raw_pdf(
        520.0,
        100.0,
        0,
        "BT /F1 36 Tf 4 30 Td [(1)-12288.9(2)] TJ ET",
        &[HELVETICA],
    );
    with_pdf(pdf, |_, session| {
        let id = text_ids(session)[0];
        let wanted = format!("{}x", line(session, id).text);
        let outcome = edit_line(session, id, &wanted);
        assert_eq!(outcome.tier, 1, "{outcome:?}");
        assert_eq!(objects_text(session, &outcome.ids), "12x");
    });
}

/// 标准字体里写不出的字（€ 不在 Latin-1 里）：同一行里别的对象也没有，用系统字体另写一段（第 3 级，提示换了字体）。
/// 两段之间的间隙 PDFium 读成多一个空格，字是对的。
#[test]
fn a_symbol_the_font_lacks_comes_from_a_system_font_and_reads_back() {
    let pdf = one_font_pdf(HELVETICA, "BT /F1 14 Tf 20 50 Td (AB) Tj ET");
    with_pdf(pdf, |_, session| {
        let id = text_ids(session)[0];
        let (_, outcome) = match session.set_text_scoped(id, "AB€C", TextScope::Line) {
            Ok(done) => done,
            Err(error) if refused_for_lack_of_fonts(&error) => {
                skip("这台机器上没有带 € 的字体");
                return;
            }
            Err(error) => panic!("{error:?}"),
        };
        assert_eq!(outcome.tier, 3, "{outcome:?}");
        assert!(outcome.font_replaced);
        assert_eq!(outcome.substituted, ['€']);
        assert_eq!(objects_text(session, &outcome.ids), "AB€C");
    });
}

/// 斜着的行（45°）补一个汉字：新字用系统字体另成对象，字是对的。
#[test]
fn a_rotated_line_takes_a_new_character_that_reads_back() {
    let pdf = one_font_pdf(
        TIMES,
        "BT /F1 12 Tf 0.7071 0.7071 -0.7071 0.7071 100 20 Tm (Hello,) Tj ET",
    );
    with_pdf(pdf, |_, session| {
        let id = text_ids(session)[0];
        let (_, outcome) = match session.set_text_scoped(id, "Hello,字", TextScope::Line) {
            Ok(done) => done,
            Err(error) if refused_for_lack_of_fonts(&error) => {
                skip("这台机器上没有中文字体");
                return;
            }
            Err(error) => panic!("{error:?}"),
        };
        assert_eq!(outcome.substituted, ['字']);
        assert_eq!(objects_text(session, &outcome.ids), "Hello,字");
    });
}

// ---- 读回来必然不一样的：各种办法都试过以后报错，文档一点没动 ----

/// 从右往左的字：我们照逻辑顺序写进去，PDFium 按双向排版倒过来读，读回来必然不是要写的。任何字体都一样，换了几种办法也一样，
/// 最后报错，说的是“写不了从右往左的文字”，不怪字体；文档（对象、画面、内容流、版本号、历史）和没改过一样。
#[test]
fn text_that_pdfium_reads_back_reversed_is_refused_and_nothing_changes() {
    let pdf = one_font_pdf(HELVETICA, "BT /F1 14 Tf 20 50 Td (Hello World) Tj ET");
    with_pdf(pdf, |_, session| {
        let id = text_ids(session)[0];
        settle(session);
        let snapshot = Snapshot::take(session);
        for scope in [TextScope::Line, TextScope::Object] {
            let error = session
                .set_text_scoped(id, "Hello שלום", scope)
                .expect_err("读回来是倒的");
            match &error {
                EditError::Text(message) if message.contains("找不到") => {
                    skip("这台机器上没有带希伯来字母的字体");
                    return;
                }
                EditError::Text(message) => {
                    assert!(message.contains("写不了从右往左的文字"), "{message}");
                    assert!(message.contains("没有改"), "{message}");
                }
                other => panic!("{other:?}"),
            }
            snapshot.assert_same(session, "被拒绝之后", true);
        }
        // 没有改动，就没有可撤销的
        assert!(session.undo().is_err());
        // 同一个会话里接着能正常改
        let outcome = edit_line(session, id, "Hello Worlds");
        assert_eq!(objects_text(session, &outcome.ids), "HelloWorlds");
    });
}

/// 换字体（`set_text_font`）也核对：这份字体写出来的字读回来必然不一样时，不换，说清楚。
#[test]
fn a_font_change_that_would_read_back_wrong_is_refused() {
    // 希伯来字母的对象：用带希伯来字母的字体（Arial）嵌一份整字体，ToUnicode 写全
    let Some((face, _)) = system_face(&["Arial"]) else {
        skip("这台机器上没有 Arial");
        return;
    };
    let shown = "\u{5E9}\u{5DC}\u{5D5}\u{5DD}";
    let Some(pdf) = embedded_type0_pdf(&face, shown, shown) else {
        skip("Arial 里没有希伯来字母");
        return;
    };
    with_pdf(pdf, |_, session| {
        let id = text_ids(session)[0];
        let snapshot = Snapshot::take(session);
        let request = FontRequest {
            family: "Arial".to_owned(),
            bold: false,
            italic: false,
        };
        let error = session
            .set_text_font(id, Some(&request), None)
            .expect_err("读回来是倒的");
        let EditError::FontUnusable(message) = &error else {
            panic!("{error:?}");
        };
        assert!(message.contains("Arial"), "{message}");
        snapshot.assert_same(session, "被拒绝之后", true);
    });
}

/// 已有的从右往左的文字改不了，换成英文也不行：PDFium 读出来的先后和位置是反的。说清楚原因，文档不变。
#[test]
fn existing_right_to_left_text_is_refused_with_the_reason() {
    let Some((face, _)) = system_face(&["Arial"]) else {
        skip("这台机器上没有 Arial");
        return;
    };
    let shown = "\u{5E9}\u{5DC}\u{5D5}\u{5DD}";
    let Some(pdf) = embedded_type0_pdf(&face, shown, shown) else {
        skip("Arial 里没有希伯来字母");
        return;
    };
    with_pdf(pdf, |_, session| {
        let id = text_ids(session)[0];
        let snapshot = Snapshot::take(session);
        for scope in [TextScope::Line, TextScope::Object] {
            let error = session
                .set_text_scoped(id, "Hello", scope)
                .expect_err("从右往左的改不了");
            let EditError::Text(message) = &error else {
                panic!("{error:?}");
            };
            assert!(message.contains("从右往左"), "{message}");
            snapshot.assert_same(session, "被拒绝之后", true);
        }
    });
}
