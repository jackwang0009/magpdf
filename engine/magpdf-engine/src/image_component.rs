//! 置入 PNG 或 JPEG 图片、印章与签名图像。图像数据保存在页面对象里。

use std::io::Cursor;

use image::metadata::Orientation;
use image::{DynamicImage, ImageDecoder, ImageFormat, ImageReader, Limits};
use pdfium_sys::{
    DetachedObject, Document, Matrix, ObjectKind, Page, PageGeometry, PageObject, Rgba,
};

use crate::component::{BuildError, ComponentProblem, PT_PER_MM};

pub(crate) const MARK: &str = "MagImage";
/// 骑缝章分片的组标识和“第几片/共几片”，和《文件私有数据格式规范》4.2 的 `/GID`、`/Part` 同名，
/// 写在图片印章已有的 `/MagImage` 标记里。
pub(crate) const MARK_GROUP: &str = "GID";
pub(crate) const MARK_PART: &str = "Part";
const FALLBACK_DPI: f32 = 150.0;
const MAX_PIXELS: u64 = 32_000_000;
const MARK_OPACITY: f32 = 0.95;
const OPACITY_RANGE: std::ops::RangeInclusive<f32> = 0.3..=1.0;
/// 组标识最长多少个字符：自己盖的是 16 个，别的软件写的也不会长到哪里去，太长的当作不是分片。
const GROUP_MAX_LEN: usize = 64;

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

/// 解出来的图片，像素还没有按 EXIF 方向转。
pub(crate) struct Decoded {
    pub(crate) format: ImageFormat,
    pub(crate) width: u32,
    pub(crate) height: u32,
    pub(crate) orientation: Orientation,
    pub(crate) image: DynamicImage,
}

/// 图片读不进来的原因。
pub(crate) enum DecodeError {
    /// 不是 PNG 或 JPEG。
    Format,
    /// 文件坏了，或者解码要的内存超过上限。
    Damaged,
    /// 像素数超过给的上限。
    TooLarge,
}

/// 读 PNG 或 JPEG：格式、尺寸上限（边长、总像素 `max_pixels`）都在这里查，置入图片、骑缝章、套打底图用同一套。
pub(crate) fn decode_pixels(bytes: &[u8], max_pixels: u64) -> Result<Decoded, DecodeError> {
    let format = match image::guess_format(bytes) {
        Ok(format @ (ImageFormat::Png | ImageFormat::Jpeg)) => format,
        _ => return Err(DecodeError::Format),
    };
    let mut reader = ImageReader::with_format(Cursor::new(bytes), format);
    let mut limits = Limits::default();
    limits.max_image_width = Some(32_768);
    limits.max_image_height = Some(32_768);
    reader.limits(limits);
    let decode_error = |_| DecodeError::Damaged;
    let mut decoder = reader.into_decoder().map_err(decode_error)?;
    let (width, height) = decoder.dimensions();
    if width == 0 || height == 0 || u64::from(width) * u64::from(height) > max_pixels {
        return Err(DecodeError::TooLarge);
    }
    let orientation = decoder.orientation().map_err(decode_error)?;
    let image = DynamicImage::from_decoder(decoder).map_err(decode_error)?;
    Ok(Decoded {
        format,
        width,
        height,
        orientation,
        image,
    })
}

/// 置入图片、骑缝章用的上限和说法。
fn decode_for_placing(bytes: &[u8]) -> Result<Decoded, ComponentProblem> {
    decode_pixels(bytes, MAX_PIXELS).map_err(|error| {
        problem(match error {
            DecodeError::Format => "请选择 PNG 或 JPEG 图片",
            DecodeError::Damaged => "图片读取失败，文件可能已损坏或尺寸过大",
            DecodeError::TooLarge => "图片像素过多，请选择不超过 3200 万像素的图片",
        })
    })
}

/// RGBA 像素换成 PDFium 要的 BGRA（R、B 对调）。
pub(crate) fn bgra_pixels(image: DynamicImage) -> Vec<u8> {
    let mut bgra = image.into_rgba8().into_raw();
    for pixel in bgra.as_chunks_mut::<4>().0 {
        pixel.swap(0, 2);
    }
    bgra
}

/// 只写文件名，避免把源图片在本机的路径写进 PDF。
fn display_name(name: &str) -> String {
    name.rsplit(['/', '\\'])
        .next()
        .unwrap_or_default()
        .chars()
        .filter(|c| !c.is_control())
        .take(180)
        .collect()
}

impl ImageAsset {
    pub fn decode(name: &str, bytes: Vec<u8>) -> Result<Self, ComponentProblem> {
        let Decoded {
            format,
            width,
            height,
            orientation,
            image,
        } = decode_for_placing(&bytes)?;
        let dpi = match format {
            ImageFormat::Png => png_dpi(&bytes),
            _ => jpeg_dpi(&bytes),
        }
        .unwrap_or((FALLBACK_DPI, FALLBACK_DPI));
        let encoding = if format == ImageFormat::Jpeg {
            // 解码检查完成，嵌入时使用原始 JPEG 码流，保留其压缩质量。
            ImageEncoding::Jpeg(bytes)
        } else {
            ImageEncoding::Bgra(bgra_pixels(image))
        };
        Ok(Self {
            name: display_name(name),
            width,
            height,
            dpi,
            orientation,
            encoding,
        })
    }

    /// 文件名（不带路径），写进 `/MagImage` 标记的那个。
    pub(crate) fn name(&self) -> &str {
        &self.name
    }

    /// 按拍摄方向转正以后的宽、高，只有两者的比例有意义（照置入时的算法：图片按两个方向的分辨率，印章、
    /// 签名按像素）。
    pub(crate) fn upright_size(&self, kind: ImageKind) -> (f32, f32) {
        let (width, height) = if kind == ImageKind::Image {
            (
                self.width as f32 / self.dpi.0,
                self.height as f32 / self.dpi.1,
            )
        } else {
            (self.width as f32, self.height as f32)
        };
        if turned(self.orientation) {
            (height, width)
        } else {
            (width, height)
        }
    }

    /// 图像 XObject 的单位坐标（y 向上）到按拍摄方向转正以后的画面坐标（左上角原点、y 向下，0–1）。
    pub(crate) fn orientation_matrix(&self) -> Matrix {
        let (e, f) = oriented_point(self.orientation, 0.0, 0.0);
        let (x, y) = oriented_point(self.orientation, 1.0, 0.0);
        let (u, v) = oriented_point(self.orientation, 0.0, 1.0);
        Matrix {
            a: x - e,
            b: y - f,
            c: u - e,
            d: v - f,
            e,
            f,
        }
    }

    /// 新建一个装着这张图的图像对象，还没插进页面。
    pub(crate) fn new_object(&mut self, page: &Page<'_>) -> pdfium_sys::Result<DetachedObject> {
        match &mut self.encoding {
            ImageEncoding::Bgra(pixels) => page.image_from_bgra(self.width, self.height, pixels),
            ImageEncoding::Jpeg(bytes) => page.image_from_jpeg(bytes),
        }
    }

    /// 把图像对象里的图换成这一张。对象的图像不能和别的对象共用（[`PageObject::set_image_bgra`]）。
    pub(crate) fn load_into(&mut self, object: &PageObject<'_>) -> pdfium_sys::Result<()> {
        match &mut self.encoding {
            ImageEncoding::Bgra(pixels) => object.set_image_bgra(self.width, self.height, pixels),
            ImageEncoding::Jpeg(bytes) => object.set_image_jpeg(bytes),
        }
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
        if turned(self.orientation) {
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
        let object = self.new_object(page)?;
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

/// 骑缝章盖在页面的哪一边（按页面显示出来的方向）。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum SeamEdge {
    #[default]
    Right,
    Left,
}

/// 骑缝章一片的身份：同一次盖的各片共用 `group`；`index` 是第几个页的那一片（1 起，按盖的时候页的先后，
/// 和盖在左边还是右边无关），`count` 是一共几片。写在图片对象的 `/MagImage` 标记里（键 `GID`、`Part`，
/// `Part` 的值是 `index/count`），存盘重开后读得回来。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SeamPart {
    pub group: String,
    pub index: u32,
    pub count: u32,
}

impl SeamPart {
    /// 图片对象是骑缝章的一片时读出它的身份。只认印章（`kind` 是 `seal`）；组标识不是 ASCII、空的、太长，
    /// 或者 `Part` 写得不对（不是 `i/n`、`i` 不在 1 到 `n` 之间）的，当作不是分片。
    pub(crate) fn read(object: &PageObject<'_>) -> Option<Self> {
        if object.kind() != ObjectKind::Image {
            return None;
        }
        let kind = object.mark_string(MARK, "kind")?;
        if ImageKind::parse(&kind) != Some(ImageKind::Seal) {
            return None;
        }
        let group = object.mark_string(MARK, MARK_GROUP)?;
        if group.is_empty() || group.len() > GROUP_MAX_LEN || !group.is_ascii() {
            return None;
        }
        let part = object.mark_string(MARK, MARK_PART)?;
        let (index, count) = part.split_once('/')?;
        let (index, count): (u32, u32) = (index.parse().ok()?, count.parse().ok()?);
        (1..=count).contains(&index).then_some(Self {
            group,
            index,
            count,
        })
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
    /// 是骑缝章的一片时有。
    pub seam: Option<SeamPart>,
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
            seam: SeamPart::read(object),
        })
    }
}

/// 骑缝章用的印章图片：像素已经解出来、按 EXIF 方向转正了，等着按页数切成竖条（见 `edit` 里的
/// `Session::place_seam_seal`）。PNG 的透明通道保留；JPEG 解码之后和 PNG 一样切，每一条都存成没有损失的位图，
/// 所以各条拼起来和解码出来的原图逐像素一样。
pub struct SealPicture {
    name: String,
    width: u32,
    height: u32,
    /// RGBA8，按行从上往下排，行与行之间没有空隙。
    rgba: Vec<u8>,
}

impl std::fmt::Debug for SealPicture {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SealPicture")
            .field("name", &self.name)
            .field("width", &self.width)
            .field("height", &self.height)
            .finish_non_exhaustive()
    }
}

/// 一片在页面上摆的位置：页面显示坐标里（左上角为原点，y 向下）的矩形，单位 pt。
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct StripRect {
    pub left: f32,
    pub top: f32,
    pub width: f32,
    pub height: f32,
}

impl SealPicture {
    pub fn decode(name: &str, bytes: &[u8]) -> Result<Self, ComponentProblem> {
        let Decoded {
            mut image,
            orientation,
            ..
        } = decode_for_placing(bytes)?;
        image.apply_orientation(orientation);
        let (width, height) = (image.width(), image.height());
        Ok(Self {
            name: display_name(name),
            width,
            height,
            rgba: image.into_rgba8().into_raw(),
        })
    }

    /// 图片的像素宽（已经按 EXIF 方向转正）。
    pub fn width(&self) -> u32 {
        self.width
    }

    /// 图片的像素高（已经按 EXIF 方向转正）。
    pub fn height(&self) -> u32 {
        self.height
    }

    /// 第 `index` 条（0 起，一共 `count` 条）占图片的哪几列，左闭右开：图片按像素宽度等分，
    /// 边界四舍五入（正好一半的进一位）。图片宽不少于 `count` 时每一条至少有一列。
    pub fn strip_columns(&self, count: usize, index: usize) -> (u32, u32) {
        strip_columns(self.width, count, index)
    }

    /// 第 `from..to` 列的像素，BGRA、按行从上往下排：PDFium 要的样子。
    fn strip_bgra(&self, from: u32, to: u32) -> Vec<u8> {
        let (from, to, width) = (from as usize, to as usize, self.width as usize);
        let mut bgra = Vec::with_capacity(to.saturating_sub(from) * self.height as usize * 4);
        for row in self.rgba.chunks_exact(width * 4) {
            let Some(columns) = row.get(from * 4..to * 4) else {
                continue;
            };
            for pixel in columns.as_chunks::<4>().0 {
                bgra.extend_from_slice(&[pixel[2], pixel[1], pixel[0], pixel[3]]);
            }
        }
        bgra
    }

    /// 做出骑缝章的一片：切下 `columns`（左闭右开的像素列）这一段，铺满显示坐标里的 `rect`。
    /// 和印章一样正片叠底、不透明度 0.95，标记里记名字、`kind`（`seal`）和这一片的身份。
    /// 位置用页面的显示矩阵，转过方向的页、可见区域不从原点开始的页也是按看到的样子摆；
    /// 和 `ImageAsset::build` 不同，这里不会为了放进页面把图缩小，摆多大就多大。
    pub(crate) fn build_strip(
        &self,
        page: &Page<'_>,
        geometry: PageGeometry,
        columns: (u32, u32),
        rect: StripRect,
        part: &SeamPart,
    ) -> Result<DetachedObject, BuildError> {
        let display_to_user = geometry
            .display_matrix()
            .and_then(Matrix::inverse)
            .ok_or(pdfium_sys::Error::PageObject)?;
        // 图片的坐标 y 向上，页面显示坐标 y 向下；像素已经按 EXIF 方向转正，不用再转。
        let point = |u: f32, v: f32| {
            display_to_user.apply(
                rect.left + u * rect.width,
                rect.top + (1.0 - v) * rect.height,
            )
        };
        let (e, f) = point(0.0, 0.0);
        let (x, y) = point(1.0, 0.0);
        let (u, v) = point(0.0, 1.0);
        let mut pixels = self.strip_bgra(columns.0, columns.1);
        let object = page.image_from_bgra(columns.1 - columns.0, self.height, &mut pixels)?;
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
            &[
                ("name", &self.name),
                ("kind", ImageKind::Seal.name()),
                (MARK_GROUP, &part.group),
                (MARK_PART, &format!("{}/{}", part.index, part.count)),
            ],
        )?;
        live.set_multiply_blend();
        set_opacity(page.document(), &live, MARK_OPACITY)?;
        Ok(object)
    }
}

/// 把宽 `pixel_width` 像素的图片等分成 `count` 条，第 `index` 条（0 起）占的列：左闭右开，
/// 边界是 `round(i·W/n)`，用整数算，正好一半的进一位。
fn strip_columns(pixel_width: u32, count: usize, index: usize) -> (u32, u32) {
    let count = count.max(1);
    let boundary = |i: usize| {
        let scaled = 2 * i as u64 * u64::from(pixel_width) + count as u64;
        u32::try_from(scaled / (2 * count as u64)).unwrap_or(u32::MAX)
    };
    (boundary(index), boundary(index + 1))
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

/// 换图以后：`/MagImage` 里的文件名换成新的，原来没有标记的加一层（算图片），种类、不透明度照旧。整层重写，
/// 不改原来那一份：标记的参数可能和撤销备份、同一段标记内容里的别的对象共用。
pub(crate) fn rename_mark(
    doc: &Document<'_>,
    object: &PageObject<'_>,
    name: &str,
) -> pdfium_sys::Result<()> {
    let kind = object
        .mark_string(MARK, "kind")
        .unwrap_or_else(|| ImageKind::Image.name().to_owned());
    let opacity = object.mark_string(MARK, "opacity");
    object.remove_mark(MARK)?;
    let mut params = vec![("name", name), ("kind", kind.as_str())];
    if let Some(opacity) = &opacity {
        params.push(("opacity", opacity));
    }
    object.add_string_mark(doc, MARK, &params)
}

/// 拍摄方向要不要把宽高对调。
fn turned(orientation: Orientation) -> bool {
    matches!(
        orientation,
        Orientation::Rotate90
            | Orientation::Rotate270
            | Orientation::Rotate90FlipH
            | Orientation::Rotate270FlipH
    )
}

/// 图片 XObject 的坐标 y 向上，页面显示坐标 y 向下。
pub(crate) fn oriented_point(orientation: Orientation, x: f32, y: f32) -> (f32, f32) {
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

pub(crate) fn png_dpi(bytes: &[u8]) -> Option<(f32, f32)> {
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

pub(crate) fn jpeg_dpi(bytes: &[u8]) -> Option<(f32, f32)> {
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

#[cfg(test)]
mod tests {
    use image::{
        ExtendedColorType, ImageEncoder, RgbaImage,
        codecs::{jpeg::JpegEncoder, png::PngEncoder},
    };

    use super::{SealPicture, strip_columns};

    /// 宽 `width`、高 `height` 的图：每个像素的颜色都不一样，有全透明的、半透明的、不透明的。
    fn picture(width: u32, height: u32) -> SealPicture {
        let mut rgba = Vec::new();
        for row in 0..height {
            for column in 0..width {
                let seed = column * 31 + row * 17;
                rgba.extend_from_slice(&[
                    (seed * 7 + 3) as u8,
                    (seed * 13 + 5) as u8,
                    (seed * 29 + 11) as u8,
                    match column % 4 {
                        0 => 0,
                        1 => 128,
                        _ => 255,
                    },
                ]);
            }
        }
        SealPicture {
            name: "t.png".to_owned(),
            width,
            height,
            rgba,
        }
    }

    /// 切的规则：第 `i` 条的边界是 `round(i·W/n)`，正好一半的进一位。这里用浮点另算一遍来对。
    #[test]
    fn strip_columns_follow_the_rounding_rule() {
        for width in 1..=300_u32 {
            for count in 1..=width.min(60) as usize {
                let edge = |i: usize| (i as f64 * f64::from(width) / count as f64).round() as u32;
                let mut next = 0;
                for strip in 0..count {
                    let (from, to) = strip_columns(width, count, strip);
                    assert_eq!(
                        (from, to),
                        (edge(strip), edge(strip + 1)),
                        "宽 {width} 切 {count} 条的第 {strip} 条"
                    );
                    assert_eq!(from, next, "宽 {width} 切 {count} 条：各条要接得上");
                    assert!(to > from, "宽 {width} 切 {count} 条：每条至少一列");
                    next = to;
                }
                assert_eq!(next, width, "宽 {width} 切 {count} 条：合起来是整张图");
            }
        }
        // 正好一半的进一位：宽 5 分两条，边界在 2.5，进到 3
        assert_eq!(strip_columns(5, 2, 0), (0, 3));
        assert_eq!(strip_columns(5, 2, 1), (3, 5));
        // 64 列分三条：21.33 → 21，42.67 → 43
        assert_eq!(strip_columns(64, 3, 0), (0, 21));
        assert_eq!(strip_columns(64, 3, 1), (21, 43));
        assert_eq!(strip_columns(64, 3, 2), (43, 64));
        // 宽度比条数还小的，没有“每条至少一列”可言：不 panic，边界还是单调的
        let (from, to) = strip_columns(3, 5, 4);
        assert!(from <= to && to == 3);
    }

    /// 各条的像素拼起来和原图逐像素、逐通道一样，透明通道也是：每一条是原图的整列，不多不少，没有重叠，
    /// 红蓝两个通道只是换了位置（PDFium 要 BGRA）。
    #[test]
    fn the_strips_put_back_together_are_the_picture_pixel_for_pixel() {
        for (width, height) in [(1_u32, 1_u32), (2, 3), (7, 5), (37, 4), (64, 32), (100, 1)] {
            let picture = picture(width, height);
            let mut bgra = picture.rgba.clone();
            for pixel in bgra.as_chunks_mut::<4>().0 {
                pixel.swap(0, 2);
            }
            for count in 1..=width as usize {
                let mut rebuilt = vec![0_u8; bgra.len()];
                let mut next = 0;
                for strip in 0..count {
                    let (from, to) = picture.strip_columns(count, strip);
                    assert_eq!(from, next, "{width}×{height} 切 {count} 条");
                    next = to;
                    let columns = (to - from) as usize;
                    let pixels = picture.strip_bgra(from, to);
                    assert_eq!(pixels.len(), columns * height as usize * 4);
                    for row in 0..height as usize {
                        let target = (row * width as usize + from as usize) * 4;
                        rebuilt[target..target + columns * 4]
                            .copy_from_slice(&pixels[row * columns * 4..(row + 1) * columns * 4]);
                    }
                }
                assert_eq!(next, width);
                assert_eq!(rebuilt, bgra, "{width}×{height} 切 {count} 条拼回去");
            }
        }
    }

    fn png_of(image: &RgbaImage) -> Vec<u8> {
        let mut png = Vec::new();
        PngEncoder::new(&mut png)
            .write_image(
                image,
                image.width(),
                image.height(),
                ExtendedColorType::Rgba8,
            )
            .unwrap();
        png
    }

    /// PNG 的透明通道一个值都不丢（包括完全透明的像素底下的颜色）；JPEG 没有透明通道，解出来是不透明的；
    /// 不是 PNG、JPEG 的和太宽的拒绝，错误和置入图片一样是 `image`。
    #[test]
    fn decoding_keeps_the_alpha_channel_and_refuses_what_placing_an_image_refuses() {
        let source = RgbaImage::from_fn(9, 4, |x, y| {
            image::Rgba([
                (x * 20) as u8,
                (y * 50) as u8,
                (x * y) as u8,
                [0, 1, 128, 254, 255][(x as usize + y as usize) % 5],
            ])
        });
        let decoded = SealPicture::decode("dir/sub\\印章.png", &png_of(&source)).unwrap();
        assert_eq!((decoded.width(), decoded.height()), (9, 4));
        assert_eq!(decoded.rgba, source.as_raw().as_slice());
        assert_eq!(decoded.name, "印章.png", "只留文件名");

        let rgb: Vec<u8> = source.pixels().flat_map(|p| [p[0], p[1], p[2]]).collect();
        let mut jpeg = Vec::new();
        JpegEncoder::new_with_quality(&mut jpeg, 90)
            .encode(&rgb, 9, 4, ExtendedColorType::Rgb8)
            .unwrap();
        let from_jpeg = SealPicture::decode("a.jpg", &jpeg).unwrap();
        assert_eq!((from_jpeg.width(), from_jpeg.height()), (9, 4));
        assert!(
            from_jpeg
                .rgba
                .as_chunks::<4>()
                .0
                .iter()
                .all(|pixel| pixel[3] == 255)
        );

        for bytes in [&b"not an image"[..], &[][..], &png_of(&source)[..20]] {
            assert_eq!(
                SealPicture::decode("x.png", bytes).unwrap_err().key,
                "image"
            );
        }
        let too_wide = RgbaImage::new(32_769, 1);
        assert_eq!(
            SealPicture::decode("wide.png", &png_of(&too_wide))
                .unwrap_err()
                .key,
            "image"
        );
    }
}
