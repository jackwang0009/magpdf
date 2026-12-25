//! `obj.list` 的图层名：标记内容和 `XObject` 自己的 `/OC`，成员字典、间接写的名字，几层套着时的最里层；
//! 移动、复制、删除撤销以后不串；套打底图不给。

use pdfium_sys::{Document, Library, Matrix};

use crate::edit::{HitMode, ObjectId, Session};

use super::UNNAMED;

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

/// 一页：资源里 `/A`（UTF-16BE 名字“图层”）、`/B`（成员字典，组名“成员”）、`/D`（名字写成间接引用“间接”）、
/// `/E`（没有名字）、`/G`（`PDFDocEncoding` 的 “Café”）；`/Fm0` 自己带 `/OC`（“表单层”），`/Im0` 的 `/OC` 是成员
/// 字典（组名“图片层”），`/Fm1` 不带。`layered` 为假时两个带图层的 `XObject` 换成不带的。
fn file(content: &str, layered: bool) -> Vec<u8> {
    let oc = |number: u32| {
        if layered {
            format!("/OC {number} 0 R ")
        } else {
            String::new()
        }
    };
    assemble(&[
        "<< /Type /Catalog /Pages 2 0 R /OCProperties << /OCGs [5 0 R 6 0 R 8 0 R 9 0 R 10 0 R 11 0 R 12 0 R] /D << >> >> >>"
            .to_owned(),
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned(),
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Properties << /A 5 0 R /B 7 0 R /D 8 0 R /E 9 0 R /G 10 0 R >> /XObject << /Fm0 13 0 R /Im0 14 0 R /Fm1 15 0 R >> >> /Contents 4 0 R >>"
            .to_owned(),
        stream("", content),
        "<< /Type /OCG /Name <FEFF56FE5C42> >>".to_owned(),
        "<< /Type /OCG /Name <FEFF62105458> >>".to_owned(),
        "<< /Type /OCMD /OCGs [6 0 R] >>".to_owned(),
        "<< /Type /OCG /Name 16 0 R >>".to_owned(),
        "<< /Type /OCG >>".to_owned(),
        "<< /Type /OCG /Name (Caf\\351) >>".to_owned(),
        "<< /Type /OCG /Name <FEFF886853555C42> >>".to_owned(),
        "<< /Type /OCG /Name <FEFF56FE72475C42> >>".to_owned(),
        stream(
            &format!(
                "/Type /XObject /Subtype /Form /BBox [0 0 20 20] {}/Resources << >>",
                oc(11)
            ),
            "0 0 1 rg 0 0 20 20 re f",
        ),
        stream(
            &format!(
                "/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8 {}/Filter /ASCIIHexDecode",
                if layered { "/OC 17 0 R " } else { "" }
            ),
            "80>",
        ),
        stream(
            "/Type /XObject /Subtype /Form /BBox [0 0 20 20] /Resources << >>",
            "1 0 0 rg 0 0 20 20 re f",
        ),
        "(\\376\\377\\225\\364\\143\\245)".to_owned(),
        "<< /Type /OCMD /OCGs 12 0 R >>".to_owned(),
    ])
}

const CONTENT: &str = "/OC /A BDC 10 10 10 10 re f EMC \
    /OC /B BDC 30 10 10 10 re f EMC \
    /OC /G BDC /OC /A BDC 50 10 10 10 re f EMC EMC \
    /OC /D BDC 70 10 10 10 re f EMC \
    /OC /E BDC 90 10 10 10 re f EMC \
    /OC BMC 110 10 10 10 re f EMC \
    130 10 10 10 re f \
    /OC /G BDC 150 10 10 10 re f EMC \
    q 20 0 0 20 10 40 cm /Im0 Do Q \
    /OC /A BDC q 1 0 0 1 40 40 cm /Fm0 Do Q EMC \
    /OC /A BDC q 1 0 0 1 70 40 cm /Fm1 Do Q EMC";

fn expected(layered: bool) -> Vec<Option<String>> {
    let some = |name: &str| Some(name.to_owned());
    vec![
        some("图层"),
        some("成员"),
        some("图层"),
        some("间接"),
        some(UNNAMED),
        None,
        None,
        some("Café"),
        layered.then(|| "图片层".to_owned()),
        some(if layered { "表单层" } else { "图层" }),
        some("图层"),
    ]
}

fn with_session(bytes: Vec<u8>, f: impl FnOnce(&Library, &mut Session<'_>)) {
    let _guard = crate::pdfium_lock::lock();
    let lib = Library::init().unwrap();
    let doc = Document::load_bytes(&lib, bytes, None).unwrap();
    let mut session = Session::from_document(&lib, doc);
    f(&lib, &mut session);
}

fn layers(session: &mut Session<'_>) -> Vec<Option<String>> {
    session
        .objects(0)
        .unwrap()
        .into_iter()
        .map(|o| o.layer)
        .collect()
}

#[test]
fn layers_come_from_marks_and_from_the_xobjects_themselves() {
    for layered in [true, false] {
        with_session(file(CONTENT, layered), |_, session| {
            assert_eq!(layers(session), expected(layered), "layered={layered}");
            // 点选返回的也带着
            let hit = session.hit_test(0, 35.0, 15.0, HitMode::Top).unwrap();
            assert_eq!(hit[0].layer.as_deref(), Some("成员"));
            let hit = session.hit_test(0, 50.0, 50.0, HitMode::Top).unwrap();
            assert_eq!(
                hit[0].layer.as_deref(),
                Some(if layered { "表单层" } else { "图层" })
            );
        });
    }
}

#[test]
fn layers_follow_their_objects_through_edits() {
    with_session(file(CONTENT, true), |_, session| {
        let ids: Vec<ObjectId> = session.objects(0).unwrap().iter().map(|o| o.id).collect();
        // 移动成员字典里的和表单层里的
        session
            .transform(&[ids[1], ids[9]], Matrix::translation(3.0, 5.0))
            .unwrap();
        assert_eq!(layers(session), expected(true));
        // 删掉第一个和图片，撤销回来还是原来的
        session.delete(&[ids[0], ids[8]]).unwrap();
        let without: Vec<_> = expected(true)
            .into_iter()
            .enumerate()
            .filter(|(at, _)| !matches!(at, 0 | 8))
            .map(|(_, layer)| layer)
            .collect();
        assert_eq!(layers(session), without);
        session.undo().unwrap();
        assert_eq!(layers(session), expected(true));
        session.redo().unwrap();
        session.undo().unwrap();
        // 按标记分层的复制出来还在同一层（自带 `/OC` 的 `XObject` 在本文档里不让复制）
        let (copies, _) = session.duplicate(&[ids[1], ids[3]], (0.0, 0.0)).unwrap();
        let mut after = expected(true);
        after.extend([Some("成员".to_owned()), Some("间接".to_owned())]);
        assert_eq!(layers(session), after, "{copies:?}");
        assert!(session.duplicate(&[ids[9]], (0.0, 0.0)).is_err());
    });
}

#[test]
fn the_overlay_backdrop_has_no_layer() {
    let content = "/OC /A BDC /MagPDF <</Role (OverlayBackground)>> BDC 0 0 200 200 re f EMC EMC \
        /OC /A BDC 10 10 10 10 re f EMC";
    with_session(file(content, false), |_, session| {
        assert_eq!(layers(session), [None, Some("图层".to_owned())]);
    });
}

#[test]
fn names_are_decoded_like_pdf_text_strings() {
    use super::text_string;
    assert_eq!(text_string(b"\xfe\xff\x56\xfe\x5c\x42"), "图层");
    assert_eq!(text_string(b"\xef\xbb\xbf\xe5\x9b\xbe"), "图");
    assert_eq!(text_string("图层".as_bytes()), "图层");
    assert_eq!(text_string(b"Caf\xe9 \x92\xa0"), "Café ™€");
    assert_eq!(text_string(b"a\0"), "a");
    assert_eq!(text_string(b""), UNNAMED);
}
