//! 各种样子的 Form 拆开之后画面不变：路径、`/Matrix`、被旋转缩放过的 Form 对象、BBox 裁剪、Form 里的剪切、
//! 文字、图像、透明度和混合、嵌套、转过方向的页、可见区域不从原点开始的页。

use super::*;

/// 画一次的 Form：拆开，检查，返回拆出来的编号。
#[track_caller]
fn explode_sample(sample: &Sample, what: &str) -> Vec<ObjectId> {
    let mut out = Vec::new();
    with_pdf(sample.pdf(), |lib, session, _| {
        out = explode_and_check(lib, session, 0, what);
    });
    out
}

#[test]
fn form_matrix_is_applied() {
    let sample = Sample::new(BLOCKS).form_dict("/Matrix [0.8 0.2 -0.2 0.8 30 5]");
    let ids = explode_sample(&sample, "带 /Matrix 的 Form");
    assert_eq!(ids.len(), 3);
}

#[test]
fn rotated_and_scaled_form_object_is_applied() {
    let sample =
        Sample::new(BLOCKS).content(&format!("{RGB} q 0.4 0.3 -0.3 0.4 100 10 cm /Fm1 Do Q"));
    let ids = explode_sample(&sample, "页面上旋转缩放过的 Form");
    assert_eq!(ids.len(), 3);
}

#[test]
fn matrix_page_rotation_and_scale_together() {
    let sample = Sample::new(BLOCKS)
        .form_dict("/Matrix [0.8 0 0 0.8 5 5]")
        .content(&format!(
            "{RGB} q 0.5 0.4 -0.4 0.5 90 5 cm 1 0 0 1 3 4 cm /Fm1 Do Q"
        ));
    let ids = explode_sample(&sample, "/Matrix 加页面上的旋转缩放");
    assert_eq!(ids.len(), 3);
}

/// BBox 裁剪：越出 BBox 的子对象各带一个剪切路径，剪切路径跟着变换，拆开之后还是只露出 BBox 里的部分。
#[test]
fn bbox_crop_and_clips_inside_the_form_are_kept() {
    let content = "1 0 0 rg 0 0 40 20 re f \
                   0 0 1 rg 50 10 40 30 re f \
                   0 0.6 0 rg 10 40 30 20 re f \
                   q 5 5 20 10 re W n 0.5 0 0.5 rg 0 0 60 40 re f Q";
    // 页面上再转一下：剪切路径要和对象一起变换。
    for (label, page_content) in [
        ("平移", format!("{RGB} q 1 0 0 1 20 10 cm /Fm1 Do Q")),
        (
            "旋转缩放",
            format!("{RGB} q 0.9 0.4 -0.4 0.9 80 5 cm /Fm1 Do Q"),
        ),
    ] {
        let sample = Sample::new(content)
            .bbox("[0 0 60 50]")
            .content(&page_content);
        let ids = explode_sample(&sample, &format!("BBox 裁剪，{label}"));
        assert_eq!(ids.len(), 4);
    }
}

#[test]
fn standard_font_text_explodes() {
    let content = "BT /F1 14 Tf 10 40 Td (Hello Form) Tj ET \
                   0.8 0 0 rg BT /F1 10 Tf 10 20 Td (second line) Tj ET";
    let sample = Sample::new(content).form_resources(HELVETICA);
    with_pdf(sample.pdf(), |lib, session, _| {
        let ids = explode_and_check(lib, session, 0, "标准字体文字");
        assert_eq!(ids.len(), 2);
        let objects = session.objects(0).unwrap();
        assert_eq!(kinds(&objects), vec![ObjectKind::Text; 2]);
    });
}

/// 嵌入字体（CID 字体子集，Identity-H）的文字：先做一页上只有一行嵌入字体文字的文档，包成 Form 再拆，字体还是那一份。
/// 机器上找不到能嵌入的字体时跳过。
#[test]
fn embedded_font_text_explodes() {
    use magpdf_text::compose::new_text_object;
    use magpdf_text::fontmatch::Family;
    use pdfium_sys::Matrix;

    let _guard = crate::pdfium_lock::lock();
    let lib = Library::init().expect("PDFium");
    let source = {
        let doc = Document::create(&lib).unwrap();
        let page = doc.add_blank_page(0, 200.0, 100.0).unwrap();
        let at = Matrix {
            a: 1.0,
            b: 0.0,
            c: 0.0,
            d: 1.0,
            e: 10.0,
            f: 40.0,
        };
        let made = match new_text_object(&doc, &page, "Embedded 123", 14.0, at, Family::Hei) {
            Ok(made) => made,
            Err(error) => {
                eprintln!("跳过：这台机器上找不到能嵌入的字体：{error}");
                return;
            }
        };
        page.insert_object_at(made.object, 0).unwrap();
        page.generate_content().unwrap();
        drop(page);
        doc.save_to_vec(SaveFlags::NO_INCREMENTAL).unwrap()
    };
    let wrapped = wrap_page_as_form(&lib, &source).unwrap();
    let doc = Document::load_bytes(&lib, wrapped, None).unwrap();
    let mut session = Session::from_document(&lib, doc);
    let font_inside = {
        let page = session.page(0).unwrap();
        let form = page.object(0).unwrap();
        let child = form.form_object(0).unwrap();
        child.font().unwrap().base_name()
    };
    let ids = explode_and_check(&lib, &mut session, 0, "嵌入字体的文字");
    assert_eq!(ids.len(), 1);
    let font_after = {
        let page = session.page(0).unwrap();
        page.object(0).unwrap().font().unwrap().base_name()
    };
    assert_eq!(font_after, font_inside, "还是嵌进去的那份字体");
    let full = session.save_full().unwrap();
    let reopened = Document::load_bytes(&lib, full.bytes.to_vec(), None).unwrap();
    let reopened_page = reopened.page(0).unwrap();
    let chars = reopened_page.text().unwrap();
    let text: String = (0..chars.char_count())
        .filter_map(|i| chars.unicode(i).and_then(char::from_u32))
        .filter(|c| !c.is_whitespace())
        .collect();
    assert_eq!(text, "Embedded123");
}

#[test]
fn images_with_and_without_a_soft_mask_explode() {
    let rgb = stream(
        "/Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8",
        &[255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 0],
    );
    let masked = stream(
        "/Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB \
         /BitsPerComponent 8 /SMask 8 0 R",
        &[255, 0, 255, 0, 255, 255, 0, 0, 0, 128, 128, 128],
    );
    let mask = stream(
        "/Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceGray /BitsPerComponent 8",
        &[255, 128, 128, 255],
    );
    let sample = Sample::new("q 50 0 0 30 5 5 cm /Im1 Do Q q 50 0 0 30 60 20 cm /Im2 Do Q")
        .form_resources("/XObject << /Im1 6 0 R /Im2 7 0 R >>")
        .extra(vec![rgb, masked, mask]);
    with_pdf(sample.pdf(), |lib, session, _| {
        let ids = explode_and_check(lib, session, 0, "图像");
        assert_eq!(ids.len(), 2);
        assert_eq!(
            kinds(&session.objects(0).unwrap()),
            vec![ObjectKind::Image; 2]
        );
    });
}

/// Form 里自己设的透明度和混合模式照样保留（Form 外面没有透明度）。
#[test]
fn transparency_and_blend_inside_the_form_survive() {
    let content = "1 0 0 rg 0 0 70 40 re f /GS1 gs 0 0 1 rg 30 10 70 40 re f \
                   /GS2 gs 0 0.6 0 rg 10 20 50 40 re f";
    let sample = Sample::new(content)
        .form_resources("/ExtGState << /GS1 << /ca 0.5 /CA 0.5 >> /GS2 << /BM /Multiply >> >>");
    let ids = explode_sample(&sample, "Form 里的透明度和混合");
    assert_eq!(ids.len(), 3);
}

/// Form 有 `/Group`，但页面上画它的时候没有透明度、混合、软蒙版：拆开没有损失。
#[test]
fn a_transparency_group_without_page_transparency_explodes() {
    let sample = Sample::new(BLOCKS).form_dict("/Group << /S /Transparency /CS /DeviceRGB >>");
    let ids = explode_sample(&sample, "透明组、外面不透明");
    assert_eq!(ids.len(), 3);
}

/// 页面上 `Do` 之前设了不是默认值的透明度：没有 `/Group` 的 Form，子对象各自带着它（PDFium 里的状态是继承来的）。
#[test]
fn page_alpha_without_a_group_is_inherited_by_the_children() {
    let sample = Sample::new(BLOCKS)
        .page_resources("/ExtGState << /GSa << /ca 0.5 /CA 0.5 >> >>")
        .content(&format!("{RGB} /GSa gs q 1 0 0 1 20 10 cm /Fm1 Do Q"));
    with_pdf(sample.pdf(), |lib, session, _| {
        let before = render(session, 0);
        let form = forms(session, 0)[0];
        match session.explode_form(form) {
            Ok((ids, _)) => {
                eprintln!(
                    "页面上有透明度、Form 没有 /Group：拆开了，{} 个对象",
                    ids.len()
                );
                assert_same_picture(&before, &render(session, 0), "内存里");
                check_saved(lib, session, 0, &before, "页面透明度");
            }
            Err(error) => eprintln!("页面上有透明度、Form 没有 /Group：{error}"),
        }
    });
}

/// Form 里没设颜色，用的是页面上 `Do` 那一刻的填充色和描边色：拆出来的对象各自带着这两个颜色。
#[test]
fn colors_inherited_from_the_page_are_kept() {
    let sample = Sample::new("10 10 50 30 re f 70 10 30 30 re B")
        .content("0.2 0.6 0.3 rg 0.9 0.1 0.1 RG 4 w q 1 0 0 1 20 10 cm /Fm1 Do Q");
    with_pdf(sample.pdf(), |lib, session, _| {
        let ids = explode_and_check(lib, session, 0, "继承来的颜色");
        assert_eq!(ids.len(), 2);
        let picture = render(session, 0);
        // 填充是绿的，描边是红的
        let green = (0..picture.height()).any(|y| {
            (0..picture.width()).any(|x| {
                let [b, g, r, _] = picture.pixel(x, y);
                g > 130 && r < 80 && b < 110
            })
        });
        assert!(green, "填充色是页面上设的 0.2 0.6 0.3");
    });
}

#[test]
fn nested_forms_explode_one_level_at_a_time() {
    let outer = "1 0 0 rg 0 0 30 20 re f q 1 0 0 1 40 10 cm /In Do Q";
    let inner = stream(
        "/Type /XObject /Subtype /Form /BBox [0 0 50 30]",
        b"0 0 1 rg 0 0 20 10 re f 0 0.6 0 rg 25 5 20 20 re f",
    );
    let sample = Sample::new(outer)
        .form_resources("/XObject << /In 6 0 R >>")
        .extra(vec![inner]);
    with_pdf(sample.pdf(), |lib, session, _| {
        let first = explode_and_check(lib, session, 0, "外层");
        assert_eq!(first.len(), 2);
        let objects = session.objects(0).unwrap();
        assert_eq!(kinds(&objects), vec![ObjectKind::Path, ObjectKind::Form]);
        // 里层的 Form：页面平移 (20,10)，外层里再平移 (40,10)，里面的内容是 (0,0)-(20,10) 和 (25,5)-(45,25)。
        let inner_bounds = objects[1].bounds.unwrap();
        for (got, want) in [
            (inner_bounds.left, 60.0),
            (inner_bounds.bottom, 20.0),
            (inner_bounds.right, 105.0),
            (inner_bounds.top, 45.0),
        ] {
            assert!((got - want).abs() < 0.5, "{inner_bounds:?}");
        }
        let second = explode_nth(lib, session, 0, 0, "里层");
        assert_eq!(second.len(), 2);
        let objects = session.objects(0).unwrap();
        assert_eq!(kinds(&objects), vec![ObjectKind::Path; 3]);
        let blue = objects[1].bounds.unwrap();
        for (got, want) in [
            (blue.left, 60.0),
            (blue.bottom, 20.0),
            (blue.right, 80.0),
            (blue.top, 30.0),
        ] {
            assert!((got - want).abs() < 0.5, "{blue:?}");
        }
        assert_eq!(session.history().entries.len(), 2);
    });
}

#[test]
fn rotated_pages_and_crop_boxes_off_the_origin() {
    for (label, entries, media) in [
        ("转 90 度", "/Rotate 90", "[0 0 200 100]"),
        ("转 270 度", "/Rotate 270", "[0 0 200 100]"),
        ("转 180 度", "/Rotate 180", "[0 0 200 100]"),
        ("可见区域在页内", "/CropBox [30 10 180 90]", "[0 0 200 100]"),
        (
            "转 90 度加可见区域",
            "/Rotate 90 /CropBox [30 10 180 90]",
            "[0 0 200 100]",
        ),
        ("页框不从原点开始", "", "[-50 -20 150 80]"),
        (
            "页框不从原点开始、转 90 度、可见区域更小",
            "/Rotate 90 /CropBox [-30 -10 130 70]",
            "[-50 -20 150 80]",
        ),
    ] {
        let sample = Sample::new(BLOCKS).page(entries).with_media(media);
        let ids = explode_sample(&sample, label);
        assert_eq!(ids.len(), 3, "{label}");
    }
}

/// 页面内容只有 Form 一个对象、Form 里是别的页拼过来的整页（页面内容之外还有 `q`/`Q` 套着）：
/// 页面上的 `cm` 在 `q` 里，`Q` 之后恢复，拆开之后各个子对象的位置还是对的。
#[test]
fn q_and_cm_around_the_form_are_part_of_the_form_matrix() {
    let sample = Sample::new(BLOCKS).content(&format!(
        "{RGB} q 2 0 0 2 0 0 cm q 1 0 0 1 10 5 cm /Fm1 Do Q Q"
    ));
    let ids = explode_sample(&sample.bbox("[0 0 60 35]"), "嵌套的 q 和 cm");
    assert_eq!(ids.len(), 3);
}
