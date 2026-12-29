//! `text.page`、`text.rects`（《接口协议》12.3，查找用）：一页上读得出来的字，和其中几段画在页面的什么地方。
//!
//! 字按 PDFium 文字页的先后拼，内容组里面的、看不见的（识别出的文字层）都在。行和行之间是一个 `\n`，PDFium 认为该有
//! 空格的地方一个空格，连着的几个空白收成一个；行尾断词的连字符写成软连字符 U+00AD（PDFium 在它后面不补换行，这里
//! 补上）。没有 Unicode 映射的字、私用区、控制符、零宽字符、文字方向控制符不算字（规矩同 [`crate::text_names`]）。
//! 页面可见区域（CropBox 与 MediaBox 的交集）以外的字也不算：看不见、指不出位置；按网格拆分出来的页、裁过的页上，
//! 旁边那些标签的字就落在那儿。
//!
//! 只读。每次另外加载一份页面（[`Document::load_page`]），读完就关：界面找字时一页一页地问整份文档，一直开着的那
//! 几页（[`crate::edit`] 的 `KEPT_PAGES`，界面正在画、正在改的）不能被挤掉。两次请求之间什么都不记，文档改了读到的
//! 自然是新的。

use magpdf_ipc::messages::{TEXT_RECTS_MAX, TextRange};
use pdfium_sys::{Document, Page, Rect, TextPage};

use crate::edit::EditError;

/// 第 `page` 页（PDFium 的页序号）上读得出来的字。没有字的页是空串。
pub(crate) fn page_text(doc: &Document<'_>, page: usize) -> Result<String, EditError> {
    let page = doc.load_page(page)?;
    let text = page.text()?;
    Ok(PageText::read(&page, &text).text)
}

/// [`page_text`] 里的几段字画在页面的什么地方：和 `ranges` 一一对应，每段几个框（PDF 用户空间，没经过页面旋转），
/// PDFium 按文字对象给（一行里换了对象就另起一个）。段里只有补出来的空格、换行时是空的；可见区域以外的字夹在段
/// 中间时不给它们画框。一次载入文字页做完。
pub(crate) fn text_rects(
    doc: &Document<'_>,
    page: usize,
    ranges: &[TextRange],
) -> Result<Vec<Vec<Rect>>, EditError> {
    if ranges.len() > TEXT_RECTS_MAX as usize {
        return Err(EditError::Argument(format!(
            "一次最多问 {TEXT_RECTS_MAX} 段"
        )));
    }
    if ranges.iter().any(|range| range.from >= range.to) {
        return Err(EditError::Argument("段的起点要在终点前面".to_owned()));
    }
    let page = doc.load_page(page)?;
    let text = page.text()?;
    let found = PageText::read(&page, &text);
    if ranges.iter().any(|range| range.to as usize > found.len()) {
        return Err(EditError::Argument("段超出了这一页的字数".to_owned()));
    }
    Ok(ranges
        .iter()
        .map(|range| {
            found
                .runs(range.from as usize, range.to as usize)
                .flat_map(|(first, count)| text.rects(first, count))
                .collect()
        })
        .collect())
}

/// 一页读出来的字。
#[derive(Default)]
struct PageText {
    text: String,
    /// `text` 里每个码位是 PDFium 文字页里的第几个字到第几个字（代理对占两个）；补出来的空格、换行是 `None`。
    /// 从前往后只增不减。
    spans: Vec<Option<(u32, u32)>>,
    /// 下一个字前面要补一个空格。
    spaced: bool,
    /// 下一个字前面要换行。
    broken: bool,
    /// 代理对的前一半和它的序号（PDFium 按 UTF-16 给基本平面以外的字）。
    high: Option<(u32, u32)>,
    /// 可见区域以外的字在文字页里的序号，从小到大。
    hidden: Vec<usize>,
}

impl PageText {
    fn read(page: &Page<'_>, text: &TextPage<'_>) -> Self {
        let bounds = page.bounding_box();
        let mut out = Self::default();
        for i in 0..text.char_count() {
            out.add(text, i, bounds);
        }
        out
    }

    /// 码位数。
    fn len(&self) -> usize {
        self.spans.len()
    }

    /// 第 `from` 个到第 `to` 个码位（不含 `to`）占文字页里的哪几截：每截是（起点, 个数），可见区域以外的字把一截断开。
    /// 里面只有补出来的空格、换行时一截也没有。
    fn runs(&self, from: usize, to: usize) -> impl Iterator<Item = (usize, usize)> {
        let mut real = self
            .spans
            .get(from..to)
            .unwrap_or_default()
            .iter()
            .flatten();
        let ends = real.next().map(|first| {
            let last = real.next_back().unwrap_or(first);
            (first.0 as usize, last.1 as usize + 1)
        });
        let (start, end) = ends.unwrap_or_default();
        let skipped = self.hidden.partition_point(|&i| i < start);
        let breaks = self.hidden[skipped..]
            .iter()
            .copied()
            .take_while(move |&i| i < end)
            .chain(std::iter::once(end));
        breaks
            .scan(start, |start, stop| {
                let run = (*start, stop.saturating_sub(*start));
                *start = stop + 1;
                Some(run)
            })
            .filter(|&(_, count)| count > 0)
    }

    /// 文字页里第 `i` 个字。`bounds` 是页面的可见区域。
    fn add(&mut self, text: &TextPage<'_>, i: usize, bounds: Option<Rect>) {
        if text.is_generated(i) {
            // PDFium 补的空格、换行
            match text.unicode(i).and_then(char::from_u32) {
                Some('\r' | '\n') => self.broken = true,
                Some(c) if c.is_whitespace() => self.spaced = true,
                _ => {}
            }
            return;
        }
        if !shown(text, i, bounds) {
            self.hidden.push(i);
            return;
        }
        if text.has_unicode_map_error(i) {
            // 没有映射的字 PDFium 给的是字符编码，不能当字用；画不出东西的（零宽或零高，多半是空格）算空白
            if text
                .char_box(i)
                .is_some_and(|b| b.width() <= 1e-3 || b.height() <= 1e-3)
            {
                self.spaced = true;
            }
            return;
        }
        let index = u32::try_from(i).unwrap_or(u32::MAX);
        if text.is_hyphen(i) {
            self.emit('\u{AD}', index, index);
            // 断词的两半分在两行，PDFium 在连字符后面不补换行
            self.broken = true;
            return;
        }
        let unit = text.unicode(i).unwrap_or(0);
        match (self.high.take(), unit) {
            (_, 0xD800..=0xDBFF) => self.high = Some((unit, index)),
            (Some((high, first)), 0xDC00..=0xDFFF) => {
                let code = 0x1_0000 + ((high - 0xD800) << 10) + (unit - 0xDC00);
                if let Some(c) = char::from_u32(code) {
                    self.push(c, first, index);
                }
            }
            // 落单的后一半代理项转不成字，丢掉
            _ => {
                if let Some(c) = char::from_u32(unit) {
                    self.push(c, index, index);
                }
            }
        }
    }

    /// 读出来的一个码位，占文字页里第 `first` 到 `last` 个字。
    fn push(&mut self, c: char, first: u32, last: u32) {
        match c {
            '\r' | '\n' => self.broken = true,
            c if c.is_whitespace() => self.spaced = true,
            // 控制符、零宽字符、文字方向控制符不算字
            c if c.is_control() => {}
            '\u{200B}'..='\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2060}'..='\u{2069}' => {}
            '\u{FEFF}' => {}
            // 读不出原来的字：映射不到时给 U+FFFD，自造字体常映到私用区
            '\u{FFFD}' | '\u{E000}'..='\u{F8FF}' | '\u{F0000}'..='\u{10FFFF}' => {}
            // 原文里就是软连字符的写成 `-`（页面上画的是连字符）；U+00AD 只用来表示“这里断了词”
            '\u{AD}' => self.emit('-', first, last),
            c => self.emit(c, first, last),
        }
    }

    /// 放进一个字，前面该补的空格、换行先补上（开头不补）。
    fn emit(&mut self, c: char, first: u32, last: u32) {
        if !self.text.is_empty() {
            if self.broken {
                self.put('\n', None);
            } else if self.spaced {
                self.put(' ', None);
            }
        }
        (self.broken, self.spaced) = (false, false);
        self.put(c, Some((first, last)));
    }

    fn put(&mut self, c: char, span: Option<(u32, u32)>) {
        self.text.push(c);
        self.spans.push(span);
    }
}

/// 文字页里第 `i` 个字在页面的可见区域里（框的中心在里面）。拿不到框的当在里面。
fn shown(text: &TextPage<'_>, i: usize, bounds: Option<Rect>) -> bool {
    let Some(bounds) = bounds else { return true };
    text.loose_char_box(i)
        .or_else(|| text.char_box(i))
        .is_none_or(|b| bounds.contains((b.left + b.right) / 2.0, (b.bottom + b.top) / 2.0))
}

#[cfg(test)]
mod tests;
