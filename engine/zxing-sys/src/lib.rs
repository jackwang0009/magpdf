//! ZXing-C++（`third_party/zxing-cpp`，Apache-2.0）的 Rust 绑定：原始 FFI（[`raw`]）加一层最小的安全封装
//! （[`read_barcodes`]）。
//!
//! 只绑识别要用的函数，经 ZXing 自带的 C 接口（`ZXingC.h`）调用；写条码的部分没有编进来。绑定是手写的，
//! 常量和结构照抄 `ZXingC.h`（v3.2.2），升级子模块时要对一遍。内存按 `ZXingC.h` 开头的说明释放：返回对象指针的
//! 用对应的 `_delete`，`char*` 用 `ZXing_free`，`ZXing_Barcodes_at` 返回的指针归列表所有。
//!
//! 图像一律是 8 位亮度图（0 黑、255 白），借用调用方的缓冲区，不复制。ZXing 的游程用 16 位存，宽、高都不能超过 65535。

use std::ffi::{CStr, c_char, c_int, c_uint, c_void};
use std::ptr::NonNull;

/// `ZXingC.h` 里用到的常量。
pub mod consts {
    use std::ffi::c_uint;

    /// `ZXing_ImageFormat_Lum`：一个像素一个字节的亮度图。
    pub const IMAGE_FORMAT_LUM: c_uint = 0x0100_0000;
    /// `ZXing_TextMode_HRI`：文本按人看的样子给（GS1 的应用标识符带括号）。
    pub const TEXT_MODE_HRI: c_uint = 2;
    /// 图像宽、高的上限（`PatternType` 是 16 位）。
    pub const MAX_SIDE: u32 = 0xffff;
}

/// 原始 FFI。
#[allow(non_camel_case_types)]
pub mod raw {
    use super::{c_char, c_int, c_uint, c_void};

    /// 不透明的 C++ 对象：只经 ZXing 的函数访问。
    #[repr(C)]
    #[derive(Debug)]
    pub struct ZXing_Barcode {
        _private: [u8; 0],
    }

    #[repr(C)]
    #[derive(Debug)]
    pub struct ZXing_Barcodes {
        _private: [u8; 0],
    }

    #[repr(C)]
    #[derive(Debug)]
    pub struct ZXing_ImageView {
        _private: [u8; 0],
    }

    #[repr(C)]
    #[derive(Debug)]
    pub struct ZXing_ReaderOptions {
        _private: [u8; 0],
    }

    /// C 里的枚举都是 4 字节的整数。
    pub type ZXing_BarcodeFormat = c_uint;
    pub type ZXing_ImageFormat = c_uint;
    pub type ZXing_TextMode = c_uint;

    #[repr(C)]
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub struct ZXing_PointI {
        pub x: c_int,
        pub y: c_int,
    }

    #[repr(C)]
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub struct ZXing_Position {
        pub top_left: ZXing_PointI,
        pub top_right: ZXing_PointI,
        pub bottom_right: ZXing_PointI,
        pub bottom_left: ZXing_PointI,
    }

    unsafe extern "C" {
        pub fn ZXing_ImageView_new_checked(
            data: *const u8,
            size: c_int,
            width: c_int,
            height: c_int,
            format: ZXing_ImageFormat,
            row_stride: c_int,
            pix_stride: c_int,
        ) -> *mut ZXing_ImageView;
        pub fn ZXing_ImageView_delete(iv: *mut ZXing_ImageView);

        pub fn ZXing_ReaderOptions_new() -> *mut ZXing_ReaderOptions;
        pub fn ZXing_ReaderOptions_delete(opts: *mut ZXing_ReaderOptions);
        pub fn ZXing_ReaderOptions_setTryHarder(opts: *mut ZXing_ReaderOptions, value: bool);
        pub fn ZXing_ReaderOptions_setTryRotate(opts: *mut ZXing_ReaderOptions, value: bool);
        pub fn ZXing_ReaderOptions_setTryInvert(opts: *mut ZXing_ReaderOptions, value: bool);
        pub fn ZXing_ReaderOptions_setTryDownscale(opts: *mut ZXing_ReaderOptions, value: bool);
        pub fn ZXing_ReaderOptions_setReturnErrors(opts: *mut ZXing_ReaderOptions, value: bool);
        pub fn ZXing_ReaderOptions_setFormats(
            opts: *mut ZXing_ReaderOptions,
            formats: *const ZXing_BarcodeFormat,
            count: c_int,
        );
        pub fn ZXing_ReaderOptions_setTextMode(
            opts: *mut ZXing_ReaderOptions,
            mode: ZXing_TextMode,
        );
        pub fn ZXing_ReaderOptions_setMinLineCount(opts: *mut ZXing_ReaderOptions, n: c_int);
        pub fn ZXing_ReaderOptions_setMaxNumberOfSymbols(opts: *mut ZXing_ReaderOptions, n: c_int);

        pub fn ZXing_ReadBarcodes(
            iv: *const ZXing_ImageView,
            opts: *const ZXing_ReaderOptions,
        ) -> *mut ZXing_Barcodes;
        pub fn ZXing_Barcodes_delete(barcodes: *mut ZXing_Barcodes);
        pub fn ZXing_Barcodes_size(barcodes: *const ZXing_Barcodes) -> c_int;
        pub fn ZXing_Barcodes_at(barcodes: *const ZXing_Barcodes, i: c_int)
        -> *const ZXing_Barcode;

        pub fn ZXing_Barcode_isValid(barcode: *const ZXing_Barcode) -> bool;
        pub fn ZXing_Barcode_format(barcode: *const ZXing_Barcode) -> ZXing_BarcodeFormat;
        pub fn ZXing_Barcode_text(barcode: *const ZXing_Barcode) -> *mut c_char;
        pub fn ZXing_Barcode_position(barcode: *const ZXing_Barcode) -> ZXing_Position;
        pub fn ZXing_Barcode_lineCount(barcode: *const ZXing_Barcode) -> c_int;

        pub fn ZXing_LastErrorMsg() -> *mut c_char;
        pub fn ZXing_Version() -> *const c_char;
        pub fn ZXing_free(ptr: *mut c_void);
    }
}

/// ZXing 的版本号（如 `3.2.2`）。
pub fn version() -> String {
    // SAFETY: 返回的是库里的静态字符串，以 NUL 结尾，不用释放。
    let text = unsafe { CStr::from_ptr(raw::ZXing_Version()) };
    text.to_string_lossy().into_owned()
}

/// 码制（ZXing 的 `BarcodeFormat`）：数值是 `符号 | 变体 << 8`，符号和变体各是一个 ASCII 字符。
/// 读出来的结果总是具体的变体（EAN-13、QR Code Model 2 等）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct Format(pub u32);

impl Format {
    const fn id(symbology: u8, variant: u8) -> Self {
        Self(symbology as u32 | (variant as u32) << 8)
    }

    pub const NONE: Self = Self::id(0, 0);
    pub const CODABAR: Self = Self::id(b'F', b' ');
    pub const CODE39: Self = Self::id(b'A', b' ');
    pub const CODE39_STD: Self = Self::id(b'A', b's');
    pub const CODE39_EXT: Self = Self::id(b'A', b'e');
    pub const CODE32: Self = Self::id(b'A', b'2');
    pub const PZN: Self = Self::id(b'A', b'p');
    pub const CODE93: Self = Self::id(b'G', b' ');
    pub const CODE128: Self = Self::id(b'C', b' ');
    pub const ITF: Self = Self::id(b'I', b' ');
    pub const ITF14: Self = Self::id(b'I', b'4');
    pub const DATA_BAR: Self = Self::id(b'e', b' ');
    pub const DATA_BAR_OMNI: Self = Self::id(b'e', b'o');
    pub const DATA_BAR_STACKED: Self = Self::id(b'e', b's');
    pub const DATA_BAR_STACKED_OMNI: Self = Self::id(b'e', b'O');
    pub const DATA_BAR_LIMITED: Self = Self::id(b'e', b'l');
    pub const DATA_BAR_EXPANDED: Self = Self::id(b'e', b'e');
    pub const DATA_BAR_EXPANDED_STACKED: Self = Self::id(b'e', b'E');
    pub const EAN_UPC: Self = Self::id(b'E', b' ');
    pub const EAN13: Self = Self::id(b'E', b'1');
    pub const EAN8: Self = Self::id(b'E', b'8');
    pub const EAN5: Self = Self::id(b'E', b'5');
    pub const EAN2: Self = Self::id(b'E', b'2');
    pub const ISBN: Self = Self::id(b'E', b'i');
    pub const UPCA: Self = Self::id(b'E', b'a');
    pub const UPCE: Self = Self::id(b'E', b'e');
    pub const TELEPEN: Self = Self::id(b'B', b' ');
    pub const TELEPEN_ALPHA: Self = Self::id(b'B', b'0');
    pub const TELEPEN_NUMERIC: Self = Self::id(b'B', b'1');
    pub const OTHER_BARCODE: Self = Self::id(b'X', b' ');
    pub const DX_FILM_EDGE: Self = Self::id(b'X', b'x');
    pub const PDF417: Self = Self::id(b'L', b' ');
    pub const COMPACT_PDF417: Self = Self::id(b'L', b'c');
    pub const MICRO_PDF417: Self = Self::id(b'L', b'm');
    pub const AZTEC: Self = Self::id(b'z', b' ');
    pub const AZTEC_CODE: Self = Self::id(b'z', b'c');
    pub const AZTEC_RUNE: Self = Self::id(b'z', b'r');
    pub const QR_CODE: Self = Self::id(b'Q', b' ');
    pub const QR_CODE_MODEL1: Self = Self::id(b'Q', b'1');
    pub const QR_CODE_MODEL2: Self = Self::id(b'Q', b'2');
    pub const MICRO_QR_CODE: Self = Self::id(b'Q', b'm');
    pub const RMQR_CODE: Self = Self::id(b'Q', b'r');
    pub const DATA_MATRIX: Self = Self::id(b'd', b' ');
    pub const MAXICODE: Self = Self::id(b'U', b' ');

    /// 符号族：去掉变体（EAN-13、UPC-A 的符号族都是 EAN/UPC），和 ZXing 的 `Symbology()` 一样。
    pub const fn symbology(self) -> Self {
        let variant = if (self.0 >> 8) & 0xff != 0 { b' ' } else { 0 };
        Self::id((self.0 & 0xff) as u8, variant)
    }
}

/// 读码的选项。[`ReadOptions::default`] 和 ZXing 的默认值一样。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReadOptions {
    /// 只找这些码制；空的是全部。
    pub formats: Vec<Format>,
    /// 更仔细地找：一维码多扫几行、每行从多个位置起读，慢一些。
    pub try_harder: bool,
    /// 也找转了 90° 的。
    pub try_rotate: bool,
    /// 也找反色的（白条黑底）。不开时反色的码读不出来，也省一遍时间。
    pub try_invert: bool,
    /// 大图先缩小几遍再找（找得到更大的码）。
    pub try_downscale: bool,
    /// 校验位不对、格式不对的结果也返回（`Barcode::valid` 为 false）。
    pub return_errors: bool,
    /// 最多找几个；0 是不限。ZXing 最多 255。
    pub max_symbols: u8,
    /// 一维码要几行读出同一个结果才算数。
    pub min_line_count: u8,
}

impl Default for ReadOptions {
    fn default() -> Self {
        Self {
            formats: Vec::new(),
            try_harder: true,
            try_rotate: true,
            try_invert: true,
            try_downscale: true,
            return_errors: false,
            max_symbols: 255,
            min_line_count: 2,
        }
    }
}

/// 8 位亮度图，借用调用方的缓冲区：第 `y` 行从 `y * stride` 起，一行 `width` 个字节，0 黑、255 白。
#[derive(Debug, Clone, Copy)]
pub struct LumaImage<'a> {
    data: &'a [u8],
    width: u32,
    height: u32,
    stride: usize,
}

impl<'a> LumaImage<'a> {
    /// 一行紧挨着一行（每行 `width` 个字节）。
    pub fn new(data: &'a [u8], width: u32, height: u32) -> Result<Self, Error> {
        Self::with_stride(data, width, height, width as usize)
    }

    /// 每行 `stride` 个字节（不小于 `width`；行尾可以有填充，最后一行不用补满）。
    /// 宽、高和缓冲区对不上时报错。
    pub fn with_stride(
        data: &'a [u8],
        width: u32,
        height: u32,
        stride: usize,
    ) -> Result<Self, Error> {
        if width == 0 || height == 0 {
            return Err(Error::InvalidImage(format!(
                "宽 {width}、高 {height} 不能为 0"
            )));
        }
        if width > consts::MAX_SIDE || height > consts::MAX_SIDE {
            return Err(Error::InvalidImage(format!(
                "宽 {width}、高 {height} 超过上限 {}",
                consts::MAX_SIDE
            )));
        }
        if stride < width as usize {
            return Err(Error::InvalidImage(format!(
                "每行 {stride} 个字节装不下宽 {width} 的一行"
            )));
        }
        // 前 height-1 行各占 stride 个字节，最后一行只要 width 个
        let needed = (height as usize - 1)
            .checked_mul(stride)
            .and_then(|rows| rows.checked_add(width as usize))
            .ok_or_else(|| Error::InvalidImage("图像太大，字节数算不下".to_owned()))?;
        if data.len() < needed {
            return Err(Error::InvalidImage(format!(
                "宽 {width}、高 {height}、每行 {stride} 个字节需要 {needed} 个字节，缓冲区只有 {}",
                data.len()
            )));
        }
        Ok(Self {
            data,
            width,
            height,
            stride,
        })
    }

    pub fn width(&self) -> u32 {
        self.width
    }

    pub fn height(&self) -> u32 {
        self.height
    }
}

/// 图像里的一个点（像素，原点在左上角，y 向下）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Point {
    pub x: i32,
    pub y: i32,
}

/// 找到的一个条码。
#[derive(Debug, Clone, PartialEq)]
pub struct Barcode {
    pub format: Format,
    /// 文本，按人看的样子（`ZXing_TextMode_HRI`）；不是合法 UTF-8 的字节换成 U+FFFD。
    pub text: String,
    /// 符号的四个角：左上、右上、右下、左下，是相对符号自己的方向说的（符号转了 180° 时，“左上”在图像的右下），
    /// 一维码取的是读到它的扫描线的两端、延伸到读到它的第一行和最后一行。
    pub position: [Point; 4],
    /// 解码成功、没有错误。`ReadOptions::return_errors` 关着时恒为 true。
    pub valid: bool,
    /// 有几行（一维码）读出了同一个结果；二维码是 1。
    pub line_count: i32,
}

/// 读码失败。
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum Error {
    /// 图像的宽、高、每行字节数和缓冲区对不上，或者超出 ZXing 的上限。
    #[error("图像参数不对：{0}")]
    InvalidImage(String),
    /// ZXing 读取时出错（它抛了异常）；带它的原话（英文）。
    #[error("ZXing 读取失败：{0}")]
    Read(String),
}

/// 取走 ZXing 返回的 `char*`：转成 `String`，再交回 `ZXing_free`。空指针返回 `None`。
fn take_string(pointer: *mut c_char) -> Option<String> {
    if pointer.is_null() {
        return None;
    }
    // SAFETY: ZXing 返回的是 malloc 出来的、以 NUL 结尾的字符串，归调用方所有，这里读完就释放。
    let text = unsafe { CStr::from_ptr(pointer) }
        .to_string_lossy()
        .into_owned();
    // SAFETY: 指针来自 ZXing 且非空，只在这里释放一次。
    unsafe { raw::ZXing_free(pointer.cast::<c_void>()) };
    Some(text)
}

/// 取走 ZXing 记下的上一个错误（每个线程各记各的）。
fn last_error() -> String {
    // SAFETY: 没有参数；返回 NULL 或者归调用方所有的字符串，交给 take_string 释放。
    take_string(unsafe { raw::ZXing_LastErrorMsg() }).unwrap_or_else(|| "未知错误".to_owned())
}

/// `ZXing_ReaderOptions` 的守卫。
struct Options(NonNull<raw::ZXing_ReaderOptions>);

impl Options {
    fn new(options: &ReadOptions) -> Result<Self, Error> {
        // SAFETY: 没有参数；失败时返回 NULL。
        let pointer = unsafe { raw::ZXing_ReaderOptions_new() };
        let Some(pointer) = NonNull::new(pointer) else {
            return Err(Error::Read(last_error()));
        };
        let guard = Self(pointer);
        let opts = pointer.as_ptr();
        // 码制至多几十种，转成 c_int 不会失败
        let formats: Vec<raw::ZXing_BarcodeFormat> = options.formats.iter().map(|f| f.0).collect();
        let count = c_int::try_from(formats.len())
            .map_err(|_| Error::InvalidImage("码制太多".to_owned()))?;
        // SAFETY: opts 是上面新建的有效对象，由 guard 持有到函数结束；formats 在调用期间有效，ZXing 会复制它。
        unsafe {
            raw::ZXing_ReaderOptions_setTryHarder(opts, options.try_harder);
            raw::ZXing_ReaderOptions_setTryRotate(opts, options.try_rotate);
            raw::ZXing_ReaderOptions_setTryInvert(opts, options.try_invert);
            raw::ZXing_ReaderOptions_setTryDownscale(opts, options.try_downscale);
            raw::ZXing_ReaderOptions_setReturnErrors(opts, options.return_errors);
            raw::ZXing_ReaderOptions_setTextMode(opts, consts::TEXT_MODE_HRI);
            raw::ZXing_ReaderOptions_setMinLineCount(opts, c_int::from(options.min_line_count));
            raw::ZXing_ReaderOptions_setMaxNumberOfSymbols(opts, c_int::from(options.max_symbols));
            raw::ZXing_ReaderOptions_setFormats(opts, formats.as_ptr(), count);
        }
        Ok(guard)
    }
}

impl Drop for Options {
    fn drop(&mut self) {
        // SAFETY: 指针来自 ZXing_ReaderOptions_new，非空，只在这里释放一次。
        unsafe { raw::ZXing_ReaderOptions_delete(self.0.as_ptr()) }
    }
}

/// `ZXing_ImageView` 的守卫。它只借用图像的缓冲区，生命周期由调用方（[`read_barcodes`]）保证。
struct View(NonNull<raw::ZXing_ImageView>);

impl View {
    fn new(image: &LumaImage<'_>) -> Result<Self, Error> {
        // 缓冲区够不够，LumaImage 已经按“最后一行不用补满”的算法量过；ZXing 的 _checked 版本要求整行补满，
        // 对从大图里切出来的视图太严，所以报给它的大小取 height * stride（不会超过 c_int）。
        let size = (image.height as usize)
            .checked_mul(image.stride)
            .and_then(|size| c_int::try_from(size).ok())
            .unwrap_or(c_int::MAX);
        let (width, height) = (image.width as c_int, image.height as c_int);
        let stride = c_int::try_from(image.stride)
            .map_err(|_| Error::InvalidImage(format!("每行 {} 个字节太长", image.stride)))?;
        // SAFETY: data 指向 LumaImage 校验过的缓冲区（至少 (height-1)*stride+width 个字节），ZXing 只在
        // ReadBarcodes 里读它，那时 image 仍被借用；_checked 版本在大小不一致时返回 NULL 而不是越界。
        let pointer = unsafe {
            raw::ZXing_ImageView_new_checked(
                image.data.as_ptr(),
                size,
                width,
                height,
                consts::IMAGE_FORMAT_LUM,
                stride,
                1,
            )
        };
        NonNull::new(pointer)
            .map(Self)
            .ok_or_else(|| Error::InvalidImage(last_error()))
    }
}

impl Drop for View {
    fn drop(&mut self) {
        // SAFETY: 指针来自 ZXing_ImageView_new_checked，非空，只在这里释放一次。
        unsafe { raw::ZXing_ImageView_delete(self.0.as_ptr()) }
    }
}

/// `ZXing_Barcodes` 的守卫。
struct List(NonNull<raw::ZXing_Barcodes>);

impl Drop for List {
    fn drop(&mut self) {
        // SAFETY: 指针来自 ZXing_ReadBarcodes，非空；ZXing 对“没找到”时返回的共享空列表不会真的释放。
        unsafe { raw::ZXing_Barcodes_delete(self.0.as_ptr()) }
    }
}

/// 读出 `barcode` 的各项。
fn convert(barcode: NonNull<raw::ZXing_Barcode>) -> Barcode {
    let barcode = barcode.as_ptr().cast_const();
    // SAFETY: barcode 非空，归列表所有，调用方保证列表还没释放；下面几个函数都只读它。
    let (format, valid, line_count, position) = unsafe {
        (
            raw::ZXing_Barcode_format(barcode),
            raw::ZXing_Barcode_isValid(barcode),
            raw::ZXing_Barcode_lineCount(barcode),
            raw::ZXing_Barcode_position(barcode),
        )
    };
    // SAFETY: 同上；返回的字符串归调用方，由 take_string 释放。
    let text = take_string(unsafe { raw::ZXing_Barcode_text(barcode) }).unwrap_or_default();
    let point = |p: raw::ZXing_PointI| Point { x: p.x, y: p.y };
    Barcode {
        format: Format(format),
        text,
        position: [
            point(position.top_left),
            point(position.top_right),
            point(position.bottom_right),
            point(position.bottom_left),
        ],
        valid,
        line_count,
    }
}

/// 在 `image` 里找条码，返回的顺序是 ZXing 的（大致按位置从上到下）。找不到是空的，不是错误。
pub fn read_barcodes(image: &LumaImage<'_>, options: &ReadOptions) -> Result<Vec<Barcode>, Error> {
    let options = Options::new(options)?;
    let view = View::new(image)?;
    // SAFETY: view 和 options 都是有效的 ZXing 对象；调用期间缓冲区被 image 借着，不会变。
    let list = unsafe { raw::ZXing_ReadBarcodes(view.0.as_ptr(), options.0.as_ptr()) };
    let Some(list) = NonNull::new(list) else {
        return Err(Error::Read(last_error()));
    };
    let list = List(list);
    // SAFETY: list 是有效的列表。
    let count = unsafe { raw::ZXing_Barcodes_size(list.0.as_ptr()) };
    let mut found = Vec::with_capacity(usize::try_from(count).unwrap_or(0));
    for index in 0..count {
        // SAFETY: index 在 [0, size) 里；返回的指针归列表所有，列表释放前有效；被移走的位置返回 NULL。
        let barcode = unsafe { raw::ZXing_Barcodes_at(list.0.as_ptr(), index) };
        if let Some(barcode) = NonNull::new(barcode.cast_mut()) {
            found.push(convert(barcode));
        }
    }
    Ok(found)
}

#[cfg(test)]
mod tests {
    use super::*;
    use zint_sys::consts::{
        BARCODE_CODE39, BARCODE_DATAMATRIX, BARCODE_EAN13, BARCODE_ITF14, BARCODE_PDF417,
        UNICODE_MODE,
    };
    use zint_sys::{Encoded, Options as ZintOptions, encode};

    /// Zint 的符号编号（`zint.h`）：zint-sys 没有列的两个。
    const ZINT_CODE128: i32 = 20;
    const ZINT_QRCODE: i32 = 58;

    /// 把 Zint 的矢量输出填成亮度图：一个模块 `scale` 个像素，四周留 `margin` 个模块的白边。
    fn paint(encoded: &Encoded, scale: f32, margin: f32) -> (Vec<u8>, u32, u32) {
        let width = ((encoded.width + 2.0 * margin) * scale).ceil() as u32;
        let height = ((encoded.height + 2.0 * margin) * scale).ceil() as u32;
        let mut pixels = vec![255_u8; (width * height) as usize];
        for rect in &encoded.rects {
            let left = ((rect.x + margin) * scale).round() as u32;
            let right = ((rect.x + rect.width + margin) * scale).round() as u32;
            let top = ((rect.y + margin) * scale).round() as u32;
            let bottom = ((rect.y + rect.height + margin) * scale).round() as u32;
            for y in top..bottom.min(height) {
                for x in left..right.min(width) {
                    pixels[(y * width + x) as usize] = 0;
                }
            }
        }
        (pixels, width, height)
    }

    /// 编码、填成像素、读回来；同时返回 Zint 的输出，测试要用符号的大小。
    fn read_with(symbology: i32, content: &str, scale: f32) -> (Vec<Barcode>, Encoded) {
        let mut options = ZintOptions::new(symbology);
        options.input_mode = UNICODE_MODE;
        options.show_hrt = false;
        let encoded = encode(&options, content.as_bytes()).unwrap();
        let (pixels, width, height) = paint(&encoded, scale, 10.0);
        let image = LumaImage::new(&pixels, width, height).unwrap();
        let found = read_barcodes(&image, &ReadOptions::default()).unwrap();
        (found, encoded)
    }

    fn read(symbology: i32, content: &str, scale: f32) -> Vec<Barcode> {
        read_with(symbology, content, scale).0
    }

    #[test]
    fn version_is_the_pinned_submodule() {
        assert_eq!(version(), "3.2.2");
    }

    #[test]
    fn reads_code128() {
        let found = read(ZINT_CODE128, "MAG-0001", 3.0);
        assert_eq!(found.len(), 1, "{found:?}");
        assert_eq!(found[0].format, Format::CODE128);
        assert_eq!(found[0].text, "MAG-0001");
        assert!(found[0].valid);
        assert!(found[0].line_count >= 2);
    }

    #[test]
    fn reads_ean13_and_reports_the_symbology() {
        let found = read(BARCODE_EAN13, "590123412345", 3.0);
        assert_eq!(found.len(), 1, "{found:?}");
        assert_eq!(found[0].format, Format::EAN13);
        assert_eq!(found[0].format.symbology(), Format::EAN_UPC);
        assert_eq!(found[0].text, "5901234123457");
    }

    #[test]
    fn reads_code39_and_itf14() {
        let found = read(BARCODE_CODE39, "AB-123", 3.0);
        assert_eq!(found.len(), 1, "{found:?}");
        assert_eq!(found[0].format, Format::CODE39);
        assert_eq!(found[0].text, "AB-123");
        // ITF-14 读出来是 ITF（ZXing 不区分 14 位的）
        let found = read(BARCODE_ITF14, "0950110153000", 3.0);
        assert_eq!(found.len(), 1, "{found:?}");
        assert_eq!(found[0].format, Format::ITF);
        assert_eq!(found[0].text, "09501101530003");
    }

    #[test]
    fn reads_qr_code_and_its_corners() {
        let (found, encoded) = read_with(ZINT_QRCODE, "https://example.com/a?b=1", 4.0);
        assert_eq!(found.len(), 1, "{found:?}");
        assert_eq!(found[0].format, Format::QR_CODE);
        assert_eq!(found[0].text, "https://example.com/a?b=1");
        // 每个模块 4 个像素，四周 10 个模块的白边：符号占 [40, 40 + 4 * 边长) 的方块
        let near = 40;
        let far = 40 + (encoded.width * 4.0).round() as i32;
        let [tl, tr, br, bl] = found[0].position;
        for (corner, x, y) in [
            (tl, near, near),
            (tr, far, near),
            (br, far, far),
            (bl, near, far),
        ] {
            assert!(
                (corner.x - x).abs() <= 8 && (corner.y - y).abs() <= 8,
                "{corner:?} 不在 ({x}, {y}) 附近"
            );
        }
    }

    #[test]
    fn reads_data_matrix_and_pdf417() {
        let found = read(BARCODE_DATAMATRIX, "MAG-DM-0001", 5.0);
        assert_eq!(found.len(), 1, "{found:?}");
        assert_eq!(found[0].format, Format::DATA_MATRIX);
        assert_eq!(found[0].text, "MAG-DM-0001");
        let found = read(BARCODE_PDF417, "MAG-PDF417-0001", 3.0);
        assert_eq!(found.len(), 1, "{found:?}");
        assert_eq!(found[0].format, Format::PDF417);
        assert_eq!(found[0].text, "MAG-PDF417-0001");
    }

    #[test]
    fn a_blank_image_has_no_barcodes() {
        let pixels = vec![255_u8; 300 * 200];
        let image = LumaImage::new(&pixels, 300, 200).unwrap();
        assert!(
            read_barcodes(&image, &ReadOptions::default())
                .unwrap()
                .is_empty()
        );
        // 全黑也一样
        let pixels = vec![0_u8; 300 * 200];
        let image = LumaImage::new(&pixels, 300, 200).unwrap();
        assert!(
            read_barcodes(&image, &ReadOptions::default())
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn format_filter_and_invert_are_honoured() {
        let mut options = ZintOptions::new(ZINT_QRCODE);
        options.input_mode = UNICODE_MODE;
        let encoded = encode(&options, b"MAG-QR").unwrap();
        let (mut pixels, width, height) = paint(&encoded, 4.0, 10.0);
        let image = LumaImage::new(&pixels, width, height).unwrap();
        // 只找一维码时，QR 不在结果里
        let linear_only = ReadOptions {
            formats: vec![Format::CODE128],
            ..ReadOptions::default()
        };
        assert!(read_barcodes(&image, &linear_only).unwrap().is_empty());
        let qr_only = ReadOptions {
            formats: vec![Format::QR_CODE],
            ..ReadOptions::default()
        };
        assert_eq!(read_barcodes(&image, &qr_only).unwrap().len(), 1);
        // 反色之后：开着 try_invert 读得出，关了读不出
        for pixel in &mut pixels {
            *pixel = 255 - *pixel;
        }
        let image = LumaImage::new(&pixels, width, height).unwrap();
        assert_eq!(read_barcodes(&image, &qr_only).unwrap().len(), 1);
        let no_invert = ReadOptions {
            try_invert: false,
            ..qr_only
        };
        assert!(read_barcodes(&image, &no_invert).unwrap().is_empty());
    }

    #[test]
    fn a_sub_image_with_a_stride_reads_too() {
        let mut options = ZintOptions::new(ZINT_CODE128);
        options.show_hrt = false;
        let encoded = encode(&options, b"STRIDE-1").unwrap();
        let (pixels, width, height) = paint(&encoded, 3.0, 10.0);
        // 放进一张更大的图里，左边、上边各空 37 个像素，右边空 50 个，下边不留余地（最后一行不补满）
        let (big_width, left, top) = (width + 37 + 50, 37_u32, 37_u32);
        let big_height = height + top;
        let mut big = vec![255_u8; (big_width * big_height) as usize];
        for y in 0..height {
            let from = (y * width) as usize;
            let to = ((y + top) * big_width + left) as usize;
            big[to..to + width as usize].copy_from_slice(&pixels[from..from + width as usize]);
        }
        let start = (top * big_width + left) as usize;
        let view =
            LumaImage::with_stride(&big[start..], width, height, big_width as usize).unwrap();
        let found = read_barcodes(&view, &ReadOptions::default()).unwrap();
        assert_eq!(found.len(), 1, "{found:?}");
        assert_eq!(found[0].text, "STRIDE-1");
    }

    #[test]
    fn mismatched_buffers_are_errors_not_crashes() {
        let pixels = vec![255_u8; 100];
        // 缓冲区比图像小
        assert!(matches!(
            LumaImage::new(&pixels, 20, 10),
            Err(Error::InvalidImage(_))
        ));
        assert!(matches!(
            LumaImage::with_stride(&pixels, 10, 10, 11),
            Err(Error::InvalidImage(_))
        ));
        // 每行比宽度短
        assert!(matches!(
            LumaImage::with_stride(&pixels, 10, 5, 9),
            Err(Error::InvalidImage(_))
        ));
        // 空的宽、高
        assert!(matches!(
            LumaImage::new(&pixels, 0, 10),
            Err(Error::InvalidImage(_))
        ));
        assert!(matches!(
            LumaImage::new(&pixels, 10, 0),
            Err(Error::InvalidImage(_))
        ));
        // 超过 ZXing 的上限
        assert!(matches!(
            LumaImage::new(&pixels, 70_000, 1),
            Err(Error::InvalidImage(_))
        ));
        // 算大小时会溢出
        assert!(matches!(
            LumaImage::with_stride(&pixels, 10, 65_535, usize::MAX / 2),
            Err(Error::InvalidImage(_))
        ));
        // 正好够
        assert!(LumaImage::new(&pixels, 10, 10).is_ok());
        assert!(LumaImage::with_stride(&pixels, 10, 10, 10).is_ok());
    }

    #[test]
    fn symbology_drops_the_variant() {
        assert_eq!(Format::UPCA.symbology(), Format::EAN_UPC);
        assert_eq!(Format::EAN8.symbology(), Format::EAN_UPC);
        assert_eq!(Format::QR_CODE_MODEL2.symbology(), Format::QR_CODE);
        assert_eq!(Format::MICRO_QR_CODE.symbology(), Format::QR_CODE);
        assert_eq!(Format::DATA_BAR_LIMITED.symbology(), Format::DATA_BAR);
        assert_eq!(Format::CODE128.symbology(), Format::CODE128);
        assert_eq!(Format::NONE.symbology(), Format::NONE);
    }
}
