//! 一张纸上排几页：拼版用，以后打印对话框的“每张纸打印多页”也用。
//!
//! 纯计算，哪个平台都能编译、能测。界面照同样的规矩用 TypeScript 再算一遍，画示意图、随改随报问题；两边共用
//! 例子 `tests/impose/layout-cases.json`。
//!
//! 坐标和 [`crate::layout`] 一样：纸的左上角是原点，x 向右、y 向下，单位 pt（1/72 英寸）。矩形写成
//! `[左, 上, 右, 下]`。
//!
//! 版面（[`Grid`]）：纸按 `cols × rows` 分成格子，四边留页边距，格子之间留间距：
//! - 每格的宽 `cw = (W − 左 − 右 − (cols − 1)·列间距) / cols`，高 `ch` 同理；
//! - 第 `c` 列第 `r` 行（从 0 数）的左上角是 `(左 + c·(cw + 列间距), 上 + r·(ch + 行间距))`。
//!
//! 一页放进一格（[`place`]）：页面的尺寸是显示出来的宽、高（转过、裁过之后的）。
//! 1. 开了“一横一竖时转 90°”、页面和格子又是一横一竖时，逆时针转 90°（和打印排版的 [`needs_rotation`] 一个规矩、
//!    一个方向，正方形不转）；
//! 2. 实际大小的倍数是 1，缩放到格子是 `min(格宽 / 页宽, 格高 / 页高)`（放大缩小都会）；
//! 3. 在格子里居中。实际大小时页面比格子宽或高超过 [`FIT_TOLERANCE_PT`] 就是放不下，不裁。
//!
//! 排哪些（[`Sequence`]）：按顺序时每页连着几份、接成一串，第一张纸前面空着 `start` 格；每页铺满时每页占一整张纸。

use magpdf_ipc::messages::{
    IMPOSE_CELL_MIN_MM, IMPOSE_GAP_MAX_MM, IMPOSE_MAX_COPIES, IMPOSE_MAX_PLACED, IMPOSE_MAX_SIDE,
    IMPOSE_SHEET_MAX_MM, IMPOSE_SHEET_MIN_MM,
};

use crate::layout::{PT_PER_MM, TOLERANCE_PT, needs_rotation};

// 范围的数在协议里定（界面照同样的数拦）。

/// 列数、行数最多。
pub const MAX_SIDE: u32 = IMPOSE_MAX_SIDE;
/// 每页最多几份。
pub const MAX_COPIES: u32 = IMPOSE_MAX_COPIES;
/// 一次最多放多少个（页数 × 份数，铺满时是页数 × 每张的格数）。
pub const MAX_PLACED: u32 = IMPOSE_MAX_PLACED;
/// 纸的宽、高最小多少 mm。
pub const SHEET_MIN_MM: u32 = IMPOSE_SHEET_MIN_MM;
/// 纸的宽、高最大多少 mm。
pub const SHEET_MAX_MM: u32 = IMPOSE_SHEET_MAX_MM;
/// 每格的宽、高最小多少 mm。
pub const CELL_MIN_MM: u32 = IMPOSE_CELL_MIN_MM;
/// 间距最大多少 mm。
pub const GAP_MAX_MM: u32 = IMPOSE_GAP_MAX_MM;

/// 实际大小时页面比格子大多少还算放得下（pt）。
pub const FIT_TOLERANCE_PT: f32 = TOLERANCE_PT;

/// 格子边框的线宽（pt）。
pub const BORDER_WIDTH_PT: f32 = 0.25;
/// 格子边框的灰度（0 黑、1 白）。
pub const BORDER_GRAY: f32 = 0.5;

/// 比较范围时的容差（pt）：mm 换成 pt 有舍入，正好在边界上的数不能报成出了范围。
const RANGE_SLACK_PT: f32 = 0.01;

/// 页边距（pt）。
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct Margins {
    pub top: f32,
    pub right: f32,
    pub bottom: f32,
    pub left: f32,
}

/// 版面：一张纸按行列分成格子。长度是 pt。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Grid {
    /// 纸的宽、高，已经按方向。
    pub sheet: [f32; 2],
    pub cols: u32,
    pub rows: u32,
    pub margins: Margins,
    /// 列和列之间、行和行之间的间距。
    pub gaps: [f32; 2],
}

/// 格子的先后。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Order {
    /// 先横后竖。
    Across,
    /// 先竖后横。
    Down,
}

/// 每页怎么放。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Scale {
    /// 实际大小。
    Actual,
    /// 缩放到正好放进格子。
    Fit,
}

/// 排多少。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Repeat {
    /// 每页几份（铺满时不看）。
    pub copies: u32,
    /// 每页铺满一张纸。
    pub fill: bool,
    /// 第一张纸从第几格开始，从 0 数（铺满时不看）。
    pub start: u32,
}

/// 一页放进一格的结果。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Placed {
    /// 页面落在纸上的矩形（转过的是转过之后的）。
    pub rect: [f32; 4],
    /// 页面逆时针转了 90°。
    pub rotated: bool,
    /// 缩放倍数（1 是实际大小）。
    pub scale: f32,
}

/// 一个摆放：第几页放在第几张纸的第几格。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Slot {
    /// 第几页（从 0 数，按给的先后）。
    pub page: usize,
    /// 第几张纸（从 0 数）。
    pub sheet: usize,
    /// 第几格（从 0 数，按格子的先后）。
    pub cell: u32,
}

/// 一串页怎么排到一张张纸上。摆放按序号现算，不全列出来存着。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Sequence {
    pages: usize,
    /// 每页连着放几个；铺满时是每张纸的格数。
    copies: u32,
    /// 第一张纸前面空着几格。
    start: u32,
    per_sheet: u32,
}

/// 拼不了的原因。显示出来的话直接给用户看，界面报的是一样的话。
#[derive(Debug, Clone, Copy, PartialEq, thiserror::Error)]
pub enum SheetError {
    #[error("没有要拼的页")]
    NoPages,
    #[error("纸张的宽、高要在 {SHEET_MIN_MM}–{SHEET_MAX_MM} mm 之间")]
    Paper,
    #[error("列数、行数要在 1–{MAX_SIDE} 之间")]
    Grid,
    #[error("页边距不能是负数")]
    Margins,
    #[error("间距要在 0–{GAP_MAX_MM} mm 之间")]
    Gaps,
    #[error("每页份数要在 1–{MAX_COPIES} 之间")]
    Copies,
    /// 话里的格子从 1 数，和界面上填的一样。
    #[error("起始格要在 1–{per_sheet} 之间")]
    Start { per_sheet: u32 },
    #[error(
        "去掉页边距和间距后每格只有 {} × {} mm（至少 {CELL_MIN_MM} mm），请减少行列或页边距、间距",
        cell_mm(.size[0]),
        cell_mm(.size[1])
    )]
    CellTooSmall {
        /// 每格的宽、高（pt），可能是负数。
        size: [f32; 2],
    },
    /// `page` 从 1 数。
    #[error("第 {page} 页的尺寸不合法")]
    PageSize { page: usize },
    #[error(
        "第 {page} 页是 {} × {} mm，比格子（{} × {} mm）大，放不下{}；请选“缩放到正好放进格子”，或者改行列",
        mm(.size[0]),
        mm(.size[1]),
        mm(.cell[0]),
        mm(.cell[1]),
        also(*.others)
    )]
    DoesNotFit {
        /// 第一页放不下的是第几页（从 1 数）。
        page: usize,
        /// 那一页的宽、高（pt，没转过的）。
        size: [f32; 2],
        /// 每格的宽、高（pt）。
        cell: [f32; 2],
        /// 另外还有几页放不下。
        others: usize,
    },
    #[error("一共要放 {count} 个，一次最多 {MAX_PLACED} 个")]
    TooMany { count: usize },
}

impl Grid {
    /// 每张纸几格。
    pub fn per_sheet(&self) -> u32 {
        self.cols.saturating_mul(self.rows)
    }

    /// 每格的宽、高。页边距、间距加起来超过纸时是负数。
    pub fn cell_size(&self) -> [f32; 2] {
        let side = |sheet: f32, margins: f32, gap: f32, count: u32| {
            let count = count.max(1) as f32;
            (sheet - margins - (count - 1.0) * gap) / count
        };
        let Margins {
            top,
            right,
            bottom,
            left,
        } = self.margins;
        [
            side(self.sheet[0], left + right, self.gaps[0], self.cols),
            side(self.sheet[1], top + bottom, self.gaps[1], self.rows),
        ]
    }

    /// 第 `index` 格（从 0 数，先后照 `order`）的矩形。
    pub fn cell(&self, index: u32, order: Order) -> [f32; 4] {
        let (cols, rows) = (self.cols.max(1), self.rows.max(1));
        let (column, row) = match order {
            Order::Across => (index % cols, index / cols),
            Order::Down => (index / rows, index % rows),
        };
        let [width, height] = self.cell_size();
        let left = self.margins.left + column as f32 * (width + self.gaps[0]);
        let top = self.margins.top + row as f32 * (height + self.gaps[1]);
        [left, top, left + width, top + height]
    }

    /// 纸、行列、页边距、间距是不是都在范围里。
    pub fn check_ranges(&self) -> Result<(), SheetError> {
        let sheet = pt(SHEET_MIN_MM) - RANGE_SLACK_PT..=pt(SHEET_MAX_MM) + RANGE_SLACK_PT;
        if !self.sheet.iter().all(|side| sheet.contains(side)) {
            return Err(SheetError::Paper);
        }
        let count = 1..=MAX_SIDE;
        if !count.contains(&self.cols) || !count.contains(&self.rows) {
            return Err(SheetError::Grid);
        }
        let Margins {
            top,
            right,
            bottom,
            left,
        } = self.margins;
        if ![top, right, bottom, left]
            .iter()
            .all(|margin| (0.0..=f32::MAX).contains(margin))
        {
            return Err(SheetError::Margins);
        }
        let gap = 0.0..=pt(GAP_MAX_MM) + RANGE_SLACK_PT;
        if !self.gaps.iter().all(|value| gap.contains(value)) {
            return Err(SheetError::Gaps);
        }
        Ok(())
    }

    /// 格子是不是够大（先过了 [`Self::check_ranges`] 再看这个）。
    pub fn check_cell(&self) -> Result<(), SheetError> {
        let size = self.cell_size();
        let smallest = pt(CELL_MIN_MM) - RANGE_SLACK_PT;
        if size.iter().all(|side| *side >= smallest) {
            Ok(())
        } else {
            Err(SheetError::CellTooSmall { size })
        }
    }
}

/// 页面（显示出来的宽、高）放进 `cell`；实际大小放不下时是 `None`。
pub fn place(page: [f32; 2], cell: [f32; 4], scale: Scale, rotate: bool) -> Option<Placed> {
    let [left, top, right, bottom] = cell;
    let (cell_width, cell_height) = (right - left, bottom - top);
    let rotated = rotate && needs_rotation(page, [cell_width, cell_height]);
    let [width, height] = if rotated { [page[1], page[0]] } else { page };
    let scale = match scale {
        Scale::Actual
            if width > cell_width + FIT_TOLERANCE_PT || height > cell_height + FIT_TOLERANCE_PT =>
        {
            return None;
        }
        Scale::Actual => 1.0,
        Scale::Fit => (cell_width / width).min(cell_height / height),
    };
    let (width, height) = (width * scale, height * scale);
    let x = left + (cell_width - width) / 2.0;
    let y = top + (cell_height - height) / 2.0;
    Some(Placed {
        rect: [x, y, x + width, y + height],
        rotated,
        scale,
    })
}

impl Sequence {
    /// `pages` 页照 `repeat` 排到每张 `per_sheet` 格的纸上。
    pub fn new(pages: usize, repeat: Repeat, per_sheet: u32) -> Self {
        let per_sheet = per_sheet.max(1);
        let (copies, start) = if repeat.fill {
            (per_sheet, 0)
        } else {
            (repeat.copies.max(1), repeat.start)
        };
        Self {
            pages,
            copies,
            start,
            per_sheet,
        }
    }

    /// 一共放几个。
    pub fn len(&self) -> usize {
        self.pages.saturating_mul(self.copies as usize)
    }

    /// 一个都不放。
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// 要几张纸。
    pub fn sheets(&self) -> usize {
        if self.is_empty() {
            return 0;
        }
        (self.start as usize)
            .saturating_add(self.len())
            .div_ceil(self.per_sheet as usize)
    }

    /// 第 `index` 个摆放（从 0 数）。
    pub fn slot(&self, index: usize) -> Option<Slot> {
        if index >= self.len() {
            return None;
        }
        let position = (self.start as usize).saturating_add(index);
        let per_sheet = self.per_sheet as usize;
        Some(Slot {
            page: index / self.copies as usize,
            sheet: position / per_sheet,
            cell: (position % per_sheet) as u32,
        })
    }

    /// 第 `sheet` 张纸（从 0 数）上的摆放，按格子的先后。
    pub fn on_sheet(&self, sheet: usize) -> impl Iterator<Item = Slot> + use<> {
        let sequence = *self;
        let (per_sheet, start) = (self.per_sheet as usize, self.start as usize);
        let first = sheet.saturating_mul(per_sheet).saturating_sub(start);
        let end = sheet
            .saturating_add(1)
            .saturating_mul(per_sheet)
            .saturating_sub(start)
            .min(self.len());
        (first..end).filter_map(move |index| sequence.slot(index))
    }
}

/// 能不能拼。按这个先后只报第一条问题：没有页；数不在范围里（纸、行列、页边距、间距、份数、起始格）；格子太
/// 小；实际大小放不下；太多。能拼时给出排的次序。`pages` 是各页显示出来的宽、高。
pub fn check(
    grid: &Grid,
    scale: Scale,
    rotate: bool,
    repeat: Repeat,
    pages: &[[f32; 2]],
) -> Result<Sequence, SheetError> {
    if pages.is_empty() {
        return Err(SheetError::NoPages);
    }
    grid.check_ranges()?;
    let per_sheet = grid.per_sheet();
    if !repeat.fill {
        if !(1..=MAX_COPIES).contains(&repeat.copies) {
            return Err(SheetError::Copies);
        }
        if repeat.start >= per_sheet {
            return Err(SheetError::Start { per_sheet });
        }
    }
    grid.check_cell()?;
    check_pages(grid, scale, rotate, pages)?;
    let sequence = Sequence::new(pages.len(), repeat, per_sheet);
    if sequence.len() > MAX_PLACED as usize {
        return Err(SheetError::TooMany {
            count: sequence.len(),
        });
    }
    Ok(sequence)
}

/// 每一页都放得进格子。格子都一样大，拿第一格试就行。
fn check_pages(
    grid: &Grid,
    scale: Scale,
    rotate: bool,
    pages: &[[f32; 2]],
) -> Result<(), SheetError> {
    let cell = grid.cell(0, Order::Across);
    let mut first = None;
    let mut others = 0;
    for (index, &page) in pages.iter().enumerate() {
        if !page.iter().all(|side| side.is_finite() && *side > 0.0) {
            return Err(SheetError::PageSize { page: index + 1 });
        }
        if place(page, cell, scale, rotate).is_none() {
            match first {
                None => first = Some((index, page)),
                Some(_) => others += 1,
            }
        }
    }
    match first {
        None => Ok(()),
        Some((index, size)) => Err(SheetError::DoesNotFit {
            page: index + 1,
            size,
            cell: grid.cell_size(),
            others,
        }),
    }
}

/// mm 换成 pt。
fn pt(mm: u32) -> f32 {
    mm as f32 * PT_PER_MM
}

/// pt 换成 0.1 mm 的个数，四舍五入。离进位的一半不到 0.001 mm 的按进位算，免得浮点误差让这里和界面说的不一样。
fn tenths(value: f32) -> i64 {
    (f64::from(value) * 25.4 / 72.0 * 10.0 + 0.51)
        .floor()
        .max(0.0) as i64
}

/// 0.1 mm 的个数写成给人看的 mm：整数不带小数。
fn tenths_text(tenths: i64) -> String {
    match tenths % 10 {
        0 => format!("{}", tenths / 10),
        rest => format!("{}.{rest}", tenths / 10),
    }
}

/// pt 写成给人看的 mm。
fn mm(value: f32) -> String {
    tenths_text(tenths(value))
}

/// 格子太小那句话里的尺寸：不够大的那一边不许四舍五入成“5”。
fn cell_mm(value: f32) -> String {
    let mut rounded = tenths(value);
    if value < pt(CELL_MIN_MM) - RANGE_SLACK_PT {
        rounded = rounded.min(i64::from(CELL_MIN_MM) * 10 - 1);
    }
    tenths_text(rounded)
}

/// “还有 n 页也是”。
fn also(others: usize) -> String {
    match others {
        0 => String::new(),
        _ => format!("，还有 {others} 页也是"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const A4: [f32; 2] = [595.2756, 841.8898];

    fn grid(cols: u32, rows: u32) -> Grid {
        Grid {
            sheet: A4,
            cols,
            rows,
            margins: Margins::default(),
            gaps: [0.0, 0.0],
        }
    }

    fn once() -> Repeat {
        Repeat {
            copies: 1,
            fill: false,
            start: 0,
        }
    }

    fn close(a: [f32; 4], b: [f32; 4]) -> bool {
        a.iter().zip(b).all(|(a, b)| (a - b).abs() < 0.01)
    }

    #[test]
    fn cells_run_across_then_down_or_down_then_across() {
        let grid = Grid {
            sheet: [320.0, 230.0],
            cols: 3,
            rows: 2,
            margins: Margins {
                top: 10.0,
                right: 20.0,
                bottom: 10.0,
                left: 20.0,
            },
            gaps: [5.0, 10.0],
        };
        assert_eq!(grid.cell_size(), [90.0, 100.0]);
        assert!(close(
            grid.cell(0, Order::Across),
            [20.0, 10.0, 110.0, 110.0]
        ));
        assert!(close(
            grid.cell(2, Order::Across),
            [210.0, 10.0, 300.0, 110.0]
        ));
        assert!(close(
            grid.cell(4, Order::Across),
            [115.0, 120.0, 205.0, 220.0]
        ));
        assert!(close(
            grid.cell(1, Order::Down),
            [20.0, 120.0, 110.0, 220.0]
        ));
        assert!(close(
            grid.cell(4, Order::Down),
            [210.0, 10.0, 300.0, 110.0]
        ));
    }

    #[test]
    fn a_page_is_turned_scaled_and_centred_in_its_cell() {
        let cell = [100.0, 50.0, 300.0, 150.0];
        let upright = place([80.0, 60.0], cell, Scale::Actual, true).unwrap();
        assert!(!upright.rotated);
        assert!(close(upright.rect, [160.0, 70.0, 240.0, 130.0]));
        // 竖页进横格：转过来是 100 × 50，放大两倍正好
        let turned = place([50.0, 100.0], cell, Scale::Fit, true).unwrap();
        assert!(turned.rotated);
        assert_eq!(turned.scale, 2.0);
        assert!(close(turned.rect, [100.0, 50.0, 300.0, 150.0]));
        let kept = place([50.0, 100.0], cell, Scale::Fit, false).unwrap();
        assert!(!kept.rotated);
        assert_eq!(kept.scale, 1.0);
        // 正方形不转
        assert!(!place([60.0, 60.0], cell, Scale::Fit, true).unwrap().rotated);
        assert!(
            !place([50.0, 100.0], [0.0, 0.0, 120.0, 120.0], Scale::Fit, true)
                .unwrap()
                .rotated
        );
    }

    #[test]
    fn actual_size_allows_half_a_point_over() {
        let cell = [0.0, 0.0, 100.0, 80.0];
        assert!(place([100.4, 80.4], cell, Scale::Actual, false).is_some());
        assert_eq!(place([100.6, 60.0], cell, Scale::Actual, false), None);
        assert_eq!(place([60.0, 80.6], cell, Scale::Actual, false), None);
    }

    #[test]
    fn sequences_count_sheets_and_say_where_each_copy_goes() {
        let sequence = Sequence::new(
            3,
            Repeat {
                copies: 3,
                fill: false,
                start: 2,
            },
            4,
        );
        assert_eq!((sequence.len(), sequence.sheets()), (9, 3));
        let slots: Vec<_> = (0..3)
            .map(|sheet| {
                sequence
                    .on_sheet(sheet)
                    .map(|s| (s.page, s.cell))
                    .collect::<Vec<_>>()
            })
            .collect();
        assert_eq!(slots[0], [(0, 2), (0, 3)]);
        assert_eq!(slots[1], [(0, 0), (1, 1), (1, 2), (1, 3)]);
        assert_eq!(slots[2], [(2, 0), (2, 1), (2, 2)]);
        assert_eq!(sequence.slot(9), None);
        assert_eq!(sequence.on_sheet(3).count(), 0);

        // 铺满：份数、起始格不看
        let filled = Sequence::new(
            2,
            Repeat {
                copies: 7,
                fill: true,
                start: 3,
            },
            4,
        );
        assert_eq!((filled.len(), filled.sheets()), (8, 2));
        assert!(filled.on_sheet(1).all(|s| s.page == 1));
        assert_eq!(Sequence::new(0, once(), 4).sheets(), 0);
    }

    #[test]
    fn problems_are_reported_one_at_a_time_in_the_agreed_order() {
        let too_big = [[1000.0, 1000.0]];
        let many = Repeat {
            copies: 1001,
            fill: false,
            start: 0,
        };
        let check = |grid: Grid, repeat: Repeat, pages: &[[f32; 2]]| {
            check(&grid, Scale::Actual, true, repeat, pages).map_err(|e| e.to_string())
        };
        assert_eq!(
            check(grid(21, 1), many, &[]),
            Err("没有要拼的页".to_owned())
        );
        let mut small = grid(21, 1);
        small.sheet = [10.0, 10.0];
        assert_eq!(
            check(small, many, &too_big),
            Err("纸张的宽、高要在 20–2000 mm 之间".to_owned())
        );
        assert_eq!(
            check(grid(21, 1), many, &too_big),
            Err("列数、行数要在 1–20 之间".to_owned())
        );
        assert_eq!(
            check(grid(2, 2), many, &too_big),
            Err("每页份数要在 1–1000 之间".to_owned())
        );
        let start = Repeat { start: 4, ..once() };
        assert_eq!(
            check(grid(2, 2), start, &too_big),
            Err("起始格要在 1–4 之间".to_owned())
        );
        // 铺满时份数、起始格填什么都行
        let fill = Repeat {
            copies: 0,
            fill: true,
            start: 99,
        };
        assert!(check(grid(2, 2), fill, &[[100.0, 100.0]]).is_ok());
        let mut tight = grid(2, 2);
        tight.margins.left = A4[0];
        assert_eq!(
            check(tight, once(), &too_big),
            Err(
                "去掉页边距和间距后每格只有 0 × 148.5 mm（至少 5 mm），请减少行列或页边距、间距"
                    .to_owned()
            )
        );
        assert_eq!(
            check(
                grid(2, 4),
                once(),
                &[[100.0, 100.0], [320.0, 100.0], [320.0, 100.0]]
            ),
            Err(
                "第 2 页是 112.9 × 35.3 mm，比格子（105 × 74.3 mm）大，放不下，还有 1 页也是；\
                 请选“缩放到正好放进格子”，或者改行列"
                    .to_owned()
            )
        );
        let pages = vec![[10.0, 10.0]; 24];
        let copies = Repeat {
            copies: 1000,
            ..once()
        };
        assert_eq!(
            check(grid(3, 8), copies, &pages),
            Err("一共要放 24000 个，一次最多 20000 个".to_owned())
        );
    }

    #[test]
    fn sizes_are_written_in_millimetres_with_at_most_one_decimal() {
        let written: Vec<String> = [70.0_f32, 37.125, 74.25, 99.1, 0.04, -3.0]
            .iter()
            .map(|millimetres| mm(millimetres * PT_PER_MM))
            .collect();
        assert_eq!(written, ["70", "37.1", "74.3", "99.1", "0", "0"]);
        assert_eq!(cell_mm(4.97 * PT_PER_MM), "4.9");
        assert_eq!(cell_mm(5.0 * PT_PER_MM), "5");
    }
}
