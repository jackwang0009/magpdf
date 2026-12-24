//! 扫描页放倒（四个方向，带不带页面 `/Rotate`）、歪：认出来的 `turn`、`skew` 对；识别结果写成文字层、存盘重开，
//! 用 PDFium 的文字页查每个字的位置、方向和先后，和扫描图上的字对得上。用真模型和真 PDFium，本机没有模型时跳过。
#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::path::PathBuf;

use magpdf_engine::edit::Session;
use magpdf_engine::ocr_layer::{OcrLayer, OcrLayerLine};
use magpdf_scan::ocr::models::{Manifest, ModelSelection};
use magpdf_scan::{ImageView, OcrEngine, OcrResult};
use pdfium_sys::{
    Bitmap, Document, Library, LoadedFont, Matrix, PageObject, Rect, RenderFlags, SaveFlags,
};

/// 和识别时一样：200 dpi、白底（`pdfium_thread::ocr_bitmap`）。
const SCALE: f32 = 200.0 / 72.0;
const PAPER: u32 = 0xFFFF_FFFF;

/// 摆正的扫描件：页面大小（pt），上面几行字（内容和基线，PDF 用户空间），都从 `LEFT` 开始。
const SIZE: (f32, f32) = (420.0, 300.0);
const LEFT: f32 = 30.0;
const LINES: [(&str, f32); 6] = [
    ("THE CARRIER SHALL NOTIFY THE CONSIGNEE", 250.0),
    ("PORT OF LOADING SHANGHAI CHINA", 212.0),
    ("TOTAL PACKAGES ONE HUNDRED TWELVE", 174.0),
    ("GROSS WEIGHT 18650 KGS MEASUREMENT", 136.0),
    ("INVOICE NUMBER MP 20261223 PAGE ONE", 98.0),
    ("PLEASE KEEP THIS DOCUMENT FOR RECORDS", 60.0),
];

/// 一种摆法：扫描图上的字顺时针转了 `content`×90°、再歪 `skew` 度（顺时针为正），页面带 `/Rotate` `rotate`×90°。
struct Case {
    content: u32,
    rotate: i32,
    skew: f32,
}

impl Case {
    fn new(content: u32, rotate: i32, skew: f32) -> Self {
        Self {
            content,
            rotate,
            skew,
        }
    }

    /// 照显示出来的样子，整页还要顺时针转多少度。
    fn turn(&self) -> Option<u16> {
        let shown = (self.content + self.rotate as u32) % 4;
        Some(((4 - shown) % 4) as u16 * 90).filter(|&turn| turn != 0)
    }

    fn page_size(&self) -> (f32, f32) {
        let (w, h) = SIZE;
        if self.content % 2 == 1 {
            (h, w)
        } else {
            (w, h)
        }
    }

    /// 摆正的页上的点放到扫描页的用户空间。
    fn place(&self, x: f32, y: f32) -> (f32, f32) {
        let (w, h) = SIZE;
        let (x, y) = match self.content {
            0 => (x, y),
            1 => (y, w - x),
            2 => (w - x, h - y),
            _ => (h - y, x),
        };
        let (pw, ph) = self.page_size();
        let (dx, dy) = (x - pw / 2.0, y - ph / 2.0);
        let (sin, cos) = self.skew.to_radians().sin_cos();
        (
            pw / 2.0 + cos * dx + sin * dy,
            ph / 2.0 - sin * dx + cos * dy,
        )
    }

    /// 扫描图（单位方块）在扫描页上的矩阵。
    fn image_matrix(&self) -> Matrix {
        let (w, h) = SIZE;
        let origin = self.place(0.0, 0.0);
        let right = self.place(w, 0.0);
        let up = self.place(0.0, h);
        Matrix {
            a: right.0 - origin.0,
            b: right.1 - origin.1,
            c: up.0 - origin.0,
            d: up.1 - origin.1,
            e: origin.0,
            f: origin.1,
        }
    }
}

/// 本机的模型（`models/fetch-models.ps1` 下载的）；不全就是 `None`，测试跳过。
fn engine() -> Option<OcrEngine> {
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../models");
    let manifest = Manifest::load_dir(&dir).ok()?;
    let selection = ModelSelection::default();
    if !manifest.missing_files(&selection).ok()?.is_empty() {
        return None;
    }
    let mut config = manifest.engine_config(&selection).ok()?;
    config.intra_threads = 4;
    Some(OcrEngine::new(config).expect("加载模型"))
}

/// 摆正的那一页画成的位图，和每一行字的包围盒。
fn upright(lib: &Library) -> (Bitmap, Vec<Rect>) {
    let (w, h) = SIZE;
    let document = Document::create(lib).unwrap();
    let page = document.add_blank_page(0, w, h).unwrap();
    let font = LoadedFont::load_standard(&document, "Helvetica").unwrap();
    let mut bounds = Vec::new();
    for (text, baseline) in LINES {
        let at = Matrix::translation(LEFT, baseline);
        let object = PageObject::new_text(&page, &font, 14.0, at).unwrap();
        object.set_text(text).unwrap();
        bounds.push(object.bounds().unwrap());
        page.insert_object_at(object, page.object_count()).unwrap();
    }
    page.generate_content().unwrap();
    let pixels = |side: f32| (side * SCALE).round() as u32;
    let bitmap = page
        .render_to_size(pixels(w), pixels(h), RenderFlags::NONE, PAPER)
        .unwrap();
    (bitmap, bounds)
}

/// 按 `case` 做一份扫描件：一张整页的图。
fn scan(lib: &Library, image: &Bitmap, case: &Case) -> Vec<u8> {
    let document = Document::create(lib).unwrap();
    let (w, h) = case.page_size();
    let page = document.add_blank_page(0, w, h).unwrap();
    let row = image.width() as usize * 4;
    let mut pixels: Vec<u8> = (0..image.height())
        .flat_map(|y| image.row(y)[..row].to_vec())
        .collect();
    let mut object = page
        .image_from_bgra(image.width(), image.height(), &mut pixels)
        .unwrap();
    object.as_object().set_matrix(case.image_matrix()).unwrap();
    page.attach(&mut object, 0).unwrap();
    page.set_rotation(case.rotate);
    page.generate_content().unwrap();
    document.save_to_vec(SaveFlags::NO_INCREMENTAL).unwrap()
}

/// 画出第一页认一遍，返回结果和页面显示尺寸。
fn recognize(session: &mut Session<'_>, engine: &mut OcrEngine) -> (OcrResult, (f32, f32)) {
    let page = session.page(0).unwrap();
    let size = (page.width(), page.height());
    let pixels = page
        .render_to_size(
            (size.0 * SCALE).round() as u32,
            (size.1 * SCALE).round() as u32,
            RenderFlags::NONE,
            PAPER,
        )
        .unwrap();
    let view = ImageView::bgra(
        pixels.width(),
        pixels.height(),
        pixels.stride(),
        pixels.bgra(),
    )
    .unwrap();
    (engine.recognize(&view).unwrap(), size)
}

/// 两串字最长公共子序列占 `expected` 的比例（不算空白、不分大小写）。
fn similarity(found: &str, expected: &str) -> f32 {
    let letters = |s: &str| -> Vec<char> {
        s.chars()
            .filter(|c| !c.is_whitespace())
            .map(|c| c.to_ascii_uppercase())
            .collect()
    };
    let (a, b) = (letters(found), letters(expected));
    let mut row = vec![0usize; b.len() + 1];
    for &x in &a {
        let mut diagonal = 0;
        for (j, &y) in b.iter().enumerate() {
            let above = row[j + 1];
            row[j + 1] = if x == y {
                diagonal + 1
            } else {
                above.max(row[j])
            };
            diagonal = above;
        }
    }
    row[b.len()] as f32 / b.len() as f32
}

/// 存下来的文件里每个字的中心、方向，换回摆正的页上查：落在哪一行的框里，方向朝右，读的先后从左到右。
fn check_text_layer(lib: &Library, saved: &[u8], case: &Case, bounds: &[Rect]) -> Vec<String> {
    let document = Document::load_bytes(lib, saved.to_vec(), None).unwrap();
    let page = document.page(0).unwrap();
    let text = page.text().unwrap();
    let back = case.image_matrix().inverse().unwrap();
    let (w, h) = SIZE;
    let upright = |x: f32, y: f32| {
        let (u, v) = back.apply(x, y);
        (u * w, v * h)
    };
    let mut found = vec![(String::new(), f32::MIN); bounds.len()];
    let mut problems = Vec::new();
    for index in 0..text.char_count() {
        let c = char::from_u32(text.unicode(index).unwrap()).unwrap_or('?');
        if text.is_generated(index) || c.is_whitespace() {
            continue;
        }
        let b = text.char_box(index).unwrap();
        let (x, y) = upright((b.left + b.right) / 2.0, (b.bottom + b.top) / 2.0);
        let Some(line) = bounds.iter().position(|r| {
            (r.left - 6.0..r.right + 6.0).contains(&x) && (r.bottom - 5.0..r.top + 5.0).contains(&y)
        }) else {
            problems.push(format!("字 {c:?} 落在 ({x:.0}, {y:.0})，不在任何一行里"));
            continue;
        };
        let m = text.char_matrix(index).unwrap();
        let (x0, y0) = upright(0.0, 0.0);
        let (x1, y1) = upright(m.a, m.b);
        let angle = (y1 - y0).atan2(x1 - x0).to_degrees();
        if angle.abs() > 10.0 {
            problems.push(format!("字 {c:?} 写的方向差 {angle:.0}°"));
        }
        if x < found[line].1 - 1.0 {
            problems.push(format!("第 {} 行：字 {c:?} 排在前一个字的左边", line + 1));
        }
        found[line].0.push(c);
        found[line].1 = x;
    }
    for (line, ((read, _), (expected, _))) in found.iter().zip(LINES).enumerate() {
        let same = similarity(read, expected);
        if same < 0.9 {
            problems.push(format!(
                "第 {} 行只对上 {:.0}%：{read:?}",
                line + 1,
                same * 100.0
            ));
        }
    }
    problems.truncate(8);
    problems
}

/// 两件事放在一个测试里：PDFium 一个进程只能初始化一次，模型也只用加载一次。
#[test]
fn turned_and_skewed_scans_are_recognized_and_get_a_matching_text_layer() {
    let Some(mut engine) = engine() else {
        eprintln!("跳过：本机没有 OCR 模型（先运行 models/fetch-models.ps1）");
        return;
    };
    let lib = Library::init().unwrap();
    let (image, bounds) = upright(&lib);
    let mut failures = text_layers_match(&lib, &mut engine, &image, &bounds);
    failures.extend(deskewing_leaves_scans_straight(&lib, &mut engine, &image));
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

/// 四个方向、页面 `/Rotate`、歪的：认出来的方向、倾斜对，写出来的文字层和图上的字对得上。返回不对的地方。
fn text_layers_match(
    lib: &Library,
    engine: &mut OcrEngine,
    image: &Bitmap,
    bounds: &[Rect],
) -> Vec<String> {
    let cases = [
        // 四个方向
        Case::new(0, 0, 0.0),
        Case::new(1, 0, 0.0),
        Case::new(2, 0, 0.0),
        Case::new(3, 0, 0.0),
        // 页面带 /Rotate 的四种
        Case::new(0, 1, 0.0),
        Case::new(0, 2, 0.0),
        Case::new(1, 3, 0.0),
        Case::new(2, 1, 0.0),
        // 歪的
        Case::new(0, 0, 2.0),
        Case::new(2, 0, -3.0),
    ];
    let mut failures = Vec::new();
    for case in &cases {
        let name = format!(
            "字转 {}°、/Rotate {}、歪 {}°",
            case.content * 90,
            case.rotate * 90,
            case.skew
        );
        let bytes = scan(lib, image, case);
        let document = Document::load_bytes(lib, bytes, None).unwrap();
        let mut session = Session::from_document(lib, document);
        let (result, (width, height)) = recognize(&mut session, engine);
        if result.turn != case.turn() {
            failures.push(format!(
                "{name}：turn {:?}，应为 {:?}",
                result.turn,
                case.turn()
            ));
        }
        let skew_ok = match result.skew {
            Some(skew) => case.skew != 0.0 && (skew - case.skew).abs() < 0.4,
            None => case.skew == 0.0,
        };
        if !skew_ok {
            failures.push(format!(
                "{name}：skew {:?}，应为 {}",
                result.skew, case.skew
            ));
        }
        // 认出来的行照扶正以后从上到下排（复制整页文字、写文字层都按这个先后）
        let order: Vec<usize> = result
            .lines
            .iter()
            .map(|line| {
                (0..LINES.len())
                    .max_by(|&a, &b| {
                        similarity(&line.text, LINES[a].0)
                            .total_cmp(&similarity(&line.text, LINES[b].0))
                    })
                    .unwrap()
            })
            .collect();
        if !order.is_sorted() {
            failures.push(format!("{name}：行的先后是 {order:?}，应当从上到下"));
        }
        let sx = width / result.width as f32;
        let sy = height / result.height as f32;
        let lines = result
            .lines
            .into_iter()
            .map(|line| OcrLayerLine {
                text: line.text,
                quad: line.quad.map(|p| (p.x * sx, p.y * sy)),
            })
            .collect();
        let layer = OcrLayer {
            engine: "test".to_owned(),
            lang: "ch".to_owned(),
            lines,
        };
        session.set_ocr_layer(0, &layer).unwrap();
        let saved = session.save_full().unwrap();
        for problem in check_text_layer(lib, &saved.bytes, case, bounds) {
            failures.push(format!("{name}：{problem}"));
        }
    }
    failures
}

/// 认出歪了多少就照相反数纠偏，再认一遍应当不歪了：正负号、页面带 `/Rotate` 时的方向都对得上才会这样（反了会歪成
/// 两倍）。整页放倒没放倒不受影响。返回不对的地方。
fn deskewing_leaves_scans_straight(
    lib: &Library,
    engine: &mut OcrEngine,
    image: &Bitmap,
) -> Vec<String> {
    // `/Rotate` 四种各一例（显示出来是正的），再加一例放反的
    let cases = [
        Case::new(0, 0, 2.0),
        Case::new(3, 1, -2.0),
        Case::new(2, 2, 3.0),
        Case::new(1, 3, -3.0),
        Case::new(1, 1, 2.0),
    ];
    let mut failures = Vec::new();
    for case in &cases {
        let name = format!(
            "字转 {}°、/Rotate {}、歪 {}°",
            case.content * 90,
            case.rotate * 90,
            case.skew
        );
        let bytes = scan(lib, image, case);
        let document = Document::load_bytes(lib, bytes, None).unwrap();
        let mut session = Session::from_document(lib, document);
        let (before, _) = recognize(&mut session, engine);
        let Some(skew) = before.skew else {
            failures.push(format!("{name}：没认出歪"));
            continue;
        };
        session.deskew_pages(&[(0, -skew)]).unwrap();
        let (after, _) = recognize(&mut session, engine);
        if after.skew.is_some() || after.turn != case.turn() {
            failures.push(format!(
                "{name}：照 {skew}° 纠偏以后 skew {:?}、turn {:?}",
                after.skew, after.turn
            ));
        }
    }
    failures
}
