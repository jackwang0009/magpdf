//! 条码检查结果怎么拼：建议的模块宽度、`smallModule` 和 `cut` 的判定、原页面和打印两遍结果的配对（`unreadable`）、
//! 排序、截断过长的文本。纯计算，哪个平台都能编译、能测。

use magpdf_ipc::messages::{BarcodeProblem, BarcodeSymbology, CheckedBarcode};

use crate::layout::TOLERANCE_PT;

/// 文本最多多少个字符（含截断时末尾的省略号）。
pub const MAX_TEXT_CHARS: usize = 200;

/// 量出来的模块宽度要比建议值小这么多（mm）以上才算 `smallModule`：量的误差。
pub const MODULE_SLACK_MM: f32 = 0.005;

/// 两个条码的矩形算“同一个位置”：交叠的面积至少是小的那个的这个比例。
const MIN_OVERLAP: f32 = 0.5;

/// 两个矩形的上边相差不超过这么多（pt）算同一行。
const SAME_ROW_PT: f32 = 4.0;

/// 或者竖向重叠的部分至少是矮的那个的这么多（比例）也算同一行：大小不同、上边没对齐（比如一个带静区、一个没有）
/// 的两个码并排放着，看上去是一行。
const SAME_ROW_OVERLAP: f32 = 0.5;

/// 这种码制建议的最小模块宽度（mm）：EAN-13、EAN-8、UPC-A、UPC-E 是 0.264，MaxiCode 不查（尺寸是固定的，
/// 没有这个说法），其余都是 0.25。
pub fn recommended_module_mm(symbology: BarcodeSymbology) -> Option<f32> {
    match symbology {
        BarcodeSymbology::Ean13
        | BarcodeSymbology::Ean8
        | BarcodeSymbology::UpcA
        | BarcodeSymbology::UpcE => Some(0.264),
        BarcodeSymbology::MaxiCode => None,
        _ => Some(0.25),
    }
}

/// 量出来的模块宽度（mm）比建议值小 [`MODULE_SLACK_MM`] 以上，就是 `smallModule`。
pub fn small_module(symbology: BarcodeSymbology, module_mm: f32) -> Option<BarcodeProblem> {
    let recommended_mm = recommended_module_mm(symbology)?;
    (f64::from(recommended_mm) - f64::from(module_mm) >= f64::from(MODULE_SLACK_MM)).then_some(
        BarcodeProblem::SmallModule {
            module_mm,
            recommended_mm,
        },
    )
}

/// 可打印区域和纸张的交集：左、上、右、下（pt）。
pub fn printable_area(paper: [f32; 2], printable: [f32; 4]) -> [f32; 4] {
    [
        printable[0].max(0.0),
        printable[1].max(0.0),
        printable[2].min(paper[0]),
        printable[3].min(paper[1]),
    ]
}

/// 矩形有一部分落在 `area` 外面（容差 [`TOLERANCE_PT`]）。
pub fn is_cut(rect: [f32; 4], area: [f32; 4]) -> bool {
    rect[0] < area[0] - TOLERANCE_PT
        || rect[1] < area[1] - TOLERANCE_PT
        || rect[2] > area[2] + TOLERANCE_PT
        || rect[3] > area[3] + TOLERANCE_PT
}

/// 超过 [`MAX_TEXT_CHARS`] 个字符的文本截断，末尾加“…”（按字符，不会切坏 UTF-8），结果不超过这个长度。
pub fn truncate_text(text: &str) -> String {
    if text.chars().count() <= MAX_TEXT_CHARS {
        return text.to_owned();
    }
    let mut kept: String = text.chars().take(MAX_TEXT_CHARS - 1).collect();
    kept.push('…');
    kept
}

/// `item` 和这一行的第一个矩形（`anchor`）算不算同一行：上边相差不超过 [`SAME_ROW_PT`]，或者竖向重叠的部分至少是
/// 矮的那个的 [`SAME_ROW_OVERLAP`]。
fn same_row(anchor: [f32; 4], item: [f32; 4]) -> bool {
    if (item[1] - anchor[1]).abs() <= SAME_ROW_PT {
        return true;
    }
    let overlap = anchor[3].min(item[3]) - anchor[1].max(item[1]);
    let shorter = (anchor[3] - anchor[1]).min(item[3] - item[1]);
    overlap > 0.0 && overlap >= SAME_ROW_OVERLAP * shorter
}

/// 从上到下、从左到右排：先按上边排，和这一行第一个（不是前一个，免得一个接一个越拖越长）算同一行的（`same_row`）
/// 放在一行，行内按左边排。
pub fn sort_reading_order(items: &mut Vec<CheckedBarcode>) {
    items.sort_by(|a, b| a.rect[1].total_cmp(&b.rect[1]));
    let mut rows: Vec<([f32; 4], Vec<CheckedBarcode>)> = Vec::new();
    for item in items.drain(..) {
        match rows.last_mut() {
            Some((anchor, row)) if same_row(*anchor, item.rect) => row.push(item),
            _ => rows.push((item.rect, vec![item])),
        }
    }
    for (_, mut row) in rows {
        row.sort_by(|a, b| a.rect[0].total_cmp(&b.rect[0]));
        items.extend(row);
    }
}

/// 原页面那一遍找到的条码（位置已经是纸张坐标）。
#[derive(Debug, Clone, PartialEq)]
pub struct PageHit {
    pub symbology: BarcodeSymbology,
    /// 完整的内容（还没截断）。
    pub text: String,
    /// 左、上、右、下（pt）。
    pub rect: [f32; 4],
    /// 量出来的模块宽度（mm，打在纸上的尺寸）。
    pub module_mm: Option<f32>,
}

/// 打印那一遍找到的条码。
#[derive(Debug, Clone, PartialEq)]
pub struct SheetHit {
    pub symbology: BarcodeSymbology,
    pub text: String,
    pub rect: [f32; 4],
}

/// 两个矩形交叠的面积占小的那个的比例。每条边各放宽 1 pt：一行扫描线读出来的一维码没有高度，面积是 0。
fn overlap_ratio(a: [f32; 4], b: [f32; 4]) -> f32 {
    let widen = |rect: [f32; 4]| [rect[0] - 1.0, rect[1] - 1.0, rect[2] + 1.0, rect[3] + 1.0];
    let (a, b) = (widen(a), widen(b));
    let width = (a[2].min(b[2]) - a[0].max(b[0])).max(0.0);
    let height = (a[3].min(b[3]) - a[1].max(b[1])).max(0.0);
    let area = |rect: [f32; 4]| (rect[2] - rect[0]) * (rect[3] - rect[1]);
    width * height / area(a).min(area(b))
}

/// 配对的结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Pairing {
    /// 原页面那一遍的每个条码在打印那一遍里对上的是哪一个。
    pub page_to_sheet: Vec<Option<usize>>,
    /// 打印那一遍里没有被对上的。
    pub unmatched_sheet: Vec<usize>,
}

/// 两遍的结果配对：码制相同、内容相同、位置重叠。重叠得多的先配，一个只配一次（同样的内容在两个地方出现也不会
/// 混起来）。
pub fn pair(page: &[PageHit], sheet: &[SheetHit]) -> Pairing {
    let mut candidates = Vec::new();
    for (i, p) in page.iter().enumerate() {
        for (j, s) in sheet.iter().enumerate() {
            if p.symbology == s.symbology && p.text == s.text {
                let score = overlap_ratio(p.rect, s.rect);
                if score >= MIN_OVERLAP {
                    candidates.push((score, i, j));
                }
            }
        }
    }
    candidates.sort_by(|a, b| b.0.total_cmp(&a.0));
    let mut page_to_sheet = vec![None; page.len()];
    let mut taken = vec![false; sheet.len()];
    for (_, i, j) in candidates {
        if page_to_sheet[i].is_none() && !taken[j] {
            page_to_sheet[i] = Some(j);
            taken[j] = true;
        }
    }
    let unmatched_sheet = (0..sheet.len()).filter(|j| !taken[*j]).collect();
    Pairing {
        page_to_sheet,
        unmatched_sheet,
    }
}

/// 把两遍的结果拼成最后的清单。
///
/// - `cut`：矩形有一部分落在 `area`（可打印区域和纸张的交集）外面；
/// - `unreadable`：原页面那一遍有、打印那一遍没配上、又不是 `cut` 的（`sheet` 是 `None` 时，打印那一遍省掉了，
///   两遍看到的一样，没有这一项）；
/// - `smallModule`：见 [`small_module`]；
/// - 打印那一遍有、原页面那一遍没有的（少见），当成没问题的条码加进来；
/// - 最后按阅读顺序排，文本截断。
pub fn assemble(
    page: Vec<PageHit>,
    sheet: Option<Vec<SheetHit>>,
    area: [f32; 4],
) -> Vec<CheckedBarcode> {
    let pairing = sheet.as_ref().map(|sheet| pair(&page, sheet));
    let mut checked = Vec::with_capacity(page.len());
    for (index, hit) in page.into_iter().enumerate() {
        let cut = is_cut(hit.rect, area);
        let unreadable = pairing
            .as_ref()
            .is_some_and(|pairing| pairing.page_to_sheet[index].is_none());
        let mut problems = Vec::new();
        if unreadable && !cut {
            problems.push(BarcodeProblem::Unreadable);
        }
        if cut {
            problems.push(BarcodeProblem::Cut);
        }
        problems.extend(
            hit.module_mm
                .and_then(|module_mm| small_module(hit.symbology, module_mm)),
        );
        checked.push(CheckedBarcode {
            symbology: hit.symbology,
            text: truncate_text(&hit.text),
            rect: hit.rect,
            module_mm: hit.module_mm,
            problems,
        });
    }
    if let (Some(pairing), Some(sheet)) = (pairing, sheet) {
        for index in pairing.unmatched_sheet {
            let hit = &sheet[index];
            checked.push(CheckedBarcode {
                symbology: hit.symbology,
                text: truncate_text(&hit.text),
                rect: hit.rect,
                module_mm: None,
                problems: Vec::new(),
            });
        }
    }
    sort_reading_order(&mut checked);
    checked
}

#[cfg(test)]
mod tests {
    use super::*;

    fn page_hit(text: &str, rect: [f32; 4]) -> PageHit {
        PageHit {
            symbology: BarcodeSymbology::QrCode,
            text: text.to_owned(),
            rect,
            module_mm: Some(0.5),
        }
    }

    fn sheet_hit(text: &str, rect: [f32; 4]) -> SheetHit {
        SheetHit {
            symbology: BarcodeSymbology::QrCode,
            text: text.to_owned(),
            rect,
        }
    }

    const AREA: [f32; 4] = [0.0, 0.0, 288.0, 432.0];

    #[test]
    fn recommended_modules_follow_the_symbology() {
        for symbology in [
            BarcodeSymbology::Ean13,
            BarcodeSymbology::Ean8,
            BarcodeSymbology::UpcA,
            BarcodeSymbology::UpcE,
        ] {
            assert_eq!(
                recommended_module_mm(symbology),
                Some(0.264),
                "{symbology:?}"
            );
        }
        assert_eq!(recommended_module_mm(BarcodeSymbology::MaxiCode), None);
        for symbology in [
            BarcodeSymbology::Code128,
            BarcodeSymbology::Code39,
            BarcodeSymbology::Code93,
            BarcodeSymbology::Codabar,
            BarcodeSymbology::Itf,
            BarcodeSymbology::DataBar,
            BarcodeSymbology::QrCode,
            BarcodeSymbology::MicroQrCode,
            BarcodeSymbology::DataMatrix,
            BarcodeSymbology::Pdf417,
            BarcodeSymbology::Aztec,
            BarcodeSymbology::Other,
        ] {
            assert_eq!(
                recommended_module_mm(symbology),
                Some(0.25),
                "{symbology:?}"
            );
        }
    }

    #[test]
    fn small_module_needs_a_five_micron_margin() {
        let problem = small_module(BarcodeSymbology::Code128, 0.244).unwrap();
        assert_eq!(
            problem,
            BarcodeProblem::SmallModule {
                module_mm: 0.244,
                recommended_mm: 0.25
            }
        );
        // 差不到 0.005 mm 是量的误差
        assert_eq!(small_module(BarcodeSymbology::Code128, 0.246), None);
        assert_eq!(small_module(BarcodeSymbology::Code128, 0.25), None);
        assert_eq!(small_module(BarcodeSymbology::Code128, 0.5), None);
        // EAN 的建议值是 0.264
        assert!(small_module(BarcodeSymbology::Ean13, 0.25).is_some());
        assert_eq!(small_module(BarcodeSymbology::Ean13, 0.261), None);
        // MaxiCode 不查
        assert_eq!(small_module(BarcodeSymbology::MaxiCode, 0.01), None);
    }

    #[test]
    fn printable_area_is_clipped_to_the_paper() {
        assert_eq!(
            printable_area([288.0, 432.0], [-5.0, 3.0, 300.0, 430.0]),
            [0.0, 3.0, 288.0, 430.0]
        );
        assert_eq!(
            printable_area([288.0, 432.0], [6.0, 6.0, 282.0, 426.0]),
            [6.0, 6.0, 282.0, 426.0]
        );
    }

    #[test]
    fn cut_has_half_a_point_of_tolerance() {
        assert!(!is_cut([10.0, 10.0, 100.0, 100.0], AREA));
        assert!(!is_cut([-0.4, 0.0, 288.4, 432.4], AREA));
        assert!(is_cut([-0.6, 10.0, 100.0, 100.0], AREA));
        assert!(is_cut([10.0, -0.6, 100.0, 100.0], AREA));
        assert!(is_cut([10.0, 10.0, 288.6, 100.0], AREA));
        assert!(is_cut([10.0, 10.0, 100.0, 432.6], AREA));
        // 可打印区域比纸小：贴着纸边的条码也是 cut
        assert!(is_cut([0.0, 10.0, 100.0, 100.0], [6.0, 6.0, 282.0, 426.0]));
    }

    #[test]
    fn long_text_is_cut_at_a_character_boundary_with_an_ellipsis() {
        assert_eq!(truncate_text("ABC"), "ABC");
        let exactly = "x".repeat(MAX_TEXT_CHARS);
        assert_eq!(truncate_text(&exactly), exactly);
        let longer = "x".repeat(MAX_TEXT_CHARS + 1);
        let cut = truncate_text(&longer);
        assert_eq!(cut.chars().count(), MAX_TEXT_CHARS);
        assert!(cut.ends_with('…'));
        assert!(cut.starts_with(&"x".repeat(MAX_TEXT_CHARS - 1)));
        // 多字节字符不会被切坏
        let chinese = "提单号".repeat(100);
        let cut = truncate_text(&chinese);
        assert_eq!(cut.chars().count(), MAX_TEXT_CHARS);
        assert!(cut.ends_with('…'));
        assert!(cut.starts_with("提单号提单号"));
    }

    fn checked(rect: [f32; 4], text: &str) -> CheckedBarcode {
        CheckedBarcode {
            symbology: BarcodeSymbology::Code128,
            text: text.to_owned(),
            rect,
            module_mm: None,
            problems: Vec::new(),
        }
    }

    #[test]
    fn results_are_sorted_top_to_bottom_then_left_to_right() {
        let mut items = vec![
            checked([200.0, 100.0, 260.0, 130.0], "b-right"),
            checked([10.0, 300.0, 60.0, 330.0], "c"),
            checked([20.0, 101.0, 80.0, 130.0], "b-left"),
            checked([100.0, 10.0, 160.0, 40.0], "a"),
        ];
        sort_reading_order(&mut items);
        let order: Vec<&str> = items.iter().map(|item| item.text.as_str()).collect();
        // 上边差 1 pt 的是同一行，按左边排：右边那个的上边虽然高 1 pt，也排在左边那个后面
        assert_eq!(order, ["a", "b-left", "b-right", "c"]);
    }

    #[test]
    fn rows_are_measured_from_the_first_item_not_chained() {
        // 每个比前一个低 3 pt、只有 4 pt 高：第 1、2 个同一行（差 3），第 3 个比第 1 个低 6、也不重叠，另起一行
        let mut items = vec![
            checked([300.0, 6.0, 340.0, 10.0], "third"),
            checked([100.0, 3.0, 140.0, 7.0], "second"),
            checked([200.0, 0.0, 240.0, 4.0], "first"),
        ];
        sort_reading_order(&mut items);
        let order: Vec<&str> = items.iter().map(|item| item.text.as_str()).collect();
        assert_eq!(order, ["second", "first", "third"]);
        // 第 3 个单独一行：它的左边最大，如果和前两个同一行它也排最后，所以换个办法看：把它挪到最左边
        let mut items = vec![
            checked([10.0, 6.0, 50.0, 10.0], "third"),
            checked([100.0, 3.0, 140.0, 7.0], "second"),
            checked([200.0, 0.0, 240.0, 4.0], "first"),
        ];
        sort_reading_order(&mut items);
        let order: Vec<&str> = items.iter().map(|item| item.text.as_str()).collect();
        assert_eq!(order, ["second", "first", "third"]);
    }

    #[test]
    fn codes_that_overlap_vertically_are_on_one_row_even_if_their_tops_differ() {
        // QR 的矩形不含静区、Data Matrix 的含，上边差 5.6 pt（超过 4 pt），竖向几乎完全重叠：同一行，按左边排
        let mut items = vec![
            checked([150.0, 132.0, 190.0, 172.0], "datamatrix"),
            checked([25.7, 137.6, 55.4, 167.4], "qr"),
            checked([20.0, 32.0, 120.0, 68.0], "code128"),
        ];
        sort_reading_order(&mut items);
        let order: Vec<&str> = items.iter().map(|item| item.text.as_str()).collect();
        assert_eq!(order, ["code128", "qr", "datamatrix"]);
        // 居中对齐、高矮不同的两个码：矮的整个落在高的范围里，也是一行
        let mut items = vec![
            checked([200.0, 110.0, 260.0, 130.0], "short"),
            checked([20.0, 100.0, 80.0, 140.0], "tall"),
        ];
        sort_reading_order(&mut items);
        let order: Vec<&str> = items.iter().map(|item| item.text.as_str()).collect();
        assert_eq!(order, ["tall", "short"]);
        // 只重叠一小条的不算：上一行的下沿和下一行的上沿稍微压着
        let mut items = vec![
            checked([200.0, 98.0, 260.0, 138.0], "lower"),
            checked([20.0, 60.0, 80.0, 100.0], "upper"),
        ];
        sort_reading_order(&mut items);
        let order: Vec<&str> = items.iter().map(|item| item.text.as_str()).collect();
        assert_eq!(order, ["upper", "lower"]);
    }

    #[test]
    fn a_barcode_that_survives_printing_has_no_problems() {
        let found = assemble(
            vec![page_hit("A", [10.0, 10.0, 60.0, 60.0])],
            Some(vec![sheet_hit("A", [10.5, 10.5, 59.5, 60.5])]),
            AREA,
        );
        assert_eq!(found.len(), 1);
        assert!(found[0].problems.is_empty(), "{:?}", found[0].problems);
        assert_eq!(found[0].text, "A");
        assert_eq!(found[0].module_mm, Some(0.5));
    }

    #[test]
    fn missing_from_the_print_pass_is_unreadable() {
        let found = assemble(
            vec![page_hit("A", [10.0, 10.0, 60.0, 60.0])],
            Some(Vec::new()),
            AREA,
        );
        assert_eq!(found[0].problems, [BarcodeProblem::Unreadable]);
        // 没有打印那一遍（两遍一样）：不会有 unreadable
        let found = assemble(vec![page_hit("A", [10.0, 10.0, 60.0, 60.0])], None, AREA);
        assert!(found[0].problems.is_empty());
    }

    #[test]
    fn a_different_text_or_symbology_or_place_does_not_pair() {
        let page = vec![page_hit("A", [10.0, 10.0, 60.0, 60.0])];
        for other in [
            sheet_hit("B", [10.0, 10.0, 60.0, 60.0]),
            sheet_hit("A", [100.0, 100.0, 150.0, 150.0]),
            SheetHit {
                symbology: BarcodeSymbology::DataMatrix,
                ..sheet_hit("A", [10.0, 10.0, 60.0, 60.0])
            },
        ] {
            let pairing = pair(&page, std::slice::from_ref(&other));
            assert_eq!(pairing.page_to_sheet, [None], "{other:?}");
            assert_eq!(pairing.unmatched_sheet, [0]);
        }
    }

    #[test]
    fn a_cut_barcode_is_not_also_unreadable() {
        let found = assemble(
            vec![page_hit("A", [250.0, 10.0, 310.0, 60.0])],
            Some(Vec::new()),
            AREA,
        );
        assert_eq!(found[0].problems, [BarcodeProblem::Cut]);
    }

    #[test]
    fn problems_can_stack_and_keep_a_fixed_order() {
        let mut hit = page_hit("A", [10.0, 10.0, 60.0, 60.0]);
        hit.module_mm = Some(0.2);
        let found = assemble(vec![hit.clone()], Some(Vec::new()), AREA);
        assert_eq!(
            found[0].problems,
            [
                BarcodeProblem::Unreadable,
                BarcodeProblem::SmallModule {
                    module_mm: 0.2,
                    recommended_mm: 0.25
                }
            ]
        );
        hit.rect = [-20.0, 10.0, 30.0, 60.0];
        let found = assemble(vec![hit], None, AREA);
        assert_eq!(
            found[0].problems,
            [
                BarcodeProblem::Cut,
                BarcodeProblem::SmallModule {
                    module_mm: 0.2,
                    recommended_mm: 0.25
                }
            ]
        );
    }

    #[test]
    fn the_same_content_in_two_places_pairs_by_position() {
        let page = vec![
            page_hit("A", [10.0, 10.0, 60.0, 60.0]),
            page_hit("A", [10.0, 200.0, 60.0, 250.0]),
        ];
        // 打印后只有第二个读得出来
        let found = assemble(
            page,
            Some(vec![sheet_hit("A", [10.0, 200.0, 60.0, 250.0])]),
            AREA,
        );
        assert_eq!(found[0].problems, [BarcodeProblem::Unreadable]);
        assert!(found[1].problems.is_empty());
    }

    #[test]
    fn a_barcode_only_the_print_pass_found_is_added_without_problems() {
        let found = assemble(
            vec![page_hit("A", [10.0, 10.0, 60.0, 60.0])],
            Some(vec![
                sheet_hit("A", [10.0, 10.0, 60.0, 60.0]),
                sheet_hit("GHOST", [100.0, 100.0, 150.0, 150.0]),
            ]),
            AREA,
        );
        assert_eq!(found.len(), 2);
        assert_eq!(found[1].text, "GHOST");
        assert!(found[1].problems.is_empty());
        assert_eq!(found[1].module_mm, None);
    }

    #[test]
    fn a_line_without_height_still_overlaps_itself() {
        // 一行扫描线读出来的一维码，矩形没有高度
        let flat = [10.0, 50.0, 100.0, 50.0];
        assert!(overlap_ratio(flat, [10.0, 40.0, 100.0, 60.0]) >= MIN_OVERLAP);
        assert!(overlap_ratio(flat, flat) >= 1.0 - 1.0e-6);
        assert!(overlap_ratio([0.0, 0.0, 10.0, 10.0], [100.0, 100.0, 110.0, 110.0]) < 0.01);
    }

    #[test]
    fn long_text_is_truncated_in_the_result_but_paired_in_full() {
        let long = "y".repeat(500);
        let found = assemble(
            vec![page_hit(&long, [10.0, 10.0, 60.0, 60.0])],
            Some(vec![sheet_hit(&long, [10.0, 10.0, 60.0, 60.0])]),
            AREA,
        );
        assert!(found[0].problems.is_empty());
        assert_eq!(found[0].text.chars().count(), MAX_TEXT_CHARS);
    }
}
