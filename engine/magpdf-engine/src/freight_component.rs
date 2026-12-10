//! 货代编号组件（方案 11.2，《组件参数定义》4.12–4.14）：箱号/封号、提单号、空运单号。
//!
//! 生成一个矢量 Form：上面一到三行文字，下面可以带一个条码（Code 128，提单号还可以是 QR 码），都靠左。
//! 编号写成规整的样子（[`magpdf_components::freight`]）。校验位不对不拦，界面上已经提示过了。
//!
//! 原型的限制：条码不带可读文字（上面的文字就是编号）；Code 128 的模块宽 1 pt，不按打印机分辨率取整；
//! QR 码的模块 0.5 mm、纠错等级 M、带 4 个模块的白色静区；没有字体和对齐参数。

use magpdf_components::freight::{self, AwbNo, ContainerNo};
use magpdf_components::qr;
use magpdf_text::compose::{ComposeError, new_text_object};
use magpdf_text::fontmatch::Family;
use pdfium_sys::{DetachedObject, LoadedFont, Matrix, Page, PageObject, Rgba};

use crate::component::{
    BuildError, ComponentKind, ComponentSpec, PT_PER_MM, code128_modules, hex_color, rect_subpath,
};

/// QR 码一个模块的边长。
const QR_MODULE: f32 = 0.5 * PT_PER_MM;

/// 编号下面的条码。
enum Barcode {
    Code128 { data: String, height: f32 },
    Qr(String),
}

/// 要写的几行文字和条码。
struct Layout {
    lines: Vec<String>,
    barcode: Option<Barcode>,
}

/// 按参数排出要写的内容。参数已经通过检查。
fn layout(spec: &ComponentSpec) -> Layout {
    let text = |key: &str| spec.extra_text(key).unwrap_or_default();
    let with_label = |number: &str| {
        let label = text("label");
        let label = label.trim();
        if label.is_empty() {
            number.to_owned()
        } else {
            format!("{label} {number}")
        }
    };
    let (lines, data) = match spec.kind {
        ComponentKind::Container => {
            let number = ContainerNo::parse(&spec.content)
                .map_or_else(|| spec.content.trim().to_uppercase(), |found| found.number);
            let seal = text("sealNo").trim().to_uppercase();
            let size_type = text("sizeType");
            let size_type = if spec.extra_bool("showIsoCode") {
                freight::iso_size_type(&size_type).map(str::to_owned)
            } else {
                (size_type != "other").then_some(size_type)
            };
            let lines = match text("layout").as_str() {
                "inline" => {
                    let parts: Vec<&str> = [
                        Some(number.as_str()),
                        Some(seal.as_str()),
                        size_type.as_deref(),
                    ]
                    .into_iter()
                    .flatten()
                    .filter(|part| !part.is_empty())
                    .collect();
                    vec![parts.join("/")]
                }
                "stacked" => [Some(number.clone()), Some(seal.clone()), size_type.clone()]
                    .into_iter()
                    .flatten()
                    .filter(|part| !part.is_empty())
                    .collect(),
                _ => {
                    let mut line = format!("CNTR NO.: {number}");
                    if !seal.is_empty() {
                        line.push_str(&format!("  SEAL NO.: {seal}"));
                    }
                    if let Some(size_type) = &size_type {
                        line.push_str(&format!("  TYPE: {size_type}"));
                    }
                    vec![line]
                }
            };
            (lines, number)
        }
        ComponentKind::Awb => {
            let display = text("display");
            let (shown, digits) = AwbNo::parse(&spec.content).map_or_else(
                || {
                    (
                        spec.content.trim().to_owned(),
                        spec.content.trim().to_owned(),
                    )
                },
                |found| (found.display(&display), found.digits()),
            );
            (vec![with_label(&shown)], digits)
        }
        _ => {
            let number = freight::parse_bl(&spec.content)
                .unwrap_or_else(|| spec.content.trim().to_uppercase());
            (vec![with_label(&number)], number)
        }
    };
    let barcode = match text("barcode").as_str() {
        "code128" => Some(Barcode::Code128 {
            data,
            height: spec.extra_number("barHeight").unwrap_or(10.0 * PT_PER_MM),
        }),
        "qr" => Some(Barcode::Qr(data)),
        _ => None,
    };
    Layout { lines, barcode }
}

/// 生成 Form，左上角放在 `(left, top)`。返回 Form 和它的高（改参数时保留左上角用）。
pub(crate) fn build(
    page: &Page<'_>,
    spec: &ComponentSpec,
    left: f32,
    top: f32,
) -> Result<(DetachedObject, f32), BuildError> {
    let ink = hex_color(spec.resolved_color().unwrap_or("#000000"), 255)
        .map_err(BuildError::Parameter)?;
    let layout = layout(spec);
    let (form, (_, height)) = page
        .document()
        .create_measured_form(|block| draw(block, &layout, spec.size, ink))?;
    form.as_object()
        .set_matrix(Matrix::translation(left, top - height))?;
    Ok((form, height))
}

fn draw(page: &Page<'_>, layout: &Layout, size: f32, ink: Rgba) -> Result<(f32, f32), BuildError> {
    let mut lines = Vec::new();
    let mut ascent = 0.72 * size;
    let mut descent = 0.0_f32;
    let mut width = 0.0_f32;
    for line in &layout.lines {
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
                BuildError::Parameter(crate::component::ComponentProblem {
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

/// 一行文字：全是 ASCII 时用标准字体 Helvetica，不嵌入；有中文（前缀文字可以写中文）时嵌入黑体，只嵌用到的字。
fn make_line(page: &Page<'_>, line: &str, size: f32) -> Result<DetachedObject, BuildError> {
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
    use std::collections::BTreeMap;

    use magpdf_components::params::OwnedValue;

    use super::*;

    fn spec(kind: ComponentKind, content: &str, extra: &[(&str, OwnedValue)]) -> ComponentSpec {
        ComponentSpec {
            kind,
            content: content.to_owned(),
            size: 10.0,
            ec_level: None,
            color: None,
            border: None,
            date_format: None,
            checkbox: None,
            extra: extra
                .iter()
                .map(|(key, value)| ((*key).to_owned(), value.clone()))
                .collect::<BTreeMap<_, _>>(),
        }
    }

    fn text(value: &str) -> OwnedValue {
        OwnedValue::Str(value.to_owned())
    }

    #[test]
    fn container_layouts() {
        let lines = |extra: &[(&str, OwnedValue)]| {
            layout(&spec(ComponentKind::Container, "csqu 305438 3", extra)).lines
        };
        assert_eq!(lines(&[]), vec!["CNTR NO.: CSQU3054383  TYPE: 40HQ"]);
        assert_eq!(
            lines(&[("sealNo", text("ml1234567"))]),
            vec!["CNTR NO.: CSQU3054383  SEAL NO.: ML1234567  TYPE: 40HQ"]
        );
        assert_eq!(
            lines(&[
                ("sealNo", text("ML1234567")),
                ("layout", text("inline")),
                ("showIsoCode", OwnedValue::Bool(true)),
            ]),
            vec!["CSQU3054383/ML1234567/45G1"]
        );
        assert_eq!(
            lines(&[("layout", text("inline")), ("sizeType", text("other"))]),
            vec!["CSQU3054383"]
        );
        assert_eq!(
            lines(&[("layout", text("stacked")), ("sealNo", text("ML1234567"))]),
            vec!["CSQU3054383", "ML1234567", "40HQ"]
        );
    }

    #[test]
    fn numbers_with_labels_and_barcodes() {
        let awb = layout(&spec(
            ComponentKind::Awb,
            "99912345675",
            &[("barcode", text("code128"))],
        ));
        assert_eq!(awb.lines, vec!["MAWB NO. 999-1234 5675"]);
        assert!(
            matches!(awb.barcode, Some(Barcode::Code128 { ref data, .. }) if data == "99912345675")
        );
        let plain = layout(&spec(
            ComponentKind::Awb,
            "999-1234 5675",
            &[("display", text("plain")), ("label", text(" "))],
        ));
        assert_eq!(plain.lines, vec!["99912345675"]);
        let bl = layout(&spec(
            ComponentKind::BlNo,
            "maeu 123456789",
            &[("barcode", text("qr")), ("label", text("提单号"))],
        ));
        assert_eq!(bl.lines, vec!["提单号 MAEU123456789"]);
        assert!(matches!(bl.barcode, Some(Barcode::Qr(ref data)) if data == "MAEU123456789"));
    }
}
