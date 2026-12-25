//! 混合模式：读出画的时候的 `/BM`；改了一步撤销、撤销后和原来一样，改回正常写得回去；存盘、优化保存、
//! 复制粘贴、调层级以后还在；组件、印章、套打底图、锁定的不改。

use image::codecs::png::PngEncoder;
use image::{ExtendedColorType, ImageEncoder};
use magpdf_content::map::ops::compare_pages;
use magpdf_ipc::messages::BlendMode;
use pdfium_sys::{Document, Library, RenderOptions};

use crate::component::{ComponentKind, ComponentSpec};
use crate::edit::{EditError, ObjectId, Session, ZOrder};
use crate::image_component::{ImageAsset, ImageKind};

fn stream(dict: &str, data: &str) -> String {
    format!(
        "<< {dict} /Length {} >>\nstream\n{data}\nendstream",
        data.len()
    )
}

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

/// 一页 200×200：最下面一块红（0–100 高的下半页），上面是要改的对象。资源里 `/GM` 是正片叠底（带叠印 `/OP`），
/// `/GA` 是数组写法，`/GB` 是认不出的名字。
fn file(content: &str) -> Vec<u8> {
    assemble(&[
        "<< /Type /Catalog /Pages 2 0 R >>".to_owned(),
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned(),
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Font << /F1 5 0 R >> /ExtGState << /GM << /BM /Multiply /OP true >> /GA << /BM [/Bogus /Screen] >> /GB << /BM /Bogus >> /GL << /BM /Luminosity >> /GD << /BM /Difference >> /GC << /BM /Color >> /GK << /BM /Compatible >> >> /XObject << /Im0 6 0 R /Fm0 7 0 R >> >> /Contents 4 0 R >>"
            .to_owned(),
        stream("", content),
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>"
            .to_owned(),
        stream(
            "/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /ASCIIHexDecode",
            "0000FF>",
        ),
        stream(
            "/Type /XObject /Subtype /Form /BBox [0 0 40 40] /Resources << >>",
            "0 0 1 rg 0 0 40 40 re f",
        ),
    ])
}

const RED: &str = "1 0 0 rg 0 0 200 100 re f";

fn with_session(bytes: Vec<u8>, f: impl FnOnce(&Library, &mut Session<'_>)) {
    let _guard = crate::pdfium_lock::lock();
    let lib = Library::init().unwrap();
    let doc = Document::load_bytes(&lib, bytes, None).unwrap();
    let mut session = Session::from_document(&lib, doc);
    f(&lib, &mut session);
}

fn ids(session: &mut Session<'_>) -> Vec<ObjectId> {
    session.objects(0).unwrap().iter().map(|o| o.id).collect()
}

fn blend(session: &mut Session<'_>, id: ObjectId) -> Option<BlendMode> {
    session.style(id).unwrap().blend_mode
}

/// `(x, y)`（PDF 用户空间）处的颜色 RGB。
fn pixel(document: &Document<'_>, x: u32, y: u32) -> [u8; 3] {
    let page = document.load_page(0).unwrap();
    let bitmap = page.render(RenderOptions::dpi(72.0)).unwrap();
    let p = bitmap.pixel(x, bitmap.height() - y);
    [p[2], p[1], p[0]]
}

fn saved_pixel(lib: &Library, bytes: &[u8], x: u32, y: u32) -> [u8; 3] {
    let document = Document::load_bytes(lib, bytes.to_vec(), None).unwrap();
    pixel(&document, x, y)
}

/// 存盘、重新打开，每个对象的混合模式。
fn reopened(lib: &Library, bytes: Vec<u8>) -> Vec<Option<BlendMode>> {
    let mut session = Session::from_document(lib, Document::load_bytes(lib, bytes, None).unwrap());
    let ids = ids(&mut session);
    ids.into_iter().map(|id| blend(&mut session, id)).collect()
}

const BLACK: [u8; 3] = [0, 0, 0];
const BLUE: [u8; 3] = [0, 0, 255];

#[test]
fn style_reports_the_blend_mode_of_what_is_drawn() {
    let content = format!(
        "{RED} q /GM gs 0 0 1 rg 10 10 20 20 re f Q q /GA gs 40 10 20 20 re f Q q /GB gs 70 10 20 20 re f Q \
         q /GL gs BT /F1 12 Tf 100 10 Td (A) Tj ET Q q /GD gs 20 0 0 20 130 10 cm /Im0 Do Q \
         q /GC gs 1 0 0 1 150 10 cm /Fm0 Do Q q /GK gs 190 10 5 5 re f Q"
    );
    with_session(file(&content), |_, session| {
        let ids = ids(session);
        let read: Vec<_> = ids.iter().map(|&id| blend(session, id)).collect();
        use BlendMode::{Color, Difference, Luminosity, Multiply, Normal, Screen};
        assert_eq!(
            read,
            [
                Some(Normal),
                Some(Multiply),
                Some(Screen),
                Some(Normal),
                Some(Luminosity),
                Some(Difference),
                Some(Color),
                Some(Normal),
            ]
        );
    });
}

#[test]
fn changing_the_blend_mode_is_one_step_that_undoes_exactly() {
    let content =
        format!("{RED} q /GM gs 0 0 1 rg 10 10 50 50 re f Q q 0 0 1 rg 100 10 50 50 re f Q");
    with_session(file(&content), |lib, session| {
        let ids = ids(session);
        let original = session.save_full().unwrap().bytes.to_vec();
        let before = session.parse_page(0).unwrap().unwrap().2;
        let start = session.version();

        // 本来就是正片叠底：什么也不做
        let same = session
            .set_blend_mode(&[ids[1]], BlendMode::Multiply)
            .unwrap();
        assert_eq!((same.version, same.pages.len()), (start, 0));
        assert!(session.history().entries.is_empty());

        // 两个一起改，一步撤销
        session
            .set_blend_mode(&[ids[1], ids[2]], BlendMode::Screen)
            .unwrap();
        assert_eq!(session.version(), start + 1);
        assert_eq!(session.history().entries[0].label, "混合模式");
        assert_eq!(blend(session, ids[1]), Some(BlendMode::Screen));
        assert_eq!(blend(session, ids[2]), Some(BlendMode::Screen));
        // 红上面滤色的蓝是品红
        assert_eq!(pixel(session.document(), 20, 20), [255, 0, 255]);

        session.undo().unwrap();
        assert_eq!(blend(session, ids[1]), Some(BlendMode::Multiply));
        assert_eq!(blend(session, ids[2]), Some(BlendMode::Normal));
        let after = session.parse_page(0).unwrap().unwrap().2;
        assert_eq!(compare_pages(&before, &after), Some(Default::default()));
        let undone = session.save_full().unwrap().bytes.to_vec();
        for x in [20, 110] {
            assert_eq!(
                saved_pixel(lib, &undone, x, 20),
                saved_pixel(lib, &original, x, 20)
            );
        }
        // 原来的图形状态照样写回去（连叠印这一项）
        assert!(String::from_utf8_lossy(&undone).contains("/OP true"));

        session.redo().unwrap();
        assert_eq!(blend(session, ids[2]), Some(BlendMode::Screen));
    });
}

#[test]
fn going_back_to_normal_is_really_written() {
    let content =
        format!("{RED} q /GM gs 0 0 1 rg 10 10 50 50 re f Q q 0 0 1 rg 100 10 50 50 re f Q");
    with_session(file(&content), |lib, session| {
        let ids = ids(session);
        assert_eq!(pixel(session.document(), 20, 20), BLACK);
        session
            .set_blend_mode(&[ids[1]], BlendMode::Normal)
            .unwrap();
        assert_eq!(pixel(session.document(), 20, 20), BLUE);
        let saved = session.save_full().unwrap().bytes.to_vec();
        assert_eq!(saved_pixel(lib, &saved, 20, 20), BLUE);
        assert_eq!(reopened(lib, saved), [Some(BlendMode::Normal); 3]);
        // 改了撤了、再改另一个：存下来的图形状态名字还在资源里
        session.undo().unwrap();
        session
            .set_blend_mode(&[ids[2]], BlendMode::Multiply)
            .unwrap();
        session.undo().unwrap();
        session
            .set_blend_mode(&[ids[2]], BlendMode::Multiply)
            .unwrap();
        let saved = session.save_full().unwrap().bytes.to_vec();
        assert_eq!(saved_pixel(lib, &saved, 110, 20), BLACK);
        assert_eq!(
            reopened(lib, saved),
            [
                Some(BlendMode::Normal),
                Some(BlendMode::Multiply),
                Some(BlendMode::Multiply)
            ]
        );
    });
}

#[test]
fn the_blend_mode_stays_through_reordering_copying_and_optimizing() {
    let content = format!(
        "{RED} q 0 0 1 rg 100 10 50 50 re f Q q 20 0 0 20 10 10 cm /Im0 Do Q \
         q 1 0 0 1 40 10 cm /Fm0 Do Q BT /F1 30 Tf 0 0 1 rg 160 20 Td (A) Tj ET"
    );
    with_session(file(&content), |lib, session| {
        let all = ids(session);
        let objects = &all[1..];
        session
            .set_blend_mode(objects, BlendMode::Multiply)
            .unwrap();
        for (x, y) in [(110, 20), (20, 20), (50, 20)] {
            assert_eq!(pixel(session.document(), x, y), BLACK, "{x}");
        }
        // 置底再置顶
        session.reorder(&[objects[0]], ZOrder::Back).unwrap();
        session.reorder(&[objects[0]], ZOrder::Front).unwrap();
        // 复制一份
        let (copies, _) = session
            .duplicate(&[objects[1], objects[2]], (0.0, 40.0))
            .unwrap();
        for id in copies {
            assert_eq!(blend(session, id), Some(BlendMode::Multiply));
        }
        let count = ids(session).len();
        let saved = session.save_full().unwrap().bytes.to_vec();
        let multiplied = vec![Some(BlendMode::Multiply); count - 1];
        assert_eq!(reopened(lib, saved)[1..], multiplied[..]);
        // 优化保存的副本
        let path = std::env::temp_dir().join(format!("magpdf-blend-{}.pdf", std::process::id()));
        session.write_copy(&path).unwrap();
        let optimized = std::fs::read(&path).unwrap();
        let _ = std::fs::remove_file(&path);
        assert_eq!(reopened(lib, optimized)[1..], multiplied[..]);
        // 粘到另一份文档
        let clip = session.copy(&[objects[0], objects[3]]).unwrap();
        let mut other =
            Session::from_document(lib, Document::load_bytes(lib, file(RED), None).unwrap());
        let (pasted, _) = other.paste(0, &clip, None).unwrap();
        for id in pasted {
            assert_eq!(blend(&mut other, id), Some(BlendMode::Multiply));
        }
    });
}

fn png() -> Vec<u8> {
    let mut out = Vec::new();
    PngEncoder::new(&mut out)
        .write_image(&[200, 0, 0, 255].repeat(16), 4, 4, ExtendedColorType::Rgba8)
        .unwrap();
    out
}

#[test]
fn components_stamps_backdrops_and_locked_objects_are_left_alone() {
    let content = format!(
        "{RED} q 0 0 1 rg 100 10 50 50 re f Q \
         /MagPDF <</Role (OverlayBackground)>> BDC 0 0 1 1 re f EMC"
    );
    with_session(file(&content), |_, session| {
        let base = ids(session);
        let spec = ComponentSpec {
            kind: ComponentKind::Code128,
            content: "ABC".to_owned(),
            size: 20.0,
            ec_level: None,
            color: None,
            border: None,
            date_format: None,
            checkbox: None,
            extra: Default::default(),
        };
        let (component, _) = session.place_component(0, &spec, (10.0, 150.0)).unwrap();
        let asset = ImageAsset::decode("章.png", png()).unwrap();
        let (seal, _) = session
            .place_image(0, ImageKind::Seal, asset, (100.0, 150.0))
            .unwrap();
        for id in [component, seal] {
            assert_eq!(blend(session, id), None);
        }
        assert_eq!(blend(session, base[2]), None);

        let version = session.version();
        // 有一个不能改的，整条不做
        for ids in [[base[1], component], [base[1], seal]] {
            assert!(matches!(
                session.set_blend_mode(&ids, BlendMode::Multiply),
                Err(EditError::Argument(_))
            ));
        }
        assert!(matches!(
            session.set_blend_mode(&[base[2]], BlendMode::Multiply),
            Err(EditError::Locked)
        ));
        session.set_meta(&[base[1]], None, Some(true)).unwrap();
        assert!(matches!(
            session.set_blend_mode(&[base[1]], BlendMode::Multiply),
            Err(EditError::UserLocked)
        ));
        assert_eq!(session.version(), version + 1);
        assert_eq!(blend(session, base[1]), Some(BlendMode::Normal));
    });
}
