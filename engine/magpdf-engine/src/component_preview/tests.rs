//! 组件预览（[`super::preview_component`]）的测试：每一种组件的默认参数和几种别的参数，占的那一块和真放下以后
//! `obj.list` 里的包围盒一样（页面转过也一样），图合到白底上和页面画出来的那一块一样。
//!
//! 一个进程里同时只能有一个 PDFium，用到它的测试都先拿 [`crate::pdfium_lock`]。没有能写中文的字体的机器上跳过
//! 要写中文的几项。

use magpdf_components::params::COMPONENTS;
use magpdf_text::fontfile::coverage;
use magpdf_text::fontmatch::{Family, FontLibrary};
use pdfium_sys::{Library, Matrix, RenderFlags, render_with_matrix};

use super::{ComponentPreview, preview_component};
use crate::component::{ComponentKind, ComponentSpec, OwnedValue};
use crate::edit::{EditError, Session};

/// 每一种组件。`match` 要列全：新加一种时这里编译不过，补上以后下面的测试自然查到它。
macro_rules! every_kind {
    ($($kind:ident),+ $(,)?) => {{
        let list = [$(ComponentKind::$kind),+];
        for kind in list {
            match kind {
                $(ComponentKind::$kind)|+ => {}
            }
        }
        list
    }};
}

fn all_kinds() -> Vec<ComponentKind> {
    let kinds = every_kind![
        Text,
        Date,
        Checkbox,
        Code128,
        Qr,
        TextStamp,
        Container,
        BlNo,
        Awb,
        AmountWords,
        Serial,
        Gs1128,
        Code39,
        Ean13,
        UpcA,
        Itf14,
        DataMatrix,
        Pdf417,
    ];
    assert_eq!(kinds.len(), COMPONENTS.len(), "组件面板上的每一种都在");
    for def in COMPONENTS {
        assert!(
            kinds.iter().any(|kind| kind.name() == def.kind),
            "{}",
            def.kind
        );
    }
    kinds.to_vec()
}

/// 默认参数（引擎进程照 `comp.place` 组装的那样）。
fn default_spec(kind: ComponentKind) -> ComponentSpec {
    ComponentSpec {
        kind,
        content: kind.default_content(),
        size: kind.default_size(),
        ec_level: None,
        color: None,
        border: None,
        date_format: None,
        checkbox: None,
        extra: Default::default(),
    }
}

fn text_spec(content: &str, size: f32) -> ComponentSpec {
    ComponentSpec {
        content: content.to_owned(),
        size,
        ..default_spec(ComponentKind::Text)
    }
}

fn with_extra(mut spec: ComponentSpec, key: &str, value: OwnedValue) -> ComponentSpec {
    spec.extra.insert(key.to_owned(), value);
    spec
}

fn with_library(f: impl FnOnce(&Library)) {
    let _guard = crate::pdfium_lock::lock();
    let lib = Library::init().expect("PDFium");
    f(&lib);
}

/// 自动字体写中文要一款盖得住这些字的字体，没有时说一声跳过。
fn chinese_fonts() -> bool {
    let lib = FontLibrary::shared();
    let found = lib
        .ranked(Family::Hei, 400, false)
        .into_iter()
        .any(|candidate| {
            lib.face(candidate).is_ok_and(|face| {
                coverage(&face, "提单号第二行收货人上海仓库电放")
                    .missing
                    .is_empty()
            })
        });
    if !found {
        eprintln!("跳过：这台机器上没有能写中文的字体");
    }
    found
}

/// 放组件的那一点（显示坐标）。页面够大，放哪种组件都在页里。
const AT: (f32, f32) = (120.0, 80.0);

/// 一页 1000 × 800、转过 `quarters` 个 90° 的空白页，按界面的换算把组件放在显示坐标 [`AT`]。返回会话和它在
/// `obj.list` 里的包围盒换成显示坐标、相对 [`AT`] 的 `[left, top, width, height]`。
fn place<'lib>(
    lib: &'lib Library,
    spec: &ComponentSpec,
    quarters: i32,
) -> (Session<'lib>, [f32; 4]) {
    let mut session = Session::create(lib).expect("空文档");
    session.add_blank_page(1000.0, 800.0).expect("空白页");
    session.rotate_pages(&[0], quarters).expect("转页面");
    let display = session
        .document()
        .page_geometry(0)
        .unwrap()
        .display_matrix()
        .expect("有可见区域");
    let at = display.inverse().unwrap().apply(AT.0, AT.1);
    let (id, _) = session.place_component(0, spec, at).expect("放得下");
    let bounds = session
        .objects(0)
        .unwrap()
        .into_iter()
        .find(|object| object.id == id)
        .unwrap()
        .bounds
        .expect("有包围盒");
    let a = display.apply(bounds.left, bounds.bottom);
    let b = display.apply(bounds.right, bounds.top);
    let found = [
        a.0.min(b.0) - AT.0,
        a.1.min(b.1) - AT.1,
        (a.0 - b.0).abs(),
        (a.1 - b.1).abs(),
    ];
    (session, found)
}

/// 预览合到白底上，和页面上那一块画在白底上比，各个通道最多差多少。`placed` 是 [`place`] 量的那一块。
///
/// 位置按 `placed`，缩放和预览用同一个。两块的大小只在浮点数的末几位不同（离页面原点远的坐标精度低），拿
/// `placed` 的大小另算缩放的话，缩放的最后一位就变了；PDFium 画字时把缩放和字形轮廓截成定点数，这一位能让
/// 一整排字上沿的覆盖率差出五级（大写金额在页面 720 pt 高处就是这样）。缩放相同时放在哪里画出来都一样。
fn worst_difference(session: &mut Session<'_>, preview: &ComponentPreview, placed: [f32; 4]) -> u8 {
    let (w, h) = (preview.bitmap.width(), preview.bitmap.height());
    let (sx, sy) = (w as f32 / preview.width, h as f32 / preview.height);
    let matrix = Matrix {
        a: sx,
        b: 0.0,
        c: 0.0,
        d: sy,
        e: -(AT.0 + placed[0]) * sx,
        f: -(AT.1 + placed[1]) * sy,
    };
    let page = session.page(0).unwrap();
    let real = render_with_matrix(&page, w, h, matrix, RenderFlags::NONE, 0xFFFF_FFFF).unwrap();
    let mut worst = 0;
    for y in 0..h {
        for x in 0..w {
            let [b, g, r, a] = preview.bitmap.pixel(x, y);
            let want = real.pixel(x, y);
            for (channel, value) in [b, g, r].into_iter().enumerate() {
                let alpha = u32::from(a);
                let shown = (u32::from(value) * alpha + 255 * (255 - alpha) + 127) / 255;
                let shown = u8::try_from(shown).unwrap();
                worst = worst.max(shown.abs_diff(want[channel]));
            }
        }
    }
    worst
}

/// 图上画到的像素（透明度不是 0）离四边各空出几个像素：左、上、右、下。什么都没画到时是 `None`。
fn margins(preview: &ComponentPreview) -> Option<[u32; 4]> {
    let bitmap = &preview.bitmap;
    let (w, h) = (bitmap.width(), bitmap.height());
    let painted: Vec<(u32, u32)> = (0..h)
        .flat_map(|y| (0..w).map(move |x| (x, y)))
        .filter(|&(x, y)| bitmap.pixel(x, y)[3] > 0)
        .collect();
    let left = painted.iter().map(|p| p.0).min()?;
    let right = painted.iter().map(|p| p.0).max()?;
    let top = painted.iter().map(|p| p.1).min()?;
    let bottom = painted.iter().map(|p| p.1).max()?;
    Some([left, top, w - 1 - right, h - 1 - bottom])
}

/// 这一份参数：预览和放下以后占同一块（四种页面方向都是），图合到白底上和页面画出来的一样。
fn check_against_placing(lib: &Library, what: &str, spec: &ComponentSpec) {
    let preview = preview_component(lib, spec, 4.0).unwrap_or_else(|e| panic!("{what}：{e}"));
    let got = [preview.left, preview.top, preview.width, preview.height];
    for quarters in 0..4 {
        let (mut session, placed) = place(lib, spec, quarters);
        for (got, want) in got.iter().zip(placed) {
            assert!(
                (got - want).abs() < 0.01,
                "{what} 转 {quarters}×90°：预览占 {got:?}，放下占 {placed:?}"
            );
        }
        let worst = worst_difference(&mut session, &preview, placed);
        assert!(worst <= 3, "{what} 转 {quarters}×90°：差了 {worst} 级");
    }
}

#[test]
fn every_kind_takes_the_box_and_looks_like_what_placing_it_gives() {
    with_library(|lib| {
        for kind in all_kinds() {
            check_against_placing(lib, kind.name(), &default_spec(kind));
        }
    });
}

#[test]
fn every_kind_reaches_all_four_edges_of_its_box() {
    with_library(|lib| {
        for kind in all_kinds() {
            let preview = preview_component(lib, &default_spec(kind), 4.0).unwrap();
            let found =
                margins(&preview).unwrap_or_else(|| panic!("{}：图是全透明的", kind.name()));
            // 4 倍下 2 个像素是 0.5 pt：抗锯齿边缘的那一个像素、字形外框取整的误差
            assert!(
                found.iter().all(|&margin| margin <= 2),
                "{}：四边空出 {found:?} 像素（图 {}×{}）",
                kind.name(),
                preview.bitmap.width(),
                preview.bitmap.height(),
            );
        }
    });
}

#[test]
fn other_params_preview_like_they_place() {
    with_library(|lib| {
        let mut cases = vec![
            (
                "几行",
                text_spec("Shipper: ACME\nConsignee: TO ORDER\nNotify party", 14.0),
            ),
            (
                "带框",
                with_extra(
                    text_spec("a long line that has to wrap inside its box", 11.0),
                    "boxWidth",
                    OwnedValue::Number(90.0),
                ),
            ),
            ("大字号", text_spec("Ag", 200.0)),
            (
                "居中加字距",
                with_extra(
                    with_extra(
                        text_spec("one\ntwo lines", 24.0),
                        "align",
                        OwnedValue::Str("center".to_owned()),
                    ),
                    "tracking",
                    OwnedValue::Number(120.0),
                ),
            ),
            (
                "带可读文字的 Code 128",
                with_extra(
                    default_spec(ComponentKind::Code128),
                    "showText",
                    OwnedValue::Bool(true),
                ),
            ),
        ];
        if chinese_fonts() {
            cases.push(("中文", text_spec("收货人：上海仓库", 12.0)));
            cases.push(("中英几行", text_spec("提单号 BL-0042\n第二行", 18.0)));
            cases.push((
                "中文文字章",
                ComponentSpec {
                    content: "电放".to_owned(),
                    ..default_spec(ComponentKind::TextStamp)
                },
            ));
        }
        for (what, spec) in cases {
            check_against_placing(lib, what, &spec);
        }
    });
}

#[test]
fn a_boxed_text_takes_its_frame_even_when_it_is_empty() {
    with_library(|lib| {
        let empty = with_extra(text_spec("", 12.0), "boxWidth", OwnedValue::Number(72.0));
        let preview = preview_component(lib, &empty, 2.0).unwrap();
        let (_, placed) = place(lib, &empty, 0);
        for (got, want) in [preview.left, preview.top, preview.width, preview.height]
            .into_iter()
            .zip(placed)
        {
            assert!((got - want).abs() < 0.01, "{placed:?}");
        }
        assert!((preview.width - 72.0).abs() < 0.01, "{}", preview.width);
        assert_eq!(margins(&preview), None, "什么字都没有");
    });
}

#[test]
fn edges_keep_their_color_and_only_the_alpha_changes() {
    with_library(|lib| {
        for (color, bgr) in [("#000000", [0u8, 0, 0]), ("#C62828", [0x28, 0x28, 0xC6])] {
            let spec = ComponentSpec {
                color: Some(color.to_owned()),
                ..text_spec("Ag8 %", 72.0)
            };
            let preview = preview_component(lib, &spec, 4.0).unwrap();
            let bitmap = &preview.bitmap;
            let pixels: Vec<[u8; 4]> = (0..bitmap.height())
                .flat_map(|y| (0..bitmap.width()).map(move |x| bitmap.pixel(x, y)))
                .collect();
            assert!(pixels.iter().any(|p| p[3] == 0), "{color}");
            assert!(pixels.iter().any(|p| p[3] == 255), "{color}");
            let partial: Vec<[u8; 4]> = pixels
                .into_iter()
                .filter(|p| p[3] > 0 && p[3] < 255)
                .collect();
            // 预乘过的话，半透明像素的颜色会跟着透明度变暗
            for pixel in &partial {
                assert!(
                    (0..3).all(|c| pixel[c].abs_diff(bgr[c]) <= 2),
                    "{color}：边缘像素 {pixel:?}"
                );
            }
            let mut alphas: Vec<u8> = partial.iter().map(|p| p[3]).collect();
            alphas.sort_unstable();
            alphas.dedup();
            assert!(alphas.len() > 20, "{color}：透明度只有 {alphas:?}");
        }
    });
}

#[test]
fn a_long_side_is_capped_without_changing_the_box() {
    with_library(|lib| {
        let spec = text_spec("MMMMMMMMMMMMMMMMMMMM", 200.0);
        let small = preview_component(lib, &spec, 0.5).unwrap();
        let big = preview_component(lib, &spec, 16.0).unwrap();
        assert_eq!(
            (small.left, small.top, small.width, small.height),
            (big.left, big.top, big.width, big.height)
        );
        assert!(big.width * 16.0 > 2048.0);
        let (w, h) = (big.bitmap.width(), big.bitmap.height());
        assert_eq!(w, 2048);
        let want = big.height * 2048.0 / big.width;
        assert!((h as f32 - want).abs() <= 0.5, "{w}×{h}");
        // 最小的缩放也有图
        assert!(margins(&small).is_some());
    });
}

#[test]
fn bad_params_and_scales_are_refused_like_placing() {
    with_library(|lib| {
        let mut session = Session::create(lib).unwrap();
        session.add_blank_page(200.0, 200.0).unwrap();
        let bad = [
            ComponentSpec {
                content: "提单号".to_owned(),
                ..default_spec(ComponentKind::Code128)
            },
            ComponentSpec {
                ec_level: Some("Z".to_owned()),
                ..default_spec(ComponentKind::Qr)
            },
            text_spec("大", 1000.0),
            with_extra(text_spec("x", 12.0), "nope", OwnedValue::Number(1.0)),
            ComponentSpec {
                content: "{x".to_owned(),
                ..default_spec(ComponentKind::Text)
            },
        ];
        for spec in bad {
            let Err(EditError::Component(previewed)) = preview_component(lib, &spec, 4.0) else {
                panic!("{spec:?} 应该生成不出来");
            };
            let Err(EditError::Component(placed)) =
                session.place_component(0, &spec, (10.0, 100.0))
            else {
                panic!("{spec:?} 应该放不下");
            };
            assert_eq!(previewed, placed, "{spec:?}");
        }

        let spec = default_spec(ComponentKind::Checkbox);
        for scale in [0.0, 0.49, 16.01, -4.0, f32::NAN, f32::INFINITY] {
            assert!(
                matches!(
                    preview_component(lib, &spec, scale),
                    Err(EditError::Argument(_))
                ),
                "{scale}"
            );
        }
        for scale in [0.5, 16.0] {
            preview_component(lib, &spec, scale).unwrap();
        }
    });
}
