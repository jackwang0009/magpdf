//! 几种格式共用的部分：一格一格收下来，找表头、定列、带上合并的内容，出结果。

use std::collections::{BTreeMap, HashMap};

use crate::merges::{Merges, Rect};
use crate::value::{self, Value};
use crate::{
    COLUMNS_MAX, CellFlag, Column, HEADER_SEARCH_ROWS, HeaderChoice, ROWS_MAX, Row, TableError,
    damaged,
};

/// 最多记多少个合并区。
pub(crate) const MERGES_MAX: usize = 200_000;
/// 各格的字一共最多这么多字节：几千字的共享字符串被几十万个格子引用时，一个小文件能放大出几十 GB。
const TEXT_MAX: usize = 256 << 20;
/// 最多留多少个有内容的行：表头前面最多 49 行、表头、[`ROWS_MAX`] 个数据行，再多就知道超了。
pub(crate) const ROWS_KEPT: usize = ROWS_MAX + HEADER_SEARCH_ROWS as usize + 2;
/// 最多记多少格：装得下上限以内的任何表格（乱写的文件可以把同一格写很多遍）。
const CELLS_MAX: usize = ROWS_KEPT * COLUMNS_MAX;
/// 列号到这么大只能是乱写的（Excel 最多 16384 列）：表头上面的行不按 [`COLUMNS_MAX`] 算，靠它挡。
const COLUMN_LIMIT: u32 = 16_384;

/// 调用方给的判断：表头的一格是不是它要用的列名（[`crate::read_for`]）。
#[derive(Clone, Copy)]
pub(crate) struct Wanted<'a>(pub &'a dyn Fn(&str) -> bool);

impl std::fmt::Debug for Wanted<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Wanted")
    }
}

/// 一个工作表收完以后的结果。
#[derive(Debug)]
pub(crate) struct Sheet {
    pub header_row: u32,
    pub columns: Vec<Column>,
    pub rows: Vec<Row>,
    pub truncated: bool,
}

/// 一行里有内容的格子（列从 0 数）。
#[derive(Debug, Default)]
struct Line {
    cells: Vec<(u32, Box<str>)>,
    flags: Vec<(u32, CellFlag)>,
}

impl Line {
    fn push(&mut self, col: u32, value: Value) {
        if !value.text.is_empty() {
            self.cells.push((col, value.text.into_boxed_str()));
        }
        if let Some(flag) = value.flag {
            self.flags.push((col, flag));
        }
    }

    fn append(&mut self, other: Line) {
        self.cells.extend(other.cells);
        self.flags.extend(other.flags);
    }

    fn len(&self) -> usize {
        self.cells.len() + self.flags.len()
    }

    fn columns(&self) -> impl Iterator<Item = u32> {
        self.cells
            .iter()
            .map(|(col, _)| *col)
            .chain(self.flags.iter().map(|(col, _)| *col))
    }

    /// 写了字的格子有几个（乱写的文件里同一格写了几遍的只算一次）。
    fn width(&self) -> usize {
        let mut cols: Vec<u32> = self.cells.iter().map(|(col, _)| *col).collect();
        cols.sort_unstable();
        cols.dedup();
        cols.len()
    }
}

/// 从左到右用到的列。
#[derive(Debug, Default, Clone, Copy)]
struct Span(Option<(u32, u32)>);

fn too_many_columns() -> TableError {
    damaged(&format!("列太多（超过 {COLUMNS_MAX} 列）"))
}

impl Span {
    fn add(&mut self, col: u32) -> Result<(), TableError> {
        let (first, last) = self.0.map_or((col, col), |(a, b)| (a.min(col), b.max(col)));
        if (last - first) as usize >= COLUMNS_MAX {
            return Err(too_many_columns());
        }
        self.0 = Some((first, last));
        Ok(())
    }
}

/// 收一个工作表的格子。行、列都从 0 数。
#[derive(Debug)]
pub(crate) struct Collector<'a> {
    merges: Merges,
    /// 合并区的左上角 → 合并区的序号。
    anchor_at: HashMap<(u32, u32), usize>,
    /// 合并区的序号 → 左上角那一格的内容。
    anchors: HashMap<usize, Value>,
    /// 指定的表头行（从 1 数）。
    requested: Option<u32>,
    /// 没指定表头行时：调用方要用的列名。
    wanted: Option<Wanted<'a>>,
    rows: BTreeMap<u32, Line>,
    /// 正在收的这一行：格子一般按行挨着来，攒齐了再放进 `rows`。
    current: Option<(u32, Line)>,
    has_content: bool,
    /// 到现在为止行号只增不减。
    ascending: bool,
    /// 行已经留够了，后面的不用看。
    full: bool,
    /// 一定算进列范围的那些行用到的列，超过上限时早点停。
    span: Span,
    cells: usize,
    text_bytes: usize,
}

impl<'a> Collector<'a> {
    pub fn new(merges: Vec<Rect>, header: HeaderChoice<'a>) -> Result<Self, TableError> {
        if merges.len() > MERGES_MAX {
            return Err(damaged("合并的格子太多"));
        }
        let merges = Merges::new(merges);
        let mut anchor_at = HashMap::with_capacity(merges.rects.len());
        for (index, rect) in merges.rects.iter().enumerate() {
            anchor_at.entry(rect.anchor()).or_insert(index);
        }
        Ok(Self {
            merges,
            anchor_at,
            anchors: HashMap::new(),
            requested: header.row,
            wanted: header.wanted,
            rows: BTreeMap::new(),
            current: None,
            has_content: false,
            ascending: true,
            full: false,
            span: Span::default(),
            cells: 0,
            text_bytes: 0,
        })
    }

    /// 这一格是不是被合并进去了：是的话它自己的值不算，不用换成字。
    pub fn covered(&self, row: u32, col: u32) -> bool {
        self.merges.covers(row, col)
    }

    /// 收一格。返回 `false` 表示后面的不用看了。
    pub fn push(&mut self, row: u32, col: u32, value: Value) -> Result<bool, TableError> {
        if value.is_empty() || self.covered(row, col) {
            return Ok(!self.full);
        }
        if col >= COLUMN_LIMIT {
            return Err(too_many_columns());
        }
        // 表头上面的行不留，字数照样算：换字也要时间
        self.count_text(value.text.len())?;
        self.has_content = true;
        if let Some(&merge) = self.anchor_at.get(&(row, col)) {
            self.anchors.insert(merge, value.clone());
        }
        if self
            .requested
            .is_some_and(|header| row.saturating_add(1) < header)
        {
            return Ok(true);
        }

        if self
            .current
            .as_ref()
            .is_none_or(|(current, _)| *current != row)
        {
            if let Some((last, _)) = &self.current
                && row < *last
            {
                self.ascending = false;
            }
            self.flush();
            if self.full {
                return Ok(false);
            }
            self.current = Some((row, Line::default()));
        }
        // 表头最多在第 50 行（前面全空时是第一个有内容的行），这以下的行一定算进列范围；
        // 超过行数上限的行读了也不要，不算
        if (self.requested.is_some() || row >= HEADER_SEARCH_ROWS) && self.rows.len() < ROWS_MAX {
            self.span.add(col)?;
        }
        self.cells += 1;
        if self.cells > CELLS_MAX {
            return Err(TableError::TooLarge);
        }
        if let Some((_, line)) = &mut self.current {
            line.push(col, value);
        }
        Ok(true)
    }

    fn count_text(&mut self, bytes: usize) -> Result<(), TableError> {
        self.text_bytes = self.text_bytes.saturating_add(bytes);
        if self.text_bytes > TEXT_MAX {
            return Err(TableError::TooLarge);
        }
        Ok(())
    }

    fn flush(&mut self) {
        if let Some((row, line)) = self.current.take() {
            self.rows.entry(row).or_default().append(line);
            if self.rows.len() > ROWS_KEPT
                && let Some((_, dropped)) = self.rows.pop_last()
            {
                self.cells = self.cells.saturating_sub(dropped.len());
                self.full = self.ascending;
            }
        }
    }

    pub fn finish(mut self) -> Result<Sheet, TableError> {
        self.flush();
        if !self.has_content {
            return Err(TableError::Empty);
        }
        let header = self.header()?;

        // 表头行：自己写的，加上合并带过来的
        let header_line = self.rows.remove(&header).unwrap_or_default();
        let header_merges: Vec<(usize, Rect)> = self
            .carried()
            .filter(|(_, rect)| rect.r0 <= header && header <= rect.r1)
            .collect();
        if let Some(requested) = self.requested
            && header_line.cells.is_empty()
            && !header_merges
                .iter()
                .any(|(index, _)| self.anchors.get(index).is_some_and(|v| !v.text.is_empty()))
        {
            return Err(TableError::HeaderRow(requested));
        }

        // 数据行
        let mut below = self.rows.split_off(&header.saturating_add(1));
        let truncated = below.len() > ROWS_MAX;
        while below.len() > ROWS_MAX {
            below.pop_last();
        }
        let data: Vec<(u32, Line)> = below.into_iter().collect();

        // 列：表头和数据行用到的最左到最右
        let mut span = Span::default();
        for col in header_line
            .columns()
            .chain(data.iter().flat_map(|(_, line)| line.columns()))
        {
            span.add(col)?;
        }
        for (_, rect) in self.carried() {
            let from = data.partition_point(|(row, _)| *row < rect.r0);
            let reaches_data = data.get(from).is_some_and(|(row, _)| *row <= rect.r1);
            let reaches_header = rect.r0 <= header && header <= rect.r1;
            // 特别宽的合并（整行合并的说明之类）不把列范围撑开
            if (reaches_data || reaches_header) && ((rect.c1 - rect.c0) as usize) < COLUMNS_MAX {
                span.add(rect.c0)?;
                span.add(rect.c1)?;
            }
        }
        let (first, last) = span.0.ok_or(TableError::Empty)?;
        let width = (last - first) as usize + 1;

        let mut names = vec![String::new(); width];
        for (col, text) in &header_line.cells {
            names[(col - first) as usize] = value::header_name(text);
        }

        // 一行一行地换成结果，换完的就放掉：宽表的内存主要在这里
        let numbers: Vec<u32> = data.iter().map(|(row, _)| *row).collect();
        let mut rows: Vec<Row> = data
            .into_iter()
            .map(|(row, line)| {
                let mut cells = vec![String::new(); width];
                for (col, text) in line.cells {
                    cells[(col - first) as usize] = String::from(text);
                }
                Row {
                    number: row.saturating_add(1),
                    cells,
                    flags: line
                        .flags
                        .into_iter()
                        .map(|(col, flag)| ((col - first) as usize, flag))
                        .collect(),
                }
            })
            .collect();

        // 合并带过来的内容
        let mut filled = 0usize;
        let mut carried_bytes = self.text_bytes;
        // 不重叠的合并区，加起来最多铺满整个表
        let area = (rows.len() + 1).saturating_mul(width);
        for (index, rect) in self.carried() {
            let (c0, c1) = (rect.c0.max(first), rect.c1.min(last));
            let Some(value) = self.anchors.get(&index) else {
                continue;
            };
            if c0 > c1 {
                continue;
            }
            let mut fill = |cells: usize| {
                filled = filled.saturating_add(cells);
                carried_bytes =
                    carried_bytes.saturating_add(cells.saturating_mul(value.text.len()));
                if filled > area.saturating_mul(2) {
                    Err(damaged("合并的格子互相重叠"))
                } else if carried_bytes > TEXT_MAX {
                    Err(TableError::TooLarge)
                } else {
                    Ok(())
                }
            };
            if rect.r0 <= header && header <= rect.r1 {
                fill((c1 - c0) as usize + 1)?;
                let name = value::header_name(&value.text);
                for col in c0..=c1 {
                    names[(col - first) as usize].clone_from(&name);
                }
            }
            let from = numbers.partition_point(|row| *row < rect.r0);
            for (row, number) in rows[from..].iter_mut().zip(&numbers[from..]) {
                if *number > rect.r1 {
                    break;
                }
                fill((c1 - c0) as usize + 1)?;
                for col in c0..=c1 {
                    if (*number, col) == rect.anchor() {
                        continue;
                    }
                    let at = (col - first) as usize;
                    row.cells[at].clone_from(&value.text);
                    row.flags.push((at, CellFlag::Merged));
                    if let Some(flag) = &value.flag {
                        row.flags.push((at, flag.clone()));
                    }
                }
            }
        }
        for row in &mut rows {
            // 稳定排序：同一格的几个标记保持先后
            row.flags.sort_by_key(|(col, _)| *col);
        }

        let columns = names
            .into_iter()
            .enumerate()
            .map(|(at, name)| Column {
                name,
                letter: column_letters(first + at as u32),
            })
            .collect();
        Ok(Sheet {
            header_row: header.saturating_add(1),
            columns,
            rows,
            truncated,
        })
    }

    /// 表头是哪一行（从 0 数）。
    fn header(&self) -> Result<u32, TableError> {
        if let Some(requested) = self.requested {
            return requested
                .checked_sub(1)
                .ok_or(TableError::HeaderRow(requested));
        }
        // 前 50 行里各行的样子：自己写了字的格子，加上上面竖着合并下来的（两行的表头里“PO 号”常占两行）。
        // 横着合并的标题只算一格
        let (carried, carried_hits) = self.carried_down();
        let window: Vec<(u32, usize, usize)> = self
            .rows
            .range(..HEADER_SEARCH_ROWS)
            .map(|(row, line)| {
                let at = *row as usize;
                let hits = self.wanted.map_or(0, |Wanted(wanted)| {
                    let own = line.cells.iter();
                    own.filter(|(_, text)| wanted(&value::header_name(text)))
                        .count()
                });
                (*row, line.width() + carried[at], hits + carried_hits[at])
            })
            .collect();

        // 调用方知道要用哪些列名（模板里写的）：这些名字出现得最多的那一行。一样多时取宽的（模板只写了一个
        // 列名、表头上面的信息行里正好也有这个词：信息行窄；两行的表头：下面那一行宽），再一样取靠上的
        let mut best = (0, 0);
        let mut named = None;
        for (row, width, hits) in &window {
            if *hits > 0 && (*hits, *width) > best {
                best = (*hits, *width);
                named = Some(*row);
            }
        }
        if let Some(row) = named {
            return Ok(row);
        }

        // 不知道列名：表格是前 50 行里最宽的那一块。从最宽的一行（一样宽时取靠上的）往上，挨着的行都算这一块
        // （标题、发票号、日期这几行常和表格隔着空行），块里第一个有它六成宽（至少两格）的行是表头：信息行
        // 多半只有两三格；表头可以比数据行窄一些（有的列没有名字）。横着合并的格子只算一格，所以一行分组名
        // 多半不够宽，取到的是它下面写着每一列名字的那一行
        let Some((widest_row, widest)) = window
            .iter()
            .rev()
            .max_by_key(|(_, width, _)| *width)
            .map(|(row, width, _)| (*row, *width))
            .filter(|(_, width)| *width >= 2)
        else {
            // 每一行都只有一格（或者前 50 行全空）：第一个有字的行
            let mut written = self.rows.iter().filter(|(_, line)| !line.cells.is_empty());
            return written.next().map(|(row, _)| *row).ok_or(TableError::Empty);
        };
        let mut first = widest_row;
        while first > 0 && self.rows.contains_key(&(first - 1)) {
            first -= 1;
        }
        let enough = widest.saturating_mul(3).div_ceil(5).max(2);
        let header = window
            .iter()
            .find(|(row, width, _)| *row >= first && *width >= enough)
            .map_or(widest_row, |(row, _, _)| *row);
        Ok(self.lower_header_row(header))
    }

    /// 两行的表头：`header` 这一行有格子竖着合并到下面（“箱号”占两行，旁边“尺寸”下面还有长、宽、高），下面那
    /// 一行才是每一列的名字，占两行的那几格的名字会带下去。只认合并两三行的：整列合并的不是表头。
    fn lower_header_row(&self, header: u32) -> u32 {
        const LEVELS_MAX: u32 = 3;
        let bottom = self
            .carried()
            .filter(|(_, rect)| {
                rect.r0 == header && rect.r1 > header && rect.r1 - rect.r0 < LEVELS_MAX
            })
            .map(|(_, rect)| rect.r1)
            .max();
        match bottom {
            Some(row)
                if row < HEADER_SEARCH_ROWS
                    && self
                        .rows
                        .get(&row)
                        .is_some_and(|line| !line.cells.is_empty()) =>
            {
                row
            }
            _ => header,
        }
    }

    /// 前 50 行各自被上面竖着合并下来的格子带到几格（一个合并区算一格），其中几格是调用方要用的列名。
    fn carried_down(&self) -> (Vec<usize>, Vec<usize>) {
        let window = HEADER_SEARCH_ROWS as usize;
        let mut cells = vec![0usize; window];
        let mut hits = vec![0usize; window];
        for (index, rect) in self.carried() {
            let from = rect.r0.saturating_add(1);
            let to = rect.r1.min(HEADER_SEARCH_ROWS - 1);
            if from > to {
                continue;
            }
            let Some(value) = self.anchors.get(&index) else {
                continue;
            };
            if value.text.is_empty() {
                continue;
            }
            let hit = self
                .wanted
                .is_some_and(|Wanted(wanted)| wanted(&value::header_name(&value.text)));
            for row in from..=to {
                cells[row as usize] += 1;
                hits[row as usize] += usize::from(hit);
            }
        }
        (cells, hits)
    }

    /// 左上角有内容的合并区。
    fn carried(&self) -> impl Iterator<Item = (usize, Rect)> {
        self.merges
            .rects
            .iter()
            .copied()
            .enumerate()
            .filter(|(index, _)| self.anchors.contains_key(index))
    }
}

/// 列的字母：A、B … Z、AA …（从 0 数）。
pub(crate) fn column_letters(col: u32) -> String {
    let mut rest = u64::from(col) + 1;
    let mut letters = Vec::new();
    while rest > 0 {
        rest -= 1;
        letters.push(char::from(b'A' + (rest % 26) as u8));
        rest /= 26;
    }
    letters.iter().rev().collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const AUTO: HeaderChoice<'static> = HeaderChoice {
        row: None,
        wanted: None,
    };

    /// 收下这些格子（行、列从 0 数），返回表头在第几行（从 1 数）和各列的名字。
    fn headed(
        merges: Vec<Rect>,
        header: HeaderChoice<'_>,
        cells: &[(u32, u32, &str)],
    ) -> (u32, Vec<String>) {
        let mut collector = Collector::new(merges, header).unwrap();
        for (row, col, text) in cells {
            collector.push(*row, *col, value::text(text)).unwrap();
        }
        let sheet = collector.finish().unwrap();
        let names = sheet
            .columns
            .into_iter()
            .map(|column| column.name)
            .collect();
        (sheet.header_row, names)
    }

    /// 装箱单的样子：合并的标题、发票号和日期、空行、表头、数据、合计。
    const PACKING: &[(u32, u32, &str)] = &[
        (0, 0, "PACKING LIST"),
        (1, 0, "Invoice No.:"),
        (1, 1, "INV-0012"),
        (1, 5, "2026-12-29"),
        (3, 0, "PO 号"),
        (3, 1, "箱号"),
        (3, 2, "件数"),
        (3, 3, "品名"),
        (3, 4, "目的港"),
        (3, 5, "日期"),
        (4, 0, "PO-1"),
        (4, 1, "BX001"),
        (4, 2, "2"),
        (4, 3, "连衣裙"),
        (4, 4, "汉堡"),
        (4, 5, "2026-12-29"),
        (5, 0, "PO-2"),
        (5, 1, "BX002"),
        (5, 2, "3"),
        (5, 4, "汉堡"),
        (7, 0, "合计"),
        (7, 2, "5"),
    ];

    #[test]
    fn the_header_is_the_top_of_the_widest_block_not_the_invoice_lines_above_it() {
        let title = vec![Rect::new((0, 0), (0, 5))];
        let (row, names) = headed(title, AUTO, PACKING);
        assert_eq!(row, 4);
        assert_eq!(names, ["PO 号", "箱号", "件数", "品名", "目的港", "日期"]);

        // 标题、信息行紧挨着表头（中间没有空行）：信息行三格，表格六格，跳过它
        let attached: Vec<(u32, u32, &str)> = PACKING
            .iter()
            .map(|(row, col, text)| (if *row < 2 { *row + 1 } else { *row }, *col, *text))
            .collect();
        assert_eq!(headed(Vec::new(), AUTO, &attached).0, 4);

        // 一样宽的几行里取最靠上的；只有两列的小表也认得出
        let (row, _) = headed(
            Vec::new(),
            AUTO,
            &[(0, 0, "箱号"), (0, 1, "件数"), (1, 0, "BX001"), (1, 1, "2")],
        );
        assert_eq!(row, 1);
        // 表头比数据行少一格（有一列没有名字）还是它
        let (row, _) = headed(
            Vec::new(),
            AUTO,
            &[
                (0, 0, "标题"),
                (2, 0, "a"),
                (2, 1, "b"),
                (2, 2, "c"),
                (2, 3, "d"),
                (3, 0, "1"),
                (3, 1, "2"),
                (3, 2, "3"),
                (3, 3, "4"),
                (3, 4, "5"),
            ],
        );
        assert_eq!(row, 3);
        // 每一行都只有一格：第一个有字的行
        let (row, _) = headed(Vec::new(), AUTO, &[(2, 1, "箱号"), (3, 1, "BX001")]);
        assert_eq!(row, 3);
    }

    #[test]
    fn a_column_merged_all_the_way_down_does_not_move_the_header() {
        // 表头的一格和下面几十行合并在一起（乱合并的表）：不是两行的表头，表头不往下挪
        let merges = vec![Rect::new((0, 0), (40, 0))];
        let cells = [
            (0, 0, "箱号"),
            (0, 1, "件数"),
            (1, 1, "2"),
            (2, 1, "3"),
            (40, 1, "9"),
        ];
        assert_eq!(headed(merges, AUTO, &cells).0, 1);
    }

    #[test]
    fn the_header_is_the_row_with_the_most_wanted_names() {
        let wanted = |name: &str| ["PO 号", "箱号", "目的港"].contains(&name);
        let choice = HeaderChoice {
            row: None,
            wanted: Some(Wanted(&wanted)),
        };
        // 信息行紧挨着表头、又和表格一样宽时，光看宽度会取到信息行；知道列名就不会
        let cells = [
            (0, 0, "箱号"),
            (0, 1, "见下表"),
            (0, 2, "日期"),
            (0, 3, "2026-12-29"),
            (1, 0, "PO\n号"),
            (1, 1, "箱号"),
            (1, 2, "件数"),
            (1, 3, "目的港"),
            (2, 0, "PO-1"),
            (2, 1, "BX001"),
            (2, 2, "2"),
            (2, 3, "汉堡"),
        ];
        assert_eq!(headed(Vec::new(), AUTO, &cells).0, 1);
        let (row, names) = headed(Vec::new(), choice, &cells);
        assert_eq!(row, 2);
        assert_eq!(names, ["PO 号", "箱号", "件数", "目的港"]);

        // 模板只写了一个列名，信息行里正好也有这个词：一样多，取宽的那一行
        let labelled = [
            (0, 0, "目的港"),
            (0, 1, "汉堡"),
            (1, 0, "箱号"),
            (1, 1, "件数"),
            (1, 2, "目的港"),
            (2, 0, "BX001"),
            (2, 1, "2"),
            (2, 2, "汉堡"),
        ];
        let port = |name: &str| name == "目的港";
        let choice = HeaderChoice {
            row: None,
            wanted: Some(Wanted(&port)),
        };
        assert_eq!(headed(Vec::new(), choice, &labelled).0, 2);
        // 一样多、一样宽：靠上的
        let twice = [
            (0, 0, "目的港"),
            (0, 1, "甲"),
            (1, 0, "目的港"),
            (1, 1, "乙"),
        ];
        assert_eq!(headed(Vec::new(), choice, &twice).0, 1);

        // 表头里横着合并的一格下面直接是几列数据（没有小标题）：光看宽度认不出，知道列名就认得出
        let merges = vec![Rect::new((0, 0), (0, 3)), Rect::new((1, 1), (1, 3))];
        let grouped = [
            (0, 0, "标题"),
            (1, 0, "品名"),
            (1, 1, "尺寸"),
            (2, 0, "甲"),
            (2, 1, "21"),
            (2, 2, "22"),
            (2, 3, "23"),
        ];
        let size = |name: &str| name == "尺寸";
        let choice = HeaderChoice {
            row: None,
            wanted: Some(Wanted(&size)),
        };
        let (row, names) = headed(merges, choice, &grouped);
        assert_eq!(row, 2);
        assert_eq!(names, ["品名", "尺寸", "尺寸", "尺寸"]);

        // 一个都对不上：和不知道列名一样
        let nothing = |_: &str| false;
        let choice = HeaderChoice {
            row: None,
            wanted: Some(Wanted(&nothing)),
        };
        let title = vec![Rect::new((0, 0), (0, 5))];
        assert_eq!(headed(title, choice, PACKING).0, 4);

        // 指定了行号的不看列名
        let choice = HeaderChoice {
            row: Some(2),
            wanted: Some(Wanted(&wanted)),
        };
        assert_eq!(headed(Vec::new(), choice, PACKING).0, 2);
    }

    #[test]
    fn a_two_row_header_is_found_on_its_lower_row() {
        // “PO 号”竖着占两行，“尺寸”横着占三列，下面一行才是 长、宽、高
        let merges = vec![Rect::new((0, 0), (1, 0)), Rect::new((0, 1), (0, 3))];
        let cells = [
            (0, 0, "PO 号"),
            (0, 1, "尺寸"),
            (1, 1, "长"),
            (1, 2, "宽"),
            (1, 3, "高"),
            (2, 0, "PO-1"),
            (2, 1, "10"),
            (2, 2, "20"),
            (2, 3, "30"),
        ];
        let (row, names) = headed(merges.clone(), AUTO, &cells);
        assert_eq!(row, 2);
        assert_eq!(names, ["PO 号", "长", "宽", "高"]);

        let wanted = |name: &str| ["PO 号", "长"].contains(&name);
        let choice = HeaderChoice {
            row: None,
            wanted: Some(Wanted(&wanted)),
        };
        assert_eq!(headed(merges, choice, &cells).0, 2);
    }

    #[test]
    fn column_letters_are_the_spreadsheet_ones() {
        for (col, letters) in [
            (0, "A"),
            (1, "B"),
            (25, "Z"),
            (26, "AA"),
            (51, "AZ"),
            (52, "BA"),
            (701, "ZZ"),
            (702, "AAA"),
            (16_383, "XFD"),
        ] {
            assert_eq!(column_letters(col), letters);
        }
    }

    #[test]
    fn cells_that_arrive_out_of_order_end_up_in_their_rows() {
        let mut collector = Collector::new(Vec::new(), AUTO).unwrap();
        for (row, col, text) in [
            (2, 1, "b2"),
            (0, 0, "名称"),
            (2, 0, "a2"),
            (0, 1, "数量"),
            (1, 1, "b1"),
        ] {
            collector.push(row, col, value::text(text)).unwrap();
        }
        let sheet = collector.finish().unwrap();
        assert_eq!(sheet.header_row, 1);
        let rows: Vec<_> = sheet
            .rows
            .iter()
            .map(|row| (row.number, row.cells.clone()))
            .collect();
        assert_eq!(
            rows,
            [
                (2, vec![String::new(), "b1".into()]),
                (3, vec!["a2".into(), "b2".into()])
            ]
        );
    }
}
