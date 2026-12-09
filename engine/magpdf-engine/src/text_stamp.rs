use magpdf_text::compose::{ComposeError, new_text_object_with_weight};
use magpdf_text::fontmatch::Family;
use pdfium_sys::{DetachedObject, LoadedFont, Matrix, Page, PageObject, Rgba};

use crate::component::{BuildError, ComponentProblem, MARK, preserve_top_anchor, rect_subpath};

pub const DEFAULT_COLOR: &str = "#c62828";
pub const DEFAULT_BORDER: &str = "double";
const PADDING: f32 = 2.0 * 72.0 / 25.4;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Border {
    None,
    Single,
    Double,
    Rounded,
}

pub(crate) struct Style {
    ink: Rgba,
    border: Border,
}

impl Style {
    pub(crate) fn parse(color: &str, border: &str) -> Result<Self, ComponentProblem> {
        let rgb = color
            .strip_prefix('#')
            .filter(|hex| hex.len() == 6 && hex.bytes().all(|byte| byte.is_ascii_hexdigit()))
            .and_then(|hex| u32::from_str_radix(hex, 16).ok())
            .ok_or_else(|| ComponentProblem {
                key: "color",
                message: "请输入 #RRGGBB 格式的颜色".to_owned(),
            })?;
        let border = match border {
            "none" => Border::None,
            "single" => Border::Single,
            "double" => Border::Double,
            "rounded" => Border::Rounded,
            _ => {
                return Err(ComponentProblem {
                    key: "border",
                    message: "请选择有效的文字章边框".to_owned(),
                });
            }
        };
        Ok(Self {
            ink: Rgba {
                r: (rgb >> 16) as u8,
                g: (rgb >> 8) as u8,
                b: rgb as u8,
                a: 230,
            },
            border,
        })
    }
}

pub(crate) fn build(
    page: &Page<'_>,
    content: &str,
    size: f32,
    style: Style,
    left: f32,
    top: f32,
) -> Result<(DetachedObject, f32), BuildError> {
    let (form, (_, height)) = page
        .document()
        .create_measured_form(|stamp| draw(stamp, content, size, style))?;
    let object = form.as_object();
    object.set_matrix(Matrix::translation(left, top - height))?;
    object.set_multiply_blend();
    Ok((form, height))
}

fn draw(page: &Page<'_>, content: &str, size: f32, style: Style) -> Result<(f32, f32), BuildError> {
    let normalized = content
        .replace("\r\n", "\n")
        .replace('\r', "\n")
        .replace('\t', "    ");
    let mut lines = Vec::new();
    let mut ink_width = 0.0_f32;
    let mut ascent = 0.72 * size;
    let mut descent = 0.0_f32;
    for line in normalized.split('\n') {
        if line.trim().is_empty() {
            lines.push(None);
        } else {
            let text = make_line(page, line, size)?;
            let bounds = text
                .as_object()
                .bounds()
                .ok_or(pdfium_sys::Error::PageObject)?;
            ink_width = ink_width.max(bounds.width());
            ascent = ascent.max(bounds.top);
            descent = descent.min(bounds.bottom);
            lines.push(Some((text, bounds)));
        }
    }

    let line_height = (size * 1.25).max(ascent - descent + size * 0.15);
    let width = ink_width + 2.0 * PADDING;
    let height =
        ascent - descent + (lines.len().saturating_sub(1) as f32) * line_height + 2.0 * PADDING;
    draw_border(page, width, height, &style)?;
    for (index, line) in lines.into_iter().enumerate() {
        if let Some((mut text, bounds)) = line {
            let left = PADDING + (ink_width - bounds.width()) * 0.5 - bounds.left;
            let baseline = height - PADDING - ascent - index as f32 * line_height;
            text.as_object()
                .set_matrix(Matrix::translation(left, baseline))?;
            text.as_object().set_fill_color(style.ink)?;
            page.attach(&mut text, page.object_count())?;
        }
    }
    Ok((width, height))
}

fn make_line(page: &Page<'_>, line: &str, size: f32) -> Result<DetachedObject, BuildError> {
    if line.is_ascii() {
        let font = LoadedFont::load_standard(page.document(), "Helvetica-Bold")?;
        let text =
            DetachedObject::adopt(PageObject::new_text(page, &font, size, Matrix::IDENTITY)?);
        text.as_object().set_text(line)?;
        return Ok(text);
    }
    let text = new_text_object_with_weight(
        page.document(),
        page,
        line,
        size,
        Matrix::IDENTITY,
        Family::Hei,
        700,
    )
    .map_err(|error| match error {
        ComposeError::NoFont { .. } => BuildError::Font(error.to_string()),
        ComposeError::Failed(reason) => {
            BuildError::Font(format!("这段文字的字体嵌不进去：{reason}"))
        }
    })?;
    Ok(DetachedObject::adopt(text.object))
}

fn draw_border(page: &Page<'_>, width: f32, height: f32, style: &Style) -> pdfium_sys::Result<()> {
    if style.border == Border::None {
        return Ok(());
    }
    let mut object =
        DetachedObject::adopt(PageObject::new_path(0.0, 0.0).ok_or(pdfium_sys::Error::PageObject)?);
    let path = object.as_object();
    if style.border == Border::Rounded {
        rounded_subpath(&path, 0.0, 0.0, width, height, 3.0)?;
        rounded_subpath(&path, 1.2, 1.2, width - 1.2, height - 1.2, 1.8)?;
    } else {
        rect_subpath(&path, 0.0, 0.0, width, height)?;
        rect_subpath(&path, 1.2, 1.2, width - 1.2, height - 1.2)?;
        if style.border == Border::Double {
            rect_subpath(&path, 2.6, 2.6, width - 2.6, height - 2.6)?;
            rect_subpath(&path, 3.2, 3.2, width - 3.2, height - 3.2)?;
        }
    }
    path.set_path_fill(false, false)?;
    path.set_fill_color(style.ink)?;
    page.attach(&mut object, page.object_count())
}

fn rounded_subpath(
    path: &PageObject<'_>,
    left: f32,
    bottom: f32,
    right: f32,
    top: f32,
    radius: f32,
) -> pdfium_sys::Result<()> {
    // 四分之一圆的贝塞尔控制点距圆弧端点约为半径的 0.5523 倍。
    let c = radius * (1.0 - 0.552_284_8);
    path.move_to(left + radius, bottom)?;
    path.line_to(right - radius, bottom)?;
    path.bezier_to(right - c, bottom, right, bottom + c, right, bottom + radius)?;
    path.line_to(right, top - radius)?;
    path.bezier_to(right, top - c, right - c, top, right - radius, top)?;
    path.line_to(left + radius, top)?;
    path.bezier_to(left + c, top, left, top - c, left, top - radius)?;
    path.line_to(left, bottom + radius)?;
    path.bezier_to(left, bottom + c, left + c, bottom, left + radius, bottom)?;
    path.close_path()
}

pub(crate) fn preserve_transform(
    original: &PageObject<'_>,
    replacement: &PageObject<'_>,
) -> pdfium_sys::Result<()> {
    let height = |object: &PageObject<'_>| {
        object
            .mark_string(MARK, "formHeight")
            .and_then(|height| height.parse::<f32>().ok())
            .filter(|height| height.is_finite() && *height > 0.0)
    };
    if let (Some(old_height), Some(new_height)) = (height(original), height(replacement)) {
        preserve_top_anchor(original, replacement, old_height, new_height)?;
    }
    Ok(())
}
