//! 按表格批量生成（方案 11.7）：模板里写 `{列名}`，表格的一行生成一张或几张。检查（[`check_table`]）在编辑进程里
//! 做，生成（[`generate_table`]）在任务进程里，和按序号的批量用同一套（[`super`]）。
//!
//! - 列名归一成键再对（[`template::column_key`]）；表格里键一样的列用前面那一列。
//! - 件数列选了的话，一行生成那么多张（0 张就是不生成）。序号“全票连续”时一路数下去，`{N}` 是总张数；“每行重新
//!   编号”时每行从起始值数起，`{N}` 是这一行的张数。跳过的行照样占着它的号。
//! - 检查分三类：跳不过去的（模板里写的列表格里没有、超过张数上限……）、一行的问题（件数读不出来、公式错误、
//!   换上这一行的字以后组件查不过；可以跳过这一行）、只提醒的（用到的列里有空格子、重名的列、件数列里有合并的
//!   格子）。
//! - 合计行（[`is_total_row`]）不算数据：不生成、不占号，提醒一句。装箱单、发票下面几乎都有这一行，件数列里是
//!   总数，当成一行货的话张数翻一倍，`{N}` 也跟着错。
//! - 日志里不写表格的内容（《工程规范》第 4 节）：这里不记日志。

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use magpdf_components::params::MAX_BATCH;
use magpdf_components::template;
use magpdf_ipc::messages::{
    BatchNumbering, BatchPlaceholder, BatchTableData, BatchTableDataRow, BatchTableOptions,
    BatchTablePreviewRow, BatchTableProblem, BatchTableResult, TableColumn, TableFormat, TableInfo,
};
use magpdf_table::{CELL_MAX_CHARS, CellFlag, Format, Row, Table};
use pdfium_sys::{Document, Library};

use super::{
    BatchError, Generated, Label, MAX_LISTED, SerialBatch, TemplatePage, Variable, column_name,
    generate_labels, label_spec, missing_column, read_template, serial_defaults, too_new_message,
};
use crate::component::ComponentKind;

/// 提醒最多几条。
const MAX_NOTES: usize = 10;
/// 空格子的提醒里行号最多列几个。
const MAX_ROWS_NAMED: usize = 20;
/// 问题、提醒里引用格子里的字时最多引几个字。
const QUOTED: usize = 20;

/// 模板里写的列名（归一成键，排好序、不重复）：没说表头在第几行时，读表格照它找表头（`magpdf_table::read_for`）。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TemplateColumns(Vec<String>);

impl TemplateColumns {
    pub fn new<S: AsRef<str>>(names: impl IntoIterator<Item = S>) -> Self {
        let keys: BTreeSet<String> = names
            .into_iter()
            .map(|name| template::column_key(name.as_ref()))
            .collect();
        Self(keys.into_iter().collect())
    }

    /// 模板里一个列名都没写。
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    /// 表头的这一格是不是模板写的列名里的一个。
    pub fn contains(&self, header: &str) -> bool {
        self.0.binary_search(&template::column_key(header)).is_ok()
    }
}

/// 模板各页组件里写着的列名（`pages` 同 [`check_table`]，认的也是同一批组件）。只读。
pub fn template_columns(
    doc: &Document<'_>,
    pages: &[usize],
) -> Result<TemplateColumns, BatchError> {
    let names: Vec<String> = read_template(doc, pages)?
        .iter()
        .flat_map(|page| &page.variables)
        .filter(|variable| variable.spec.uses_columns())
        .flat_map(|variable| template::columns(&variable.spec.content))
        .collect();
    Ok(TemplateColumns::new(names))
}

/// 按表格生成前检查的结果：给界面看的，和要生成的每一行（`result.ready` 时交给任务进程，否则是空的）。
#[derive(Debug, Clone, PartialEq)]
pub struct TableCheck {
    pub result: BatchTableResult,
    pub data: BatchTableData,
}

/// 模板里写的一个列名占位符。
struct Placeholder {
    /// 照模板里的写法。
    name: String,
    key: String,
    /// 对上的表格列（下标）。
    column: Option<usize>,
}

/// 模板里写的列名和表格的列怎么对上的。
struct Matching {
    /// 按在模板里出现的先后，键一样的只有一个。
    placeholders: Vec<Placeholder>,
    /// 每个随行、随序号变的组件用到的键（和组件一一对应）。
    keys: Vec<Vec<String>>,
    /// 用到的列里有重名的：(表头的字, 重名几列, 用的那一列的字母)。
    duplicates: Vec<(String, usize, String)>,
}

impl Matching {
    fn of(table: &Table, variables: &[(&TemplatePage, &Variable)]) -> Self {
        // 键 → (第一列, 几列)
        let mut columns: BTreeMap<String, (usize, usize)> = BTreeMap::new();
        for (index, column) in table.columns.iter().enumerate() {
            let key = template::column_key(&column.name);
            if !key.is_empty() {
                columns.entry(key).or_insert((index, 0)).1 += 1;
            }
        }
        let mut placeholders: Vec<Placeholder> = Vec::new();
        let mut keys = Vec::new();
        for (_, variable) in variables {
            let spec = &variable.spec;
            let names = if spec.uses_columns() {
                template::columns(&spec.content)
            } else {
                Vec::new()
            };
            let mut used = Vec::new();
            for name in names {
                let key = template::column_key(&name);
                if !placeholders.iter().any(|seen| seen.key == key) {
                    placeholders.push(Placeholder {
                        column: columns.get(&key).map(|&(index, _)| index),
                        name,
                        key: key.clone(),
                    });
                }
                used.push(key);
            }
            keys.push(used);
        }
        let duplicates = placeholders
            .iter()
            .filter_map(|placeholder| {
                let &(index, count) = columns.get(&placeholder.key)?;
                let column = table.columns.get(index)?;
                (count > 1).then(|| (column.name.clone(), count, column.letter.clone()))
            })
            .collect();
        Self {
            placeholders,
            keys,
            duplicates,
        }
    }

    /// 用到的表格列，按列的先后。
    fn used_columns(&self) -> BTreeSet<usize> {
        self.placeholders
            .iter()
            .filter_map(|placeholder| placeholder.column)
            .collect()
    }

    /// 这个键在表格里没有对上的列。
    fn is_missing(&self, key: &str) -> bool {
        self.placeholders
            .iter()
            .any(|placeholder| placeholder.key == key && placeholder.column.is_none())
    }

    /// 这一行各列的字。表格里没有的列照占位符原样写（预览用；有这样的列时不生成）。
    fn values(&self, row: &Row) -> BTreeMap<String, String> {
        self.placeholders
            .iter()
            .map(|placeholder| {
                let value = match placeholder.column {
                    Some(index) => cell(row, index).to_owned(),
                    None => format!("{{{}}}", placeholder.name),
                };
                (placeholder.key.clone(), value)
            })
            .collect()
    }
}

/// 一个数据行要生成几张、有什么问题。
struct Plan<'t> {
    row: &'t Row,
    copies: u64,
    /// 件数、格子的问题。
    problems: Vec<String>,
    /// 组件查不过的：(序号, 组件, 原因)。
    failed: Vec<(u64, String, String)>,
    /// 用到的、这一行不能用的列。
    bad: BTreeSet<usize>,
    /// 这一行各列的字。
    values: template::Row,
    /// 这一行第一张的序号和 `{N}`。
    first: u64,
    total: u64,
}

impl Plan<'_> {
    fn has_problem(&self) -> bool {
        !self.problems.is_empty() || !self.failed.is_empty()
    }

    /// 第 `j` 张（从 0 起）。
    fn label(&self, j: u64, start: u64, step: u64) -> Label {
        Label {
            n: self.first.saturating_add(j.saturating_mul(step)),
            total: self.total,
            start,
            step,
            row: Some(Arc::clone(&self.values)),
            row_number: Some(self.row.number),
        }
    }
}

fn cell(row: &Row, column: usize) -> &str {
    row.cells.get(column).map_or("", String::as_str)
}

/// 用到的格子本身的毛病。
fn cell_problem(row: &Row, column: usize, letter: &str) -> Option<String> {
    row.flags
        .iter()
        .filter(|(at, _)| *at == column)
        .find_map(|(_, flag)| match flag {
            CellFlag::Error(code) => Some(format!("{letter} 列是公式错误（{code}）")),
            CellFlag::Imprecise => Some(format!(
                "{letter} 列的数超过 15 位，Excel 保存时后面的位数已经丢了；把这一列设成文本格式重新填"
            )),
            CellFlag::Clipped => Some(format!("{letter} 列内容太长，超过 {CELL_MAX_CHARS} 个字")),
            CellFlag::Merged => None,
        })
}

/// 引在话里的格子内容：换行换成空格，长的只引开头。
fn quoted(text: &str) -> String {
    let mut shown: String = text
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .take(QUOTED)
        .collect();
    if text.chars().count() > QUOTED {
        shown.push('…');
    }
    shown
}

/// 合计行里第一个有字的格子会写的字（归一以后：全角换半角、转小写、只留字母数字和汉字）。
const TOTAL_WORDS: [&str; 18] = [
    "grandtotals",
    "grandtotal",
    "subtotals",
    "subtotal",
    "totals",
    "gtotal",
    "total",
    "ttl",
    "总合计",
    "合计",
    "总计",
    "小计",
    "共计",
    "總合計",
    "合計",
    "總計",
    "小計",
    "共計",
];

/// 是不是合计行：这一行第一个有字的格子写的是“合计”“总计”“小计”“共计”“Total”“Sub-Total”“Grand Total”“TTL”
/// 这样的字——不分大小写、全角半角、简体繁体，空格、冒号、括号不算，“合计 (TOTAL)：”这样几个连着写的也算；后面
/// 还带着别的字的（“Total Care 洗发水”“合计箱数”）不算。
fn is_total_row(row: &Row) -> bool {
    let Some(first) = row.cells.iter().find(|cell| !cell.is_empty()) else {
        return false;
    };
    let word: String = first
        .chars()
        .map(|c| match c {
            '\u{FF01}'..='\u{FF5E}' => char::from_u32(u32::from(c) - 0xFEE0).unwrap_or(c),
            c => c,
        })
        .filter(|c| c.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect();
    !word.is_empty() && made_of_total_words(&word)
}

/// `word` 是不是 [`TOTAL_WORDS`] 里的词一个接一个拼成的。
fn made_of_total_words(word: &str) -> bool {
    // reachable[n]：前 n 个字节拼得出来。拼得出来的位置都是一个词的末尾，不会落在一个字的中间
    let mut reachable = vec![false; word.len() + 1];
    reachable[0] = true;
    for at in 0..word.len() {
        if !reachable[at] {
            continue;
        }
        for known in TOTAL_WORDS {
            if word[at..].starts_with(known) {
                reachable[at + known.len()] = true;
            }
        }
    }
    reachable[word.len()]
}

/// 组件查不过时，原因后面带上这一行填进去的字：光说“内容只能是英文字母”，还得回表格里找是哪一格。填进去是
/// 空的不带（原因本身就是“不能是空的”，哪一列空着另有提醒）。
fn with_content(message: String, filled: &str) -> String {
    if filled.trim().is_empty() {
        message
    } else {
        format!("{message}（填进去是“{}”）", quoted(filled))
    }
}

/// 件数那一格：非负整数，`12`、`12.0`、`1,200`、全角数字都认。
fn parse_quantity(text: &str, letter: &str) -> Result<u64, String> {
    let half: String = text
        .chars()
        .map(|c| match c {
            '\u{FF01}'..='\u{FF5E}' => char::from_u32(u32::from(c) - 0xFEE0).unwrap_or(c),
            c => c,
        })
        .collect();
    let trimmed = half.trim();
    if trimmed.is_empty() {
        return Err(format!("件数是空的（{letter} 列）"));
    }
    match non_negative(trimmed) {
        Some(number) => Ok(number),
        None if trimmed
            .strip_prefix('-')
            .is_some_and(|rest| non_negative(rest).is_some()) =>
        {
            Err(format!("件数不能是负数（{letter} 列是“{}”）", quoted(text)))
        }
        None => Err(format!(
            "件数要是 0 或正整数（{letter} 列是“{}”）",
            quoted(text)
        )),
    }
}

/// `12`、`12.0`、`1,200`。大到放不下的按最大的数算（反正超过张数上限）。
fn non_negative(text: &str) -> Option<u64> {
    let whole = match text.split_once('.') {
        Some((whole, zeros)) if !zeros.is_empty() && zeros.bytes().all(|b| b == b'0') => whole,
        Some(_) => return None,
        None => text,
    };
    let mut groups = whole.split(',');
    let first = groups.next()?;
    let grouped = whole.contains(',');
    if first.is_empty()
        || (grouped && first.len() > 3)
        || !first.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let mut digits = first.to_owned();
    for group in groups {
        if group.len() != 3 || !group.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        digits.push_str(group);
    }
    Some(digits.parse().unwrap_or(u64::MAX))
}

/// `firstRow`、`lastRow` 之间的数据行。
fn rows_in_range<'t>(
    table: &'t Table,
    options: &BatchTableOptions,
) -> Result<Vec<&'t Row>, BatchError> {
    let header = table.header_row;
    if options.first_row.is_some_and(|first| first <= header) {
        return Err(BatchError::Invalid(format!(
            "起始行要在表头（第 {header} 行）下面"
        )));
    }
    if let Some(last) = options.last_row {
        if last <= header {
            return Err(BatchError::Invalid(format!(
                "结束行要在表头（第 {header} 行）下面"
            )));
        }
        if options.first_row.is_some_and(|first| last < first) {
            return Err(BatchError::Invalid("结束行不能小于起始行".to_owned()));
        }
    }
    Ok(table
        .rows
        .iter()
        .filter(|row| {
            options.first_row.is_none_or(|first| row.number >= first)
                && options.last_row.is_none_or(|last| row.number <= last)
        })
        .collect())
}

/// 件数列的下标。
fn quantity_column(
    table: &Table,
    options: &BatchTableOptions,
) -> Result<Option<usize>, BatchError> {
    let Some(letter) = &options.quantity else {
        return Ok(None);
    };
    table
        .columns
        .iter()
        .position(|column| column.letter.eq_ignore_ascii_case(letter))
        .map(Some)
        .ok_or_else(|| BatchError::Invalid(format!("表格里没有 {} 列", quoted(letter))))
}

fn info(table: &Table) -> TableInfo {
    let count = |n: usize| u32::try_from(n).unwrap_or(u32::MAX);
    TableInfo {
        format: match table.format {
            Format::Xlsx => TableFormat::Xlsx,
            Format::Xls => TableFormat::Xls,
            Format::Text => TableFormat::Text,
        },
        sheets: table.sheets.clone(),
        sheet: table.sheet.clone(),
        header_row: table.header_row,
        columns: table
            .columns
            .iter()
            .map(|column| TableColumn {
                name: column.name.clone(),
                letter: column.letter.clone(),
            })
            .collect(),
        rows: count(table.rows.len()),
        last_row: table.rows.last().map_or(table.header_row, |row| row.number),
        truncated: table.truncated,
        garbled: table.garbled,
    }
}

/// 按表格生成前检查（见本模块开头）。`pages` 是模板的页（PDFium 的页序号，按显示的先后）。只读。
pub fn check_table(
    doc: &Document<'_>,
    pages: &[usize],
    table: &Table,
    options: &BatchTableOptions,
) -> Result<TableCheck, BatchError> {
    let template = read_template(doc, pages)?;
    let defaults = serial_defaults(&template);
    let start = options.start.unwrap_or(defaults.start);
    let step = options.step.unwrap_or(defaults.step);
    SerialBatch {
        total: 1,
        start,
        step,
    }
    .validate()?;
    // 合计行不算数据：不生成、不占号，只提醒
    let (totals, rows): (Vec<&Row>, Vec<&Row>) = rows_in_range(table, options)?
        .into_iter()
        .partition(|row| is_total_row(row));
    let quantity = quantity_column(table, options)?;
    let variables: Vec<(&TemplatePage, &Variable)> = template
        .iter()
        .flat_map(|page| page.variables.iter().map(move |variable| (page, variable)))
        .collect();
    let matching = Matching::of(table, &variables);
    let mut plans = plan_rows(table, &rows, quantity, &matching);
    let total_all = plans
        .iter()
        .fold(0u64, |sum, plan| sum.saturating_add(plan.copies));
    let too_many = total_all > u64::from(MAX_BATCH);
    // 序号：全票连续时一路数下去（跳过的行照样占号），每行重新编号时每行从起始值数起
    let per_row = options.numbering == BatchNumbering::PerRow && quantity.is_some();
    let mut before = 0u64;
    for plan in &mut plans {
        (plan.first, plan.total) = if per_row {
            (start, plan.copies)
        } else {
            (start.saturating_add(before.saturating_mul(step)), total_all)
        };
        before = before.saturating_add(plan.copies);
    }
    // 超过上限的不逐张查了：反正不能生成
    if !too_many {
        check_components(&mut plans, &variables, &matching, pages.len(), start, step)?;
    }

    let skipped = |plan: &Plan<'_>| options.skip && plan.has_problem();
    let generated: Vec<&Plan<'_>> = plans
        .iter()
        .filter(|plan| plan.copies > 0 && !skipped(plan))
        .collect();
    let labels = generated
        .iter()
        .fold(0u64, |sum, plan| sum.saturating_add(plan.copies));
    let skipped_rows = plans.iter().filter(|plan| skipped(plan)).count();
    let skipped_labels = plans
        .iter()
        .filter(|plan| skipped(plan))
        .fold(0u64, |sum, plan| sum.saturating_add(plan.copies));

    // 跳不过去的问题
    let mut blocking = Vec::new();
    let mut block = |component: String, message: String| {
        blocking.push(BatchTableProblem {
            row: None,
            n: None,
            component,
            message,
        });
    };
    for (_, variable) in variables.iter().filter(|(_, variable)| variable.too_new) {
        block(
            column_name(variable, pages.len()),
            too_new_message(&variable.spec),
        );
    }
    for placeholder in matching.placeholders.iter().filter(|p| p.column.is_none()) {
        block(
            String::new(),
            format!("模板里写了 {{{}}}，表格里没有这一列", placeholder.name),
        );
    }
    if table.truncated {
        block(
            String::new(),
            format!(
                "表格超过 {} 行，后面的没读；分成几份再生成",
                magpdf_table::ROWS_MAX
            ),
        );
    }
    if too_many {
        block(
            String::new(),
            format!(
                "一共要生成 {total_all} 张，超过了一次最多 {MAX_BATCH} 张；用起始行、结束行分几次生成"
            ),
        );
    } else if labels == 0 {
        let why = if rows.is_empty() {
            if !totals.is_empty() {
                "除了合计行，没有别的数据行"
            } else if options.first_row.is_none() && options.last_row.is_none() {
                "表格里没有数据行"
            } else {
                "起始行到结束行之间没有数据行"
            }
        } else if skipped_rows > 0 {
            "跳过有问题的行以后，一张也生成不出来"
        } else if quantity.is_some() && plans.iter().all(|plan| !plan.has_problem()) {
            "件数都是 0，一张也生成不出来"
        } else {
            "一张也生成不出来"
        };
        block(String::new(), why.to_owned());
    }

    let row_problem_count: usize = plans
        .iter()
        .map(|plan| plan.problems.len() + plan.failed.len())
        .sum();
    let problem_count = blocking.len() + row_problem_count;
    let ready = blocking.is_empty() && (row_problem_count == 0 || options.skip) && labels > 0;
    let mut problems = blocking;
    'rows: for plan in &plans {
        let whole = plan.problems.iter().map(|message| (None, "", message));
        let failed = plan
            .failed
            .iter()
            .map(|(n, component, message)| (Some(*n), component.as_str(), message));
        for (n, component, message) in whole.chain(failed) {
            if problems.len() >= MAX_LISTED {
                break 'rows;
            }
            problems.push(BatchTableProblem {
                row: Some(plan.row.number),
                n,
                component: component.to_owned(),
                message: message.clone(),
            });
        }
    }
    problems.truncate(MAX_LISTED);

    let preview = if too_many {
        Vec::new()
    } else {
        preview(&generated, &variables, labels, start, step)?
    };
    let data = BatchTableData {
        start,
        step,
        rows: if ready {
            let used: Vec<&str> = matching
                .placeholders
                .iter()
                .map(|placeholder| placeholder.key.as_str())
                .collect();
            generated
                .iter()
                .map(|plan| BatchTableDataRow {
                    row: plan.row.number,
                    first: plan.first,
                    // 就绪时总数不超过上限
                    copies: u32::try_from(plan.copies).unwrap_or(u32::MAX),
                    total: plan.total,
                    values: used
                        .iter()
                        .filter_map(|&key| {
                            let value = plan.values.get(key)?;
                            Some((key.to_owned(), value.clone()))
                        })
                        .collect(),
                })
                .collect()
        } else {
            Vec::new()
        },
    };
    let count = |n: u64| u32::try_from(n).unwrap_or(u32::MAX);
    let result = BatchTableResult {
        table: info(table),
        start,
        step,
        pages: count(pages.len() as u64),
        placeholders: matching
            .placeholders
            .iter()
            .map(|placeholder| BatchPlaceholder {
                name: placeholder.name.clone(),
                column: placeholder
                    .column
                    .and_then(|index| table.columns.get(index))
                    .map(|column| column.letter.clone()),
            })
            .collect(),
        columns: variables
            .iter()
            .map(|(_, variable)| column_name(variable, pages.len()))
            .collect(),
        labels: count(labels),
        rows: count(generated.len() as u64),
        skipped_rows: count(skipped_rows as u64),
        skipped_labels: count(skipped_labels),
        preview,
        problems,
        problem_count: count(problem_count as u64),
        ready,
        notes: notes(table, &plans, &totals, quantity, &matching),
    };
    Ok(TableCheck { result, data })
}

/// 每一行的张数、件数和格子的问题。
fn plan_rows<'t>(
    table: &Table,
    rows: &[&'t Row],
    quantity: Option<usize>,
    matching: &Matching,
) -> Vec<Plan<'t>> {
    let used = matching.used_columns();
    let letter = |index: usize| {
        table
            .columns
            .get(index)
            .map_or("", |column| column.letter.as_str())
    };
    rows.iter()
        .map(|&row| {
            let mut problems = Vec::new();
            let mut bad = BTreeSet::new();
            let copies = match quantity {
                None => 1,
                Some(index) => match cell_problem(row, index, letter(index)) {
                    Some(message) => {
                        problems.push(message);
                        bad.insert(index);
                        0
                    }
                    None => {
                        parse_quantity(cell(row, index), letter(index)).unwrap_or_else(|message| {
                            problems.push(message);
                            0
                        })
                    }
                },
            };
            for &index in &used {
                // 件数列的毛病上面说过了
                if Some(index) != quantity
                    && let Some(message) = cell_problem(row, index, letter(index))
                {
                    problems.push(message);
                    bad.insert(index);
                }
            }
            Plan {
                row,
                copies,
                problems,
                failed: Vec::new(),
                bad,
                values: Arc::new(matching.values(row)),
                first: 0,
                total: 0,
            }
        })
        .collect()
}

/// 换上每一行的字，逐个查组件（[`crate::component::ComponentSpec::check_drawable`]）。用了 `{n}`、`{N}` 的组件（和
/// 序号组件）每张查，别的每行查一次；同一行同一个组件一样的问题只记一次。
fn check_components(
    plans: &mut [Plan<'_>],
    variables: &[(&TemplatePage, &Variable)],
    matching: &Matching,
    pages: usize,
    start: u64,
    step: u64,
) -> Result<(), BatchError> {
    // 缺列的组件换不出来：缺列已经是跳不过去的问题
    let checked: Vec<bool> = matching
        .keys
        .iter()
        .zip(variables)
        .map(|(keys, (_, variable))| {
            !variable.too_new && !keys.iter().any(|key| matching.is_missing(key))
        })
        .collect();
    let columns: Vec<Vec<usize>> = matching
        .keys
        .iter()
        .map(|keys| {
            keys.iter()
                .filter_map(|key| {
                    matching
                        .placeholders
                        .iter()
                        .find(|placeholder| &placeholder.key == key)
                        .and_then(|placeholder| placeholder.column)
                })
                .collect()
        })
        .collect();
    for plan in plans {
        let mut seen = BTreeSet::new();
        for j in 0..plan.copies {
            let label = plan.label(j, start, step);
            for (at, &(page, variable)) in variables.iter().enumerate() {
                let spec = &variable.spec;
                let per_label = spec.kind == ComponentKind::Serial || spec.uses_placeholders();
                if (j > 0 && !per_label)
                    || !checked.get(at).copied().unwrap_or_default()
                    || columns
                        .get(at)
                        .is_some_and(|used| used.iter().any(|index| plan.bad.contains(index)))
                {
                    continue;
                }
                let (made, filled) = label_spec(spec, &label, page.pad).map_err(missing_column)?;
                if let Err(problem) = made.check_drawable()
                    && seen.insert((at, problem.message.clone()))
                {
                    plan.failed.push((
                        label.n,
                        column_name(variable, pages),
                        with_content(problem.message, &filled),
                    ));
                }
            }
        }
    }
    Ok(())
}

/// 要生成的前 3 张和最后一张。
fn preview(
    generated: &[&Plan<'_>],
    variables: &[(&TemplatePage, &Variable)],
    labels: u64,
    start: u64,
    step: u64,
) -> Result<Vec<BatchTablePreviewRow>, BatchError> {
    let wanted: BTreeSet<u64> = [0, 1, 2, labels.saturating_sub(1)]
        .into_iter()
        .filter(|&k| k < labels)
        .collect();
    let mut rows = Vec::new();
    let mut before = 0;
    for plan in generated {
        for &k in wanted.range(before..before + plan.copies) {
            let label = plan.label(k - before, start, step);
            let values = variables
                .iter()
                .map(|&(page, variable)| {
                    label_spec(&variable.spec, &label, page.pad)
                        .map(|(_, text)| text)
                        .map_err(missing_column)
                })
                .collect::<Result<_, _>>()?;
            rows.push(BatchTablePreviewRow {
                row: plan.row.number,
                n: label.n,
                values,
            });
        }
        before += plan.copies;
    }
    Ok(rows)
}

/// 几行的行号写成“第 3、4 行”，多于 [`MAX_ROWS_NAMED`] 个时写前几个加“等 N 行”。
fn rows_named(numbers: &[u32]) -> String {
    let listed: Vec<String> = numbers
        .iter()
        .take(MAX_ROWS_NAMED)
        .map(u32::to_string)
        .collect();
    if numbers.len() > MAX_ROWS_NAMED {
        format!("第 {} 等 {} 行", listed.join("、"), numbers.len())
    } else {
        format!("第 {} 行", listed.join("、"))
    }
}

/// 只提醒、不挡的话，最多 [`MAX_NOTES`] 条。`totals` 是没算进来的合计行，排在最前面说。
fn notes(
    table: &Table,
    plans: &[Plan<'_>],
    totals: &[&Row],
    quantity: Option<usize>,
    matching: &Matching,
) -> Vec<String> {
    let mut notes = Vec::new();
    if !totals.is_empty() {
        let numbers: Vec<u32> = totals.iter().map(|row| row.number).collect();
        notes.push(format!("{}是合计行，没有算进来", rows_named(&numbers)));
    }
    for index in matching.used_columns() {
        let Some(column) = table.columns.get(index) else {
            continue;
        };
        let empty: Vec<u32> = plans
            .iter()
            .filter(|plan| plan.copies > 0 && !plan.bad.contains(&index))
            .filter(|plan| cell(plan.row, index).is_empty())
            .map(|plan| plan.row.number)
            .collect();
        if empty.is_empty() {
            continue;
        }
        notes.push(format!(
            "“{}”这一列有 {} 格是空的（{}）",
            column.name,
            empty.len(),
            rows_named(&empty)
        ));
    }
    for (name, count, letter) in &matching.duplicates {
        let count = if *count == 2 {
            "两".to_owned()
        } else {
            format!(" {count} ")
        };
        notes.push(format!(
            "有{count}列都叫“{name}”，用的是前面那一列（{letter} 列）"
        ));
    }
    if let Some(index) = quantity
        && let Some(column) = table.columns.get(index)
        && plans.iter().any(|plan| {
            plan.row
                .flags
                .iter()
                .any(|(at, flag)| *at == index && *flag == CellFlag::Merged)
        })
    {
        notes.push(format!(
            "件数列（{} 列）里有合并的格子，合并范围里的每一行都按这个数生成，看看是不是算重了",
            column.letter
        ));
    }
    notes.truncate(MAX_NOTES);
    notes
}

/// 照 `batch.prepareTable` 写的数据生成（任务进程里）。`source` 是模板。数据不对（超过张数上限、缺了模板里用到的
/// 列）时停下报错。进度和按序号一样按张报。
pub fn generate_table(
    lib: &Library,
    source: Vec<u8>,
    data: &BatchTableData,
    progress: impl FnMut(u32, u32) -> bool,
) -> Result<Generated, BatchError> {
    let total: u64 = data.rows.iter().map(|row| u64::from(row.copies)).sum();
    if total == 0 || total > u64::from(MAX_BATCH) {
        return Err(BatchError::Invalid(format!("一次要生成 1–{MAX_BATCH} 张")));
    }
    // 序号组件记的起始值是选的那个：开头几行被跳过时，第一张的序号比它大
    let start = data.start;
    SerialBatch {
        total: 1,
        start,
        step: data.step,
    }
    .validate()?;
    let mut labels = Vec::new();
    for row in &data.rows {
        let values: template::Row = Arc::new(row.values.clone());
        for j in 0..row.copies {
            labels.push(Label {
                n: row
                    .first
                    .saturating_add(u64::from(j).saturating_mul(data.step)),
                total: row.total,
                start,
                step: data.step,
                row: Some(Arc::clone(&values)),
                row_number: Some(row.row),
            });
        }
    }
    generate_labels(lib, source, &labels, progress)
}

#[cfg(test)]
mod tests {
    use magpdf_ipc::messages::BarcodeReadProblem;
    use magpdf_print::barcode::inspect;
    use magpdf_table::Column;
    use pdfium_sys::Page;

    use super::*;
    use crate::component::{ComponentSpec, OwnedValue};
    use crate::edit::Session;

    fn table(header: &[&str], rows: &[&[&str]]) -> Table {
        Table {
            format: Format::Xlsx,
            sheets: vec!["装箱单".to_owned()],
            sheet: "装箱单".to_owned(),
            header_row: 1,
            columns: (b'A'..)
                .zip(header)
                .map(|(letter, name)| Column {
                    name: (*name).to_owned(),
                    letter: char::from(letter).to_string(),
                })
                .collect(),
            rows: (2..)
                .zip(rows)
                .map(|(number, cells)| Row {
                    number,
                    cells: cells.iter().map(|cell| (*cell).to_owned()).collect(),
                    flags: Vec::new(),
                })
                .collect(),
            truncated: false,
            garbled: false,
        }
    }

    fn spec(kind: ComponentKind, content: &str) -> ComponentSpec {
        let size = match kind {
            ComponentKind::Text | ComponentKind::Serial => 10.0,
            _ => kind.default_size(),
        };
        ComponentSpec {
            kind,
            content: content.to_owned(),
            size,
            ec_level: None,
            color: None,
            border: None,
            date_format: None,
            checkbox: None,
            extra: Default::default(),
        }
    }

    /// 一页或几页 283×200 的模板：`pages[i]` 是第 i 页上的组件和位置。
    fn with_template(
        pages: &[&[(ComponentSpec, (f32, f32))]],
        f: impl FnOnce(&Library, &mut Session<'_>),
    ) {
        let _guard = crate::pdfium_lock::lock();
        let lib = Library::init().expect("PDFium");
        let mut session = Session::create(&lib).expect("空文档");
        for (index, components) in pages.iter().enumerate() {
            session.add_blank_page(283.0, 200.0).expect("空白页");
            for (spec, at) in *components {
                session
                    .place_component(index, spec, *at)
                    .unwrap_or_else(|error| panic!("放 {:?}：{error}", spec.content));
            }
        }
        f(&lib, &mut session);
    }

    fn check(session: &Session<'_>, table: &Table, options: &BatchTableOptions) -> TableCheck {
        check_table(session.document(), session.pages(), table, options).unwrap()
    }

    fn messages(problems: &[BatchTableProblem]) -> Vec<(Option<u32>, Option<u64>, &str, &str)> {
        problems
            .iter()
            .map(|p| (p.row, p.n, p.component.as_str(), p.message.as_str()))
            .collect()
    }

    fn page_text(page: &Page<'_>) -> String {
        let chars = page.text().unwrap();
        let all: String = (0..chars.char_count())
            .filter_map(|index| chars.unicode(index).and_then(char::from_u32))
            .collect();
        all.split_whitespace().collect::<Vec<_>>().join(" ")
    }

    /// 一页上各个条码组件读出来的内容；和组件参数对不上的另给。
    fn barcodes(
        session: &mut Session<'_>,
        page: usize,
    ) -> Vec<(ComponentKind, String, Vec<BarcodeReadProblem>)> {
        let objects = session.objects(page).unwrap();
        objects
            .iter()
            .filter_map(|object| {
                let kind = object.component.as_ref()?.kind;
                if !kind.is_barcode() {
                    return None;
                }
                let (index, subject) = session.barcode_subject(object.id).unwrap();
                let geometry = session.document().page_geometry(index).unwrap();
                let m = geometry.display_matrix().unwrap();
                let display = [m.a, m.b, m.c, m.d, m.e, m.f].map(f64::from);
                let loaded = session.document().load_page(index).unwrap();
                let found = inspect(&loaded, display, &subject).unwrap();
                let text = found
                    .barcodes
                    .first()
                    .map(|barcode| barcode.text.clone())
                    .unwrap_or_default();
                Some((kind, text, found.checks.unwrap_or_default()))
            })
            .collect()
    }

    #[test]
    fn quantities_are_read_the_way_people_type_them() {
        for (text, number) in [
            ("12", 12),
            ("12.0", 12),
            ("12.00", 12),
            ("1,200", 1200),
            ("10,000", 10_000),
            ("１，２００", 1200),
            ("　７　", 7),
            ("0", 0),
            ("007", 7),
        ] {
            assert_eq!(parse_quantity(text, "C"), Ok(number), "{text}");
        }
        assert_eq!(
            parse_quantity("99999999999999999999", "C"),
            Ok(u64::MAX),
            "放不下的按最大的数算"
        );
        for (text, message) in [
            ("", "件数是空的（C 列）"),
            ("  ", "件数是空的（C 列）"),
            ("-3", "件数不能是负数（C 列是“-3”）"),
            ("1.5", "件数要是 0 或正整数（C 列是“1.5”）"),
            ("12箱", "件数要是 0 或正整数（C 列是“12箱”）"),
            ("12.", "件数要是 0 或正整数（C 列是“12.”）"),
            ("1,20", "件数要是 0 或正整数（C 列是“1,20”）"),
            ("1200,000", "件数要是 0 或正整数（C 列是“1200,000”）"),
            (",1", "件数要是 0 或正整数（C 列是“,1”）"),
            ("+1", "件数要是 0 或正整数（C 列是“+1”）"),
            ("a\nb", "件数要是 0 或正整数（C 列是“a b”）"),
        ] {
            assert_eq!(parse_quantity(text, "C"), Err(message.to_owned()), "{text}");
        }
    }

    #[test]
    fn the_column_names_of_every_template_page_are_listed_once_by_key() {
        let template: &[&[(ComponentSpec, (f32, f32))]] = &[
            &[
                (
                    spec(ComponentKind::Text, "PO: {po号} {{不是列}}"),
                    (20.0, 180.0),
                ),
                (spec(ComponentKind::Code128, "{箱号}"), (20.0, 120.0)),
                (spec(ComponentKind::Text, "固定的字"), (20.0, 60.0)),
            ],
            &[(
                spec(ComponentKind::Text, "{ＰＯ 号}-{n}/{N}"),
                (20.0, 180.0),
            )],
        ];
        with_template(template, |_, session| {
            let columns = template_columns(session.document(), session.pages()).unwrap();
            assert_eq!(columns, TemplateColumns::new(["箱号", "PO 号"]));
            assert!(columns.contains(" Po 号 "));
            assert!(!columns.contains("目的港") && !columns.contains("n"));
            // 一个列名都没写
            let plain = template_columns(session.document(), &[]).unwrap();
            assert!(plain.is_empty());
        });
    }

    #[test]
    fn columns_are_matched_by_key_and_missing_ones_block() {
        let template: &[&[(ComponentSpec, (f32, f32))]] = &[
            &[
                (spec(ComponentKind::Text, "PO: {po号}"), (20.0, 180.0)),
                (
                    spec(ComponentKind::Text, "{ PO 号 } {目的港}"),
                    (20.0, 160.0),
                ),
                (spec(ComponentKind::Code128, "{箱号}"), (20.0, 120.0)),
            ],
            &[(spec(ComponentKind::Text, "{ＰＯ号}-{n}"), (20.0, 180.0))],
        ];
        with_template(template, |_, session| {
            // “PO 号”有两列：用前面那一列；“备注”重名但没用到，不提
            let mut table = table(
                &["PO 号", "箱号", "po号", "备注", "备注"],
                &[&["A1", "CT1", "B1", "", ""], &["A2", "", "B2", "", ""]],
            );
            table.truncated = true;
            let report = check(session, &table, &BatchTableOptions::default());
            let result = report.result;
            assert_eq!(
                result.placeholders,
                [("po号", Some("A")), ("目的港", None), ("箱号", Some("B"))].map(
                    |(name, column)| BatchPlaceholder {
                        name: name.to_owned(),
                        column: column.map(str::to_owned),
                    }
                )
            );
            assert_eq!(
                result.columns,
                [
                    "第 1 页 文本",
                    "第 1 页 文本",
                    "第 1 页 Code 128",
                    "第 2 页 文本"
                ]
            );
            assert_eq!(
                messages(&result.problems),
                [
                    (None, None, "", "模板里写了 {目的港}，表格里没有这一列"),
                    (
                        None,
                        None,
                        "",
                        "表格超过 20000 行，后面的没读；分成几份再生成"
                    ),
                    (Some(3), Some(2), "第 1 页 Code 128", "内容不能是空的"),
                ]
            );
            assert!(!result.ready);
            assert_eq!((result.labels, result.rows), (2, 2));
            assert_eq!(
                result.notes,
                [
                    "“箱号”这一列有 1 格是空的（第 3 行）",
                    "有两列都叫“PO 号”，用的是前面那一列（A 列）"
                ]
            );
            assert_eq!(
                result.preview[0].values,
                ["PO: A1", "A1 {目的港}", "CT1", "A1-1"]
            );
            assert!(report.data.rows.is_empty(), "不能生成时不给数据");
        });
    }

    #[test]
    fn quantities_and_cells_make_row_problems_that_can_be_skipped() {
        let template: &[&[(ComponentSpec, (f32, f32))]] = &[&[
            (spec(ComponentKind::Serial, "C/NO. {n}/{N}"), (20.0, 180.0)),
            (spec(ComponentKind::Text, "PO: {PO号}"), (20.0, 150.0)),
            (spec(ComponentKind::Code128, "{箱号}"), (20.0, 120.0)),
        ]];
        with_template(template, |_, session| {
            let mut table = table(
                &["PO号", "箱号", "件数"],
                &[
                    &["P-1", "CT001", "2"],
                    &["P-2", "CT002", "0"],
                    &["P-3", "中文箱号", "1"],
                    &["P-4", "CT004", "两箱"],
                    &["", "CT005", "3"],
                    &["P-6", "CT006", "1"],
                    &["P-7", "CT007", "1"],
                    &["P-8", "CT008", "1"],
                ],
            );
            table.rows[5].flags = vec![(0, CellFlag::Error("#N/A".to_owned()))];
            table.rows[5].cells[0] = String::new();
            table.rows[6].flags = vec![(1, CellFlag::Imprecise), (2, CellFlag::Merged)];
            table.rows[7].flags = vec![(0, CellFlag::Clipped)];
            let options = BatchTableOptions {
                quantity: Some("c".to_owned()),
                ..BatchTableOptions::default()
            };
            let result = check(session, &table, &options).result;
            let problems = [
                (
                    Some(4),
                    Some(3),
                    "Code 128",
                    "内容只能是英文字母、数字和常见符号（ASCII 32–126）（填进去是“中文箱号”）",
                ),
                (Some(5), None, "", "件数要是 0 或正整数（C 列是“两箱”）"),
                (Some(7), None, "", "A 列是公式错误（#N/A）"),
                (
                    Some(8),
                    None,
                    "",
                    "B 列的数超过 15 位，Excel 保存时后面的位数已经丢了；把这一列设成文本格式重新填",
                ),
                (Some(9), None, "", "A 列内容太长，超过 2000 个字"),
            ];
            assert_eq!(messages(&result.problems), problems);
            assert_eq!(result.problem_count, 5);
            assert!(!result.ready);
            assert_eq!((result.labels, result.rows), (9, 6));
            assert_eq!((result.skipped_rows, result.skipped_labels), (0, 0));
            assert_eq!(
                result.notes,
                [
                    "“PO号”这一列有 1 格是空的（第 6 行）",
                    "件数列（C 列）里有合并的格子，合并范围里的每一行都按这个数生成，看看是不是算重了"
                ]
            );

            // 跳过有问题的行：它们的号照样占着，{N} 还是总张数
            let skip = BatchTableOptions {
                skip: true,
                start: Some(10),
                step: Some(2),
                ..options.clone()
            };
            let report = check(session, &table, &skip);
            let result = report.result;
            assert!(result.ready);
            assert_eq!((result.labels, result.rows), (5, 2));
            assert_eq!((result.skipped_rows, result.skipped_labels), (5, 4));
            assert_eq!(result.problem_count, 5, "跳过的问题照样列着");
            let preview: Vec<(u32, u64, &str)> = result
                .preview
                .iter()
                .map(|row| (row.row, row.n, row.values[0].as_str()))
                .collect();
            assert_eq!(
                preview,
                [
                    (2, 10, "C/NO. 10/9"),
                    (2, 12, "C/NO. 12/9"),
                    (6, 16, "C/NO. 16/9"),
                    (6, 20, "C/NO. 20/9"),
                ]
            );
            let rows: Vec<(u32, u64, u32, u64)> = report
                .data
                .rows
                .iter()
                .map(|row| (row.row, row.first, row.copies, row.total))
                .collect();
            assert_eq!(rows, [(2, 10, 2, 9), (6, 16, 3, 9)]);
            assert_eq!((report.data.start, report.data.step), (10, 2));
            assert_eq!(
                report.data.rows[0].values,
                [("po号", "P-1"), ("箱号", "CT001")]
                    .map(|(key, value)| (key.to_owned(), value.to_owned()))
                    .into()
            );

            // 每行重新编号
            let per_row = BatchTableOptions {
                numbering: BatchNumbering::PerRow,
                skip: true,
                ..options
            };
            let report = check(session, &table, &per_row);
            let preview: Vec<(u32, u64, &str)> = report
                .result
                .preview
                .iter()
                .map(|row| (row.row, row.n, row.values[0].as_str()))
                .collect();
            assert_eq!(
                preview,
                [
                    (2, 1, "C/NO. 1/2"),
                    (2, 2, "C/NO. 2/2"),
                    (6, 1, "C/NO. 1/3"),
                    (6, 3, "C/NO. 3/3"),
                ]
            );
        });
    }

    #[test]
    fn total_rows_are_told_from_data_rows_by_their_first_cell() {
        let row = |cells: &[&str]| Row {
            number: 9,
            cells: cells.iter().map(|cell| (*cell).to_owned()).collect(),
            flags: Vec::new(),
        };
        for first in [
            "合计",
            "合 计：",
            "总计",
            "小计",
            "共计:",
            "总合计",
            "Total",
            "TOTAL:",
            "ＴＯＴＡＬ",
            "Totals",
            "Sub-Total",
            "SUB TOTAL",
            "Grand Total:",
            "G.TOTAL",
            "TTL",
            "合计 (TOTAL)：",
            "总计\nTotal",
            "Sub-Totals",
            "Grand Totals:",
            // 拆成“total”“subtotal”，不是“totals”加剩下的
            "Total / Subtotal",
            "合計",
            "總計：",
            "小計",
        ] {
            assert!(is_total_row(&row(&[first, "", "12"])), "{first:?}");
            // 前面空着几格也一样
            assert!(is_total_row(&row(&["", "", first, "12"])), "{first:?}");
        }
        // 看的是第一个有字的格子，后面的格子里有“合计”不算
        for first in [
            "：",
            "PO-1001",
            "合计箱数",
            "Total Care 洗发水",
            "TOTALLY",
            "Total 50 CTNS",
            "制单：张三",
            "12",
        ] {
            assert!(!is_total_row(&row(&[first, "合计", "12"])), "{first:?}");
        }
        assert!(!is_total_row(&row(&["", "", ""])));
    }

    #[test]
    fn total_rows_are_left_out_and_said_so() {
        let template: &[&[(ComponentSpec, (f32, f32))]] = &[&[
            (spec(ComponentKind::Serial, "C/NO. {n}/{N}"), (20.0, 180.0)),
            (spec(ComponentKind::Text, "PO: {PO号}"), (20.0, 150.0)),
        ]];
        with_template(template, |_, session| {
            // 装箱单的样子：两段货各有小计，最后是合计；件数列里它们是算好的数
            let table = table(
                &["PO号", "箱号", "件数"],
                &[
                    &["P-1", "CT001", "2"],
                    &["P-2", "CT002", "3"],
                    &["小计", "", "5"],
                    &["P-3", "CT003", "1"],
                    &["", "Sub Total:", "1"],
                    &["合计 TOTAL：", "", "6"],
                    &["制单：张三", "", ""],
                ],
            );
            let options = BatchTableOptions {
                quantity: Some("C".to_owned()),
                last_row: Some(7),
                ..BatchTableOptions::default()
            };
            let report = check(session, &table, &options);
            let result = &report.result;
            assert!(result.ready, "{:?}", result.problems);
            // 不生成、不占号：一共 6 张，不是 18 张
            assert_eq!((result.labels, result.rows), (6, 3));
            assert_eq!((result.skipped_rows, result.skipped_labels), (0, 0));
            assert_eq!(result.notes, ["第 4、6、7 行是合计行，没有算进来"]);
            let preview: Vec<(u32, &str)> = result
                .preview
                .iter()
                .map(|row| (row.row, row.values[0].as_str()))
                .collect();
            assert_eq!(
                preview,
                [
                    (2, "C/NO. 1/6"),
                    (2, "C/NO. 2/6"),
                    (3, "C/NO. 3/6"),
                    (5, "C/NO. 6/6"),
                ]
            );
            let rows: Vec<(u32, u64, u32)> = report
                .data
                .rows
                .iter()
                .map(|row| (row.row, row.first, row.copies))
                .collect();
            assert_eq!(rows, [(2, 1, 2), (3, 3, 3), (5, 6, 1)]);
            // 表格什么样照实说：数据行还是 7 行
            assert_eq!(result.table.rows, 7);

            // 每行一张时也不算；签字栏那一行还在（它不是合计行），预览的最后一张看得出来
            let plain = check(session, &table, &BatchTableOptions::default()).result;
            assert_eq!((plain.labels, plain.rows), (4, 4));
            assert_eq!(plain.notes[0], "第 4、6、7 行是合计行，没有算进来");
            assert_eq!(plain.preview.last().unwrap().values[1], "PO: 制单：张三");

            // 范围里只有合计行
            let only = BatchTableOptions {
                first_row: Some(7),
                last_row: Some(7),
                ..BatchTableOptions::default()
            };
            let result = check(session, &table, &only).result;
            assert!(!result.ready);
            assert_eq!(
                messages(&result.problems),
                [(None, None, "", "除了合计行，没有别的数据行")]
            );
        });
    }

    #[test]
    fn a_component_that_fails_says_what_was_filled_in() {
        let template: &[&[(ComponentSpec, (f32, f32))]] = &[&[
            (spec(ComponentKind::Code128, "{PO号}-{箱号}"), (20.0, 150.0)),
            (spec(ComponentKind::Ean13, "{条码}"), (150.0, 100.0)),
        ]];
        with_template(template, |_, session| {
            let long = "很长的中文箱号".repeat(5);
            let table = table(
                &["PO号", "箱号", "条码"],
                &[
                    &["P-1", "箱五", "690123456789"],
                    &["P-2", long.as_str(), "690123456789"],
                    &["P-3", "CT3", ""],
                ],
            );
            let result = check(session, &table, &BatchTableOptions::default()).result;
            let problems = messages(&result.problems);
            assert_eq!(
                problems[0],
                (
                    Some(2),
                    Some(1),
                    "Code 128",
                    "内容只能是英文字母、数字和常见符号（ASCII 32–126）（填进去是“P-1-箱五”）"
                )
            );
            // 长的只引开头 20 个字
            assert_eq!(
                problems[1].3,
                "内容只能是英文字母、数字和常见符号（ASCII 32–126）（填进去是“P-2-很长的中文箱号很长的中文箱号很长…”）"
            );
            // 填进去是空的：不带
            let (row, _, component, message) = problems[2];
            assert_eq!((row, component), (Some(4), "EAN-13"));
            assert!(!message.contains("填进去"), "{message}");
        });
    }

    #[test]
    fn options_that_make_no_sense_are_refused() {
        let template: &[&[(ComponentSpec, (f32, f32))]] =
            &[&[(spec(ComponentKind::Text, "{PO号}"), (20.0, 180.0))]];
        with_template(template, |_, session| {
            let table = table(&["PO号"], &[&["A"], &["B"], &["C"]]);
            let options = BatchTableOptions::default();
            for (bad, message) in [
                (
                    BatchTableOptions {
                        first_row: Some(1),
                        ..options.clone()
                    },
                    "起始行要在表头（第 1 行）下面",
                ),
                (
                    BatchTableOptions {
                        last_row: Some(1),
                        ..options.clone()
                    },
                    "结束行要在表头（第 1 行）下面",
                ),
                (
                    BatchTableOptions {
                        first_row: Some(4),
                        last_row: Some(3),
                        ..options.clone()
                    },
                    "结束行不能小于起始行",
                ),
                (
                    BatchTableOptions {
                        quantity: Some("Z".to_owned()),
                        ..options.clone()
                    },
                    "表格里没有 Z 列",
                ),
                (
                    BatchTableOptions {
                        step: Some(0),
                        ..options.clone()
                    },
                    "步长要在 1–9999 之间",
                ),
                (
                    BatchTableOptions {
                        start: Some(100_000_000),
                        ..options.clone()
                    },
                    "起始值要在 0–99999999 之间",
                ),
            ] {
                let error =
                    check_table(session.document(), session.pages(), &table, &bad).unwrap_err();
                assert_eq!(error.to_string(), message);
            }

            let ranged = BatchTableOptions {
                first_row: Some(3),
                last_row: Some(3),
                ..options.clone()
            };
            let result = check(session, &table, &ranged).result;
            assert_eq!((result.labels, result.rows), (1, 1));
            assert_eq!(result.preview[0].values, ["B"]);
            assert_eq!(result.table.rows, 3, "表格信息不受范围影响");
            assert_eq!(result.table.last_row, 4);

            let empty = BatchTableOptions {
                first_row: Some(10),
                ..options
            };
            let result = check(session, &table, &empty).result;
            assert_eq!(
                messages(&result.problems),
                [(None, None, "", "起始行到结束行之间没有数据行")]
            );
            assert!(!result.ready);
        });
    }

    #[test]
    fn more_labels_than_the_limit_block_and_nothing_left_blocks() {
        let template: &[&[(ComponentSpec, (f32, f32))]] =
            &[&[(spec(ComponentKind::Text, "{PO号} {n}"), (20.0, 180.0))]];
        with_template(template, |_, session| {
            let options = BatchTableOptions {
                quantity: Some("B".to_owned()),
                ..BatchTableOptions::default()
            };
            let many = table(&["PO号", "件数"], &[&["A", "9999"], &["B", "2"]]);
            let result = check(session, &many, &options).result;
            assert_eq!(result.labels, 10_001);
            assert_eq!(
                messages(&result.problems),
                [(
                    None,
                    None,
                    "",
                    "一共要生成 10001 张，超过了一次最多 10000 张；用起始行、结束行分几次生成"
                )]
            );
            assert!(result.preview.is_empty());
            assert!(!result.ready);

            let none = table(&["PO号", "件数"], &[&["A", "0"], &["B", "0"]]);
            let result = check(session, &none, &options).result;
            assert_eq!(
                messages(&result.problems),
                [(None, None, "", "件数都是 0，一张也生成不出来")]
            );

            let bad = table(&["PO号", "件数"], &[&["A", "x"]]);
            let skip = BatchTableOptions {
                skip: true,
                ..options
            };
            let result = check(session, &bad, &skip).result;
            assert_eq!(
                messages(&result.problems),
                [
                    (None, None, "", "跳过有问题的行以后，一张也生成不出来"),
                    (Some(2), None, "", "件数要是 0 或正整数（B 列是“x”）"),
                ]
            );
            assert!(!result.ready);
            assert_eq!((result.skipped_rows, result.skipped_labels), (1, 0));
        });
    }

    #[test]
    fn barcodes_with_column_placeholders_show_a_sample_until_filled() {
        let kinds = [
            ComponentKind::Code128,
            ComponentKind::Qr,
            ComponentKind::Gs1128,
            ComponentKind::Code39,
            ComponentKind::Ean13,
            ComponentKind::UpcA,
            ComponentKind::Itf14,
            ComponentKind::DataMatrix,
            ComponentKind::Pdf417,
        ];
        for kind in kinds {
            let mut specs = vec![spec(kind, "{条码}")];
            if kind == ComponentKind::DataMatrix {
                specs.push(ComponentSpec {
                    extra: [("gs1".to_owned(), OwnedValue::Bool(true))].into(),
                    ..spec(kind, "(01){GTIN}")
                });
            }
            for spec in specs {
                let template: &[&[(ComponentSpec, (f32, f32))]] =
                    &[&[(spec.clone(), (20.0, 190.0))]];
                with_template(template, |_, session| {
                    spec.check_drawable().unwrap();
                    let found = barcodes(session, 0);
                    let sample = if spec.extra_bool("gs1") {
                        magpdf_components::params::GS1_128.text_default("content")
                    } else {
                        kind.def().text_default("content")
                    };
                    let [(_, text, problems)] = &found[..] else {
                        panic!("{found:?}");
                    };
                    assert!(problems.is_empty(), "{kind:?}: {problems:?}");
                    // GS1 读出来的写法和模板写法一样带括号；EAN、UPC、ITF 的示例带着校验位
                    assert_eq!(Some(text.as_str()), sample, "{kind:?}");
                });
            }
        }
    }

    /// 两页的模板、两种编号：每一张的文字、条码读出来的内容、序号组件记的参数都照表格。
    #[test]
    fn generate_table_writes_every_label_with_the_values_of_its_row() {
        let template: &[&[(ComponentSpec, (f32, f32))]] = &[
            &[
                (
                    spec(ComponentKind::Serial, "NO.{n}/{N} {PO号}"),
                    (20.0, 185.0),
                ),
                (spec(ComponentKind::Text, "PO: {PO号}"), (20.0, 165.0)),
                (spec(ComponentKind::Code128, "{箱号}"), (20.0, 150.0)),
                (spec(ComponentKind::Ean13, "{条码}"), (150.0, 100.0)),
                (spec(ComponentKind::Text, "FIXED HEADER"), (20.0, 30.0)),
            ],
            &[(spec(ComponentKind::Text, "SIDE {箱号} {n}"), (20.0, 180.0))],
        ];
        with_template(template, |lib, session| {
            let table = table(
                &["PO号", "箱号", "件数", "条码"],
                &[
                    &["P-{1}", "CT001", "2", "690123456789"],
                    &["P-2", "CT002", "0", "690123456789"],
                    &["P-3", "中文", "1", "690123456789"],
                    &["P-4", "CT004", "3", "400638133393"],
                ],
            );
            let source = session.extract_pages(session.pages()).unwrap();
            for numbering in [BatchNumbering::Continuous, BatchNumbering::PerRow] {
                let options = BatchTableOptions {
                    quantity: Some("C".to_owned()),
                    skip: true,
                    numbering,
                    ..BatchTableOptions::default()
                };
                let report = check(session, &table, &options);
                assert!(report.result.ready, "{:?}", report.result.problems);
                let mut seen = Vec::new();
                let generated = generate_table(lib, source.clone(), &report.data, |done, total| {
                    seen.push((done, total));
                    true
                })
                .unwrap();
                assert_eq!(seen, (1..=5).map(|done| (done, 5)).collect::<Vec<_>>());
                assert_eq!(generated.pages, 10);

                let labels: [(&str, &str, &str, &str); 5] = match numbering {
                    BatchNumbering::Continuous => [
                        ("1/6", "P-{1}", "CT001", "6901234567892"),
                        ("2/6", "P-{1}", "CT001", "6901234567892"),
                        // 第 4 行被跳过，号码 3 空着
                        ("4/6", "P-4", "CT004", "4006381333931"),
                        ("5/6", "P-4", "CT004", "4006381333931"),
                        ("6/6", "P-4", "CT004", "4006381333931"),
                    ],
                    BatchNumbering::PerRow => [
                        ("1/2", "P-{1}", "CT001", "6901234567892"),
                        ("2/2", "P-{1}", "CT001", "6901234567892"),
                        ("1/3", "P-4", "CT004", "4006381333931"),
                        ("2/3", "P-4", "CT004", "4006381333931"),
                        ("3/3", "P-4", "CT004", "4006381333931"),
                    ],
                };
                let out = Document::load_bytes(lib, generated.bytes, None).unwrap();
                assert_eq!(out.page_count(), 10);
                let mut out = Session::from_document(lib, out);
                for (k, (number, po, carton, ean)) in labels.into_iter().enumerate() {
                    let n = number.split('/').next().unwrap();
                    let front = page_text(&out.document().page(2 * k).unwrap());
                    for expected in [
                        format!("NO.{number} {po}"),
                        format!("PO: {po}"),
                        "FIXED HEADER".to_owned(),
                    ] {
                        assert!(
                            front.contains(&expected),
                            "第 {k} 张没有 {expected}：{front}"
                        );
                    }
                    let back = page_text(&out.document().page(2 * k + 1).unwrap());
                    assert!(back.contains(&format!("SIDE {carton} {n}")), "{back}");
                    assert_eq!(
                        barcodes(&mut out, 2 * k),
                        [
                            (ComponentKind::Code128, carton.to_owned(), Vec::new()),
                            (ComponentKind::Ean13, ean.to_owned(), Vec::new()),
                        ],
                        "第 {k} 张"
                    );
                    let serial = out
                        .objects(2 * k)
                        .unwrap()
                        .into_iter()
                        .filter_map(|object| object.component)
                        .find(|spec| spec.kind == ComponentKind::Serial)
                        .unwrap();
                    assert_eq!(serial.extra_number("preview"), Some(n.parse().unwrap()));
                    assert_eq!(serial.extra_number("start"), Some(1.0));
                    assert_eq!(
                        serial.content,
                        format!("NO.{{n}}/{{N}} {}", template::escape(po))
                    );
                }
            }
        });
    }

    #[test]
    fn the_serial_start_is_the_chosen_one_when_the_first_rows_are_skipped() {
        let template: &[&[(ComponentSpec, (f32, f32))]] = &[&[
            (spec(ComponentKind::Serial, "NO.{n}/{N}"), (20.0, 185.0)),
            (spec(ComponentKind::Code128, "{箱号}"), (20.0, 150.0)),
        ]];
        with_template(template, |lib, session| {
            // 第 2 行的箱号编不成 Code 128，跳过；它的两张照样占着 5、6 两个号
            let table = table(&["箱号", "件数"], &[&["中文", "2"], &["CT002", "1"]]);
            let options = BatchTableOptions {
                quantity: Some("B".to_owned()),
                skip: true,
                start: Some(5),
                ..BatchTableOptions::default()
            };
            let report = check(session, &table, &options);
            assert!(report.result.ready, "{:?}", report.result.problems);
            assert_eq!((report.data.start, report.data.rows[0].first), (5, 7));
            let source = session.extract_pages(session.pages()).unwrap();
            let generated = generate_table(lib, source, &report.data, |_, _| true).unwrap();
            assert_eq!(generated.pages, 1);
            let out = Document::load_bytes(lib, generated.bytes, None).unwrap();
            let mut out = Session::from_document(lib, out);
            let serial = out
                .objects(0)
                .unwrap()
                .into_iter()
                .filter_map(|object| object.component)
                .find(|spec| spec.kind == ComponentKind::Serial)
                .unwrap();
            // 序号组件记的起始值是选的 5，不是第一张的 7
            assert_eq!(serial.extra_number("start"), Some(5.0));
            assert_eq!(serial.extra_number("preview"), Some(7.0));
            assert_eq!(serial.extra_number("total"), Some(3.0));
        });
    }

    #[test]
    fn generate_table_stops_on_data_that_does_not_fit() {
        let template: &[&[(ComponentSpec, (f32, f32))]] =
            &[&[(spec(ComponentKind::Text, "{PO号}"), (20.0, 180.0))]];
        with_template(template, |lib, session| {
            let source = session.extract_pages(session.pages()).unwrap();
            let row = |copies, values: &[(&str, &str)]| BatchTableDataRow {
                row: 2,
                first: 1,
                copies,
                total: 1,
                values: values
                    .iter()
                    .map(|(key, value)| ((*key).to_owned(), (*value).to_owned()))
                    .collect(),
            };
            let data = |step, rows| BatchTableData {
                start: 1,
                step,
                rows,
            };
            for (bad, message) in [
                (data(1, vec![]), "一次要生成 1–10000 张"),
                (
                    data(1, vec![row(u32::MAX, &[("po号", "A")])]),
                    "一次要生成 1–10000 张",
                ),
                (
                    data(0, vec![row(1, &[("po号", "A")])]),
                    "步长要在 1–9999 之间",
                ),
                (
                    data(1, vec![row(1, &[("箱号", "A")])]),
                    "生成用的数据里缺了“PO号”这一列",
                ),
                (
                    BatchTableData {
                        start: 100_000_000,
                        ..data(1, vec![row(1, &[("po号", "A")])])
                    },
                    "起始值要在 0–99999999 之间",
                ),
            ] {
                let error = generate_table(lib, source.clone(), &bad, |_, _| true).unwrap_err();
                assert_eq!(error.to_string(), message);
            }
            // 按序号生成不了写了列名的模板
            let serial = SerialBatch {
                total: 1,
                start: 1,
                step: 1,
            };
            let error =
                super::super::generate(lib, source.clone(), serial, |_, _| true).unwrap_err();
            assert_eq!(error.to_string(), "模板里写了 {PO号}，要按表格生成");
            let report =
                super::super::check(session.document(), session.pages(), Some(serial)).unwrap();
            assert_eq!(report.placeholders, ["PO号"]);
            assert_eq!(report.problem_count, 1);
            assert_eq!(
                report.problems[0].message,
                "模板里写了 {PO号}，要按表格生成"
            );

            let cancelled = generate_table(
                lib,
                source,
                &data(1, vec![row(3, &[("po号", "A")])]),
                |done, _| done < 2,
            );
            assert!(matches!(cancelled, Err(BatchError::Cancelled)));
        });
    }
}
