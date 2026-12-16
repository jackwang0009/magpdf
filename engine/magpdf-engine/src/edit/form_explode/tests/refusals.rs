//! 拒绝拆开的情形：每一种拒绝之后文档都和没做过一样（版本号、历史记录、对象、画面、编号、保存出来的文件）。

use super::*;
use crate::component::{ComponentKind, ComponentSpec};
use crate::ocr_layer::{OcrLayer, OcrLayerLine};

/// 拆 `id` 被拒绝，文档什么都没变；返回错误。
#[track_caller]
fn refused(session: &mut Session<'_>, id: ObjectId, what: &str) -> EditError {
    let snapshot = Snapshot::take(session, 0);
    let error = match session.explode_form(id) {
        Ok((ids, _)) => panic!("{what}：不该拆开，拆出了 {} 个对象", ids.len()),
        Err(error) => error,
    };
    snapshot.assert_unchanged(session, 0, what);
    // 再试一次，结果一样，文档还是没变（拒绝不留下半截的状态）。
    assert!(session.explode_form(id).is_err(), "{what}：第二次");
    snapshot.assert_unchanged(session, 0, &format!("{what}（第二次）"));
    error
}

/// 要被 4004 拒绝的：返回给用户看的话。
#[track_caller]
fn not_explodable(session: &mut Session<'_>, id: ObjectId, what: &str) -> String {
    match refused(session, id, what) {
        EditError::FormNotExplodable(message) => message,
        other => panic!("{what}：应该是“不能拆开”，实际是 {other:?}"),
    }
}

fn lossy_cases() -> Vec<(&'static str, Sample, &'static str)> {
    let ocg = b"<< /Type /OCG /Name (Layer) >>".to_vec();
    let gradient = "/Shading << /Sh1 << /ShadingType 2 /ColorSpace /DeviceRGB /Coords [0 0 100 0] \
                    /Function << /FunctionType 2 /Domain [0 1] /C0 [1 0 0] /C1 [0 0 1] /N 1 >> \
                    /Extend [true true] >> >>";
    let tiles = stream(
        "/Type /Pattern /PatternType 1 /PaintType 1 /TilingType 1 /BBox [0 0 10 10] /XStep 10 /YStep 10 \
         /Resources << >>",
        b"1 0 0 rg 0 0 5 5 re f",
    );
    vec![
        (
            "透明组外面有透明度",
            Sample::new(BLOCKS)
                .form_dict("/Group << /S /Transparency >>")
                .page_resources("/ExtGState << /GSa << /ca 0.5 /CA 0.5 >> >>")
                .content(&format!("{RGB} /GSa gs q 1 0 0 1 20 10 cm /Fm1 Do Q")),
            "用了透明组",
        ),
        (
            "透明组外面有混合模式",
            Sample::new(BLOCKS)
                .form_dict("/Group << /S /Transparency >>")
                .page_resources("/ExtGState << /GSb << /BM /Multiply >> >>")
                .content(&format!("{RGB} /GSb gs q 1 0 0 1 20 10 cm /Fm1 Do Q")),
            "用了透明组",
        ),
        (
            "sh 着色",
            Sample::new("0 0 100 60 re W n /Sh1 sh").form_resources(gradient),
            "用了渐变或图案",
        ),
        (
            "平铺图案",
            Sample::new("/Pattern cs /P1 scn 0 0 100 60 re f")
                .form_resources("/Pattern << /P1 6 0 R >>")
                .extra(vec![tiles]),
            "用了渐变或图案",
        ),
        (
            "CMYK 填充",
            Sample::new("0 1 1 0 k 0 0 100 60 re f"),
            "用了专色或 CMYK 颜色",
        ),
        (
            "CMYK 描边",
            Sample::new("0 1 1 0 K 4 w 10 10 80 40 re S"),
            "用了专色或 CMYK 颜色",
        ),
        (
            "Separation 专色",
            Sample::new("/CS1 cs 1 scn 0 0 100 60 re f").form_resources(
                "/ColorSpace << /CS1 [/Separation /Spot /DeviceRGB \
                 << /FunctionType 2 /Domain [0 1] /C0 [1 1 1] /C1 [1 0 0] /N 1 >>] >>",
            ),
            "用了专色或 CMYK 颜色",
        ),
        (
            "CalRGB",
            Sample::new("/CS1 cs 0.5 0.5 0.5 scn 0 0 100 60 re f")
                .form_resources("/ColorSpace << /CS1 [/CalRGB << /WhitePoint [0.95 1 1.09] >>] >>"),
            "用了 RGB 以外的颜色空间",
        ),
        (
            "字距 Tc",
            Sample::new("BT /F1 12 Tf 4 Tc 10 40 Td (Hello World) Tj ET").form_resources(HELVETICA),
            "文字用了字距",
        ),
        (
            "词距 Tw",
            Sample::new("BT /F1 12 Tf 12 Tw 10 40 Td (Hello big World) Tj ET")
                .form_resources(HELVETICA),
            "文字用了字距",
        ),
        (
            "Form 字典里的 /OC",
            Sample::new(BLOCKS)
                .form_dict("/OC 6 0 R")
                .extra(vec![ocg.clone()]),
            "属于可选内容图层",
        ),
        (
            "Form 里的对象带 /OC 标记",
            Sample::new("/OC /MC0 BDC 1 0 0 rg 0 0 40 20 re f EMC 0 0 1 rg 50 10 40 30 re f")
                .form_resources("/Properties << /MC0 6 0 R >>")
                .extra(vec![ocg.clone()]),
            "属于可选内容图层",
        ),
        (
            "标记内容 /OC 套着 Do",
            Sample::new(BLOCKS)
                .page_resources("/Properties << /MC0 6 0 R >>")
                .content(&format!(
                    "{RGB} /OC /MC0 BDC q 1 0 0 1 20 10 cm /Fm1 Do Q EMC"
                ))
                .extra(vec![ocg]),
            "属于可选内容图层",
        ),
        (
            "灰度填充",
            Sample::new("0.5 g 10 10 50 30 re f"),
            "用了灰度颜色",
        ),
        (
            "灰度描边",
            Sample::new("0.3 G 3 w 10 10 50 30 re S"),
            "用了灰度颜色",
        ),
        (
            "页面上的剪切套着 Form",
            Sample::new(BLOCKS).content(&format!(
                "{RGB} q 10 5 100 60 re W n 1 0 0 1 20 10 cm /Fm1 Do Q"
            )),
            "外面套着剪切",
        ),
        (
            "叠印",
            Sample::new("/GS1 gs 1 0 0 rg 0 0 70 40 re f")
                .form_resources("/ExtGState << /GS1 << /OP true /op true /OPM 1 >> >>"),
            "用了叠印、软蒙版之类的图形状态",
        ),
    ]
}

/// 约定里“拆开后会走样”的每一种：拒绝，说原因，文档什么都没变。
#[test]
fn everything_that_would_look_different_is_refused_and_leaves_the_document_alone() {
    for (label, sample, hint) in lossy_cases() {
        with_pdf(sample.pdf(), |_, session, _| {
            let forms = forms(session, 0);
            assert_eq!(forms.len(), 1, "{label}：样本上有一个 Form");
            let error = refused(session, forms[0], label);
            match &error {
                EditError::FormNotExplodable(message) => {
                    eprintln!("拒绝 [{label}]：{message}");
                    assert!(message.starts_with(LOSSY), "{label}：{message}");
                    assert!(
                        message.contains(hint),
                        "{label}：{message}，应该说到“{hint}”"
                    );
                }
                EditError::PageNotEditable { reason, .. } => {
                    eprintln!("拒绝 [{label}]：页面本身就不能改（{reason}）");
                    panic!(
                        "{label}：本来要在拆开这一步被拒绝，实际上页面保真校验先拦下了：{reason}"
                    );
                }
                other => panic!("{label}：{other:?}"),
            }
        });
    }
}

/// `Do` 上有软蒙版（`gs` 里的 `/SMask`）：PDFium 重新生成内容流时把软蒙版丢了，页面的画面变了，所以现在是页面保真校验
/// 先拦下（3004）；万一哪天它放行了，拆开这一步也要拒绝（“外面套着软蒙版”）。两种都不改文档。
#[test]
fn a_soft_mask_on_the_do_is_refused() {
    let mask_group = stream(
        "/Type /XObject /Subtype /Form /BBox [0 0 200 100] /Group << /S /Transparency /CS /DeviceGray >>",
        b"0.5 g 0 0 200 100 re f",
    );
    let sample = Sample::new(BLOCKS)
        .page_resources(
            "/ExtGState << /GSm << /Type /ExtGState /SMask << /Type /Mask /S /Luminosity /G 6 0 R >> >> >>",
        )
        .content(&format!("{RGB} /GSm gs q 1 0 0 1 20 10 cm /Fm1 Do Q"))
        .extra(vec![mask_group]);
    with_pdf(sample.pdf(), |_, session, _| {
        let form = forms(session, 0)[0];
        match refused(session, form, "Do 上的软蒙版") {
            EditError::PageNotEditable { page: 0, reason } => {
                eprintln!("Do 上的软蒙版：页面保真校验先拦下：{reason}");
            }
            EditError::FormNotExplodable(message) => {
                assert!(message.contains("外面套着软蒙版"), "{message}");
            }
            other => panic!("{other:?}"),
        }
    });
}

/// 页面保真校验：`Do` 那一刻是默认灰度的页，PDFium 重新生成内容流时会在 Form 前面写上 RGB 的颜色，
/// 校验认为颜色空间变了，整页不让改原有对象，拆开也一样。这是现有校验的口径，不是拆开新加的。
#[test]
fn a_page_that_draws_the_form_in_the_default_gray_state_is_not_editable() {
    let sample = Sample::new(BLOCKS).content("q 1 0 0 1 20 10 cm /Fm1 Do Q");
    with_pdf(sample.pdf(), |_, session, _| {
        let form = forms(session, 0)[0];
        let error = refused(session, form, "默认灰度");
        assert!(
            matches!(error, EditError::PageNotEditable { page: 0, .. }),
            "{error:?}"
        );
    });
}

/// 只能叠加内容的页（两页共用同一条内容流）：拆开要重新生成整页的内容流，不行（3004）。
#[test]
fn a_page_that_only_takes_added_content_is_refused() {
    with_pdf(two_pages(true), |_, session, _| {
        let form = forms(session, 0)[0];
        let error = refused(session, form, "共用内容流的页");
        assert!(
            matches!(
                error,
                EditError::PageNotEditable {
                    page: 0,
                    reason: "这一页的内容流与别处共用"
                }
            ),
            "{error:?}"
        );
        // 第 1 页一样
        let other = forms(session, 1)[0];
        assert!(session.explode_form(other).is_err());
    });
}

#[test]
fn a_missing_object_and_a_non_form_object_are_errors() {
    let sample = Sample::new(BLOCKS).content(&format!(
        "{RGB} 0.5 0.5 0.5 rg 15 5 60 40 re f q 1 0 0 1 20 10 cm /Fm1 Do Q"
    ));
    with_pdf(sample.pdf(), |_, session, _| {
        let objects = session.objects(0).unwrap();
        let path = objects[0].id;
        let error = refused(session, path, "路径");
        assert!(
            matches!(&error, EditError::Argument(message) if message == "这个对象不是内容组"),
            "{error:?}"
        );
        let error = refused(session, ObjectId(99_999), "不存在");
        assert!(
            matches!(error, EditError::NoObject(ObjectId(99_999))),
            "{error:?}"
        );
    });
}

fn text_spec(content: &str) -> ComponentSpec {
    ComponentSpec {
        kind: ComponentKind::Text,
        content: content.to_owned(),
        size: 12.0,
        ec_level: None,
        color: None,
        border: None,
        date_format: None,
        checkbox: None,
        extra: Default::default(),
    }
}

#[test]
fn components_and_the_ocr_layer_are_refused() {
    with_pdf(Sample::new(BLOCKS).pdf(), |_, session, _| {
        let (component, _) = session
            .place_component(0, &text_spec("ABC"), (20.0, 90.0))
            .unwrap();
        let message = not_explodable(session, component, "组件");
        assert_eq!(message, "这是一个组件，请在属性面板里改它的参数");

        // Code 128 画出来是路径，不是 Form：一样说它是组件，不说“不是内容组”。二维码画成 Form，一并试。
        for kind in [ComponentKind::Code128, ComponentKind::Qr] {
            let spec = ComponentSpec {
                kind,
                content: "ABC-123".to_owned(),
                size: if kind == ComponentKind::Qr { 2.0 } else { 30.0 },
                ..text_spec("")
            };
            let (barcode, _) = session.place_component(0, &spec, (20.0, 150.0)).unwrap();
            if kind == ComponentKind::Code128 {
                let shown = session.objects(0).unwrap();
                let object = shown.iter().find(|o| o.id == barcode).unwrap();
                assert_eq!(object.kind, ObjectKind::Path, "Code 128 画成路径");
            }
            let message = not_explodable(session, barcode, "条码组件");
            assert_eq!(message, "这是一个组件，请在属性面板里改它的参数");
        }

        let layer = OcrLayer {
            engine: "PP-OCRv5_mobile".to_owned(),
            lang: "en".to_owned(),
            lines: vec![OcrLayerLine {
                text: "INVOICE 20261209".to_owned(),
                quad: [(20.0, 10.0), (180.0, 10.0), (180.0, 30.0), (20.0, 30.0)],
            }],
        };
        let (ocr, _) = session.set_ocr_layer(0, &layer).unwrap();
        let message = not_explodable(session, ocr, "OCR 文字层");
        assert_eq!(message, "识别出来的文字层不能拆开");
    });
}

#[test]
fn an_empty_form_is_refused() {
    with_pdf(Sample::new("").pdf(), |_, session, _| {
        let found = forms(session, 0);
        assert_eq!(found.len(), 1, "空的 Form 在页面上也是一个对象");
        let message = not_explodable(session, found[0], "空 Form");
        assert_eq!(message, "这个内容组是空的");
    });
}

#[test]
fn a_form_with_too_many_objects_is_refused() {
    let limit = FORM_EXPLODE_MAX_OBJECTS;
    with_pdf(many_children(limit + 1), |_, session, _| {
        let found = forms(session, 0);
        assert_eq!(found.len(), 1);
        let message = not_explodable(session, found[0], "太多");
        assert_eq!(
            message,
            format!("这个内容组里有 {} 个对象，太多了，不能拆开", limit + 1)
        );
    });
}
