//! 形状工具和路径外观（《接口协议》6.4 `obj.get` 的 `style`，6.5 `edit.insertShape`、`edit.setStyle`）。
//!
//! 画出来的是普通路径，不是组件：点按页面显示出来的样子算好，换到 PDF 用户空间直接写（对象矩阵是单位阵，
//! 存的线宽就是看到的线宽），加一个 `/MagShape` 标记（写法同 `/MagImage`），存盘重开还认得是画的。
//!
//! 缩放画的图形时不乘矩阵（线会跟着变粗、虚线变稀、圆点压扁）：按变换后的点重新生成一条路径换上去
//! （[`Atom::Reshape`]），颜色、线宽、线型、不透明度照搬。纯平移、旋转，带剪切的，带了照搬不了的状态
//! （CMYK、专色、混合模式、叠印……）的，和文件里原有的路径一样乘矩阵。
//!
//! 改样式（含路径的填充色）：从同一页的第二份解析里取同一个对象，在它上面改，走 [`Atom::Replace`]：原对象
//! 整个留在撤销记录里，撤销逐位还原（CMYK、专色、图案、剪切、图形状态字典都不动）。
//!
//! 线宽对外一律是页面上看到的粗细：路径自己带缩放过的矩阵时按 [`width_scale`] 折算。

use std::collections::{BTreeMap, HashMap};

use magpdf_content::PdfDocument;
use magpdf_content::map::{MappedObject, PageMap, map_page};
use magpdf_content::pdf::pages::walk_pages;
use magpdf_ipc::messages::{LINE_WIDTH_MAX_PT, LINE_WIDTH_MIN_PT, LineDash, ShapeKind};
use pdfium_sys::{
    DetachedObject, FillMode, LineCap, Matrix, ObjectKind, Page, PageGeometry, PageObject,
    PathSegment, Rect, Rgba, SegmentKind,
};

use super::{
    Atom, Change, EditError, KEPT_PAGES, ObjectId, Result, Session, page_shape, same_shapes,
};
use crate::component::ComponentSpec;
use crate::scan_page::concat;

/// 画出来的图形的标记内容名，参数 `shape` 是形状名（`rect`、`roundRect`、`ellipse`、`line`）。
pub const SHAPE_MARK: &str = "MagShape";
/// 四段三次贝塞尔拼整圆时，控制点离端点多远（半径的倍数）。
const KAPPA: f32 = 0.552_284_8;
/// 坐标超出页面这么多以内（浮点舍入）按贴着页边算，pt。
const PAGE_SLACK: f32 = 0.5;
/// 边长、线长比这还短的画不出东西，pt。
const MIN_SIDE: f32 = 1e-3;
/// 虚线每一段和应有的长度差在线宽的这么多倍以内算认得。
const DASH_TOLERANCE: f32 = 0.02;

const NOT_PATH: &str = "只能改路径的样式";
const UNCHANGEABLE: &str = "这一页重新解析后对不上，改样式可能走样，不能改";
const NOT_RGB: &str = "这个对象用的是 CMYK、专色或图案颜色，改不透明度会把颜色换成 RGB，所以不能改";

/// 要画的形状（`edit.insertShape`）。`from`、`to` 是页面显示坐标（左上角原点、y 向下，pt）。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ShapeSpec {
    pub kind: ShapeKind,
    /// 直线是一头，别的是外框的一个角
    pub from: (f32, f32),
    /// 直线是另一头，别的是外框的对角
    pub to: (f32, f32),
    /// 圆角半径（pt），只有圆角矩形用；超过短边一半按一半算
    pub radius: f32,
    pub fill: Option<[u8; 3]>,
    pub stroke: Option<[u8; 3]>,
    /// 线宽（pt）
    pub line_width: f32,
    pub dash: LineDash,
    /// 0–1，填充和描边一起
    pub opacity: f32,
}

/// `edit.setStyle` 里只对路径的几样改动。填充色另走 [`Session::set_fill_rgb`]，不透明度走
/// [`Session::set_opacity`]。
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum PathStyle {
    /// 描边色；原来不描边的开始描边
    Stroke([u8; 3]),
    NoFill,
    NoStroke,
    /// 页面上看到的线宽（pt）
    LineWidth(f32),
    Dash(LineDash),
}

/// 走“换上改好的副本”这条路的改动。
#[derive(Debug, Clone, Copy, PartialEq)]
pub(super) enum Restyle {
    Fill([u8; 3]),
    Path(PathStyle),
    Opacity(f32),
}

impl Restyle {
    fn label(self) -> &'static str {
        match self {
            Self::Fill(_) | Self::Path(PathStyle::NoFill) => "改 {n} 个对象的填充色",
            Self::Path(PathStyle::Stroke(_) | PathStyle::NoStroke) => "改 {n} 个对象的描边色",
            Self::Path(PathStyle::LineWidth(_)) => "改 {n} 个对象的线宽",
            Self::Path(PathStyle::Dash(_)) => "改 {n} 个对象的线型",
            Self::Opacity(_) => "改 {n} 个对象的不透明度",
        }
    }
}

impl Session<'_> {
    /// 画一个形状，插在页面最上面（《接口协议》6.5 `edit.insertShape`）。返回新对象的编号。
    pub fn insert_shape(&mut self, page: usize, spec: &ShapeSpec) -> Result<(ObjectId, Change)> {
        check_spec(spec)?;
        let label = match spec.kind {
            ShapeKind::Rect => "画矩形",
            ShapeKind::RoundRect => "画圆角矩形",
            ShapeKind::Ellipse => "画椭圆",
            ShapeKind::Line => "画直线",
        };
        self.place_object(page, label.to_owned(), Vec::new(), |page_obj| {
            shape_object(page, page_obj, spec)
        })
    }

    /// 改路径的描边、线宽、线型，或者去掉填充、描边（《接口协议》6.5 `edit.setStyle`）。只对路径有效，
    /// 选中的里面有别的对象（包括画成路径的组件）时整条拒绝。
    pub fn set_path_style(&mut self, ids: &[ObjectId], style: PathStyle) -> Result<Change> {
        match style {
            PathStyle::LineWidth(width) => check_line_width(width)?,
            PathStyle::Dash(LineDash::Custom) => {
                return Err(argument("线型只能是实线、虚线、点线"));
            }
            _ => {}
        }
        self.restyle(ids, Restyle::Path(style))
    }

    /// 改不透明度：选中的都是路径时填充和描边一起设（0–1），别的照图片印章、签名的规矩（0.3–1，
    /// [`Self::set_image_opacity`]）。
    pub fn set_opacity(&mut self, ids: &[ObjectId], opacity: f32) -> Result<Change> {
        self.doc.release_pages(KEPT_PAGES);
        let mut paths = !ids.is_empty();
        for &id in ids {
            let (page, z) = self.locate(id)?;
            let page_obj = self.doc.keep_page(page)?;
            let object = page_obj.object(z).ok_or(EditError::NoObject(id))?;
            paths &= is_plain_path(&object);
        }
        if !paths {
            return self.set_image_opacity(ids, opacity);
        }
        if !(0.0..=1.0).contains(&opacity) {
            return Err(argument("不透明度应在 0%–100% 之间"));
        }
        self.restyle(ids, Restyle::Opacity(opacity))
    }

    /// 把样式改到对象上，记成一步撤销：路径换上从第二份解析里取出来改好的副本（撤销换回原来那个）；
    /// 改填充色时别的对象（文字、组件……）照原来的办法改颜色。
    pub(super) fn restyle(&mut self, ids: &[ObjectId], what: Restyle) -> Result<Change> {
        let targets = self.targets(ids)?;
        // 先把能不能改都查过，再动手
        let mut atoms = Vec::with_capacity(targets.len());
        let mut copies: BTreeMap<usize, Vec<(usize, ObjectId)>> = BTreeMap::new();
        for &id in &targets {
            let (page, z) = self.locate(id)?;
            let page_obj = self.doc.keep_page(page)?;
            let object = page_obj.object(z).ok_or(EditError::NoObject(id))?;
            if !is_plain_path(&object) {
                let Restyle::Fill([r, g, b]) = what else {
                    return Err(argument(NOT_PATH));
                };
                atoms.push(Atom::Fill {
                    id,
                    before: None,
                    after: Rgba { r, g, b, a: 255 },
                    keep_alpha: true,
                });
                continue;
            }
            let (fill, stroked) = object.path_modes().ok_or(pdfium_sys::Error::PageObject)?;
            match what {
                Restyle::Path(PathStyle::NoFill) if !stroked => {
                    return Err(argument("没有描边的路径不能去掉填充"));
                }
                Restyle::Path(PathStyle::NoStroke) if fill == FillMode::None => {
                    return Err(argument("没有填充的路径不能去掉描边"));
                }
                _ => {}
            }
            copies.entry(page).or_default().push((z, id));
        }
        if matches!(what, Restyle::Opacity(_)) {
            self.check_rgb_paints(&copies)?;
        }
        for (page, mut list) in copies {
            // 从上往下摘：摘掉一个，它下面的序号不变
            list.sort_unstable_by_key(|&(z, _)| std::cmp::Reverse(z));
            let live = page_shape(&self.doc.keep_page(page)?);
            let fresh = self.doc.load_page(page)?;
            if !same_shapes(&page_shape(&fresh), &live) {
                return Err(argument(UNCHANGEABLE));
            }
            for (z, id) in list {
                let copy = fresh.detach_at(z)?;
                apply_style(&copy.as_object(), what)?;
                atoms.push(Atom::Replace {
                    id,
                    spare: Some(copy),
                });
            }
        }
        self.commit(what.label(), atoms)
    }

    /// 改不透明度只能动画出来的颜色是 DeviceRGB、DeviceGray 的路径：PDFium 只有设颜色的接口能改不透明度，
    /// 连颜色一起换成 DeviceRGB。
    fn check_rgb_paints(&self, targets: &BTreeMap<usize, Vec<(usize, ObjectId)>>) -> Result<()> {
        for (&page, list) in targets {
            let map = self.page_map(page)?.ok_or_else(|| argument(UNCHANGEABLE))?;
            for &(z, _) in list {
                let (fill, stroke) = map
                    .objects
                    .get(z)
                    .ok_or_else(|| argument(UNCHANGEABLE))?
                    .painted_spaces();
                if [fill, stroke]
                    .into_iter()
                    .flatten()
                    .any(|space| space != "DeviceRGB" && space != "DeviceGray")
                {
                    return Err(argument(NOT_RGB));
                }
            }
        }
        Ok(())
    }

    /// 缩放时要重新生成的画的图形（带 `/MagShape`、没有剪切、状态照搬得了的路径）：编号到换上去的新路径。
    /// 本次会话画的一定照搬得了（改样式只会留下 RGB 颜色和默认的图形状态）；打开时就有的逐个看内容流。
    pub(super) fn rebuilt_shapes(
        &mut self,
        ids: &[ObjectId],
        matrix: Matrix,
    ) -> Result<HashMap<ObjectId, DetachedObject>> {
        let mut candidates: BTreeMap<usize, Vec<(usize, ObjectId)>> = BTreeMap::new();
        for &id in ids {
            let (page, z) = self.locate(id)?;
            let page_obj = self.doc.keep_page(page)?;
            let object = page_obj.object(z).ok_or(EditError::NoObject(id))?;
            if object.kind() == ObjectKind::Path
                && object.has_mark(SHAPE_MARK)
                && object.clip_path_count() == 0
            {
                candidates.entry(page).or_default().push((z, id));
            }
        }
        let mut shapes = HashMap::new();
        for (page, list) in candidates {
            let map = if list.iter().all(|&(_, id)| self.created.contains(&id)) {
                None
            } else {
                self.page_map(page)?
            };
            let page_obj = self.doc.keep_page(page)?;
            for (z, id) in list {
                let copies = self.created.contains(&id)
                    || map
                        .as_ref()
                        .is_some_and(|map| map.objects.get(z).is_some_and(copyable));
                if !copies {
                    continue;
                }
                let object = page_obj.object(z).ok_or(EditError::NoObject(id))?;
                if let Some(shape) = rebuild(&object, matrix)? {
                    shapes.insert(id, shape);
                }
            }
        }
        Ok(shapes)
    }

    /// 这一页按内容流逐个对象解释出来的样子，下标和 PDFium 的页面对象一一对应；解释不下去、个数对不上时
    /// 返回 `None`。
    fn page_map(&self, page: usize) -> Result<Option<PageMap>> {
        let count = self.doc.keep_page(page)?.object_count();
        let Ok(pdf) = PdfDocument::load(self.export_page(page)?) else {
            return Ok(None);
        };
        let Some(info) = walk_pages(&pdf).into_iter().next().flatten() else {
            return Ok(None);
        };
        let map = map_page(&pdf, &info);
        Ok((map.blocked.is_none() && map.objects.len() == count).then_some(map))
    }
}

/// 画的图形本身的外框（页面用户空间，不含线宽），和描边伸出外框多少（PDFium 的包围盒四边比它各大多少）。不是画的
/// 图形时返回 `None`。
///
/// 摘要里给界面的是它：缩放时线宽不变，拿含描边的包围盒去算缩放，线越粗，拖出来的边差得越多；用外框正好对得上，
/// 属性面板里的宽、高也就是画的大小。
pub(super) fn drawn_box(object: &PageObject<'_>) -> Option<(Rect, f32)> {
    if object.kind() != ObjectKind::Path || !object.has_mark(SHAPE_MARK) {
        return None;
    }
    let segments = object.path_segments()?;
    let matrix = object.matrix().unwrap_or(Matrix::IDENTITY);
    let frame = outline_box(&mapped(&segments, matrix))?;
    let outset = object.bounds().map_or(0.0, |ink| {
        (frame.left - ink.left)
            .max(frame.bottom - ink.bottom)
            .max(ink.right - frame.right)
            .max(ink.top - frame.top)
    });
    Some((frame, outset.max(0.0)))
}

/// 路径经过的地方的外框。曲线按极值点算，不拿控制点凑（转过的椭圆控制点在曲线外面）。
fn outline_box(segments: &[PathSegment]) -> Option<Rect> {
    let first = segments.first()?;
    let mut x = (first.x, first.x);
    let mut y = (first.y, first.y);
    let widen = |range: &mut (f32, f32), v: f32| *range = (range.0.min(v), range.1.max(v));
    let mut at = (first.x, first.y);
    let mut rest = segments;
    while let Some((segment, after)) = rest.split_first() {
        let to = match (segment.kind, rest) {
            (SegmentKind::BezierTo, [c1, c2, to, ..]) => {
                for v in cubic_extremes(at.0, c1.x, c2.x, to.x) {
                    widen(&mut x, v);
                }
                for v in cubic_extremes(at.1, c1.y, c2.y, to.y) {
                    widen(&mut y, v);
                }
                rest = &rest[3..];
                to
            }
            (SegmentKind::BezierTo, _) => return None,
            _ => {
                rest = after;
                segment
            }
        };
        at = (to.x, to.y);
        widen(&mut x, at.0);
        widen(&mut y, at.1);
    }
    // 横线、竖线（包括坐标存成小数再读回来差一点的）：那个方向就是 0，界面不会按这点误差去放大
    for range in [&mut x, &mut y] {
        if range.1 - range.0 < MIN_SIDE {
            let middle = (range.0 + range.1) / 2.0;
            *range = (middle, middle);
        }
    }
    Some(Rect {
        left: x.0,
        bottom: y.0,
        right: x.1,
        top: y.1,
    })
}

/// 三次贝塞尔一个坐标的极值（两头之间的）。
fn cubic_extremes(p0: f32, p1: f32, p2: f32, p3: f32) -> impl Iterator<Item = f32> {
    // 导数是 a·t² + b·t + c（约掉了 3）
    let a = p3 - 3.0 * p2 + 3.0 * p1 - p0;
    let b = 2.0 * (p2 - 2.0 * p1 + p0);
    let c = p1 - p0;
    let roots = if a.abs() < 1e-6 {
        [-c / b, f32::NAN]
    } else {
        let root = (b * b - 4.0 * a * c).sqrt();
        [(-b + root) / (2.0 * a), (-b - root) / (2.0 * a)]
    };
    // 没有根时是 NaN，比较不成立，去掉了
    roots
        .into_iter()
        .filter(|t| (0.0..=1.0).contains(t))
        .map(move |t| {
            let s = 1.0 - t;
            s * s * s * p0 + 3.0 * s * s * t * p1 + 3.0 * s * t * t * p2 + t * t * t * p3
        })
}

/// 能改样式的路径：组件画出来的（条码、二维码）按组件参数改，不算。
fn is_plain_path(object: &PageObject<'_>) -> bool {
    object.kind() == ObjectKind::Path && ComponentSpec::read(object).is_none()
}

fn argument(message: impl Into<String>) -> EditError {
    EditError::Argument(message.into())
}

fn check_line_width(width: f32) -> Result<()> {
    if (LINE_WIDTH_MIN_PT - 1e-4..=LINE_WIDTH_MAX_PT + 1e-4).contains(&width) {
        Ok(())
    } else {
        Err(argument(format!(
            "线宽应在 {LINE_WIDTH_MIN_PT}–{LINE_WIDTH_MAX_PT} pt 之间"
        )))
    }
}

/// 和页面无关的参数。
fn check_spec(spec: &ShapeSpec) -> Result<()> {
    if spec.fill.is_none() && spec.stroke.is_none() {
        return Err(argument("填充、描边至少要有一样"));
    }
    if spec.kind == ShapeKind::Line && spec.stroke.is_none() {
        return Err(argument("直线要有描边"));
    }
    check_line_width(spec.line_width)?;
    if spec.dash == LineDash::Custom {
        return Err(argument("线型只能是实线、虚线、点线"));
    }
    if !(0.0..=1.0).contains(&spec.opacity) {
        return Err(argument("不透明度应在 0%–100% 之间"));
    }
    if !spec.radius.is_finite() || spec.radius < 0.0 {
        return Err(argument("圆角半径不能是负数"));
    }
    Ok(())
}

/// 按 `spec` 在 `page_obj`（第 `page` 页）上造一条路径，还没插进页面。
fn shape_object(page: usize, page_obj: &Page<'_>, spec: &ShapeSpec) -> Result<DetachedObject> {
    let (width, height) = (page_obj.width(), page_obj.height());
    let on_page = |(x, y): (f32, f32)| {
        let inside = |v: f32, max: f32| (-PAGE_SLACK..=max + PAGE_SLACK).contains(&v);
        if inside(x, width) && inside(y, height) {
            Ok((x.clamp(0.0, width), y.clamp(0.0, height)))
        } else {
            Err(argument("坐标超出页面"))
        }
    };
    // 直线不用圆角，`ShapeKind::Line` 时 `from`、`to` 就是两头
    let (from, to) = (on_page(spec.from)?, on_page(spec.to)?);
    let (dx, dy) = ((to.0 - from.0).abs(), (to.1 - from.1).abs());
    let too_small = match spec.kind {
        ShapeKind::Line => dx.hypot(dy) < MIN_SIDE,
        _ => dx < MIN_SIDE || dy < MIN_SIDE,
    };
    if too_small {
        return Err(argument("形状太小"));
    }
    let geometry = PageGeometry {
        index: page,
        width,
        height,
        rotation: page_obj.rotation(),
        bounds: page_obj.bounding_box(),
    };
    let to_user = geometry
        .display_matrix()
        .and_then(Matrix::inverse)
        .ok_or(pdfium_sys::Error::PageObject)?;
    let segments = mapped(&outline(spec.kind, from, to, spec.radius), to_user);
    let path = build_path(&segments)?;
    let object = path.as_object();
    // 直线只描边
    let fill = spec.fill.filter(|_| spec.kind != ShapeKind::Line);
    let fill_mode = if fill.is_some() {
        FillMode::Winding
    } else {
        FillMode::None
    };
    object.set_draw_mode(fill_mode, spec.stroke.is_some())?;
    let alpha = alpha_byte(spec.opacity);
    let rgba = |[r, g, b]: [u8; 3]| Rgba { r, g, b, a: alpha };
    if let Some(fill) = fill {
        object.set_fill_color(rgba(fill))?;
    }
    // 不描边时也记下线宽：以后加描边就用它
    object.set_stroke_width(spec.line_width)?;
    if let Some(stroke) = spec.stroke {
        object.set_stroke_color(rgba(stroke))?;
        let (pattern, cap) = dash_pattern(spec.dash, spec.line_width);
        object.set_dash(&pattern, 0.0)?;
        object.set_line_cap(cap)?;
    }
    let name = match spec.kind {
        ShapeKind::Rect => "rect",
        ShapeKind::RoundRect => "roundRect",
        ShapeKind::Ellipse => "ellipse",
        ShapeKind::Line => "line",
    };
    object.add_string_mark(page_obj.document(), SHAPE_MARK, &[("shape", name)])?;
    Ok(path)
}

/// 路径点的序列，画的时候用页面显示坐标。
#[derive(Default)]
struct Outline(Vec<PathSegment>);

impl Outline {
    fn push(&mut self, kind: SegmentKind, (x, y): (f32, f32)) {
        self.0.push(PathSegment {
            kind,
            x,
            y,
            close: false,
        });
    }

    /// 直线到 `to`；和现在的终点重合的（圆角把边吃完了）不画。
    fn line_to(&mut self, to: (f32, f32)) {
        let moves = self
            .0
            .last()
            .is_none_or(|last| (last.x - to.0).hypot(last.y - to.1) > MIN_SIDE);
        if moves {
            self.push(SegmentKind::LineTo, to);
        }
    }

    fn curve_to(&mut self, control1: (f32, f32), control2: (f32, f32), to: (f32, f32)) {
        for point in [control1, control2, to] {
            self.push(SegmentKind::BezierTo, point);
        }
    }

    fn close(&mut self) {
        if let Some(last) = self.0.last_mut() {
            last.close = true;
        }
    }
}

/// 形状的路径点（页面显示坐标）。`from`、`to` 在哪一边都行。
fn outline(kind: ShapeKind, from: (f32, f32), to: (f32, f32), radius: f32) -> Vec<PathSegment> {
    let mut path = Outline::default();
    if kind == ShapeKind::Line {
        path.push(SegmentKind::MoveTo, from);
        path.push(SegmentKind::LineTo, to);
        return path.0;
    }
    let (left, right) = (from.0.min(to.0), from.0.max(to.0));
    let (top, bottom) = (from.1.min(to.1), from.1.max(to.1));
    if kind == ShapeKind::Ellipse {
        let (cx, cy) = ((left + right) / 2.0, (top + bottom) / 2.0);
        let (kx, ky) = ((right - left) / 2.0 * KAPPA, (bottom - top) / 2.0 * KAPPA);
        path.push(SegmentKind::MoveTo, (right, cy));
        path.curve_to((right, cy + ky), (cx + kx, bottom), (cx, bottom));
        path.curve_to((cx - kx, bottom), (left, cy + ky), (left, cy));
        path.curve_to((left, cy - ky), (cx - kx, top), (cx, top));
        path.curve_to((cx + kx, top), (right, cy - ky), (right, cy));
        path.close();
        return path.0;
    }
    let radius = match kind {
        ShapeKind::RoundRect => radius.min((right - left) / 2.0).min((bottom - top) / 2.0),
        _ => 0.0,
    };
    if radius <= MIN_SIDE {
        path.push(SegmentKind::MoveTo, (left, top));
        path.line_to((right, top));
        path.line_to((right, bottom));
        path.line_to((left, bottom));
        path.close();
        return path.0;
    }
    // 圆角：角上四分之一圆，控制点离圆弧端点 `k`
    let k = radius * KAPPA;
    path.push(SegmentKind::MoveTo, (left + radius, top));
    path.line_to((right - radius, top));
    path.curve_to(
        (right - radius + k, top),
        (right, top + radius - k),
        (right, top + radius),
    );
    path.line_to((right, bottom - radius));
    path.curve_to(
        (right, bottom - radius + k),
        (right - radius + k, bottom),
        (right - radius, bottom),
    );
    path.line_to((left + radius, bottom));
    path.curve_to(
        (left + radius - k, bottom),
        (left, bottom - radius + k),
        (left, bottom - radius),
    );
    path.line_to((left, top + radius));
    path.curve_to(
        (left, top + radius - k),
        (left + radius - k, top),
        (left + radius, top),
    );
    path.close();
    path.0
}

/// 每个点都乘上 `matrix`。
fn mapped(segments: &[PathSegment], matrix: Matrix) -> Vec<PathSegment> {
    segments
        .iter()
        .map(|&segment| {
            let (x, y) = matrix.apply(segment.x, segment.y);
            PathSegment { x, y, ..segment }
        })
        .collect()
}

/// 按这些点新建一条路径（还没设画法、颜色）。第一个点必须是 `MoveTo`，曲线三个点一组。
fn build_path(segments: &[PathSegment]) -> Result<DetachedObject> {
    let bad = || EditError::from(pdfium_sys::Error::PageObject);
    let (first, rest) = segments.split_first().ok_or_else(bad)?;
    if first.kind != SegmentKind::MoveTo {
        return Err(bad());
    }
    let path = DetachedObject::adopt(PageObject::new_path(first.x, first.y).ok_or_else(bad)?);
    let object = path.as_object();
    if first.close {
        object.close_path()?;
    }
    let mut curve = Vec::with_capacity(3);
    for segment in rest {
        match segment.kind {
            SegmentKind::MoveTo => object.move_to(segment.x, segment.y)?,
            SegmentKind::LineTo => object.line_to(segment.x, segment.y)?,
            SegmentKind::BezierTo => {
                curve.push((segment.x, segment.y));
                let &[c1, c2, to] = curve.as_slice() else {
                    continue;
                };
                object.bezier_to(c1.0, c1.1, c2.0, c2.1, to.0, to.1)?;
                curve.clear();
            }
        }
        if segment.close {
            object.close_path()?;
        }
    }
    if !curve.is_empty() {
        return Err(bad());
    }
    Ok(path)
}

/// 纯平移、旋转（或镜像）：长度不变，线的粗细不受影响，直接乘矩阵就行。
pub(super) fn keeps_lengths(m: Matrix) -> bool {
    let near = |a: f32, b: f32| (a - b).abs() < 1e-4;
    near(m.a.hypot(m.b), 1.0) && near(m.c.hypot(m.d), 1.0) && near(m.a * m.c + m.b * m.d, 0.0)
}

/// 存的线宽乘多少才是页面上看到的线宽：路径自己带的矩阵缩放过时两者不一样。所有点在一条直线上（直线）时
/// 按垂直于线的方向算（`|det| / |M·d|`，`d` 是线的方向），别的按面积的平方根。矩阵退化时返回 `None`。
fn width_scale(matrix: Matrix, segments: &[PathSegment]) -> Option<f32> {
    let det = (matrix.a * matrix.d - matrix.b * matrix.c).abs();
    if !det.is_finite() || det < 1e-8 {
        return None;
    }
    if let Some((dx, dy)) = line_direction(segments) {
        let along = (matrix.a * dx + matrix.c * dy).hypot(matrix.b * dx + matrix.d * dy);
        return (along > 0.0).then(|| det / along);
    }
    Some(det.sqrt())
}

/// 所有点在一条直线上时返回它的单位方向；不在一条线上、全都重合时返回 `None`。
fn line_direction(segments: &[PathSegment]) -> Option<(f32, f32)> {
    let first = segments.first()?;
    let from_first = |s: &PathSegment| (s.x - first.x, s.y - first.y);
    // 离第一个点最远的那个点定方向
    let (dx, dy) = segments
        .iter()
        .map(from_first)
        .max_by(|a, b| a.0.hypot(a.1).total_cmp(&b.0.hypot(b.1)))?;
    let length = dx.hypot(dy);
    if length < MIN_SIDE {
        return None;
    }
    let (ux, uy) = (dx / length, dy / length);
    segments
        .iter()
        .map(from_first)
        .all(|(x, y)| (x * uy - y * ux).abs() <= 0.01)
        .then_some((ux, uy))
}

/// 这个路径对象的 [`width_scale`]；读不出点、矩阵退化的按 1。
fn object_scale(object: &PageObject<'_>) -> f32 {
    let matrix = object.matrix().unwrap_or(Matrix::IDENTITY);
    object
        .path_segments()
        .and_then(|segments| width_scale(matrix, &segments))
        .unwrap_or(1.0)
}

/// 虚线、点线按多宽的线算长短（和存的线宽一个单位）：很细的线（含 0 宽的发丝线）按看到的 0.1 pt。
fn dash_unit(stored: f32, scale: f32) -> f32 {
    if stored * scale < LINE_WIDTH_MIN_PT {
        LINE_WIDTH_MIN_PT / scale
    } else {
        stored
    }
}

/// 线型写成虚线数组和线帽：虚线是线宽的 4 倍实、2 倍空；点线是长 0 的线段加圆头（圆点），线宽的 2 倍一个。
fn dash_pattern(dash: LineDash, width: f32) -> (Vec<f32>, LineCap) {
    match dash {
        LineDash::Dashed => (vec![4.0 * width, 2.0 * width], LineCap::Butt),
        LineDash::Dotted => (vec![0.0, 2.0 * width], LineCap::Round),
        LineDash::Solid | LineDash::Custom => (Vec::new(), LineCap::Butt),
    }
}

/// 虚线数组认成哪种线型，认不出的是 `custom`。`unit` 是 [`dash_unit`]。
fn classify_dash(pattern: &[f32], phase: f32, cap: LineCap, unit: f32) -> LineDash {
    if pattern.is_empty() {
        return LineDash::Solid;
    }
    let close = |a: f32, b: f32| (a - b).abs() <= DASH_TOLERANCE * unit + 1e-4;
    let &[on, off] = pattern else {
        return LineDash::Custom;
    };
    if !close(phase, 0.0) || !close(off, 2.0 * unit) {
        LineDash::Custom
    } else if cap == LineCap::Butt && close(on, 4.0 * unit) {
        LineDash::Dashed
    } else if cap == LineCap::Round && close(on, 0.0) {
        LineDash::Dotted
    } else {
        LineDash::Custom
    }
}

/// 这个路径现在的线型；`stored`、`scale` 是它的线宽和折算倍数。
fn current_dash(object: &PageObject<'_>, stored: f32, scale: f32) -> LineDash {
    let Some((pattern, phase)) = object.dash() else {
        return LineDash::Custom;
    };
    let cap = object.line_cap().unwrap_or(LineCap::Butt);
    classify_dash(&pattern, phase, cap, dash_unit(stored, scale))
}

/// 路径现在的不透明度（0–255）：填充的看填充，只描边的看描边。
fn current_alpha(object: &PageObject<'_>, filled: bool, stroked: bool) -> u8 {
    let color = if !filled && stroked {
        object.stroke_color()
    } else {
        object.fill_color()
    };
    color.map_or(255, |c| c.a)
}

fn alpha_byte(opacity: f32) -> u8 {
    (opacity.clamp(0.0, 1.0) * 255.0).round() as u8
}

fn round_hundredths(value: f32) -> f32 {
    (value * 100.0).round() / 100.0
}

/// `obj.get` 里路径另给的几样：页面上看到的线宽、线型（描边的才有），不透明度。组件画成的路径和别的对象
/// 一样不给。
pub(super) fn path_appearance(
    object: &PageObject<'_>,
) -> (Option<f32>, Option<LineDash>, Option<f32>) {
    let modes = is_plain_path(object).then(|| object.path_modes()).flatten();
    let Some((fill, stroked)) = modes else {
        return (None, None, None);
    };
    let stored = stroked.then(|| object.stroke_width()).flatten();
    let scale = object_scale(object);
    let width = stored.map(|w| round_hundredths(w * scale));
    let dash = stored.map(|w| current_dash(object, w, scale));
    let alpha = current_alpha(object, fill != FillMode::None, stroked);
    let opacity = round_hundredths(f32::from(alpha) / 255.0);
    (width, dash, Some(opacity))
}

/// 把改动做到路径对象上（从第二份解析里取出来、还没插回页面的那一个）。
fn apply_style(object: &PageObject<'_>, what: Restyle) -> Result<()> {
    let (fill_mode, stroked) = object.path_modes().ok_or(pdfium_sys::Error::PageObject)?;
    let filled = fill_mode != FillMode::None;
    let black = Rgba {
        r: 0,
        g: 0,
        b: 0,
        a: 255,
    };
    // 新打开的填充、描边用对象现在的不透明度
    let alpha = current_alpha(object, filled, stroked);
    match what {
        Restyle::Fill([r, g, b]) => {
            let a = if filled {
                object.fill_color().map_or(alpha, |c| c.a)
            } else {
                alpha
            };
            if !filled {
                object.set_draw_mode(FillMode::Winding, stroked)?;
            }
            object.set_fill_color(Rgba { r, g, b, a })?;
        }
        Restyle::Path(PathStyle::Stroke([r, g, b])) => {
            let a = if stroked {
                object.stroke_color().map_or(alpha, |c| c.a)
            } else {
                alpha
            };
            if !stroked {
                // 原来不描边：线宽是默认值 1 时按看到的 1 pt 写（文件里写着别的线宽就用它的），实线
                if object.stroke_width().is_none_or(|w| w == 1.0) {
                    object.set_stroke_width(1.0 / object_scale(object))?;
                }
                object.set_dash(&[], 0.0)?;
                object.set_draw_mode(fill_mode, true)?;
            }
            object.set_stroke_color(Rgba { r, g, b, a })?;
        }
        Restyle::Path(PathStyle::NoFill) => object.set_draw_mode(FillMode::None, stroked)?,
        Restyle::Path(PathStyle::NoStroke) => object.set_draw_mode(fill_mode, false)?,
        Restyle::Path(PathStyle::LineWidth(width)) => {
            let scale = object_scale(object);
            let before = object
                .stroke_width()
                .map(|w| current_dash(object, w, scale));
            let stored = width / scale;
            object.set_stroke_width(stored)?;
            // 虚线、点线的长短跟着线宽；别的虚线不动
            if let Some(dash @ (LineDash::Dashed | LineDash::Dotted)) = before {
                let (pattern, _) = dash_pattern(dash, dash_unit(stored, scale));
                object.set_dash(&pattern, 0.0)?;
            }
        }
        Restyle::Path(PathStyle::Dash(dash)) => {
            let scale = object_scale(object);
            let stored = object.stroke_width().ok_or(pdfium_sys::Error::PageObject)?;
            let before = current_dash(object, stored, scale);
            let (pattern, cap) = dash_pattern(dash, dash_unit(stored, scale));
            object.set_dash(&pattern, 0.0)?;
            // 实线沿用原来的线帽；从点线改过来的圆头改回平头
            if dash != LineDash::Solid || before == LineDash::Dotted {
                object.set_line_cap(cap)?;
            }
        }
        Restyle::Opacity(opacity) => {
            let a = alpha_byte(opacity);
            if filled {
                let color = object.fill_color().unwrap_or(black);
                object.set_fill_color(Rgba { a, ..color })?;
            }
            if stroked {
                let color = object.stroke_color().unwrap_or(black);
                object.set_stroke_color(Rgba { a, ..color })?;
            }
        }
    }
    Ok(())
}

/// 重新生成时照搬得了的状态：画出来的颜色是 DeviceRGB，没有混合模式、软蒙版、叠印这些图形状态字典里的
/// 东西，斜接限制是默认值，没有文字剪切。画出来的图形本来就是这样；不是的是别的软件改过的。
fn copyable(object: &MappedObject) -> bool {
    let (fill, stroke) = object.painted_spaces();
    let params = &object.params;
    [fill, stroke]
        .into_iter()
        .flatten()
        .all(|space| space == "DeviceRGB")
        && params.blend == b"Normal"
        && params.smask == "None"
        && !params.overprint_fill
        && !params.overprint_stroke
        && params.overprint_mode == 0
        && params.knockout
        && params.gs_other.is_empty()
        && params.miter_limit == 10.0
        && params.flatness == 1.0
        && params.intent == b"RelativeColorimetric"
        && params.clip_texts.is_empty()
}

/// 缩放画的图形：按 `matrix` 变换过的点重新生成一条（对象矩阵是单位阵），颜色、不透明度、画法、线帽、
/// 接头、标记照搬，线宽、虚线按看到的样子折算。读不出照搬要的东西时返回 `None`。
fn rebuild(object: &PageObject<'_>, matrix: Matrix) -> Result<Option<DetachedObject>> {
    let own = object.matrix().unwrap_or(Matrix::IDENTITY);
    let (
        Some(segments),
        Some((fill, stroked)),
        Some(width),
        Some(cap),
        Some(join),
        Some((pattern, phase)),
    ) = (
        object.path_segments(),
        object.path_modes(),
        object.stroke_width(),
        object.line_cap(),
        object.line_join(),
        object.dash(),
    )
    else {
        return Ok(None);
    };
    let Some(scale) = width_scale(own, &segments) else {
        return Ok(None);
    };
    let path = build_path(&mapped(&segments, concat(matrix, own)))?;
    let new = path.as_object();
    new.set_draw_mode(fill, stroked)?;
    if fill != FillMode::None
        && let Some(color) = object.fill_color()
    {
        new.set_fill_color(color)?;
    }
    if stroked && let Some(color) = object.stroke_color() {
        new.set_stroke_color(color)?;
    }
    new.set_stroke_width(width * scale)?;
    new.set_line_cap(cap)?;
    new.set_line_join(join)?;
    let pattern: Vec<f32> = pattern.iter().map(|v| v * scale).collect();
    new.set_dash(&pattern, phase * scale)?;
    new.copy_marks_from(object)?;
    Ok(Some(path))
}

#[cfg(test)]
mod tests;
