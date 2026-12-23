//! 交给 PDFium 改之前要补的（做法见 [`magpdf_content::pdf::repair`]）：内容组借页面资源、页的类型写错。
//!
//! 打开文件、插入别的文件的页、批量、拼版、套打底图，每条要改内容的路都从这里过。磁盘上那份文件的字节照旧是
//! 增量保存的底子，补的东西只有改过内容的页用到的才写进去（[`crate::save::Repaired`]）。补不了的（加了密，
//! 读写层解不开）记下哪些地方不能往内容流里写。

use std::collections::BTreeSet;
use std::sync::Arc;

use magpdf_content::PdfDocument;
use magpdf_content::pdf::pages::mistyped_pages;
use magpdf_content::pdf::repair::{self, Record};
use pdfium_sys::{Document, Library, SaveFlags};

/// 内容组借页面资源、又补不了时的说法。
pub const BORROWED: &str = "这一页的内容组借用页面的资源，改了会变样，暂时改不了";
/// 有坏页、又补不了时的说法。
pub const BROKEN: &str = "这份文件里有坏的页，只能查看";

/// 页面不能改的这个原因，是不是连往上添加内容都不行。
pub fn read_only(reason: &str) -> bool {
    reason == BORROWED || reason == BROKEN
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
    let Some((encrypted, borrowing)) = scanned else {
        source.check_each = true;
        source.read_only = broken;
        return (doc, source);
    };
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

/// 读写层看一遍：加没加密，有没有借页面资源的内容组。读不了的是 `None`。
fn scan(bytes: &Arc<Vec<u8>>) -> Option<(bool, bool)> {
    let pdf = PdfDocument::load_shared(Arc::clone(bytes)).ok()?;
    Some((pdf.encrypt.is_some(), repair::may_borrow(&pdf)))
}

fn still_mistyped(patched: &Document<'_>) -> bool {
    patched.shared_bytes().is_none_or(|bytes| {
        PdfDocument::load_shared(bytes).map_or(true, |pdf| !mistyped_pages(&pdf).is_empty())
    })
}

/// 别的文件要插页进来之前同样补好。加了密的（不用密码就能打开）先让 PDFium 去掉加密存一份。返回要用的文档和
/// 插进来以后不能改内容的页（那份文件里的页序号）。
pub(crate) fn imported<'lib>(
    lib: &'lib Library,
    doc: Document<'lib>,
) -> (Document<'lib>, BTreeSet<usize>) {
    let doc = decrypted(lib, doc);
    let (doc, source) = prepare(lib, doc);
    let blocked = if source.read_only || source.check_each {
        (0..doc.page_count()).collect()
    } else {
        source.blocked
    };
    (doc, blocked)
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

#[cfg(test)]
mod tests;
