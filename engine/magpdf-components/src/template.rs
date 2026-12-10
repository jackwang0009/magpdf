//! 占位符（《组件参数定义》2.3）：批量生成时，参数里的 `{n}` 换成当前序号，`{N}` 换成总数；字面的花括号写成
//! `{{`、`}}`。按表格批量的 `{列名}` 在 v1.1，现在别的名字都算写错，以后加列名时已有的内容意思不变。
//!
//! 序号按页面上序号组件的补零位数写（[`serial_number`]），总数不补零。

/// 占位符换成什么。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Vars {
    /// `{n}`：已经按补零位数写好的序号。
    pub n: String,
    /// `{N}`。
    pub total: String,
}

impl Vars {
    /// 序号 `n`、补零 `pad` 位、总数 `total`。
    pub fn new(n: u64, pad: u32, total: u64) -> Self {
        Self {
            n: serial_number(n, pad),
            total: total.to_string(),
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

/// 写错的地方。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TemplateError {
    /// 花括号里的名字不认识，带着写错的那一段（连花括号），如 `{PO号}`。
    Unknown(String),
    /// 落单的花括号：`{` 没有配对的 `}`，或者单独一个 `}`。
    Stray,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Piece {
    Text(String),
    N,
    Total,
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
                    _ => return Err(TemplateError::Unknown(format!("{{{name}}}"))),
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

/// 检查写法：花括号要配对，名字只能是 `n` 或 `N`。
pub fn check(template: &str) -> Result<(), TemplateError> {
    parse(template).map(|_| ())
}

/// 占位符换掉、`{{`、`}}` 换成单个花括号之后的文字。
pub fn fill(template: &str, vars: &Vars) -> Result<String, TemplateError> {
    Ok(parse(template)?
        .into_iter()
        .map(|piece| match piece {
            Piece::Text(text) => text,
            Piece::N => vars.n.clone(),
            Piece::Total => vars.total.clone(),
        })
        .collect())
}

/// 用了哪些占位符：（`{n}`，`{N}`）。写错的当作都没用。
pub fn uses(template: &str) -> (bool, bool) {
    parse(template).map_or((false, false), |pieces| {
        (pieces.contains(&Piece::N), pieces.contains(&Piece::Total))
    })
}

/// 有没有占位符：有的话，每一张的结果可能不一样。
pub fn has_placeholders(template: &str) -> bool {
    let (n, total) = uses(template);
    n || total
}

/// 把文字写成模板：花括号写两遍。`fill(&escape(text), _)` 还是 `text`。
pub fn escape(text: &str) -> String {
    text.replace('{', "{{").replace('}', "}}")
}

#[cfg(test)]
mod tests {
    use super::*;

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
        assert_eq!(
            check("{PO号}"),
            Err(TemplateError::Unknown("{PO号}".to_owned()))
        );
        assert_eq!(check("{}"), Err(TemplateError::Unknown("{}".to_owned())));
        assert_eq!(
            check("{ n}"),
            Err(TemplateError::Unknown("{ n}".to_owned()))
        );
        assert_eq!(check("{n"), Err(TemplateError::Stray));
        assert_eq!(check("n}"), Err(TemplateError::Stray));
        assert_eq!(check("{a{n}}"), Err(TemplateError::Stray));
        assert_eq!(check("{{{n}}}"), Ok(()));
        assert_eq!(fill("{{{n}}}", &Vars::default()).unwrap(), "{1}");
    }

    #[test]
    fn uses_and_escape() {
        assert_eq!(uses("C/NO. {n}/{N}"), (true, true));
        assert_eq!(uses("BOX{n}"), (true, false));
        assert_eq!(uses("{{n}}"), (false, false));
        assert_eq!(uses("{n"), (false, false));
        assert!(has_placeholders("{N}"));
        assert!(!has_placeholders(
            "{\"a\": 1}".replace('{', "{{").replace('}', "}}").as_str()
        ));
        for text in ["{\"a\":1}", "}{", "plain", "{{n}}"] {
            let template = escape(text);
            assert_eq!(check(&template), Ok(()), "{text}");
            assert_eq!(fill(&template, &Vars::new(9, 2, 9)).unwrap(), text);
        }
        assert_eq!(serial_number(5, 0), "5");
        assert_eq!(serial_number(5, 8), "00000005");
    }
}
