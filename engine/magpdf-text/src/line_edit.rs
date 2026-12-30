//! 按整行改字，PDFium 的那一半（算法在 [`crate::line`]，只做数据）：读出页面上的一行，回答“每个字用什么字体写”，
//! 按计划生成新的文字对象、算出要平移的对象的新矩阵。页面不动：生成的对象交给调用方换进去、插进去、平移，撤销时再还原。
//!
//! 每个字用什么字体写（方案 5.2 的三级回退，细到一个字）：
//! 1. 它跟着的那个对象自己的字体：按原字体的字符码映射反查（第 1 级）；
//! 2. 同一款字体的整份字体文件（嵌入的整字体，或者系统里的同名字体），做子集嵌进去（第 2 级）；
//! 3. 这一行里别的对象的字体（第 1、2 级的办法照样试一遍），往英文里加汉字时优先用同一行里中文正在用的字体；
//! 4. 系统字体：衬线配宋体、别的配黑体（[`crate::compose::plan_runs`] 的办法），一款盖住全部缺的字，盖不住一个字一个字找。
//!
//! 只有缺的字换字体，连着的字合成一段，空格不单独换字体。

use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;

use pdfium_sys::{ClipBoxes, Document, Matrix, Page, PageObject, Rect};

use crate::compose::{ComposeError, Run, RunFont, RunPlan, compose_runs};
use crate::edit::{
    EditTier, SkipOrErr, cached_embedded_face, copy_text_style, covering_match_styled,
    font_map_from_page_font, same_name_font,
};
use crate::error::{EditError, Result};
use crate::fontfile::FontFace;
use crate::fontmap::FontMap;
use crate::fontmatch::{FLAG_ITALIC, Family, FontLibrary};
use crate::glyph::PageText;
use crate::layout::{Layout, LayoutParams, analyze};
use crate::line::{
    Align, ColumnBox, Fate, LineRead, Plan, Segment, WriterId, Writers, align_by_peers, align_in,
    has_no_column, is_level, plan, read_line,
};
use crate::retext::{in_winansi, is_standard_font, tier1_with};
use crate::subset;
use crate::verify::{ReadBack, read_back, same_text};

/// 字和字之间的偏差小到这个数（点）以内，按字体的进距排就行。
const KEEP_MIN: f32 = 0.02;
/// 偏差不超过这么多个字号的才用 `SetPositions` 钉住原来的位置（字偶距那种量级）。
const KEEP_EM: f32 = 0.1;

const TYPE3_REASON: &str = "这段文字用的是 Type3 字体，改不了";
const IN_FORM_REASON: &str = "这段文字在内容组（Form）里，改不了；先拆开内容组";

/// 读好的一行：算法用的 [`LineRead`]，加上对象在页面上的位置。
#[derive(Debug)]
pub struct LineView {
    pub read: LineRead,
    /// `read.objects` 各自在页面顶层对象里的下标（层级）。
    pub members: Vec<usize>,
    /// `read.donors` 各自在页面顶层对象里的下标。
    pub donors: Vec<usize>,
    text: PageText,
}

/// 读页面上第 `clicked` 个对象所在的一行。`unusable` 回答某个顶层对象（按层级）不能跟着一起改的原因（组件之类，
/// 引擎知道的）；Type3、不在页面最上层（Form 里的文字）的对象这里自己判断。`object_only` 为真时只读点到的这一个对象。
///
/// 读完认这一行靠哪边：按栏位框（[`align_in`]），一个框都没有时按同一栏别的行（[`align_by_peers`]）。栏位框是对象的剪切
/// 露出的范围；PDFium 解析时把包得住对象的单个矩形剪切去掉了，这样的对象读不到框，向调用方另要：`columns` 收到它们的
/// 层级，按同样的先后回答各自的框（没有的回 `None`，回得少了当没有）。
pub fn read_view(
    page: &Page<'_>,
    clicked: usize,
    object_only: bool,
    unusable: &dyn Fn(usize) -> Option<String>,
    columns: &dyn Fn(&[usize]) -> Vec<Option<Rect>>,
) -> Result<LineView> {
    let object = page
        .object(clicked)
        .filter(PageObject::is_text)
        .ok_or(EditError::NoTextPage)?;
    let params = LayoutParams::default();
    let text = PageText::from_page(page, params.ruling_max_thickness)
        .map_err(|_| EditError::NoTextPage)?;
    let layout = analyze(&text, &params);
    let mut index_of: HashMap<usize, usize> = HashMap::new();
    for index in 0..page.object_count() {
        if let Some(candidate) = page.object(index)
            && candidate.is_text()
        {
            index_of.insert(candidate.handle_id(), index);
        }
    }
    let judge = |handle: usize| -> Option<String> {
        let Some(&index) = index_of.get(&handle) else {
            return Some(IN_FORM_REASON.to_owned());
        };
        let candidate = page.object(index)?;
        if candidate.font().is_none_or(|font| font.is_type3()) {
            return Some(TYPE3_REASON.to_owned());
        }
        unusable(index)
    };
    let mut read = read_line(&text, &layout, object.handle_id(), object_only, &judge);
    let members = read
        .objects
        .iter()
        .map(|o| index_of.get(&o.handle).copied())
        .collect::<Option<Vec<usize>>>()
        .ok_or(EditError::NoTextPage)?;
    let donors = read
        .donors
        .iter()
        .filter_map(|handle| index_of.get(handle).copied())
        .collect();
    read.align = align_of(page, &text, &layout, &read, &members, columns);
    Ok(LineView {
        read,
        members,
        donors,
        text,
    })
}

/// 认这一行靠哪边：对象的栏位框先问 PDFium，读不到的向 `columns` 要；一个框都没有时按同一栏别的行认。
fn align_of(
    page: &Page<'_>,
    text: &PageText,
    layout: &Layout,
    read: &LineRead,
    members: &[usize],
    columns: &dyn Fn(&[usize]) -> Vec<Option<Rect>>,
) -> Align {
    // 改不了的、斜的和竖的用不着认，免得白找栏位框
    if read.blocked.is_some() || !is_level(read.dir) {
        return Align::Start;
    }
    let mut cache = ClipBoxes::default();
    let mut boxes: Vec<Option<Rect>> = members
        .iter()
        .map(|&z| {
            page.object(z)
                .and_then(|object| object.clip_box(&mut cache))
        })
        .collect();
    let missing: Vec<usize> = members
        .iter()
        .zip(&boxes)
        .filter(|(_, found)| found.is_none())
        .map(|(&z, _)| z)
        .collect();
    if !missing.is_empty() {
        let mut found = columns(&missing).into_iter();
        for slot in boxes.iter_mut().filter(|slot| slot.is_none()) {
            *slot = found.next().flatten();
        }
    }
    let boxes: Vec<Option<ColumnBox>> = boxes
        .into_iter()
        .map(|found| {
            found.map(|r| ColumnBox {
                left: r.left,
                right: r.right,
                height: r.top - r.bottom,
            })
        })
        .collect();
    if has_no_column(read, &boxes) {
        align_by_peers(text, layout, read)
    } else {
        align_in(read, &boxes)
    }
}

/// 一款页面上已有的字体。
struct FontEntry {
    /// [`pdfium_sys::Font::handle_id`]：同一页上同一款字体的对象值相同。
    key: usize,
    /// `LineWriters::objs` 里一个用这款字体的对象：要用这款字体写字时从它取字体。
    object: usize,
    /// 去掉子集前缀的名字。
    name: String,
    weight: i32,
    italic: bool,
    /// 不嵌入的标准字体：字符码就是 WinAnsi。
    standard: bool,
    /// 用这款字体的对象里的字，探编码用。
    sample: String,
    map: Option<FontMap>,
    /// 第 2 级的整字体（嵌入的、同名系统字体），算过之后才有值。
    faces: Option<Vec<Arc<FontFace>>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Source {
    /// 第 i 款页面字体的整字体
    Font(usize),
    /// 系统里挑的覆盖字体
    System,
}

enum Kind {
    /// 页面上已有的第 i 款字体，按它的字符码映射写
    Orig(usize),
    /// 一份完整的字体文件，写的时候做子集嵌进文档
    Face {
        face: Arc<FontFace>,
        /// 字体名（`font` 返回值用）
        name: String,
        /// 给用户看的名字（状态栏的提示用）
        display: String,
        source: Source,
    },
}

/// 回答“每个字用什么字体写”：[`Writers`] 的实现。
struct LineWriters<'a> {
    view: &'a LineView,
    lib: &'static FontLibrary,
    /// 行里的对象（`view.members`）在前，别的对象（`view.donors`）在后。
    objs: Vec<PageObject<'a>>,
    obj_font: Vec<usize>,
    fonts: Vec<FontEntry>,
    /// 行里每个对象：字号 Tf 乘矩阵横向的缩放，一个 em 在页面上有多长。
    scale: Vec<f32>,
    kinds: Vec<Kind>,
    resolved: HashMap<(usize, char), WriterId>,
    needed: String,
    /// 读回核对（[`crate::verify`]）发现写出来的字会变样的办法，不再用：`bad_orig[i]` 是第 i 款字体按自己字符码写的办法
    /// （第 1 级）不可信。
    bad_orig: Vec<bool>,
    /// 同上，整字体（第 2 级的嵌入整字体、同名系统字体，第 3 级的系统字体）：来源、字体名、字体数据的长度。
    bad_faces: Vec<(Source, String, usize)>,
}

impl<'a> LineWriters<'a> {
    fn new(page: &'a Page<'_>, view: &'a LineView) -> Result<Self> {
        let mut objs = Vec::with_capacity(view.members.len() + view.donors.len());
        for &index in view.members.iter().chain(&view.donors) {
            objs.push(page.object(index).ok_or(EditError::NoTextPage)?);
        }
        // 每个对象的字和第一个字的字体信息（字重、斜体）
        let mut samples: HashMap<usize, (String, Option<u32>)> = HashMap::new();
        let handles: Vec<usize> = objs.iter().map(PageObject::handle_id).collect();
        for glyph in &view.text.glyphs {
            if glyph.generated {
                continue;
            }
            let Some(handle) = glyph.text_object else {
                continue;
            };
            if handles.contains(&handle) {
                let entry = samples.entry(handle).or_default();
                if let Some(c) = char::from_u32(glyph.unicode) {
                    entry.0.push(c);
                }
                entry.1.get_or_insert(glyph.font_id);
            }
        }
        let mut fonts: Vec<FontEntry> = Vec::new();
        let mut obj_font = Vec::with_capacity(objs.len());
        let mut scale = Vec::with_capacity(view.members.len());
        for (k, object) in objs.iter().enumerate() {
            let font = object.font().ok_or(EditError::NoTextPage)?;
            let key = font.handle_id();
            let (sample, font_id) = samples
                .get(&object.handle_id())
                .cloned()
                .unwrap_or_default();
            let at = match fonts.iter().position(|f| f.key == key) {
                Some(at) => {
                    fonts[at].sample.push_str(&sample);
                    at
                }
                None => {
                    let info = font_id.and_then(|id| view.text.font(id));
                    let base = font.base_name();
                    let name = if base.is_empty() {
                        info.map(|i| i.name.clone()).unwrap_or_default()
                    } else {
                        base
                    };
                    fonts.push(FontEntry {
                        key,
                        object: k,
                        name: subset::strip_subset_prefix(&name).to_owned(),
                        weight: info.and_then(|i| i.weight).unwrap_or(400),
                        italic: info.is_some_and(|i| i.flags & FLAG_ITALIC as i32 != 0),
                        standard: is_standard_font(&font),
                        sample,
                        map: None,
                        faces: None,
                    });
                    fonts.len() - 1
                }
            };
            obj_font.push(at);
            if k < view.members.len() {
                let matrix = object.matrix().ok_or(EditError::NoTextPage)?;
                let size = object.font_size().unwrap_or(12.0);
                scale.push(size * matrix.a.hypot(matrix.b));
            }
        }
        let bad_orig = vec![false; fonts.len()];
        Ok(Self {
            view,
            lib: FontLibrary::shared(),
            objs,
            obj_font,
            fonts,
            scale,
            kinds: Vec::new(),
            resolved: HashMap::new(),
            needed: String::new(),
            bad_orig,
            bad_faces: Vec::new(),
        })
    }

    fn face_key(face: &FontFace, source: Source) -> (Source, String, usize) {
        (source, face.postscript_name().to_owned(), face.data().len())
    }

    fn face_is_bad(&self, face: &FontFace, source: Source) -> bool {
        self.bad_faces.contains(&Self::face_key(face, source))
    }

    /// 这个写字办法写出来的字读回来对不上：以后不再用它。有新记下的返回 `true`（没有就是没有进展，再试也一样）。
    fn distrust(&mut self, writer: WriterId) -> bool {
        let changed = match self.kinds.get(writer) {
            Some(Kind::Orig(font)) => !std::mem::replace(&mut self.bad_orig[*font], true),
            Some(Kind::Face { face, source, .. }) => {
                let key = Self::face_key(face, *source);
                let new = !self.bad_faces.contains(&key);
                if new {
                    self.bad_faces.push(key);
                }
                new
            }
            None => false,
        };
        if changed {
            // 之前问出来的“这个字用什么办法写”作废，重新问
            self.resolved.clear();
        }
        changed
    }

    /// 有没有记过不可信的办法。
    fn distrusted(&self) -> bool {
        self.bad_orig.iter().any(|bad| *bad) || !self.bad_faces.is_empty()
    }

    fn orig_writer(&mut self, font: usize) -> WriterId {
        if let Some(at) = self
            .kinds
            .iter()
            .position(|k| matches!(k, Kind::Orig(f) if *f == font))
        {
            return at;
        }
        self.kinds.push(Kind::Orig(font));
        self.kinds.len() - 1
    }

    fn face_writer(
        &mut self,
        face: &Arc<FontFace>,
        name: String,
        display: String,
        source: Source,
    ) -> WriterId {
        let same = |k: &Kind| match k {
            Kind::Face {
                face: other,
                source: s,
                ..
            } => {
                *s == source
                    && (Arc::ptr_eq(other, face)
                        || (other.postscript_name() == face.postscript_name()
                            && other.data().len() == face.data().len()))
            }
            Kind::Orig(_) => false,
        };
        if let Some(at) = self.kinds.iter().position(same) {
            return at;
        }
        self.kinds.push(Kind::Face {
            face: Arc::clone(face),
            name,
            display,
            source,
        });
        self.kinds.len() - 1
    }

    fn ensure_map(&mut self, font: usize) {
        if self.fonts[font].map.is_some() {
            return;
        }
        let entry = &self.fonts[font];
        let map = self.objs[entry.object].font().map_or_else(
            || FontMap::Unavailable {
                reason: "读不到字体".to_owned(),
            },
            |f| font_map_from_page_font(&f, &entry.sample, &self.needed),
        );
        self.fonts[font].map = Some(map);
    }

    /// 第 `font` 款字体按它自己的字符码能不能写 `ch`。
    fn orig_can_write(&mut self, font: usize, ch: char) -> bool {
        if self.bad_orig[font] {
            return false;
        }
        if self.fonts[font].standard && in_winansi(ch) {
            return true;
        }
        self.ensure_map(font);
        Self::map_writes(self.fonts[font].map.as_ref(), ch)
    }

    fn map_writes(map: Option<&FontMap>, ch: char) -> bool {
        match map {
            Some(map @ FontMap::Table { .. }) => {
                map.charcode(ch).is_some_and(|code| !map.is_notdef(code))
            }
            _ => false,
        }
    }

    /// 第 `font` 款字体的整字体：嵌入的（可能只是子集）、系统里的同名字体。
    fn full_faces(&mut self, font: usize) -> Vec<Arc<FontFace>> {
        if let Some(done) = &self.fonts[font].faces {
            return done.clone();
        }
        let mut faces: Vec<Arc<FontFace>> = Vec::new();
        let entry = &self.fonts[font];
        if let Some(f) = self.objs[entry.object].font()
            && f.is_embedded() == Some(true)
            && let Some(face) = f
                .font_data()
                .and_then(|data| cached_embedded_face(data).ok())
        {
            faces.push(face);
        }
        // 嵌入的子集和系统里的整字体常常同名：按字体数据比，不按名字，不然系统里的整字体会被当成重复的丢掉
        if let Some(face) =
            same_name_font(self.lib, &entry.name).and_then(|c| self.lib.face(c).ok())
            && !faces.iter().any(|f| {
                Arc::ptr_eq(f, &face)
                    || (f.postscript_name() == face.postscript_name()
                        && f.data().len() == face.data().len())
            })
        {
            faces.push(face);
        }
        self.fonts[font].faces = Some(faces.clone());
        faces
    }

    /// 用第 `font` 款字体（它自己的、整字体）能不能写 `ch`，能的话是哪个写字办法。
    fn font_writer(&mut self, font: usize, ch: char) -> Option<WriterId> {
        if self.orig_can_write(font, ch) {
            return Some(self.orig_writer(font));
        }
        let name = self.fonts[font].name.clone();
        for face in self.full_faces(font) {
            if face.glyph_for_char(ch).is_some() && !self.face_is_bad(&face, Source::Font(font)) {
                return Some(self.face_writer(&face, name.clone(), name, Source::Font(font)));
            }
        }
        None
    }

    /// 写 `ch` 的办法：跟着的对象自己的字体 → 这一行里别的对象的字体（近的先试）。系统字体另外找。
    fn find_writer(&mut self, style: usize, ch: char) -> Option<WriterId> {
        let own = self.obj_font[style];
        if let Some(w) = self.font_writer(own, ch) {
            return Some(w);
        }
        let mut others: Vec<usize> = Vec::new();
        let mut order: Vec<usize> = (0..self.objs.len()).collect();
        order.sort_by_key(|&k| k.abs_diff(style));
        for k in order {
            let font = self.obj_font[k];
            if font != own && !others.contains(&font) {
                others.push(font);
            }
        }
        for font in others {
            if let Some(w) = self.font_writer(font, ch) {
                return Some(w);
            }
        }
        None
    }

    fn system_face(&mut self, style: usize, text: &str) -> Option<WriterId> {
        let own = self.obj_font[style];
        let (family, bold, italic) = {
            let entry = &self.fonts[own];
            (
                Family::from_name(&entry.name),
                entry.weight >= 600,
                entry.italic,
            )
        };
        let lib = self.lib;
        let candidate = covering_match_styled(lib, family, bold, italic, text)?;
        let face = lib.face(candidate).ok()?;
        if self.face_is_bad(&face, Source::System) {
            return None;
        }
        let name = face.postscript_name().to_owned();
        let display = lib.display_name(candidate);
        Some(self.face_writer(&face, name, display, Source::System))
    }

    fn kind_writes(&self, writer: WriterId, ch: char) -> bool {
        match self.kinds.get(writer) {
            Some(Kind::Orig(font)) => {
                let entry = &self.fonts[*font];
                !self.bad_orig[*font]
                    && ((entry.standard && in_winansi(ch))
                        || Self::map_writes(entry.map.as_ref(), ch))
            }
            Some(Kind::Face { face, source, .. }) => {
                face.glyph_for_char(ch).is_some() && !self.face_is_bad(face, *source)
            }
            None => false,
        }
    }

    fn name_of(&self, writer: WriterId, display: bool) -> String {
        match self.kinds.get(writer) {
            Some(Kind::Orig(font)) => self.fonts[*font].name.clone(),
            Some(Kind::Face {
                name,
                display: shown,
                ..
            }) => {
                if display {
                    shown.clone()
                } else {
                    name.clone()
                }
            }
            None => String::new(),
        }
    }

    /// 要写的字里，自己的、别的对象的字体都写不出来的，找系统字体。
    fn system_fallback(&mut self, style: usize, missing: &[char], uncovered: &mut Vec<char>) {
        let letters: String = missing.iter().filter(|c| !c.is_whitespace()).collect();
        let mut picked: Vec<WriterId> = Vec::new();
        if !letters.is_empty()
            && let Some(w) = self.system_face(style, &letters)
        {
            picked.push(w);
        }
        for &ch in missing {
            if let Some(&w) = picked.iter().find(|&&w| self.kind_writes(w, ch)) {
                self.resolved.insert((style, ch), w);
                continue;
            }
            match self.system_face(style, &ch.to_string()) {
                Some(w) => {
                    picked.push(w);
                    self.resolved.insert((style, ch), w);
                }
                None => {
                    if !uncovered.contains(&ch) {
                        uncovered.push(ch);
                    }
                }
            }
        }
    }

    /// 一个字沿基线在页面上占多宽，除了 [`Self::scale`] 之前的 em 数。
    fn em_of(&self, writer: WriterId, ch: char) -> f32 {
        match self.kinds.get(writer) {
            Some(Kind::Orig(font)) => {
                let entry = &self.fonts[*font];
                let code = if entry.standard && in_winansi(ch) {
                    Some(u32::from(ch))
                } else {
                    entry.map.as_ref().and_then(|m| m.charcode(ch))
                };
                code.and_then(|code| self.objs[entry.object].font()?.glyph_width(code, 1.0))
                    .filter(|w| w.is_finite() && *w >= 0.0)
                    .unwrap_or(0.5)
            }
            Some(Kind::Face { face, .. }) => face
                .glyph_for_char(ch)
                .map_or(0.5, |gid| f32::from(face.advance_1000(gid)) / 1000.0),
            None => 0.5,
        }
    }
}

impl Writers for LineWriters<'_> {
    fn prepare(&mut self, requests: &[(usize, char)]) -> std::result::Result<(), Vec<char>> {
        self.needed = requests
            .iter()
            .map(|r| r.1)
            .chain(self.fonts.iter().flat_map(|f| f.sample.chars()))
            .collect();
        let mut missing: BTreeMap<usize, Vec<char>> = BTreeMap::new();
        for &(style, ch) in requests {
            if self.resolved.contains_key(&(style, ch)) {
                continue;
            }
            match self.find_writer(style, ch) {
                Some(w) => {
                    self.resolved.insert((style, ch), w);
                }
                None => {
                    let list = missing.entry(style).or_default();
                    if !list.contains(&ch) {
                        list.push(ch);
                    }
                }
            }
        }
        let mut uncovered = Vec::new();
        for (style, chars) in missing {
            self.system_fallback(style, &chars, &mut uncovered);
        }
        if uncovered.is_empty() {
            Ok(())
        } else {
            Err(uncovered)
        }
    }

    fn writer_of(&self, style: usize, ch: char) -> WriterId {
        self.resolved.get(&(style, ch)).copied().unwrap_or(0)
    }

    fn can_write(&self, writer: WriterId, ch: char) -> bool {
        self.kind_writes(writer, ch)
    }

    fn advance(&self, style: usize, writer: WriterId, ch: char) -> f32 {
        self.em_of(writer, ch) * self.scale.get(style).copied().unwrap_or(1.0)
    }

    fn is_substitute(&self, style: usize, writer: WriterId) -> bool {
        let own = self.obj_font[style];
        match self.kinds.get(writer) {
            Some(Kind::Orig(font)) => *font != own,
            Some(Kind::Face { source, .. }) => *source != Source::Font(own),
            None => false,
        }
    }

    fn tier(&self, style: usize, writer: WriterId) -> u8 {
        let own = self.obj_font[style];
        match self.kinds.get(writer) {
            Some(Kind::Orig(font)) if *font == own => 1,
            Some(Kind::Face {
                source: Source::Font(font),
                ..
            }) if *font == own => 2,
            _ => 3,
        }
    }
}

/// 要平移的对象：新矩阵比旧矩阵只多了沿基线的一段位移。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Shifted {
    /// `LineView::read.objects` 里的第几个
    pub member: usize,
    pub before: Matrix,
    pub after: Matrix,
}

/// 按计划生成好的新对象，还没放进页面。
#[derive(Debug)]
pub struct Rewritten {
    pub plan: Plan,
    /// 和 `plan.segments` 一一对应：第 i 个对象写的是第 i 段的字。
    pub objects: Vec<PageObject<'static>>,
    pub shifts: Vec<Shifted>,
    pub tier: EditTier,
    /// 有字换了字体
    pub font_replaced: bool,
    /// 主要用的字体：新字用的，没有新字时是第一段用的
    pub font: String,
    /// 第一个换了字体的字用的字体（给用户看的名字）
    pub substitute_font: Option<String>,
}

fn compose_error(error: ComposeError) -> EditError {
    match error {
        ComposeError::NoFont { missing } => EditError::MissingGlyphs(missing),
        ComposeError::Failed(reason) => EditError::Subset(reason),
    }
}

fn skip_error(error: SkipOrErr) -> EditError {
    match error {
        SkipOrErr::Err(error) => error,
        SkipOrErr::Skip(skipped) => EditError::NoTier(skipped.to_string()),
    }
}

/// 换字体时子集字体嵌到哪里、这样的新字对象用哪一页建。改字时就是正在改的文档和页面（[`rewrite_line`]）；只是问
/// 一声会换哪些字的字体时给一份用完就扔的草稿（[`rewrite_line_into`]），正在改的文档一点不多。
#[derive(Debug, Clone, Copy)]
pub struct Embed<'a> {
    pub doc: &'a Document<'a>,
    pub page: &'a Page<'a>,
}

/// 一轮试写的结果。
enum Round {
    /// 生成好的对象，读回来都和要写的字一样
    Good(Vec<PageObject<'static>>),
    /// 读回来对不上的段用的写字办法
    Bad(Vec<WriterId>),
}

/// 一轮：按计划生成对象、钉位置、放进草稿页读回来核对（[`crate::verify`]）。对不上的对象当场销毁，
/// 把它们用的写字办法交给调用方记成不可信，换办法再来。
fn attempt(
    doc: &Document<'_>,
    page: &Page<'_>,
    embed: Embed<'_>,
    writers: &LineWriters<'_>,
    planned: &Plan,
) -> Result<Round> {
    let mut slots: Vec<Option<PageObject<'static>>> =
        (0..planned.segments.len()).map(|_| None).collect();
    if let Err(error) = build_objects(embed, page, writers, planned, &mut slots) {
        for object in slots.into_iter().flatten() {
            page.destroy_object(object);
        }
        return Err(error);
    }
    for (segment, slot) in planned.segments.iter().zip(&slots) {
        if let Some(object) = slot {
            keep_positions(writers, segment, object);
        }
    }
    let mut objects = Vec::with_capacity(slots.len());
    for slot in slots {
        match slot {
            Some(object) => objects.push(object),
            None => {
                for object in objects {
                    page.destroy_object(object);
                }
                return Err(EditError::NotEditable);
            }
        }
    }
    let ReadBack { objects, texts } = read_back(doc, page, objects)?;
    let mut bad: Vec<WriterId> = Vec::new();
    for (segment, got) in planned.segments.iter().zip(&texts) {
        if !same_text(&segment.text, got) && !bad.contains(&segment.writer) {
            bad.push(segment.writer);
        }
    }
    if bad.is_empty() {
        return Ok(Round::Good(objects));
    }
    for object in objects {
        page.destroy_object(object);
    }
    Ok(Round::Bad(bad))
}

/// 读回核对最多试几轮。每一轮至少多记一个不可信的办法，办法的个数有限（这一行的字体、它们的整字体、系统字体），
/// 到不了这个数；这是保险。
const MAX_ROUNDS: usize = 8;

/// 把这一行改成 `new_text`：生成要换进去、插进去的文字对象，算出要平移的对象。缺的字（谁也写不出来）报
/// [`EditError::MissingGlyphs`]。页面和原有的对象都不动。
///
/// 生成的每个对象都先放进草稿页读回来，和要写的字对得上才交出去（[`crate::verify`]）。对不上的，说明那种写字办法
/// （多半是第 1 级：猜原字体的编码猜错了）写出来的字会变样：记下它不可信，换更稳的办法（同款字体的整字体、别的字体）
/// 重新排、重新生成、再核对；各种办法都不行就报 [`EditError::Unreadable`]，什么都不改。
pub fn rewrite_line(
    doc: &Document<'_>,
    page: &Page<'_>,
    view: &LineView,
    new_text: &str,
) -> Result<Rewritten> {
    rewrite_line_into(doc, page, view, new_text, Embed { doc, page })
}

/// 同 [`rewrite_line`]，换字体要嵌的子集字体嵌进 `embed`。嵌进别的文档时，生成的对象里有那份文档的字体：要在那份
/// 文档关掉之前销毁。
pub fn rewrite_line_into(
    doc: &Document<'_>,
    page: &Page<'_>,
    view: &LineView,
    new_text: &str,
    embed: Embed<'_>,
) -> Result<Rewritten> {
    if let Some(reason) = &view.read.blocked {
        return Err(EditError::NoTier(reason.clone()));
    }
    let new: Vec<char> = new_text.chars().collect();
    let mut writers = LineWriters::new(page, view)?;
    let mut round = 0;
    let (planned, objects) = loop {
        let planned = plan(&view.read, &new, &mut writers).map_err(|missing| {
            if missing.is_empty() {
                EditError::NotEditable
            } else if writers.distrusted() {
                // 第一次排的时候这些字都有办法写，信不过的办法去掉以后谁也写不出来了
                EditError::Unreadable
            } else {
                EditError::MissingGlyphs(missing)
            }
        })?;
        match attempt(doc, page, embed, &writers, &planned) {
            Ok(Round::Good(objects)) => break (planned, objects),
            Ok(Round::Bad(bad)) => {
                round += 1;
                // 对不上的段用的办法都记下来（一个也不能漏，所以不用会提前停的 any）；一个新的都没记下来：
                // 再排也是一样的结果
                let mut learned = false;
                for writer in bad {
                    learned |= writers.distrust(writer);
                }
                if !learned || round >= MAX_ROUNDS {
                    return Err(EditError::Unreadable);
                }
            }
            // 信不过的办法去掉以后，换的办法也生成不出来：根子还是写进去会变样
            Err(EditError::NoTier(_) | EditError::MissingGlyphs(_)) if writers.distrusted() => {
                return Err(EditError::Unreadable);
            }
            Err(error) => return Err(error),
        }
    };
    let (dx, dy) = view.read.dir;
    let mut shifts = Vec::new();
    for (member, fate) in planned.fates.iter().enumerate() {
        // 没碰到的对象沿基线平移：改动部分前面的（靠右、居中时往左让）和后面的
        let by = match fate {
            Fate::Keep => planned.lead,
            Fate::Shift => planned.delta,
            Fate::Regenerate | Fate::Delete => continue,
        };
        // 新旧一样宽（换字、同宽的字）时别的对象不用动：不留空的平移，免得白白重画它们所在的那一片
        if by == 0.0 {
            continue;
        }
        let Some(before) = writers.objs[member].matrix() else {
            for object in objects {
                page.destroy_object(object);
            }
            return Err(EditError::NoTextPage);
        };
        let mut after = before;
        after.e += by * dx;
        after.f += by * dy;
        shifts.push(Shifted {
            member,
            before,
            after,
        });
    }
    let main = planned.main_writer.map_or(0, |(_, w)| w);
    let tier = match planned.tier {
        1 => EditTier::Tier1,
        2 => EditTier::Tier2,
        _ => EditTier::Tier3,
    };
    let font_replaced = !planned.substituted.is_empty();
    let substitute_font = planned
        .first_substitute
        .map(|(_, writer)| writers.name_of(writer, true));
    Ok(Rewritten {
        font: writers.name_of(main, false),
        plan: planned,
        objects,
        shifts,
        tier,
        font_replaced,
        substitute_font,
    })
}

/// 重新生成的字之间原来有字偶距（`TJ` 里的数）、字距（`Tc`）、词距（`Tw`），或者一串补位的空格（PDFium 读字时并成
/// 一个）：新对象里的字按字体的进距一个挨一个排，没改的字会挪位置。用 PDFium 的 `FPDFText_SetPositions` 把每个字钉在
/// 计划好的位置上。字和字之间的空隙分两种：
/// - 前一个字是空白的：偏差多大都钉（那里本来就有空格字符，读回来还是一个空格）；
/// - 别的：偏差超过字偶距那种量级（字距等）时整段不钉——PDFium 会在钉出来的大空隙里生成空格，复制出来的字就多了
///   空格。整段按字体的进距排，没改的字间距会变（`Tz` 折进了文字矩阵，不受影响）。
fn keep_positions(writers: &LineWriters<'_>, segment: &Segment, object: &PageObject<'_>) {
    let n = segment.text.len();
    if n < 2 {
        return;
    }
    let Some(matrix) = writers.objs[segment.style].matrix() else {
        return;
    };
    let along = matrix.a.hypot(matrix.b);
    if along <= 1e-6 {
        return;
    }
    let size = writers.view.read.objects[segment.style].size;
    // 前一个字不是空白、是空白的空隙里各自最大的偏差
    let (mut tight, mut after_space) = (0.0_f32, 0.0_f32);
    for k in 0..n - 1 {
        let natural = writers.advance(segment.style, segment.writer, segment.text[k]);
        let off = ((segment.starts[k + 1] - segment.starts[k]) - natural).abs();
        if segment.text[k].is_whitespace() {
            after_space = after_space.max(off);
        } else {
            tight = tight.max(off);
        }
    }
    if tight > KEEP_EM * size || tight.max(after_space) <= KEEP_MIN {
        return;
    }
    let first = segment.starts[0];
    let positions: Vec<f32> = segment.starts[1..]
        .iter()
        .map(|start| (start - first) / along)
        .collect();
    // 设不上（PDFium 里这个对象的字数和这一段对不上）就算了，按进距排
    let _ = object.set_char_positions(&positions);
}

fn build_objects(
    embed: Embed<'_>,
    page: &Page<'_>,
    writers: &LineWriters<'_>,
    planned: &Plan,
    slots: &mut [Option<PageObject<'static>>],
) -> Result<()> {
    let view = writers.view;
    let pose = |style: usize, start: f32| -> Result<(Matrix, f32)> {
        let object = &writers.objs[style];
        let mut matrix = object.matrix().ok_or(EditError::NoTextPage)?;
        let first = view.read.objects[style].chars.start;
        let shift = start - view.read.chars[first].start;
        matrix.e += shift * view.read.dir.0;
        matrix.f += shift * view.read.dir.1;
        Ok((matrix, object.font_size().unwrap_or(12.0)))
    };
    // 用页面上已有字体写的段，一段一个对象；用整字体写的段，同一款字体共用一份子集
    let mut faces: Vec<(WriterId, RunFont)> = Vec::new();
    let mut runs: Vec<Vec<Run>> = Vec::new();
    let mut face_segments: Vec<usize> = Vec::new();
    for (i, segment) in planned.segments.iter().enumerate() {
        let text: String = segment.text.iter().collect();
        match writers.kinds.get(segment.writer) {
            Some(Kind::Orig(font)) => {
                let entry = &writers.fonts[*font];
                let donor = writers.objs[entry.object]
                    .font()
                    .ok_or(EditError::NoTextPage)?;
                let (matrix, size) = pose(segment.style, segment.starts[0])?;
                let object = tier1_with(
                    page,
                    &writers.objs[segment.style],
                    &donor,
                    &entry.sample,
                    &text,
                    size,
                    matrix,
                )
                .map_err(skip_error)?;
                slots[i] = Some(object);
            }
            Some(Kind::Face { face, display, .. }) => {
                let at = match faces.iter().position(|(w, _)| *w == segment.writer) {
                    Some(at) => at,
                    None => {
                        faces.push((
                            segment.writer,
                            RunFont {
                                face: Arc::clone(face),
                                family: display.clone(),
                            },
                        ));
                        faces.len() - 1
                    }
                };
                runs.push(vec![Run { font: at, text }]);
                face_segments.push(i);
            }
            None => return Err(EditError::NotEditable),
        }
    }
    if face_segments.is_empty() {
        return Ok(());
    }
    let run_plan = RunPlan {
        fonts: faces.into_iter().map(|(_, font)| font).collect(),
        lines: runs,
        substituted: Vec::new(),
        first_substitute: None,
    };
    let composed = compose_runs(embed.doc, &run_plan).map_err(compose_error)?;
    for (line, &i) in face_segments.iter().enumerate() {
        let segment = &planned.segments[i];
        let Some(run) = composed.lines.get(line).and_then(|runs| runs.first()) else {
            return Err(EditError::NotEditable);
        };
        let Some(Some(font)) = composed.fonts.get(run.font) else {
            return Err(EditError::NotEditable);
        };
        let (matrix, size) = pose(segment.style, segment.starts[0])?;
        let object = PageObject::new_text(embed.page, font, size, matrix)?;
        // 复合字体走 Identity-H：字符码是子集里的新 GID，不能用 SetText
        if !object.set_charcodes(&run.charcodes) {
            page.destroy_object(object);
            return Err(EditError::Subset("写不进字符码".to_owned()));
        }
        copy_text_style(&writers.objs[segment.style], &object);
        slots[i] = Some(object);
    }
    Ok(())
}
