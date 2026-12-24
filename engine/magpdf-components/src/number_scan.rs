//! 在页面上的文字里找校验位不对的集装箱箱号、空运单号（《接口协议》`text.checkNumbers`，《用户手册》9.5）。
//! 这里只看字符串；页面上的字怎么读出来、哪些字算同一行，是引擎的事。
//!
//! 只认前后是边界的完整号码：前面紧挨着字母、数字、`+`，或者后面紧挨着字母、数字的，是更长的串的一部分；
//! `-`、`.`、`,` 两边都是数字（或者后面接着字母数字）时，也算连在一起。

use std::ops::Range;

use crate::freight::{AwbNo, ContainerNo, airline};

/// 查哪一类号码。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Container,
    Awb,
}

/// 一个校验位不对的编号。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Found {
    pub kind: Kind,
    /// 在传进来的 `line` 里从第几个字到第几个字（按字符数）。
    pub range: Range<usize>,
    /// 原文。
    pub text: String,
    /// 只改校验位的正确写法，空格、横线照原样。
    pub corrected: String,
}

/// 前面有 `AWB`、或者这些词（空格、短横去掉以后比）时，空运单号的三种写法都认。
const AWB_PHRASES: [&str; 2] = ["AIRWAYBILL", "运单"];
/// 没写 AWB 的行里有这些词时，像单号的数字多半是电话、传真号。
const PHONE_WORDS: [&str; 6] = ["TEL", "TELEPHONE", "PHONE", "MOB", "MOBILE", "FAX"];
const PHONE_WORDS_CN: [&str; 3] = ["电话", "手机", "传真"];

/// `line` 是一行里连着的一段字；`before` 是同一行里排在它前面的几段（表格里的标签和号码常常分在两格）；`row` 是
/// 同一行的全部字。只返回校验位不对的，按在 `line` 里的先后。
pub fn wrong_numbers(line: &str, before: &str, row: &str) -> Vec<Found> {
    let original: Vec<char> = line.chars().collect();
    let chars: Vec<char> = original.iter().map(|&c| plain(c)).collect();
    let mut found = Vec::new();
    let mut at = 0;
    while at < chars.len() {
        if !starts_word(&chars, at) {
            at += 1;
            continue;
        }
        let checked = container_at(&chars, at).or_else(|| {
            let awb = awb_at(&chars, at)?;
            // 没有 AWB、运单字样时，只认带横线的两种写法，航司代码要认得，开头不能像手机号、国内座机
            let labelled = || {
                let prefix: String = chars[at..at + 3].iter().collect();
                awb.dashed
                    && airline(&prefix).is_some()
                    && !phone_like(&prefix)
                    && !has_phone_word(row)
            };
            let context = || {
                let preceding: String = chars[..at].iter().collect();
                has_awb_word(&format!("{before} {preceding}"))
            };
            (context() || labelled()).then_some(awb.checked)
        });
        match checked {
            Some(Checked {
                kind,
                end,
                wrong: Some(digit),
            }) => {
                let text: String = original[at..end].iter().collect();
                let mut corrected: String = original[at..end - 1].iter().collect();
                corrected.push(char::from(b'0' + digit));
                found.push(Found {
                    kind,
                    range: at..end,
                    text,
                    corrected,
                });
                at = end;
            }
            Some(Checked { end, .. }) => at = end,
            None => at += 1,
        }
    }
    found
}

/// 各种长短的横线当 `-`，不换行空格、全角空格、制表符当空格。
fn plain(c: char) -> char {
    match c {
        '\u{2010}'..='\u{2015}' | '\u{2212}' | '\u{FF0D}' => '-',
        '\u{00A0}' | '\u{3000}' | '\t' => ' ',
        _ => c,
    }
}

/// 第 `at` 个字可以是一个号码的开头。
fn starts_word(chars: &[char], at: usize) -> bool {
    let Some(&previous) = at.checked_sub(1).and_then(|i| chars.get(i)) else {
        return true;
    };
    if previous.is_ascii_alphanumeric() || previous == '+' {
        return false;
    }
    !(matches!(previous, '-' | '.' | ',') && at >= 2 && chars[at - 2].is_ascii_digit())
}

/// 号码到第 `end` 个字之前结束，后面不接着别的。
fn ends_word(chars: &[char], end: usize) -> bool {
    let next = |i: usize| chars.get(i).copied();
    match next(end) {
        None => true,
        Some(c) if c.is_ascii_alphanumeric() => false,
        Some('-') => !next(end + 1).is_some_and(|c| c.is_ascii_alphanumeric()),
        Some('.' | ',') => !next(end + 1).is_some_and(|c| c.is_ascii_digit()),
        Some(_) => true,
    }
}

/// 认出来的一个号码。
struct Checked {
    kind: Kind,
    end: usize,
    /// 校验位不对时应为几。
    wrong: Option<u8>,
}

/// 从 `at` 起读 `count` 个满足 `wanted` 的字，返回读到哪儿。
fn run(chars: &[char], at: usize, count: usize, wanted: fn(&char) -> bool) -> Option<usize> {
    let end = at + count;
    chars.get(at..end)?.iter().all(wanted).then_some(end)
}

/// `at` 处有 `separators` 里的一个字就跳过去。
fn skip(chars: &[char], at: usize, separators: &[char]) -> usize {
    match chars.get(at) {
        Some(c) if separators.contains(c) => at + 1,
        _ => at,
    }
}

/// 箱号 `[A-Z]{3}[UJZ][ -]?\d{6}[ -]?\d`。
fn container_at(chars: &[char], at: usize) -> Option<Checked> {
    let letters = run(chars, at, 3, char::is_ascii_uppercase)?;
    let category = run(chars, letters, 1, |c| matches!(c, 'U' | 'J' | 'Z'))?;
    let serial = run(
        chars,
        skip(chars, category, &[' ', '-']),
        6,
        char::is_ascii_digit,
    )?;
    let end = run(
        chars,
        skip(chars, serial, &[' ', '-']),
        1,
        char::is_ascii_digit,
    )?;
    if !ends_word(chars, end) {
        return None;
    }
    let number = ContainerNo::parse(&chars[at..end].iter().collect::<String>())?;
    Some(Checked {
        kind: Kind::Container,
        end,
        wrong: (!number.is_valid()).then_some(number.expected),
    })
}

struct Awb {
    checked: Checked,
    /// 前三位后面是横线：`999-12345675`、`999-1234 5675`。
    dashed: bool,
}

/// 空运单号 `\d{3}[- ]?\d{4} ?\d{4}`。
fn awb_at(chars: &[char], at: usize) -> Option<Awb> {
    let prefix = run(chars, at, 3, char::is_ascii_digit)?;
    let first = run(
        chars,
        skip(chars, prefix, &['-', ' ']),
        4,
        char::is_ascii_digit,
    )?;
    let end = run(chars, skip(chars, first, &[' ']), 4, char::is_ascii_digit)?;
    if !ends_word(chars, end) {
        return None;
    }
    let number = AwbNo::parse(&chars[at..end].iter().collect::<String>())?;
    Some(Awb {
        checked: Checked {
            kind: Kind::Awb,
            end,
            wrong: (!number.is_valid()).then_some(number.expected),
        },
        dashed: chars.get(prefix) == Some(&'-'),
    })
}

/// 像电话号码的开头：手机号的 13–19，座机三位的区号 010、02x（后面正好 8 位，`020-12345678` 是广州的电话，020
/// 又是汉莎的航司代码）。
fn phone_like(prefix: &str) -> bool {
    matches!(
        prefix.as_bytes(),
        [b'1', b'3'..=b'9', _] | [b'0', b'1', b'0'] | [b'0', b'2', _]
    )
}

/// 有没有 AWB、AIR WAYBILL、运单字样。`AWB` 前面紧挨着字母的只认 `MAWB`、`HAWB`（`DRAWBACK` 不算）。
fn has_awb_word(text: &str) -> bool {
    let upper = text.to_uppercase();
    let squeezed: String = upper.chars().filter(|c| !matches!(c, ' ' | '-')).collect();
    let letter_before = |text: &str, at: usize| {
        text[..at]
            .chars()
            .next_back()
            .is_some_and(|c| c.is_ascii_alphabetic())
    };
    AWB_PHRASES.iter().any(|phrase| squeezed.contains(phrase))
        || upper.match_indices("AWB").any(|(at, _)| {
            if !letter_before(&upper, at) {
                return true;
            }
            matches!(upper[..at].chars().next_back(), Some('M' | 'H'))
                && !letter_before(&upper, at - 1)
        })
}

/// 有没有电话、传真的字样（英文按整词：`HOTEL`、`TELEX` 不算）。
fn has_phone_word(row: &str) -> bool {
    let upper = row.to_uppercase();
    PHONE_WORDS_CN.iter().any(|word| row.contains(word))
        || upper
            .split(|c: char| !c.is_ascii_alphabetic())
            .any(|word| PHONE_WORDS.contains(&word))
}

#[cfg(test)]
mod tests;
