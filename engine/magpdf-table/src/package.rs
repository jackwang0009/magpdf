//! xlsx 是一个 zip。交给 calamine 之前先看一遍：认出别的格式（Word、xlsb、ods……），挡掉太大的部件和它会把
//! 内存放大很多倍的地方：
//!
//! - 每种单元格格式（`xf`）它都复制一份字体名和数字格式串；
//! - 每个工作表它都记一份部件路径（`xl/` 加上关系里写的目标）；
//! - 共享字符串全部读进内存，一个字都没有的 `<si/>` 也占一项；
//! - 一个格子、一条共享字符串的字它整个攒起来再复制，一格几百 MB 时要占 1.5 GB。
//!
//! 部件的大小看 zip 目录里写的（读的时候超过了 zip 库会报错，写小了骗不过去）。
//! 找工作簿和工作表部件的办法照 calamine 的做，读 XML 的设置也一样。

use std::collections::HashMap;
use std::io::{self, BufRead, BufReader, Cursor, Read};

use quick_xml::Reader;
use quick_xml::escape::unescape;
use quick_xml::events::{BytesStart, Event};
use zip::ZipArchive;

use crate::grid::MERGES_MAX;
use crate::{TableError, damaged};

const MIB: u64 = 1 << 20;
/// zip 里最多多少个文件。
const ENTRIES_MAX: usize = 16_384;
/// 全部解开最多这么大。
const TOTAL_MAX: u64 = 2048 * MIB;
/// 共享字符串加上要读的那个工作表，解开后最多这么大。
pub(crate) const SHEET_MAX: u64 = 512 * MIB;
const PACKAGE_RELS_MAX: u64 = MIB;
const WORKBOOK_RELS_MAX: u64 = 4 * MIB;
const WORKBOOK_MAX: u64 = 16 * MIB;
const STYLES_MAX: u64 = 32 * MIB;
const THEME_MAX: u64 = 16 * MIB;
/// 超过这么大的部件先看一遍里面有没有大得离谱的格子。小部件就算全是一格，也不过占一两百 MB。
const SCAN_MIN: u64 = 32 * MIB;
/// 一个格子（`c`）或一条共享字符串（`si`）里的字、一个 XML 事件，最多这么多字节（Excel 一格最多 32767 个字）。
const ELEMENT_MAX: usize = 4 << 20;
const SHEETS_MAX: usize = 1000;
/// 各工作表部件路径加起来最长多少字节。
const PATHS_MAX: usize = 16 << 20;
const SHARED_STRINGS_MAX: usize = 5_000_000;
/// calamine 为所有单元格格式复制出来的字加起来大约最多这么多字节。
const STYLE_COPIES_MAX: usize = 256 << 20;

/// 看过一遍的 xlsx。
pub(crate) struct Package<'a> {
    zip: Zip<'a>,
    /// 工作表名 → 部件（归一化的名字），按工作簿里的先后。
    sheets: Vec<(String, Vec<u8>)>,
    shared_strings: u64,
}

impl Package<'_> {
    fn sheet_entry(&self, name: &str) -> Option<(usize, u64)> {
        self.sheets
            .iter()
            .find(|(sheet, _)| sheet == name)
            .and_then(|(_, part)| self.zip.entries.get(part))
            .copied()
    }

    /// 这个工作表部件解开后多大。
    pub fn sheet_size(&self, name: &str) -> u64 {
        self.sheet_entry(name).map_or(0, |(_, size)| size)
    }

    /// 这个工作表部件加上共享字符串有没有超过上限。
    pub fn check_size(&self, name: &str) -> Result<(), TableError> {
        if self.sheet_size(name).saturating_add(self.shared_strings) > SHEET_MAX {
            return Err(TableError::TooLarge);
        }
        Ok(())
    }

    /// 读这个工作表之前看一眼：部件多大、大部件里有没有大得离谱的格子。
    pub fn check_sheet(&mut self, name: &str) -> Result<(), TableError> {
        self.check_size(name)?;
        match self.sheet_entry(name) {
            Some((index, size)) if size > SCAN_MIN => self.zip.check_elements(index),
            _ => Ok(()),
        }
    }
}

/// 部件名不分大小写、两种斜杠都行（和 calamine 一样）。
fn normalize(path: &[u8]) -> Vec<u8> {
    path.iter()
        .map(|&byte| match byte {
            b'\\' => b'/',
            _ => byte.to_ascii_lowercase(),
        })
        .collect()
}

struct Zip<'a> {
    archive: ZipArchive<Cursor<&'a [u8]>>,
    /// 归一化的名字 → (序号, 解开后的大小)。重名时后面的算（和 calamine 一样）。
    entries: HashMap<Vec<u8>, (usize, u64)>,
}

impl Zip<'_> {
    /// 整个读进来；没有这个部件是 `None`，超过上限是 `TooLarge`。
    fn part(&mut self, name: &str, max: u64) -> Result<Option<Vec<u8>>, TableError> {
        let Some(&(index, size)) = self.entries.get(&normalize(name.as_bytes())) else {
            return Ok(None);
        };
        if size > max {
            return Err(TableError::TooLarge);
        }
        let mut data = Vec::with_capacity(size.min(MIB) as usize);
        self.archive
            .by_index(index)
            .and_then(|mut file| Ok(file.read_to_end(&mut data)?))
            .map_err(|_| broken())?;
        Ok(Some(data))
    }

    fn entry(&self, name: &str) -> Option<(usize, u64)> {
        self.entries.get(&normalize(name.as_bytes())).copied()
    }

    /// 从头到尾看一遍：每个格子（`c`）、每条共享字符串（`si`）里的字加起来、每个事件都不超过上限，
    /// 共享字符串和合并区不超过个数上限（calamine 把它们整个读进内存）。XML 坏了的地方以后 calamine 会报。
    fn check_elements(&mut self, index: usize) -> Result<(), TableError> {
        let file = self.archive.by_index(index).map_err(|_| broken())?;
        let mut reader = reader(Limited {
            inner: BufReader::new(file),
            used: 0,
        });
        let mut buf = Vec::new();
        let (mut inside, mut text, mut strings, mut merges) = (false, 0usize, 0usize, 0usize);
        loop {
            buf.clear();
            match reader.read_event_into(&mut buf) {
                Ok(Event::Start(element)) => {
                    let name = element.local_name();
                    if name.as_ref() == "si" {
                        strings += 1;
                        if strings > SHARED_STRINGS_MAX {
                            return Err(TableError::TooLarge);
                        }
                    }
                    if name.as_ref() == "mergeCell" {
                        merges += 1;
                        if merges > MERGES_MAX {
                            return Err(damaged("合并的格子太多"));
                        }
                    }
                    if matches!(name.as_ref(), "c" | "si") {
                        (inside, text) = (true, 0);
                    }
                }
                Ok(Event::End(element)) if matches!(element.local_name().as_ref(), "c" | "si") => {
                    inside = false;
                }
                Ok(Event::Text(piece)) if inside => text += piece.len(),
                Ok(Event::CData(piece)) if inside => text += piece.len(),
                Ok(Event::GeneralRef(piece)) if inside => text += piece.len() + 2,
                Ok(Event::Eof) => return Ok(()),
                Err(_) if reader.get_ref().used > ELEMENT_MAX => {
                    return Err(TableError::TooLarge);
                }
                Err(_) => return Ok(()),
                Ok(_) => {}
            }
            if text > ELEMENT_MAX {
                return Err(TableError::TooLarge);
            }
            reader.get_mut().used = 0;
        }
    }

    /// 名字（归一化后）以 `suffix` 结尾的部件。
    fn ending_with(&self, suffix: &str) -> Vec<(usize, u64)> {
        self.entries
            .iter()
            .filter(|(name, _)| name.ends_with(suffix.as_bytes()))
            .map(|(_, &entry)| entry)
            .collect()
    }
}

/// 数着读了多少字节，超过 [`ELEMENT_MAX`] 就不给读了（每个事件之后清零）：quick-xml 要把一个事件整个
/// 读进内存。
struct Limited<R> {
    inner: R,
    used: usize,
}

impl<R: BufRead> Read for Limited<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let available = self.fill_buf()?;
        let amount = available.len().min(buf.len());
        buf[..amount].copy_from_slice(&available[..amount]);
        self.consume(amount);
        Ok(amount)
    }
}

impl<R: BufRead> BufRead for Limited<R> {
    fn fill_buf(&mut self) -> io::Result<&[u8]> {
        if self.used > ELEMENT_MAX {
            return Err(io::Error::other("一个 XML 事件太长"));
        }
        self.inner.fill_buf()
    }

    fn consume(&mut self, amount: usize) {
        self.used = self.used.saturating_add(amount);
        self.inner.consume(amount);
    }
}

fn broken() -> TableError {
    damaged("压缩包里的内容读不出来")
}

fn not_excel() -> TableError {
    TableError::Unsupported("不是 Excel 表格".to_string())
}

pub(crate) fn inspect(bytes: &[u8]) -> Result<Package<'_>, TableError> {
    let mut archive = ZipArchive::new(Cursor::new(bytes)).map_err(|_| broken())?;
    if archive.len() > ENTRIES_MAX {
        return Err(TableError::TooLarge);
    }
    let mut entries = HashMap::with_capacity(archive.len());
    let mut total = 0u64;
    for index in 0..archive.len() {
        let file = archive.by_index_raw(index).map_err(|_| broken())?;
        total = total.saturating_add(file.size());
        entries.insert(normalize(file.name_raw()), (index, file.size()));
    }
    if total > TOTAL_MAX {
        return Err(TableError::TooLarge);
    }
    let mut zip = Zip { archive, entries };
    recognize(&mut zip)?;

    let (folder, workbook) = office_document(&mut zip)?;
    let targets = relationships(&mut zip, &format!("{folder}_rels/{workbook}.rels"))?;
    let sheets = sheet_parts(&mut zip, &folder, &workbook, &targets)?;

    check_styles(&mut zip)?;
    if zip
        .entry(&format!("{folder}theme/theme1.xml"))
        .is_some_and(|(_, size)| size > THEME_MAX)
    {
        return Err(TableError::TooLarge);
    }
    let mut shared_strings = 0;
    if let Some((index, size)) = zip.entry(&format!("{folder}sharedStrings.xml")) {
        if size > SHEET_MAX {
            return Err(TableError::TooLarge);
        }
        if size > SCAN_MIN {
            zip.check_elements(index)?;
        }
        shared_strings = size;
    }
    Ok(Package {
        zip,
        sheets,
        shared_strings,
    })
}

/// 认出不是 Excel 工作簿的 zip，说是什么。
fn recognize(zip: &mut Zip<'_>) -> Result<(), TableError> {
    let has = |name: &str| zip.entries.contains_key(name.as_bytes());
    let kind = if has("xl/workbook.bin") {
        Some("xlsb 格式")
    } else if has("word/document.xml") {
        Some("这是 Word 文档")
    } else if has("ppt/presentation.xml") {
        Some("这是 PowerPoint 演示文稿")
    } else if zip.entries.keys().any(|name| name.ends_with(b".iwa")) {
        Some("Numbers 表格")
    } else {
        None
    };
    let kind = match kind {
        Some(kind) => Some(kind),
        None => match zip.part("mimetype", MIB)? {
            Some(mime) if mime.starts_with(b"application/vnd.oasis.opendocument.spreadsheet") => {
                Some("ODS 格式")
            }
            Some(mime) if mime.starts_with(b"application/vnd.oasis.opendocument") => {
                Some("这是 OpenDocument 文档")
            }
            _ => None,
        },
    };
    match kind {
        Some(kind) => Err(TableError::Unsupported(kind.to_string())),
        None => Ok(()),
    }
}

/// 和 calamine 读 XML 的设置一样。
fn reader<R: BufRead>(source: R) -> Reader<R> {
    let mut reader = Reader::from_reader(source);
    let config = reader.config_mut();
    config.check_end_names = false;
    config.trim_text(false);
    config.check_comments = false;
    config.expand_empty_elements = true;
    reader
}

/// 一个接一个地看开始标签；XML 坏在哪里就停在哪里。
fn for_each_element<R: BufRead>(
    source: R,
    mut visit: impl FnMut(&BytesStart<'_>) -> Result<(), TableError>,
) -> Result<(), TableError> {
    let mut reader = reader(source);
    let mut buf = Vec::new();
    loop {
        buf.clear();
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(element)) => visit(&element)?,
            Ok(Event::Eof) | Err(_) => return Ok(()),
            Ok(_) => {}
        }
    }
}

/// 属性的原文（没有解开转义）。
fn attribute(element: &BytesStart<'_>, key: impl Fn(&str) -> bool) -> Option<String> {
    element
        .attributes()
        .with_checks(false)
        .map_while(Result::ok)
        .filter(|attribute| key(attribute.key.as_ref()))
        .last()
        .map(|attribute| attribute.value.into_owned())
}

fn unescaped(value: &str) -> Result<String, TableError> {
    unescape(value)
        .map(std::borrow::Cow::into_owned)
        .map_err(|_| broken())
}

/// `_rels/.rels` 里写着工作簿在哪儿：返回（所在的目录，文件名）。
fn office_document(zip: &mut Zip<'_>) -> Result<(String, String), TableError> {
    let data = zip
        .part("_rels/.rels", PACKAGE_RELS_MAX)?
        .ok_or_else(not_excel)?;
    let mut target = None;
    for_each_element(&data[..], |element| {
        if element.local_name().as_ref() == "Relationship"
            && attribute(element, |key| key == "Type")
                .is_some_and(|kind| kind.ends_with("/relationships/officeDocument"))
            && let Some(value) = attribute(element, |key| key == "Target")
        {
            target = Some(unescaped(&value)?);
        }
        Ok(())
    })?;
    let target = target.ok_or_else(not_excel)?;
    let (folder, name) = match target.rfind('/') {
        Some(at) => target.split_at(at + 1),
        None => ("", target.as_str()),
    };
    let folder = folder.strip_prefix('/').unwrap_or(folder).to_string();
    let name = if name.is_empty() {
        "workbook.xml"
    } else {
        name
    };
    Ok((folder, name.to_string()))
}

/// 工作簿的关系：编号 → 目标（原文）。
fn relationships(zip: &mut Zip<'_>, path: &str) -> Result<HashMap<String, String>, TableError> {
    let data = zip
        .part(path, WORKBOOK_RELS_MAX)?
        .ok_or_else(|| damaged("缺少工作簿的目录"))?;
    let mut targets = HashMap::new();
    for_each_element(&data[..], |element| {
        if element.local_name().as_ref() == "Relationship"
            && let Some(id) = attribute(element, |key| key == "Id")
        {
            let target = attribute(element, |key| key == "Target").unwrap_or_default();
            targets.insert(id, target);
        }
        Ok(())
    })?;
    Ok(targets)
}

/// 各工作表在哪个部件里。
fn sheet_parts(
    zip: &mut Zip<'_>,
    folder: &str,
    workbook: &str,
    targets: &HashMap<String, String>,
) -> Result<Vec<(String, Vec<u8>)>, TableError> {
    let data = zip
        .part(&format!("{folder}{workbook}"), WORKBOOK_MAX)?
        .ok_or_else(not_excel)?;
    let mut root = None;
    let mut sheets = Vec::new();
    let mut paths = 0usize;
    for_each_element(&data[..], |element| {
        let name = element.local_name();
        root.get_or_insert_with(|| name.as_ref().to_string());
        if name.as_ref() != "sheet" {
            return Ok(());
        }
        let id = attribute(element, |key| key == "id" || key.ends_with(":id"));
        let Some(target) = targets.get(id.as_deref().unwrap_or("")) else {
            return Ok(());
        };
        let length = target.len() + folder.len();
        paths = paths.saturating_add(length);
        if sheets.len() >= SHEETS_MAX {
            return Err(damaged(&format!("工作表太多（超过 {SHEETS_MAX} 个）")));
        }
        if paths > PATHS_MAX {
            return Err(TableError::TooLarge);
        }
        let part = match target.strip_prefix('/') {
            Some(absolute) => normalize(absolute.as_bytes()),
            None => normalize(format!("{folder}{target}").as_bytes()),
        };
        let name = unescaped(&attribute(element, |key| key == "name").unwrap_or_default())?;
        sheets.push((name, part));
        Ok(())
    })?;
    if root.as_deref() != Some("workbook") {
        return Err(not_excel());
    }
    Ok(sheets)
}

/// 单元格格式的个数乘上它们可能复制的字（字体名、数字格式串）。
fn check_styles(zip: &mut Zip<'_>) -> Result<(), TableError> {
    for (index, size) in zip.ending_with("styles.xml") {
        if size > STYLES_MAX {
            return Err(TableError::TooLarge);
        }
        let file = zip.archive.by_index(index).map_err(|_| broken())?;
        let (mut formats, mut longest) = (0usize, 0usize);
        for_each_element(BufReader::new(file), |element| {
            if element.local_name().as_ref() == "xf" {
                formats += 1;
            }
            for attribute in element
                .attributes()
                .with_checks(false)
                .map_while(Result::ok)
            {
                if matches!(attribute.key.as_ref(), "val" | "formatCode") {
                    longest = longest.max(attribute.value.len());
                }
            }
            Ok(())
        })?;
        if formats.saturating_mul(longest * 2 + 512) > STYLE_COPIES_MAX {
            return Err(TableError::TooLarge);
        }
    }
    Ok(())
}
