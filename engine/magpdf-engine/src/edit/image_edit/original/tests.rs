use image::codecs::jpeg::JpegEncoder;
use magpdf_content::pdf::encode_flate;
use magpdf_ipc::messages::ExportFormat;
use pdfium_sys::Bitmap;

use super::super::tests::{
    PLACED, XOBJECT, build_pdf, hex, image, live, pdf, quadrant_pixels, quadrants, stream, summary,
    with_session, without_id,
};
use super::*;
use crate::image_component::{ImageAsset, ImageKind};

const PNG: ExportFormat = ExportFormat::Png;
const JPEG: ExportFormat = ExportFormat::Jpeg;

/// 页面上第一张图的编号。
fn image_id(session: &mut Session<'_>) -> ObjectId {
    session
        .objects(0)
        .unwrap()
        .iter()
        .find(|object| object.kind == ObjectKind::Image)
        .unwrap()
        .id
}

/// 问格式、照那个格式取。两次说的要一样。
fn exported(session: &mut Session<'_>, id: ObjectId) -> (ImageSource, OriginalData) {
    let source = session.image_source(id).unwrap();
    let (again, data) = session.original_image(id, source.format).unwrap();
    assert_eq!(source, again);
    (source, data)
}

/// 页面上第一张图导出的像素，应当是 PNG，在单独的一页上画出来（不是退到原对象上画的）。
fn pixels(session: &mut Session<'_>) -> (ImageSource, Bitmap) {
    let id = image_id(session);
    let found = exported(session, id);
    assert_eq!(FALLBACKS.get(), 0);
    match found {
        (source, OriginalData::Pixels(bitmap)) => (source, bitmap),
        (source, OriginalData::Jpeg(_)) => panic!("应当画成 PNG：{source:?}"),
    }
}

fn jpeg_bytes(session: &mut Session<'_>) -> (ImageSource, Vec<u8>) {
    let id = image_id(session);
    match exported(session, id) {
        (source, OriginalData::Jpeg(bytes)) => (source, bytes),
        (source, OriginalData::Pixels(_)) => panic!("应当原样取：{source:?}"),
    }
}

fn argument_error<T: std::fmt::Debug>(result: Result<T>) -> String {
    match result.unwrap_err() {
        EditError::Argument(message) => message,
        other => panic!("{other}"),
    }
}

/// `width`×`height` 的 RGB 像素，相邻的都不一样。
fn pattern(width: u32, height: u32) -> Vec<u8> {
    (0..height)
        .flat_map(|y| {
            (0..width).flat_map(move |x| {
                [
                    (x % 256) as u8,
                    (y * 5 % 256) as u8,
                    ((x * 7 + y * 13) % 251) as u8,
                ]
            })
        })
        .collect()
}

/// 不透明、像素照 `rgb` 的位图。
fn assert_rgb(bitmap: &Bitmap, rgb: &[u8], width: u32, height: u32, what: &str) {
    assert_eq!((bitmap.width(), bitmap.height()), (width, height), "{what}");
    for y in 0..height {
        let expected: Vec<u8> = rgb[(y * width * 3) as usize..((y + 1) * width * 3) as usize]
            .as_chunks::<3>()
            .0
            .iter()
            .flat_map(|p| [p[2], p[1], p[0], 255])
            .collect();
        let row = &bitmap.row(y)[..(width * 4) as usize];
        if row != expected {
            let x = (0..width as usize)
                .find(|&x| row[x * 4..x * 4 + 4] != expected[x * 4..x * 4 + 4])
                .unwrap();
            panic!(
                "{what}：({x}, {y}) 是 {:?}，应当是 {:?}",
                &row[x * 4..x * 4 + 4],
                &expected[x * 4..x * 4 + 4]
            );
        }
    }
}

fn flate_image(dict: &str, data: &[u8]) -> Vec<u8> {
    stream(
        &format!("/Type /XObject /Subtype /Image {dict} /Filter /FlateDecode"),
        &encode_flate(data),
    )
}

#[test]
fn every_pixel_comes_out_as_stored() {
    let (width, height) = (251, 97);
    let data = pattern(width, height);
    let dict = "/Width 251 /Height 97 /ColorSpace /DeviceRGB /BitsPerComponent 8";
    for (matrix, page, extra) in [
        ("100 0 0 100 50 50", "", ""),
        ("0 80 -40 0 120 60", "", ""),
        ("60 35 -20 35 100 40", "", ""),
        ("-100 0 0 -50 150 150", "", ""),
        ("1.3 0 0 0.5 10 10", "", ""),
        ("251 0 0 97 -30 -20", "", "/Interpolate true"),
        ("90 0 0 40 30 30", "/Rotate 90 /CropBox [20 20 180 180]", ""),
    ] {
        let content = format!("q {matrix} cm /Im0 Do Q");
        let object = flate_image(&format!("{dict} {extra}"), &data);
        with_session(pdf(page, XOBJECT, &[object], &[&content]), |_, session| {
            let (source, bitmap) = pixels(session);
            assert_eq!(
                source,
                ImageSource {
                    format: PNG,
                    width,
                    height,
                    cropped: None
                }
            );
            assert_rgb(&bitmap, &data, width, height, matrix);
        });
    }
}

#[test]
fn a_huge_picture_is_not_smoothed() {
    // 解开超过 PDFium 的 kHugeImageSize（6000 万字节）时它改用双线性；1:1 画应当还是一个像素对一个像素
    let (width, height) = (5000u32, 4100u32);
    let rows: Vec<Vec<u8>> = (0..7u32)
        .map(|k| {
            (0..width)
                .flat_map(|x| {
                    let checker = if (x + k) % 2 == 0 { 0 } else { 255 };
                    [(x % 251) as u8, (k * 36) as u8, checker]
                })
                .collect()
        })
        .collect();
    let data: Vec<u8> = (0..height)
        .flat_map(|y| rows[(y % 7) as usize].iter().copied())
        .collect();
    let object = stream(
        "/Type /XObject /Subtype /Image /Width 5000 /Height 4100 /ColorSpace /DeviceRGB \
         /BitsPerComponent 8",
        &data,
    );
    with_session(pdf("", XOBJECT, &[object], &[PLACED]), |_, session| {
        let (_, bitmap) = pixels(session);
        assert_eq!((bitmap.width(), bitmap.height()), (width, height));
        let expected: Vec<Vec<u8>> = rows
            .iter()
            .map(|row| {
                row.as_chunks::<3>()
                    .0
                    .iter()
                    .flat_map(|p| [p[2], p[1], p[0], 255])
                    .collect()
            })
            .collect();
        for y in 0..height {
            assert!(
                bitmap.row(y)[..(width * 4) as usize] == expected[(y % 7) as usize][..],
                "第 {y} 行不一样"
            );
        }
    });
}

/// `width`×`height` 的灰度软蒙版。
fn soft_mask(width: u32, height: u32, values: &[u8]) -> Vec<u8> {
    image(
        &format!("/Width {width} /Height {height} /ColorSpace /DeviceGray /BitsPerComponent 8"),
        values,
    )
}

#[test]
fn masks_of_other_sizes_color_keys_and_stencils() {
    let rgb = [200, 10, 20, 30, 210, 40, 50, 60, 220, 90, 90, 90];
    let dict = "/Width 4 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 8 /SMask 5 0 R";
    // 一样大：颜色原样（不预乘），不透明度照蒙版
    let mask = soft_mask(4, 1, &[0, 77, 180, 255]);
    let objects = [image(dict, &rgb), mask];
    with_session(pdf("", XOBJECT, &objects, &[PLACED]), |_, session| {
        let (source, bitmap) = pixels(session);
        assert_eq!((source.width, source.height), (4, 1));
        for (x, alpha) in [(1, 77), (2, 180), (3, 255)] {
            let p = &rgb[x * 3..x * 3 + 3];
            assert_eq!(bitmap.pixel(x as u32, 0), [p[2], p[1], p[0], alpha], "{x}");
        }
        assert_eq!(bitmap.pixel(0, 0)[3], 0);
    });
    // 蒙版比图大、比图小：导出的大小照图
    for (w, h, values) in [
        (8, 2, [0, 0, 0, 0, 255, 255, 255, 255].repeat(2)),
        (2, 1, vec![0, 255]),
    ] {
        let objects = [image(dict, &rgb), soft_mask(w, h, &values)];
        with_session(pdf("", XOBJECT, &objects, &[PLACED]), |_, session| {
            let (source, bitmap) = pixels(session);
            assert_eq!((source.width, source.height), (4, 1));
            assert_eq!(bitmap.pixel(0, 0)[3], 0, "{w}");
            assert_eq!(bitmap.pixel(3, 0), [90, 90, 90, 255], "{w}");
        });
    }
    // 颜色键：红的地方看不见
    let keyed = image(
        "/Width 2 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Mask [250 255 0 5 0 5]",
        &[255, 0, 0, 0, 0, 255],
    );
    with_session(pdf("", XOBJECT, &[keyed], &[PLACED]), |_, session| {
        let (_, bitmap) = pixels(session);
        assert_eq!(bitmap.pixel(0, 0)[3], 0);
        assert_eq!(bitmap.pixel(1, 0), [255, 0, 0, 255]);
    });
    // 单色蒙版按现在的填充色画，不算不透明度；颜色空间按页面资源里的名字
    let stencil = image(
        "/Width 2 /Height 1 /ImageMask true /BitsPerComponent 1",
        &[0b0100_0000],
    );
    let resources = "/XObject << /Im0 4 0 R >> /ColorSpace << /CS0 /DeviceRGB >> \
                     /ExtGState << /G0 << /ca 0.3 >> >>";
    for fill in ["0 1 0 rg", "/CS0 cs 0 1 0 scn", "/G0 gs 0 1 0 rg"] {
        let content = format!("q {fill} 100 0 0 100 50 50 cm /Im0 Do Q");
        let object = stencil.clone();
        with_session(pdf("", resources, &[object], &[&content]), |_, session| {
            let (_, bitmap) = pixels(session);
            assert_eq!(bitmap.pixel(0, 0), [0, 255, 0, 255], "{fill}");
            assert_eq!(bitmap.pixel(1, 0)[3], 0, "{fill}");
        });
    }
}

#[test]
fn decode_arrays_indexes_and_sixteen_bits() {
    let inverted = image(
        "/Width 2 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8 /Decode [1 0]",
        &[0, 200],
    );
    with_session(pdf("", XOBJECT, &[inverted], &[PLACED]), |_, session| {
        let (_, bitmap) = pixels(session);
        assert_eq!(bitmap.pixel(0, 0), [255, 255, 255, 255]);
        assert_eq!(bitmap.pixel(1, 0), [55, 55, 55, 255]);
    });
    let indexed = image(
        "/Width 2 /Height 1 /ColorSpace /CS0 /BitsPerComponent 8",
        &[1, 0],
    );
    let resources = "/XObject << /Im0 4 0 R >> \
                     /ColorSpace << /CS0 [/Indexed /DeviceRGB 1 <FF0000 0000FF>] >>";
    with_session(pdf("", resources, &[indexed], &[PLACED]), |_, session| {
        let (_, bitmap) = pixels(session);
        assert_eq!(bitmap.pixel(0, 0), [255, 0, 0, 255]);
        assert_eq!(bitmap.pixel(1, 0), [0, 0, 255, 255]);
    });
    let deep = image(
        "/Width 1 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 16",
        &[0xFF, 0xFF, 0x00, 0x00, 0x80, 0x80],
    );
    with_session(pdf("", XOBJECT, &[deep], &[PLACED]), |_, session| {
        let (_, bitmap) = pixels(session);
        assert_eq!(bitmap.pixel(0, 0), [128, 0, 255, 255]);
    });
}

/// 最小的 ICC v2 矩阵配置文件：sRGB 的三原色（D50 适配值），传递函数是线性的。
fn linear_icc() -> Vec<u8> {
    let fixed = |v: f64| ((v * 65536.0).round() as i32).to_be_bytes();
    let xyz = |values: [f64; 3]| {
        let mut tag = b"XYZ \0\0\0\0".to_vec();
        for value in values {
            tag.extend(fixed(value));
        }
        tag
    };
    // 一个点的曲线是 gamma 值（8.8 定点），这里是 1.0
    let curve = b"curv\0\0\0\0\0\0\0\x01\x01\0\0\0".to_vec();
    let tags: [(&[u8], Vec<u8>); 7] = [
        (b"wtpt", xyz([0.9642, 1.0, 0.8249])),
        (b"rXYZ", xyz([0.4361, 0.2225, 0.0139])),
        (b"gXYZ", xyz([0.3851, 0.7169, 0.0971])),
        (b"bXYZ", xyz([0.1431, 0.0606, 0.7141])),
        (b"rTRC", curve.clone()),
        (b"gTRC", curve.clone()),
        (b"bTRC", curve),
    ];
    let mut profile = vec![0u8; 128];
    profile[8..12].copy_from_slice(&[2, 0x40, 0, 0]);
    profile[12..16].copy_from_slice(b"mntr");
    profile[16..20].copy_from_slice(b"RGB ");
    profile[20..24].copy_from_slice(b"XYZ ");
    profile[36..40].copy_from_slice(b"acsp");
    for (i, value) in [0.9642, 1.0, 0.8249].into_iter().enumerate() {
        profile[68 + i * 4..72 + i * 4].copy_from_slice(&fixed(value));
    }
    profile.extend((tags.len() as u32).to_be_bytes());
    let mut offset = 128 + 4 + 12 * tags.len();
    for (signature, tag) in &tags {
        profile.extend_from_slice(signature);
        profile.extend((offset as u32).to_be_bytes());
        profile.extend((tag.len() as u32).to_be_bytes());
        offset += tag.len();
    }
    for (_, tag) in &tags {
        profile.extend_from_slice(tag);
    }
    let length = profile.len() as u32;
    profile[..4].copy_from_slice(&length.to_be_bytes());
    profile
}

#[test]
fn other_color_spaces_come_out_as_they_look_on_the_page() {
    let function = "<< /FunctionType 2 /Domain [0 1] /C0 [0 0 0 0] /C1 [0.9 0.2 0 0.1] /N 1 >>";
    let resources = format!(
        "/XObject << /Im0 4 0 R >> /ColorSpace << \
         /Lab [/Lab << /WhitePoint [0.9505 1 1.089] /Range [-128 127 -128 127] >>] \
         /Spot [/Separation /PANTONE /DeviceCMYK {function}] \
         /ICC [/ICCBased 5 0 R] >>"
    );
    let profile = stream("/N 3", &linear_icc());
    for (space, pixel_data) in [
        ("/DeviceCMYK", vec![200, 40, 0, 10, 0, 180, 250, 0]),
        ("/Lab", vec![150, 200, 40, 90, 100, 160]),
        ("/Spot", vec![255, 120]),
        ("/ICC", vec![128, 64, 200, 20, 250, 128]),
    ] {
        let object = image(
            &format!("/Width 2 /Height 1 /ColorSpace {space} /BitsPerComponent 8"),
            &pixel_data,
        );
        // 一个像素 1 pt：页面上 (10, 189)、(11, 189) 就是这两个像素
        let content = "q 2 0 0 1 10 10 cm /Im0 Do Q";
        let bytes = pdf("", &resources, &[object, profile.clone()], &[content]);
        with_session(bytes, |_, session| {
            let page = live(session);
            let (source, bitmap) = pixels(session);
            assert_eq!(source.format, PNG);
            for x in 0..2 {
                assert_eq!(bitmap.pixel(x, 0), page.pixel(10 + x, 189), "{space} {x}");
            }
            if space == "/ICC" {
                // 线性的配置文件会把中间调提亮：没照它换色的话还是原来的数
                assert!(bitmap.pixel(0, 0)[2] > 160, "{:?}", bitmap.pixel(0, 0));
            }
        });
    }
}

fn jpeg(width: u32, height: u32, gray: bool) -> Vec<u8> {
    let mut bytes = Vec::new();
    let mut encoder = JpegEncoder::new_with_quality(&mut bytes, 85);
    let pixel = |x: u32, y: u32| [(x * 6) as u8, (y * 8) as u8, ((x + y) * 3) as u8];
    if gray {
        let picture =
            image::GrayImage::from_fn(width, height, |x, y| image::Luma([pixel(x, y)[0]]));
        encoder.encode_image(&picture).unwrap();
    } else {
        let picture = image::RgbImage::from_fn(width, height, |x, y| image::Rgb(pixel(x, y)));
        encoder.encode_image(&picture).unwrap();
    }
    bytes
}

fn ascii85(data: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    for chunk in data.chunks(4) {
        let mut word = [0u8; 4];
        word[..chunk.len()].copy_from_slice(chunk);
        let mut value = u32::from_be_bytes(word);
        let mut digits = [0u8; 5];
        for digit in digits.iter_mut().rev() {
            *digit = b'!' + (value % 85) as u8;
            value /= 85;
        }
        out.extend_from_slice(&digits[..chunk.len() + 1]);
    }
    out.extend_from_slice(b"~>");
    out
}

fn run_length(data: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    for chunk in data.chunks(128) {
        out.push((chunk.len() - 1) as u8);
        out.extend_from_slice(chunk);
    }
    out.push(128);
    out
}

/// 一张 40×30 的 JPEG 图像对象：`dict` 是另外的键，`data` 是过滤器外面那层字节。
fn jpeg_object(dict: &str, data: &[u8]) -> Vec<u8> {
    stream(
        &format!("/Type /XObject /Subtype /Image /Width 40 /Height 30 /BitsPerComponent 8 {dict}"),
        data,
    )
}

const JPEG_RESOURCES: &str = "/XObject << /Im0 4 0 R >> /ColorSpace << /CS0 /DeviceRGB >>";

#[test]
fn jpegs_come_out_byte_for_byte() {
    let color = jpeg(40, 30, false);
    let gray = jpeg(40, 30, true);
    let icc = stream("/N 3", &linear_icc());
    let rgb = "/ColorSpace /DeviceRGB";
    let cases: Vec<(&str, String, Vec<u8>, &Vec<u8>)> = vec![
        (
            "直接",
            format!("{rgb} /Filter /DCTDecode"),
            color.clone(),
            &color,
        ),
        (
            "数组",
            format!("{rgb} /Filter [/DCTDecode]"),
            color.clone(),
            &color,
        ),
        (
            "灰度",
            "/ColorSpace /DeviceGray /Filter /DCTDecode /DecodeParms << /ColorTransform 0 >>"
                .to_owned(),
            gray.clone(),
            &gray,
        ),
        (
            "按名字",
            "/ColorSpace /CS0 /Filter /DCTDecode /Decode [0 1 0 1 0 1]".to_owned(),
            color.clone(),
            &color,
        ),
        (
            "CalRGB",
            "/ColorSpace [/CalRGB << /WhitePoint [0.95 1 1.089] >>] /Filter /DCTDecode".to_owned(),
            color.clone(),
            &color,
        ),
        (
            "ICC",
            "/ColorSpace [/ICCBased 5 0 R] /Filter /DCTDecode".to_owned(),
            color.clone(),
            &color,
        ),
        (
            "Flate",
            format!("{rgb} /Filter [/FlateDecode /DCTDecode]"),
            encode_flate(&color),
            &color,
        ),
        (
            "Hex",
            format!("{rgb} /Filter [/ASCIIHexDecode /DCTDecode]"),
            format!("{}>", hex(&color)).into_bytes(),
            &color,
        ),
        (
            "A85+RL",
            format!("{rgb} /Filter [/ASCII85Decode /RunLengthDecode /DCTDecode]"),
            ascii85(&run_length(&color)),
            &color,
        ),
    ];
    for (name, dict, data, expected) in cases {
        let objects = [jpeg_object(&dict, &data), icc.clone()];
        with_session(
            pdf("", JPEG_RESOURCES, &objects, &[PLACED]),
            |_, session| {
                let (source, bytes) = jpeg_bytes(session);
                assert_eq!(
                    source,
                    ImageSource {
                        format: JPEG,
                        width: 40,
                        height: 30,
                        cropped: None
                    },
                    "{name}"
                );
                assert!(bytes == *expected, "{name}");
            },
        );
    }
    // 裁过的也是整张原样
    let content = "q 60 60 30 30 re W n q 100 0 0 100 50 50 cm /Im0 Do Q Q";
    let object = jpeg_object(&format!("{rgb} /Filter /DCTDecode"), &color);
    with_session(pdf("", XOBJECT, &[object], &[content]), |_, session| {
        let (source, bytes) = jpeg_bytes(session);
        assert_eq!(source.cropped, Some(true));
        assert!(bytes == color);
    });
}

#[test]
fn jpegs_that_would_not_look_the_same_become_png() {
    let color = jpeg(40, 30, false);
    let rgb = "/ColorSpace /DeviceRGB";
    let dct = format!("{rgb} /Filter /DCTDecode");
    let mask = soft_mask(1, 1, &[128]);
    let mut truncated = color.clone();
    truncated.truncate(color.len() - 2);
    let cases: Vec<(&str, String, Vec<u8>)> = vec![
        ("软蒙版", format!("{dct} /SMask 5 0 R"), color.clone()),
        (
            "颜色键",
            format!("{dct} /Mask [0 0 0 0 0 0]"),
            color.clone(),
        ),
        (
            "Decode",
            format!("{dct} /Decode [1 0 1 0 1 0]"),
            color.clone(),
        ),
        (
            "CMYK",
            "/ColorSpace /DeviceCMYK /Filter /DCTDecode".to_owned(),
            color.clone(),
        ),
        (
            "索引色",
            "/ColorSpace [/Indexed /DeviceRGB 0 <FF0000>] /Filter /DCTDecode".to_owned(),
            color.clone(),
        ),
        (
            "不做颜色变换",
            format!("{dct} /DecodeParms << /ColorTransform 0 >>"),
            color.clone(),
        ),
        (
            "数组里不做颜色变换",
            format!(
                "{rgb} /Filter [/FlateDecode /DCTDecode] \
                 /DecodeParms [null << /ColorTransform 0 >>]"
            ),
            encode_flate(&color),
        ),
        (
            "LZW",
            format!("{rgb} /Filter [/LZWDecode /DCTDecode]"),
            vec![0x80, 0x40, 0x40],
        ),
        ("没有结尾", dct.clone(), truncated),
        ("尺寸对不上", dct.clone(), jpeg(30, 40, false)),
        ("分量对不上", dct.clone(), jpeg(40, 30, true)),
    ];
    for (name, dict, data) in cases {
        let objects = [jpeg_object(&dict, &data), mask.clone()];
        with_session(pdf("", XOBJECT, &objects, &[PLACED]), |_, session| {
            let id = image_id(session);
            assert_eq!(session.image_source(id).unwrap().format, PNG, "{name}");
        });
    }
}

#[test]
fn jpeg_headers() {
    let segment = |marker: u8, body: &[u8]| {
        let mut out = vec![0xFF, marker];
        out.extend(((body.len() + 2) as u16).to_be_bytes());
        out.extend_from_slice(body);
        out
    };
    let frame = |marker: u8, ids: [u8; 3]| {
        let mut body = vec![8, 0, 30, 0, 40, 3];
        for id in ids {
            body.extend([id, 0x11, 0]);
        }
        segment(marker, &body)
    };
    let file = |parts: &[Vec<u8>]| {
        let mut out = vec![0xFF, 0xD8];
        for part in parts {
            out.extend_from_slice(part);
        }
        out.extend([0xFF, 0xD9]);
        out
    };
    let header = |parts: &[Vec<u8>]| JpegHeader::read(&file(parts));
    let plain = JpegHeader {
        size: (40, 30),
        components: 3,
        adobe: false,
        rgb_ids: false,
    };
    assert_eq!(header(&[frame(0xC0, [1, 2, 3])]), Some(plain));
    let adobe = segment(0xEE, b"Adobe\0\x64\x80\0\0\0\0");
    let found = header(&[adobe, vec![0xFF], frame(0xC2, *b"RGB")]).unwrap();
    assert!(found.adobe && found.rgb_ids);
    // 有 JFIF 标记时编号不算数
    let jfif = segment(0xE0, b"JFIF\0\x01\x02\0\0\x01\0\x01\0\0");
    assert!(!header(&[jfif, frame(0xC1, *b"RGB")]).unwrap().rgb_ids);
    assert_eq!(header(&[frame(0xC3, [1, 2, 3])]), None, "无损编码");
    assert_eq!(header(&[frame(0xC9, [1, 2, 3])]), None, "算术编码");
    assert_eq!(header(&[segment(0xDA, &[0])]), None, "没有帧头");
    let mut padded = file(&[frame(0xC0, [1, 2, 3])]);
    padded.extend_from_slice(b"\r\n\0\0");
    assert!(JpegHeader::read(&padded).is_some());
    padded.push(b'x');
    assert_eq!(JpegHeader::read(&padded), None);
}

#[test]
fn cropped_and_clipped_pictures_come_out_whole() {
    let whole = quadrant_pixels();
    let circle = "q 100 50 m 128 50 150 72 150 100 c 150 128 128 150 100 150 c 72 150 50 128 50 100 c \
                  50 72 72 50 100 50 c W n q 100 0 0 100 50 50 cm /Im0 Do Q Q";
    // 图下面有当剪切用的文字
    let text = "q BT /F1 120 Tf 7 Tr 40 60 Td (HI) Tj ET q 100 0 0 100 50 50 cm /Im0 Do Q Q";
    // 转过 45° 的四边形，把整张图包在里面
    let around =
        "q 100 -20 m 220 100 l 100 220 l -20 100 l h W n q 100 0 0 100 50 50 cm /Im0 Do Q Q";
    let font = "/XObject << /Im0 4 0 R >> /Font << /F1 5 0 R >>";
    let helvetica = b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>".to_vec();
    for (content, cropped) in [
        (PLACED, None),
        (
            "q 60 60 50 50 re W n q 100 0 0 100 50 50 cm /Im0 Do Q Q",
            Some(true),
        ),
        (
            "q 0 0 200 200 re W n q 100 0 0 100 50 50 cm /Im0 Do Q Q",
            None,
        ),
        // 图整个在剪切外面
        (
            "q 0 0 10 10 re W n q 100 0 0 100 50 50 cm /Im0 Do Q Q",
            Some(true),
        ),
        (circle, Some(true)),
        (text, Some(true)),
        (around, None),
    ] {
        let bytes = pdf("", font, &[quadrants(), helvetica.clone()], &[content]);
        with_session(bytes, |_, session| {
            let (source, bitmap) = pixels(session);
            assert_eq!(source.cropped, cropped, "{content}");
            assert_rgb(&bitmap, &whole, 100, 100, content);
        });
    }
}

#[test]
fn inline_and_hidden_layer_pictures() {
    let whole = pattern(4, 3);
    let inline = format!(
        "q 100 0 0 75 50 50 cm BI /W 4 /H 3 /CS /CS0 /BPC 8 /F /AHx ID {}> EI Q",
        hex(&whole)
    );
    let resources = "/ColorSpace << /CS0 /DeviceRGB >>";
    with_session(pdf("", resources, &[], &[&inline]), |_, session| {
        let (source, bitmap) = pixels(session);
        assert_eq!((source.width, source.height, source.cropped), (4, 3, None));
        assert_rgb(&bitmap, &whole, 4, 3, "内联");
    });
    // 图像字典上的 /OC 指到关着的图层
    let catalog = b"<< /Type /Catalog /Pages 2 0 R /OCProperties << /OCGs [6 0 R] \
                    /D << /OFF [6 0 R] >> >> >>"
        .to_vec();
    let hidden = image(
        "/Width 4 /Height 3 /ColorSpace /DeviceRGB /BitsPerComponent 8 /OC 6 0 R",
        &whole,
    );
    let objects = [
        catalog,
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_vec(),
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R \
          /Resources << /XObject << /Im0 5 0 R >> >> >>"
            .to_vec(),
        stream("", PLACED.as_bytes()),
        hidden,
        b"<< /Type /OCG /Name (hidden) >>".to_vec(),
    ];
    with_session(build_pdf(&objects), |_, session| {
        let (_, bitmap) = pixels(session);
        assert_rgb(&bitmap, &whole, 4, 3, "关着的图层");
    });
}

#[test]
fn pages_that_cannot_be_read_fall_back_to_the_object_itself() {
    // 内联的 DCT 图像定不了界：整页解释不下去
    let blocker = "BI /W 1 /H 1 /CS /G /BPC 8 /F /DCT ID x EI";
    let whole = quadrant_pixels();
    let color = jpeg(40, 30, false);
    let resources = "/XObject << /Im0 4 0 R >> /ExtGState << /G0 << /ca 0.5 >> >>";
    for (content, cropped) in [
        (format!("{blocker} {PLACED}"), None),
        (
            format!("{blocker} q 60 60 30 30 re W n q /G0 gs 0 90 -60 0 150 50 cm /Im0 Do Q Q"),
            Some(true),
        ),
    ] {
        let bytes = pdf("", resources, &[quadrants()], &[&content]);
        with_session(bytes, |_, session| {
            assert!(session.parse_page(0).unwrap().is_none());
            let id = session.objects(0).unwrap().last().unwrap().id;
            let (source, data) = exported(session, id);
            assert_eq!(source.cropped, cropped, "{content}");
            let OriginalData::Pixels(bitmap) = data else {
                panic!("应当画成 PNG");
            };
            assert_rgb(&bitmap, &whole, 100, 100, &content);
        });
    }
    assert_eq!(FALLBACKS.get(), 2);
    // 认不出 JPEG 能不能原样取时画成 PNG
    let content = format!("{blocker} {PLACED}");
    let object = jpeg_object("/ColorSpace /DeviceRGB /Filter /DCTDecode", &color);
    with_session(pdf("", resources, &[object], &[&content]), |_, session| {
        let id = session.objects(0).unwrap().last().unwrap().id;
        assert_eq!(session.image_source(id).unwrap().format, PNG);
    });
    // 别的形状的剪切：画不出整张
    let content = format!(
        "{blocker} q 100 50 m 150 100 l 100 150 l h W n q 100 0 0 100 50 50 cm /Im0 Do Q Q"
    );
    let bytes = pdf("", resources, &[quadrants()], &[&content]);
    with_session(bytes, |_, session| {
        let id = session.objects(0).unwrap().last().unwrap().id;
        let source = session.image_source(id).unwrap();
        assert_eq!(source.cropped, Some(true));
        let message = argument_error(session.original_image(id, source.format).map(|_| ()));
        assert_eq!(message, "这张图读不出来，不能导出原图");
    });
}

#[test]
fn placed_pictures_come_out_as_placed() {
    // 带透明的 PNG 印章：像素、不透明度原样（印章自己的不透明度不算）
    let buffer = image::RgbaImage::from_fn(30, 20, |x, y| {
        image::Rgba([(x * 8) as u8, (y * 12) as u8, 90, (x * 9) as u8])
    });
    let mut png = std::io::Cursor::new(Vec::new());
    buffer.write_to(&mut png, image::ImageFormat::Png).unwrap();
    let color = jpeg(40, 30, false);
    let bytes = pdf("", "", &[], &["0 0 10 10 re f"]);
    with_session(bytes, |_, session| {
        let seal = ImageAsset::decode("章.png", png.into_inner()).unwrap();
        let (seal, _) = session
            .place_image(0, ImageKind::Seal, seal, (20.0, 20.0))
            .unwrap();
        let photo = ImageAsset::decode("照片.jpg", color.clone()).unwrap();
        let (photo, _) = session
            .place_image(0, ImageKind::Image, photo, (60.0, 90.0))
            .unwrap();
        let version = session.version();
        let (source, data) = exported(session, seal);
        assert_eq!(FALLBACKS.get(), 0);
        assert_eq!((source.format, source.width, source.height), (PNG, 30, 20));
        let OriginalData::Pixels(bitmap) = data else {
            panic!("应当画成 PNG");
        };
        for (x, y, pixel) in buffer.enumerate_pixels() {
            let [r, g, b, a] = pixel.0;
            let seen = bitmap.pixel(x, y);
            assert_eq!(seen[3], a, "({x}, {y})");
            if a > 0 {
                assert_eq!(seen, [b, g, r, a], "({x}, {y})");
            }
        }
        let (source, data) = exported(session, photo);
        assert_eq!(source.format, JPEG);
        assert!(matches!(data, OriginalData::Jpeg(bytes) if bytes == color));
        assert_eq!(session.version(), version);
    });
}

#[test]
fn what_cannot_be_exported_is_refused() {
    let seam = "/MagImage << /name (s.png) /kind (seal) /GID (abc) /Part (1/2) >> BDC \
                q 100 0 0 100 50 50 cm /Im0 Do Q EMC";
    for (content, message) in [
        (seam, "骑缝章的分片不能单独导出"),
        ("1 0 0 rg 0 0 50 50 re f", "请选择一张图片"),
    ] {
        with_session(
            pdf("", XOBJECT, &[quadrants()], &[content]),
            |_, session| {
                let id = session.objects(0).unwrap()[0].id;
                assert_eq!(argument_error(session.image_source(id)), message);
                assert_eq!(
                    argument_error(session.original_image(id, PNG).map(|_| ())),
                    message
                );
            },
        );
    }
    let large = flate_image(
        "/Width 12000 /Height 9000 /ImageMask true /BitsPerComponent 1",
        &[0; 100],
    );
    with_session(pdf("", XOBJECT, &[large], &[PLACED]), |_, session| {
        let id = image_id(session);
        let message = "这张图太大（12000 × 9000 像素），不能导出";
        assert_eq!(argument_error(session.image_source(id)), message);
        assert_eq!(
            argument_error(session.original_image(id, PNG).map(|_| ())),
            message
        );
    });
    with_session(pdf("", XOBJECT, &[quadrants()], &[PLACED]), |_, session| {
        let id = image_id(session);
        assert_eq!(
            argument_error(session.original_image(id, JPEG).map(|_| ())),
            "图片已经换过，请重新导出"
        );
        let missing = session.image_source(ObjectId(999));
        assert!(
            matches!(missing, Err(EditError::NoObject(_))),
            "{missing:?}"
        );
    });
    // 解不开的数据：不写一张空白图
    for filter in ["/DCTDecode", "/JPXDecode"] {
        let broken = stream(
            &format!(
                "/Type /XObject /Subtype /Image /Width 40 /Height 30 /ColorSpace /DeviceRGB \
                 /BitsPerComponent 8 /Filter {filter}"
            ),
            b"not an image",
        );
        with_session(pdf("", XOBJECT, &[broken], &[PLACED]), |_, session| {
            let id = image_id(session);
            assert_eq!(session.image_source(id).unwrap().format, PNG, "{filter}");
            assert_eq!(
                argument_error(session.original_image(id, PNG).map(|_| ())),
                "这张图的数据解不开，不能导出原图",
                "{filter}"
            );
        });
    }
    // 本来就整张透明的照样导出
    let objects = [
        image(
            "/Width 2 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 8 /SMask 5 0 R",
            &[1, 2, 3, 4, 5, 6],
        ),
        soft_mask(2, 1, &[0, 0]),
    ];
    with_session(pdf("", XOBJECT, &objects, &[PLACED]), |_, session| {
        let (_, bitmap) = pixels(session);
        assert_eq!([bitmap.pixel(0, 0)[3], bitmap.pixel(1, 0)[3]], [0, 0]);
    });
}

#[test]
fn exporting_changes_nothing_and_locked_or_overlay_only_pages_work() {
    let content = "q 60 60 50 50 re W n q 100 0 0 100 50 50 cm /Im0 Do Q Q";
    let color = jpeg(40, 30, false);
    let object = jpeg_object("/ColorSpace /DeviceRGB /Filter /DCTDecode", &color);
    for objects in [quadrants(), object] {
        let bytes = pdf("", XOBJECT, &[objects], &[content]);
        with_session(bytes, |_, session| {
            let id = image_id(session);
            let before = session.save_full().unwrap().bytes;
            let incremental = session.save_incremental().unwrap().bytes;
            let summaries = format!("{:?}", session.objects(0).unwrap());
            exported(session, id);
            assert_eq!(session.version(), 0);
            assert!(!session.can_undo() && !session.can_redo());
            assert_eq!(format!("{:?}", session.objects(0).unwrap()), summaries);
            let after = session.save_full().unwrap().bytes;
            assert_eq!(without_id(&after), without_id(&before));
            let again = session.save_incremental().unwrap().bytes;
            assert_eq!(without_id(&again), without_id(&incremental));
        });
    }
    with_session(pdf("", XOBJECT, &[quadrants()], &[PLACED]), |_, session| {
        let id = image_id(session);
        session.set_meta(&[id], None, Some(true)).unwrap();
        exported(session, id);
    });
    // 两页共用一条内容流：只能叠加内容的页
    let page = b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 5 0 R \
                 /Resources << /XObject << /Im0 6 0 R >> >> >>"
        .to_vec();
    let objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>".to_vec(),
        b"<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>".to_vec(),
        page.clone(),
        page,
        stream("", PLACED.as_bytes()),
        quadrants(),
    ];
    with_session(build_pdf(&objects), |_, session| {
        let id = summary(session, 0).id;
        assert!(session.crop_image(id, None).is_err());
        exported(session, id);
        // 删掉的页上的图没有了
        let second = session.objects(1).unwrap()[0].id;
        session.delete_pages(&[1]).unwrap();
        let gone = session.image_source(second);
        assert!(matches!(gone, Err(EditError::NoObject(_))), "{gone:?}");
    });
}
