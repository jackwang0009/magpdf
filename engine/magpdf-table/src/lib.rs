//! 读表格（方案 11.7）：xlsx、xlsm、xls 和分隔符文本（csv、tsv）读成“表头 + 一行一行的字”。表格是不可信输入。
//!
//! - 按内容认格式，不看扩展名（[`read`]）。
//! - 表头在哪一行可以指定；不指定时自己找（[`HEADER_SEARCH_ROWS`] 行以内）：调用方知道要用哪些列名时
//!   （[`read_for`]）取这些名字出现得最多的那一行；不知道时找最宽的那一块，取块里第一个够宽的行——装箱单的
//!   表头上面常有标题、发票号、日期这样的几行，格子比表格本身少。
//! - “按格子里的值，不按显示的样子”：整数不带 `.0`、不用科学计数法；日期写 `2026-12-29`；数字格式（千分位、
//!   百分比、补零）不管。合并的格子，合并范围里每一格都算合并后的内容。
//! - 上限（[`FILE_MAX_BYTES`] 等几个常量）超过了明说，不悄悄截；只有数据行超过上限时读前面的，记在
//!   [`Table::truncated`] 上，长字截短时带 [`CellFlag::Clipped`]。
//! - [`read`] 对任何输入都不 panic、不会没完没了、不会把内存吃光：第三方解析器外面包着 `catch_unwind`，
//!   它们会把内存或时间放大很多倍的地方（见 `package.rs`、`biff.rs`）读之前先挡掉。

use calamine::{SheetType, SheetVisible};

mod biff;
mod grid;
mod merges;
mod package;
mod text;
mod value;
mod xls;
mod xlsx;

/// 表格文件最大多少字节。
pub const FILE_MAX_BYTES: usize = 32 * 1024 * 1024;
/// 最多读多少个数据行（不算表头、不算整行空的）。
pub const ROWS_MAX: usize = 20_000;
/// 最多多少列。
pub const COLUMNS_MAX: usize = 500;
/// 一格最多多少个字。
pub const CELL_MAX_CHARS: usize = 2000;
/// 没说表头在第几行时，在前多少行里找。
pub const HEADER_SEARCH_ROWS: u32 = 50;

/// 表格的格式（按内容认出来的）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Format {
    Xlsx,
    Xls,
    Text,
}

/// 读不了的原因；说明都能直接给用户看。
#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum TableError {
    /// 文件超过 [`FILE_MAX_BYTES`]，或者解开以后的内容多到放不下。
    #[error("表格太大，读不了（文件超过 32 MB，或者里面的内容太多）")]
    TooLarge,
    #[error("这份表格有密码，先在 Excel 里去掉密码再试")]
    Password,
    /// 这种格式读不了（说是什么）。
    #[error("这种格式读不了（{0}），请另存成 xlsx")]
    Unsupported(String),
    /// 文件坏了、或者里面的东西读不了。
    #[error("这份表格读不了：{0}")]
    Damaged(String),
    #[error("表格里没有内容")]
    Empty,
    #[error("没有叫“{0}”的工作表")]
    NoSuchSheet(String),
    #[error("第 {0} 行是空的，不能当表头（或者超出了表格）")]
    HeaderRow(u32),
}

/// 读出来的一个工作表。
#[derive(Debug, Clone, PartialEq)]
pub struct Table {
    pub format: Format,
    /// 看得见的工作表的名字，按表格里的先后；分隔符文本是一个空名字。
    pub sheets: Vec<String>,
    /// 读的是哪一个。
    pub sheet: String,
    /// 表头在第几行（表格里的行号，从 1 数）。
    pub header_row: u32,
    /// 各列，从用到的第一列到最后一列；表头那一格是空的列名字是空的。
    pub columns: Vec<Column>,
    /// 数据行，按表格里的先后；整行空的不在里面。
    pub rows: Vec<Row>,
    /// 数据行超过 [`ROWS_MAX`]，后面的没读。
    pub truncated: bool,
    /// 分隔符文本里有认不出来的字节（多半是编码不对）。
    pub garbled: bool,
}

/// 一列。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Column {
    /// 表头那一格的字：两头空白去掉，里面的换行和连着的空白并成一个空格。
    pub name: String,
    /// 列的字母（A、B … AA）；分隔符文本也照这个编。
    pub letter: String,
}

/// 一个数据行。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Row {
    /// 表格里的行号（从 1 数）；分隔符文本是第几条记录。
    pub number: u32,
    /// 各列的字，和 `Table::columns` 一一对应。
    pub cells: Vec<String>,
    /// 这一行里有话要说的格子：(第几列, 怎么了)。大多数行是空的。
    pub flags: Vec<(usize, CellFlag)>,
}

/// 一个格子要说的话。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CellFlag {
    /// 公式的结果是错误，带着错误的写法（`#N/A`）；这一格的字是空的。
    Error(String),
    /// 字是从合并的格子带过来的（不是合并范围左上角那一格）。
    Merged,
    /// 超过 [`CELL_MAX_CHARS`]，截短了。
    Clipped,
    /// 是一个超过 15 位有效数字的整数：Excel 存的时候后面的位数已经丢了（长编号当数字填的）。
    Imprecise,
}

impl Table {
    fn new(format: Format, sheets: Vec<String>, sheet: String, read: grid::Sheet) -> Self {
        Self {
            format,
            sheets,
            sheet,
            header_row: read.header_row,
            columns: read.columns,
            rows: read.rows,
            truncated: read.truncated,
            garbled: false,
        }
    }
}

/// 看得见的工作表的名字；一个看得见的都没有就全列。图表工作表这类没有格子的不列。
fn listed_sheets(sheets: &[calamine::Sheet]) -> Vec<String> {
    let worksheets = || {
        sheets
            .iter()
            .filter(|sheet| sheet.typ == SheetType::WorkSheet)
    };
    let mut listed: Vec<String> = worksheets()
        .filter(|sheet| sheet.visible == SheetVisible::Visible)
        .map(|sheet| sheet.name.clone())
        .collect();
    if listed.is_empty() {
        listed = worksheets().map(|sheet| sheet.name.clone()).collect();
    }
    listed
}

/// OLE 复合文件开头的四个字节。
const OLE_MAGIC: [u8; 4] = [0xD0, 0xCF, 0x11, 0xE0];

/// 读一个工作表。`sheet` 不给时取第一个有内容的看得见的工作表；`header_row`（表格里的行号，从 1 数）不给时自己找。
pub fn read(
    bytes: &[u8],
    sheet: Option<&str>,
    header_row: Option<u32>,
) -> Result<Table, TableError> {
    read_checked(
        bytes,
        sheet,
        HeaderChoice {
            row: header_row,
            wanted: None,
        },
    )
}

/// 读一个工作表，表头自己找，调用方知道要用哪些列名（模板里写的）：`wanted` 判断表头的一格（已经像
/// [`Column::name`] 那样收拾过空白）是不是要用的列名，取前 [`HEADER_SEARCH_ROWS`] 行里这样的格子最多的那一行，
/// 一样多时取宽的、再一样取靠上的；一格都对不上时和 [`read`] 不指定表头行一样。`wanted` 里 panic 的话当成文件
/// 读不了。
pub fn read_for(
    bytes: &[u8],
    sheet: Option<&str>,
    wanted: &dyn Fn(&str) -> bool,
) -> Result<Table, TableError> {
    read_checked(
        bytes,
        sheet,
        HeaderChoice {
            row: None,
            wanted: Some(grid::Wanted(wanted)),
        },
    )
}

/// 表头怎么定：指定了行号就是它；没指定时自己找，`wanted` 是调用方要用的列名。
#[derive(Debug, Clone, Copy)]
pub(crate) struct HeaderChoice<'a> {
    /// 指定的表头行（表格里的行号，从 1 数）。
    pub row: Option<u32>,
    pub wanted: Option<grid::Wanted<'a>>,
}

fn read_checked(
    bytes: &[u8],
    sheet: Option<&str>,
    header: HeaderChoice<'_>,
) -> Result<Table, TableError> {
    if bytes.len() > FILE_MAX_BYTES {
        return Err(TableError::TooLarge);
    }
    if bytes.is_empty() {
        return Err(TableError::Empty);
    }
    // 第三方解析器碰上乱写的文件可能 panic：当成文件坏了，不让它带崩引擎，也不把英文原话给用户。
    // 出了 panic 这里的东西全丢掉、只回一个错误，所以调用方给的函数不要求 `UnwindSafe`
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        read_by_content(bytes, sheet, header)
    }))
    .unwrap_or_else(|_| Err(damaged("文件内容不对")))
}

/// 按开头几个字节认格式。zip 要认全四个字节的签名：装箱单的 csv 很可能以 `PKG NO` 开头。
fn read_by_content(
    bytes: &[u8],
    sheet: Option<&str>,
    header: HeaderChoice<'_>,
) -> Result<Table, TableError> {
    if [b"PK\x03\x04", b"PK\x05\x06", b"PK\x07\x08"]
        .iter()
        .any(|magic| bytes.starts_with(*magic))
    {
        xlsx::read(bytes, sheet, header)
    } else if bytes.starts_with(&OLE_MAGIC) {
        xls::read(bytes, sheet, header)
    } else {
        text::read(bytes, sheet, header)
    }
}

/// `Damaged` 的简写。
fn damaged(reason: &str) -> TableError {
    TableError::Damaged(reason.to_string())
}

/// 要读哪几个工作表：指定了就是那一个（要在列出来的名字里，区分大小写），没指定就按顺序一个个试。
fn candidates<'a>(
    listed: &'a [String],
    requested: Option<&str>,
) -> Result<Vec<&'a String>, TableError> {
    match requested {
        None => Ok(listed.iter().collect()),
        Some(name) => listed
            .iter()
            .find(|listed| *listed == name)
            .map(|found| vec![found])
            .ok_or_else(|| TableError::NoSuchSheet(name.to_string())),
    }
}
