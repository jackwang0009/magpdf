//! 形状工具和路径外观（《接口协议》6.4 `obj.get` 的 `style`，6.5 `edit.insertShape`、`edit.setStyle`）。
//!
//! 画出来的是普通路径，不是组件：点按页面显示出来的样子算好，换到 PDF 用户空间直接写（对象矩阵是单位阵，
//! 存的线宽就是看到的线宽），加一个 `/MagShape` 标记（写法同 `/MagImage`），存盘重开还认得是画的。
//!
//! 缩放画的图形时不乘矩阵（线会跟着变粗、虚线变稀、圆点压扁）：按变换后的点重新生成一条路径换上去
//! （[`Atom::Reshape`]），颜色、线宽、线型、不透明度照搬（RGB 以外的颜色经 [`repaint`](super::repaint) 写
//! 回去）。纯平移、旋转，带剪切的，带了照搬不了的状态（图案、混合模式、叠印……）的，和文件里原有的路径
//! 一样乘矩阵。
//!
//! 改样式（含路径的填充色）：从同一页的第二份解析里取同一个对象，在它上面改，走 [`Atom::Replace`]：原对象
//! 整个留在撤销记录里，撤销逐位还原（CMYK、专色、图案、剪切、图形状态字典都不动）。要写 RGB 以外的颜色
//! 时改好的副本再经 [`repaint`](super::repaint) 重新解析一遍，改完核对。
//!
//! 线宽对外一律是页面上看到的粗细：路径自己带缩放过的矩阵时按 [`width_scale`] 折算。

use std::collections::{BTreeMap, BTreeSet, HashMap};

use magpdf_content::map::{MappedObject, PageMap, PaintColor, PaintSpace};
use magpdf_content::pdf::pages::Contents;
use magpdf_ipc::messages::{Color, LINE_WIDTH_MAX_PT, LINE_WIDTH_MIN_PT, LineDash, ShapeKind};
use pdfium_sys::{
    DetachedObject, FillMode, LineCap, Matrix, ObjectKind, Page, PageGeometry, PageObject,
    PathSegment, Rect, Rgba, SegmentKind,
};

use super::colors::{Dye, Paint, Source, painted};
use super::repaint::{
    ColorKey, PageCheck, Repaint, Target, direct_gstates, key_of, key_of_dye, shape_state,
};
use super::{
    Atom, Change, EditError, KEPT_PAGES, ObjectId, Result, Session, page_ids, page_shape,
    same_shapes,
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
const PATTERN: &str = "这个对象用的是图案或者认不出的颜色，改不透明度会把颜色换掉，所以不能改";
const RGB_ONLY_PAGE: &str = "这一页的内容解释不全，只能画 RGB 颜色的形状";

/// 要画的形状（`edit.insertShape`）。`from`、`to` 是页面显示坐标（左上角原点、y 向下，pt）。
#[derive(Debug, Clone, PartialEq)]
pub struct ShapeSpec {
    pub kind: ShapeKind,
    /// 直线是一头，别的是外框的一个角
    pub from: (f32, f32),
    /// 直线是另一头，别的是外框的对角
    pub to: (f32, f32),
    /// 圆角半径（pt），只有圆角矩形用；超过短边一半按一半算
    pub radius: f32,
    pub fill: Option<Paint>,
    pub stroke: Option<Paint>,
    /// 线宽（pt）
    pub line_width: f32,
    pub dash: LineDash,
    /// 0–1，填充和描边一起
    pub opacity: f32,
}

/// `edit.setStyle` 里只对路径的几样改动。填充色另走 [`Session::set_fill_paint`]，不透明度走
/// [`Session::set_opacity`]。
#[derive(Debug, Clone, PartialEq)]
pub enum PathStyle {
    /// 描边色；原来不描边的开始描边
    Stroke(Paint),
    NoFill,
    NoStroke,
    /// 页面上看到的线宽（pt）
    LineWidth(f32),
    Dash(LineDash),
}

/// 走“换上改好的副本”这条路的改动。
#[derive(Debug, Clone, PartialEq)]
pub(super) enum Restyle {
    Fill(Paint),
    Path(PathStyle),
    Opacity(f32),
}

impl Restyle {
    /// 要写进内容流的那种颜色（RGB 以外的）。
    fn other(&self) -> Option<&Color> {
        match self {
            Self::Fill(Paint::Other(color))
            | Self::Path(PathStyle::Stroke(Paint::Other(color))) => Some(color),
            _ => None,
        }
    }

    /// RGB 以外的颜色换成看到的颜色：先照 RGB 改好别的样子，再写进原来的颜色空间。
    fn seen(&self, rgb: [u8; 3]) -> Self {
        match self {
            Self::Fill(_) => Self::Fill(Paint::Rgb(rgb)),
            Self::Path(PathStyle::Stroke(_)) => Self::Path(PathStyle::Stroke(Paint::Rgb(rgb))),
            other => other.clone(),
        }
    }

    fn label(&self) -> &'static str {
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
        self.writable(page)?;
        let label = match spec.kind {
            ShapeKind::Rect => "画矩形",
            ShapeKind::RoundRect => "画圆角矩形",
            ShapeKind::Ellipse => "画椭圆",
            ShapeKind::Line => "画直线",
        };
        let other = |paint: &Option<Paint>| matches!(paint, Some(Paint::Other(_)));
        if !other(&spec.fill) && !other(&spec.stroke) {
            return self.place_object(page, label.to_owned(), Vec::new(), |page_obj| {
                shape_object(page, page_obj, spec)
            });
        }
        self.insert_repainted(page, spec, label.to_owned())
    }

    /// 填充或者描边不是 RGB 的形状：先照看到的颜色画好，重新解析成要的颜色空间再放到最上面。
    fn insert_repainted(
        &mut self,
        page: usize,
        spec: &ShapeSpec,
        label: String,
    ) -> Result<(ObjectId, Change)> {
        // 直线只描边
        let fill = spec.fill.as_ref().filter(|_| spec.kind != ShapeKind::Line);
        let (fill_rgb, fill_dye) = self.shape_paint(fill)?;
        let (stroke_rgb, stroke_dye) = self.shape_paint(spec.stroke.as_ref())?;
        let placeholder = ShapeSpec {
            fill: fill_rgb.map(Paint::Rgb),
            stroke: stroke_rgb.map(Paint::Rgb),
            ..spec.clone()
        };
        self.doc.release_pages(KEPT_PAGES);
        let Some((pdf, info, map)) = self.parse_page(page)? else {
            return Err(argument(RGB_ONLY_PAGE));
        };
        let (object, size) = {
            let page_obj = self.doc.keep_page(page)?;
            let object = shape_object(page, &page_obj, &placeholder)?;
            (object, (page_obj.width(), page_obj.height()))
        };
        let shape = shape_state(&object.as_object()).ok_or_else(|| argument(UNCHANGEABLE))?;
        // 放在新的一条内容流里，画在最上面，原来的内容流一条不动
        let stream = match &info.contents {
            Contents::None => 0,
            Contents::Single(_) => 1,
            Contents::Array(items) => items.len(),
        };
        let item = Repaint {
            object,
            fill: fill_dye.clone(),
            stroke: stroke_dye.clone(),
            stream,
        };
        let object = self
            .repaint(size, vec![item])?
            .pop()
            .ok_or_else(|| argument(UNCHANGEABLE))?;
        let (filled, stroked) = painted(&object.as_object());
        let want = |used: bool, rgb: Option<[u8; 3]>, dye: &Option<Dye>| {
            let rgb_key = |[r, g, b]: [u8; 3]| {
                let part = |v: u8| f32::from(v) / 255.0;
                key_of(&pdf, &PaintColor::rgb(part(r), part(g), part(b)))
            };
            used.then(|| dye.as_ref().map(key_of_dye).or_else(|| rgb.map(rgb_key)))
                .flatten()
        };
        let target = Target {
            z: map.objects.len(),
            shape,
            fill: want(filled, fill_rgb, &fill_dye),
            stroke: want(stroked, stroke_rgb, &stroke_dye),
        };
        let count = map.objects.len();
        let _ = page_ids(&mut self.ids, &mut self.next_id, page, count);
        self.next_id += 1;
        let id = ObjectId(self.next_id);
        let atoms = vec![Atom::Insert {
            id,
            slot: (page, count),
            object: Some(object),
        }];
        self.created.insert(id);
        let check = PageCheck {
            page,
            pdf,
            map,
            targets: vec![target],
            others: Vec::new(),
        };
        match self.commit_checked(label, atoms, &[check]) {
            Ok(change) => Ok((id, change)),
            Err(error) => {
                self.created.remove(&id);
                Err(error)
            }
        }
    }

    /// 画形状的一样颜色：画的时候先用什么 RGB，之后要写成什么。
    fn shape_paint(&mut self, paint: Option<&Paint>) -> Result<(Option<[u8; 3]>, Option<Dye>)> {
        Ok(match paint {
            None => (None, None),
            Some(Paint::Rgb(rgb)) => (Some(*rgb), None),
            Some(Paint::Other(color)) => {
                let dye = self.colors.dye(color)?;
                (Some(self.seen_rgb(&dye)?), Some(dye))
            }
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
    /// 改填充色时别的对象（文字、组件……）照原来的办法改颜色（只能记 RGB，别的颜色换成看到的颜色）。
    pub(super) fn restyle(&mut self, ids: &[ObjectId], what: Restyle) -> Result<Change> {
        // 太新的组件不能改样子（《私有数据格式》第 8 节）
        self.ensure_not_too_new(ids)?;
        let targets = self.targets(ids)?;
        // 颜色先核对、算出看起来的样子，再动手
        let dye = match what.other() {
            Some(color) => {
                let dye = self.colors.dye(color)?;
                Some((self.seen_rgb(&dye)?, dye))
            }
            None => None,
        };
        let what = match &dye {
            Some((rgb, _)) => what.seen(*rgb),
            None => what,
        };
        let dye = dye.map(|(_, dye)| dye);
        // 先把能不能改都查过，再动手
        let mut atoms = Vec::with_capacity(targets.len());
        let mut copies: BTreeMap<usize, Vec<(usize, ObjectId)>> = BTreeMap::new();
        let mut others: BTreeMap<usize, Vec<(usize, ObjectId, ObjectKind)>> = BTreeMap::new();
        for &id in &targets {
            let (page, z) = self.locate(id)?;
            let page_obj = self.doc.keep_page(page)?;
            let object = page_obj.object(z).ok_or(EditError::NoObject(id))?;
            if !is_plain_path(&object) {
                if !matches!(what, Restyle::Fill(Paint::Rgb(_))) {
                    return Err(argument(NOT_PATH));
                }
                others.entry(page).or_default().push((z, id, object.kind()));
                continue;
            }
            let (fill, stroked) = object.path_modes().ok_or(pdfium_sys::Error::PageObject)?;
            match &what {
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
        let opacity = matches!(what, Restyle::Opacity(_));
        let recolored = if opacity {
            self.opacity_repaints(&copies)?
        } else if dye.is_some() {
            copies.keys().copied().collect()
        } else {
            BTreeSet::new()
        };
        if let Restyle::Fill(Paint::Rgb(rgb)) = what {
            for (&page, list) in &others {
                self.fill_others(page, list, rgb, &mut atoms)?;
            }
        }
        let mut checks = Vec::new();
        for (page, mut list) in copies {
            // 从上往下摘：摘掉一个，它下面的序号不变
            list.sort_unstable_by_key(|&(z, _)| std::cmp::Reverse(z));
            if recolored.contains(&page) {
                let mut check =
                    self.restyle_repainted(page, &list, &what, dye.as_ref(), &mut atoms)?;
                check.others = others
                    .get(&page)
                    .map(|list| list.iter().map(|&(z, ..)| z).collect())
                    .unwrap_or_default();
                checks.push(check);
                continue;
            }
            let live = page_shape(&self.doc.keep_page(page)?);
            let fresh = self.doc.load_page(page)?;
            if !same_shapes(&page_shape(&fresh), &live) {
                return Err(argument(UNCHANGEABLE));
            }
            for (z, id) in list {
                let copy = fresh.detach_at(z)?;
                apply_style(&copy.as_object(), &what)?;
                atoms.push(Atom::Replace {
                    id,
                    spare: Some(copy),
                });
            }
        }
        let label = what.label().replace("{n}", &atoms.len().to_string());
        self.commit_checked(label, atoms, &checks)
    }

    /// 路径以外的对象改填充色：照原来的办法用 PDFium 设 RGB（撤销时设回原来的）。文字原来的颜色用 8 位
    /// RGB 记不下来的（CMYK、专色、带小数的灰度……），改成换上改好的副本，撤销才换得回原样。
    fn fill_others(
        &mut self,
        page: usize,
        list: &[(usize, ObjectId, ObjectKind)],
        [r, g, b]: [u8; 3],
        atoms: &mut Vec<Atom>,
    ) -> Result<()> {
        let parsed = if list.iter().any(|&(.., kind)| kind == ObjectKind::Text) {
            self.parse_page(page)?
        } else {
            None
        };
        let mut copies = Vec::new();
        for &(z, id, kind) in list {
            let kept = parsed
                .as_ref()
                .and_then(|(_, _, map)| map.objects.get(z))
                .is_some_and(|object| in_rgb_bytes(&object.fill_color));
            if kind == ObjectKind::Text && !kept {
                copies.push((z, id));
            } else {
                atoms.push(Atom::Fill {
                    id,
                    before: None,
                    after: Rgba { r, g, b, a: 255 },
                    keep_alpha: true,
                });
            }
        }
        if copies.is_empty() {
            return Ok(());
        }
        let live = page_shape(&self.doc.keep_page(page)?);
        let fresh = self.doc.load_page(page)?;
        if !same_shapes(&page_shape(&fresh), &live) {
            return Err(argument(UNCHANGEABLE));
        }
        copies.sort_unstable_by_key(|&(z, _)| std::cmp::Reverse(z));
        for (z, id) in copies {
            let copy = fresh.detach_at(z)?;
            let object = copy.as_object();
            let a = object.fill_color().map_or(255, |color| color.a);
            object.set_fill_color(Rgba { r, g, b, a })?;
            atoms.push(Atom::Replace {
                id,
                spare: Some(copy),
            });
        }
        Ok(())
    }

    /// 改不透明度只能用 PDFium 设颜色的接口，连颜色一起换成 DeviceRGB：用别的颜色空间的页要重新解析、
    /// 把原来的颜色写回去。图案、认不出的颜色写不回去，整条拒绝。返回要重新解析的页。
    fn opacity_repaints(
        &mut self,
        targets: &BTreeMap<usize, Vec<(usize, ObjectId)>>,
    ) -> Result<BTreeSet<usize>> {
        let mut repaint = BTreeSet::new();
        for (&page, list) in targets {
            let (pdf, _, map) = self
                .parse_page(page)?
                .ok_or_else(|| argument(UNCHANGEABLE))?;
            for &(z, _) in list {
                let object = map.objects.get(z).ok_or_else(|| argument(UNCHANGEABLE))?;
                let (fill, stroke) = object.painted_colors();
                for color in [fill, stroke].into_iter().flatten() {
                    if !matches!(self.colors.source(&pdf, color), Source::Dye(_)) {
                        return Err(argument(PATTERN));
                    }
                }
                if !all_rgb(object) {
                    repaint.insert(page);
                }
            }
        }
        Ok(repaint)
    }

    /// 这一页上要写 RGB 以外颜色的路径：照改好别的样子，重新解析出带着要的颜色的对象，记下改完应有的样子。
    /// `list` 按序号从大到小。
    fn restyle_repainted(
        &mut self,
        page: usize,
        list: &[(usize, ObjectId)],
        what: &Restyle,
        dye: Option<&Dye>,
        atoms: &mut Vec<Atom>,
    ) -> Result<PageCheck> {
        let (pdf, info, map) = self
            .parse_page(page)?
            .ok_or_else(|| argument(UNCHANGEABLE))?;
        let direct = direct_gstates(&pdf, &info);
        let live = page_shape(&self.doc.keep_page(page)?);
        let fresh = self.doc.load_page(page)?;
        if !same_shapes(&page_shape(&fresh), &live) {
            return Err(argument(UNCHANGEABLE));
        }
        let opacity = matches!(what, Restyle::Opacity(_));
        let set_fill = matches!(what, Restyle::Fill(_));
        let set_stroke = matches!(what, Restyle::Path(PathStyle::Stroke(_)));
        let mut items = Vec::with_capacity(list.len());
        let mut wants = Vec::with_capacity(list.len());
        for &(z, id) in list {
            let before = map.objects.get(z).ok_or_else(|| argument(UNCHANGEABLE))?;
            let stream = stream_of(&map, before)?;
            let copy = if direct {
                let copy = self.doc.clone_object(page, z)?;
                if copy.as_object().kind() != ObjectKind::Path {
                    return Err(argument(UNCHANGEABLE));
                }
                copy
            } else {
                fresh.detach_at(z)?
            };
            apply_style(&copy.as_object(), what)?;
            let shape = shape_state(&copy.as_object()).ok_or_else(|| argument(UNCHANGEABLE))?;
            let (filled, stroked) = painted(&copy.as_object());
            // 一样颜色：要写进内容流的是什么、改完应该是什么
            let mut side = |used: bool,
                            set: bool,
                            original: &PaintColor|
             -> Result<(Option<Dye>, Option<ColorKey>)> {
                if !used {
                    return Ok((None, None));
                }
                if set && let Some(dye) = dye {
                    return Ok((Some(dye.clone()), Some(key_of_dye(dye))));
                }
                // 改不透明度时设颜色的接口把颜色换成了 RGB（连分量都舍入过），原样写回去
                let write = if opacity {
                    match self.colors.source(&pdf, original) {
                        Source::Dye(dye) => Some(dye),
                        _ => return Err(argument(PATTERN)),
                    }
                } else {
                    None
                };
                Ok((write, Some(key_of(&pdf, original))))
            };
            let (fill, want_fill) = side(filled, set_fill, &before.fill_color)?;
            let (stroke, want_stroke) = side(stroked, set_stroke, &before.stroke_color)?;
            items.push(Repaint {
                object: copy,
                fill,
                stroke,
                stream,
            });
            wants.push((
                id,
                Target {
                    z,
                    shape,
                    fill: want_fill,
                    stroke: want_stroke,
                },
            ));
        }
        let size = {
            let page_obj = self.doc.keep_page(page)?;
            (page_obj.width(), page_obj.height())
        };
        drop(fresh);
        let objects = self.repaint(size, items)?;
        // 按页面资源名字写的标记内容经过临时页会丢，从原来的对象接回来。接页面上现有对象身上的同一项，和旁边
        // 照旧写成一段
        let original = self.doc.keep_page(page)?;
        let mut targets = Vec::with_capacity(wants.len());
        for (object, (id, target)) in objects.into_iter().zip(wants) {
            let source = original
                .object(target.z)
                .ok_or(pdfium_sys::Error::PageObject)?;
            object.as_object().copy_marks_from(&source)?;
            atoms.push(Atom::Replace {
                id,
                spare: Some(object),
            });
            targets.push(target);
        }
        Ok(PageCheck {
            page,
            pdf,
            map,
            targets,
            others: Vec::new(),
        })
    }

    /// 缩放时要重新生成的画的图形（带 `/MagShape`、没有剪切、状态照搬得了的路径）：编号到换上去的新路径。
    /// `moves` 是每个对象要乘的矩阵，长度不变的（平移、旋转、镜像）直接乘，不在这里管。画的颜色逐个看内容流：
    /// RGB 以外的照原样写回去。页面解释不下去时，只有本次画的、本次没写过别的颜色的还能重新生成。同一页只解析
    /// 一次。
    pub(super) fn rebuilt_shapes(
        &mut self,
        moves: &[(ObjectId, Matrix)],
    ) -> Result<HashMap<ObjectId, DetachedObject>> {
        let mut candidates: BTreeMap<usize, Vec<(usize, ObjectId, Matrix)>> = BTreeMap::new();
        for &(id, matrix) in moves {
            if keeps_lengths(matrix) {
                continue;
            }
            let (page, z) = self.locate(id)?;
            let page_obj = self.doc.keep_page(page)?;
            let object = page_obj.object(z).ok_or(EditError::NoObject(id))?;
            if object.kind() == ObjectKind::Path
                && object.has_mark(SHAPE_MARK)
                && object.clip_path_count() == 0
            {
                candidates.entry(page).or_default().push((z, id, matrix));
            }
        }
        let mut shapes = HashMap::new();
        for (page, list) in candidates {
            // 本次画的、本次又没写过别的颜色的一定是 RGB，不用解析整页
            let parsed = if !self.colors.wrote_other
                && list.iter().all(|(_, id, _)| self.created.contains(id))
            {
                None
            } else {
                self.parse_page(page)?
            };
            let mut repainted = Vec::new();
            for (z, id, matrix) in list {
                let before = parsed.as_ref().and_then(|(_, _, map)| map.objects.get(z));
                let copies = match before {
                    Some(before) => copyable(before),
                    None => self.created.contains(&id) && !self.colors.wrote_other,
                };
                if !copies {
                    continue;
                }
                let page_obj = self.doc.keep_page(page)?;
                let object = page_obj.object(z).ok_or(EditError::NoObject(id))?;
                let Some(shape) = rebuild(&object, matrix)? else {
                    continue;
                };
                let (Some((pdf, _, map)), Some(before)) = (&parsed, before) else {
                    shapes.insert(id, shape);
                    continue;
                };
                if all_rgb(before) {
                    shapes.insert(id, shape);
                    continue;
                }
                // 新路径设的是 RGB：原来的颜色写回去
                let (fill, stroke) = before.painted_colors();
                let dyes = [fill, stroke].map(|color| {
                    color.map(|color| match self.colors.source(pdf, color) {
                        Source::Dye(dye) => Some(dye),
                        _ => None,
                    })
                });
                if dyes.iter().any(|dye| matches!(dye, Some(None))) {
                    continue;
                }
                let [fill, stroke] = dyes.map(Option::flatten);
                let stream = stream_of(map, before)?;
                repainted.push((
                    id,
                    z,
                    Repaint {
                        object: shape,
                        fill,
                        stroke,
                        stream,
                    },
                ));
            }
            if repainted.is_empty() {
                continue;
            }
            let size = {
                let page_obj = self.doc.keep_page(page)?;
                (page_obj.width(), page_obj.height())
            };
            let mut names = Vec::with_capacity(repainted.len());
            let items = repainted
                .into_iter()
                .map(|(id, z, item)| {
                    names.push((id, z));
                    item
                })
                .collect();
            let objects = self.repaint(size, items)?;
            let original = self.doc.keep_page(page)?;
            for (object, (id, z)) in objects.into_iter().zip(names) {
                let source = original.object(z).ok_or(pdfium_sys::Error::PageObject)?;
                object.as_object().copy_marks_from(&source)?;
                shapes.insert(id, object);
            }
        }
        Ok(shapes)
    }
}

/// 这个颜色用 PDFium 的 8 位 RGB 接口设得回原样。
fn in_rgb_bytes(color: &PaintColor) -> bool {
    color.space == PaintSpace::Rgb
        && color
            .components
            .iter()
            .all(|&c| ((c * 255.0).round() / 255.0 - c).abs() < 1e-6)
}

/// 画出来的颜色都是 DeviceRGB：PDFium 设颜色的接口写出来的就是它。
fn all_rgb(object: &MappedObject) -> bool {
    let (fill, stroke) = object.painted_spaces();
    [fill, stroke]
        .into_iter()
        .flatten()
        .all(|space| space == "DeviceRGB")
}

/// 这个对象写在第几条内容流里。
fn stream_of(map: &PageMap, object: &MappedObject) -> Result<usize> {
    object
        .op
        .end
        .checked_sub(1)
        .and_then(|at| map.content.segment_of(at))
        .ok_or_else(|| argument(UNCHANGEABLE))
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
    let fill = spec.fill.as_ref().filter(|_| spec.kind != ShapeKind::Line);
    let fill_mode = if fill.is_some() {
        FillMode::Winding
    } else {
        FillMode::None
    };
    object.set_draw_mode(fill_mode, spec.stroke.is_some())?;
    let alpha = alpha_byte(spec.opacity);
    // 别的颜色空间的由调用方换成看到的颜色再传进来
    let rgba = |paint: &Paint| match *paint {
        Paint::Rgb([r, g, b]) => Ok(Rgba { r, g, b, a: alpha }),
        Paint::Other(_) => Err(argument(UNCHANGEABLE)),
    };
    if let Some(fill) = fill {
        object.set_fill_color(rgba(fill)?)?;
    }
    // 不描边时也记下线宽：以后加描边就用它
    object.set_stroke_width(spec.line_width)?;
    if let Some(stroke) = &spec.stroke {
        object.set_stroke_color(rgba(stroke)?)?;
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

/// 把改动做到路径对象上（从第二份解析里取出来、还没插回页面的那一个）。RGB 以外的颜色先换成看到的颜色
/// （[`Restyle::seen`]），原来的颜色空间之后由 [`repaint`](super::repaint) 写进去。
fn apply_style(object: &PageObject<'_>, what: &Restyle) -> Result<()> {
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
    match *what {
        Restyle::Fill(Paint::Rgb([r, g, b])) => {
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
        Restyle::Fill(Paint::Other(_)) | Restyle::Path(PathStyle::Stroke(Paint::Other(_))) => {
            return Err(argument(UNCHANGEABLE));
        }
        Restyle::Path(PathStyle::Stroke(Paint::Rgb([r, g, b]))) => {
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

/// 重新生成时照搬得了的状态：画出来的颜色不是图案、认得出（RGB 以外的另写回去），没有混合模式、软蒙版、
/// 叠印这些图形状态字典里的东西，斜接限制是默认值，没有文字剪切。画出来的图形本来就是这样；不是的是别的
/// 软件改过的。
fn copyable(object: &MappedObject) -> bool {
    let (fill, stroke) = object.painted_colors();
    let params = &object.params;
    [fill, stroke].into_iter().flatten().all(|color| {
        !matches!(
            color.space,
            PaintSpace::Pattern { .. } | PaintSpace::Unknown
        )
    }) && params.blend == b"Normal"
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
