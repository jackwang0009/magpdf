//! 拆开内容组的测试。样本都是手工拼的小 PDF：Form 里画什么、页面上怎么放、资源里有什么，各样一份。
//!
//! 拆开要查的事：画面不变（内存里、完整重写保存重开、增量保存重开都一样），对象的个数先后对，撤销重做对，
//! 拆出来的对象能照常被别的命令处理；拒绝的样本要查文档什么都没变（版本号、历史记录、对象、画面、编号、
//! 保存出来的文件）。
//!
//! 这些测试按默认链接的修补版 PDFium 写（`third_party/pdfium/README.md`）。换回原版 PDFium（取库脚本的
//! `-Flavor stock`）时，写“拆得开”的那几条（灰度、CMYK、渐变、字距……）会失败：原版的生成器写不好它们，拆开
//! 要被拒绝，这是预期的。
//!
//! 样本里页面上 `Do` 之前把填充色和描边色都明着设成 RGB：修补版没有这个必要（默认灰度的页也能改，见 `refusals`
//! 里专门的一条）；原版的生成器会在每个 Form 前面写上 RGB 的 `rg`/`RG`，`Do` 那一刻是默认灰度的页，颜色空间
//! “变了”，整页不让改。明着设成 RGB，是让别的测试不受这一点影响。

mod corpus;
mod edits;
mod refusals;
mod scale;
mod shapes;
mod streams;

use magpdf_content::PdfDocument;
use magpdf_content::map::map_page;
use magpdf_content::pdf::object::PdfObject;
use magpdf_content::pdf::pages::walk_pages;
use pdfium_sys::{Bitmap, Document, Library, ObjectKind, RenderOptions, SaveFlags};

use super::{FORM_EXPLODE_MAX_OBJECTS, LOSSY, When};
use crate::compare::{Thresholds, compare};
use crate::edit::{EditError, History, ObjectId, ObjectSummary, Session};

/// 内存画面核对（`Session::memory_still_looks_the_same`）的测试开关：让它在各种状况下走一遍。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum MemoryCheck {
    /// 照常。
    Normal,
    /// 拆之前，内存里的这一页渲染不出来。
    BeforeFails,
    /// 拆之后，内存里的这一页渲染不出来，关掉页面重新解析之后也一样。
    AfterFails,
    /// 拆之后，内存里的画面和拆之前不一样，关掉页面重新解析之后也一样。
    AfterDiffers,
    /// 不关页面重新解析：内存里的画面真的画错时，看核对能不能拦下来（没有补救就只能拒绝）。
    NoReparse,
}

thread_local! {
    /// 让正文做完之后的最后一道核对（`Session::page_still_looks_the_same`）说“不一样”：正常不会不过，
    /// 要靠它测没过的时候有没有换回去。每个测试一个线程，开关互不影响。
    pub(super) static FAIL_FINAL_CHECK: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    pub(super) static MEMORY_CHECK: std::cell::Cell<MemoryCheck> =
        const { std::cell::Cell::new(MemoryCheck::Normal) };
    /// 内存画面核对不过、关掉页面重新解析的次数（这个线程里累计）。
    pub(super) static REPARSES: std::cell::Cell<u32> = const { std::cell::Cell::new(0) };
    /// 最近一次拆开里内存画面核对花的时间，毫秒：（拆之前把内存里的这一页渲染一遍，拆之后核对一遍），规模测试
    /// 拿它报“多出来的两次渲染”要多久。
    pub(super) static MEMORY_MS: std::cell::Cell<(u128, u128)> =
        const { std::cell::Cell::new((0, 0)) };
}

/// 这一次内存渲染要不要说“渲染不出来”（见 [`MemoryCheck`]）。
pub(super) fn memory_render_fails(when: When) -> bool {
    match MEMORY_CHECK.get() {
        MemoryCheck::BeforeFails => when == When::Before,
        MemoryCheck::AfterFails => when != When::Before,
        _ => false,
    }
}

/// 这一次内存渲染出来的画面要不要说“和拆之前不一样”。
pub(super) fn memory_picture_differs(when: When) -> bool {
    MEMORY_CHECK.get() == MemoryCheck::AfterDiffers && when != When::Before
}

/// 不一样时不关页面重新解析。
pub(super) fn no_reparse() -> bool {
    MEMORY_CHECK.get() == MemoryCheck::NoReparse
}

/// 开着某个内存画面核对的开关跑 `f`，跑完（包括 `f` 里 panic）关回去。
fn with_memory_check<T>(check: MemoryCheck, f: impl FnOnce() -> T) -> T {
    struct Reset;
    impl Drop for Reset {
        fn drop(&mut self) {
            MEMORY_CHECK.set(MemoryCheck::Normal);
        }
    }
    let _reset = Reset;
    MEMORY_CHECK.set(check);
    f()
}

// ---------------------------------------------------------------------------------------------
// 拼样本
// ---------------------------------------------------------------------------------------------

/// 拼一份交叉引用表正确的 PDF：对象号从 1 开始，按顺序给。
fn build_pdf(objects: &[Vec<u8>]) -> Vec<u8> {
    let mut out = b"%PDF-1.7\n".to_vec();
    let mut offsets = Vec::new();
    for (index, body) in objects.iter().enumerate() {
        offsets.push(out.len());
        out.extend_from_slice(format!("{} 0 obj\n", index + 1).as_bytes());
        out.extend_from_slice(body);
        out.extend_from_slice(b"\nendobj\n");
    }
    let xref = out.len();
    out.extend_from_slice(format!("xref\n0 {}\n", objects.len() + 1).as_bytes());
    out.extend_from_slice(b"0000000000 65535 f \n");
    for offset in offsets {
        out.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes());
    }
    out.extend_from_slice(
        format!(
            "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n",
            objects.len() + 1
        )
        .as_bytes(),
    );
    out
}

fn stream(dict: &str, data: &[u8]) -> Vec<u8> {
    let mut body = format!("<< {dict} /Length {} >>\nstream\n", data.len()).into_bytes();
    body.extend_from_slice(data);
    body.extend_from_slice(b"\nendstream");
    body
}

/// 页面内容开头把填充色、描边色都设成 RGB（见模块说明）。
const RGB: &str = "0 0 0 rg 0 0 0 RG";

/// 三个纯色块：红、蓝、绿，颜色都明着写成 RGB，在 BBox `[0 0 120 70]` 里。
const BLOCKS: &str =
    "1 0 0 rg 0 0 40 20 re f 0 0 1 rg 50 10 40 30 re f 0 0.6 0 rg 10 40 30 20 re f";

/// 标准字体 Helvetica 的字体资源。
const HELVETICA: &str = "/Font << /F1 << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> >>";

/// 一页上放一个 Form（`/Fm1`，5 号对象）的小文档。别的对象从 6 号起，放在 `extra` 里。
struct Sample {
    media: String,
    /// 页字典里别的键（`/Rotate 90`、`/CropBox [...]`）。
    page: String,
    /// 页面资源里 `/XObject` 以外的项。
    page_resources: String,
    /// `/Contents` 的值。
    contents: String,
    /// 页面内容流（`/Contents` 是数组时是第一条，4 号对象）。
    content: String,
    bbox: String,
    /// Form 流字典里别的键（`/Matrix`、`/Group`、`/OC`）。
    form_dict: String,
    /// Form 的资源字典里的项。
    form_resources: String,
    form: Vec<u8>,
    extra: Vec<Vec<u8>>,
}

impl Sample {
    /// 200×100 的页，页面上把 Form 平移到 (20, 10) 画一次。
    fn new(form: &str) -> Self {
        Self {
            media: "[0 0 200 100]".to_owned(),
            page: String::new(),
            page_resources: String::new(),
            contents: "4 0 R".to_owned(),
            content: format!("{RGB} q 1 0 0 1 20 10 cm /Fm1 Do Q"),
            bbox: "[0 0 120 70]".to_owned(),
            form_dict: String::new(),
            form_resources: String::new(),
            form: form.as_bytes().to_vec(),
            extra: Vec::new(),
        }
    }

    fn content(mut self, content: &str) -> Self {
        self.content = content.to_owned();
        self
    }

    fn form_dict(mut self, entries: &str) -> Self {
        self.form_dict = entries.to_owned();
        self
    }

    fn form_resources(mut self, entries: &str) -> Self {
        self.form_resources = entries.to_owned();
        self
    }

    fn page_resources(mut self, entries: &str) -> Self {
        self.page_resources = entries.to_owned();
        self
    }

    fn bbox(mut self, bbox: &str) -> Self {
        self.bbox = bbox.to_owned();
        self
    }

    fn page(mut self, entries: &str) -> Self {
        self.page = entries.to_owned();
        self
    }

    fn extra(mut self, objects: Vec<Vec<u8>>) -> Self {
        self.extra = objects;
        self
    }

    fn pdf(&self) -> Vec<u8> {
        let mut objects = vec![
            b"<< /Type /Catalog /Pages 2 0 R >>".to_vec(),
            b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_vec(),
            format!(
                "<< /Type /Page /Parent 2 0 R /MediaBox {} {} /Contents {} \
                 /Resources << /XObject << /Fm1 5 0 R >> {} >> >>",
                self.media, self.page, self.contents, self.page_resources
            )
            .into_bytes(),
            stream("", self.content.as_bytes()),
            stream(
                &format!(
                    "/Type /XObject /Subtype /Form /BBox {} {} /Resources << {} >>",
                    self.bbox, self.form_dict, self.form_resources
                ),
                &self.form,
            ),
        ];
        objects.extend(self.extra.iter().cloned());
        build_pdf(&objects)
    }
}

/// 一个 Form，下面一个灰块，上面一个黑块（压在 Form 的红块上），都在同一条内容流里。
fn layered() -> Sample {
    Sample::new(BLOCKS).content(&format!(
        "{RGB} 0.5 0.5 0.5 rg 15 5 60 40 re f q 1 0 0 1 20 10 cm /Fm1 Do Q 0 0 0 rg 40 20 30 30 re f"
    ))
}

/// 同 [`layered`]，页面内容分在三条流里：灰块一条，Form 一条，黑块一条。
fn three_streams() -> Sample {
    let mut sample = Sample::new(BLOCKS);
    sample.contents = "[4 0 R 6 0 R 7 0 R]".to_owned();
    sample.content = format!("{RGB} 0.5 0.5 0.5 rg 15 5 60 40 re f");
    sample.extra = vec![
        stream("", b"q 1 0 0 1 20 10 cm /Fm1 Do Q"),
        stream("", b"0 0 0 rg 40 20 30 30 re f"),
    ];
    sample
}

/// 两页的文档：第 0 页把 `/Fm1` 画两次，第 1 页画一次，三处用的是同一个 XObject（5 号对象）。`shared_contents`
/// 为真时第 1 页和第 0 页共用同一条内容流（两页都只能叠加内容）。
fn two_pages(shared_contents: bool) -> Vec<u8> {
    build_pdf(&[
        b"<< /Type /Catalog /Pages 2 0 R >>".to_vec(),
        b"<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>".to_vec(),
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Contents 6 0 R \
          /Resources << /XObject << /Fm1 5 0 R >> >> >>"
            .to_vec(),
        format!(
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Contents {} \
             /Resources << /XObject << /Fm1 5 0 R >> >> >>",
            if shared_contents { "6 0 R" } else { "7 0 R" }
        )
        .into_bytes(),
        stream(
            "/Type /XObject /Subtype /Form /BBox [0 0 120 70]",
            BLOCKS.as_bytes(),
        ),
        stream(
            "",
            format!("{RGB} q 1 0 0 1 10 10 cm /Fm1 Do Q q 0.5 0 0 0.5 130 40 cm /Fm1 Do Q")
                .as_bytes(),
        ),
        stream(
            "",
            format!("{RGB} q 0.6 0 0 0.6 60 20 cm /Fm1 Do Q").as_bytes(),
        ),
    ])
}

/// `n` 页的文档，每页都是 `RGB q ... /Fm1 Do Q`，用的是同一个 Form（3 号对象）。
fn many_pages(n: usize) -> Vec<u8> {
    let mut objects = vec![
        b"<< /Type /Catalog /Pages 2 0 R >>".to_vec(),
        format!(
            "<< /Type /Pages /Kids [{}] /Count {n} >>",
            (0..n)
                .map(|i| format!("{} 0 R", 4 + 2 * i))
                .collect::<Vec<_>>()
                .join(" ")
        )
        .into_bytes(),
        stream(
            "/Type /XObject /Subtype /Form /BBox [0 0 120 70]",
            BLOCKS.as_bytes(),
        ),
    ];
    for i in 0..n {
        objects.push(
            format!(
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Contents {} 0 R \
                 /Resources << /XObject << /Fm1 3 0 R >> >> >>",
                5 + 2 * i
            )
            .into_bytes(),
        );
        objects.push(stream(
            "",
            format!("{RGB} q 1 0 0 1 {} 10 cm /Fm1 Do Q", 10 + 2 * i).as_bytes(),
        ));
    }
    build_pdf(&objects)
}

/// 把 `source` 的第 0 页做成 Form，放在新文档第 0 页上；返回新文档的字节。
fn wrap_page_as_form(lib: &Library, source: &[u8]) -> Result<Vec<u8>, String> {
    let src = Document::load_bytes(lib, source.to_vec(), None).map_err(|e| e.to_string())?;
    let (width, height) = {
        let page = src.page(0).map_err(|e| e.to_string())?;
        (page.width(), page.height())
    };
    let dest = Document::create(lib).map_err(|e| e.to_string())?;
    let page = dest
        .add_blank_page(0, width, height)
        .map_err(|e| e.to_string())?;
    let xobject = dest.xobject_from_page(&src, 0).map_err(|e| e.to_string())?;
    let mut form = xobject.new_form().map_err(|e| e.to_string())?;
    page.attach(&mut form, 0).map_err(|e| e.to_string())?;
    page.generate_content().map_err(|e| e.to_string())?;
    drop(page);
    dest.save_to_vec(SaveFlags::NO_INCREMENTAL)
        .map_err(|e| e.to_string())
}

/// 一个 A4 页，Form 里有 `n` 个 4×4 的小方块，每个颜色不一样，排成每行 100 个。
fn many_children(n: usize) -> Vec<u8> {
    use std::fmt::Write as _;
    let mut content = String::new();
    for i in 0..n {
        let x = (i % 100) as f32 * 5.8;
        let y = (i / 100) as f32 * 5.8 + 10.0;
        let (r, g, b) = (
            (i % 7) as f32 / 7.0,
            (i % 5) as f32 / 5.0,
            (i % 3) as f32 / 3.0,
        );
        let _ = writeln!(content, "{r:.2} {g:.2} {b:.2} rg {x:.1} {y:.1} 4 4 re f");
    }
    Sample::new(&content)
        .page("")
        .bbox("[0 0 595 842]")
        .content(&format!("{RGB} q 1 0 0 1 5 5 cm /Fm1 Do Q"))
        .with_media("[0 0 595 842]")
        .pdf()
}

impl Sample {
    fn with_media(mut self, media: &str) -> Self {
        self.media = media.to_owned();
        self
    }
}

// ---------------------------------------------------------------------------------------------
// 测试用的小工具
// ---------------------------------------------------------------------------------------------

/// 打开 `pdf`，在 PDFium 的锁里跑 `f`。
fn with_pdf(pdf: Vec<u8>, f: impl FnOnce(&Library, &mut Session<'_>, &[u8])) {
    let _guard = crate::pdfium_lock::lock();
    let lib = Library::init().expect("PDFium");
    let doc = Document::load_bytes(&lib, pdf.clone(), None).expect("打开");
    let mut session = Session::from_document(&lib, doc);
    session.set_history_limit(1000);
    f(&lib, &mut session, &pdf);
}

fn options() -> RenderOptions {
    RenderOptions {
        scale: 2.0,
        ..RenderOptions::default()
    }
}

fn render(session: &mut Session<'_>, page: usize) -> Bitmap {
    session.page(page).unwrap().render(options()).unwrap()
}

fn render_saved(lib: &Library, bytes: &[u8], page: usize) -> Bitmap {
    let doc = Document::load_bytes(lib, bytes.to_vec(), None).expect("存出来的文件打得开");
    doc.page(page).unwrap().render(options()).unwrap()
}

/// 测试用的比对阈值比引擎里的严：差一个像素就算不一样（颜色差在 8 以内的抗锯齿不算）。
const STRICT: Thresholds = Thresholds {
    channel_tolerance: 8,
    max_diff_ratio: 1e-9,
    max_region_pixels: 0,
};

#[track_caller]
fn assert_same_picture(a: &Bitmap, b: &Bitmap, what: &str) {
    let result = compare(a, b, &STRICT);
    assert!(
        result.passes(&STRICT),
        "{what}：画面变了，{} 个像素不一样，最大一块 {}，位置 {:?}",
        result.diff_pixels,
        result.largest_region,
        result.diff_bbox
    );
}

/// 两张图确实不一样：用来确认测试里“顺序错了画面会变”这样的前提成立。
fn differs(a: &Bitmap, b: &Bitmap) -> bool {
    !compare(a, b, &STRICT).passes(&STRICT)
}

/// 画了东西的像素个数（不是白的）：确认比的不是两张白纸。
fn ink(picture: &Bitmap) -> usize {
    (0..picture.height())
        .map(|y| {
            picture
                .row(y)
                .as_chunks::<4>()
                .0
                .iter()
                .filter(|px| px[..3].iter().any(|&c| c < 250))
                .count()
        })
        .sum()
}

fn forms(session: &mut Session<'_>, page: usize) -> Vec<ObjectId> {
    session
        .objects(page)
        .unwrap()
        .iter()
        .filter(|object| object.kind == ObjectKind::Form)
        .map(|object| object.id)
        .collect()
}

fn kinds(objects: &[ObjectSummary]) -> Vec<ObjectKind> {
    objects.iter().map(|object| object.kind).collect()
}

/// 存出来的这份文件第 `page` 页资源里各个外部对象流解码之后的内容（先后同字典里的先后）。
fn xobject_streams(bytes: &[u8], page: usize) -> Vec<Vec<u8>> {
    let pdf = PdfDocument::load(bytes.to_vec()).expect("存出来的文件读得进");
    let info = walk_pages(&pdf)
        .into_iter()
        .nth(page)
        .flatten()
        .expect("有这一页");
    let Some(holder) = info
        .resources
        .as_ref()
        .and_then(|resources| resources.get(b"XObject"))
        .and_then(|holder| pdf.deref(holder))
        .and_then(|holder| holder.as_dict().cloned())
    else {
        return Vec::new();
    };
    holder
        .iter()
        .filter_map(|(_, value)| match pdf.deref(value)? {
            PdfObject::Stream(stream) => Some(pdf.decode_stream(&stream)),
            _ => None,
        })
        .collect()
}

/// 存出来的这份文件第 `page` 页上每个对象画它用的颜色空间（填充、描边），按内容流里的先后。
fn painted_spaces(bytes: &[u8], page: usize) -> Vec<(Option<String>, Option<String>)> {
    let pdf = PdfDocument::load(bytes.to_vec()).expect("读得进");
    let info = walk_pages(&pdf)
        .into_iter()
        .nth(page)
        .flatten()
        .expect("有这一页");
    map_page(&pdf, &info)
        .objects
        .iter()
        .map(|object| {
            let (fill, stroke) = object.painted_spaces();
            (fill.map(str::to_owned), stroke.map(str::to_owned))
        })
        .collect()
}

/// 页面上每个对象的种类和位置，从下到上（拿来比两份文档的同一页是不是一样）。
fn layout(session: &mut Session<'_>, page: usize) -> Vec<(ObjectKind, Option<[i64; 4]>)> {
    session
        .objects(page)
        .unwrap()
        .iter()
        .map(|object| {
            (
                object.kind,
                object
                    .bounds
                    .map(|b| [b.left, b.bottom, b.right, b.top].map(|v| (v * 10.0).round() as i64)),
            )
        })
        .collect()
}

/// 存出来重开的几样检查：完整重写、增量保存两种存法，画面和 `expected` 一样，重开之后的对象种类先后和内存里一样。
/// 返回完整重写出来的字节。
#[track_caller]
fn check_saved(
    lib: &Library,
    session: &mut Session<'_>,
    page: usize,
    expected: &Bitmap,
    what: &str,
) -> Vec<u8> {
    let in_memory = session.objects(page).unwrap();
    let full = session.save_full().expect("完整重写");
    let incremental = session.save_incremental().expect("增量保存");
    for (label, bytes) in [("完整重写", &full.bytes), ("增量保存", &incremental.bytes)] {
        assert_same_picture(
            expected,
            &render_saved(lib, bytes, page),
            &format!("{what}，{label}重开"),
        );
        let reopened = Document::load_bytes(lib, bytes.to_vec(), None).unwrap();
        let reopened_page = reopened.page(page).unwrap();
        let reopened_kinds: Vec<ObjectKind> = reopened_page.objects().map(|o| o.kind()).collect();
        assert_eq!(
            reopened_kinds,
            kinds(&in_memory),
            "{what}，{label}重开之后的对象种类先后"
        );
    }
    full.bytes.to_vec()
}

/// 拆页面 `page` 上的第 `nth` 个 Form，查：画面不变；`objects()` 里原来的 Form 换成了新对象，别的对象先后不变；
/// 变化的说法对；存出来重开之后画面也不变。返回拆出来的编号。
#[track_caller]
fn explode_nth(
    lib: &Library,
    session: &mut Session<'_>,
    page: usize,
    nth: usize,
    what: &str,
) -> Vec<ObjectId> {
    let before_objects = session.objects(page).unwrap();
    let before = render(session, page);
    assert!(ink(&before) > 0, "{what}：拆之前页面上就没有东西");
    let form = forms(session, page)[nth];
    let z = before_objects.iter().position(|o| o.id == form).unwrap();
    let version = session.version();

    let (ids, change) = match session.explode_form(form) {
        Ok(done) => done,
        Err(error) => panic!("{what}：拆不开：{error}"),
    };
    assert_eq!(session.version(), version + 1, "{what}：版本号加 1");
    let after_objects = session.objects(page).unwrap();
    assert_eq!(
        after_objects.iter().map(|o| o.id).collect::<Vec<_>>(),
        before_objects[..z]
            .iter()
            .map(|o| o.id)
            .chain(ids.iter().copied())
            .chain(before_objects[z + 1..].iter().map(|o| o.id))
            .collect::<Vec<_>>(),
        "{what}：拆出来的对象放在 Form 原来的层级位置"
    );
    for (at, object) in after_objects.iter().enumerate() {
        assert_eq!(object.z, at, "{what}：层级序号连续");
    }
    let mut seen = ids.clone();
    seen.sort();
    seen.dedup();
    assert_eq!(seen.len(), ids.len(), "{what}：新编号各不相同");
    assert!(
        before_objects.iter().all(|o| !ids.contains(&o.id)),
        "{what}：新编号没和原来的撞"
    );
    assert_eq!(change.version, session.version());
    assert_eq!(change.pages.len(), 1);
    assert_eq!(change.pages[0].page, page);
    assert_eq!(change.pages[0].removed, vec![form], "{what}：拿掉的是 Form");
    assert_eq!(change.pages[0].added, ids, "{what}：新增的是拆出来的对象");
    assert!(change.pages[0].area.is_some(), "{what}：说得出画面变在哪里");
    assert_eq!(
        session.history().entries.last().map(|e| e.label.as_str()),
        Some("拆开内容组")
    );
    assert_same_picture(&before, &render(session, page), &format!("{what}，内存里"));
    check_saved(lib, session, page, &before, what);
    ids
}

#[track_caller]
fn explode_and_check(
    lib: &Library,
    session: &mut Session<'_>,
    page: usize,
    what: &str,
) -> Vec<ObjectId> {
    explode_nth(lib, session, page, 0, what)
}

// ---------------------------------------------------------------------------------------------
// 基本：拆开之后画面不变、位置层级对
// ---------------------------------------------------------------------------------------------

#[test]
fn colored_blocks_explode_into_paths() {
    with_pdf(Sample::new(BLOCKS).pdf(), |lib, session, _| {
        let ids = explode_and_check(lib, session, 0, "色块");
        assert_eq!(ids.len(), 3);
        let objects = session.objects(0).unwrap();
        assert_eq!(kinds(&objects), vec![ObjectKind::Path; 3]);
        // 蓝块在 Form 里是 (50,10)-(90,40)，页面上平移了 (20,10)。
        let blue = objects[1].bounds.unwrap();
        for (got, want) in [
            (blue.left, 70.0),
            (blue.bottom, 20.0),
            (blue.right, 110.0),
            (blue.top, 50.0),
        ] {
            assert!((got - want).abs() < 0.5, "{blue:?}");
        }
        assert!(session.can_undo() && !session.can_redo());
        // 拆出来的对象不是“本次会话新加的”：改它们要过页面的保真校验。
        assert!(objects.iter().all(|o| !o.added));
    });
}

#[test]
fn objects_above_and_below_keep_their_order() {
    let sample = Sample::new(BLOCKS).content(&format!(
        "{RGB} 0.5 0.5 0.5 rg 15 5 60 40 re f q 1 0 0 1 20 10 cm /Fm1 Do Q 0 0 0 rg 40 20 30 30 re f"
    ));
    with_pdf(sample.pdf(), |lib, session, _| {
        let before = session.objects(0).unwrap();
        assert_eq!(
            kinds(&before),
            vec![ObjectKind::Path, ObjectKind::Form, ObjectKind::Path]
        );
        let ids = explode_and_check(lib, session, 0, "上下各有对象");
        assert_eq!(ids.len(), 3);
        let after = session.objects(0).unwrap();
        assert_eq!(after.len(), 5);
        assert_eq!(after[0].id, before[0].id);
        assert_eq!(after[4].id, before[2].id);
        // 顺序错了画面会变：黑块盖在红块上。
        let on_top = render(session, 0);
        assert!(ink(&on_top) > 0);
    });
}

/// 页面内容分成三条流，Form 在中间那条：拆出来的对象在存出来的文件里先后也不能乱。
/// PDFium 重新生成内容流时每个对象写回它原来所在的那条流，拆出来的对象不是页面内容流里的，
/// 先后对不对由校验判断：要么拆开且存出来重开一样，要么拒绝且文档没变。
#[test]
fn objects_in_other_streams_keep_their_order_or_the_form_stays() {
    with_pdf(three_streams().pdf(), |lib, session, _| {
        let before = session.objects(0).unwrap();
        let picture = render(session, 0);
        let snapshot = Snapshot::take(session, 0);
        let form = forms(session, 0)[0];
        match session.explode_form(form) {
            Ok((ids, _)) => {
                eprintln!("多条内容流：拆开了，{} 个对象", ids.len());
                assert_same_picture(&picture, &render(session, 0), "内存里");
                check_saved(lib, session, 0, &picture, "多条内容流");
                let after = session.objects(0).unwrap();
                assert_eq!(after.len(), before.len() + ids.len() - 1);
            }
            Err(error) => {
                eprintln!("多条内容流：拒绝：{error}");
                assert!(
                    matches!(error, EditError::FormNotExplodable(_)),
                    "只会被拒绝：{error:?}"
                );
                snapshot.assert_unchanged(session, 0, "多条内容流被拒绝之后");
            }
        }
    });
}

/// 把文件尾上的 `/ID [<…><…>]` 抹掉：PDFium 每次存都随机生成一个新的文件标识，别的字节完全一样。
fn without_file_id(bytes: &[u8]) -> Vec<u8> {
    let mut out = bytes.to_vec();
    if let Some(at) = bytes.windows(3).rposition(|w| w == b"/ID")
        && let Some(len) = bytes[at..].iter().position(|&b| b == b']')
    {
        out[at..at + len].fill(b'0');
    }
    out
}

/// 一个文档现在的样子：拒绝之后拿来证明什么都没变。
struct Snapshot {
    version: u64,
    history: History,
    objects: Vec<ObjectSummary>,
    picture: Vec<u8>,
    full: Vec<u8>,
    next_id: u64,
}

impl Snapshot {
    fn take(session: &mut Session<'_>, page: usize) -> Self {
        let objects = session.objects(page).unwrap();
        let picture = render(session, page).bgra().to_vec();
        Self {
            version: session.version(),
            history: session.history(),
            objects,
            picture,
            full: session.save_full().expect("完整重写").bytes.to_vec(),
            next_id: session.next_id,
        }
    }

    #[track_caller]
    fn assert_unchanged(&self, session: &mut Session<'_>, page: usize, what: &str) {
        assert_eq!(session.version(), self.version, "{what}：版本号");
        assert_eq!(session.history(), self.history, "{what}：历史记录");
        assert_eq!(session.objects(page).unwrap(), self.objects, "{what}：对象");
        assert_eq!(
            render(session, page).bgra(),
            self.picture.as_slice(),
            "{what}：画面"
        );
        assert_eq!(session.next_id, self.next_id, "{what}：编号");
        let full = session.save_full().expect("完整重写").bytes.to_vec();
        assert_eq!(full.len(), self.full.len(), "{what}：保存出来的文件一样大");
        assert!(
            without_file_id(&full) == without_file_id(&self.full),
            "{what}：保存出来的文件逐字节一样（文件标识除外）"
        );
    }
}

#[test]
fn the_limit_is_what_the_protocol_says() {
    assert_eq!(FORM_EXPLODE_MAX_OBJECTS, 5000);
}
