//! 拼版：版面例子整个跑一遍；结果里每一格和原页画出来一样（页面框、旋转、缩放、转 90°）、页面框外面的不露到
//! 旁边；边框；批注和表单域画进页面；不打印的内容和套打底图还是不打印；共用的资源只存一份。

use magpdf_content::PdfDocument;
use magpdf_content::pdf::PdfObject;
use magpdf_content::pdf::pages::walk_pages;
use magpdf_ipc::messages::{ImposeLayout, ImposeOrder, ImposeScale, SplitMargins};
use magpdf_print::sheet::{self, Grid, Margins, Order, Repeat, Scale, SheetError};
use pdfium_sys::{Bitmap, Document, Library, RenderFlags, RenderOptions};

use super::{ImposeError, Imposed, Layout, impose};
use crate::edit::Session;
use crate::overlay::{self, Base, BaseCut};

/// 比画面时两边放大几倍（每 pt 几个像素）。
const K: f32 = 2.0;

fn with_lib(f: impl FnOnce(&Library)) {
    let _guard = crate::pdfium_lock::lock();
    let lib = Library::init().expect("PDFium");
    f(&lib);
}

// ---- 现做的样本 ----

fn stream(dict: &str, data: &str) -> String {
    format!(
        "<< {dict} /Length {} >>\nstream\n{data}\nendstream",
        data.len()
    )
}

/// 按先后编号（从 1 起）拼成一份文件，第一个是目录。
fn assemble(objects: &[String]) -> Vec<u8> {
    let mut out = b"%PDF-1.7\n".to_vec();
    let mut offsets = Vec::new();
    for (index, object) in objects.iter().enumerate() {
        offsets.push(out.len());
        out.extend(format!("{} 0 obj\n{object}\nendobj\n", index + 1).into_bytes());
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
    out
}

/// 每页给出页面字典里另外的项（页面框、旋转）和内容；`tree` 写在页树根上（继承的项）。
fn pdf(tree: &str, pages: &[(&str, String)]) -> Vec<u8> {
    let mut objects = vec![
        "<< /Type /Catalog /Pages 2 0 R >>".to_owned(),
        String::new(),
    ];
    let mut kids = Vec::new();
    for (page, content) in pages {
        let number = objects.len() + 1;
        kids.push(format!("{number} 0 R"));
        objects.push(format!(
            "<< /Type /Page /Parent 2 0 R {page} /Resources << >> /Contents {} 0 R >>",
            number + 1
        ));
        objects.push(stream("", content));
    }
    objects[1] = format!(
        "<< /Type /Pages /Kids [{}] /Count {} {tree} >>",
        kids.join(" "),
        kids.len()
    );
    assemble(&objects)
}

/// 在左下角是 `(x, y)`、`w`×`h` 的页面框里画几个不对称的记号，左右再各伸出去一条（框外面的要裁掉）。
fn marks(x: f32, y: f32, w: f32, h: f32) -> String {
    let (cx, cy) = (x + w / 2.0, y + h / 2.0);
    format!(
        "1 0 0 rg {} {} 40 30 re f 0 1 0 rg {} {} 20 30 re f 0 0 1 rg {} {} 20 40 re f \
         0 0 0 rg {} {cy} m {} {cy} l {} {} l f \
         1 0 1 rg {} {cy} 70 10 re f {} {} 80 10 re f",
        x + 10.0,
        y + 10.0,
        x + 10.0,
        y + h - 40.0,
        x + w - 30.0,
        y + 20.0,
        cx - 30.0,
        cx + 30.0,
        cx - 30.0,
        cy + 30.0,
        x - 50.0,
        x + w - 10.0,
        cy + 15.0,
    )
}

/// 一页 200×200 上的红方块（左上）、蓝方块、一行品红的字。
fn three_things() -> Vec<u8> {
    assemble(&[
        "<< /Type /Catalog /Pages 2 0 R >>".to_owned(),
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned(),
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources \
         << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>"
            .to_owned(),
        stream(
            "",
            "q 1 0 0 rg 10 150 30 30 re f Q q 0 0 1 rg 90 150 30 30 re f Q \
             BT /F1 24 Tf 0.8 0 0.8 rg 10 80 Td (MARK) Tj ET",
        ),
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>"
            .to_owned(),
    ])
}

fn layout(sheet: [f32; 2], cols: u32, rows: u32) -> Layout {
    Layout {
        grid: Grid {
            sheet,
            cols,
            rows,
            margins: Margins::default(),
            gaps: [0.0, 0.0],
        },
        scale: Scale::Actual,
        rotate: true,
        repeat: Repeat {
            copies: 1,
            fill: false,
            start: 0,
        },
        order: Order::Across,
        borders: false,
        annotations: false,
    }
}

fn imposed(lib: &Library, source: Vec<u8>, layout: &Layout) -> Imposed {
    impose(lib, source, layout, |_, _| true).expect("拼版")
}

// ---- 看结果 ----

fn render(lib: &Library, bytes: &[u8], page: usize, scale: f32, flags: RenderFlags) -> Bitmap {
    let doc = Document::load_bytes(lib, bytes.to_vec(), None).expect("打开");
    doc.load_page(page)
        .expect("页")
        .render(RenderOptions {
            scale,
            flags,
            background: 0xFFFF_FFFF,
        })
        .expect("渲染")
}

fn white(pixel: [u8; 4]) -> bool {
    pixel[..3].iter().all(|channel| *channel > 250)
}

/// `[左, 上, 右, 下]`（像素）里不是白的像素有多少。
fn marked(bitmap: &Bitmap, [left, top, right, bottom]: [u32; 4]) -> usize {
    (top..bottom)
        .flat_map(|y| (left..right).map(move |x| (x, y)))
        .filter(|&(x, y)| !white(bitmap.pixel(x, y)))
        .count()
}

fn count(bitmap: &Bitmap, test: impl Fn([u8; 3]) -> bool) -> usize {
    (0..bitmap.height())
        .flat_map(|y| (0..bitmap.width()).map(move |x| (x, y)))
        .filter(|&(x, y)| {
            let [b, g, r, _] = bitmap.pixel(x, y);
            test([r, g, b])
        })
        .count()
}

/// 颜色鲜的（红、绿、蓝、品红），黑白灰不算。
fn colored([r, g, b]: [u8; 3]) -> bool {
    r.max(g).max(b) - r.min(g).min(b) > 96
}

/// 结果里某种 XObject 有几个。
fn xobjects(bytes: &[u8], subtype: &[u8]) -> usize {
    let pdf = PdfDocument::load(bytes.to_vec()).expect("解析");
    pdf.live_entries()
        .into_iter()
        .filter_map(|(number, ..)| pdf.object(number))
        .filter(|object| {
            matches!(object, PdfObject::Stream(stream)
                if stream.dict.get(b"Subtype").and_then(PdfObject::as_name) == Some(subtype))
        })
        .count()
}

/// 结果里登记的可选内容组个数。
fn groups(bytes: &[u8]) -> usize {
    let pdf = PdfDocument::load(bytes.to_vec()).expect("解析");
    let catalog = pdf.root().expect("目录");
    let Some(properties) = pdf.resolve(catalog.get(b"OCProperties")) else {
        return 0;
    };
    match pdf.resolve(properties.as_dict().and_then(|p| p.get(b"OCGs"))) {
        Some(PdfObject::Array(groups)) => groups.len(),
        _ => 0,
    }
}

/// 每个摆放的那一块和原页单独画出来一样（缩放、转 90° 以后），摆放外面是白的。版面要让摆放落在整像素上。
fn assert_like_originals(lib: &Library, source: &[u8], layout: &Layout) {
    let result = imposed(lib, source.to_vec(), layout);
    let original = Document::load_bytes(lib, source.to_vec(), None).expect("打开原文件");
    let sizes: Vec<[f32; 2]> = (0..original.page_count())
        .map(|index| {
            let page = original.page(index).expect("原页");
            [page.width(), page.height()]
        })
        .collect();
    let sequence = sheet::check(
        &layout.grid,
        layout.scale,
        layout.rotate,
        layout.repeat,
        &sizes,
    )
    .expect("版面");
    assert_eq!(result.pages, sequence.sheets());
    for index in 0..sequence.sheets() {
        let bitmap = render(lib, &result.bytes, index, K, RenderFlags::NONE);
        let [width, height] = layout.grid.sheet;
        assert_eq!(
            (bitmap.width(), bitmap.height()),
            ((width * K) as u32, (height * K) as u32)
        );
        let mut covered = Vec::new();
        for slot in sequence.on_sheet(index) {
            let cell = layout.grid.cell(slot.cell, layout.order);
            let placed =
                sheet::place(sizes[slot.page], cell, layout.scale, layout.rotate).expect("放得下");
            let [left, top, right, bottom] = placed.rect.map(|v| (v * K).round() as u32);
            covered.push([left, top, right, bottom]);
            let page = original.page(slot.page).expect("原页");
            let alone = page
                .render(RenderOptions {
                    scale: K * placed.scale,
                    ..RenderOptions::default()
                })
                .expect("渲染原页");
            let size = if placed.rotated {
                (alone.height(), alone.width())
            } else {
                (alone.width(), alone.height())
            };
            assert_eq!(
                (right - left, bottom - top),
                size,
                "第 {} 页",
                slot.page + 1
            );
            let mut different = 0;
            for y in 0..size.1 {
                for x in 0..size.0 {
                    // 逆时针转 90°：结果的 (x, y) 是原页的 (原宽 − 1 − y, x)
                    let expected = if placed.rotated {
                        alone.pixel(alone.width() - 1 - y, x)
                    } else {
                        alone.pixel(x, y)
                    };
                    let shown = bitmap.pixel(left + x, top + y);
                    if expected[..3]
                        .iter()
                        .zip(&shown[..3])
                        .any(|(a, b)| a.abs_diff(*b) > 64)
                    {
                        different += 1;
                    }
                }
            }
            assert!(
                different * 500 <= size.0 * size.1,
                "第 {} 页（转了 {}、{} 倍）有 {different} 个像素不一样",
                slot.page + 1,
                placed.rotated,
                placed.scale
            );
            assert!(marked(&alone, [0, 0, alone.width(), alone.height()]) > 500);
        }
        // 摆放外面（留一个像素的抗锯齿）什么都没有
        let outside = (0..bitmap.height())
            .flat_map(|y| (0..bitmap.width()).map(move |x| (x, y)))
            .filter(|&(x, y)| {
                !covered
                    .iter()
                    .any(|&[l, t, r, b]| x + 1 >= l && x < r + 1 && y + 1 >= t && y < b + 1)
            })
            .filter(|&(x, y)| !white(bitmap.pixel(x, y)))
            .count();
        assert_eq!(outside, 0, "第 {index} 张纸的格子外面有东西");
    }
}

// ---- 协议里的版面 ----

#[test]
fn the_protocol_layout_is_carried_over_field_by_field() {
    let asked = ImposeLayout {
        sheet: [100.0, 200.0],
        cols: 7,
        rows: 8,
        margins: SplitMargins {
            top: 1.0,
            right: 2.0,
            bottom: 3.0,
            left: 4.0,
        },
        gaps: [5.0, 6.0],
        scale: ImposeScale::Fit,
        rotate: false,
        copies: 9,
        fill: true,
        start: 10,
        order: ImposeOrder::Down,
        borders: true,
        annotations: false,
    };
    assert_eq!(
        Layout::from(&asked),
        Layout {
            grid: Grid {
                sheet: [100.0, 200.0],
                cols: 7,
                rows: 8,
                margins: Margins {
                    top: 1.0,
                    right: 2.0,
                    bottom: 3.0,
                    left: 4.0,
                },
                gaps: [5.0, 6.0],
            },
            scale: Scale::Fit,
            rotate: false,
            repeat: Repeat {
                copies: 9,
                fill: true,
                start: 10,
            },
            order: Order::Down,
            borders: true,
            annotations: false,
        }
    );
    let other = ImposeLayout {
        scale: ImposeScale::Actual,
        rotate: true,
        fill: false,
        order: ImposeOrder::Across,
        borders: false,
        annotations: true,
        ..asked
    };
    let converted = Layout::from(&other);
    assert_eq!(converted.scale, Scale::Actual);
    assert_eq!(converted.order, Order::Across);
    assert!(converted.rotate && converted.annotations);
    assert!(!converted.borders && !converted.repeat.fill);
}

// ---- 版面例子 ----

fn number(value: &serde_json::Value) -> f32 {
    value.as_f64().expect("数") as f32
}

fn pair(value: &serde_json::Value) -> [f32; 2] {
    [number(&value[0]), number(&value[1])]
}

fn integer(value: &serde_json::Value) -> u32 {
    u32::try_from(value.as_u64().expect("非负整数")).expect("u32")
}

fn read_layout(value: &serde_json::Value) -> Layout {
    let margins = &value["margins"];
    let scale = match value["scale"].as_str() {
        Some("actual") => Scale::Actual,
        Some("fit") => Scale::Fit,
        other => panic!("scale {other:?}"),
    };
    let order = match value["order"].as_str() {
        Some("across") => Order::Across,
        Some("down") => Order::Down,
        other => panic!("order {other:?}"),
    };
    Layout {
        grid: Grid {
            sheet: pair(&value["sheet"]),
            cols: integer(&value["cols"]),
            rows: integer(&value["rows"]),
            margins: Margins {
                top: number(&margins["top"]),
                right: number(&margins["right"]),
                bottom: number(&margins["bottom"]),
                left: number(&margins["left"]),
            },
            gaps: pair(&value["gaps"]),
        },
        scale,
        rotate: value["rotate"].as_bool().expect("rotate"),
        repeat: Repeat {
            copies: integer(&value["copies"]),
            fill: value["fill"].as_bool().expect("fill"),
            start: integer(&value["start"]),
        },
        order,
        borders: value["borders"].as_bool().expect("borders"),
        annotations: value["annotations"].as_bool().expect("annotations"),
    }
}

/// 例子里写的问题种类。
fn kind(error: &SheetError) -> &'static str {
    match error {
        SheetError::NoPages => "noPages",
        SheetError::Paper => "paper",
        SheetError::Grid => "grid",
        SheetError::Margins => "margins",
        SheetError::Gaps => "gaps",
        SheetError::Copies => "copies",
        SheetError::Start { .. } => "start",
        SheetError::CellTooSmall { .. } => "cellTooSmall",
        SheetError::PageSize { .. } => "pageSize",
        SheetError::DoesNotFit { .. } => "doesNotFit",
        SheetError::TooMany { .. } => "tooMany",
    }
}

#[test]
fn every_layout_case_comes_out_as_written() {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../tests/impose/layout-cases.json"
    );
    let text = std::fs::read_to_string(path).expect("读版面例子");
    let file: serde_json::Value = serde_json::from_str(&text).expect("版面例子是 JSON");
    let cases = file["cases"].as_array().expect("cases");
    assert!(cases.len() >= 25);
    for case in cases {
        let name = case["name"].as_str().expect("name");
        let layout = read_layout(&case["layout"]);
        let pages: Vec<[f32; 2]> = case["pages"]
            .as_array()
            .expect("pages")
            .iter()
            .map(pair)
            .collect();
        let expect = &case["expect"];
        let result = sheet::check(
            &layout.grid,
            layout.scale,
            layout.rotate,
            layout.repeat,
            &pages,
        );
        if let Some(problem) = expect["problem"].as_str() {
            let error = result.expect_err(name);
            assert_eq!(kind(&error), problem, "{name}");
            assert_eq!(
                error.to_string(),
                expect["message"].as_str().unwrap(),
                "{name}"
            );
            continue;
        }
        let sequence = result.unwrap_or_else(|error| panic!("{name}: {error}"));
        let close = |a: f32, b: f32, tolerance: f32| (a - b).abs() <= tolerance;
        let size = layout.grid.cell_size();
        assert!(
            close(size[0], number(&expect["cell"][0]), 0.01)
                && close(size[1], number(&expect["cell"][1]), 0.01),
            "{name}: {size:?}"
        );
        assert_eq!(sequence.len(), integer(&expect["total"]) as usize, "{name}");
        assert_eq!(
            sequence.sheets(),
            integer(&expect["sheets"]) as usize,
            "{name}"
        );
        let placements = expect["placements"].as_array().expect("placements");
        assert!(!placements.is_empty(), "{name}");
        for (index, expected) in placements.iter().enumerate() {
            let slot = sequence.slot(index).expect(name);
            assert_eq!(
                (slot.sheet, slot.cell, slot.page),
                (
                    integer(&expected["sheet"]) as usize,
                    integer(&expected["cell"]),
                    integer(&expected["page"]) as usize
                ),
                "{name} 第 {index} 个"
            );
            let cell = layout.grid.cell(slot.cell, layout.order);
            let placed =
                sheet::place(pages[slot.page], cell, layout.scale, layout.rotate).expect("放得下");
            for (side, value) in placed.rect.iter().enumerate() {
                assert!(
                    close(*value, number(&expected["rect"][side]), 0.01),
                    "{name} 第 {index} 个: {:?}",
                    placed.rect
                );
            }
            assert_eq!(
                Some(placed.rotated),
                expected["rotated"].as_bool(),
                "{name}"
            );
            assert!(
                close(placed.scale, number(&expected["scale"]), 0.0001),
                "{name} 第 {index} 个: {} 倍",
                placed.scale
            );
        }
        // 按张取和按序号取是一回事
        let by_sheet: Vec<_> = (0..sequence.sheets())
            .flat_map(|sheet| sequence.on_sheet(sheet))
            .collect();
        let by_index: Vec<_> = (0..sequence.len())
            .filter_map(|index| sequence.slot(index))
            .collect();
        assert_eq!(by_sheet, by_index, "{name}");
    }
}

// ---- 画得和原页一样 ----

#[test]
fn each_cell_looks_like_its_page_whatever_its_boxes_and_rotation() {
    with_lib(|lib| {
        // 页面显示出来都是 200×150 的横页：直接放、三种 /Rotate、MediaBox 原点偏了、CropBox、UserUnit
        let source = pdf(
            "",
            &[
                ("/MediaBox [0 0 200 150]", marks(0.0, 0.0, 200.0, 150.0)),
                (
                    "/MediaBox [0 0 150 200] /Rotate 90",
                    marks(0.0, 0.0, 150.0, 200.0),
                ),
                (
                    "/MediaBox [0 0 200 150] /Rotate 180",
                    marks(0.0, 0.0, 200.0, 150.0),
                ),
                (
                    "/MediaBox [0 0 150 200] /Rotate 270",
                    marks(0.0, 0.0, 150.0, 200.0),
                ),
                (
                    "/MediaBox [-60 40 140 190]",
                    marks(-60.0, 40.0, 200.0, 150.0),
                ),
                (
                    "/MediaBox [0 0 300 300] /CropBox [50 60 250 210]",
                    marks(50.0, 60.0, 200.0, 150.0),
                ),
                (
                    "/MediaBox [0 0 200 150] /UserUnit 2",
                    marks(0.0, 0.0, 200.0, 150.0),
                ),
            ],
        );
        let doc = Document::load_bytes(lib, source.clone(), None).unwrap();
        for index in 0..doc.page_count() {
            assert_eq!(
                doc.page_size(index).unwrap(),
                (200.0, 150.0),
                "第 {index} 页"
            );
        }
        assert_like_originals(lib, &source, &layout([400.0, 600.0], 2, 4));
    });
}

#[test]
fn pages_turned_and_scaled_to_fit_look_like_their_originals() {
    with_lib(|lib| {
        let source = pdf(
            "",
            &[
                // 横页进竖格：转 90°，倍数 1、缩小一半
                ("/MediaBox [0 0 300 200]", marks(0.0, 0.0, 300.0, 200.0)),
                ("/MediaBox [0 0 600 400]", marks(0.0, 0.0, 600.0, 400.0)),
                // 竖页：放大一倍；正方形：不转
                ("/MediaBox [0 0 100 150]", marks(0.0, 0.0, 100.0, 150.0)),
                ("/MediaBox [0 0 100 100]", marks(0.0, 0.0, 100.0, 100.0)),
                // 页面本身转过、显示成横的，拼版时再转
                (
                    "/MediaBox [0 0 200 300] /Rotate 90",
                    marks(0.0, 0.0, 200.0, 300.0),
                ),
            ],
        );
        let fit = Layout {
            scale: Scale::Fit,
            ..layout([600.0, 600.0], 3, 2)
        };
        assert_like_originals(lib, &source, &fit);
        // 实际大小、先竖后横、每页两份、从第二格开始
        let copies = Layout {
            repeat: Repeat {
                copies: 2,
                fill: false,
                start: 1,
            },
            order: Order::Down,
            ..layout([400.0, 600.0], 2, 2)
        };
        let small = pdf(
            "",
            &[
                ("/MediaBox [0 0 300 200]", marks(0.0, 0.0, 300.0, 200.0)),
                ("/MediaBox [0 0 100 150]", marks(0.0, 0.0, 100.0, 150.0)),
            ],
        );
        assert_like_originals(lib, &small, &copies);
    });
}

#[test]
fn borders_go_round_the_used_cells_only() {
    with_lib(|lib| {
        let square = || {
            (
                "/MediaBox [0 0 100 100]",
                "1 0 0 rg 40 40 20 20 re f".to_owned(),
            )
        };
        let source = pdf("", &[square(), square(), square()]);
        let bordered = Layout {
            borders: true,
            ..layout([400.0, 300.0], 2, 2)
        };
        // 每 pt 4 个像素，0.25 pt 的线正好一个像素宽
        let shot = |layout: &Layout| {
            let result = imposed(lib, source.clone(), layout);
            render(lib, &result.bytes, 0, 4.0, RenderFlags::NONE)
        };
        let drawn = shot(&bordered);
        // 第 1、2 格之间，第 1、3 格之间，第 2 格的右边，第 3 格的左边和下边
        for [left, top, right, bottom] in [
            [798, 100, 802, 500],
            [100, 598, 700, 602],
            [1598, 100, 1600, 500],
            [0, 700, 2, 1100],
            [100, 1198, 700, 1200],
        ] {
            let pixels = marked(&drawn, [left, top, right, bottom]);
            let length = (right - left).max(bottom - top) as usize;
            assert!(
                pixels >= length,
                "{:?}: {pixels}",
                [left, top, right, bottom]
            );
        }
        // 第 4 格空着：右边、下边没有框
        assert_eq!(marked(&drawn, [1598, 700, 1600, 1100]), 0);
        assert_eq!(marked(&drawn, [900, 1198, 1500, 1200]), 0);
        // 框里面没有别的
        assert_eq!(marked(&drawn, [20, 20, 150, 500]), 0);
        // 不勾就没有框
        let plain = shot(&layout([400.0, 300.0], 2, 2));
        assert_eq!(marked(&plain, [798, 100, 802, 500]), 0);
        assert_eq!(marked(&plain, [100, 598, 700, 602]), 0);
    });
}

// ---- 批注和表单域 ----

/// 200×200 的一页：内容是左上的红方块。一个没有外观流的文本框（值 HELLO）；带外观流的蓝方框批注（打印）、
/// 设了不打印的和隐藏的黑方框批注各一个；一个没有外观流的高亮、一个带外观流的文字批注（都打印）。
fn annotated() -> Vec<u8> {
    let square = |rect: &str, flags: u32, appearance: u32| {
        format!(
            "<< /Type /Annot /Subtype /Square /Rect [{rect}] /F {flags} \
             /AP << /N {appearance} 0 R >> >>"
        )
    };
    assemble(&[
        "<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [5 0 R] /DA (/Helv 0 Tf 0 g) \
         /DR << /Font << /Helv 10 0 R >> >> >> >>"
            .to_owned(),
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned(),
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << >> /Contents 4 0 R \
         /Annots [5 0 R 6 0 R 7 0 R 8 0 R 9 0 R 13 0 R] >>"
            .to_owned(),
        stream("", "1 0 0 rg 10 150 30 30 re f"),
        "<< /Type /Annot /Subtype /Widget /FT /Tx /T (b) /Rect [10 90 190 120] /F 4 /V (HELLO) \
         /DA (/Helv 18 Tf 0 g) >>"
            .to_owned(),
        square("50 150 80 180", 4, 11),
        square("90 150 120 180", 0, 12),
        square("130 150 160 180", 6, 12),
        "<< /Type /Annot /Subtype /Highlight /Rect [10 40 80 60] /F 4 /C [1 1 0] \
         /QuadPoints [10 60 80 60 10 40 80 40] >>"
            .to_owned(),
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>"
            .to_owned(),
        stream(
            "/Type /XObject /Subtype /Form /BBox [0 0 30 30]",
            "0 0 1 rg 0 0 30 30 re f",
        ),
        stream(
            "/Type /XObject /Subtype /Form /BBox [0 0 30 30]",
            "0 g 0 0 30 30 re f",
        ),
        "<< /Type /Annot /Subtype /FreeText /Rect [100 30 190 60] /F 4 /Contents (NOTE) \
         /DA (/F1 14 Tf 0 g) /AP << /N 14 0 R >> >>"
            .to_owned(),
        stream(
            "/Type /XObject /Subtype /Form /BBox [0 0 90 30] \
             /Resources << /Font << /F1 10 0 R >> >>",
            "BT /F1 14 Tf 0 g 4 10 Td (NOTE) Tj ET",
        ),
    ])
}

#[test]
fn printable_annotations_and_filled_fields_are_drawn_into_the_pages() {
    with_lib(|lib| {
        // 照实际的做法：任务进程读的是编辑进程写出来的快照
        let doc = Document::load_bytes(lib, annotated(), None).unwrap();
        let session = Session::from_document(lib, doc);
        let snapshot = session.extract_pages_for_print(&[0]).unwrap();
        // 用户空间的 [左, 下, 右, 上] 在左边那一格里的像素
        let at = |[left, bottom, right, top]: [u32; 4]| [left, 200 - top, right, 200 - bottom];
        let drawn = |annotations: bool| {
            let choice = Layout {
                annotations,
                ..layout([400.0, 200.0], 2, 1)
            };
            let result = imposed(lib, snapshot.clone(), &choice);
            let pdf = PdfDocument::load(result.bytes.clone()).unwrap();
            for page in walk_pages(&pdf).into_iter().flatten() {
                assert!(page.dict.get(b"Annots").is_none(), "结果里没有批注");
            }
            assert!(pdf.root().unwrap().get(b"AcroForm").is_none());
            // 按打印画一页，不画批注：画进内容里的才看得到
            render(lib, &result.bytes, 0, 1.0, RenderFlags::PRINTING)
        };
        let (red, text) = ([10, 150, 40, 180], [10, 90, 190, 120]);
        let (square, highlight) = ([50, 150, 80, 180], [10, 40, 80, 60]);
        let note = [100, 30, 190, 60];
        let (no_print, hidden) = ([90, 150, 120, 180], [130, 150, 160, 180]);

        let with = drawn(true);
        for region in [red, text, square, highlight, note] {
            assert!(marked(&with, at(region)) > 50, "{region:?}");
        }
        for region in [no_print, hidden] {
            assert_eq!(marked(&with, at(region)), 0, "{region:?}");
        }
        let without = drawn(false);
        assert!(marked(&without, at(red)) > 50);
        for region in [text, square, highlight, note, no_print, hidden] {
            assert_eq!(marked(&without, at(region)), 0, "{region:?}");
        }
    });
}

#[test]
fn annotations_moved_or_deleted_in_this_session_come_out_that_way() {
    with_lib(|lib| {
        let doc = Document::load_bytes(lib, annotated(), None).unwrap();
        let mut session = Session::from_document(lib, doc);
        // 编号是在 /Annots 里的先后：蓝方框是 1，高亮是 4
        session.move_annots(0, &[1], (90.0, -30.0)).unwrap();
        session.delete_annots(0, &[4]).unwrap();
        let snapshot = session.extract_pages_for_print(&[0]).unwrap();
        let choice = Layout {
            annotations: true,
            ..layout([400.0, 200.0], 2, 1)
        };
        let result = imposed(lib, snapshot, &choice);
        let shot = render(lib, &result.bytes, 0, 1.0, RenderFlags::PRINTING);
        let at = |[left, bottom, right, top]: [u32; 4]| [left, 200 - top, right, 200 - bottom];
        assert_eq!(marked(&shot, at([50, 150, 80, 180])), 0, "原来的地方没有了");
        assert_eq!(marked(&shot, at([140, 120, 170, 150])), 30 * 30, "在新位置");
        assert_eq!(marked(&shot, at([10, 40, 80, 60])), 0, "删掉的高亮");
    });
}

#[test]
fn pages_keep_their_size_when_annotations_are_drawn_in() {
    with_lib(|lib| {
        // MediaBox 从页树继承的页、CropBox 超出 MediaBox 的页：PDFium 压平时改页面框，不能让页面变样
        let annotation = "<< /Type /Annot /Subtype /Square /Rect [150 100 180 130] /F 4 \
                          /AP << /N 9 0 R >> >>";
        let source = assemble(&[
            "<< /Type /Catalog /Pages 2 0 R >>".to_owned(),
            "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 /MediaBox [0 0 200 150] >>".to_owned(),
            "<< /Type /Page /Parent 2 0 R /Resources << >> /Contents 5 0 R /Annots [7 0 R] >>"
                .to_owned(),
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 150] /CropBox [-50 -50 250 200] \
             /Resources << >> /Contents 6 0 R /Annots [8 0 R] >>"
                .to_owned(),
            stream("", "1 0 0 rg 10 10 40 30 re f"),
            stream("", "1 0 0 rg 10 10 40 30 re f"),
            annotation.to_owned(),
            annotation.to_owned(),
            stream(
                "/Type /XObject /Subtype /Form /BBox [0 0 30 30]",
                "0 0 1 rg 0 0 30 30 re f",
            ),
        ]);
        let choice = Layout {
            annotations: true,
            ..layout([400.0, 150.0], 2, 1)
        };
        let result = imposed(lib, source, &choice);
        let shot = render(lib, &result.bytes, 0, 1.0, RenderFlags::NONE);
        for left in [0, 200] {
            let red = [left + 10, 110, left + 50, 140];
            let blue = [left + 150, 20, left + 180, 50];
            assert_eq!(marked(&shot, red), 40 * 30, "红方块在原处");
            assert_eq!(marked(&shot, blue), 30 * 30, "批注在原处");
        }
        assert_eq!(marked(&shot, [0, 0, 400, 150]), 2 * (40 * 30 + 30 * 30));
    });
}

#[test]
fn annotations_on_rotated_pages_stay_where_they_show() {
    with_lib(|lib| {
        // 页面框偏了原点、转过 90° 的页，上面一个带外观流的批注
        let source = assemble(&[
            "<< /Type /Catalog /Pages 2 0 R >>".to_owned(),
            "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned(),
            "<< /Type /Page /Parent 2 0 R /MediaBox [10 20 160 220] /Rotate 90 /Resources << >> \
             /Contents 4 0 R /Annots [5 0 R] >>"
                .to_owned(),
            stream("", "1 0 0 rg 20 30 40 20 re f"),
            "<< /Type /Annot /Subtype /Square /Rect [30 150 70 210] /F 4 /AP << /N 6 0 R >> >>"
                .to_owned(),
            stream(
                "/Type /XObject /Subtype /Form /BBox [0 0 40 60]",
                "0 0 1 rg 0 0 40 20 re f",
            ),
        ]);
        let choice = Layout {
            annotations: true,
            ..layout([200.0, 150.0], 1, 1)
        };
        let result = imposed(lib, source.clone(), &choice);
        let shown = render(lib, &source, 0, 1.0, RenderFlags::ANNOT);
        let shot = render(lib, &result.bytes, 0, 1.0, RenderFlags::NONE);
        assert_eq!(
            (shot.width(), shot.height()),
            (shown.width(), shown.height())
        );
        let different = (0..shot.height())
            .flat_map(|y| (0..shot.width()).map(move |x| (x, y)))
            .filter(|&(x, y)| shot.pixel(x, y)[..3] != shown.pixel(x, y)[..3])
            .count();
        assert_eq!(different, 0);
        assert!(count(&shot, colored) >= 40 * 20 * 2);
    });
}

// ---- 不打印的内容、套打底图 ----

#[test]
fn hidden_from_print_content_stays_off_the_paper() {
    with_lib(|lib| {
        let doc = Document::load_bytes(lib, three_things(), None).unwrap();
        let mut session = Session::from_document(lib, doc);
        let ids: Vec<_> = session.objects(0).unwrap().iter().map(|o| o.id).collect();
        session
            .set_meta_with_print(&[ids[0], ids[2]], None, None, Some(true))
            .unwrap();
        let snapshot = session.extract_pages(&[0]).unwrap();
        let result = imposed(lib, snapshot, &layout([400.0, 200.0], 2, 1));
        let magenta = |[r, g, b]: [u8; 3]| r > 150 && g < 90 && b > 150;
        let red = |[r, g, b]: [u8; 3]| r > 180 && g < 90 && b < 90;
        let blue = |[r, g, b]: [u8; 3]| r < 90 && g < 90 && b > 180;
        let screen = render(lib, &result.bytes, 0, 1.0, RenderFlags::NONE);
        let paper = render(lib, &result.bytes, 0, 1.0, RenderFlags::PRINTING);
        assert!(count(&screen, red) > 500 && count(&screen, magenta) > 100);
        assert_eq!(count(&paper, red), 0, "打印时不出来");
        assert_eq!(count(&paper, magenta), 0, "打印时不出来");
        assert!(count(&paper, blue) > 500);
        assert_eq!(groups(&result.bytes), 1);
    });
}

#[test]
fn the_overlay_backdrop_stays_off_the_paper() {
    with_lib(|lib| {
        let source = pdf(
            "",
            &[(
                "/MediaBox [0 0 200 300]",
                "1 0 0 rg 20 200 60 60 re f 0 0 1 rg 120 20 60 60 re f".to_owned(),
            )],
        );
        let base = Base::open(lib, source).expect("打开底图");
        let preview = base.preview(0, 100).expect("预览");
        let cut = BaseCut {
            page: 0,
            crop: [0.0, 0.0, preview.page_width, preview.page_height],
            scale: 1.0,
        };
        let made = overlay::create(lib, &base, &cut).expect("套打文档");
        let doc = Document::load_bytes(lib, made, None).unwrap();
        let session = Session::from_document(lib, doc);
        let snapshot = session.extract_pages(&[0]).unwrap();
        let result = imposed(lib, snapshot, &layout([400.0, 300.0], 2, 1));
        let screen = render(lib, &result.bytes, 0, 1.0, RenderFlags::ANNOT);
        let flags = RenderFlags::PRINTING.union(RenderFlags::ANNOT);
        let paper = render(lib, &result.bytes, 0, 2.0, flags);
        assert!(count(&screen, colored) > 1000, "屏幕上看得见底图");
        assert_eq!(count(&paper, colored), 0, "打印不出底图");
        assert_eq!(groups(&result.bytes), 1);
    });
}

// ---- 原文档自己的图层 ----

/// 200×200 的一页，`groups` 是图层字典（对象号从 5 起）。第 k 个图层里画一个 20×20 的黑方块，从左往右排（[`shown`]
/// 按这个位置看）；`config` 是 `/OCProperties` 的 `/D`。
fn layered(groups: &[&str], config: &str) -> Vec<u8> {
    let names: String = (0..groups.len())
        .map(|k| format!("/L{k} {} 0 R ", 5 + k))
        .collect();
    let listed: String = (0..groups.len())
        .map(|k| format!("{} 0 R ", 5 + k))
        .collect();
    let content: String = (0..groups.len())
        .map(|k| format!("/OC /L{k} BDC 0 g {} 90 20 20 re f EMC ", 10 + 30 * k))
        .collect();
    let mut objects = vec![
        format!(
            "<< /Type /Catalog /Pages 2 0 R /OCProperties << /OCGs [{listed}] /D << {config} >> >> >>"
        ),
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned(),
        format!(
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Properties \
             << {names}>> >> /Contents 4 0 R >>"
        ),
        stream("", &content),
    ];
    objects.extend(groups.iter().map(|&group| group.to_owned()));
    assemble(&objects)
}

/// [`layered`] 的每个方块画出来没有。
fn shown(lib: &Library, bytes: &[u8], count: usize, flags: RenderFlags) -> Vec<bool> {
    let bitmap = render(lib, bytes, 0, 1.0, flags);
    (0..count)
        .map(|k| !white(bitmap.pixel(20 + 30 * k as u32, 100)))
        .collect()
}

/// 拼成和原页一样大的一张（原样大小），屏幕上、打印出来都和原页一样。返回原页的样子。
fn assert_layers_like_original(lib: &Library, source: Vec<u8>, count: usize) -> [Vec<bool>; 2] {
    let result = imposed(lib, source.clone(), &layout([200.0, 200.0], 1, 1));
    [RenderFlags::NONE, RenderFlags::PRINTING].map(|flags| {
        let original = shown(lib, &source, count, flags);
        assert_eq!(
            shown(lib, &result.bytes, count, flags),
            original,
            "{flags:?}"
        );
        original
    })
}

fn layer(name: &str, extra: &str) -> String {
    format!("<< /Type /OCG /Name ({name}) {extra} >>")
}

#[test]
fn layers_off_in_the_original_stay_off() {
    with_lib(|lib| {
        let groups = [
            layer("关着", ""),
            layer("只打印", "/Usage << /Print << /PrintState /ON >> >>"),
            layer(
                "只在屏幕上",
                "/Usage << /View << /ViewState /ON >> /Print << /PrintState /OFF >> >>",
            ),
            layer("自己说不显示", "/Usage << /View << /ViewState /OFF >> >>"),
            layer("开着", ""),
        ];
        let groups: Vec<&str> = groups.iter().map(String::as_str).collect();
        let source = layered(
            &groups,
            "/OFF [5 0 R 6 0 R] /AS [<< /Event /View /OCGs [6 0 R 7 0 R] /Category [/View] >> \
             << /Event /Print /OCGs [6 0 R 7 0 R] /Category [/Print] >>]",
        );
        let [screen, paper] = assert_layers_like_original(lib, source, 5);
        assert_eq!(screen, [false, false, true, false, true]);
        assert_eq!(paper, [false, true, false, false, true]);
    });
}

#[test]
fn a_base_state_of_off_is_kept() {
    with_lib(|lib| {
        let groups = [layer("甲", ""), layer("乙", "")];
        let source = layered(&[&groups[0], &groups[1]], "/BaseState /OFF /ON [5 0 R]");
        let [screen, _] = assert_layers_like_original(lib, source, 2);
        assert_eq!(screen, [true, false]);
    });
}

#[test]
fn a_layer_used_by_several_pages_and_by_forms_is_listed_once() {
    with_lib(|lib| {
        // 两页都用同一个关着的图层：第一页直接用，第二页用的是带 /OC 的 Form 和指着它的成员字典
        let square = "0 g 90 90 20 20 re f";
        let source = assemble(&[
            "<< /Type /Catalog /Pages 2 0 R /OCProperties << /OCGs [8 0 R] /D << /OFF [8 0 R] \
             /Order [(图层) 8 0 R] >> >> >>"
                .to_owned(),
            "<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>".to_owned(),
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Properties \
             << /L 8 0 R >> >> /Contents 4 0 R >>"
                .to_owned(),
            stream("", &format!("/OC /L BDC {square} EMC 0 g 10 10 20 20 re f")),
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /XObject \
             << /Fm 7 0 R >> /Properties << /M << /Type /OCMD /OCGs [8 0 R] >> >> >> \
             /Contents 6 0 R >>"
                .to_owned(),
            stream("", "/Fm Do /OC /M BDC 0 g 10 10 20 20 re f EMC"),
            stream(
                "/Type /XObject /Subtype /Form /BBox [0 0 200 200] /OC 8 0 R",
                square,
            ),
            layer("水印", ""),
        ]);
        let result = imposed(lib, source, &layout([400.0, 200.0], 2, 1));
        for flags in [RenderFlags::NONE, RenderFlags::PRINTING] {
            let bitmap = render(lib, &result.bytes, 0, 1.0, flags);
            assert!(white(bitmap.pixel(100, 100)), "第一页里图层的内容");
            assert!(white(bitmap.pixel(300, 100)), "带 /OC 的 Form");
            assert!(white(bitmap.pixel(220, 180)), "成员字典指着的内容");
            assert!(!white(bitmap.pixel(20, 180)), "图层外面的内容");
        }
        assert_eq!(groups(&result.bytes), 1);
    });
}

#[test]
fn third_party_layers_and_our_own_no_print_content_are_both_kept() {
    with_lib(|lib| {
        // 关着的第三方图层里一个黑方块，外面一个红方块设成不打印
        let source = assemble(&[
            "<< /Type /Catalog /Pages 2 0 R /OCProperties << /OCGs [5 0 R] /D << /OFF [5 0 R] >> \
             >> >>"
                .to_owned(),
            "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned(),
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Properties \
             << /L 5 0 R >> >> /Contents 4 0 R >>"
                .to_owned(),
            stream(
                "",
                "/OC /L BDC 0 g 10 90 20 20 re f EMC q 1 0 0 rg 100 90 20 20 re f Q",
            ),
            layer("关着", ""),
        ]);
        let doc = Document::load_bytes(lib, source, None).unwrap();
        let mut session = Session::from_document(lib, doc);
        let ids: Vec<_> = session.objects(0).unwrap().iter().map(|o| o.id).collect();
        assert_eq!(ids.len(), 2);
        session
            .set_meta_with_print(&ids[1..], None, None, Some(true))
            .unwrap();
        // 存盘的样子：目录里原有的图层和我们的不打印图层都在
        let saved = session.save_full().unwrap().bytes.to_vec();
        assert_eq!(groups(&saved), 2);
        let result = imposed(lib, saved, &layout([200.0, 200.0], 1, 1));
        assert_eq!(groups(&result.bytes), 2, "不重复登记");
        let screen = render(lib, &result.bytes, 0, 1.0, RenderFlags::NONE);
        let paper = render(lib, &result.bytes, 0, 1.0, RenderFlags::PRINTING);
        assert!(white(screen.pixel(20, 100)) && white(paper.pixel(20, 100)));
        assert!(!white(screen.pixel(110, 100)), "屏幕上看得见不打印的方块");
        assert!(white(paper.pixel(110, 100)), "打印时不出来");
    });
}

#[test]
fn documents_without_layers_get_no_layer_settings() {
    with_lib(|lib| {
        let result = imposed(lib, three_things(), &layout([200.0, 200.0], 1, 1));
        assert!(
            !result
                .bytes
                .windows(b"OCProperties".len())
                .any(|window| window == b"OCProperties")
        );
    });
}

// ---- 只存一份 ----

/// `pages` 页，每页都画同一张图、同一个固定内容的 Form，另有自己的一行字。图的数据不好压缩。
fn shared_resources(pages: usize) -> Vec<u8> {
    let mut seed = 7_u32;
    let pixels: String = (0..100 * 100)
        .map(|_| {
            seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12345);
            format!("{:02x}", (seed >> 16) & 0xFF)
        })
        .collect();
    let mut objects = vec![
        "<< /Type /Catalog /Pages 2 0 R >>".to_owned(),
        String::new(),
        stream(
            "/Type /XObject /Subtype /Image /Width 100 /Height 100 /ColorSpace /DeviceGray \
             /BitsPerComponent 8 /Filter /ASCIIHexDecode",
            &pixels,
        ),
        stream(
            "/Type /XObject /Subtype /Form /BBox [0 0 200 150]",
            "0 g 5 5 190 2 re f",
        ),
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>"
            .to_owned(),
    ];
    let resources = "<< /Font << /F1 5 0 R >> /XObject << /Im 3 0 R /Fm 4 0 R >> >>";
    let mut kids = Vec::new();
    for page in 0..pages {
        let number = objects.len() + 1;
        kids.push(format!("{number} 0 R"));
        objects.push(format!(
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 150] /Resources {resources} \
             /Contents {} 0 R >>",
            number + 1
        ));
        objects.push(stream(
            "",
            &format!(
                "q 100 0 0 100 10 20 cm /Im Do Q /Fm Do BT /F1 12 Tf 120 30 Td (NO {page}) Tj ET"
            ),
        ));
    }
    objects[1] = format!(
        "<< /Type /Pages /Kids [{}] /Count {pages} >>",
        kids.join(" ")
    );
    assemble(&objects)
}

#[test]
fn shared_images_and_forms_are_stored_once_however_many_pages_use_them() {
    with_lib(|lib| {
        let source = shared_resources(40);
        let choice = layout([600.0, 600.0], 3, 4);
        let result = imposed(lib, source.clone(), &choice);
        assert_eq!(result.pages, 4);
        assert_eq!(xobjects(&result.bytes, b"Image"), 1, "图只有一份");
        // 每页一个 Form，加上共用的那一个
        assert_eq!(xobjects(&result.bytes, b"Form"), 41);
        assert!(
            result.bytes.len() < source.len() + 40 * 1024,
            "源 {} 字节，结果 {} 字节",
            source.len(),
            result.bytes.len()
        );
        assert_like_originals(lib, &source, &choice);
    });
}

#[test]
fn copies_made_by_page_extraction_are_stored_once() {
    with_lib(|lib| {
        let original = shared_resources(40);
        let doc = Document::load_bytes(lib, original.clone(), None).expect("打开");
        // 界面走的就是这一步：`page.extract` 一页一页导出，共用的图和 Form 每页各带一份
        let pages: Vec<usize> = (0..40).collect();
        let snapshot = Session::from_document(lib, doc)
            .extract_pages(&pages)
            .expect("导出");
        assert_eq!(xobjects(&snapshot, b"Image"), 40);
        let choice = layout([600.0, 600.0], 3, 4);
        let result = imposed(lib, snapshot, &choice);
        assert_eq!(xobjects(&result.bytes, b"Image"), 1, "图并成一份");
        assert_eq!(xobjects(&result.bytes, b"Form"), 41);
        assert!(
            result.bytes.len() < original.len() + 40 * 1024,
            "源 {} 字节，结果 {} 字节",
            original.len(),
            result.bytes.len()
        );
        assert_like_originals(lib, &original, &choice);
    });
}

#[test]
fn every_copy_of_a_page_uses_the_same_form() {
    with_lib(|lib| {
        let source = shared_resources(2);
        let fill = Layout {
            repeat: Repeat {
                copies: 1,
                fill: true,
                start: 0,
            },
            ..layout([600.0, 600.0], 3, 4)
        };
        let result = imposed(lib, source.clone(), &fill);
        assert_eq!(result.pages, 2);
        assert_eq!(xobjects(&result.bytes, b"Form"), 3, "两页各一个，加共用的");
        assert_eq!(xobjects(&result.bytes, b"Image"), 1);
        let single = imposed(lib, source, &layout([600.0, 600.0], 3, 4));
        // 铺满一张只多出每个摆放一行内容
        assert!(
            result.bytes.len() < single.bytes.len() + 4096,
            "{} {}",
            result.bytes.len(),
            single.bytes.len()
        );
        let shot = render(lib, &result.bytes, 1, 1.0, RenderFlags::NONE);
        for row in 0..4 {
            for column in 0..3 {
                let cell = [column * 200, row * 150, column * 200 + 200, row * 150 + 150];
                assert!(marked(&shot, cell) > 1000, "第 {row} 行第 {column} 列");
            }
        }
    });
}

// ---- 别的 ----

#[test]
fn blank_pages_keep_their_cells() {
    with_lib(|lib| {
        // 第 2 页没有内容流
        let source = assemble(&[
            "<< /Type /Catalog /Pages 2 0 R >>".to_owned(),
            "<< /Type /Pages /Kids [3 0 R 4 0 R 5 0 R] /Count 3 /MediaBox [0 0 100 100] >>"
                .to_owned(),
            "<< /Type /Page /Parent 2 0 R /Contents 6 0 R >>".to_owned(),
            "<< /Type /Page /Parent 2 0 R >>".to_owned(),
            "<< /Type /Page /Parent 2 0 R /Contents 6 0 R >>".to_owned(),
            stream("", "1 0 0 rg 40 40 20 20 re f"),
        ]);
        let result = imposed(lib, source, &layout([300.0, 100.0], 3, 1));
        assert_eq!(result.pages, 1);
        let shot = render(lib, &result.bytes, 0, 1.0, RenderFlags::NONE);
        assert_eq!(marked(&shot, [0, 0, 100, 100]), 400);
        assert_eq!(marked(&shot, [100, 0, 200, 100]), 0);
        assert_eq!(marked(&shot, [200, 0, 300, 100]), 400);
    });
}

#[test]
fn results_can_be_edited_without_changing_how_they_look() {
    with_lib(|lib| {
        let source = pdf(
            "",
            &[
                ("/MediaBox [0 0 300 200]", marks(0.0, 0.0, 300.0, 200.0)),
                ("/MediaBox [0 0 100 150]", marks(0.0, 0.0, 100.0, 150.0)),
            ],
        );
        let choice = Layout {
            scale: Scale::Fit,
            borders: true,
            repeat: Repeat {
                copies: 3,
                fill: false,
                start: 1,
            },
            ..layout([400.0, 600.0], 2, 2)
        };
        let result = imposed(lib, source, &choice);
        assert_eq!(result.pages, 2);
        let dir = std::env::temp_dir().join(format!("magpdf-impose-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("impose.pdf");
        std::fs::write(&path, &result.bytes).unwrap();
        let mut session = Session::open(lib, &path, None).unwrap();
        let verdicts: Vec<_> = (0..result.pages)
            .map(|page| session.check_fidelity(page).unwrap())
            .collect();
        assert_eq!(verdicts, vec![None; 2]);
        drop(session);
        let _ = std::fs::remove_dir_all(&dir);
    });
}

#[test]
fn progress_is_reported_sheet_by_sheet_and_cancelling_stops() {
    with_lib(|lib| {
        let source = shared_resources(30);
        let choice = layout([600.0, 600.0], 3, 4);
        let mut seen = Vec::new();
        let result = impose(lib, source.clone(), &choice, |done, total| {
            seen.push((done, total));
            true
        })
        .unwrap();
        assert_eq!(result.pages, 3);
        assert_eq!(seen, [(0, 3), (1, 3), (2, 3), (3, 3)]);
        for stop_at in [0, 2] {
            let cancelled = impose(lib, source.clone(), &choice, |done, _| done < stop_at);
            assert!(
                matches!(cancelled, Err(ImposeError::Cancelled)),
                "{stop_at}"
            );
        }
    });
}

#[test]
fn problems_are_explained_the_way_the_dialog_does() {
    with_lib(|lib| {
        let message =
            |source: Vec<u8>, layout: &Layout| match impose(lib, source, layout, |_, _| true) {
                Err(error) => error.to_string(),
                Ok(result) => panic!("做成了 {} 张", result.pages),
            };
        let source = pdf(
            "",
            &[
                ("/MediaBox [0 0 100 100]", String::new()),
                ("/MediaBox [0 0 300 300]", String::new()),
            ],
        );
        assert_eq!(
            message(source, &layout([400.0, 300.0], 2, 2)),
            "第 2 页是 105.8 × 105.8 mm，比格子（70.6 × 52.9 mm）大，放不下；\
             请选“缩放到正好放进格子”，或者改行列"
        );
        let empty = assemble(&[
            "<< /Type /Catalog /Pages 2 0 R >>".to_owned(),
            "<< /Type /Pages /Kids [] /Count 0 >>".to_owned(),
        ]);
        assert_eq!(
            message(empty, &layout([400.0, 300.0], 2, 2)),
            "没有要拼的页"
        );
        let broken = impose(
            lib,
            b"PDF".to_vec(),
            &layout([400.0, 300.0], 2, 2),
            |_, _| true,
        );
        assert!(matches!(broken, Err(ImposeError::Pdfium(_))), "{broken:?}");
    });
}
