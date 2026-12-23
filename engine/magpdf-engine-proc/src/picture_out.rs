//! 位图写成图片文件：导出图片（[`crate::export`]）和导出原图（`obj.exportImage`）用同一套 PNG 编码。

use std::io::{self, Write};
use std::path::Path;

use magpdf_engine::edit::OriginalData;
use pdfium_sys::Bitmap;

use crate::output_file::write_file;

/// 写导出的原图：JPEG 字节原样写，像素编成 PNG。和别的结果文件一样，写完整了才换成目标名。
pub fn write_original(target: &Path, data: OriginalData) -> io::Result<()> {
    write_file(target, true, |out| match data {
        OriginalData::Jpeg(bytes) => out.write_all(&bytes),
        OriginalData::Pixels(mut bitmap) => write_png(&mut bitmap, None, out),
    })
}

/// 位图（BGRA）编成 PNG 写出去。像素就地换成要写的排列，不另开一大块内存。`dpi` 给了就记进 pHYs。
pub fn write_png(bitmap: &mut Bitmap, dpi: Option<u32>, out: &mut impl Write) -> io::Result<()> {
    let (width, height) = (bitmap.width(), bitmap.height());
    let color = png_color(bitmap);
    let data = pack(bitmap, color);
    let mut encoder = png::Encoder::new(out, width, height);
    encoder.set_color(color);
    encoder.set_depth(png::BitDepth::Eight);
    // pHYs 按每米多少点记
    if let Some(dpi) = dpi {
        let per_meter = (f64::from(dpi) / 0.0254).round() as u32;
        encoder.set_pixel_dims(Some(png::PixelDimensions {
            xppu: per_meter,
            yppu: per_meter,
            unit: png::Unit::Meter,
        }));
    }
    encoder.set_compression(png::Compression::Default);
    encoder.set_adaptive_filter(png::AdaptiveFilterType::Adaptive);
    let mut writer = encoder.write_header().map_err(png_error)?;
    writer.write_image_data(data).map_err(png_error)?;
    writer.finish().map_err(png_error)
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
pub fn pack(bitmap: &mut Bitmap, color: png::ColorType) -> &[u8] {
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

#[cfg(test)]
mod tests {
    use super::*;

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
}
