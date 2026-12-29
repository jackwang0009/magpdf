//! `barcode.read`（《接口协议》）要读什么：按选中的对象算出画哪一块，条码组件另算应该编进去什么、静区在哪儿、
//! 模块有多宽（[`Subject`]）。渲染、读码在引擎进程里（`magpdf_print::barcode::inspect`）。只读。
//!
//! 条码组件的符号范围和模块宽度按对象上实际画着的条（二维码是模块）算，不按参数重新编一遍：序号变了、组件还没
//! 跟着重新生成时，画着的和现在参数编出来的不一样长。

use magpdf_components::barcode::gs1_check_digit;
use magpdf_components::template::{self, Vars};
use magpdf_ipc::messages::BarcodeSymbology;
use magpdf_print::barcode::readback::{Component, Expected, Subject, Template};
use pdfium_sys::{Matrix, ObjectKind, Page, PageObject, SegmentKind};

use super::{EditError, ObjectId, Result, Session};
use crate::component::{ComponentKind, ComponentSpec, PT_PER_MM};
use crate::freight_component;
use crate::text_block::Barcode;

/// 回读别的对象时的分辨率。
const DPI: f64 = 300.0;
/// 别的对象四周多画多宽：大小的十分之一，至少 5 mm。
const MARGIN_RATIO: f64 = 0.1;
const MARGIN_MIN_PT: f64 = 5.0 * PT_PER_MM as f64;
const MM_PER_PT: f64 = 25.4 / 72.0;
/// 条码里的数据条最宽几个模块（Code 128、EAN、ITF-14 的宽条都不超过 4）；保护框、托条比这宽。
const WIDEST_BAR: f64 = 4.5;

/// 对象坐标里的矩形 `[左, 下, 右, 上]`。
type Area = [f64; 4];

impl Session<'_> {
    /// 回读对象 `id` 上的条码要画哪一页、读什么。
    pub fn barcode_subject(&self, id: ObjectId) -> Result<(usize, Subject)> {
        let (page, z) = self.locate(id)?;
        let page_obj = self.doc.keep_page(page)?;
        let object = page_obj.object(z).ok_or(EditError::NoObject(id))?;
        // 太新的组件参数的含义可能变了：只认画出来的，不和参数比对
        let subject = ComponentSpec::read(&object)
            .filter(|_| !crate::component::too_new(&object))
            .and_then(|spec| component_subject(&page_obj, &object, &spec))
            .unwrap_or_else(|| object_subject(&object));
        Ok((page, subject))
    }
}

/// 条码组件（和带条码的箱号、提单号、空运单号）要读的；别的组件是 `None`。
fn component_subject(
    page: &Page<'_>,
    object: &PageObject<'_>,
    spec: &ComponentSpec,
) -> Option<Subject> {
    let expected = expected(page, spec)?;
    let two_dimensional = matches!(
        expected.symbology,
        BarcodeSymbology::QrCode | BarcodeSymbology::DataMatrix | BarcodeSymbology::Pdf417
    );
    let matrix = object.matrix().unwrap_or(Matrix::IDENTITY);
    let bars = bars(object);
    let (module, symbol) = symbol_of(&bars, two_dimensional);
    // 左、右、下、上各要几个模块的静区
    let quiet_modules = match (spec.kind, expected.symbology) {
        (ComponentKind::Ean13, _) => [11.0, 7.0, 0.0, 0.0],
        (ComponentKind::UpcA, _) => [9.0, 9.0, 0.0, 0.0],
        (_, BarcodeSymbology::QrCode) => [4.0; 4],
        (_, BarcodeSymbology::DataMatrix) => [1.0; 4],
        (_, BarcodeSymbology::Pdf417) => [2.0; 4],
        _ => [10.0, 10.0, 0.0, 0.0],
    };
    let [left, right, below, above] = quiet_modules.map(|count| count * module);
    let [x0, y0, x1, y1] = symbol;
    let mut quiet = vec![
        [x0 - left, y0 - below, x0, y1 + above],
        [x1, y0 - below, x1 + right, y1 + above],
    ];
    if below > 0.0 {
        quiet.push([x0, y0 - below, x1, y0]);
        quiet.push([x0, y1, x1, y1 + above]);
    }
    let along = f64::from(matrix.a).hypot(f64::from(matrix.b));
    let across = f64::from(matrix.c).hypot(f64::from(matrix.d));
    // 二维码的模块横竖都要够大；一维码只看横着的
    let scale = if two_dimensional {
        along.min(across)
    } else {
        along
    };
    let widest = quiet_modules.into_iter().fold(0.0, f64::max);
    let dpi = match spec.resolved_extra("printerDpi") {
        Some(crate::component::OwnedValue::Str(text)) => text.parse().unwrap_or(DPI),
        _ => DPI,
    };
    Some(Subject {
        to_page: to_f64(matrix),
        symbol,
        quiet: if module > 0.0 { quiet } else { Vec::new() },
        margin: widest * module * scale,
        dpi,
        component: Some(Component {
            expected,
            module_mm: (module * scale * MM_PER_PT) as f32,
        }),
    })
}

/// 别的对象：按它自己的方向读整个对象那一块。
fn object_subject(object: &PageObject<'_>) -> Subject {
    let matrix = object.matrix();
    let (matrix, symbol) = match (object.kind(), matrix) {
        // 图像画在单位正方形上
        (ObjectKind::Image, Some(matrix)) => (matrix, Some([0.0, 0.0, 1.0, 1.0])),
        (ObjectKind::Form, Some(matrix)) => (
            matrix,
            union(object.form_objects().filter_map(|child| area(&child))),
        ),
        (ObjectKind::Path, Some(matrix)) => (
            matrix,
            union(
                object
                    .path_segments()
                    .unwrap_or_default()
                    .iter()
                    .map(|point| {
                        let (x, y) = (f64::from(point.x), f64::from(point.y));
                        [x, y, x, y]
                    }),
            ),
        ),
        _ => (Matrix::IDENTITY, area(object)),
    };
    let symbol = symbol.unwrap_or_default();
    let width = (symbol[2] - symbol[0]) * f64::from(matrix.a).hypot(f64::from(matrix.b));
    let height = (symbol[3] - symbol[1]) * f64::from(matrix.c).hypot(f64::from(matrix.d));
    let size = width.abs().max(height.abs());
    Subject {
        to_page: to_f64(matrix),
        symbol,
        quiet: Vec::new(),
        margin: if size > 0.0 {
            (size * MARGIN_RATIO).max(MARGIN_MIN_PT)
        } else {
            0.0
        },
        dpi: DPI,
        component: None,
    }
}

fn to_f64(matrix: Matrix) -> [f64; 6] {
    [matrix.a, matrix.b, matrix.c, matrix.d, matrix.e, matrix.f].map(f64::from)
}

fn area(object: &PageObject<'_>) -> Option<Area> {
    let bounds = object.bounds()?;
    Some([bounds.left, bounds.bottom, bounds.right, bounds.top].map(f64::from))
}

fn union(areas: impl Iterator<Item = Area>) -> Option<Area> {
    areas.reduce(|a, b| {
        [
            a[0].min(b[0]),
            a[1].min(b[1]),
            a[2].max(b[2]),
            a[3].max(b[3]),
        ]
    })
}

/// 画条（二维码是模块）的那条路径上的每个矩形，组件对象的坐标。画成路径的组件（Code 128）就是它自己；内容是
/// Form 的，是里面最后一条路径（它下面的是白底）。
fn bars(object: &PageObject<'_>) -> Vec<Area> {
    if object.kind() == ObjectKind::Path {
        return subpaths(object, Matrix::IDENTITY);
    }
    let path = object
        .form_objects()
        .filter(|child| child.kind() == ObjectKind::Path)
        .last();
    match path {
        Some(path) => {
            let matrix = path.matrix().unwrap_or(Matrix::IDENTITY);
            subpaths(&path, matrix)
        }
        None => Vec::new(),
    }
}

/// 路径里每条子路径的包围盒，乘上 `matrix`。
fn subpaths(path: &PageObject<'_>, matrix: Matrix) -> Vec<Area> {
    let mut areas: Vec<Area> = Vec::new();
    for segment in path.path_segments().unwrap_or_default() {
        let (x, y) = matrix.apply(segment.x, segment.y);
        let (x, y) = (f64::from(x), f64::from(y));
        match areas.last_mut() {
            Some(area) if segment.kind != SegmentKind::MoveTo => {
                *area = [
                    area[0].min(x),
                    area[1].min(y),
                    area[2].max(x),
                    area[3].max(y),
                ];
            }
            _ => areas.push([x, y, x, y]),
        }
    }
    areas.retain(|area| area[2] > area[0] && area[3] > area[1]);
    areas
}

/// 模块宽度和符号范围（不含静区、保护框、下面的数字）。没有条时都是 0。
fn symbol_of(bars: &[Area], two_dimensional: bool) -> (f64, Area) {
    let width = |a: &Area| a[2] - a[0];
    let module = bars
        .iter()
        .map(|a| {
            if two_dimensional {
                width(a).min(a[3] - a[1])
            } else {
                width(a)
            }
        })
        .fold(f64::INFINITY, f64::min);
    if !module.is_finite() {
        return (0.0, [0.0; 4]);
    }
    if two_dimensional {
        return (module, union(bars.iter().copied()).unwrap_or_default());
    }
    let data: Vec<&Area> = bars
        .iter()
        .filter(|a| width(a) <= WIDEST_BAR * module)
        .collect();
    let mut symbol = [
        f64::INFINITY,
        f64::NEG_INFINITY,
        f64::NEG_INFINITY,
        f64::INFINITY,
    ];
    for bar in &data {
        // 左右取最外面的条，上下取每根条都有的那一段（EAN 的护线往下伸得更长）
        symbol = [
            symbol[0].min(bar[0]),
            symbol[1].max(bar[1]),
            symbol[2].max(bar[2]),
            symbol[3].min(bar[3]),
        ];
    }
    // ITF-14 的上下托条横跨整个宽度，数据条画进它里面的那一截不算
    for bearer in bars.iter().filter(|a| width(a) > WIDEST_BAR * module) {
        let middle = (symbol[1] + symbol[3]) / 2.0;
        if bearer[3] - bearer[1] < (symbol[3] - symbol[1]) / 2.0 {
            if (bearer[1] + bearer[3]) / 2.0 < middle {
                symbol[1] = symbol[1].max(bearer[3]);
            } else {
                symbol[3] = symbol[3].min(bearer[1]);
            }
        }
    }
    if symbol[2] <= symbol[0] || symbol[3] <= symbol[1] {
        return (0.0, [0.0; 4]);
    }
    (module, symbol)
}

/// 条码组件应该读出什么；不带条码的组件是 `None`。
fn expected(page: &Page<'_>, spec: &ComponentSpec) -> Option<Expected> {
    use BarcodeSymbology::{Code39, Code128, DataMatrix, Ean13, Itf, Pdf417, QrCode, UpcA};

    let flag = |key: &str| {
        matches!(
            spec.resolved_extra(key),
            Some(crate::component::OwnedValue::Bool(true))
        )
    };
    let symbology = match spec.kind {
        ComponentKind::Code128 | ComponentKind::Gs1128 => Code128,
        ComponentKind::Qr => QrCode,
        ComponentKind::Code39 => Code39,
        ComponentKind::Ean13 => Ean13,
        ComponentKind::UpcA => UpcA,
        ComponentKind::Itf14 => Itf,
        ComponentKind::DataMatrix => DataMatrix,
        ComponentKind::Pdf417 => Pdf417,
        ComponentKind::Container | ComponentKind::BlNo | ComponentKind::Awb => {
            let (symbology, text) = match freight_component::layout(spec).barcode? {
                Barcode::Code128 { data, .. } => (Code128, data),
                Barcode::Qr(data) => (QrCode, data),
            };
            return Some(Expected {
                symbology,
                text,
                gs1: false,
                template: None,
            });
        }
        _ => return None,
    };
    let gs1 = spec.kind == ComponentKind::Gs1128
        || (spec.kind == ComponentKind::DataMatrix && flag("gs1"));
    let check = spec.kind == ComponentKind::Code39 && flag("checkDigit");
    // 占位符按页面上现在的序号换；画的时候写错的占位符进不来，读不出时按原样比
    let drawn = spec
        .drawn_content(page, None)
        .map_or_else(|_| spec.content.clone(), |drawn| drawn.into_owned());
    let gtin = |length: usize| {
        if drawn.len() + 1 == length && drawn.bytes().all(|b| b.is_ascii_digit()) {
            format!("{drawn}{}", gs1_check_digit(&drawn))
        } else {
            drawn.clone()
        }
    };
    let text = match spec.kind {
        ComponentKind::Ean13 => gtin(13),
        ComponentKind::UpcA => gtin(12),
        ComponentKind::Itf14 => gtin(14),
        ComponentKind::Code39 => {
            let mut text = drawn.to_ascii_uppercase();
            if let Some(extra) = check.then(|| code39_check(&text)).flatten() {
                text.push(extra);
            }
            text
        }
        _ => drawn.clone(),
    };
    // 写了列名的画的是示例，和序号没有关系
    let template = (spec.uses_placeholders() && !spec.uses_columns()).then(|| {
        let marker = Vars {
            n: "\u{0}".to_owned(),
            total: "\u{0}".to_owned(),
            columns: None,
        };
        let mut literals: Vec<String> = template::fill(&spec.content, &marker)
            .unwrap_or_default()
            .split('\u{0}')
            .map(str::to_owned)
            .collect();
        if spec.kind == ComponentKind::Code39 {
            literals.iter_mut().for_each(|l| l.make_ascii_uppercase());
        }
        Template {
            literals,
            check_digit: check
                || matches!(
                    spec.kind,
                    ComponentKind::Ean13 | ComponentKind::UpcA | ComponentKind::Itf14
                ),
        }
    });
    Some(Expected {
        symbology,
        text,
        gs1,
        template,
    })
}

/// Code 39 的字符，下标就是模 43 校验用的值。
const CODE39: &str = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ-. $/+%";

/// Code 39 的模 43 校验字符；内容里有不能编码的字符时是 `None`。
fn code39_check(content: &str) -> Option<char> {
    let mut sum = 0;
    for c in content.chars() {
        sum += CODE39.find(c)?;
    }
    CODE39.chars().nth(sum % 43)
}

#[cfg(test)]
mod tests;
