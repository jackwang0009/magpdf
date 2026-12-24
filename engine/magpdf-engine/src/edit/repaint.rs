//! 把灰度、CMYK、专色这些 PDFium 接口设不了的颜色写到路径对象上，改完核对。
//!
//! PDFium 的公开接口只设得了 RGB。办法是让对象带着要的颜色重新解析一遍：把改好别的样子的对象摆到文档
//! 末尾的临时页上生成内容流，单独导出这一页，在内容流里绘制操作符前插颜色操作符（[`write_inks`]），导回来
//! 解析、摘出对象，每个对象记着的内容流序号和原来一样。
//!
//! 核对：除了要改的颜色，内容流里逐个对象的图形状态、剪切、别的颜色都和原来一样，PDFium 读到的画法、路径、
//! 矩阵、线宽、虚线、线帽、接头、不透明度也和要的一样；对不上就整条撤回。

use magpdf_content::PdfDocument;
use magpdf_content::map::ops::{OpDiff, compare_pages};
use magpdf_content::map::{MappedObject, PageMap, PaintColor, PaintSpace};
use magpdf_content::pdf::closure::{Closure, Limits};
use magpdf_content::pdf::object::PdfObject;
use magpdf_content::pdf::pages::PageInfo;
use magpdf_content::rewrite::{ObjectInks, write_inks};
use pdfium_sys::{
    DetachedObject, Document, FillMode, LineCap, LineJoin, Matrix, PageObject, PathSegment,
    SaveFlags, SegmentKind,
};

use super::colors::{Dye, DyeSpace};
use super::{Atom, Change, ChangeLog, EditError, Result, Session};

/// 坐标、线宽、虚线差这么多以内算一样（pt）：重新生成内容流时数值按有限的位数写出。
const SAME: f32 = 0.01;
/// 颜色分量差这么多以内算一样。
const SAME_INK: f32 = 1e-3;

/// 比较用的复制上限：图案里可能带图像。
const VERIFY_LIMITS: Limits = Limits {
    objects: 4096,
    depth: 64,
    bytes: 64 << 20,
};

/// 页面资源的 `/ExtGState` 里有直接写在里面的字典。带着它的对象放到别的页上生成内容，PDFium 会给它另分
/// 对象号，原页面以后从资源里摘掉又放回它时会崩（`CPDF_Dictionary::SetFor` 的 CHECK），要用复制出来的
/// 那一份（[`pdfium_sys::Document::clone_object`]）。
pub(super) fn direct_gstates(pdf: &PdfDocument, page: &PageInfo) -> bool {
    page.resources
        .as_ref()
        .and_then(|resources| pdf.resolve(resources.get(b"ExtGState")))
        .and_then(|states| states.as_dict().cloned())
        .is_some_and(|states| {
            states
                .iter()
                .any(|(_, value)| matches!(value, PdfObject::Dict(_)))
        })
}

/// 要重新着色的一个对象。
pub(super) struct Repaint {
    /// 还没插回页面的路径。
    pub object: DetachedObject,
    /// `None` 的那一样不写（PDFium 生成内容时照原样带着）。
    pub fill: Option<Dye>,
    pub stroke: Option<Dye>,
    /// 放回页面时要在第几条内容流里。
    pub stream: usize,
}

/// 改完之后页面上某个对象应有的样子。
pub(super) struct Target {
    pub z: usize,
    pub shape: ShapeState,
    /// 画出来的填充色、描边色；不画的是 `None`。
    pub fill: Option<ColorKey>,
    pub stroke: Option<ColorKey>,
}

/// 改一页之前记下的样子和改完应有的样子。
pub(super) struct PageCheck {
    pub page: usize,
    pub pdf: PdfDocument,
    pub map: PageMap,
    pub targets: Vec<Target>,
    /// 同一步里照原来的办法改了颜色的别的对象（文字、组件，在页面上是第几个），不核对。
    pub others: Vec<usize>,
}

/// PDFium 读到的路径样子。
pub(super) struct ShapeState {
    modes: (FillMode, bool),
    segments: Vec<Point>,
    matrix: Matrix,
    line: Option<Line>,
    fill_alpha: Option<u8>,
    stroke_alpha: Option<u8>,
    clips: usize,
}

struct Line {
    width: f32,
    cap: LineCap,
    join: LineJoin,
    dash: Vec<f32>,
    phase: f32,
}

#[derive(Debug, Clone, Copy, PartialEq)]
struct Point {
    kind: SegmentKind,
    x: f32,
    y: f32,
    close: bool,
}

/// 读路径现在的样子；读不出来返回 `None`。
pub(super) fn shape_state(object: &PageObject<'_>) -> Option<ShapeState> {
    let (fill, stroked) = object.path_modes()?;
    let line = if stroked {
        let (dash, phase) = object.dash()?;
        Some(Line {
            width: object.stroke_width()?,
            cap: object.line_cap()?,
            join: object.line_join()?,
            dash,
            phase,
        })
    } else {
        None
    };
    let alpha = |color: Option<pdfium_sys::Rgba>| color.map(|c| c.a);
    Some(ShapeState {
        modes: (fill, stroked),
        segments: canonical(&object.path_segments()?),
        matrix: object.matrix()?,
        line,
        fill_alpha: (fill != FillMode::None)
            .then(|| alpha(object.fill_color()))
            .flatten(),
        stroke_alpha: stroked.then(|| alpha(object.stroke_color())).flatten(),
        clips: object.clip_path_count(),
    })
}

/// 路径点整理成能比较的样子。PDFium 解析时把 `h` 读成回到起点的线段加闭合，生成内容时把矩形写成 `re`
/// （起点不动，先横后竖，边上多出来的点去掉），两边都按这个样子整理再比。
fn canonical(segments: &[PathSegment]) -> Vec<Point> {
    let mut paths: Vec<Vec<Point>> = Vec::new();
    for segment in segments {
        let point = Point {
            kind: segment.kind,
            x: segment.x,
            y: segment.y,
            close: segment.close,
        };
        match paths.last_mut() {
            Some(path) if segment.kind != SegmentKind::MoveTo => path.push(point),
            _ => paths.push(vec![point]),
        }
    }
    let same = |a: &Point, b: &Point| (a.x - b.x).abs() <= SAME && (a.y - b.y).abs() <= SAME;
    let mut out = Vec::with_capacity(segments.len() + paths.len());
    for mut path in paths {
        // 闭合处补上回到起点的线段
        let start = path.first().copied();
        if let (Some(start), Some(last)) = (start, path.last_mut())
            && last.close
            && !same(last, &start)
        {
            last.close = false;
            path.push(Point {
                kind: SegmentKind::LineTo,
                close: true,
                ..start
            });
        }
        // 直线上多余的点去掉
        let mut at = 1;
        while at + 1 < path.len() {
            let (a, b, c) = (path[at - 1], path[at], path[at + 1]);
            let straight = b.kind == SegmentKind::LineTo
                && c.kind == SegmentKind::LineTo
                && !b.close
                && (same(&a, &b) || between(&a, &b, &c));
            if straight {
                path.remove(at);
            } else {
                at += 1;
            }
        }
        // 正放的矩形：先横后竖
        if path.len() == 5
            && path[1..].iter().all(|p| p.kind == SegmentKind::LineTo)
            && path[4].close
            && same(&path[0], &path[4])
            && (path[1].x - path[0].x).abs() <= SAME
            && (path[3].y - path[0].y).abs() <= SAME
            && (path[2].y - path[1].y).abs() <= SAME
            && (path[2].x - path[3].x).abs() <= SAME
        {
            path.swap(1, 3);
        }
        out.extend(path);
    }
    out
}

/// `b` 在从 `a` 到 `c` 的直线上、两点之间。
fn between(a: &Point, b: &Point, c: &Point) -> bool {
    let (ux, uy) = (b.x - a.x, b.y - a.y);
    let (vx, vy) = (c.x - b.x, c.y - b.y);
    let length = ux.hypot(uy) + vx.hypot(vy);
    (ux * vy - uy * vx).abs() <= SAME * length.max(1.0) && ux * vx + uy * vy >= 0.0
}

fn near(a: f32, b: f32, tolerance: f32) -> bool {
    (a - b).abs() <= tolerance * a.abs().max(1.0)
}

fn same_shape(want: &ShapeState, got: &ShapeState) -> bool {
    // 包得住对象的矩形剪切重新解析时会去掉
    same_outline(want, got) && got.clips <= want.clips
}

/// 除了剪切，路径的点、矩阵、画法、线、不透明度都一样。
pub(super) fn same_outline(want: &ShapeState, got: &ShapeState) -> bool {
    let matrix = |m: &Matrix| [m.a, m.b, m.c, m.d, m.e, m.f];
    // 不透明度经过 `ca` 的小数再读回来可能差 1
    let alpha = |a: Option<u8>, b: Option<u8>| match (a, b) {
        (Some(a), Some(b)) => a.abs_diff(b) <= 1,
        (None, None) => true,
        _ => false,
    };
    let line = match (&want.line, &got.line) {
        (Some(a), Some(b)) => {
            near(a.width, b.width, 1e-3)
                && a.cap == b.cap
                && a.join == b.join
                && a.dash.len() == b.dash.len()
                && a.dash.iter().zip(&b.dash).all(|(x, y)| near(*x, *y, SAME))
                && near(a.phase, b.phase, SAME)
        }
        (None, None) => true,
        _ => false,
    };
    want.modes == got.modes
        && want.segments.len() == got.segments.len()
        && want.segments.iter().zip(&got.segments).all(|(a, b)| {
            a.kind == b.kind && a.close == b.close && near(a.x, b.x, 1e-4) && near(a.y, b.y, 1e-4)
        })
        && matrix(&want.matrix)
            .iter()
            .zip(matrix(&got.matrix))
            .all(|(a, b)| near(*a, b, 1e-4))
        && line
        && alpha(want.fill_alpha, got.fill_alpha)
        && alpha(want.stroke_alpha, got.stroke_alpha)
}

/// 颜色的身份：颜色空间（定义按内容比）和分量。
#[derive(Debug, Clone)]
pub(super) struct ColorKey {
    space: SpaceKey,
    components: Vec<f32>,
}

impl ColorKey {
    /// 颜色空间认不出、复制不了。
    pub(super) fn is_unknown(&self) -> bool {
        self.space == SpaceKey::Unknown
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum SpaceKey {
    Gray,
    Rgb,
    Cmyk,
    Defined(Vec<u8>),
    Pattern(Vec<u8>, Vec<u8>),
    /// 复制不了、认不出：核对时算对不上。
    Unknown,
}

/// 内容流里解释出来的颜色。
pub(super) fn key_of(pdf: &PdfDocument, color: &PaintColor) -> ColorKey {
    let copy = |value: Option<&PdfObject>| match value {
        Some(value) => Closure::copy(pdf, value, VERIFY_LIMITS).map(|c| c.key().to_vec()),
        None => Some(Vec::new()),
    };
    let space = match &color.space {
        PaintSpace::Gray => SpaceKey::Gray,
        PaintSpace::Rgb => SpaceKey::Rgb,
        PaintSpace::Cmyk => SpaceKey::Cmyk,
        PaintSpace::Defined(entry) => {
            copy(Some(entry)).map_or(SpaceKey::Unknown, SpaceKey::Defined)
        }
        PaintSpace::Pattern { space, pattern } => {
            match (copy(space.as_deref()), copy(pattern.as_deref())) {
                (Some(space), Some(pattern)) => SpaceKey::Pattern(space, pattern),
                _ => SpaceKey::Unknown,
            }
        }
        PaintSpace::Unknown => SpaceKey::Unknown,
    };
    ColorKey {
        space,
        components: color.components.clone(),
    }
}

/// 要写上的颜色。
pub(super) fn key_of_dye(dye: &Dye) -> ColorKey {
    ColorKey {
        space: match &dye.space {
            DyeSpace::Gray => SpaceKey::Gray,
            DyeSpace::Rgb => SpaceKey::Rgb,
            DyeSpace::Cmyk => SpaceKey::Cmyk,
            DyeSpace::Defined(_, space) => SpaceKey::Defined(space.closure.key().to_vec()),
        },
        components: dye.components.clone(),
    }
}

pub(super) fn same_color(want: Option<&ColorKey>, got: Option<&ColorKey>) -> bool {
    match (want, got) {
        (Some(a), Some(b)) => {
            a.space != SpaceKey::Unknown
                && a.space == b.space
                && a.components.len() == b.components.len()
                && a.components
                    .iter()
                    .zip(&b.components)
                    .all(|(x, y)| near(*x, *y, SAME_INK))
        }
        (None, None) => true,
        _ => false,
    }
}

/// 画这个对象用的填充色、描边色的身份。
pub(super) fn painted_keys(
    pdf: &PdfDocument,
    object: &MappedObject,
) -> (Option<ColorKey>, Option<ColorKey>) {
    let (fill, stroke) = object.painted_colors();
    (
        fill.map(|color| key_of(pdf, color)),
        stroke.map(|color| key_of(pdf, color)),
    )
}

impl Session<'_> {
    /// 让 `items` 带着要的颜色重新解析出来，次序不变。临时页上放的对象要么都是解析出来的（记着内容流
    /// 序号），要么都是新建的，不能混着：PDFium 会把它们写到同一条流里互相盖掉。
    pub(super) fn repaint(
        &mut self,
        size: (f32, f32),
        mut items: Vec<Repaint>,
    ) -> Result<Vec<DetachedObject>> {
        let count = items.len();
        // 临时页上按内容流序号排，导出的对象顺序就和它一致
        let mut order: Vec<usize> = (0..count).collect();
        order.sort_by_key(|&i| items[i].stream);
        let (lib, doc) = (self.lib, &self.doc);
        let bytes = doc.with_temp_page(size.0, size.1, |index, temp| {
            for (at, &i) in order.iter().enumerate() {
                temp.attach(&mut items[i].object, at)?;
            }
            temp.generate_content()?;
            let single = Document::create(lib)?;
            single.import_page(doc, index)?;
            single.save_to_vec(SaveFlags::NO_INCREMENTAL)
        })?;
        let inks: Vec<ObjectInks<'_>> = order
            .iter()
            .map(|&i| ObjectInks {
                fill: items[i].fill.as_ref().map(Dye::ink),
                stroke: items[i].stroke.as_ref().map(Dye::ink),
            })
            .collect();
        let streams: Vec<usize> = order.iter().map(|&i| items[i].stream).collect();
        let patched = write_inks(bytes, &inks, &streams).map_err(|_| unchangeable())?;
        let scratch = Document::load_bytes(self.lib, patched, None)?;
        let parsed = self.doc.take_objects(&scratch, 0)?;
        if parsed.len() != count {
            return Err(unchangeable());
        }
        let defined = items.iter().any(|item| {
            [&item.fill, &item.stroke]
                .into_iter()
                .flatten()
                .any(|dye| matches!(dye.space, DyeSpace::Defined(..)))
        });
        self.colors.copied_definitions |= defined;
        self.colors.wrote_other = true;
        let mut out: Vec<Option<DetachedObject>> = (0..count).map(|_| None).collect();
        for (&i, object) in order.iter().zip(parsed) {
            out[i] = Some(object);
        }
        out.into_iter()
            .collect::<Option<Vec<_>>>()
            .ok_or_else(unchangeable)
    }

    /// 做完这几步，页面和 `checks` 里要的一样就记成一步撤销；对不上全部撤回，文档和没改过一样。
    pub(super) fn commit_checked(
        &mut self,
        label: String,
        mut atoms: Vec<Atom>,
        checks: &[PageCheck],
    ) -> Result<Change> {
        let mut log = ChangeLog::default();
        // 同 [`Self::commit`]：改色的组件跟着重记校验值
        let restamp = self.restampable(&atoms);
        self.apply_all(&mut atoms, &mut log)?;
        let checked = checks.iter().try_fold(true, |ok, check| {
            Ok::<_, EditError>(ok && self.verify(check)?)
        });
        if !matches!(checked, Ok(true)) {
            self.run(&mut atoms, false, &mut ChangeLog::default())?;
            checked?;
            return Err(EditError::Argument(
                "改完对不上原来的样子，外观会变，没有改".to_owned(),
            ));
        }
        self.restamp(&restamp, &mut atoms);
        self.record(label, atoms);
        Ok(log.finish(self.version))
    }

    /// 改过的页：除了要改的颜色，什么都和原来一样，新颜色读出来就是要的。
    fn verify(&mut self, check: &PageCheck) -> Result<bool> {
        let Some((pdf, _, after)) = self.parse_page(check.page)? else {
            return Ok(false);
        };
        let before = &check.map;
        let added = after.objects.len().saturating_sub(before.objects.len());
        if added > 1 || after.objects.len() < before.objects.len() {
            return Ok(false);
        }
        // 内容流里的图形状态、剪切：和原来的比，要改的对象颜色空间、画法、线的参数另外核对
        let mut expected = before.clone();
        if added == 1
            && let Some(new) = after.objects.last()
        {
            expected.objects.push(new.clone());
        }
        for target in &check.targets {
            let (Some(want), Some(got)) = (
                expected.objects.get_mut(target.z),
                after.objects.get(target.z),
            ) else {
                return Ok(false);
            };
            want.fill_space.clone_from(&got.fill_space);
            want.stroke_space.clone_from(&got.stroke_space);
            want.detail = got.detail.clone();
            let (want, got) = (&mut want.params, &got.params);
            want.fill_alpha = got.fill_alpha;
            want.stroke_alpha = got.stroke_alpha;
            want.line_width = got.line_width;
            want.line_cap = got.line_cap;
            want.line_join = got.line_join;
            want.dash = got.dash.clone();
        }
        for &z in &check.others {
            if let (Some(want), Some(got)) = (expected.objects.get_mut(z), after.objects.get(z)) {
                want.clone_from(got);
            }
        }
        if compare_pages(&expected, &after) != Some(OpDiff::default()) {
            return Ok(false);
        }
        // 颜色
        for (z, got) in after.objects.iter().enumerate() {
            if check.others.contains(&z) {
                continue;
            }
            let (fill, stroke) = painted_keys(&pdf, got);
            let (want_fill, want_stroke) = match check.targets.iter().find(|t| t.z == z) {
                Some(target) => (target.fill.clone(), target.stroke.clone()),
                None => match before.objects.get(z) {
                    Some(object) => painted_keys(&check.pdf, object),
                    None => return Ok(false),
                },
            };
            if !same_color(want_fill.as_ref(), fill.as_ref())
                || !same_color(want_stroke.as_ref(), stroke.as_ref())
            {
                return Ok(false);
            }
        }
        // PDFium 读到的路径
        let page_obj = self.doc.keep_page(check.page)?;
        Ok(check.targets.iter().all(|target| {
            page_obj
                .object(target.z)
                .and_then(|object| shape_state(&object))
                .is_some_and(|got| same_shape(&target.shape, &got))
        }))
    }
}

fn unchangeable() -> EditError {
    EditError::Argument("这一页重新解析后对不上，改样式可能走样，不能改".to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn segment(kind: SegmentKind, x: f32, y: f32, close: bool) -> PathSegment {
        PathSegment { kind, x, y, close }
    }

    #[test]
    fn rectangles_written_as_re_compare_equal_to_the_way_they_were_drawn() {
        use SegmentKind::{LineTo, MoveTo};
        let drawn = canonical(&[
            segment(MoveTo, 0.0, 0.0, false),
            segment(LineTo, 0.0, 10.0, false),
            segment(LineTo, 20.0, 10.0, false),
            segment(LineTo, 20.0, 0.0, true),
        ]);
        let written = canonical(&[
            segment(MoveTo, 0.0, 0.0, false),
            segment(LineTo, 20.0, 0.0, false),
            segment(LineTo, 20.0, 10.0, false),
            segment(LineTo, 0.0, 10.0, false),
            segment(LineTo, 0.0, 0.0, true),
        ]);
        assert_eq!(drawn, written);
        let extra = canonical(&[
            segment(MoveTo, 0.0, 0.0, false),
            segment(LineTo, 10.0, 0.0, false),
            segment(LineTo, 20.0, 0.0, false),
            segment(LineTo, 20.0, 10.0, false),
            segment(LineTo, 0.0, 10.0, true),
        ]);
        assert_eq!(extra, written);
    }
}
