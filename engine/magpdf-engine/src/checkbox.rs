use pdfium_sys::{DetachedObject, Matrix, Page, PageObject, Rgba};

use crate::component::{
    BuildError, ComponentKind, ComponentProblem, MARK, PT_PER_MM, build_text, hex_color,
    rect_subpath,
};

const LABEL_GAP: f32 = 1.5 * PT_PER_MM;

/// 勾选框的附加参数，长度、字号均用 pt。
#[derive(Debug, Clone, PartialEq)]
pub struct CheckboxOptions {
    pub state: String,
    pub label_side: String,
    pub line_width: f32,
    pub font_size: f32,
}

/// 默认值见参数定义（`magpdf_components::params`）。
impl Default for CheckboxOptions {
    fn default() -> Self {
        let def = ComponentKind::Checkbox.def();
        // 参数定义的测试保证这几项都有默认值
        let text = |key| def.text_default(key).unwrap_or_default().to_owned();
        let number = |key| def.number_default(key).unwrap_or_default() as f32;
        Self {
            state: text("checkbox.state"),
            label_side: text("checkbox.labelSide"),
            line_width: number("checkbox.lineWidth"),
            font_size: number("checkbox.fontSize"),
        }
    }
}

pub(crate) fn read_options(object: &PageObject<'_>) -> CheckboxOptions {
    let defaults = CheckboxOptions::default();
    let number = |key, default| {
        object
            .mark_string(MARK, key)
            .and_then(|value| value.parse().ok())
            .unwrap_or(default)
    };
    CheckboxOptions {
        state: object.mark_string(MARK, "state").unwrap_or(defaults.state),
        label_side: object
            .mark_string(MARK, "labelSide")
            .unwrap_or(defaults.label_side),
        line_width: number("lineWidth", defaults.line_width),
        font_size: number("fontSize", defaults.font_size),
    }
}

#[derive(Clone, Copy)]
enum State {
    Empty,
    Check,
    Cross,
}

pub(crate) struct Style {
    state: State,
    label_on_left: bool,
    line_width: f32,
    font_size: f32,
    ink: Rgba,
}

impl Style {
    pub(crate) fn parse(
        options: &CheckboxOptions,
        size: f32,
        color: &str,
    ) -> Result<Self, ComponentProblem> {
        let invalid = |key: &'static str, message: &str| ComponentProblem {
            key,
            message: message.to_owned(),
        };
        let state = match options.state.as_str() {
            "empty" => State::Empty,
            "check" => State::Check,
            "cross" => State::Cross,
            _ => return Err(invalid("checkbox.state", "请选择有效的勾选框状态")),
        };
        let label_on_left = match options.label_side.as_str() {
            "left" => true,
            "right" => false,
            _ => return Err(invalid("checkbox.labelSide", "请选择说明文字的位置")),
        };
        let line_width = options.line_width;
        if !line_width.is_finite() || line_width <= 0.0 || line_width > size / 4.0 {
            return Err(invalid(
                "checkbox.lineWidth",
                "线宽须大于 0 且不超过框边长的四分之一",
            ));
        }
        let font_size = options.font_size;
        if !font_size.is_finite() || !(4.0..=200.0).contains(&font_size) {
            return Err(invalid("checkbox.fontSize", "字号要在 4–200 pt 之间"));
        }
        Ok(Self {
            state,
            label_on_left,
            line_width,
            font_size,
            ink: hex_color(color, 255)?,
        })
    }
}

pub(crate) fn build(
    page: &Page<'_>,
    label: &str,
    size: f32,
    style: Style,
    left: f32,
    top: f32,
) -> Result<(DetachedObject, f32), BuildError> {
    let (form, (_, height)) = page
        .document()
        .create_measured_form(|layer| draw(layer, label, size, &style))?;
    form.as_object()
        .set_matrix(Matrix::translation(left, top - height))?;
    Ok((form, height))
}

fn draw(page: &Page<'_>, label: &str, size: f32, style: &Style) -> Result<(f32, f32), BuildError> {
    let label = if label.trim().is_empty() {
        None
    } else {
        let text = build_text(page, label, style.font_size, 0.0, style.font_size)?;
        let bounds = text
            .as_object()
            .bounds()
            .ok_or(pdfium_sys::Error::PageObject)?;
        Some((text, bounds))
    };
    let mut box_left = 0.0;
    let mut width = size;
    let mut height = size;
    if let Some((mut text, bounds)) = label {
        height = height.max(bounds.height());
        width += LABEL_GAP + bounds.width();
        let label_left = if style.label_on_left {
            box_left = bounds.width() + LABEL_GAP;
            0.0
        } else {
            size + LABEL_GAP
        };
        let label_bottom = (height - bounds.height()) / 2.0;
        let object = text.as_object();
        object.set_matrix(Matrix::translation(
            label_left - bounds.left,
            label_bottom - bounds.bottom,
        ))?;
        object.set_fill_color(style.ink)?;
        page.attach(&mut text, page.object_count())?;
    }

    let box_bottom = (height - size) / 2.0;
    let right = box_left + size;
    let top = box_bottom + size;
    let t = style.line_width;
    let mut frame = DetachedObject::adopt(
        PageObject::new_path(box_left, box_bottom).ok_or(pdfium_sys::Error::PageObject)?,
    );
    let path = frame.as_object();
    rect_subpath(&path, box_left, box_bottom, right, top)?;
    rect_subpath(&path, box_left + t, box_bottom + t, right - t, top - t)?;
    path.set_path_fill(false, false)?;
    path.set_fill_color(style.ink)?;
    page.attach(&mut frame, page.object_count())?;
    draw_mark(page, box_left + t, box_bottom + t, size - 2.0 * t, style)?;
    Ok((width, height))
}

fn draw_mark(
    page: &Page<'_>,
    left: f32,
    bottom: f32,
    side: f32,
    style: &Style,
) -> pdfium_sys::Result<()> {
    let at = |x: f32, y: f32| (left + x * side, bottom + y * side);
    let (x, y) = match style.state {
        State::Empty => return Ok(()),
        State::Check => at(0.18, 0.51),
        State::Cross => at(0.24, 0.24),
    };
    let mut mark =
        DetachedObject::adopt(PageObject::new_path(x, y).ok_or(pdfium_sys::Error::PageObject)?);
    let path = mark.as_object();
    if matches!(style.state, State::Check) {
        let (x, y) = at(0.42, 0.27);
        path.line_to(x, y)?;
        let (x, y) = at(0.83, 0.76);
        path.line_to(x, y)?;
    } else {
        let (x, y) = at(0.76, 0.76);
        path.line_to(x, y)?;
        let (x, y) = at(0.24, 0.76);
        path.move_to(x, y)?;
        let (x, y) = at(0.76, 0.24);
        path.line_to(x, y)?;
    }
    path.set_path_stroke(style.line_width.min(side * 0.18), style.ink)?;
    page.attach(&mut mark, page.object_count())
}
