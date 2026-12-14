//! 在亮度图上量条码的模块宽度，并把一维码竖向的范围量准。纯计算，哪个平台都能编译、能测。
//!
//! 输入是 ZXing 报的四个角点（只要大致对，差几个像素不要紧）。先按角点把符号“摆正”成一小块（`Patch`：x 轴沿
//! 符号的方向，一个像素对一个像素），再在这一小块上沿行（二维码也沿列）找明暗交界，交界的位置用相邻采样点线性
//! 插值到亚像素，两个交界之间就是一个游程（一根条或一段空）。
//!
//! 模块宽度取“最窄的那一堆”游程：条码里最窄的条、最窄的空都正好是一个模块。平滑和取阈值会让条偏宽、空偏窄（
//! 或者反过来），所以窄条和窄空分开求平均，再把两个平均值平均，偏的部分互相抵消。比起取最小的游程，这样不受
//! 个别游程的噪声影响；比起“符号总宽度除以模块总数”，这样不用知道每种码制有多少个模块。
//!
//! 二维码的扫描行要落在一行模块的中间：落在两行模块的交界上，一行里一半像素是上一行、一半是下一行，量出来的
//! 游程是错的。所以只取“稳定”的行：它上下各挪一个像素，交界的位置不变。

use std::cmp::Ordering;

/// 亮度图（8 位，0 黑、255 白）的只读视图，一行紧挨着一行。
#[derive(Debug, Clone, Copy)]
pub struct Luma<'a> {
    pub data: &'a [u8],
    pub width: usize,
    pub height: usize,
}

impl Luma<'_> {
    /// 边缘像素往外延伸。
    fn clamped(&self, x: i64, y: i64) -> f64 {
        let x = x.clamp(0, self.width as i64 - 1) as usize;
        let y = y.clamp(0, self.height as i64 - 1) as usize;
        f64::from(self.data[y * self.width + x])
    }

    /// 双线性取样。坐标是连续的：像素 `(i, j)` 盖住 `[i, i+1) × [j, j+1)`，中心在 `(i+0.5, j+0.5)`。
    pub fn sample(&self, x: f64, y: f64) -> f64 {
        let (fx, fy) = (x - 0.5, y - 0.5);
        let (x0, y0) = (fx.floor(), fy.floor());
        let (tx, ty) = (fx - x0, fy - y0);
        let (x0, y0) = (x0 as i64, y0 as i64);
        let top = self.clamped(x0, y0) * (1.0 - tx) + self.clamped(x0 + 1, y0) * tx;
        let bottom = self.clamped(x0, y0 + 1) * (1.0 - tx) + self.clamped(x0 + 1, y0 + 1) * tx;
        top * (1.0 - ty) + bottom * ty
    }
}

/// 符号的四个角（像素，连续坐标）：左上、右上、右下、左下，是相对符号自己的方向说的（ZXing 的约定）。
pub type Quad = [[f64; 2]; 4];

/// 符号的形状，决定怎么量。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Shape {
    /// 一维码：条是竖的，沿水平方向读。
    Linear,
    /// 堆叠的一维码（PDF417 等）：一行行叠起来，每行里的条同一维码；只沿行量。
    Stacked,
    /// 矩阵码（QR、Data Matrix、Aztec）：沿行、沿列都量。
    Matrix,
}

/// 量的结果。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Measured {
    /// 模块宽度（像素）；量不出来时是 `None`。矩阵码沿行、沿列各量一次，取小的。
    pub module_px: Option<f64>,
    /// 符号的外接矩形：左、上、右、下（像素）。一维码的竖向范围按条的实际高度量过，别的就是四个角的外接矩形。
    pub bounds: [f64; 4],
}

/// 摆正时符号四周多留的像素：交界在符号边上的第一个游程要有“外面”的一侧才量得出来。
const MARGIN_PX: f64 = 12.0;

/// 小于这个宽度（像素）的游程不是模块：渲染留下的毛刺。
const MIN_RUN_PX: f64 = 0.8;

/// 最窄的一堆至少要有这么多个游程，条和空各至少要有 `MIN_NARROW_EACH` 个，才信它。
const MIN_RUNS: usize = 16;
const MIN_NARROW_EACH: usize = 4;

/// 黑白两端的亮度差小于这个，对比太低，不量。
const MIN_CONTRAST: f32 = 40.0;

/// 游程里至少这个比例是模块宽度的整数倍（误差不超过 [`FIT_TOLERANCE`]），否则当成量错了。
const MIN_FIT_RATIO: f64 = 0.5;
const FIT_TOLERANCE: f64 = 0.25;

/// 二维码每个方向最多取多少条扫描线。
const MAX_LINES: usize = 200;

/// 摆正后的一小块：`data` 是 `width × height` 个亮度，x 轴沿符号的方向。
struct Patch {
    data: Vec<f32>,
    width: usize,
    height: usize,
}

impl Patch {
    fn at(&self, x: usize, y: usize) -> f32 {
        self.data[y * self.width + x]
    }

    fn row(&self, y: usize) -> &[f32] {
        &self.data[y * self.width..(y + 1) * self.width]
    }
}

/// 摆正的坐标：`origin` 是这一块左上角在图上的位置，`u`、`v` 是它的 x、y 轴（单位向量）。
#[derive(Debug, Clone, Copy)]
struct Frame {
    origin: [f64; 2],
    u: [f64; 2],
    v: [f64; 2],
}

impl Frame {
    /// 摆正后的坐标 `(a, b)` 换回图上的位置。
    fn image_point(&self, a: f64, b: f64) -> [f64; 2] {
        [
            self.origin[0] + a * self.u[0] + b * self.v[0],
            self.origin[1] + a * self.u[1] + b * self.v[1],
        ]
    }
}

/// 把图上 `frame` 指的那一块重采样成 `width × height` 的小块：第 `(i, j)` 个像素的中心取在
/// `origin + (i + 0.5) u + (j + 0.5) v`。
fn rectify(luma: Luma<'_>, frame: &Frame, width: usize, height: usize) -> Patch {
    let mut data = Vec::with_capacity(width * height);
    for j in 0..height {
        let b = j as f64 + 0.5;
        for i in 0..width {
            let a = i as f64 + 0.5;
            let [x, y] = frame.image_point(a, b);
            data.push(luma.sample(x, y) as f32);
        }
    }
    Patch {
        data,
        width,
        height,
    }
}

/// 明暗交界：`pos` 是沿扫描线的位置（连续坐标，第 `i` 个采样的中心在 `i + 0.5`），`to_dark` 是从亮变暗。
#[derive(Debug, Clone, Copy)]
struct Crossing {
    pos: f64,
    to_dark: bool,
}

/// 沿一条线找明暗交界。`at(i)` 是第 `i` 个采样的亮度。
///
/// 带迟滞：亮度要先越过阈值上下各 `hysteresis` 的带子才算翻转，免得噪声在阈值附近来回抖出一串假交界。翻转之后
/// 再往回找亮度真正越过阈值的那一对相邻采样，在它们之间线性插值，得到亚像素的交界位置。
fn find_crossings(
    n: usize,
    at: impl Fn(usize) -> f32,
    threshold: f32,
    hysteresis: f32,
    out: &mut Vec<Crossing>,
) {
    out.clear();
    let (low, high) = (threshold - hysteresis, threshold + hysteresis);
    let mut dark: Option<bool> = None;
    for i in 0..n {
        let value = at(i);
        match dark {
            None => {
                if value < low {
                    dark = Some(true);
                } else if value > high {
                    dark = Some(false);
                }
            }
            Some(was_dark) => {
                let flipped = if was_dark { value > high } else { value < low };
                if !flipped {
                    continue;
                }
                // 往回走，找到最后一个还在阈值原来那一侧的采样
                let mut j = i;
                while j > 0 {
                    let before = at(j - 1);
                    if (was_dark && before <= threshold) || (!was_dark && before >= threshold) {
                        break;
                    }
                    j -= 1;
                }
                if j > 0 {
                    let (a, b) = (f64::from(at(j - 1)), f64::from(at(j)));
                    let t = (f64::from(threshold) - a) / (b - a);
                    out.push(Crossing {
                        pos: (j - 1) as f64 + 0.5 + t,
                        to_dark: !was_dark,
                    });
                }
                dark = Some(!was_dark);
            }
        }
    }
}

/// 一批游程（像素）：条（暗）和空（亮）分开放。
#[derive(Debug, Default)]
struct Runs {
    dark: Vec<f64>,
    light: Vec<f64>,
}

impl Runs {
    /// 两个相邻交界之间是一个游程；第一个交界之前、最后一个之后的不完整，不要。
    fn add(&mut self, crossings: &[Crossing]) {
        for pair in crossings.windows(2) {
            let width = pair[1].pos - pair[0].pos;
            if pair[0].to_dark {
                self.dark.push(width);
            } else {
                self.light.push(width);
            }
        }
    }
}

/// 一行上下各挪 `1` 像素，交界的数量和位置（误差在这个范围内）不变，才算“稳定”。
const STABLE_TOLERANCE_PX: f64 = 0.4;

fn same_edges(a: &[Crossing], b: &[Crossing]) -> bool {
    a.len() == b.len()
        && a.iter()
            .zip(b)
            .all(|(p, q)| p.to_dark == q.to_dark && (p.pos - q.pos).abs() <= STABLE_TOLERANCE_PX)
}

/// 中位数（`sorted` 已经排好序，非空）。
fn median(sorted: &[f64]) -> f64 {
    let n = sorted.len();
    if n % 2 == 1 {
        sorted[n / 2]
    } else {
        (sorted[n / 2 - 1] + sorted[n / 2]) / 2.0
    }
}

fn mean(values: &[f64]) -> f64 {
    values.iter().sum::<f64>() / values.len() as f64
}

/// 一类游程（条，或者空）里最窄的一堆的中位数：从小往大找第一个窗口（宽度在 [lo, 1.3 lo]），里面的游程够多。
///
/// 条和空分开找：边缘取整（PDFium 把单个矩形的边贴到像素上）、墨水扩散会让条比空宽（或者反过来）半个到一个像素，
/// 模块窄的时候两者差得超过 1.3 倍，放在一起找会把窄条和窄空当成两堆。
fn narrowest_cluster(widths: &[f64]) -> Option<f64> {
    let mut sorted: Vec<f64> = widths
        .iter()
        .copied()
        .filter(|width| *width >= MIN_RUN_PX)
        .collect();
    sorted.sort_by(|a, b| a.partial_cmp(b).unwrap_or(Ordering::Equal));
    let need = (sorted.len() / 5).max(3);
    for (start, lo) in sorted.iter().enumerate() {
        let end = sorted.partition_point(|width| *width <= lo * 1.3);
        if end - start >= need {
            return Some(median(&sorted[start..end]));
        }
    }
    None
}

/// 窄条和窄空相差多少倍以内才算一回事：再大多半不是条码。
const MAX_BIAS_RATIO: f64 = 1.6;

/// 从一批游程估计模块宽度（像素）。量不出来、或者结果不可信时返回 `None`。
fn estimate_module(runs: &Runs) -> Option<f64> {
    let all: Vec<f64> = runs
        .dark
        .iter()
        .chain(&runs.light)
        .copied()
        .filter(|width| *width >= MIN_RUN_PX)
        .collect();
    if all.len() < MIN_RUNS {
        return None;
    }

    // 1. 条、空各自最窄的一堆，取平均作为起点
    let dark = narrowest_cluster(&runs.dark)?;
    let light = narrowest_cluster(&runs.light)?;
    if dark.max(light) > MAX_BIAS_RATIO * dark.min(light) {
        return None;
    }
    let mut module = (dark + light) / 2.0;

    // 2. 窄条、窄空分开平均再平均，反复几次到不再变
    for _ in 0..8 {
        let in_band = |width: &&f64| **width >= module * 0.7 && **width <= module * 1.35;
        let dark: Vec<f64> = runs.dark.iter().filter(in_band).copied().collect();
        let light: Vec<f64> = runs.light.iter().filter(in_band).copied().collect();
        if dark.len() < MIN_NARROW_EACH || light.len() < MIN_NARROW_EACH {
            return None;
        }
        let next = (mean(&dark) + mean(&light)) / 2.0;
        let converged = (next - module).abs() < 1e-4;
        module = next;
        if converged {
            break;
        }
    }

    // 3. 大多数游程应该是模块宽度的整数倍，不是的话多半是把噪声当成了模块
    let fits = all
        .iter()
        .filter(|width| {
            let ratio = **width / module;
            ratio >= 0.6 && (ratio - ratio.round()).abs() <= FIT_TOLERANCE
        })
        .count();
    if (fits as f64) < MIN_FIT_RATIO * all.len() as f64 {
        return None;
    }
    Some(module)
}

/// 黑、白两端的亮度：整块里第 2 和第 98 百分位。
fn levels(patch: &Patch) -> (f32, f32) {
    let mut histogram = [0usize; 256];
    for value in &patch.data {
        histogram[value.round().clamp(0.0, 255.0) as usize] += 1;
    }
    let total = patch.data.len();
    let percentile = |fraction: f64| -> f32 {
        let target = (total as f64 * fraction) as usize;
        let mut seen = 0;
        for (level, count) in histogram.iter().enumerate() {
            seen += count;
            if seen > target {
                return level as f32;
            }
        }
        255.0
    };
    (percentile(0.02), percentile(0.98))
}

/// 一维码摆正之后，沿 `reference` 那一行的明暗图案，往上、往下一行一行比，图案变了的地方就是条的上下边。
/// 返回 `(top, bottom)`（摆正坐标里的 y，连续坐标）。比不出来（那一行是空白的）时返回 `None`。
fn bar_extent(
    patch: &Patch,
    columns: (usize, usize),
    reference: usize,
    threshold: f32,
) -> Option<(f64, f64)> {
    let (first, last) = columns;
    if last <= first || reference >= patch.height {
        return None;
    }
    let pattern: Vec<bool> = patch.row(reference)[first..last]
        .iter()
        .map(|value| *value < threshold)
        .collect();
    let dark = pattern.iter().filter(|dark| **dark).count();
    // 参照行得有明有暗，否则比什么都一样
    if dark == 0 || dark == pattern.len() {
        return None;
    }
    let matches = |y: usize| -> bool {
        let differing = patch.row(y)[first..last]
            .iter()
            .zip(&pattern)
            .filter(|(value, dark)| (**value < threshold) != **dark)
            .count();
        (differing as f64) <= 0.08 * pattern.len() as f64
    };
    // 连着两行对不上才算条到头了，免得被一两行的瑕疵拦住
    let mut top = reference;
    let mut misses = 0;
    for y in (0..reference).rev() {
        if matches(y) {
            top = y;
            misses = 0;
        } else {
            misses += 1;
            if misses >= 2 {
                break;
            }
        }
    }
    let mut bottom = reference;
    misses = 0;
    for y in reference + 1..patch.height {
        if matches(y) {
            bottom = y;
            misses = 0;
        } else {
            misses += 1;
            if misses >= 2 {
                break;
            }
        }
    }
    Some((top as f64, bottom as f64 + 1.0))
}

/// 一维码一行一行扫的位置占条高的比例：取中间一段，避开两头可能有的护线、文字。
const LINEAR_ROW_FRACTIONS: [f64; 5] = [0.3, 0.4, 0.5, 0.6, 0.7];

/// 在摆正的小块里，沿 `rows`（行号）把游程收起来，每一行从头扫到尾。`stable` 时只取上下各一行的交界都对得上的行。
fn collect_rows(
    patch: &Patch,
    rows: impl Iterator<Item = usize>,
    threshold: f32,
    hysteresis: f32,
    stable: bool,
    runs: &mut Runs,
) {
    let (mut here, mut above, mut below) = (Vec::new(), Vec::new(), Vec::new());
    for y in rows {
        let scan = |y: usize, out: &mut Vec<Crossing>| {
            let row = patch.row(y);
            find_crossings(row.len(), |i| row[i], threshold, hysteresis, out);
        };
        scan(y, &mut here);
        if stable {
            if y == 0 || y + 1 >= patch.height {
                continue;
            }
            scan(y - 1, &mut above);
            scan(y + 1, &mut below);
            if !(same_edges(&here, &above) && same_edges(&here, &below)) {
                continue;
            }
        }
        runs.add(&here);
    }
}

/// 同 [`collect_rows`]，沿列（总是要稳定的）。
fn collect_columns(
    patch: &Patch,
    columns: impl Iterator<Item = usize>,
    threshold: f32,
    hysteresis: f32,
    runs: &mut Runs,
) {
    let (mut here, mut left, mut right) = (Vec::new(), Vec::new(), Vec::new());
    for x in columns {
        if x == 0 || x + 1 >= patch.width {
            continue;
        }
        let scan = |x: usize, out: &mut Vec<Crossing>| {
            find_crossings(patch.height, |i| patch.at(x, i), threshold, hysteresis, out);
        };
        scan(x, &mut here);
        scan(x - 1, &mut left);
        scan(x + 1, &mut right);
        if same_edges(&here, &left) && same_edges(&here, &right) {
            runs.add(&here);
        }
    }
}

/// 从 `start`（含）到 `end`（不含）里均匀取至多 `MAX_LINES` 个整数。
fn spread(start: usize, end: usize) -> impl Iterator<Item = usize> {
    let count = end.saturating_sub(start);
    let step = count.div_ceil(MAX_LINES).max(1);
    (start..end).step_by(step)
}

/// 外接矩形：左、上、右、下。
fn bounding_box(points: &[[f64; 2]]) -> [f64; 4] {
    let mut bounds = [f64::MAX, f64::MAX, f64::MIN, f64::MIN];
    for [x, y] in points {
        bounds[0] = bounds[0].min(*x);
        bounds[1] = bounds[1].min(*y);
        bounds[2] = bounds[2].max(*x);
        bounds[3] = bounds[3].max(*y);
    }
    bounds
}

/// 摆正的小块最多多少个像素：符号再大也大不过整页，这只是防着角点离谱时一下子分配很多内存。
const MAX_PATCH_PIXELS: f64 = 24_000_000.0;

/// 量一个条码：模块宽度和外接矩形。`shape` 是 `None` 时不量模块宽度（MaxiCode 这样的不查），外接矩形就是
/// 四个角的外接矩形。
///
/// `row_step` 是 ZXing 找一维码时相邻两条扫描线的间隔（像素）：ZXing 报的竖向范围只到它扫到的最上、最下一行，
/// 比条的实际高度小，最多差几个 `row_step`。这里往上下各多摆正这么多，再按条的图案量准高度。
pub fn measure(luma: Luma<'_>, quad: &Quad, shape: Option<Shape>, row_step: f64) -> Measured {
    let fallback = Measured {
        module_px: None,
        bounds: bounding_box(quad),
    };
    let Some(shape) = shape else {
        return fallback;
    };
    let [top_left, top_right, _, bottom_left] = *quad;
    let along = [top_right[0] - top_left[0], top_right[1] - top_left[1]];
    let length = along[0].hypot(along[1]);
    if !length.is_finite() || length < 4.0 {
        return fallback;
    }
    let u = [along[0] / length, along[1] / length];
    // v 垂直于 u，朝“左上到左下”那一边的方向；一维码的这一边没有长度，朝哪边都一样
    let mut v = [-u[1], u[0]];
    let down = [bottom_left[0] - top_left[0], bottom_left[1] - top_left[1]];
    if down[0] * v[0] + down[1] * v[1] < 0.0 {
        v = [-v[0], -v[1]];
    }
    let height = (down[0] * v[0] + down[1] * v[1]).max(0.0);

    // 摆正的小块：符号的左上角在 (margin_u, margin_v)，宽 length、高 height（一维码的高度只是 ZXing 扫到的）
    let margin_u = MARGIN_PX;
    let margin_v = if shape == Shape::Linear {
        4.0 * row_step + 8.0
    } else {
        MARGIN_PX
    };
    let width_px = (length + 2.0 * margin_u).ceil();
    let height_px = (height + 2.0 * margin_v).ceil();
    if !(height_px.is_finite() && width_px * height_px <= MAX_PATCH_PIXELS) {
        return fallback;
    }
    let mut origin = [
        top_left[0] - margin_u * u[0] - margin_v * v[0],
        top_left[1] - margin_u * u[1] - margin_v * v[1],
    ];
    // 符号和图的行列平行时，采样点正好落在像素中心上，不插值，边缘不被抹糊
    let axis_aligned = (u[0].abs() > 0.9999 || u[1].abs() > 0.9999)
        && (v[0].abs() > 0.9999 || v[1].abs() > 0.9999);
    if axis_aligned {
        origin = [origin[0].round(), origin[1].round()];
    }
    let frame = Frame { origin, u, v };
    let patch = rectify(luma, &frame, width_px as usize, height_px as usize);

    let (black, white) = levels(&patch);
    let contrast = white - black;
    let threshold = (black + white) / 2.0;
    let hysteresis = contrast * 0.1;
    let readable = contrast >= MIN_CONTRAST;

    // 符号在小块里占的列、行
    let columns = (
        (margin_u.floor() as usize).min(patch.width),
        ((margin_u + length).ceil() as usize).min(patch.width),
    );
    let rows = (
        (margin_v.floor() as usize).min(patch.height),
        ((margin_v + height).ceil() as usize).min(patch.height),
    );

    let mut runs = Runs::default();
    match shape {
        Shape::Linear => {
            // 参照行：ZXing 扫到的范围的正中。从它往上、往下，图案变了的地方就是条的上下边
            let reference = ((margin_v + height / 2.0).floor() as usize).min(patch.height - 1);
            let extent = if readable {
                bar_extent(&patch, columns, reference, threshold)
            } else {
                None
            };
            let Some((top, bottom)) = extent else {
                return fallback;
            };
            let (left, right) = (margin_u, margin_u + length);
            let corners = [
                frame.image_point(left, top),
                frame.image_point(right, top),
                frame.image_point(right, bottom),
                frame.image_point(left, bottom),
            ];
            let mut module_px = None;
            if bottom - top >= 3.0 {
                let sampled = LINEAR_ROW_FRACTIONS
                    .iter()
                    .map(|fraction| (top + (bottom - top) * fraction).floor() as usize)
                    .map(|row| row.min(patch.height - 1));
                collect_rows(&patch, sampled, threshold, hysteresis, false, &mut runs);
                module_px = estimate_module(&runs);
            }
            Measured {
                module_px,
                bounds: bounding_box(&corners),
            }
        }
        Shape::Stacked | Shape::Matrix => {
            let mut module_px = None;
            if readable {
                collect_rows(
                    &patch,
                    spread(rows.0, rows.1),
                    threshold,
                    hysteresis,
                    true,
                    &mut runs,
                );
                module_px = estimate_module(&runs);
                if shape == Shape::Matrix {
                    let mut column_runs = Runs::default();
                    collect_columns(
                        &patch,
                        spread(columns.0, columns.1),
                        threshold,
                        hysteresis,
                        &mut column_runs,
                    );
                    module_px = match (module_px, estimate_module(&column_runs)) {
                        (Some(a), Some(b)) => Some(a.min(b)),
                        (a, b) => a.or(b),
                    };
                }
            }
            Measured {
                module_px,
                bounds: fallback.bounds,
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use magpdf_components::barcode::{Bearer, Drawing, Settings, Symbology, draw};
    use magpdf_components::qr::{self, ErrorCorrection};

    /// 600 dpi：每 pt 的像素数。
    const PPP: f64 = 600.0 / 72.0;
    const MM_PER_PT: f64 = 25.4 / 72.0;

    /// 一个黑色的矩形：左、上、右、下（pt）。
    type Bar = [f64; 4];

    /// 把 `bars` 画成每 pt `ppp` 个像素的亮度图（黑条、白底），按面积覆盖算每个像素的灰度，和 PDFium 做边缘平滑
    /// 时一样。返回像素、宽、高。
    fn rasterize_at(
        bars: &[Bar],
        width_pt: f64,
        height_pt: f64,
        ppp: f64,
    ) -> (Vec<u8>, usize, usize) {
        let width = (width_pt * ppp).ceil() as usize;
        let height = (height_pt * ppp).ceil() as usize;
        let mut coverage = vec![0.0_f64; width * height];
        for bar in bars {
            let [x0, y0, x1, y1] = bar.map(|v| v * ppp);
            for y in (y0.floor() as usize)..(y1.ceil() as usize).min(height) {
                let dy = (y1.min(y as f64 + 1.0) - y0.max(y as f64)).max(0.0);
                for x in (x0.floor() as usize)..(x1.ceil() as usize).min(width) {
                    let dx = (x1.min(x as f64 + 1.0) - x0.max(x as f64)).max(0.0);
                    coverage[y * width + x] += dx * dy;
                }
            }
        }
        let pixels = coverage
            .iter()
            .map(|c| (255.0 * (1.0 - c.min(1.0))).round() as u8)
            .collect();
        (pixels, width, height)
    }

    /// 600 dpi 的亮度图。
    fn rasterize(bars: &[Bar], width_pt: f64, height_pt: f64) -> (Vec<u8>, usize, usize) {
        rasterize_at(bars, width_pt, height_pt, PPP)
    }

    /// Zint 编出来的画成矩形，左上角放在 `(left, top)`（pt）。
    fn bars_of(drawing: &Drawing, left: f64, top: f64) -> Vec<Bar> {
        drawing
            .bars
            .iter()
            .map(|bar| {
                let (x, y) = (f64::from(bar.x) + left, f64::from(bar.y) + top);
                [x, y, x + f64::from(bar.width), y + f64::from(bar.height)]
            })
            .collect()
    }

    /// 一组条的外接矩形（pt）：左、上、右、下。
    fn extent(bars: &[Bar]) -> [f64; 4] {
        let mut out = [f64::MAX, f64::MAX, f64::MIN, f64::MIN];
        for bar in bars {
            out[0] = out[0].min(bar[0]);
            out[1] = out[1].min(bar[1]);
            out[2] = out[2].max(bar[2]);
            out[3] = out[3].max(bar[3]);
        }
        out
    }

    /// 按外接矩形（pt）给出 ZXing 式的四个角（像素）：往里缩 `inset` 个像素（ZXing 给的竖向范围比条短），
    /// 左右各偏 `jitter` 个像素。
    fn quad_of(rect: [f64; 4], inset: f64, jitter: f64) -> Quad {
        quad_at(rect, inset, jitter, PPP)
    }

    /// 同 [`quad_of`]，每 pt `ppp` 个像素。
    fn quad_at(rect: [f64; 4], inset: f64, jitter: f64, ppp: f64) -> Quad {
        let [left, top, right, bottom] = rect.map(|v| v * ppp);
        [
            [left + jitter, top + inset],
            [right - jitter, top + inset],
            [right - jitter, bottom - inset],
            [left + jitter, bottom - inset],
        ]
    }

    fn view(pixels: &[u8], width: usize, height: usize) -> Luma<'_> {
        Luma {
            data: pixels,
            width,
            height,
        }
    }

    fn assert_module(measured: &Measured, expected_pt: f64, tolerance_mm: f64, what: &str) {
        assert_module_at(measured, expected_pt, tolerance_mm, PPP, what);
    }

    /// 同 [`assert_module`]，每 pt `ppp` 个像素。
    fn assert_module_at(
        measured: &Measured,
        expected_pt: f64,
        tolerance_mm: f64,
        ppp: f64,
        what: &str,
    ) {
        let actual = measured.module_px.expect("量不出模块宽度") / ppp * MM_PER_PT;
        let expected = expected_pt * MM_PER_PT;
        assert!(
            (actual - expected).abs() <= tolerance_mm,
            "{what}：量出 {actual:.4} mm，实际 {expected:.4} mm，差 {:.4} mm",
            actual - expected
        );
    }

    /// 0.25 mm 换成 pt。
    const MODULE_PT: f64 = 0.25 / MM_PER_PT;

    fn linear(symbology: Symbology, content: &str, module_pt: f64) -> Drawing {
        let mut settings = Settings::new(content, module_pt as f32, 40.0);
        settings.show_text = false;
        settings.bearer = Bearer::None;
        draw(symbology, &settings).unwrap()
    }

    #[test]
    fn linear_codes_are_measured_to_a_few_microns() {
        for (symbology, content) in [
            (Symbology::Ean13, "590123412345"),
            (Symbology::Code39, "MAG-0001"),
            (Symbology::Gs1128, "(01)09501101530003(17)261231"),
            (Symbology::Itf14, "0950110153000"),
            (Symbology::UpcA, "01234567890"),
        ] {
            for (module, what) in [
                (MODULE_PT, "0.25 mm"),
                (0.33 / MM_PER_PT, "0.33 mm"),
                (0.5 / MM_PER_PT, "0.5 mm"),
            ] {
                let drawing = linear(symbology, content, module);
                // 摆在不同的小数位置上，覆盖边缘落在像素里的各种位置
                for (left, top) in [(20.0, 15.0), (20.37, 15.21), (20.71, 15.64), (20.93, 15.88)] {
                    let bars = bars_of(&drawing, left, top);
                    let bounds = extent(&bars);
                    let (pixels, width, height) =
                        rasterize(&bars, bounds[2] + 20.0, bounds[3] + 20.0);
                    let measured = measure(
                        view(&pixels, width, height),
                        &quad_of(bounds, 12.0, 1.0),
                        Some(Shape::Linear),
                        13.0,
                    );
                    assert_module(
                        &measured,
                        module,
                        0.005,
                        &format!("{symbology:?} {what} 偏移 {left},{top}"),
                    );
                }
            }
        }
    }

    #[test]
    fn the_bar_height_is_measured_from_the_pattern_not_from_the_corners() {
        // ZXing 给的竖向范围比条短 30 个像素（一维码实际上只有一行扫描线）：上下边从条的图案量
        let drawing = linear(Symbology::Code39, "MAG-0001", MODULE_PT);
        let bars = bars_of(&drawing, 20.0, 15.0);
        let bounds = extent(&bars);
        let (pixels, width, height) = rasterize(&bars, bounds[2] + 20.0, bounds[3] + 20.0);
        for inset in [30.0, 0.0] {
            let measured = measure(
                view(&pixels, width, height),
                &quad_of(bounds, inset, 0.0),
                Some(Shape::Linear),
                13.0,
            );
            let got = measured.bounds.map(|v| v / PPP);
            for (name, got, want) in [
                ("左", got[0], bounds[0]),
                ("上", got[1], bounds[1]),
                ("右", got[2], bounds[2]),
                ("下", got[3], bounds[3]),
            ] {
                assert!(
                    (got - want).abs() < 0.3,
                    "缩进 {inset}：{name}边量出 {got:.2} pt，实际 {want:.2} pt"
                );
            }
        }
        // 只有一行扫描线（没有高度）的：上下只在小块的范围里找，至少包得住那一行，左右还是准的
        let y = (bounds[1] + bounds[3]) / 2.0;
        let line = quad_of([bounds[0], y, bounds[2], y], 0.0, 0.0);
        let measured = measure(
            view(&pixels, width, height),
            &line,
            Some(Shape::Linear),
            13.0,
        );
        let got = measured.bounds.map(|v| v / PPP);
        assert!(got[1] <= y && got[3] >= y, "{got:?} 包不住扫描线 {y}");
        assert!(
            (got[0] - bounds[0]).abs() < 0.3 && (got[2] - bounds[2]).abs() < 0.3,
            "{got:?}"
        );
    }

    #[test]
    fn ean_guard_bars_are_not_part_of_the_measured_height() {
        // EAN-13 的护线比其余的条长，图案不一样，量出来的是主体那一段；左、右、上边仍然是准的
        let drawing = linear(Symbology::Ean13, "590123412345", MODULE_PT);
        let bars = bars_of(&drawing, 20.0, 15.0);
        let bounds = extent(&bars);
        let main_bottom = bars.iter().map(|bar| bar[3]).fold(f64::MAX, f64::min);
        assert!(main_bottom < bounds[3] - 1.0, "护线应该比别的条长");
        let (pixels, width, height) = rasterize(&bars, bounds[2] + 20.0, bounds[3] + 20.0);
        let measured = measure(
            view(&pixels, width, height),
            &quad_of(bounds, 30.0, 0.0),
            Some(Shape::Linear),
            13.0,
        );
        let got = measured.bounds.map(|v| v / PPP);
        assert!((got[0] - bounds[0]).abs() < 0.3, "左边 {}", got[0]);
        assert!((got[1] - bounds[1]).abs() < 0.3, "上边 {}", got[1]);
        assert!((got[2] - bounds[2]).abs() < 0.3, "右边 {}", got[2]);
        assert!(
            got[3] >= main_bottom - 0.3 && got[3] <= bounds[3] + 0.3,
            "下边 {} 在主体 {main_bottom} 和护线 {} 之间",
            got[3],
            bounds[3]
        );
    }

    /// 矩阵码：一个模块一个小方块，按行把连着的合成一条，和引擎里画的一样。
    fn matrix_bars(modules: &[Vec<bool>], module: f64, left: f64, top: f64) -> Vec<Bar> {
        let mut bars = Vec::new();
        for (row, line) in modules.iter().enumerate() {
            let mut col = 0;
            while col < line.len() {
                if !line[col] {
                    col += 1;
                    continue;
                }
                let start = col;
                while col < line.len() && line[col] {
                    col += 1;
                }
                let y = top + row as f64 * module;
                bars.push([
                    left + start as f64 * module,
                    y,
                    left + col as f64 * module,
                    y + module,
                ]);
            }
        }
        bars
    }

    fn qr_modules(content: &str) -> Vec<Vec<bool>> {
        let code = qr::encode(content, ErrorCorrection::Medium).unwrap();
        (0..code.size())
            .map(|y| (0..code.size()).map(|x| code.get_module(x, y)).collect())
            .collect()
    }

    #[test]
    fn qr_codes_are_measured_to_a_few_microns() {
        let modules = qr_modules("MAG-QR-0001 https://example.com/label?id=42");
        let side = modules.len() as f64;
        for (module, what) in [
            (MODULE_PT, "0.25 mm"),
            (0.4 / MM_PER_PT, "0.4 mm"),
            (0.5 / MM_PER_PT, "0.5 mm"),
        ] {
            for (left, top) in [(20.0, 15.0), (20.37, 15.21), (20.71, 15.64)] {
                let bars = matrix_bars(&modules, module, left, top);
                let (pixels, width, height) = rasterize(
                    &bars,
                    left + side * module + 20.0,
                    top + side * module + 20.0,
                );
                let rect = [left, top, left + side * module, top + side * module];
                let measured = measure(
                    view(&pixels, width, height),
                    &quad_of(rect, 0.0, 1.5),
                    Some(Shape::Matrix),
                    13.0,
                );
                assert_module(
                    &measured,
                    module,
                    0.005,
                    &format!("QR {what} 偏移 {left},{top}"),
                );
                // 外接矩形就是四个角的
                assert!((measured.bounds[0] - (rect[0] * PPP + 1.5)).abs() < 1.0e-9);
            }
        }
    }

    #[test]
    fn data_matrix_and_pdf417_are_measured_too() {
        for (symbology, content, shape) in [
            (Symbology::DataMatrix, "MAG-DM-0001 12345678", Shape::Matrix),
            (
                Symbology::Pdf417,
                "MAG-PDF417-0001 ABCDEFGH 12345",
                Shape::Stacked,
            ),
        ] {
            let mut settings = Settings::new(content, MODULE_PT as f32, 0.0);
            settings.show_text = false;
            let drawing = draw(symbology, &settings).unwrap();
            for (left, top) in [(20.0, 15.0), (20.37, 15.21), (20.71, 15.64)] {
                let bars = bars_of(&drawing, left, top);
                let bounds = extent(&bars);
                let (pixels, width, height) = rasterize(&bars, bounds[2] + 20.0, bounds[3] + 20.0);
                let measured = measure(
                    view(&pixels, width, height),
                    &quad_of(bounds, 0.0, 1.0),
                    Some(shape),
                    13.0,
                );
                assert_module(
                    &measured,
                    MODULE_PT,
                    0.005,
                    &format!("{symbology:?} 偏移 {left},{top}"),
                );
            }
        }
    }

    /// 把图和四边形一起转 90° 的整数倍（顺时针 `turns` 次）：条码躺着、倒着放的样子。
    fn turn(
        pixels: &[u8],
        width: usize,
        height: usize,
        quad: Quad,
        turns: usize,
    ) -> (Vec<u8>, usize, usize, Quad) {
        let (mut pixels, mut width, mut height, mut quad) = (pixels.to_vec(), width, height, quad);
        for _ in 0..turns {
            let mut rotated = vec![0_u8; pixels.len()];
            // 顺时针转 90°：(x, y) -> (height - 1 - y, x)，新图宽 height、高 width
            for y in 0..height {
                for x in 0..width {
                    rotated[x * height + (height - 1 - y)] = pixels[y * width + x];
                }
            }
            let map = |[x, y]: [f64; 2]| [height as f64 - y, x];
            quad = quad.map(map);
            pixels = rotated;
            std::mem::swap(&mut width, &mut height);
        }
        (pixels, width, height, quad)
    }

    #[test]
    fn symbols_lying_on_their_side_or_upside_down_are_measured_the_same() {
        let drawing = linear(Symbology::Code39, "ROTATE-90", MODULE_PT);
        let bars = bars_of(&drawing, 20.37, 15.21);
        let bounds = extent(&bars);
        let (pixels, width, height) = rasterize(&bars, bounds[2] + 20.0, bounds[3] + 20.0);
        let quad = quad_of(bounds, 12.0, 1.0);
        let modules = qr_modules("MAG-QR-0001");
        let side = modules.len() as f64;
        let qr_bars = matrix_bars(&modules, MODULE_PT, 20.37, 15.21);
        let (qr_pixels, qr_width, qr_height) = rasterize(
            &qr_bars,
            20.37 + side * MODULE_PT + 20.0,
            15.21 + side * MODULE_PT + 20.0,
        );
        let qr_quad = quad_of(
            [
                20.37,
                15.21,
                20.37 + side * MODULE_PT,
                15.21 + side * MODULE_PT,
            ],
            0.0,
            1.0,
        );
        for turns in 1..4 {
            let (rotated, w, h, rotated_quad) = turn(&pixels, width, height, quad, turns);
            let measured = measure(
                view(&rotated, w, h),
                &rotated_quad,
                Some(Shape::Linear),
                13.0,
            );
            assert_module(
                &measured,
                MODULE_PT,
                0.005,
                &format!("Code 39 转 {} 度", turns * 90),
            );
            let (rotated, w, h, rotated_quad) =
                turn(&qr_pixels, qr_width, qr_height, qr_quad, turns);
            let measured = measure(
                view(&rotated, w, h),
                &rotated_quad,
                Some(Shape::Matrix),
                13.0,
            );
            assert_module(
                &measured,
                MODULE_PT,
                0.005,
                &format!("QR 转 {} 度", turns * 90),
            );
        }
    }

    /// 任意角度：`dark(x, y)` 回答符号坐标（pt）里的点黑不黑，把符号转 `angle` 弧度、放在 `(cx, cy)`（像素）画成图，
    /// 每个像素取 8 × 8 个点。
    fn rasterize_rotated(
        dark: impl Fn(f64, f64) -> bool,
        symbol: [f64; 2],
        angle: f64,
        size: (usize, usize),
        ppp: f64,
    ) -> (Vec<u8>, Quad) {
        let (width, height) = size;
        let (sin, cos) = angle.sin_cos();
        let (center_x, center_y) = (width as f64 / 2.0, height as f64 / 2.0);
        let half = [symbol[0] * ppp / 2.0, symbol[1] * ppp / 2.0];
        // 图上的点 (px, py) 对应符号坐标：先平移到中心，再反向转
        let to_symbol = |px: f64, py: f64| {
            let (dx, dy) = (px - center_x, py - center_y);
            let (sx, sy) = (dx * cos + dy * sin, -dx * sin + dy * cos);
            ((sx + half[0]) / ppp, (sy + half[1]) / ppp)
        };
        let mut pixels = Vec::with_capacity(width * height);
        const N: usize = 8;
        for y in 0..height {
            for x in 0..width {
                let mut count = 0;
                for j in 0..N {
                    for i in 0..N {
                        let (sx, sy) = to_symbol(
                            x as f64 + (i as f64 + 0.5) / N as f64,
                            y as f64 + (j as f64 + 0.5) / N as f64,
                        );
                        if dark(sx, sy) {
                            count += 1;
                        }
                    }
                }
                pixels.push((255.0 * (1.0 - count as f64 / (N * N) as f64)).round() as u8);
            }
        }
        let corner = |sx: f64, sy: f64| {
            let (dx, dy) = (sx * ppp - half[0], sy * ppp - half[1]);
            [
                center_x + dx * cos - dy * sin,
                center_y + dx * sin + dy * cos,
            ]
        };
        let quad = [
            corner(0.0, 0.0),
            corner(symbol[0], 0.0),
            corner(symbol[0], symbol[1]),
            corner(0.0, symbol[1]),
        ];
        (pixels, quad)
    }

    #[test]
    fn slightly_rotated_symbols_are_measured_through_the_rectified_patch() {
        // QR：任意角度，模块是正方形，格子一查就知道黑不黑
        let modules = qr_modules("MAG-QR-0001 rotated");
        let side = modules.len();
        let qr_size = side as f64 * MODULE_PT;
        let size = (
            (qr_size * PPP * 1.6) as usize,
            (qr_size * PPP * 1.6) as usize,
        );
        for degrees in [4.0_f64, 12.0, 33.0] {
            let (pixels, quad) = rasterize_rotated(
                |x, y| {
                    let (col, row) = ((x / MODULE_PT).floor(), (y / MODULE_PT).floor());
                    col >= 0.0
                        && row >= 0.0
                        && (col as usize) < side
                        && (row as usize) < side
                        && modules[row as usize][col as usize]
                },
                [qr_size, qr_size],
                degrees.to_radians(),
                size,
                PPP,
            );
            let measured = measure(
                view(&pixels, size.0, size.1),
                &quad,
                Some(Shape::Matrix),
                13.0,
            );
            assert_module(&measured, MODULE_PT, 0.01, &format!("QR 转 {degrees} 度"));
        }
        // 一维码：条是一段段 x 区间，二分查
        let drawing = linear(Symbology::Code39, "TILT-5", MODULE_PT);
        let bars = bars_of(&drawing, 0.0, 0.0);
        let bounds = extent(&bars);
        let (left, top) = (bounds[0], bounds[1]);
        let mut spans: Vec<(f64, f64)> = bars.iter().map(|b| (b[0] - left, b[2] - left)).collect();
        spans.sort_by(|a, b| a.0.total_cmp(&b.0));
        let (symbol_w, symbol_h) = (bounds[2] - bounds[0], bounds[3] - bounds[1]);
        let size = (
            ((symbol_w * PPP) * 1.4) as usize + 80,
            ((symbol_w * PPP) * 0.5) as usize + 120,
        );
        let _ = top;
        for degrees in [3.0_f64, 7.0] {
            let (pixels, quad) = rasterize_rotated(
                |x, y| {
                    if y < 0.0 || y > symbol_h || x < 0.0 {
                        return false;
                    }
                    let index = spans.partition_point(|span| span.0 <= x);
                    index > 0 && x < spans[index - 1].1
                },
                [symbol_w, symbol_h],
                degrees.to_radians(),
                size,
                PPP,
            );
            // ZXing 的一维码竖向范围比条短：缩进去一点
            let shrink = |q: Quad| {
                let mid = |a: [f64; 2], b: [f64; 2]| [(a[0] + b[0]) / 2.0, (a[1] + b[1]) / 2.0];
                let toward = |from: [f64; 2], to: [f64; 2], amount: f64| {
                    let length = (to[0] - from[0]).hypot(to[1] - from[1]);
                    [
                        from[0] + (to[0] - from[0]) * amount / length,
                        from[1] + (to[1] - from[1]) * amount / length,
                    ]
                };
                let _ = mid;
                [
                    toward(q[0], q[3], 20.0),
                    toward(q[1], q[2], 20.0),
                    toward(q[2], q[1], 20.0),
                    toward(q[3], q[0], 20.0),
                ]
            };
            let measured = measure(
                view(&pixels, size.0, size.1),
                &shrink(quad),
                Some(Shape::Linear),
                13.0,
            );
            assert_module(
                &measured,
                MODULE_PT,
                0.01,
                &format!("Code 39 转 {degrees} 度"),
            );
        }
    }

    #[test]
    fn blank_noisy_or_flat_images_give_no_module_width() {
        let shape = Some(Shape::Matrix);
        let quad: Quad = [[20.0, 20.0], [120.0, 20.0], [120.0, 120.0], [20.0, 120.0]];
        // 全白、全黑
        for value in [255_u8, 0] {
            let pixels = vec![value; 200 * 200];
            assert_eq!(
                measure(view(&pixels, 200, 200), &quad, shape, 1.0).module_px,
                None
            );
        }
        // 对比太低的灰
        let pixels: Vec<u8> = (0..200 * 200)
            .map(|i| if (i % 200 / 6) % 2 == 0 { 120 } else { 140 })
            .collect();
        assert_eq!(
            measure(view(&pixels, 200, 200), &quad, shape, 1.0).module_px,
            None
        );
        // 噪声：随机的黑白点，游程不成整数倍
        let mut state = 12345_u32;
        let pixels: Vec<u8> = (0..200 * 200)
            .map(|_| {
                state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                if state >> 24 > 127 { 255 } else { 0 }
            })
            .collect();
        let measured = measure(view(&pixels, 200, 200), &quad, shape, 1.0);
        // 噪声里最窄的一堆是 1 像素的游程，不到 0.8 像素的下限的才被扔掉；1 像素的游程是整数倍，所以可能量出 1 像素，
        // 但绝不会量出比 0.8 像素小的
        assert!(measured.module_px.is_none_or(|px| px >= MIN_RUN_PX));
        // 没有形状（MaxiCode）：只有外接矩形
        let pixels = vec![255_u8; 200 * 200];
        let measured = measure(view(&pixels, 200, 200), &quad, None, 1.0);
        assert_eq!(measured.module_px, None);
        assert_eq!(measured.bounds, [20.0, 20.0, 120.0, 120.0]);
    }

    #[test]
    fn degenerate_quads_fall_back_to_the_bounding_box() {
        let pixels = vec![255_u8; 100 * 100];
        // 宽不到 4 个像素
        let quad: Quad = [[10.0, 10.0], [12.0, 10.0], [12.0, 30.0], [10.0, 30.0]];
        let measured = measure(view(&pixels, 100, 100), &quad, Some(Shape::Linear), 1.0);
        assert_eq!(measured.module_px, None);
        assert_eq!(measured.bounds, [10.0, 10.0, 12.0, 30.0]);
        // 全是 NaN
        let quad: Quad = [[f64::NAN; 2]; 4];
        let measured = measure(view(&pixels, 100, 100), &quad, Some(Shape::Matrix), 1.0);
        assert_eq!(measured.module_px, None);
    }

    /// 乱放的四个角、噪声和条纹的图：不会 panic，量出来的外接矩形和模块宽度都是有限的数。
    #[test]
    fn random_quads_on_random_images_never_panic() {
        let mut state = 0x2545_f491_u32;
        let mut next = move || {
            state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            f64::from(state >> 8) / f64::from(1_u32 << 24)
        };
        let (width, height) = (160_usize, 120_usize);
        let noise: Vec<u8> = (0..width * height)
            .map(|_| (next() * 256.0) as u8)
            .collect();
        let stripes: Vec<u8> = (0..width * height)
            .map(|i| if (i % width / 3) % 2 == 0 { 0 } else { 255 })
            .collect();
        let shapes = [
            None,
            Some(Shape::Linear),
            Some(Shape::Stacked),
            Some(Shape::Matrix),
        ];
        for pixels in [&noise, &stripes] {
            for round in 0..300 {
                // 角点在图里，也在图外（负的、比图大的）
                let mut point = || [next() * 400.0 - 120.0, next() * 300.0 - 90.0];
                let quad = [point(), point(), point(), point()];
                for shape in shapes {
                    let row_step = 1.0 + f64::from(round % 7);
                    let measured = measure(view(pixels, width, height), &quad, shape, row_step);
                    assert!(
                        measured.bounds.iter().all(|v| v.is_finite()),
                        "{quad:?} {shape:?}：{:?}",
                        measured.bounds
                    );
                    if let Some(px) = measured.module_px {
                        assert!(px.is_finite() && px > 0.0, "{quad:?} {shape:?}：{px}");
                    }
                }
            }
        }
        // 极端的数：很大、很小、非数、无穷
        for value in [
            1.0e300,
            -1.0e300,
            f64::INFINITY,
            f64::NEG_INFINITY,
            f64::NAN,
            0.0,
            -0.0,
        ] {
            let quad: Quad = [[value, value], [50.0, 10.0], [50.0, 90.0], [value, 90.0]];
            for shape in shapes {
                let measured = measure(view(&stripes, width, height), &quad, shape, 1.0);
                if let Some(px) = measured.module_px {
                    assert!(px.is_finite() && px > 0.0, "{quad:?} {shape:?}：{px}");
                }
            }
        }
    }

    #[test]
    fn crossings_are_located_to_a_fraction_of_a_pixel() {
        // 黑条的两条边落在 4.25 和 9.5：边缘像素的灰度是覆盖的面积
        let row = [
            255.0, 255.0, 255.0, 255.0, 191.25, 0.0, 0.0, 0.0, 0.0, 127.5, 255.0, 255.0,
        ];
        let mut out = Vec::new();
        find_crossings(row.len(), |i| row[i], 127.5, 12.0, &mut out);
        assert_eq!(out.len(), 2, "{out:?}");
        assert!(out[0].to_dark && !out[1].to_dark);
        // 取阈值的位置：第一个交界在像素 4（中心 4.5，灰度 191.25）和像素 5（中心 5.5，灰度 0）之间，
        // 线性插值：4.5 + (191.25 - 127.5) / 191.25 = 4.833；第二个在像素 8、9 之间的正中 9.0 + 0.5 = 9.5 附近
        assert!((out[0].pos - 4.8333).abs() < 1.0e-3, "{}", out[0].pos);
        assert!((out[1].pos - 9.5).abs() < 1.0e-3, "{}", out[1].pos);
    }

    #[test]
    fn hysteresis_ignores_small_wiggles_around_the_threshold() {
        // 在阈值附近来回抖，但没越过迟滞带：不算交界
        let row = [200.0, 130.0, 125.0, 131.0, 126.0, 200.0, 200.0];
        let mut out = Vec::new();
        find_crossings(row.len(), |i| row[i], 127.5, 20.0, &mut out);
        assert!(out.is_empty(), "{out:?}");
    }

    #[test]
    fn the_estimator_cancels_the_bar_and_space_bias() {
        // 模块 5 像素；条被墨水胀大 0.8、空相应窄 0.8（每个游程差的是同一个数，不是按倍数）：
        // 窄条 5.8、窄空 4.2，两者差 1.38 倍，比窗口的 1.3 倍还多，条和空放在一起找会拆成两堆
        let runs = Runs {
            dark: [5.8, 5.8, 10.8, 5.8, 15.8, 5.8, 10.8, 5.8, 5.8, 10.8, 5.8].to_vec(),
            light: [4.2, 4.2, 9.2, 4.2, 14.2, 4.2, 9.2, 4.2, 4.2, 9.2, 4.2].to_vec(),
        };
        let module = estimate_module(&runs).unwrap();
        assert!((module - 5.0).abs() < 1.0e-9, "{module}");
        // 反过来（空比条宽）也一样
        let swapped = Runs {
            dark: runs.light.clone(),
            light: runs.dark.clone(),
        };
        let module = estimate_module(&swapped).unwrap();
        assert!((module - 5.0).abs() < 1.0e-9, "{module}");
        // 条、空差得太多（不是同一个模块）：不信
        let lopsided = Runs {
            dark: runs.dark.iter().map(|width| width * 2.0).collect(),
            light: runs.light.clone(),
        };
        assert_eq!(estimate_module(&lopsided), None);
        // 太少的游程不估
        let few = Runs {
            dark: vec![5.0; 3],
            light: vec![5.0; 3],
        };
        assert_eq!(estimate_module(&few), None);
        // 只有条没有空：不估
        let only_bars = Runs {
            dark: vec![5.0; 30],
            light: Vec::new(),
        };
        assert_eq!(estimate_module(&only_bars), None);
    }

    /// ZXing 找一维码时相邻两条扫描线的间隔（像素），和 `scan` 里的 `row_step_of` 一个算法。
    fn row_step_for(width: usize, height: usize) -> f64 {
        (width.max(height) as f64 / 512.0).floor().max(1.0)
    }

    /// 页面小的时候原页面那一遍按 800–2400 dpi 渲染（缩小过的标签上模块只有 0.05–0.1 mm，每个模块 3–9 个像素）：
    /// 阈值、迟滞、扫描线间隔、小块四周留的边都不是按 600 dpi 写死的，量出来的还是准的（实测差不到 0.04 个像素，
    /// 断言放到 0.06）。
    #[test]
    fn fine_modules_are_measured_at_the_resolutions_of_small_pages() {
        // (原页面那一遍的分辨率 dpi, 模块宽度 mm)，每个模块至少 2.8 个像素
        let cases = [
            (2400.0, 0.05),
            (2400.0, 0.07),
            (2400.0, 0.1),
            (1016.0, 0.07),
            (1016.0, 0.1),
            (816.5, 0.1),
            (816.5, 0.25),
        ];
        let modules = qr_modules("MAG-QR-0001");
        let side = modules.len() as f64;
        for (dpi, module_mm) in cases {
            let ppp = dpi / 72.0;
            let module = module_mm / MM_PER_PT;
            // 容许的误差：0.06 个像素
            let tolerance_mm = 0.06 / ppp * MM_PER_PT;
            for (left, top) in [(20.0, 15.0), (20.37, 15.21), (20.71, 15.64), (20.93, 15.88)] {
                let what =
                    |name: &str| format!("{name} {dpi} dpi {module_mm} mm 偏移 {left},{top}");
                // 一维码：ZXing 给的竖向范围比条短两个扫描线间隔
                for (symbology, content) in [
                    (Symbology::Code39, "MAG-0001"),
                    (Symbology::Gs1128, "(01)09501101530003(17)261231"),
                ] {
                    let mut settings = Settings::new(content, module as f32, 8.0);
                    settings.show_text = false;
                    settings.bearer = Bearer::None;
                    let drawing = draw(symbology, &settings).unwrap();
                    let bars = bars_of(&drawing, left, top);
                    let bounds = extent(&bars);
                    let (pixels, width, height) =
                        rasterize_at(&bars, bounds[2] + 20.0, bounds[3] + 20.0, ppp);
                    let row_step = row_step_for(width, height);
                    let measured = measure(
                        view(&pixels, width, height),
                        &quad_at(bounds, 2.0 * row_step, 1.0, ppp),
                        Some(Shape::Linear),
                        row_step,
                    );
                    assert_module_at(
                        &measured,
                        module,
                        tolerance_mm,
                        ppp,
                        &what(&format!("{symbology:?}")),
                    );
                    // 竖向范围从条的图案量出来：差不到 1 个像素
                    for (got, want, side_name) in [
                        (measured.bounds[0], bounds[0] * ppp, "左"),
                        (measured.bounds[1], bounds[1] * ppp, "上"),
                        (measured.bounds[2], bounds[2] * ppp, "右"),
                        (measured.bounds[3], bounds[3] * ppp, "下"),
                    ] {
                        assert!(
                            (got - want).abs() < 1.5,
                            "{}：{side_name}边量出 {got:.1}，实际 {want:.1}",
                            what(&format!("{symbology:?}"))
                        );
                    }
                }

                // 二维码
                let bars = matrix_bars(&modules, module, left, top);
                let (pixels, width, height) = rasterize_at(
                    &bars,
                    left + side * module + 20.0,
                    top + side * module + 20.0,
                    ppp,
                );
                let rect = [left, top, left + side * module, top + side * module];
                let measured = measure(
                    view(&pixels, width, height),
                    &quad_at(rect, 0.0, 1.5, ppp),
                    Some(Shape::Matrix),
                    row_step_for(width, height),
                );
                assert_module_at(&measured, module, tolerance_mm, ppp, &what("QR"));

                // Data Matrix、PDF417
                for (symbology, content, shape) in [
                    (Symbology::DataMatrix, "MAG-DM-0001 12345678", Shape::Matrix),
                    (
                        Symbology::Pdf417,
                        "MAG-PDF417-0001 ABCDEFGH 12345",
                        Shape::Stacked,
                    ),
                ] {
                    let mut settings = Settings::new(content, module as f32, 0.0);
                    settings.show_text = false;
                    let drawing = draw(symbology, &settings).unwrap();
                    let bars = bars_of(&drawing, left, top);
                    let bounds = extent(&bars);
                    let (pixels, width, height) =
                        rasterize_at(&bars, bounds[2] + 20.0, bounds[3] + 20.0, ppp);
                    let measured = measure(
                        view(&pixels, width, height),
                        &quad_at(bounds, 0.0, 1.0, ppp),
                        Some(shape),
                        row_step_for(width, height),
                    );
                    assert_module_at(
                        &measured,
                        module,
                        tolerance_mm,
                        ppp,
                        &what(&format!("{symbology:?}")),
                    );
                }
            }
        }
    }

    /// 高分辨率下转了角度的二维码：先摆正再量，和 600 dpi 时一样准。
    #[test]
    fn a_rotated_fine_qr_code_is_measured_at_2400_dpi() {
        let ppp = 2400.0 / 72.0;
        let module = 0.07 / MM_PER_PT;
        let modules = qr_modules("MAG-QR-0001 rotated");
        let side = modules.len();
        let qr_size = side as f64 * module;
        let size = (
            (qr_size * ppp * 1.6) as usize,
            (qr_size * ppp * 1.6) as usize,
        );
        for degrees in [4.0_f64, 12.0, 33.0] {
            let (pixels, quad) = rasterize_rotated(
                |x, y| {
                    let (col, row) = ((x / module).floor(), (y / module).floor());
                    col >= 0.0
                        && row >= 0.0
                        && (col as usize) < side
                        && (row as usize) < side
                        && modules[row as usize][col as usize]
                },
                [qr_size, qr_size],
                degrees.to_radians(),
                size,
                ppp,
            );
            let measured = measure(
                view(&pixels, size.0, size.1),
                &quad,
                Some(Shape::Matrix),
                row_step_for(size.0, size.1),
            );
            // 0.2 个像素（600 dpi 时的同类测试容许 0.01 mm，约 0.24 个像素）
            assert_module_at(
                &measured,
                module,
                0.2 / ppp * MM_PER_PT,
                ppp,
                &format!("QR 转 {degrees} 度"),
            );
        }
    }
}
