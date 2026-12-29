//! 占位符（《组件参数定义》2.3）：批量生成时，参数里的 `{n}` 换成当前序号，`{N}` 换成总数，`{列名}` 换成表格里
//! 这一行这一列的字（按表格批量，方案 11.7）；字面的花括号写成 `{{`、`}}`。
//!
//! 序号按页面上序号组件的补零位数写（[`serial_number`]），总数不补零。列名和表格的表头都归一成“键”再对
//! （[`column_key`]）；没有表格时（编辑、按序号批量）列名占位符原样写出来。键正好是 `n` 的列引用不到（让给序号）。
//! 花括号里以英文双引号开头的不当列名，算写错：QR 码、Data Matrix 的内容常常是 JSON，`{"sku":"A1"}` 当成列名的话
//! 页面上画的是示例码，不做批量直接打印就打错了、还不报错；表头以双引号开头的表格实际上没有。

use std::collections::BTreeMap;
use std::sync::Arc;

/// 表格的一行：键（[`column_key`]）→ 这一行这一列的字。用 `Arc` 包着，一行的几张共用一份。
pub type Row = Arc<BTreeMap<String, String>>;

/// 占位符换成什么。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Vars {
    /// `{n}`：已经按补零位数写好的序号。
    pub n: String,
    /// `{N}`。
    pub total: String,
    /// `{列名}`：这一行各列的字。`None` 是没有表格，列名占位符原样写出来。
    pub columns: Option<Row>,
}

impl Vars {
    /// 序号 `n`、补零 `pad` 位、总数 `total`，没有表格。
    pub fn new(n: u64, pad: u32, total: u64) -> Self {
        Self {
            n: serial_number(n, pad),
            total: total.to_string(),
            columns: None,
        }
    }
}

impl Default for Vars {
    /// 页面上没有序号组件时编辑预览用的：n = 1、N = 1，不补零。
    fn default() -> Self {
        Self::new(1, 0, 1)
    }
}

/// 序号补零写到 `pad` 位：`serial_number(7, 3)` 是 `007`，位数本来就够时不截短。
pub fn serial_number(n: u64, pad: u32) -> String {
    format!("{n:0width$}", width = pad as usize)
}

/// 列名归一成键，占位符里写的和表头里写的两边都归一了再比：去掉所有空白（含全角空格、不换行空格、换行）和
/// 零宽字符 U+200B、U+FEFF，全角的 ASCII（U+FF01–U+FF5E）换成半角，再转小写。`{po号}` 对得上“PO 号”“ＰＯ号”。
pub fn column_key(name: &str) -> String {
    name.chars()
        .filter(|&c| !is_blank(c))
        .map(|c| match c {
            '\u{FF01}'..='\u{FF5E}' => char::from_u32(u32::from(c) - 0xFEE0).unwrap_or(c),
            c => c,
        })
        .collect::<String>()
        .to_lowercase()
}

/// 列名两头、键里面不算数的字。
fn is_blank(c: char) -> bool {
    c.is_whitespace() || matches!(c, '\u{200B}' | '\u{FEFF}')
}

/// 写错的地方。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TemplateError {
    /// 花括号里写得不对：去掉两头空白以后是空的、是 `n`、`N`（两头多了空白，多半是手误），或者以英文双引号开头
    /// （多半是 JSON，花括号要写两遍）。带着写错的那一段（连花括号），如 `{ n}`、`{"a":1}`。
    Unknown(String),
    /// 落单的花括号：`{` 没有配对的 `}`，或者单独一个 `}`。
    Stray,
    /// 按表格换时这一行没有这一列，带着列名（照写法）。
    Missing(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Piece {
    Text(String),
    N,
    Total,
    /// 列名占位符：键和照原样的写法（去掉两头空白）。
    Column {
        key: String,
        name: String,
    },
}

fn parse(template: &str) -> Result<Vec<Piece>, TemplateError> {
    let mut pieces = Vec::new();
    let mut text = String::new();
    let mut chars = template.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '{' if chars.peek() == Some(&'{') => {
                chars.next();
                text.push('{');
            }
            '}' if chars.peek() == Some(&'}') => {
                chars.next();
                text.push('}');
            }
            '}' => return Err(TemplateError::Stray),
            '{' => {
                let mut name = String::new();
                loop {
                    match chars.next() {
                        Some('}') => break,
                        Some('{') | None => return Err(TemplateError::Stray),
                        Some(c) => name.push(c),
                    }
                }
                let piece = match name.as_str() {
                    "n" => Piece::N,
                    "N" => Piece::Total,
                    _ => {
                        let trimmed = name.trim_matches(is_blank);
                        if matches!(trimmed, "" | "n" | "N") || trimmed.starts_with('"') {
                            return Err(TemplateError::Unknown(format!("{{{name}}}")));
                        }
                        Piece::Column {
                            key: column_key(trimmed),
                            name: trimmed.to_owned(),
                        }
                    }
                };
                if !text.is_empty() {
                    pieces.push(Piece::Text(std::mem::take(&mut text)));
                }
                pieces.push(piece);
            }
            c => text.push(c),
        }
    }
    if !text.is_empty() {
        pieces.push(Piece::Text(text));
    }
    Ok(pieces)
}

/// 检查写法：花括号要配对，花括号里不能是空的、不能以英文双引号开头，`n`、`N` 两头不能有空白；别的名字是列名。
pub fn check(template: &str) -> Result<(), TemplateError> {
    parse(template).map(|_| ())
}

/// 占位符换掉、`{{`、`}}` 换成单个花括号之后的文字。没有表格时（`vars.columns` 是 `None`）列名占位符原样写
/// 出来（`{PO号}`）；有表格时换成这一行这一列的字，这一行没有这一列是错误（[`TemplateError::Missing`]）。
pub fn fill(template: &str, vars: &Vars) -> Result<String, TemplateError> {
    let mut out = String::with_capacity(template.len());
    for piece in parse(template)? {
        match piece {
            Piece::Text(text) => out.push_str(&text),
            Piece::N => out.push_str(&vars.n),
            Piece::Total => out.push_str(&vars.total),
            Piece::Column { key, name } => match &vars.columns {
                Some(row) => out.push_str(row.get(&key).ok_or(TemplateError::Missing(name))?),
                None => {
                    out.push('{');
                    out.push_str(&name);
                    out.push('}');
                }
            },
        }
    }
    Ok(out)
}

/// 只换列名占位符，结果还是模板：`{n}`、`{N}` 留着，换上去的字里的花括号写两遍。序号组件按表格批量时这样换，
/// 序号照样按组件自己的参数写。
pub fn fill_columns(template: &str, row: &Row) -> Result<String, TemplateError> {
    let mut out = String::with_capacity(template.len());
    for piece in parse(template)? {
        match piece {
            Piece::Text(text) => out.push_str(&escape(&text)),
            Piece::N => out.push_str("{n}"),
            Piece::Total => out.push_str("{N}"),
            Piece::Column { key, name } => {
                let value = row.get(&key).ok_or(TemplateError::Missing(name))?;
                out.push_str(&escape(value));
            }
        }
    }
    Ok(out)
}

/// 占位符都拿掉以后剩下的固定文字（字符集检查用：换上什么要到批量生成时才知道）。写错的是 `None`。
pub fn literal_text(template: &str) -> Option<String> {
    let pieces = parse(template).ok()?;
    Some(
        pieces
            .into_iter()
            .filter_map(|piece| match piece {
                Piece::Text(text) => Some(text),
                _ => None,
            })
            .collect(),
    )
}

/// 用了哪些占位符：（`{n}`，`{N}`）。写错的当作都没用。
pub fn uses(template: &str) -> (bool, bool) {
    parse(template).map_or((false, false), |pieces| {
        (pieces.contains(&Piece::N), pieces.contains(&Piece::Total))
    })
}

/// 有没有 `{n}`、`{N}`：有的话，按序号批量时每一张的结果可能不一样。
pub fn has_placeholders(template: &str) -> bool {
    let (n, total) = uses(template);
    n || total
}

/// 用到的列名（照写法，不带花括号），按出现的先后，键一样的只留第一个。写错的当作没有。
pub fn columns(template: &str) -> Vec<String> {
    let mut keys = Vec::new();
    let mut names = Vec::new();
    for piece in parse(template).unwrap_or_default() {
        if let Piece::Column { key, name } = piece
            && !keys.contains(&key)
        {
            keys.push(key);
            names.push(name);
        }
    }
    names
}

/// 有没有列名占位符。
pub fn has_columns(template: &str) -> bool {
    parse(template).is_ok_and(|pieces| {
        pieces
            .iter()
            .any(|piece| matches!(piece, Piece::Column { .. }))
    })
}

/// 把文字写成模板：花括号写两遍。`fill(&escape(text), _)` 还是 `text`。
pub fn escape(text: &str) -> String {
    text.replace('{', "{{").replace('}', "}}")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(cells: &[(&str, &str)]) -> Row {
        Arc::new(
            cells
                .iter()
                .map(|(name, value)| (column_key(name), (*value).to_owned()))
                .collect(),
        )
    }

    #[test]
    fn placeholders_are_filled_and_braces_doubled_are_literal() {
        let vars = Vars::new(7, 3, 120);
        assert_eq!(fill("C/NO. {n}/{N}", &vars).unwrap(), "C/NO. 007/120");
        assert_eq!(fill("{n} OF {N}", &vars).unwrap(), "007 OF 120");
        assert_eq!(fill("{{n}} = {n}", &vars).unwrap(), "{n} = 007");
        assert_eq!(fill("a}}b{{", &vars).unwrap(), "a}b{");
        assert_eq!(fill("没有占位符", &vars).unwrap(), "没有占位符");
        assert_eq!(fill("", &vars).unwrap(), "");
        assert_eq!(fill("{n}", &Vars::new(1234, 3, 1)).unwrap(), "1234");
        assert_eq!(fill("{n}{N}", &Vars::default()).unwrap(), "11");
    }

    #[test]
    fn mistakes_are_reported() {
        for bad in [
            "{}",
            "{ }",
            "{ n}",
            "{N }",
            "{\u{3000}}",
            "{n\u{200B}}",
            "{\n}",
            // 多半是 JSON，花括号没写两遍
            "{\"box\": 1}",
            "{ \"a\": 1 }",
            "{\u{FEFF}\"}",
        ] {
            assert_eq!(
                check(bad),
                Err(TemplateError::Unknown(bad.to_owned())),
                "{bad:?}"
            );
        }
        assert_eq!(check("{n"), Err(TemplateError::Stray));
        assert_eq!(check("n}"), Err(TemplateError::Stray));
        assert_eq!(check("{a{n}}"), Err(TemplateError::Stray));
        assert_eq!(check("{{{n}}}"), Ok(()));
        assert_eq!(fill("{{{n}}}", &Vars::default()).unwrap(), "{1}");
        // 别的名字是列名；双引号不在开头（表头里的英寸符号）、单引号也是
        for column in [
            "{PO号}",
            "{ PO号 }",
            "{PO 号}",
            "{m}",
            "{nn}",
            "{ｎ}",
            "{n2}",
            "{尺寸\"}",
            "{'box': 1}",
        ] {
            assert_eq!(check(column), Ok(()), "{column}");
            assert!(has_columns(column), "{column}");
            assert!(!has_placeholders(column), "{column}");
        }
    }

    #[test]
    fn column_keys_ignore_blanks_case_and_full_width() {
        for name in [
            "PO号",
            "po号",
            "PO 号",
            "P\u{3000}O\u{00A0}号",
            "ＰＯ号",
            "PO\n号",
            "PO\r\n号\t",
            "\u{FEFF}PO\u{200B}号",
        ] {
            assert_eq!(column_key(name), "po号", "{name:?}");
        }
        assert_eq!(column_key("（件数）"), "(件数)");
        assert_eq!(column_key("Ｎ"), "n");
        assert_eq!(column_key(" \u{3000} "), "");
    }

    #[test]
    fn column_placeholders_are_kept_without_a_table_and_filled_with_one() {
        let template = "PO: { PO号 } / {货号} {n}/{N} {{x}}";
        let vars = Vars::new(2, 0, 5);
        assert_eq!(
            fill(template, &vars).unwrap(),
            "PO: {PO号} / {货号} 2/5 {x}"
        );
        let filled = Vars {
            columns: Some(row(&[("po 号", "A-1"), ("货号", "{n}")])),
            ..vars.clone()
        };
        // 换上去的字不再当占位符看
        assert_eq!(fill(template, &filled).unwrap(), "PO: A-1 / {n} 2/5 {x}");
        let missing = Vars {
            columns: Some(row(&[("货号", "")])),
            ..vars
        };
        assert_eq!(
            fill(template, &missing),
            Err(TemplateError::Missing("PO号".to_owned()))
        );

        let partly = fill_columns(template, &row(&[("po号", "a{1}"), ("货号", "B")])).unwrap();
        assert_eq!(partly, "PO: a{{1}} / B {n}/{N} {{x}}");
        assert_eq!(
            fill(&partly, &Vars::new(3, 2, 9)).unwrap(),
            "PO: a{1} / B 03/9 {x}"
        );
        assert_eq!(
            fill_columns("{目的港}", &row(&[])),
            Err(TemplateError::Missing("目的港".to_owned()))
        );
    }

    #[test]
    fn column_names_are_listed_once_as_written() {
        assert_eq!(
            columns("{PO 号} {货号} {po号} {ＰＯ号} {n}"),
            ["PO 号", "货号"]
        );
        assert_eq!(columns("{ 箱号 }"), ["箱号"]);
        assert!(columns("{n}{N}{{a}}").is_empty());
        // 写错的当作没有
        assert!(columns("{箱号} {").is_empty());
        assert!(!has_columns("{箱号} {}"));
        assert_eq!(literal_text("箱:{箱号}-{n}{{}}").as_deref(), Some("箱:-{}"));
        assert_eq!(literal_text("{"), None);
    }

    #[test]
    fn uses_and_escape() {
        assert_eq!(uses("C/NO. {n}/{N}"), (true, true));
        assert_eq!(uses("BOX{n}"), (true, false));
        assert_eq!(uses("{{n}}"), (false, false));
        assert_eq!(uses("{n"), (false, false));
        assert_eq!(uses("{n}{箱号}"), (true, false));
        assert!(has_placeholders("{N}"));
        assert!(!has_placeholders("{箱号}"));
        assert!(!has_placeholders(
            "{\"a\": 1}".replace('{', "{{").replace('}', "}}").as_str()
        ));
        for text in ["{\"a\":1}", "}{", "plain", "{{n}}"] {
            let template = escape(text);
            assert_eq!(check(&template), Ok(()), "{text}");
            assert!(!has_columns(&template), "{text}");
            assert_eq!(fill(&template, &Vars::new(9, 2, 9)).unwrap(), text);
        }
        assert_eq!(serial_number(5, 0), "5");
        assert_eq!(serial_number(5, 8), "00000005");
    }
}
