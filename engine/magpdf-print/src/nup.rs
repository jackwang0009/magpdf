//! 每张纸打印多页（方案 9.4，《交互设计》6.3）：一张纸分成几格、纸竖着读还是横着读、每一页落在哪里。
//!
//! 纯计算，哪个平台都能编译、能测。预览（引擎进程的 `print.preview`）、打印前的条码检查（`print.check`）和打印
//! （任务进程）都调 [`nup_sheet`] 和 [`nup_place`]，所以三处排出来的版一样。格子用拼版的那一套（[`crate::sheet`]）。
//!
//! 坐标和 [`crate::layout`] 一样：纸的左上角是原点，x 向右、y 向下，单位 pt（1/72 英寸），只有偏移的单位是 mm。
//!
//! 规则：
//! 1. 页边距取四边不可打印宽度里最大的那个，四边都用它；格子之间空 [`PER_SHEET_GAP_MM`] mm。
//! 2. K 页排成 a × b：2 是 1 × 2，4 是 2 × 2，6 是 2 × 3，9 是 3 × 3，16 是 4 × 4，列数、行数可以对调。
//! 3. 纸竖着读（不转）还是横着读（当成转了 90° 的：读的纸是 高 × 宽），照整个任务的**第一页**定：几种排法里取
//!    第一页放得最大的（放大也算）；一样大时取竖着读的，再取列数少的。格子不到 5 mm（拼版的下限）的排法不算，
//!    一种都没有就是纸太小。
//! 4. 横着读时：格子在读的纸上照顺序（先横后竖、先竖后横）排好，再整体落回真纸：读的纸上的点 (u, v) 是真纸上的
//!    (v, 纸高 − u)。页面逆时针转 90°，打出来的纸顺时针转过来读，页的先后是对的。
//! 5. 各页不单独转：每页缩放到正好放进自己的格子（放大缩小都会），在格子里居中，再加打印偏移（整张一起移）。
//!    最后一张页数不够时，后面的格子空着。

use magpdf_ipc::messages::{PER_SHEET_GAP_MM, PerSheet, PerSheetOrder};

use crate::layout::{
    Layout, LayoutError, PT_PER_MM, check_offset, check_printable, outside_printable, positive_size,
};
use crate::sheet::{self, Grid, Margins, Order, Scale};

/// 两种排法第一页的倍数差在这个比例以内算一样大（浮点误差）。
const SAME_SCALE: f32 = 1.000_1;

/// 一张纸分好的格子。
#[derive(Debug, Clone, PartialEq)]
pub struct NupSheet {
    /// 纸横着读：页面逆时针转 90°。
    pub turned: bool,
    /// 每一格在真纸上的矩形（左、上、右、下，pt），按打印的先后。
    pub cells: Vec<[f32; 4]>,
}

impl NupSheet {
    /// 一张上放了前 `count` 格时打印的先后画法：格子在真纸上从上到下、同一行从左到右。
    ///
    /// 走位图的那种页（模板图、混合模式……）起点在纸外时，位图超出页面的那一条白底落在它的右边、下边
    /// （见 `PrintDc::render_page`）。这样画，白底只落在还没画的地方，不会盖住挨着的页。页的格子编号不变。
    pub fn draw_order(&self, count: usize) -> Vec<u32> {
        let mut slots: Vec<(u32, [f32; 4])> =
            (0..).zip(self.cells.iter().copied()).take(count).collect();
        slots.sort_by(|(_, a), (_, b)| a[1].total_cmp(&b[1]).then(a[0].total_cmp(&b[0])));
        slots.into_iter().map(|(slot, _)| slot).collect()
    }
}

/// 读的纸上可以有的排法（列数、行数），列数少的在前。不是可选的几种页数时是空的。
fn arrangements(pages: u32) -> &'static [(u32, u32)] {
    match pages {
        2 => &[(1, 2), (2, 1)],
        4 => &[(2, 2)],
        6 => &[(2, 3), (3, 2)],
        9 => &[(3, 3)],
        16 => &[(4, 4)],
        _ => &[],
    }
}

/// 纸张、可打印区域和整个任务第一页显示出来的宽、高定下一张纸怎么分。整个任务的每一张都用这一份。
pub fn nup_sheet(
    paper: [f32; 2],
    printable: [f32; 4],
    per_sheet: PerSheet,
    first_page: [f32; 2],
) -> Result<NupSheet, LayoutError> {
    if !positive_size(paper) {
        return Err(LayoutError::Paper);
    }
    check_printable(printable)?;
    if !positive_size(first_page) {
        return Err(LayoutError::Page);
    }
    let layouts = arrangements(per_sheet.pages);
    if layouts.is_empty() {
        return Err(LayoutError::PagesPerSheet);
    }

    let [left, top, right, bottom] = printable;
    let margin = [left, top, paper[0] - right, paper[1] - bottom]
        .into_iter()
        .fold(0.0_f32, f32::max);
    let margins = Margins {
        top: margin,
        right: margin,
        bottom: margin,
        left: margin,
    };
    let gap = PER_SHEET_GAP_MM as f32 * PT_PER_MM;

    // 先竖着读、再横着读，各自列数少的在前：后面的排法只有让第一页明显更大时才换掉前面的
    let mut best: Option<(f32, bool, Grid)> = None;
    for (turned, read) in [(false, paper), (true, [paper[1], paper[0]])] {
        for &(cols, rows) in layouts {
            let grid = Grid {
                sheet: read,
                cols,
                rows,
                margins,
                gaps: [gap, gap],
            };
            if grid.check_cell().is_err() {
                continue;
            }
            let [width, height] = grid.cell_size();
            let scale = (width / first_page[0]).min(height / first_page[1]);
            if best.is_none_or(|(kept, ..)| scale > kept * SAME_SCALE) {
                best = Some((scale, turned, grid));
            }
        }
    }
    let (_, turned, grid) = best.ok_or(LayoutError::PaperTooSmall)?;

    let order = match per_sheet.order {
        PerSheetOrder::Across => Order::Across,
        PerSheetOrder::Down => Order::Down,
    };
    let cells = (0..per_sheet.pages)
        .map(|index| {
            let cell = grid.cell(index, order);
            if turned {
                onto_paper(cell, paper[1])
            } else {
                cell
            }
        })
        .collect();
    Ok(NupSheet { turned, cells })
}

/// 横着读的纸上的矩形落回真纸：点 (u, v) 是真纸的 (v, 纸高 − u)，读的纸的左右变成真纸的下上、上下变成左右。
fn onto_paper([left, top, right, bottom]: [f32; 4], paper_height: f32) -> [f32; 4] {
    [top, paper_height - right, bottom, paper_height - left]
}

/// 第 `slot` 格（按打印的先后从 0 数）里放一页显示出来宽、高是 `page` 的页面。结果和单页排版
/// （[`crate::layout::layout`]）一样：页面落在纸上的矩形（横着读时是转过之后的）、倍数、是不是伸出可打印区域；
/// `size_mismatch` 是假，`fit_scale` 就是倍数。
pub fn nup_place(
    sheet: &NupSheet,
    slot: u32,
    page: [f32; 2],
    printable: [f32; 4],
    offset_mm: [f32; 2],
) -> Result<Layout, LayoutError> {
    let cell = *usize::try_from(slot)
        .ok()
        .and_then(|slot| sheet.cells.get(slot))
        .ok_or(LayoutError::Slot)?;
    if !positive_size(page) {
        return Err(LayoutError::Page);
    }
    check_printable(printable)?;
    check_offset(offset_mm)?;

    // 横着读时页面跟着纸一起转了 90°，在真纸的格子里放的是转过之后的尺寸
    let size = if sheet.turned {
        [page[1], page[0]]
    } else {
        page
    };
    let placed = sheet::place(size, cell, Scale::Fit, false).ok_or(LayoutError::Page)?;
    let dx = offset_mm[0] * PT_PER_MM;
    let dy = offset_mm[1] * PT_PER_MM;
    let [left, top, right, bottom] = placed.rect;
    let placement = [left + dx, top + dy, right + dx, bottom + dy];
    Ok(Layout {
        placement,
        rotated: sheet.turned,
        scale: placed.scale,
        page_outside: outside_printable(placement, printable),
        size_mismatch: false,
        fit_scale: placed.scale,
    })
}

#[cfg(test)]
mod tests {
    use magpdf_ipc::messages::PER_SHEET_CHOICES;

    use super::*;

    const A4: [f32; 2] = [595.28, 841.89];
    const GAP: f32 = 3.0 * PT_PER_MM;

    fn per_sheet(pages: u32, order: PerSheetOrder) -> PerSheet {
        PerSheet {
            pages,
            order,
            borders: false,
        }
    }

    /// 整张纸都能打、第一页和纸一样大。
    fn a4(pages: u32, order: PerSheetOrder) -> NupSheet {
        nup_sheet(A4, [0.0, 0.0, A4[0], A4[1]], per_sheet(pages, order), A4).unwrap()
    }

    /// 排版里的矩形，按给定的值比（容差 0.01 pt）。
    #[track_caller]
    fn assert_rect(actual: [f32; 4], expected: [f32; 4]) {
        assert!(
            actual
                .iter()
                .zip(expected)
                .all(|(a, e)| (a - e).abs() < 0.01),
            "实际 {actual:?}，应该是 {expected:?}"
        );
    }

    /// 第一页放在第 0 格时的倍数。
    fn first_scale(sheet: &NupSheet, page: [f32; 2]) -> f32 {
        nup_place(sheet, 0, page, [0.0, 0.0, A4[0], A4[1]], [0.0, 0.0])
            .unwrap()
            .scale
    }

    #[test]
    fn every_choice_has_an_arrangement_of_that_many_cells() {
        for pages in PER_SHEET_CHOICES {
            let layouts = arrangements(pages);
            assert!(!layouts.is_empty(), "{pages}");
            assert!(
                layouts.iter().all(|&(cols, rows)| cols * rows == pages),
                "{pages}"
            );
            assert!(
                layouts.windows(2).all(|pair| pair[0].0 < pair[1].0),
                "列数少的在前"
            );
        }
        for pages in [0, 1, 3, 5, 8, 25] {
            assert!(arrangements(pages).is_empty(), "{pages}");
        }
    }

    #[test]
    fn a4_paper_and_a4_pages_choose_how_to_hold_the_sheet() {
        // 2 页横着读 2 列 1 行，4 页竖着读 2 × 2，6 页横着读 3 列 2 行，9、16 页竖着读
        for (pages, turned, scale) in [
            (2, true, (A4[1] - GAP) / 2.0 / A4[0]),
            (4, false, (A4[0] - GAP) / 2.0 / A4[0]),
            (6, true, (A4[0] - GAP) / 2.0 / A4[1]),
            (9, false, (A4[0] - 2.0 * GAP) / 3.0 / A4[0]),
            (16, false, (A4[0] - 3.0 * GAP) / 4.0 / A4[0]),
        ] {
            let sheet = a4(pages, PerSheetOrder::Across);
            assert_eq!(sheet.turned, turned, "{pages} 页");
            assert_eq!(sheet.cells.len(), pages as usize);
            let actual = first_scale(&sheet, A4);
            assert!(
                (actual - scale).abs() < 1e-4,
                "{pages} 页：{actual}，应该 {scale}"
            );
        }
    }

    /// 横着读时真纸上的坐标写死：打出来的纸顺时针转过来读，第 0 格在读的纸左上，就是真纸左下；先横后竖时
    /// 第 1 格在它右边，就是真纸上它的上方。
    #[test]
    fn a_turned_sheet_has_the_first_cell_at_the_bottom_left_of_the_paper() {
        let two = a4(2, PerSheetOrder::Across);
        assert!(two.turned);
        assert_rect(two.cells[0], [0.0, 425.197, 595.28, 841.89]);
        assert_rect(two.cells[1], [0.0, 0.0, 595.28, 416.693]);

        // 读的纸上 3 列 2 行：真纸上一列是读的纸上的一行
        let six = a4(6, PerSheetOrder::Across);
        assert!(six.turned);
        assert_rect(six.cells[0], [0.0, 566.929, 293.388, 841.89]);
        assert_rect(six.cells[1], [0.0, 283.465, 293.388, 558.425]);
        assert_rect(six.cells[2], [0.0, 0.0, 293.388, 274.961]);
        assert_rect(six.cells[3], [301.892, 566.929, 595.28, 841.89]);
        assert_rect(six.cells[5], [301.892, 0.0, 595.28, 274.961]);

        // 先竖后横：第 1 格在读的纸上第 0 格下面，就是真纸上它右边
        let down = a4(6, PerSheetOrder::Down);
        assert_rect(down.cells[1], [301.892, 566.929, 595.28, 841.89]);
        assert_rect(down.cells[2], [0.0, 283.465, 293.388, 558.425]);
    }

    /// 页面放在横着读的格子里是逆时针转过的：格子的宽放页面的高。
    #[test]
    fn a_page_in_a_turned_sheet_is_rotated_into_its_cell() {
        let two = a4(2, PerSheetOrder::Across);
        let placed = nup_place(
            &two,
            0,
            [100.0, 200.0],
            [0.0, 0.0, A4[0], A4[1]],
            [0.0, 0.0],
        )
        .unwrap();
        assert!(placed.rotated);
        // 转过是 200 × 100，放进 595.28 × 416.693 的格子：倍数 min(2.9764, 4.1669)
        assert!((placed.scale - 2.9764).abs() < 1e-4, "{}", placed.scale);
        assert_rect(
            placed.placement,
            [
                0.0,
                425.197 + (416.693 - 297.64) / 2.0,
                595.28,
                841.89 - (416.693 - 297.64) / 2.0,
            ],
        );
        assert!(!placed.size_mismatch);
        assert_eq!(placed.fit_scale, placed.scale);
        assert!(!placed.page_outside);
    }

    #[test]
    fn upright_cells_run_across_then_down_or_down_then_across() {
        let width = (A4[0] - GAP) / 2.0;
        let height = (A4[1] - GAP) / 2.0;
        let cell = |column: f32, row: f32| {
            let (left, top) = (column * (width + GAP), row * (height + GAP));
            [left, top, left + width, top + height]
        };
        let across = a4(4, PerSheetOrder::Across);
        assert!(!across.turned);
        for (index, (column, row)) in [(0.0, 0.0), (1.0, 0.0), (0.0, 1.0), (1.0, 1.0)]
            .into_iter()
            .enumerate()
        {
            assert_rect(across.cells[index], cell(column, row));
        }
        let down = a4(4, PerSheetOrder::Down);
        for (index, (column, row)) in [(0.0, 0.0), (0.0, 1.0), (1.0, 0.0), (1.0, 1.0)]
            .into_iter()
            .enumerate()
        {
            assert_rect(down.cells[index], cell(column, row));
        }
    }

    #[test]
    fn the_largest_unprintable_edge_is_the_margin_on_all_sides() {
        // 左 10、上 20、右 30、下 5 不能打：四边都留 30
        let printable = [10.0, 20.0, A4[0] - 30.0, A4[1] - 5.0];
        let sheet = nup_sheet(A4, printable, per_sheet(4, PerSheetOrder::Across), A4).unwrap();
        assert!(!sheet.turned);
        assert_rect(
            sheet.cells[0],
            [
                30.0,
                30.0,
                30.0 + (A4[0] - 60.0 - GAP) / 2.0,
                30.0 + (A4[1] - 60.0 - GAP) / 2.0,
            ],
        );
        let last = sheet.cells[3];
        assert!((last[2] - (A4[0] - 30.0)).abs() < 0.01, "{last:?}");
        assert!((last[3] - (A4[1] - 30.0)).abs() < 0.01, "{last:?}");
        // 所有格子都在可打印区域里
        for cell in &sheet.cells {
            assert!(!outside_printable(*cell, printable), "{cell:?}");
        }
    }

    #[test]
    fn the_first_page_decides_how_the_sheet_is_held() {
        let paper = [0.0, 0.0, A4[0], A4[1]];
        let landscape = [A4[1], A4[0]];
        // 横的页打 2 合 1：竖着读、上下各一页（和竖页相反）
        let two = nup_sheet(A4, paper, per_sheet(2, PerSheetOrder::Across), landscape).unwrap();
        assert!(!two.turned);
        assert_rect(two.cells[0], [0.0, 0.0, A4[0], (A4[1] - GAP) / 2.0]);
        // 横的页 4 合 1：横着读
        let four = nup_sheet(A4, paper, per_sheet(4, PerSheetOrder::Across), landscape).unwrap();
        assert!(four.turned);
    }

    #[test]
    fn equally_good_arrangements_keep_the_sheet_upright_with_fewer_columns() {
        let square = [500.0, 500.0];
        let sheet = nup_sheet(
            square,
            [0.0, 0.0, 500.0, 500.0],
            per_sheet(2, PerSheetOrder::Across),
            [100.0, 100.0],
        )
        .unwrap();
        assert!(!sheet.turned);
        // 1 列 2 行：第 1 格在第 0 格下面
        assert_rect(sheet.cells[1], [0.0, (500.0 + GAP) / 2.0, 500.0, 500.0]);
    }

    #[test]
    fn cells_stay_inside_the_margins_and_do_not_overlap() {
        let printable = |[width, height]: [f32; 2]| [12.0, 8.0, width - 6.0, height - 10.0];
        for paper in [A4, [A4[1], A4[0]], [283.46, 425.2], [612.0, 1008.0]] {
            for pages in PER_SHEET_CHOICES {
                for order in [PerSheetOrder::Across, PerSheetOrder::Down] {
                    for page in [A4, [A4[1], A4[0]], [100.0, 100.0]] {
                        let sheet =
                            nup_sheet(paper, printable(paper), per_sheet(pages, order), page)
                                .unwrap();
                        for (index, cell) in sheet.cells.iter().enumerate() {
                            let inside = cell[0] >= 12.0 - 0.01
                                && cell[1] >= 12.0 - 0.01
                                && cell[2] <= paper[0] - 12.0 + 0.01
                                && cell[3] <= paper[1] - 12.0 + 0.01;
                            assert!(inside, "{paper:?} {pages} {order:?}：{cell:?}");
                            for other in &sheet.cells[index + 1..] {
                                let overlap = cell[0] < other[2] - 0.01
                                    && other[0] < cell[2] - 0.01
                                    && cell[1] < other[3] - 0.01
                                    && other[1] < cell[3] - 0.01;
                                assert!(!overlap, "{paper:?} {pages} {cell:?} {other:?}");
                            }
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn the_offset_moves_the_whole_sheet_and_is_reported_when_it_leaves_the_printable_area() {
        let printable = [0.0, 0.0, A4[0], A4[1]];
        let sheet = a4(4, PerSheetOrder::Across);
        let plain = nup_place(&sheet, 3, A4, printable, [0.0, 0.0]).unwrap();
        assert!(!plain.page_outside);
        let moved = nup_place(&sheet, 3, A4, printable, [5.0, -2.0]).unwrap();
        let (dx, dy) = (5.0 * PT_PER_MM, -2.0 * PT_PER_MM);
        assert_rect(
            moved.placement,
            [
                plain.placement[0] + dx,
                plain.placement[1] + dy,
                plain.placement[2] + dx,
                plain.placement[3] + dy,
            ],
        );
        // 右下角那一格往右推出了纸
        assert!(moved.page_outside);
        // 左上角那一格往右推还在纸上
        assert!(
            !nup_place(&sheet, 0, A4, printable, [5.0, 0.0])
                .unwrap()
                .page_outside
        );
    }

    #[test]
    fn bad_input_and_paper_too_small_are_reported() {
        let printable = [0.0, 0.0, A4[0], A4[1]];
        let four = per_sheet(4, PerSheetOrder::Across);
        assert_eq!(
            nup_sheet(A4, printable, per_sheet(3, PerSheetOrder::Across), A4),
            Err(LayoutError::PagesPerSheet)
        );
        assert_eq!(
            nup_sheet([0.0, 100.0], printable, four, A4),
            Err(LayoutError::Paper)
        );
        assert_eq!(
            nup_sheet(A4, [10.0, 10.0, 10.0, 100.0], four, A4),
            Err(LayoutError::Printable)
        );
        assert_eq!(
            nup_sheet(A4, printable, four, [f32::NAN, 100.0]),
            Err(LayoutError::Page)
        );
        // 20 mm 见方的纸分 16 页，一格不到 3 mm
        let tiny = 20.0 * PT_PER_MM;
        assert_eq!(
            nup_sheet(
                [tiny, tiny],
                [0.0, 0.0, tiny, tiny],
                per_sheet(16, PerSheetOrder::Across),
                A4
            ),
            Err(LayoutError::PaperTooSmall)
        );
        assert_eq!(
            LayoutError::PaperTooSmall.to_string(),
            "纸太小，一张排不下这么多页"
        );
        let sheet = a4(4, PerSheetOrder::Across);
        assert_eq!(
            nup_place(&sheet, 4, A4, printable, [0.0, 0.0]),
            Err(LayoutError::Slot)
        );
        assert_eq!(
            nup_place(&sheet, 0, [0.0, 10.0], printable, [0.0, 0.0]),
            Err(LayoutError::Page)
        );
        assert_eq!(
            nup_place(&sheet, 0, A4, printable, [f32::INFINITY, 0.0]),
            Err(LayoutError::Offset)
        );
    }

    /// 一格不到 5 mm 的排法不选：窄纸上只有一种放得下时用那一种。
    #[test]
    fn arrangements_whose_cells_are_too_small_are_left_out() {
        let paper = [20.0 * PT_PER_MM, 200.0 * PT_PER_MM];
        // 第一页又窄又高：按倍数本来会选 3 列 2 行（一格宽 4.67 mm），只能用 2 列 3 行
        let sheet = nup_sheet(
            paper,
            [0.0, 0.0, paper[0], paper[1]],
            per_sheet(6, PerSheetOrder::Across),
            [1.0, 1000.0],
        )
        .unwrap();
        assert!(!sheet.turned);
        let cell = sheet.cells[0];
        assert!(
            (cell[2] - cell[0] - 8.5 * PT_PER_MM).abs() < 0.01,
            "{cell:?}"
        );
    }

    #[test]
    fn pages_on_a_side_are_drawn_top_row_first_and_left_to_right() {
        assert_eq!(a4(4, PerSheetOrder::Across).draw_order(4), [0, 1, 2, 3]);
        // 先竖后横：第 1、2 格是左边一列，画的时候先上面一行
        assert_eq!(a4(4, PerSheetOrder::Down).draw_order(4), [0, 2, 1, 3]);
        // 横着读：第 1 页在纸的下半张，后画
        assert_eq!(a4(2, PerSheetOrder::Across).draw_order(2), [1, 0]);
        // 最后一张页数不够时只画放了页的格子
        assert_eq!(a4(4, PerSheetOrder::Down).draw_order(3), [0, 2, 1]);
        assert_eq!(a4(16, PerSheetOrder::Across).draw_order(1), [0]);
    }
}
