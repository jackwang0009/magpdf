//! 别的软件做的图层（默认关着、只在屏幕上显示、只打印）跟着取出去的页走（[`Session::extract_pages`]、
//! [`Session::extract_pages_for_print`]），画出来和原来一样。

use magpdf_content::PdfDocument;
use magpdf_content::pdf::PdfObject;
use magpdf_content::pdf::overlay::add_layer;
use pdfium_sys::{Bitmap, Document, Library, Matrix, RenderFlags, RenderOptions};

use super::{ObjectId, Session};

fn with_lib(f: impl FnOnce(&Library)) {
    let _guard = crate::pdfium_lock::lock();
    let lib = Library::init().expect("PDFium");
    f(&lib);
}

// ---- 现做的样本 ----

/// 按先后编号（从 1 起）拼成一份文件，第一个是目录；`trailer` 是尾部字典里另外的项。
fn assemble(objects: &[Vec<u8>], trailer: &str) -> Vec<u8> {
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
            "trailer\n<< /Size {} /Root 1 0 R {trailer}>>\nstartxref\n{xref}\n%%EOF\n",
            objects.len() + 1
        )
        .into_bytes(),
    );
    out
}

fn text(value: impl Into<String>) -> Vec<u8> {
    value.into().into_bytes()
}

fn stream(dict: &str, data: &[u8]) -> Vec<u8> {
    let mut out = format!("<< {dict} /Length {} >>\nstream\n", data.len()).into_bytes();
    out.extend_from_slice(data);
    out.extend_from_slice(b"\nendstream");
    out
}

/// 五个别的软件做的图层，对象号 3–7。第二、三个另由 `/AS` 照它们的 `/Usage` 定开关；第四个组字典自己说屏幕上
/// 不显示。
const GROUPS: [&str; 5] = [
    "<< /Type /OCG /Name (off) >>",
    "<< /Type /OCG /Name (print only) /Usage << /Print << /PrintState /ON >> >> >>",
    "<< /Type /OCG /Name (screen only) /Usage << /View << /ViewState /ON >> \
     /Print << /PrintState /OFF >> >> >>",
    "<< /Type /OCG /Name (view off) /Usage << /View << /ViewState /OFF >> >> >>",
    "<< /Type /OCG /Name (on) >>",
];
const CONFIG: &str = "/OFF [3 0 R 4 0 R] /AS [<< /Event /View /OCGs [4 0 R 5 0 R] /Category [/View] >> \
                      << /Event /Print /OCGs [4 0 R 5 0 R] /Category [/Print] >>]";
/// 屏幕上、打印时每个图层里的方块画不画得出来。
const SCREEN: [bool; 5] = [false, false, true, false, true];
const PAPER: [bool; 5] = [false, true, false, false, true];

/// `pages` 页、每页 200 × 200：五个图层里各一个黑方块（y 90–110，从 x = 10 起每隔 30 一个），不在图层里的一个红
/// 方块（第 i 页画在 x = 10 + 30·i、y 20–30，认得出是哪一页）。
#[derive(Default)]
struct Sample {
    pages: usize,
    /// 目录里另外的项。
    catalog: String,
    /// 页面字典里另外的项。
    page: String,
    /// 资源里另外的项。
    resources: String,
    /// 内容流后面另外的。
    content: String,
    /// 排在页面后面的对象，号从 8 + 2·页数起。
    objects: Vec<Vec<u8>>,
}

impl Sample {
    fn new(pages: usize) -> Self {
        Self {
            pages,
            ..Self::default()
        }
    }

    fn build(self) -> Vec<u8> {
        let listed = "3 0 R 4 0 R 5 0 R 6 0 R 7 0 R";
        let kids: Vec<String> = (0..self.pages)
            .map(|i| format!("{} 0 R", 8 + 2 * i))
            .collect();
        let mut objects = vec![
            text(format!(
                "<< /Type /Catalog /Pages 2 0 R /OCProperties << /OCGs [{listed}] /D << {CONFIG} >> >> {} >>",
                self.catalog
            )),
            text(format!(
                "<< /Type /Pages /Kids [{}] /Count {} >>",
                kids.join(" "),
                self.pages
            )),
        ];
        objects.extend(GROUPS.map(text));
        for i in 0..self.pages {
            objects.push(text(format!(
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Properties \
                 << /L0 3 0 R /L1 4 0 R /L2 5 0 R /L3 6 0 R /L4 7 0 R >> {} >> /Contents {} 0 R {} >>",
                self.resources,
                9 + 2 * i,
                self.page
            )));
            let squares: String = (0..5)
                .map(|k| format!("/OC /L{k} BDC 0 g {} 90 20 20 re f EMC ", 10 + 30 * k))
                .collect();
            let content = format!(
                "{squares}q 1 0 0 rg {} 20 10 10 re f Q {}",
                10 + 30 * i,
                self.content
            );
            objects.push(stream("", content.as_bytes()));
        }
        objects.extend(self.objects);
        assemble(&objects, "")
    }
}

/// 加了密（打开密码 `open`、权限密码 `owner`，标准安全处理器 40 位 RC4）的一页：图层 /L 里一个黑方块
/// （x 10–30），图层外面一个（x 40–60），y 都是 90–110。`catalog`：目录里另外的项。O、U、内容流和组名按那个密码、
/// 这个 /ID 算好。
fn encrypted(catalog: &str) -> Vec<u8> {
    const CONTENT: &[u8] = b"\x76\xa0\x9f\x73\xa9\xf6\x77\xc4\x69\x94\x40\x9e\x73\xec\xe0\xaa\xf3\x57\xdd\x2a\
        \xcc\x92\xa1\xe1\x59\xcf\x13\xd0\xa9\x5c\x29\x95\xb6\x8a\x89\x05\x22\x48\x34\x35\x4d\x9a\xeb\x9e\x95\x75\
        \xdd\x2f\x7a\x79\x94\x2e\x6b\x6a\x05\xc1";
    assemble(
        &[
            text(format!("<< /Type /Catalog /Pages 2 0 R {catalog} >>")),
            text("<< /Type /Pages /Kids [3 0 R] /Count 1 >>"),
            text(
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Properties \
                 << /L 5 0 R >> >> /Contents 4 0 R >>",
            ),
            stream("", CONTENT),
            text("<< /Type /OCG /Name <D5DE2903CA4A> >>"),
            text(
                "<< /Filter /Standard /V 1 /R 2 /P -4 \
                 /O <8EEB095819662A774442FB072E3D9F19E9D130EC09A4D0061E78FE920F7AB62F> \
                 /U <BE0BE84B1334228F4D8366B1E09FCC8E4A9348C3D4AAB1DD0FD379845A1D0594> >>",
            ),
        ],
        "/Encrypt 6 0 R /ID [<000102030405060708090A0B0C0D0E0F> <000102030405060708090A0B0C0D0E0F>] ",
    )
}

// ---- 看结果 ----

fn open<'lib>(lib: &'lib Library, bytes: Vec<u8>) -> Session<'lib> {
    Session::from_document(lib, Document::load_bytes(lib, bytes, None).expect("打开"))
}

fn render(lib: &Library, bytes: &[u8], page: usize, flags: RenderFlags) -> Bitmap {
    let doc = Document::load_bytes(lib, bytes.to_vec(), None).expect("打开");
    doc.load_page(page)
        .expect("页")
        .render(RenderOptions {
            scale: 1.0,
            flags,
            background: 0xFFFF_FFFF,
        })
        .expect("渲染")
}

fn white(pixel: [u8; 4]) -> bool {
    pixel[..3].iter().all(|channel| *channel > 250)
}

fn red([b, g, r, _]: [u8; 4]) -> bool {
    r > 180 && g < 90 && b < 90
}

/// 每个图层里的方块画出来没有。
fn squares(bitmap: &Bitmap) -> [bool; 5] {
    std::array::from_fn(|k| !white(bitmap.pixel(20 + 30 * k as u32, 100)))
}

/// 红方块在第几个位置：认得出是哪一页。
fn marker(bitmap: &Bitmap) -> Option<u32> {
    (0..6).find(|i| red(bitmap.pixel(15 + 30 * i, 175)))
}

/// 第 `page` 页屏幕上、打印时都和原来的样本一样。
fn assert_layers(lib: &Library, bytes: &[u8], page: usize) {
    let screen = render(lib, bytes, page, RenderFlags::NONE);
    let paper = render(lib, bytes, page, RenderFlags::PRINTING);
    assert_eq!(squares(&screen), SCREEN, "第 {page} 页屏幕上");
    assert_eq!(squares(&paper), PAPER, "第 {page} 页打印时");
}

/// 目录里登记的图层个数。
fn groups(bytes: &[u8]) -> usize {
    let pdf = PdfDocument::load(bytes.to_vec()).expect("解析");
    let Some(properties) = pdf.resolve(pdf.root().expect("目录").get(b"OCProperties")) else {
        return 0;
    };
    match pdf.resolve(properties.as_dict().and_then(|p| p.get(b"OCGs"))) {
        Some(PdfObject::Array(groups)) => groups.len(),
        _ => 0,
    }
}

// ---- 测试 ----

/// 原页上看不见的，取出来的页里也看不见（原来取页丢掉图层设置，打印、导出、拆分出来都看得见）。
#[test]
fn layers_of_other_software_follow_extracted_pages() {
    with_lib(|lib| {
        let source = Sample::new(1).build();
        assert_layers(lib, &source, 0);
        let session = open(lib, source);
        assert!(session.source.foreign_layers);
        for bytes in [
            session.extract_pages(&[0]).unwrap(),
            session.extract_pages_for_print(&[0]).unwrap(),
        ] {
            assert_layers(lib, &bytes, 0);
            assert_eq!(groups(&bytes), 5);
        }
    });
}

#[test]
fn layers_follow_pages_edited_in_this_session() {
    with_lib(|lib| {
        let mut session = open(lib, Sample::new(1).build());
        let ids: Vec<ObjectId> = session.objects(0).unwrap().iter().map(|o| o.id).collect();
        assert_eq!(ids.len(), 6);
        // 只在屏幕上显示的那个方块和红方块往上挪 40
        session
            .transform(&[ids[2], ids[5]], Matrix::translation(0.0, 40.0))
            .unwrap();
        let bytes = session.extract_pages(&[0]).unwrap();
        let screen = render(lib, &bytes, 0, RenderFlags::NONE);
        let paper = render(lib, &bytes, 0, RenderFlags::PRINTING);
        assert_eq!(squares(&screen), [false, false, false, false, true]);
        assert_eq!(squares(&paper), PAPER);
        assert!(!white(screen.pixel(80, 60)), "挪过去的方块屏幕上还看得见");
        assert!(white(paper.pixel(80, 60)), "还是打印不出来");
        assert!(red(screen.pixel(15, 135)), "红方块挪到了新地方");
        assert_eq!(marker(&screen), None);
    });
}

/// 一页取两份、调过页序、删过页（删掉的页还在 PDFium 的文档里）：页对，每页的图层也对。
#[test]
fn layers_follow_pages_copied_twice_reordered_or_deleted() {
    with_lib(|lib| {
        let mut session = open(lib, Sample::new(3).build());
        let check = |bytes: Vec<u8>, markers: &[u32]| {
            let doc = Document::load_bytes(lib, bytes.clone(), None).unwrap();
            assert_eq!(doc.page_count(), markers.len());
            for (page, &expected) in markers.iter().enumerate() {
                assert_layers(lib, &bytes, page);
                let screen = render(lib, &bytes, page, RenderFlags::NONE);
                assert_eq!(marker(&screen), Some(expected), "第 {page} 页");
            }
            assert_eq!(groups(&bytes), 5, "一页复制几份也只登记一次");
        };
        check(session.extract_pages(&[0, 0]).unwrap(), &[0, 0]);
        session.move_pages(&[2], 0).unwrap();
        let order = session.pages().to_vec();
        check(session.extract_pages(&order).unwrap(), &[2, 0, 1]);
        session.delete_pages(&[0]).unwrap();
        let order = session.pages().to_vec();
        check(session.extract_pages_for_print(&order).unwrap(), &[2, 1]);
    });
}

/// 别人的图层、我们设成不打印的内容、套打底图在同一页上。
#[test]
fn other_layers_no_print_content_and_the_backdrop_all_stay() {
    with_lib(|lib| {
        // 页上另有一个表单（蓝方块）当套打底图，登记进目录里原有的图层设置
        let sample = Sample {
            resources: "/XObject << /Fm 10 0 R >>".to_owned(),
            content: "/Fm Do".to_owned(),
            objects: vec![stream(
                "/Type /XObject /Subtype /Form /BBox [0 0 200 200]",
                b"0 0 1 rg 10 150 40 40 re f",
            )],
            ..Sample::new(1)
        };
        let mut session = open(lib, add_layer(&sample.build(), 0).unwrap());
        let ids: Vec<ObjectId> = session.objects(0).unwrap().iter().map(|o| o.id).collect();
        assert_eq!(ids.len(), 7);
        session
            .set_meta_with_print(&ids[5..6], None, None, Some(true))
            .unwrap();
        let bytes = session.extract_pages(&[0]).unwrap();
        assert_layers(lib, &bytes, 0);
        let screen = render(lib, &bytes, 0, RenderFlags::NONE);
        let paper = render(lib, &bytes, 0, RenderFlags::PRINTING);
        assert!(red(screen.pixel(15, 175)) && !white(screen.pixel(30, 30)));
        assert!(white(paper.pixel(15, 175)), "设为不打印的打印不出来");
        assert!(white(paper.pixel(30, 30)), "套打底图打印不出来");
        assert_eq!(groups(&bytes), 7, "五个别人的、底图、不打印各一个");
    });
}

#[test]
fn password_protected_files_keep_their_layers() {
    with_lib(|lib| {
        let unlocked = |catalog: &str| {
            let doc = crate::prepare::open_bytes(lib, encrypted(catalog), Some("open")).unwrap();
            assert!(doc.is_encrypted());
            Session::from_document(lib, doc)
        };
        // 没有图层的照原来的路走
        assert!(!unlocked("").source.foreign_layers);
        let session = unlocked("/OCProperties << /OCGs [5 0 R] /D << /OFF [5 0 R] >> >>");
        assert!(session.source.foreign_layers);
        for bytes in [
            session.extract_pages(&[0]).unwrap(),
            session.extract_pages_for_print(&[0]).unwrap(),
        ] {
            let screen = render(lib, &bytes, 0, RenderFlags::NONE);
            assert!(white(screen.pixel(20, 100)), "关着的图层还是关着");
            assert!(!white(screen.pixel(50, 100)));
            assert_eq!(groups(&bytes), 1);
            let doc = Document::load_bytes(lib, bytes, None).unwrap();
            assert!(!doc.is_encrypted());
        }
    });
}

/// 表单域没有外观流：打印前照值生成在整份的副本上，副本也要带着图层。
#[test]
fn forms_are_filled_in_on_a_copy_that_keeps_the_layers() {
    with_lib(|lib| {
        let sample = Sample {
            catalog: "/AcroForm << /Fields [10 0 R] /DR << /Font << /Helv 11 0 R >> >> \
                      /DA (/Helv 0 Tf 0 g) >>"
                .to_owned(),
            page: "/Annots [10 0 R]".to_owned(),
            objects: vec![
                text(
                    "<< /Type /Annot /Subtype /Widget /FT /Tx /T (f) /V (ABC) /Rect [10 150 100 170] \
                     /DA (/Helv 12 Tf 0 g) /P 8 0 R /F 4 >>",
                ),
                text("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"),
            ],
            ..Sample::new(1)
        };
        let session = open(lib, sample.build());
        let bytes = session.extract_pages_for_print(&[0]).unwrap();
        assert_layers(lib, &bytes, 0);
        let doc = Document::load_bytes(lib, bytes, None).unwrap();
        let annots = doc.load_page(0).unwrap().annotations();
        assert!(annots.iter().any(|a| a.widget && a.has_appearance));
    });
}

/// 取出去的页，照原来的路（不另存整份、不记号）。
fn extracted_as_before(session: &Session<'_>) -> Vec<u8> {
    assert!(!session.source.foreign_layers);
    let bytes = session.extract_pages(&[0]).unwrap();
    assert!(
        !bytes.windows(6).any(|window| window == b"MagSrc"),
        "没走记号那条路"
    );
    bytes
}

/// 没有图层、只有我们自己的图层（套打底图、不打印）的文档照原来的路取页，结果和原来一样。
#[test]
fn documents_without_other_layers_are_read_as_before() {
    with_lib(|lib| {
        // 红方块、黑方块，一个蓝方块的表单
        let plain = assemble(
            &[
                text("<< /Type /Catalog /Pages 2 0 R >>"),
                text("<< /Type /Pages /Kids [3 0 R] /Count 1 >>"),
                text(
                    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources \
                     << /XObject << /Fm 5 0 R >> >> /Contents 4 0 R >>",
                ),
                stream(
                    "",
                    b"q 1 0 0 rg 10 20 10 10 re f Q 0 g 40 90 20 20 re f /Fm Do",
                ),
                stream(
                    "/Type /XObject /Subtype /Form /BBox [0 0 200 200]",
                    b"0 0 1 rg 10 150 40 40 re f",
                ),
            ],
            "",
        );
        let shown = |bytes: &[u8], flags: RenderFlags| {
            let page = render(lib, bytes, 0, flags);
            [(15, 175), (50, 100), (30, 30)].map(|(x, y)| !white(page.pixel(x, y)))
        };
        // 没有图层
        let bytes = extracted_as_before(&open(lib, plain.clone()));
        assert_eq!(shown(&bytes, RenderFlags::PRINTING), [true, true, true]);

        // 套打底图
        let overlay = add_layer(&plain, 0).unwrap();
        let bytes = extracted_as_before(&open(lib, overlay.clone()));
        assert_eq!(shown(&bytes, RenderFlags::NONE), [true, true, true]);
        assert_eq!(shown(&bytes, RenderFlags::PRINTING), [true, true, false]);

        // 这次打开设为不打印的红方块
        let mut session = open(lib, overlay);
        let ids: Vec<ObjectId> = session.objects(0).unwrap().iter().map(|o| o.id).collect();
        session
            .set_meta_with_print(&ids[..1], None, None, Some(true))
            .unwrap();
        let bytes = extracted_as_before(&session);
        assert_eq!(shown(&bytes, RenderFlags::PRINTING), [false, true, false]);

        // 存过盘再打开：目录里登记着我们的两个图层
        let saved = session.save_full().unwrap().bytes.to_vec();
        assert_eq!(groups(&saved), 2);
        let bytes = extracted_as_before(&open(lib, saved));
        assert_eq!(shown(&bytes, RenderFlags::NONE), [true, true, true]);
        assert_eq!(shown(&bytes, RenderFlags::PRINTING), [false, true, false]);
        assert_eq!(groups(&bytes), 2);
    });
}
