//! 有框的文本怎么排（《组件参数定义》4.1）：按框宽自动换行、放不放得下、缩小字号。这里只算、不碰 PDFium：
//! 每个字的进距和字形顶高先按字号 1 量好（[`Paragraph`]），换字号只做乘法。

use std::ops::Range;

/// 差这么多以内算放得下（pt）。
const TOLERANCE: f32 = 0.01;

/// 缩小字号时每次小这么多（pt）。
const SHRINK_STEP: f32 = 0.5;

/// 第一行的顶至少在基线上面这么多个字号（Helvetica 大写字母的高约 0.72 em）。没有框的文本用同一个数。
pub(crate) const MIN_ASCENT: f32 = 0.72;

/// 最后一行基线往下再留这么多个字号，放 g、y 这类字母伸下去的部分。
const DESCENT: f32 = 0.21;

/// 行首不放的字（避头尾），做得到就避开。
const NO_LINE_START: &str = "，。；：！？、）】》”’%";

/// 行尾不放的字。
const NO_LINE_END: &str = "（【《“‘";

/// 手动换行分出来的一段：字、每个字的进距、字形顶高出基线多少（后两项按字号 1 量），三样一一对应。
/// 段尾没有空格（[`crate::text_component::split_lines`] 去掉了）。
#[derive(Debug, Clone, Default)]
pub(crate) struct Paragraph {
    pub chars: Vec<char>,
    pub advances: Vec<f32>,
    pub tops: Vec<f32>,
}

/// 排出来的一行：第几段里的哪几个字（断行处的空格不在内），和按字号 1 量的宽。
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Line {
    pub paragraph: usize,
    pub chars: Range<usize>,
    pub width: f32,
}

/// 超出框时怎么办（`extra.overflow`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Overflow {
    /// 不处理，也不检查。
    Ignore,
    /// 缩小字号。
    Shrink,
    /// 只提醒。
    Warn,
}

impl Overflow {
    pub(crate) fn parse(value: Option<&str>) -> Self {
        match value {
            Some("shrink") => Self::Shrink,
            Some("warn") => Self::Warn,
            _ => Self::Ignore,
        }
    }
}

/// 框和字号的要求。
#[derive(Debug, Clone, Copy)]
pub(crate) struct BoxRule {
    /// 框宽（pt）。
    pub width: f32,
    /// 框高（pt），0 是不限高。
    pub height: f32,
    /// 行距是字号的几倍。
    pub line_height: f32,
    /// 给的字号（pt）。
    pub size: f32,
    /// 缩小字号时最小到多少（pt）。
    pub min_size: f32,
    pub overflow: Overflow,
}

/// 排好的结果。
#[derive(Debug, Clone)]
pub(crate) struct Fitted {
    /// 实际用的字号（pt）。
    pub size: f32,
    pub lines: Vec<Line>,
    /// 第一行的基线在框顶往下几个字号。
    pub ascent: f32,
    /// 文字排出来的高（pt）：第一行的顶到最后一行基线再往下 [`DESCENT`] 个字号。
    pub height: f32,
    /// 要缩小、要提醒时到头来还是放不下。
    pub overflow: bool,
}

/// 按 `rule` 排版：`shrink` 时从给的字号开始每次小 [`SHRINK_STEP`]、重新换行，直到放得下或者到了最小字号
/// （最后一档就是最小字号；给的字号本来不比它大时不缩）。一个字都没有的空格子不缩，也不算超出。
pub(crate) fn fit(paragraphs: &[Paragraph], rule: &BoxRule) -> Fitted {
    let visible = paragraphs
        .iter()
        .any(|paragraph| !paragraph.chars.is_empty());
    let mut size = rule.size;
    let mut attempt = measure(paragraphs, rule, size);
    if rule.overflow == Overflow::Shrink && visible {
        let mut step = 0.0;
        while !attempt.fits && size > rule.min_size {
            step += 1.0;
            size = (rule.size - step * SHRINK_STEP).max(rule.min_size);
            attempt = measure(paragraphs, rule, size);
        }
    }
    Fitted {
        size,
        overflow: rule.overflow != Overflow::Ignore && visible && !attempt.fits,
        lines: attempt.lines,
        ascent: attempt.ascent,
        height: attempt.height,
    }
}

/// 一个字号下排出来的样子。
struct Attempt {
    lines: Vec<Line>,
    ascent: f32,
    height: f32,
    fits: bool,
}

fn measure(paragraphs: &[Paragraph], rule: &BoxRule, size: f32) -> Attempt {
    // 一行最多宽几个字号
    let limit = (rule.width + TOLERANCE) / size;
    let mut lines = Vec::new();
    for (index, paragraph) in paragraphs.iter().enumerate() {
        wrap(paragraph, index, limit, &mut lines);
    }
    // 第一行的顶：至少 0.72 个字号，并且包住字形（行距很小时下面几行的字形可能比第一行的还高）
    let ascent = lines
        .iter()
        .enumerate()
        .map(|(row, line)| {
            let top = paragraphs[line.paragraph].tops[line.chars.clone()]
                .iter()
                .copied()
                .fold(0.0, f32::max);
            top - row as f32 * rule.line_height
        })
        .fold(MIN_ASCENT, f32::max);
    let last_baseline = lines.len().saturating_sub(1) as f32 * rule.line_height;
    let height = (ascent + last_baseline + DESCENT) * size;
    let fits = lines.iter().all(|line| line.width <= limit)
        && (rule.height <= 0.0 || height <= rule.height + TOLERANCE);
    Attempt {
        lines,
        ascent,
        height,
        fits,
    }
}

/// 一段按一行最多 `limit` 个字号切开，接在 `lines` 后面。空段占一个空行。断行处的空格去掉，段开头的空格留着。
fn wrap(paragraph: &Paragraph, index: usize, limit: f32, lines: &mut Vec<Line>) {
    let chars = &paragraph.chars;
    let mut start = 0;
    loop {
        let fitting = fitting_end(paragraph, start, limit);
        if fitting == chars.len() {
            lines.push(line(paragraph, index, start, fitting));
            return;
        }
        let end = break_at(paragraph, start, fitting, limit);
        lines.push(line(paragraph, index, start, end));
        let spaces = chars[end..]
            .iter()
            .take_while(|&&c| is_break_space(c))
            .count();
        start = end + spaces;
        if start >= chars.len() {
            return;
        }
    }
}

fn line(paragraph: &Paragraph, index: usize, start: usize, end: usize) -> Line {
    // 结尾的空格不算宽、不画
    let end = paragraph.chars[start..end]
        .iter()
        .rposition(|&c| !is_break_space(c))
        .map_or(start, |last| start + last + 1);
    Line {
        paragraph: index,
        chars: start..end,
        width: paragraph.advances[start..end].iter().sum(),
    }
}

/// 从 `start` 起第一个放不下的字在哪里（空格不会让一行放不下）；都放得下时是段的长度。
fn fitting_end(paragraph: &Paragraph, start: usize, limit: f32) -> usize {
    let mut width = 0.0;
    for (index, (&c, &advance)) in paragraph
        .chars
        .iter()
        .zip(&paragraph.advances)
        .enumerate()
        .skip(start)
    {
        width += advance;
        if width > limit && !is_break_space(c) {
            return index;
        }
    }
    paragraph.chars.len()
}

/// 这一行放不下时断在哪里（下一行从返回的下标开始）。`fitting` 是第一个放不下的字：先找能断的地方（词之间、
/// 汉字之间，避开行首行尾不放的标点）；一个词比框还宽就在字符之间断，尽量避开那些标点；一个字都放不下时也放一个。
fn break_at(paragraph: &Paragraph, start: usize, fitting: usize, limit: f32) -> usize {
    let chars = &paragraph.chars;
    (start + 1..=fitting)
        .rev()
        .find(|&end| {
            // 这一行只有缩进时：下一个词单独一行放得下才换到下一行，不然在词里面断，缩进不白占一行
            can_break(chars, start, end)
                && (has_text(&chars[start..end]) || fits_alone(paragraph, end, limit))
        })
        .or_else(|| {
            (start + 1..=fitting).rev().find(|&end| {
                has_text(&chars[start..end]) && !misplaces_punctuation(chars, start, end)
            })
        })
        .unwrap_or_else(|| fitting.max(start + 1))
}

/// 能不能在 `chars[end]` 前面换行（这一行从 `start` 开始）：空格后面、汉字前后。
fn can_break(chars: &[char], start: usize, end: usize) -> bool {
    let (last, next) = (chars[end - 1], chars[end]);
    !is_break_space(next)
        && (is_break_space(last) || is_cjk(last) || is_cjk(next))
        && !misplaces_punctuation(chars, start, end)
}

/// 在 `chars[end]` 前面换行会不会让行首、行尾放了不该放的标点。
fn misplaces_punctuation(chars: &[char], start: usize, end: usize) -> bool {
    NO_LINE_START.contains(chars[end])
        || chars[start..end]
            .iter()
            .rev()
            .find(|&&c| !is_break_space(c))
            .is_some_and(|&c| NO_LINE_END.contains(c))
}

/// 从 `from` 起到下一个能断的地方，单独放一行放不放得下。
fn fits_alone(paragraph: &Paragraph, from: usize, limit: f32) -> bool {
    let chars = &paragraph.chars;
    let end = (from + 1..chars.len())
        .find(|&end| can_break(chars, from, end))
        .unwrap_or(chars.len());
    line(paragraph, 0, from, end).width <= limit
}

fn has_text(chars: &[char]) -> bool {
    chars.iter().any(|&c| !is_break_space(c))
}

/// 能在这里换行的空格。不换行空格（U+00A0 等）不算。
fn is_break_space(c: char) -> bool {
    c.is_whitespace() && !matches!(c, '\u{a0}' | '\u{2007}' | '\u{202f}')
}

/// 汉字、假名、谚文和全角符号：前后都能换行。
fn is_cjk(c: char) -> bool {
    matches!(
        c,
        '\u{2e80}'..='\u{2fdf}'
            | '\u{3000}'..='\u{30ff}'
            | '\u{3100}'..='\u{312f}'
            | '\u{3400}'..='\u{4dbf}'
            | '\u{4e00}'..='\u{9fff}'
            | '\u{ac00}'..='\u{d7af}'
            | '\u{f900}'..='\u{faff}'
            | '\u{fe30}'..='\u{fe4f}'
            | '\u{ff00}'..='\u{ffef}'
            | '\u{20000}'..='\u{3fffd}'
    )
}

#[cfg(test)]
mod tests {
    use super::{BoxRule, Fitted, Overflow, Paragraph, fit};

    /// 每个字进距都是 1、顶高 0.72 的段：字号 1、框宽 N pt 时一行放 N 个字。
    fn paragraphs(text: &str) -> Vec<Paragraph> {
        crate::text_component::split_lines(text)
            .iter()
            .map(|line| {
                let chars: Vec<char> = line.chars().collect();
                Paragraph {
                    advances: vec![1.0; chars.len()],
                    tops: vec![0.72; chars.len()],
                    chars,
                }
            })
            .collect()
    }

    fn rule(width: f32, height: f32, size: f32, overflow: Overflow) -> BoxRule {
        BoxRule {
            width,
            height,
            line_height: 1.2,
            size,
            min_size: 6.0,
            overflow,
        }
    }

    fn texts(text: &str, fitted: &Fitted) -> Vec<String> {
        let paragraphs = paragraphs(text);
        fitted
            .lines
            .iter()
            .map(|line| {
                paragraphs[line.paragraph].chars[line.chars.clone()]
                    .iter()
                    .collect()
            })
            .collect()
    }

    /// 框宽能放 `per_line` 个字时排成哪几行。
    fn wrapped(text: &str, per_line: f32) -> Vec<String> {
        let fitted = fit(
            &paragraphs(text),
            &rule(per_line, 0.0, 1.0, Overflow::Ignore),
        );
        texts(text, &fitted)
    }

    #[test]
    fn english_breaks_between_words_and_drops_the_spaces_at_the_break() {
        assert_eq!(
            wrapped("the quick brown fox", 10.0),
            ["the quick", "brown fox"]
        );
        assert_eq!(wrapped("ab     cd", 3.0), ["ab", "cd"]);
        // 刚好放满
        assert_eq!(wrapped("abc def", 7.0), ["abc def"]);
        assert_eq!(wrapped("abc def", 6.0), ["abc", "def"]);
    }

    #[test]
    fn chinese_breaks_between_any_two_characters() {
        assert_eq!(
            wrapped("提单号上海仓库中文很长", 4.0),
            ["提单号上", "海仓库中", "文很长"]
        );
    }

    #[test]
    fn mixed_text_breaks_between_words_and_around_chinese_characters() {
        assert_eq!(wrapped("MAGPDF公司", 6.0), ["MAGPDF", "公司"]);
        assert_eq!(wrapped("abc 中文def ghi", 7.0), ["abc 中文", "def ghi"]);
        assert_eq!(wrapped("No.中ABCDE", 6.0), ["No.中", "ABCDE"]);
    }

    #[test]
    fn a_word_wider_than_the_box_breaks_between_characters() {
        assert_eq!(wrapped("abcdefghij", 4.0), ["abcd", "efgh", "ij"]);
        assert_eq!(wrapped("a abcdefgh", 4.0), ["a", "abcd", "efgh"]);
    }

    #[test]
    fn manual_newlines_are_kept() {
        assert_eq!(wrapped("ab\n\ncd", 10.0), ["ab", "", "cd"]);
        assert_eq!(wrapped("", 10.0), [""]);
        assert_eq!(wrapped("abcd\nef", 2.0), ["ab", "cd", "ef"]);
    }

    #[test]
    fn closing_punctuation_does_not_start_a_line() {
        assert_eq!(wrapped("提单号上，海", 4.0), ["提单号", "上，海"]);
        assert_eq!(wrapped("价格是百分之5%", 7.0), ["价格是百分之", "5%"]);
        assert_eq!(wrapped("他说“好”了吗", 3.0), ["他说", "“好”", "了吗"]);
        // 实在避不开就算了
        assert_eq!(wrapped("，，，，", 2.0), ["，，", "，，"]);
    }

    #[test]
    fn opening_punctuation_does_not_end_a_line() {
        assert_eq!(wrapped("提单号（上海）", 4.0), ["提单号", "（上海）"]);
        assert_eq!(wrapped("see 《书》", 5.0), ["see", "《书》"]);
    }

    #[test]
    fn leading_spaces_stay_as_an_indent() {
        assert_eq!(wrapped("    indent text", 12.0), ["    indent", "text"]);
        // 缩进后面的词比框还宽：在缩进那一行就断开
        assert_eq!(wrapped("    abcdefgh", 6.0), ["    ab", "cdefgh"]);
        // 加上缩进放不下、单独放得下：缩进单独一行
        assert_eq!(wrapped("    abcde", 6.0), ["", "abcde"]);
    }

    #[test]
    fn a_character_wider_than_the_box_gets_its_own_line() {
        let fitted = fit(&paragraphs("中文"), &rule(0.5, 0.0, 1.0, Overflow::Warn));
        assert_eq!(texts("中文", &fitted), ["中", "文"]);
        assert!(fitted.overflow);
    }

    #[test]
    fn non_breaking_spaces_keep_words_together() {
        assert_eq!(wrapped("a\u{a0}b c", 3.0), ["a\u{a0}b", "c"]);
    }

    /// 一行 10 个字、字号 10：宽 100 pt；一行高 (0.72 + 0.21) × 10 = 9.3 pt。
    #[test]
    fn shrinking_stops_at_the_first_size_that_fits() {
        let text = "abcdefghij";
        let just = fit(&paragraphs(text), &rule(100.0, 9.3, 10.0, Overflow::Shrink));
        assert_eq!((just.size, just.overflow), (10.0, false));
        // 差 0.01 pt 以内算放得下
        let within = fit(
            &paragraphs(text),
            &rule(99.995, 9.295, 10.0, Overflow::Shrink),
        );
        assert_eq!((within.size, within.overflow), (10.0, false));
        let narrower = fit(&paragraphs(text), &rule(99.0, 9.3, 10.0, Overflow::Shrink));
        assert_eq!((narrower.size, narrower.overflow), (9.5, false));
        assert_eq!(texts(text, &narrower), [text]);
    }

    #[test]
    fn text_that_does_not_fit_at_the_minimum_size_is_marked() {
        let text = "abcdefghij";
        let tiny = fit(&paragraphs(text), &rule(20.0, 9.3, 10.0, Overflow::Shrink));
        assert_eq!((tiny.size, tiny.overflow), (6.0, true));
        // 最后一档就是最小字号，不是按 0.5 一步步减出来的
        let odd = fit(
            &paragraphs(text),
            &BoxRule {
                min_size: 7.2,
                ..rule(20.0, 9.3, 10.0, Overflow::Shrink)
            },
        );
        assert_eq!(odd.size, 7.2);
    }

    #[test]
    fn a_size_not_above_the_minimum_is_not_shrunk() {
        for size in [6.0, 5.0] {
            let fitted = fit(
                &paragraphs("abcdefghij"),
                &rule(20.0, 5.0, size, Overflow::Shrink),
            );
            assert_eq!((fitted.size, fitted.overflow), (size, true));
        }
    }

    /// 只限宽不限高：换行总能放下，不缩。
    #[test]
    fn a_width_limit_alone_wraps_without_shrinking() {
        let text = "abcdefghij klm";
        let fitted = fit(&paragraphs(text), &rule(50.0, 0.0, 10.0, Overflow::Shrink));
        assert_eq!((fitted.size, fitted.overflow), (10.0, false));
        assert_eq!(texts(text, &fitted), ["abcde", "fghij", "klm"]);
        // 文字排出来的高：三行
        assert!((fitted.height - (0.72 + 2.4 + 0.21) * 10.0).abs() < 1e-4);
    }

    #[test]
    fn only_warning_keeps_the_size_and_none_checks_nothing() {
        let text = "abcdefghij";
        let warned = fit(&paragraphs(text), &rule(100.0, 5.0, 10.0, Overflow::Warn));
        assert_eq!((warned.size, warned.overflow), (10.0, true));
        let ignored = fit(&paragraphs(text), &rule(100.0, 5.0, 10.0, Overflow::Ignore));
        assert_eq!((ignored.size, ignored.overflow), (10.0, false));
    }

    #[test]
    fn an_empty_box_is_never_too_small() {
        for overflow in [Overflow::Shrink, Overflow::Warn] {
            let fitted = fit(&paragraphs(""), &rule(1.0, 1.0, 10.0, overflow));
            assert_eq!((fitted.size, fitted.overflow), (10.0, false));
            assert!((fitted.height - 9.3).abs() < 1e-4);
        }
    }

    /// 第一行的顶按字形算：比 0.72 高的字（汉字）把基线往下压。
    #[test]
    fn tall_glyphs_on_the_first_line_move_the_baseline_down() {
        let mut tall = paragraphs("中");
        tall[0].tops = vec![0.86];
        let fitted = fit(&tall, &rule(10.0, 0.0, 10.0, Overflow::Ignore));
        assert_eq!(fitted.ascent, 0.86);
        assert!((fitted.height - (0.86 + 0.21) * 10.0).abs() < 1e-4);
    }
}
