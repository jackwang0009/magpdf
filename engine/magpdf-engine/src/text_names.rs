//! `text.names`（《接口协议》）：图层列表、画布右键清单、属性面板拿来当名字的文字内容——每个顶层文字对象第一行的
//! 字，首尾空白去掉、中间连着的收成一个，最多 [`TEXT_NAME_MAX_CHARS`] 个码点。整页只载入一次文字页、按字扫一遍
//! （一个对象一个对象地读，每次都要载入整页，几千个对象的页上慢得没法用）。只读。
//!
//! 不给名字的：MagPDF 组件、识别出的文字层、内容组里面的字；只有空白的、读不出字的（没有 Unicode 映射、只有私用区
//! 字符）。看不见的字照给：对象本身在图层列表里，名字应当认得出来。和别的字原样叠着画了两遍的（假粗体）这样的
//! 对象 PDFium 只读一份，另一份没有名字。

use std::collections::HashMap;

use magpdf_ipc::messages::TEXT_NAME_MAX_CHARS;
use pdfium_sys::{ObjectKind, Page, Result, TextPage};

use crate::component::ComponentSpec;
use crate::ocr_layer::is_ocr_layer;

/// 一页上顶层文字对象的名字：`(层级, 名字)`，按层级从下到上；没有名字的不在里面。
pub fn text_names(page: &Page<'_>) -> Result<Vec<(usize, String)>> {
    let mut order = Vec::new();
    let mut names: HashMap<usize, Name> = HashMap::new();
    for (z, object) in page.objects().enumerate() {
        if object.kind() == ObjectKind::Text
            && ComponentSpec::read(&object).is_none()
            && !is_ocr_layer(&object)
        {
            names.insert(object.handle_id(), Name::default());
            order.push((z, object.handle_id()));
        }
    }
    if order.is_empty() {
        return Ok(Vec::new());
    }
    let text = page.text()?;
    // 上一个文件里真有的字（不是 PDFium 补出来的）属于哪个对象，和它后面补出来的空格、换行：只有前后两个字是同一个
    // 对象时，补出来的才算这个对象名字里的
    let mut last = None;
    let (mut space, mut newline) = (false, false);
    for i in 0..text.char_count() {
        if text.is_generated(i) {
            match text.unicode(i).and_then(char::from_u32) {
                Some('\r' | '\n') => newline = true,
                Some(c) if c.is_whitespace() => space = true,
                _ => {}
            }
            continue;
        }
        let Some(handle) = text.text_object(i).map(|object| object.handle_id()) else {
            continue;
        };
        let same = last == Some(handle);
        let (spaced, broken) = (same && space, same && newline);
        (last, space, newline) = (Some(handle), false, false);
        let Some(name) = names.get_mut(&handle) else {
            continue;
        };
        name.done |= broken;
        if name.done {
            continue;
        }
        if spaced {
            name.space();
        }
        name.add(&text, i);
    }
    Ok(order
        .into_iter()
        .filter_map(|(z, handle)| {
            let name = names.remove(&handle)?;
            (!name.text.is_empty()).then_some((z, name.text))
        })
        .collect())
}

/// 一个文字对象正在攒的名字。
#[derive(Debug, Default)]
struct Name {
    text: String,
    /// 已经有几个码点。
    len: usize,
    /// 前面有空白还没补上。
    space: bool,
    /// 代理对的前一半（PDFium 按 UTF-16 给基本平面以外的字）。
    high: Option<u32>,
    /// 够长了，或者换行了：后面的字不要了。
    done: bool,
}

impl Name {
    /// 一处空白：下一个字前面补一个空格（开头的不补）。
    fn space(&mut self) {
        self.space = !self.text.is_empty();
    }

    /// 文字页里第 `i` 个字。
    fn add(&mut self, text: &TextPage<'_>, i: usize) {
        if text.has_unicode_map_error(i) {
            // 没有映射的字 PDFium 给的是字符编码，不能当字用；画不出东西的（零宽或零高，多半是空格）算空白
            if text
                .char_box(i)
                .is_some_and(|b| b.width() <= 1e-3 || b.height() <= 1e-3)
            {
                self.space();
            }
            return;
        }
        let unit = if text.is_hyphen(i) {
            u32::from('-')
        } else {
            text.unicode(i).unwrap_or(0)
        };
        let c = match (self.high.take(), unit) {
            (_, 0xD800..=0xDBFF) => {
                self.high = Some(unit);
                return;
            }
            (Some(high), 0xDC00..=0xDFFF) => {
                char::from_u32(0x1_0000 + ((high - 0xD800) << 10) + (unit - 0xDC00))
            }
            // 落单的后一半代理项转不成字，丢掉
            _ => char::from_u32(unit),
        };
        if let Some(c) = c {
            self.push(c);
        }
    }

    fn push(&mut self, c: char) {
        match c {
            '\r' | '\n' => self.done = true,
            c if c.is_whitespace() => self.space(),
            // 控制符、零宽字符、文字方向控制符不算字
            c if c.is_control() => {}
            '\u{200B}'..='\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2060}'..='\u{2069}' => {}
            '\u{FEFF}' => {}
            // 读不出原来的字：映射不到时给 U+FFFD，自造字体常映到私用区
            '\u{FFFD}' | '\u{E000}'..='\u{F8FF}' | '\u{F0000}'..='\u{10FFFF}' => {}
            c => {
                // 有的生成器把连字符映射成软连字符：页面上画的是连字符
                let c = if c == '\u{AD}' { '-' } else { c };
                let more = 1 + usize::from(self.space);
                if self.len + more > TEXT_NAME_MAX_CHARS {
                    self.done = true;
                    return;
                }
                if std::mem::take(&mut self.space) {
                    self.text.push(' ');
                }
                self.text.push(c);
                self.len += more;
            }
        }
    }
}

#[cfg(test)]
mod tests;
