use magpdf_ipc::messages::BarcodeSymbology;

use super::*;

/// 页面高 842 pt 时 PDF 用户空间换到显示坐标。
const DISPLAY: [f64; 6] = [1.0, 0.0, 0.0, -1.0, 0.0, 842.0];

fn subject(to_page: [f64; 6]) -> Subject {
    Subject {
        to_page,
        symbol: [10.0, 0.0, 110.0, 40.0],
        quiet: vec![[0.0, 0.0, 10.0, 40.0], [110.0, 0.0, 120.0, 40.0]],
        margin: 5.0,
        dpi: 288.0,
        component: None,
    }
}

fn close(a: [f64; 2], b: [f64; 2]) -> bool {
    (a[0] - b[0]).abs() < 1e-6 && (a[1] - b[1]).abs() < 1e-6
}

/// 画出来的图里符号的四角：左上、右上、右下、左下依次是一个放正的矩形。
fn assert_upright(plan: &Plan, width: f64, height: f64) {
    let [tl, tr, br, bl] = plan.symbol;
    assert!(close(tr, [tl[0] + width, tl[1]]), "{:?}", plan.symbol);
    assert!(
        close(br, [tl[0] + width, tl[1] + height]),
        "{:?}",
        plan.symbol
    );
    assert!(close(bl, [tl[0], tl[1] + height]), "{:?}", plan.symbol);
    // 左上角落在整数像素上
    assert!((tl[0] - tl[0].round()).abs() < 1e-6, "{tl:?}");
    assert!((tl[1] - tl[1].round()).abs() < 1e-6, "{tl:?}");
}

#[test]
fn the_plan_draws_the_object_upright_whatever_its_rotation() {
    for degrees in [0.0_f64, 30.0, 90.0, 180.0, 273.0] {
        let (sin, cos) = degrees.to_radians().sin_cos();
        let plan = plan(&subject([cos, sin, -sin, cos, 300.0, 400.0]), DISPLAY).unwrap();
        // 288 dpi：每 pt 4 个像素
        assert_eq!(plan.scale, 4.0, "{degrees}");
        assert_upright(&plan, 400.0, 160.0);
        // 静区紧挨着符号两侧
        assert!(close(plan.quiet[0][1], plan.symbol[0]), "{degrees}");
        assert!(close(plan.quiet[1][0], plan.symbol[1]), "{degrees}");
        // 四周至少多画 5 pt = 20 像素
        for quad in &plan.quiet {
            for [x, y] in quad {
                assert!(*x >= 19.9 && *y >= 19.9, "{degrees}: {x} {y}");
                assert!(*x <= f64::from(plan.size[0]) - 19.9, "{degrees}: {x}");
                assert!(*y <= f64::from(plan.size[1]) - 19.9, "{degrees}: {y}");
            }
        }
        // 位图上的点换回显示坐标
        let back = plan.to_display(plan.symbol[0]);
        let local = [
            cos * 10.0 - sin * 40.0 + 300.0,
            sin * 10.0 + cos * 40.0 + 400.0,
        ];
        assert!(
            close(back, [local[0], 842.0 - local[1]]),
            "{back:?} {local:?}"
        );
    }
}

#[test]
fn a_huge_object_is_drawn_no_larger_than_the_limit() {
    let mut big = subject([20.0, 0.0, 0.0, 20.0, 0.0, 0.0]);
    big.dpi = 600.0;
    let plan = plan(&big, DISPLAY).unwrap();
    assert!(
        plan.size[0] <= 4000 && plan.size[1] <= 4000,
        "{:?}",
        plan.size
    );
    assert!(plan.size[0] >= 3990, "{:?}", plan.size);
}

#[test]
fn a_flattened_object_has_no_plan() {
    assert!(plan(&subject([0.0, 0.0, 0.0, 1.0, 0.0, 0.0]), DISPLAY).is_none());
    let mut empty = subject([1.0, 0.0, 0.0, 1.0, 0.0, 0.0]);
    empty.symbol = [0.0; 4];
    empty.quiet.clear();
    empty.margin = 0.0;
    assert!(plan(&empty, DISPLAY).is_none());
}

/// 100×40 的符号（黑白相间的竖条）两侧各 20 像素静区，背景 `paper`。
struct Sheet {
    pixels: Vec<u8>,
    symbol: Quad,
    quiet: Vec<Quad>,
}

const WIDTH: usize = 160;
const HEIGHT: usize = 60;

fn rect_quad(left: f64, top: f64, right: f64, bottom: f64) -> Quad {
    [[left, top], [right, top], [right, bottom], [left, bottom]]
}

impl Sheet {
    fn new(paper: u8) -> Self {
        let mut sheet = Self {
            pixels: vec![paper; WIDTH * HEIGHT],
            symbol: rect_quad(30.0, 10.0, 130.0, 50.0),
            quiet: vec![
                rect_quad(10.0, 10.0, 30.0, 50.0),
                rect_quad(130.0, 10.0, 150.0, 50.0),
            ],
        };
        for x in (30..130).step_by(4) {
            sheet.fill(x, 10, x + 2, 50, 0);
        }
        sheet
    }

    fn fill(&mut self, left: usize, top: usize, right: usize, bottom: usize, value: u8) {
        for y in top..bottom {
            for x in left..right {
                self.pixels[y * WIDTH + x] = value;
            }
        }
    }

    fn clean(&self) -> bool {
        let image = Luma {
            data: &self.pixels,
            width: WIDTH,
            height: HEIGHT,
        };
        quiet_is_clean(image, &self.symbol, &self.quiet)
    }
}

#[test]
fn a_quiet_zone_is_dirty_only_when_something_darker_than_the_paper_is_in_it() {
    for paper in [255, 210, 180] {
        assert!(Sheet::new(paper).clean(), "底色 {paper}");
        // 静区里的字、线
        let mut text = Sheet::new(paper);
        text.fill(14, 20, 16, 30, 0);
        assert!(!text.clean(), "字，底色 {paper}");
        let mut line = Sheet::new(paper);
        line.fill(140, 0, 141, 60, 40);
        assert!(!line.clean(), "线，底色 {paper}");
        // 比纸暗一点的浅灰底
        let mut gray = Sheet::new(paper);
        gray.fill(135, 10, 150, 50, paper - 40);
        assert!(!gray.clean(), "浅灰底，底色 {paper}");
    }
    // 差得很少的不算（纸和白底差一点点）
    let mut faint = Sheet::new(255);
    faint.fill(10, 10, 30, 50, 240);
    assert!(faint.clean());
    // 静区紧挨着条的过渡色（1 个像素）不算
    let mut edge = Sheet::new(255);
    edge.fill(29, 10, 30, 50, 90);
    assert!(edge.clean());
    // 个别像素不算
    let mut speck = Sheet::new(255);
    speck.fill(20, 20, 21, 23, 0);
    assert!(speck.clean());
    // 静区全黑：纸再暗也按 150 算
    let mut black = Sheet::new(255);
    black.fill(10, 10, 30, 50, 100);
    assert!(!black.clean());
}

fn expected(symbology: BarcodeSymbology, text: &str) -> Expected {
    Expected {
        symbology,
        text: text.to_owned(),
        gs1: false,
        template: None,
    }
}

#[test]
fn what_is_read_is_compared_with_what_was_encoded() {
    use BarcodeSymbology::{Code39, Code128, Ean13, Itf, QrCode, UpcA};
    assert!(matches(&expected(Code128, "ABC123"), Code128, "ABC123"));
    assert!(!matches(&expected(Code128, "ABC123"), Code128, "ABC124"));
    assert!(!matches(&expected(Code128, "ABC123"), QrCode, "ABC123"));
    assert!(matches(&expected(Code39, "MAG0"), Code39, "MAG0"));
    // UPC-A 读成 EAN-13 前面带 0
    assert!(matches(
        &expected(UpcA, "012345678905"),
        Ean13,
        "0012345678905"
    ));
    assert!(matches(
        &expected(UpcA, "012345678905"),
        UpcA,
        "012345678905"
    ));
    assert!(!matches(
        &expected(UpcA, "012345678905"),
        Ean13,
        "4012345678905"
    ));
    assert!(matches(
        &expected(Ean13, "0012345678905"),
        UpcA,
        "012345678905"
    ));
    assert!(matches(
        &expected(Itf, "00012345600012"),
        Itf,
        "00012345600012"
    ));
}

#[test]
fn gs1_brackets_and_separators_do_not_count() {
    let wanted = Expected {
        gs1: true,
        ..expected(BarcodeSymbology::Code128, "(01)09501101530003(10)AB1(21)7")
    };
    for read in [
        "(01)09501101530003(10)AB1(21)7",
        "010950110153000310AB1<GS>217",
        "010950110153000310AB1\u{1d}217",
    ] {
        assert!(matches(&wanted, BarcodeSymbology::Code128, read), "{read}");
    }
    assert!(!matches(
        &wanted,
        BarcodeSymbology::Code128,
        "(01)09501101530003(10)AB2(21)7"
    ));
}

#[test]
fn a_serial_number_that_changed_is_not_a_mismatch() {
    let wanted = Expected {
        template: Some(Template {
            literals: vec!["BOX-".to_owned(), "-".to_owned(), String::new()],
            check_digit: false,
        }),
        ..expected(BarcodeSymbology::Code128, "BOX-1-1")
    };
    for read in ["BOX-1-1", "BOX-7-12", "BOX-00012-00012"] {
        assert!(matches(&wanted, BarcodeSymbology::Code128, read), "{read}");
    }
    for read in ["BOX-7-", "BOX--1", "BOX-7-12X", "CTN-7-12", "BOX-A-12"] {
        assert!(!matches(&wanted, BarcodeSymbology::Code128, read), "{read}");
    }
    // 固定部分里有数字：占位符和固定数字连着也能分清
    let digits = Expected {
        template: Some(Template {
            literals: vec!["40".to_owned(), "7".to_owned()],
            check_digit: true,
        }),
        ..expected(BarcodeSymbology::Ean13, "4017")
    };
    // 最后一位是补的校验位，不比
    for read in ["40177", "4012370"] {
        assert!(matches(&digits, BarcodeSymbology::Ean13, read), "{read}");
    }
    assert!(!matches(&digits, BarcodeSymbology::Ean13, "4012380"));
}
