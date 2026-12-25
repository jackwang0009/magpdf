//! 导出为图片的任务进程（`--job`，`exportImages`）：和主进程一样起进程、把任务写进标准输入，读回进度和结果，
//! 再看写出来的图。
// 测试代码允许 unwrap/expect（《工程规范》4）；集成测试不在 #[cfg(test)] 下，需显式放开。
#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::fmt::Write as _;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;

use magpdf_engine::overlay;
use pdfium_sys::{Document, Library, PageSurface, PixelRect, RenderFlags, render_rect_in_strips};
use serde_json::{Value, json};

/// 这个测试进程自己也用 PDFium（做套打底图、一次画完好比对），同一时刻只能有一个 Library。
static PDFIUM: Mutex<()> = Mutex::new(());

fn temp_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("magpdf-export-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn stream(dict: &str, data: &str) -> String {
    format!(
        "<< {dict} /Length {} >>\nstream\n{data}\nendstream",
        data.len()
    )
}

/// 给一页用的字体 `F` 和 8 × 8 灰度棋盘图 `Im`、半透明 `Half`。
const RESOURCES: &str = "<< /Font << /F << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> >> \
     /ExtGState << /Half << /ca 0.5 >> >> /XObject << /Im 3 0 R >> >>";

/// 按页写一份 PDF：每页给 `(页面字典里除内容以外的项, 内容流)`。
fn write_pdf(path: &Path, pages: &[(&str, &str)]) {
    let count = pages.len();
    let pixels: String = (0..64)
        .map(|i| if (i / 8 + i) % 2 == 0 { "20 " } else { "d0 " })
        .collect();
    let mut objects = vec![
        "<< /Type /Catalog /Pages 2 0 R >>".to_owned(),
        format!(
            "<< /Type /Pages /Kids [{}] /Count {count} >>",
            (0..count)
                .map(|i| format!("{} 0 R", 4 + 2 * i))
                .collect::<Vec<_>>()
                .join(" ")
        ),
        stream(
            "/Type /XObject /Subtype /Image /Width 8 /Height 8 /ColorSpace /DeviceGray \
             /BitsPerComponent 8 /Filter /ASCIIHexDecode",
            &pixels,
        ),
    ];
    for (i, (entries, content)) in pages.iter().enumerate() {
        objects.push(format!(
            "<< /Type /Page /Parent 2 0 R {entries} /Contents {} 0 R /Resources {RESOURCES} >>",
            5 + 2 * i
        ));
        objects.push(stream("", content));
    }
    let mut out = b"%PDF-1.7\n".to_vec();
    let mut offsets = Vec::new();
    for (index, body) in objects.iter().enumerate() {
        offsets.push(out.len());
        out.extend_from_slice(format!("{} 0 obj\n{body}\nendobj\n", index + 1).as_bytes());
    }
    let xref = out.len();
    let size = objects.len() + 1;
    out.extend_from_slice(format!("xref\n0 {size}\n0000000000 65535 f \n").as_bytes());
    for offset in offsets {
        out.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes());
    }
    out.extend_from_slice(
        format!("trailer\n<< /Size {size} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n").as_bytes(),
    );
    std::fs::write(path, out).unwrap();
}

fn spec(source: &Path, files: &[PathBuf], format: &str, dpi: u32) -> Value {
    json!({
        "kind": "exportImages", "source": source, "files": files,
        "format": format, "dpi": dpi, "quality": 90, "backdrop": true,
    })
}

/// 起一个任务进程做 `spec`，返回它写的每一行和退出码是不是 0。
fn run_job(spec: &Value) -> (Vec<Value>, bool) {
    let mut job = Command::new(env!("CARGO_BIN_EXE_magpdf-engine"))
        .arg("--job")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    writeln!(job.stdin.take().unwrap(), "{spec}").unwrap();
    let lines = BufReader::new(job.stdout.take().unwrap())
        .lines()
        .map(|line| serde_json::from_str(&line.unwrap()).unwrap())
        .collect();
    (lines, job.wait().unwrap().success())
}

/// 任务做成了：每张一行进度，最后 `done`。
fn done(spec: &Value) {
    let count = spec["files"].as_array().unwrap().len();
    let (lines, success) = run_job(spec);
    let mut expected: Vec<Value> = (1..=count)
        .map(|done| json!({ "progress": { "done": done, "total": count } }))
        .collect();
    expected.push(json!({ "done": { "pages": count } }));
    assert_eq!((lines, success), (expected, true));
}

/// 任务没做成，返回报错。
fn failed(spec: &Value) -> String {
    let (lines, success) = run_job(spec);
    assert!(!success, "{lines:?}");
    lines.last().unwrap()["failed"]["message"]
        .as_str()
        .unwrap_or_else(|| panic!("{lines:?}"))
        .to_owned()
}

/// 目录里的文件名，排好序。
fn names(dir: &Path) -> Vec<String> {
    let mut names: Vec<_> = std::fs::read_dir(dir)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().into_string().unwrap())
        .collect();
    names.sort();
    names
}

/// 读出来的 PNG：颜色类型、每米点数和展开成 RGBA 的像素。
struct Png {
    width: u32,
    height: u32,
    color: png::ColorType,
    per_meter: (u32, u32),
    rgba: Vec<u8>,
}

impl Png {
    fn read(path: &Path) -> Self {
        let decoder = png::Decoder::new(std::fs::File::open(path).unwrap());
        let mut reader = decoder.read_info().unwrap();
        let mut data = vec![0; reader.output_buffer_size()];
        let frame = reader.next_frame(&mut data).unwrap();
        data.truncate(frame.buffer_size());
        assert_eq!(frame.bit_depth, png::BitDepth::Eight);
        let rgba = match frame.color_type {
            png::ColorType::Grayscale => data.iter().flat_map(|&g| [g, g, g, 255]).collect(),
            png::ColorType::GrayscaleAlpha => data
                .chunks(2)
                .flat_map(|p| [p[0], p[0], p[0], p[1]])
                .collect(),
            png::ColorType::Rgb => data
                .chunks(3)
                .flat_map(|p| [p[0], p[1], p[2], 255])
                .collect(),
            png::ColorType::Rgba => data,
            png::ColorType::Indexed => panic!("没有存成调色板"),
        };
        let dims = reader.info().pixel_dims.unwrap();
        assert_eq!(dims.unit, png::Unit::Meter);
        Self {
            width: frame.width,
            height: frame.height,
            color: frame.color_type,
            per_meter: (dims.xppu, dims.yppu),
            rgba,
        }
    }

    fn pixel(&self, x: u32, y: u32) -> [u8; 4] {
        let at = (y * self.width + x) as usize * 4;
        self.rgba[at..at + 4].try_into().unwrap()
    }
}

/// A4 页上的字、线和两张斜图。斜图放在 300 dpi、600 dpi 分条的交界处附近，字铺满整页。
fn a4_content() -> String {
    let mut content = String::new();
    let mut y = 20.0;
    while y < 830.0 {
        writeln!(
            content,
            "BT /F 9 Tf 0 g 30 {y} Td (Hgjpqy 0123456789 MagPDF export strips ABCxyz) Tj ET"
        )
        .unwrap();
        y += 13.7;
    }
    content.push_str(
        "0.4 w 0 G 3 5 m 590 837 l S 590 7 m 9 835 l S\n\
         q 40 14 -14 40 400 640 cm /Im Do Q\n\
         q 40 -18 18 40 300 80 cm /Im Do Q\n\
         q 120 0 0 200 450 300 cm /Im Do Q\n",
    );
    content
}

#[test]
fn a4_comes_out_at_the_pixel_size_of_each_resolution_and_strips_match_one_pass() {
    let dir = temp_dir("a4");
    let source = dir.join("source.pdf");
    write_pdf(&source, &[("/MediaBox [0 0 595.28 841.89]", &a4_content())]);
    for (dpi, width, height) in [
        (72, 595, 842),
        (150, 1240, 1754),
        (300, 2480, 3508),
        (600, 4961, 7016),
    ] {
        let file = dir.join(format!("{dpi}.png"));
        done(&spec(&source, std::slice::from_ref(&file), "png", dpi));
        let image = Png::read(&file);
        assert_eq!((image.width, image.height), (width, height), "{dpi} dpi");
        // 只有黑白灰：存灰度
        assert_eq!(image.color, png::ColorType::Grayscale, "{dpi} dpi");
        let per_meter = (f64::from(dpi) / 0.0254).round() as u32;
        assert_eq!(image.per_meter, (per_meter, per_meter));
        // 300 dpi 以上超过一条的大小：和在这里一次画完的逐像素一样
        if u64::from(width) * u64::from(height) > 8_000_000 {
            let _guard = PDFIUM.lock().unwrap_or_else(|e| e.into_inner());
            let lib = Library::init().unwrap();
            let doc = Document::load_bytes(&lib, std::fs::read(&source).unwrap(), None).unwrap();
            let page = doc.page(0).unwrap();
            let surface = PageSurface::of_size(page.width(), page.height(), dpi as f32 / 72.0);
            let rect = PixelRect {
                x: 0,
                y: 0,
                width,
                height,
            };
            let one = render_rect_in_strips(
                &page,
                surface,
                rect,
                RenderFlags::ANNOT,
                0xFFFF_FFFF,
                u32::MAX,
            )
            .unwrap();
            let different = (0..height)
                .flat_map(|y| (0..width).map(move |x| (x, y)))
                .filter(|&(x, y)| one.pixel(x, y)[2] != image.pixel(x, y)[0])
                .count();
            assert_eq!(different, 0, "{dpi} dpi：分条画的和一次画完的不一样");
        }
    }
    std::fs::remove_dir_all(&dir).unwrap();
}

/// JPEG 文件里某个段（`0xFF marker`）的内容。
fn jpeg_segment(bytes: &[u8], marker: u8) -> &[u8] {
    let mut at = 2;
    loop {
        assert_eq!(bytes[at], 0xFF);
        let length = usize::from(u16::from_be_bytes([bytes[at + 2], bytes[at + 3]]));
        if bytes[at + 1] == marker {
            return &bytes[at + 4..at + 2 + length];
        }
        assert_ne!(bytes[at + 1], 0xDA, "没有这一段");
        at += 2 + length;
    }
}

#[test]
fn color_pages_stay_color_and_jpeg_keeps_full_chroma_and_the_resolution() {
    let dir = temp_dir("color");
    let source = dir.join("source.pdf");
    write_pdf(
        &source,
        &[(
            "/MediaBox [0 0 200 100]",
            "1 0 0 rg 20 20 60 60 re f BT /F 12 Tf 0 g 100 50 Td (red) Tj ET",
        )],
    );
    let png_file = dir.join("红.png");
    done(&spec(&source, std::slice::from_ref(&png_file), "png", 144));
    let image = Png::read(&png_file);
    assert_eq!((image.width, image.height), (400, 200));
    assert_eq!(image.color, png::ColorType::Rgb);
    assert_eq!(image.pixel(100, 100), [255, 0, 0, 255]);
    assert_eq!(image.pixel(5, 5), [255, 255, 255, 255]);

    let jpeg_file = dir.join("红.jpg");
    done(&spec(
        &source,
        std::slice::from_ref(&jpeg_file),
        "jpeg",
        300,
    ));
    let bytes = std::fs::read(&jpeg_file).unwrap();
    // APP0 JFIF：单位 1 是每英寸
    let jfif = jpeg_segment(&bytes, 0xE0);
    assert_eq!(&jfif[..5], b"JFIF\0");
    assert_eq!(jfif[7], 1);
    assert_eq!(u16::from_be_bytes([jfif[8], jfif[9]]), 300);
    assert_eq!(u16::from_be_bytes([jfif[10], jfif[11]]), 300);
    // SOF0：三个分量的采样系数都是 1×1（4:4:4）
    let frame = jpeg_segment(&bytes, 0xC0);
    assert_eq!(frame[5], 3);
    assert_eq!([frame[7], frame[10], frame[13]], [0x11, 0x11, 0x11]);
    let decoded = image::load_from_memory(&bytes).unwrap().to_rgb8();
    assert_eq!(decoded.dimensions(), (833, 417));
    let [r, g, b] = decoded.get_pixel(200, 200).0;
    assert!(r > 240 && g < 20 && b < 20, "{r} {g} {b}");
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn a_rotated_and_cropped_page_exports_what_is_shown() {
    let dir = temp_dir("rotated");
    let source = dir.join("source.pdf");
    // 可见区域 200 × 300，转 90° 后显示成 300 × 200。红块在可见区域左下角（转过来在左上角），绿块在右上角
    //（转过来在右下角）；可见区域外的蓝块看不见。
    write_pdf(
        &source,
        &[(
            "/MediaBox [0 0 300 400] /CropBox [50 50 250 350] /Rotate 90",
            "1 0 0 rg 50 50 20 20 re f 0 1 0 rg 230 330 20 20 re f 0 0 1 rg 0 0 40 40 re f",
        )],
    );
    let file = dir.join("转.png");
    done(&spec(&source, std::slice::from_ref(&file), "png", 72));
    let image = Png::read(&file);
    assert_eq!((image.width, image.height), (300, 200));
    assert_eq!(image.pixel(10, 10), [255, 0, 0, 255]);
    assert_eq!(image.pixel(290, 190), [0, 255, 0, 255]);
    assert_eq!(image.pixel(290, 10), [255, 255, 255, 255]);
    assert_eq!(image.pixel(10, 190), [255, 255, 255, 255]);
    let blue = |p: &[u8]| p == [0, 0, 255, 255];
    assert!(!image.rgba.chunks(4).any(blue));
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn hidden_objects_are_left_out() {
    let dir = temp_dir("hidden");
    let source = dir.join("source.pdf");
    let two = "1 0 0 rg 10 10 40 40 re f 0 0 1 rg 60 10 30 40 re f";
    write_pdf(&source, &[("/MediaBox [0 0 100 60]", two)]);
    let file = dir.join("一个.png");
    let mut job = spec(&source, std::slice::from_ref(&file), "png", 72);
    job["hidden"] = json!([[1]]);
    done(&job);
    let image = Png::read(&file);
    assert_eq!(image.pixel(30, 30), [255, 0, 0, 255]);
    assert_eq!(image.pixel(75, 30), [255, 255, 255, 255]);

    // 序号对不上：整个任务不做
    let other = dir.join("错.png");
    let mut job = spec(&source, std::slice::from_ref(&other), "png", 72);
    job["hidden"] = json!([[5]]);
    assert!(failed(&job).contains("只有 2 个对象"));
    assert!(!other.exists());
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn the_overlay_backdrop_is_drawn_only_when_asked() {
    let dir = temp_dir("backdrop");
    let base = dir.join("base.pdf");
    write_pdf(
        &base,
        &[("/MediaBox [0 0 200 100]", "0 0 1 rg 0 0 200 100 re f")],
    );
    let source = dir.join("套打.pdf");
    {
        let _guard = PDFIUM.lock().unwrap_or_else(|e| e.into_inner());
        let lib = Library::init().unwrap();
        let opened = overlay::Base::open(&lib, std::fs::read(&base).unwrap()).unwrap();
        let cut = overlay::BaseCut {
            page: 0,
            crop: [0.0, 0.0, 200.0, 100.0],
            scale: 1.0,
        };
        std::fs::write(&source, overlay::create(&lib, &opened, &cut).unwrap()).unwrap();
    }
    for (backdrop, expected) in [(true, [0, 0, 255, 255]), (false, [255, 255, 255, 255])] {
        let file = dir.join(format!("{backdrop}.png"));
        let mut job = spec(&source, std::slice::from_ref(&file), "png", 72);
        job["backdrop"] = json!(backdrop);
        done(&job);
        assert_eq!(Png::read(&file).pixel(100, 50), expected, "{backdrop}");
    }
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn only_the_selected_objects_come_out_on_a_transparent_background() {
    let dir = temp_dir("only");
    let source = dir.join("source.pdf");
    // 0：不选的灰底；1：半透明红块 x 50–110、y 50–90；2：黑块 x 150–170、y 120–140；3：页面外的块
    let content = "0.5 g 0 0 300 200 re f q /Half gs 1 0 0 rg 50 50 60 40 re f Q \
                   0 g 150 120 20 20 re f 0 g -100 -100 20 20 re f";
    write_pdf(
        &source,
        &[
            ("/MediaBox [0 0 300 200]", content),
            ("/MediaBox [0 0 300 200] /Rotate 90", content),
        ],
    );
    let first = dir.join("page1.pdf");
    let second = dir.join("page2.pdf");
    write_pdf(&first, &[("/MediaBox [0 0 300 200]", content)]);
    write_pdf(&second, &[("/MediaBox [0 0 300 200] /Rotate 90", content)]);

    let file = dir.join("选中.png");
    let mut job = spec(&first, std::slice::from_ref(&file), "png", 144);
    job["only"] = json!([1, 2]);
    done(&job);
    let image = Png::read(&file);
    // 合起来 x 50–170、y 50–140：144 dpi 是 100–340 × 120–300 像素，四边各多留 1 像素
    assert_eq!((image.width, image.height), (242, 182));
    assert_eq!(image.color, png::ColorType::Rgba);
    assert_eq!(image.pixel(0, 0)[3], 0);
    // 黑块：图里的右上角
    assert_eq!(image.pixel(220, 20), [0, 0, 0, 255]);
    // 半透明红块：图里的左下角。颜色还是红的，没有因为透明而发黑
    let [r, g, b, a] = image.pixel(50, 150);
    assert!(
        r >= 254 && g == 0 && b == 0 && (126..=129).contains(&a),
        "{r} {g} {b} {a}"
    );
    // 两块之间没有东西（不选的灰底不画）
    assert_eq!(image.pixel(20, 20)[3], 0);
    assert_eq!(image.pixel(150, 100)[3], 0);
    // 半透明的像素里红色不掺别的颜色
    assert!(
        image
            .rgba
            .chunks(4)
            .filter(|p| p[3] > 0 && p[3] < 255)
            .all(|p| p[0] >= 254 && p[1] == 0 && p[2] == 0)
    );

    // 页面转了 90°：宽高跟着换
    let file = dir.join("转.png");
    let mut job = spec(&second, std::slice::from_ref(&file), "png", 144);
    job["only"] = json!([1, 2]);
    done(&job);
    let image = Png::read(&file);
    assert_eq!((image.width, image.height), (182, 242));

    // JPEG 垫白底
    let file = dir.join("选中.jpg");
    let mut job = spec(&first, std::slice::from_ref(&file), "jpeg", 144);
    job["only"] = json!([1]);
    done(&job);
    let decoded = image::open(&file).unwrap().to_rgb8();
    assert_eq!(decoded.dimensions(), (122, 82));
    assert!(decoded.get_pixel(0, 0).0.iter().all(|&c| c > 235));

    // 页面外的对象：说清楚，什么也不写
    let file = dir.join("外.png");
    let mut job = spec(&first, std::slice::from_ref(&file), "png", 144);
    job["only"] = json!([3]);
    assert!(failed(&job).contains("页面外面"));
    assert!(!file.exists());

    // 只能有一页
    let files = [dir.join("甲-1.png"), dir.join("甲-2.png")];
    let mut job = spec(&source, &files, "png", 144);
    job["only"] = json!([1]);
    assert_eq!(failed(&job), "只导出选中的对象时只能有一页");
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn a_batch_with_a_page_over_the_limit_writes_nothing() {
    let dir = temp_dir("limit");
    let source = dir.join("source.pdf");
    write_pdf(
        &source,
        &[
            ("/MediaBox [0 0 100 100]", "0 g 0 0 50 50 re f"),
            ("/MediaBox [0 0 14400 14400]", "0 g 0 0 50 50 re f"),
        ],
    );
    let files = [dir.join("大页-2.png"), dir.join("大页-3.png")];
    assert_eq!(
        failed(&spec(&source, &files, "png", 150)),
        "第 3 页导出来有 90000 万像素，太大了，请把分辨率降到 41 dpi 以下"
    );
    assert_eq!(names(&dir), ["source.pdf"]);

    // JPEG 每边还有 65535 像素的限制
    let long = dir.join("long.pdf");
    write_pdf(&long, &[("/MediaBox [0 0 14400 10]", "0 g 0 0 50 5 re f")]);
    let file = dir.join("长.jpg");
    assert_eq!(
        failed(&spec(&long, std::slice::from_ref(&file), "jpeg", 400)),
        "这一页导出来宽 80000 像素，JPEG 最多 65535 像素，请把分辨率降到 327 dpi 以下，或改用 PNG"
    );
    assert!(!file.exists());
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn a_batch_stops_at_a_file_that_is_already_there_and_keeps_what_it_wrote() {
    let dir = temp_dir("exists");
    let source = dir.join("source.pdf");
    let square = "0 g 10 10 20 20 re f";
    write_pdf(
        &source,
        &[
            ("/MediaBox [0 0 50 50]", square),
            ("/MediaBox [0 0 50 50]", square),
        ],
    );
    let files = [dir.join("甲-1.png"), dir.join("甲-2.png")];
    std::fs::write(&files[1], b"old").unwrap();
    let message = failed(&spec(&source, &files, "png", 72));
    assert_eq!(
        message,
        "写不了 甲-2.png：已经有同名的文件了，没有覆盖它（前面 1 张已经导出）"
    );
    assert_eq!(names(&dir), ["source.pdf", "甲-1.png", "甲-2.png"]);
    assert_eq!(std::fs::read(&files[1]).unwrap(), b"old");

    // 只出一张时，用户在“另存为”里同意过覆盖：换掉原来的
    let one = dir.join("one.pdf");
    write_pdf(&one, &[("/MediaBox [0 0 50 50]", square)]);
    done(&spec(&one, std::slice::from_ref(&files[1]), "png", 72));
    assert_eq!(Png::read(&files[1]).width, 50);
    assert_eq!(
        names(&dir),
        ["one.pdf", "source.pdf", "甲-1.png", "甲-2.png"]
    );
    std::fs::remove_dir_all(&dir).unwrap();
}

/// 表单域和画布一样画进导出的图（`Hidden` 的不画、不看“打印”标志），要不要底图都一样；只导出选中的对象时不画。
#[test]
fn form_fields_are_drawn_like_on_the_canvas() {
    let dir = temp_dir("forms");
    let source = dir.join("source.pdf");
    // 页面内容是左边的红块；域：中间没有“打印”标志的（照样画），右边隐藏的
    let widget = |rect: &str, flags: u32| {
        format!(
            "<< /Type /Annot /Subtype /Widget /FT /Btn /Rect [{rect}] /F {flags} /AS /Yes \
             /AP << /N << /Yes 7 0 R >> >> >>"
        )
    };
    let objects = [
        "<< /Type /Catalog /Pages 2 0 R >>".to_owned(),
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned(),
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 60] /Resources << >> /Contents 4 0 R \
         /Annots [5 0 R 6 0 R] >>"
            .to_owned(),
        stream("", "1 0 0 rg 10 10 20 40 re f"),
        widget("40 10 60 50", 0),
        widget("70 10 90 50", 2),
        stream(
            "/Type /XObject /Subtype /Form /BBox [0 0 20 40]",
            "0 g 0 0 20 40 re f",
        ),
    ];
    let mut out = b"%PDF-1.7\n".to_vec();
    let mut offsets = Vec::new();
    for (index, body) in objects.iter().enumerate() {
        offsets.push(out.len());
        out.extend_from_slice(format!("{} 0 obj\n{body}\nendobj\n", index + 1).as_bytes());
    }
    let xref = out.len();
    let size = objects.len() + 1;
    out.extend_from_slice(format!("xref\n0 {size}\n0000000000 65535 f \n").as_bytes());
    for offset in offsets {
        out.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes());
    }
    out.extend_from_slice(
        format!("trailer\n<< /Size {size} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n").as_bytes(),
    );
    std::fs::write(&source, out).unwrap();

    for backdrop in [true, false] {
        let file = dir.join(format!("{backdrop}.png"));
        let mut job = spec(&source, std::slice::from_ref(&file), "png", 72);
        job["backdrop"] = json!(backdrop);
        done(&job);
        let image = Png::read(&file);
        assert_eq!(image.pixel(20, 30), [255, 0, 0, 255], "{backdrop}");
        assert_eq!(image.pixel(50, 30), [0, 0, 0, 255], "{backdrop}");
        assert_eq!(image.pixel(80, 30), [255, 255, 255, 255], "{backdrop}");
    }
    let file = dir.join("只导出红块.png");
    let mut job = spec(&source, std::slice::from_ref(&file), "png", 72);
    job["only"] = json!([0]);
    done(&job);
    let image = Png::read(&file);
    assert!(image.width < 30, "按选中对象的范围裁：{}", image.width);
    assert!(
        image
            .rgba
            .as_chunks::<4>()
            .0
            .iter()
            .all(|p| *p == [255, 0, 0, 255] || p[3] < 255),
        "只有红块，没有表单域"
    );
    std::fs::remove_dir_all(&dir).unwrap();
}
