//! 回读一个对象上的条码（《接口协议》`barcode.read`）里的纯计算部分：要读的是什么（[`Subject`]）、画页面的哪一块
//! （[`plan`]）、读出来的和组件参数对不对得上（[`matches`]）、静区干不干净（[`quiet_is_clean`]）。渲染和读码在
//! `inspect`（要开 `check` 特性）。
//!
//! 坐标分三套：对象里面的坐标（`to_page` 换到页面的 PDF 用户空间）、页面显示坐标（左上角原点、y 向下、pt）、
//! 画出来的位图的像素。位图按对象自己的方向画：对象里面的 x 轴在图上是水平的，转过任意角度的条码读起来和没转过
//! 一样。

use magpdf_ipc::messages::BarcodeSymbology;

use super::measure::{Luma, Quad};

/// 位图一边最多多少像素：再大就降分辨率。
pub const MAX_SIDE_PX: f64 = 4000.0;

/// 要回读的对象。
#[derive(Debug, Clone, PartialEq)]
pub struct Subject {
    /// 对象里面的坐标换到页面 PDF 用户空间的矩阵 `[a b c d e f]`。
    pub to_page: [f64; 6],
    /// 要读的那一块 `[左, 下, 右, 上]`：条码组件是符号本身（不含静区和下面的数字），别的对象是它的包围盒。
    pub symbol: [f64; 4],
    /// 静区的几块；不是条码组件时没有。
    pub quiet: Vec<[f64; 4]>,
    /// 四周多画多宽（页面上的 pt）。
    pub margin: f64,
    /// 画图的分辨率。
    pub dpi: f64,
    /// 条码组件要核对的东西。
    pub component: Option<Component>,
}

/// 条码组件要核对的。
#[derive(Debug, Clone, PartialEq)]
pub struct Component {
    pub expected: Expected,
    /// 模块打在纸上的宽度（mm），按参数和对象的缩放算出来。
    pub module_mm: f32,
}

/// 条码组件应该读出什么。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Expected {
    /// GS1-128 是 `code128`，ITF-14 是 `itf`。
    pub symbology: BarcodeSymbology,
    pub text: String,
    /// `text` 是 GS1 数据：应用标识符的括号、分隔符不算。
    pub gs1: bool,
    /// 内容里写了 `{n}`、`{N}` 时，固定的几段：序号变过、组件还没跟着重新生成时，读出来的序号和现在的不一样，
    /// 固定的部分对得上就行。
    pub template: Option<Template>,
}

/// 带占位符的内容。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Template {
    /// 占位符前后和之间的固定文字，比占位符多一段（头尾可以是空的）。
    pub literals: Vec<String>,
    /// 固定文字后面还接着一位软件补的校验字符（这一位不再核对：读得出来的 EAN、UPC 校验位本来就对）。
    pub check_digit: bool,
}

/// 画出来的计划。
#[derive(Debug, Clone, PartialEq)]
pub struct Plan {
    /// 页面显示坐标换成位图像素的矩阵（`render_with_matrix` 用的那种）。
    pub matrix: [f64; 6],
    /// 位图的宽、高。
    pub size: [u32; 2],
    /// 符号、静区换到像素坐标以后的四角。
    pub symbol: Quad,
    pub quiet: Vec<Quad>,
    /// 页面上 1 pt 在位图上是几个像素。
    pub scale: f64,
}

impl Plan {
    /// 位图上的点换回页面显示坐标。
    pub fn to_display(&self, [x, y]: [f64; 2]) -> [f64; 2] {
        let [a, b, c, d, e, f] = self.matrix;
        let det = a * d - b * c;
        let (x, y) = (x - e, y - f);
        [(d * x - c * y) / det, (a * y - b * x) / det]
    }
}

fn apply([a, b, c, d, e, f]: [f64; 6], x: f64, y: f64) -> [f64; 2] {
    [a * x + c * y + e, b * x + d * y + f]
}

/// 先 `inner` 后 `outer`。
fn compose(outer: [f64; 6], inner: [f64; 6]) -> [f64; 6] {
    let [a, b, c, d, e, f] = inner;
    let [x, y] = apply(outer, e, f);
    let [oa, ob, oc, od, ..] = outer;
    [
        oa * a + oc * b,
        ob * a + od * b,
        oa * c + oc * d,
        ob * c + od * d,
        x,
        y,
    ]
}

/// 矩形 `[左, 下, 右, 上]` 的四角：左上、右上、右下、左下（对象里面的方向）。
fn corners(map: [f64; 6], [left, bottom, right, top]: [f64; 4]) -> Quad {
    [
        apply(map, left, top),
        apply(map, right, top),
        apply(map, right, bottom),
        apply(map, left, bottom),
    ]
}

/// 画哪一块、怎么画。`display` 是页面 PDF 用户空间换到显示坐标的矩阵。对象退化（矩阵压扁了、大小是零）时 `None`。
pub fn plan(subject: &Subject, display: [f64; 6]) -> Option<Plan> {
    let local = compose(display, subject.to_page);
    let [a, b, ..] = local;
    let length = a.hypot(b);
    if !(length.is_finite() && length > 1e-9) {
        return None;
    }
    let (cos, sin) = (a / length, b / length);
    // 转回来：对象里面的 x 轴变成水平向右
    let upright = [cos, -sin, sin, cos, 0.0, 0.0];
    let turned = compose(upright, local);
    let symbol = corners(turned, subject.symbol);
    let quiet: Vec<Quad> = subject
        .quiet
        .iter()
        .map(|&rect| corners(turned, rect))
        .collect();
    let points = symbol.iter().chain(quiet.iter().flatten());
    let mut low = [f64::INFINITY; 2];
    let mut high = [f64::NEG_INFINITY; 2];
    for point in points {
        for axis in 0..2 {
            low[axis] = low[axis].min(point[axis]);
            high[axis] = high[axis].max(point[axis]);
        }
    }
    let margin = subject.margin.max(0.0);
    let low = low.map(|v| v - margin);
    let high = high.map(|v| v + margin);
    let size = [high[0] - low[0], high[1] - low[1]];
    let largest = size[0].max(size[1]);
    if !(largest.is_finite() && largest > 0.0 && subject.dpi > 0.0) {
        return None;
    }
    // 留 2 个像素给下面对齐像素格的取整
    let scale = (subject.dpi / 72.0).min((MAX_SIDE_PX - 2.0) / largest);
    // 符号的左上角落在整数像素上：模块对得上像素格时边是清楚的
    let corner = [
        symbol.iter().map(|p| p[0]).fold(f64::INFINITY, f64::min),
        symbol.iter().map(|p| p[1]).fold(f64::INFINITY, f64::min),
    ];
    let origin: [f64; 2] = std::array::from_fn(|axis| {
        corner[axis] - ((corner[axis] - low[axis]) * scale - 1e-6).ceil() / scale
    });
    let pixel = |p: [f64; 2]| [(p[0] - origin[0]) * scale, (p[1] - origin[1]) * scale];
    let size: [u32; 2] = std::array::from_fn(|axis| {
        (((high[axis] - origin[axis]) * scale).ceil()).clamp(1.0, MAX_SIDE_PX) as u32
    });
    Some(Plan {
        matrix: [
            scale * cos,
            -scale * sin,
            scale * sin,
            scale * cos,
            -scale * origin[0],
            -scale * origin[1],
        ],
        size,
        symbol: symbol.map(pixel),
        quiet: quiet.into_iter().map(|quad| quad.map(pixel)).collect(),
        scale,
    })
}

/// 点 `p` 在凸四边形里面、离每条边至少 `inset` 吗。
pub(super) fn inside(quad: &Quad, p: [f64; 2], inset: f64) -> bool {
    // 四个角转的方向决定哪一侧是里面
    let area: f64 = (0..4)
        .map(|i| {
            let (a, b) = (quad[i], quad[(i + 1) % 4]);
            a[0] * b[1] - b[0] * a[1]
        })
        .sum();
    let turn = area.signum();
    (0..4).all(|i| {
        let (a, b) = (quad[i], quad[(i + 1) % 4]);
        let edge = [b[0] - a[0], b[1] - a[1]];
        let length = edge[0].hypot(edge[1]);
        if length <= 1e-9 {
            return true;
        }
        let distance = turn * (edge[0] * (p[1] - a[1]) - edge[1] * (p[0] - a[0])) / length;
        distance >= inset
    })
}

/// 对四边形里的每个像素（中心离边至少 `inset`）调一次 `visit`，返回 `false` 时停下。
fn for_each_pixel(
    image: Luma<'_>,
    quad: &Quad,
    inset: f64,
    mut visit: impl FnMut(u8) -> bool,
) -> bool {
    let xs = quad.map(|p| p[0]);
    let ys = quad.map(|p| p[1]);
    let low = |values: [f64; 4]| values.into_iter().fold(f64::INFINITY, f64::min);
    let high = |values: [f64; 4]| values.into_iter().fold(f64::NEG_INFINITY, f64::max);
    let clamp = |value: f64, limit: usize| (value.max(0.0) as usize).min(limit);
    let (x0, x1) = (
        clamp(low(xs).floor(), image.width),
        clamp(high(xs).ceil(), image.width),
    );
    let (y0, y1) = (
        clamp(low(ys).floor(), image.height),
        clamp(high(ys).ceil(), image.height),
    );
    for y in y0..y1 {
        for x in x0..x1 {
            if inside(quad, [x as f64 + 0.5, y as f64 + 0.5], inset)
                && !visit(image.data[y * image.width + x])
            {
                return false;
            }
        }
    }
    true
}

/// 静区里比“白”暗这么多的像素算脏。
const DIRTY_STEP: u8 = 24;
/// “白”再暗也不能低于这个：整块都黑的时候静区不能跟着算干净。
const DIRTY_FLOOR: u8 = 150;
/// 脏像素到这么多个才算被压住（个别像素可能是渲染的毛边）。
const DIRTY_PIXELS: usize = 4;
/// 静区靠边这么多像素不看：条边上的过渡色、页面底色。
const EDGE_INSET: f64 = 1.5;

/// `area` 里“纸”的亮度：偏亮的那一档（第 80 百分位，就是条之间的空）。`area` 里没有像素时是 255。
pub fn light_level(image: Luma<'_>, area: &Quad) -> u8 {
    let mut histogram = [0_usize; 256];
    for_each_pixel(image, area, 0.0, |value| {
        histogram[usize::from(value)] += 1;
        true
    });
    let total: usize = histogram.iter().sum();
    let target = total * 4 / 5;
    let mut seen = 0;
    histogram
        .iter()
        .position(|count| {
            seen += count;
            seen > target
        })
        .map_or(255, |level| level as u8)
}

/// 静区干不干净。静区里比符号里的纸（[`light_level`]）明显暗的像素多于几个就算被压住了。页面底色不是白的、组件
/// 自己的白底都照这个分。
pub fn quiet_is_clean(image: Luma<'_>, symbol: &Quad, quiet: &[Quad]) -> bool {
    let threshold = light_level(image, symbol)
        .saturating_sub(DIRTY_STEP)
        .max(DIRTY_FLOOR);
    let mut dirty = 0;
    quiet.iter().all(|quad| {
        let narrowest = (0..4)
            .map(|i| {
                let (a, b) = (quad[i], quad[(i + 1) % 4]);
                (b[0] - a[0]).hypot(b[1] - a[1])
            })
            .fold(f64::INFINITY, f64::min);
        // 很窄的静区（Data Matrix 的 1 个模块）也要看得到中间
        let inset = EDGE_INSET.min(narrowest / 4.0);
        for_each_pixel(image, quad, inset, |value| {
            if value < threshold {
                dirty += 1;
            }
            dirty < DIRTY_PIXELS
        })
    })
}

/// ZXing 读出来的内容换成人看的样子：UPC-A 读出来是 13 位（前面补了 0），人看的是 12 位。
pub fn shown_text(symbology: BarcodeSymbology, text: String) -> String {
    match text.strip_prefix('0') {
        Some(rest) if symbology == BarcodeSymbology::UpcA && rest.len() == 12 => rest.to_owned(),
        _ => text,
    }
}

/// 读到的这个码按要求的码制算是什么内容；码制对不上时是 `None`。UPC-A 会读成前面带 0 的 EAN-13，反过来也有。
pub fn as_expected(
    wanted: BarcodeSymbology,
    found: BarcodeSymbology,
    text: &str,
) -> Option<String> {
    match (wanted, found) {
        (BarcodeSymbology::UpcA, BarcodeSymbology::Ean13) => {
            text.strip_prefix('0').map(str::to_owned)
        }
        (BarcodeSymbology::Ean13, BarcodeSymbology::UpcA) => Some(format!("0{text}")),
        _ => (wanted == found).then(|| text.to_owned()),
    }
}

/// GS1 数据去掉应用标识符的括号和分隔符的各种写法。
fn strip_gs1(text: &str) -> String {
    text.replace("<GS>", "")
        .replace("<FNC1>", "")
        .chars()
        .filter(|c| !matches!(c, '(' | ')' | '\u{1d}'))
        .collect()
}

/// 读到的码和组件应该编进去的内容对得上吗。
pub fn matches(expected: &Expected, symbology: BarcodeSymbology, text: &str) -> bool {
    let Some(read) = as_expected(expected.symbology, symbology, text) else {
        return false;
    };
    let same = if expected.gs1 {
        strip_gs1(&read) == strip_gs1(&expected.text)
    } else {
        read == expected.text
    };
    same || expected
        .template
        .as_ref()
        .is_some_and(|template| template.fits(&read, expected.gs1))
}

impl Template {
    /// `read` 是不是这个内容换上某个序号、总数以后的样子。
    fn fits(&self, read: &str, gs1: bool) -> bool {
        let body = if self.check_digit {
            let Some((split, _)) = read.char_indices().next_back() else {
                return false;
            };
            &read[..split]
        } else {
            read
        };
        if gs1 {
            let literals: Vec<String> = self.literals.iter().map(|l| strip_gs1(l)).collect();
            digits_between(&strip_gs1(body), &literals)
        } else {
            digits_between(body, &self.literals)
        }
    }
}

/// `text` 是不是 `literals[0]`、几位数字、`literals[1]`、几位数字…… 这样拼起来的。
fn digits_between(text: &str, literals: &[String]) -> bool {
    let Some((first, others)) = literals.split_first() else {
        return false;
    };
    let Some(rest) = text.strip_prefix(first.as_str()) else {
        return false;
    };
    if others.is_empty() {
        return rest.is_empty();
    }
    let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
    (1..=digits).any(|taken| digits_between(&rest[taken..], others))
}

#[cfg(test)]
mod tests;
