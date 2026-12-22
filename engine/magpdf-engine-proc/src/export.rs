//! 导出为图片（《接口协议》12.3）：主进程用 `page.extract` 把要导出的页写成一份快照，任务进程在这里一页画一张
//! PNG 或 JPEG。
//!
//! - 动笔之前先把每一页的像素数都算一遍，有一页超过 [`EXPORT_MAX_PIXELS`] 就一张也不写。
//! - 页面分条画（[`render_rect_in_strips`]），PDFium 临时要用的内存不跟着页面大小涨。
//! - 每张先写到同目录的临时文件（`<目标文件名>.<任务进程号>.part`），写完整了才换成目标名：取消、出错时只会留下
//!   临时文件和占位用的空文件（主进程照着文件名和进程号删掉），不会留下半张图。
//! - 只出一张时，用户在“另存为”里点过覆盖，原来的同名文件可以换掉；出多张时绝不覆盖，开跑之后同名文件出现了
//!   就停下来报错。

use std::fs::{File, OpenOptions};
use std::io::{self, BufWriter, Write as _};
use std::path::{Path, PathBuf};
use std::time::Duration;

use image::codecs::jpeg::{JpegEncoder, PixelDensity, PixelDensityUnit};
use image::{ExtendedColorType, ImageError};
use magpdf_ipc::messages::{
    EXPORT_MAX_PIXELS, ExportFormat, RENDER_REGION_DPI_MAX, RENDER_REGION_DPI_MIN,
};
use pdfium_sys::{
    Bitmap, Document, HiddenObjects, LayerFilter, Library, Page, PageSurface, PixelRect,
    RenderFlags, render_rect_in_strips,
};

/// 一条最多画多少像素。
const STRIP_PIXELS: u32 = 8_000_000;

/// JPEG 每边最多多少像素（格式本身的限制）。
const JPEG_MAX_SIDE: u32 = 65_535;

const WHITE: u32 = 0xFFFF_FFFF;
const CLEAR: u32 = 0x0000_0000;

/// 一次导出（[`magpdf_ipc::messages::JobSpec::ExportImages`]）。
#[derive(Debug, Clone, Copy)]
pub struct Export<'a> {
    /// `page.extract` 写的那份快照。
    pub source: &'a str,
    /// 每一页写到哪个文件，和 `source` 的页一一对应。
    pub files: &'a [String],
    pub format: ExportFormat,
    pub dpi: u32,
    /// JPEG 质量 1–100。PNG 不看。
    pub quality: u8,
    /// 套打底图画不画：不画时按打印输出渲染。
    pub backdrop: bool,
    /// 每一页不画的对象（页内层级序号）：界面上隐藏着的。空的就是都画。
    pub hidden: &'a [Vec<u32>],
    /// 只画这些对象（页内层级序号）：这时 `source` 只有一页，图只有这些对象占的那么大。
    pub only: Option<&'a [u32]>,
}

/// 要导出的一页。
#[derive(Debug)]
struct PagePlan {
    /// 整页按分辨率铺开的像素尺寸。
    surface: PageSurface,
    /// 其中要导出的那一块。
    rect: PixelRect,
    /// 只画这些（`only`）或不画这些（`hidden`）对象。
    filter: Filter,
}

#[derive(Debug)]
enum Filter {
    All,
    Without(Vec<usize>),
    Only(Vec<usize>),
}

/// 显示坐标（左上角为原点、单位 pt）里的一块：`[左, 上, 右, 下]`。
type Area = [f32; 4];

/// 逐页画、逐张写，返回写了几张。`progress(写完几张, 一共几张)` 每写完一张调一次。
pub fn run(job: &Export<'_>, mut progress: impl FnMut(u32, u32)) -> Result<u32, String> {
    check(job)?;
    let bytes = std::fs::read(job.source).map_err(|error| format!("读不到要导出的页：{error}"))?;
    let lib = Library::init().map_err(|error| format!("PDFium 没能启动：{error}"))?;
    let doc = Document::load_bytes(&lib, bytes, None)
        .map_err(|error| format!("要导出的页打不开：{error}"))?;
    let count = doc.page_count();
    if count != job.files.len() {
        return Err(format!(
            "要导出的页和文件名对不上：{count} 页，{} 个文件名",
            job.files.len()
        ));
    }
    if !job.hidden.is_empty() && job.hidden.len() != count {
        return Err(format!(
            "要跳过的隐藏对象和要导出的页对不上：{count} 页，隐藏对象给了 {} 页",
            job.hidden.len()
        ));
    }
    // 先把每一页都算一遍：有画不了的就一张也不写
    let plans = (0..count)
        .map(|index| plan(job, &doc, index))
        .collect::<Result<Vec<_>, _>>()?;

    let total = u32::try_from(count).unwrap_or(u32::MAX);
    let replace = count == 1;
    for (index, (plan, file)) in plans.iter().zip(job.files).enumerate() {
        let target = Path::new(file);
        let mut bitmap = draw(job, &doc, index, plan)?;
        write_file(target, replace, |out| encode(job, &mut bitmap, out)).map_err(|error| {
            let name = target.file_name().unwrap_or_default().to_string_lossy();
            let written = if index > 0 {
                format!("（前面 {index} 张已经导出）")
            } else {
                String::new()
            };
            format!("写不了 {name}：{}{written}", explain(&error))
        })?;
        progress(u32::try_from(index + 1).unwrap_or(u32::MAX), total);
    }
    Ok(total)
}

/// 任务本身说得通不通。
fn check(job: &Export<'_>) -> Result<(), String> {
    if job.files.is_empty() {
        return Err("没有要导出的页".to_owned());
    }
    if !(RENDER_REGION_DPI_MIN..=RENDER_REGION_DPI_MAX).contains(&job.dpi) {
        return Err(format!(
            "分辨率要在 {RENDER_REGION_DPI_MIN}–{RENDER_REGION_DPI_MAX} dpi 之间"
        ));
    }
    if job.format == ExportFormat::Jpeg && !(1..=100).contains(&job.quality) {
        return Err("JPEG 质量要在 1–100 之间".to_owned());
    }
    if let Some(only) = job.only {
        if job.files.len() != 1 {
            return Err("只导出选中的对象时只能有一页".to_owned());
        }
        if only.is_empty() {
            return Err("没有要导出的对象".to_owned());
        }
    }
    Ok(())
}

/// 第 `index` 页画多大、画哪一块；超过限制的在这里报错。
fn plan(job: &Export<'_>, doc: &Document<'_>, index: usize) -> Result<PagePlan, String> {
    let read_failed = |_| format!("第 {} 页读不出来", index + 1);
    let page = doc.load_page(index).map_err(read_failed)?;
    let objects = page.object_count();
    // 序号超出这一页的对象数：快照和要求对不上，宁可不导，也不能多画少画
    let checked = |indices: &[u32], what: &str| {
        indices
            .iter()
            .map(|&object| usize::try_from(object).unwrap_or(usize::MAX))
            .map(|object| {
                (object < objects)
                    .then_some(object)
                    .ok_or_else(|| format!("{what}对不上：这一页只有 {objects} 个对象"))
            })
            .collect::<Result<Vec<_>, _>>()
    };
    let hidden = match job.hidden.get(index) {
        Some(hidden) => checked(hidden, "要跳过的隐藏对象")?,
        None => Vec::new(),
    };
    let (filter, area) = match job.only {
        Some(only) => {
            let mut only = checked(only, "要导出的对象")?;
            only.retain(|object| !hidden.contains(object));
            let geometry = doc.page_geometry(index).map_err(read_failed)?;
            let area = object_area(&page, geometry.display_matrix(), &only)
                .ok_or("选中的对象量不出大小，导不出来")?;
            let [left, top, right, bottom] = area;
            if right < 0.0 || bottom < 0.0 || left > page.width() || top > page.height() {
                return Err("选中的对象都在页面外面，没有可以导出的内容".to_owned());
            }
            (Filter::Only(only), Some(area))
        }
        None if hidden.is_empty() => (Filter::All, None),
        None => (Filter::Without(hidden), None),
    };

    let size = (page.width(), page.height());
    let fits = |dpi| {
        let (_, rect) = pixels_of(size, area, dpi);
        within_limits(job.format, rect)
    };
    let (surface, rect) = pixels_of(size, area, job.dpi);
    if !within_limits(job.format, rect) {
        return Err(too_big(
            &page_label(job, index),
            job.format,
            rect,
            best_dpi(job.dpi, fits),
        ));
    }
    Ok(PagePlan {
        surface,
        rect,
        filter,
    })
}

/// 这些对象的包围盒合起来占页面上的哪一块（显示坐标）；一个框都拿不到时返回 `None`。
fn object_area(
    page: &Page<'_>,
    display: Option<pdfium_sys::Matrix>,
    objects: &[usize],
) -> Option<Area> {
    let display = display?;
    let mut area: Option<Area> = None;
    for &index in objects {
        let Some(bounds) = page.object(index).and_then(|object| object.bounds()) else {
            continue;
        };
        for (x, y) in [
            (bounds.left, bounds.bottom),
            (bounds.right, bounds.top),
            (bounds.left, bounds.top),
            (bounds.right, bounds.bottom),
        ] {
            let (x, y) = display.apply(x, y);
            let [left, top, right, bottom] = area.unwrap_or([x, y, x, y]);
            area = Some([left.min(x), top.min(y), right.max(x), bottom.max(y)]);
        }
    }
    area
}

/// 整页按 `dpi` 铺开多大，导出其中哪一块。`area`（只导出选中对象时）四边各多留 1 像素，再裁到页面以内。
fn pixels_of(
    (width, height): (f32, f32),
    area: Option<Area>,
    dpi: u32,
) -> (PageSurface, PixelRect) {
    let surface = PageSurface::of_size(width, height, dpi as f32 / 72.0);
    let rect = match area {
        None => PixelRect {
            x: 0,
            y: 0,
            width: surface.width,
            height: surface.height,
        },
        Some([left, top, right, bottom]) => {
            let span = |low: f32, high: f32, pixels: u32, size: f32| {
                let scale = f64::from(pixels) / f64::from(size);
                let start = (f64::from(low) * scale).floor() - 1.0;
                let end = (f64::from(high) * scale).ceil() + 1.0;
                let start = start.clamp(0.0, f64::from(pixels - 1)) as u32;
                let end = end.clamp(f64::from(start + 1), f64::from(pixels)) as u32;
                (start, end - start)
            };
            let (x, width) = span(left, right, surface.width, width);
            let (y, height) = span(top, bottom, surface.height, height);
            PixelRect {
                x,
                y,
                width,
                height,
            }
        }
    };
    (surface, rect)
}

fn pixel_count(rect: PixelRect) -> u64 {
    u64::from(rect.width) * u64::from(rect.height)
}

fn within_limits(format: ExportFormat, rect: PixelRect) -> bool {
    let side_fits = format != ExportFormat::Jpeg || rect.width.max(rect.height) <= JPEG_MAX_SIDE;
    pixel_count(rect) <= u64::from(EXPORT_MAX_PIXELS) && side_fits
}

/// 不超过限制的最高分辨率（比 `dpi` 低）。分辨率越高图越大，二分找。
fn best_dpi(dpi: u32, fits: impl Fn(u32) -> bool) -> Option<u32> {
    let (mut low, mut high) = (RENDER_REGION_DPI_MIN, dpi.saturating_sub(1));
    if low > high || !fits(low) {
        return None;
    }
    while low < high {
        let middle = (low + high).div_ceil(2);
        if fits(middle) {
            low = middle;
        } else {
            high = middle - 1;
        }
    }
    Some(low)
}

/// 报错时怎么称呼这一页。多张时从文件名末尾的页号认（主进程起的名字是 `文档名-页号`，重名时后面再加 ` (2)`），
/// 那是用户在界面上看到的页号；只有一张时文件名是用户起的，不去认。
fn page_label(job: &Export<'_>, index: usize) -> String {
    if job.only.is_some() {
        return "选中的内容".to_owned();
    }
    if job.files.len() == 1 {
        return "这一页".to_owned();
    }
    job.files
        .get(index)
        .and_then(|file| page_number_in(Path::new(file)))
        .map_or_else(
            || format!("要导出的第 {} 页", index + 1),
            |number| format!("第 {number} 页"),
        )
}

/// `文档名-007 (2).png` 里的 7。
fn page_number_in(file: &Path) -> Option<u64> {
    let mut stem = file.file_stem()?.to_str()?;
    // 重名时整批加的 “ (2)”
    if let Some((head, tail)) = stem.rsplit_once(" (")
        && tail
            .strip_suffix(')')
            .is_some_and(|k| !k.is_empty() && k.bytes().all(|b| b.is_ascii_digit()))
    {
        stem = head;
    }
    let (_, digits) = stem.rsplit_once('-')?;
    digits.parse().ok().filter(|&number| number > 0)
}

fn too_big(label: &str, format: ExportFormat, rect: PixelRect, best: Option<u32>) -> String {
    let too_many = pixel_count(rect) > u64::from(EXPORT_MAX_PIXELS);
    let size = if too_many {
        format!("有 {} 万像素，太大了", pixel_count(rect).div_ceil(10_000))
    } else if rect.width > rect.height {
        format!("宽 {} 像素，JPEG 最多 {JPEG_MAX_SIDE} 像素", rect.width)
    } else {
        format!("高 {} 像素，JPEG 最多 {JPEG_MAX_SIDE} 像素", rect.height)
    };
    let advice = match best {
        Some(dpi) => format!("请把分辨率降到 {dpi} dpi 以下"),
        None => "降到最低分辨率也超了，导不出来".to_owned(),
    };
    let other = if format == ExportFormat::Jpeg && !too_many {
        "，或改用 PNG"
    } else {
        ""
    };
    format!("{label}导出来{size}，{advice}{other}")
}

/// 画第 `index` 页。
fn draw(
    job: &Export<'_>,
    doc: &Document<'_>,
    index: usize,
    plan: &PagePlan,
) -> Result<Bitmap, String> {
    let failed = |error: pdfium_sys::Error| format!("第 {} 页画不出来：{error}", index + 1);
    // 单开一份页面句柄：不画的对象是临时设成不活动的，画完连页面一起关掉
    let page = doc.load_page(index).map_err(failed)?;
    let hidden = match &plan.filter {
        Filter::All => None,
        Filter::Without(objects) => Some(LayerFilter::Without(objects)),
        Filter::Only(objects) => Some(LayerFilter::Only(objects)),
    }
    .map(|filter| HiddenObjects::apply(&page, filter))
    .transpose()
    .map_err(failed)?;

    let mut flags = RenderFlags::NONE;
    if !job.backdrop {
        flags = flags.union(RenderFlags::PRINTING);
    }
    // 只导出选中的对象时不画注释：注释不是页面对象，没法选
    if job.only.is_none() {
        flags = flags.union(RenderFlags::ANNOT);
    }
    let background = if job.only.is_some() && job.format == ExportFormat::Png {
        CLEAR
    } else {
        WHITE
    };
    let bitmap = render_rect_in_strips(
        &page,
        plan.surface,
        plan.rect,
        flags,
        background,
        STRIP_PIXELS,
    )
    .map_err(failed);
    drop(hidden);
    bitmap
}

/// 位图（BGRA）按格式编码写出去。像素就地换成要写的排列，不另开一大块内存。
fn encode(job: &Export<'_>, bitmap: &mut Bitmap, out: &mut BufWriter<File>) -> io::Result<()> {
    let (width, height) = (bitmap.width(), bitmap.height());
    match job.format {
        ExportFormat::Png => {
            let color = png_color(bitmap);
            let data = pack(bitmap, color);
            let mut encoder = png::Encoder::new(out, width, height);
            encoder.set_color(color);
            encoder.set_depth(png::BitDepth::Eight);
            // pHYs 按每米多少点记
            let per_meter = (f64::from(job.dpi) / 0.0254).round() as u32;
            encoder.set_pixel_dims(Some(png::PixelDimensions {
                xppu: per_meter,
                yppu: per_meter,
                unit: png::Unit::Meter,
            }));
            encoder.set_compression(png::Compression::Default);
            encoder.set_adaptive_filter(png::AdaptiveFilterType::Adaptive);
            let mut writer = encoder.write_header().map_err(png_error)?;
            writer.write_image_data(data).map_err(png_error)?;
            writer.finish().map_err(png_error)
        }
        ExportFormat::Jpeg => {
            let data = pack(bitmap, png::ColorType::Rgb);
            // 三个分量都不降采样（4:4:4），红章和小字的边不发虚
            let mut encoder = JpegEncoder::new_with_quality(out, job.quality);
            let density = u16::try_from(job.dpi).unwrap_or(u16::MAX);
            encoder.set_pixel_density(PixelDensity {
                density: (density, density),
                unit: PixelDensityUnit::Inches,
            });
            encoder
                .encode(data, width, height, ExtendedColorType::Rgb8)
                .map_err(|error| match error {
                    ImageError::IoError(error) => error,
                    other => io::Error::other(other.to_string()),
                })
        }
    }
}

fn png_error(error: png::EncodingError) -> io::Error {
    match error {
        png::EncodingError::IoError(error) => error,
        other => io::Error::other(other.to_string()),
    }
}

/// PNG 存成什么颜色类型：有透明的像素才带透明度，全是灰（r=g=b）就存灰度。
fn png_color(bitmap: &Bitmap) -> png::ColorType {
    let (mut opaque, mut gray) = (true, true);
    for y in 0..bitmap.height() {
        for &[b, g, r, a] in bitmap.row(y).as_chunks::<4>().0 {
            opaque &= a == 255;
            // 全透明的像素看不见颜色
            gray &= a == 0 || (b == g && g == r);
        }
    }
    match (opaque, gray) {
        (true, true) => png::ColorType::Grayscale,
        (true, false) => png::ColorType::Rgb,
        (false, true) => png::ColorType::GrayscaleAlpha,
        (false, false) => png::ColorType::Rgba,
    }
}

/// 把 BGRA 像素就地换成 `color` 的排列，返回排好的那一段。每个像素不比原来长，从前往后写不会盖到没读的。
fn pack(bitmap: &mut Bitmap, color: png::ColorType) -> &[u8] {
    let (width, height) = (bitmap.width() as usize, bitmap.height() as usize);
    let stride = bitmap.stride();
    let data = bitmap.bgra_mut();
    let mut length = 0;
    for y in 0..height {
        for x in 0..width {
            let at = y * stride + x * 4;
            let [b, g, r, a] = [data[at], data[at + 1], data[at + 2], data[at + 3]];
            let (packed, size): ([u8; 4], usize) = match color {
                png::ColorType::Grayscale => ([r, 0, 0, 0], 1),
                png::ColorType::GrayscaleAlpha => ([r, a, 0, 0], 2),
                png::ColorType::Rgb => ([r, g, b, 0], 3),
                _ => ([r, g, b, a], 4),
            };
            data[length..length + size].copy_from_slice(&packed[..size]);
            length += size;
        }
    }
    &data[..length]
}

/// 写一张：先写同目录的临时文件，写完整了换成目标名；出错时删掉临时文件。`replace` 时原有的同名文件换掉，
/// 否则同名文件在就返回 [`io::ErrorKind::AlreadyExists`]。
fn write_file(
    target: &Path,
    replace: bool,
    write: impl FnOnce(&mut BufWriter<File>) -> io::Result<()>,
) -> io::Result<()> {
    let (temp, file) = create_temp(target)?;
    let result = (|| {
        let mut out = BufWriter::new(file);
        write(&mut out)?;
        out.flush()?;
        drop(out);
        publish(&temp, target, replace)
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&temp);
    }
    result
}

/// 在目标旁边新建临时文件 `<目标文件名>.<进程号>.part`（占着了就再加个序号）。
fn create_temp(target: &Path) -> io::Result<(PathBuf, File)> {
    let name = target
        .file_name()
        .ok_or_else(|| io::Error::from(io::ErrorKind::InvalidFilename))?;
    let pid = std::process::id();
    let mut attempt = 0;
    loop {
        let mut temp = name.to_os_string();
        temp.push(if attempt == 0 {
            format!(".{pid}.part")
        } else {
            format!(".{pid}-{attempt}.part")
        });
        let temp = target.with_file_name(temp);
        match OpenOptions::new().write(true).create_new(true).open(&temp) {
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists && attempt < 100 => {
                attempt += 1;
            }
            opened => return opened.map(|file| (temp, file)),
        }
    }
}

/// 临时文件换成目标名。
fn publish(temp: &Path, target: &Path, replace: bool) -> io::Result<()> {
    if replace {
        return rename(temp, target);
    }
    // 先占住名字（已经有同名文件就失败），再把临时文件换上来
    drop(
        OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(target)?,
    );
    rename(temp, target).inspect_err(|_| {
        let _ = std::fs::remove_file(target);
    })
}

/// 改名。杀毒软件、索引服务可能正好开着刚写的文件，稍等再试几次。
fn rename(from: &Path, to: &Path) -> io::Result<()> {
    let mut attempt = 0;
    loop {
        match std::fs::rename(from, to) {
            Err(error) if attempt < 10 && is_busy(&error) => {
                attempt += 1;
                std::thread::sleep(Duration::from_millis(100));
            }
            done => return done,
        }
    }
}

fn is_busy(error: &io::Error) -> bool {
    // 32、33：Windows 的共享冲突、锁冲突
    error.kind() == io::ErrorKind::PermissionDenied || matches!(error.raw_os_error(), Some(32 | 33))
}

/// 写不进去的原因，说成用户能照着办的话。
fn explain(error: &io::Error) -> String {
    if matches!(error.raw_os_error(), Some(32 | 33)) {
        return "文件正被别的程序占用".to_owned();
    }
    match error.kind() {
        io::ErrorKind::PermissionDenied => {
            "没有权限写到这里，或者同名的文件是只读的、正被别的程序打开".to_owned()
        }
        io::ErrorKind::StorageFull => "磁盘空间不够".to_owned(),
        io::ErrorKind::NotFound => "要存进去的文件夹不在了".to_owned(),
        io::ErrorKind::ReadOnlyFilesystem => "这个磁盘是只读的".to_owned(),
        io::ErrorKind::InvalidFilename => "文件名不能用（可能太长了）".to_owned(),
        io::ErrorKind::AlreadyExists => "已经有同名的文件了，没有覆盖它".to_owned(),
        _ => error.to_string(),
    }
}

// 画页面的部分在 tests/export.rs 里起任务进程测（单元测试的进程里 PDFium 已经被别的测试占着）
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_page_number_in_an_error_comes_from_the_file_name() {
        for (file, number) in [
            ("D:\\图\\标签-7.png", Some(7)),
            ("D:\\图\\标签-007 (2).jpg", Some(7)),
            ("D:\\图\\标签-2024-012.png", Some(12)),
            ("D:\\图\\标签 (3)-4.png", Some(4)),
            ("D:\\图\\标签.png", None),
            ("D:\\图\\标签-甲.png", None),
        ] {
            assert_eq!(page_number_in(Path::new(file)), number, "{file}");
        }
    }

    #[test]
    fn the_suggested_resolution_is_the_highest_one_that_fits() {
        // 14400 pt 见方的页面：41 dpi 是 8200 像素见方，42 dpi 就超过 7000 万像素了
        let fits = |dpi| {
            let (_, rect) = pixels_of((14400.0, 14400.0), None, dpi);
            within_limits(ExportFormat::Png, rect)
        };
        assert_eq!(best_dpi(1200, fits), Some(41));
        assert_eq!(best_dpi(42, fits), Some(41));
        // JPEG 每边最多 65535 像素：14400 pt 宽的细长条最多 327 dpi
        let narrow = |dpi| {
            let (_, rect) = pixels_of((14400.0, 10.0), None, dpi);
            within_limits(ExportFormat::Jpeg, rect)
        };
        assert_eq!(best_dpi(400, narrow), Some(327));
        assert_eq!(best_dpi(1200, |_| false), None);
    }

    #[test]
    fn the_selected_area_keeps_one_pixel_of_margin_inside_the_page() {
        // 200 × 100 pt 在 144 dpi 是 400 × 200 像素
        let at = |area| pixels_of((200.0, 100.0), Some(area), 144).1;
        let rect = |x, y, width, height| PixelRect {
            x,
            y,
            width,
            height,
        };
        assert_eq!(at([10.0, 20.0, 30.0, 40.0]), rect(19, 39, 42, 42));
        // 贴着页面边、伸出页面外的部分裁掉
        assert_eq!(at([-5.0, 0.0, 200.0, 120.0]), rect(0, 0, 400, 200));
        assert_eq!(at([200.0, 100.0, 210.0, 110.0]), rect(399, 199, 1, 1));
    }

    #[test]
    fn png_is_saved_with_no_more_channels_than_it_needs() {
        let color = |pixels: &[[u8; 4]]| {
            let mut bitmap = Bitmap::filled(2, 2, [255, 255, 255, 255]);
            for (index, &pixel) in pixels.iter().enumerate() {
                bitmap.put_pixel(index as u32, 0, pixel);
            }
            png_color(&bitmap)
        };
        assert_eq!(color(&[[7, 7, 7, 255]]), png::ColorType::Grayscale);
        assert_eq!(color(&[[0, 0, 255, 255]]), png::ColorType::Rgb);
        assert_eq!(color(&[[9, 9, 9, 100]]), png::ColorType::GrayscaleAlpha);
        // 全透明的像素什么颜色都一样
        assert_eq!(color(&[[1, 2, 3, 0]]), png::ColorType::GrayscaleAlpha);
        assert_eq!(color(&[[1, 2, 3, 4]]), png::ColorType::Rgba);
    }

    #[test]
    fn packing_turns_bgra_into_the_saved_channel_order() {
        let mut bitmap = Bitmap::filled(2, 2, [10, 20, 30, 255]);
        bitmap.put_pixel(1, 1, [40, 50, 60, 70]);
        let packed = pack(&mut bitmap.clone(), png::ColorType::Rgba).to_vec();
        assert_eq!(packed[..4], [30, 20, 10, 255]);
        assert_eq!(packed[12..], [60, 50, 40, 70]);
        let rgb = pack(&mut bitmap.clone(), png::ColorType::Rgb).to_vec();
        assert_eq!(rgb, [30, 20, 10, 30, 20, 10, 30, 20, 10, 60, 50, 40]);
        let gray = pack(&mut bitmap.clone(), png::ColorType::GrayscaleAlpha).to_vec();
        assert_eq!(gray, [30, 255, 30, 255, 30, 255, 60, 70]);
    }

    #[test]
    fn a_batch_never_replaces_a_file_that_is_already_there() {
        let dir = std::env::temp_dir().join(format!("magpdf-export-write-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let target = dir.join("图.png");
        let write = |replace, text: &str| {
            write_file(&target, replace, |out| out.write_all(text.as_bytes()))
        };
        write(false, "first").unwrap();
        let error = write(false, "second").unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::AlreadyExists);
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "first");
        write(true, "third").unwrap();
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "third");
        // 写到一半出错：目标不动，临时文件删掉
        let error = write_file(&target, true, |out| {
            out.write_all(b"half")?;
            Err(io::Error::from(io::ErrorKind::StorageFull))
        })
        .unwrap_err();
        assert_eq!(explain(&error), "磁盘空间不够");
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "third");
        let left: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        assert_eq!(left, ["图.png"]);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
