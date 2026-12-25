//! 按整行改字的测试用的公用小工具：做 PDF、读一行、改一行、存盘重开、画面比较、撤销重做的快照。

use std::sync::Arc;

use magpdf_content::PdfDocument;
use magpdf_content::pdf::object::PdfObject;
use magpdf_content::pdf::pages::{Contents, walk_pages};
use magpdf_text::compose;
use magpdf_text::fontmatch::Family;
use pdfium_sys::{
    Bitmap, Document, Library, LoadedFont, Matrix, ObjectKind, Page, PageObject, Rect,
    RenderOptions, SaveFlags,
};

use crate::edit::{History, LineText, ObjectId, ObjectSummary, Session, TextOutcome, TextScope};

// ---- 做 PDF ----

/// 一份最小的 PDF（对象从 1 开始编号）。
pub(super) fn minimal_pdf(objects: &[Vec<u8>]) -> Vec<u8> {
    use std::io::Write as _;

    let mut out = b"%PDF-1.4\n".to_vec();
    let mut offsets = Vec::with_capacity(objects.len());
    for (i, body) in objects.iter().enumerate() {
        offsets.push(out.len());
        writeln!(out, "{} 0 obj", i + 1).unwrap();
        out.extend_from_slice(body);
        out.extend_from_slice(b"\nendobj\n");
    }
    let xref = out.len();
    writeln!(out, "xref\n0 {}", objects.len() + 1).unwrap();
    out.extend_from_slice(b"0000000000 65535 f \n");
    for off in offsets {
        writeln!(out, "{off:010} 00000 n ").unwrap();
    }
    writeln!(
        out,
        "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF",
        objects.len() + 1
    )
    .unwrap();
    out
}

pub(super) const HELVETICA: &str = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";
pub(super) const COURIER: &str = "<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>";
pub(super) const TIMES: &str = "<< /Type /Font /Subtype /Type1 /BaseFont /Times-Roman >>";

/// 一页 `width`×`height`（`rotate` 是页面的 `/Rotate`）的 PDF，内容流是 `stream`，字体表里 `F1`、`F2`… 依次是 `fonts`。
pub(super) fn raw_pdf(
    width: f32,
    height: f32,
    rotate: i32,
    stream: &str,
    fonts: &[&str],
) -> Vec<u8> {
    let resources: String = fonts
        .iter()
        .enumerate()
        .map(|(i, _)| format!("/F{} {} 0 R ", i + 1, i + 5))
        .collect();
    let mut objects: Vec<Vec<u8>> = vec![
        b"<< /Type /Catalog /Pages 2 0 R >>".to_vec(),
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_vec(),
        format!(
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {width} {height}] /Rotate {rotate} \
             /Resources << /Font << {resources}>> >> /Contents 4 0 R >>"
        )
        .into_bytes(),
    ];
    let mut content = format!("<< /Length {} >>\nstream\n", stream.len()).into_bytes();
    content.extend_from_slice(stream.as_bytes());
    content.extend_from_slice(b"\nendstream");
    objects.push(content);
    objects.extend(fonts.iter().map(|font| font.as_bytes().to_vec()));
    minimal_pdf(&objects)
}

/// 一页宽 300、高 100、不转的 PDF，字体表里只有 `F1`。
pub(super) fn one_font_pdf(font: &str, stream: &str) -> Vec<u8> {
    raw_pdf(300.0, 100.0, 0, stream, &[font])
}

/// PDFium 现做的一页里，一段文字用的字体。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Face {
    /// 标准字体，不嵌入
    Helvetica,
    Times,
    Courier,
    /// 黑体一类的系统字体，嵌一份只有这段字的子集（Type0、Identity-H、带 ToUnicode）
    Hei,
    /// 宋体一类的系统字体，同上
    Song,
}

/// 文字的走向：文字矩阵转的角度。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Dir {
    Right,
    Up,
    Left,
    Down,
}

impl Dir {
    /// 沿基线的单位向量。
    pub(super) fn unit(self) -> (f32, f32) {
        match self {
            Self::Right => (1.0, 0.0),
            Self::Up => (0.0, 1.0),
            Self::Left => (-1.0, 0.0),
            Self::Down => (0.0, -1.0),
        }
    }

    /// 文字矩阵：基线起点 `(x, y)`。
    pub(super) fn matrix(self, x: f32, y: f32) -> Matrix {
        let (a, b) = self.unit();
        Matrix {
            a,
            b,
            c: -b,
            d: a,
            e: x,
            f: y,
        }
    }
}

/// PDFium 现做的一页里的一段文字：一个文字对象。
#[derive(Debug, Clone, Copy)]
pub(super) struct Run {
    pub text: &'static str,
    pub face: Face,
    pub size: f32,
    pub at: (f32, f32),
    pub dir: Dir,
}

impl Run {
    pub(super) fn new(text: &'static str, face: Face, size: f32, at: (f32, f32)) -> Self {
        Self {
            text,
            face,
            size,
            at,
            dir: Dir::Right,
        }
    }

    pub(super) fn facing(mut self, dir: Dir) -> Self {
        self.dir = dir;
        self
    }
}

pub(super) fn skip(why: &str) {
    eprintln!("跳过：{why}");
}

fn make_object(doc: &Document<'_>, page: &Page<'_>, run: &Run) -> Option<PageObject<'static>> {
    let matrix = run.dir.matrix(run.at.0, run.at.1);
    match run.face {
        Face::Hei | Face::Song => {
            let family = if run.face == Face::Hei {
                Family::Hei
            } else {
                Family::Song
            };
            compose::new_text_object(doc, page, run.text, run.size, matrix, family)
                .ok()
                .map(|made| made.object)
        }
        Face::Helvetica | Face::Times | Face::Courier => {
            let name = match run.face {
                Face::Helvetica => "Helvetica",
                Face::Times => "Times-Roman",
                _ => "Courier",
            };
            let font = LoadedFont::load_standard(doc, name).ok()?;
            let object = PageObject::new_text(page, &font, run.size, matrix).ok()?;
            object.set_text(run.text).ok()?;
            Some(object)
        }
    }
}

/// PDFium 现做的一页 `width`×`height`：每个 `Run` 一个文字对象，按给的先后叠。做不出来（机器上没有要的字体）是 `None`。
pub(super) fn pdfium_pdf(lib: &Library, width: f32, height: f32, runs: &[Run]) -> Option<Vec<u8>> {
    let doc = Document::create(lib).ok()?;
    let page = doc.add_blank_page(0, width, height).ok()?;
    for (z, run) in runs.iter().enumerate() {
        let object = make_object(&doc, &page, run)?;
        page.insert_object_at(object, z).ok()?;
    }
    page.generate_content().ok()?;
    doc.save_to_vec(SaveFlags::NO_INCREMENTAL).ok()
}

/// 打开 `pdf` 做成会话，在里面跑 `f`。
pub(super) fn with_pdf(pdf: Vec<u8>, f: impl FnOnce(&Library, &mut Session<'_>)) {
    let _guard = crate::pdfium_lock::lock();
    let lib = Library::init().expect("PDFium");
    let doc = Document::load_bytes(&lib, pdf, None).expect("打开");
    let mut session = Session::from_document(&lib, doc);
    f(&lib, &mut session);
}

/// 用 PDFium 现做一页（`runs`）再打开：机器上缺要的字体时说一句跳过，不跑 `f`。
pub(super) fn with_runs(
    width: f32,
    height: f32,
    runs: &[Run],
    f: impl FnOnce(&Library, &mut Session<'_>),
) {
    let _guard = crate::pdfium_lock::lock();
    let lib = Library::init().expect("PDFium");
    let Some(pdf) = pdfium_pdf(&lib, width, height, runs) else {
        skip("这台机器上缺做这一页要用的字体");
        return;
    };
    let doc = Document::load_bytes(&lib, pdf, None).expect("打开");
    let mut session = Session::from_document(&lib, doc);
    f(&lib, &mut session);
}

// ---- 读 ----

/// 第 0 页上的文字对象，按层级从下到上。
pub(super) fn text_ids(session: &mut Session<'_>) -> Vec<ObjectId> {
    session
        .objects(0)
        .unwrap()
        .into_iter()
        .filter(|object| object.kind == ObjectKind::Text)
        .map(|object| object.id)
        .collect()
}

/// 第 0 页上全部对象，按层级从下到上。
pub(super) fn all_objects(session: &mut Session<'_>) -> Vec<ObjectSummary> {
    session.objects(0).unwrap()
}

pub(super) fn line(session: &mut Session<'_>, id: ObjectId) -> LineText {
    session.text_line(id).expect("读得到这一行")
}

/// 每个文字对象（不是一行）各自的文字，按层级从下到上。
pub(super) fn object_texts(session: &mut Session<'_>) -> Vec<(ObjectId, String)> {
    text_ids(session)
        .into_iter()
        .map(|id| (id, session.text_info(id).unwrap().text))
        .collect()
}

/// 按整行改字，成功。
pub(super) fn edit_line(session: &mut Session<'_>, id: ObjectId, text: &str) -> TextOutcome {
    session
        .set_text_scoped(id, text, TextScope::Line)
        .unwrap_or_else(|error| panic!("改成 {text:?} 失败：{error:?}"))
        .1
}

/// 文字对象的 `(Tf 字号, 文字矩阵)`。
pub(super) fn matrix_of(session: &mut Session<'_>, id: ObjectId) -> Matrix {
    let z = all_objects(session)
        .into_iter()
        .find(|object| object.id == id)
        .expect("对象还在")
        .z;
    let page = session.page(0).unwrap();
    page.object(z).unwrap().matrix().unwrap()
}

pub(super) fn bounds_of(session: &mut Session<'_>, id: ObjectId) -> Rect {
    all_objects(session)
        .into_iter()
        .find(|object| object.id == id)
        .expect("对象还在")
        .bounds
        .expect("有包围盒")
}

/// 页面上的字，去掉空白。
pub(super) fn page_chars(page: &Page<'_>) -> String {
    let chars = page.text().unwrap();
    (0..chars.char_count())
        .filter_map(|i| chars.unicode(i).and_then(char::from_u32))
        .filter(|c| !c.is_whitespace())
        .collect()
}

pub(super) fn without_spaces(text: &str) -> String {
    text.chars().filter(|c| !c.is_whitespace()).collect()
}

// ---- 画 ----

pub(super) fn render(session: &mut Session<'_>, scale: f32) -> Bitmap {
    session
        .page(0)
        .unwrap()
        .render(RenderOptions {
            scale,
            ..RenderOptions::default()
        })
        .unwrap()
}

/// 页面坐标里的一块（左、下、右、上）在放大 `scale` 倍的画面里占的像素：`(x0, y0, x1, y1)`，不转的页。
pub(super) fn pixels_of(
    page_height: f32,
    scale: f32,
    area: (f32, f32, f32, f32),
) -> (u32, u32, u32, u32) {
    let (left, bottom, right, top) = area;
    let clamp = |v: f32| v.max(0.0).floor() as u32;
    (
        clamp(left * scale),
        clamp((page_height - top) * scale),
        clamp(right * scale).saturating_add(1),
        clamp((page_height - bottom) * scale).saturating_add(1),
    )
}

/// 两张画面在 `rect` 里逐像素一样吗。
pub(super) fn same_in(a: &Bitmap, b: &Bitmap, rect: (u32, u32, u32, u32)) -> bool {
    first_difference(a, b, rect).is_none()
}

/// `rect` 里第一个不一样的像素。
pub(super) fn first_difference(
    a: &Bitmap,
    b: &Bitmap,
    rect: (u32, u32, u32, u32),
) -> Option<(u32, u32)> {
    assert_eq!(
        (a.width(), a.height()),
        (b.width(), b.height()),
        "两张画面一样大"
    );
    let (x0, y0, x1, y1) = rect;
    for y in y0..y1.min(a.height()) {
        for x in x0..x1.min(a.width()) {
            if a.pixel(x, y) != b.pixel(x, y) {
                return Some((x, y));
            }
        }
    }
    None
}

// ---- 存盘重开 ----

/// 存盘再打开：返回新会话。
pub(super) fn reopen<'lib>(lib: &'lib Library, session: &Session<'_>) -> Session<'lib> {
    let saved = session.save_full().expect("存盘");
    let doc = Document::load_shared(lib, saved.bytes, None).expect("重新打开");
    Session::from_document(lib, doc)
}

/// 存盘重开之后：这一页的字去掉空白就是 `expected_line` 去掉空白（能复制），重新读出来的第一行就是 `expected_line`
/// （一行里的字没有走样），`needles` 里的每一段 PDFium 的查找都找得到（能搜索，含跨中英文界限的）。
#[track_caller]
pub(super) fn assert_saved_line(
    lib: &Library,
    session: &mut Session<'_>,
    expected_line: &str,
    needles: &[&str],
) {
    assert_saved_line_like(lib, session, expected_line, needles, None);
}

/// 同 [`assert_saved_line`]。`oracle` 是同样排法、直接写成新文字的一份 PDF：向左、向下这类走向的文字，PDFium 复制出来的先后
/// 不是内容流里的先后，所以“复制出来的字”拿这份没改过的文档里 PDFium 复制出来的字去比（给 `None` 时拿新文字比）。
#[track_caller]
pub(super) fn assert_saved_line_like(
    lib: &Library,
    session: &mut Session<'_>,
    expected_line: &str,
    needles: &[&str],
    oracle: Option<&[u8]>,
) {
    let mut reopened = reopen(lib, session);
    {
        let page = reopened.page(0).unwrap();
        let expected_copy = match oracle {
            Some(bytes) => {
                let doc = Document::load_bytes(lib, bytes.to_vec(), None).expect("样板打得开");
                page_chars(&doc.page(0).expect("样板有第 0 页"))
            }
            None => without_spaces(expected_line),
        };
        assert_eq!(page_chars(&page), expected_copy, "存盘重开之后复制出来的字");
        let text = page.text().unwrap();
        for needle in needles {
            assert!(
                !text.find_all(needle, true).is_empty(),
                "存盘重开之后搜不到 {needle:?}"
            );
        }
    }
    let first = text_ids(&mut reopened)[0];
    assert_eq!(
        reopened.text_line(first).unwrap().text,
        expected_line,
        "存盘重开之后读出来的一行"
    );
}

// ---- 文档现在的样子 ----

/// 把文件尾上的 `/ID [<…><…>]` 抹掉：PDFium 每次存都随机生成一个新的文件标识，别的字节完全一样。
pub(super) fn without_file_id(bytes: &[u8]) -> Vec<u8> {
    let mut out = bytes.to_vec();
    if let Some(at) = bytes.windows(3).rposition(|w| w == b"/ID")
        && let Some(len) = bytes[at..].iter().position(|&b| b == b']')
    {
        out[at..at + len].fill(b'0');
    }
    out
}

/// 存出来的这份文件第 0 页的内容流，按 `/Contents` 里的先后解码拼起来。
pub(super) fn page_content(bytes: &[u8]) -> Vec<u8> {
    let pdf = PdfDocument::load(bytes.to_vec()).expect("存出来的文件读得进");
    let info = walk_pages(&pdf)
        .into_iter()
        .next()
        .flatten()
        .expect("有第 0 页");
    let numbers: Vec<u32> = match &info.contents {
        Contents::None => Vec::new(),
        Contents::Single(number) => vec![*number],
        Contents::Array(list) => list.iter().flatten().copied().collect(),
    };
    let mut out = Vec::new();
    for number in numbers {
        if let Some(PdfObject::Stream(stream)) = pdf.object(number) {
            out.extend_from_slice(&pdf.decode_stream(&stream));
            out.push(b'\n');
        }
    }
    out
}

/// 一个文档现在的样子：撤销之后拿来证明什么都回到了原样（对象、层级、编号、画面、存出来的内容流逐字节）。
///
/// 比的是内容流解码之后的字节，不是整份文件：PDFium 每次重新生成内容流都给新的流分新的对象号（`/Contents` 有时从单个流
/// 变成只有一个元素的数组），整份文件的字节因此不会一样，内容流的字节才是页面上画什么、先后怎样。
pub(super) struct Snapshot {
    version: u64,
    history: History,
    objects: Vec<ObjectSummary>,
    picture: Vec<u8>,
    content: Vec<u8>,
    full: Arc<Vec<u8>>,
}

impl Snapshot {
    pub(super) fn take(session: &mut Session<'_>) -> Self {
        let full = session.save_full().expect("完整重写").bytes;
        Self {
            version: session.version(),
            history: session.history(),
            objects: session.objects(0).unwrap(),
            picture: render(session, 2.0).bgra().to_vec(),
            content: page_content(&full),
            full,
        }
    }

    /// 画面、对象（编号、层级、包围盒）、存出来的内容流现在和拍下来时一样；`versions` 是版本号和历史记录要不要也一样。
    #[track_caller]
    pub(super) fn assert_same(&self, session: &mut Session<'_>, what: &str, versions: bool) {
        if versions {
            assert_eq!(session.version(), self.version, "{what}：版本号");
            assert_eq!(session.history(), self.history, "{what}：历史记录");
        }
        assert_eq!(session.objects(0).unwrap(), self.objects, "{what}：对象");
        assert_eq!(
            render(session, 2.0).bgra(),
            self.picture.as_slice(),
            "{what}：画面"
        );
        let full = session.save_full().expect("完整重写").bytes;
        assert_eq!(
            String::from_utf8_lossy(&page_content(&full)),
            String::from_utf8_lossy(&self.content),
            "{what}：存出来的内容流逐字节一样"
        );
    }

    /// 同上，另外整份文件逐字节一样（文件标识除外）：只改了对象本身、没有新增也没有删除对象的步骤才做得到。
    #[track_caller]
    pub(super) fn assert_same_file(&self, session: &mut Session<'_>, what: &str) {
        self.assert_same(session, what, false);
        let full = session.save_full().expect("完整重写").bytes;
        assert_eq!(full.len(), self.full.len(), "{what}：保存出来的文件一样大");
        assert!(
            without_file_id(&full) == without_file_id(&self.full),
            "{what}：保存出来的文件逐字节一样（文件标识除外）"
        );
    }
}

/// 让页面上每个文字对象都经过一次“换成一模一样的再换回来”：拍快照之前先做这一步。PDFium 重新生成内容流时，被换掉的对象
/// 原来所在的那条流里没有它了，换回来的对象（撤销）写在新追加的那条流里；所以原文件里的写法和“换过一次”之后的写法逐字节
/// 不一样，撤销之后的字节要和这一步之后的比，不能和原文件比。
pub(super) fn settle(session: &mut Session<'_>) {
    for id in text_ids(session) {
        let same = session.text_info(id).expect("读得到").text;
        session
            .set_text_scoped(id, &same, TextScope::Object)
            .expect("原样改一次");
        session.undo().expect("撤销");
    }
}
