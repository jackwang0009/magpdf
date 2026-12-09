//! 置入 PNG 或 JPEG 图片、印章与签名图像。图像数据保存在页面对象里。

use std::io::Cursor;

use image::metadata::Orientation;
use image::{DynamicImage, ImageDecoder, ImageFormat, ImageReader, Limits};
use pdfium_sys::{DetachedObject, Document, Matrix, Page, PageGeometry, PageObject, Rgba};

use crate::component::{BuildError, ComponentProblem, PT_PER_MM};

const MARK: &str = "MagImage";
const FALLBACK_DPI: f32 = 150.0;
const MAX_PIXELS: u64 = 32_000_000;
const MARK_OPACITY: f32 = 0.95;
const OPACITY_RANGE: std::ops::RangeInclusive<f32> = 0.3..=1.0;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum ImageKind {
    #[default]
    Image,
    Seal,
    Signature,
}

impl ImageKind {
    pub fn name(self) -> &'static str {
        match self {
            Self::Image => "image",
            Self::Seal => "seal",
            Self::Signature => "signature",
        }
    }

    pub fn parse(name: &str) -> Option<Self> {
        match name {
            "image" => Some(Self::Image),
            "seal" => Some(Self::Seal),
            "signature" => Some(Self::Signature),
            _ => None,
        }
    }

    pub fn placement_label(self) -> &'static str {
        match self {
            Self::Image => "置入图片",
            Self::Seal => "置入印章",
            Self::Signature => "置入签名",
        }
    }

    fn default_width(self) -> Option<f32> {
        match self {
            Self::Image => None,
            Self::Seal => Some(40.0 * PT_PER_MM),
            Self::Signature => Some(30.0 * PT_PER_MM),
        }
    }
}

/// 引擎已读入、尚未嵌到文档里的图片。
#[derive(Debug)]
pub struct ImageAsset {
    name: String,
    width: u32,
    height: u32,
    dpi: (f32, f32),
    orientation: Orientation,
    encoding: ImageEncoding,
}

#[derive(Debug)]
enum ImageEncoding {
    Bgra(Vec<u8>),
    Jpeg(Vec<u8>),
}

impl ImageAsset {
    pub fn decode(name: &str, bytes: Vec<u8>) -> Result<Self, ComponentProblem> {
        let format = match image::guess_format(&bytes) {
            Ok(format @ (ImageFormat::Png | ImageFormat::Jpeg)) => format,
            _ => return Err(problem("请选择 PNG 或 JPEG 图片")),
        };
        let mut reader = ImageReader::with_format(Cursor::new(&bytes), format);
        let mut limits = Limits::default();
        limits.max_image_width = Some(32_768);
        limits.max_image_height = Some(32_768);
        reader.limits(limits);
        let decode_error = |_| problem("图片读取失败，文件可能已损坏或尺寸过大");
        let mut decoder = reader.into_decoder().map_err(decode_error)?;
        let (width, height) = decoder.dimensions();
        if width == 0 || height == 0 || u64::from(width) * u64::from(height) > MAX_PIXELS {
            return Err(problem("图片像素过多，请选择不超过 3200 万像素的图片"));
        }
        let orientation = decoder.orientation().map_err(decode_error)?;
        let image = DynamicImage::from_decoder(decoder).map_err(decode_error)?;
        let dpi = match format {
            ImageFormat::Png => png_dpi(&bytes),
            _ => jpeg_dpi(&bytes),
        }
        .unwrap_or((FALLBACK_DPI, FALLBACK_DPI));
        let encoding = if format == ImageFormat::Jpeg {
            // 解码检查完成，嵌入时使用原始 JPEG 码流，保留其压缩质量。
            ImageEncoding::Jpeg(bytes)
        } else {
            let mut bgra = image.into_rgba8().into_raw();
            for pixel in bgra.as_chunks_mut::<4>().0 {
                pixel.swap(0, 2);
            }
            ImageEncoding::Bgra(bgra)
        };
        // 只写文件名，避免把源图片在本机的路径写进 PDF。
        let name: String = name
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or_default()
            .chars()
            .filter(|c| !c.is_control())
            .take(180)
            .collect();
        Ok(Self {
            name,
            width,
            height,
            dpi,
            orientation,
            encoding,
        })
    }

    pub(crate) fn build(
        mut self,
        kind: ImageKind,
        page: &Page<'_>,
        geometry: PageGeometry,
        at: (f32, f32),
    ) -> Result<DetachedObject, BuildError> {
        if !at.0.is_finite() || !at.1.is_finite() {
            return Err(BuildError::Parameter(problem("图片位置不合法")));
        }
        let display_to_user = geometry
            .display_matrix()
            .and_then(Matrix::inverse)
            .ok_or(pdfium_sys::Error::PageObject)?;
        let (mut width, mut height) = if kind == ImageKind::Image {
            (
                self.width as f32 * 72.0 / self.dpi.0,
                self.height as f32 * 72.0 / self.dpi.1,
            )
        } else {
            (self.width as f32, self.height as f32)
        };
        if matches!(
            self.orientation,
            Orientation::Rotate90
                | Orientation::Rotate270
                | Orientation::Rotate90FlipH
                | Orientation::Rotate270FlipH
        ) {
            std::mem::swap(&mut width, &mut height);
        }
        if let Some(default_width) = kind.default_width() {
            height *= default_width / width;
            width = default_width;
        }
        let scale = 1.0_f32
            .min(geometry.width / width)
            .min(geometry.height / height);
        let point = |u, v| {
            let (x, y) = oriented_point(self.orientation, u, v);
            display_to_user.apply(at.0 + x * width * scale, at.1 + y * height * scale)
        };
        let (e, f) = point(0.0, 0.0);
        let (x, y) = point(1.0, 0.0);
        let (u, v) = point(0.0, 1.0);
        let object = match &mut self.encoding {
            ImageEncoding::Bgra(pixels) => page.image_from_bgra(self.width, self.height, pixels)?,
            ImageEncoding::Jpeg(bytes) => page.image_from_jpeg(bytes)?,
        };
        let live = object.as_object();
        live.set_matrix(Matrix {
            a: x - e,
            b: y - f,
            c: u - e,
            d: v - f,
            e,
            f,
        })?;
        live.add_string_mark(
            page.document(),
            MARK,
            &[("name", &self.name), ("kind", kind.name())],
        )?;
        if kind != ImageKind::Image {
            live.set_multiply_blend();
            set_opacity(page.document(), &live, MARK_OPACITY)?;
        }
        Ok(object)
    }
}

/// 读出置入图片的显示名、像素尺寸和当前较低的方向分辨率。
#[derive(Debug, Clone, PartialEq)]
pub struct ImageInfo {
    pub kind: ImageKind,
    pub name: String,
    pub pixel_width: u32,
    pub pixel_height: u32,
    pub dpi: f32,
    pub opacity: Option<f32>,
}

impl ImageInfo {
    pub(crate) fn read(object: &PageObject<'_>) -> Option<Self> {
        let name = object.mark_string(MARK, "name")?;
        let kind = object
            .mark_string(MARK, "kind")
            .as_deref()
            .and_then(ImageKind::parse)
            .unwrap_or_default();
        let (pixel_width, pixel_height) = object.image_pixel_size()?;
        let matrix = object.matrix()?;
        let dpi = (pixel_width as f32 * 72.0 / matrix.a.hypot(matrix.b))
            .min(pixel_height as f32 * 72.0 / matrix.c.hypot(matrix.d));
        if !dpi.is_finite() {
            return None;
        }
        Some(Self {
            kind,
            name,
            pixel_width,
            pixel_height,
            dpi,
            opacity: (kind != ImageKind::Image).then(|| {
                object
                    .mark_string(MARK, "opacity")
                    .and_then(|value| value.parse().ok())
                    .filter(|value| OPACITY_RANGE.contains(value))
                    .unwrap_or(MARK_OPACITY)
            }),
        })
    }
}

pub(crate) fn check_opacity(opacity: f32) -> Result<(), ComponentProblem> {
    if OPACITY_RANGE.contains(&opacity) {
        Ok(())
    } else {
        Err(ComponentProblem {
            key: "opacity",
            message: "印章或签名的不透明度应在 30%–100% 之间".to_owned(),
        })
    }
}

/// 设图片印章、签名的不透明度：画面上用填充的 alpha，同时记进 `/MagImage`。
/// 文件重新打开之后 PDFium 不给图片对象的填充色，不透明度只能从标记里读回来。
pub(crate) fn set_opacity(
    doc: &Document<'_>,
    object: &PageObject<'_>,
    opacity: f32,
) -> pdfium_sys::Result<()> {
    object.set_fill_color(Rgba {
        r: 0,
        g: 0,
        b: 0,
        a: (opacity.clamp(0.0, 1.0) * 255.0).round() as u8,
    })?;
    object.set_mark_string(doc, MARK, "opacity", &opacity.to_string())
}

fn problem(message: &str) -> ComponentProblem {
    ComponentProblem {
        key: "image",
        message: message.to_owned(),
    }
}

/// 图片 XObject 的坐标 y 向上，页面显示坐标 y 向下。
fn oriented_point(orientation: Orientation, x: f32, y: f32) -> (f32, f32) {
    match orientation {
        Orientation::NoTransforms => (x, 1.0 - y),
        Orientation::FlipHorizontal => (1.0 - x, 1.0 - y),
        Orientation::Rotate180 => (1.0 - x, y),
        Orientation::FlipVertical => (x, y),
        Orientation::Rotate90FlipH => (1.0 - y, x),
        Orientation::Rotate90 => (y, x),
        Orientation::Rotate270FlipH => (y, 1.0 - x),
        Orientation::Rotate270 => (1.0 - y, 1.0 - x),
    }
}

fn png_dpi(bytes: &[u8]) -> Option<(f32, f32)> {
    let mut chunks = bytes.get(8..)?;
    while let Some(header) = chunks.first_chunk::<8>() {
        let length = u32::from_be_bytes(header[..4].try_into().ok()?) as usize;
        let tag = &header[4..];
        if tag == b"IDAT" {
            break;
        }
        let end = length.checked_add(8)?;
        if tag == b"pHYs" && length == 9 {
            let data = chunks.get(8..end)?;
            let x = u32::from_be_bytes(data[..4].try_into().ok()?) as f32;
            let y = u32::from_be_bytes(data[4..8].try_into().ok()?) as f32;
            return (data[8] == 1 && x > 0.0 && y > 0.0).then_some((x * 0.0254, y * 0.0254));
        }
        chunks = chunks.get(end.checked_add(4)?..)?;
    }
    None
}

fn jpeg_dpi(bytes: &[u8]) -> Option<(f32, f32)> {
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
        let length = u16::from_be_bytes(*rest.first_chunk::<2>()?) as usize;
        if length < 2 {
            break;
        }
        let data = rest.get(2..length)?;
        if marker == 0xe0 && data.starts_with(b"JFIF\0") && data.len() >= 12 {
            let factor = match data[7] {
                1 => 1.0,
                2 => 2.54,
                _ => return None,
            };
            let x = u16::from_be_bytes([data[8], data[9]]) as f32 * factor;
            let y = u16::from_be_bytes([data[10], data[11]]) as f32 * factor;
            return (x > 0.0 && y > 0.0).then_some((x, y));
        }
        segments = rest.get(length..)?;
    }
    None
}
