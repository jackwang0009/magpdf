//! xls 的工作簿流（BIFF）。交给 calamine 之前先过一遍，重新写一份只有要用的记录的流：
//!
//! - 只留要读的那个工作表的格子（calamine 打开时把每个工作表都铺成整张表）；
//! - 格子的行号、列号压紧：它按最左上到最右下铺开，只有 A1 和 IV65536 两格的小文件要铺 1600 多万格；
//! - 公式换成它存着的结果（它会逐格解公式文字、展开名称，用不着）；
//! - 合并区自己记下来（原来的行号列号），不给它；
//! - 共享字符串按引用次数加起来有上限（它给每个引用复制一份）；
//! - 只有 SST 后面的 CONTINUE 记录留着，个数有上限（它一个一个从头上删，很多时是平方级的）。
//!
//! 有 FilePass 记录的就是加了密的（包括 calamine 没认出来的 XOR 混淆）。

use std::collections::HashSet;

use encoding_rs::{GB18030, UTF_16LE};

use crate::grid::ROWS_KEPT;
use crate::merges::Rect;
use crate::{TableError, damaged, value};

const BOF: u16 = 0x0809;
const EOF: u16 = 0x000A;
const FILE_PASS: u16 = 0x002F;
const CODE_PAGE: u16 = 0x0042;
const DATE_MODE: u16 = 0x0022;
const FORMAT: u16 = 0x041E;
const XF: u16 = 0x00E0;
const BOUND_SHEET: u16 = 0x0085;
const SST: u16 = 0x00FC;
const CONTINUE: u16 = 0x003C;
const NUMBER: u16 = 0x0203;
const LABEL: u16 = 0x0204;
const RSTRING: u16 = 0x00D6;
const BOOL_ERR: u16 = 0x0205;
const STRING: u16 = 0x0207;
const RK: u16 = 0x027E;
const LABEL_SST: u16 = 0x00FD;
const MUL_RK: u16 = 0x00BD;
const MERGE_CELLS: u16 = 0x00E5;
const FORMULA: u16 = 0x0006;

const SHEETS_MAX: usize = 1000;
/// 32 MB 的文件里，共享字符串表最多也就几千个续记录。
const CONTINUES_MAX: usize = 16_384;
/// 共享字符串最多这么多个（没有字的也要占内存）。
const STRINGS_MAX: usize = 5_000_000;
/// 引用共享字符串复制出来的字最多这么多个。
const COPIES_MAX: u64 = 128 << 20;
/// 压紧以后铺开的格子最多这么多。
pub(crate) const CELLS_MAX: usize = 6_000_000;
const MERGES_MAX: usize = 200_001;

fn broken() -> TableError {
    damaged("工作簿里面的记录不对，可能不完整")
}

fn u16_at(data: &[u8], at: usize) -> Option<u16> {
    let bytes = data.get(at..at + 2)?;
    Some(u16::from_le_bytes([bytes[0], bytes[1]]))
}

/// 一条条记录：（类型，内容）。
struct Records<'a>(&'a [u8]);

impl<'a> Iterator for Records<'a> {
    type Item = Result<(u16, &'a [u8]), TableError>;

    fn next(&mut self) -> Option<Self::Item> {
        if self.0.is_empty() {
            return None;
        }
        let record = u16_at(self.0, 0)
            .zip(u16_at(self.0, 2))
            .and_then(|(kind, len)| {
                let end = 4 + usize::from(len);
                Some((kind, self.0.get(4..end)?, self.0.get(end..)?))
            });
        match record {
            Some((kind, data, rest)) => {
                self.0 = rest;
                Some(Ok((kind, data)))
            }
            None => {
                self.0 = &[];
                Some(Err(broken()))
            }
        }
    }
}

fn push_record(out: &mut Vec<u8>, kind: u16, data: &[u8]) -> Result<(), TableError> {
    let len = u16::try_from(data.len()).map_err(|_| broken())?;
    out.extend_from_slice(&kind.to_le_bytes());
    out.extend_from_slice(&len.to_le_bytes());
    out.extend_from_slice(data);
    Ok(())
}

/// 扫过一遍的工作簿流。
#[derive(Debug)]
pub(crate) struct Workbook<'a> {
    stream: &'a [u8],
    /// 全局部分要留的记录（不含 SST），照原来的先后。
    globals: Vec<u8>,
    /// SST 和它的续记录。
    strings: Vec<u8>,
    /// 每个共享字符串的字数。
    lengths: Vec<u32>,
    bof: &'a [u8],
    /// 每个工作表：（lbPlyPos 在 `globals` 里的位置，它的子流在原来流里的位置）。
    sheets: Vec<(usize, usize)>,
}

/// 一个工作表里的格子。
#[derive(Debug)]
pub(crate) struct Cells {
    /// 格子记录，行号、列号换成了压紧以后的。
    records: Vec<u8>,
    /// 压紧以后第几行 → 原来的行号（从 0 数）。
    pub rows: Vec<u16>,
    pub cols: Vec<u16>,
    pub merges: Vec<Rect>,
    /// 为找这些格子看了多少字节。
    pub scanned: usize,
}

impl Cells {
    /// 一个格子记录都没有。
    pub fn is_empty(&self) -> bool {
        self.records.is_empty()
    }
}

impl<'a> Workbook<'a> {
    pub fn scan(stream: &'a [u8]) -> Result<Self, TableError> {
        let mut records = Records(stream);
        let (kind, bof) = records.next().ok_or_else(broken)??;
        if kind != BOF {
            return Err(broken());
        }
        let version = u16_at(bof, 0).ok_or_else(broken)?;
        let biff8 = !matches!(version, 0x0002 | 0x0007 | 0x0200 | 0x0300 | 0x0400 | 0x0500)
            && !(version == 0 && u16_at(bof, 2) == Some(0x1000));
        let mut workbook = Self {
            stream,
            globals: Vec::new(),
            strings: Vec::new(),
            lengths: Vec::new(),
            bof,
            sheets: Vec::new(),
        };
        push_record(&mut workbook.globals, BOF, bof)?;

        let mut codepage = 1200;
        // SST 记录和紧跟着的续记录
        let mut chunks: Vec<&[u8]> = Vec::new();
        let mut in_strings = false;
        loop {
            let (kind, data) = records.next().ok_or_else(broken)??;
            if in_strings && kind == CONTINUE {
                if chunks.len() > CONTINUES_MAX {
                    return Err(TableError::TooLarge);
                }
                chunks.push(data);
                push_record(&mut workbook.strings, kind, data)?;
                continue;
            }
            in_strings = false;
            match kind {
                EOF => break,
                FILE_PASS => return Err(TableError::Password),
                CODE_PAGE => {
                    codepage = u16_at(data, 0).ok_or_else(broken)?;
                    push_record(&mut workbook.globals, kind, data)?;
                }
                DATE_MODE | XF | BOF => push_record(&mut workbook.globals, kind, data)?,
                FORMAT => {
                    let data = plain_format(data, biff8, codepage);
                    push_record(&mut workbook.globals, kind, &data)?;
                }
                BOUND_SHEET => {
                    if workbook.sheets.len() >= SHEETS_MAX {
                        return Err(damaged(&format!("工作表太多（超过 {SHEETS_MAX} 个）")));
                    }
                    let offset = data.get(..4).ok_or_else(broken)?;
                    let offset = u32::from_le_bytes([offset[0], offset[1], offset[2], offset[3]]);
                    let at = workbook.globals.len() + 4;
                    workbook.sheets.push((at, offset as usize));
                    push_record(&mut workbook.globals, kind, data)?;
                }
                // 只认第一个（一个工作簿只有一个）
                SST if chunks.is_empty() => {
                    chunks.push(data.get(8..).ok_or_else(broken)?);
                    push_record(&mut workbook.strings, kind, data)?;
                    in_strings = true;
                }
                _ => {}
            }
        }
        workbook.lengths = string_lengths(&chunks);
        if workbook.lengths.len() > STRINGS_MAX {
            return Err(TableError::TooLarge);
        }
        Ok(workbook)
    }

    pub fn sheet_count(&self) -> usize {
        self.sheets.len()
    }

    /// 第 `index` 个工作表的格子。`header_row`（从 1 数）是指定的表头行。
    pub fn cells(&self, index: usize, header_row: Option<u32>) -> Result<Cells, TableError> {
        let &(_, offset) = self.sheets.get(index).ok_or_else(broken)?;
        let mut found = Found::default();
        let mut merges = Vec::new();
        // 嵌在里面的子流（图表）整个跳过
        let mut depth = 0usize;
        let mut started = false;
        // 结果是字的公式：字在后面的 STRING 记录里
        let mut awaiting: Option<[u8; 6]> = None;
        let mut copies = 0u64;
        let mut records = Records(self.stream.get(offset..).ok_or_else(broken)?);
        loop {
            // 没有 EOF 就完了的是被截过的
            let (kind, data) = records.next().ok_or_else(broken)??;
            if depth > 0 {
                match kind {
                    BOF => depth += 1,
                    EOF => depth -= 1,
                    _ => {}
                }
                continue;
            }
            match kind {
                BOF => {
                    if started {
                        depth += 1;
                    }
                    started = true;
                }
                EOF => break,
                NUMBER | LABEL | RSTRING | BOOL_ERR | RK => found.push(kind, data, 1)?,
                LABEL_SST => {
                    let id = data.get(6..10).ok_or_else(broken)?;
                    let id = u32::from_le_bytes([id[0], id[1], id[2], id[3]]) as usize;
                    copies += u64::from(self.lengths.get(id).copied().unwrap_or(0));
                    if copies > COPIES_MAX {
                        return Err(TableError::TooLarge);
                    }
                    found.push(kind, data, 1)?;
                }
                MUL_RK => {
                    let first = u16_at(data, 2).ok_or_else(broken)?;
                    let last = data
                        .len()
                        .checked_sub(2)
                        .and_then(|at| u16_at(data, at))
                        .ok_or_else(broken)?;
                    let count = usize::from(last.checked_sub(first).ok_or_else(broken)?) + 1;
                    if data.len() != 6 + 6 * count {
                        return Err(broken());
                    }
                    found.push(kind, data, count)?;
                }
                FORMULA => {
                    if data.len() < 20 {
                        return Err(broken());
                    }
                    awaiting = None;
                    let mut head = [0; 6];
                    head.copy_from_slice(&data[..6]);
                    let result = &data[6..14];
                    if result[6..] != [0xFF, 0xFF] {
                        let mut number = head.to_vec();
                        number.extend_from_slice(result);
                        found.push(NUMBER, &number, 1)?;
                        continue;
                    }
                    match result[0] {
                        0 => awaiting = Some(head),
                        // 1 是真假，2 是错误；3 是空字串，不用写
                        kind @ (1 | 2) => {
                            let mut bool_err = head.to_vec();
                            bool_err.extend_from_slice(&[result[2], u8::from(kind == 2)]);
                            found.push(BOOL_ERR, &bool_err, 1)?;
                        }
                        _ => {}
                    }
                }
                STRING => {
                    if let Some(head) = awaiting.take() {
                        let mut label = head.to_vec();
                        label.extend_from_slice(data);
                        found.push(LABEL, &label, 1)?;
                    }
                }
                MERGE_CELLS => {
                    let count = usize::from(u16_at(data, 0).ok_or_else(broken)?);
                    for merge in 0..count {
                        let at = 2 + merge * 8;
                        let corner = |offset| u16_at(data, at + offset).map(u32::from);
                        let (Some(r0), Some(r1), Some(c0), Some(c1)) =
                            (corner(0), corner(2), corner(4), corner(6))
                        else {
                            return Err(broken());
                        };
                        if merges.len() < MERGES_MAX {
                            merges.push(Rect::new((r0, c0), (r1, c1)));
                        }
                    }
                }
                _ => {}
            }
        }
        let scanned = self.stream.len() - offset - records.0.len();
        found.compact(merges, header_row, scanned)
    }

    /// 重新写一份工作簿流：第 `with.0` 个工作表放 `with.1` 的格子，别的工作表都是空的。
    /// 不给 `with` 时连共享字符串也不带（只为读工作表的名字）。
    pub fn rebuild(&self, with: Option<(usize, &Cells)>) -> Result<Vec<u8>, TableError> {
        let mut out = self.globals.clone();
        if with.is_some() {
            out.extend_from_slice(&self.strings);
        }
        push_record(&mut out, EOF, &[])?;
        let empty = out.len();
        push_record(&mut out, BOF, self.bof)?;
        push_record(&mut out, EOF, &[])?;
        let mut full = empty;
        if let Some((_, cells)) = with {
            full = out.len();
            push_record(&mut out, BOF, self.bof)?;
            out.extend_from_slice(&cells.records);
            push_record(&mut out, EOF, &[])?;
        }
        for (index, &(at, _)) in self.sheets.iter().enumerate() {
            let chosen = with.is_some_and(|(chosen, _)| chosen == index);
            let offset = u32::try_from(if chosen { full } else { empty }).map_err(|_| broken())?;
            out.get_mut(at..at + 4)
                .ok_or_else(broken)?
                .copy_from_slice(&offset.to_le_bytes());
        }
        Ok(out)
    }
}

/// 收集到的格子记录和用到的行列。
struct Found {
    records: Vec<u8>,
    /// 每条记录内容开头的位置。
    starts: Vec<usize>,
    rows: Vec<bool>,
    cols: Vec<bool>,
}

impl Default for Found {
    fn default() -> Self {
        Self {
            records: Vec::new(),
            starts: Vec::new(),
            rows: vec![false; 1 << 16],
            cols: vec![false; 1 << 16],
        }
    }
}

impl Found {
    /// 格子记录都是行号、列号开头；`count` 是从这一列起占几列。
    fn push(&mut self, kind: u16, data: &[u8], count: usize) -> Result<(), TableError> {
        let (Some(row), Some(col)) = (u16_at(data, 0), u16_at(data, 2)) else {
            return Err(broken());
        };
        self.rows[usize::from(row)] = true;
        for col in self.cols.iter_mut().skip(usize::from(col)).take(count) {
            *col = true;
        }
        self.starts.push(self.records.len() + 4);
        push_record(&mut self.records, kind, data)
    }

    /// 铺开会超过上限时丢掉读不到的行：只要表头起的 [`ROWS_KEPT`] 个有内容的行（够读满、够知道后面还有）。
    /// 表头上面的行不用铺开，合并到表头以下的除外。
    fn drop_unread_rows(
        &mut self,
        rows: &mut Vec<u16>,
        width: usize,
        merges: &[Rect],
        header_row: Option<u32>,
    ) -> Result<(), TableError> {
        let first = header_row.map_or(0, |row| row.saturating_sub(1));
        let anchors: HashSet<u32> = merges
            .iter()
            .filter(|rect| rect.r0 < first && rect.r1 >= first)
            .map(|rect| rect.r0)
            .collect();
        let keep = CELLS_MAX / width;
        if keep < ROWS_KEPT.saturating_add(anchors.len()) {
            return Err(TableError::TooLarge);
        }
        let mut below = 0;
        rows.retain(|&row| {
            if u32::from(row) < first {
                anchors.contains(&u32::from(row))
            } else {
                below += 1;
                below <= keep - anchors.len()
            }
        });

        let records = std::mem::take(&mut self.records);
        let starts = std::mem::take(&mut self.starts);
        for start in starts {
            let row = u16_at(&records, start).ok_or_else(broken)?;
            if rows.binary_search(&row).is_ok() {
                let len = usize::from(u16_at(&records, start - 2).ok_or_else(broken)?);
                self.starts.push(self.records.len() + 4);
                self.records
                    .extend_from_slice(&records[start - 4..start + len]);
            }
        }
        Ok(())
    }

    /// 把行号、列号换成在用到的行、列里排第几。
    fn compact(
        mut self,
        merges: Vec<Rect>,
        header_row: Option<u32>,
        scanned: usize,
    ) -> Result<Cells, TableError> {
        let used = |flags: &[bool]| -> Vec<u16> {
            (0..=u16::MAX)
                .zip(flags)
                .filter(|(_, used)| **used)
                .map(|(at, _)| at)
                .collect()
        };
        let (mut rows, cols) = (used(&self.rows), used(&self.cols));
        if rows.len().saturating_mul(cols.len()) > CELLS_MAX {
            self.drop_unread_rows(&mut rows, cols.len(), &merges, header_row)?;
        }
        let rank = |list: &[u16], value: u16| {
            list.binary_search(&value)
                .ok()
                .and_then(|at| u16::try_from(at).ok())
                .ok_or_else(broken)
        };
        for &start in &self.starts {
            let row = rank(&rows, u16_at(&self.records, start).ok_or_else(broken)?)?;
            let col = rank(&cols, u16_at(&self.records, start + 2).ok_or_else(broken)?)?;
            self.records[start..start + 2].copy_from_slice(&row.to_le_bytes());
            self.records[start + 2..start + 4].copy_from_slice(&col.to_le_bytes());
            // MulRk 末尾还有一个最后一列
            let kind = u16_at(&self.records, start - 4).ok_or_else(broken)?;
            if kind == MUL_RK {
                let len = usize::from(u16_at(&self.records, start - 2).ok_or_else(broken)?);
                let count = (len - 6) / 6;
                let last = col + u16::try_from(count - 1).map_err(|_| broken())?;
                self.records[start + len - 2..start + len].copy_from_slice(&last.to_le_bytes());
            }
        }
        Ok(Cells {
            records: self.records,
            rows,
            cols,
            merges,
            scanned,
        })
    }
}

/// 解析器认成日期的数字格式（`G/通用格式`、带单位的）换成普通数字格式。
fn plain_format(data: &[u8], biff8: bool, codepage: u16) -> Vec<u8> {
    let code = (|| {
        if biff8 {
            let count = usize::from(u16_at(data, 2)?);
            if data.get(4)? & 1 != 0 {
                let bytes = data.get(5..5 + 2 * count)?;
                Some(UTF_16LE.decode_without_bom_handling(bytes).0.into_owned())
            } else {
                let bytes = data.get(5..5 + count)?;
                Some(bytes.iter().map(|&byte| char::from(byte)).collect())
            }
        } else {
            let count = usize::from(*data.get(2)?);
            let bytes = data.get(3..3 + count)?;
            if codepage == 936 {
                Some(GB18030.decode_without_bom_handling(bytes).0.into_owned())
            } else {
                Some(
                    bytes
                        .iter()
                        .map(|&byte| char::from(byte))
                        .collect::<String>(),
                )
            }
        }
    })();
    match (code, data.get(..2)) {
        (Some(code), Some(id)) if value::is_number_format(&code) => {
            let mut plain = id.to_vec();
            plain.extend_from_slice(if biff8 { &[1, 0, 0, b'0'] } else { &[1, b'0'] });
            plain
        }
        _ => data.to_vec(),
    }
}

/// 每个共享字符串的字数。走法和 calamine 读 SST 一样：头几个字段不跨记录；字可以跨，每个续记录开头
/// 重新说一次是不是双字节；富文本和扩展数据直接跳过。
fn string_lengths(chunks: &[&[u8]]) -> Vec<u32> {
    let mut rest = chunks.iter().copied();
    let mut data: &[u8] = rest.next().unwrap_or_default();
    let mut lengths = Vec::new();
    loop {
        if data.is_empty() {
            match rest.next() {
                Some(next) => data = next,
                None => return lengths,
            }
        }
        if data.is_empty() {
            lengths.push(0);
            continue;
        }
        let (Some(count), Some(&flags)) = (u16_at(data, 0), data.get(2)) else {
            return lengths;
        };
        data = &data[3..];
        let mut skip = 0usize;
        if flags & 0x8 != 0 {
            let Some(runs) = u16_at(data, 0) else {
                return lengths;
            };
            skip += 4 * usize::from(runs);
            data = &data[2..];
        }
        if flags & 0x4 != 0 {
            let Some(bytes) = data.get(..4) else {
                return lengths;
            };
            let extra = i32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
            let Ok(extra) = usize::try_from(extra) else {
                return lengths;
            };
            skip = skip.saturating_add(extra);
            data = &data[4..];
        }
        lengths.push(u32::from(count));

        let mut wide = flags & 0x1 != 0;
        let mut left = usize::from(count);
        while left > 0 {
            let size = if wide { 2 } else { 1 };
            let taken = left.min(data.len() / size);
            data = &data[taken * size..];
            left -= taken;
            if left > 0 {
                let Some((&flags, next)) = rest.next().and_then(<[u8]>::split_first) else {
                    return lengths;
                };
                wide = flags & 0x1 != 0;
                data = next;
            }
        }
        while skip > 0 {
            if data.is_empty() {
                match rest.next() {
                    Some(next) => data = next,
                    None => return lengths,
                }
            }
            let taken = skip.min(data.len());
            data = &data[taken..];
            skip -= taken;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `XLUnicodeRichExtendedString`：单字节，不带富文本。
    fn narrow(text: &str) -> Vec<u8> {
        let mut bytes = (text.len() as u16).to_le_bytes().to_vec();
        bytes.push(0);
        bytes.extend_from_slice(text.as_bytes());
        bytes
    }

    #[test]
    fn shared_string_lengths_follow_strings_across_continue_records() {
        let mut first = narrow("abc");
        // 富文本加扩展数据：cRun = 1，cbExtRst = 3
        first.extend_from_slice(&[2, 0, 0x0C, 1, 0, 3, 0, 0, 0, b'x', b'y', 9, 9]);
        // 剩下的 2 个字节的排版数据和 3 个字节扩展数据在下一条
        let second = [9, 9, 7, 7, 7, 5, 0, 0, b'h', b'e'];
        // 续上的字换成了双字节
        let third = [1, b'l', 0, b'l', 0, b'o', 0];
        let lengths = string_lengths(&[&first, &second, &third]);
        assert_eq!(lengths, [3, 2, 5]);
    }

    #[test]
    fn number_formats_mistaken_for_dates_are_replaced() {
        let mut format = vec![164, 0, 7, 0, 1];
        format.extend("G/通用格式\"".encode_utf16().flat_map(u16::to_le_bytes));
        assert_eq!(plain_format(&format, true, 1200), [164, 0, 1, 0, 0, b'0']);
        let date = [165, 0, 4, 0, 0, b'y', b'y', b'y', b'y'];
        assert_eq!(plain_format(&date, true, 1200), date);
    }
}
