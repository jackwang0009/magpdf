//! 移动、缩放带剪切的对象：剪切跟着走（方案 4.1“移动对象时剪切路径默认一起移动”）。

use pdfium_sys::{Bitmap, Document, Library, Matrix, RenderOptions};

use super::{ObjectId, Session};

/// 一页 200×200 pt，内容流是 `content`，字体 `/F1` 是 Helvetica。
fn pdf(content: &str) -> Vec<u8> {
    let objects = [
        "<< /Type /Catalog /Pages 2 0 R >>".to_owned(),
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned(),
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R /Resources \
         << /Font << /F1 5 0 R >> >> >>"
            .to_owned(),
        format!(
            "<< /Length {} >>\nstream\n{content}\nendstream",
            content.len()
        ),
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>".to_owned(),
    ];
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

fn picture(doc: &Document<'_>) -> Bitmap {
    let page = doc.load_page(0).unwrap();
    page.render(RenderOptions::dpi(72.0)).unwrap()
}

/// 红色的像素所在的范围 `(左, 上, 右, 下)`，位图坐标，两头都含。
fn red(bitmap: &Bitmap) -> Option<(u32, u32, u32, u32)> {
    let mut found: Option<(u32, u32, u32, u32)> = None;
    for y in 0..bitmap.height() {
        for x in 0..bitmap.width() {
            let [b, g, r, _] = bitmap.pixel(x, y);
            if r > 200 && g < 60 && b < 60 {
                found = Some(found.map_or((x, y, x, y), |f| {
                    (f.0.min(x), f.1.min(y), f.2.max(x), f.3.max(y))
                }));
            }
        }
    }
    found
}

/// 打开 `content`，把最上面的对象按 `matrix` 变换，`check(变换前, 变换后, 存盘重开)`；再撤销，画面要还原。
fn transformed(content: &str, matrix: Matrix, check: impl FnOnce(&Bitmap, &Bitmap, &Bitmap)) {
    let _guard = crate::pdfium_lock::lock();
    let lib = Library::init().unwrap();
    let doc = Document::load_bytes(&lib, pdf(content), None).unwrap();
    let mut session = Session::from_document(&lib, doc);
    let before = picture(session.document());
    let id: ObjectId = session.objects(0).unwrap().last().unwrap().id;
    session.transform(&[id], matrix).unwrap();
    let after = picture(session.document());
    let saved = session.save_full().unwrap();
    let again = Document::load_shared(&lib, saved.bytes, None).unwrap();
    check(&before, &after, &picture(&again));
    session.undo().unwrap();
    assert_eq!(picture(session.document()).bgra(), before.bgra(), "撤销");
}

#[test]
fn moving_a_clipped_object_keeps_the_same_part_visible() {
    // 60×60 的红方块只露出右下角 30×30
    let content = "q 40 20 30 30 re W n 1 0 0 rg 10 20 60 60 re f Q";
    transformed(
        content,
        Matrix::translation(50.0, 10.0),
        |before, after, saved| {
            assert_eq!(red(before), Some((40, 150, 69, 179)));
            assert_eq!(red(after), Some((90, 140, 119, 169)));
            assert_eq!(saved.bgra(), after.bgra());
        },
    );
}

#[test]
fn scaling_a_clipped_object_scales_the_clip_too() {
    let content = "q 40 20 30 30 re W n 1 0 0 rg 10 20 60 60 re f Q";
    // 以 (40, 20) 为中心放大一倍
    let double = Matrix {
        a: 2.0,
        b: 0.0,
        c: 0.0,
        d: 2.0,
        e: -40.0,
        f: -20.0,
    };
    transformed(content, double, |_, after, saved| {
        assert_eq!(red(after), Some((40, 120, 99, 179)));
        assert_eq!(saved.bgra(), after.bgra());
    });
}

/// 几个对象共用一条剪切时，只有动了的那个带着走。
#[test]
fn other_objects_under_the_same_clip_stay() {
    let content = "q 40 20 60 60 re W n 1 0 0 rg 10 20 60 60 re f 0 0 1 rg 80 20 60 60 re f Q";
    transformed(
        content,
        Matrix::translation(0.0, 80.0),
        |before, after, _| {
            assert_eq!(red(after), red(before));
            // 蓝的只露出 80–100，挪到了上面
            let blue = |bitmap: &Bitmap, x, y| bitmap.pixel(x, y) == [255, 0, 0, 255];
            assert!(blue(before, 90, 150) && !blue(before, 90, 70));
            assert!(!blue(after, 90, 150) && blue(after, 90, 70) && !blue(after, 105, 70));
        },
    );
}

/// 用文字做的剪切（`Tr 7`）：文字没动时剪切也不动，对象在字里面挪；整个剪切丢掉、红方块全露出来才是错的。
#[test]
fn an_object_clipped_by_text_moves_under_the_text() {
    for extra in ["", "0 0 200 100 re W n "] {
        transformed(
            &clipped_by_text(extra),
            Matrix::translation(30.0, 0.0),
            |before, after, saved| {
                let (Some(was), Some(now)) = (red(before), red(after)) else {
                    panic!("红的都没了");
                };
                assert!(now.0 >= was.0 && now.2 <= was.2, "{was:?} {now:?}");
                assert_eq!((now.1, now.3), (was.1, was.3));
                assert_eq!(saved.bgra(), after.bgra());
            },
        );
    }
}

/// 剪切用的文字和对象一起移动：露出来的一块不变。
#[test]
fn text_and_the_object_it_clips_move_together() {
    let _guard = crate::pdfium_lock::lock();
    let lib = Library::init().unwrap();
    let doc = Document::load_bytes(&lib, pdf(&clipped_by_text("")), None).unwrap();
    let mut session = Session::from_document(&lib, doc);
    let before = red(&picture(session.document())).unwrap();
    let ids: Vec<ObjectId> = session.objects(0).unwrap().iter().map(|o| o.id).collect();
    assert_eq!(ids.len(), 2);
    session
        .transform(&ids, Matrix::translation(30.0, 60.0))
        .unwrap();
    let moved = (before.0 + 30, before.1 - 60, before.2 + 30, before.3 - 60);
    assert_eq!(red(&picture(session.document())), Some(moved));
}

/// “HI”两个字当剪切，露出后面的红方块。
fn clipped_by_text(extra: &str) -> String {
    format!("q {extra}BT /F1 80 Tf 7 Tr 20 20 Td (HI) Tj ET 1 0 0 rg 0 0 150 150 re f Q")
}
