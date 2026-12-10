//! 货代编号和大写数量与金额共用的文字块：一个矢量 Form，上面一行或几行文字（靠左），下面可以带一个条码。
//!
//! 全是 ASCII 的行用标准字体 Helvetica，不嵌入；有中文的行嵌入黑体，只嵌用到的字。给了行宽时，超过宽度的行
//! 在词之间换行（中文在字之间），一个词比行宽还宽时单独占一行，不拆开。
//!
//! 原型的限制：条码不带可读文字；Code 128 的模块宽 1 pt，不按打印机分辨率取整；QR 码的模块 0.5 mm、纠错等级 M、
//! 带 4 个模块的白色静区；没有字体和对齐参数。

use magpdf_components::qr;
use magpdf_text::compose::{ComposeError, new_text_object};
use magpdf_text::fontmatch::Family;
use pdfium_sys::{DetachedObject, LoadedFont, Matrix, Page, PageObject, Rgba};

use crate::component::{
    BuildError, ComponentProblem, ComponentSpec, PT_PER_MM, code128_modules, hex_color,
    rect_subpath,
};

/// QR 码一个模块的边长。
const QR_MODULE: f32 = 0.5 * PT_PER_MM;

/// 文字下面的条码。
pub(crate) enum Barcode {
    Code128 { data: String, height: f32 },
    Qr(String),
}

/// 要写的几行文字和条码。
pub(crate) struct Layout {
    pub(crate) lines: Vec<String>,
    pub(crate) barcode: Option<Barcode>,
    /// 行宽（pt）：超过时换行。`None` 不换行。
    pub(crate) wrap: Option<f32>,
}

/// 生成 Form，左上角放在 `(left, top)`，字号和颜色按 `spec`。返回 Form 和它的高（改参数时保留左上角用）。
pub(crate) fn build(
    page: &Page<'_>,
    layout: &Layout,
    spec: &ComponentSpec,
    left: f32,
    top: f32,
) -> Result<(DetachedObject, f32), BuildError> {
    let ink = hex_color(spec.resolved_color().unwrap_or("#000000"), 255)
        .map_err(BuildError::Parameter)?;
    let (form, (_, height)) = page
        .document()
        .create_measured_form(|block| draw(block, layout, spec.size, ink))?;
    form.as_object()
        .set_matrix(Matrix::translation(left, top - height))?;
    Ok((form, height))
}

fn draw(page: &Page<'_>, layout: &Layout, size: f32, ink: Rgba) -> Result<(f32, f32), BuildError> {
    let mut wrapped = Vec::new();
    for line in &layout.lines {
        match layout.wrap {
            Some(width) => wrapped.extend(wrap_line(page, line, size, width)?),
            None => wrapped.push(line.clone()),
        }
    }
    let mut lines = Vec::new();
    let mut ascent = 0.72 * size;
    let mut descent = 0.0_f32;
    let mut width = 0.0_f32;
    for line in &wrapped {
        let text = make_line(page, line, size)?;
        let bounds = text
            .as_object()
            .bounds()
            .ok_or(pdfium_sys::Error::PageObject)?;
        width = width.max(bounds.width());
        ascent = ascent.max(bounds.top);
        descent = descent.min(bounds.bottom);
        lines.push((text, bounds));
    }
    let line_height = (size * 1.2).max(ascent - descent + size * 0.1);
    let text_height = ascent - descent + (lines.len().saturating_sub(1) as f32) * line_height;
    let gap = size * 0.3;

    // 条码在下面，先算它的大小
    let bars = match &layout.barcode {
        Some(Barcode::Code128 { data, height }) => {
            let modules = code128_modules(data).map_err(|_| pdfium_sys::Error::PageObject)?;
            let total: f32 = modules.iter().map(|&m| f32::from(m)).sum();
            Some((Some(modules), None, total, *height))
        }
        Some(Barcode::Qr(data)) => {
            let code = qr::encode(data, qr::ErrorCorrection::Medium).map_err(|_| {
                BuildError::Parameter(ComponentProblem {
                    key: "content",
                    message: "QR 码装不下这个提单号".to_owned(),
                })
            })?;
            let side = (code.size() + 2 * qr::QUIET_ZONE) as f32 * QR_MODULE;
            Some((None, Some(code), side, side))
        }
        None => None,
    };
    let bar_block = bars.as_ref().map_or(0.0, |(_, _, _, height)| gap + height);
    let height = text_height + bar_block;
    if let Some((_, _, bar_width, _)) = &bars {
        width = width.max(*bar_width);
    }

    for (index, (mut text, bounds)) in lines.into_iter().enumerate() {
        let baseline = height - ascent - index as f32 * line_height;
        text.as_object()
            .set_matrix(Matrix::translation(-bounds.left, baseline))?;
        text.as_object().set_fill_color(ink)?;
        page.attach(&mut text, page.object_count())?;
    }
    match bars {
        Some((Some(modules), _, _, bar_height)) => {
            let mut object = DetachedObject::adopt(
                PageObject::new_path(0.0, 0.0).ok_or(pdfium_sys::Error::PageObject)?,
            );
            let path = object.as_object();
            let mut x = 0.0_f32;
            for (index, width) in modules.iter().enumerate() {
                let w = f32::from(*width);
                if index.is_multiple_of(2) {
                    rect_subpath(&path, x, 0.0, x + w, bar_height)?;
                }
                x += w;
            }
            path.set_path_fill(true, false)?;
            path.set_fill_color(ink)?;
            page.attach(&mut object, page.object_count())?;
        }
        Some((None, Some(code), _, side)) => {
            let mut white = DetachedObject::adopt(
                PageObject::new_path(0.0, 0.0).ok_or(pdfium_sys::Error::PageObject)?,
            );
            rect_subpath(&white.as_object(), 0.0, 0.0, side, side)?;
            white.as_object().set_path_fill(true, false)?;
            white.as_object().set_fill_color(Rgba {
                r: 255,
                g: 255,
                b: 255,
                a: 255,
            })?;
            page.attach(&mut white, page.object_count())?;
            let mut modules = DetachedObject::adopt(
                PageObject::new_path(0.0, 0.0).ok_or(pdfium_sys::Error::PageObject)?,
            );
            let path = modules.as_object();
            for row in 0..code.size() {
                let top = side - (qr::QUIET_ZONE + row) as f32 * QR_MODULE;
                for col in 0..code.size() {
                    if code.get_module(col, row) {
                        let left = (qr::QUIET_ZONE + col) as f32 * QR_MODULE;
                        rect_subpath(&path, left, top - QR_MODULE, left + QR_MODULE, top)?;
                    }
                }
            }
            path.set_path_fill(true, false)?;
            path.set_fill_color(ink)?;
            page.attach(&mut modules, page.object_count())?;
        }
        _ => {}
    }
    Ok((width.max(1.0), height))
}

/// 一行拆成可以在中间换行的几段：英文按空格分词（`true` 表示前面原来有空格），中文一个字一段。
fn tokens(line: &str) -> Vec<(String, bool)> {
    fn flush(word: &mut String, space: &mut bool, out: &mut Vec<(String, bool)>) {
        if !word.is_empty() {
            out.push((std::mem::take(word), *space));
            *space = false;
        }
    }
    let mut out = Vec::new();
    let mut word = String::new();
    let mut space_before = false;
    for c in line.chars() {
        if c == ' ' {
            flush(&mut word, &mut space_before, &mut out);
            space_before = true;
        } else if c.is_ascii() {
            word.push(c);
        } else {
            flush(&mut word, &mut space_before, &mut out);
            out.push((c.to_string(), space_before));
            space_before = false;
        }
    }
    flush(&mut word, &mut space_before, &mut out);
    out
}

/// 超过 `width`（pt）的行在词之间（中文在字之间）拆成几行；每次加一段都量一下。
fn wrap_line(
    page: &Page<'_>,
    line: &str,
    size: f32,
    width: f32,
) -> Result<Vec<String>, BuildError> {
    let measure = |text: &str| -> Result<f32, BuildError> {
        let object = make_line(page, text, size)?;
        Ok(object
            .as_object()
            .bounds()
            .map_or(0.0, |bounds| bounds.width()))
    };
    if measure(line)? <= width {
        return Ok(vec![line.to_owned()]);
    }
    let mut lines = Vec::new();
    let mut current = String::new();
    for (token, space) in tokens(line) {
        if current.is_empty() {
            current = token;
            continue;
        }
        let candidate = format!("{current}{}{token}", if space { " " } else { "" });
        if measure(&candidate)? <= width {
            current = candidate;
        } else {
            lines.push(std::mem::replace(&mut current, token));
        }
    }
    if !current.is_empty() {
        lines.push(current);
    }
    Ok(lines)
}

/// 一行文字：全是 ASCII 时用标准字体 Helvetica，不嵌入；有中文时嵌入黑体，只嵌用到的字。
pub(crate) fn make_line(
    page: &Page<'_>,
    line: &str,
    size: f32,
) -> Result<DetachedObject, BuildError> {
    if line.is_ascii() {
        let font = LoadedFont::load_standard(page.document(), "Helvetica")?;
        let text =
            DetachedObject::adopt(PageObject::new_text(page, &font, size, Matrix::IDENTITY)?);
        text.as_object().set_text(line)?;
        return Ok(text);
    }
    let made = new_text_object(
        page.document(),
        page,
        line,
        size,
        Matrix::IDENTITY,
        Family::Hei,
    )
    .map_err(|error| match error {
        ComposeError::NoFont { .. } => BuildError::Font(error.to_string()),
        ComposeError::Failed(reason) => {
            BuildError::Font(format!("这段文字的字体嵌不进去：{reason}"))
        }
    })?;
    Ok(DetachedObject::adopt(made.object))
}

#[cfg(test)]
mod tests {
    use super::tokens;

    #[test]
    fn lines_break_between_words_and_between_chinese_characters() {
        let words = |line: &str| -> Vec<(String, bool)> { tokens(line) };
        assert_eq!(
            words("SAY  TOTAL ONE"),
            vec![
                ("SAY".to_owned(), false),
                ("TOTAL".to_owned(), true),
                ("ONE".to_owned(), true)
            ]
        );
        assert_eq!(
            words("人民币壹元整"),
            ["人", "民", "币", "壹", "元", "整"]
                .iter()
                .map(|c| ((*c).to_owned(), false))
                .collect::<Vec<_>>()
        );
        assert_eq!(
            words("HB/L 号码"),
            vec![
                ("HB/L".to_owned(), false),
                ("号".to_owned(), true),
                ("码".to_owned(), false)
            ]
        );
    }
}
