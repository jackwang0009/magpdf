//! 文本组件（《组件参数定义》4.1）：一个矢量 Form，一行一个文字对象，内容里的换行符另起一行（P2 的手动换行，
//! 不自动换行）。
//!
//! - 全是 ASCII 的行用标准字体 Helvetica，不嵌入（和货代编号的文字块一样，黑体的英文字母是等宽的，不好看）；
//!   有别的字（中文）的行挑一份覆盖这些行的系统字体（先找黑体），共用一份只含用到的字的子集
//!   （[`shared_font_for_lines`]），找不到就报参数不合法。
//! - 各行的宽按字形进距算：开头的空格算进去（可以用空格缩进），结尾的空格不算；`extra.align` 按最长的一行
//!   靠左、居中或靠右。只有空白的行不画字，照样占一行。
//! - 上下两行基线的距离是字号的 `extra.lineHeight` 倍。Form 的框从第一行的顶（至少 0.72 个字号，大约是大写
//!   字母的高）到最后一行的基线，并包住全部字形，免得被框裁掉。
//! - 制表符换成 4 个空格；`\r\n`、`\r` 当成换行。

use magpdf_text::compose::{ComposeError, shared_font_for_lines};
use magpdf_text::fontmatch::Family;
use pdfium_sys::{DetachedObject, LoadedFont, Matrix, Page, PageObject, Rect, Rgba};

use crate::component::{BuildError, ComponentSpec};

/// 第一行的顶至少在基线上面这么多个字号（Helvetica 大写字母的高约 0.72 em）。
const MIN_ASCENT: f32 = 0.72;

/// 默认行距（字号的倍数），和参数定义一样。
const DEFAULT_LINE_HEIGHT: f32 = 1.2;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Align {
    Left,
    Center,
    Right,
}

impl Align {
    fn parse(value: Option<&str>) -> Self {
        match value {
            Some("center") => Self::Center,
            Some("right") => Self::Right,
            _ => Self::Left,
        }
    }

    /// 宽 `width` 的一行在最长的一行（宽 `widest`）里从哪里开始。
    fn offset(self, width: f32, widest: f32) -> f32 {
        match self {
            Self::Left => 0.0,
            Self::Center => (widest - width) / 2.0,
            Self::Right => widest - width,
        }
    }
}

/// 内容拆成行：统一换行符，制表符换成空格，去掉每行结尾的空白。
pub(crate) fn split_lines(content: &str) -> Vec<String> {
    content
        .replace("\r\n", "\n")
        .replace('\r', "\n")
        .replace('\t', "    ")
        .split('\n')
        .map(|line| line.trim_end().to_owned())
        .collect()
}

/// 生成 Form，框的左上角放在 `(left, top)`。返回 Form 和它的高（改参数时保留左上角用）。
pub(crate) fn build(
    page: &Page<'_>,
    spec: &ComponentSpec,
    content: &str,
    left: f32,
    top: f32,
) -> Result<(DetachedObject, f32), BuildError> {
    let align = Align::parse(spec.extra_text("align").as_deref());
    let factor = spec
        .extra_number("lineHeight")
        .unwrap_or(DEFAULT_LINE_HEIGHT);
    let lines = split_lines(content);
    let (form, (_, height)) = page
        .document()
        .create_measured_form(|block| draw(block, &lines, spec.size, align, factor * spec.size))?;
    form.as_object()
        .set_matrix(Matrix::translation(left, top - height))?;
    Ok((form, height))
}

/// 一行：文字对象（只有空白的行没有）和按字形进距算的宽。
struct Line {
    text: Option<DetachedObject>,
    advance: f32,
}

fn draw(
    page: &Page<'_>,
    lines: &[String],
    size: f32,
    align: Align,
    line_height: f32,
) -> Result<(f32, f32), BuildError> {
    let made = make_lines(page, lines, size)?;
    let widest = made.iter().map(|line| line.advance).fold(0.0, f32::max);

    // 第一行的基线在 y = 0，往下每行低一个行距；量出全部字形的范围（字形是在原点量的，平移过去）
    let mut ink: Option<Rect> = None;
    let mut placed = Vec::with_capacity(made.len());
    for (index, line) in made.into_iter().enumerate() {
        let Some(text) = line.text else { continue };
        let x = align.offset(line.advance, widest);
        let y = -(index as f32) * line_height;
        if let Some(bounds) = text.as_object().bounds() {
            let moved = Rect {
                left: bounds.left + x,
                bottom: bounds.bottom + y,
                right: bounds.right + x,
                top: bounds.top + y,
            };
            ink = Some(ink.map_or(moved, |all| union(all, moved)));
        }
        placed.push((text, x, y));
    }
    let last_baseline = -(lines.len().saturating_sub(1) as f32) * line_height;
    let left = ink.map_or(0.0, |r| r.left.min(0.0));
    let right = ink.map_or(widest, |r| r.right.max(widest));
    let top = ink.map_or(0.0, |r| r.top).max(MIN_ASCENT * size);
    let bottom = ink.map_or(last_baseline, |r| r.bottom.min(last_baseline));
    let width = (right - left).max(1.0);
    let height = (top - bottom).max(1.0);

    // 摆进框里：框的左下角是 Form 的原点
    for (mut text, x, y) in placed {
        text.as_object()
            .set_matrix(Matrix::translation(x - left, y - bottom))?;
        page.attach(&mut text, page.object_count())?;
    }
    Ok((width, height))
}

fn union(a: Rect, b: Rect) -> Rect {
    Rect {
        left: a.left.min(b.left),
        bottom: a.bottom.min(b.bottom),
        right: a.right.max(b.right),
        top: a.top.max(b.top),
    }
}

const BLACK: Rgba = Rgba {
    r: 0,
    g: 0,
    b: 0,
    a: 255,
};

/// 只有空白的行：不画字，照样占一行。
const BLANK: Line = Line {
    text: None,
    advance: 0.0,
};

/// 逐行生成文字对象。全是 ASCII 的行用标准字体 Helvetica（WinAnsi 编码，字符码就是 ASCII 码）；有中文的行
/// 共用一份系统字体的子集，字体里缺字时报错（不像 OCR 文字层那样丢掉）。
fn make_lines(page: &Page<'_>, lines: &[String], size: f32) -> Result<Vec<Line>, BuildError> {
    let blank = |line: &str| line.trim().is_empty();
    let helvetica = if lines.iter().any(|line| line.is_ascii() && !blank(line)) {
        Some(LoadedFont::load_standard(page.document(), "Helvetica")?)
    } else {
        None
    };
    let chinese: Vec<&str> = lines
        .iter()
        .map(String::as_str)
        .filter(|line| !line.is_ascii() && !blank(line))
        .collect();
    let shared = if chinese.is_empty() {
        None
    } else {
        let shared =
            shared_font_for_lines(page.document(), &chinese, Family::Hei).map_err(font_error)?;
        if !shared.dropped.is_empty() {
            return Err(font_error(ComposeError::NoFont {
                missing: shared.dropped,
            }));
        }
        Some(shared)
    };
    let mut composed = shared.iter().flat_map(|shared| shared.lines.iter());

    let mut made = Vec::with_capacity(lines.len());
    for line in lines {
        if blank(line) {
            made.push(BLANK);
            continue;
        }
        let (font, codes, advance) = match (&helvetica, &shared) {
            (Some(font), _) if line.is_ascii() => (font, None, None),
            (_, Some(shared)) => {
                let composed = composed.next().ok_or(pdfium_sys::Error::PageObject)?;
                (
                    &shared.font,
                    Some(&composed.charcodes),
                    Some(composed.em_width * size),
                )
            }
            _ => return Err(pdfium_sys::Error::PageObject.into()),
        };
        let text = DetachedObject::adopt(PageObject::new_text(page, font, size, Matrix::IDENTITY)?);
        let object = text.as_object();
        let advance = match (codes, advance) {
            // 复合字体走 Identity-H：字符码是子集里的新 GID，不能用 SetText
            (Some(codes), Some(advance)) => {
                if !object.set_charcodes(codes) {
                    return Err(BuildError::Font(
                        "这段文字的字体嵌不进去：写不进字符码".to_owned(),
                    ));
                }
                advance
            }
            _ => {
                object.set_text(line)?;
                let face = object.font().ok_or(pdfium_sys::Error::PageObject)?;
                line.bytes()
                    .map(|byte| face.glyph_width(u32::from(byte), size).unwrap_or(0.0))
                    .sum()
            }
        };
        object.set_fill_color(BLACK)?;
        made.push(Line {
            text: Some(text),
            advance,
        });
    }
    Ok(made)
}

fn font_error(error: ComposeError) -> BuildError {
    match error {
        ComposeError::NoFont { .. } => BuildError::Font(error.to_string()),
        ComposeError::Failed(reason) => {
            BuildError::Font(format!("这段文字的字体嵌不进去：{reason}"))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{Align, split_lines};

    #[test]
    fn lines_split_on_any_newline_and_lose_trailing_blanks() {
        assert_eq!(
            split_lines("SHIPPER:\r\n  MAGPDF CO.  \rTEL\t1\n\n"),
            ["SHIPPER:", "  MAGPDF CO.", "TEL    1", "", ""]
        );
        assert_eq!(split_lines("一行"), ["一行"]);
    }

    #[test]
    fn lines_align_inside_the_widest_one() {
        assert_eq!(Align::Left.offset(30.0, 100.0), 0.0);
        assert_eq!(Align::Center.offset(30.0, 100.0), 35.0);
        assert_eq!(Align::Right.offset(30.0, 100.0), 70.0);
        assert_eq!(Align::parse(Some("center")), Align::Center);
        assert_eq!(Align::parse(None), Align::Left);
    }
}
