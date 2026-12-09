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

use std::collections::{BTreeMap, BTreeSet};
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use magpdf_content::PdfDocument;
use magpdf_content::pdf::object::{PdfDict, PdfObject};
use magpdf_content::pdf::writer::IncrementalWriter;
use magpdf_content::rewrite::{reachable_objects, save_reachable};
use pdfium_sys::{Document, Library, SaveFlags};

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
    #[error(transparent)]
    Pdfium(#[from] pdfium_sys::Error),
    /// 写出来的字节 PDFium 打不开，或者页数不对。
    #[error("写出来的文件重新打开不对")]
    SelfCheck,
    /// 这份文档写不了增量保存，说明是给开发看的。
    #[error("不能增量保存：{0}")]
    NotIncremental(String),
    #[error(transparent)]
    Io(#[from] std::io::Error),
}

/// 把文档完整重写成一份新文件的字节（见本模块开头）。
pub fn full_save(
    lib: &Library,
    doc: &Document<'_>,
    password: Option<&str>,
) -> Result<Saved, SaveError> {
    if doc.signature_count() > 0 {
        return Err(SaveError::Signed);
    }
    let pages = doc.page_count();
    let written = Arc::new(doc.save_to_vec(SaveFlags::NO_INCREMENTAL)?);
    let opens = |bytes: &Arc<Vec<u8>>| {
        Document::load_shared(lib, Arc::clone(bytes), password)
            .is_ok_and(|d| d.page_count() == pages)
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
    Err(SaveError::SelfCheck)
}

/// 增量保存（见本模块开头）：`base` 是磁盘上那份文件现在的字节（打开时读进来的，或者上次存盘写出去的），
/// `numbering` 是上次增量保存留下的（没有就用默认值）。返回 `base` 加上追加的一节；什么都没改时原样返回
/// `base`。写出来的字节要能用 PDFium 打开、页数对得上。
pub fn incremental_save(
    lib: &Library,
    doc: &Document<'_>,
    base: &Arc<Vec<u8>>,
    numbering: &Numbering,
    password: Option<&str>,
) -> Result<Saved, SaveError> {
    let pages = doc.page_count();
    let written = Arc::new(doc.save_to_vec(SaveFlags::NO_INCREMENTAL)?);
    let (bytes, appended, numbering) = append_changes(base, &written, numbering)?;
    let opens = Document::load_shared(lib, Arc::clone(&bytes), password)
        .is_ok_and(|reopened| reopened.page_count() == pages);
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

/// 把 `written`（PDFium 完整存出的一份）里从 trailer 引用得到的对象和 `base` 里对应的对象（按 `numbering`
/// 换号）逐个比，改了的、新加的追加到 `base` 后面。返回写出的字节、追加的对象个数和这次之后的对象号记录。
///
/// 写好之后用读写层再读一遍：交叉引用不用重建就接得上（原文件本来接得上的话），PDFium 引用得到的对象
/// 都找得到，追加的对象读出来就是写进去的值。不对就是 [`SaveError::SelfCheck`]。
pub fn append_changes(
    base: &Arc<Vec<u8>>,
    written: &Arc<Vec<u8>>,
    numbering: &Numbering,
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
    for number in reachable {
        let Some(mut object) = new.object(number) else {
            continue;
        };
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
