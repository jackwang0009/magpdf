//! 剪切路径编辑（《接口协议》6.5 `edit.setClip`）：用页面上画的一个形状剪切别的对象，或者去掉对象的剪切。
//!
//! PDFium 的公开接口给不了对象一条新的剪切路径，也去不掉。做法和裁剪图片、按颜色空间改颜色一样，重新解析出
//! 改好的对象换进页面：
//!
//! - 剪切：形状（页面坐标）写进一份样本页（[`clip_probe`]）读出它的剪切路径，要剪切的对象摘到临时页上、前面
//!   插上这条剪切（[`pdfium_sys::Document::reparse_in_stream`]）重新解析出来，形状删掉。
//! - 去掉剪切：剪切只有一条矩形的，把它放大到包住对象，重新解析时 PDFium 自己去掉（和裁剪图片复原一样）；别的
//!   经草稿页把内容流里的 `W`、`W*` 去掉（[`strip_clips`]）再导回来。
//!
//! 页面资源里有直接写着的图形状态字典时，对象经草稿页复制（见 [`direct_gstates`]）。经草稿页的对象，字体、图像
//! 这些资源是复制出来的，存盘时并回原来的（[`crate::save::Merge`]）。
//!
//! 换上去之后逐项核对（个数、种类、位置、矩阵、路径、颜色、图形状态、文字、标记内容、剪切、画面），对不上整条
//! 撤回，报“外观会变”。

use std::collections::{BTreeMap, BTreeSet};

use magpdf_content::PdfDocument;
use magpdf_content::map::ops::{OpDiff, compare_pages};
use magpdf_content::map::{MappedObject, PageMap};
use magpdf_content::rewrite::{ClipOp, clip_probe, strip_clips};
use pdfium_sys::{
    Bitmap, ClipBoxes, ClipPoint, DetachedObject, Document, FillMode, LayerFilter, Matrix,
    ObjectKind, Page, PageGeometry, PageObject, PageSurface, PixelRect, Rect, RenderFlags,
    RenderOptions, Rgba, SaveFlags, SegmentKind, render_rect_filtered,
};

use super::repaint::{ShapeState, direct_gstates, key_of, same_color, same_outline, shape_state};
use super::{
    Atom, Change, ChangeLog, EditError, KEPT_PAGES, ObjectId, Result, Session, Shape,
    fidelity_render, same_shapes, union,
};
use crate::compare::{Thresholds, compare};
use crate::component::ComponentSpec;

const NOTHING: &str = "没有要剪切的对象";
const DUPLICATE: &str = "要剪切的对象里有重复的";
const SHAPE_TOO: &str = "用来剪切的形状不能同时是要剪切的对象";
const APART: &str = "要剪切的对象要和形状在同一页上";
const APART_REMOVE: &str = "要去掉剪切的对象要在同一页上";
const NOT_SHAPE: &str = "用来剪切的要是一个形状（路径）";
const SHAPE_COMPONENT: &str = "组件不能用来当剪切的形状";
const SHAPE_CLIPPED: &str = "这个形状本身带着剪切，先去掉它的剪切";
const NO_AREA: &str = "这个形状围不出面积（是一条线，或者宽、高几乎是零），没法用来剪切";
const COMPONENT: &str = "条码、文本框这些组件改参数时会重新生成，剪切会丢掉，不能剪切";
const COMPONENT_REMOVE: &str = "条码、文本框这些组件改参数时会重新生成，不能在这里去掉剪切";
const CLIP_TEXT: &str = "当剪切用的文字（渲染模式 4–7）不能改它的剪切";
const TEXT_IN_CLIP: &str = "对象的剪切里有文字，不能再剪切";
const TEXT_IN_CLIP_REMOVE: &str = "剪切里有文字，这种剪切去不掉";
const HIDDEN: &str = "有对象整个在形状外面，剪完就一点也看不见了";
const UNCLIPPED: &str = "选中的对象都没有剪切";
const UNREADABLE: &str = "这一页的内容流解释不了，改不了剪切";
const CHANGED_LOOK: &str = "改完对不上原来的样子，外观会变，没有改";

/// 比剪切路径的点、对象的位置时放过的误差（pt）。
const SAME: f32 = 0.02;
/// 坐标很大时按比例放过的误差：写进内容流时只保留 6 位有效数字。
const SAME_RELATIVE: f32 = 1e-5;
/// 放大矩形剪切时在对象外面多留的（pt）。
const MARGIN: f32 = 10.0;
/// 单独渲染的对象比对时，颜色、透明度差这么多以内算一样。
const TOLERANCE: u8 = 24;
/// 单独渲染的对象比对时，最多这么多个像素对不上。
const MAX_MISMATCH: usize = 16;
/// 样本页上算“在形状里”的灰度（黑是 0）。
const DARK: u8 = 32;
/// 样本页上算“在形状外”的灰度。
const LIGHT: u8 = 223;
/// 剪切边上放过的像素宽度（抗锯齿）。
const EDGE: u32 = 2;
/// 对象画出来最多超出包围盒多少像素（斜着、翻着的图 PDFium 会在边外面多画两个多像素）。
const SPILL: u32 = 3;

fn argument(message: &str) -> EditError {
    EditError::Argument(message.to_owned())
}

/// 两个坐标算一样。
fn near(a: f32, b: f32) -> bool {
    (a - b).abs() <= SAME.max(a.abs() * SAME_RELATIVE)
}

/// 要处理的对象：都在 `page` 页上，按层级从下到上。
struct Picked {
    page: usize,
    targets: Vec<(usize, ObjectId)>,
}

/// 页面的框和旋转：临时页、样本页要和原来的页面一样。
#[derive(Clone, Copy)]
struct Frame {
    media: Rect,
    crop: Rect,
    rotate: i32,
}

/// 这一页渲染出来的像素网格。
#[derive(Clone, Copy)]
struct View {
    surface: PageSurface,
    scale: f32,
    /// 页面坐标到像素。
    to_pixels: Matrix,
}

impl View {
    /// `bounds`（页面坐标）盖住的像素，四边多留 `margin` 个；在页面外面时是 `None`。
    fn rect(&self, bounds: Rect, margin: u32) -> Option<PixelRect> {
        let corners = [
            (bounds.left, bounds.bottom),
            (bounds.right, bounds.top),
            (bounds.left, bounds.top),
            (bounds.right, bounds.bottom),
        ]
        .map(|(x, y)| self.to_pixels.apply(x, y));
        let (mut left, mut top) = (f32::MAX, f32::MAX);
        let (mut right, mut bottom) = (f32::MIN, f32::MIN);
        for (x, y) in corners {
            (left, top) = (left.min(x), top.min(y));
            (right, bottom) = (right.max(x), bottom.max(y));
        }
        let margin = margin as f32;
        let clamp = |v: f32, max: u32| v.clamp(0.0, max as f32) as u32;
        let x = clamp(left.floor() - margin, self.surface.width);
        let y = clamp(top.floor() - margin, self.surface.height);
        let width = clamp(right.ceil() + margin, self.surface.width).saturating_sub(x);
        let height = clamp(bottom.ceil() + margin, self.surface.height).saturating_sub(y);
        (width > 0 && height > 0).then_some(PixelRect {
            x,
            y,
            width,
            height,
        })
    }

    fn whole(&self) -> PixelRect {
        PixelRect {
            x: 0,
            y: 0,
            width: self.surface.width,
            height: self.surface.height,
        }
    }

    /// 页面（第二份解析或者草稿）上除了 `hidden` 这几个对象以外的画面，只画 `rect` 这一块。
    fn without(&self, page: &Page<'_>, hidden: &[usize], rect: PixelRect) -> Result<Bitmap> {
        Ok(render_rect_filtered(
            page,
            self.surface,
            rect,
            RenderFlags::NONE,
            0xFFFF_FFFF,
            LayerFilter::Without(hidden),
        )?)
    }

    /// 只画第 `z` 个对象，透明底，取 `rect` 这一块。
    fn alone(&self, page: &Page<'_>, z: usize, rect: PixelRect) -> Result<Bitmap> {
        Ok(render_rect_filtered(
            page,
            self.surface,
            rect,
            RenderFlags::NONE,
            0,
            LayerFilter::Only(&[z]),
        )?)
    }
}

/// 剪切路径围出来的范围，整理成能比较的样子。
#[derive(Debug, Clone)]
enum Region {
    /// 轴对齐的矩形。
    Rect(Rect),
    /// 一条条子路径的点（是不是曲线上的点）：首尾重复、挨着重复、直线中间多余的点去掉。
    Outline(Vec<Vec<(f32, f32, bool)>>),
}

impl Region {
    fn of(points: &[ClipPoint]) -> Self {
        let mut paths: Vec<Vec<(f32, f32, bool)>> = Vec::new();
        for point in points {
            let entry = (point.x, point.y, point.curve);
            match paths.last_mut() {
                Some(path) if !point.starts => path.push(entry),
                _ => paths.push(vec![entry]),
            }
        }
        let same = |a: (f32, f32, bool), b: (f32, f32, bool)| {
            !a.2 && !b.2 && near(a.0, b.0) && near(a.1, b.1)
        };
        for path in &mut paths {
            path.dedup_by(|b, a| same(*a, *b));
            if path.len() > 1 && same(path[0], path[path.len() - 1]) {
                path.pop();
            }
            straighten(path);
        }
        if let [path] = paths.as_slice()
            && let Some(rect) = rectangle(path)
        {
            return Self::Rect(rect);
        }
        Self::Outline(paths)
    }

    fn bounds(&self) -> Rect {
        match self {
            Self::Rect(rect) => *rect,
            Self::Outline(paths) => {
                let mut bounds = Rect {
                    left: f32::MAX,
                    bottom: f32::MAX,
                    right: f32::MIN,
                    top: f32::MIN,
                };
                for &(x, y, _) in paths.iter().flatten() {
                    bounds.left = bounds.left.min(x);
                    bounds.bottom = bounds.bottom.min(y);
                    bounds.right = bounds.right.max(x);
                    bounds.top = bounds.top.max(y);
                }
                bounds
            }
        }
    }

    fn same(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Rect(a), Self::Rect(b)) => same_rect(*a, *b),
            (Self::Outline(a), Self::Outline(b)) => {
                a.len() == b.len()
                    && a.iter().zip(b).all(|(a, b)| {
                        a.len() == b.len()
                            && a.iter()
                                .zip(b)
                                .all(|(p, q)| p.2 == q.2 && near(p.0, q.0) && near(p.1, q.1))
                    })
            }
            _ => false,
        }
    }
}

/// 去掉直线中间多余的点（共线、夹在两端之间）。
fn straighten(path: &mut Vec<(f32, f32, bool)>) {
    let mut at = 1;
    while path.len() > 3 && at < path.len() {
        let (a, b) = (path[at - 1], path[at]);
        let c = path[(at + 1) % path.len()];
        let (ux, uy) = (b.0 - a.0, b.1 - a.1);
        let (vx, vy) = (c.0 - b.0, c.1 - b.1);
        let straight = !b.2
            && !c.2
            && (ux * vy - uy * vx).abs() <= SAME * (ux.hypot(uy) + vx.hypot(vy))
            && ux * vx + uy * vy >= 0.0;
        if straight {
            path.remove(at);
        } else {
            at += 1;
        }
    }
}

/// 四个点的直线路径，边和坐标轴平行。
fn rectangle(path: &[(f32, f32, bool)]) -> Option<Rect> {
    if path.len() != 4 || path.iter().any(|p| p.2) {
        return None;
    }
    let aligned = (0..4).all(|i| {
        let (a, b) = (path[i], path[(i + 1) % 4]);
        near(a.0, b.0) || near(a.1, b.1)
    });
    aligned.then(|| Rect {
        left: path.iter().map(|p| p.0).fold(f32::MAX, f32::min),
        bottom: path.iter().map(|p| p.1).fold(f32::MAX, f32::min),
        right: path.iter().map(|p| p.0).fold(f32::MIN, f32::max),
        top: path.iter().map(|p| p.1).fold(f32::MIN, f32::max),
    })
}

fn same_rect(a: Rect, b: Rect) -> bool {
    near(a.left, b.left) && near(a.bottom, b.bottom) && near(a.right, b.right) && near(a.top, b.top)
}

fn contains(outer: Rect, inner: Rect) -> bool {
    (inner.left >= outer.left || near(inner.left, outer.left))
        && (inner.bottom >= outer.bottom || near(inner.bottom, outer.bottom))
        && (inner.right <= outer.right || near(inner.right, outer.right))
        && (inner.top <= outer.top || near(inner.top, outer.top))
}

/// 改完对象的剪切 `after` 是不是应有的 `wanted`：一样，或者只按顺序少了几条多余的矩形——包得住后面的某条剪切
/// 或者整个对象（`bounds`），PDFium 解析时会去掉。
fn kept_clips(wanted: &[Region], after: &[Region], bounds: Option<Rect>) -> bool {
    let mut next = 0;
    for (i, region) in wanted.iter().enumerate() {
        if after.get(next).is_some_and(|got| region.same(got)) {
            next += 1;
            continue;
        }
        let Region::Rect(rect) = region else {
            return false;
        };
        let covered = wanted[i + 1..]
            .iter()
            .any(|later| contains(*rect, later.bounds()))
            || bounds.is_some_and(|bounds| contains(*rect, bounds));
        if !covered {
            return false;
        }
    }
    next == after.len()
}

/// 包围盒跟着剪切走：渐变对象是剪切的外框，里面画着渐变的表单跟着变。
fn follows_clip(object: &PageObject<'_>) -> bool {
    object.kind() == ObjectKind::Shading || object.form_objects().any(|child| follows_clip(&child))
}

/// 一个对象 PDFium 读出来的样子。改标记内容（[`super::grouping`]）改完也用它核对。
pub(super) struct Look {
    kind: ObjectKind,
    /// 跟着剪切走的（[`follows_clip`]）不记。
    bounds: Option<Rect>,
    matrix: Option<Matrix>,
    /// 路径的点、画法、线。
    path: Option<ShapeState>,
    /// 表单的颜色是继承来的状态，不记。
    colors: Option<(Option<Rgba>, Option<Rgba>)>,
    pixels: Option<(u32, u32)>,
    children: Vec<(ObjectKind, Option<Rect>)>,
    marks: Vec<String>,
    clips: Vec<Region>,
}

impl Look {
    pub(super) fn of(object: &PageObject<'_>) -> Self {
        let kind = object.kind();
        let bounds =
            |object: &PageObject<'_>| (!follows_clip(object)).then(|| object.bounds()).flatten();
        Self {
            kind,
            bounds: bounds(object),
            matrix: object.matrix(),
            path: (kind == ObjectKind::Path)
                .then(|| shape_state(object))
                .flatten(),
            colors: (kind != ObjectKind::Form)
                .then(|| (object.fill_color(), object.stroke_color())),
            pixels: (kind == ObjectKind::Image)
                .then(|| object.image_pixel_size())
                .flatten(),
            children: object
                .form_objects()
                .map(|child| (child.kind(), bounds(&child)))
                .collect(),
            marks: object.mark_names(),
            clips: object.clip_paths().iter().map(|p| Region::of(p)).collect(),
        }
    }

    /// 除了剪切都一样。
    fn matches(&self, other: &Self) -> bool {
        self.matches_apart_from_marks(other) && self.marks == other.marks
    }

    /// 除了标记内容都一样，剪切路径也一样（只改标记时的核对，标记另外逐项比）。
    pub(super) fn same_but_marks(&self, other: &Self) -> bool {
        self.matches_apart_from_marks(other)
            && self.clips.len() == other.clips.len()
            && self.clips.iter().zip(&other.clips).all(|(a, b)| a.same(b))
    }

    /// 剪切、标记内容以外都一样。
    fn matches_apart_from_marks(&self, other: &Self) -> bool {
        let bounds = |a: &Option<Rect>, b: &Option<Rect>| match (a, b) {
            (Some(a), Some(b)) => same_rect(*a, *b),
            (None, None) => true,
            _ => false,
        };
        let matrix = match (self.matrix, other.matrix) {
            (Some(a), Some(b)) => [
                (a.a, b.a),
                (a.b, b.b),
                (a.c, b.c),
                (a.d, b.d),
                (a.e, b.e),
                (a.f, b.f),
            ]
            .iter()
            .all(|(x, y)| (x - y).abs() <= 1e-3 * x.abs().max(1.0)),
            (None, None) => true,
            _ => false,
        };
        let path = match (&self.path, &other.path) {
            (Some(a), Some(b)) => same_outline(a, b),
            (None, None) => true,
            _ => false,
        };
        // 不透明度经过 `ca` 的小数再读回来可能差 1
        let color = |a: Option<Rgba>, b: Option<Rgba>| match (a, b) {
            (Some(a), Some(b)) => [(a.r, b.r), (a.g, b.g), (a.b, b.b), (a.a, b.a)]
                .iter()
                .all(|(x, y)| x.abs_diff(*y) <= 1),
            (None, None) => true,
            _ => false,
        };
        let colors = match (self.colors, other.colors) {
            (Some((a, b)), Some((c, d))) => color(a, c) && color(b, d),
            (None, None) => true,
            _ => false,
        };
        self.kind == other.kind
            && bounds(&self.bounds, &other.bounds)
            && matrix
            && path
            && colors
            && self.pixels == other.pixels
            && self.children.len() == other.children.len()
            && self
                .children
                .iter()
                .zip(&other.children)
                .all(|(a, b)| a.0 == b.0 && bounds(&a.1, &b.1))
    }
}

/// 改之前或者改之后这一页的样子。
struct Snapshot {
    pdf: PdfDocument,
    map: PageMap,
    /// 页面资源里有直接写着的图形状态字典（见 [`direct_gstates`]）。
    direct_gstates: bool,
    /// 按内容流重新解析出来的对象，下标是层级。
    objects: Vec<Look>,
    /// 页面上的文字。
    text: Vec<u32>,
}

/// 画出来的颜色（按内容流解释的）一样。认不出的颜色空间两边都认不出时不比：颜色空间名字在操作符级比对里比。
fn same_ink(before: &Snapshot, was: &MappedObject, after: &Snapshot, now: &MappedObject) -> bool {
    let (fill_a, stroke_a) = was.painted_colors();
    let (fill_b, stroke_b) = now.painted_colors();
    [(fill_a, fill_b), (stroke_a, stroke_b)]
        .into_iter()
        .all(|(a, b)| {
            let a = a.map(|color| key_of(&before.pdf, color));
            let b = b.map(|color| key_of(&after.pdf, color));
            same_color(a.as_ref(), b.as_ref())
                || a.zip(b)
                    .is_some_and(|(a, b)| a.is_unknown() && b.is_unknown())
        })
}

/// 剪切用的形状。
struct Cutter {
    /// 页面坐标里的路径。
    ops: Vec<ClipOp>,
    even_odd: bool,
    /// 写进对象剪切里应有的样子。
    region: Region,
    bounds: Rect,
}

/// 改之后和改之前逐个对象比。`removed`：改之前第几个对象删掉了（形状）；`wanted`：改过剪切的对象（改之前的
/// 层级）应有的剪切，别的对象的剪切要照旧。
fn same_objects(
    before: &Snapshot,
    after: &Snapshot,
    removed: Option<usize>,
    wanted: &BTreeMap<usize, Vec<Region>>,
) -> bool {
    let kept: Vec<usize> = (0..before.objects.len())
        .filter(|z| Some(*z) != removed)
        .collect();
    if kept.len() != after.objects.len()
        || before.map.objects.len() != before.objects.len()
        || after.map.objects.len() != after.objects.len()
        || before.text != after.text
    {
        return false;
    }
    let mut expected = before.map.clone();
    if let Some(z) = removed
        && z < expected.objects.len()
    {
        expected.objects.remove(z);
    }
    for (j, &i) in kept.iter().enumerate() {
        let (was, now) = (&before.objects[i], &after.objects[j]);
        if !was.matches(now) {
            return false;
        }
        match wanted.get(&i) {
            Some(clips) => {
                if !kept_clips(clips, &now.clips, now.bounds) {
                    return false;
                }
                // 剪切上面单独核对过了，操作符级比对里不比
                expected.objects[j].params.clip_paths =
                    after.map.objects[j].params.clip_paths.clone();
            }
            None => {
                if was.clips.len() != now.clips.len()
                    || !was.clips.iter().zip(&now.clips).all(|(a, b)| a.same(b))
                {
                    return false;
                }
            }
        }
        if !same_ink(before, &before.map.objects[i], after, &after.map.objects[j]) {
            return false;
        }
    }
    compare_pages(&expected, &after.map) == Some(OpDiff::default())
}

impl Cutter {
    /// 读页面上的一个形状；不是能用来剪切的报原因。
    fn of(object: &PageObject<'_>) -> Result<Self> {
        if object.kind() != ObjectKind::Path {
            return Err(argument(NOT_SHAPE));
        }
        if ComponentSpec::read(object).is_some() {
            return Err(argument(SHAPE_COMPONENT));
        }
        if object.clip_path_count() > 0 {
            return Err(argument(SHAPE_CLIPPED));
        }
        let segments = object.path_segments().ok_or_else(|| argument(NOT_SHAPE))?;
        let (fill, _) = object.path_modes().ok_or_else(|| argument(NOT_SHAPE))?;
        let matrix = object.matrix().unwrap_or(Matrix::IDENTITY);
        let mut ops = Vec::with_capacity(segments.len() + 4);
        let mut points = Vec::with_capacity(segments.len());
        let mut controls = Vec::with_capacity(6);
        for segment in &segments {
            let (x, y) = matrix.apply(segment.x, segment.y);
            if !x.is_finite() || !y.is_finite() {
                return Err(argument(NO_AREA));
            }
            points.push(ClipPoint {
                x,
                y,
                starts: segment.kind == SegmentKind::MoveTo,
                curve: segment.kind == SegmentKind::BezierTo,
            });
            match segment.kind {
                SegmentKind::MoveTo => ops.push(ClipOp::Move(x, y)),
                SegmentKind::LineTo => ops.push(ClipOp::Line(x, y)),
                SegmentKind::BezierTo => {
                    controls.extend([x, y]);
                    if let Ok(points) = <[f32; 6]>::try_from(controls.as_slice()) {
                        ops.push(ClipOp::Curve(points));
                        controls.clear();
                    }
                }
            }
            if segment.close && controls.is_empty() {
                ops.push(ClipOp::Close);
            }
        }
        let outlines = flatten(&ops);
        let bounds = Region::Outline(
            outlines
                .iter()
                .map(|path| path.iter().map(|&(x, y)| (x, y, false)).collect())
                .collect(),
        )
        .bounds();
        if !(bounds.width() > 0.1 && bounds.height() > 0.1 && outlines.iter().any(|p| spans(p))) {
            return Err(argument(NO_AREA));
        }
        Ok(Self {
            ops,
            even_odd: fill == FillMode::EvenOdd,
            region: Region::of(&points),
            bounds,
        })
    }
}

/// 把路径展成折线（曲线每段取 16 个点），一条子路径一条。
fn flatten(ops: &[ClipOp]) -> Vec<Vec<(f32, f32)>> {
    let mut paths: Vec<Vec<(f32, f32)>> = Vec::new();
    let mut at = (0.0, 0.0);
    for op in ops {
        match *op {
            ClipOp::Move(x, y) => {
                paths.push(vec![(x, y)]);
                at = (x, y);
            }
            ClipOp::Line(x, y) => {
                if let Some(path) = paths.last_mut() {
                    path.push((x, y));
                }
                at = (x, y);
            }
            ClipOp::Curve([x1, y1, x2, y2, x3, y3]) => {
                if let Some(path) = paths.last_mut() {
                    for step in 1..=16u8 {
                        let t = f32::from(step) / 16.0;
                        let s = 1.0 - t;
                        let bezier = |a: f32, b: f32, c: f32, d: f32| {
                            s * s * s * a
                                + 3.0 * s * s * t * b
                                + 3.0 * s * t * t * c
                                + t * t * t * d
                        };
                        path.push((bezier(at.0, x1, x2, x3), bezier(at.1, y1, y2, y3)));
                    }
                }
                at = (x3, y3);
            }
            ClipOp::Close => {}
        }
    }
    paths
}

/// 折线上的点不全在一条直线上（能围出面积）。
fn spans(path: &[(f32, f32)]) -> bool {
    let Some(&(x0, y0)) = path.first() else {
        return false;
    };
    let distance = |&(x, y): &(f32, f32)| (x - x0).hypot(y - y0);
    let Some(&far) = path
        .iter()
        .max_by(|a, b| distance(a).total_cmp(&distance(b)))
    else {
        return false;
    };
    let length = distance(&far);
    length > 0.1
        && path
            .iter()
            .any(|&(x, y)| ((far.0 - x0) * (y - y0) - (far.1 - y0) * (x - x0)).abs() / length > 0.1)
}

/// 样本页上每个像素在形状里、外还是边上。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Cover {
    Inside,
    Outside,
    Edge,
}

struct Mask {
    width: u32,
    height: u32,
    gray: Vec<u8>,
    cover: Vec<Cover>,
}

impl Mask {
    fn of(bitmap: &Bitmap) -> Self {
        let (width, height) = (bitmap.width(), bitmap.height());
        let gray: Vec<u8> = (0..height)
            .flat_map(|y| (0..width).map(move |x| (x, y)))
            .map(|(x, y)| bitmap.pixel(x, y)[0])
            .collect();
        let class = |v: u8| {
            if v < DARK {
                Cover::Inside
            } else if v > LIGHT {
                Cover::Outside
            } else {
                Cover::Edge
            }
        };
        let classes: Vec<Cover> = gray.iter().map(|&v| class(v)).collect();
        let mut cover = classes.clone();
        let at = |x: u32, y: u32| (y * width + x) as usize;
        let mut spread = |x: u32, y: u32| {
            for y in y.saturating_sub(EDGE)..(y + EDGE + 1).min(height) {
                for x in x.saturating_sub(EDGE)..(x + EDGE + 1).min(width) {
                    cover[at(x, y)] = Cover::Edge;
                }
            }
        };
        for y in 0..height {
            for x in 0..width {
                let here = classes[at(x, y)];
                let right = (x + 1 < width).then(|| classes[at(x + 1, y)]);
                let below = (y + 1 < height).then(|| classes[at(x, y + 1)]);
                if here == Cover::Edge || right.is_some_and(|c| c != here) {
                    spread(x, y);
                    if right.is_some_and(|c| c != here) {
                        spread(x + 1, y);
                    }
                }
                if below.is_some_and(|c| c != here) {
                    spread(x, y);
                    spread(x, y + 1);
                }
            }
        }
        Self {
            width,
            height,
            gray,
            cover,
        }
    }

    fn pixels(&self, rect: PixelRect) -> impl Iterator<Item = (u32, u32, usize)> + '_ {
        let right = (rect.x + rect.width).min(self.width);
        let bottom = (rect.y + rect.height).min(self.height);
        (rect.y..bottom)
            .flat_map(move |y| (rect.x..right).map(move |x| (x, y, (y * self.width + x) as usize)))
    }

    /// 画面是照着形状剪切过的：形状里面和 `want.with`（或者 `want.near`）一样，外面和 `want.without` 一样，
    /// 边上不管。
    fn as_clipped(&self, want: &Expected, actual: &Bitmap) -> bool {
        let size = |b: &Bitmap| (b.width(), b.height()) == (self.width, self.height);
        if !(size(&want.with) && size(&want.without) && size(actual)) {
            return false;
        }
        let mut expected = actual.clone();
        for (x, y, i) in self.pixels(PixelRect {
            x: 0,
            y: 0,
            width: self.width,
            height: self.height,
        }) {
            match self.cover[i] {
                Cover::Inside => {
                    let value = pick(actual.pixel(x, y), want.with.pixel(x, y), &want.near, x, y);
                    expected.put_pixel(x, y, value);
                }
                Cover::Outside => expected.put_pixel(x, y, want.without.pixel(x, y)),
                Cover::Edge => {}
            }
        }
        let thresholds = Thresholds::default();
        compare(&expected, actual, &thresholds).passes(&thresholds)
    }
}

/// 只在 `rect` 这一块画的画面里整页像素 `(x, y)` 处的颜色。
fn pixel_in(part: &(PixelRect, Bitmap), x: u32, y: u32) -> Option<[u8; 4]> {
    let (rect, bitmap) = part;
    ((rect.x..rect.x + rect.width).contains(&x) && (rect.y..rect.y + rect.height).contains(&y))
        .then(|| bitmap.pixel(x - rect.x, y - rect.y))
}

/// 两种画法里和 `actual` 更接近的那个颜色。
fn pick(
    actual: [u8; 4],
    full: [u8; 4],
    near: &Option<(PixelRect, Bitmap)>,
    x: u32,
    y: u32,
) -> [u8; 4] {
    let distance = |p: [u8; 4]| (0..3).map(|c| p[c].abs_diff(actual[c])).max();
    match near.as_ref().and_then(|near| pixel_in(near, x, y)) {
        Some(sampled) if distance(sampled) < distance(full) => sampled,
        _ => full,
    }
}

/// 改之前画的画面，改后应该是：形状里面像 `with`，外面像 `without`。`near` 是和 `with` 一样的内容只在形状
/// 外框那一块画的：PDFium 画图像时按画的范围取样，靠着剪切外框的地方和整页画的差一点，和这张对得上也算。
struct Expected {
    with: Bitmap,
    without: Bitmap,
    near: Option<(PixelRect, Bitmap)>,
}

/// `after` 在 `areas` 以外和 `before` 一样。
fn unchanged_outside(areas: &[PixelRect], before: &Bitmap, after: &Bitmap) -> bool {
    if (before.width(), before.height()) != (after.width(), after.height()) {
        return false;
    }
    let mut expected = before.clone();
    for area in areas {
        for y in area.y..(area.y + area.height).min(after.height()) {
            for x in area.x..(area.x + area.width).min(after.width()) {
                expected.put_pixel(x, y, after.pixel(x, y));
            }
        }
    }
    let thresholds = Thresholds::default();
    compare(&expected, after, &thresholds).passes(&thresholds)
}

/// 去掉剪切的第 `z` 个对象原来画着的地方照旧：在原样的页面 `was` 和现在的页面 `now` 上把它单独画出来比。
fn still_painted(
    view: &View,
    was: &Page<'_>,
    now: &Page<'_>,
    z: usize,
    cache: &mut ClipBoxes,
) -> Result<bool> {
    let object = was.object(z).ok_or(pdfium_sys::Error::PageObject)?;
    let rect = match object.kind() {
        ObjectKind::Shading => Some(view.whole()),
        _ => object.bounds().and_then(|bounds| view.rect(bounds, SPILL)),
    };
    let Some(rect) = rect else {
        return Ok(true);
    };
    let before = (rect, view.alone(was, z, rect)?);
    let after = view.alone(now, z, rect)?;
    if only_uncovered(&before, &after, None) {
        return Ok(true);
    }
    // 对不上时再按原来剪切外框那一块画一张（要多花一次渲染）
    let clip = object
        .clip_box(cache)
        .and_then(|clip| view.rect(clip, 0))
        .and_then(|clip| overlap(rect, clip));
    let Some(clip) = clip else {
        return Ok(false);
    };
    let near = (clip, view.alone(now, z, clip)?);
    Ok(only_uncovered(&before, &after, Some(&near)))
}

/// 两块像素矩形重叠的部分。
fn overlap(a: PixelRect, b: PixelRect) -> Option<PixelRect> {
    let x = a.x.max(b.x);
    let y = a.y.max(b.y);
    let width = (a.x + a.width).min(b.x + b.width).saturating_sub(x);
    let height = (a.y + a.height).min(b.y + b.height).saturating_sub(y);
    (width > 0 && height > 0).then_some(PixelRect {
        x,
        y,
        width,
        height,
    })
}

/// 单独画的同一个对象，去掉剪切之后只多露出东西：原来画着的地方（不算剪切边上淡出的）颜色照旧。`near` 是改后
/// 只在原来剪切外框那一块画的（图像靠着剪切外框的地方取样不一样，和哪一张对得上都行）。
fn only_uncovered(
    (rect, was_picture): &(PixelRect, Bitmap),
    after: &Bitmap,
    near: Option<&(PixelRect, Bitmap)>,
) -> bool {
    if (was_picture.width(), was_picture.height()) != (after.width(), after.height()) {
        return false;
    }
    let mut mismatched = 0;
    for y in 0..was_picture.height() {
        for x in 0..was_picture.width() {
            let was = was_picture.pixel(x, y);
            if was[3] == 0 {
                continue;
            }
            let kept = |now: [u8; 4]| {
                let faded = now[3] < was[3].saturating_sub(TOLERANCE);
                let same_alpha = now[3].abs_diff(was[3]) <= TOLERANCE;
                let recolored = same_alpha && (0..3).any(|c| now[c].abs_diff(was[c]) > TOLERANCE);
                !(faded || recolored)
            };
            let sampled = near.and_then(|near| pixel_in(near, rect.x + x, rect.y + y));
            if !kept(after.pixel(x, y)) && !sampled.is_some_and(kept) {
                mismatched += 1;
            }
        }
    }
    mismatched <= MAX_MISMATCH
}

/// 对象看得见的部分：`bounds`（裁过的图是露出来那一块）和剪切范围的交集。返回（包围盒，有没有剪切，是不是什么
/// 都露不出来——这时包围盒还是整个对象的）。
pub(super) fn visible_part(
    object: &PageObject<'_>,
    bounds: Option<Rect>,
    cache: &mut ClipBoxes,
) -> (Option<Rect>, bool, bool) {
    let Some(clip) = object.clip_box(cache) else {
        return (bounds, false, false);
    };
    let Some(bounds) = bounds else {
        return (None, true, false);
    };
    match intersection(bounds, clip) {
        Some(part) => (Some(part), true, false),
        None => (object.bounds().or(Some(bounds)), true, true),
    }
}

/// `a` 在 `b` 里面的部分；一点都没有时是 `None`。`a` 本来就是一条线时只要线碰得到。
fn intersection(a: Rect, b: Rect) -> Option<Rect> {
    let part = Rect {
        left: a.left.max(b.left),
        bottom: a.bottom.max(b.bottom),
        right: a.right.min(b.right),
        top: a.top.min(b.top),
    };
    let gone = |got: f32, was: f32| got < 0.0 || (got <= 0.01 && was > 0.01);
    (!gone(part.width(), a.width()) && !gone(part.height(), a.height())).then_some(part)
}

/// 拿内存里的页面和另解析的一份按序号对时比的样子：和 [`super::page_shape`] 一样，只是渐变对象比剪切外框。
/// 插回过页面的渐变对象内存里的包围盒记成剪切外框，网格渐变解析出来的还要和网格范围取交，比包围盒会认错。
fn matching_shape(page: &Page<'_>) -> Vec<Shape> {
    let mut cache = ClipBoxes::default();
    page.objects()
        .map(|object| {
            let clip = (object.kind() == ObjectKind::Shading)
                .then(|| object.clip_box(&mut cache))
                .flatten();
            (object.kind(), clip.or_else(|| object.bounds()))
        })
        .collect()
}

/// 这个对象写在页面内容流的第几条里。
pub(super) fn stream_of(map: &PageMap, z: usize) -> Result<usize> {
    map.objects
        .get(z)
        .and_then(|object| object.op.end.checked_sub(1))
        .and_then(|at| map.content.segment_of(at))
        .ok_or_else(|| argument(UNREADABLE))
}

impl<'lib> Session<'lib> {
    /// 用 `shape` 剪切 `ids`：只露出形状里面的部分，和原来的剪切一起起作用，形状从页面上删掉。`shape` 是 `None`
    /// 时去掉 `ids` 的剪切。一步撤销。要求、拒绝的情况见《接口协议》6.5。
    pub fn set_clip(&mut self, ids: &[ObjectId], shape: Option<ObjectId>) -> Result<Change> {
        match shape {
            Some(shape) => self.clip_to_shape(ids, shape),
            None => self.remove_clips(ids),
        }
    }

    /// 要处理的对象：至少一个、没有重复、都在同一页上、都没锁定。
    fn pick(&mut self, ids: &[ObjectId], apart: &str) -> Result<Picked> {
        if ids.is_empty() {
            return Err(argument(NOTHING));
        }
        if ids.iter().collect::<BTreeSet<_>>().len() != ids.len() {
            return Err(argument(DUPLICATE));
        }
        self.doc.release_pages(KEPT_PAGES);
        let mut page = None;
        let mut targets = Vec::with_capacity(ids.len());
        for &id in ids {
            let (at, z) = self.locate(id)?;
            if page.is_some_and(|page| page != at) {
                return Err(argument(apart));
            }
            page = Some(at);
            self.ensure_unlocked(id)?;
            targets.push((z, id));
        }
        self.ensure_not_locked(ids)?;
        targets.sort_unstable();
        Ok(Picked {
            page: page.unwrap_or_default(),
            targets,
        })
    }

    /// 要改的里面有原来就在文件里的对象时，这一页要过保真校验。
    fn ensure_editable(&mut self, page: usize, ids: &[ObjectId]) -> Result<()> {
        let original = ids.iter().any(|id| !self.created.contains(id));
        if original && let Some(reason) = self.check_fidelity(page)? {
            return Err(EditError::PageNotEditable { page, reason });
        }
        Ok(())
    }

    fn frame_of(&self, page: usize) -> Result<(Frame, View)> {
        let page_obj = self.doc.keep_page(page)?;
        let media = page_obj.media_box();
        let crop = page_obj.bounding_box().unwrap_or(media);
        let rotate = page_obj.rotation();
        let scale = fidelity_render(&page_obj).scale;
        let surface = PageSurface::new(&page_obj, scale);
        let geometry = PageGeometry {
            index: page,
            width: page_obj.width(),
            height: page_obj.height(),
            rotation: rotate,
            bounds: Some(crop),
        };
        let display = geometry
            .display_matrix()
            .ok_or_else(|| argument(UNREADABLE))?;
        let (sx, sy) = (
            surface.width as f32 / geometry.width.max(1.0),
            surface.height as f32 / geometry.height.max(1.0),
        );
        let to_pixels = Matrix {
            a: display.a * sx,
            b: display.b * sy,
            c: display.c * sx,
            d: display.d * sy,
            e: display.e * sx,
            f: display.f * sy,
        };
        Ok((
            Frame {
                media,
                crop,
                rotate,
            },
            View {
                surface,
                scale,
                to_pixels,
            },
        ))
    }

    /// 按内容流重新解释、重新解析这一页；解释不下去时是 `None`。
    fn snapshot(&self, page: usize) -> Result<Option<Snapshot>> {
        let Some((pdf, info, map)) = self.parse_page(page)? else {
            return Ok(None);
        };
        let fresh = self.doc.load_page(page)?;
        if fresh.object_count() != map.objects.len() {
            return Ok(None);
        }
        let objects = fresh.objects().map(|object| Look::of(&object)).collect();
        let text = {
            let text = fresh.text()?;
            (0..text.char_count())
                .filter_map(|i| text.unicode(i))
                .collect()
        };
        Ok(Some(Snapshot {
            direct_gstates: direct_gstates(&pdf, &info),
            pdf,
            map,
            objects,
            text,
        }))
    }

    fn clip_to_shape(&mut self, ids: &[ObjectId], shape: ObjectId) -> Result<Change> {
        if ids.contains(&shape) {
            return Err(argument(SHAPE_TOO));
        }
        let picked = self.pick(ids, APART)?;
        let page = picked.page;
        let (shape_page, shape_z) = self.locate(shape)?;
        if shape_page != page {
            return Err(argument(APART));
        }
        self.ensure_unlocked(shape)?;
        // 当形状用的对象随剪切一起删掉，锁着的也不行
        self.ensure_not_locked(&[shape])?;
        let outline = {
            let page_obj = self.doc.keep_page(page)?;
            let object = page_obj.object(shape_z).ok_or(EditError::NoObject(shape))?;
            let outline = Cutter::of(&object)?;
            for &(z, id) in &picked.targets {
                let object = page_obj.object(z).ok_or(EditError::NoObject(id))?;
                if ComponentSpec::read(&object).is_some() {
                    return Err(argument(COMPONENT));
                }
                if object
                    .text_render_mode()
                    .is_some_and(pdfium_sys::TextRenderMode::is_clip)
                {
                    return Err(argument(CLIP_TEXT));
                }
            }
            outline
        };
        let mut all: Vec<ObjectId> = picked.targets.iter().map(|&(_, id)| id).collect();
        all.push(shape);
        self.ensure_editable(page, &all)?;
        let before = self.snapshot(page)?.ok_or_else(|| argument(UNREADABLE))?;
        let texts = |z: usize| {
            before
                .map
                .objects
                .get(z)
                .is_some_and(|object| !object.params.clip_texts.is_empty())
        };
        if texts(shape_z) {
            return Err(argument(SHAPE_CLIPPED));
        }
        if picked.targets.iter().any(|&(z, _)| texts(z)) {
            return Err(argument(TEXT_IN_CLIP));
        }
        let (frame, view) = self.frame_of(page)?;
        let box_of = |r: Rect| [r.left, r.bottom, r.right, r.top];
        let probe = clip_probe(
            box_of(frame.media),
            box_of(frame.crop),
            frame.rotate,
            &outline.ops,
            outline.even_odd,
        );
        let source = Document::load_bytes(self.lib, probe, None).map_err(EditError::Source)?;
        let source_page = source.page(0)?;
        let mask = Mask::of(&source_page.render(RenderOptions {
            scale: view.scale,
            ..RenderOptions::default()
        })?);
        self.ensure_visible(page, &picked, &view, &mask, outline.bounds)?;

        // 改之前照着形状剪切应该是什么样：内存里的、存出来再读回来的各一份
        let targets: Vec<usize> = picked.targets.iter().map(|&(z, _)| z).collect();
        let mut hidden = targets.clone();
        hidden.push(shape_z);
        let near = view.rect(outline.bounds, 0);
        let expect = |page_obj: &Page<'_>| -> Result<Expected> {
            let near = match near {
                Some(rect) => Some((rect, view.without(page_obj, &[shape_z], rect)?)),
                None => None,
            };
            Ok(Expected {
                with: view.without(page_obj, &[shape_z], view.whole())?,
                without: view.without(page_obj, &hidden, view.whole())?,
                near,
            })
        };
        let live = expect(&self.doc.load_page(page)?)?;
        let saved = {
            let bytes = self.export_page(page)?;
            let reopened =
                Document::load_bytes(self.lib, bytes, None).map_err(EditError::Source)?;
            let page_obj = reopened.page(0)?;
            expect(&page_obj)?
        };

        let mut handles = self.fresh_handles(page, &picked.targets, before.direct_gstates)?;
        let streams = targets
            .iter()
            .map(|&z| stream_of(&before.map, z))
            .collect::<Result<Vec<_>>>()?;
        let clip = source_page.object(0).ok_or_else(|| argument(UNREADABLE))?;
        handles = self.reparse(handles, &streams, frame, Some(&clip))?;
        self.copy_back_marks(page, &picked.targets, &handles)?;

        let mut wanted = BTreeMap::new();
        for &z in &targets {
            let look = before.objects.get(z).ok_or_else(|| argument(UNREADABLE))?;
            let mut clips = vec![outline.region.clone()];
            clips.extend(look.clips.iter().cloned());
            wanted.insert(z, clips);
        }
        let label = format!("用形状剪切 {} 个对象", picked.targets.len());
        let mut atoms: Vec<Atom> = picked
            .targets
            .iter()
            .zip(handles)
            .map(|(&(_, id), object)| Atom::Replace {
                id,
                spare: Some(object),
            })
            .collect();
        atoms.push(Atom::Delete {
            id: shape,
            slot: None,
            object: None,
        });
        let mut log = ChangeLog::default();
        self.apply_all(&mut atoms, &mut log)?;
        let verified = self.verify_clip(page, &before, shape_z, &wanted, &mask, &live, &saved);
        if !matches!(verified, Ok(true)) {
            self.run(&mut atoms, false, &mut ChangeLog::default())?;
            verified?;
            return Err(argument(CHANGED_LOOK));
        }
        self.record(label, atoms);
        Ok(log.finish(self.version))
    }

    /// 有对象剪完一点都露不出来时拒绝。`bounds` 是形状的外框。
    fn ensure_visible(
        &self,
        page: usize,
        picked: &Picked,
        view: &View,
        mask: &Mask,
        bounds: Rect,
    ) -> Result<()> {
        let fresh = self.doc.load_page(page)?;
        let mut cache = ClipBoxes::default();
        for &(z, id) in &picked.targets {
            let object = fresh.object(z).ok_or(EditError::NoObject(id))?;
            let (part, _, gone) = visible_part(&object, object.bounds(), &mut cache);
            let Some(part) = part.filter(|_| !gone) else {
                return Err(argument(HIDDEN));
            };
            if intersection(part, bounds).is_none() {
                return Err(argument(HIDDEN));
            }
            let Some(rect) = view.rect(part, 0) else {
                continue;
            };
            if mask
                .pixels(rect)
                .all(|(_, _, i)| mask.cover[i] == Cover::Inside)
            {
                continue;
            }
            if !mask.pixels(rect).any(|(_, _, i)| mask.gray[i] < 128) {
                return Err(argument(HIDDEN));
            }
            let alone = view.alone(&fresh, z, rect)?;
            let painted = |x: u32, y: u32| alone.pixel(x - rect.x, y - rect.y)[3] > 0;
            let shows = mask
                .pixels(rect)
                .any(|(x, y, i)| mask.gray[i] < 128 && painted(x, y));
            // 什么都不画的对象（看不见的文字）只看位置
            if !shows && mask.pixels(rect).any(|(x, y, _)| painted(x, y)) {
                return Err(argument(HIDDEN));
            }
        }
        Ok(())
    }

    /// 目标对象可以拿去重新解析的一份新句柄（按层级从下到上）。页面资源里有直接写着的图形状态字典时经草稿页
    /// 复制（见 [`direct_gstates`]），否则从第二份解析里摘。
    fn fresh_handles(
        &mut self,
        page: usize,
        targets: &[(usize, ObjectId)],
        copy: bool,
    ) -> Result<Vec<DetachedObject>> {
        if targets.is_empty() {
            return Ok(Vec::new());
        }
        if copy {
            let single = self.targets_page(page, targets)?;
            let objects = self.doc.take_objects(&single, 0)?;
            self.copied_resources = true;
            if objects.len() != targets.len() {
                return Err(argument(UNREADABLE));
            }
            return Ok(objects);
        }
        let places: Vec<usize> = targets.iter().map(|&(z, _)| z).collect();
        self.reparsed_objects(page, &places)?
            .ok_or_else(|| argument(UNREADABLE))
    }

    /// 按内容流另解析一份第 `page` 页，摘下第 `places`（从小到大）个对象；和一直开着的那份对不上时返回 `None`。
    pub(super) fn reparsed_objects(
        &self,
        page: usize,
        places: &[usize],
    ) -> Result<Option<Vec<DetachedObject>>> {
        let live = matching_shape(&self.doc.keep_page(page)?);
        let fresh = self.doc.load_page(page)?;
        if !same_shapes(&matching_shape(&fresh), &live) {
            return Ok(None);
        }
        let mut objects = places
            .iter()
            .rev()
            .map(|&z| fresh.detach_at(z))
            .collect::<pdfium_sys::Result<Vec<_>>>()?;
        objects.reverse();
        Ok(Some(objects))
    }

    /// 单页草稿文档：只有这一页上的这几个对象（按层级从下到上），资源是复制出来的。
    fn targets_page(&self, page: usize, targets: &[(usize, ObjectId)]) -> Result<Document<'lib>> {
        let scratch = self.doc.create_scratch()?;
        scratch.import_page(&self.doc, page)?;
        {
            let source = scratch.load_page(0)?;
            let live = matching_shape(&self.doc.keep_page(page)?);
            if !same_shapes(&matching_shape(&source), &live) {
                return Err(argument(UNREADABLE));
            }
            // 挪到一张空页上写一遍：原页面里没有对象的内容流照抄的话，里面的状态会套到它们身上
            let blank = scratch.add_blank_page(1, 100.0, 100.0)?;
            let mut moved = targets
                .iter()
                .rev()
                .map(|&(z, _)| source.detach_at(z))
                .collect::<pdfium_sys::Result<Vec<_>>>()?;
            moved.reverse();
            for (at, object) in moved.iter_mut().enumerate() {
                // 草稿页上没有按名字引用的属性资源，带着写出去读回来会串（见 reparse_in_stream），用完再接回来
                object.as_object().clear_marks()?;
                blank.attach(object, at)?;
            }
            blank.generate_content()?;
        }
        let single = self.doc.create_scratch()?;
        single.import_page(&scratch, 1)?;
        Ok(single)
    }

    /// 目标对象经草稿页去掉内容流里的剪切，导回来（资源是复制出来的一份）。
    fn stripped(
        &mut self,
        page: usize,
        targets: &[(usize, ObjectId)],
    ) -> Result<Vec<DetachedObject>> {
        if targets.is_empty() {
            return Ok(Vec::new());
        }
        let bytes = self
            .targets_page(page, targets)?
            .save_to_vec(SaveFlags::NO_INCREMENTAL)?;
        let patched = strip_clips(bytes).ok_or_else(|| argument(UNREADABLE))?;
        let patched = Document::load_bytes(self.lib, patched, None).map_err(EditError::Source)?;
        let objects = self.doc.take_objects(&patched, 0)?;
        self.copied_resources = true;
        if objects.len() != targets.len() {
            return Err(argument(UNREADABLE));
        }
        Ok(objects)
    }

    /// 按各自原来在哪条内容流分组放到临时页上重新解析（给了 `clip` 时套上它的剪切），先后照旧。
    fn reparse(
        &self,
        handles: Vec<DetachedObject>,
        streams: &[usize],
        frame: Frame,
        clip: Option<&PageObject<'_>>,
    ) -> Result<Vec<DetachedObject>> {
        let mut groups: BTreeMap<usize, Vec<usize>> = BTreeMap::new();
        for (i, &stream) in streams.iter().enumerate() {
            groups.entry(stream).or_default().push(i);
        }
        let mut slots: Vec<Option<DetachedObject>> = handles.into_iter().map(Some).collect();
        for (stream, members) in groups {
            let objects = members
                .iter()
                .filter_map(|&i| slots.get_mut(i).and_then(Option::take))
                .collect();
            let placed = self
                .doc
                .reparse_in_stream(objects, stream, frame.media, frame.crop, clip)
                .map_err(|_| argument(CHANGED_LOOK))?;
            for (i, object) in members.into_iter().zip(placed) {
                if let Some(slot) = slots.get_mut(i) {
                    *slot = Some(object);
                }
            }
        }
        slots
            .into_iter()
            .collect::<Option<Vec<_>>>()
            .ok_or_else(|| argument(CHANGED_LOOK))
    }

    /// 经过临时页、草稿页的对象不带标记内容：从页面上原来的对象接回来。接的是同一批标记，和旁边没动的对象
    /// 照旧写在一段里（另解析一份接来的是另一批，写出来那一段会拆开，MCID 就重了）。
    fn copy_back_marks(
        &self,
        page: usize,
        targets: &[(usize, ObjectId)],
        objects: &[DetachedObject],
    ) -> Result<()> {
        let live = self.doc.keep_page(page)?;
        for (&(z, id), object) in targets.iter().zip(objects) {
            let source = live.object(z).ok_or(EditError::NoObject(id))?;
            object.as_object().copy_marks_from(&source)?;
        }
        Ok(())
    }

    /// 剪切换上去之后：内容流里的先后和页面上一样，对象除了剪切都没变、剪切是要的，画面是照着形状剪过的。
    #[allow(clippy::too_many_arguments)]
    fn verify_clip(
        &mut self,
        page: usize,
        before: &Snapshot,
        shape_z: usize,
        wanted: &BTreeMap<usize, Vec<Region>>,
        mask: &Mask,
        live: &Expected,
        saved: &Expected,
    ) -> Result<bool> {
        #[cfg(test)]
        if tests::FAIL_CHECK.get() {
            return Ok(false);
        }
        // 形状删掉了，它上面的对象都往下挪了一个
        let reclipped: Vec<usize> = wanted
            .keys()
            .map(|&z| z - usize::from(z > shape_z))
            .collect();
        if !self.order_written_after(page, &reclipped)? {
            return Ok(false);
        }
        let Some(after) = self.snapshot(page)? else {
            return Ok(false);
        };
        if !same_objects(before, &after, Some(shape_z), wanted) {
            return Ok(false);
        }
        if !mask.as_clipped(saved, &self.render_exported(page)?) {
            return Ok(false);
        }
        if mask.as_clipped(live, &self.render_live(page)?) {
            return Ok(true);
        }
        // 内存里的对象带着解析时的状态，按新内容流重新解析一份再比
        self.doc.release_pages(0);
        Ok(mask.as_clipped(live, &self.render_live(page)?))
    }

    fn remove_clips(&mut self, ids: &[ObjectId]) -> Result<Change> {
        let picked = self.pick(ids, APART_REMOVE)?;
        let page = picked.page;
        let clipped: Vec<(usize, ObjectId)> = {
            let page_obj = self.doc.keep_page(page)?;
            let mut clipped = Vec::new();
            for &(z, id) in &picked.targets {
                let object = page_obj.object(z).ok_or(EditError::NoObject(id))?;
                if ComponentSpec::read(&object).is_some() {
                    return Err(argument(COMPONENT_REMOVE));
                }
                if object.clip_path_count() > 0 {
                    if object
                        .text_render_mode()
                        .is_some_and(pdfium_sys::TextRenderMode::is_clip)
                    {
                        return Err(argument(CLIP_TEXT));
                    }
                    clipped.push((z, id));
                }
            }
            clipped
        };
        let changed: Vec<ObjectId> = clipped.iter().map(|&(_, id)| id).collect();
        self.ensure_editable(page, &changed)?;
        let before = self.snapshot(page)?.ok_or_else(|| argument(UNREADABLE))?;
        if picked.targets.iter().any(|&(z, _)| {
            before
                .map
                .objects
                .get(z)
                .is_some_and(|object| !object.params.clip_texts.is_empty())
        }) {
            return Err(argument(TEXT_IN_CLIP_REMOVE));
        }
        if clipped.is_empty() {
            return Err(argument(UNCLIPPED));
        }
        let (frame, view) = self.frame_of(page)?;

        // 只有一条矩形剪切的，放大剪切让解析时去掉；别的经草稿页改内容流
        let mut easy = Vec::new();
        let mut rects = Vec::new();
        let mut hard = Vec::new();
        for &(z, id) in &clipped {
            let look = before.objects.get(z).ok_or_else(|| argument(UNREADABLE))?;
            match (look.clips.as_slice(), look.bounds) {
                ([Region::Rect(rect)], Some(bounds))
                    if rect.width() > 0.01 && rect.height() > 0.01 =>
                {
                    easy.push((z, id));
                    rects.push((*rect, bounds));
                }
                _ => hard.push((z, id)),
            }
        }

        // 改之前的整页画面。另存一份原样的页面，核对时从它上面一个一个画改过的对象（全先画好存着，对象多、渐变
        // 按整页画时要占很多内存）
        let live = self.render_live(page)?;
        let original = Document::load_bytes(self.lib, self.export_page(page)?, None)
            .map_err(EditError::Source)?;
        let original = original.page(0)?;
        if !same_shapes(
            &matching_shape(&original),
            &matching_shape(&self.doc.keep_page(page)?),
        ) {
            return Err(argument(UNREADABLE));
        }
        let saved = original.render(fidelity_render(&original))?;

        let streams = |targets: &[(usize, ObjectId)]| {
            targets
                .iter()
                .map(|&(z, _)| stream_of(&before.map, z))
                .collect::<Result<Vec<_>>>()
        };
        let handles = self.fresh_handles(page, &easy, before.direct_gstates)?;
        for (object, &(rect, bounds)) in handles.iter().zip(&rects) {
            let goal = union(rect, bounds);
            let goal = Rect {
                left: goal.left - MARGIN,
                bottom: goal.bottom - MARGIN,
                right: goal.right + MARGIN,
                top: goal.top + MARGIN,
            };
            let (a, d) = (goal.width() / rect.width(), goal.height() / rect.height());
            object.as_object().transform_clip_path(Matrix {
                a,
                b: 0.0,
                c: 0.0,
                d,
                e: goal.left - a * rect.left,
                f: goal.bottom - d * rect.bottom,
            });
        }
        let handles = self.reparse(handles, &streams(&easy)?, frame, None)?;
        // 放大之后还带着剪切的（写法让 PDFium 认不出是矩形），改成改内容流
        let mut replacements = Vec::with_capacity(clipped.len());
        for (target, object) in easy.into_iter().zip(handles) {
            if object.as_object().clip_path_count() == 0 {
                replacements.push((target, object));
            } else {
                hard.push(target);
            }
        }
        hard.sort_unstable();
        let stripped = self.stripped(page, &hard)?;
        let stripped = self.reparse(stripped, &streams(&hard)?, frame, None)?;
        replacements.extend(hard.iter().copied().zip(stripped));
        replacements.sort_by_key(|((z, _), _)| *z);
        let (targets, objects): (Vec<_>, Vec<_>) = replacements.into_iter().unzip();
        self.copy_back_marks(page, &targets, &objects)?;

        let wanted: BTreeMap<usize, Vec<Region>> =
            targets.iter().map(|&(z, _)| (z, Vec::new())).collect();
        let label = format!("去掉 {} 个对象的剪切", targets.len());
        let mut atoms: Vec<Atom> = targets
            .iter()
            .zip(objects)
            .map(|(&(_, id), object)| Atom::Replace {
                id,
                spare: Some(object),
            })
            .collect();
        let mut log = ChangeLog::default();
        self.apply_all(&mut atoms, &mut log)?;
        let verified =
            self.verify_removal(page, &before, &wanted, &view, (&live, &saved), &original);
        if !matches!(verified, Ok(true)) {
            self.run(&mut atoms, false, &mut ChangeLog::default())?;
            verified?;
            return Err(argument(CHANGED_LOOK));
        }
        self.record(label, atoms);
        Ok(log.finish(self.version))
    }

    /// 剪切去掉之后：内容流里的先后和页面上一样，对象除了剪切都没变、没有剪切了，改过的对象范围以外画面不变，
    /// 改过的对象原来画着的地方照旧（和原样的页面 `original` 上单独画的比）。
    fn verify_removal(
        &mut self,
        page: usize,
        before: &Snapshot,
        wanted: &BTreeMap<usize, Vec<Region>>,
        view: &View,
        (live, saved): (&Bitmap, &Bitmap),
        original: &Page<'_>,
    ) -> Result<bool> {
        #[cfg(test)]
        if tests::FAIL_CHECK.get() {
            return Ok(false);
        }
        if !self.order_written(page)? {
            return Ok(false);
        }
        let Some(after) = self.snapshot(page)? else {
            return Ok(false);
        };
        if !same_objects(before, &after, None, wanted) {
            return Ok(false);
        }
        let areas = {
            let fresh = self.doc.load_page(page)?;
            let mut cache = ClipBoxes::default();
            let mut areas = Vec::with_capacity(wanted.len());
            for &z in wanted.keys() {
                let object = fresh.object(z).ok_or(pdfium_sys::Error::PageObject)?;
                if let Some(bounds) = object.bounds()
                    && let Some(rect) = view.rect(bounds, SPILL)
                {
                    areas.push(rect);
                }
                if !still_painted(view, original, &fresh, z, &mut cache)? {
                    return Ok(false);
                }
            }
            areas
        };
        if !unchanged_outside(&areas, saved, &self.render_exported(page)?) {
            return Ok(false);
        }
        if unchanged_outside(&areas, live, &self.render_live(page)?) {
            return Ok(true);
        }
        self.doc.release_pages(0);
        Ok(unchanged_outside(&areas, live, &self.render_live(page)?))
    }
}

#[cfg(test)]
mod tests;
