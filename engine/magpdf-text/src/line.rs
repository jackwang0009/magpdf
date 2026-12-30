//! 按整行改原有文字（方案 5.1、5.2 的细化）：读出一行、新旧两串比对、算出哪些对象不动、哪些平移、哪些重新生成。
//!
//! 别的软件导出的一行中英文，通常中文一个文字对象、英文数字另一个对象，甚至一个词一个对象。只改点到的那一个对象，
//! 改长了会盖住右边那一段；往英文里加一个汉字，整个对象都换成黑体。这里把一行当作一串字来改：
//!
//! 1. [`read_line`] 把同一行里相连的、能改的对象读成一串旧字（[`OldChar`]），两个对象之间看上去有空格、文件里没有空格字符的
//!    地方补一个空格（不属于任何对象）；
//! 2. [`diff_chars`] 新旧两串从头、从尾比，中间不一样的是改动的部分；
//! 3. [`plan`] 定每个对象的命运：全在前面没变部分里的不动（[`Fate::Keep`]），全在后面没变部分里的沿基线平移改动部分前后的
//!    宽度差（[`Fate::Shift`]），碰到改动部分的重新生成（[`Fate::Regenerate`]，一个字都不剩就删掉 [`Fate::Delete`]）。
//!    重新生成的字按“样式来源对象 + 写字办法”分成一段一段（[`Segment`]）。
//!
//! 一行字靠右、居中时，宽度的变化不全让后面承担：靠右的右端不动、前面的字往左让，居中的两边各让一半
//! （[`Plan::lead`]、[`Plan::delta`]）。改了数值的栏位照原来的样子对齐。靠哪边按栏位框认（[`align_in`]），没有框时按同一栏
//! 别的行认（[`align_by_peers`]）。
//!
//! 这里只有算法，不碰 PDFium：每个字用什么字体写（[`Writers`]）由调用方回答，生成文字对象、找栏位框在 [`crate::line_edit`]。
//! 位置都是沿基线方向的投影（页面坐标单位），基线方向是点的那个对象的方向。

use std::collections::{BTreeMap, BTreeSet};
use std::ops::Range;

use crate::geom::Point;
use crate::glyph::{Glyph, PageText};
use crate::layout::Layout;

/// 两个相邻对象（或对象里 PDFium 生成了空格的地方）之间的空隙超过这个字号倍数，就当作中间有一个空格。
const SPACE_GAP_EM: f32 = 0.15;
/// 相邻对象允许压着的字号倍数（斜体字、字偶距会让相邻的字稍微压在一起），再多就当作文字叠在一起、不改。
const OVERLAP_EM: f32 = 0.25;
/// 一个对象里相邻两个字的起点允许倒退的字号倍数（几个字叠在同一个原点上的合成字）。
const BACKSTEP_EM: f32 = 0.05;
/// 沿基线的平移小于这个（点）就当作没有平移；坐标很大时还要放宽到几格浮点误差（见 `plan`）。
const SHIFT_NOISE: f32 = 1e-3;

// 认对齐用的几个量（[`align_in`]）。依据的样本是 Crystal Reports 导出的报关单：每个栏位一个矩形剪切，框高是一行字
// （8.2 pt 的字、11 pt 高的框）；靠右的数值右端离框右边 0.3–0.6 pt（0.04–0.07 个字号），靠左的字左端贴着框左边。
/// 两个栏位框的左右两边各差不超过这么多（点）算同一个框。
const SAME_BOX: f32 = 0.01;
/// 栏位框是一行高的框：比这么多个字号高的剪切（整页、整块的）不算栏位框。
const BOX_HEIGHT_EM: f32 = 3.0;
/// 字超出框的一边这么多个字号以上时认不出对齐。
const OVERFLOW_EM: f32 = 0.5;
/// 字的一端离框边不超过这么多个字号，算贴着这一边。
const FLUSH_EM: f32 = 0.25;
/// 靠右时左边空出来的要比右边多这么多个字号以上。
const END_SLACK_EM: f32 = 0.25;
/// 居中时两边空出来的都要有这么多个字号以上……
const CENTER_INSET_EM: f32 = 0.5;
/// ……而且两边相差不超过这么多个字号。
const CENTER_SKEW_EM: f32 = 0.1;

// 没有栏位框时按同一栏别的行认（[`align_by_peers`]）用的几个量。依据的样本是报关单下方的合计块：一个 `BT` 里用 `Td` 挪位置，
// 四个数各是一个 9.65 pt 的对象，右端按进距算都在 579.78–579.79（差 0.013 pt 以内），行距 18–24 pt（约 2–2.5 个字号）。
/// 两行的左端（右端、中点）差在这么多个字号以内算对齐（9.65 pt 的字约 0.19 pt）。
const EDGE_AGREE_EM: f32 = 0.02;
/// 基线上下差超过这么多个字号才算另一排：同一排的别的栏位不当同伴。
const PEER_GAP_EM: f32 = 0.5;
/// 同伴最远隔这么多个字号：同一栏的行通常挨得不远。
const PEER_REACH_EM: f32 = 20.0;
/// 同伴的字号和点到的对象差在这个比例以内算一样。
const PEER_SIZE_RATIO: f32 = 0.01;
/// 按右端认靠右时，这一段和投靠右票的行看得见的字都不超过这么多个字号宽：正文整行的右端天然对齐（两端对齐、汉字等宽），
/// 首行缩进的段落首行和别的行就是“只有右端一样”，这样的长行不能算。数值远到不了这么宽（`1,234,567,890.00` 约 9 个字号）。
const PEER_VALUE_EM: f32 = 15.0;

/// 范围里的一个旧字。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct OldChar {
    pub ch: char,
    /// 属于 [`LineRead::objects`] 里的哪个对象；补出来的空格没有。
    pub owner: Option<usize>,
    /// 沿基线方向的起点和终点。同一个对象里，终点是下一个字的起点（字偶距、字距、词距都算进前一个字的进距里）；
    /// 对象最后一个字的终点是起点加字体的进距。
    pub start: f32,
    pub end: f32,
}

/// 范围里的一个文字对象。
#[derive(Debug, Clone, PartialEq)]
pub struct LineObject {
    /// PDFium 的对象句柄（[`Glyph::text_object`]）。
    pub handle: usize,
    /// 它的字在 [`LineRead::chars`] 里的区间；对象里 PDFium 生成了空格的地方，区间里夹着 `owner` 为空的补出来的空格。
    pub chars: Range<usize>,
    /// 页面上看到的字号（页面坐标单位）：第一个字的。
    pub size: f32,
    /// [`PageText::fonts`] 里的字体编号：第一个字的。
    pub font_id: u32,
}

/// 一行字靠哪边（见 [`align_in`]、[`align_by_peers`]）。改字时宽度的变化照它分给两边（见 [`plan`]）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Align {
    /// 靠左（认不出来时也当靠左）：前面的字不动，后面的字平移宽度差。
    #[default]
    Start,
    /// 居中：两边各让一半。
    Center,
    /// 靠右：右端不动，前面的字往左让。
    End,
}

/// 栏位框：一个对象的剪切露出的范围（页面坐标）。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ColumnBox {
    pub left: f32,
    pub right: f32,
    pub height: f32,
}

/// 读出来的一行（或者一个对象）。
#[derive(Debug, Clone, PartialEq)]
pub struct LineRead {
    /// 基线方向（单位向量），所有位置都是投影到它上面的。
    pub dir: (f32, f32),
    /// 范围里的对象，按阅读顺序（沿基线方向从前往后）。
    pub objects: Vec<LineObject>,
    /// 范围里的旧字，按阅读顺序。
    pub chars: Vec<OldChar>,
    /// 点的那个对象在 `objects` 里的下标。
    pub clicked: usize,
    /// 点的那个对象自己不能改时的原因（可以直接显示）。
    pub blocked: Option<String>,
    /// 同一行里没进范围的、能改的别的对象的句柄：选字体时当“别的对象的字体”用。
    pub donors: Vec<usize>,
    /// 点的对象是从右往左写的文字（阿拉伯文、希伯来文等）又只改这一个对象：字的先后和位置要按双向排版算，原型不拆开改，
    /// [`plan`] 把整个对象的字都当作改了，和原来整个对象重写的改字一样。
    pub rewrite_whole: bool,
    /// 靠哪边。[`read_line`] 读不到页面上的剪切，只填默认值；[`crate::line_edit::read_view`] 读完以后判定。
    pub align: Align,
}

impl LineRead {
    /// 整行的字，两个对象之间补出来的空格也在里面。
    pub fn text(&self) -> String {
        self.chars.iter().map(|c| c.ch).collect()
    }

    /// 每个对象的字在 [`Self::text`] 里的区间（按字符数）。
    pub fn segments(&self) -> Vec<Range<usize>> {
        self.objects.iter().map(|o| o.chars.clone()).collect()
    }

    /// 点的那个对象里的字在 [`Self::text`] 里的区间。
    pub fn clicked_chars(&self) -> Range<usize> {
        self.objects
            .get(self.clicked)
            .map_or(0..0, |o| o.chars.clone())
    }

    fn solo_blocked(handle: usize, reason: &str) -> Self {
        Self {
            dir: (1.0, 0.0),
            objects: vec![LineObject {
                handle,
                chars: 0..0,
                size: 0.0,
                font_id: 0,
            }],
            chars: Vec::new(),
            clicked: 0,
            blocked: Some(reason.to_owned()),
            donors: Vec::new(),
            rewrite_whole: false,
            align: Align::Start,
        }
    }
}

/// 基线是水平的、从左往右。
pub(crate) fn is_level(dir: (f32, f32)) -> bool {
    dir.0 > 0.0 && dir.1.abs() < 1e-3
}

/// 按栏位框认这一行靠哪边：`boxes` 是 `read.objects` 各自的栏位框，没有框的是 `None`。
///
/// 认得出靠右、居中要同时满足：基线水平从左往右；每个对象都有栏位框、是同一个框、框是一行高的；字没有超出框太多。
/// 可见的字（不算空白）左端离框左边 `before`、右端离框右边 `after`（字号按点的那个对象）：
/// - 右边贴着框、左边没贴着、左边空得更多：靠右；
/// - 两边都空着，而且空得差不多：居中；
/// - 其余靠左。左端贴着框左边的字（放不下、右边被剪掉一点的长文字也是这样）一律当靠左。
pub fn align_in(read: &LineRead, boxes: &[Option<ColumnBox>]) -> Align {
    if !is_level(read.dir) || read.rewrite_whole || boxes.len() != read.objects.len() {
        return Align::Start;
    }
    let Some(em) = read.objects.get(read.clicked).map(|o| o.size) else {
        return Align::Start;
    };
    let mut column: Option<ColumnBox> = None;
    for found in boxes {
        let Some(found) = *found else {
            return Align::Start;
        };
        let same = column.is_none_or(|c| {
            (c.left - found.left).abs() <= SAME_BOX && (c.right - found.right).abs() <= SAME_BOX
        });
        if !same || found.height > BOX_HEIGHT_EM * em {
            return Align::Start;
        }
        column.get_or_insert(found);
    }
    let visible = Extent::of(read.chars.iter().map(|c| (c.ch, c.start, c.end)));
    let (Some(column), Some(visible)) = (column, visible) else {
        return Align::Start;
    };
    let before = visible.left - column.left;
    let after = column.right - visible.right;
    if before.min(after) < -OVERFLOW_EM * em {
        Align::Start
    } else if after <= FLUSH_EM * em
        && before > FLUSH_EM * em
        && before - after >= END_SLACK_EM * em
    {
        Align::End
    } else if before.min(after) >= CENTER_INSET_EM * em
        && (before - after).abs() <= CENTER_SKEW_EM * em
    {
        Align::Center
    } else {
        Align::Start
    }
}

/// 这一行的对象一个栏位框都没有（读不到，或者只有比一行高的整页、整块剪切）：这时按同一栏别的行认（[`align_by_peers`]）。
pub fn has_no_column(read: &LineRead, boxes: &[Option<ColumnBox>]) -> bool {
    let Some(em) = read.objects.get(read.clicked).map(|o| o.size) else {
        return false;
    };
    boxes
        .iter()
        .all(|found| found.is_none_or(|b| b.height > BOX_HEIGHT_EM * em))
}

/// 没有栏位框时按同一栏别的行认这一行靠哪边。
///
/// 同伴是排版分析出来的别的行：水平从左往右，字号和点到的对象一样，可见性一样，基线和这一段上下隔开
/// [`PEER_GAP_EM`] 到 [`PEER_REACH_EM`] 个字号。每个同伴拿看得见的字的左端、右端、中点和这一段比（量法和 [`OldChar`] 一样）：
///
/// - 只有右端一样：记一票靠右（同伴比 [`PEER_VALUE_EM`] 个字号宽的不记）；
/// - 只有左端一样：记一票靠左；
/// - 两端都一样（一样宽，两端对齐的段落就是这样）：看不出来，不记票；
/// - 两端都不一样、中点一样：记一票居中。
///
/// 靠右的票比靠左的多、这一段不超过 [`PEER_VALUE_EM`] 个字号宽、这一段或投靠右票的行里有数字，算靠右；靠右、靠左一张
/// 没有，居中至少两张，算居中；其余靠左。
pub fn align_by_peers(page: &PageText, layout: &Layout, read: &LineRead) -> Align {
    if !is_level(read.dir) || read.rewrite_whole || read.blocked.is_some() {
        return Align::Start;
    }
    let Some(own) = read.objects.get(read.clicked) else {
        return Align::Start;
    };
    let first = page
        .glyphs
        .iter()
        .find(|g| !g.generated && g.text_object == Some(own.handle));
    let chars = read.chars.iter().map(|c| (c.ch, c.start, c.end));
    let (Some(first), Some(visible)) = (first, Extent::of(chars)) else {
        return Align::Start;
    };
    let em = own.size;
    // 基线的位置：原点投影到基线的垂直方向上
    let normal = (-read.dir.1, read.dir.0);
    let baseline = project(first.origin, normal);
    let mine: BTreeSet<usize> = read.objects.iter().map(|o| o.handle).collect();
    let close = |a: f32, b: f32| (a - b).abs() <= EDGE_AGREE_EM * em;

    let (mut start_votes, mut end_votes, mut center_votes) = (0, 0, 0);
    let mut numeric = visible.numeric;
    for line in &layout.lines {
        if (line.font_size - em).abs() > PEER_SIZE_RATIO * em {
            continue;
        }
        let Some((peer, origin)) = peer_line(page, &line.glyphs, &mine, first.invisible, read.dir)
        else {
            continue;
        };
        let apart = (project(origin, normal) - baseline).abs();
        if apart <= PEER_GAP_EM * em || apart > PEER_REACH_EM * em {
            continue;
        }
        match (
            close(peer.left, visible.left),
            close(peer.right, visible.right),
        ) {
            (true, false) => start_votes += 1,
            (false, true) if peer.width() <= PEER_VALUE_EM * em => {
                end_votes += 1;
                numeric |= peer.numeric;
            }
            (false, false) if close(peer.middle(), visible.middle()) => center_votes += 1,
            _ => {}
        }
    }
    if end_votes > start_votes && numeric && visible.width() <= PEER_VALUE_EM * em {
        Align::End
    } else if end_votes == 0 && start_votes == 0 && center_votes >= 2 {
        Align::Center
    } else {
        Align::Start
    }
}

/// 一段看得见的字（不算空白）沿基线的范围。
#[derive(Debug, Clone, Copy)]
struct Extent {
    left: f32,
    right: f32,
    /// 里面有数字。
    numeric: bool,
}

impl Extent {
    /// （字，起点，终点）里看得见的字的范围；一个也没有时是 `None`。
    fn of(chars: impl Iterator<Item = (char, f32, f32)>) -> Option<Self> {
        chars
            .filter(|(ch, ..)| !ch.is_whitespace())
            .map(|(ch, start, end)| Self {
                left: start,
                right: end,
                numeric: ch.is_numeric(),
            })
            .reduce(|a, b| Self {
                left: a.left.min(b.left),
                right: a.right.max(b.right),
                numeric: a.numeric || b.numeric,
            })
    }

    fn width(self) -> f32 {
        self.right - self.left
    }

    fn middle(self) -> f32 {
        0.5 * (self.left + self.right)
    }
}

/// 一个排版行当同伴时看得见的字的范围和第一个字的原点。有 `mine` 里对象的行（这一段自己在的行）、不是水平从左往右的行、
/// 没有看得见的字（可见性和 `invisible` 一样的）的行不当同伴。
fn peer_line(
    page: &PageText,
    glyphs: &[usize],
    mine: &BTreeSet<usize>,
    invisible: bool,
    dir: (f32, f32),
) -> Option<(Extent, Point)> {
    let mut by_object: BTreeMap<usize, Vec<usize>> = BTreeMap::new();
    for &g in glyphs {
        let glyph = &page.glyphs[g];
        let Some(object) = glyph.text_object else {
            continue;
        };
        if mine.contains(&object) {
            return None;
        }
        if !glyph.generated && glyph.invisible == invisible {
            by_object.entry(object).or_default().push(g);
        }
    }
    for of_object in by_object.values_mut() {
        of_object.sort_unstable();
    }
    let first = &page.glyphs[*by_object.values().next()?.first()?];
    if !is_level(direction(first)) {
        return None;
    }
    let chars = by_object.values().flat_map(|of_object| {
        spans(page, of_object, dir).map(|span| (span.ch, span.start, span.end))
    });
    Some((Extent::of(chars)?, first.origin))
}

/// 一个字形读成什么字：PDFium 判定的行尾连字符读成 `-`；映射失败又没有字形的控制码读成空格。
fn glyph_char(g: &Glyph) -> char {
    if g.hyphen {
        return '-';
    }
    match char::from_u32(g.unicode) {
        Some(c) if c.is_control() => ' ',
        Some(c) => c,
        None => '\u{FFFD}',
    }
}

/// 基线方向的单位向量。
fn direction(g: &Glyph) -> (f32, f32) {
    let (sin, cos) = g.angle.to_radians().sin_cos();
    (cos, sin)
}

fn project(p: Point, dir: (f32, f32)) -> f32 {
    p.x * dir.0 + p.y * dir.1
}

/// 一个字沿基线方向的进距：宽松字符框（PDFium 按字体进距算的）在基线方向上的长度。
fn advance_along(g: &Glyph, dir: (f32, f32)) -> f32 {
    if g.advance > 0.0 {
        return g.advance;
    }
    let rect = g.loose_bbox.unwrap_or(g.bbox);
    let along = rect.width() * dir.0.abs() + rect.height() * dir.1.abs();
    if along.is_finite() && along > 0.0 {
        along
    } else {
        0.5 * g.font_size
    }
}

/// 一个对象读出来的样子，还没决定进不进范围。
struct Probe {
    handle: usize,
    /// （字，起点，终点）
    chars: Vec<(char, f32, f32)>,
    /// `gaps[k]` 为真：第 k 个字和第 k+1 个字之间 PDFium 生成了空格。
    gaps: Vec<bool>,
    size: f32,
    font_id: u32,
    /// 不能改（或者不能跟别的对象一起改）的原因。
    reason: Option<String>,
}

impl Probe {
    fn start(&self) -> f32 {
        self.chars.first().map_or(0.0, |c| c.1)
    }

    fn end(&self) -> f32 {
        self.chars.last().map_or(0.0, |c| c.2)
    }

    fn mark(&mut self, reason: &str) {
        if self.reason.is_none() {
            self.reason = Some(reason.to_owned());
        }
    }
}

const REASON_UNMAPPED: &str = "这段文字没有 Unicode 映射，读不出原来的字，改不了";
const REASON_SPANS_LINES: &str = "这段文字跨了几行，改不了整行";
const REASON_ORDER: &str = "这段文字里字的先后和位置对不上，改不了";
const REASON_OVERLAP: &str = "这段文字和旁边的字压在一起，改不了整行";
const REASON_RTL: &str = "这段文字是从右往左写的（阿拉伯文、希伯来文等），这一版改不了";

/// 从右往左写的文字（希伯来文、阿拉伯文、叙利亚文、它拿文等）：字的先后、位置要按双向排版算，原型不做。
fn is_rtl(ch: char) -> bool {
    matches!(
        ch as u32,
        0x0590..=0x08FF | 0xFB1D..=0xFDFF | 0xFE70..=0xFEFF | 0x10800..=0x10FFF | 0x1E800..=0x1EFFF
    )
}

/// 这段文字里有没有从右往左写的字。
pub fn has_rtl(text: &str) -> bool {
    text.chars().any(is_rtl)
}

fn probe(
    page: &PageText,
    handle: usize,
    glyphs: &[usize],
    dir: (f32, f32),
    in_line: Option<(&[u32], u32, bool)>,
    unusable: &dyn Fn(usize) -> Option<String>,
) -> Probe {
    let first = &page.glyphs[glyphs[0]];
    let mut out = Probe {
        handle,
        chars: Vec::with_capacity(glyphs.len()),
        gaps: Vec::with_capacity(glyphs.len()),
        size: first.font_size,
        font_id: first.font_id,
        reason: unusable(handle),
    };
    if glyphs.iter().any(|&g| page.glyphs[g].blocks_editing()) {
        out.mark(REASON_UNMAPPED);
    }
    if let Some((line_of, line, invisible)) = in_line
        && glyphs
            .iter()
            .any(|&g| line_of[g] != line || page.glyphs[g].invisible != invisible)
    {
        out.mark(REASON_SPANS_LINES);
    }
    for span in spans(page, glyphs, dir) {
        out.chars.push((span.ch, span.start, span.end));
        out.gaps.push(span.gap);
    }
    if out
        .chars
        .windows(2)
        .any(|w| w[1].1 < w[0].1 - BACKSTEP_EM * first.font_size)
    {
        // PDFium 把从右往左的字按阅读顺序读出来，位置自然是倒的：说清楚是这个原因
        let rtl = glyphs.iter().any(|&g| is_rtl(glyph_char(&page.glyphs[g])));
        out.mark(if rtl { REASON_RTL } else { REASON_ORDER });
    }
    out
}

/// 一个字沿基线方向的位置。
struct Span {
    ch: char,
    start: f32,
    end: f32,
    /// 它和下一个字之间 PDFium 生成了空格。
    gap: bool,
}

/// 一个对象的字形（按 PDFium 的字符顺序）各自沿基线的位置。读一行和认对齐时量别的行用的是同一套量法，量出来才比得到一起。
fn spans<'a>(
    page: &'a PageText,
    glyphs: &'a [usize],
    dir: (f32, f32),
) -> impl Iterator<Item = Span> + 'a {
    glyphs.iter().enumerate().map(move |(k, &g)| {
        let glyph = &page.glyphs[g];
        let next = glyphs.get(k + 1).copied();
        // 两个字形序号之间只夹着 PDFium 生成的字符，其中有空格：这里原来有一段空白，文件里没有空格字符
        let gap = next.is_some_and(|next| {
            let between = &page.glyphs[g + 1..next];
            !between.is_empty()
                && between.iter().all(|b| b.generated)
                && between.iter().any(|b| b.unicode == 0x20)
        });
        let start = project(glyph.origin, dir);
        // 对象最后一个字、或者后面是 PDFium 生成的空格：终点是起点加字体的进距；
        // 否则终点就是下一个字的起点（字偶距、字距、词距都算进这个字的进距里）
        let end = match next {
            Some(next) if !gap => project(page.glyphs[next].origin, dir),
            _ => start + advance_along(glyph, dir),
        };
        Span {
            ch: glyph_char(glyph),
            start,
            end,
            gap,
        }
    })
}

/// 读点到的那个对象所在的一行（`object_only` 为真时只读点到的对象，别的对象只用来选字体；这时对象里 PDFium
/// 排版插进去的空格也不算，和 [`crate::retext::object_text`] 读出来的字一致）。
///
/// 一行里哪些对象算进范围：和点的对象在 `layout` 的同一行、字全在这一行里、可见性相同、能改（`unusable` 回答不能改的
/// 原因：Type3、组件、不在页面最上层的对象……）、和左右的对象没有压在一起；碰到不能改的对象，范围缩到点的对象左右连着的、
/// 能改的那些。点的对象自己跨了几行的，只读它自己。
pub fn read_line(
    page: &PageText,
    layout: &Layout,
    clicked: usize,
    object_only: bool,
    unusable: &dyn Fn(usize) -> Option<String>,
) -> LineRead {
    let mut by_object: BTreeMap<usize, Vec<usize>> = BTreeMap::new();
    for (i, g) in page.glyphs.iter().enumerate() {
        if !g.generated
            && let Some(object) = g.text_object
        {
            by_object.entry(object).or_default().push(i);
        }
    }
    let Some(own) = by_object.get(&clicked) else {
        return LineRead::solo_blocked(clicked, "这段文字里读不出字，改不了");
    };
    let first = &page.glyphs[own[0]];
    let dir = direction(first);
    let invisible = first.invisible;

    let mut line_of = vec![u32::MAX; page.glyphs.len()];
    for (index, line) in layout.lines.iter().enumerate() {
        for &g in &line.glyphs {
            if let Some(slot) = line_of.get_mut(g) {
                *slot = u32::try_from(index).unwrap_or(u32::MAX);
            }
        }
    }
    let lines: BTreeSet<u32> = own.iter().map(|&g| line_of[g]).collect();
    let line = match lines.iter().next() {
        Some(&line) if lines.len() == 1 && line != u32::MAX => Some(line),
        _ => None,
    };

    // 这一行里的对象，按第一次出现的先后
    let mut probes: Vec<Probe> = Vec::new();
    match line {
        Some(line) => {
            let mut seen = BTreeSet::new();
            for &g in &layout.lines[line as usize].glyphs {
                let glyph = &page.glyphs[g];
                if glyph.generated || glyph.invisible != invisible {
                    continue;
                }
                let Some(handle) = glyph.text_object else {
                    continue;
                };
                if seen.insert(handle)
                    && let Some(all) = by_object.get(&handle)
                {
                    probes.push(probe(
                        page,
                        handle,
                        all,
                        dir,
                        Some((line_of.as_slice(), line, invisible)),
                        unusable,
                    ));
                }
            }
        }
        None => probes.push(probe(page, clicked, own, dir, None, unusable)),
    }
    probes.sort_by(|a, b| a.start().total_cmp(&b.start()));
    // 从右往左写的对象不跟别的对象一起改（只改它自己时另说，见 `LineRead::rewrite_whole`）
    let has_rtl = |p: &Probe| p.chars.iter().any(|c| is_rtl(c.0));
    if !object_only {
        for p in &mut probes {
            if has_rtl(p) {
                p.mark(REASON_RTL);
            }
        }
    }

    // 压在一起的对象都不改：顺着排好的先后，起点落在前面任何一个对象的终点之前的，和它压着的那个一起标上。
    // 只改点到的这一个对象时不用管：对象不跟着别的对象挪，压着什么都一样（叠两遍的假粗体、盖在字上的印章……）
    let mut reach: Option<(f32, usize)> = None;
    for i in 0..probes.len() {
        if object_only {
            break;
        }
        let tolerance = OVERLAP_EM * probes[i].size;
        if let Some((end, holder)) = reach
            && probes[i].start() < end - tolerance
        {
            probes[i].mark(REASON_OVERLAP);
            probes[holder].mark(REASON_OVERLAP);
        }
        let end = probes[i].end();
        if reach.is_none_or(|(best, _)| end > best) {
            reach = Some((end, i));
        }
    }

    let Some(at) = probes.iter().position(|p| p.handle == clicked) else {
        return LineRead::solo_blocked(clicked, "这段文字里读不出字，改不了");
    };
    let blocked = probes[at].reason.clone();
    let (mut lo, mut hi) = (at, at);
    if blocked.is_none() && !object_only {
        while lo > 0 && probes[lo - 1].reason.is_none() {
            lo -= 1;
        }
        while hi + 1 < probes.len() && probes[hi + 1].reason.is_none() {
            hi += 1;
        }
    }
    let donors = probes
        .iter()
        .enumerate()
        .filter(|(i, p)| (*i < lo || *i > hi) && p.reason.is_none())
        .map(|(_, p)| p.handle)
        .collect();

    let mut objects = Vec::new();
    let mut chars: Vec<OldChar> = Vec::new();
    for (n, probe) in probes[lo..=hi].iter().enumerate() {
        if n > 0 {
            let before = &probes[lo + n - 1];
            let gap = probe.start() - before.end();
            if gap > SPACE_GAP_EM * before.size.min(probe.size) {
                chars.push(OldChar {
                    ch: ' ',
                    owner: None,
                    start: before.end(),
                    end: probe.start(),
                });
            }
        }
        let begin = chars.len();
        for (k, &(ch, start, end)) in probe.chars.iter().enumerate() {
            chars.push(OldChar {
                ch,
                owner: Some(n),
                start,
                end,
            });
            if probe.gaps[k]
                && !object_only
                && let Some(next) = probe.chars.get(k + 1)
            {
                chars.push(OldChar {
                    ch: ' ',
                    owner: None,
                    start: end,
                    end: next.1,
                });
            }
        }
        objects.push(LineObject {
            handle: probe.handle,
            chars: begin..chars.len(),
            size: probe.size,
            font_id: probe.font_id,
        });
    }
    LineRead {
        dir,
        objects,
        chars,
        clicked: at - lo,
        blocked,
        donors,
        rewrite_whole: object_only && has_rtl(&probes[at]),
        align: Align::Start,
    }
}

/// 新旧两串字从头、从尾比出来的改动部分：`old[prefix..old_end]` 换成了 `new[prefix..new_end]`，后面的
/// `old[old_end..]` 和 `new[new_end..]` 一样。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TextDiff {
    pub prefix: usize,
    pub old_end: usize,
    pub new_end: usize,
}

/// 先比头：头上一样的都算没变；再比尾：尾上一样的也算没变，但不和头重叠。
pub fn diff_chars(old: &[char], new: &[char]) -> TextDiff {
    let shortest = old.len().min(new.len());
    let prefix = (0..shortest).take_while(|&i| old[i] == new[i]).count();
    let suffix = (0..shortest - prefix)
        .take_while(|&i| old[old.len() - 1 - i] == new[new.len() - 1 - i])
        .count();
    TextDiff {
        prefix,
        old_end: old.len() - suffix,
        new_end: new.len() - suffix,
    }
}

/// 一种写字办法的编号：调用方定义（原对象的字体、同一款字体的整份字体或系统同名字体、别的对象的字体、系统字体……）。
pub type WriterId = usize;

/// 每个字用什么字体写：调用方回答。`style` 是样式来源对象在 [`LineRead::objects`] 里的下标。
pub trait Writers {
    /// 先把 `(样式来源对象, 字)` 都问一遍，一次把找系统字体这类费事的活干完。没有任何办法写出来的字报回去。
    fn prepare(&mut self, requests: &[(usize, char)]) -> Result<(), Vec<char>>;
    /// `style` 写 `ch` 用哪种办法（[`Self::prepare`] 问过的）。
    fn writer_of(&self, style: usize, ch: char) -> WriterId;
    /// 这种办法能不能写 `ch`。
    fn can_write(&self, writer: WriterId, ch: char) -> bool;
    /// `style` 用 `writer` 写 `ch` 沿基线占多宽（页面坐标单位，字号和矩阵已经算进去）。
    fn advance(&self, style: usize, writer: WriterId, ch: char) -> f32;
    /// 对 `style` 来说，`writer` 是不是换了字体（用的不是它原来的字体，连同一款字体的整份字体、同名系统字体也不算换）。
    fn is_substitute(&self, style: usize, writer: WriterId) -> bool;
    /// `writer` 对 `style` 来说是第几级（1 原字体，2 补字形，3 换字体）。
    fn tier(&self, style: usize, writer: WriterId) -> u8;
}

/// 一个对象的命运。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Fate {
    /// 全在前面没变的部分里：沿基线平移 [`Plan::lead`]（靠左时是 0，一个都不动）。
    Keep,
    /// 全在后面没变的部分里：沿基线平移 [`Plan::delta`]。
    Shift,
    /// 碰到了改动的部分：重新生成。
    Regenerate,
    /// 碰到了改动的部分，而且一个字都没剩（也没有新字跟着它的样式）：删掉。
    Delete,
}

/// 一段新生成的文字的去处。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Target {
    /// 换掉这个对象，编号不变（它重新生成的第一段）。
    Replace(usize),
    /// 新对象，层级紧跟在这个对象（或它前一段）上面。
    Above(usize),
}

/// 重新生成的一段：同一个样式来源对象、同一种写字办法、连着的字。
#[derive(Debug, Clone, PartialEq)]
pub struct Segment {
    /// 样式来源对象（字体以外的样式：字号、矩阵、颜色、渲染模式、基线）。
    pub style: usize,
    pub writer: WriterId,
    pub text: Vec<char>,
    /// 每个字的目标起点（沿基线方向）。
    pub starts: Vec<f32>,
    pub target: Target,
}

/// 结果里的一项：没动的或平移的原对象，或者一段新生成的文字。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Placed {
    Object(usize),
    Segment(usize),
}

/// 改一行的计划。
#[derive(Debug, Clone, PartialEq)]
pub struct Plan {
    pub fates: Vec<Fate>,
    /// 改动部分前面的字（和前面的对象）沿基线平移多少：靠左时是 0，居中时是宽度差的一半取负，靠右时是宽度差取负。
    /// 新字从改动处加上它往后排。
    pub lead: f32,
    /// 改动部分后面的字（和后面的对象）沿基线平移多少：靠左时是新旧宽度差，居中时是一半，靠右时是 0。新旧一样宽时是 0
    /// （算出来的差小到浮点误差的也记 0）。
    pub delta: f32,
    /// 从左到右。
    pub segments: Vec<Segment>,
    /// 改完以后这一行里所有对象（没动的、平移的、新生成的）按阅读顺序排成的次序。
    pub order: Vec<Placed>,
    /// 换了字体的字（不含空白），按出现的先后，不重复。
    pub substituted: Vec<char>,
    /// 第一个换了字体的写字办法（对应的样式来源对象，写字办法）。
    pub first_substitute: Option<(usize, WriterId)>,
    /// 用到的写字办法里最高的一级（1 原字体，2 补字形，3 换字体）。
    pub tier: u8,
    /// 新字里第一个字用的（样式来源对象，写字办法）；没有新字时是第一段的。
    pub main_writer: Option<(usize, WriterId)>,
    /// 改动部分在旧串里的区间、在新串里的区间。
    pub changed: (Range<usize>, Range<usize>),
}

/// 改动部分的新字跟着谁的样式：被替换掉的第一个有主人的字的主人；被替换掉的全是补出来的空格（或者是纯插入）时，
/// 取前面离得最近的有主人的字，再没有就取后面的。
fn leader_of(read: &LineRead, p: usize, q: usize) -> Option<usize> {
    let owner = |i: usize| read.chars[i].owner;
    (p..q)
        .find_map(owner)
        .or_else(|| (0..p).rev().find_map(owner))
        .or_else(|| (q..read.chars.len()).find_map(owner))
}

/// 把正在攒的一段收进 `segments`（`mixes` 记它里面有没有新字、有没有老字）。
fn close(
    open: &mut Option<(Segment, bool, bool)>,
    segments: &mut Vec<Segment>,
    mixes: &mut Vec<(bool, bool)>,
) {
    if let Some((segment, has_new, has_old)) = open.take() {
        segments.push(segment);
        mixes.push((has_new, has_old));
    }
}

/// 算出把这一行改成 `new` 要怎么做。缺的字（没有任何办法写出来）报回去。
pub fn plan(read: &LineRead, new: &[char], writers: &mut dyn Writers) -> Result<Plan, Vec<char>> {
    if read.chars.is_empty() || read.objects.is_empty() {
        return Err(Vec::new());
    }
    let old: Vec<char> = read.chars.iter().map(|c| c.ch).collect();
    let mut diff = diff_chars(&old, new);
    if read.rewrite_whole {
        diff = TextDiff {
            prefix: 0,
            old_end: old.len(),
            new_end: new.len(),
        };
    } else if old.as_slice() == new
        && let Some(object) = read.objects.get(read.clicked)
    {
        // 一个字没变：当作把点的那个对象整个换成一样的字（和原来的改字一样，会重新生成它）
        diff = TextDiff {
            prefix: object.chars.start,
            old_end: object.chars.end,
            new_end: object.chars.end,
        };
    }
    let (p, q, r) = (diff.prefix, diff.old_end, diff.new_end);
    let n = old.len();

    let mut fates: Vec<Fate> = read
        .objects
        .iter()
        .map(|o| {
            if o.chars.end <= p {
                Fate::Keep
            } else if o.chars.start >= q {
                Fate::Shift
            } else {
                Fate::Regenerate
            }
        })
        .collect();
    let leader = if r > p {
        Some(leader_of(read, p, q).ok_or_else(Vec::new)?)
    } else {
        None
    };
    let natural_fate_of_leader = leader.map_or(Fate::Keep, |l| fates[l]);
    if let Some(l) = leader {
        // 新字紧挨着它跟随的那个对象的字（前一个字或后一个字是它的）：连成一个对象，和老的“整个对象重写”一样；
        // 中间隔着补出来的空格的，新字是另一个对象，它不动
        let owned_by_leader = |i: Option<usize>| {
            i.and_then(|i| read.chars.get(i))
                .is_some_and(|c| c.owner == Some(l))
        };
        if owned_by_leader(p.checked_sub(1)) || owned_by_leader(Some(q)) {
            fates[l] = Fate::Regenerate;
        }
    }
    let touched = |fates: &[Fate], o: usize| fates[o] == Fate::Regenerate;

    // 新串里每个位置是什么：旧串的第几个字，还是新字
    enum Src {
        Old(usize),
        New,
    }
    let source = |k: usize| {
        if k < p {
            Src::Old(k)
        } else if k < r {
            Src::New
        } else {
            Src::Old(q + (k - r))
        }
    };

    let mut requests: Vec<(usize, char)> = Vec::new();
    for (k, &ch) in new.iter().enumerate() {
        match source(k) {
            Src::Old(i) => {
                if let Some(o) = read.chars[i].owner
                    && touched(&fates, o)
                {
                    requests.push((o, ch));
                }
            }
            Src::New => {
                if let Some(style) = leader {
                    requests.push((style, ch));
                }
            }
        }
    }
    writers.prepare(&requests)?;

    // 新字的写字办法。空格不单独成一段：前后有一个用同样办法写就跟着，不然前一个字的办法写得出就跟前一个
    let mut new_writers: Vec<WriterId> = Vec::with_capacity(r - p);
    if let Some(style) = leader {
        for &ch in &new[p..r] {
            new_writers.push(writers.writer_of(style, ch));
        }
        let kept_writer = |i: usize| {
            let c = read.chars.get(i)?;
            (c.owner == Some(style) && touched(&fates, style))
                .then(|| writers.writer_of(style, c.ch))
        };
        for j in 0..new_writers.len() {
            if !new[p + j].is_whitespace() {
                continue;
            }
            // 跟新字：新字里有挨着的就只看新字，免得为了一个空格把旁边没动的老对象重新生成；只插了空白才看旁边的老字
            let new_before = (j > 0).then(|| new_writers[j - 1]);
            let new_after = (j + 1 < new_writers.len()).then(|| new_writers[j + 1]);
            let (before, after) = if new_before.is_some() || new_after.is_some() {
                (new_before, new_after)
            } else {
                (
                    if p > 0 { kept_writer(p - 1) } else { None },
                    kept_writer(q),
                )
            };
            if before == Some(new_writers[j]) || after == Some(new_writers[j]) {
                continue;
            }
            if let Some(w) = [before, after]
                .into_iter()
                .flatten()
                .find(|w| writers.can_write(*w, new[p + j]))
            {
                new_writers[j] = w;
            }
        }
    }

    let anchor = if p < n {
        read.chars[p].start
    } else {
        read.chars[n - 1].end
    };
    let old_end = if q > p { read.chars[q - 1].end } else { anchor };
    let mut widths: Vec<f32> = Vec::with_capacity(r - p);
    if let Some(style) = leader {
        for (j, &ch) in new[p..r].iter().enumerate() {
            widths.push(writers.advance(style, new_writers[j], ch));
        }
    }
    let raw = anchor + widths.iter().sum::<f32>() - old_end;
    // 坐标在一千多的地方 f32 一格有一万分之一点多，几个数加减下来，新旧一样宽的改字也会剩一两格的差：这不是平移，
    // 当成平移的话后面的对象白白动一下、连带重画它们那一片
    let noise = SHIFT_NOISE.max(4.0 * f32::EPSILON * anchor.abs().max(old_end.abs()));
    let change = if raw.abs() <= noise { 0.0 } else { raw };
    // 宽度的变化照对齐方式分给两边
    let lead = match read.align {
        Align::Start => 0.0,
        Align::Center => -0.5 * change,
        Align::End => -change,
    };
    let delta = change + lead;

    // 按新串的先后，把要重新生成的字排成一串，隔开的地方（补出来的空格、没动的对象的字）断开
    enum Item {
        Char {
            style: usize,
            writer: WriterId,
            ch: char,
            start: f32,
            new: bool,
        },
        Break,
    }
    let mut items: Vec<Item> = Vec::with_capacity(new.len());
    let mut cursor = anchor + lead;
    for (k, &ch) in new.iter().enumerate() {
        match source(k) {
            Src::Old(i) => {
                let old_char = &read.chars[i];
                match old_char.owner {
                    Some(o) if touched(&fates, o) => items.push(Item::Char {
                        style: o,
                        writer: writers.writer_of(o, ch),
                        ch,
                        start: if k < p {
                            old_char.start + lead
                        } else {
                            old_char.start + delta
                        },
                        new: false,
                    }),
                    _ => {
                        if !matches!(items.last(), Some(Item::Break)) {
                            items.push(Item::Break);
                        }
                    }
                }
            }
            Src::New => {
                let Some(style) = leader else { continue };
                let j = k - p;
                items.push(Item::Char {
                    style,
                    writer: new_writers[j],
                    ch,
                    start: cursor,
                    new: true,
                });
                cursor += widths[j];
            }
        }
    }

    let mut segments: Vec<Segment> = Vec::new();
    // 和 `segments` 一一对应：这一段里有没有新字、有没有老字（挨着的对象只有新字真的和它连成一段才重新生成）
    let mut mixes: Vec<(bool, bool)> = Vec::new();
    let mut open: Option<(Segment, bool, bool)> = None;
    let mut tier = 1_u8;
    let mut substituted: Vec<char> = Vec::new();
    let mut first_substitute = None;
    let mut main_writer = None;
    let mut first_segment_writer = None;
    for item in items {
        match item {
            Item::Break => close(&mut open, &mut segments, &mut mixes),
            Item::Char {
                style,
                writer,
                ch,
                start,
                new: is_new,
            } => {
                tier = tier.max(writers.tier(style, writer));
                if writers.is_substitute(style, writer) && !ch.is_whitespace() {
                    if !substituted.contains(&ch) {
                        substituted.push(ch);
                    }
                    first_substitute.get_or_insert((style, writer));
                }
                if is_new {
                    main_writer.get_or_insert((style, writer));
                }
                first_segment_writer.get_or_insert((style, writer));
                match open.as_mut() {
                    Some((segment, has_new, has_old))
                        if segment.style == style && segment.writer == writer =>
                    {
                        segment.text.push(ch);
                        segment.starts.push(start);
                        *has_new |= is_new;
                        *has_old |= !is_new;
                    }
                    _ => {
                        close(&mut open, &mut segments, &mut mixes);
                        open = Some((
                            Segment {
                                style,
                                writer,
                                text: vec![ch],
                                starts: vec![start],
                                target: Target::Above(style),
                            },
                            is_new,
                            !is_new,
                        ));
                    }
                }
            }
        }
    }
    close(&mut open, &mut segments, &mut mixes);

    // 只是因为新字挨着才要重新生成的对象（整个在没动的前面或后面），新字和它连不成一段（写法不一样）时，
    // 它没有必要重新生成：留着不动，新字另成对象
    if let Some(l) = leader
        && natural_fate_of_leader != Fate::Regenerate
        && fates[l] == Fate::Regenerate
        && !segments
            .iter()
            .zip(&mixes)
            .any(|(segment, mix)| segment.style == l && *mix == (true, true))
    {
        fates[l] = natural_fate_of_leader;
        let mut kept = mixes.iter();
        segments.retain(|segment| {
            let (has_new, _) = *kept.next().unwrap_or(&(true, false));
            segment.style != l || has_new
        });
    }

    // 去处：碰到改动的对象，第一段换掉它（编号不变），后面的段是新对象；没有一段的对象删掉
    let mut has_first: BTreeSet<usize> = BTreeSet::new();
    for segment in &mut segments {
        if fates[segment.style] == Fate::Regenerate && has_first.insert(segment.style) {
            segment.target = Target::Replace(segment.style);
        }
    }
    for (o, fate) in fates.iter_mut().enumerate() {
        if *fate == Fate::Regenerate && !has_first.contains(&o) {
            *fate = Fate::Delete;
        }
    }

    // 改完以后的阅读顺序
    let mut placed: Vec<(f32, Placed)> = Vec::new();
    for (o, object) in read.objects.iter().enumerate() {
        let start = read.chars[object.chars.start].start;
        match fates[o] {
            Fate::Keep => placed.push((start + lead, Placed::Object(o))),
            Fate::Shift => placed.push((start + delta, Placed::Object(o))),
            Fate::Regenerate | Fate::Delete => {}
        }
    }
    for (s, segment) in segments.iter().enumerate() {
        placed.push((segment.starts[0], Placed::Segment(s)));
    }
    placed.sort_by(|a, b| a.0.total_cmp(&b.0));

    Ok(Plan {
        fates,
        lead,
        delta,
        segments,
        order: placed.into_iter().map(|(_, p)| p).collect(),
        substituted,
        first_substitute,
        tier,
        main_writer: main_writer.or(first_segment_writer),
        changed: (p..q, p..r),
    })
}

#[cfg(test)]
mod tests;
