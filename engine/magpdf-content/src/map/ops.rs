//! 操作符级比对（方案 2.3、13.2）：同一页重写前后，逐个对象比画它时生效的颜色空间、图形状态参数和
//! 文字状态。
//!
//! 口径照 `tests/corpus/tools/ops_diff.py`（每晚往返测试的操作符级比对）：
//! - 颜色：画这个对象实际用到的填充、描边颜色空间（[`MappedObject::painted_spaces`]）；
//! - 图形状态参数：`ca`、`CA`、`BM`、软蒙版（类型、蒙版组的内容、`BC`、`TR`，两边都有蒙版时再比 `gs`
//!   生效那一刻的变换矩阵）、`OP`、`op`、`OPM`、`TK`、`FL`、`RI`，ExtGState 里其余的条目按值比；
//!   描边的对象和表单另外比线宽、线帽、接头、斜接限制、虚线；
//! - 文字状态：`Tc`、`Tw`、渲染模式、字体（原来的字体找不到时不算），以及字号 × 水平缩放 × `Tm` × CTM 的
//!   线性部分。`Tz` 折算进 `Tm`、`TL`/`Ts` 折算进位置的不算差异；
//! - 剪切：生效的路径剪切（规则和路径构造操作符）、文字剪切（每组里的字体、字号、字节、渲染模式）。
//!   和 `ops_diff.py` 不同的三处：重写之后路径剪切只是按顺序少了几条的不算差异（PDFium 解析时去掉的
//!   多余矩形剪切，见 [`clip_paths_kept`]）；`h` 前面补上回到起点的那条 `l` 也不算（见 [`closed`]）；
//!   路径按页面空间比，不按写在流里的操作数比（PDFium 重写时把剪切挪到 `cm` 前面，见 [`placed`]）。
//!
//! 对象按下标一一对应（两边都是 [`super::map_page`] 的结果，下标就是 PDFium 的页面对象索引）。

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use super::{Detail, MappedObject, Matrix, PageMap};

/// 数值比较的相对容差（`ops_diff.py` 的 `TEXT_TOLERANCE`）。
const TOLERANCE: f64 = 1e-3;
/// 虚线数组的绝对容差（`ops_diff.py` 的 `VALUE_TOLERANCE`）。
const DASH_TOLERANCE: f64 = 2e-3;

/// 画对象时生效的、操作符级比对要看的状态（`ops_diff.py` 的 `State`，颜色另记在
/// [`MappedObject::fill_space`] 里）。
#[derive(Debug, Clone, PartialEq)]
pub struct OpParams {
    pub fill_alpha: f64,
    pub stroke_alpha: f64,
    pub blend: Vec<u8>,
    /// 软蒙版的描述；`None` 是没有蒙版。
    pub smask: String,
    /// 设软蒙版那一刻的变换矩阵（软蒙版按它摆放）；没有蒙版时为空。
    pub smask_ctm: Option<Matrix>,
    pub overprint_stroke: bool,
    pub overprint_fill: bool,
    pub overprint_mode: i64,
    pub knockout: bool,
    pub flatness: f64,
    pub intent: Vec<u8>,
    /// ExtGState 里上面没有单列的条目：键 → 值的描述。
    pub gs_other: BTreeMap<Vec<u8>, String>,
    pub line_width: f64,
    pub line_cap: i64,
    pub line_join: i64,
    pub miter_limit: f64,
    pub dash: (Vec<f64>, f64),
    pub char_spacing: f64,
    pub word_spacing: f64,
    pub horizontal_scale: f64,
    pub leading: f64,
    pub rise: f64,
    /// 字体写成 `子类型:BaseFont`，资源里没有时是 `Missing`。
    pub font: String,
    /// 生效的路径剪切，按设置的先后（`q`/`Q` 跟着保存恢复）。几千个对象共用同一份，所以放在 `Arc` 里。
    pub clip_paths: Arc<Vec<ClipPath>>,
    /// 生效的文字剪切：每个 `BT … ET` 里剪切模式的文字合成一组。
    pub clip_texts: Arc<Vec<Vec<ClipText>>>,
}

/// 一条路径剪切：`W`（非零）或 `W*`（奇偶），和到 `W` 为止的路径构造操作符（操作符名、操作数）。
/// 操作数已经换到页面空间（[`placed`]）。
#[derive(Debug, Clone, PartialEq)]
pub struct ClipPath {
    pub even_odd: bool,
    pub ops: Vec<(&'static str, Vec<f64>)>,
}

/// 文字剪切里的一次显示：字体、字号、字节、渲染模式（`ops_diff.py` 还比文字矩阵，这里没有记行矩阵，不比）。
#[derive(Debug, Clone, PartialEq)]
pub struct ClipText {
    pub font: String,
    pub size: f64,
    pub data: Vec<u8>,
    pub render_mode: i32,
    /// 这次显示产生的页面对象的下标（[`super::PageMap::objects`] 里的），没产生对象（没设字体）时是 `None`。
    /// 逐项比对时不看它。
    pub object: Option<usize>,
}

impl Default for OpParams {
    fn default() -> Self {
        Self {
            fill_alpha: 1.0,
            stroke_alpha: 1.0,
            blend: b"Normal".to_vec(),
            smask: "None".to_owned(),
            smask_ctm: None,
            overprint_stroke: false,
            overprint_fill: false,
            overprint_mode: 0,
            knockout: true,
            flatness: 1.0,
            intent: b"RelativeColorimetric".to_vec(),
            gs_other: BTreeMap::new(),
            line_width: 1.0,
            line_cap: 0,
            line_join: 0,
            miter_limit: 10.0,
            dash: (Vec::new(), 0.0),
            char_spacing: 0.0,
            word_spacing: 0.0,
            horizontal_scale: 100.0,
            leading: 0.0,
            rise: 0.0,
            font: String::new(),
            clip_paths: Arc::new(Vec::new()),
            clip_texts: Arc::new(Vec::new()),
        }
    }
}

/// 一页重写前后的操作符级差异，四类各有几处（一个对象的一项算一处）。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct OpDiff {
    pub color: usize,
    pub gs: usize,
    pub text: usize,
    pub clip: usize,
}

impl OpDiff {
    pub fn is_empty(&self) -> bool {
        self.color == 0 && self.gs == 0 && self.text == 0 && self.clip == 0
    }
}

/// 比较同一页重写前后的两份解释结果。两边有一边解释不下去、对象个数或种类对不上时返回 `None`
/// （比不了）。
pub fn compare_pages(before: &PageMap, after: &PageMap) -> Option<OpDiff> {
    if before.blocked.is_some()
        || after.blocked.is_some()
        || before.objects.len() != after.objects.len()
    {
        return None;
    }
    let mut diff = OpDiff::default();
    for (a, b) in before.objects.iter().zip(&after.objects) {
        if a.kind != b.kind {
            return None;
        }
        compare_objects(a, b, &mut diff);
    }
    Some(diff)
}

fn close(a: f64, b: f64) -> bool {
    (a - b).abs() <= TOLERANCE * 1f64.max(a.abs()).max(b.abs())
}

fn close_matrix(a: &Matrix, b: &Matrix) -> bool {
    [
        (a.a, b.a),
        (a.b, b.b),
        (a.c, b.c),
        (a.d, b.d),
        (a.e, b.e),
        (a.f, b.f),
    ]
    .iter()
    .all(|(x, y)| close(*x, *y))
}

/// 路径构造操作符，`h` 之前不在起点的，补上回到起点的那条 `l`。
///
/// PDFium 把 `h` 读成一条回到起点的线段加闭合，写出来就是 `l` 接 `h`：围出来的是同一块，剪切不描边，没有接头的
/// 分别。两边都补上再比。
fn closed(ops: &[(&'static str, Vec<f64>)]) -> Vec<(&'static str, Vec<f64>)> {
    let mut out = Vec::with_capacity(ops.len() + 1);
    let mut start: &[f64] = &[];
    let mut at: &[f64] = &[];
    for (name, values) in ops {
        match *name {
            "h" => {
                if at != start {
                    out.push(("l", start.to_vec()));
                }
                at = start;
            }
            "re" => {
                start = &values[..values.len().min(2)];
                at = start;
            }
            _ => {
                at = &values[values.len().saturating_sub(2)..];
                if *name == "m" {
                    start = at;
                }
            }
        }
        out.push((*name, values.clone()));
    }
    out
}

/// 把一条剪切的路径构造操作符换到页面空间：`ctm` 是这条路径画完那一刻的矩阵，操作数保留 4 位小数。
///
/// PDFium 把剪切路径乘上当时的矩阵记在对象上，重写时在对象自己的 `cm` 前面按页面空间写出来。原文件要是先
/// `cm` 再设剪切（Crystal Reports 导出的单据整页都这样：`1 0 0 1 0 792 cm` 之后才是页边的剪切），流里的
/// 操作数就和重写之后的对不上，围出来的其实是同一块。所以两边都换到页面空间再比。
///
/// `re` 在只有平移、缩放的矩阵下还是 `re`（宽高跟着缩放，可以是负的）；有旋转、错切时拆成四条边。
pub(super) fn placed(
    ops: &[(&'static str, Vec<f64>)],
    ctm: &Matrix,
) -> Vec<(&'static str, Vec<f64>)> {
    let round = |v: f64| (v * 10_000.0).round() / 10_000.0;
    let at = |x: f64, y: f64| {
        [
            round(ctm.a * x + ctm.c * y + ctm.e),
            round(ctm.b * x + ctm.d * y + ctm.f),
        ]
    };
    let mut out = Vec::with_capacity(ops.len());
    for (name, values) in ops {
        match (*name, values.as_slice()) {
            ("re", &[x, y, w, h]) if ctm.b == 0.0 && ctm.c == 0.0 => {
                let [px, py] = at(x, y);
                out.push(("re", vec![px, py, round(ctm.a * w), round(ctm.d * h)]));
            }
            ("re", &[x, y, w, h]) => {
                out.push(("m", at(x, y).to_vec()));
                for (cx, cy) in [(x + w, y), (x + w, y + h), (x, y + h)] {
                    out.push(("l", at(cx, cy).to_vec()));
                }
                out.push(("h", Vec::new()));
            }
            _ => out.push((
                *name,
                values
                    .chunks(2)
                    .flat_map(|pair| match *pair {
                        [x, y] => at(x, y).to_vec(),
                        _ => pair.to_vec(),
                    })
                    .collect(),
            )),
        }
    }
    out
}

/// 一条（已经过 [`closed`] 的）路径要是正好围出一个横平竖直的矩形，给出它的 `[左, 下, 右, 上]`。
///
/// 同一个矩形有好几种写法：`re` 从哪个角起、宽高的正负，四条边顺着还是逆着画，末尾带不带 `h`。PDFium 重写时
/// 只要四个角横平竖直就写成 `re`（`CFX_Path::IsRect`），起点和方向跟着变换之后的点走，和原来的写法不一定
/// 一样。剪切只看围出来的范围，单独一个矩形不分方向，所以矩形和矩形按范围比。
fn rectangle(ops: &[(&'static str, Vec<f64>)]) -> Option<[f64; 4]> {
    let same = |a: f64, b: f64| (a - b).abs() <= DASH_TOLERANCE;
    let corners: Vec<[f64; 2]> = match ops {
        [("re", v)] => match v.as_slice() {
            &[x, y, w, h] => vec![[x, y], [x + w, y], [x + w, y + h], [x, y + h]],
            _ => return None,
        },
        _ => {
            let names: Vec<&str> = ops.iter().map(|(name, _)| *name).collect();
            let lines = match names.as_slice() {
                ["m", "l", "l", "l"] => 4,
                ["m", "l", "l", "l", "l"] | ["m", "l", "l", "l", "l", "h"] => 5,
                _ => return None,
            };
            let mut points = Vec::with_capacity(lines);
            for (_, values) in &ops[..lines] {
                match values.as_slice() {
                    &[x, y] => points.push([x, y]),
                    _ => return None,
                }
            }
            if lines == 5 {
                let (first, last) = (points[0], points[4]);
                if !same(first[0], last[0]) || !same(first[1], last[1]) {
                    return None;
                }
                points.pop();
            }
            points
        }
    };
    // 相邻的两个角只差一个坐标，而且横竖交替：先横后竖，或者先竖后横
    let side = |i: usize| {
        let (p, q) = (corners[i], corners[(i + 1) % 4]);
        (same(p[0], q[0]), same(p[1], q[1]))
    };
    let sides = [side(0), side(1), side(2), side(3)];
    let upright = sides.iter().enumerate().all(|(i, s)| {
        *s == if i % 2 == 0 {
            (false, true)
        } else {
            (true, false)
        }
    }) || sides.iter().enumerate().all(|(i, s)| {
        *s == if i % 2 == 0 {
            (true, false)
        } else {
            (false, true)
        }
    });
    if !upright {
        return None;
    }
    let xs = corners.iter().map(|p| p[0]);
    let ys = corners.iter().map(|p| p[1]);
    Some([
        xs.clone().fold(f64::INFINITY, f64::min),
        ys.clone().fold(f64::INFINITY, f64::min),
        xs.fold(f64::NEG_INFINITY, f64::max),
        ys.fold(f64::NEG_INFINITY, f64::max),
    ])
}

fn same_clip_path(x: &ClipPath, y: &ClipPath) -> bool {
    let (a, b) = (closed(&x.ops), closed(&y.ops));
    if let (Some(p), Some(q)) = (rectangle(&a), rectangle(&b)) {
        return x.even_odd == y.even_odd
            && p.iter()
                .zip(&q)
                .all(|(m, n)| (m - n).abs() <= DASH_TOLERANCE);
    }
    x.even_odd == y.even_odd
        && a.len() == b.len()
        && a.iter().zip(&b).all(|((na, va), (nb, vb))| {
            na == nb
                && va.len() == vb.len()
                && va
                    .iter()
                    .zip(vb)
                    .all(|(p, q)| (p - q).abs() <= DASH_TOLERANCE)
        })
}

/// 重写之后的路径剪切 `after` 有没有保住原来的 `before`：一样，或者只是按顺序少了几条。
///
/// 只少了几条不算差异：PDFium 解析时会去掉包得住对象的单个矩形剪切（`CPDF_ContentParser::CheckClip`），
/// 内存里的对象本来就没有这条剪切，重写之后内容流里也就没有了，画面一样，编辑器里看到的也是没有剪切的
/// 样子（2026-11-23 定的口径；`ops_diff.py` 把这种情况也算作差异）。剪切的规则或路径变了、多出来的，才算。
fn clip_paths_kept(before: &[ClipPath], after: &[ClipPath]) -> bool {
    if before.len() == after.len() {
        return before.iter().zip(after).all(|(x, y)| same_clip_path(x, y));
    }
    let mut rest = before.iter();
    after.len() < before.len() && after.iter().all(|y| rest.any(|x| same_clip_path(x, y)))
}

/// 画这个对象要用描边的那一套参数（`ops_diff.py` 里记 `line` 的事件）。
fn uses_stroke(object: &MappedObject) -> bool {
    match &object.detail {
        Detail::Path(path) => path.stroke,
        Detail::Text(text) => matches!(text.render_mode, 1 | 2 | 5 | 6),
        Detail::Form => true,
        _ => false,
    }
}

fn compare_objects(a: &MappedObject, b: &MappedObject, diff: &mut OpDiff) {
    let (fill_a, stroke_a) = a.painted_spaces();
    let (fill_b, stroke_b) = b.painted_spaces();
    diff.color += usize::from(fill_a != fill_b) + usize::from(stroke_a != stroke_b);

    let (pa, pb) = (&a.params, &b.params);
    let gs = [
        close(pa.fill_alpha, pb.fill_alpha),
        close(pa.stroke_alpha, pb.stroke_alpha),
        pa.blend == pb.blend,
        pa.smask == pb.smask,
        match (&pa.smask_ctm, &pb.smask_ctm) {
            (Some(x), Some(y)) => close_matrix(x, y),
            _ => true,
        },
        pa.overprint_stroke == pb.overprint_stroke,
        pa.overprint_fill == pb.overprint_fill,
        pa.overprint_mode == pb.overprint_mode,
        pa.knockout == pb.knockout,
        close(pa.flatness, pb.flatness),
        pa.intent == pb.intent,
    ];
    diff.gs += gs.iter().filter(|same| !**same).count();
    let keys: BTreeSet<&Vec<u8>> = pa.gs_other.keys().chain(pb.gs_other.keys()).collect();
    diff.gs += keys
        .into_iter()
        .filter(|key| pa.gs_other.get(*key) != pb.gs_other.get(*key))
        .count();
    if uses_stroke(a) && uses_stroke(b) {
        let dash_same = pa.dash.0.len() == pb.dash.0.len()
            && pa
                .dash
                .0
                .iter()
                .zip(&pb.dash.0)
                .all(|(x, y)| (x - y).abs() <= DASH_TOLERANCE)
            && (pa.dash.1 - pb.dash.1).abs() <= DASH_TOLERANCE;
        let line = [
            close(pa.line_width, pb.line_width),
            close(pa.miter_limit, pb.miter_limit),
            pa.line_cap == pb.line_cap,
            pa.line_join == pb.line_join,
            dash_same,
        ];
        diff.gs += line.iter().filter(|same| !**same).count();
    }

    let same_paths = clip_paths_kept(&pa.clip_paths, &pb.clip_paths);
    let same_texts = pa.clip_texts.len() == pb.clip_texts.len()
        && pa
            .clip_texts
            .iter()
            .zip(pb.clip_texts.iter())
            .all(|(x, y)| {
                x.len() == y.len()
                    && x.iter().zip(y).all(|(p, q)| {
                        p.font == q.font
                            && (p.size - q.size).abs() <= DASH_TOLERANCE
                            && p.data == q.data
                            && p.render_mode == q.render_mode
                    })
            });
    diff.clip += usize::from(!same_paths) + usize::from(!same_texts);

    if let (Detail::Text(ta), Detail::Text(tb)) = (&a.detail, &b.detail) {
        let text = [
            close(pa.char_spacing, pb.char_spacing),
            close(pa.word_spacing, pb.word_spacing),
            ta.render_mode == tb.render_mode,
            pa.font == pb.font || pa.font == "Missing",
            ta.lin.iter().zip(&tb.lin).all(|(x, y)| close(*x, *y)),
        ];
        diff.text += text.iter().filter(|same| !**same).count();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::content::Content;
    use crate::map::{NoResources, map_content};

    fn diff(before: &[u8], after: &[u8]) -> Option<OpDiff> {
        let map = |data: &[u8]| map_content(Content::from_single(1, data.to_vec()), &NoResources);
        compare_pages(&map(before), &map(after))
    }

    #[test]
    fn text_state_changes_are_counted_and_folded_scaling_is_not() {
        assert_eq!(
            diff(b"BT /F1 10 Tf 2 Tc (a) Tj ET", b"BT /F1 10 Tf (a) Tj ET").map(|d| d.text),
            Some(1)
        );
        assert_eq!(
            diff(
                b"BT /F1 10 Tf 50 Tz (a) Tj ET",
                b"BT /F1 10 Tf 0.5 0 0 1 0 0 Tm (a) Tj ET"
            ),
            Some(OpDiff::default()),
            "Tz 折算进 Tm，字的大小方向一样"
        );
        assert_eq!(
            diff(b"BT /F1 10 Tf 50 Tz (a) Tj ET", b"BT /F1 10 Tf (a) Tj ET").map(|d| d.text),
            Some(1),
            "Tz 丢了：字变宽"
        );
    }

    #[test]
    fn line_parameters_count_only_for_stroked_objects() {
        assert_eq!(
            diff(b"2 w 0 0 1 1 re S", b"0 0 1 1 re S").map(|d| d.gs),
            Some(1)
        );
        assert_eq!(
            diff(b"2 w [3 1] 0 d 0 0 1 1 re f", b"0 0 1 1 re f"),
            Some(OpDiff::default())
        );
        assert_eq!(
            diff(b"0.5 g 0 0 1 1 re f", b"0.5 0.5 0.5 rg 0 0 1 1 re f").map(|d| d.color),
            Some(1)
        );
    }

    #[test]
    fn clips_are_compared_by_rule_operators_and_text() {
        assert_eq!(
            diff(b"0 0 10 10 re W n 0 0 1 1 re f", b"0 0 1 1 re f"),
            Some(OpDiff::default()),
            "只是少了剪切（PDFium 解析时去掉的多余矩形）不算"
        );
        assert_eq!(
            diff(
                b"0 0 10 10 re W n 2 2 5 5 re W n 0 0 1 1 re f",
                b"0 0 10 10 re W n 0 0 1 1 re f"
            ),
            Some(OpDiff::default()),
            "按顺序少了一条也不算"
        );
        assert_eq!(
            diff(
                b"0 0 10 10 re W n 0 0 1 1 re f",
                b"0 0 20 10 re W n 0 0 1 1 re f"
            )
            .map(|d| d.clip),
            Some(1),
            "剪切的路径变了"
        );
        assert_eq!(
            diff(b"0 0 1 1 re f", b"0 0 10 10 re W n 0 0 1 1 re f").map(|d| d.clip),
            Some(1),
            "多出来一条剪切"
        );
        assert_eq!(
            diff(
                b"q 0 0 10 10 re W n 0 0 1 1 re f Q",
                b"q 0 0 10 10.001 re W n 0 0 1 1 re f Q"
            ),
            Some(OpDiff::default()),
            "容差之内"
        );
        let triangle = b"q 0 0 m 10 0 l 5 5 l h W n 0 0 1 1 re f Q";
        assert_eq!(
            diff(triangle, b"q 0 0 m 10 0 l 5 5 l 0 0 l h W n 0 0 1 1 re f Q"),
            Some(OpDiff::default()),
            "PDFium 在 h 前面补的那条回到起点的线"
        );
        assert_eq!(
            diff(triangle, b"q 0 0 m 10 0 l 5 5 l 0 1 l h W n 0 0 1 1 re f Q").map(|d| d.clip),
            Some(1),
            "多出来的线不是回到起点的"
        );
        assert_eq!(
            diff(
                b"0 0 10 10 re W n 0 0 1 1 re f",
                b"0 0 10 10 re W* n 0 0 1 1 re f"
            )
            .map(|d| d.clip),
            Some(1),
            "规则变了"
        );
        assert_eq!(
            diff(b"q 0 0 10 10 re W n Q 0 0 1 1 re f", b"0 0 1 1 re f"),
            Some(OpDiff::default()),
            "Q 之后剪切就没了"
        );
        assert_eq!(
            diff(
                b"1 0 0 1 0 792 cm 18 -18 576 -756 re W n 0 0 1 1 re f",
                b"q 18 774 576 -756 re W n 1 0 0 1 0 792 cm 0 0 1 1 re f Q"
            ),
            Some(OpDiff::default()),
            "先 cm 再设的剪切，重写之后挪到 cm 前面，按页面空间是同一块"
        );
        assert_eq!(
            diff(
                b"1 0 0 1 0 792 cm 18 -18 576 -756 re W n 0 0 1 1 re f",
                b"q 18 -18 576 -756 re W n 1 0 0 1 0 792 cm 0 0 1 1 re f Q"
            )
            .map(|d| d.clip),
            Some(1),
            "操作数一样、位置不一样的不是同一块"
        );
        assert_eq!(
            diff(
                b"2 0 0 -3 10 100 cm 1 1 4 5 re W n 0 0 1 1 re f",
                b"q 12 97 8 -15 re W n 2 0 0 -3 10 100 cm 0 0 1 1 re f Q"
            ),
            Some(OpDiff::default()),
            "缩放、翻转之后还是 re，宽高跟着变"
        );
        assert_eq!(
            diff(
                b"0 1 -1 0 100 0 cm 10 20 30 40 re W n 0 0 1 1 re f",
                b"q 80 10 -40 30 re W n 0 1 -1 0 100 0 cm 0 0 1 1 re f Q"
            ),
            Some(OpDiff::default()),
            "转了 90 度：PDFium 仍然写成 re，起点和方向跟原来的不一样，范围一样"
        );
        assert_eq!(
            diff(
                b"0 1 -1 0 100 0 cm 10 20 30 40 re W n 0 0 1 1 re f",
                b"q 80 10 -40 31 re W n 0 1 -1 0 100 0 cm 0 0 1 1 re f Q"
            )
            .map(|d| d.clip),
            Some(1),
            "转了 90 度之后范围不一样"
        );
        let tilted = b"0.8 0.6 -0.6 0.8 0 0 cm 0 0 10 5 re W n 0 0 1 1 re f";
        assert_eq!(
            diff(
                tilted,
                b"q 0 0 m 8 6 l 5 10 l -3 4 l 0 0 l h W n 0.8 0.6 -0.6 0.8 0 0 cm 0 0 1 1 re f Q"
            ),
            Some(OpDiff::default()),
            "斜着的矩形拆成四条边"
        );
        assert_eq!(
            diff(
                tilted,
                b"q 0 0 m 8 6 l 5 10 l -3 5 l 0 0 l h W n 0.8 0.6 -0.6 0.8 0 0 cm 0 0 1 1 re f Q"
            )
            .map(|d| d.clip),
            Some(1),
            "斜着的矩形有一个角不一样"
        );
        assert_eq!(
            diff(
                b"0 0 m 10 0 l 10 5 l 0 5 l h W n 0 0 1 1 re f",
                b"0 0 10 5 re W n 0 0 1 1 re f"
            ),
            Some(OpDiff::default()),
            "四条线围出来的横平竖直的矩形，PDFium 写成 re"
        );
        assert_eq!(
            diff(
                b"0 0 m 10 5 l 10 0 l 0 5 l h W n 0 0 1 1 re f",
                b"0 0 10 5 re W n 0 0 1 1 re f"
            )
            .map(|d| d.clip),
            Some(1),
            "四个角一样、连成蝴蝶结的不是矩形"
        );
        assert_eq!(
            diff(
                b"2 0 0 2 5 5 cm 0 0 m 10 0 l 1 1 2 2 3 3 c h W n 0 0 1 1 re f",
                b"q 5 5 m 25 5 l 7 7 9 9 11 11 c 5 5 l h W n 2 0 0 2 5 5 cm 0 0 1 1 re f Q"
            ),
            Some(OpDiff::default()),
            "曲线的点也换到页面空间"
        );
        let text_clip = b"BT /F1 10 Tf 7 Tr (ab) Tj ET 0 0 1 1 re f";
        assert_eq!(
            diff(text_clip, b"BT /F1 10 Tf 7 Tr (ac) Tj ET 0 0 1 1 re f").map(|d| d.clip),
            Some(1),
            "文字剪切的字不一样"
        );
        assert_eq!(diff(text_clip, text_clip), Some(OpDiff::default()));
    }

    #[test]
    fn different_object_counts_are_not_comparable() {
        assert_eq!(diff(b"0 0 1 1 re f 0 0 1 1 re f", b"0 0 1 1 re f"), None);
        assert_eq!(diff(b"0 0 1 1 re f", b"BT /F1 1 Tf (a) Tj ET"), None);
    }
}
