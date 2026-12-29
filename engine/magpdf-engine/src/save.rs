//! 保存（方案 9.1、9.2）。两种：
//!
//! - **增量保存**（[`incremental_save`]，Ctrl+S 默认）：原文件的字节一个不动，改过的对象和新的一节交叉引用
//!   追加在末尾。已签名的文档只能这样存，原签名对它签的那一版仍然有效。
//! - **完整重写**（[`full_save`]，另存为）：只留引用得到的对象，文件最小。
//!
//! 增量保存不用 PDFium 自己的增量保存：它写出的文件，qpdf 对约三分之一报交叉引用损坏（V17 报告 9.7）。
//! 改用读写层的 [`IncrementalWriter`]（V17 里一千多份文件 qpdf 没有报出新问题）：PDFium 照样完整存一份，
//! 和上次存盘（或打开）时的字节逐个对象比，改了的、新加的交给它写。比的是解析出来的值，不是字节：PDFium
//! 重写时数字、字符串、字典键的写法会变，值不变就不算改。对象号沿用 PDFium 的（PDFium 完整存盘不重新编号）。
//!
//! 写不了增量的情况（加了密的：读写层不解密，PDFium 重新加密的字节和原来的不一样；替换的对象原来在对象流里、
//! 而文件的交叉引用是表；原文件读不了）返回 [`SaveError::NotIncremental`]，由调用方决定退回完整重写还是不存。
//!
//! 完整重写的做法：
//! 1. 已签名的文档不存：完整重写会让签名失效（方案 9.2 要求这样的文档只能增量保存）；
//! 2. PDFium 完整存一份；
//! 3. 只留从 trailer 顺着引用找得到的对象重写一遍（[`magpdf_content::rewrite::save_reachable`]）。PDFium 把
//!    没有引用的对象也写出去：组件改参数之前那一版、撤销了的置入、生成器从资源字典里摘掉的字体和图像，
//!    不去掉的话这些旧内容都留在文件里；
//! 4. 用 PDFium 重新打开写出来的字节，页数对得上才算数；第 3 步的结果通不过时退回第 2 步的结果，
//!    那个也通不过就不存；
//! 5. 写到同一个目录下的临时文件，写完、刷到磁盘之后再换掉原文件（[`write_replacing`]），保存中途出错
//!    原文件不受影响。
//!
//! 删过页（页面的先后改过，见 [`crate::edit::Session::pages`]）时，两种保存都先把 PDFium 存出的那一份按页序
//! 重写页树（[`apply_page_order`]），去掉删掉的页留下的引用（[`crate::deleted_refs`]），再照上面的做。
//!
//! 改过颜色、写过文件里定义的颜色空间时，先把导回来的定义副本并起来（[`merge_color_spaces`]）：内容一样的
//! 只留号最小的那个。改剪切时经草稿页复制过字体、图像的，这些也一样并起来（[`merge_resources`]）。
//!
//! PDFium 生成内容流时把没有对象记着的图形状态从页面资源里删掉，以前生成的流开头设默认状态的那一句可能还写着它的
//! 名字。这次会话里改过内容的页缺的补回去（[`restore_states`]）。
//!
//! 设为不打印的对象，最后包进打印时关闭的图层（[`hide_from_print`]）：PDFium 的接口写不了这种标记内容。

use std::collections::{BTreeMap, BTreeSet};
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use magpdf_content::PdfDocument;
use magpdf_content::content::Content;
use magpdf_content::content::inline::handle_begin_image;
use magpdf_content::content::parser::{Element, StreamParser, name_decode};
use magpdf_content::pdf::annots::{self, AnnotsError};
use magpdf_content::pdf::noprint::{self, NoPrintError};
use magpdf_content::pdf::object::{PdfDict, PdfObject};
use magpdf_content::pdf::overlay::{OverlayLayerError, register};
use magpdf_content::pdf::pages::walk_pages;
use magpdf_content::pdf::repair::{PRUNED, Record};
use magpdf_content::pdf::writer::IncrementalWriter;
use magpdf_content::rewrite::{
    merge_color_spaces, merge_resources, reachable_objects, save_reachable,
};
use pdfium_sys::{Document, Library, SaveFlags};

use crate::deleted_refs::{Overrides, prune};

/// 存出来的文件。
#[derive(Debug)]
pub struct Saved {
    pub bytes: Arc<Vec<u8>>,
    /// 去掉了没有引用的对象。为假表示那一步的结果没通过自检，用的是 PDFium 原样的输出。
    pub compacted: bool,
    /// 去掉的对象个数。
    pub dropped: usize,
    /// 增量保存时追加了几个对象；完整重写时是 `None`。
    pub appended: Option<usize>,
    /// 增量保存之后要记住的对象号，下次增量保存接着用（[`Numbering`]）；完整重写之后是 `None`（从头来）。
    pub numbering: Option<Numbering>,
}

/// 几次增量保存之间要记住的对象号。
///
/// PDFium 内存里的文档是打开时那一份，不知道增量保存往文件里加了什么：写出的对象流、交叉引用流占了几个号，
/// 以后 PDFium 可能把同样的号分给新对象。撞上的时候，新对象在文件里换一个号（引用它的对象一定也是改过的、
/// 要追加的，跟着换），换过的记下来，以后每次都这样换。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Numbering {
    /// 文件里用掉了、PDFium 不知道的号：对象流、交叉引用流的号，和换给 PDFium 新对象的号。
    reserved: BTreeSet<u32>,
    /// PDFium 的对象号 → 文件里的对象号。
    renumbered: BTreeMap<u32, u32>,
}

#[derive(Debug, thiserror::Error)]
pub enum SaveError {
    /// 文档已签名。
    #[error("文档已签名，完整重写会让签名失效")]
    Signed,
    /// 优化保存要用自己的读写层重写一遍，它不解密。
    #[error("加密的文档不能优化保存")]
    Encrypted,
    #[error(transparent)]
    Pdfium(#[from] pdfium_sys::Error),
    /// 写出来的字节 PDFium 打不开，或者页数不对。
    #[error("写出来的文件重新打开不对")]
    SelfCheck,
    /// 旧式加密（修订 2–4）的密钥按 `/ID` 第一项算，写出来的和打开时不一样：PDFium 另做了一套密钥，原来的密码开不了
    /// 了。打开时能补 `/ID` 的不会走到这里（[`crate::prepare::open_file`]）。说法是写给用户看的。
    #[error("这份加了密的文件缺少文件标识（/ID），照现在的存法会把密码改坏，没有保存")]
    KeyChanged,
    /// 这份文档写不了增量保存，说明是给开发看的。
    #[error("不能增量保存：{0}")]
    NotIncremental(String),
    /// 改过的页序写不进这份文件（[`apply_page_order`]），说明是给开发看的。
    #[error("页面的先后写不进文件：{0}")]
    PageTree(String),
    /// 套打底图的图层没能登记进文件（[`register`]），说明是给开发看的。
    #[error("套打图层写不进文件：{0}")]
    Layers(#[from] OverlayLayerError),
    /// 设为不打印的对象没能包进图层（[`hide_from_print`]）。
    #[error("不打印的设置写不进文件：{0}")]
    NoPrint(#[from] NoPrintError),
    /// 会话里挪过、删过的批注没能落实进文件（[`annots::apply`]）。
    #[error("批注的改动写不进文件：{0}")]
    Annots(#[from] AnnotsError),
    #[error(transparent)]
    Io(#[from] std::io::Error),
}

/// 存盘时并起内容相同的定义副本。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Merge {
    /// 号不小于它的副本并到内容相同的号小的那个上。
    pub first_new: u32,
    /// 字体、图像这些资源也并（改剪切时复制过），不只颜色空间。
    pub resources: bool,
}

/// 这次会话里对页面做过的事，写出去之前照它整理 PDFium 存出来的那一份。页序号都是 PDFium 的。
#[derive(Debug, Clone, Copy)]
pub struct PageEdits<'a> {
    /// 改过的页序（按显示的先后），没改过时是 `None`。
    pub order: Option<&'a [usize]>,
    /// 改过内容的页。
    pub touched: &'a BTreeSet<usize>,
    /// 可能带着不打印标记的页。
    pub no_print: &'a BTreeSet<usize>,
}

/// 把文档完整重写成一份新文件的字节（见本模块开头）。`merge`：并起定义副本（`None` 不并）。
pub fn full_save(
    lib: &Library,
    doc: &Document<'_>,
    edits: PageEdits<'_>,
    merge: Option<Merge>,
    password: Option<&str>,
) -> Result<Saved, SaveError> {
    if doc.signature_count() > 0 {
        return Err(SaveError::Signed);
    }
    let written = written_in_order(doc, edits, merge, password)?;
    let order = edits.order;
    // 旧式加密的密钥按 /ID 第一项算（修订 5、6 不用它）
    let identifier = doc
        .security()
        .is_some_and(|security| security.revision <= 4)
        .then(|| doc.file_identifier());
    let opens = |bytes: &Arc<Vec<u8>>| {
        Document::load_shared(lib, Arc::clone(bytes), password).is_ok_and(|reopened| {
            pages_match(doc, order, &reopened)
                && identifier
                    .as_ref()
                    .is_none_or(|identifier| *identifier == reopened.file_identifier())
        })
    };
    if let Ok(parsed) = PdfDocument::load_shared(Arc::clone(&written)) {
        let compacted = save_reachable(&parsed);
        let bytes = Arc::new(compacted.bytes);
        if opens(&bytes) {
            return Ok(Saved {
                bytes,
                compacted: true,
                dropped: compacted.dropped,
                appended: None,
                numbering: None,
            });
        }
    }
    if opens(&written) {
        return Ok(Saved {
            bytes: written,
            compacted: false,
            dropped: 0,
            appended: None,
            numbering: None,
        });
    }
    Err(if identifier == Some(None) {
        SaveError::KeyChanged
    } else {
        SaveError::SelfCheck
    })
}

/// 打开时补过的文件（[`crate::prepare`]）：增量保存时，补的对象只有改过内容的页用得到时才写。
#[derive(Debug, Clone, Copy)]
pub struct Repaired<'a> {
    /// 磁盘上原来的字节。
    pub original: &'a Arc<Vec<u8>>,
    /// PDFium 打开的补过的字节。
    pub patched: &'a Arc<Vec<u8>>,
    pub record: &'a Record,
}

impl Repaired<'_> {
    /// 这次用不着写的补过的对象（PDFium 的对象号）：这次会话没有改它，`old`（保存的底子）里还是磁盘上原来的样子，
    /// 改过内容的页也用不到。
    fn unused(
        &self,
        old: &PdfDocument,
        new: &PdfDocument,
        numbering: &Numbering,
        edits: PageEdits<'_>,
    ) -> Result<BTreeSet<u32>, SaveError> {
        let load = |bytes: &Arc<Vec<u8>>| {
            PdfDocument::load_shared(Arc::clone(bytes))
                .map_err(|_| SaveError::NotIncremental("原文件读不了".to_owned()))
        };
        let original = load(self.original)?;
        let patched = load(self.patched)?;
        let mut touched = edits.touched.clone();
        touched.extend(self.lost(&patched, new, edits.order));
        let needed = self.record.needed(&touched, edits.order.is_some());
        let unused = |number: u32| {
            let target = numbering.renumbered.get(&number).copied().unwrap_or(number);
            let unchanged = match (patched.object(number), new.object(number)) {
                (Some(before), Some(now)) => same_object(&patched, &before, new, &now),
                _ => false,
            };
            unchanged
                && match (original.object(number), old.object(target)) {
                    (Some(before), Some(now)) => same_object(&original, &before, old, &now),
                    (None, None) => true,
                    _ => false,
                }
        };
        Ok(self
            .record
            .objects
            .iter()
            .copied()
            .filter(|number| !needed.contains(number) && unused(*number))
            .collect())
    }

    /// 页面资源里会被删的几类少了东西、换了指向的页：PDFium 改别的页时也可能动到几页共用的资源，这样的页当改过。
    fn lost(
        &self,
        patched: &PdfDocument,
        new: &PdfDocument,
        order: Option<&[usize]>,
    ) -> BTreeSet<usize> {
        let before = walk_pages(patched);
        let after = walk_pages(new);
        let entries = |doc: &PdfDocument, resources: Option<&PdfDict>, key: &[u8]| {
            doc.resolve(resources.and_then(|resources| resources.get(key)))
                .and_then(|entries| entries.as_dict().cloned())
                .unwrap_or_default()
        };
        self.record
            .pages()
            .filter(|&page| {
                let at = match order {
                    None => Some(page),
                    Some(order) => order.iter().position(|&p| p == page),
                };
                // 删掉的页不管
                let Some(at) = at else {
                    return false;
                };
                let (Some(Some(was)), Some(Some(now))) = (before.get(page), after.get(at)) else {
                    return true;
                };
                PRUNED.iter().any(|key| {
                    let now = entries(new, now.resources.as_ref(), key);
                    entries(patched, was.resources.as_ref(), key)
                        .iter()
                        .any(|(name, value)| now.get(name).is_none_or(|other| !same(value, other)))
                })
            })
            .collect()
    }
}

/// 增量保存（见本模块开头）：`base` 是磁盘上那份文件现在的字节（打开时读进来的，或者上次存盘写出去的），
/// `numbering` 是上次增量保存留下的（没有就用默认值）。返回 `base` 加上追加的一节；什么都没改时原样返回
/// `base`。写出来的字节要能用 PDFium 打开、页数对得上。`edits`、`merge` 同 [`full_save`]；`repaired` 是打开时
/// 补过的文件。
#[allow(clippy::too_many_arguments)]
pub fn incremental_save(
    lib: &Library,
    doc: &Document<'_>,
    base: &Arc<Vec<u8>>,
    numbering: &Numbering,
    edits: PageEdits<'_>,
    merge: Option<Merge>,
    password: Option<&str>,
    repaired: Option<Repaired<'_>>,
) -> Result<Saved, SaveError> {
    let written = written_in_order(doc, edits, merge, password)?;
    let (bytes, appended, numbering) =
        append_changes(base, &written, numbering, repaired.as_ref(), edits)?;
    let opens = Document::load_shared(lib, Arc::clone(&bytes), password)
        .is_ok_and(|reopened| pages_match(doc, edits.order, &reopened));
    if !opens {
        return Err(SaveError::SelfCheck);
    }
    Ok(Saved {
        bytes,
        compacted: false,
        dropped: 0,
        appended: Some(appended),
        numbering: Some(numbering),
    })
}

/// PDFium 完整存一份，补回删掉的默认图形状态；改过页序时按页序重写页树，再落实批注的改动、补登记套打底图的图层、
/// 并起定义的副本、给不打印的内容套图层。两种保存都从这里走。
fn written_in_order(
    doc: &Document<'_>,
    edits: PageEdits<'_>,
    merge: Option<Merge>,
    password: Option<&str>,
) -> Result<Arc<Vec<u8>>, SaveError> {
    let written = Arc::new(doc.save_to_vec(SaveFlags::NO_INCREMENTAL)?);
    // 页序号是 PDFium 原来的，要赶在按页序重写页树之前
    let written = match restore_states(&written, edits.touched) {
        Some(restored) => Arc::new(restored),
        None => written,
    };
    let written = match edits.order {
        Some(order) => apply_page_order(&written, order)?,
        None => written,
    };
    // 删掉的页上的批注不在页面上了，只去掉记号
    let written = match annots::apply(&written, password.unwrap_or_default())? {
        Some(applied) => Arc::new(applied),
        None => written,
    };
    // 页序写好之后再登记：删掉的页上的底图不算
    let written = match register(&written)? {
        Some(registered) => Arc::new(registered),
        None => written,
    };
    let merged = merge.and_then(|merge| {
        if merge.resources {
            merge_resources(&written, merge.first_new)
        } else {
            merge_color_spaces(&written, merge.first_new)
        }
    });
    let written = merged.map_or(written, Arc::new);
    // 页的序号换成写出的文件里的
    let may_hide = |page: &usize| edits.touched.contains(page) || edits.no_print.contains(page);
    let candidates = match edits.order {
        Some(order) => (0..order.len())
            .filter(|&at| may_hide(&order[at]))
            .collect(),
        None => edits.touched.union(edits.no_print).copied().collect(),
    };
    let hidden = hide_from_print(
        &written,
        &candidates,
        !edits.no_print.is_empty(),
        password.unwrap_or_default(),
    )?;
    Ok(hidden.map_or(written, Arc::new))
}

/// 带不打印标记的内容在写出来的字节里包进打印时关闭的图层（[`noprint`]），要改时返回新字节。`candidates` 是可能有
/// 新记号的页（字节里的页序号）。会话里没有不打印的对象（`used` 为假）、字节里也没提到过我们的组时什么都不做：
/// 一个字节不差，也不多花解析的时间。`password`：打开文件的口令。
pub(crate) fn hide_from_print(
    bytes: &Arc<Vec<u8>>,
    candidates: &BTreeSet<usize>,
    used: bool,
    password: &str,
) -> Result<Option<Vec<u8>>, NoPrintError> {
    if !used && !noprint::mentioned(bytes) {
        return Ok(None);
    }
    noprint::apply(bytes, candidates, password)
}

/// 提取页面、打印、导出用的新文件（`pages` 页，没有加密）里落实会话里挪过、删过的批注（[`annots::apply`]）。那一遍是
/// 往后追加的，删掉的批注还躺在前面的字节里：改了东西时只留引用得到的对象再写一遍（照 [`full_save`]，重新打开
/// 页数对才用）。
pub(crate) fn settle_annots_in_new(
    lib: &Library,
    bytes: Vec<u8>,
    pages: usize,
) -> Result<Vec<u8>, AnnotsError> {
    let bytes = Arc::new(bytes);
    let Some(applied) = annots::apply(&bytes, "")? else {
        return Ok(Arc::unwrap_or_clone(bytes));
    };
    let applied = Arc::new(applied);
    if let Ok(parsed) = PdfDocument::load_shared(Arc::clone(&applied)) {
        let compacted = Arc::new(save_reachable(&parsed).bytes);
        let opens = Document::load_shared(lib, Arc::clone(&compacted), None)
            .is_ok_and(|reopened| reopened.page_count() == pages);
        if opens {
            return Ok(Arc::unwrap_or_clone(compacted));
        }
    }
    Ok(Arc::unwrap_or_clone(applied))
}

/// 任务进程拼出来的新文件（批量生成、拆分），`pages` 页：里面带不打印标记的内容和存盘一样套上图层。`used`：原来的
/// 文件里有没有我们的组。
pub(crate) fn hide_in_new(
    bytes: Vec<u8>,
    pages: usize,
    used: bool,
) -> Result<Vec<u8>, NoPrintError> {
    let bytes = Arc::new(bytes);
    let hidden = hide_from_print(&bytes, &(0..pages).collect(), used, "")?;
    Ok(hidden.unwrap_or_else(|| Arc::unwrap_or_clone(bytes)))
}

/// 导出图片画页面快照之前用：不打印的内容按打印用途渲染时也画出来（屏幕上看到什么就导出什么）。没有这样的内容时
/// 是 `None`。
pub fn shown_in_print(bytes: &[u8]) -> Option<Vec<u8>> {
    noprint::shown_in_print(bytes)
}

/// `pages` 里的页，内容里 `gs` 用到而页面资源里没有的图形状态补一个空字典。画出来和原来一样（阅读器遇到没有的
/// 名字就当没这一句），只是不再报页面有错。没什么可补的、读不了或者加了密时返回 `None`。
pub(crate) fn restore_states(bytes: &Arc<Vec<u8>>, pages: &BTreeSet<usize>) -> Option<Vec<u8>> {
    if pages.is_empty() {
        return None;
    }
    let pdf = PdfDocument::load_shared(Arc::clone(bytes)).ok()?;
    if pdf.trailer_dict().get(b"Encrypt").is_some() {
        return None;
    }
    let all = walk_pages(&pdf);
    let mut writer = IncrementalWriter::new(&pdf);
    for info in pages.iter().filter_map(|&page| all.get(page)?.as_ref()) {
        let mut resources = info.resources.clone().unwrap_or_default();
        let mut states = pdf
            .resolve(resources.get(b"ExtGState"))
            .and_then(|states| states.as_dict().cloned())
            .unwrap_or_default();
        let content = Content::read(&pdf, &info.contents);
        let missing: Vec<Vec<u8>> = state_names(&content.data)
            .into_iter()
            .filter(|name| states.get(name).is_none())
            .collect();
        if missing.is_empty() {
            continue;
        }
        for name in missing {
            let mut empty = PdfDict::new();
            empty.set(b"Type", PdfObject::Name(b"ExtGState".to_vec()));
            states.set(&name, PdfObject::Dict(empty));
        }
        resources.set(b"ExtGState", PdfObject::Dict(states));
        // 资源写在页面字典里：原来和别的页共用的那一份不动
        let Some(PdfObject::Dict(mut page)) = pdf.object(info.number) else {
            continue;
        };
        page.set(b"Resources", PdfObject::Dict(resources));
        writer.replace(info.number, PdfObject::Dict(page)).ok()?;
    }
    if writer.is_empty() {
        return None;
    }
    writer.finish().ok()
}

/// 内容里 `gs` 用到的图形状态名字。内联图像的数据跳过去。
fn state_names(data: &[u8]) -> BTreeSet<Vec<u8>> {
    let mut parser = StreamParser::new(data);
    let mut names = BTreeSet::new();
    let mut last = None;
    loop {
        match parser.next_element() {
            Element::EndOfData => return names,
            Element::Name => {
                last = Some(name_decode(&parser.word()[1..]));
                continue;
            }
            Element::Keyword => match parser.word() {
                b"gs" => names.extend(last.take()),
                b"BI" => {
                    // 内联图像的数据不是内容，跳过去；读不下去就到这里为止
                    let skipped = handle_begin_image(&mut parser, &|_| None);
                    if skipped.is_err() {
                        return names;
                    }
                }
                _ => {}
            },
            _ => {}
        }
        last = None;
    }
}

/// 存出来的文件重新打开之后，页数对得上；改过页序的话，每一页的尺寸也和按页序排的那一页一样。
fn pages_match(doc: &Document<'_>, order: Option<&[usize]>, reopened: &Document<'_>) -> bool {
    match order {
        None => reopened.page_count() == doc.page_count(),
        Some(order) => {
            reopened.page_count() == order.len()
                && order.iter().enumerate().all(|(i, &page)| {
                    match (reopened.page_size(i), doc.page_size(page)) {
                        (Ok(a), Ok(b)) => (a.0 - b.0).abs() < 0.01 && (a.1 - b.1).abs() < 0.01,
                        _ => false,
                    }
                })
        }
    }
}

/// 页面从上层节点继承的属性（ISO 32000-1 表 30）。页树换成一层之后上层节点不一样了，要先写进页面自己的字典。
const INHERITED: [&[u8]; 4] = [b"Resources", b"MediaBox", b"CropBox", b"Rotate"];

/// 按页序重写页树（方案 4.2，见 [`crate::edit::Session::pages`]）。`written` 是 PDFium 完整存出的一份，页树里是
/// PDFium 的全部页（删掉的也在）；`order` 是要留下的页（PDFium 的页序号），按显示的先后。
///
/// 页树的根换成只有一层：`/Kids` 依次是 `order` 里的页，每页的 `/Parent` 指向根。页面从上层节点继承的属性先写进
/// 页面自己的字典（引用照旧是引用，不展开），换了上层节点也不变样。改过的对象作为一节增量更新追加在 `written`
/// 后面，之后照常完整重写或增量保存：中间节点和删掉的页没有引用了，完整重写时去掉，增量保存时留在原来的位置。
///
/// 删掉的页在别处留下的引用（书签、命名目标、链接、表单域的控件、打开时的动作）一并去掉
/// （[`crate::deleted_refs`]）。页面没有对象号（页字典直接写在 `/Kids` 里）、同一个页对象在页树里出现几次的文件
/// 写不了。
pub fn apply_page_order(
    written: &Arc<Vec<u8>>,
    order: &[usize],
) -> Result<Arc<Vec<u8>>, SaveError> {
    let broken = |reason: &str| SaveError::PageTree(reason.to_owned());
    let doc = PdfDocument::load_shared(Arc::clone(written))
        .map_err(|_| broken("PDFium 存出的文件读不了"))?;
    let root_number = match doc
        .root()
        .and_then(|catalog| catalog.get(b"Pages").cloned())
    {
        Some(PdfObject::Ref(number, _)) => number,
        _ => return Err(broken("页树的根不是间接对象")),
    };
    let root_ref = PdfObject::Ref(root_number, doc.generation(root_number));
    let mut root = doc
        .object(root_number)
        .and_then(|object| object.as_dict().cloned())
        .ok_or_else(|| broken("页树的根读不了"))?;
    let pages = walk_pages(&doc);
    let mut edits = Overrides::new(&doc);
    let mut kids = Vec::with_capacity(order.len());
    let mut seen = BTreeSet::new();
    for &index in order {
        let Some(Some(page)) = pages.get(index) else {
            return Err(broken("要留下的页在页树里找不到"));
        };
        if page.number == 0 || page.number == root_number || !seen.insert(page.number) {
            return Err(broken("页面没有对象号，或者同一个页对象在页树里出现了几次"));
        }
        let mut dict = page.dict.clone();
        for key in INHERITED {
            if dict.get(key).is_none()
                && let Some(value) = inherited(&doc, &page.dict, key)
            {
                dict.set(key, value);
            }
        }
        dict.set(b"Parent", root_ref.clone());
        edits.set(page.number, PdfObject::Dict(dict));
        kids.push(PdfObject::Ref(page.number, doc.generation(page.number)));
    }
    root.set(b"Kids", PdfObject::Array(kids));
    root.set(
        b"Count",
        PdfObject::Int(i64::try_from(order.len()).unwrap_or(i64::MAX)),
    );
    root.remove(b"Parent");
    edits.set(root_number, PdfObject::Dict(root));
    let gone: BTreeSet<u32> = pages
        .iter()
        .flatten()
        .map(|page| page.number)
        .filter(|number| *number != 0 && !seen.contains(number))
        .collect();
    if let Some((catalog, _)) = doc.trailer_dict().get(b"Root").and_then(PdfObject::as_ref) {
        let kept: Vec<u32> = seen.iter().copied().collect();
        prune(&mut edits, catalog, &kept, &gone);
    }
    let mut writer = IncrementalWriter::new(&doc);
    for (number, object) in edits.into_changed() {
        writer
            .replace(number, object)
            .map_err(|e| broken(&e.to_string()))?;
    }
    let bytes = writer.finish().map_err(|e| broken(&e.to_string()))?;
    Ok(Arc::new(bytes))
}

/// 页面从上层节点继承来的属性，取原样的值（引用不解开）：沿 `/Parent` 链找第一个有这个键的节点，
/// 和 PDFium 的 `GetPageAttr` 一样（值是 null 也算）。页面自己有这个键时不用它。
fn inherited(doc: &PdfDocument, page: &PdfDict, key: &[u8]) -> Option<PdfObject> {
    let mut visited = BTreeSet::new();
    let mut current = doc.resolve(page.get(b"Parent"))?.as_dict()?.clone();
    if let Some((number, _)) = page.get(b"Parent").and_then(PdfObject::as_ref) {
        visited.insert(number);
    }
    for _ in 0..4096 {
        if let Some(value) = current.get(key)
            && doc.resolve(Some(value)).is_some()
        {
            return Some(value.clone());
        }
        let parent = current.get(b"Parent")?;
        if let Some((number, _)) = parent.as_ref()
            && !visited.insert(number)
        {
            return None;
        }
        current = doc.resolve(Some(parent))?.as_dict()?.clone();
    }
    None
}

/// 把 `written`（PDFium 完整存出的一份）里从 trailer 引用得到的对象和 `base` 里对应的对象（按 `numbering`
/// 换号）逐个比，改了的、新加的追加到 `base` 后面。返回写出的字节、追加的对象个数和这次之后的对象号记录。
///
/// 写好之后用读写层再读一遍：交叉引用不用重建就接得上（原文件本来接得上的话），PDFium 引用得到的对象
/// 都找得到，追加的对象读出来就是写进去的值。不对就是 [`SaveError::SelfCheck`]。
///
/// `repaired`：打开时补过的对象里用不着的不写（[`Repaired::unused`]）；写的对象引用到磁盘上还没有的，一起写。
pub fn append_changes(
    base: &Arc<Vec<u8>>,
    written: &Arc<Vec<u8>>,
    numbering: &Numbering,
    repaired: Option<&Repaired<'_>>,
    edits: PageEdits<'_>,
) -> Result<(Arc<Vec<u8>>, usize, Numbering), SaveError> {
    let not = |reason: &str| SaveError::NotIncremental(reason.to_owned());
    let old = PdfDocument::load_shared(Arc::clone(base)).map_err(|_| not("原文件读不了"))?;
    let new = PdfDocument::load_shared(Arc::clone(written))
        .map_err(|_| not("PDFium 存出的文件读不了"))?;
    if old.encrypt.is_some() || new.encrypt.is_some() {
        return Err(not("文档加了密"));
    }
    // 追加的一节沿用原来 trailer 里的 /Root、/Info：PDFium 换了它们的对象号就接不上
    for key in [&b"Root"[..], b"Info"] {
        let number = |doc: &PdfDocument| match doc.trailer_dict().get(key) {
            Some(PdfObject::Ref(number, _)) => Some(*number),
            _ => None,
        };
        if number(&new).is_some() && number(&new) != number(&old) {
            return Err(not("文档目录或文档信息换了对象号"));
        }
    }
    let mut numbering = numbering.clone();
    // 新分的号比文件里、PDFium 内存里、记下来的号都大
    let mut fresh = old
        .max_object_number()
        .max(new.max_object_number())
        .max(numbering.reserved.last().copied().unwrap_or(0))
        .max(numbering.renumbered.values().copied().max().unwrap_or(0))
        + 1;
    let reachable = reachable_objects(&new);
    for &number in &reachable {
        if numbering.reserved.contains(&number) && !numbering.renumbered.contains_key(&number) {
            numbering.renumbered.insert(number, fresh);
            numbering.reserved.insert(fresh);
            fresh += 1;
        }
    }
    let mut writer = IncrementalWriter::new(&old);
    writer.allocate_from(fresh);
    let mut appended = Vec::new();
    let mut targets = Vec::with_capacity(reachable.len());
    let mut unused = match repaired {
        Some(repaired) => repaired.unused(&old, &new, &numbering, edits)?,
        None => BTreeSet::new(),
    };
    // 从小到大
    let mut queue: Vec<u32> = reachable.into_iter().rev().collect();
    let mut visited = BTreeSet::new();
    while let Some(number) = queue.pop() {
        if unused.contains(&number) || !visited.insert(number) {
            continue;
        }
        let Some(mut object) = new.object(number) else {
            continue;
        };
        let mut referenced = Vec::new();
        if !unused.is_empty() {
            references(&object, &mut referenced);
        }
        if !numbering.renumbered.is_empty() {
            renumber(&mut object, &numbering.renumbered);
        }
        let target = numbering.renumbered.get(&number).copied().unwrap_or(number);
        targets.push(target);
        match old.object(target) {
            Some(previous) if same_object(&old, &previous, &new, &object) => continue,
            Some(_) => writer
                .replace(target, object.clone())
                .map_err(|error| SaveError::NotIncremental(error.to_string()))?,
            None => writer.insert(target, new.generation(number), object.clone()),
        }
        appended.push((target, object));
        for next in referenced {
            let target = numbering.renumbered.get(&next).copied().unwrap_or(next);
            if old.object(target).is_none() && unused.remove(&next) {
                queue.push(next);
            }
        }
    }
    if appended.is_empty() {
        return Ok((Arc::clone(base), 0, numbering));
    }
    let (bytes, allocated) = writer
        .finish_reporting()
        .map_err(|error| SaveError::NotIncremental(error.to_string()))?;
    numbering.reserved.extend(allocated);
    let bytes = Arc::new(bytes);
    let result = PdfDocument::load_shared(Arc::clone(&bytes)).map_err(|_| SaveError::SelfCheck)?;
    let intact = (old.rebuilt || !result.rebuilt)
        && targets
            .iter()
            .all(|&target| result.object(target).is_some())
        && appended.iter().all(|(target, object)| {
            result
                .object(*target)
                .is_some_and(|read| same(&read, object))
        });
    if !intact {
        return Err(SaveError::SelfCheck);
    }
    Ok((bytes, appended.len(), numbering))
}

/// 对象里写着的间接引用的对象号。
fn references(root: &PdfObject, found: &mut Vec<u32>) {
    let mut inner = vec![root];
    while let Some(object) = inner.pop() {
        match object {
            PdfObject::Ref(number, _) => found.push(*number),
            PdfObject::Array(items) => inner.extend(items),
            PdfObject::Dict(dict) => inner.extend(dict.iter().map(|(_, value)| value)),
            PdfObject::Stream(stream) => inner.extend(stream.dict.iter().map(|(_, value)| value)),
            _ => {}
        }
    }
}

/// 把对象里的间接引用按 `map` 换号。
fn renumber(object: &mut PdfObject, map: &BTreeMap<u32, u32>) {
    match object {
        PdfObject::Ref(number, _) => {
            if let Some(&target) = map.get(number) {
                *number = target;
            }
        }
        PdfObject::Array(items) => items.iter_mut().for_each(|item| renumber(item, map)),
        PdfObject::Dict(dict) => renumber_dict(dict, map),
        PdfObject::Stream(stream) => renumber_dict(&mut stream.dict, map),
        _ => {}
    }
}

fn renumber_dict(dict: &mut PdfDict, map: &BTreeMap<u32, u32>) {
    let keys: Vec<Vec<u8>> = dict.iter().map(|(key, _)| key.to_vec()).collect();
    for key in keys {
        if let Some(mut value) = dict.get(&key).cloned() {
            renumber(&mut value, map);
            dict.set(&key, value);
        }
    }
}

/// 两个间接对象的值一样不一样（见 [`same`]）。流的原始数据不一样时再解开比：PDFium 存盘时把没压缩的流
/// 压缩了（加上 `/FlateDecode`），内容没变。解不开的（PDFium 不认得的过滤器之类）算改了。
fn same_object(
    old: &PdfDocument,
    previous: &PdfObject,
    new: &PdfDocument,
    object: &PdfObject,
) -> bool {
    let (PdfObject::Stream(x), PdfObject::Stream(y)) = (previous, object) else {
        return same(previous, object);
    };
    if same(previous, object) {
        return true;
    }
    if !same_dict(&x.dict, &y.dict, &[b"Length", b"Filter", b"DecodeParms"]) {
        return false;
    }
    let (a, a_ok) = old.decode_stream_checked(x);
    let (b, b_ok) = new.decode_stream_checked(y);
    a_ok && b_ok && a == b
}

/// 两个对象的值一样不一样。整数和实数按数值比（PDFium 把 `1.0` 写成 `1`），字典不管键的先后，
/// 流比字典和原始数据，不比 `/Length`（PDFium 会把间接的长度写成直接的）。
fn same(a: &PdfObject, b: &PdfObject) -> bool {
    match (a, b) {
        (PdfObject::Int(_) | PdfObject::Real(_), PdfObject::Int(_) | PdfObject::Real(_)) => {
            let (x, y) = (number(a), number(b));
            x == y || (x - y).abs() <= 1e-6 * x.abs().max(1.0)
        }
        (PdfObject::Array(x), PdfObject::Array(y)) => {
            x.len() == y.len() && x.iter().zip(y).all(|(x, y)| same(x, y))
        }
        (PdfObject::Dict(x), PdfObject::Dict(y)) => same_dict(x, y, &[]),
        (PdfObject::Stream(x), PdfObject::Stream(y)) => {
            x.data == y.data && same_dict(&x.dict, &y.dict, &[b"Length"])
        }
        (PdfObject::Ref(x, _), PdfObject::Ref(y, _)) => x == y,
        _ => a == b,
    }
}

fn sorted_keys<'a>(dict: &'a PdfDict, ignore: &[&[u8]]) -> Vec<&'a [u8]> {
    let mut keys: Vec<&[u8]> = dict
        .iter()
        .map(|(key, _)| key)
        .filter(|key| !ignore.contains(key))
        .collect();
    keys.sort_unstable();
    keys
}

fn number(object: &PdfObject) -> f64 {
    match object {
        PdfObject::Int(value) => *value as f64,
        PdfObject::Real(value) => *value,
        _ => f64::NAN,
    }
}

/// 键一样（不管先后）、每个键的值一样；`ignore` 里的键不比。
fn same_dict(a: &PdfDict, b: &PdfDict, ignore: &[&[u8]]) -> bool {
    let names = sorted_keys(a, ignore);
    names == sorted_keys(b, ignore)
        && names
            .iter()
            .all(|key| matches!((a.get(key), b.get(key)), (Some(x), Some(y)) if same(x, y)))
}

/// 先写同目录下的临时文件（刷到磁盘），再换掉 `path`。哪一步失败都删掉临时文件，`path` 原来的内容不动。
pub fn write_replacing(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let temp = temp_path(path)?;
    let result = (|| {
        let mut file = std::fs::File::create(&temp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        // Windows 上 rename 用 MoveFileExW(MOVEFILE_REPLACE_EXISTING)：目标在就换掉
        std::fs::rename(&temp, path)
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&temp);
    }
    result
}

/// 和 `path` 同一个目录、名字以点开头的临时文件：`.提单.pdf.1234.magpdf-tmp`（1234 是进程号）。
fn temp_path(path: &Path) -> std::io::Result<PathBuf> {
    let name = path.file_name().ok_or_else(|| {
        std::io::Error::new(std::io::ErrorKind::InvalidInput, "保存的路径没有文件名")
    })?;
    let mut temp_name = std::ffi::OsString::from(".");
    temp_name.push(name);
    temp_name.push(format!(".{}.magpdf-tmp", std::process::id()));
    Ok(path.with_file_name(temp_name))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::component::{ComponentKind, ComponentSpec};
    use crate::edit::Session;

    fn barcode(content: &str) -> ComponentSpec {
        ComponentSpec {
            kind: ComponentKind::Code128,
            content: content.to_owned(),
            size: 30.0,
            ec_level: None,
            color: None,
            border: None,
            date_format: None,
            checkbox: None,
            extra: Default::default(),
        }
    }

    /// 文件里全部流解码之后拼在一起，找组件的参数用（PDFium 存盘时内容流是压缩的）。
    fn decoded_streams(bytes: &[u8]) -> Vec<u8> {
        let doc = PdfDocument::load(bytes.to_vec()).expect("能解析");
        let mut all = Vec::new();
        for (number, _, _) in doc.live_entries() {
            if let Some(PdfObject::Stream(stream)) = doc.object(number) {
                all.extend(doc.decode_stream(&stream));
            }
        }
        all
    }

    fn contains(haystack: &[u8], needle: &[u8]) -> bool {
        haystack.windows(needle.len()).any(|w| w == needle)
    }

    fn session(lib: &Library) -> Session<'_> {
        let mut session = Session::create(lib).unwrap();
        session.add_blank_page(300.0, 200.0).unwrap();
        session
    }

    /// 改过参数的组件，旧的那一版不能留在存出来的文件里；PDFium 原样的输出里是有的。
    #[test]
    fn old_component_versions_do_not_survive_saving() {
        let _guard = crate::pdfium_lock::lock();
        let lib = Library::init().expect("PDFium");
        let mut session = session(&lib);
        let (id, _) = session
            .place_component(0, &barcode("OLDVALUE1"), (20.0, 180.0))
            .unwrap();
        session.update_component(id, &barcode("NEWVALUE2")).unwrap();
        // 再放一个然后撤销：撤销了的置入也不能留下
        session
            .place_component(0, &barcode("UNDONE3"), (20.0, 100.0))
            .unwrap();
        session.undo().unwrap();

        let raw = session
            .document()
            .save_to_vec(SaveFlags::NO_INCREMENTAL)
            .unwrap();
        let raw_streams = decoded_streams(&raw);
        assert!(
            contains(&raw_streams, b"OLDVALUE1"),
            "前提：PDFium 原样的输出里旧内容还在"
        );
        assert!(contains(&raw_streams, b"UNDONE3"));

        let saved = session.save_full().unwrap();
        assert!(saved.compacted);
        assert!(saved.dropped >= 2, "去掉了 {} 个对象", saved.dropped);
        let streams = decoded_streams(&saved.bytes);
        assert!(contains(&streams, b"NEWVALUE2"));
        assert!(!contains(&streams, b"OLDVALUE1"));
        assert!(!contains(&streams, b"UNDONE3"));

        // 存出来的文件重新打开，组件还认得出来，画面和内存里的一样
        let reopened = Document::load_bytes(&lib, saved.bytes.to_vec(), None).unwrap();
        let mut again = Session::from_document(&lib, reopened);
        let objects = again.objects(0).unwrap();
        assert_eq!(objects.len(), 1);
        assert_eq!(objects[0].component, Some(barcode("NEWVALUE2")));
        let options = pdfium_sys::RenderOptions::default();
        let before = session.page(0).unwrap().render(options).unwrap();
        let after = again.page(0).unwrap().render(options).unwrap();
        let diff = crate::compare::compare(&before, &after, &Default::default());
        assert_eq!(diff.diff_pixels, 0);
    }

    /// 带签名的文档不做完整重写（方案 9.2）。
    #[test]
    fn signed_documents_are_not_rewritten() {
        let _guard = crate::pdfium_lock::lock();
        let lib = Library::init().expect("PDFium");
        let objects: [&[u8]; 5] = [
            b"<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [4 0 R] /SigFlags 3 >> >>",
            b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
            b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Annots [4 0 R] >>",
            b"<< /FT /Sig /T (Signature1) /Type /Annot /Subtype /Widget /Rect [0 0 0 0] /P 3 0 R /V 5 0 R >>",
            b"<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /adbe.pkcs7.detached /ByteRange [0 0 0 0] /Contents <00> >>",
        ];
        let pdf = plain_pdf(&objects, "");
        let doc = Document::load_bytes(&lib, pdf.clone(), None).unwrap();
        assert_eq!(doc.signature_count(), 1);
        let mut session = Session::from_document(&lib, doc);
        assert!(matches!(session.save_full(), Err(SaveError::Signed)));

        // 增量保存可以：签名签的那一版的字节一个不动
        session
            .place_component(0, &barcode("AFTERSIGN"), (20.0, 60.0))
            .unwrap();
        let saved = session.save_incremental().unwrap();
        assert!(saved.bytes.starts_with(&pdf));
        let reopened = Document::load_shared(&lib, Arc::clone(&saved.bytes), None).unwrap();
        assert_eq!(reopened.signature_count(), 1);
        assert!(contains(&decoded_streams(&saved.bytes), b"AFTERSIGN"));
    }

    /// 按对象（从 1 号起，1 号是目录）拼一份经典交叉引用表的 PDF。
    fn plain_pdf(objects: &[&[u8]], trailer_extra: &str) -> Vec<u8> {
        let mut pdf = b"%PDF-1.7\n".to_vec();
        let mut offsets = Vec::new();
        for (i, body) in objects.iter().enumerate() {
            offsets.push(pdf.len());
            pdf.extend_from_slice(format!("{} 0 obj\n", i + 1).as_bytes());
            pdf.extend_from_slice(body);
            pdf.extend_from_slice(b"\nendobj\n");
        }
        let xref = pdf.len();
        pdf.extend_from_slice(
            format!("xref\n0 {}\n0000000000 65535 f \n", objects.len() + 1).as_bytes(),
        );
        for offset in offsets {
            pdf.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes());
        }
        pdf.extend_from_slice(
            format!(
                "trailer\n<< /Size {} /Root 1 0 R {trailer_extra} >>\nstartxref\n{xref}\n%%EOF\n",
                objects.len() + 1
            )
            .as_bytes(),
        );
        pdf
    }

    /// 写副本（优化保存用）不改会话：没存过的改动在副本里，之后的增量保存和没写过副本时一个字节不差。
    #[test]
    fn writing_a_copy_leaves_the_session_alone() {
        let _guard = crate::pdfium_lock::lock();
        let lib = Library::init().expect("PDFium");
        let dir = std::env::temp_dir().join(format!("magpdf-copy-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("副本.pdf");
        let base = std::fs::read(corpus("freight-bl-composite.pdf")).unwrap();
        let doc = Document::load_bytes(&lib, base, None).unwrap();
        let mut session = Session::from_document(&lib, doc);
        let (id, _) = session
            .place_component(0, &barcode("COPY1"), (20.0, 60.0))
            .unwrap();
        let first = session.save_incremental().unwrap();
        session.mark_saved(&first);
        session.update_component(id, &barcode("COPY2")).unwrap();

        let expected = session.save_incremental().unwrap();
        let state = (session.version(), session.history());
        let written = session.write_copy(&path).unwrap();
        assert_eq!((session.version(), session.history()), state);
        let copy = std::fs::read(&path).unwrap();
        assert_eq!(written, copy.len() as u64);
        assert!(contains(&decoded_streams(&copy), b"COPY2"), "没存的改动在");
        let again = session.save_incremental().unwrap();
        assert_eq!(again.bytes, expected.bytes);
        assert!(again.bytes.starts_with(&first.bytes));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn signed_and_encrypted_documents_are_not_written_as_copies() {
        let _guard = crate::pdfium_lock::lock();
        let lib = Library::init().expect("PDFium");
        let path = std::env::temp_dir().join(format!("magpdf-refused-{}.pdf", std::process::id()));
        let signed = plain_pdf(
            &[
                b"<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [4 0 R] /SigFlags 3 >> >>",
                b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
                b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Annots [4 0 R] >>",
                b"<< /FT /Sig /T (Signature1) /Type /Annot /Subtype /Widget /Rect [0 0 0 0] /P 3 0 R /V 5 0 R >>",
                b"<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /adbe.pkcs7.detached /ByteRange [0 0 0 0] /Contents <00> >>",
            ],
            "",
        );
        // 标准安全处理器（40 位 RC4），两个口令都是空的：打开时不用输口令。O、U 按空口令、下面这个 /ID 算好
        let encrypted = plain_pdf(
            &[
                b"<< /Type /Catalog /Pages 2 0 R >>",
                b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
                b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] >>",
                b"<< /Filter /Standard /V 1 /R 2 /P -4 \
                  /O <2055C756C72E1AD702608E8196ACAD447AD32D17CFF583235F6DD15FED7DAB67> \
                  /U <B6271BB74F4FD4BF931172DCDE8682912EDC27B84AD0DC7CB83DC19FB91734D5> >>",
            ],
            "/Encrypt 4 0 R /ID [<000102030405060708090A0B0C0D0E0F> \
             <000102030405060708090A0B0C0D0E0F>]",
        );
        for (raw, expected) in [(signed, "已签名"), (encrypted, "加密的文档")] {
            let doc = Document::load_bytes(&lib, raw, None).unwrap();
            let session = Session::from_document(&lib, doc);
            let error = session.write_copy(&path).unwrap_err();
            assert!(error.to_string().contains(expected), "{error}");
            assert!(!path.exists());
        }
    }

    fn corpus(name: &str) -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../tests/corpus/synthetic")
            .join(name)
    }

    /// 增量保存：没改就原样；改了只追加改过的对象，原来的字节不动；再存一次追加在上一次后面。交叉引用是表的、
    /// 是流的、对象在对象流里的、原来就有增量更新的、交叉引用坏了要重建的都试一遍。
    #[test]
    fn incremental_saves_append_only_what_changed() {
        let _guard = crate::pdfium_lock::lock();
        let lib = Library::init().expect("PDFium");
        for name in [
            "freight-bl-composite.pdf",
            "struct-xref-stream-plain.pdf",
            "struct-xref-stream-objstm.pdf",
            "struct-incremental-update.pdf",
            "struct-xref-bad-offsets.pdf",
        ] {
            let base = std::fs::read(corpus(name)).unwrap();
            let doc = Document::load_bytes(&lib, base.clone(), None).unwrap();
            let mut session = Session::from_document(&lib, doc);
            let unchanged = session.save_incremental().unwrap();
            assert_eq!(unchanged.appended, Some(0), "{name}：没改不追加");
            assert_eq!(unchanged.bytes.as_slice(), base.as_slice(), "{name}");

            let (id, _) = session
                .place_component(0, &barcode("INCREMENT1"), (20.0, 60.0))
                .unwrap();
            let first = session.save_incremental().unwrap();
            assert!(first.bytes.starts_with(&base), "{name}：原来的字节不动");
            let appended = first.appended.unwrap();
            assert!(
                (1..=12).contains(&appended),
                "{name}：追加了 {appended} 个对象"
            );
            let parsed = PdfDocument::load_shared(Arc::clone(&first.bytes)).unwrap();
            assert!(!parsed.rebuilt, "{name}：交叉引用接得上，不用重建");
            session.mark_saved(&first);

            session
                .update_component(id, &barcode("INCREMENT2"))
                .unwrap();
            let second = session.save_incremental().unwrap();
            assert!(
                second.bytes.starts_with(&first.bytes),
                "{name}：追加在上一次后面"
            );
            let reopened = Document::load_shared(&lib, Arc::clone(&second.bytes), None).unwrap();
            let mut again = Session::from_document(&lib, reopened);
            let components: Vec<_> = again
                .objects(0)
                .unwrap_or_else(|error| panic!("{name}：{error}"))
                .into_iter()
                .filter_map(|object| object.component)
                .collect();
            assert_eq!(components, vec![barcode("INCREMENT2")], "{name}");
            let options = pdfium_sys::RenderOptions::default();
            let before = session.page(0).unwrap().render(options).unwrap();
            let after = again.page(0).unwrap().render(options).unwrap();
            let diff = crate::compare::compare(&before, &after, &Default::default());
            assert_eq!(diff.diff_pixels, 0, "{name}：画面和内存里的一样");
        }
    }

    /// 删过页再存：页树按页序重写成一层，从中间节点继承的尺寸、旋转、资源写进页面自己的字典，画面不变；
    /// 增量保存只追加页树的根和留下的页，原来的字节不动；撤销删除再存，页又回来了。交叉引用是表的、对象在
    /// 对象流里的、页树有中间节点的都试一遍。
    #[test]
    fn deleted_pages_are_left_out_when_saving() {
        let _guard = crate::pdfium_lock::lock();
        let lib = Library::init().expect("PDFium");
        for name in [
            "struct-page-tree-inherited.pdf",
            "struct-page-rotate.pdf",
            "struct-xref-stream-objstm.pdf",
            "freight-bl-composite.pdf",
        ] {
            let base = std::fs::read(corpus(name)).unwrap();
            let doc = Document::load_bytes(&lib, base.clone(), None).unwrap();
            let mut session = Session::from_document(&lib, doc);
            let count = session.page_count();
            if count < 2 {
                session.add_blank_page(200.0, 100.0).unwrap();
            }
            let kept: Vec<usize> = session.pages()[1..].to_vec();
            let options = pdfium_sys::RenderOptions::default();
            let expected: Vec<_> = kept
                .iter()
                .map(|&page| session.page(page).unwrap().render(options).unwrap())
                .collect();
            session.delete_pages(&[session.pages()[0]]).unwrap();
            assert!(session.pages_reordered());

            let check = |bytes: &Arc<Vec<u8>>, what: &str| {
                let reopened = Document::load_shared(&lib, Arc::clone(bytes), None).unwrap();
                let mut again = Session::from_document(&lib, reopened);
                assert_eq!(again.page_count(), kept.len(), "{name} {what}：页数");
                for (i, want) in expected.iter().enumerate() {
                    let got = again.page(i).unwrap().render(options).unwrap();
                    let diff = crate::compare::compare(want, &got, &Default::default());
                    assert_eq!(diff.diff_pixels, 0, "{name} {what}：第 {} 页的画面", i + 1);
                }
                let parsed = PdfDocument::load_shared(Arc::clone(bytes)).unwrap();
                assert!(!parsed.rebuilt, "{name} {what}：交叉引用接得上");
            };
            let full = session.save_full().unwrap();
            check(&full.bytes, "完整重写");
            // 中间节点、删掉的页都没有引用了，完整重写时去掉
            let full_parsed = PdfDocument::load_shared(Arc::clone(&full.bytes)).unwrap();
            let nodes = walk_pages(&full_parsed);
            assert!(
                nodes
                    .iter()
                    .flatten()
                    .all(|page| page.path.len() == 1 && page.path[0].kid < kept.len()),
                "{name}：页树只有一层"
            );

            if count >= 2 {
                let incremental = session.save_incremental().unwrap();
                assert!(
                    incremental.bytes.starts_with(&base),
                    "{name}：原来的字节不动"
                );
                assert!(
                    incremental.appended.unwrap() <= kept.len() + 1,
                    "{name}：只追加页树的根和留下的页，追加了 {:?}",
                    incremental.appended
                );
                check(&incremental.bytes, "增量保存");
                session.mark_saved(&incremental);
                session.undo().unwrap();
                assert!(!session.pages_reordered());
                let restored = session.save_incremental().unwrap();
                let reopened = Document::load_shared(&lib, restored.bytes, None).unwrap();
                assert_eq!(
                    reopened.page_count(),
                    count,
                    "{name}：撤销删除再存，页又回来了"
                );
            }
        }
    }

    /// 用对象的字典体（依次是 1、2、3… 号对象，1 号是根对象）拼出一份 PDF。
    fn pdf_from(objects: &[&[u8]]) -> Vec<u8> {
        let mut pdf = b"%PDF-1.7\n".to_vec();
        let mut offsets = Vec::new();
        for (i, body) in objects.iter().enumerate() {
            offsets.push(pdf.len());
            pdf.extend_from_slice(format!("{} 0 obj\n", i + 1).as_bytes());
            pdf.extend_from_slice(body);
            pdf.extend_from_slice(b"\nendobj\n");
        }
        let xref = pdf.len();
        pdf.extend_from_slice(
            format!("xref\n0 {}\n0000000000 65535 f \n", objects.len() + 1).as_bytes(),
        );
        for offset in offsets {
            pdf.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes());
        }
        pdf.extend_from_slice(
            format!(
                "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n",
                objects.len() + 1
            )
            .as_bytes(),
        );
        pdf
    }

    /// 删掉的页留下的引用（方案 4.2）：删掉第 2 页再存，指向它的书签（下面还有书签的留着、去掉目标）、命名目标、
    /// 链接、表单控件（控件都在那一页上的域也去掉）、打开时的动作都去掉，别的不动；完整重写时那一页也不在文件里了。
    #[test]
    fn references_to_deleted_pages_are_pruned_when_saving() {
        let _guard = crate::pdfium_lock::lock();
        let lib = Library::init().expect("PDFium");
        let objects: [&[u8]; 19] = [
            b"<< /Type /Catalog /Pages 2 0 R /Outlines 6 0 R /Dests 18 0 R /Names << /Dests 19 0 R >> \
              /AcroForm << /Fields [14 0 R 15 0 R 16 0 R] /CO [15 0 R 14 0 R] >> /OpenAction [4 0 R /Fit] >>",
            b"<< /Type /Pages /Kids [3 0 R 4 0 R 5 0 R] /Count 3 >>",
            b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Annots [12 0 R 13 0 R 14 0 R] >>",
            b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 222 111] /Annots [15 0 R 17 0 R] >>",
            b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] >>",
            b"<< /Type /Outlines /First 7 0 R /Last 10 0 R /Count 5 >>",
            b"<< /Title (A) /Parent 6 0 R /Next 8 0 R /Dest [3 0 R /Fit] >>",
            b"<< /Title (B) /Parent 6 0 R /Prev 7 0 R /Next 9 0 R /Dest [4 0 R /Fit] \
              /First 11 0 R /Last 11 0 R /Count 1 >>",
            b"<< /Title (Named) /Parent 6 0 R /Prev 8 0 R /Next 10 0 R /Dest /bdest >>",
            b"<< /Title (GoTo) /Parent 6 0 R /Prev 9 0 R /A << /S /GoTo /D [4 0 R /XYZ 0 0 0] >> >>",
            b"<< /Title (C) /Parent 8 0 R /Dest [5 0 R /Fit] >>",
            b"<< /Type /Annot /Subtype /Link /Rect [0 0 10 10] /Dest [4 0 R /Fit] >>",
            b"<< /Type /Annot /Subtype /Link /Rect [10 0 20 10] /A << /S /GoTo /D (cdest) >> >>",
            b"<< /FT /Tx /T (a) /Type /Annot /Subtype /Widget /Rect [20 0 60 10] /P 3 0 R >>",
            b"<< /FT /Tx /T (b) /Type /Annot /Subtype /Widget /Rect [20 0 60 10] /P 4 0 R >>",
            b"<< /FT /Tx /T (g) /Kids [17 0 R] >>",
            b"<< /Parent 16 0 R /Type /Annot /Subtype /Widget /Rect [0 20 40 30] /P 4 0 R >>",
            b"<< /adest [3 0 R /Fit] /bdest [4 0 R /Fit] >>",
            b"<< /Names [(cdest) [5 0 R /Fit] (zdest) [4 0 R /Fit]] /Limits [(cdest) (zdest)] >>",
        ];
        let base = pdf_from(&objects);
        let doc = Document::load_bytes(&lib, base.clone(), None).unwrap();
        let mut session = Session::from_document(&lib, doc);
        session.delete_pages(&[1]).unwrap();

        let check = |bytes: &Arc<Vec<u8>>, what: &str| {
            let reopened = Document::load_shared(&lib, Arc::clone(bytes), None).unwrap();
            assert_eq!(reopened.page_count(), 2, "{what}");
            let doc = PdfDocument::load_shared(Arc::clone(bytes)).unwrap();
            let get = |value: Option<&PdfObject>| doc.resolve(value);
            let dict = |value: Option<&PdfObject>| get(value).and_then(|v| v.as_dict().cloned());
            let root = doc.root().unwrap();
            assert!(root.get(b"OpenAction").is_none(), "{what}：打开时的动作");

            // 书签：A、B 留着（B 下面还有 C，去掉了 B 自己的目标），Named、GoTo 去掉
            let outlines = dict(root.get(b"Outlines")).unwrap();
            let title = |item: &PdfDict| {
                item.get(b"Title")
                    .and_then(PdfObject::as_str)
                    .unwrap()
                    .to_vec()
            };
            let a = dict(outlines.get(b"First")).unwrap();
            let b = dict(a.get(b"Next")).unwrap();
            assert_eq!(
                (title(&a), title(&b)),
                (b"A".to_vec(), b"B".to_vec()),
                "{what}"
            );
            assert!(
                b.get(b"Next").is_none() && b.get(b"Dest").is_none(),
                "{what}：{b:?}"
            );
            assert_eq!(get(outlines.get(b"Last")), get(a.get(b"Next")), "{what}");
            assert_eq!(get(b.get(b"Prev")), get(outlines.get(b"First")), "{what}");
            assert_eq!(
                title(&dict(b.get(b"First")).unwrap()),
                b"C".to_vec(),
                "{what}"
            );
            assert_eq!(b.get(b"Count"), Some(&PdfObject::Int(1)), "{what}");
            assert_eq!(
                outlines.get(b"Count"),
                Some(&PdfObject::Int(3)),
                "{what}：A、B、C"
            );

            // 命名目标
            let dests = dict(root.get(b"Dests")).unwrap();
            assert!(
                dests.get(b"adest").is_some() && dests.get(b"bdest").is_none(),
                "{what}"
            );
            let tree = dict(dict(root.get(b"Names")).unwrap().get(b"Dests")).unwrap();
            let names = get(tree.get(b"Names")).unwrap();
            assert_eq!(names.as_array().unwrap().len(), 2, "{what}：只剩 cdest");
            assert_eq!(
                tree.get(b"Limits"),
                Some(&PdfObject::Array(vec![
                    PdfObject::Str(b"cdest".to_vec()),
                    PdfObject::Str(b"cdest".to_vec())
                ])),
                "{what}"
            );

            // 第 1 页：指向删掉的页的链接去掉，指向第 3 页的（经命名目标）和表单控件留着
            let pages = walk_pages(&doc);
            let first = &pages[0].as_ref().unwrap().dict;
            let annots = get(first.get(b"Annots")).unwrap();
            let subtypes: Vec<Vec<u8>> = annots
                .as_array()
                .unwrap()
                .iter()
                .map(|a| {
                    dict(Some(a))
                        .unwrap()
                        .get(b"Subtype")
                        .unwrap()
                        .as_name()
                        .unwrap()
                        .to_vec()
                })
                .collect();
            assert_eq!(subtypes, [b"Link".to_vec(), b"Widget".to_vec()], "{what}");

            // 表单：只剩第 1 页上的 a；计算顺序跟着改
            let form = dict(root.get(b"AcroForm")).unwrap();
            let fields = get(form.get(b"Fields")).unwrap();
            let fields = fields.as_array().unwrap();
            assert_eq!(fields.len(), 1, "{what}：{fields:?}");
            assert_eq!(
                dict(fields.first()).unwrap().get(b"T"),
                Some(&PdfObject::Str(b"a".to_vec())),
                "{what}"
            );
            assert_eq!(
                get(form.get(b"CO")),
                Some(PdfObject::Array(fields.to_vec())),
                "{what}"
            );
            doc
        };

        let full = session.save_full().unwrap();
        let parsed = check(&full.bytes, "完整重写");
        // 没有引用了，删掉的那一页（222×111）不在文件里
        let leftover = parsed.live_entries().into_iter().any(|(number, _, _)| {
            parsed
                .object(number)
                .and_then(|o| o.as_dict().cloned())
                .and_then(|d| d.get(b"MediaBox").cloned())
                .is_some_and(|m| {
                    m.as_array()
                        .and_then(|a| a.get(2))
                        .and_then(PdfObject::as_f64)
                        == Some(222.0)
                })
        });
        assert!(!leftover, "完整重写不留删掉的页");

        let incremental = session.save_incremental().unwrap();
        assert!(incremental.bytes.starts_with(&base));
        check(&incremental.bytes, "增量保存");

        // 撤销删除再存：书签、表单都回来了
        session.mark_saved(&incremental);
        session.undo().unwrap();
        let restored = session.save_incremental().unwrap();
        let doc = PdfDocument::load_shared(Arc::clone(&restored.bytes)).unwrap();
        let root = doc.root().unwrap();
        assert!(root.get(b"OpenAction").is_some());
        let form = doc.resolve(root.get(b"AcroForm")).unwrap();
        let fields = doc.resolve(form.as_dict().unwrap().get(b"Fields")).unwrap();
        assert_eq!(fields.as_array().unwrap().len(), 3, "撤销之后表单域都在");
    }

    /// 挪过页再存：页面按新的先后，画面不变；增量保存也一样。
    #[test]
    fn moved_pages_are_saved_in_their_new_order() {
        let _guard = crate::pdfium_lock::lock();
        let lib = Library::init().expect("PDFium");
        let base = std::fs::read(corpus("struct-page-rotate.pdf")).unwrap();
        let doc = Document::load_bytes(&lib, base.clone(), None).unwrap();
        let mut session = Session::from_document(&lib, doc);
        session.move_pages(&[2], 0).unwrap();
        let options = pdfium_sys::RenderOptions::default();
        let expected: Vec<_> = [2, 0, 1]
            .iter()
            .map(|&page| session.page(page).unwrap().render(options).unwrap())
            .collect();
        for (saved, what) in [
            (session.save_full().unwrap(), "完整重写"),
            (session.save_incremental().unwrap(), "增量保存"),
        ] {
            let reopened = Document::load_shared(&lib, Arc::clone(&saved.bytes), None).unwrap();
            let mut again = Session::from_document(&lib, reopened);
            assert_eq!(again.page_count(), 3);
            for (i, want) in expected.iter().enumerate() {
                let got = again.page(i).unwrap().render(options).unwrap();
                let diff = crate::compare::compare(want, &got, &Default::default());
                assert_eq!(diff.diff_pixels, 0, "{what}：第 {} 页", i + 1);
            }
        }
    }

    /// 从中间节点继承的属性写进页面字典时，引用照旧是引用；页面自己有的不动。
    #[test]
    fn inherited_attributes_move_into_the_pages() {
        let _guard = crate::pdfium_lock::lock();
        let lib = Library::init().expect("PDFium");
        let doc =
            Document::load_file(&lib, &corpus("struct-page-tree-inherited.pdf"), None).unwrap();
        let mut session = Session::from_document(&lib, doc);
        session.delete_pages(&[0]).unwrap();
        let saved = session.save_full().unwrap();
        let parsed = PdfDocument::load_shared(saved.bytes).unwrap();
        let pages = walk_pages(&parsed);
        let [Some(page)] = pages.as_slice() else {
            panic!("剩一页：{pages:?}");
        };
        assert_eq!(page.dict.get(b"Rotate"), Some(&PdfObject::Int(90)));
        assert!(page.dict.get(b"MediaBox").is_some());
        let resources = parsed.resolve(page.dict.get(b"Resources")).unwrap();
        let fonts = parsed
            .resolve(resources.as_dict().unwrap().get(b"Font"))
            .unwrap();
        assert!(matches!(
            fonts.as_dict().unwrap().get(b"F1"),
            Some(PdfObject::Ref(..))
        ));
    }

    #[test]
    fn a_new_document_cannot_be_saved_incrementally() {
        let _guard = crate::pdfium_lock::lock();
        let lib = Library::init().expect("PDFium");
        let session = session(&lib);
        assert!(matches!(
            session.save_incremental(),
            Err(SaveError::NotIncremental(_))
        ));
    }

    #[test]
    fn values_are_compared_not_their_spelling() {
        use magpdf_content::pdf::object::PdfStreamRef;
        let dict = |entries: Vec<(&[u8], PdfObject)>| {
            PdfObject::Dict(PdfDict::from_entries(
                entries.into_iter().map(|(k, v)| (k.to_vec(), v)),
            ))
        };
        let a = dict(vec![
            (b"W", PdfObject::Real(1.0)),
            (b"K", PdfObject::Ref(4, 0)),
        ]);
        let b = dict(vec![
            (b"K", PdfObject::Ref(4, 0)),
            (b"W", PdfObject::Int(1)),
        ]);
        assert!(same(&a, &b), "键的先后、1.0 和 1 不算改");
        let c = dict(vec![
            (b"K", PdfObject::Ref(4, 0)),
            (b"W", PdfObject::Int(2)),
        ]);
        assert!(!same(&a, &c));
        let stream = |length: PdfObject, data: &[u8], start: usize| {
            PdfObject::Stream(PdfStreamRef {
                dict: PdfDict::from_entries([(b"Length".to_vec(), length)]),
                data: data.to_vec(),
                span: (start, start + data.len()),
            })
        };
        assert!(
            same(
                &stream(PdfObject::Ref(9, 0), b"q Q", 10),
                &stream(PdfObject::Int(3), b"q Q", 500)
            ),
            "流的长度写法、位置不算改"
        );
        assert!(!same(
            &stream(PdfObject::Int(3), b"q Q", 10),
            &stream(PdfObject::Int(3), b"Q q", 10)
        ));
    }

    /// 在一整批文件上核对：不改动直接保存，每一页的画面和原件一样，页数一样。平时不跑：
    /// `MAGPDF_SAVE_CORPUS=<目录> [MAGPDF_SAVE_OUT=<目录>] cargo test -p magpdf-engine -- --ignored save_corpus --nocapture`。
    /// 给了 `MAGPDF_SAVE_OUT` 就把存出来的文件按原来的相对路径写进它下面的 `saved/`，PDFium 原样的输出写进
    /// `pdfium/`，交给结构校验（`tests/corpus/tools/struct_check.py`）比。
    #[test]
    #[ignore = "要指定样本目录"]
    fn save_corpus_keeps_every_page_identical() {
        let Some(root) = std::env::var_os("MAGPDF_SAVE_CORPUS").map(PathBuf::from) else {
            return;
        };
        let out = std::env::var_os("MAGPDF_SAVE_OUT").map(PathBuf::from);
        // 已知会让 PDFium 崩溃的文件（V14 报告），和保存无关
        const SKIP: &[&str] = &["bad_page_type.pdf"];
        let mut files = Vec::new();
        let mut stack = vec![root.clone()];
        while let Some(dir) = stack.pop() {
            for entry in std::fs::read_dir(&dir).unwrap().flatten() {
                let path = entry.path();
                if path.is_dir() {
                    stack.push(path);
                } else if path
                    .extension()
                    .is_some_and(|e| e.eq_ignore_ascii_case("pdf"))
                    && !SKIP
                        .iter()
                        .any(|s| path.file_name().is_some_and(|n| n == *s))
                {
                    files.push(path);
                }
            }
        }
        files.sort();
        let _guard = crate::pdfium_lock::lock();
        let lib = Library::init().expect("PDFium");
        let (mut opened, mut signed, mut compacted, mut fallback, mut pages) = (0, 0, 0, 0, 0);
        let mut encrypted = 0;
        let mut dropped = 0;
        let (mut incremental, mut not_incremental) = (0, Vec::new());
        // 没改就增量保存还追加了对象的。已知一个：空的内容流 PDFium 存盘时压缩成 8 个字节，解出来什么也没有，
        // PDFium 读的时候退回去用那 8 个字节，按它的读法内容确实变了
        let mut spurious = Vec::new();
        let mut problems = Vec::new();
        for path in &files {
            let name = path
                .strip_prefix(&root)
                .unwrap()
                .to_string_lossy()
                .into_owned();
            // 加了密的样本用 PDFium 自己的测试里用的口令试一下，看加密的文件存完还解不解得开
            let attempt = [None, Some("foo"), Some("bar"), Some("test"), Some("1234")]
                .into_iter()
                .find_map(|password| Some((Session::open(&lib, path, password).ok()?, password)));
            let Some((mut session, password)) = attempt else {
                continue;
            };
            opened += 1;
            if password.is_some() {
                encrypted += 1;
            }
            if let Ok(Saved {
                appended: Some(count @ 1..),
                ..
            }) = session.save_incremental()
            {
                spurious.push(format!("{name}：{count} 个"));
            }
            check_incremental(&lib, &mut session, path, password, &name, out.as_deref())
                .map_or_else(
                    |problem| problems.push(problem),
                    |outcome| match outcome {
                        Ok(()) => incremental += 1,
                        Err(reason) => not_incremental.push(format!("{name}：{reason}")),
                    },
                );
            let saved = match session.save_full() {
                Ok(saved) => saved,
                Err(SaveError::Signed) => {
                    signed += 1;
                    continue;
                }
                Err(error) => {
                    problems.push(format!("{name}：{error}"));
                    continue;
                }
            };
            if saved.compacted {
                compacted += 1;
                dropped += saved.dropped;
            } else {
                fallback += 1;
            }
            if let Some(out) = &out {
                let relative = path.strip_prefix(&root).unwrap();
                let target = out.join("saved").join(relative);
                std::fs::create_dir_all(target.parent().unwrap()).unwrap();
                std::fs::write(&target, saved.bytes.as_slice()).unwrap();
                // PDFium 原样的输出也留一份，看去掉无用对象这一步有没有把结构弄坏
                let raw = out.join("pdfium").join(relative);
                std::fs::create_dir_all(raw.parent().unwrap()).unwrap();
                let bytes = session
                    .document()
                    .save_to_vec(SaveFlags::NO_INCREMENTAL)
                    .unwrap();
                std::fs::write(&raw, bytes).unwrap();
            }
            let original = session.document();
            let Ok(reopened) = Document::load_shared(&lib, Arc::clone(&saved.bytes), password)
            else {
                problems.push(format!("{name}：存出来的打不开"));
                continue;
            };
            for index in 0..original.page_count().min(30) {
                let render = |doc: &Document<'_>| {
                    doc.load_page(index)
                        .and_then(|p| p.render(pdfium_sys::RenderOptions::default()))
                };
                let (Ok(a), Ok(b)) = (render(original), render(&reopened)) else {
                    continue;
                };
                pages += 1;
                let diff = crate::compare::compare(&a, &b, &Default::default());
                if diff.diff_pixels > 0 {
                    problems.push(format!(
                        "{name} 第 {} 页：{} 个像素不同",
                        index + 1,
                        diff.diff_pixels
                    ));
                }
            }
        }
        println!(
            "文件 {} 个，打开 {opened}（其中要口令的 {encrypted}），已签名不存 {signed}，\
             去掉无用对象 {compacted}（共 {dropped} 个对象），退回 PDFium 原样输出 {fallback}，比了 {pages} 页",
            files.len()
        );
        println!(
            "置入一个组件再增量保存：{incremental} 个；写不了增量 {} 个",
            not_incremental.len()
        );
        for reason in &not_incremental {
            println!("  {reason}");
        }
        println!("没改也追加了对象的 {} 个", spurious.len());
        for file in &spurious {
            println!("  {file}");
        }
        for problem in &problems {
            println!("  {problem}");
        }
        assert!(problems.is_empty(), "{} 处不对", problems.len());
    }

    /// 在第 1 页上置入一个组件再增量保存：原来的字节不动，重新打开每一页的画面和内存里的一样。之后撤销那个
    /// 组件，不影响接下来的完整重写检查。`Err` 是出了错，`Ok(Err)` 是写不了增量（说明原因）。
    /// 给了 `out` 就把结果写进它下面的 `incremental/`，交给结构校验。
    fn check_incremental(
        lib: &Library,
        session: &mut Session<'_>,
        path: &Path,
        password: Option<&str>,
        name: &str,
        out: Option<&Path>,
    ) -> Result<Result<(), String>, String> {
        let base = std::fs::read(path).map_err(|e| format!("{name}：{e}"))?;
        if session
            .place_component(0, &barcode("INCREMENTAL"), (20.0, 40.0))
            .is_err()
        {
            return Ok(Err("第 1 页放不了组件".to_owned()));
        }
        let result = session.save_incremental();
        let checked = (|| {
            let saved = match result {
                Ok(saved) => saved,
                Err(SaveError::NotIncremental(reason)) => return Ok(Err(reason)),
                Err(error) => return Err(format!("{name}：增量保存 {error}")),
            };
            if !saved.bytes.starts_with(&base) {
                return Err(format!("{name}：增量保存改了原来的字节"));
            }
            if let Some(out) = out {
                let target = out.join("incremental").join(name);
                std::fs::create_dir_all(target.parent().unwrap()).unwrap();
                std::fs::write(&target, saved.bytes.as_slice()).unwrap();
            }
            let reopened = Document::load_shared(lib, Arc::clone(&saved.bytes), password)
                .map_err(|_| format!("{name}：增量保存的打不开"))?;
            for index in 0..session.document().page_count().min(30) {
                let render = |doc: &Document<'_>| {
                    doc.load_page(index)
                        .and_then(|p| p.render(pdfium_sys::RenderOptions::default()))
                };
                let in_memory = session
                    .page(index)
                    .and_then(|p| Ok(p.render(pdfium_sys::RenderOptions::default())?));
                let (Ok(a), Ok(b)) = (in_memory, render(&reopened)) else {
                    continue;
                };
                let diff = crate::compare::compare(&a, &b, &Default::default());
                if diff.diff_pixels > 0 {
                    return Err(format!(
                        "{name} 增量保存第 {} 页：{} 个像素不同",
                        index + 1,
                        diff.diff_pixels
                    ));
                }
            }
            Ok(Ok(()))
        })();
        session.undo().map_err(|e| format!("{name}：撤销 {e}"))?;
        checked
    }

    #[test]
    fn writing_replaces_the_file_and_leaves_no_temp_file_behind() {
        let dir = std::env::temp_dir().join(format!("magpdf-save-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("提单.pdf");
        std::fs::write(&path, b"old").unwrap();
        write_replacing(&path, b"new contents").unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"new contents");
        let names: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect();
        assert_eq!(names, vec![std::ffi::OsString::from("提单.pdf")]);

        // 目录不存在：报错，什么也不留下
        let missing = dir.join("没有这个目录").join("a.pdf");
        assert!(write_replacing(&missing, b"x").is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
