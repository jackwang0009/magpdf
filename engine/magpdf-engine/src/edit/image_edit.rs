//! 图像裁剪、替换（《接口协议》6.4 `obj.imageCrop`、6.5 `edit.cropImage`、`edit.replaceImage`）。
//!
//! 裁剪是给图像对象套一个和图自己的边平行的矩形剪切，图像流不动，以后还看得到整张图。认裁剪也只看剪切的形状：
//! 一条路径、换算到图自己的单位方格里是正的矩形，不管是谁写的（[`Clip`]）。界面只见“正着看”的图和 0–1 的比例
//! （[`View`]），矩阵都在这里消化。
//!
//! 改法（对象都从同一页的第二份解析里取，主解析里原来那个整个摘下来留给撤销，走 [`Atom::Replace`]）：
//!
//! - 原来就有这样的剪切：把剪切路径变换到新的矩形；恢复整张图是放到比图每边大 1 pt（重新解析时会被去掉）。
//! - 原来没有剪切：放到临时页上套一个小矩形（[`pdfium_sys::Document::place_in_stream`]，回到原来的内容流），
//!   再变换到目标。
//! - 替换：原图没有别的形状的剪切、没有透明度和混合模式时，新建一个图像对象；否则复制一份带着这些状态的对象
//!   （图像流另是一份，[`pdfium_sys::Document::clone_object`]）换像素，再放回原来的内容流。
//!
//! 页面资源里直接写着图形状态字典时，裁剪要放到临时页上的也用复制出来的那一份（[`Written::direct_gstates`]）：
//! 这时图像流多了一份，完整重写时原来那一份没有引用、会去掉。
//!
//! 改完核对：内容流里对象的先后；按新内容流重新解析，剪切（或换上去的矩阵、像素数）是要的那样；改前、改后这一页
//! 的渲染（内存里的、导出再读回来的各比一次），只有该变的那一块许不一样（[`Allowed`]，边上放过几个像素）。内存里的
//! 画面不对时关掉页面、按新内容流重新解析再比，还不对就撤回、拒绝。

use std::collections::HashMap;

use magpdf_content::PdfDocument;
use magpdf_content::map::{ObjKind, map_page};
use magpdf_content::pdf::pages::walk_pages;
use magpdf_ipc::messages::IMAGE_CROP_MIN_MM;
use pdfium_sys::{
    Bitmap, ClipBoxes, ClipPoint, DetachedObject, Matrix, ObjectKind, PageObject, Rect, Rgba,
};

use super::grouping::carry_marks;
use super::repaint::direct_gstates;
use super::{
    Atom, Change, ChangeLog, EditError, KEPT_PAGES, ObjectId, PageView, Result, Session,
    page_shape, same_shapes,
};
use crate::compare::{Thresholds, compare};
use crate::component::PT_PER_MM;
use crate::image_component::{self, ImageAsset, ImageInfo, ImageKind, SeamPart, rename_mark};
use crate::scan_page::{concat, transform_rect};

mod original;
pub use original::OriginalData;

/// 认剪切时各点允许的偏差（pt）：坐标写成十进制小数再读回有舍入。
const CLIP_TOLERANCE: f32 = 0.05;
/// 恢复整张图时，剪切放到图外面多远（pt）。
const RESTORE_MARGIN: f32 = 1.0;
/// 预览图长边最多多少像素。
const PREVIEW_MAX: f32 = 1200.0;
/// 核对画面时，剪切的边、图的边往外放过多宽（像素）：PDFium 画斜着、翻着的图时边外面会多画出两个多像素，
/// 套上剪切就没了。
const OUTER_EDGE_PIXELS: f32 = 3.0;
/// 往里放过多宽（像素），另加半个源像素：剪切变了，PDFium 取样的范围跟着变，靠着剪切的边半个源像素以内颜色
/// 会有出入。剪切对不对不靠这一步，另按重新解析的结果查（[`Session::written_as_meant`]）。
const INNER_EDGE_PIXELS: f32 = 3.0;
/// 斜着画的图，PDFium 按剪切后的范围重新取样，图里面到处都可能差一点（噪点多的图差得还不小）：这种图里面的像素
/// 按这么大的方块比平均色。
const BLOCK_PIXELS: u32 = 16;
/// 整张图（画面坐标）。
const FULL_VIEW: [f32; 4] = [0.0, 0.0, 1.0, 1.0];
const CROPPED_OTHER: &str = "这张图已经被别的形状剪切，不能再裁剪";

/// `obj.imageCrop` 要的东西（《接口协议》6.4 `ImageCropInfo`）。
#[derive(Debug, Clone)]
pub struct ImageCropView {
    /// 整张图正着的样子（BGRA，透明处透明）。
    pub bitmap: Bitmap,
    /// 整张图在页面上的宽、高（pt，沿图自己的边量）。
    pub size_pt: [f32; 2],
    /// 现在露出的部分 `[左, 上, 右, 下]`，占整张图宽高的比例，左上角原点。
    pub rect: [f32; 4],
}

/// 图自己的单位方格里的一个矩形：`u` 向右、`v` 向上（`v` = 1 是图的第一行）。
#[derive(Clone, Copy, Debug, PartialEq)]
struct UnitRect {
    u0: f32,
    v0: f32,
    u1: f32,
    v1: f32,
}

impl UnitRect {
    const FULL: Self = Self {
        u0: 0.0,
        v0: 0.0,
        u1: 1.0,
        v1: 1.0,
    };

    fn intersect(self, other: Self) -> Self {
        Self {
            u0: self.u0.max(other.u0),
            v0: self.v0.max(other.v0),
            u1: self.u1.min(other.u1),
            v1: self.v1.min(other.v1),
        }
    }

    fn is_empty(self) -> bool {
        !(self.u1 > self.u0 && self.v1 > self.v0)
    }

    /// 整张图都在里面（差 `tolerance` 以内也算）。
    fn covers_image(self, (du, dv): (f32, f32)) -> bool {
        self.u0 <= du && self.v0 <= dv && self.u1 >= 1.0 - du && self.v1 >= 1.0 - dv
    }

    /// 每边往外放 `(du, dv)`；负的往里收。
    fn grown(self, (du, dv): (f32, f32)) -> Self {
        Self {
            u0: self.u0 - du,
            v0: self.v0 - dv,
            u1: self.u1 + du,
            v1: self.v1 + dv,
        }
    }

    fn contains(self, u: f32, v: f32) -> bool {
        u >= self.u0 && u <= self.u1 && v >= self.v0 && v <= self.v1
    }

    /// 单位方格到这个矩形的变换。
    fn frame(self) -> Matrix {
        Matrix {
            a: self.u1 - self.u0,
            b: 0.0,
            c: 0.0,
            d: self.v1 - self.v0,
            e: self.u0,
            f: self.v0,
        }
    }

    fn rect(self) -> Rect {
        Rect {
            left: self.u0,
            bottom: self.v0,
            right: self.u1,
            top: self.v1,
        }
    }
}

/// 图像对象的剪切。
#[derive(Clone, Copy, Debug, PartialEq)]
enum Clip {
    /// 没有剪切（包得住整张图的矩形剪切解析时已经去掉）。
    None,
    /// 只有一条路径、换算到图自己的坐标里是正的矩形：认作裁剪。可以伸到图外面。
    Rect(UnitRect),
    /// 别的形状，或者不止一条。里面是看得见的范围，按各条路径的点估，图外面的部分去掉了。
    Other(UnitRect),
}

impl Clip {
    /// 看得见的部分（单位方格里）。
    fn visible(self) -> UnitRect {
        match self {
            Self::None => UnitRect::FULL,
            Self::Rect(rect) => rect.intersect(UnitRect::FULL),
            Self::Other(visible) => visible,
        }
    }

    /// 是不是裁过。
    fn cropped(self, tolerance: (f32, f32)) -> bool {
        matches!(self, Self::Rect(rect) if !rect.covers_image(tolerance))
    }
}

/// 图单位方格里，页面上 [`CLIP_TOLERANCE`] 有多大。
fn unit_tolerance(matrix: Matrix) -> (f32, f32) {
    (
        CLIP_TOLERANCE / matrix.a.hypot(matrix.b).max(f32::EPSILON),
        CLIP_TOLERANCE / matrix.c.hypot(matrix.d).max(f32::EPSILON),
    )
}

/// 认剪切路径（页面坐标）。`to_unit` 是页面到图单位方格。
fn classify(paths: &[Vec<ClipPoint>], to_unit: Matrix, tolerance: (f32, f32)) -> Clip {
    if paths.is_empty() {
        return Clip::None;
    }
    if let [path] = paths
        && let Some(rect) = unit_rectangle(path, to_unit, tolerance)
    {
        return Clip::Rect(rect);
    }
    let visible = paths.iter().fold(UnitRect::FULL, |visible, path| {
        let empty = UnitRect {
            u0: f32::MAX,
            v0: f32::MAX,
            u1: f32::MIN,
            v1: f32::MIN,
        };
        visible.intersect(path.iter().fold(empty, |bounds, point| {
            let (u, v) = to_unit.apply(point.x, point.y);
            UnitRect {
                u0: bounds.u0.min(u),
                v0: bounds.v0.min(v),
                u1: bounds.u1.max(u),
                v1: bounds.v1.max(v),
            }
        }))
    });
    Clip::Other(visible)
}

/// 路径换算到图单位方格里是不是一个和图的边平行的矩形。
fn unit_rectangle(path: &[ClipPoint], to_unit: Matrix, (du, dv): (f32, f32)) -> Option<UnitRect> {
    let (first, rest) = path.split_first()?;
    if !first.starts || rest.iter().any(|point| point.starts || point.curve) {
        return None;
    }
    let near = |a: (f32, f32), b: (f32, f32)| (a.0 - b.0).abs() <= du && (a.1 - b.1).abs() <= dv;
    let mut corners: Vec<(f32, f32)> = Vec::new();
    for point in path {
        let corner = to_unit.apply(point.x, point.y);
        if corners.last().is_none_or(|&last| !near(last, corner)) {
            corners.push(corner);
        }
    }
    // 画回起点的那一段
    if corners.len() > 1 && near(corners[0], corners[corners.len() - 1]) {
        corners.pop();
    }
    let corners: [(f32, f32); 4] = corners.try_into().ok()?;
    let rect = UnitRect {
        u0: corners.iter().map(|c| c.0).fold(f32::MAX, f32::min),
        v0: corners.iter().map(|c| c.1).fold(f32::MAX, f32::min),
        u1: corners.iter().map(|c| c.0).fold(f32::MIN, f32::max),
        v1: corners.iter().map(|c| c.1).fold(f32::MIN, f32::max),
    };
    if !(rect.u1 - rect.u0 > du && rect.v1 - rect.v0 > dv) {
        return None;
    }
    let on = |x: f32, low: f32, high: f32, d: f32| (x - low).abs() <= d || (x - high).abs() <= d;
    let rectangle = (0..4).all(|i| {
        let (p, q) = (corners[i], corners[(i + 1) % 4]);
        on(p.0, rect.u0, rect.u1, du)
            && on(p.1, rect.v0, rect.v1, dv)
            // 相邻两个角只有一个坐标变
            && ((p.0 - q.0).abs() > du) != ((p.1 - q.1).abs() > dv)
    });
    rectangle.then_some(rect)
}

fn read_clip(object: &PageObject<'_>, matrix: Matrix) -> Clip {
    let paths = object.clip_paths();
    match matrix.inverse() {
        Some(to_unit) => classify(&paths, to_unit, unit_tolerance(matrix)),
        None if paths.is_empty() => Clip::None,
        None => Clip::Other(UnitRect::FULL),
    }
}

/// 对象看得见的部分的包围盒：裁过的图是露出来那一块，剪切过的对象是和剪切外框的交集（整个都露不出来的还用
/// 整个对象的），别的就是对象的包围盒。导出选中的对象时按它取画面范围。
pub fn visible_bounds(object: &PageObject<'_>) -> Option<Rect> {
    let bounds = shown_bounds(object).0;
    super::set_clip::visible_part(object, bounds, &mut ClipBoxes::default()).0
}

/// 摘要和点选用的包围盒、是不是裁过：裁过的图是露出来那一块的外接矩形；整张都裁没的还用整张图的。
pub(super) fn shown_bounds(object: &PageObject<'_>) -> (Option<Rect>, bool) {
    if object.kind() != ObjectKind::Image {
        return (object.bounds(), false);
    }
    let Some(matrix) = object.matrix() else {
        return (object.bounds(), false);
    };
    let clip = read_clip(object, matrix);
    if !clip.cropped(unit_tolerance(matrix)) {
        return (object.bounds(), false);
    }
    let visible = clip.visible();
    if visible.is_empty() {
        return (object.bounds(), true);
    }
    (Some(transform_rect(matrix, visible.rect())), true)
}

/// “正着看”的画面坐标（左上角原点、`s` 向右、`t` 向下、0–1）和图单位方格的对应：8 种朝向之一。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct View {
    /// `s` 沿图的 `v` 轴（图转了 90° 或 270°）。
    swap: bool,
    /// `s` 增大时对应的图坐标减小。
    flip_s: bool,
    /// `t` 增大时对应的图坐标减小。
    flip_t: bool,
}

impl View {
    const fn new(swap: bool, flip_s: bool, flip_t: bool) -> Self {
        Self {
            swap,
            flip_s,
            flip_t,
        }
    }

    /// 一样正时取排在前面的；第一个是正放的图（`u = s`、`v = 1 − t`）。
    const ALL: [Self; 8] = [
        Self::new(false, false, true),
        Self::new(false, true, true),
        Self::new(false, false, false),
        Self::new(false, true, false),
        Self::new(true, false, false),
        Self::new(true, true, false),
        Self::new(true, false, true),
        Self::new(true, true, true),
    ];

    /// 画面坐标 `(s, t)` 到图单位坐标 `(u, v)`。
    fn to_unit(self) -> Matrix {
        let axis = |flip: bool| if flip { (-1.0, 1.0) } else { (1.0, 0.0) };
        let (s, s0) = axis(self.flip_s);
        let (t, t0) = axis(self.flip_t);
        if self.swap {
            Matrix {
                a: 0.0,
                b: s,
                c: t,
                d: 0.0,
                e: t0,
                f: s0,
            }
        } else {
            Matrix {
                a: s,
                b: 0.0,
                c: 0.0,
                d: t,
                e: s0,
                f: t0,
            }
        }
    }

    /// 图单位坐标到画面坐标。
    fn to_view(self) -> Matrix {
        // 8 种朝向的行列式都是 ±1，一定有逆
        self.to_unit().inverse().unwrap_or(Matrix::IDENTITY)
    }

    /// 图（`object` 是它的矩阵）按这页的显示方向（`display`）看起来最接近正的朝向。
    fn upright(object: Matrix, display: Matrix) -> Self {
        let unit_to_screen = concat(display, object);
        let direction = |(x, y): (f32, f32)| {
            let (dx, dy) = (
                unit_to_screen.a * x + unit_to_screen.c * y,
                unit_to_screen.b * x + unit_to_screen.d * y,
            );
            let length = dx.hypot(dy);
            (dx / length, dy / length)
        };
        // s 要朝右、t 要朝下（显示坐标 y 向下），两个方向和正方向的夹角余弦加起来最大
        let score = |view: Self| {
            let m = view.to_unit();
            direction((m.a, m.b)).0 + direction((m.c, m.d)).1
        };
        let mut best = (Self::ALL[0], score(Self::ALL[0]));
        for view in &Self::ALL[1..] {
            let value = score(*view);
            if value > best.1 + 1e-4 {
                best = (*view, value);
            }
        }
        best.0
    }

    /// 画面里的 `[左, 上, 右, 下]` 在图单位方格里是哪一块。
    fn unit_rect(self, [left, top, right, bottom]: [f32; 4]) -> UnitRect {
        let to_unit = self.to_unit();
        let (p, q) = (to_unit.apply(left, top), to_unit.apply(right, bottom));
        UnitRect {
            u0: p.0.min(q.0),
            v0: p.1.min(q.1),
            u1: p.0.max(q.0),
            v1: p.1.max(q.1),
        }
    }

    /// 图单位方格里的一块在画面里的 `[左, 上, 右, 下]`。
    fn view_rect(self, rect: UnitRect) -> [f32; 4] {
        let to_view = self.to_view();
        let (p, q) = (
            to_view.apply(rect.u0, rect.v0),
            to_view.apply(rect.u1, rect.v1),
        );
        [p.0.min(q.0), p.1.min(q.1), p.0.max(q.0), p.1.max(q.1)]
    }

    /// 整张图在页面上的宽、高（pt，沿图自己的边量）。
    fn size(self, object: Matrix) -> [f32; 2] {
        let m = concat(object, self.to_unit());
        [m.a.hypot(m.b), m.c.hypot(m.d)]
    }
}

/// 两个画面矩形是不是一回事（页面上差不到 0.01 pt）。
fn same_rect(a: [f32; 4], b: [f32; 4], size: [f32; 2]) -> bool {
    (0..4).all(|i| (a[i] - b[i]).abs() * size[i % 2] <= 0.01)
}

/// 贴边的比例取整：界面上不显示 `0.99999994` 这样的数。
fn snap(value: f32) -> f32 {
    if value < 1e-4 {
        0.0
    } else if value > 1.0 - 1e-4 {
        1.0
    } else {
        value
    }
}

/// 预览图的像素尺寸：长宽比按图在页面上的样子，长边最多 [`PREVIEW_MAX`]，不比图自己的像素密。
/// `pixels` 是图 `u`、`v` 方向的像素数。
fn preview_size(size: [f32; 2], pixels: (u32, u32), swap: bool) -> (u32, u32) {
    let (along_s, along_t) = if swap { (pixels.1, pixels.0) } else { pixels };
    let native = (along_s as f32 / size[0]).max(along_t as f32 / size[1]);
    let scale = native.min(PREVIEW_MAX / size[0].max(size[1]));
    let side = |length: f32| (length * scale).round().clamp(1.0, PREVIEW_MAX) as u32;
    (side(size[0]), side(size[1]))
}

/// 新图在画面坐标里摆在 `visible`（原来看得见的框）里：比例不变、放得下为止、居中。`size` 是整张旧图在页面上
/// 的宽高（pt），`aspect` 是新图转正以后的宽高比。返回画面矩形。
fn fit_inside(visible: [f32; 4], size: [f32; 2], aspect: (f32, f32)) -> [f32; 4] {
    let [left, top, right, bottom] = visible;
    let (box_width, box_height) = ((right - left) * size[0], (bottom - top) * size[1]);
    let scale = (box_width / aspect.0).min(box_height / aspect.1);
    let (width, height) = (aspect.0 * scale / size[0], aspect.1 * scale / size[1]);
    let (x, y) = ((left + right) / 2.0, (top + bottom) / 2.0);
    [
        x - width / 2.0,
        y - height / 2.0,
        x + width / 2.0,
        y + height / 2.0,
    ]
}

/// 把剪切路径从图单位方格里的 `from` 变换到 `to`（两个都是“单位方格到那块平行四边形”的框架）。
fn retarget_clip(object: &PageObject<'_>, matrix: Matrix, from: Matrix, to: Matrix) -> Option<()> {
    // 先到单位坐标，在单位坐标里挪，再回页面
    let within = concat(to, from.inverse()?);
    let page = concat(matrix, concat(within, matrix.inverse()?));
    object.transform_clip_path(page);
    Some(())
}

/// 改前改后哪些像素必须一样：图单位方格里 `before`、`after` 是改前改后露出的部分。
struct Allowed {
    /// 图单位方格到页面。
    matrix: Matrix,
    /// 页面到显示坐标（pt，y 向下）。
    display: Matrix,
    /// 页面显示出来的宽、高（pt）。
    page: (f32, f32),
    /// 原图在 `u`、`v` 方向的像素数。
    pixels: (u32, u32),
    before: UnitRect,
    /// `None`：原来露出的部分里怎么变都行（替换）。
    after: Option<UnitRect>,
}

impl Allowed {
    /// 裁剪：改前改后都露出、或者都不露出的像素要一样；替换：原来露出部分以外的要一样。露出部分的边往里放过
    /// `inner`、往外放过 `outer`（图单位坐标里的长度）。
    fn must_match(&self, u: f32, v: f32, inner: (f32, f32), outer: (f32, f32)) -> bool {
        let within = |rect: UnitRect| rect.grown((-inner.0, -inner.1)).contains(u, v);
        let beyond = |rect: UnitRect| !rect.grown(outer).contains(u, v);
        match self.after {
            Some(after) => {
                (within(self.before) && within(after)) || (beyond(self.before) && beyond(after))
            }
            None => beyond(self.before),
        }
    }

    /// 两张整页渲染（同一套参数）在必须一样的地方是不是一样，阈值同页面保真校验。
    fn matches(&self, before: &Bitmap, after: &Bitmap) -> bool {
        let (width, height) = (before.width(), before.height());
        if (width, height) != (after.width(), after.height()) || width == 0 || height == 0 {
            return false;
        }
        // 一个像素多少 pt
        let (sx, sy) = (self.page.0 / width as f32, self.page.1 / height as f32);
        let unit_to_screen = concat(self.display, self.matrix);
        let Some(screen_to_unit) = unit_to_screen.inverse() else {
            return false;
        };
        // 单位方格的两条边在位图上的向量
        let (ux, uy) = (unit_to_screen.a / sx, unit_to_screen.b / sy);
        let (vx, vy) = (unit_to_screen.c / sx, unit_to_screen.d / sy);
        let area = (ux * vy - uy * vx).abs();
        // 离一条边一个像素，在单位坐标里是多少
        let pixel = (vx.hypot(vy) / area, ux.hypot(uy) / area);
        let outer = (OUTER_EDGE_PIXELS * pixel.0, OUTER_EDGE_PIXELS * pixel.1);
        let inner = (
            INNER_EDGE_PIXELS * pixel.0 + 0.5 / self.pixels.0.max(1) as f32,
            INNER_EDGE_PIXELS * pixel.1 + 0.5 / self.pixels.1.max(1) as f32,
        );
        let slanted = !((uy.abs() < 0.5 && vx.abs() < 0.5) || (ux.abs() < 0.5 && vy.abs() < 0.5));
        let mut expected = after.clone();
        // 斜图里面要一样的像素：每一块里改后减改前的和、像素个数
        let mut blocks: HashMap<(u32, u32), ([i64; 3], u32)> = HashMap::new();
        for y in 0..height {
            for x in 0..width {
                let (u, v) = screen_to_unit.apply((x as f32 + 0.5) * sx, (y as f32 + 0.5) * sy);
                if !self.must_match(u, v, inner, outer) {
                    expected.put_pixel(x, y, before.pixel(x, y));
                } else if slanted && UnitRect::FULL.contains(u, v) {
                    let (old, new) = (before.pixel(x, y), after.pixel(x, y));
                    let block = blocks
                        .entry((x / BLOCK_PIXELS, y / BLOCK_PIXELS))
                        .or_default();
                    for (sum, (old, new)) in block.0.iter_mut().zip(old.iter().zip(new)) {
                        *sum += i64::from(new) - i64::from(*old);
                    }
                    block.1 += 1;
                    expected.put_pixel(x, y, old);
                }
            }
        }
        let thresholds = Thresholds::default();
        let tolerance = i64::from(thresholds.channel_tolerance);
        compare(before, &expected, &thresholds).passes(&thresholds)
            && blocks
                .values()
                // 只沾到一小角的块，平均色说明不了什么
                .filter(|(_, count)| *count >= BLOCK_PIXELS * BLOCK_PIXELS / 4)
                .all(|(sums, count)| {
                    sums.iter()
                        .all(|sum| sum.abs() <= tolerance * i64::from(*count))
                })
    }
}

/// 两种操作，报错的说法不一样。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Purpose {
    Crop,
    Replace,
}

impl Purpose {
    fn verb(self) -> &'static str {
        match self {
            Self::Crop => "裁剪",
            Self::Replace => "替换",
        }
    }

    /// 改完核对不过，或者没法放心改。
    fn lossy(self) -> EditError {
        let verb = self.verb();
        argument(format!("{verb}后外观会变，不能{verb}这张图"))
    }
}

fn argument(message: impl Into<String>) -> EditError {
    EditError::Argument(message.into())
}

/// 图在页面内容流里写在哪里。
struct Written {
    /// 第几条 `/Contents` 流（从 0 数）。
    stream: usize,
    /// 内联图像（`BI … EI`）。
    inline: bool,
    /// 页面资源的 `/ExtGState` 里有直接写在里面的字典。带着它的对象放到别的页上生成内容，PDFium 会给它另分
    /// 对象号，原页面以后从资源里摘掉又放回它时会崩（`CPDF_Dictionary::SetFor` 的 CHECK）。
    direct_gstates: bool,
}

/// 要动的那张图（主解析里读出来的）。
struct Target {
    page: usize,
    z: usize,
    matrix: Matrix,
    view: View,
    clip: Clip,
    /// 带透明度、混合模式或软蒙版。
    transparent: bool,
    /// 图在 `u`、`v` 方向的像素数。
    pixels: (u32, u32),
    kind: ImageKind,
    display: Matrix,
    /// 页面显示出来的宽、高（pt）。
    page_size: (f32, f32),
}

impl Target {
    fn allowed(&self, before: UnitRect, after: Option<UnitRect>) -> Allowed {
        Allowed {
            matrix: self.matrix,
            display: self.display,
            page: self.page_size,
            pixels: self.pixels,
            before,
            after,
        }
    }
}

impl Session<'_> {
    /// 裁剪对话框要的：整张图正着的样子、在页面上多大、现在露出哪一块（`obj.imageCrop`）。只读：预览画在第二份
    /// 解析的副本上，不生成内容流，文档一个字节都不变。
    pub fn image_crop(&mut self, id: ObjectId) -> Result<ImageCropView> {
        let target = self.image_target(id, Purpose::Crop)?;
        self.croppable(id, &target)?;
        let size = target.view.size(target.matrix);
        let rect = target.view.view_rect(target.clip.visible()).map(snap);

        let (width, height) = preview_size(size, target.pixels, target.view.swap);
        // 画面 (s, t) 到位图：矩阵里 y 向上
        let to_bitmap = Matrix {
            a: width as f32,
            b: 0.0,
            c: 0.0,
            d: -(height as f32),
            e: 0.0,
            f: height as f32,
        };
        let matrix = concat(to_bitmap, target.view.to_view());
        let bitmap = self.preview(&target, (width, height), matrix)?;
        Ok(ImageCropView {
            bitmap,
            size_pt: size,
            rect,
        })
    }

    /// 预览图：整张图按 `matrix`（图单位方块到位图，y 向上）画在 `size` 大的位图上，不带剪切和不透明度。优先画在
    /// 单独拼的一页上（页面资源里按名字写的颜色空间认得到），拼不出来时在原对象的第二份解析上画。
    fn preview(&self, target: &Target, size: (u32, u32), matrix: Matrix) -> Result<Bitmap> {
        if let Ok(Some((pdf, info, map))) = self.parse_page(target.page) {
            let fill = self
                .doc
                .keep_page(target.page)?
                .object(target.z)
                .and_then(|object| object.fill_color());
            if let Some(bytes) =
                original::page_of_its_own(pdf, &info, &map, target.z, size, matrix, fill)
                && let Ok(Some(bitmap)) = self.render_alone(bytes, size, target.pixels)
            {
                return Ok(bitmap);
            }
        }
        self.preview_in_place(target, matrix)
    }

    /// 在第二份解析的原对象上画预览。`GetRenderedBitmap` 不带页面资源，按名字写的颜色空间画成全透明。
    fn preview_in_place(&self, target: &Target, matrix: Matrix) -> Result<Bitmap> {
        let fresh = self.doc.load_page(target.page)?;
        let object = fresh
            .object(target.z)
            .filter(|object| object.kind() == ObjectKind::Image)
            .ok_or_else(|| Purpose::Crop.lossy())?;
        // 画预览时剪切按解析时的矩阵对到位图上：放大到包住整张图，画出整张
        if let Clip::Rect(from) = target.clip {
            let everything = UnitRect::FULL.grown((10.0, 10.0));
            retarget_clip(&object, target.matrix, from.frame(), everything.frame())
                .ok_or_else(|| Purpose::Crop.lossy())?;
        }
        // 不透明度是页面上叠放的事，预览图要看清楚图本身。单色蒙版图按填充色画，颜色照旧；没设过颜色的图读不到
        // 填充色，是默认的黑色
        let fill = object.fill_color().unwrap_or(Rgba {
            r: 0,
            g: 0,
            b: 0,
            a: 255,
        });
        object.set_fill_color(Rgba { a: 255, ..fill })?;
        object.set_matrix(matrix)?;
        Ok(object.rendered_image(&fresh)?)
    }

    /// 裁剪（`edit.cropImage`）：`rect` 是画面坐标里要露出的那一块，`None` 恢复整张图。和现在露出的一样时什么也
    /// 不做，版本号不变。
    pub fn crop_image(&mut self, id: ObjectId, rect: Option<[f32; 4]>) -> Result<Change> {
        if rect.is_some_and(|rect| rect.iter().any(|v| !v.is_finite())) {
            return Err(argument("rect 要是 [左, 上, 右, 下] 四个 0 到 1 的数"));
        }
        self.ensure_not_locked(&[id])?;
        let target = self.image_target(id, Purpose::Crop)?;
        self.croppable(id, &target)?;
        let size = target.view.size(target.matrix);
        let current = target.view.view_rect(target.clip.visible());
        let wanted = rect.map_or(FULL_VIEW, |rect| rect.map(|v| v.clamp(0.0, 1.0)));
        if same_rect(current, wanted, size) {
            return Ok(self.unchanged());
        }
        let to = if same_rect(wanted, FULL_VIEW, size) {
            // 放到图外面一点：重新解析时这样的矩形剪切会被去掉
            UnitRect::FULL.grown((
                RESTORE_MARGIN / target.matrix.a.hypot(target.matrix.b),
                RESTORE_MARGIN / target.matrix.c.hypot(target.matrix.d),
            ))
        } else {
            let [left, top, right, bottom] = wanted;
            let min = (IMAGE_CROP_MIN_MM - 0.01) * PT_PER_MM;
            if (right - left) * size[0] < min || (bottom - top) * size[1] < min {
                return Err(argument("露出的部分太小：裁剪后宽和高都要至少 1 毫米"));
            }
            target.view.unit_rect(wanted)
        };

        // 看第二份解析里的剪切：包得住整张图的剪切（刚恢复过的）解析时会去掉，和内存里的不一样
        let object = self.second_parse(&target, Purpose::Crop)?;
        let object = match read_clip(&object.as_object(), target.matrix) {
            Clip::Rect(from) => {
                // 只改剪切路径，不经临时页
                retarget_clip(&object.as_object(), target.matrix, from.frame(), to.frame())
                    .ok_or_else(|| Purpose::Crop.lossy())?;
                object
            }
            Clip::None => {
                drop(object);
                self.add_clip(&target, to)?
            }
            Clip::Other(_) => return Err(Purpose::Crop.lossy()),
        };
        let allowed = target.allowed(target.clip.visible(), Some(to.intersect(UnitRect::FULL)));
        let label = if rect.is_none() {
            "恢复整张图"
        } else {
            "裁剪图片"
        };
        self.swap_checked(id, &target, object, allowed, Purpose::Crop, label)
    }

    /// 替换（`edit.replaceImage`）：新图放在原来看得见的框里（比例不变、放得下为止、居中），层级、不透明度、
    /// 混合模式、别的剪切、转的角度都不变。
    pub fn replace_image(&mut self, id: ObjectId, mut image: ImageAsset) -> Result<Change> {
        self.ensure_not_locked(&[id])?;
        let target = self.image_target(id, Purpose::Replace)?;
        // 被文字剪着时，换过的图带不过这层剪切，画面上看不出来、也核对不到
        if self.clip_stays(&[id])?.contains(&id) {
            return Err(Purpose::Replace.lossy());
        }
        let visible = target.clip.visible();
        if visible.is_empty() {
            return Err(argument("这张图整个被剪掉了，看不见，不能替换"));
        }
        let size = target.view.size(target.matrix);
        let fit = fit_inside(
            target.view.view_rect(visible),
            size,
            image.upright_size(target.kind),
        );
        let place = Matrix {
            a: fit[2] - fit[0],
            b: 0.0,
            c: 0.0,
            d: fit[3] - fit[1],
            e: fit[0],
            f: fit[1],
        };
        // 新图的单位坐标 → 转正的画面 → 放进框里 → 旧图单位坐标 → 页面
        let matrix = concat(
            target.matrix,
            concat(
                target.view.to_unit(),
                concat(place, image.orientation_matrix()),
            ),
        );
        let object = if !target.transparent && !matches!(target.clip, Clip::Other(_)) {
            self.fresh_image(&target, &mut image, matrix)?
        } else {
            self.copied_image(&target, &mut image, matrix, fit)?
        };
        rename_mark(&self.doc, &object.as_object(), image.name())?;
        let before = match target.clip {
            Clip::Other(_) => UnitRect::FULL,
            _ => visible,
        };
        let allowed = target.allowed(before, None);
        self.swap_checked(id, &target, object, allowed, Purpose::Replace, "替换图片")
    }

    /// 找到 `id` 指的图，查过能不能改：锁定的、不是图片的、骑缝章分片、只能叠加内容的页上原有的都不行。
    fn image_target(&mut self, id: ObjectId, purpose: Purpose) -> Result<Target> {
        self.doc.release_pages(KEPT_PAGES);
        self.ensure_unlocked(id)?;
        let (page, z) = self.locate(id)?;
        let target = {
            let page_obj = self.doc.keep_page(page)?;
            let display = PageView::of(page, &page_obj).display;
            let object = page_obj.object(z).ok_or(EditError::NoObject(id))?;
            if object.kind() != ObjectKind::Image {
                return Err(argument("请选择一张图片"));
            }
            if SeamPart::read(&object).is_some() {
                return Err(argument(format!("骑缝章的分片不能单独{}", purpose.verb())));
            }
            let matrix = object.matrix().ok_or(pdfium_sys::Error::PageObject)?;
            // 画不出东西的矩阵、没有可见区域的页面：没法放心改
            let (Some(_), Some(display)) = (matrix.inverse(), display) else {
                return Err(purpose.lossy());
            };
            Target {
                page,
                z,
                matrix,
                view: View::upright(matrix, display),
                clip: read_clip(&object, matrix),
                transparent: object.has_transparency(),
                pixels: object.image_pixel_size().ok_or_else(|| purpose.lossy())?,
                kind: ImageInfo::read(&object)
                    .map(|info| info.kind)
                    .unwrap_or_default(),
                display,
                page_size: (page_obj.width(), page_obj.height()),
            }
        };
        if !self.created.contains(&id)
            && let Some(reason) = self.check_fidelity(page)?
        {
            return Err(EditError::PageNotEditable { page, reason });
        }
        Ok(target)
    }

    /// 别的形状的剪切、被文字剪着的（改了剪切路径，PDFium 写内容流时会把整个剪切丢掉）不能裁剪。
    fn croppable(&mut self, id: ObjectId, target: &Target) -> Result<()> {
        if matches!(target.clip, Clip::Other(_)) || self.clip_stays(&[id])?.contains(&id) {
            return Err(argument(CROPPED_OTHER));
        }
        Ok(())
    }

    /// 第二份解析里的同一个对象：先确认两份解析对得上（个数、种类、包围盒），摘下来交给调用方。
    fn second_parse(&self, target: &Target, purpose: Purpose) -> Result<DetachedObject> {
        let live = page_shape(&self.doc.keep_page(target.page)?);
        let fresh = self.doc.load_page(target.page)?;
        if !same_shapes(&page_shape(&fresh), &live) {
            return Err(purpose.lossy());
        }
        Ok(fresh.detach_at(target.z)?)
    }

    /// 经过临时页的对象，按页面资源名字写的标记内容会丢：从页面上现有的对象接回来（接的是同一项，和旁边照旧写成
    /// 一段）。
    fn restore_marks(&self, target: &Target, object: &DetachedObject) -> Result<()> {
        let page = self.doc.keep_page(target.page)?;
        let original = page.object(target.z).ok_or(pdfium_sys::Error::PageObject)?;
        object.as_object().copy_marks_from(&original)?;
        Ok(())
    }

    /// 复制出来的同一个对象（图像流、图形状态另是一份，见 [`pdfium_sys::Document::clone_object`]）：同样先确认
    /// 两份解析对得上。
    fn cloned(&self, target: &Target, purpose: Purpose) -> Result<DetachedObject> {
        drop(self.second_parse(target, purpose)?);
        let copy = self
            .doc
            .clone_object(target.page, target.z)
            .map_err(|_| purpose.lossy())?;
        if copy.as_object().kind() != ObjectKind::Image {
            return Err(purpose.lossy());
        }
        Ok(copy)
    }

    /// 这个对象写在页面内容流的哪里（导出这一页读字节）。
    fn written_at(&self, target: &Target, purpose: Purpose) -> Result<Written> {
        let count = self.doc.keep_page(target.page)?.object_count();
        let bytes = self.export_page(target.page)?;
        let pdf = PdfDocument::load(bytes).map_err(|_| purpose.lossy())?;
        let info = walk_pages(&pdf)
            .into_iter()
            .next()
            .flatten()
            .ok_or_else(|| purpose.lossy())?;
        let map = map_page(&pdf, &info);
        if map.blocked.is_none() && map.objects.len() != count {
            return Err(purpose.lossy());
        }
        let object = map
            .objects
            .get(target.z)
            .filter(|object| object.kind == ObjKind::Image)
            .ok_or_else(|| purpose.lossy())?;
        let stream = object
            .op
            .end
            .checked_sub(1)
            .and_then(|at| map.content.segment_of(at))
            .ok_or_else(|| purpose.lossy())?;
        let inline = map
            .content
            .data
            .get(object.op.start..)
            .is_some_and(|rest| rest.starts_with(b"BI"));
        Ok(Written {
            stream,
            inline,
            direct_gstates: direct_gstates(&pdf, &info),
        })
    }

    /// 给没有剪切的图套上一个露出 `to` 的剪切：先套一个比对象小的矩形（包得住对象的会在解析时去掉），放回
    /// 原来的内容流，再把剪切变换到目标。
    fn add_clip(&self, target: &Target, to: UnitRect) -> Result<DetachedObject> {
        let lossy = || Purpose::Crop.lossy();
        let written = self.written_at(target, Purpose::Crop)?;
        let object = if written.direct_gstates {
            self.cloned(target, Purpose::Crop)?
        } else {
            self.second_parse(target, Purpose::Crop)?
        };
        let bounds = object.as_object().bounds().ok_or_else(lossy)?;
        let (w, h) = (bounds.width() / 4.0, bounds.height() / 4.0);
        let small = Rect {
            left: bounds.left + w,
            bottom: bounds.bottom + h,
            right: bounds.right - w,
            top: bounds.top - h,
        };
        let placed = self
            .doc
            .place_in_stream(object, written.stream, Some(small))
            .map_err(|_| lossy())?;
        let live = placed.as_object();
        if live.clip_path_count() != 1 {
            return Err(lossy());
        }
        let set = live.clip_path_bounds().ok_or_else(lossy)?;
        let from = Matrix {
            a: set.width(),
            b: 0.0,
            c: 0.0,
            d: set.height(),
            e: set.left,
            f: set.bottom,
        };
        let goal = concat(target.matrix, to.frame());
        live.transform_clip_path(concat(goal, from.inverse().ok_or_else(lossy)?));
        self.restore_marks(target, &placed)?;
        Ok(placed)
    }

    /// 原图只有矩阵和标记内容要带过来时：新建图像对象。插进页面时它跟着邻居的内容流走；原来的矩形裁剪不带过来
    /// （新图就放在露出的框里）。
    fn fresh_image(
        &self,
        target: &Target,
        image: &mut ImageAsset,
        matrix: Matrix,
    ) -> Result<DetachedObject> {
        let object = image.new_object(&self.doc.keep_page(target.page)?)?;
        object.as_object().set_matrix(matrix)?;
        self.restore_marks(target, &object)?;
        Ok(object)
    }

    /// 原图带别的形状的剪切、透明度或混合模式时：复制一份带着这些状态的对象（图像流另是一份），换上新图，放回
    /// 原来的内容流。矩形裁剪放大到包住新图。内联图像复制出来还是内联的，换不了，拒绝。
    fn copied_image(
        &self,
        target: &Target,
        image: &mut ImageAsset,
        matrix: Matrix,
        fit: [f32; 4],
    ) -> Result<DetachedObject> {
        let lossy = || Purpose::Replace.lossy();
        let written = self.written_at(target, Purpose::Replace)?;
        if written.inline {
            return Err(lossy());
        }
        let copy = self.cloned(target, Purpose::Replace)?;
        if let Clip::Rect(from) = target.clip {
            let to = target.view.unit_rect(fit).grown((
                RESTORE_MARGIN / target.matrix.a.hypot(target.matrix.b),
                RESTORE_MARGIN / target.matrix.c.hypot(target.matrix.d),
            ));
            retarget_clip(&copy.as_object(), target.matrix, from.frame(), to.frame())
                .ok_or_else(lossy)?;
        }
        image.load_into(&copy.as_object())?;
        copy.as_object().set_matrix(matrix)?;
        let placed = self
            .doc
            .place_in_stream(copy, written.stream, None)
            .map_err(|_| lossy())?;
        self.restore_marks(target, &placed)?;
        Ok(placed)
    }

    /// 把 `id` 换成 `replacement`，核对过了记成一步撤销；核对不过换回去，报“外观会变”。
    fn swap_checked(
        &mut self,
        id: ObjectId,
        target: &Target,
        replacement: DetachedObject,
        allowed: Allowed,
        purpose: Purpose,
        label: &str,
    ) -> Result<Change> {
        let page = target.page;
        let live = self.render_live(page).map_err(|_| purpose.lossy())?;
        let saved = self.render_exported(page).map_err(|_| purpose.lossy())?;
        {
            // 编组、名字和锁定这些标记带过去；换图时 `/MagImage` 是新写的那一层
            let page_obj = self.doc.keep_page(page)?;
            let original = page_obj
                .object(target.z)
                .ok_or(pdfium_sys::Error::PageObject)?;
            let renewed: &[&str] = match purpose {
                Purpose::Replace => &[image_component::MARK],
                Purpose::Crop => &[],
            };
            carry_marks(&original, &replacement.as_object(), renewed)?;
        }
        let meant = Meant::of(&replacement.as_object()).ok_or_else(|| purpose.lossy())?;
        let mut atom = Atom::Replace {
            id,
            spare: Some(replacement),
        };
        let mut log = ChangeLog::default();
        self.apply(&mut atom, true, &mut log)?;
        if !(self.written_as_meant(target, &meant, allowed.after)
            && self.looks_as_expected(page, &live, &saved, &allowed))
        {
            self.apply(&mut atom, false, &mut ChangeLog::default())?;
            return Err(purpose.lossy());
        }
        self.record(label.to_owned(), vec![atom]);
        Ok(log.finish(self.version))
    }

    /// 改完按新内容流重新解析，对象要真的改成了要的样子：剪切丢了、写岔了的话，光比画面看不出来（裁掉的部分本来就许
    /// 不一样）。裁剪时露出的部分要是 `after`；替换时矩阵、像素数要是换上去的那个对象的。
    fn written_as_meant(&self, target: &Target, meant: &Meant, after: Option<UnitRect>) -> bool {
        let Ok(page) = self.doc.load_page(target.page) else {
            return false;
        };
        let Some((object, matrix)) = page
            .object(target.z)
            .and_then(|object| object.matrix().map(|matrix| (object, matrix)))
        else {
            return false;
        };
        match after {
            Some(after) => {
                let visible = read_clip(&object, matrix).visible();
                let (du, dv) = unit_tolerance(matrix);
                (visible.u0 - after.u0).abs() <= 2.0 * du
                    && (visible.u1 - after.u1).abs() <= 2.0 * du
                    && (visible.v0 - after.v0).abs() <= 2.0 * dv
                    && (visible.v1 - after.v1).abs() <= 2.0 * dv
            }
            None => Meant::of(&object).is_some_and(|got| got.matches(meant)),
        }
    }

    /// 内容流里对象的先后和页面上的一样，画面只在许变的地方变了（`live`、`saved` 是改之前内存里和导出再读回来
    /// 的渲染）。
    fn looks_as_expected(
        &mut self,
        page: usize,
        live: &Bitmap,
        saved: &Bitmap,
        allowed: &Allowed,
    ) -> bool {
        #[cfg(test)]
        if tests::FAIL_CHECK.get() {
            return false;
        }
        if !self.order_written(page).unwrap_or(false) {
            return false;
        }
        if !self
            .render_exported(page)
            .is_ok_and(|after| allowed.matches(saved, &after))
        {
            return false;
        }
        if self
            .render_live(page)
            .is_ok_and(|after| allowed.matches(live, &after))
        {
            return true;
        }
        // 内存里的对象带着解析时的状态（内联图像只记着颜色空间的名字之类），按新内容流重新解析一份再比
        self.doc.release_pages(0);
        self.render_live(page)
            .is_ok_and(|after| allowed.matches(live, &after))
    }
}

/// 换上去的对象的矩阵和像素数。
struct Meant {
    matrix: Matrix,
    pixels: (u32, u32),
}

impl Meant {
    fn of(object: &PageObject<'_>) -> Option<Self> {
        Some(Self {
            matrix: object.matrix()?,
            pixels: object.image_pixel_size()?,
        })
    }

    /// 写进内容流再读回来，数字有舍入。
    fn matches(&self, other: &Self) -> bool {
        let (a, b) = (self.matrix, other.matrix);
        self.pixels == other.pixels
            && [
                a.a - b.a,
                a.b - b.b,
                a.c - b.c,
                a.d - b.d,
                a.e - b.e,
                a.f - b.f,
            ]
            .iter()
            .all(|d| d.abs() <= CLIP_TOLERANCE)
    }
}

#[cfg(test)]
mod tests;
