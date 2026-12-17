//! 改字之后读回核对（方案 5.2 的补充）：生成好的文字对象，先放进一张草稿页把字读回来，和要写的字对得上才交出去。
//!
//! 第 1 级（用原字体的字符码写）靠猜编码：少数怪字体猜错了，写进文件的是别的字，界面上没有任何提示。对用户来说，
//! 字被悄悄写错比改不了更糟。这里用“复制”同一条路（PDFium 的文字页）把字读回来，一个对象一个对象地比；
//! 不一样就由调用方换更稳的办法重新生成（见 [`crate::line_edit::rewrite_line`]、[`crate::retext`]），都不行就报错。
//!
//! 为什么放进草稿页读：新对象还没放进真页面，读的只有它们（一页五千个对象也只读这几个）；读完摘回来，
//! 对不上就销毁，真文档一点没碰过——页面对象表、内容流、撤销记录、版本号都和没改一样。字符码读成什么字只看字体自己的
//! 映射，和对象放在哪一页无关。
//!
//! # 怎么比（[`same_text`]）
//!
//! PDFium 读字时自己会改的几处（都对着它的 `cpdf_textpage.cpp` 核过），比的时候要算进去；除了这几处，读回来的每个字都要
//! 和要写的字完全一样，没有“差不多就行”：
//!
//! - **空白按“有没有”比，不按个数**：PDFium 把连续的空格只留一个；对象开头、结尾的空白可能被它为排版生成的空格吞掉
//!   （行尾连字符前后的空格也会被删），所以两头的空白不比。空白指 [`char::is_whitespace`]（空格、不换行空格、全角空格……），
//!   彼此不分。
//! - **行尾连字符**：下一个对象在下一行时，PDFium 把对象末尾的 `-`（或 U+00AD）标成连字符，字本身换成 0x2。标了连字符的字
//!   当 `-` 读，要写的是 `-` 或 U+00AD 才算一样。
//! - **连字 U+FB00–U+FB06**：PDFium 把它们拆成几个字读出来（ff、fi、fl、ffi、ffl、ſt、st），要写的字里的连字先按同样的表拆开再比。
//!   全角字符、别的兼容字符 PDFium 原样读出来，不特殊处理。
//! - **非 BMP 的字**：Windows 上 PDFium 给的是 UTF-16 的单元，两个代理项合起来才是一个字。
//! - PDFium 说**没有 Unicode 映射**的字（读出来的值只是字符码本身）一律不一样，哪怕值碰巧相等；读成 0 的也不一样。
//! - **从右往左的文字**：PDFium 按双向排版把它们倒过来读（还会镜像括号），而我们是照逻辑顺序写进去的，读回来必然不一样，
//!   所以这样的文字改不了。以前它们会悄悄写成反的。

use pdfium_sys::{DetachedObject, Document, Error as PdfiumError, Page, PageObject, TextPage};

use crate::error::{EditError, Result};

/// 草稿页的边长（点）。读字不看页面边界，有一张页放得下对象的列表就行。
const SCRATCH_SIDE: f32 = 1000.0;

/// PDFium 的文字页里读回来的一个字符（只留核对要用的几项）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Back {
    /// `FPDFText_GetUnicode`。Windows 上是 UTF-16 的一个单元，非 BMP 的字是两个代理项。
    pub unicode: u32,
    /// PDFium 判成行尾连字符（这时它把 `unicode` 换成了 0x2）。
    pub hyphen: bool,
    /// PDFium 说这个字符码没有 Unicode 映射（`unicode` 只是字符码本身）。
    pub unmapped: bool,
}

/// 读回来的结果：对象还给调用方（和放进去时同样的先后），每个对象读到的字。
#[derive(Debug)]
pub struct ReadBack {
    pub objects: Vec<PageObject<'static>>,
    /// 和 `objects` 一一对应；PDFium 为排版生成的空格、换行不在里面。
    pub texts: Vec<Vec<Back>>,
}

fn destroy_all(page: &Page<'_>, objects: impl IntoIterator<Item = PageObject<'static>>) {
    for object in objects {
        page.destroy_object(object);
    }
}

/// 把几个刚生成、还没放进任何页面的文字对象放进一张草稿页，读回每个对象里的字，再摘回来。`page` 是它们本来要去的页面
/// （出了错销毁对象时用）。出错时对象都已销毁，调用方手里不再有它们；读完没出错，对象原样还回来，由调用方放进页面或销毁。
pub fn read_back(
    doc: &Document<'_>,
    page: &Page<'_>,
    objects: Vec<PageObject<'static>>,
) -> Result<ReadBack> {
    if objects.is_empty() {
        return Ok(ReadBack {
            objects,
            texts: Vec::new(),
        });
    }
    let scratch = match doc.create_scratch() {
        Ok(scratch) => scratch,
        Err(error) => {
            destroy_all(page, objects);
            return Err(error.into());
        }
    };
    let blank = match scratch.add_blank_page(0, SCRATCH_SIDE, SCRATCH_SIDE) {
        Ok(blank) => blank,
        Err(error) => {
            destroy_all(page, objects);
            return Err(error.into());
        }
    };
    let handles: Vec<usize> = objects.iter().map(PageObject::handle_id).collect();
    for (z, object) in objects.iter().enumerate() {
        // 插入失败时 PDFium 也接管了这个对象（销毁它）；前面插进去的随草稿页一起销毁，后面还没插的这里销毁
        if let Err(error) = blank.insert_object_at(*object, z) {
            destroy_all(page, objects[z + 1..].iter().copied());
            return Err(error.into());
        }
    }
    // 对象都在草稿页里了：出错返回时它们随草稿页销毁
    let texts = collect_texts(&blank.text()?, &handles);
    let mut back = Vec::with_capacity(handles.len());
    for _ in &handles {
        // 从最前面摘：先放进去的先摘出来，先后不变
        match blank.detach_at(0).map(DetachedObject::release) {
            Ok(Some(object)) => back.push(object),
            _ => {
                destroy_all(page, back);
                return Err(PdfiumError::PageObject.into());
            }
        }
    }
    Ok(ReadBack {
        objects: back,
        texts,
    })
}

/// 只有一个对象的读回核对：读回来和 `wanted` 对得上，对象原样还回来；对不上，对象销毁，返回 `None`（调用方换下一种办法）。
pub fn verify_one(
    doc: &Document<'_>,
    page: &Page<'_>,
    object: PageObject<'static>,
    wanted: &str,
) -> Result<Option<PageObject<'static>>> {
    let ReadBack { mut objects, texts } = read_back(doc, page, vec![object])?;
    let (Some(object), Some(got)) = (objects.pop(), texts.first()) else {
        return Err(EditError::NotEditable);
    };
    let wanted: Vec<char> = wanted.chars().collect();
    if same_text(&wanted, got) {
        Ok(Some(object))
    } else {
        page.destroy_object(object);
        Ok(None)
    }
}

/// 文字页里每个字符归到它所属的对象（`handles` 里的第几个）名下，按字符的先后。
fn collect_texts(text: &TextPage<'_>, handles: &[usize]) -> Vec<Vec<Back>> {
    let mut texts: Vec<Vec<Back>> = vec![Vec::new(); handles.len()];
    for index in 0..text.char_count() {
        // 页面级生成的字符（两个对象之间的空格、换行）没有所属对象
        let Some(handle) = text.text_object_id(index) else {
            continue;
        };
        let Some(slot) = handles.iter().position(|known| *known == handle) else {
            continue;
        };
        // 对象内部为排版生成的空格（字偶距、字距大的地方）也不是文件里的字
        if text.is_generated(index) {
            continue;
        }
        let Some(unicode) = text.unicode(index) else {
            continue;
        };
        texts[slot].push(Back {
            unicode,
            hyphen: text.is_hyphen(index),
            unmapped: text.has_unicode_map_error(index),
        });
    }
    texts
}

/// 比之前的一个字：空白不分，字符一一对应。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Tok {
    Space,
    Char(char),
    /// PDFium 标成行尾连字符的字（只出现在读回来的一边）。
    Hyphen,
    /// 读不成一个字：没有映射、孤立的代理项……（只出现在读回来的一边，和什么都不一样）
    Bad,
}

impl Tok {
    fn of(c: char) -> Self {
        if c.is_whitespace() {
            Self::Space
        } else {
            Self::Char(c)
        }
    }
}

/// PDFium 读字时把连字拆成的几个字（`AddCharInfo` 里的 Unicode 归一化，U+FB00–U+FB06 才拆）。
fn ligature(c: char) -> Option<&'static [char]> {
    Some(match c {
        '\u{FB00}' => &['f', 'f'],
        '\u{FB01}' => &['f', 'i'],
        '\u{FB02}' => &['f', 'l'],
        '\u{FB03}' => &['f', 'f', 'i'],
        '\u{FB04}' => &['f', 'f', 'l'],
        '\u{FB05}' => &['\u{17F}', 't'],
        '\u{FB06}' => &['s', 't'],
        _ => return None,
    })
}

/// 读回来的字符序列译成要比的字：UTF-16 的代理项合起来，标了连字符的读成连字符，没有映射的读成 [`Tok::Bad`]。
fn decode(got: &[Back]) -> Vec<Tok> {
    let mut out = Vec::with_capacity(got.len());
    let mut at = 0;
    while at < got.len() {
        let one = got[at];
        at += 1;
        if one.unmapped {
            out.push(Tok::Bad);
            continue;
        }
        if one.hyphen {
            out.push(Tok::Hyphen);
            continue;
        }
        let unit = one.unicode;
        let low = got
            .get(at)
            .filter(|next| !next.unmapped && !next.hyphen)
            .map(|next| next.unicode)
            .filter(|low| (0xDC00..0xE000).contains(low));
        let decoded = match low {
            Some(low) if (0xD800..0xDC00).contains(&unit) => {
                at += 1;
                char::from_u32(0x1_0000 + ((unit - 0xD800) << 10) + (low - 0xDC00))
            }
            _ => char::from_u32(unit),
        };
        out.push(decoded.map_or(Tok::Bad, Tok::of));
    }
    out
}

/// 一串空白合成一个，去掉两头的空白。
fn squeeze(toks: Vec<Tok>) -> Vec<Tok> {
    let mut out: Vec<Tok> = Vec::with_capacity(toks.len());
    for tok in toks {
        if tok == Tok::Space && out.last().is_none_or(|last| *last == Tok::Space) {
            continue;
        }
        out.push(tok);
    }
    if out.last() == Some(&Tok::Space) {
        out.pop();
    }
    out
}

fn matches(wanted: Tok, got: Tok) -> bool {
    match (wanted, got) {
        (_, Tok::Bad) => false,
        (Tok::Char('-' | '\u{AD}'), Tok::Hyphen) => true,
        (_, Tok::Hyphen) => false,
        (wanted, got) => wanted == got,
    }
}

/// 读回来的字和要写的字是不是一样（规则见本模块开头）。
pub fn same_text(wanted: &[char], got: &[Back]) -> bool {
    let mut want: Vec<Tok> = Vec::with_capacity(wanted.len());
    for &c in wanted {
        match ligature(c) {
            Some(pieces) => want.extend(pieces.iter().map(|&p| Tok::of(p))),
            None => want.push(Tok::of(c)),
        }
    }
    let want = squeeze(want);
    let got = squeeze(decode(got));
    want.len() == got.len() && want.iter().zip(&got).all(|(&w, &g)| matches(w, g))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn back(text: &str) -> Vec<Back> {
        text.chars()
            .map(|c| Back {
                unicode: u32::from(c),
                hyphen: false,
                unmapped: false,
            })
            .collect()
    }

    fn chars(text: &str) -> Vec<char> {
        text.chars().collect()
    }

    fn same(wanted: &str, got: &str) -> bool {
        same_text(&chars(wanted), &back(got))
    }

    #[test]
    fn identical_text_is_the_same() {
        assert!(same("Hello, world!", "Hello, world!"));
        assert!(same("提单号 0042", "提单号 0042"));
        assert!(same("", ""));
    }

    #[test]
    fn any_other_character_is_different() {
        assert!(!same("Test file.x", "Test (]o XÆ"));
        assert!(!same("abc", "abd"));
        assert!(!same("abc", "ab"));
        assert!(!same("ab", "abc"));
        assert!(!same("x", "\0"), "读成 U+0000 是写错了");
        assert!(!same("T x", "T \0"));
        // 大小写、全角半角不分的“差不多”不算一样
        assert!(!same("abc", "ABC"));
        assert!(!same("Ａ", "A"));
    }

    #[test]
    fn whitespace_is_compared_by_presence_not_count() {
        // PDFium 把连续空格抽成一个
        assert!(same("X   Xx", "X Xx"));
        assert!(same("Hello  , world!x", "Hello , world!x"));
        assert!(same("a b", "a  b"));
        // 有没有还是要比的
        assert!(!same("ab", "a b"));
        assert!(!same("a b", "ab"));
        // 不同的空白不分
        assert!(same("a\u{a0}b", "a b"));
        assert!(same("a\u{3000}b", "a b"));
    }

    #[test]
    fn whitespace_at_either_end_is_not_compared() {
        assert!(same(" abc", "abc"));
        assert!(same("abc ", "abc"));
        assert!(same("  abc  ", "abc"));
        assert!(same("abc", " abc "));
        assert!(same(" ", ""));
        assert!(same("", "   "));
        assert!(!same(" abc", "abd"));
    }

    #[test]
    fn a_hyphen_pdfium_marked_at_a_line_end_is_a_hyphen() {
        let hyphen = Back {
            unicode: 0x2,
            hyphen: true,
            unmapped: false,
        };
        let mut got = back("exam");
        got.push(hyphen);
        assert!(same_text(&chars("exam-"), &got));
        assert!(
            same_text(&chars("exam\u{AD}"), &got),
            "软连字符 PDFium 也这样标"
        );
        // 标成连字符的只能是连字符
        assert!(!same_text(&chars("exam_"), &got));
        assert!(!same_text(&chars("exam"), &got));
        // 没标的 - 照常比
        assert!(same("exam-", "exam-"));
        assert!(!same("exam-", "exam"));
        assert!(
            !same("exam\u{AD}", "exam-"),
            "没标连字符时读到的是什么就是什么"
        );
    }

    #[test]
    fn ligatures_are_split_the_way_pdfium_reads_them() {
        assert!(same("o\u{FB01}ce", "ofice"));
        assert!(same("\u{FB00}", "ff"));
        assert!(same("\u{FB01}", "fi"));
        assert!(same("\u{FB02}", "fl"));
        assert!(same("\u{FB03}", "ffi"));
        assert!(same("\u{FB04}", "ffl"));
        assert!(same("\u{FB05}", "\u{17F}t"));
        assert!(same("\u{FB06}", "st"));
        // 反过来不行：要写的是 fi，读回来是连字，说明写成了另一个字
        assert!(!same("fi", "\u{FB01}"));
        assert!(!same("\u{FB01}", "fl"));
        // 全角字符 PDFium 原样读，不归一化
        assert!(same("Ａ１", "Ａ１"));
        assert!(!same("Ａ", "A"));
    }

    #[test]
    fn a_character_without_a_unicode_mapping_never_matches() {
        let unmapped = |c: char| Back {
            unicode: u32::from(c),
            hyphen: false,
            unmapped: true,
        };
        // 读出来的值碰巧和要写的字一样，也不算
        assert!(!same_text(&['A'], &[unmapped('A')]));
        assert!(!same_text(&[' '], &[unmapped(' ')]));
        assert!(!same_text(&['\u{3}'], &[unmapped('\u{3}')]));
    }

    #[test]
    fn surrogate_pairs_are_joined_before_comparing() {
        let units: Vec<Back> = "a😀b"
            .encode_utf16()
            .map(|unit| Back {
                unicode: u32::from(unit),
                hyphen: false,
                unmapped: false,
            })
            .collect();
        assert!(same_text(&chars("a😀b"), &units));
        assert!(!same_text(&chars("a😁b"), &units));
        // 孤立的代理项读不成字
        let lone = [Back {
            unicode: 0xD83D,
            hyphen: false,
            unmapped: false,
        }];
        assert!(!same_text(&['\u{FFFD}'], &lone));
        // 32 位的 PDFium（Linux）直接给码点
        assert!(same_text(
            &chars("😀"),
            &[Back {
                unicode: 0x1F600,
                hyphen: false,
                unmapped: false
            }]
        ));
    }

    #[test]
    fn right_to_left_text_is_read_back_reversed_so_it_never_matches() {
        // PDFium 把按逻辑顺序写进去的希伯来字倒过来读
        assert!(!same("אבג", "גבא"));
        assert!(same("אבג", "אבג"), "读回来的和写的一样才算一样");
    }
}
