//! 套打底图（方案 10.6）：从空白单据的扫描件或 PDF 的一页做出一份一页的套打文档。底图在页面最底下，屏幕上
//! 看得见、打印不出来、锁定。
//!
//! - 读底图（[`Base`]）：PDF、JPEG、PNG，按内容认。图片先做成一页的内存文档，后面同一条路。
//! - 预览（[`Base::preview`]）：按屏幕显示渲染这一页，不画批注和表单控件。
//! - 新建（[`create`]）：这一页做成一个 Form XObject（内容流和资源照抄，图像不重新采样，JPEG 不重新压缩），按裁剪
//!   和尺寸校正用缩放加平移的矩阵放到新页面上，包一层 `/MagPDF << /Role (OverlayBackground) >>`；再用读写层给
//!   Form 加上 `/OC`（[`magpdf_content::pdf::overlay`]）。写完按打印用途渲染一遍，有一个有颜色的像素就不给出文件。
//! - 认底图（[`is_backdrop`]）：看对象身上的标记。底图一律锁定（[`crate::edit::EditError::Locked`]），点选跳过。

use std::ops::RangeInclusive;
use std::path::Path;

use image::ImageFormat;
use image::metadata::Orientation;
/// 文档里有没有套打底图（`TemplatePreview.overlay`）。不加载页面。
pub use magpdf_content::pdf::overlay::has_backdrop;
use magpdf_content::pdf::overlay::{MARK, OverlayLayerError, ROLE, add_layer};
use pdfium_sys::{
    Bitmap, Document, Library, LoadError, Matrix, PageObject, RenderFlags, SaveFlags,
};

use crate::component::PT_PER_MM;
use crate::image_component::{
    DecodeError, Decoded, bgra_pixels, decode_pixels, jpeg_dpi, oriented_point, png_dpi,
};

/// 底图文件最大多少字节。
pub const MAX_FILE_BYTES: u64 = 100 * 1024 * 1024;
/// 图片最多多少像素：600 dpi 的 A4 扫描件约 3500 万。
pub const MAX_IMAGE_PIXELS: u64 = 80_000_000;
/// 预览图长边最多多少像素（和协议里的上限一样）。
pub const MAX_PREVIEW_SIDE: u32 = 4000;
/// 尺寸校正的范围。
pub const SCALE_RANGE: RangeInclusive<f32> = 0.2..=5.0;
/// 新页面每边的范围（pt）：10 mm 到 14400 pt。界面按 mm 算好再换成 pt 送来，正好 10 mm 时会有一点误差，下限放宽
/// 0.05 pt。
const PAGE_SIDE: RangeInclusive<f32> = (10.0 * PT_PER_MM - 0.05)..=14_400.0;
/// 裁剪范围超出页面这么多（pt）以内的夹回来。
const CROP_SLACK: f32 = 0.5;
/// 图片没有写可信的分辨率时，长边按这么长算。
const GUESSED_LONG_SIDE: f32 = 297.0 * PT_PER_MM;
/// 低于这个的分辨率不可信（72、96 是相机和截图的默认值）。PNG 按每米多少点记，100 dpi 存回来是 99.9998，
/// 所以留半个点的余量。
const MIN_TRUSTED_DPI: f32 = 99.5;
/// 自检时渲染图的长边像素数。
const CHECK_SIDE: f32 = 1000.0;
const WHITE: u32 = 0xFFFF_FFFF;

/// 读底图、做底图失败。除了 [`Self::Pdfium`]、[`Self::Layer`]、[`Self::SelfCheck`]，说明都可以直接给用户看。
#[derive(Debug, thiserror::Error)]
pub enum OverlayError {
    #[error("底图文件不存在")]
    NotFound,
    #[error("读不了底图文件：{0}")]
    Io(std::io::Error),
    #[error("这份 PDF 设了打开密码，不能当底图")]
    Password,
    #[error("底图文件坏了，打不开")]
    Damaged,
    #[error("底图要选 PDF、JPEG 或 PNG 文件")]
    Format,
    /// 文件或图片超过上限，或者用了不认识的加密方式。
    #[error("{0}")]
    Unsupported(&'static str),
    /// 页号、裁剪范围、比例、预览尺寸不合法。
    #[error("{0}")]
    Argument(String),
    /// 底图文件作者不许复制内容：这一页要抄进新文档。
    #[error("作者不允许复制底图文件的内容")]
    Protected,
    #[error(transparent)]
    Pdfium(#[from] pdfium_sys::Error),
    #[error("补底图图层失败：{0}")]
    Layer(#[from] OverlayLayerError),
    /// 做出来的文件认不出底图，或者打印时底图没有藏住。不应当发生，发生时不给出文件。
    #[error("做出来的底图打印时会印出来，没有生成文件")]
    SelfCheck,
}

/// 对象是不是套打底图。
pub fn is_backdrop(object: &PageObject<'_>) -> bool {
    object.mark_string(MARK, "Role").as_deref() == Some(ROLE)
}

/// 读底图文件：不存在、太大在这里查。
pub fn read_base_file(path: &Path) -> Result<Vec<u8>, OverlayError> {
    let failed = |error: std::io::Error| match error.kind() {
        std::io::ErrorKind::NotFound => OverlayError::NotFound,
        _ => OverlayError::Io(error),
    };
    if std::fs::metadata(path).map_err(failed)?.len() > MAX_FILE_BYTES {
        return Err(OverlayError::Unsupported("底图文件不能超过 100 MB"));
    }
    std::fs::read(path).map_err(failed)
}

/// 打开好的底图文件：一份 PDF（图片已经做成一页的文档）。
#[derive(Debug)]
pub struct Base<'lib> {
    doc: Document<'lib>,
    /// 图片文件里没有写可信的分辨率，页面尺寸是猜的。
    size_guessed: bool,
}

/// 底图的一页。
#[derive(Debug)]
pub struct BasePreview {
    pub page_count: usize,
    pub page: usize,
    /// 显示出来的宽、高（pt）。
    pub page_width: f32,
    pub page_height: f32,
    pub size_guessed: bool,
    pub bitmap: Bitmap,
}

/// 底图怎么取（《接口协议》`doc.createOverlay`）。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct BaseCut {
    /// 第几页（从 0 数）。
    pub page: usize,
    /// 留下的那一块 `[x, y, 宽, 高]`（pt）：显示出来的页面，左上角为原点，y 向下，校正尺寸之前。
    pub crop: [f32; 4],
    /// 尺寸校正：新页面是裁剪后的宽、高乘上它。
    pub scale: f32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Format {
    Pdf,
    Jpeg,
    Png,
}

/// 按内容认格式。PDF 头前面可以有一点别的东西（PDFium 在开头 1024 字节里找）。
fn detect(bytes: &[u8]) -> Option<Format> {
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some(Format::Jpeg)
    } else if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some(Format::Png)
    } else {
        bytes[..bytes.len().min(1024)]
            .windows(5)
            .any(|window| window == b"%PDF-")
            .then_some(Format::Pdf)
    }
}

impl<'lib> Base<'lib> {
    /// 打开读进来的底图文件。
    pub fn open(lib: &'lib Library, bytes: Vec<u8>) -> Result<Self, OverlayError> {
        match detect(&bytes).ok_or(OverlayError::Format)? {
            Format::Pdf => {
                let doc = crate::prepare::load(lib, std::sync::Arc::new(bytes), None)
                    .map_err(load_error)?;
                if doc.page_count() == 0 {
                    return Err(OverlayError::Damaged);
                }
                Ok(Self {
                    doc,
                    size_guessed: false,
                })
            }
            Format::Jpeg | Format::Png => image_document(lib, &bytes),
        }
    }

    pub fn page_count(&self) -> usize {
        self.doc.page_count()
    }

    /// 第 `page` 页显示出来的宽、高。
    fn page_size(&self, page: usize) -> Result<(f32, f32), OverlayError> {
        if page >= self.doc.page_count() {
            return Err(OverlayError::Argument(format!(
                "底图没有第 {} 页，一共 {} 页",
                page.saturating_add(1),
                self.doc.page_count()
            )));
        }
        let loaded = self.doc.page(page).map_err(|_| OverlayError::Damaged)?;
        let (width, height) = (loaded.width(), loaded.height());
        if !(width > 0.0 && height > 0.0 && width.is_finite() && height.is_finite()) {
            return Err(OverlayError::Damaged);
        }
        Ok((width, height))
    }

    /// 这一页的尺寸和预览图，预览图长边 `max_side` 像素。不画批注和表单控件。
    pub fn preview(&self, page: usize, max_side: u32) -> Result<BasePreview, OverlayError> {
        if !(1..=MAX_PREVIEW_SIDE).contains(&max_side) {
            return Err(OverlayError::Argument(format!(
                "预览图长边要在 1–{MAX_PREVIEW_SIDE} 像素之间"
            )));
        }
        let (page_width, page_height) = self.page_size(page)?;
        let scale = max_side as f32 / page_width.max(page_height);
        let pixels = |side: f32| (side * scale).round().clamp(1.0, max_side as f32) as u32;
        let bitmap = self.doc.page(page)?.render_to_size(
            pixels(page_width),
            pixels(page_height),
            RenderFlags::NONE,
            WHITE,
        )?;
        Ok(BasePreview {
            page_count: self.doc.page_count(),
            page,
            page_width,
            page_height,
            size_guessed: self.size_guessed,
            bitmap,
        })
    }
}

fn load_error(error: pdfium_sys::Error) -> OverlayError {
    match error {
        pdfium_sys::Error::Load(LoadError::Password) => OverlayError::Password,
        pdfium_sys::Error::Load(LoadError::Security) => {
            OverlayError::Unsupported("这份 PDF 用了不认识的加密方式，不能当底图")
        }
        pdfium_sys::Error::Load(_) => OverlayError::Damaged,
        other => other.into(),
    }
}

/// 把图片做成一页的内存文档：页面是图片按分辨率算的大小（分辨率不可信时长边 297 mm），图片按 EXIF 方向转正。
/// JPEG 嵌原始码流。
fn image_document<'lib>(lib: &'lib Library, bytes: &[u8]) -> Result<Base<'lib>, OverlayError> {
    let Decoded {
        format,
        width,
        height,
        orientation,
        image,
    } = decode_pixels(bytes, MAX_IMAGE_PIXELS).map_err(|error| match error {
        DecodeError::Format => OverlayError::Format,
        DecodeError::Damaged => OverlayError::Damaged,
        DecodeError::TooLarge => {
            OverlayError::Unsupported("底图图片不能超过 8000 万像素（也不能超过 32768 像素长）")
        }
    })?;
    let dpi = match format {
        ImageFormat::Png => png_dpi(bytes),
        _ => jpeg_dpi(bytes).or_else(|| exif_dpi(bytes)),
    };
    // 转 90° 之后横竖对调，分辨率跟着对调
    let turned = matches!(
        orientation,
        Orientation::Rotate90
            | Orientation::Rotate270
            | Orientation::Rotate90FlipH
            | Orientation::Rotate270FlipH
    );
    let (shown, dpi) = if turned {
        ((height, width), dpi.map(|(x, y)| (y, x)))
    } else {
        ((width, height), dpi)
    };
    let (page_width, page_height, size_guessed) = image_page_size(shown, dpi);
    let doc = Document::create(lib)?;
    {
        let page = doc.add_blank_page(0, page_width, page_height)?;
        let mut object = if format == ImageFormat::Jpeg {
            page.image_from_jpeg(bytes)?
        } else {
            page.image_from_bgra(width, height, &mut bgra_pixels(image))?
        };
        // 图像坐标（左下角为原点）的一个点转正以后在页面上的位置
        let corner = |u, v| {
            let (x, y) = oriented_point(orientation, u, v);
            (x * page_width, (1.0 - y) * page_height)
        };
        let (e, f) = corner(0.0, 0.0);
        let (right, right_up) = corner(1.0, 0.0);
        let (up, up_up) = corner(0.0, 1.0);
        object.as_object().set_matrix(Matrix {
            a: right - e,
            b: right_up - f,
            c: up - e,
            d: up_up - f,
            e,
            f,
        })?;
        page.attach(&mut object, 0)?;
        page.generate_content()?;
    }
    Ok(Base { doc, size_guessed })
}

/// 图片（转正以后 `width` × `height` 像素、分辨率 `dpi`）做成多大的页，尺寸是不是猜的。
fn image_page_size((width, height): (u32, u32), dpi: Option<(f32, f32)>) -> (f32, f32, bool) {
    let (width, height) = (width as f32, height as f32);
    match dpi {
        Some((x, y)) if x >= MIN_TRUSTED_DPI && y >= MIN_TRUSTED_DPI => {
            (width * 72.0 / x, height * 72.0 / y, false)
        }
        _ => {
            let per_pixel = GUESSED_LONG_SIDE / width.max(height);
            (width * per_pixel, height * per_pixel, true)
        }
    }
}

/// JPEG 的 EXIF（APP1）里写的分辨率：第 0 个 IFD 的 XResolution、YResolution，单位按 ResolutionUnit（2 是英寸，
/// 3 是厘米，没写按英寸）。JFIF 里没有分辨率时才看它。
fn exif_dpi(bytes: &[u8]) -> Option<(f32, f32)> {
    let tiff = exif_block(bytes)?;
    let little = match tiff.get(..4)? {
        [b'I', b'I', 42, 0] => true,
        [b'M', b'M', 0, 42] => false,
        _ => return None,
    };
    let short = |at: usize| {
        let bytes = tiff.get(at..at.checked_add(2)?)?.try_into().ok()?;
        Some(if little {
            u16::from_le_bytes(bytes)
        } else {
            u16::from_be_bytes(bytes)
        })
    };
    let long = |at: usize| {
        let bytes = tiff.get(at..at.checked_add(4)?)?.try_into().ok()?;
        Some(if little {
            u32::from_le_bytes(bytes)
        } else {
            u32::from_be_bytes(bytes)
        })
    };
    let directory = long(4)? as usize;
    let (mut x, mut y, mut unit) = (None, None, 2);
    for index in 0..usize::from(short(directory)?) {
        let entry = directory.checked_add(2 + index * 12)?;
        let tag = short(entry)?;
        // 分辨率是有理数（类型 5），值放在别处
        if (tag == 0x011A || tag == 0x011B) && short(entry + 2)? == 5 {
            let at = long(entry + 8)? as usize;
            let (numerator, denominator) = (long(at)?, long(at.checked_add(4)?)?);
            if denominator == 0 {
                continue;
            }
            let value = numerator as f32 / denominator as f32;
            if tag == 0x011A {
                x = Some(value);
            } else {
                y = Some(value);
            }
        } else if tag == 0x0128 {
            unit = short(entry + 8)?;
        }
    }
    let factor = match unit {
        2 => 1.0,
        3 => 2.54,
        _ => return None,
    };
    let (x, y) = (x? * factor, y? * factor);
    (x > 0.0 && y > 0.0).then_some((x, y))
}

/// JPEG 里 EXIF 的 TIFF 数据（APP1 段里 `Exif\0\0` 后面的部分）。
fn exif_block(bytes: &[u8]) -> Option<&[u8]> {
    let mut segments = bytes.get(2..)?;
    while let Some(tail) = segments.strip_prefix(&[0xff]) {
        let (&marker, rest) = tail.split_first()?;
        if marker == 0xff {
            segments = tail;
            continue;
        }
        if marker == 0xda || marker == 0xd9 {
            break;
        }
        let length = usize::from(u16::from_be_bytes(*rest.first_chunk::<2>()?));
        let data = rest.get(2..length)?;
        if marker == 0xe1
            && let Some(tiff) = data.strip_prefix(b"Exif\0\0")
        {
            return Some(tiff);
        }
        segments = rest.get(length..)?;
    }
    None
}

/// 做出一份一页的套打文档，返回它的字节：`base` 第 `cut.page` 页裁出 `cut.crop`、放大 `cut.scale` 倍，当底图。
pub fn create(lib: &Library, base: &Base<'_>, cut: &BaseCut) -> Result<Vec<u8>, OverlayError> {
    // 新文档不带原来的限制，所以要底图自己许可复制（《接口协议》12.1）；只看一眼（`Base::preview`）不拦
    if !crate::permissions::of(&base.doc).copy {
        return Err(OverlayError::Protected);
    }
    let (width, height) = base.page_size(cut.page)?;
    let scale = cut.scale;
    if !SCALE_RANGE.contains(&scale) {
        return Err(OverlayError::Argument(format!(
            "尺寸校正要在 {}–{} 倍之间",
            SCALE_RANGE.start(),
            SCALE_RANGE.end()
        )));
    }
    let [x, y, crop_width, crop_height] = fit_crop(cut.crop, width, height)?;
    let (new_width, new_height) = (crop_width * scale, crop_height * scale);
    let allowed = |side: f32| PAGE_SIDE.contains(&side);
    if !(allowed(new_width) && allowed(new_height)) {
        return Err(OverlayError::Argument(format!(
            "新页面每边要在 10–5080 mm 之间，按现在的裁剪和尺寸校正是 {:.1} × {:.1} mm",
            new_width / PT_PER_MM,
            new_height / PT_PER_MM
        )));
    }
    let written = {
        let out = Document::create(lib)?;
        {
            let whole = out.xobject_from_page(&base.doc, cut.page)?;
            let page = out.add_blank_page(0, new_width, new_height)?;
            let mut form = whole.new_form()?;
            {
                let live = form.as_object();
                // Form 里是整页（左下角为原点，y 向上）：裁剪范围的左下角是 (x, 页高 - y - 高)
                live.set_matrix(Matrix {
                    a: scale,
                    b: 0.0,
                    c: 0.0,
                    d: scale,
                    e: -x * scale,
                    f: -(height - y - crop_height) * scale,
                })?;
                live.add_string_mark(&out, MARK, &[("Role", ROLE)])?;
            }
            page.attach(&mut form, 0)?;
            page.generate_content()?;
        }
        out.save_to_vec(SaveFlags::NO_INCREMENTAL)?
    };
    let bytes = add_layer(&written, 0)?;
    verify(lib, &bytes)?;
    Ok(bytes)
}

/// 裁剪范围要在页面里，超出 [`CROP_SLACK`] 以内的夹回来。
fn fit_crop(
    [x, y, width, height]: [f32; 4],
    page_width: f32,
    page_height: f32,
) -> Result<[f32; 4], OverlayError> {
    let invalid = |message: &str| Err(OverlayError::Argument(message.to_owned()));
    if ![x, y, width, height].iter().all(|value| value.is_finite()) || width <= 0.0 || height <= 0.0
    {
        return invalid("裁剪范围不合法");
    }
    if x < -CROP_SLACK
        || y < -CROP_SLACK
        || x + width > page_width + CROP_SLACK
        || y + height > page_height + CROP_SLACK
    {
        return invalid("裁剪范围超出了页面");
    }
    let (left, top) = (x.max(0.0), y.max(0.0));
    let (right, bottom) = ((x + width).min(page_width), (y + height).min(page_height));
    if right <= left || bottom <= top {
        return invalid("裁剪范围不合法");
    }
    Ok([left, top, right - left, bottom - top])
}

/// 自检：重新打开，整页只有一个认得出的底图对象，按打印用途渲染（低分辨率就够）全白。
fn verify(lib: &Library, bytes: &[u8]) -> Result<(), OverlayError> {
    let doc = Document::load_bytes(lib, bytes.to_vec(), None)?;
    let page = doc.page(0)?;
    let recognized = doc.page_count() == 1
        && page.object_count() == 1
        && page.object(0).is_some_and(|object| is_backdrop(&object));
    if !recognized {
        return Err(OverlayError::SelfCheck);
    }
    let scale = CHECK_SIDE / page.width().max(page.height());
    let pixels = |side: f32| (side * scale).round().max(1.0) as u32;
    let printed = page.render_to_size(
        pixels(page.width()),
        pixels(page.height()),
        RenderFlags::PRINTING.union(RenderFlags::ANNOT),
        WHITE,
    )?;
    if prints_anything(&printed) {
        return Err(OverlayError::SelfCheck);
    }
    Ok(())
}

/// 位图上有没有不是白色的像素。
fn prints_anything(bitmap: &Bitmap) -> bool {
    let width = bitmap.width() as usize;
    (0..bitmap.height()).any(|y| {
        bitmap.row(y).as_chunks::<4>().0[..width]
            .iter()
            .any(|pixel| pixel[..3] != [0xFF; 3])
    })
}
