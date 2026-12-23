//! 打开时补的内容组资源、坏页（内容组借页面的字体、图像、图形状态；页的类型写错），和补不了（加了密）时的拒绝。

use std::sync::Arc;

use magpdf_content::PdfDocument;
use magpdf_content::pdf::object::PdfObject;
use magpdf_content::pdf::repair;
use magpdf_ipc::messages::{LineDash, ShapeKind};
use pdfium_sys::{Bitmap, Document, Library, ObjectKind, RenderOptions};

use super::{BORROWED, BROKEN};
use crate::component::{ComponentKind, ComponentSpec};
use crate::edit::{EditError, ObjectId, Paint, Session, ShapeSpec};

// ---- 样本 ----

fn with_lib(f: impl FnOnce(&Library)) {
    let _guard = crate::pdfium_lock::lock();
    let lib = Library::init().unwrap();
    f(&lib);
}

/// 按对象（从 1 号起，1 号是目录）拼一份经典交叉引用表的 PDF。
fn assemble(objects: &[Vec<u8>], trailer_extra: &str) -> Vec<u8> {
    let mut out = b"%PDF-1.7\n".to_vec();
    let mut offsets = Vec::new();
    for (index, object) in objects.iter().enumerate() {
        offsets.push(out.len());
        out.extend(format!("{} 0 obj\n", index + 1).into_bytes());
        out.extend_from_slice(object);
        out.extend_from_slice(b"\nendobj\n");
    }
    let xref = out.len();
    out.extend(format!("xref\n0 {}\n0000000000 65535 f \n", objects.len() + 1).into_bytes());
    for offset in offsets {
        out.extend(format!("{offset:010} 00000 n \n").into_bytes());
    }
    out.extend(
        format!(
            "trailer\n<< /Size {} /Root 1 0 R {trailer_extra} >>\nstartxref\n{xref}\n%%EOF\n",
            objects.len() + 1
        )
        .into_bytes(),
    );
    out
}

fn stream(dict: &str, data: &[u8]) -> Vec<u8> {
    let mut out = format!("<< {dict} /Length {} >>\nstream\n", data.len()).into_bytes();
    out.extend_from_slice(data);
    out.extend_from_slice(b"\nendstream");
    out
}

fn dict(body: &str) -> Vec<u8> {
    body.as_bytes().to_vec()
}

const FONT: &str = "<< /Type /Font /Subtype /Type1 /BaseFont /Courier-Bold >>";

/// 内容组的内容：用页面的字体、图形状态、图像。占页面下面四分之三。
fn form_content(word: &str) -> Vec<u8> {
    format!(
        "BT /F1 30 Tf 20 100 Td ({word}) Tj ET q /GS0 gs 1 0 0 rg 20 20 60 60 re f Q \
         q 40 0 0 40 120 30 cm /Im Do Q"
    )
    .into_bytes()
}

fn form_dict(extra: &str) -> String {
    format!("/Type /XObject /Subtype /Form /BBox [0 0 200 150] {extra}")
}

fn image() -> Vec<u8> {
    stream(
        "/Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8 \
         /Filter /ASCIIHexDecode",
        b"00ff000000ff0000ff00ff00>",
    )
}

/// 老写法的单证：`pages` 页，每页内容组上面一行标题，内容组不带资源。对象：1 目录、2 页树、3 F1、4 F2、
/// 5 图形状态、6 图像，之后每页三个（页、内容、内容组）。
fn old_style(pages: usize) -> Vec<u8> {
    old_style_with(pages, "")
}

/// 同 [`old_style`]，内容组的字典里多写 `extra`。
fn old_style_with(pages: usize, extra: &str) -> Vec<u8> {
    let mut objects = vec![
        dict("<< /Type /Catalog /Pages 2 0 R >>"),
        Vec::new(),
        dict(FONT),
        dict("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"),
        dict("<< /Type /ExtGState /ca 0.5 >>"),
        image(),
    ];
    let mut kids = Vec::new();
    for page in 0..pages {
        let number = objects.len() + 1;
        kids.push(format!("{number} 0 R"));
        objects.push(dict(&format!(
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Font << /F1 3 0 R \
             /F2 4 0 R >> /ExtGState << /GS0 5 0 R >> /XObject << /Im 6 0 R /Fm {} 0 R >> >> \
             /Contents {} 0 R >>",
            number + 2,
            number + 1
        )));
        objects.push(stream("", b"BT /F2 14 Tf 20 180 Td (Title) Tj ET /Fm Do"));
        objects.push(stream(
            &form_dict(extra),
            &form_content(&format!("Form{page}")),
        ));
    }
    objects[1] = dict(&format!(
        "<< /Type /Pages /Kids [{}] /Count {pages} >>",
        kids.join(" ")
    ));
    assemble(&objects, "")
}

/// 两页共用一份页面资源（对象 3），各画各的内容组（10、11）。
fn shared_resources() -> Vec<u8> {
    assemble(
        &[
            dict("<< /Type /Catalog /Pages 2 0 R >>"),
            dict("<< /Type /Pages /Kids [4 0 R 5 0 R] /Count 2 >>"),
            dict(
                "<< /Font << /F1 6 0 R >> /ExtGState << /GS0 7 0 R >> /XObject << /Im 8 0 R \
                 /A 10 0 R /B 11 0 R >> >>",
            ),
            dict(
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources 3 0 R /Contents 9 0 R >>",
            ),
            dict(
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources 3 0 R /Contents 12 0 R >>",
            ),
            dict(FONT),
            dict("<< /Type /ExtGState /ca 0.5 >>"),
            image(),
            stream("", b"/A Do"),
            stream(&form_dict(""), &form_content("AAA")),
            stream(&form_dict(""), &form_content("BBB")),
            stream("", b"/B Do"),
        ],
        "",
    )
}

/// 和 pdfium 测试集的 `bad_page_type.pdf` 一样：两页，第二页的 `/Type` 是 `/Template`。
fn bad_page_type() -> Vec<u8> {
    assemble(
        &[
            dict("<< /Type /Catalog /Pages 2 0 R >>"),
            dict("<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>"),
            dict("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 200] /Contents 5 0 R >>"),
            dict("<< /Type /Template /Parent 2 0 R /MediaBox [0 0 200 100] /Contents 6 0 R >>"),
            stream("", b"0 0 1 rg 25 50 50 100 re f"),
            stream("", b"1 0 0 rg 50 25 100 50 re f"),
        ],
        "",
    )
}

/// 加了密（标准安全处理器 40 位 RC4，两个口令都是空的，打开不用输口令）的文件。O、U 按空口令、这个 /ID 算好。
const ENCRYPT: &str = "<< /Filter /Standard /V 1 /R 2 /P -4 \
    /O <2055C756C72E1AD702608E8196ACAD447AD32D17CFF583235F6DD15FED7DAB67> \
    /U <B6271BB74F4FD4BF931172DCDE8682912EDC27B84AD0DC7CB83DC19FB91734D5> >>";
const ID: &str = "/ID [<000102030405060708090A0B0C0D0E0F> <000102030405060708090A0B0C0D0E0F>]";

/// 加了密、内容组借页面字体。内容流（对象 4、6）按那个口令加好密。
fn encrypted_borrowing() -> Vec<u8> {
    assemble(
        &[
            dict("<< /Type /Catalog /Pages 2 0 R >>"),
            dict("<< /Type /Pages /Kids [3 0 R] /Count 1 >>"),
            dict(
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Font << /F1 5 0 R >> \
                 /XObject << /Fm 6 0 R >> >> /Contents 4 0 R >>",
            ),
            // q /Fm Do Q
            stream("", b"\x06\x63\x01\xfc\x74\x83\x1d\x5f\x8c\xde"),
            dict(FONT),
            // BT /F1 40 Tf 10 100 Td (Hello) Tj ET
            stream(
                "/Type /XObject /Subtype /Form /BBox [0 0 200 200]",
                b"\xb6\xe9\x12\xb5\x35\x39\xf4\x12\x16\x3b\x63\x24\x28\x02\x12\x0b\x7e\x77\xe2\x12\xb9\x93\
                  \xaa\x6b\x70\x7f\xb0\xd3\xf0\xc0\x47\xe6\x4f\xa7\x2b\xa3",
            ),
            dict(ENCRYPT),
        ],
        &format!("/Encrypt 7 0 R {ID}"),
    )
}

/// 加了密、第二页类型写错。
fn encrypted_bad_page() -> Vec<u8> {
    assemble(
        &[
            dict("<< /Type /Catalog /Pages 2 0 R >>"),
            dict("<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>"),
            dict("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 200] >>"),
            dict("<< /Type /Template /Parent 2 0 R /MediaBox [0 0 200 100] >>"),
            dict(ENCRYPT),
        ],
        &format!("/Encrypt 5 0 R {ID}"),
    )
}

// ---- 小工具 ----

fn open(lib: &Library, bytes: Vec<u8>) -> Session<'_> {
    Session::from_document(lib, Document::load_bytes(lib, bytes, None).unwrap())
}

fn render(doc: &Document<'_>, page: usize) -> Bitmap {
    let page = doc.load_page(page).unwrap();
    page.render(RenderOptions::dpi(144.0)).unwrap()
}

/// 不经过我们补的那一步，PDFium 直接打开这份字节画出来的样子。
fn plain(lib: &Library, bytes: &[u8], page: usize) -> Bitmap {
    render(
        &Document::load_bytes(lib, bytes.to_vec(), None).unwrap(),
        page,
    )
}

/// 页面下面四分之三（内容组占的地方）逐像素一样。
#[track_caller]
fn assert_form_same(got: &Bitmap, want: &Bitmap, what: &str) {
    assert_eq!((got.width(), got.height()), (want.width(), want.height()));
    let top = got.height() / 4;
    let different = (top..got.height())
        .filter(|&y| got.row(y) != want.row(y))
        .count();
    assert_eq!(different, 0, "{what}");
    let ink = (top..want.height()).any(|y| want.row(y).chunks(4).any(|p| p[..3] != [255; 3]));
    assert!(ink, "内容组确实画出了东西");
}

fn square(from: (f32, f32), to: (f32, f32)) -> ShapeSpec {
    ShapeSpec {
        kind: ShapeKind::Rect,
        from,
        to,
        radius: 0.0,
        fill: Some(Paint::Rgb([0, 0, 255])),
        stroke: None,
        line_width: 1.0,
        dash: LineDash::Solid,
        opacity: 1.0,
    }
}

fn stamp() -> ComponentSpec {
    ComponentSpec {
        kind: ComponentKind::TextStamp,
        content: "COPY".to_owned(),
        size: ComponentKind::TextStamp.default_size(),
        ec_level: None,
        color: Some("#c62828".to_owned()),
        border: Some("double".to_owned()),
        date_format: None,
        checkbox: None,
        extra: Default::default(),
    }
}

fn text_object(session: &mut Session<'_>, page: usize) -> ObjectId {
    session
        .objects(page)
        .unwrap()
        .into_iter()
        .find(|object| object.kind == ObjectKind::Text)
        .unwrap()
        .id
}

fn parsed(bytes: &Arc<Vec<u8>>) -> PdfDocument {
    PdfDocument::load_shared(Arc::clone(bytes)).unwrap()
}

/// 内容组有没有自己的 `/Resources`。
fn has_resources(pdf: &PdfDocument, number: u32) -> bool {
    let Some(PdfObject::Stream(form)) = pdf.object(number) else {
        panic!("对象 {number} 不是流");
    };
    form.dict.get(b"Resources").is_some()
}

#[track_caller]
fn refused<T: std::fmt::Debug>(result: Result<T, EditError>, reason: &str) {
    match result {
        Err(EditError::PageNotEditable { reason: got, .. }) => assert_eq!(got, reason),
        other => panic!("{other:?}"),
    }
}

// ---- 量耗时 ----

/// 写一份大文件：`pages` 页，每页一张 `image_bytes` 字节的灰度图和 `forms` 个带自己资源的内容组（认借资源的
/// 内容组时要逐个解析，是最费的情形）。
fn write_big(path: &std::path::Path, pages: usize, image_bytes: usize, forms: usize) {
    use std::io::Write as _;
    let mut out = std::io::BufWriter::new(std::fs::File::create(path).unwrap());
    let mut offsets = Vec::new();
    let mut at = 0usize;
    let put = |out: &mut dyn std::io::Write, at: &mut usize, data: &[u8]| {
        out.write_all(data).unwrap();
        *at += data.len();
    };
    put(&mut out, &mut at, b"%PDF-1.7\n");
    let per_page = 3 + forms;
    let kids: Vec<String> = (0..pages)
        .map(|page| format!("{} 0 R", 4 + page * per_page))
        .collect();
    let mut object = |out: &mut dyn std::io::Write, at: &mut usize, body: &[u8]| {
        offsets.push(*at);
        put(out, at, format!("{} 0 obj\n", offsets.len()).as_bytes());
        put(out, at, body);
        put(out, at, b"\nendobj\n");
    };
    object(&mut out, &mut at, b"<< /Type /Catalog /Pages 2 0 R >>");
    object(
        &mut out,
        &mut at,
        format!(
            "<< /Type /Pages /Kids [{}] /Count {pages} >>",
            kids.join(" ")
        )
        .as_bytes(),
    );
    object(&mut out, &mut at, FONT.as_bytes());
    let width = 1000;
    let image_data = vec![0x80u8; image_bytes.max(width)];
    for page in 0..pages {
        let first = 4 + page * per_page;
        let listed: String = (0..forms)
            .map(|i| format!("/Fm{i} {} 0 R ", first + 3 + i))
            .collect();
        object(
            &mut out,
            &mut at,
            format!(
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /XObject << /Im {} 0 R \
                 {listed}>> >> /Contents {} 0 R >>",
                first + 1,
                first + 2
            )
            .as_bytes(),
        );
        object(
            &mut out,
            &mut at,
            &stream(
                &format!(
                    "/Type /XObject /Subtype /Image /Width {width} /Height {} /ColorSpace /DeviceGray \
                     /BitsPerComponent 8",
                    image_data.len() / width
                ),
                &image_data[..image_data.len() / width * width],
            ),
        );
        object(
            &mut out,
            &mut at,
            &stream("", b"q 200 0 0 200 0 0 cm /Im Do Q"),
        );
        for _ in 0..forms {
            object(
                &mut out,
                &mut at,
                &stream(
                    &form_dict("/Resources << /Font << /F1 3 0 R >> >>"),
                    b"BT /F1 12 Tf (x) Tj ET",
                ),
            );
        }
    }
    let xref = at;
    put(
        &mut out,
        &mut at,
        format!("xref\n0 {}\n0000000000 65535 f \n", offsets.len() + 1).as_bytes(),
    );
    for offset in &offsets {
        put(
            &mut out,
            &mut at,
            format!("{offset:010} 00000 n \n").as_bytes(),
        );
    }
    put(
        &mut out,
        &mut at,
        format!(
            "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n",
            offsets.len() + 1
        )
        .as_bytes(),
    );
    out.flush().unwrap();
}

/// 打开一份没有借资源内容组、没有坏页的大文件时，补的那一步占打开总时间多少。打开照引擎进程的样子：读文件、
/// PDFium 打开、接管（含补的那一步）、第一页的尺寸、全部页的尺寸。
#[test]
#[ignore = "量耗时用：cargo test -p magpdf-engine --release prepare -- --ignored --nocapture"]
fn measure_the_time_spent_preparing() {
    use std::time::Instant;
    let dir = std::env::temp_dir().join(format!("magpdf-prepare-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    with_lib(|lib| {
        for (name, pages, image_bytes, forms) in [
            ("500 页、500 MB 图像", 500, 1_000_000, 0),
            ("2000 页、每页 20 个带资源的内容组", 2000, 1000, 20),
            (
                "2000 页、500 MB 图像、每页 20 个带资源的内容组",
                2000,
                250_000,
                20,
            ),
        ] {
            let path = dir.join("big.pdf");
            write_big(&path, pages, image_bytes, forms);
            let size = std::fs::metadata(&path).unwrap().len();
            // 打开一次：读、PDFium 打开、（要补时）补、第一页、全部页的尺寸
            let open = |prepare: bool| {
                let start = Instant::now();
                let bytes = Arc::new(std::fs::read(&path).unwrap());
                let doc = Document::load_shared(lib, Arc::clone(&bytes), None).unwrap();
                let (doc, source) = if prepare {
                    super::prepare(lib, doc)
                } else {
                    (doc, super::Source::default())
                };
                doc.page(0).unwrap();
                for page in 0..pages {
                    doc.page_size(page).unwrap();
                }
                let took = start.elapsed();
                assert!(source.original.is_none());
                assert_eq!(Arc::strong_count(&bytes), 2, "没复制字节、没留下别的引用");
                took.as_secs_f64() * 1000.0
            };
            let median = |prepare: bool| {
                let mut times: Vec<f64> = (0..5).map(|_| open(prepare)).collect();
                times.sort_by(f64::total_cmp);
                times[2]
            };
            let (without, with) = (median(false), median(true));
            println!(
                "{name}（{} MB）：不补 {without:.1} ms，补 {with:.1} ms，多花的占打开总时间 {:.1}%",
                size / 1_000_000,
                (with - without) / with * 100.0
            );
            let bytes = Arc::new(std::fs::read(&path).unwrap());
            let doc = Document::load_shared(lib, Arc::clone(&bytes), None).unwrap();
            let start = Instant::now();
            assert!((0..pages).all(|page| doc.page_size(page).is_ok()));
            let sizes = start.elapsed();
            let start = Instant::now();
            let pdf = PdfDocument::load_shared(bytes).unwrap();
            let parsed = start.elapsed();
            let start = Instant::now();
            assert!(!repair::may_borrow(&pdf));
            println!(
                "  其中页尺寸 {sizes:?}，解析交叉引用 {parsed:?}，找内容组 {:?}",
                start.elapsed()
            );
        }
    });
    std::fs::remove_dir_all(&dir).unwrap();
}

// ---- 内容组借页面资源 ----

#[test]
fn opening_without_changes_saves_the_same_bytes() {
    with_lib(|lib| {
        for original in [old_style(2), shared_resources(), bad_page_type()] {
            let mut session = open(lib, original.clone());
            for page in 0..2 {
                assert_eq!(session.check_fidelity(page).unwrap(), None);
                session.objects(page).unwrap();
            }
            let saved = session.save_incremental().unwrap();
            assert!(saved.bytes[..] == original[..], "一个字节也不变");
            assert_eq!(saved.appended, Some(0));
        }
    });
}

#[test]
fn adding_and_editing_keeps_what_the_forms_draw() {
    with_lib(|lib| {
        let original = old_style(1);
        let want = plain(lib, &original, 0);
        let mut session = open(lib, original.clone());
        assert_eq!(&render(session.document(), 0), &want, "补过的画得一样");

        session
            .insert_shape(0, &square((150.0, 5.0), (190.0, 25.0)))
            .unwrap();
        session
            .place_component(0, &stamp(), (100.0, 198.0))
            .unwrap();
        let title = text_object(&mut session, 0);
        session.set_text(title, "Titel").unwrap();
        assert_form_same(&render(session.document(), 0), &want, "内存里");

        let saved = session.save_incremental().unwrap();
        assert!(saved.bytes.starts_with(&original), "原来的字节不动");
        assert_form_same(&plain(lib, &saved.bytes, 0), &want, "增量保存");
        assert!(has_resources(&parsed(&saved.bytes), 9), "内容组写进去了");
        session.mark_saved(&saved);
        let full = session.save_full().unwrap();
        assert_form_same(&plain(lib, &full.bytes, 0), &want, "完整保存");

        // 存过以后再改、撤销，照样接在后面
        for _ in 0..3 {
            session.undo().unwrap();
        }
        let again = session.save_incremental().unwrap();
        assert!(again.bytes.starts_with(&saved.bytes));
        assert_form_same(&plain(lib, &again.bytes, 0), &want, "撤销以后");
    });
}

#[test]
fn only_the_forms_of_changed_pages_are_written() {
    with_lib(|lib| {
        let original = old_style(2);
        let wants = [plain(lib, &original, 0), plain(lib, &original, 1)];
        let mut session = open(lib, original.clone());
        session
            .insert_shape(1, &square((150.0, 5.0), (190.0, 25.0)))
            .unwrap();
        let saved = session.save_incremental().unwrap();
        let pdf = parsed(&saved.bytes);
        assert!(!has_resources(&pdf, 9), "第一页的内容组没有写");
        assert!(has_resources(&pdf, 12));
        for (page, want) in wants.iter().enumerate() {
            assert_form_same(&plain(lib, &saved.bytes, page), want, "增量保存");
        }

        // 几页共用一份资源：PDFium 给改过的页复制一份资源再删，别的页的内容组照样借得到
        let original = shared_resources();
        let wants = [plain(lib, &original, 0), plain(lib, &original, 1)];
        let mut session = open(lib, original.clone());
        session
            .insert_shape(0, &square((150.0, 5.0), (190.0, 25.0)))
            .unwrap();
        let saved = session.save_incremental().unwrap();
        let pdf = parsed(&saved.bytes);
        assert!(has_resources(&pdf, 10));
        assert!(!has_resources(&pdf, 11));
        for (page, want) in wants.iter().enumerate() {
            assert_form_same(&plain(lib, &saved.bytes, page), want, "共用资源");
        }
    });
}

#[test]
fn inserted_and_loaded_documents_are_patched_too() {
    with_lib(|lib| {
        let original = old_style(1);
        let want = plain(lib, &original, 0);
        let mut session = Session::create(lib).unwrap();
        session.add_blank_page(200.0, 200.0).unwrap();
        session
            .insert_document_pages(1, Arc::new(original.clone()), None)
            .unwrap();
        session
            .insert_shape(1, &square((150.0, 5.0), (190.0, 25.0)))
            .unwrap();
        assert_form_same(&render(session.document(), 1), &want, "插进来的页");
        let full = session.save_full().unwrap();
        assert_form_same(&plain(lib, &full.bytes, 1), &want, "插进来的页存盘");

        // 批量、拆分、套打底图走的 `load`
        let doc = super::load(lib, Arc::new(original), None).unwrap();
        {
            let page = doc.load_page(0).unwrap();
            drop(page.detach_at(0).unwrap());
            page.generate_content().unwrap();
        }
        let saved = doc
            .save_to_vec(pdfium_sys::SaveFlags::NO_INCREMENTAL)
            .unwrap();
        assert_form_same(&plain(lib, &saved, 0), &want, "load");
    });
}

/// 内容组自己有资源、缺类（没写、null、不是字典）时借页面的：补好以后往页上加东西不把它借的删掉。
#[test]
fn forms_lacking_a_category_keep_what_they_borrow() {
    with_lib(|lib| {
        for extra in [
            "/Resources << /ProcSet [/PDF /Text /ImageC] >>",
            "/Resources << /Font null /XObject 0 >>",
        ] {
            let original = old_style_with(1, extra);
            let want = plain(lib, &original, 0);
            let mut session = open(lib, original.clone());
            assert_eq!(
                &render(session.document(), 0),
                &want,
                "{extra}：补过的画得一样"
            );
            session
                .insert_shape(0, &square((150.0, 5.0), (190.0, 25.0)))
                .unwrap();
            assert_form_same(&render(session.document(), 0), &want, "内存里");
            let saved = session.save_incremental().unwrap();
            assert!(saved.bytes.starts_with(&original), "原来的字节不动");
            assert_form_same(&plain(lib, &saved.bytes, 0), &want, "增量保存");
            let full = session.save_full().unwrap();
            assert_form_same(&plain(lib, &full.bytes, 0), &want, "完整保存");
            // 原有对象也能改了
            assert_eq!(session.check_fidelity(0).unwrap(), None);
        }
    });
}

/// 借资源的内容组里有没写资源的 Type3 字体：字形用的页面资源一起借（不借的话打开时字形里的图就没了）。
#[test]
fn glyphs_of_a_bare_type3_font_keep_their_images() {
    let original = assemble(
        &[
            dict("<< /Type /Catalog /Pages 2 0 R >>"),
            dict("<< /Type /Pages /Kids [3 0 R] /Count 1 >>"),
            dict(
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Font << /T3 4 0 R >> \
                 /XObject << /Fm 6 0 R /G 7 0 R >> >> /Contents 5 0 R >>",
            ),
            dict(
                "<< /Type /Font /Subtype /Type3 /FontBBox [0 0 1000 1000] /FontMatrix [0.001 0 0 0.001 0 0] \
                 /CharProcs << /a 8 0 R >> /Encoding << /Differences [97 /a] >> /FirstChar 97 /LastChar 97 \
                 /Widths [1000] >>",
            ),
            stream("", b"/Fm Do"),
            stream(&form_dict(""), b"BT /T3 100 Tf 50 30 Td (a) Tj ET"),
            image(),
            stream("", b"1000 0 d0 q 1000 0 0 1000 0 0 cm /G Do Q"),
        ],
        "",
    );
    with_lib(|lib| {
        let want = plain(lib, &original, 0);
        let mut session = open(lib, original.clone());
        assert_form_same(&render(session.document(), 0), &want, "补过的画得一样");
        session
            .insert_shape(0, &square((150.0, 5.0), (190.0, 25.0)))
            .unwrap();
        let saved = session.save_incremental().unwrap();
        assert_form_same(&plain(lib, &saved.bytes, 0), &want, "增量保存");
    });
}

#[test]
fn encrypted_borrowing_pages_cannot_be_written() {
    with_lib(|lib| {
        let original = encrypted_borrowing();
        let want = plain(lib, &original, 0);
        let mut session = open(lib, original.clone());
        assert_eq!(&render(session.document(), 0), &want);
        assert_eq!(session.check_fidelity(0).unwrap(), Some(BORROWED));
        refused(
            session.insert_shape(0, &square((5.0, 5.0), (25.0, 25.0))),
            BORROWED,
        );
        refused(
            session.place_component(0, &stamp(), (10.0, 190.0)),
            BORROWED,
        );
        let form = session.objects(0).unwrap()[0].id;
        refused(session.delete(&[form]), BORROWED);
        refused(
            session.transform(&[form], pdfium_sys::Matrix::translation(1.0, 0.0)),
            BORROWED,
        );
        let clip = {
            let mut source = Session::create(lib).unwrap();
            source.add_blank_page(200.0, 200.0).unwrap();
            let id = source
                .insert_shape(0, &square((5.0, 5.0), (25.0, 25.0)))
                .unwrap()
                .0;
            source.copy(&[id]).unwrap()
        };
        refused(session.paste(0, &clip, None), BORROWED);
        assert_eq!(session.version(), 0);
        assert_eq!(&render(session.document(), 0), &want);
        // 不写内容流的照常
        session.rotate_pages(&[0], 1).unwrap();
        session.undo().unwrap();

        // 插进别的文档时去掉加密补好，可以改
        let mut other = Session::create(lib).unwrap();
        other.add_blank_page(200.0, 200.0).unwrap();
        other
            .insert_document_pages(1, Arc::new(original), None)
            .unwrap();
        other
            .insert_shape(1, &square((5.0, 5.0), (25.0, 25.0)))
            .unwrap();
        let full = other.save_full().unwrap();
        let got = plain(lib, &full.bytes, 1);
        let half = got.height() / 3;
        assert!(
            (half..got.height()).all(|y| got.row(y) == want.row(y)),
            "内容组画的字还在"
        );
    });
}

// ---- 坏页 ----

#[test]
fn a_mistyped_page_no_longer_aborts_and_is_fixed_when_needed() {
    with_lib(|lib| {
        let original = bad_page_type();
        let mut session = open(lib, original.clone());
        assert_eq!(session.page_count(), 2);
        assert!(session.document().page_size(1).is_ok(), "打得开了");
        // 没有补的话，这里生成内容流会让进程中止
        session
            .insert_shape(0, &square((5.0, 5.0), (25.0, 25.0)))
            .unwrap();
        let saved = session.save_incremental().unwrap();
        assert!(saved.bytes.starts_with(&original));
        // 坏页没改过，原样留着；重新打开再补
        assert!(
            Document::load_bytes(lib, saved.bytes.to_vec(), None)
                .unwrap()
                .page_size(1)
                .is_err()
        );
        let mut reopened = open(lib, saved.bytes.to_vec());
        reopened
            .insert_shape(1, &square((5.0, 5.0), (25.0, 25.0)))
            .unwrap();
        let fixed = reopened.save_incremental().unwrap();
        for page in 0..2 {
            assert!(
                plain(lib, &fixed.bytes, page)
                    .row(20)
                    .chunks(4)
                    .any(|p| p[..3] != [255; 3]),
                "第 {page} 页画上了方块"
            );
        }

        // 调页序时页树重写，坏页要一起改好
        let mut session = open(lib, original.clone());
        session.move_pages(&[1], 0).unwrap();
        let moved = session.save_incremental().unwrap();
        let doc = Document::load_bytes(lib, moved.bytes.to_vec(), None).unwrap();
        assert_eq!(doc.page_size(0).unwrap(), (200.0, 100.0));
        assert_eq!(doc.page_size(1).unwrap(), (100.0, 200.0));
    });
}

#[test]
fn an_encrypted_file_with_a_mistyped_page_is_read_only() {
    with_lib(|lib| {
        let mut session = open(lib, encrypted_bad_page());
        assert_eq!(session.page_count(), 2);
        for page in 0..2 {
            // 打开就知道，不用等校验
            assert_eq!(session.known_fidelity(page), Some(Some(BROKEN)));
            assert_eq!(session.check_fidelity(page).unwrap(), Some(BROKEN));
            refused(
                session.insert_shape(page, &square((5.0, 5.0), (25.0, 25.0))),
                BROKEN,
            );
            refused(
                session.place_component(page, &stamp(), (10.0, 50.0)),
                BROKEN,
            );
        }
        session.rotate_pages(&[0], 1).unwrap();
        assert!(session.save_full().is_ok());
    });
}
