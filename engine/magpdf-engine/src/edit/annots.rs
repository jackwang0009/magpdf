//! 批注和表单域的列出、移动、删除（方案 4.1，《接口协议》12.3 的 `annot.*`）。
//!
//! 批注不在页面内容流里，对象那一套（`obj.*`、`edit.*`）管不到；编号是它在页面 `/Annots` 里的序号，这次打开期间不变
//! （删掉的也占着号）。PDFium 的公开接口能改的只有 `/Rect`、`/F` 和字符串键，摘下来的批注放不回去，所以会话里：
//!
//! - 移动改 `/Rect`；删除给 `/F` 加上 `Hidden`（PDFium 画页面、拍平表单域、打印都不再画它），同一页上回复它的批注
//!   （`/IRT` 指着它的，一层一层往下）一起删；
//! - 两样都在批注字典上记私有键 `/MagAnnot`（写法只有一份：[`magpdf_content::pdf::annots::Mark`]），写文件时由那一遍
//!   （[`magpdf_content::pdf::annots::apply`]）落实：删掉的真的拿掉，挪过的别的几何量补齐，键去掉。
//!
//! 例外：PDFium 现做过外观的文字标记批注（高亮、下划线、删除线、波浪线，字典上写着 `PDFIUM_HasGeneratedAP true`），
//! PDFium 照 `/QuadPoints` 的外接框画，不看 `/Rect`。只改 `/Rect` 画面上不动，所以会话里 `/QuadPoints`、弹出框的
//! `/Rect` 跟着一起挪（`FPDFAnnot_SetAttachmentPoints`），私有键里不记位移：`M` 记的是 `/Rect` 比别的几何量多挪的，
//! 这里没有多挪的。

use std::collections::{BTreeMap, BTreeSet};
use std::ffi::CStr;

use magpdf_content::pdf::annots::Mark;
use magpdf_ipc::messages::{
    ANNOT_ITEMS_MAX, ANNOT_TEXT_MAX_CHARS, AnnotKind, AnnotSummary, FormFieldKind,
};
use pdfium_sys::{
    Annot, Matrix, Page, Rect, RenderFlags, generates_appearance, raw, render_with_matrix,
};

use super::{Atom, Change, ChangeLog, EditError, KEPT_PAGES, Result, Session};

/// 私有键（[`magpdf_content::pdf::annots::KEY`]，测试钉住两边一样）。
const KEY: &CStr = c"MagAnnot";
/// PDFium 给批注现做外观时记的记号。
const GENERATED: &CStr = c"PDFIUM_HasGeneratedAP";
const HIDDEN: i32 = raw::FPDF_ANNOT_FLAG_HIDDEN as i32;
/// 屏幕上不画的两种。
const NOT_SHOWN: i32 = (raw::FPDF_ANNOT_FLAG_HIDDEN | raw::FPDF_ANNOT_FLAG_NOVIEW) as i32;
const NO_ROTATE: i32 = raw::FPDF_ANNOT_FLAG_NOROTATE as i32;

const SIGNED_FIELD: &str = "签过名的签名域不能挪、不能删";
const MAYBE_SIGNATURE: &str = "文档签过名，这个控件可能是签名域的一部分，不能挪、不能删";
const XFA_FIELD: &str = "这份是 XFA 表单，表单域在这里改了别的软件不认";

/// 批注字典上会话里改的那几样，撤销、重做照着设回去。
#[derive(Debug, Clone, PartialEq)]
pub(super) struct AnnotState {
    /// `/Rect`，照写的次序。
    rect: Rect,
    /// `/F`，没有时是 0。
    flags: i32,
    /// 原来有没有 `/F`（删除记号里要写）。
    had_flags: bool,
    /// 私有键的值，没有这个键时是空串。
    mark: String,
    /// `/QuadPoints`：只记 PDFium 照它画的那几种（见本模块开头），别的批注是空的。
    quads: Vec<[f32; 8]>,
    /// 同上：弹出框的 `/Rect`。
    popup: Option<Rect>,
    /// 这个样子在屏幕上占的框，重画用；藏着、没有面积时是 `None`。
    shown: Option<Rect>,
}

impl AnnotState {
    fn read(annot: &Annot<'_>, rotation: i32) -> Result<Self> {
        let rect = annot.rect().ok_or(pdfium_sys::Error::PageObject)?;
        let (quads, popup) = if draws_by_quads(annot) {
            let popup = annot.linked(c"Popup").and_then(|popup| popup.rect());
            (annot.quads(), popup)
        } else {
            (Vec::new(), None)
        };
        let mark = if annot.has_key(KEY) {
            annot.string(KEY)
        } else {
            String::new()
        };
        Ok(Self {
            rect,
            flags: annot.flags(),
            had_flags: annot.has_key(c"F"),
            mark,
            quads,
            popup,
            shown: shown_box(annot, rotation),
        })
    }

    fn mark(&self) -> Mark {
        Mark::parse(self.mark.as_bytes()).unwrap_or_default()
    }

    /// 挪 `(dx, dy)` 以后的样子。
    fn moved(&self, dx: f32, dy: f32) -> Self {
        let mut after = self.clone();
        after.rect = shift(self.rect, dx, dy);
        after.shown = self.shown.map(|shown| shift(shown, dx, dy));
        if self.quads.is_empty() {
            let mut mark = self.mark();
            let (x, y) = mark.moved.unwrap_or_default();
            let (x, y) = (x + f64::from(dx), y + f64::from(dy));
            // 挪回原处的不记（记号最多 6 位小数）
            mark.moved = (x.abs() >= 5e-7 || y.abs() >= 5e-7).then_some((x, y));
            after.mark = mark.to_string();
        } else {
            after.quads = self
                .quads
                .iter()
                .map(|quad| std::array::from_fn(|i| quad[i] + if i % 2 == 0 { dx } else { dy }))
                .collect();
            after.popup = self.popup.map(|popup| shift(popup, dx, dy));
        }
        after
    }

    /// 删掉以后的样子。
    fn deleted(&self) -> Self {
        let mut after = self.clone();
        let mut mark = self.mark();
        mark.deleted = Some(self.had_flags.then_some(i64::from(self.flags)));
        after.mark = mark.to_string();
        after.flags |= HIDDEN;
        after.shown = None;
        after
    }

    /// 把 `annot` 从 `from` 改成这个样子，只写变了的。
    fn write(&self, annot: &Annot<'_>, from: &Self) -> Result<()> {
        if self.rect != from.rect {
            annot.set_rect(self.rect)?;
        }
        if self.flags != from.flags {
            annot.set_flags(self.flags)?;
        }
        // 键删不掉：原来没有、现在也没什么可记的就不添
        if self.mark != from.mark && (!self.mark.is_empty() || annot.has_key(KEY)) {
            annot.set_string(KEY, &self.mark)?;
        }
        for (index, (quad, old)) in self.quads.iter().zip(&from.quads).enumerate() {
            if quad != old {
                annot.set_quad(index, *quad)?;
            }
        }
        if self.popup != from.popup
            && let Some(rect) = self.popup
            && let Some(popup) = annot.linked(c"Popup")
        {
            popup.set_rect(rect)?;
        }
        Ok(())
    }
}

fn shift(rect: Rect, dx: f32, dy: f32) -> Rect {
    Rect {
        left: rect.left + dx,
        bottom: rect.bottom + dy,
        right: rect.right + dx,
        top: rect.top + dy,
    }
}

fn mark_of(annot: &Annot<'_>) -> Mark {
    if !annot.has_key(KEY) {
        return Mark::default();
    }
    Mark::parse(annot.string(KEY).as_bytes()).unwrap_or_default()
}

/// PDFium 照 `/QuadPoints` 画它（`CPDF_Annot::RectForDrawing`）。
fn draws_by_quads(annot: &Annot<'_>) -> bool {
    matches!(
        annot.subtype(),
        raw::FPDF_ANNOT_HIGHLIGHT
            | raw::FPDF_ANNOT_UNDERLINE
            | raw::FPDF_ANNOT_SQUIGGLY
            | raw::FPDF_ANNOT_STRIKEOUT
    ) && annot.value_type(GENERATED) == raw::FPDF_OBJECT_BOOLEAN
}

/// `/QuadPoints` 的外接框，和 PDFium 的算法一样（每个四边形取第三个点当左下、第二个点当右上，整理以后合起来）。
fn quads_box(quads: &[[f32; 8]]) -> Option<Rect> {
    quads
        .iter()
        .map(|q| {
            normalized(Rect {
                left: q[4],
                bottom: q[5],
                right: q[2],
                top: q[3],
            })
        })
        .reduce(|a, b| Rect {
            left: a.left.min(b.left),
            bottom: a.bottom.min(b.bottom),
            right: a.right.max(b.right),
            top: a.top.max(b.top),
        })
}

fn normalized(rect: Rect) -> Rect {
    Rect {
        left: rect.left.min(rect.right),
        bottom: rect.bottom.min(rect.top),
        right: rect.left.max(rect.right),
        top: rect.bottom.max(rect.top),
    }
}

/// 屏幕上占的框（PDF 用户空间）。一般是 `/Rect`，照 `/QuadPoints` 画的是它们的外接框。带 `NoRotate`、页面又转过的
/// 批注，PDFium 绕框的左上角把它转回来画（`cpdf_annot.cpp` 的 `FPDFDOC_Annot_GetMatrix`）；表单域画的时候先拍平进
/// 页面（[`crate::print_forms`]），跟着页面转，不看这个标志。藏着、没有面积的是 `None`。
fn shown_box(annot: &Annot<'_>, rotation: i32) -> Option<Rect> {
    let flags = annot.flags();
    if flags & NOT_SHOWN != 0 {
        return None;
    }
    let rect = if draws_by_quads(annot) {
        quads_box(&annot.quads())?
    } else {
        normalized(annot.rect()?)
    };
    let Rect {
        left,
        bottom,
        right,
        top,
    } = rect;
    let (width, height) = (right - left, top - bottom);
    if !(width > 0.0 && height > 0.0 && width.is_finite() && height.is_finite()) {
        return None;
    }
    if annot.subtype() == raw::FPDF_ANNOT_WIDGET || flags & NO_ROTATE == 0 {
        return Some(rect);
    }
    Some(match rotation.rem_euclid(4) {
        1 => Rect {
            left,
            bottom: top,
            right: left + height,
            top: top + width,
        },
        2 => Rect {
            left: left - width,
            bottom: top,
            right: left,
            top: top + height,
        },
        3 => Rect {
            left: left - height,
            bottom: top - width,
            right: left,
            top,
        },
        _ => rect,
    })
}

fn kind(subtype: u32) -> AnnotKind {
    match subtype {
        raw::FPDF_ANNOT_TEXT => AnnotKind::Text,
        raw::FPDF_ANNOT_FREETEXT => AnnotKind::FreeText,
        raw::FPDF_ANNOT_LINE => AnnotKind::Line,
        raw::FPDF_ANNOT_SQUARE => AnnotKind::Square,
        raw::FPDF_ANNOT_CIRCLE => AnnotKind::Circle,
        raw::FPDF_ANNOT_POLYGON => AnnotKind::Polygon,
        raw::FPDF_ANNOT_POLYLINE => AnnotKind::PolyLine,
        raw::FPDF_ANNOT_HIGHLIGHT => AnnotKind::Highlight,
        raw::FPDF_ANNOT_UNDERLINE => AnnotKind::Underline,
        raw::FPDF_ANNOT_SQUIGGLY => AnnotKind::Squiggly,
        raw::FPDF_ANNOT_STRIKEOUT => AnnotKind::StrikeOut,
        raw::FPDF_ANNOT_STAMP => AnnotKind::Stamp,
        raw::FPDF_ANNOT_CARET => AnnotKind::Caret,
        raw::FPDF_ANNOT_INK => AnnotKind::Ink,
        raw::FPDF_ANNOT_FILEATTACHMENT => AnnotKind::FileAttachment,
        raw::FPDF_ANNOT_REDACT => AnnotKind::Redact,
        raw::FPDF_ANNOT_WATERMARK => AnnotKind::Watermark,
        raw::FPDF_ANNOT_WIDGET => AnnotKind::Widget,
        _ => AnnotKind::Other,
    }
}

/// 控件字典自己的 `/FT`；写在上一级域上的够不着，不猜。
fn field_kind(annot: &Annot<'_>) -> Option<FormFieldKind> {
    match annot.string(c"FT").as_str() {
        "Tx" => Some(FormFieldKind::Text),
        "Btn" => Some(FormFieldKind::Button),
        "Ch" => Some(FormFieldKind::Choice),
        "Sig" => Some(FormFieldKind::Signature),
        _ => None,
    }
}

/// `/Contents`、`/T` 开头的几个字当名字用（规矩照 [`crate::text_names`]）：去掉首尾空白，中间连着的空白收成一个空格，
/// 控制符、零宽字符、私用区字符不要，最多 [`ANNOT_TEXT_MAX_CHARS`] 个字符。没有能用的字时是 `None`。
fn label_text(raw: &str) -> Option<String> {
    let mut text = String::new();
    let (mut count, mut space) = (0, false);
    for c in raw.chars() {
        if c.is_whitespace() {
            space = !text.is_empty();
            continue;
        }
        if c.is_control()
            || matches!(
                c,
                '\u{200B}'..='\u{200F}'
                    | '\u{202A}'..='\u{202E}'
                    | '\u{2060}'..='\u{2069}'
                    | '\u{FEFF}'
                    | '\u{FFFD}'
                    | '\u{E000}'..='\u{F8FF}'
                    | '\u{F0000}'..='\u{10FFFF}'
            )
        {
            continue;
        }
        let more = 1 + usize::from(space);
        if count + more > ANNOT_TEXT_MAX_CHARS {
            break;
        }
        if std::mem::take(&mut space) {
            text.push(' ');
        }
        text.push(c);
        count += more;
    }
    (!text.is_empty()).then_some(text)
}

/// 决定表单域能不能动的两件事。
#[derive(Debug, Clone, Copy)]
struct Form {
    signed: bool,
    xfa: bool,
}

/// 不能挪、不能删的原因（给用户看的话）。
fn fixed(annot: &Annot<'_>, form: Form) -> Option<&'static str> {
    if annot.subtype() != raw::FPDF_ANNOT_WIDGET {
        return None;
    }
    if form.signed {
        if !annot.has_key(c"FT") {
            return Some(MAYBE_SIGNATURE);
        }
        if field_kind(annot) == Some(FormFieldKind::Signature) && annot.has_key(c"V") {
            return Some(SIGNED_FIELD);
        }
    }
    form.xfa.then_some(XFA_FIELD)
}

/// `/Annots` 里第 `index` 项，屏幕上看得见才给。
fn summary(page: &Page<'_>, index: usize, rotation: i32, form: Form) -> Option<AnnotSummary> {
    let annot = page.annot(index)?;
    let subtype = annot.subtype();
    if subtype == raw::FPDF_ANNOT_POPUP || annot.flags() & NOT_SHOWN != 0 {
        return None;
    }
    let widget = subtype == raw::FPDF_ANNOT_WIDGET;
    // 不是表单域又没有外观流的画不出来（链接的边框 PDFium 不画）
    if !widget && !annot.has_normal_appearance() {
        return None;
    }
    if mark_of(&annot).deleted.is_some() {
        return None;
    }
    let rect = shown_box(&annot, rotation)?;
    let name = if widget { c"T" } else { c"Contents" };
    Some(AnnotSummary {
        id: u32::try_from(index).ok()?,
        kind: kind(subtype),
        rect: [rect.left, rect.bottom, rect.right, rect.top],
        text: label_text(&annot.string(name)),
        field: widget.then(|| field_kind(&annot)).flatten(),
        fixed: fixed(&annot, form).map(str::to_owned),
    })
}

/// 没有外观流、PDFium 画页面时会现做一个的批注，先让它做好：列出来的框和画出来的才对得上。现做是画带批注的页面时
/// 整页一起做的，画到页面以外的一个像素上就够：页面内容都在画布外面，图片不用解码。
fn make_appearances(page: &Page<'_>) -> Result<()> {
    let missing = (0..page.annot_count()).any(|index| {
        page.annot(index).is_some_and(|annot| {
            generates_appearance(annot.subtype())
                && annot.flags() & HIDDEN == 0
                && !annot.has_normal_appearance()
        })
    });
    if missing {
        let away = Matrix::translation(1e6, 1e6);
        render_with_matrix(page, 1, 1, away, RenderFlags::ANNOT, 0xFFFF_FFFF)?;
    }
    Ok(())
}

/// `roots` 和同一页上回复它们的批注（`/IRT` 指着它们的，一层一层往下）。
fn with_replies(page: &Page<'_>, roots: &[usize]) -> BTreeSet<usize> {
    let mut replies: BTreeMap<usize, Vec<usize>> = BTreeMap::new();
    for index in 0..page.annot_count() {
        let Some(annot) = page.annot(index) else {
            continue;
        };
        if !annot.has_key(c"IRT") {
            continue;
        }
        if let Some(to) = annot.linked(c"IRT").and_then(|to| page.annot_index(&to)) {
            replies.entry(to).or_default().push(index);
        }
    }
    let mut all: BTreeSet<usize> = roots.iter().copied().collect();
    let mut queue = roots.to_vec();
    while let Some(to) = queue.pop() {
        for &reply in replies.get(&to).into_iter().flatten() {
            if all.insert(reply) {
                queue.push(reply);
            }
        }
    }
    all
}

fn check_ids(ids: &[u32]) -> Result<()> {
    if ids.is_empty() {
        return Err(EditError::NoTarget);
    }
    if ids.len() > ANNOT_ITEMS_MAX as usize {
        return Err(EditError::Argument(format!(
            "一次最多 {ANNOT_ITEMS_MAX} 个批注和表单域"
        )));
    }
    let mut seen = BTreeSet::new();
    if !ids.iter().all(|&id| seen.insert(id)) {
        return Err(EditError::Argument("批注的编号有重复".to_owned()));
    }
    Ok(())
}

/// 历史记录里的说法：“移动批注”“删除表单域”“移动 3 个批注和表单域”。
fn step_label(verb: &str, chosen: &[AnnotSummary]) -> String {
    match chosen {
        [one] if one.kind == AnnotKind::Widget => format!("{verb}表单域"),
        [_] => format!("{verb}批注"),
        many => format!("{verb} {} 个批注和表单域", many.len()),
    }
}

impl Session<'_> {
    /// 第 `page` 页（PDFium 的页序号，页要在文档里）上屏幕上看得见的批注和表单域，按 `/Annots` 里的先后。不是修改；
    /// 第一次问时可能让 PDFium 给没有外观流的批注现做一个（画页面时一样会做）。
    pub fn annots(&mut self, page: usize) -> Result<Vec<AnnotSummary>> {
        let form = self.form_facts();
        self.doc.release_pages(KEPT_PAGES);
        let handle = self.doc.keep_page(page)?;
        make_appearances(&handle)?;
        let rotation = handle.rotation();
        Ok((0..handle.annot_count())
            .filter_map(|index| summary(&handle, index, rotation, form))
            .collect())
    }

    /// 挪这几个批注、表单域（《接口协议》`annot.move`），`delta` 是 PDF 用户空间的位移，`ids` 是 [`Self::annots`] 给的
    /// 编号。一条命令；有一个不在列表里、不能动的，整条不做。
    pub fn move_annots(&mut self, page: usize, ids: &[u32], delta: (f32, f32)) -> Result<Change> {
        check_ids(ids)?;
        self.ensure_annots_writable(page)?;
        let (dx, dy) = delta;
        if !(dx.is_finite() && dy.is_finite()) {
            return Err(EditError::Argument("位移要是有限的数".to_owned()));
        }
        let chosen = self.chosen_annots(page, ids)?;
        if dx == 0.0 && dy == 0.0 {
            return Ok(Change {
                version: self.version,
                pages: Vec::new(),
                pages_changed: false,
            });
        }
        let handle = self.doc.keep_page(page)?;
        let rotation = handle.rotation();
        let atoms = chosen
            .iter()
            .map(|summary| {
                let index = summary.id as usize;
                let annot = handle.annot(index).ok_or(pdfium_sys::Error::PageObject)?;
                let before = AnnotState::read(&annot, rotation)?;
                let after = before.moved(dx, dy);
                Ok(Atom::Annot {
                    page,
                    index,
                    before,
                    after,
                })
            })
            .collect::<Result<Vec<_>>>()?;
        drop(handle);
        self.commit(&step_label("移动", &chosen), atoms)
    }

    /// 删这几个批注、表单域（《接口协议》`annot.delete`），回复它们的一起删。一条命令；规矩同 [`Self::move_annots`]。
    pub fn delete_annots(&mut self, page: usize, ids: &[u32]) -> Result<Change> {
        check_ids(ids)?;
        self.ensure_annots_writable(page)?;
        let chosen = self.chosen_annots(page, ids)?;
        let form = self.form_facts();
        let handle = self.doc.keep_page(page)?;
        let rotation = handle.rotation();
        let roots: Vec<usize> = chosen.iter().map(|summary| summary.id as usize).collect();
        let mut atoms = Vec::new();
        for index in with_replies(&handle, &roots) {
            let Some(annot) = handle.annot(index) else {
                continue;
            };
            // 以前删过的回复：记着的原来的 /F 不能被现在的盖掉
            if mark_of(&annot).deleted.is_some() {
                continue;
            }
            if let Some(reason) = fixed(&annot, form) {
                return Err(EditError::AnnotFixed(reason.to_owned()));
            }
            let before = AnnotState::read(&annot, rotation)?;
            let after = before.deleted();
            atoms.push(Atom::Annot {
                page,
                index,
                before,
                after,
            });
        }
        drop(handle);
        self.commit(&step_label("删除", &chosen), atoms)
    }

    /// 第 `page` 页的批注动过几次（挪、删、撤销、重做，一个批注一步算一次）。屏幕上按页记着的东西看它过没过期。
    pub fn annot_revision(&self, page: usize) -> u64 {
        self.annot_revisions.get(&page).copied().unwrap_or(0)
    }

    /// 画第 `page` 页要不要带上 `FPDF_ANNOT`（见 [`Page::draws_annotations`]）。批注动过才重看。
    pub fn draws_annotations(&mut self, page: usize) -> Result<bool> {
        let revision = self.annot_revision(page);
        if let Some(&(seen, drawn)) = self.drawn_annots.get(&page)
            && seen == revision
        {
            return Ok(drawn);
        }
        self.doc.release_pages(KEPT_PAGES);
        let drawn = self.doc.keep_page(page)?.draws_annotations();
        self.drawn_annots.insert(page, (revision, drawn));
        Ok(drawn)
    }

    /// [`Atom::Annot`] 的一步：第 `index` 项从 `from` 改成 `to`。
    pub(super) fn apply_annot(
        &mut self,
        page: usize,
        index: usize,
        from: &AnnotState,
        to: &AnnotState,
        log: &mut ChangeLog,
    ) -> Result<()> {
        self.settle()?;
        self.doc.release_pages(KEPT_PAGES);
        let handle = self.doc.keep_page(page)?;
        let annot = handle.annot(index).ok_or(pdfium_sys::Error::PageObject)?;
        to.write(&annot, from)?;
        drop(annot);
        drop(handle);
        *self.annot_revisions.entry(page).or_default() += 1;
        log.page(page).annots = true;
        for shown in [from.shown, to.shown].into_iter().flatten() {
            log.painted(page, Some(shown));
        }
        Ok(())
    }

    /// 整份只能查看的文档（有坏页又补不了，见 [`crate::prepare`]）照别的修改一样拒绝。只能叠加的页、保真校验没过的页
    /// 上的批注照样能挪能删：不动页面的内容流。
    fn ensure_annots_writable(&self, page: usize) -> Result<()> {
        if self.source.read_only {
            return Err(EditError::PageNotEditable {
                page,
                reason: crate::prepare::BROKEN,
            });
        }
        Ok(())
    }

    fn form_facts(&self) -> Form {
        Form {
            signed: self.doc.signature_count() > 0,
            xfa: self.doc.is_xfa(),
        }
    }

    /// `ids` 这几个在 [`Self::annots`] 里的样子，按给的先后；有不在里面的、不能动的就报错。
    fn chosen_annots(&mut self, page: usize, ids: &[u32]) -> Result<Vec<AnnotSummary>> {
        let listed = self.annots(page)?;
        let chosen = ids
            .iter()
            .map(|&id| {
                listed
                    .binary_search_by_key(&id, |summary| summary.id)
                    .map(|at| listed[at].clone())
                    .map_err(|_| EditError::NoAnnot { page, id })
            })
            .collect::<Result<Vec<_>>>()?;
        if let Some(reason) = chosen.iter().find_map(|summary| summary.fixed.clone()) {
            return Err(EditError::AnnotFixed(reason));
        }
        Ok(chosen)
    }
}

#[cfg(test)]
mod tests;
