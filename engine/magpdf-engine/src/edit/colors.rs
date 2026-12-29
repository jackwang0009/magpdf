//! 颜色面板和吸管要的东西（《接口协议》`color.*`）：对象原来的颜色（连色彩空间）、文档里用到的颜色、
//! 吸管、某种颜色看起来什么样；以及 `edit.setStyle`、`edit.insertShape` 收进来的颜色怎么核对。
//!
//! 原来的颜色按页面内容流解释出来（[`magpdf_content::map`]）。“看到的颜色”一律问 PDFium：页面上的对象直接
//! 读它的填充色、描边色；单独一种颜色画在只有一个小方块的草稿页上读。
//!
//! 文件里定义的颜色空间（专色、DeviceN、ICC……）在会话里登记一份独立的副本（连它引用的对象），给它一个
//! 编号：同样内容的只有一个编号，用它的对象删掉、改色之后照样能用。引用成环、太大（超过
//! [`Limits::COLOR_SPACE`]：512 个对象、32 层、8 MiB）、PDFium 加载不了的不登记，这种颜色按看到的 RGB 给。

use std::cell::RefCell;
use std::collections::{BTreeSet, HashMap};
use std::sync::Arc;

use magpdf_content::PdfDocument;
use magpdf_content::content::Content;
use magpdf_content::content::parser::{Element, StreamParser, name_decode};
use magpdf_content::map::resources::{SpaceInfo, SpaceKind, space_info};
use magpdf_content::map::{
    DocResources, MappedObject, ObjKind, PageMap, PaintColor, PaintSpace, map_form_content,
    map_page,
};
use magpdf_content::pdf::closure::{Closure, Limits};
use magpdf_content::pdf::object::{PdfDict, PdfObject, PdfStreamRef};
use magpdf_content::pdf::pages::{PageInfo, walk_pages};
use magpdf_content::rewrite::{Ink, InkColor, ObjectInks, probe_page, write_inks};
use magpdf_ipc::messages::{
    Color, ColorSpace, NamedSpace, NamedSpaceKind, ObjectColors, PAGE_COLORS_MAX, PickSource,
    PickedColor, Swatch, UsedColor,
};
use pdfium_sys::{
    Bitmap, Document, LayerFilter, Matrix, ObjectKind, Page, PageGeometry, PageObject, PageSurface,
    PixelRect, RenderFlags, Rgba, TextRenderMode, draw_over, render_rect, render_rect_filtered,
};

use super::{EditError, KEPT_PAGES, ObjectId, Result, Session, page_ids};
use crate::overlay::is_backdrop;

/// 吸管按多大的缩放取色，上限（设备像素 / pt）。
const PICK_SCALE_MAX: f32 = 200.0;
/// 看到的颜色和对象的颜色每个通道差这么多以内算同一个。
const PICK_TOLERANCE: u8 = 2;
/// 最近解释过的页留几页。
const SCAN_PAGES: usize = 4;
/// 记着的“看起来什么样”最多这么多条。
const PROBE_CACHE_MAX: usize = 4096;
/// 内容组里的内容组最多往里看几层。
const FORM_DEPTH_MAX: usize = 8;

const WHITE: u32 = 0xFFFF_FFFF;
const CLEAR: u32 = 0;

/// 要写到对象上的颜色（`edit.setStyle`、`edit.insertShape`）。
#[derive(Debug, Clone, PartialEq)]
pub enum Paint {
    /// DeviceRGB，走 PDFium 的接口设。
    Rgb([u8; 3]),
    /// 别的颜色空间：灰度、CMYK、文件里定义的（专色等），写进内容流。
    Other(Color),
}

impl From<[u8; 3]> for Paint {
    fn from(rgb: [u8; 3]) -> Self {
        Self::Rgb(rgb)
    }
}

/// 核对过的颜色：颜色空间和分量。
#[derive(Debug, Clone)]
pub(super) struct Dye {
    pub space: DyeSpace,
    pub components: Vec<f32>,
}

#[derive(Debug, Clone)]
pub(super) enum DyeSpace {
    Gray,
    Rgb,
    Cmyk,
    /// 登记过的颜色空间和它的编号。
    Defined(u32, Arc<Registered>),
}

/// 登记过的一个颜色空间。
#[derive(Debug)]
pub(super) struct Registered {
    pub closure: Closure,
    info: SpaceInfo,
}

impl Dye {
    pub(super) fn ink(&self) -> InkColor<'_> {
        InkColor {
            ink: match &self.space {
                DyeSpace::Gray => Ink::Gray,
                DyeSpace::Rgb => Ink::Rgb,
                DyeSpace::Cmyk => Ink::Cmyk,
                DyeSpace::Defined(_, space) => Ink::Defined(&space.closure),
            },
            components: self.components.clone(),
        }
    }

    /// 协议里的写法：分量收进允许的范围。
    fn color(&self) -> Color {
        let (space, id) = match &self.space {
            DyeSpace::Gray => (ColorSpace::Gray, None),
            DyeSpace::Rgb => (ColorSpace::Rgb, None),
            DyeSpace::Cmyk => (ColorSpace::Cmyk, None),
            DyeSpace::Defined(id, _) => (ColorSpace::Named, Some(*id)),
        };
        let components = self
            .components
            .iter()
            .enumerate()
            .map(|(i, &c)| {
                let (low, high) = self.range(i);
                if c.is_finite() {
                    c.clamp(low, high)
                } else {
                    low
                }
            })
            .collect();
        Color {
            space,
            components,
            id,
        }
    }

    fn range(&self, component: usize) -> (f32, f32) {
        match &self.space {
            DyeSpace::Defined(_, space) => space
                .info
                .ranges
                .get(component)
                .copied()
                .unwrap_or((0.0, 1.0)),
            _ => (0.0, 1.0),
        }
    }

    fn named(&self) -> Option<NamedSpace> {
        let DyeSpace::Defined(_, space) = &self.space else {
            return None;
        };
        let kind = match space.info.kind {
            SpaceKind::Separation => NamedSpaceKind::Separation,
            SpaceKind::DeviceN => NamedSpaceKind::DeviceN,
            SpaceKind::Icc => NamedSpaceKind::Icc,
            SpaceKind::Lab => NamedSpaceKind::Lab,
            SpaceKind::Calibrated => NamedSpaceKind::Calibrated,
            SpaceKind::Indexed => NamedSpaceKind::Indexed,
        };
        let colorants = space
            .info
            .colorants
            .iter()
            .map(|name| String::from_utf8_lossy(name).into_owned())
            .collect();
        Some(NamedSpace { kind, colorants })
    }

    fn swatch(&self, rgb: [u8; 3]) -> Swatch {
        Swatch {
            color: self.color(),
            rgb,
            named: self.named(),
        }
    }
}

fn rgb_swatch(rgb: [u8; 3]) -> Swatch {
    Swatch {
        color: Color {
            space: ColorSpace::Rgb,
            components: rgb.iter().map(|&c| f32::from(c) / 255.0).collect(),
            id: None,
        },
        rgb,
        named: None,
    }
}

fn rgb_of(color: Rgba) -> [u8; 3] {
    [color.r, color.g, color.b]
}

/// 对象画的时候用的颜色（按内容流解释）。
#[derive(Debug, Clone)]
pub(super) enum Source {
    Dye(Dye),
    /// 颜色空间登记不了（或者认不出）：按看到的 RGB 给。
    Unregistered,
    Pattern,
}

/// 一页按内容流解释出来的颜色。
#[derive(Debug)]
pub(super) struct Scan {
    revision: u64,
    /// 下标和页面对象一一对应：[填充, 描边]。解释不下去时是 `None`。
    objects: Option<Vec<[Source; 2]>>,
    /// 内容组（Form）里的路径、文字画出来用的颜色，连它们在页面上是第几个对象。
    inside_forms: Vec<(usize, Dye)>,
}

impl Scan {
    fn source(&self, z: usize, side: usize) -> Option<&Source> {
        self.objects.as_ref()?.get(z)?.get(side)
    }
}

/// 登记过的颜色空间，编号从 1 起。
#[derive(Debug, Default)]
struct Registry {
    spaces: Vec<Arc<Registered>>,
    ids: HashMap<Vec<u8>, u32>,
}

impl Registry {
    fn get(&self, id: u32) -> Option<Arc<Registered>> {
        let index = usize::try_from(id).ok()?.checked_sub(1)?;
        self.spaces.get(index).cloned()
    }

    /// `entry` 是内容流里 `cs` 用到的资源条目；返回它的编号。
    fn register(&mut self, pdf: &PdfDocument, entry: &PdfObject) -> Option<(u32, Arc<Registered>)> {
        let closure = Closure::copy(pdf, entry, Limits::COLOR_SPACE)?;
        if let Some(&id) = self.ids.get(closure.key()) {
            return Some((id, self.get(id)?));
        }
        let info = space_info(pdf, &pdf.deref(entry)?)?;
        let id = u32::try_from(self.spaces.len() + 1).ok()?;
        self.ids.insert(closure.key().to_vec(), id);
        let space = Arc::new(Registered { closure, info });
        self.spaces.push(Arc::clone(&space));
        Some((id, space))
    }
}

/// 会话里和颜色有关的状态。
#[derive(Debug, Default)]
pub(super) struct ColorState {
    registry: Registry,
    /// (颜色空间, 分量) → 看到的颜色。
    probes: HashMap<(u32, Vec<u32>), [u8; 3]>,
    /// 最近解释过的几页。
    scans: Vec<(usize, Arc<Scan>)>,
    /// `color.document` 算过的页：页 → (那时改过几次, 结果)。
    documents: HashMap<usize, (u64, Vec<UsedColor>)>,
    /// 每一页的内容改过几次。
    revisions: RefCell<HashMap<usize, u64>>,
    /// 写过文件里定义的颜色空间：复制出来的定义存盘时要并起来。
    pub copied_definitions: bool,
    /// 本次会话写过 RGB 以外的颜色：本次画的图形不一定还是 RGB 的。
    pub wrote_other: bool,
}

impl ColorState {
    /// 这一页的内容改了。
    pub(super) fn touch(&self, page: usize) {
        *self.revisions.borrow_mut().entry(page).or_default() += 1;
    }

    /// 这一页的内容改过几次，按页记的解析结果照它认旧的还能不能用。
    pub(super) fn revision(&self, page: usize) -> u64 {
        self.revisions.borrow().get(&page).copied().unwrap_or(0)
    }

    /// 核对收进来的颜色。
    pub(super) fn dye(&self, color: &Color) -> Result<Dye> {
        let components = color.components.clone();
        if components.iter().any(|c| !c.is_finite()) {
            return Err(argument("颜色分量要是数"));
        }
        let (space, count) = match color.space {
            ColorSpace::Gray => (DyeSpace::Gray, 1),
            ColorSpace::Rgb => (DyeSpace::Rgb, 3),
            ColorSpace::Cmyk => (DyeSpace::Cmyk, 4),
            ColorSpace::Named => {
                let id = color
                    .id
                    .ok_or_else(|| argument("named 颜色要给颜色空间的编号"))?;
                let space = self
                    .registry
                    .get(id)
                    .ok_or_else(|| argument("不认识的颜色空间编号"))?;
                let count = space.info.ranges.len();
                (DyeSpace::Defined(id, space), count)
            }
        };
        if color.space != ColorSpace::Named && color.id.is_some() {
            return Err(argument("只有 named 颜色能带颜色空间编号"));
        }
        if components.len() != count {
            return Err(argument(format!("这种颜色要有 {count} 个分量")));
        }
        let dye = Dye { space, components };
        for (i, &c) in dye.components.iter().enumerate() {
            let (low, high) = dye.range(i);
            if !(low - 1e-6..=high + 1e-6).contains(&c) {
                return Err(argument(format!("颜色分量要在 {low} 到 {high} 之间")));
            }
        }
        Ok(dye)
    }

    /// 内容流里解释出来的颜色（`pdf` 是解释时读的那份）。
    pub(super) fn source(&mut self, pdf: &PdfDocument, paint: &PaintColor) -> Source {
        let space = match &paint.space {
            PaintSpace::Gray => DyeSpace::Gray,
            PaintSpace::Rgb => DyeSpace::Rgb,
            PaintSpace::Cmyk => DyeSpace::Cmyk,
            PaintSpace::Defined(entry) => match self.registry.register(pdf, entry) {
                Some((id, space)) => DyeSpace::Defined(id, space),
                None => return Source::Unregistered,
            },
            PaintSpace::Pattern { .. } => return Source::Pattern,
            PaintSpace::Unknown => return Source::Unregistered,
        };
        Source::Dye(Dye {
            space,
            components: paint.components.clone(),
        })
    }

    /// 页面对象的一样颜色写成色板上的一个；图案颜色的没有。`seen` 是 PDFium 报的颜色。
    fn swatch(&self, source: Option<&Source>, seen: Rgba) -> Option<Swatch> {
        match source {
            Some(Source::Pattern) => None,
            Some(Source::Dye(dye)) => Some(dye.swatch(rgb_of(seen))),
            Some(Source::Unregistered) | None => Some(rgb_swatch(rgb_of(seen))),
        }
    }
}

/// 对象画出来时用不用填充色、描边色：路径看画法，文字看渲染模式，别的对象没有。
pub(super) fn painted(object: &PageObject<'_>) -> (bool, bool) {
    match object.kind() {
        ObjectKind::Path => object.path_draw_mode().unwrap_or((false, false)),
        ObjectKind::Text => match object.text_render_mode() {
            Some(TextRenderMode::Fill | TextRenderMode::FillClip) => (true, false),
            Some(TextRenderMode::Stroke | TextRenderMode::StrokeClip) => (false, true),
            Some(TextRenderMode::FillStroke | TextRenderMode::FillStrokeClip) => (true, true),
            // 不可见、只做剪切：没有画出来的颜色
            _ => (false, false),
        },
        _ => (false, false),
    }
}

fn argument(message: impl Into<String>) -> EditError {
    EditError::Argument(message.into())
}

impl Session<'_> {
    /// 这一页单独导出来按内容流逐个对象解释；解释不下去、个数和 PDFium 的对不上时返回 `None`。
    pub(super) fn parse_page(
        &self,
        page: usize,
    ) -> Result<Option<(PdfDocument, PageInfo, PageMap)>> {
        let count = self.doc.keep_page(page)?.object_count();
        let Ok(pdf) = PdfDocument::load(self.export_page(page)?) else {
            return Ok(None);
        };
        let Some(info) = walk_pages(&pdf).into_iter().next().flatten() else {
            return Ok(None);
        };
        let map = map_page(&pdf, &info);
        Ok((map.blocked.is_none() && map.objects.len() == count).then_some((pdf, info, map)))
    }

    /// 这一页的颜色；没改过的页用上次解释的结果。
    fn scan(&mut self, page: usize) -> Result<Arc<Scan>> {
        let revision = self.colors.revision(page);
        if let Some(at) = self
            .colors
            .scans
            .iter()
            .position(|(p, scan)| *p == page && scan.revision == revision)
        {
            let entry = self.colors.scans.remove(at);
            let scan = Arc::clone(&entry.1);
            self.colors.scans.push(entry);
            return Ok(scan);
        }
        let parsed = self.parse_page(page)?;
        let mut scan = Scan {
            revision,
            objects: None,
            inside_forms: Vec::new(),
        };
        if let Some((pdf, info, map)) = parsed {
            let objects = map
                .objects
                .iter()
                .map(|object| {
                    [
                        self.colors.source(&pdf, &object.fill_color),
                        self.colors.source(&pdf, &object.stroke_color),
                    ]
                })
                .collect();
            scan.objects = Some(objects);
            let page_resources = info.resources.clone().unwrap_or_default();
            let mut walk = FormWalk {
                pdf: &pdf,
                page_resources: &page_resources,
                colors: &mut self.colors,
                found: &mut scan.inside_forms,
                open: Vec::new(),
            };
            for (z, object) in map.objects.iter().enumerate() {
                if object.kind == ObjKind::Form {
                    walk.form(z, &map.content, object, None, 0);
                }
            }
        }
        let scan = Arc::new(scan);
        self.colors.scans.retain(|(p, _)| *p != page);
        self.colors.scans.push((page, Arc::clone(&scan)));
        let excess = self.colors.scans.len().saturating_sub(SCAN_PAGES);
        self.colors.scans.drain(..excess);
        Ok(scan)
    }

    /// 这种颜色看起来什么样：画在草稿页上问 PDFium。
    pub(super) fn seen_rgb(&mut self, dye: &Dye) -> Result<[u8; 3]> {
        let space = match &dye.space {
            DyeSpace::Gray => 0,
            DyeSpace::Rgb => 1,
            DyeSpace::Cmyk => 2,
            DyeSpace::Defined(id, _) => 2 + id,
        };
        let key = (space, dye.components.iter().map(|c| c.to_bits()).collect());
        if let Some(&rgb) = self.colors.probes.get(&key) {
            return Ok(rgb);
        }
        let inks = [ObjectInks {
            fill: Some(dye.ink()),
            stroke: None,
        }];
        let bytes = write_inks(probe_page(), &inks, &[0])
            .map_err(|_| argument("这种颜色算不出看起来的样子"))?;
        let probe = Document::load_bytes(self.lib, bytes, None)?;
        let rgb = {
            let page = probe.load_page(0)?;
            page.object(0)
                .and_then(|object| object.fill_color())
                .map(rgb_of)
                .ok_or(pdfium_sys::Error::PageObject)?
        };
        if self.colors.probes.len() >= PROBE_CACHE_MAX {
            self.colors.probes.clear();
        }
        self.colors.probes.insert(key, rgb);
        Ok(rgb)
    }

    /// `color.show`。
    pub fn show_color(&mut self, color: &Color) -> Result<[u8; 3]> {
        let dye = self.colors.dye(color)?;
        self.seen_rgb(&dye)
    }

    /// `color.objects`：和 `ids` 一一对应。
    pub fn object_colors(&mut self, ids: &[ObjectId]) -> Result<Vec<ObjectColors>> {
        self.doc.release_pages(KEPT_PAGES);
        let mut out = Vec::with_capacity(ids.len());
        for &id in ids {
            let (page, z) = self.locate(id)?;
            let scan = self.scan(page)?;
            let page_obj = self.doc.keep_page(page)?;
            let object = page_obj.object(z).ok_or(EditError::NoObject(id))?;
            let (fill, stroke) = painted(&object);
            let swatch = |used: bool, side: usize, color: Option<Rgba>| {
                color
                    .filter(|_| used)
                    .and_then(|color| self.colors.swatch(scan.source(z, side), color))
            };
            out.push(ObjectColors {
                id: id.0,
                fill: swatch(fill, 0, object.fill_color()),
                stroke: swatch(stroke, 1, object.stroke_color()),
            });
        }
        Ok(out)
    }

    /// `color.document` 的一页：路径、文字用到的颜色（内容组里的也算），用得多的在前，最多
    /// [`PAGE_COLORS_MAX`] 个。全透明的不算。
    pub fn page_colors(&mut self, page: usize) -> Result<Vec<UsedColor>> {
        self.doc.release_pages(KEPT_PAGES);
        let revision = self.colors.revision(page);
        if let Some((at, colors)) = self.colors.documents.get(&page)
            && *at == revision
        {
            return Ok(colors.clone());
        }
        let scan = self.scan(page)?;
        let mut tally = Tally::default();
        let mut backdrops = Vec::new();
        {
            let page_obj = self.doc.keep_page(page)?;
            for (z, object) in page_obj.objects().enumerate() {
                if is_backdrop(&object) {
                    backdrops.push(z);
                    continue;
                }
                let (fill, stroke) = painted(&object);
                for (used, side, color) in [
                    (fill, 0, object.fill_color()),
                    (stroke, 1, object.stroke_color()),
                ] {
                    if let Some(color) = color.filter(|color| used && color.a > 0)
                        && let Some(swatch) = self.colors.swatch(scan.source(z, side), color)
                    {
                        tally.add(swatch);
                    }
                }
            }
        }
        for (z, dye) in &scan.inside_forms {
            if !backdrops.contains(z) {
                let rgb = self.seen_rgb(dye)?;
                tally.add(dye.swatch(rgb));
            }
        }
        let colors = tally.finish();
        self.colors
            .documents
            .insert(page, (revision, colors.clone()));
        Ok(colors)
    }

    /// `color.pick`：`point`（PDF 用户空间）处在缩放 `scale` 下看到的颜色。优先给对象原来的颜色。`hidden` 是
    /// 界面上隐藏着的对象，当它们不在。
    pub fn pick_color(
        &mut self,
        page: usize,
        point: (f32, f32),
        scale: f32,
        hidden: &BTreeSet<ObjectId>,
    ) -> Result<PickedColor> {
        self.pick_color_with_forms(page, point, scale, hidden, None)
    }

    /// 同 [`Self::pick_color`]，画布上在页面上面还画着 `forms`（表单域层，见 [`Self::screen_forms`]）：这一点上是表单域
    /// 时给看到的像素。画布上画着的批注（[`Self::draws_annotations`]）一样：这一点上有批注时给看到的像素，批注的颜色
    /// 不是页面对象的，没有“原来的颜色”可给。
    pub fn pick_color_with_forms(
        &mut self,
        page: usize,
        point: (f32, f32),
        scale: f32,
        hidden: &BTreeSet<ObjectId>,
        forms: Option<&Page<'_>>,
    ) -> Result<PickedColor> {
        if !(scale.is_finite() && scale > 0.0 && scale <= PICK_SCALE_MAX) {
            return Err(argument("缩放比例不对"));
        }
        self.doc.release_pages(KEPT_PAGES);
        let scan = self.scan(page)?;
        // 画布上这一页带着批注画的话，看到的像素也要带着
        let seen_flags = if self.draws_annotations(page)? {
            RenderFlags::ANNOT
        } else {
            RenderFlags::NONE
        };
        let count = self.doc.keep_page(page)?.object_count();
        let ids = page_ids(&mut self.ids, &mut self.next_id, page, count).to_vec();
        // 分层渲染要暂时藏起对象，会在页面句柄里留下“已修改”的标记：另开一份来画
        let fresh = self.doc.load_page(page)?;
        let view = Loupe::new(page, &fresh, point, scale)?;
        let hidden = self.present_z_indices(page, hidden);
        let shown = (!hidden.is_empty()).then_some(LayerFilter::Without(&hidden));
        let pixel_only = |[b, g, r, _]: [u8; 4]| PickedColor {
            swatch: rgb_swatch([r, g, b]),
            source: PickSource::Pixel,
            object: None,
        };
        if let Some(forms) = forms
            && view.pixel(forms, None, RenderFlags::NONE, CLEAR)?[3] > 0
        {
            let mut bitmap = view.bitmap(&fresh, shown, seen_flags, WHITE)?;
            draw_over(
                &mut bitmap,
                forms,
                view.surface,
                (view.pixel.x, view.pixel.y),
                RenderFlags::NONE,
            )?;
            return Ok(pixel_only(bitmap.pixel(0, 0)));
        }
        let seen = view.pixel(&fresh, shown, RenderFlags::NONE, WHITE)?;
        if seen_flags != RenderFlags::NONE {
            let with_annots = view.pixel(&fresh, shown, seen_flags, WHITE)?;
            if with_annots != seen {
                return Ok(pixel_only(with_annots));
            }
        }
        let seen_rgb = [seen[2], seen[1], seen[0]];

        // 点上的路径、文字，从上往下
        let candidates: Vec<usize> = (0..fresh.object_count())
            .rev()
            .filter(|z| !hidden.contains(z))
            .filter(|&z| {
                fresh.object(z).is_some_and(|object| {
                    matches!(object.kind(), ObjectKind::Path | ObjectKind::Text)
                        && view.within(&object)
                })
            })
            .collect();
        let close = |color: Option<Rgba>| {
            color.is_some_and(|c| {
                c.a == 255
                    && rgb_of(c)
                        .iter()
                        .zip(seen_rgb)
                        .all(|(&a, b)| a.abs_diff(b) <= PICK_TOLERANCE)
            })
        };
        let pattern = |z: usize, side: usize| matches!(scan.source(z, side), Some(Source::Pattern));

        // 颜色对得上、画到了这一点上的第一个对象
        let mut found = None;
        for &z in &candidates {
            let Some(object) = fresh.object(z) else {
                continue;
            };
            let (fill, stroke) = painted(&object);
            let fill = fill && !pattern(z, 0) && close(object.fill_color());
            let stroke = stroke && !pattern(z, 1) && close(object.stroke_color());
            if !(fill || stroke) {
                continue;
            }
            if view.pixel(
                &fresh,
                Some(LayerFilter::Only(&[z])),
                RenderFlags::NONE,
                CLEAR,
            )?[3]
                > 0
            {
                found = Some((
                    z,
                    if fill {
                        PickSource::Fill
                    } else {
                        PickSource::Stroke
                    },
                ));
                break;
            }
        }
        // 细笔画、边缘混色：这一点上最上面的文字
        if found.is_none() {
            for &z in &candidates {
                let Some(object) = fresh.object(z) else {
                    continue;
                };
                if object.kind() != ObjectKind::Text {
                    continue;
                }
                let (fill, stroke) = painted(&object);
                let (side, color) = if fill {
                    (0, object.fill_color())
                } else if stroke {
                    (1, object.stroke_color())
                } else {
                    continue;
                };
                if pattern(z, side) || color.is_none_or(|c| c.a != 255) {
                    continue;
                }
                let mut without = hidden.clone();
                without.push(z);
                let below = Some(LayerFilter::Without(&without));
                if view.pixel(&fresh, below, RenderFlags::NONE, WHITE)? != seen {
                    let source = if side == 0 {
                        PickSource::Fill
                    } else {
                        PickSource::Stroke
                    };
                    found = Some((z, source));
                    break;
                }
            }
        }

        let picked = found.and_then(|(z, source)| {
            let object = fresh.object(z)?;
            let (side, color) = match source {
                PickSource::Stroke => (1, object.stroke_color()),
                _ => (0, object.fill_color()),
            };
            let swatch = self.colors.swatch(scan.source(z, side), color?)?;
            Some(PickedColor {
                swatch,
                source,
                object: ids.get(z).map(|id| id.0),
            })
        });
        Ok(picked.unwrap_or_else(|| pixel_only(seen)))
    }
}

/// 吸管看的那一个像素。
struct Loupe {
    surface: PageSurface,
    pixel: PixelRect,
    /// 页面用户空间里的点。
    point: (f32, f32),
    /// 一个设备像素在页面上有多大（pt）。
    reach: f32,
}

impl Loupe {
    fn new(page: usize, page_obj: &Page<'_>, point: (f32, f32), scale: f32) -> Result<Self> {
        let geometry = PageGeometry {
            index: page,
            width: page_obj.width(),
            height: page_obj.height(),
            rotation: page_obj.rotation(),
            bounds: page_obj.bounding_box(),
        };
        let display: Matrix = geometry
            .display_matrix()
            .ok_or(pdfium_sys::Error::PageObject)?;
        let (x, y) = display.apply(point.0, point.1);
        let inside = |v: f32, max: f32| (-0.5..=max + 0.5).contains(&v);
        if !(inside(x, geometry.width) && inside(y, geometry.height)) {
            return Err(argument("这个点不在页面上"));
        }
        let surface = PageSurface::new(page_obj, scale);
        let at = |v: f32, size: f32, pixels: u32| {
            ((v / size * pixels as f32).floor().max(0.0) as u32).min(pixels - 1)
        };
        Ok(Self {
            surface,
            pixel: PixelRect {
                x: at(x, geometry.width, surface.width),
                y: at(y, geometry.height, surface.height),
                width: 1,
                height: 1,
            },
            point,
            reach: 1.0 / scale,
        })
    }

    /// 这个点落在对象的外接矩形里（差一个像素以内也算）。
    fn within(&self, object: &PageObject<'_>) -> bool {
        object.bounds().is_some_and(|b| {
            let (x, y) = self.point;
            x >= b.left - self.reach
                && x <= b.right + self.reach
                && y >= b.bottom - self.reach
                && y <= b.top + self.reach
        })
    }

    /// 这个像素的 BGRA。`flags`：带不带批注。
    fn pixel(
        &self,
        page: &Page<'_>,
        filter: Option<LayerFilter<'_>>,
        flags: RenderFlags,
        background: u32,
    ) -> Result<[u8; 4]> {
        Ok(self.bitmap(page, filter, flags, background)?.pixel(0, 0))
    }

    /// 只有这一个像素的位图。
    fn bitmap(
        &self,
        page: &Page<'_>,
        filter: Option<LayerFilter<'_>>,
        flags: RenderFlags,
        background: u32,
    ) -> Result<Bitmap> {
        let bitmap = match filter {
            None => render_rect(page, self.surface, self.pixel, flags, background)?,
            Some(filter) => {
                render_rect_filtered(page, self.surface, self.pixel, flags, background, filter)?
            }
        };
        Ok(bitmap)
    }
}

/// 按出现的先后攒颜色，分量四舍五入到 0.0001 之后一样的算一个。
#[derive(Default)]
struct Tally {
    colors: Vec<UsedColor>,
    index: HashMap<(Option<u32>, u8, Vec<i64>), usize>,
}

impl Tally {
    fn add(&mut self, mut swatch: Swatch) {
        for component in &mut swatch.color.components {
            *component = (*component * 10_000.0).round() / 10_000.0;
        }
        let space = match swatch.color.space {
            ColorSpace::Gray => 0,
            ColorSpace::Rgb => 1,
            ColorSpace::Cmyk => 2,
            ColorSpace::Named => 3,
        };
        let components = swatch
            .color
            .components
            .iter()
            .map(|&c| (f64::from(c) * 10_000.0).round() as i64)
            .collect();
        match self.index.entry((swatch.color.id, space, components)) {
            std::collections::hash_map::Entry::Occupied(at) => {
                self.colors[*at.get()].count += 1;
            }
            std::collections::hash_map::Entry::Vacant(slot) => {
                slot.insert(self.colors.len());
                self.colors.push(UsedColor { swatch, count: 1 });
            }
        }
    }

    fn finish(mut self) -> Vec<UsedColor> {
        // 稳定排序：用得一样多的按出现的先后
        self.colors
            .sort_by_key(|used| std::cmp::Reverse(used.count));
        self.colors.truncate(PAGE_COLORS_MAX as usize);
        self.colors
    }
}

/// 进内容组里收颜色。
struct FormWalk<'a> {
    pdf: &'a PdfDocument,
    page_resources: &'a PdfDict,
    colors: &'a mut ColorState,
    found: &'a mut Vec<(usize, Dye)>,
    /// 正在看的几层内容组的流对象号，防绕圈。
    open: Vec<u32>,
}

impl FormWalk<'_> {
    /// `object` 是 `content` 里的一个内容组，页面上的第 `z` 个对象里面的。`resources` 是包着它的那层
    /// 内容组的资源（页面这一层是 `None`）。
    fn form(
        &mut self,
        z: usize,
        content: &Content,
        object: &MappedObject,
        resources: Option<&PdfDict>,
        depth: usize,
    ) {
        if depth >= FORM_DEPTH_MAX {
            return;
        }
        let Some(name) = content
            .data
            .get(object.op_operands..object.op.end)
            .and_then(|operands| {
                let mut parser = StreamParser::new(operands);
                (parser.next_element() == Element::Name)
                    .then(|| name_decode(parser.word().get(1..).unwrap_or_default()))
            })
        else {
            return;
        };
        let outer = resources.unwrap_or(self.page_resources);
        let Some((number, stream)) = self
            .lookup_xobject(outer, &name)
            .or_else(|| self.lookup_xobject(self.page_resources, &name))
        else {
            return;
        };
        if self.open.contains(&number) {
            return;
        }
        // 没有自己资源的内容组用外面那层的
        let own = stream
            .dict
            .get(b"Resources")
            .and_then(|r| self.pdf.deref(r))
            .and_then(|r| r.as_dict().cloned())
            .unwrap_or_else(|| outer.clone());
        let merged = overlay_resources(self.pdf, self.page_resources, &own);
        let inner = Content::from_single(number, self.pdf.decode_stream(&stream));
        let map = map_form_content(inner, &DocResources::new(self.pdf, Some(merged)), object);
        self.open.push(number);
        for child in &map.objects {
            match child.kind {
                ObjKind::Path | ObjKind::Text => {
                    let (fill, stroke) = child.painted_colors();
                    for (color, alpha) in [
                        (fill, child.params.fill_alpha),
                        (stroke, child.params.stroke_alpha),
                    ] {
                        if let Some(color) = color.filter(|_| alpha > 0.0)
                            && let Source::Dye(dye) = self.colors.source(self.pdf, color)
                        {
                            self.found.push((z, dye));
                        }
                    }
                }
                ObjKind::Form => self.form(z, &map.content, child, Some(&own), depth + 1),
                _ => {}
            }
        }
        self.open.pop();
    }

    fn lookup_xobject(&self, resources: &PdfDict, name: &[u8]) -> Option<(u32, PdfStreamRef)> {
        let holder = self.pdf.deref(resources.get(b"XObject")?)?;
        let &PdfObject::Ref(number, _) = holder.as_dict()?.get(name)? else {
            return None;
        };
        match self.pdf.object(number)? {
            PdfObject::Stream(stream)
                if stream.dict.get(b"Subtype") == Some(&PdfObject::Name(b"Form".to_vec())) =>
            {
                Some((number, stream))
            }
            _ => None,
        }
    }
}

/// 页面资源上面盖一层内容组自己的资源（按类别、按名字），和 PDFium 查资源的次序一样。
fn overlay_resources(pdf: &PdfDocument, page: &PdfDict, own: &PdfDict) -> PdfDict {
    let mut merged = page.clone();
    for (category, value) in own.iter() {
        let own_entries = pdf.deref(value).and_then(|v| v.as_dict().cloned());
        let page_entries = page
            .get(category)
            .and_then(|v| pdf.deref(v))
            .and_then(|v| v.as_dict().cloned());
        let value = match (page_entries, own_entries) {
            (Some(mut entries), Some(own_entries)) => {
                for (name, entry) in own_entries.iter() {
                    entries.set(name, entry.clone());
                }
                PdfObject::Dict(entries)
            }
            _ => value.clone(),
        };
        merged.set(category, value);
    }
    merged
}

#[cfg(test)]
mod tests;
