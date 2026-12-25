//! `barcode.read`（《接口协议》）的整条路：算要读什么、真的画出来、用 ZXing 读、逐项核对。每种条码组件放下就读得过；
//! 条上标的和画的不一样、被盖住、静区被压、红条、太细各报各的；转过的、页面底色不是白的也分得清。

use magpdf_components::qr;
use magpdf_ipc::messages::{
    BarcodeReadProblem, BarcodeSymbology, LineDash, ReadBarcode, ShapeKind,
};
use magpdf_print::barcode::{Inspection, inspect};
use pdfium_sys::{Library, Matrix, Rgba};

use crate::component::{ComponentKind, ComponentSpec, OwnedValue};
use crate::edit::{ObjectId, Paint, Session, ShapeSpec};
use crate::image_component::{ImageAsset, ImageKind};

use BarcodeReadProblem::{Color, Mismatch, QuietZone, Unreadable};

fn with_lib(f: impl FnOnce(&Library)) {
    let _guard = crate::pdfium_lock::lock();
    let lib = Library::init().unwrap();
    f(&lib);
}

fn blank(lib: &Library) -> Session<'_> {
    let mut session = Session::create(lib).unwrap();
    session.add_blank_page(595.0, 842.0).unwrap();
    session
}

fn spec(kind: ComponentKind, content: &str, extra: &[(&str, OwnedValue)]) -> ComponentSpec {
    ComponentSpec {
        kind,
        content: content.to_owned(),
        size: kind.default_size(),
        ec_level: (kind == ComponentKind::Qr).then(|| "M".to_owned()),
        color: None,
        border: None,
        date_format: None,
        checkbox: None,
        extra: extra
            .iter()
            .map(|(key, value)| ((*key).to_owned(), value.clone()))
            .collect(),
    }
}

fn text(value: &str) -> OwnedValue {
    OwnedValue::Str(value.to_owned())
}

fn place(session: &mut Session<'_>, spec: &ComponentSpec, at: (f32, f32)) -> ObjectId {
    session.place_component(0, spec, at).unwrap().0
}

fn read(session: &Session<'_>, id: ObjectId) -> Inspection {
    let (page, subject) = session.barcode_subject(id).unwrap();
    let m = session
        .document()
        .page_geometry(page)
        .unwrap()
        .display_matrix()
        .unwrap();
    let display = [m.a, m.b, m.c, m.d, m.e, m.f].map(f64::from);
    let page = session.document().load_page(page).unwrap();
    inspect(&page, display, &subject).unwrap()
}

fn checks(session: &Session<'_>, id: ObjectId) -> Vec<BarcodeReadProblem> {
    let inspection = read(session, id);
    inspection.checks.expect("条码组件要给 checks")
}

/// 对象在第 0 页上的层级。
fn z_of(session: &mut Session<'_>, id: ObjectId) -> usize {
    let objects = session.objects(0).unwrap();
    objects.iter().position(|o| o.id == id).unwrap()
}

/// 对象在页面上的包围盒 `[左, 下, 右, 上]`。
fn bounds(session: &mut Session<'_>, id: ObjectId) -> [f32; 4] {
    let z = z_of(session, id);
    let page = session.document().load_page(0).unwrap();
    let b = page.object(z).unwrap().bounds().unwrap();
    [b.left, b.bottom, b.right, b.top]
}

/// 在页面上画一个方块（页面坐标，高 842 pt、没转过的页）。
fn block(session: &mut Session<'_>, [left, bottom, right, top]: [f32; 4], color: [u8; 3]) {
    // 画形状用的是显示坐标：左上角原点
    let spec = ShapeSpec {
        kind: ShapeKind::Rect,
        from: (left, 842.0 - top),
        to: (right, 842.0 - bottom),
        radius: 0.0,
        fill: Some(Paint::Rgb(color)),
        stroke: None,
        line_width: 1.0,
        dash: LineDash::Solid,
        opacity: 1.0,
    };
    session.insert_shape(0, &spec).unwrap();
}

/// 要读的静区第 `index` 块的中心，页面坐标。
fn quiet_center(session: &Session<'_>, id: ObjectId, index: usize) -> (f32, f32) {
    let (_, subject) = session.barcode_subject(id).unwrap();
    let [x0, y0, x1, y1] = subject.quiet[index];
    let [a, b, c, d, e, f] = subject.to_page;
    let (x, y) = ((x0 + x1) / 2.0, (y0 + y1) / 2.0);
    ((a * x + c * y + e) as f32, (b * x + d * y + f) as f32)
}

/// 改对象身上的东西（直接用 PDFium），写进内容流。
fn edit_object(
    session: &mut Session<'_>,
    id: ObjectId,
    f: impl FnOnce(&pdfium_sys::PageObject<'_>),
) {
    let z = z_of(session, id);
    let page = session.doc.keep_page(0).unwrap();
    f(&page.object(z).unwrap());
    page.generate_content().unwrap();
}

/// 去掉组件标记：变成普通的路径、内容组。
fn strip(session: &mut Session<'_>, id: ObjectId) {
    edit_object(session, id, |object| object.clear_marks().unwrap());
}

/// 绕 `(cx, cy)` 转 `degrees` 度。
fn turn(degrees: f32, [left, bottom, right, top]: [f32; 4]) -> Matrix {
    let (cx, cy) = ((left + right) / 2.0, (bottom + top) / 2.0);
    let (sin, cos) = degrees.to_radians().sin_cos();
    Matrix {
        a: cos,
        b: sin,
        c: -sin,
        d: cos,
        e: cx - cos * cx + sin * cy,
        f: cy - sin * cx - cos * cy,
    }
}

// ---- 放下就读得过 ----

#[test]
fn every_barcode_component_reads_back_what_it_says() {
    use BarcodeSymbology as S;
    use ComponentKind as K;
    let cases: Vec<(ComponentSpec, S, &str)> = vec![
        (
            spec(K::Code128, "SHA-2026-001", &[]),
            S::Code128,
            "SHA-2026-001",
        ),
        (
            spec(K::Qr, "提单号 MAEU123456789", &[]),
            S::QrCode,
            "提单号 MAEU123456789",
        ),
        (
            spec(K::Gs1128, "(01)09501101530003(17)261231(10)AB-12", &[]),
            S::Code128,
            "(01)09501101530003(17)261231(10)AB-12",
        ),
        (
            spec(
                K::Code39,
                "MAG-0001",
                &[("checkDigit", OwnedValue::Bool(true))],
            ),
            S::Code39,
            "MAG-0001",
        ),
        (
            spec(K::Ean13, "590123412345", &[]),
            S::Ean13,
            "5901234123457",
        ),
        (spec(K::UpcA, "01234567890", &[]), S::UpcA, "012345678905"),
        (
            spec(K::Itf14, "1540014128876", &[]),
            S::Itf,
            "15400141288763",
        ),
        (
            spec(K::DataMatrix, "中文内容 ABC-1", &[]),
            S::DataMatrix,
            "中文内容 ABC-1",
        ),
        (
            spec(
                K::DataMatrix,
                "(01)09501101530003(10)AB1",
                &[("gs1", OwnedValue::Bool(true))],
            ),
            S::DataMatrix,
            "(01)09501101530003(10)AB1",
        ),
        (
            spec(K::Pdf417, "提单 PDF417-123，货代", &[]),
            S::Pdf417,
            "提单 PDF417-123，货代",
        ),
        (
            spec(K::Container, "CSQU3054383", &[("barcode", text("code128"))]),
            S::Code128,
            "CSQU3054383",
        ),
        (
            spec(K::BlNo, "MAEU123456789", &[("barcode", text("qr"))]),
            S::QrCode,
            "MAEU123456789",
        ),
        (
            spec(K::Awb, "999-12345675", &[("barcode", text("code128"))]),
            S::Code128,
            "99912345675",
        ),
    ];
    with_lib(|lib| {
        for (wanted, symbology, content) in cases {
            let what = format!("{:?} {}", wanted.kind, wanted.content);
            let mut session = blank(lib);
            let id = place(&mut session, &wanted, (60.0, 600.0));
            let started = std::time::Instant::now();
            let inspection = read(&session, id);
            let elapsed = started.elapsed();
            println!("{what}: {inspection:?} {elapsed:?}");
            assert_eq!(inspection.checks, Some(Vec::new()), "{what}");
            let read: Vec<&ReadBarcode> = inspection.barcodes.iter().collect();
            assert_eq!(read.len(), 1, "{what}: {read:?}");
            assert_eq!(read[0].symbology, symbology, "{what}");
            // Code 39 读出来带着补的校验字符
            if wanted.kind == K::Code39 {
                assert!(read[0].text.starts_with(content), "{what}");
                assert_eq!(read[0].text.len(), content.len() + 1, "{what}");
            } else {
                assert_eq!(read[0].text, content, "{what}");
            }
        }
    });
}

#[test]
fn components_without_a_barcode_have_no_checks() {
    with_lib(|lib| {
        let mut session = blank(lib);
        for (i, wanted) in [
            spec(ComponentKind::Text, "Hello", &[]),
            spec(ComponentKind::Container, "CSQU3054383", &[]),
        ]
        .iter()
        .enumerate()
        {
            let id = place(&mut session, wanted, (60.0, 600.0 - 80.0 * i as f32));
            assert_eq!(
                read(&session, id),
                Inspection {
                    barcodes: vec![],
                    checks: None
                }
            );
        }
    });
}

#[test]
fn bars_that_say_something_else_than_the_component_are_a_mismatch() {
    with_lib(|lib| {
        for (kind, first, second) in [
            (ComponentKind::Code128, "AAA-111", "BBB-222"),
            (ComponentKind::Qr, "甲箱", "乙箱"),
            (ComponentKind::Ean13, "590123412345", "400638133393"),
            (ComponentKind::DataMatrix, "AAA", "BBB"),
        ] {
            let mut session = blank(lib);
            let a = place(&mut session, &spec(kind, first, &[]), (60.0, 600.0));
            let b = place(&mut session, &spec(kind, second, &[]), (60.0, 400.0));
            // 乙画着自己的条，身上记的却是甲的参数
            let (from, to) = (z_of(&mut session, a), z_of(&mut session, b));
            {
                let page = session.doc.keep_page(0).unwrap();
                let source = page.object(from).unwrap();
                page.object(to).unwrap().copy_marks_from(&source).unwrap();
                page.generate_content().unwrap();
            }
            assert_eq!(checks(&session, b), [Mismatch], "{kind:?}");
            assert_eq!(checks(&session, a), [], "{kind:?}");
        }
    });
}

#[test]
fn covered_bars_are_unreadable() {
    with_lib(|lib| {
        for (kind, content) in [
            (ComponentKind::Code128, "SHA-2026-001"),
            (ComponentKind::Qr, "SHA-2026-001"),
        ] {
            let mut session = blank(lib);
            let id = place(&mut session, &spec(kind, content, &[]), (60.0, 600.0));
            let [left, bottom, right, top] = bounds(&mut session, id);
            let middle = (left + right) / 2.0;
            block(&mut session, [left, bottom, middle, top], [255, 255, 255]);
            assert_eq!(checks(&session, id), [Unreadable], "{kind:?}");
        }
    });
}

#[test]
fn something_in_the_quiet_zone_is_reported() {
    with_lib(|lib| {
        for (kind, sides) in [(ComponentKind::Code128, 2), (ComponentKind::Qr, 4)] {
            for background in [None, Some([255, 240, 180])] {
                let what = format!("{kind:?} 底色 {background:?}");
                let start = |lib| {
                    let mut session = blank(lib);
                    if let Some(color) = background {
                        block(&mut session, [0.0, 0.0, 595.0, 842.0], color);
                    }
                    let id = place(&mut session, &spec(kind, "QUIET-1", &[]), (200.0, 600.0));
                    (session, id)
                };
                let (session, id) = start(lib);
                assert_eq!(checks(&session, id), [], "{what}");
                drop(session);
                for side in 0..sides {
                    for color in [[0, 0, 0], [200, 200, 200]] {
                        let (mut session, id) = start(lib);
                        let (x, y) = quiet_center(&session, id, side);
                        block(&mut session, [x - 1.0, y - 1.0, x + 1.0, y + 1.0], color);
                        assert_eq!(
                            checks(&session, id),
                            [QuietZone],
                            "{what} 第 {side} 边 {color:?}"
                        );
                    }
                }
            }
        }
        // 静区里一条线、一个字
        let mut session = blank(lib);
        let id = place(
            &mut session,
            &spec(ComponentKind::Code128, "QUIET-2", &[]),
            (200.0, 600.0),
        );
        let [left, bottom, right, top] = bounds(&mut session, id);
        // 离最后一根条 7 个模块（静区要 10 个）的细线：还读得出，但要报
        block(
            &mut session,
            [right + 7.0, bottom - 5.0, right + 7.5, top + 5.0],
            [0, 0, 0],
        );
        assert_eq!(checks(&session, id), [QuietZone], "线");
        session.undo().unwrap();
        // 紧挨着条左边的一个字（放组件用的是页面坐标，左上角）
        let mark = spec(ComponentKind::Text, "l", &[]);
        place(&mut session, &mark, (left - 9.0, top - 10.0));
        assert!(checks(&session, id).contains(&QuietZone), "字");
        session.undo().unwrap();
        // 静区外面的不管
        block(
            &mut session,
            [right + 11.0, bottom, right + 14.0, top],
            [0, 0, 0],
        );
        assert_eq!(checks(&session, id), [], "静区外");
    });
}

#[test]
fn turned_barcodes_are_read_upright_and_their_turned_quiet_zone_is_checked() {
    with_lib(|lib| {
        for kind in [
            ComponentKind::Code128,
            ComponentKind::Qr,
            ComponentKind::Ean13,
        ] {
            let content = if kind == ComponentKind::Ean13 {
                "590123412345"
            } else {
                "TURN-90"
            };
            for degrees in [90.0, 30.0, 180.0] {
                let what = format!("{kind:?} {degrees}°");
                let mut session = blank(lib);
                let id = place(&mut session, &spec(kind, content, &[]), (200.0, 500.0));
                let area = bounds(&mut session, id);
                session.transform(&[id], turn(degrees, area)).unwrap();
                assert_eq!(checks(&session, id), [], "{what}");
                let (x, y) = quiet_center(&session, id, 1);
                block(
                    &mut session,
                    [x - 1.0, y - 1.0, x + 1.0, y + 1.0],
                    [0, 0, 0],
                );
                assert_eq!(checks(&session, id), [QuietZone], "{what}");
            }
        }
        // 页面转了 90°
        let mut session = blank(lib);
        let id = place(
            &mut session,
            &spec(ComponentKind::Code128, "PAGE-90", &[]),
            (200.0, 500.0),
        );
        session.rotate_pages(&[0], 1).unwrap();
        assert_eq!(checks(&session, id), []);
    });
}

#[test]
fn red_bars_are_invisible_to_a_red_laser() {
    with_lib(|lib| {
        for (color, seen) in [
            ([0, 0, 0], true),
            ([0, 0, 128], true),
            ([0, 100, 0], true),
            ([255, 0, 0], false),
            ([255, 69, 0], false),
        ] {
            let [r, g, b] = color;
            let mut session = blank(lib);
            let id = place(
                &mut session,
                &spec(ComponentKind::Code128, "RED-1", &[]),
                (60.0, 600.0),
            );
            edit_object(&mut session, id, |object| {
                object.set_fill_color(Rgba { r, g, b, a: 255 }).unwrap();
            });
            let wanted: &[BarcodeReadProblem] = if seen { &[] } else { &[Color] };
            assert_eq!(checks(&session, id), wanted, "{color:?}");
            // 去掉组件身份，当普通路径读
            strip(&mut session, id);
            let inspection = read(&session, id);
            assert_eq!(inspection.checks, None, "{color:?}");
            assert_eq!(inspection.barcodes.len(), 1, "{color:?}: {inspection:?}");
            assert_eq!(inspection.barcodes[0].text, "RED-1");
            assert_eq!(inspection.barcodes[0].problems, wanted, "{color:?}");
        }
    });
}

#[test]
fn bars_thinner_than_recommended_are_reported() {
    with_lib(|lib| {
        let mut session = blank(lib);
        let id = place(
            &mut session,
            &spec(ComponentKind::Code128, "THIN-1", &[]),
            (60.0, 600.0),
        );
        // 横着缩到一半：模块 0.5 pt = 0.176 mm
        let [left, ..] = bounds(&mut session, id);
        let shrink = Matrix {
            a: 0.5,
            b: 0.0,
            c: 0.0,
            d: 1.0,
            e: left * 0.5,
            f: 0.0,
        };
        session.transform(&[id], shrink).unwrap();
        let found = checks(&session, id);
        assert!(
            matches!(
                found.as_slice(),
                [BarcodeReadProblem::SmallModule { module_mm, recommended_mm }]
                    if (module_mm - 0.176).abs() < 0.001 && *recommended_mm == 0.25
            ),
            "{found:?}"
        );
        strip(&mut session, id);
        let inspection = read(&session, id);
        assert!(
            matches!(
                inspection.barcodes[0].problems.as_slice(),
                [BarcodeReadProblem::SmallModule { module_mm, .. }]
                    if (module_mm - 0.176).abs() < 0.02
            ),
            "{inspection:?}"
        );
    });
}

/// 几个二维码画成一张图：`codes` 是内容和左上角（模块为单位），`ink` 是条的颜色。
fn qr_image(codes: &[(&str, u32, u32)], size: (u32, u32), ink: [u8; 3]) -> ImageAsset {
    let scale = 4;
    let mut image =
        image::RgbImage::from_pixel(size.0 * scale, size.1 * scale, image::Rgb([255; 3]));
    for (content, left, top) in codes {
        let code = qr::encode(content, qr::ErrorCorrection::Medium).unwrap();
        for row in 0..code.size() {
            for col in 0..code.size() {
                if code.get_module(col, row) {
                    for dy in 0..scale {
                        for dx in 0..scale {
                            let x = (left + col as u32) * scale + dx;
                            let y = (top + row as u32) * scale + dy;
                            image.put_pixel(x, y, image::Rgb(ink));
                        }
                    }
                }
            }
        }
    }
    let mut bytes = std::io::Cursor::new(Vec::new());
    image.write_to(&mut bytes, image::ImageFormat::Png).unwrap();
    ImageAsset::decode("码.png", bytes.into_inner()).unwrap()
}

#[test]
fn barcodes_in_a_picture_are_listed_top_to_bottom_and_left_to_right() {
    with_lib(|lib| {
        let mut session = blank(lib);
        let image = qr_image(
            &[("右上", 45, 4), ("左下", 4, 45), ("左上", 4, 4)],
            (80, 80),
            [0, 0, 0],
        );
        let (id, _) = session
            .place_image(0, ImageKind::Image, image, (60.0, 60.0))
            .unwrap();
        let inspection = read(&session, id);
        assert_eq!(inspection.checks, None);
        let texts: Vec<&str> = inspection
            .barcodes
            .iter()
            .map(|b| b.text.as_str())
            .collect();
        assert_eq!(texts, ["左上", "右上", "左下"], "{inspection:?}");
        assert!(inspection.barcodes.iter().all(|b| b.problems.is_empty()));

        let red = qr_image(&[("红码", 4, 4)], (37, 37), [230, 30, 30]);
        let (id, _) = session
            .place_image(0, ImageKind::Image, red, (60.0, 400.0))
            .unwrap();
        let inspection = read(&session, id);
        assert_eq!(inspection.barcodes.len(), 1, "{inspection:?}");
        assert_eq!(inspection.barcodes[0].problems, [Color]);
    });
}

#[test]
fn a_content_group_with_a_barcode_is_read_and_a_word_is_not() {
    with_lib(|lib| {
        let mut session = blank(lib);
        let id = place(
            &mut session,
            &spec(ComponentKind::Ean13, "590123412345", &[]),
            (60.0, 600.0),
        );
        strip(&mut session, id);
        let inspection = read(&session, id);
        assert_eq!(inspection.checks, None);
        assert_eq!(
            inspection
                .barcodes
                .iter()
                .map(|b| (b.symbology, b.text.as_str()))
                .collect::<Vec<_>>(),
            [(BarcodeSymbology::Ean13, "5901234123457")]
        );
        let word = place(
            &mut session,
            &spec(ComponentKind::Date, "2026-05-06", &[]),
            (60.0, 300.0),
        );
        strip(&mut session, word);
        assert_eq!(
            read(&session, word),
            Inspection {
                barcodes: vec![],
                checks: None
            }
        );
    });
}

#[test]
fn a_serial_placeholder_that_moved_on_is_not_a_mismatch() {
    with_lib(|lib| {
        let mut session = blank(lib);
        let serial = place(
            &mut session,
            &spec(ComponentKind::Serial, "{n}/{N}", &[]),
            (400.0, 700.0),
        );
        let id = place(
            &mut session,
            &spec(ComponentKind::Code128, "BOX-{n}-{N}", &[]),
            (60.0, 600.0),
        );
        assert_eq!(checks(&session, id), []);
        // 删掉序号组件：条码没有跟着重新生成，固定的部分对得上
        session.delete(&[serial]).unwrap();
        assert_eq!(checks(&session, id), []);
    });
}

fn readable(content: &str, on: bool) -> ComponentSpec {
    spec(
        ComponentKind::Code128,
        content,
        &[("showText", OwnedValue::Bool(on))],
    )
}

/// 条（回读要读的那一块）的四个角在页面上的位置。
fn symbol_corners(session: &Session<'_>, id: ObjectId) -> [(f32, f32); 4] {
    let (_, subject) = session.barcode_subject(id).unwrap();
    let [x0, y0, x1, y1] = subject.symbol;
    let [a, b, c, d, e, f] = subject.to_page;
    [(x0, y0), (x1, y0), (x1, y1), (x0, y1)]
        .map(|(x, y)| ((a * x + c * y + e) as f32, (b * x + d * y + f) as f32))
}

fn assert_corners(a: [(f32, f32); 4], b: [(f32, f32); 4], what: &str) {
    for (p, q) in a.into_iter().zip(b) {
        assert!(
            (p.0 - q.0).abs() < 0.01 && (p.1 - q.1).abs() < 0.01,
            "{what}：{a:?} {b:?}"
        );
    }
}

#[test]
fn code128_shows_the_text_centred_below_the_bars() {
    with_lib(|lib| {
        let mut session = blank(lib);
        let plain = place(
            &mut session,
            &readable("MAG-2026-001", false),
            (60.0, 760.0),
        );
        let shown = place(
            &mut session,
            &readable("MAG-2026-001", true),
            (300.0, 760.0),
        );
        assert!(checks(&session, plain).is_empty());
        assert!(checks(&session, shown).is_empty());
        // 条的位置和大小一样（左上角都在放下的地方）
        let size = ComponentKind::Code128.default_size();
        assert_corners(
            symbol_corners(&session, plain),
            symbol_corners(&session, shown).map(|(x, y)| (x - 240.0, y)),
            "条",
        );
        let top = bounds(&mut session, shown)[3];
        assert!((top - 760.0).abs() < 0.01, "{top}");
        assert!((bounds(&mut session, shown)[0] - 300.0).abs() < 0.01);
        assert!(bounds(&mut session, shown)[1] < 760.0 - size - 1.0);

        let z = z_of(&mut session, shown);
        let page = session.document().load_page(0).unwrap();
        let form = page.object(z).unwrap();
        let children: Vec<_> = form.form_objects().collect();
        assert_eq!(children.len(), 2);
        let (bars, line) = (&children[0], &children[1]);
        assert_eq!(
            (bars.kind(), line.kind()),
            (pdfium_sys::ObjectKind::Path, pdfium_sys::ObjectKind::Text)
        );
        assert_eq!(line.font_size(), Some(7.0));
        let (bars, line) = (bars.bounds().unwrap(), line.bounds().unwrap());
        let middle = |b: pdfium_sys::Rect| (b.left + b.right) / 2.0;
        assert!(
            (middle(bars) - middle(line)).abs() < 0.3,
            "{bars:?} {line:?}"
        );
        assert!(
            line.top < bars.bottom && line.bottom >= 0.0,
            "{bars:?} {line:?}"
        );
        let text = page.text().unwrap();
        let all: String = (0..text.char_count())
            .filter_map(|i| text.unicode(i))
            .filter_map(char::from_u32)
            .collect();
        assert!(all.contains("MAG-2026-001"), "{all}");

        let saved = session.save_full().unwrap();
        let document = pdfium_sys::Document::load_bytes(lib, saved.bytes.to_vec(), None).unwrap();
        let mut reopened = Session::from_document(lib, document);
        let ids: Vec<ObjectId> = reopened.objects(0).unwrap().iter().map(|o| o.id).collect();
        assert_eq!(
            reopened.component(ids[1]).unwrap(),
            readable("MAG-2026-001", true)
        );
        assert!(checks(&reopened, ids[1]).is_empty());
    });
}

#[test]
fn turning_the_text_on_and_off_leaves_the_bars_where_they_were() {
    with_lib(|lib| {
        let mut session = blank(lib);
        let id = place(
            &mut session,
            &spec(ComponentKind::Code128, "ABC-123", &[]),
            (100.0, 600.0),
        );
        for turned in [false, true] {
            if turned {
                let rect = bounds(&mut session, id);
                session.transform(&[id], turn(90.0, rect)).unwrap();
            }
            let before = symbol_corners(&session, id);
            session
                .update_component(id, &readable("ABC-123", true))
                .unwrap();
            assert_eq!(session.component(id).unwrap(), readable("ABC-123", true));
            assert_corners(before, symbol_corners(&session, id), "带上字");
            assert!(checks(&session, id).is_empty(), "turned={turned}");
            session
                .update_component(id, &readable("ABC-123", false))
                .unwrap();
            assert_corners(before, symbol_corners(&session, id), "去掉字");
            let z = z_of(&mut session, id);
            let page = session.document().load_page(0).unwrap();
            assert_eq!(page.object(z).unwrap().kind(), pdfium_sys::ObjectKind::Path);
        }
    });
}

#[test]
fn leaving_the_text_off_writes_the_same_component_as_before() {
    with_lib(|lib| {
        let marks = |spec: &ComponentSpec| {
            let mut session = blank(lib);
            let id = place(&mut session, spec, (50.0, 700.0));
            let z = z_of(&mut session, id);
            let page = session.document().load_page(0).unwrap();
            let object = page.object(z).unwrap();
            let mark = |key: &str| object.mark_string(crate::component::MARK, key);
            (mark("hash"), mark("extra.showText"), object.path_segments())
        };
        let without = marks(&spec(ComponentKind::Code128, "ABC-123", &[]));
        assert!(without.0.is_some());
        assert_eq!(without.1, None);
        assert_eq!(marks(&readable("ABC-123", false)), without);
    });
}
