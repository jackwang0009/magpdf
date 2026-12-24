//! `text.checkNumbers`（《接口协议》）：读页面上看得见的文字，认出哪些字在同一行，交给
//! [`magpdf_components::number_scan`] 找校验位不对的箱号、空运单号，算出它们在页面上的位置。只读。
//!
//! 不查的：MagPDF 组件里的字（填写时已经查过）、不可见的字（扫描件的识别文字层）、页面裁掉的部分、隐藏着的对象，
//! 还有看不见的字（和底色一样、被盖住）。

use std::collections::{BTreeSet, HashMap, HashSet};

use magpdf_components::number_scan::{self, Kind};
use magpdf_ipc::messages::{NumberKind, WrongNumber};
use magpdf_text::{FontInfo, Glyph, LayoutParams, PageText, Point, analyze, collect_rulings};
use pdfium_sys::{
    Matrix, ObjectKind, Page, PageGeometry, PageObject, Rect, RenderFlags, Result, TextPage,
    render_with_matrix,
};

use crate::component::ComponentSpec;
use crate::ocr_layer::is_ocr_layer;

/// 两个字之间空出超过字号这么多，当中间有一个空格。
const SPACE_EM: f32 = 0.2;
/// 同一个字在同一处画了两遍（描边、假粗体、阴影）：起点差在字号这么多以内的只留一个。
const DOUBLED_EM: f32 = 0.15;
/// 基线差在字号这么多以内的几段，算同一行（表格里同一行的几格）。
const ROW_EM: f32 = 0.5;
/// 一个号码至少有这么多个数字（箱号 7 个）。整页都凑不够的不用看。
const FEWEST_DIGITS: usize = 7;
/// 检查看不看得见时画页面的分辨率：像素每 pt。
const CHECK_SCALE: f64 = 2.0;
/// 框里最亮和最暗差不到这么多，当作看不见。
const VISIBLE_CONTRAST: u8 = 40;
/// 检查看不看得见时位图的边长上限。
const MAX_CHECK_SIDE: f64 = 2000.0;

/// 找页面上校验位不对的编号，从上到下。`skip` 是不查的对象层级（界面上隐藏着的）。
pub fn check_numbers(page: &Page<'_>, skip: &[usize]) -> Result<Vec<WrongNumber>> {
    let text = page.text()?;
    let enough = (0..text.char_count())
        .filter(|&i| {
            text.unicode(i)
                .and_then(char::from_u32)
                .is_some_and(|c| c.is_ascii_digit())
        })
        .nth(FEWEST_DIGITS - 1)
        .is_some();
    if !enough {
        return Ok(Vec::new());
    }
    let page_text = visible_text(page, &text, skip);
    let layout = analyze(&page_text, &LayoutParams::default());
    let mut segments: Vec<Segment> = layout
        .lines
        .iter()
        .filter_map(|line| Segment::new(&page_text, &line.glyphs, line.angle))
        .collect();
    // 一行一行地查：同一方向、基线差不多的几段是同一行
    segments.sort_by(|a, b| {
        (a.angle.round() as i32)
            .cmp(&(b.angle.round() as i32))
            .then(a.baseline.total_cmp(&b.baseline))
    });
    let mut found = Vec::new();
    let mut start = 0;
    while start < segments.len() {
        let mut end = start + 1;
        while segments.get(end).is_some_and(|next| {
            let last = &segments[end - 1];
            next.angle.round() as i32 == last.angle.round() as i32
                && next.baseline - last.baseline <= ROW_EM * next.size.min(last.size)
        }) {
            end += 1;
        }
        let row = &mut segments[start..end];
        row.sort_by(|a, b| a.start.total_cmp(&b.start));
        // 整行只拼一次（几段排在同一行时，每段各拼一遍会越拼越多）：每一段前面的字就是它开头之前的那一截
        let mut all = String::new();
        let mut spans = Vec::with_capacity(row.len());
        for segment in row.iter() {
            let from = all.len();
            all.extend(segment.chars.iter().map(|&(c, _)| c));
            spans.push(from..all.len());
            all.push_str("  ");
        }
        for (segment, span) in row.iter().zip(spans) {
            for hit in number_scan::wrong_numbers(&all[span.clone()], &all[..span.start], &all) {
                let quad = segment.quad(&page_text, hit.range.clone());
                found.push((hit, quad));
            }
        }
        start = end;
    }
    if found.is_empty() {
        return Ok(Vec::new());
    }
    let geometry = geometry(page);
    let Some(to_display) = geometry.display_matrix() else {
        return Ok(Vec::new());
    };
    let mut wrong = Vec::with_capacity(found.len());
    for (hit, quad) in found {
        let quad = quad.map(|p| {
            let (x, y) = to_display.apply(p.x, p.y);
            [x, y]
        });
        if !visible(page, &quad)? {
            continue;
        }
        wrong.push(WrongNumber {
            kind: match hit.kind {
                Kind::Container => NumberKind::Container,
                Kind::Awb => NumberKind::Awb,
            },
            text: hit.text,
            corrected: hit.corrected,
            quad,
        });
    }
    let top = |w: &WrongNumber| {
        let ys = w.quad.iter().map(|p| p[1]);
        let xs = w.quad.iter().map(|p| p[0]);
        (
            ys.fold(f32::INFINITY, f32::min),
            xs.fold(f32::INFINITY, f32::min),
        )
    };
    wrong.sort_by(|a, b| {
        let (a, b) = (top(a), top(b));
        a.0.total_cmp(&b.0).then(a.1.total_cmp(&b.1))
    });
    Ok(wrong)
}

fn geometry(page: &Page<'_>) -> PageGeometry {
    PageGeometry {
        index: 0,
        width: page.width(),
        height: page.height(),
        rotation: page.rotation(),
        bounds: page.bounding_box(),
    }
}

/// 不查的文字对象（按 [`PageObject::handle_id`]）：`skip` 里的、组件里的、识别文字层里的，内容组里的也算。
fn excluded_objects(page: &Page<'_>, skip: &[usize]) -> HashSet<usize> {
    fn visit(object: &PageObject<'_>, excluded: bool, out: &mut HashSet<usize>) {
        let excluded = excluded || ComponentSpec::read(object).is_some() || is_ocr_layer(object);
        match object.kind() {
            ObjectKind::Text if excluded => {
                out.insert(object.handle_id());
            }
            ObjectKind::Form => {
                for child in object.form_objects() {
                    visit(&child, excluded, out);
                }
            }
            _ => {}
        }
    }
    let skip: BTreeSet<usize> = skip.iter().copied().collect();
    let mut out = HashSet::new();
    for (z, object) in page.objects().enumerate() {
        visit(&object, skip.contains(&z), &mut out);
    }
    out
}

/// 页面上看得见的字，做成认行用的输入。只取认行、认字要用的量（不取字体、颜色，几万个字的页上省得多）。
fn visible_text(page: &Page<'_>, text: &TextPage<'_>, skip: &[usize]) -> PageText {
    let excluded = excluded_objects(page, skip);
    let bounds = page.bounding_box();
    let params = LayoutParams::default();
    let mut out = PageText::new(page.width(), page.height());
    out.rotation = u8::try_from(page.rotation().rem_euclid(4)).unwrap_or(0);
    out.rulings = collect_rulings(page, params.ruling_max_thickness);
    out.fonts.push(FontInfo {
        name: String::new(),
        flags: 0,
        weight: None,
    });
    // 一个文字对象是不是不可见的
    let mut invisible: HashMap<usize, bool> = HashMap::new();
    for i in 0..text.char_count() {
        if text.is_generated(i) {
            continue;
        }
        let Some(object) = text.text_object(i) else {
            continue;
        };
        let handle = object.handle_id();
        if excluded.contains(&handle)
            || *invisible.entry(handle).or_insert_with(|| {
                object
                    .text_render_mode()
                    .is_some_and(|mode| mode.is_invisible())
            })
        {
            continue;
        }
        if let Some(glyph) = glyph(text, i, handle)
            && bounds.is_none_or(|bounds| inside(bounds, &glyph))
        {
            out.glyphs.push(glyph);
        }
    }
    out
}

fn glyph(text: &TextPage<'_>, i: usize, handle: usize) -> Option<Glyph> {
    let hyphen = text.is_hyphen(i);
    let unicode = if hyphen {
        u32::from('-')
    } else {
        text.unicode(i)?
    };
    let bbox = text.char_box(i)?;
    let (x, y) = text.char_origin(i)?;
    let matrix = text.char_matrix(i).unwrap_or(Matrix::IDENTITY);
    let vertical = matrix.c.hypot(matrix.d);
    let angle = matrix.b.atan2(matrix.a).to_degrees().rem_euclid(360.0);
    let size = text.font_size(i).unwrap_or(0.0).abs() as f32 * vertical;
    let size = if size > 1e-3 {
        size
    } else {
        bbox.height().max(1.0)
    };
    Some(Glyph {
        unicode,
        bbox: bbox.into(),
        loose_bbox: text.loose_char_box(i).map(Into::into),
        origin: Point::new(x as f32, y as f32),
        advance: 0.0,
        font_size: size,
        font_id: 0,
        angle,
        generated: false,
        unicode_map_error: false,
        hyphen: false,
        invisible: false,
        text_object: Some(handle),
    })
}

/// 字在可见页面里面（裁掉的部分不算）。
fn inside(bounds: Rect, glyph: &Glyph) -> bool {
    let rect = glyph.loose_bbox.unwrap_or(glyph.bbox);
    bounds.contains(
        (rect.left + rect.right) / 2.0,
        (rect.bottom + rect.top) / 2.0,
    )
}

/// 一行里连着的一段。
struct Segment {
    angle: f32,
    /// 基线在垂直于文字方向上的位置。
    baseline: f32,
    /// 沿文字方向从哪儿开始。
    start: f32,
    size: f32,
    /// 这一段的字，连同它在 [`PageText::glyphs`] 里的下标（认出来的空格没有）。
    chars: Vec<(char, Option<usize>)>,
}

/// 文字方向和它上方的单位向量。
fn axes(angle: f32) -> (Point, Point) {
    let (sin, cos) = angle.to_radians().sin_cos();
    (Point::new(cos, sin), Point::new(-sin, cos))
}

fn dot(p: Point, axis: Point) -> f32 {
    p.x * axis.x + p.y * axis.y
}

/// 一个字沿文字方向占多长（字体的进距）。
fn advance(glyph: &Glyph, along: Point) -> f32 {
    let rect = glyph.loose_bbox.unwrap_or(glyph.bbox);
    // 斜着的字的宽松框是外框，比进距长得多，按半个字号估
    let square = along.x.abs() < 0.02 || along.y.abs() < 0.02;
    let length = rect.width() * along.x.abs() + rect.height() * along.y.abs();
    if square && length > 0.0 {
        length
    } else {
        0.55 * glyph.font_size
    }
}

impl Segment {
    fn new(text: &PageText, glyphs: &[usize], angle: f32) -> Option<Self> {
        let (along, up) = axes(angle);
        let mut placed: Vec<(f32, usize)> = glyphs
            .iter()
            .filter_map(|&i| text.glyphs.get(i).map(|g| (dot(g.origin, along), i)))
            .collect();
        placed.sort_by(|a, b| a.0.total_cmp(&b.0));
        let first = *placed.first()?;
        let base = &text.glyphs[first.1];
        let mut chars: Vec<(char, Option<usize>)> = Vec::with_capacity(placed.len());
        // 上一个留下来的字：起点、终点
        let mut last: Option<(f32, f32)> = None;
        for (start, i) in placed {
            let glyph = &text.glyphs[i];
            let c = char::from_u32(glyph.unicode).unwrap_or(char::REPLACEMENT_CHARACTER);
            if let Some((previous, end)) = last {
                if start - previous < DOUBLED_EM * glyph.font_size
                    && chars.last().is_some_and(|&(p, _)| p == c)
                {
                    continue;
                }
                let spaced = c == ' ' || chars.last().is_some_and(|&(p, _)| p == ' ');
                if !spaced && start - end > SPACE_EM * glyph.font_size.min(base.font_size) {
                    chars.push((' ', None));
                }
            }
            chars.push((c, Some(i)));
            last = Some((start, start + advance(glyph, along)));
        }
        Some(Self {
            angle,
            baseline: dot(base.origin, up),
            start: first.0,
            size: base.font_size,
            chars,
        })
    }

    /// 第 `range` 个字外面的四点框（PDF 用户空间）：文字的左上、右上、右下、左下。
    fn quad(&self, text: &PageText, range: std::ops::Range<usize>) -> [Point; 4] {
        let (along, up) = axes(self.angle);
        let mut area = [
            f32::INFINITY,
            f32::INFINITY,
            f32::NEG_INFINITY,
            f32::NEG_INFINITY,
        ];
        for glyph in self.chars[range]
            .iter()
            .filter_map(|&(_, i)| text.glyphs.get(i?))
        {
            let start = dot(glyph.origin, along);
            let baseline = dot(glyph.origin, up);
            let size = glyph.font_size;
            area = [
                area[0].min(start),
                area[1].min(baseline - 0.2 * size),
                area[2].max(start + advance(glyph, along)),
                area[3].max(baseline + 0.8 * size),
            ];
        }
        let [u0, v0, u1, v1] = area;
        let at = |u: f32, v: f32| Point::new(along.x * u + up.x * v, along.y * u + up.y * v);
        [at(u0, v1), at(u1, v1), at(u1, v0), at(u0, v0)]
    }
}

/// 框里画出来有没有深浅：和底色一样的字、被色块盖住的字看不见。`quad` 是显示坐标。
fn visible(page: &Page<'_>, quad: &[[f32; 2]; 4]) -> Result<bool> {
    let fold = |axis: usize, pick: fn(f32, f32) -> f32| {
        quad.iter().map(|p| p[axis]).fold(quad[0][axis], pick)
    };
    let (x0, y0) = (fold(0, f32::min), fold(1, f32::min));
    let (x1, y1) = (fold(0, f32::max), fold(1, f32::max));
    let (width, height) = (f64::from(x1 - x0), f64::from(y1 - y0));
    if width <= 0.0 || height <= 0.0 {
        return Ok(false);
    }
    let scale = CHECK_SCALE.min(MAX_CHECK_SIDE / width.max(height));
    let matrix = Matrix {
        a: scale as f32,
        b: 0.0,
        c: 0.0,
        d: scale as f32,
        e: -x0 * scale as f32,
        f: -y0 * scale as f32,
    };
    let (w, h) = (
        (width * scale).ceil() as u32,
        (height * scale).ceil() as u32,
    );
    let bitmap = render_with_matrix(page, w, h, matrix, RenderFlags::ANNOT, 0xFFFF_FFFF)?;
    let (mut low, mut high) = (u8::MAX, u8::MIN);
    for y in 0..h {
        for [b, g, r, _] in bitmap.row(y).as_chunks::<4>().0 {
            let luma =
                ((u32::from(*r) * 299 + u32::from(*g) * 587 + u32::from(*b) * 114) / 1000) as u8;
            (low, high) = (low.min(luma), high.max(luma));
        }
    }
    Ok(high.saturating_sub(low) >= VISIBLE_CONTRAST)
}

#[cfg(test)]
mod tests;
