//! 货代编号组件（方案 11.2，《组件参数定义》4.12–4.14）：箱号/封号、提单号、空运单号。
//!
//! 生成一个矢量 Form（[`crate::text_block`]）：上面一到三行文字，下面可以带一个条码（Code 128，提单号还可以是
//! QR 码），都靠左。
//! 编号写成规整的样子（[`magpdf_components::freight`]）。校验位不对不拦，界面上已经提示过了。
//!
//! 原型的限制：条码不带可读文字（上面的文字就是编号）；Code 128 的模块宽 1 pt，不按打印机分辨率取整；
//! QR 码的模块 0.5 mm、纠错等级 M、带 4 个模块的白色静区；没有字体和对齐参数。

use magpdf_components::freight::{self, AwbNo, ContainerNo};
use pdfium_sys::{DetachedObject, Page};

use crate::component::{BuildError, ComponentKind, ComponentSpec, PT_PER_MM};
use crate::text_block::{self, Barcode, Layout};

/// 按参数排出要写的内容。参数已经通过检查。
pub(crate) fn layout(spec: &ComponentSpec) -> Layout {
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
    Layout {
        lines,
        barcode,
        wrap: None,
    }
}

/// 生成 Form，左上角放在 `(left, top)`。返回 Form 和它的高（改参数时保留左上角用）。
pub(crate) fn build(
    page: &Page<'_>,
    spec: &ComponentSpec,
    left: f32,
    top: f32,
) -> Result<(DetachedObject, f32), BuildError> {
    text_block::build(page, &layout(spec), spec, left, top)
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
