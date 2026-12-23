//! 导出原图（《接口协议》12.3 `obj.imageSource`、`obj.exportImage`）：取文件里那张图本身，像素不缩放、朝向照文件
//! 里存的，裁掉、剪掉的部分也在里面。只读：不改文档、版本号和撤销记录。
//!
//! - JPEG 原样取：图像流最后一层是 DCTDecode、外面至多套几种无损的，没有蒙版和 `/Decode`，颜色空间是灰度或 RGB
//!   一类，JPEG 自己也对得上（[`raw_jpeg`]）。字节从单独导出的这一页里读：PDFium 存盘时不动带过滤器的流，和打开的
//!   文件里一个样。
//! - 其余的画成位图（写 PNG 的是调用方）：在导出的那一页上另写一份内容流，页面和图的像素一样大，只画这张图，剪切、
//!   不透明度、混合模式都不带，按 1:1 画出来（[`page_of_its_own`]）。
//! - 页面内容解释不下去的（比如有定不了界的内联图像），改在第二份解析的原对象上画（[`Session::draw_in_place`]）。
//!
//! 裁剪对话框的预览图（`obj.imageCrop`）也画在这样单独拼的一页上，按预览要的大小画。

use magpdf_content::PdfDocument;
use magpdf_content::content::parser::name_decode;
use magpdf_content::map::{Detail, MappedObject, ObjKind, PageMap};
use magpdf_content::pdf::lexer::Lexer;
use magpdf_content::pdf::object::{PdfDict, PdfObject, PdfStreamRef};
use magpdf_content::pdf::pages::PageInfo;
use magpdf_content::pdf::{IncrementalWriter, apply_filter_chain, format_real};
use magpdf_ipc::messages::{EXPORT_MAX_PIXELS, ExportFormat, ImageSource};
use pdfium_sys::{
    Bitmap, ClipPoint, Document, Matrix, ObjectKind, PageSurface, PixelRect, RenderFlags, Rgba,
    render_rect_in_strips,
};

use super::{Clip, UnitRect, argument, read_clip, retarget_clip, unit_tolerance};
use crate::edit::{EditError, KEPT_PAGES, ObjectId, Result, Session};
use crate::image_component::SeamPart;

/// 画原图时分条，每条最多这么多像素（和导出图片一样）。
const STRIP_PIXELS: u32 = 8_000_000;
const UNREADABLE: &str = "这张图读不出来，不能导出原图";
const UNDECODABLE: &str = "这张图的数据解不开，不能导出原图";

#[cfg(test)]
thread_local! {
    /// 退到原对象上画了几次：测试查正常的页走的是单独那一页。
    static FALLBACKS: std::cell::Cell<u32> = const { std::cell::Cell::new(0) };
}

/// `obj.exportImage` 要写进文件的东西。
#[derive(Debug, Clone)]
pub enum OriginalData {
    /// 文件里的 JPEG 字节，原样写。
    Jpeg(Vec<u8>),
    /// 画出来的像素（BGRA，透明处透明），大小就是图的像素数：写成 PNG。
    Pixels(Bitmap),
}

/// 要导出的那张图。
struct Picture {
    page: usize,
    z: usize,
    matrix: Matrix,
    /// 图自己的像素数。
    pixels: (u32, u32),
    /// 被文字剪着。
    by_text: bool,
    /// 页面上只露出一部分。
    cropped: bool,
}

impl Picture {
    fn source(&self, jpeg: bool) -> ImageSource {
        ImageSource {
            format: if jpeg {
                ExportFormat::Jpeg
            } else {
                ExportFormat::Png
            },
            width: self.pixels.0,
            height: self.pixels.1,
            cropped: self.cropped.then_some(true),
        }
    }
}

impl Session<'_> {
    /// `obj.imageSource`：这张图导出来是什么格式、多大、页面上是不是只露出一部分。只读。
    pub fn image_source(&mut self, id: ObjectId) -> Result<ImageSource> {
        let picture = self.picture(id)?;
        let jpeg = self
            .parse_page(picture.page)?
            .and_then(|(pdf, info, map)| raw_jpeg(&pdf, &info, &map, &picture));
        Ok(picture.source(jpeg.is_some()))
    }

    /// `obj.exportImage` 要写的内容。`format` 是 `obj.imageSource` 说过的，现在不是了（图换过）就不做。
    pub fn original_image(
        &mut self,
        id: ObjectId,
        format: ExportFormat,
    ) -> Result<(ImageSource, OriginalData)> {
        let picture = self.picture(id)?;
        let parsed = self.parse_page(picture.page)?;
        let jpeg = parsed
            .as_ref()
            .and_then(|(pdf, info, map)| raw_jpeg(pdf, info, map, &picture));
        let source = picture.source(jpeg.is_some());
        if source.format != format {
            return Err(argument("图片已经换过，请重新导出"));
        }
        let data = match jpeg {
            Some(bytes) => OriginalData::Jpeg(bytes),
            None => OriginalData::Pixels(self.picture_pixels(&picture, parsed)?),
        };
        Ok((source, data))
    }

    /// 认出要导出的图，做不了的在这里报错：不是图、骑缝章的分片、太大。锁定的、只能叠加内容的页上的照样能导出。
    fn picture(&mut self, id: ObjectId) -> Result<Picture> {
        self.doc.release_pages(KEPT_PAGES);
        let (page, z) = self.locate(id)?;
        {
            let page_obj = self.doc.keep_page(page)?;
            let object = page_obj.object(z).ok_or(EditError::NoObject(id))?;
            if object.kind() != ObjectKind::Image {
                return Err(argument("请选择一张图片"));
            }
            if SeamPart::read(&object).is_some() {
                return Err(argument("骑缝章的分片不能单独导出"));
            }
        }
        let by_text = self.clip_stays(&[id])?.contains(&id);
        let page_obj = self.doc.keep_page(page)?;
        let object = page_obj.object(z).ok_or(EditError::NoObject(id))?;
        let (width, height) = object
            .image_pixel_size()
            .ok_or_else(|| argument(UNREADABLE))?;
        if u64::from(width) * u64::from(height) > u64::from(EXPORT_MAX_PIXELS) {
            return Err(argument(format!(
                "这张图太大（{width} × {height} 像素），不能导出"
            )));
        }
        let matrix = object.matrix().ok_or(pdfium_sys::Error::PageObject)?;
        Ok(Picture {
            page,
            z,
            matrix,
            pixels: (width, height),
            by_text,
            cropped: by_text || partly_hidden(&object.clip_paths(), matrix),
        })
    }

    /// 画出原图的像素：优先在单独的一页上按 1:1 画，页面内容解释不下去时在原对象的第二份解析上画。
    fn picture_pixels(
        &self,
        picture: &Picture,
        parsed: Option<(PdfDocument, PageInfo, PageMap)>,
    ) -> Result<Bitmap> {
        if let Some((pdf, info, map)) = parsed {
            let fill = self
                .doc
                .keep_page(picture.page)?
                .object(picture.z)
                .and_then(|object| object.fill_color());
            let (width, height) = picture.pixels;
            let whole = Matrix {
                a: width as f32,
                b: 0.0,
                c: 0.0,
                d: height as f32,
                e: 0.0,
                f: 0.0,
            };
            if let Some(bytes) =
                page_of_its_own(pdf, &info, &map, picture.z, picture.pixels, whole, fill)
                && let Some(bitmap) = self.render_alone(bytes, picture.pixels, picture.pixels)?
            {
                return Ok(bitmap);
            }
        }
        self.draw_in_place(picture)
    }

    /// 画 [`page_of_its_own`] 做的那一页，页面 `width`×`height`。打开以后对不上（不是恰好一张 `pixels` 这么大的图、
    /// 页面大小不对）时返回 `None`。
    pub(super) fn render_alone(
        &self,
        bytes: Vec<u8>,
        (width, height): (u32, u32),
        pixels: (u32, u32),
    ) -> Result<Option<Bitmap>> {
        let Ok(alone) = Document::load_bytes(self.lib, bytes, None) else {
            return Ok(None);
        };
        let Ok(page) = alone.load_page(0) else {
            return Ok(None);
        };
        let Some(object) = page
            .object(0)
            .filter(|object| page.object_count() == 1 && object.image_pixel_size() == Some(pixels))
        else {
            return Ok(None);
        };
        if (page.width(), page.height()) != (width as f32, height as f32) {
            return Ok(None);
        }
        let surface = PageSurface { width, height };
        let whole = PixelRect {
            x: 0,
            y: 0,
            width,
            height,
        };
        let bitmap =
            render_rect_in_strips(&page, surface, whole, RenderFlags::NONE, 0, STRIP_PIXELS)?;
        if blank(&bitmap) && !object.image_decodes() {
            return Err(argument(UNDECODABLE));
        }
        Ok(Some(bitmap))
    }

    /// 在第二份解析的原对象上画：矩阵摆成一个像素对一个像素、正着放，不透明度去掉。剪切只认和图平行的矩形（放大到
    /// 包住整张图），别的形状、被文字剪着的画不出整张，报错。
    fn draw_in_place(&self, picture: &Picture) -> Result<Bitmap> {
        #[cfg(test)]
        FALLBACKS.set(FALLBACKS.get() + 1);
        if picture.by_text {
            return Err(argument(UNREADABLE));
        }
        let fresh = self.doc.load_page(picture.page)?;
        let object = fresh
            .object(picture.z)
            .filter(|object| object.kind() == ObjectKind::Image)
            .ok_or_else(|| argument(UNREADABLE))?;
        match read_clip(&object, picture.matrix) {
            Clip::None => {}
            Clip::Rect(from) => {
                let everything = UnitRect::FULL.grown((10.0, 10.0));
                retarget_clip(&object, picture.matrix, from.frame(), everything.frame())
                    .ok_or_else(|| argument(UNREADABLE))?;
            }
            Clip::Other(_) => return Err(argument(UNREADABLE)),
        }
        let fill = object.fill_color().unwrap_or(Rgba {
            r: 0,
            g: 0,
            b: 0,
            a: 255,
        });
        object.set_fill_color(Rgba { a: 255, ..fill })?;
        let (width, height) = picture.pixels;
        object.set_matrix(Matrix {
            a: width as f32,
            b: 0.0,
            c: 0.0,
            d: height as f32,
            e: 0.0,
            f: 0.0,
        })?;
        let bitmap = object.rendered_image(&fresh)?;
        // 这里画不出名字式颜色空间的图（不带页面资源），空白的一律当读不出来
        if (bitmap.width(), bitmap.height()) != (width, height)
            || (blank(&bitmap) && !object.image_decodes())
        {
            return Err(argument(UNREADABLE));
        }
        Ok(bitmap)
    }
}

/// 整张都是全透明的。
fn blank(bitmap: &Bitmap) -> bool {
    (0..bitmap.height()).all(|y| {
        bitmap
            .row(y)
            .as_chunks::<4>()
            .0
            .iter()
            .all(|pixel| pixel[3] == 0)
    })
}

/// 页面上只露出一部分：有一条剪切路径没把整张图包住。
fn partly_hidden(paths: &[Vec<ClipPoint>], matrix: Matrix) -> bool {
    if paths.is_empty() {
        return false;
    }
    let Some(to_unit) = matrix.inverse() else {
        return true;
    };
    let tolerance = unit_tolerance(matrix);
    !paths
        .iter()
        .all(|path| holds_image(path, to_unit, tolerance))
}

/// 这条剪切路径是个凸四边形、图的四个角都在里面（在边上差 `tolerance` 也算）。别的形状一律当没包住。
fn holds_image(path: &[ClipPoint], to_unit: Matrix, (du, dv): (f32, f32)) -> bool {
    let Some((first, rest)) = path.split_first() else {
        return false;
    };
    if !first.starts || rest.iter().any(|point| point.starts || point.curve) {
        return false;
    }
    let near = |a: (f32, f32), b: (f32, f32)| (a.0 - b.0).abs() <= du && (a.1 - b.1).abs() <= dv;
    let mut corners: Vec<(f32, f32)> = path.iter().map(|p| to_unit.apply(p.x, p.y)).collect();
    // 重复的点、画回起点的那一段不算
    corners.dedup_by(|a, b| near(*a, *b));
    if corners.len() > 1 && near(corners[0], corners[corners.len() - 1]) {
        corners.pop();
    }
    if corners.len() != 4 {
        return false;
    }
    let cross = |o: (f32, f32), a: (f32, f32), b: (f32, f32)| {
        (a.0 - o.0) * (b.1 - o.1) - (a.1 - o.1) * (b.0 - o.0)
    };
    let corner = |i: usize| corners[i % 4];
    let turn = cross(corner(0), corner(1), corner(2)).signum();
    let convex = (0..4).all(|i| cross(corner(i), corner(i + 1), corner(i + 2)) * turn > 0.0);
    let tolerance = du.max(dv);
    convex
        && (0..4).all(|i| {
            let (a, b) = (corner(i), corner(i + 1));
            let length = (b.0 - a.0).hypot(b.1 - a.1);
            [(0.0, 0.0), (1.0, 0.0), (1.0, 1.0), (0.0, 1.0)]
                .into_iter()
                .all(|c| cross(a, b, c) * turn >= -tolerance * length)
        })
}

/// 页面内容里第 `z` 个对象，是图像时。
fn image_at(map: &PageMap, z: usize) -> Option<&MappedObject> {
    map.objects
        .get(z)
        .filter(|object| object.kind == ObjKind::Image)
}

/// `/名字 Do` 画的那个图像 XObject：对象号和内容。名字照页面资源找。
fn xobject_of(
    pdf: &PdfDocument,
    info: &PageInfo,
    data: &[u8],
    object: &MappedObject,
) -> Option<(u32, PdfStreamRef)> {
    let mut lexer = Lexer::new(data.get(object.op_operands..object.op.start)?);
    let mut name = None;
    loop {
        let (word, _) = lexer.next_word();
        if word.is_empty() {
            break;
        }
        if let Some(raw) = word.strip_prefix(b"/") {
            name = Some(name_decode(raw));
        }
    }
    let holder = pdf.deref(info.resources.as_ref()?.get(b"XObject")?)?;
    let &PdfObject::Ref(number, _) = holder.as_dict()?.get(&name?)? else {
        return None;
    };
    match pdf.object(number)? {
        PdfObject::Stream(stream) => Some((number, stream)),
        _ => None,
    }
}

/// 能原样取的 JPEG 字节；要画成 PNG 的返回 `None`。读不出、看不懂的一律算不能原样取。
fn raw_jpeg(
    pdf: &PdfDocument,
    info: &PageInfo,
    map: &PageMap,
    picture: &Picture,
) -> Option<Vec<u8>> {
    let object = image_at(map, picture.z)?;
    // 内联图像带 DCTDecode 的页面解释不下去，到不了这里
    if matches!(&object.detail, Detail::Image(image) if image.inline) {
        return None;
    }
    let (_, stream) = xobject_of(pdf, info, &map.content.data, object)?;
    jpeg_stream(pdf, info.resources.as_ref()?, &stream, picture.pixels)
}

fn jpeg_stream(
    pdf: &PdfDocument,
    resources: &PdfDict,
    stream: &PdfStreamRef,
    (width, height): (u32, u32),
) -> Option<Vec<u8>> {
    let dict = &stream.dict;
    let get = |key: &[u8]| pdf.resolve_or_none(dict.get(key));
    if matches!(get(b"ImageMask"), Some(PdfObject::Bool(true)))
        || get(b"SMask").is_some()
        || get(b"Mask").is_some()
    {
        return None;
    }
    let int = |key: &[u8]| get(key).and_then(|value| value.as_int());
    if int(b"Width") != Some(i64::from(width))
        || int(b"Height") != Some(i64::from(height))
        || int(b"BitsPerComponent") != Some(8)
    {
        return None;
    }
    let components = color_components(pdf, resources, dict.get(b"ColorSpace")?, 0)?;
    if let Some(decode) = get(b"Decode")
        && !is_default_range(pdf, &decode, components)
    {
        return None;
    }
    let mut filters = filter_chain(pdf, dict)?;
    let (last, parms) = filters.pop()?;
    if !matches!(last.as_slice(), b"DCTDecode" | b"DCT") {
        return None;
    }
    let mut data = stream.data.clone();
    for (name, parms) in filters {
        if !matches!(
            name.as_slice(),
            b"FlateDecode"
                | b"Fl"
                | b"ASCII85Decode"
                | b"A85"
                | b"ASCIIHexDecode"
                | b"AHx"
                | b"RunLengthDecode"
                | b"RL"
        ) {
            return None;
        }
        data = apply_filter_chain(&data, Some(&PdfObject::Name(name)), parms.as_ref()).ok()?;
    }
    let jpeg = JpegHeader::read(&data)?;
    if jpeg.size != (width, height) || jpeg.components != components {
        return None;
    }
    // PDF 里写明不做颜色变换、单独打开时看图软件却会做的：颜色和页面上不一样
    let untransformed = parms
        .as_ref()
        .and_then(PdfObject::as_dict)
        .and_then(|parms| parms.get(b"ColorTransform"))
        .and_then(|value| pdf.deref(value))
        .and_then(|value| value.as_int())
        == Some(0);
    if components == 3 && untransformed && !jpeg.adobe && !jpeg.rgb_ids {
        return None;
    }
    Some(data)
}

/// 图像流的过滤器，按解开的先后，每个带着自己的参数。写法对不上 PDFium 读法的返回 `None`。
fn filter_chain(pdf: &PdfDocument, dict: &PdfDict) -> Option<Vec<(Vec<u8>, Option<PdfObject>)>> {
    let parms = pdf.resolve_or_none(dict.get(b"DecodeParms"));
    match pdf.resolve_or_none(dict.get(b"Filter"))? {
        PdfObject::Name(name) => Some(vec![(name, parms)]),
        PdfObject::Array(items) => items
            .iter()
            .enumerate()
            .map(|(i, item)| {
                let PdfObject::Name(name) = pdf.deref(item)? else {
                    return None;
                };
                let parm = parms
                    .as_ref()
                    .and_then(PdfObject::as_array)
                    .and_then(|parms| parms.get(i))
                    .and_then(|parm| pdf.deref(parm));
                Some((name, parm))
            })
            .collect(),
        _ => None,
    }
}

/// 灰度一类（1 个分量）还是 RGB 一类（3 个）：DeviceGray/RGB、CalGray/RGB、ICCBased，和页面资源里指到这几种的名字。
/// 别的（CMYK、索引、专色……）返回 `None`。
fn color_components(
    pdf: &PdfDocument,
    resources: &PdfDict,
    space: &PdfObject,
    depth: u8,
) -> Option<u8> {
    match pdf.deref(space)? {
        PdfObject::Name(name) => match name.as_slice() {
            b"DeviceGray" | b"G" => Some(1),
            b"DeviceRGB" | b"RGB" => Some(3),
            _ if depth == 0 => {
                let spaces = pdf.deref(resources.get(b"ColorSpace")?)?;
                color_components(pdf, resources, spaces.as_dict()?.get(&name)?, 1)
            }
            _ => None,
        },
        PdfObject::Array(items) => {
            let PdfObject::Name(family) = pdf.deref(items.first()?)? else {
                return None;
            };
            match family.as_slice() {
                b"CalGray" => Some(1),
                b"CalRGB" => Some(3),
                b"ICCBased" => {
                    let PdfObject::Stream(profile) = pdf.deref(items.get(1)?)? else {
                        return None;
                    };
                    let count = pdf.deref(profile.dict.get(b"N")?)?.as_int()?;
                    let count = u8::try_from(count).ok().filter(|n| matches!(n, 1 | 3))?;
                    match pdf.resolve_or_none(profile.dict.get(b"Range")) {
                        Some(range) if !is_default_range(pdf, &range, count) => None,
                        _ => Some(count),
                    }
                }
                _ => None,
            }
        }
        _ => None,
    }
}

/// 是不是每个分量一对 `0 1`：和默认值一样的 `/Decode`、ICC 的 `/Range`。
fn is_default_range(pdf: &PdfDocument, range: &PdfObject, components: u8) -> bool {
    range.as_array().is_some_and(|items| {
        items.len() == 2 * usize::from(components)
            && items.iter().enumerate().all(|(i, item)| {
                pdf.deref(item)
                    .and_then(|value| value.as_f64())
                    .is_some_and(|value| value == if i % 2 == 0 { 0.0 } else { 1.0 })
            })
    })
}

/// JPEG 头里和能不能原样取有关的几项。
#[derive(Debug, PartialEq)]
struct JpegHeader {
    size: (u32, u32),
    components: u8,
    /// 带 Adobe 标记。
    adobe: bool,
    /// 三个分量的编号是 R、G、B，又没有 JFIF 标记：看图软件当 RGB，不做颜色变换。
    rgb_ids: bool,
}

impl JpegHeader {
    /// 开头、结尾的标记都在（结尾后面只许有补的空白和 0），8 位、基线或渐进（哈夫曼）编码；别的返回 `None`。
    fn read(data: &[u8]) -> Option<Self> {
        if !data.starts_with(&[0xFF, 0xD8]) {
            return None;
        }
        let end = data
            .iter()
            .rposition(|byte| !matches!(byte, 0 | b' ' | b'\r' | b'\n'))?;
        if !data[..=end].ends_with(&[0xFF, 0xD9]) {
            return None;
        }
        let (mut at, mut adobe, mut jfif) = (2, false, false);
        loop {
            if *data.get(at)? != 0xFF {
                return None;
            }
            let marker = *data.get(at + 1)?;
            match marker {
                // 标记前面补的 FF
                0xFF => {
                    at += 1;
                    continue;
                }
                // 不带长度的标记
                0x01 | 0xD0..=0xD8 => {
                    at += 2;
                    continue;
                }
                // 到了扫描数据、结尾还没见到帧头
                0x00 | 0xD9 | 0xDA => return None,
                _ => {}
            }
            let length = usize::from(u16::from_be_bytes([*data.get(at + 2)?, *data.get(at + 3)?]));
            // 长度算上它自己的两个字节
            let segment = data.get(at + 4..at + 2 + length)?;
            match marker {
                0xC0..=0xC2 => {
                    let [8, h1, h2, w1, w2, count, ref parts @ ..] = *segment else {
                        return None;
                    };
                    if parts.len() < 3 * usize::from(count) {
                        return None;
                    }
                    let ids = parts.as_chunks::<3>().0.iter().map(|part| part[0]);
                    return Some(Self {
                        size: (
                            u32::from(u16::from_be_bytes([w1, w2])),
                            u32::from(u16::from_be_bytes([h1, h2])),
                        ),
                        components: count,
                        adobe,
                        rgb_ids: !jfif && ids.eq(*b"RGB"),
                    });
                }
                // 无损、差分、算术编码：很多看图软件打不开
                0xC3 | 0xC5..=0xC7 | 0xC9..=0xCB | 0xCD..=0xCF => return None,
                0xE0 => jfif |= segment.starts_with(b"JFIF\0"),
                0xEE => adobe |= segment.starts_with(b"Adobe"),
                _ => {}
            }
            at += 2 + length;
        }
    }
}

/// 在 `pdf`（单独导出的这一页）上另写一页：页面 `size` 大，只画第 `z` 个对象那张图，图的单位方块按 `matrix` 放到
/// 页面上。内联图像、`/名字 Do` 照原来的字节写，单色蒙版先按原来的次序设好填充色。对不上号时返回 `None`。
pub(super) fn page_of_its_own(
    pdf: PdfDocument,
    info: &PageInfo,
    map: &PageMap,
    z: usize,
    (width, height): (u32, u32),
    matrix: Matrix,
    fill: Option<Rgba>,
) -> Option<Vec<u8>> {
    let object = image_at(map, z)?;
    let Detail::Image(image) = &object.detail else {
        return None;
    };
    // 页面字典直接写在页树里的不好换
    if info.number == 0 {
        return None;
    }
    let data = &map.content.data;
    let mut content = b"q\n".to_vec();
    if image.mask {
        if object.fill.overflow {
            // 设色的操作符太多、没记全：用 PDFium 读到的颜色
            if let Some(Rgba { r, g, b, .. }) = fill {
                let real = |v: u8| format_real(f64::from(v) / 255.0);
                let line = format!("{} {} {} rg\n", real(r), real(g), real(b));
                content.extend_from_slice(line.as_bytes());
            }
        } else {
            for range in &object.fill.ops {
                content.extend_from_slice(data.get(range.clone())?);
                content.push(b'\n');
            }
        }
    }
    let Matrix { a, b, c, d, e, f } = matrix;
    let cm = [a, b, c, d, e, f].map(|value| format_real(f64::from(value)));
    content.extend_from_slice(format!("{} cm\n", cm.join(" ")).as_bytes());
    let drawn = if image.inline {
        object.op.clone()
    } else {
        object.op_operands..object.op.end
    };
    content.extend_from_slice(data.get(drawn)?);
    content.extend_from_slice(b"\nQ");

    let xobject = if image.inline {
        None
    } else {
        Some(xobject_of(&pdf, info, data, object)?)
    };
    let mut writer = IncrementalWriter::new(&pdf);
    let contents = writer.add(PdfObject::Stream(PdfStreamRef {
        dict: PdfDict::new(),
        data: content,
        span: (0, 0),
    }));
    let mut page = info.dict.clone();
    for key in [
        &b"CropBox"[..],
        b"Rotate",
        b"Annots",
        b"BleedBox",
        b"TrimBox",
        b"ArtBox",
        b"UserUnit",
        b"Group",
        b"AA",
    ] {
        page.remove(key);
    }
    let size = [0, 0, i64::from(width), i64::from(height)].map(PdfObject::Int);
    page.set(b"MediaBox", PdfObject::Array(size.to_vec()));
    page.set(b"Contents", PdfObject::Ref(contents, 0));
    page.set(
        b"Resources",
        PdfObject::Dict(info.resources.clone().unwrap_or_default()),
    );
    writer.replace(info.number, PdfObject::Dict(page)).ok()?;
    // 放在隐藏图层里的图照样导出
    if let Some((number, mut stream)) = xobject
        && stream.dict.get(b"OC").is_some()
    {
        stream.dict.remove(b"OC");
        writer.replace(number, PdfObject::Stream(stream)).ok()?;
    }
    writer.finish().ok()
}

#[cfg(test)]
mod tests;
