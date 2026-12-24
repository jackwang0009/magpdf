//! 烟雾测试：打开、渲染、枚举对象、重写内容流、保存、重新打开。
//! 同一进程只能有一个 Library，所以用互斥锁把用到 PDFium 的测试串行化。
// 测试代码允许 unwrap/expect（《工程规范》4）；集成测试不在 #[cfg(test)] 下，需显式放开。
#![allow(clippy::unwrap_used, clippy::expect_used)]

mod common;

use std::sync::Mutex;

use common::saved_streams;
use pdfium_sys::{
    Bitmap, Document, Library, ObjectKind, RenderFlags, RenderOptions, SaveFlags, TextRenderMode,
};

static SERIAL: Mutex<()> = Mutex::new(());

fn with_library(f: impl FnOnce(&Library)) {
    let _guard = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let lib = Library::init().expect("init pdfium");
    f(&lib);
}

/// 手工拼一个单页 PDF（200×100 点），交叉引用表偏移按实际字节计算。
fn minimal_pdf(content: &str, resources: &str, extra_objects: &[&str]) -> Vec<u8> {
    pdf_with_content("", content.as_bytes(), resources, extra_objects)
}

/// 同 [`minimal_pdf`]，内容流的字典里另加 `entries`，数据原样放进去（可以是二进制）。
fn pdf_with_content(
    entries: &str,
    content: &[u8],
    resources: &str,
    extra_objects: &[&str],
) -> Vec<u8> {
    let mut stream = format!("<< /Length {} {entries}>>\nstream\n", content.len()).into_bytes();
    stream.extend_from_slice(content);
    stream.extend_from_slice(b"\nendstream");
    let mut objects: Vec<Vec<u8>> = vec![
        b"<< /Type /Catalog /Pages 2 0 R >>".to_vec(),
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_vec(),
        format!(
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Contents 4 0 R /Resources {resources} >>"
        )
        .into_bytes(),
        stream,
    ];
    objects.extend(extra_objects.iter().map(|s| s.as_bytes().to_vec()));

    let mut out = Vec::new();
    out.extend_from_slice(b"%PDF-1.7\n%\xE2\xE3\xCF\xD3\n");
    let mut offsets = Vec::new();
    for (i, body) in objects.iter().enumerate() {
        offsets.push(out.len());
        out.extend_from_slice(format!("{} 0 obj\n", i + 1).as_bytes());
        out.extend_from_slice(body);
        out.extend_from_slice(b"\nendobj\n");
    }
    let xref = out.len();
    out.extend_from_slice(
        format!("xref\n0 {}\n0000000000 65535 f \n", objects.len() + 1).as_bytes(),
    );
    for off in offsets {
        out.extend_from_slice(format!("{off:010} 00000 n \n").as_bytes());
    }
    out.extend_from_slice(
        format!(
            "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n",
            objects.len() + 1
        )
        .as_bytes(),
    );
    out
}

const BLUE_SQUARE: &str = "0 0 1 rg 20 20 60 60 re f";

/// 把一个文档的全部对象标记（或不标记）为已修改，重新生成内容流并保存。
fn regenerate_and_save(lib: &Library, pdf: Vec<u8>, mark: bool) -> Vec<u8> {
    let doc = Document::load_bytes(lib, pdf, None).expect("load");
    {
        let page = doc.page(0).expect("page");
        if mark {
            for obj in page.objects() {
                obj.mark_modified().expect("mark modified");
            }
        }
        page.generate_content().expect("generate content");
    }
    doc.save_to_vec(SaveFlags::NO_INCREMENTAL).expect("save")
}

#[test]
fn linked_version_is_known() {
    assert_ne!(Library::linked_version(), "unknown");
}

#[cfg(windows)]
#[test]
fn loaded_path_points_at_the_pdfium_library_in_use() {
    // 不用先初始化库：pdfium.dll 是静态导入的，进程一启动就加载了。
    let path = Library::loaded_path().expect("loaded pdfium path");
    assert!(path.is_file(), "{}", path.display());
    let name = path.file_name().expect("file name").to_string_lossy();
    assert!(name.eq_ignore_ascii_case("pdfium.dll"), "{name}");
    assert!(std::fs::metadata(&path).expect("metadata").len() > 1_000_000);
}

#[test]
fn render_and_inspect_objects() {
    with_library(|lib| {
        let doc =
            Document::load_bytes(lib, minimal_pdf(BLUE_SQUARE, "<< >>", &[]), None).expect("load");
        assert_eq!(doc.page_count(), 1);
        assert_eq!(doc.file_version(), Some(17));

        let page = doc.page(0).expect("page");
        assert_eq!(page.width(), 200.0);
        assert_eq!(page.height(), 100.0);
        assert!(doc.page(1).is_err());

        let bmp = page.render(RenderOptions::default()).expect("render");
        assert_eq!((bmp.width(), bmp.height()), (200, 100));
        // 位图自顶向下，PDF 坐标 (50, 50) 对应像素 (50, 100 - 50)。
        assert_eq!(
            bmp.pixel(50, 50),
            [255, 0, 0, 255],
            "方块内应为蓝色（BGRA）"
        );
        assert_eq!(bmp.pixel(5, 5), [255, 255, 255, 255], "方块外应为白色");

        let bmp2x = page.render(RenderOptions::dpi(144.0)).expect("render 2x");
        assert_eq!((bmp2x.width(), bmp2x.height()), (400, 200));

        assert_eq!(page.object_count(), 1);
        let obj = page.object(0).expect("object 0");
        assert_eq!(obj.kind(), ObjectKind::Path);
        let b = obj.bounds().expect("bounds");
        assert!(
            (b.left - 20.0).abs() < 0.01 && (b.right - 80.0).abs() < 0.01,
            "{b:?}"
        );
        let fill = obj.fill_color().expect("fill color");
        assert_eq!((fill.r, fill.g, fill.b), (0, 0, 255));
        assert_eq!(page.text().expect("text page").char_count(), 0);
    });
}

/// `/Filter /BrotliDecode`（PDF 2.0 扩展）的内容流要解得开：PDFium 默认关着，库初始化时打开（配置版本 6）。
/// 不开的话这一页整页空白。
#[test]
fn brotli_content_streams_are_decoded() {
    // 不压缩的 Brotli 流（测试不用带编码器）：一个字节一个原样照抄的元数据块，最后一个空的结束块。不解码直接
    // 读的话，内容被块头拆得支离破碎，画不出方块：测试能过只能是解开了。
    let mut brotli = Vec::new();
    for (i, &byte) in BLUE_SQUARE.as_bytes().iter().enumerate() {
        // 第一块的头里多一位窗口大小（WBITS=16）
        brotli.extend_from_slice(if i == 0 {
            &[0x00, 0x00, 0x10]
        } else {
            &[0x00, 0x00, 0x08]
        });
        brotli.push(byte);
    }
    brotli.push(0x03);
    with_library(|lib| {
        let pdf = pdf_with_content("/Filter /BrotliDecode", &brotli, "<< >>", &[]);
        let doc = Document::load_bytes(lib, pdf, None).expect("load");
        let page = doc.page(0).expect("page");
        assert_eq!(page.object_count(), 1);
        let bmp = page.render(RenderOptions::default()).expect("render");
        assert_eq!(bmp.pixel(50, 50), [255, 0, 0, 255], "蓝色方块");
    });
}

/// 用同一块文件数据再打开一份：两份文档互不相干，谁先关都行。
#[test]
fn reopen_shares_the_file_data_but_not_the_changes() {
    const BLUE: [u8; 4] = [255, 0, 0, 255];
    const WHITE: [u8; 4] = [255, 255, 255, 255];
    let center = |doc: &Document<'_>| {
        let page = doc.page(0).expect("page");
        page.render(RenderOptions::default())
            .expect("render")
            .pixel(50, 50)
    };
    with_library(|lib| {
        let doc =
            Document::load_bytes(lib, minimal_pdf(BLUE_SQUARE, "<< >>", &[]), None).expect("load");
        let copy = doc.reopen(lib, None).expect("有文件数据").expect("reopen");
        assert_eq!(center(&doc), BLUE);
        assert_eq!(center(&copy), BLUE);

        // 把副本里的方块拿掉并重写内容流：原来那份不受影响
        {
            let page = copy.page(0).expect("page");
            let square = page.object(0).expect("object 0");
            page.remove_object(square).expect("remove");
            page.generate_content().expect("generate content");
        }
        assert_eq!(center(&copy), WHITE);
        assert_eq!(center(&doc), BLUE);

        // 再开一份，看到的还是文件原来的样子，不带副本上的修改
        let second = copy.reopen(lib, None).expect("有文件数据").expect("reopen");
        assert_eq!(center(&second), BLUE);

        // 先关掉最早的那一份：数据由还开着的文档接着拿着
        drop(doc);
        drop(copy);
        assert_eq!(second.page(0).expect("page").object_count(), 1);
        assert_eq!(center(&second), BLUE);

        // 新建的文档不是从文件数据打开的，没有可以再打开的东西
        let blank = Document::create(lib).expect("create");
        assert!(blank.reopen(lib, None).is_none());
    });
}

#[test]
fn regenerate_content_and_save_roundtrip() {
    with_library(|lib| {
        let doc =
            Document::load_bytes(lib, minimal_pdf(BLUE_SQUARE, "<< >>", &[]), None).expect("load");
        let saved = {
            let page = doc.page(0).expect("page");
            for obj in page.objects() {
                obj.mark_modified().expect("mark modified");
            }
            page.generate_content().expect("generate content");
            doc.save_to_vec(SaveFlags::NO_INCREMENTAL).expect("save")
        };
        assert!(saved.starts_with(b"%PDF"), "保存结果应是 PDF");

        let reopened = Document::load_bytes(lib, saved, None).expect("reopen");
        assert_eq!(reopened.page_count(), 1);
        let page = reopened.page(0).expect("page");
        assert_eq!(page.object_count(), 1);
        let bmp = page.render(RenderOptions::default()).expect("render");
        assert_eq!(
            bmp.pixel(50, 50),
            [255, 0, 0, 255],
            "重写内容流后方块仍应为蓝色"
        );
    });
}

#[test]
fn text_page_reads_characters() {
    with_library(|lib| {
        let content = "BT /F1 24 Tf 20 40 Td (Hi) Tj ET";
        let resources = "<< /Font << /F1 5 0 R >> >>";
        let font = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";
        let doc = Document::load_bytes(lib, minimal_pdf(content, resources, &[font]), None)
            .expect("load");
        let page = doc.page(0).expect("page");
        assert_eq!(page.object_count(), 1);
        assert_eq!(page.object(0).expect("obj").kind(), ObjectKind::Text);

        let text = page.text().expect("text page");
        assert_eq!(text.char_count(), 2);
        assert_eq!(text.unicode(0), Some(u32::from('H')));
        assert_eq!(text.unicode(1), Some(u32::from('i')));
        let info = text.char_info(0).expect("char info");
        assert!((info.font_size - 24.0).abs() < 0.01);
        assert!(
            info.font_name.contains("Helvetica"),
            "font name: {}",
            info.font_name
        );
        assert!(
            info.bbox.left >= 19.0 && info.bbox.right <= 60.0,
            "{:?}",
            info.bbox
        );
        assert!(!info.generated);
        assert!(!info.unicode_map_error, "标准 14 字体有 Unicode 映射");
        assert!(!info.hyphen);
        assert_eq!(info.render_mode, Some(TextRenderMode::Fill));
        assert_eq!(text.chars().count(), 2);

        // 同一个 Tj 里的字符属于同一个文字对象，标识一致并与页面对象的标识相同。
        let id0 = text.text_object_id(0).expect("object id");
        assert_eq!(text.text_object_id(1), Some(id0));
        assert_eq!(page.object(0).expect("obj").handle_id(), id0);
        assert_eq!(text.text_object_id(5), None, "越界索引没有文字对象");
    });
}

#[test]
fn text_render_mode_and_object_identity() {
    with_library(|lib| {
        // 两个文字对象：第一个不可见（Tr 3，扫描件 OCR 层的写法），第二个正常填充。
        let content =
            "BT /F1 12 Tf 3 Tr 10 70 Td (Hidden) Tj ET BT /F1 12 Tf 0 Tr 10 30 Td (Shown) Tj ET";
        let resources = "<< /Font << /F1 5 0 R >> >>";
        let font = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";
        let doc = Document::load_bytes(lib, minimal_pdf(content, resources, &[font]), None)
            .expect("load");
        let page = doc.page(0).expect("page");
        assert_eq!(page.object_count(), 2);
        let modes: Vec<_> = page.objects().map(|o| o.text_render_mode()).collect();
        assert_eq!(
            modes,
            vec![Some(TextRenderMode::Invisible), Some(TextRenderMode::Fill)]
        );
        assert!(TextRenderMode::Invisible.is_invisible());
        assert!(TextRenderMode::Clip.is_invisible() && TextRenderMode::Clip.is_clip());
        assert!(!TextRenderMode::Fill.is_clip());

        let text = page.text().expect("text page");
        // "Hidden" 6 个字符 + 生成的换行 + "Shown" 5 个字符。
        let infos: Vec<_> = text.chars().collect();
        let hidden: Vec<_> = infos
            .iter()
            .filter(|c| !c.generated && c.render_mode == Some(TextRenderMode::Invisible))
            .collect();
        let shown: Vec<_> = infos
            .iter()
            .filter(|c| !c.generated && c.render_mode == Some(TextRenderMode::Fill))
            .collect();
        assert_eq!((hidden.len(), shown.len()), (6, 5));
        let hidden_ids: std::collections::BTreeSet<_> =
            hidden.iter().map(|c| c.text_object_id).collect();
        let shown_ids: std::collections::BTreeSet<_> =
            shown.iter().map(|c| c.text_object_id).collect();
        assert_eq!(hidden_ids.len(), 1);
        assert_eq!(shown_ids.len(), 1);
        assert_ne!(hidden_ids, shown_ids, "不同文字对象的标识不同");
        let generated: Vec<_> = infos.iter().filter(|c| c.generated).collect();
        assert!(!generated.is_empty(), "两行之间应有生成的换行字符");
        assert!(
            generated
                .iter()
                .all(|c| c.text_object_id.is_none() && c.render_mode.is_none())
        );
    });
}

/// 往返测试（P0 计划 V02）的前提：`mark_modified` 确实让 `FPDFPage_GenerateContent` 重写内容流。
/// 对照组不标记任何对象，生成器没有脏对象可写，保存结果里的内容流应与原文逐字节相同；
/// 实验组标记全部对象后，内容流应换成生成器的写法（以 `q` 开头、`Q` 结尾、每个对象自带 `q…Q`）。
#[test]
fn mark_modified_rewrites_content_stream() {
    with_library(|lib| {
        let original = minimal_pdf(BLUE_SQUARE, "<< >>", &[]);

        let untouched = saved_streams(&regenerate_and_save(lib, original.clone(), false));
        assert_eq!(untouched.len(), 1, "只应有一条内容流");
        assert_eq!(
            untouched[0],
            BLUE_SQUARE.as_bytes(),
            "不标记时内容流应原样保留"
        );

        let rewritten = saved_streams(&regenerate_and_save(lib, original, true));
        assert_eq!(rewritten.len(), 1, "只应有一条内容流");
        let text = String::from_utf8_lossy(&rewritten[0]);
        assert_ne!(rewritten[0], BLUE_SQUARE.as_bytes(), "标记后内容流应被重写");
        assert!(text.starts_with("q\n"), "生成器以 q 开头：{text:?}");
        assert!(text.trim_end().ends_with('Q'), "生成器以 Q 结尾：{text:?}");
        assert!(
            text.contains(" rg") && text.contains(" re") && text.contains(" f"),
            "重写后的流应仍含填色、矩形与填充操作符：{text:?}"
        );
    });
}

/// 打印渲染（方案 9.4、10.6，P0 计划 V16 的前提）：带 `FPDF_PRINTING` 时，`/PrintState /OFF` 的图层
/// 不输出、`/ViewState /OFF` 的图层输出；屏幕渲染正好相反。样本是 V14 的 S-0053：浅黄底的背景图层
/// 只在屏幕上显示，红框图层只在打印时输出。
#[test]
fn printing_flag_follows_ocg_print_state() {
    fn red_pixels(bmp: &Bitmap) -> usize {
        let mut n = 0;
        for y in 0..bmp.height() {
            for x in 0..bmp.width() {
                // BGRA
                let px = bmp.pixel(x, y);
                if px[2] > 200 && px[1] < 60 && px[0] < 60 {
                    n += 1;
                }
            }
        }
        n
    }

    with_library(|lib| {
        let sample = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../tests/corpus/synthetic/struct-ocg-layers.pdf");
        let doc = Document::load_file(lib, &sample, None).expect("load");
        let page = doc.page(0).expect("page");
        let screen = page.render(RenderOptions::default()).expect("screen");
        let print = page
            .render(RenderOptions::default().with_flags(RenderFlags::PRINTING))
            .expect("print");

        // 左上角在背景图层的底色里，离所有文字都远。
        let white = [255, 255, 255, 255];
        assert_ne!(screen.pixel(4, 4), white, "屏幕渲染应看到背景图层的底色");
        assert_eq!(print.pixel(4, 4), white, "打印渲染不应输出背景图层");

        assert_eq!(red_pixels(&screen), 0, "屏幕渲染不应出现只供打印的红框");
        assert!(
            red_pixels(&print) > 100,
            "打印渲染应输出红框图层，红色像素 {}",
            red_pixels(&print)
        );
    });
}

#[test]
fn text_render_mode_and_font_info() {
    with_library(|lib| {
        let content = "BT /F1 24 Tf 7 Tr 20 40 Td (Hi) Tj ET 0 0 1 rg 20 20 60 60 re f";
        let resources = "<< /Font << /F1 5 0 R >> >>";
        let font = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";
        let doc = Document::load_bytes(lib, minimal_pdf(content, resources, &[font]), None)
            .expect("load");
        let page = doc.page(0).expect("page");
        assert_eq!(page.object_count(), 2);

        let text = page.object(0).expect("text object");
        assert_eq!(text.kind(), ObjectKind::Text);
        assert_eq!(text.text_render_mode(), Some(TextRenderMode::Clip));
        assert!(TextRenderMode::Clip.is_clip() && !TextRenderMode::Fill.is_clip());
        let font = text.font().expect("font");
        assert!(font.base_name().contains("Helvetica"), "{font:?}");
        assert_eq!(font.is_embedded(), Some(false));
        assert!(!font.is_type3(), "{font:?}");
        assert!(
            font.font_data_len().is_some_and(|n| n > 0),
            "未嵌入字体应返回替代字体的数据长度：{font:?}"
        );
        assert!(font.flags().is_some());

        let path = page.object(1).expect("path object");
        assert_eq!(path.text_render_mode(), None);
        assert!(path.font().is_none());
    });
}

#[test]
fn type3_font_is_detected() {
    with_library(|lib| {
        let content = "BT /T3 24 Tf 20 40 Td (a) Tj ET";
        let resources = "<< /Font << /T3 5 0 R >> >>";
        let glyph = "1000 0 0 0 1000 1000 d1 0 0 1000 1000 re f";
        let font = "<< /Type /Font /Subtype /Type3 /FontBBox [0 0 1000 1000] \
                    /FontMatrix [0.001 0 0 0.001 0 0] /CharProcs 6 0 R \
                    /Encoding << /Type /Encoding /Differences [97 /square] >> \
                    /FirstChar 97 /LastChar 97 /Widths [1000] /Resources << >> >>";
        let char_procs = "<< /square 7 0 R >>";
        let glyph_stream = format!("<< /Length {} >>\nstream\n{glyph}\nendstream", glyph.len());
        let pdf = minimal_pdf(content, resources, &[font, char_procs, &glyph_stream]);
        let doc = Document::load_bytes(lib, pdf, None).expect("load");
        let page = doc.page(0).expect("page");
        let text = page.object(0).expect("text object");
        assert_eq!(text.kind(), ObjectKind::Text);
        let font = text.font().expect("font");
        assert_eq!(font.is_embedded(), Some(true), "{font:?}");
        assert_eq!(font.font_data_len(), Some(0), "{font:?}");
        assert!(font.is_type3(), "{font:?}");
        assert_eq!(text.text_render_mode(), Some(TextRenderMode::Fill));

        // Type3 字形确实画出来了：方块落在 (20,40)–(44,64)，位图自顶向下。
        let bmp = page.render(RenderOptions::default()).expect("render");
        assert_eq!(bmp.pixel(32, 100 - 52), [0, 0, 0, 255]);
    });
}
