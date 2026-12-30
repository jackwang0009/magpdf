//! 交给 PDFium 改之前要补的（做法见 [`magpdf_content::pdf::repair`]）：内容组借页面资源、页的类型写错。
//!
//! 打开文件、插入别的文件的页、批量、拼版、套打底图，每条要改内容的路都从这里过。磁盘上那份文件的字节照旧是
//! 增量保存的底子，补的东西只有改过内容的页用到的才写进去（[`crate::save::Repaired`]）。补不了的（加了密，
//! 读写层解不开）记下哪些地方不能往内容流里写。

use std::collections::BTreeSet;
use std::path::Path;
use std::sync::Arc;

use magpdf_content::PdfDocument;
use magpdf_content::pdf::facts::{self, CatalogFacts};
use magpdf_content::pdf::layer_carry;
use magpdf_content::pdf::pages::{PageInfo, mistyped_pages, walk_pages};
use magpdf_content::pdf::repair::{self, Record};
use magpdf_content::pdf::{IncrementalWriter, PdfObject};
use pdfium_sys::{Document, Library, SaveFlags};

/// 内容组借页面资源、又补不了时的说法。
pub const BORROWED: &str = "这一页的内容组借用页面的资源，改了会变样，暂时改不了";
/// 有坏页、又补不了时的说法。
pub const BROKEN: &str = "这份文件里有坏的页，只能查看";
/// 内容流解不开时的说法：往上加的东西接在一串没解开的字节后面，存盘重开就没了（见
/// [`PdfDocument::content_is_garbled`]）。
pub const UNDECODED: &str = "这一页的内容解不开，往上加东西会弄丢内容，只能查看";

/// 页面不能改的这个原因，是不是连往上添加内容都不行。
pub fn read_only(reason: &str) -> bool {
    reason == BORROWED || reason == BROKEN || reason == UNDECODED
}

/// 打开的文件里补过什么、哪些地方不能改。
#[derive(Debug, Default)]
pub(crate) struct Source {
    /// 磁盘上那份文件的字节：PDFium 打开的是补过的那份时才记，增量保存接在它后面。
    pub(crate) original: Option<Arc<Vec<u8>>>,
    pub(crate) record: Record,
    /// 整份只能查看。
    pub(crate) read_only: bool,
    /// 这几页（PDFium 页序号）不能往内容流里写。
    pub(crate) blocked: BTreeSet<usize>,
    /// 读写层解不开（加了密）：往哪一页写之前把它单独导出来看（[`breaks`]）。
    pub(crate) check_each: bool,
    /// 已经导出来看过的页。
    pub(crate) checked: BTreeSet<usize>,
    /// 目录里看出来的几件事。加了密的读写层看不准，是 `None`（打开编辑时另看，见 [`decrypted_catalog`]）。
    pub(crate) catalog: Option<CatalogFacts>,
    /// 有图像、内容组自己带着 `/OC`（取对象的图层名要解内容流，见 [`crate::edit`] 的 `layers`）。
    pub(crate) layered_xobjects: bool,
    /// 目录里登记着别的软件做的图层：取页时它们的开关要跟过去（[`layer_carry`]）。看不出来时（读写层读不了）当作
    /// 有，取页时再看。
    pub(crate) foreign_layers: bool,
    /// 文件声明的 PDF/A 级别（[`crate::pdfa`]）。加了密的同 `catalog`，打开编辑时另看。
    pub(crate) pdfa: Option<String>,
}

/// 打开磁盘上要编辑的文件：同 [`Document::load_file`]，加了密又缺 `/ID` 的先在内存里补上（磁盘上的文件不动）。
///
/// 原样交给 PDFium 的话，存盘时它补一个随机的 `/ID`：修订 2、3 的还拿手上这个口令另做一套密钥（拿权限密码打开的，
/// 存出来原来的打开密码就不认了），修订 4 的密钥对不上、怎么也存不了。补的是 `/ID [<> <>]`：第一项是空串时密钥和
/// 没有 `/ID` 一样，PDFium 见有 `/ID` 也就不另做密钥。补不上的照原样打开，会改坏密钥的存法由存盘自检拦下。
pub fn open_file<'lib>(
    lib: &'lib Library,
    path: &Path,
    password: Option<&str>,
) -> pdfium_sys::Result<Document<'lib>> {
    open_bytes(lib, std::fs::read(path)?, password)
}

/// 同 [`open_file`]，文件的内容已经读进来了。
pub fn open_bytes<'lib>(
    lib: &'lib Library,
    bytes: Vec<u8>,
    password: Option<&str>,
) -> pdfium_sys::Result<Document<'lib>> {
    let doc = Document::load_bytes(lib, bytes, password)?;
    Ok(with_file_id(lib, doc, password))
}

fn with_file_id<'lib>(
    lib: &'lib Library,
    doc: Document<'lib>,
    password: Option<&str>,
) -> Document<'lib> {
    if !doc.is_encrypted() || doc.file_identifier().is_some() {
        return doc;
    }
    let patched = doc.shared_bytes().and_then(|bytes| with_empty_id(&bytes));
    let reopened = patched.and_then(|bytes| Document::load_bytes(lib, bytes, password).ok());
    match reopened {
        Some(reopened)
            if reopened.file_identifier().is_some_and(|id| id.is_empty())
                && reopened.page_count() == doc.page_count() =>
        {
            reopened
        }
        _ => {
            tracing::warn!("加了密、缺 /ID 的文件没能补上 /ID");
            doc
        }
    }
}

/// 在末尾追加一节只写 `/ID` 的交叉引用。交叉引用读不了、靠扫描认出来的不追加：对象流解不了密，认出来的对象会缺。
fn with_empty_id(bytes: &Arc<Vec<u8>>) -> Option<Vec<u8>> {
    let pdf = PdfDocument::load_shared(Arc::clone(bytes)).ok()?;
    if pdf.rebuilt {
        return None;
    }
    let mut writer = IncrementalWriter::new(&pdf);
    let empty = PdfObject::Str(Vec::new());
    writer.set_id(PdfObject::Array(vec![empty.clone(), empty]));
    writer.finish().ok()
}

/// 打开一份要改内容的文档：补好再交出来。批量、拼版、套打底图这些用。
pub fn load<'lib>(
    lib: &'lib Library,
    bytes: Arc<Vec<u8>>,
    password: Option<&str>,
) -> pdfium_sys::Result<Document<'lib>> {
    let doc = Document::load_shared(lib, bytes, password)?;
    Ok(prepare(lib, doc).0)
}

/// 交给 PDFium 改之前补好：返回要用的那份文档和记录。没什么要补的原样返回，不复制字节；补不了的照原样打开，
/// 记下哪些地方不能改。
pub(crate) fn prepare<'lib>(lib: &'lib Library, doc: Document<'lib>) -> (Document<'lib>, Source) {
    let mut source = Source::default();
    let Some(bytes) = doc.shared_bytes() else {
        return (doc, source);
    };
    // 读写层认内容组和 PDFium 数页尺寸同时做：对象多的大文件上两样都要十几毫秒
    let (broken, scanned) = std::thread::scope(|scope| {
        let scanned = scope.spawn(|| scan(&bytes));
        // PDFium 打不开的页（类型写错的页也是这样）
        let broken = (0..doc.page_count()).any(|page| doc.page_size(page).is_err());
        (broken, scanned.join().ok().flatten())
    });
    let Some(Scanned {
        encrypted,
        borrowing,
        catalog,
        layered_xobjects,
        foreign_layers,
        pdfa,
    }) = scanned
    else {
        source.check_each = true;
        source.read_only = broken;
        source.foreign_layers = true;
        return (doc, source);
    };
    source.catalog = catalog.filter(|_| !encrypted);
    source.layered_xobjects = layered_xobjects;
    // 加了密的字符串是密文，认不出套打底图的图层：打开编辑时另看
    source.foreign_layers = foreign_layers || encrypted;
    source.pdfa = pdfa.filter(|_| !encrypted);
    if encrypted {
        source.check_each = borrowing;
        source.read_only = broken;
        return (doc, source);
    }
    if !borrowing && !broken {
        return (doc, source);
    }
    // 要补的少，读写层这时再读一次
    let Ok(pdf) = PdfDocument::load_shared(Arc::clone(&bytes)) else {
        source.check_each = borrowing;
        source.read_only = broken;
        return (doc, source);
    };
    let fixed = match repair::repair(&pdf, borrowing) {
        Ok(None) => return (doc, source),
        Ok(Some(fixed)) => Document::load_shared(lib, Arc::new(fixed.bytes), None)
            .ok()
            .filter(|patched| patched.page_count() == doc.page_count())
            .map(|patched| (patched, fixed.record, fixed.unrepaired)),
        Err(error) => {
            tracing::warn!("补内容组、坏页没写成：{error}");
            None
        }
    };
    let Some((patched, record, unrepaired)) = fixed else {
        source.check_each = borrowing;
        source.read_only = broken && !mistyped_pages(&pdf).is_empty();
        return (doc, source);
    };
    source.read_only = broken && still_mistyped(&patched);
    source.original = Some(bytes);
    source.record = record;
    source.blocked = unrepaired;
    (patched, source)
}

/// 读写层看一遍看到的。
struct Scanned {
    encrypted: bool,
    /// 有借页面资源的内容组。
    borrowing: bool,
    catalog: Option<CatalogFacts>,
    layered_xobjects: bool,
    foreign_layers: bool,
    pdfa: Option<String>,
}

/// 读写层看一遍。读不了的是 `None`。
fn scan(bytes: &Arc<Vec<u8>>) -> Option<Scanned> {
    let pdf = PdfDocument::load_shared(Arc::clone(bytes)).ok()?;
    Some(Scanned {
        encrypted: pdf.encrypt.is_some(),
        borrowing: repair::may_borrow(&pdf),
        catalog: facts::catalog_facts(&pdf),
        layered_xobjects: facts::has_layered_xobjects(&pdf),
        foreign_layers: layer_carry::has_foreign_layers(&pdf),
        pdfa: crate::pdfa::level(&pdf),
    })
}

/// 加了密的读写层解不开：让 PDFium 去掉加密存一份（只在内存里）再看目录、PDF/A 的声明和有没有别人的图层
///（看不了时当作有）。
pub(crate) fn decrypted_catalog(
    doc: &Document<'_>,
) -> (Option<CatalogFacts>, Option<String>, bool) {
    let Some(pdf) = doc
        .save_to_vec(SaveFlags::REMOVE_SECURITY)
        .ok()
        .and_then(|bytes| PdfDocument::load(bytes).ok())
    else {
        return (None, None, true);
    };
    (
        facts::catalog_facts(&pdf),
        crate::pdfa::level(&pdf),
        layer_carry::has_foreign_layers(&pdf),
    )
}

fn still_mistyped(patched: &Document<'_>) -> bool {
    patched.shared_bytes().is_none_or(|bytes| {
        PdfDocument::load_shared(bytes).map_or(true, |pdf| !mistyped_pages(&pdf).is_empty())
    })
}

/// 别的文件要插页进来之前同样补好。加了密的（不用密码就能打开）先让 PDFium 去掉加密存一份。返回要用的文档和
/// 记录；记录的 `blocked` 是插进来以后不能改内容的页（那份文件里的页序号）。
pub(crate) fn imported<'lib>(lib: &'lib Library, doc: Document<'lib>) -> (Document<'lib>, Source) {
    let doc = decrypted(lib, doc);
    let (doc, mut source) = prepare(lib, doc);
    if source.read_only || source.check_each {
        source.blocked = (0..doc.page_count()).collect();
    }
    (doc, source)
}

fn decrypted<'lib>(lib: &'lib Library, doc: Document<'lib>) -> Document<'lib> {
    if !doc.is_encrypted() {
        return doc;
    }
    doc.save_to_vec(SaveFlags::REMOVE_SECURITY)
        .and_then(|bytes| Document::load_bytes(lib, bytes, None))
        .unwrap_or(doc)
}

/// 导出来的这一页上有没有改了会画坏的内容组。读不了的当作有。
pub(crate) fn breaks(page: Vec<u8>) -> bool {
    let Ok(pdf) = PdfDocument::load(page) else {
        return true;
    };
    repair::breaks_when_generated(&pdf)
}

/// 这一页有没有解出来是乱码的内容流（[`UNDECODED`]）。
pub(crate) fn garbled(pdf: &PdfDocument, page: &PageInfo) -> bool {
    page.contents.stream_numbers().into_iter().any(|number| {
        matches!(pdf.object(number), Some(PdfObject::Stream(stream)) if pdf.content_is_garbled(&stream))
    })
}

/// 同 [`garbled`]，看导出来的这一页（读写层读不了原来的字节时，比如加了密）。读不了的当作有。
pub(crate) fn exported_garbled(page: Vec<u8>) -> bool {
    let Ok(pdf) = PdfDocument::load(page) else {
        return true;
    };
    match walk_pages(&pdf).first() {
        Some(Some(info)) => garbled(&pdf, info),
        _ => true,
    }
}

#[cfg(test)]
mod tests;
