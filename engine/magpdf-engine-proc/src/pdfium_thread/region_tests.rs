//! `render.region` 在 PDFium 线程这一层的测试（《接口协议》12.3）：
//!
//! - 四个 `/Rotate`、可见区域（CropBox 和 MediaBox 的交集）有偏移的页面：四角不同颜色的图案落在显示出来的哪个角，
//!   图的像素宽高，四周的留白，都对着手算的数；
//! - 和整页渲染（瓦片拼起来）同分辨率裁出来的同一块逐像素比对；
//! - 伸出页面的部分裁掉、应答里的 `rect` 是裁过之后的；含批注、白底不透明；没保存的修改也画上，文档不变；
//! - 参数不合法的每一种、像素上限正好等于和超过一点；
//! - 排队的位置：瓦片先、缩略图后；文档关了、PDFium 线程退出的时候，在等的请求有应答。
//!
//! 一个进程里 PDFium 只能初始化一次，所以所有测试共用一条 PDFium 线程（[`engine`]），测试之间不能互相等。
//! 要固定任务的处理顺序的测试靠 [`Job::Gate`]：先把线程停住，把任务都排进通道，再放行。

use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use base64::engine::general_purpose::STANDARD;
use image::{Rgba, RgbaImage};
use magpdf_ipc::messages::RENDER_REGION_MAX_PIXELS;
use tokio::sync::oneshot::error::TryRecvError;

use super::*;

/// 共用的 PDFium 线程。`Library::init` 一个进程只能成功一次，所以整个测试进程只起这一条线程，不会退出。
pub(super) fn engine() -> &'static EngineHandle {
    type Started = (EngineHandle, Mutex<mpsc::UnboundedReceiver<Notice>>);
    static ENGINE: OnceLock<Started> = OnceLock::new();
    let (handle, _notices) = ENGINE.get_or_init(|| match EngineHandle::spawn(None) {
        // 通知的接收端留着不读：线程发通知时没人收也不会出错，但接收端不能丢
        Ok((handle, notices)) => (handle, Mutex::new(notices)),
        Err(error) => panic!("PDFium 线程起不来：{error:#}"),
    });
    handle
}

// ---------------------------------------------------------------------------------------------
// 做测试用的 PDF
// ---------------------------------------------------------------------------------------------

/// 测试页。
pub(super) struct TestPage {
    media_box: [f32; 4],
    crop_box: Option<[f32; 4]>,
    rotate: i32,
    content: String,
    /// 批注：位置，外观流的内容（外观流的 `BBox` 和位置一样大）。
    annotation: Option<([f32; 4], String)>,
}

impl TestPage {
    pub(super) fn new(media_box: [f32; 4], content: String) -> Self {
        Self {
            media_box,
            crop_box: None,
            rotate: 0,
            content,
            annotation: None,
        }
    }
}

fn box_text(rect: [f32; 4]) -> String {
    format!("[{} {} {} {}]", rect[0], rect[1], rect[2], rect[3])
}

fn stream_object(entries: &str, data: &str) -> String {
    format!(
        "<< {entries} /Length {} >>\nstream\n{data}\nendstream",
        data.len()
    )
}

/// 这几页做成一份 PDF。第 `i` 页占 4 个对象：页、内容流、批注、批注的外观流（没有批注的两个放 `null`）。
fn pdf_bytes(pages: &[TestPage]) -> Vec<u8> {
    let kids = (0..pages.len())
        .map(|i| format!("{} 0 R", 3 + 4 * i))
        .collect::<Vec<_>>()
        .join(" ");
    let mut objects = vec![
        "<< /Type /Catalog /Pages 2 0 R >>".to_owned(),
        format!("<< /Type /Pages /Kids [{kids}] /Count {} >>", pages.len()),
    ];
    for (i, page) in pages.iter().enumerate() {
        let first = 3 + 4 * i;
        let mut dict = format!(
            "<< /Type /Page /Parent 2 0 R /MediaBox {} /Contents {} 0 R \
             /Resources << /Font << /F1 << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> >> >>",
            box_text(page.media_box),
            first + 1
        );
        if let Some(crop) = page.crop_box {
            dict += &format!(" /CropBox {}", box_text(crop));
        }
        if page.rotate != 0 {
            dict += &format!(" /Rotate {}", page.rotate);
        }
        if page.annotation.is_some() {
            dict += &format!(" /Annots [{} 0 R]", first + 2);
        }
        dict += " >>";
        objects.push(dict);
        objects.push(stream_object("", &page.content));
        match &page.annotation {
            Some((rect, form)) => {
                objects.push(format!(
                    "<< /Type /Annot /Subtype /Stamp /Rect {} /F 4 /AP << /N {} 0 R >> >>",
                    box_text(*rect),
                    first + 3
                ));
                let entries = format!(
                    "/Type /XObject /Subtype /Form /BBox [0 0 {} {}]",
                    rect[2] - rect[0],
                    rect[3] - rect[1]
                );
                objects.push(stream_object(&entries, form));
            }
            None => {
                objects.push("null".to_owned());
                objects.push("null".to_owned());
            }
        }
    }
    let mut out = b"%PDF-1.7\n".to_vec();
    let mut offsets = Vec::new();
    for (index, body) in objects.iter().enumerate() {
        offsets.push(out.len());
        out.extend_from_slice(format!("{} 0 obj\n{body}\nendobj\n", index + 1).as_bytes());
    }
    let xref = out.len();
    out.extend_from_slice(
        format!("xref\n0 {}\n0000000000 65535 f \n", objects.len() + 1).as_bytes(),
    );
    for offset in offsets {
        out.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes());
    }
    out.extend_from_slice(
        format!(
            "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n",
            objects.len() + 1
        )
        .as_bytes(),
    );
    out
}

/// 写在临时目录里的测试文件，用完（包括测试中途失败）删掉。每个文件有自己的目录，互相不碍事。
pub(super) struct TestFile(PathBuf);

impl TestFile {
    pub(super) fn write(name: &str, pages: &[TestPage]) -> Self {
        let dir =
            std::env::temp_dir().join(format!("magpdf-region-unit-{}-{name}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("建临时目录");
        let path = dir.join("doc.pdf");
        std::fs::write(&path, pdf_bytes(pages)).expect("写测试 PDF");
        Self(path)
    }

    pub(super) fn path(&self) -> String {
        self.0.to_string_lossy().into_owned()
    }
}

impl Drop for TestFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
        if let Some(dir) = self.0.parent() {
            let _ = std::fs::remove_dir(dir);
        }
    }
}

/// 打开文件，返回文档编号。
pub(super) async fn open_file(path: &str) -> u32 {
    engine()
        .open(path.to_owned(), None, None, false)
        .await
        .expect("打开测试文档")
        .doc_id
}

/// 语料里的样本文件。
fn corpus(name: &str) -> String {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../tests/corpus/synthetic")
        .join(name)
        .to_string_lossy()
        .into_owned()
}

// ---------------------------------------------------------------------------------------------
// 图案、版面和手算的位置
// ---------------------------------------------------------------------------------------------

const RED: [u8; 3] = [255, 0, 0];
const GREEN: [u8; 3] = [0, 255, 0];
const BLUE: [u8; 3] = [0, 0, 255];
const YELLOW: [u8; 3] = [255, 255, 0];
const WHITE: [u8; 3] = [255, 255, 255];

/// 用户空间里块的四角（左上、右上、右下、左下，顺时针）的颜色，见 [`quadrants`]。
const CORNER_COLORS: [[u8; 3]; 4] = [RED, GREEN, YELLOW, BLUE];

/// 四角不同颜色的图案：块 `block`（`[左, 下, 右, 上]`，用户空间）分成四个象限，
/// 左上红、右上绿、右下黄、左下蓝（说的是用户空间里的位置，页面转过之后看到的位置另算）。
fn quadrants(block: [f32; 4]) -> String {
    let [left, bottom, right, top] = block;
    let (mid_x, mid_y) = ((left + right) / 2.0, (bottom + top) / 2.0);
    let (half_w, half_h) = ((right - left) / 2.0, (top - bottom) / 2.0);
    format!(
        "1 0 0 rg {left} {mid_y} {half_w} {half_h} re f\n\
         0 1 0 rg {mid_x} {mid_y} {half_w} {half_h} re f\n\
         1 1 0 rg {mid_x} {bottom} {half_w} {half_h} re f\n\
         0 0 1 rg {left} {bottom} {half_w} {half_h} re f"
    )
}

/// 有边有角、有斜线曲线、有字的一页内容（按可见区域 `visible` 摆），给逐像素比对用。
fn scene(visible: [f32; 4]) -> String {
    let [left, bottom, right, top] = visible;
    let (center_x, center_y) = ((left + right) / 2.0, (bottom + top) / 2.0);
    let (radius, k) = (30.0_f32, 30.0_f32 * 0.5523);
    let (x0, x1, y0, y1) = (
        center_x - radius,
        center_x + radius,
        center_y - radius,
        center_y + radius,
    );
    format!(
        "1 0 0 rg {} {} 60 40 re f\n\
         0 0 1 RG 3 w {} {} m {} {} l S\n\
         0 0.6 0 rg {x1} {center_y} m {x1} {} {} {y1} {center_x} {y1} c \
         {} {y1} {x0} {} {x0} {center_y} c {x0} {} {} {y0} {center_x} {y0} c \
         {} {y0} {x1} {} {x1} {center_y} c f\n\
         BT /F1 18 Tf 0 g {} {} Td (Region 123 abc) Tj ET",
        left + 20.0,
        bottom + 20.0,
        left + 10.0,
        bottom + 10.0,
        right - 10.0,
        top - 10.0,
        center_y + k,
        center_x + k,
        center_x - k,
        center_y + k,
        center_y - k,
        center_x - k,
        center_x + k,
        center_y - k,
        left + 30.0,
        top - 40.0,
    )
}

/// 一种版面：MediaBox、CropBox，和由它们得出的可见区域（手写的，不是从引擎里取的）。
struct Layout {
    name: &'static str,
    media_box: [f32; 4],
    crop_box: Option<[f32; 4]>,
    visible: [f32; 4],
}

const LAYOUTS: [Layout; 6] = [
    Layout {
        name: "从原点起的 MediaBox",
        media_box: [0.0, 0.0, 300.0, 200.0],
        crop_box: None,
        visible: [0.0, 0.0, 300.0, 200.0],
    },
    Layout {
        name: "MediaBox 不从原点起",
        media_box: [100.0, 100.0, 400.0, 300.0],
        crop_box: None,
        visible: [100.0, 100.0, 400.0, 300.0],
    },
    Layout {
        name: "CropBox 在 MediaBox 里面",
        media_box: [0.0, 0.0, 600.0, 400.0],
        crop_box: Some([120.0, 80.0, 420.0, 280.0]),
        visible: [120.0, 80.0, 420.0, 280.0],
    },
    Layout {
        name: "CropBox 伸出 MediaBox",
        media_box: [100.0, 100.0, 400.0, 300.0],
        crop_box: Some([50.0, 50.0, 250.0, 150.0]),
        visible: [100.0, 100.0, 250.0, 150.0],
    },
    Layout {
        name: "原点在页面中间",
        media_box: [-150.0, -100.0, 150.0, 100.0],
        crop_box: None,
        visible: [-150.0, -100.0, 150.0, 100.0],
    },
    Layout {
        name: "MediaBox 的角写反了",
        media_box: [300.0, 200.0, 0.0, 0.0],
        crop_box: None,
        visible: [0.0, 0.0, 300.0, 200.0],
    },
];

/// 页面顺时针转 `rotate` 度显示（`/Rotate`）。
const ROTATIONS: [i32; 4] = [0, 90, 180, 270];

/// 一个版面的四页，`/Rotate` 各是 0、90、180、270，内容由 `content` 按可见区域生成。
fn rotated_pages(layout: &Layout, content: impl Fn([f32; 4]) -> String) -> Vec<TestPage> {
    ROTATIONS
        .iter()
        .map(|&rotate| TestPage {
            media_box: layout.media_box,
            crop_box: layout.crop_box,
            rotate,
            content: content(layout.visible),
            annotation: None,
        })
        .collect()
}

/// 用户空间里的 `rect`（`[左, 下, 右, 上]`）在页面上显示出来是哪一块：`(x, y, 宽, 高)`，单位 pt，原点在显示出来的页面的
/// 左上角，x 向右、y 向下。`visible` 是可见区域，页面顺时针转 `rotate` 度显示。
///
/// 照《ISO 32000》对 `/Rotate` 的说法手推的：没转的页面左上角是用户空间的左上角，转 90° 之后用户空间的左下角到了左上角，
/// 180° 是右下角，270° 是右上角。不是引擎里的显示矩阵。
fn displayed(visible: [f32; 4], rotate: i32, rect: [f32; 4]) -> (f32, f32, f32, f32) {
    let [vl, vb, vr, vt] = visible;
    let [l, b, r, t] = rect;
    match rotate {
        0 => (l - vl, vt - t, r - l, t - b),
        90 => (b - vb, l - vl, t - b, r - l),
        180 => (vr - r, b - vb, r - l, t - b),
        270 => (vt - t, vr - r, t - b, r - l),
        other => panic!("测试里没有 /Rotate {other}"),
    }
}

/// 可见区域里一块 `[12, 12, 12 + 6a, 12 + 6b]`：各边都是 6 pt 的整数倍，144 dpi 和 300 dpi 下都正好落在整像素上
/// （300 / 72 = 25 / 6），页面里的东西挪过整数个像素之后画出来一模一样。
fn inner_rect(visible: [f32; 4]) -> [f32; 4] {
    let [left, bottom, right, top] = visible;
    let across = ((right - left - 24.0) / 6.0).floor() * 6.0;
    let up = ((top - bottom - 24.0) / 6.0).floor() * 6.0;
    [
        left + 12.0,
        bottom + 12.0,
        left + 12.0 + across,
        bottom + 12.0 + up,
    ]
}

// ---------------------------------------------------------------------------------------------
// 取图、比图
// ---------------------------------------------------------------------------------------------

/// 解开应答里的 PNG，宽高要和应答说的一样。
fn decode(region: &RegionImage) -> RgbaImage {
    let bytes = STANDARD.decode(&region.png).expect("PNG 是 Base64");
    let image = image::load_from_memory_with_format(&bytes, image::ImageFormat::Png)
        .expect("解得开 PNG")
        .to_rgba8();
    assert_eq!(
        (image.width(), image.height()),
        (region.width, region.height),
        "应答里说的宽高和 PNG 不一样"
    );
    image
}

/// 整页在 `scale` 倍下的样子：用瓦片（`render.tiles` 走的那条路）一块一块拼起来。
async fn full_page(doc: u32, page: u32, scale: f32) -> RgbaImage {
    let (width, height) = engine()
        .page_surface(doc, page, scale)
        .await
        .expect("整页的像素尺寸");
    let mut image = RgbaImage::new(width, height);
    for tile_y in (0..height).step_by(512) {
        for tile_x in (0..width).step_by(512) {
            let (tile, _) = engine()
                .render_tile(doc, page, scale, (tile_x, tile_y), None)
                .await
                .expect("画瓦片");
            for y in 0..(height - tile_y).min(512) {
                for x in 0..(width - tile_x).min(512) {
                    let [b, g, r, a] = tile.pixel(x, y);
                    image.put_pixel(tile_x + x, tile_y + y, Rgba([r, g, b, a]));
                }
            }
        }
    }
    image
}

#[track_caller]
fn assert_color(image: &RgbaImage, (x, y): (u32, u32), expected: [u8; 3], what: &str) {
    let Rgba([r, g, b, a]) = *image.get_pixel(x, y);
    let near = [r, g, b]
        .iter()
        .zip(expected)
        .all(|(&actual, want)| actual.abs_diff(want) <= 2);
    assert!(
        near && a == 255,
        "{what}：({x}, {y}) 应该是 {expected:?}，实际是 {:?}",
        [r, g, b, a]
    );
}

/// 逐像素比较两块 `width × height` 的图，`page` 那一块从 `origin` 开始；返回有多少像素的某个颜色分量差得多于 8。
fn differing_pixels(region: &RgbaImage, page: &RgbaImage, origin: (u32, u32)) -> usize {
    let mut count = 0;
    for y in 0..region.height() {
        for x in 0..region.width() {
            let (a, b) = (
                region.get_pixel(x, y).0,
                page.get_pixel(origin.0 + x, origin.1 + y).0,
            );
            if a.iter().zip(b).any(|(&a, b)| a.abs_diff(b) > 8) {
                count += 1;
            }
        }
    }
    count
}

/// 画 `inner_rect` 这一块，和整页画出来之后裁同一块比：应答的 `rect` 原样回，图的像素尺寸和手算的一样，
/// 两张图几乎逐像素相同。返回 `(不同的像素数, 总像素数)`。
async fn compare_with_full_page(
    what: &str,
    (doc, page): (u32, u32),
    visible: [f32; 4],
    rotate: i32,
    dpi: u32,
) -> (usize, usize) {
    let rect = inner_rect(visible);
    let region = engine()
        .region(doc, page, rect, dpi)
        .await
        .unwrap_or_else(|error| panic!("{what}：{error}"));
    assert_eq!(region.rect, rect, "{what}：画的这一块就是要的这一块");
    let per_pt = f64::from(dpi) / 72.0;
    let (x, y, width, height) = displayed(visible, rotate, rect);
    let pixel = |pt: f32| (f64::from(pt) * per_pt).round() as u32;
    assert_eq!(
        (region.width, region.height),
        (pixel(width), pixel(height)),
        "{what}：图的像素宽高"
    );
    let region = decode(&region);
    let full = full_page(doc, page, dpi as f32 / 72.0).await;
    let origin = (pixel(x), pixel(y));
    assert!(
        origin.0 + region.width() <= full.width() && origin.1 + region.height() <= full.height(),
        "{what}：这一块应该在整页里面"
    );
    let different = differing_pixels(&region, &full, origin);
    (different, (region.width() * region.height()) as usize)
}

/// 允许的差别：边缘抗锯齿，不超过总像素的 0.5%。
#[track_caller]
fn assert_nearly_equal(what: &str, (different, total): (usize, usize)) {
    eprintln!("{what}：{different} / {total} 个像素不同");
    assert!(
        different * 200 <= total,
        "{what}：{different} / {total} 个像素不同，比整页画出来再裁的差得太多"
    );
}

// ---------------------------------------------------------------------------------------------
// 位置、方向、尺寸
// ---------------------------------------------------------------------------------------------

/// 四个 `/Rotate` × 六种版面：四角不同颜色的块落在显示出来的对的那个角，图的宽高是显示方向上的宽高，四周留白，
/// 应答里的 `rect` 就是要的那一块。块边缘在整像素上，位置要对到 1 个像素。
#[tokio::test]
async fn a_four_colour_block_lands_in_the_corner_the_rotation_puts_it() {
    for layout in &LAYOUTS {
        let file = TestFile::write(
            "quadrants",
            &rotated_pages(layout, |visible| {
                let [left, bottom, right, top] = visible;
                let (cx, cy) = ((left + right) / 2.0, (bottom + top) / 2.0);
                quadrants([cx - 20.0, cy - 10.0, cx + 20.0, cy + 10.0])
            }),
        );
        let doc = open_file(&file.path()).await;
        let [left, bottom, right, top] = layout.visible;
        let (cx, cy) = ((left + right) / 2.0, (bottom + top) / 2.0);
        // 块 40 × 20 pt，四周各留 10 pt 的白边
        let rect = [cx - 30.0, cy - 20.0, cx + 30.0, cy + 20.0];
        for (index, &rotate) in ROTATIONS.iter().enumerate() {
            let what = format!("{} /Rotate {rotate}", layout.name);
            let page = index as u32;
            let region = engine()
                .region(doc, page, rect, 144)
                .await
                .unwrap_or_else(|error| panic!("{what}：{error}"));
            assert_eq!(region.rect, rect, "{what}：应答里的 rect");
            // 没转的 60 × 40 pt 是 120 × 80 像素，转 90°、270° 宽高对调
            let expected = if rotate % 180 == 0 {
                (120, 80)
            } else {
                (80, 120)
            };
            assert_eq!((region.width, region.height), expected, "{what}：图的宽高");
            let image = decode(&region);
            let (w, h) = (image.width(), image.height());

            // 四周的留白
            for point in [
                (5, 5),
                (w - 6, 5),
                (5, h - 6),
                (w - 6, h - 6),
                (w / 2, 5),
                (w / 2, h - 6),
                (5, h / 2),
                (w - 6, h / 2),
            ] {
                assert_color(&image, point, WHITE, &format!("{what} 留白"));
            }

            // 用户空间里第 `user` 个角（左上、右上、右下、左下）转过之后到了显示出来的第 `(user + 转了几个 90°) % 4` 个角
            let turns = (rotate / 90) as usize;
            let color_at_display_corner = |display: usize| CORNER_COLORS[(display + 4 - turns) % 4];
            // 块在图里是 [20, w - 20) × [20, h - 20)：四个角上的第一个像素是块的颜色，往外一个像素是白的
            let corners = [
                ((20, 20), (19, 19)),
                ((w - 21, 20), (w - 20, 19)),
                ((w - 21, h - 21), (w - 20, h - 20)),
                ((20, h - 21), (19, h - 20)),
            ];
            for (display, (inside, outside)) in corners.into_iter().enumerate() {
                assert_color(
                    &image,
                    inside,
                    color_at_display_corner(display),
                    &format!("{what} 显示出来的第 {display} 个角里面"),
                );
                assert_color(
                    &image,
                    outside,
                    WHITE,
                    &format!("{what} 显示出来的第 {display} 个角外面"),
                );
            }
            // 四个象限的中心
            let (block_w, block_h) = (w - 40, h - 40);
            let centres = [
                (20 + block_w / 4, 20 + block_h / 4),
                (20 + block_w * 3 / 4, 20 + block_h / 4),
                (20 + block_w * 3 / 4, 20 + block_h * 3 / 4),
                (20 + block_w / 4, 20 + block_h * 3 / 4),
            ];
            for (display, centre) in centres.into_iter().enumerate() {
                assert_color(
                    &image,
                    centre,
                    color_at_display_corner(display),
                    &format!("{what} 显示出来的第 {display} 个象限的中心"),
                );
            }
        }
    }
}

/// 同一块用 144 dpi 和 300 dpi 画，都和整页（瓦片）画出来再裁的一样；六种版面 × 四个 `/Rotate`。
#[tokio::test]
async fn the_region_matches_the_same_part_of_the_whole_page_at_the_same_dpi() {
    for layout in &LAYOUTS {
        let file = TestFile::write("scene", &rotated_pages(layout, scene));
        let doc = open_file(&file.path()).await;
        for (index, &rotate) in ROTATIONS.iter().enumerate() {
            for dpi in [144, 300] {
                let what = format!("{} /Rotate {rotate} {dpi} dpi", layout.name);
                let result =
                    compare_with_full_page(&what, (doc, index as u32), layout.visible, rotate, dpi)
                        .await;
                assert_nearly_equal(&what, result);
            }
        }
    }
}

/// 语料里的样本页（转过的页、MediaBox 和 CropBox 各种写法、有字有线的真实排版）也一样。
#[tokio::test]
async fn sample_pages_match_the_whole_page_too() {
    // (文件, 第几页, /Rotate, 可见区域)：写在样本文件里的数
    let pages = [
        ("struct-page-rotate.pdf", 0, 90, [0.0, 0.0, 300.0, 200.0]),
        ("struct-page-rotate.pdf", 1, 180, [0.0, 0.0, 300.0, 200.0]),
        ("struct-page-rotate.pdf", 2, 270, [0.0, 0.0, 300.0, 200.0]),
        (
            "struct-mediabox-cropbox.pdf",
            0,
            0,
            [100.0, 100.0, 400.0, 300.0],
        ),
        (
            "struct-mediabox-cropbox.pdf",
            1,
            0,
            [50.0, 50.0, 250.0, 150.0],
        ),
        (
            "struct-mediabox-cropbox.pdf",
            2,
            0,
            [0.0, 0.0, 300.0, 200.0],
        ),
        (
            "struct-mediabox-cropbox.pdf",
            3,
            0,
            [-150.0, -100.0, 150.0, 100.0],
        ),
        ("freight-bl-composite.pdf", 0, 0, [0.0, 0.0, 300.0, 440.0]),
    ];
    for (name, page, rotate, visible) in pages {
        let doc = open_file(&corpus(name)).await;
        for dpi in [144, 300] {
            let what = format!("{name} 第 {} 页 {dpi} dpi", page + 1);
            let result = compare_with_full_page(&what, (doc, page), visible, rotate, dpi).await;
            assert_nearly_equal(&what, result);
        }
    }
}

/// 像素宽高是显示方向上的 pt 数乘 `dpi / 72` 取整，不是整数 pt 的也一样；每次都至少 1 个像素。
#[tokio::test]
async fn the_pixel_size_is_the_displayed_size_times_dpi_over_72_rounded() {
    let file = TestFile::write(
        "sizes",
        &[
            TestPage::new(
                [0.0, 0.0, 595.28, 841.89],
                scene([0.0, 0.0, 595.28, 841.89]),
            ),
            TestPage {
                rotate: 90,
                ..TestPage::new(
                    [0.0, 0.0, 595.28, 841.89],
                    scene([0.0, 0.0, 595.28, 841.89]),
                )
            },
        ],
    );
    let doc = open_file(&file.path()).await;
    // (页, 要的一块, dpi, 图的宽高)：宽 170.08 pt、高 100.6 pt；第 1 页是转了 90° 的，显示出来宽高对调
    let cases = [
        (0, [10.0, 10.0, 180.08, 110.6], 400, (945, 559)),
        (1, [10.0, 10.0, 180.08, 110.6], 400, (559, 945)),
        (0, [10.0, 10.0, 180.08, 110.6], 72, (170, 101)),
        (0, [10.0, 10.0, 180.08, 110.6], 36, (85, 50)),
        (0, [100.0, 100.0, 101.0, 101.0], 36, (1, 1)),
        (0, [100.0, 100.0, 101.0, 101.0], 1200, (17, 17)),
    ];
    for (page, rect, dpi, (width, height)) in cases {
        let region = engine().region(doc, page, rect, dpi).await.expect("画一块");
        assert_eq!(
            (region.width, region.height),
            (width, height),
            "第 {page} 页 {rect:?} {dpi} dpi"
        );
        assert_eq!(region.rect, rect);
        assert_eq!(decode(&region).dimensions(), (width, height));
    }
}

// ---------------------------------------------------------------------------------------------
// 裁剪
// ---------------------------------------------------------------------------------------------

/// 伸出页面可见区域的部分裁掉，应答里的 `rect` 是裁过之后的；整个可见区域大小的图和整页画的一样。
#[tokio::test]
async fn the_part_outside_the_page_is_cut_off_and_the_answer_says_what_was_drawn() {
    for layout in &LAYOUTS {
        let file = TestFile::write("clipping", &rotated_pages(layout, scene));
        let doc = open_file(&file.path()).await;
        let [left, bottom, right, top] = layout.visible;
        for (index, &rotate) in ROTATIONS.iter().enumerate() {
            let what = format!("{} /Rotate {rotate}", layout.name);
            let page = index as u32;
            // 比页面大得多：画的是整个可见区域（CropBox 以外的 MediaBox 也不画），像素尺寸就是整页的尺寸
            let everything = engine()
                .region(
                    doc,
                    page,
                    [left - 500.0, bottom - 500.0, right + 500.0, top + 500.0],
                    144,
                )
                .await
                .unwrap_or_else(|error| panic!("{what}：{error}"));
            assert_eq!(everything.rect, layout.visible, "{what}：整个可见区域");
            let full = full_page(doc, page, 2.0).await;
            assert_eq!(
                (everything.width, everything.height),
                full.dimensions(),
                "{what}：和整页一样大"
            );
            let everything = decode(&everything);
            let different = differing_pixels(&everything, &full, (0, 0));
            assert_nearly_equal(
                &format!("{what} 整页"),
                (different, (full.width() * full.height()) as usize),
            );

            // 只有右上角伸出去：只裁那一边，剩下的 50 × 30 pt 是 100 × 60 像素（页面转过的话宽高对调）
            let corner = engine()
                .region(
                    doc,
                    page,
                    [right - 50.0, top - 30.0, right + 100.0, top + 100.0],
                    144,
                )
                .await
                .unwrap_or_else(|error| panic!("{what}：{error}"));
            assert_eq!(
                corner.rect,
                [right - 50.0, top - 30.0, right, top],
                "{what}：伸出去的那部分裁掉了"
            );
            let expected = if rotate % 180 == 0 {
                (100, 60)
            } else {
                (60, 100)
            };
            assert_eq!(
                (corner.width, corner.height),
                expected,
                "{what}：裁完的宽高"
            );
            // 它在整页里的位置，也是右上角那一块
            let (x, y, ..) = displayed(layout.visible, rotate, corner.rect);
            let origin = ((x * 2.0).round() as u32, (y * 2.0).round() as u32);
            let different = differing_pixels(&decode(&corner), &full, origin);
            assert_nearly_equal(
                &format!("{what} 右上角"),
                (different, (corner.width * corner.height) as usize),
            );
        }
    }
}

// ---------------------------------------------------------------------------------------------
// 批注、白底、不改文档
// ---------------------------------------------------------------------------------------------

/// 画的是页面显示出来的样子：批注画上（瓦片没画批注，对比一下），白底不透明，每个像素都不透明。
#[tokio::test]
async fn annotations_are_drawn_on_an_opaque_white_background() {
    let file = TestFile::write(
        "annotation",
        &[TestPage {
            annotation: Some((
                [50.0, 30.0, 150.0, 70.0],
                "0 0 1 rg 0 0 100 40 re f".to_owned(),
            )),
            ..TestPage::new([0.0, 0.0, 200.0, 100.0], String::new())
        }],
    );
    let doc = open_file(&file.path()).await;
    let region = engine()
        .region(doc, 0, [0.0, 0.0, 200.0, 100.0], 72)
        .await
        .expect("画整页");
    let image = decode(&region);
    assert_eq!(image.dimensions(), (200, 100));
    // 批注在 [50 30 150 70]：显示出来是 x 50–150、y 30–70（上下翻过来）
    assert_color(&image, (100, 50), BLUE, "批注里面");
    assert_color(&image, (51, 31), BLUE, "批注的左上角");
    assert_color(&image, (148, 68), BLUE, "批注的右下角");
    assert_color(&image, (10, 10), WHITE, "批注外面");
    assert_color(&image, (190, 90), WHITE, "批注外面");
    assert!(
        image.pixels().all(|pixel| pixel.0[3] == 255),
        "每个像素都是不透明的"
    );
    // 同一个位置，瓦片（不画批注）是白的：区别就在批注上
    let (tile, _) = engine()
        .render_tile(doc, 0, 1.0, (0, 0), None)
        .await
        .expect("画瓦片");
    assert_eq!(tile.pixel(100, 50), [255, 255, 255, 255], "瓦片不画批注");
}

/// 只读：画一块不改文档，版本号、撤销历史、有没有未保存的修改都不变；没保存的修改（移动了一个对象）也画上。
#[tokio::test]
async fn drawing_a_region_reads_the_current_state_and_changes_nothing() {
    let file = TestFile::write(
        "read-only",
        &[TestPage::new(
            [0.0, 0.0, 200.0, 100.0],
            "1 0 0 rg 20 20 40 40 re f".to_owned(),
        )],
    );
    let doc = open_file(&file.path()).await;
    let page = [0.0, 0.0, 200.0, 100.0];
    let state = move || async move {
        let (version, _) = engine().snapshot(doc, None).await.expect("取快照");
        let history = engine().history(doc).await.expect("取历史");
        let unsaved = engine()
            .list_docs()
            .await
            .into_iter()
            .find(|info| info.doc_id == doc)
            .map(|info| info.unsaved);
        (version, history.entries.len(), history.applied, unsaved)
    };

    let before = state().await;
    let first = decode(&engine().region(doc, 0, page, 72).await.expect("画一块"));
    assert_color(
        &first,
        (40, 60),
        RED,
        "红方块在 (20..60, 20..60)，翻过来是 y 40–80",
    );
    assert_color(&first, (140, 60), WHITE, "红方块还没有挪");
    assert_eq!(state().await, before, "画了一块之后什么都没变");
    assert_eq!(before.3, Some(false), "刚打开的文档没有未保存的修改");

    // 把红方块往右挪 100 pt，不保存
    let objects = engine().objects(doc, 0).await.expect("列对象");
    assert_eq!(objects.len(), 1);
    let edited = engine()
        .edit(
            doc,
            None,
            EditOp::Transform {
                ids: vec![objects[0].id],
                matrix: Matrix::translation(100.0, 0.0),
            },
        )
        .await
        .expect("移动对象");
    let after_edit = state().await;
    assert_eq!(after_edit.0, edited.change.version);
    assert_eq!((after_edit.1, after_edit.3), (1, Some(true)));

    let second = decode(&engine().region(doc, 0, page, 72).await.expect("画一块"));
    assert_color(&second, (40, 60), WHITE, "红方块离开了原来的位置");
    assert_color(&second, (140, 60), RED, "没保存的修改也画上了");
    assert_eq!(state().await, after_edit, "画了一块之后什么都没变");
}

// ---------------------------------------------------------------------------------------------
// 参数不合法
// ---------------------------------------------------------------------------------------------

/// 不合法的参数每一种都是参数不合法（3005 那一类），说法里写明是哪一种；没有画。文档或页不存在的错误和缩略图一样。
#[tokio::test]
async fn bad_arguments_are_refused_with_a_message_that_says_why() {
    let file = TestFile::write(
        "bad-arguments",
        &[TestPage::new(
            [0.0, 0.0, 300.0, 200.0],
            scene([0.0, 0.0, 300.0, 200.0]),
        )],
    );
    let doc = open_file(&file.path()).await;
    let ok = [10.0, 10.0, 60.0, 60.0];
    // (哪一种, 区域, dpi, 说法里要提到的, 说法里不该有的)
    let cases: [(&str, [f32; 4], u32, &str, &str); 11] = [
        ("分辨率 0", ok, 0, "分辨率", "颠倒"),
        ("分辨率 35", ok, 35, "分辨率", "颠倒"),
        ("分辨率 1201", ok, 1201, "分辨率", "颠倒"),
        (
            "坐标是 NaN",
            [10.0, f32::NAN, 60.0, 60.0],
            72,
            "不是有限数",
            "分辨率",
        ),
        (
            "坐标是无穷",
            [10.0, 10.0, f32::INFINITY, 60.0],
            72,
            "不是有限数",
            "分辨率",
        ),
        ("左右颠倒", [60.0, 10.0, 10.0, 60.0], 72, "颠倒", "分辨率"),
        ("上下颠倒", [10.0, 60.0, 60.0, 10.0], 72, "颠倒", "分辨率"),
        (
            "宽是 0",
            [10.0, 10.0, 10.0, 60.0],
            72,
            "不到 1 pt",
            "页面外面",
        ),
        (
            "高不到 1 pt",
            [10.0, 10.0, 60.0, 10.9],
            72,
            "不到 1 pt",
            "页面外面",
        ),
        (
            "裁完宽不到 1 pt",
            [299.5, 10.0, 400.0, 60.0],
            72,
            "不到 1 pt",
            "页面外面",
        ),
        (
            "整块在页面外面",
            [400.0, 300.0, 500.0, 350.0],
            72,
            "页面外面",
            "不到 1 pt",
        ),
    ];
    for (what, rect, dpi, mentions, avoids) in cases {
        match engine().region(doc, 0, rect, dpi).await {
            Err(EngineError::InvalidArgument(message)) => assert!(
                message.contains(mentions) && !message.contains(avoids),
                "{what}：说法是“{message}”，应该提到“{mentions}”，不该提“{avoids}”"
            ),
            other => panic!("{what}：应该是参数不合法，实际是 {other:?}"),
        }
    }
    // 刚好 1 pt 宽高的可以
    assert!(
        engine()
            .region(doc, 0, [10.0, 10.0, 11.0, 11.0], 72)
            .await
            .is_ok()
    );
    // 文档不存在、页不存在：和缩略图一样的错误
    assert!(matches!(
        engine().region(9999, 0, ok, 72).await,
        Err(EngineError::NoDocument { doc_id: 9999 })
    ));
    assert!(matches!(
        engine().region(doc, 7, ok, 72).await,
        Err(EngineError::NoPage { page_id: 7, .. })
    ));
    assert!(matches!(
        engine().thumbnail(9999, 0, 100, 100).await,
        Err(EngineError::NoDocument { doc_id: 9999 })
    ));
    assert!(matches!(
        engine().thumbnail(doc, 7, 100, 100).await,
        Err(EngineError::NoPage { page_id: 7, .. })
    ));
}

/// 像素上限：正好 1600 万像素可以画，多一点（一行、一列）都拒绝，说的是“太大了”。
/// 最大的页（14400 pt）配最高的分辨率，要 230 GB 的位图，也是马上就拒绝：位图要是真去分配，报的会是别的错，不是“太大了”。
#[tokio::test]
async fn the_pixel_limit_is_checked_before_a_bitmap_is_allocated() {
    let limit = u64::from(RENDER_REGION_MAX_PIXELS);
    let content = "1 0 0 rg 1990 1990 20 20 re f".to_owned();
    let file = TestFile::write(
        "limit",
        &[
            // 4000 × 4000 pt、72 dpi：每 pt 一个像素，正好 1600 万
            TestPage::new([0.0, 0.0, 4000.0, 4000.0], content.clone()),
            // 多一行
            TestPage::new([0.0, 0.0, 4000.0, 4001.0], content.clone()),
            // 多一列
            TestPage::new([0.0, 0.0, 4001.0, 4000.0], content),
            // 页面的上限
            TestPage::new([0.0, 0.0, 14400.0, 14400.0], String::new()),
        ],
    );
    let doc = open_file(&file.path()).await;

    // 正好等于：直接要位图（PNG 编 1600 万像素在没优化的测试程序里要很久，编码另外有测试）
    let (job, rx) = region_job(doc, 0, [0.0, 0.0, 4000.0, 4000.0], 72);
    engine().send(job).expect("投递");
    let drawn = answered(rx).await.expect("正好 1600 万像素应该画");
    assert_eq!(
        u64::from(drawn.bitmap.width()) * u64::from(drawn.bitmap.height()),
        limit
    );
    assert_eq!(drawn.rect, [0.0, 0.0, 4000.0, 4000.0]);
    assert_eq!(
        drawn.bitmap.pixel(2000, 2000),
        [0, 0, 255, 255],
        "中间的红方块"
    );
    assert_eq!(
        drawn.bitmap.pixel(10, 10),
        [255, 255, 255, 255],
        "白底不透明"
    );
    drop(drawn);

    // 多一点：拒绝，没有画
    for (page, rect) in [
        (1, [0.0, 0.0, 4000.0, 4001.0]),
        (2, [0.0, 0.0, 4001.0, 4000.0]),
    ] {
        match engine().region(doc, page, rect, 72).await {
            Err(EngineError::InvalidArgument(message)) => {
                assert_eq!(message, "这一块太大了，请调低分辨率");
            }
            other => panic!("第 {page} 页多一点就应该拒绝：{other:?}"),
        }
    }
    // 同样 1600 万多一点，换成分辨率凑出来的
    match engine()
        .region(doc, 0, [0.0, 0.0, 2000.0, 2001.0], 144)
        .await
    {
        Err(EngineError::InvalidArgument(message)) => {
            assert_eq!(message, "这一块太大了，请调低分辨率");
        }
        other => panic!("2000 × 2001 pt、144 dpi 应该拒绝：{other:?}"),
    }
    // 最大的页、最高的分辨率
    match engine()
        .region(doc, 3, [0.0, 0.0, 14400.0, 14400.0], 1200)
        .await
    {
        Err(EngineError::InvalidArgument(message)) => {
            assert_eq!(message, "这一块太大了，请调低分辨率");
        }
        other => panic!("14400 pt 的页画 1200 dpi 应该拒绝：{other:?}"),
    }
}

// ---------------------------------------------------------------------------------------------
// 排队：瓦片先、缩略图后，文档关了、线程退出了在等的有应答
// ---------------------------------------------------------------------------------------------

/// 把 PDFium 线程停住的门，放行用 [`Held::release`]；丢掉它也是放行。
struct Held(std::sync::mpsc::Sender<()>);

impl Held {
    fn release(self) {
        let _ = self.0.send(());
    }
}

/// 一道门：投递这个任务，线程收到之后停下，停稳了从 `entered` 通知。
fn gate() -> (Job, std::sync::mpsc::Receiver<()>, Held) {
    let (entered_tx, entered) = std::sync::mpsc::channel();
    let (release_tx, release_rx) = std::sync::mpsc::channel();
    let job = Job::Gate {
        entered: entered_tx,
        release: release_rx,
    };
    (job, entered, Held(release_tx))
}

/// 等线程停在门口。
fn wait_at_gate(entered: &std::sync::mpsc::Receiver<()>) {
    entered
        .recv_timeout(Duration::from_secs(120))
        .expect("PDFium 线程没有停在门口");
}

/// 把线程停住：返回时已经停稳，这之后投递的任务都排在通道里，直到放行。
fn hold_the_thread() -> Held {
    let (job, entered, held) = gate();
    engine().send(job).expect("投递门");
    wait_at_gate(&entered);
    held
}

fn region_job(
    doc_id: u32,
    page_id: u32,
    rect: [f32; 4],
    dpi: u32,
) -> (
    Job,
    oneshot::Receiver<std::result::Result<DrawnRegion, EngineError>>,
) {
    let (reply, rx) = oneshot::channel();
    (
        Job::Region {
            doc_id,
            page_id,
            rect,
            dpi,
            reply,
        },
        rx,
    )
}

/// 等一个应答（等不到就是线程卡住了）。
async fn answered<T>(
    rx: oneshot::Receiver<std::result::Result<T, EngineError>>,
) -> std::result::Result<T, EngineError> {
    tokio::time::timeout(Duration::from_secs(120), rx)
        .await
        .expect("等了两分钟还没有应答")
        .expect("PDFium 线程没有应答就丢了回复")
}

/// 一页简单的内容，几个排队的测试共用。
fn simple_file(name: &str) -> TestFile {
    TestFile::write(
        name,
        &[TestPage::new(
            [0.0, 0.0, 200.0, 100.0],
            quadrants([20.0, 20.0, 80.0, 60.0]),
        )],
    )
}

/// 瓦片排在前面：画瓦片的请求在任务队列里，`render.region` 空闲时才画。线程收完通道里的任务、还没去做空闲时的活的时候
/// （第二道门把线程停在这儿），瓦片已经画好了，排在它前面发出来的两块还没画。
#[tokio::test]
async fn tiles_are_answered_before_queued_regions_are_drawn() {
    let file = simple_file("tile-first");
    let doc = open_file(&file.path()).await;
    let first_gate = hold_the_thread();

    let (first, mut first_rx) = region_job(doc, 0, [0.0, 0.0, 200.0, 100.0], 72);
    let (second, mut second_rx) = region_job(doc, 0, [0.0, 0.0, 100.0, 50.0], 72);
    let (tile_reply, mut tile_rx) = oneshot::channel();
    for job in [
        first,
        second,
        Job::RenderTile {
            doc_id: doc,
            page_id: 0,
            scale: 1.0,
            x: 0,
            y: 0,
            layer: None,
            reply: tile_reply,
        },
    ] {
        engine().send(job).expect("投递");
    }
    let (second_gate_job, entered, second_gate) = gate();
    engine().send(second_gate_job).expect("投递第二道门");
    first_gate.release();
    wait_at_gate(&entered);

    assert!(matches!(tile_rx.try_recv(), Ok(Ok(_))), "瓦片先画好了");
    assert!(
        matches!(first_rx.try_recv(), Err(TryRecvError::Empty)),
        "排在瓦片前面的区域还没有画"
    );
    assert!(matches!(second_rx.try_recv(), Err(TryRecvError::Empty)));

    second_gate.release();
    let first = answered(first_rx).await.expect("画第一块");
    let second = answered(second_rx).await.expect("画第二块");
    assert_eq!((first.bitmap.width(), first.bitmap.height()), (200, 100));
    assert_eq!((second.bitmap.width(), second.bitmap.height()), (100, 50));
}

/// 缩略图排在 `render.region` 后面：缩略图先发出来，区域后发出来，也是区域先画。
#[tokio::test]
async fn regions_are_drawn_before_thumbnails_even_when_asked_later() {
    let file = simple_file("region-first");
    let doc = open_file(&file.path()).await;
    let gate = hold_the_thread();

    let (thumbnail_reply, thumbnail_rx) = oneshot::channel();
    engine()
        .send(Job::Thumbnail {
            doc_id: doc,
            page_id: 0,
            width: 100,
            height: 100,
            reply: thumbnail_reply,
        })
        .expect("投递缩略图");
    let (job, mut region_rx) = region_job(doc, 0, [0.0, 0.0, 200.0, 100.0], 72);
    engine().send(job).expect("投递区域");
    gate.release();

    answered(thumbnail_rx).await.expect("缩略图");
    assert!(
        matches!(region_rx.try_recv(), Ok(Ok(_))),
        "缩略图画好的时候，区域已经画好了"
    );
}

/// 排着队的时候文档关了：在等的请求得到应答（文档不存在，3005 那一类），不会一直等下去。
#[tokio::test]
async fn a_waiting_region_is_answered_when_its_document_is_closed() {
    let file = simple_file("closed");
    let doc = open_file(&file.path()).await;
    let gate = hold_the_thread();

    let (job, region_rx) = region_job(doc, 0, [0.0, 0.0, 200.0, 100.0], 72);
    engine().send(job).expect("投递区域");
    let (closed, closed_rx) = oneshot::channel();
    engine()
        .send(Job::CloseDoc {
            doc_id: doc,
            reply: closed,
        })
        .expect("投递关闭");
    gate.release();

    assert!(closed_rx.await.expect("关闭的应答"), "文档是开着的，关得掉");
    match answered(region_rx).await {
        Err(EngineError::NoDocument { doc_id }) => assert_eq!(doc_id, doc),
        other => panic!("文档关了，等着的请求应该得到“文档不存在”：{other:?}"),
    }
}

/// PDFium 线程退出（引擎退出）的时候，排着的请求拿到错误，不是一直等着；线程已经没了，新的请求也马上拿到错误。
#[tokio::test]
async fn a_waiting_region_gets_an_error_when_the_pdfium_thread_is_gone() {
    // 假的线程：收下一个任务，不回复就退出，排着的回复随它一起丢掉
    let (tx, rx) = std::sync::mpsc::channel::<Job>();
    let handle = EngineHandle { tx };
    let thread = std::thread::spawn(move || drop(rx.recv()));
    let result = handle.region(1, 0, [0.0, 0.0, 10.0, 10.0], 72).await;
    assert!(
        matches!(&result, Err(EngineError::Render(message)) if message.contains("已退出")),
        "{result:?}"
    );
    thread.join().expect("假线程");
    // 线程没了，投递也进不去
    let result = handle.region(1, 0, [0.0, 0.0, 10.0, 10.0], 72).await;
    assert!(
        matches!(&result, Err(EngineError::Render(message)) if message.contains("已退出")),
        "{result:?}"
    );
}
