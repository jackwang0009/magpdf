//! Zint 条码库（`third_party/zint`，BSD-3）的 Rust 绑定：原始 FFI（[`raw`]）加一层最小的安全封装（[`encode`]）。
//!
//! 只用 Zint 的矢量输出：条是一组矩形，可读文字是几段字符串和它们的位置。坐标的单位是一个模块（X 尺寸），
//! 原点在左上角、y 向下，包括码制要求的静区。怎么画成 PDF 对象、模块多大，由调用方决定。
//!
//! `struct zint_symbol` 不在 Rust 里照抄（字段多、随版本变），参数经 `src/shim.c` 设进去；
//! 矢量输出的几个小结构照抄 `zint.h` 2.16.0，升级 Zint 时要对一遍。

use std::ffi::{CStr, c_char, c_float, c_int, c_uchar, c_void};

/// `zint.h` 里用到的常量。
pub mod consts {
    pub const BARCODE_CODE39: i32 = 8;
    pub const BARCODE_EAN13: i32 = 15;
    pub const BARCODE_GS1_128: i32 = 16;
    pub const BARCODE_UPCA: i32 = 34;
    pub const BARCODE_PDF417: i32 = 55;
    pub const BARCODE_DATAMATRIX: i32 = 71;
    pub const BARCODE_ITF14: i32 = 89;

    /// 条码上下各一条保护条（ITF-14 的上下框）。
    pub const BARCODE_BIND: i32 = 0x00002;
    /// 四周一圈框（ITF-14 的保护框）。
    pub const BARCODE_BOX: i32 = 0x00004;
    /// 加上码制要求的静区。
    pub const BARCODE_QUIET_ZONES: i32 = 0x00800;

    pub const DATA_MODE: i32 = 0;
    pub const UNICODE_MODE: i32 = 1;
    pub const GS1_MODE: i32 = 2;
    /// 应用标识符写在圆括号里（默认是方括号）。
    pub const GS1PARENS_MODE: i32 = 0x0010;

    /// Data Matrix 自动选尺寸时只用正方形。
    pub const DM_SQUARE: i32 = 100;

    pub const WARN_DEFAULT: i32 = 0;
    /// 警告也当成错误（GS1 数据的校验位不对在 Zint 里默认只是警告）。
    pub const WARN_FAIL_ALL: i32 = 2;

    /// 返回值不小于它的是错误，小于它的是警告。
    pub const ZINT_ERROR: i32 = 5;
    pub const ZINT_ERROR_TOO_LONG: i32 = 5;
    pub const ZINT_ERROR_INVALID_DATA: i32 = 6;
    pub const ZINT_ERROR_INVALID_CHECK: i32 = 7;
    pub const ZINT_ERROR_INVALID_OPTION: i32 = 8;
    pub const ZINT_ERROR_MEMORY: i32 = 11;
    pub const ZINT_ERROR_NONCOMPLIANT: i32 = 14;
}

/// 原始 FFI。
#[allow(non_camel_case_types)]
pub mod raw {
    use super::{c_char, c_float, c_int, c_uchar, c_void};

    /// 不透明：只经 `shim.c` 访问。
    #[repr(C)]
    #[derive(Debug)]
    pub struct zint_symbol {
        _private: [u8; 0],
    }

    #[repr(C)]
    #[derive(Debug)]
    pub struct zint_vector_rect {
        pub x: c_float,
        pub y: c_float,
        pub height: c_float,
        pub width: c_float,
        pub colour: c_int,
        pub next: *mut zint_vector_rect,
    }

    #[repr(C)]
    #[derive(Debug)]
    pub struct zint_vector_string {
        pub x: c_float,
        pub y: c_float,
        pub fsize: c_float,
        pub width: c_float,
        pub length: c_int,
        pub rotation: c_int,
        pub halign: c_int,
        pub text: *mut c_uchar,
        pub next: *mut zint_vector_string,
    }

    #[repr(C)]
    #[derive(Debug)]
    pub struct zint_vector {
        pub width: c_float,
        pub height: c_float,
        pub rectangles: *mut zint_vector_rect,
        pub hexagons: *mut c_void,
        pub strings: *mut zint_vector_string,
        pub circles: *mut c_void,
    }

    /// `shim.c` 的 `mag_zint_options`。
    #[repr(C)]
    #[derive(Debug)]
    pub struct mag_zint_options {
        pub symbology: c_int,
        pub input_mode: c_int,
        pub height: c_float,
        pub border_width: c_int,
        pub output_options: c_int,
        pub option_1: c_int,
        pub option_2: c_int,
        pub option_3: c_int,
        pub show_hrt: c_int,
        pub warn_level: c_int,
    }

    unsafe extern "C" {
        pub fn mag_zint_encode(
            options: *const mag_zint_options,
            data: *const c_uchar,
            length: c_int,
            status: *mut c_int,
        ) -> *mut zint_symbol;
        pub fn mag_zint_errtxt(symbol: *const zint_symbol) -> *const c_char;
        pub fn mag_zint_vector(symbol: *const zint_symbol) -> *const zint_vector;
        pub fn mag_zint_delete(symbol: *mut zint_symbol);
    }
}

/// 编码参数，字段的意思见 Zint 手册（`third_party/zint/docs/manual.txt`）。[`Options::new`] 给的是 Zint 的默认值。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Options {
    pub symbology: i32,
    pub input_mode: i32,
    /// 条高，单位是模块；不大于 0 时用码制的默认值。
    pub height: f32,
    pub border_width: i32,
    pub output_options: i32,
    pub option_1: i32,
    pub option_2: i32,
    pub option_3: i32,
    pub show_hrt: bool,
    pub warn_level: i32,
}

impl Options {
    pub fn new(symbology: i32) -> Self {
        Self {
            symbology,
            input_mode: consts::DATA_MODE,
            height: 0.0,
            border_width: 0,
            output_options: 0,
            option_1: -1,
            option_2: 0,
            option_3: 0,
            show_hrt: true,
            warn_level: consts::WARN_DEFAULT,
        }
    }
}

/// Zint 报的错误或警告：返回值（`consts::ZINT_*`）和它的说明（英文，如 `Error 304: …`）。
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{message}")]
pub struct ZintError {
    pub code: i32,
    pub message: String,
}

/// 一根条（或保护框的一边），左上角在 `(x, y)`。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Rect {
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
}

/// 可读文字怎么对齐 `x`。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Align {
    Centre,
    Left,
    Right,
}

/// 一段可读文字：`y` 是基线，`x` 按 `align` 是中点、左端或右端；`size` 是字号，`width` 是 Zint 估的宽度。
#[derive(Debug, Clone, PartialEq)]
pub struct Text {
    pub x: f32,
    pub y: f32,
    pub size: f32,
    pub width: f32,
    pub align: Align,
    pub text: String,
}

/// 编好的条码。
#[derive(Debug, Clone, PartialEq)]
pub struct Encoded {
    /// 整个符号（含静区和可读文字）的宽和高。
    pub width: f32,
    pub height: f32,
    pub rects: Vec<Rect>,
    pub texts: Vec<Text>,
    /// 生成了，但 Zint 给了警告（如自动加了 ECI）。
    pub warning: Option<ZintError>,
}

/// 释放 `zint_symbol` 的守卫。
struct Symbol(*mut raw::zint_symbol);

impl Drop for Symbol {
    fn drop(&mut self) {
        // SAFETY: 指针来自 mag_zint_encode，非空，只在这里释放一次。
        unsafe { raw::mag_zint_delete(self.0) }
    }
}

impl Symbol {
    fn message(&self) -> String {
        // SAFETY: symbol 有效；errtxt 是结构里的定长数组，Zint 保证以 NUL 结尾。
        unsafe { CStr::from_ptr(raw::mag_zint_errtxt(self.0)) }
            .to_string_lossy()
            .into_owned()
    }
}

/// 编码 `data`（按 `options.input_mode` 解释），返回矢量输出。
pub fn encode(options: &Options, data: &[u8]) -> Result<Encoded, ZintError> {
    let length = c_int::try_from(data.len()).map_err(|_| ZintError {
        code: consts::ZINT_ERROR_TOO_LONG,
        message: "input too long".to_owned(),
    })?;
    let raw_options = raw::mag_zint_options {
        symbology: options.symbology,
        input_mode: options.input_mode,
        height: options.height,
        border_width: options.border_width,
        output_options: options.output_options,
        option_1: options.option_1,
        option_2: options.option_2,
        option_3: options.option_3,
        show_hrt: c_int::from(options.show_hrt),
        warn_level: options.warn_level,
    };
    // 长度为 0 时 Zint 把输入当成 NUL 结尾的字符串去量长度（strlen），空的切片要换成一个 NUL，
    // Zint 量出 0，报“没有输入”
    let source = if data.is_empty() {
        b"\0".as_slice()
    } else {
        data
    };
    let mut status: c_int = 0;
    // SAFETY: 参数结构在调用期间有效；source 至少有 length 个字节，length 为 0 时以 NUL 结尾（Zint 按长度读，
    // 长度为 0 时读到 NUL 为止）；status 可写。
    let pointer =
        unsafe { raw::mag_zint_encode(&raw_options, source.as_ptr(), length, &mut status) };
    if pointer.is_null() {
        return Err(ZintError {
            code: consts::ZINT_ERROR_MEMORY,
            message: "out of memory".to_owned(),
        });
    }
    let symbol = Symbol(pointer);
    if status >= consts::ZINT_ERROR {
        return Err(ZintError {
            code: status,
            message: symbol.message(),
        });
    }
    let warning = (status != 0).then(|| ZintError {
        code: status,
        message: symbol.message(),
    });
    // SAFETY: 编码成功后 vector 指向 Zint 分配的矢量输出，随 symbol 一起释放；这里只读。
    let vector = unsafe { raw::mag_zint_vector(symbol.0).as_ref() }.ok_or_else(|| ZintError {
        code: consts::ZINT_ERROR_MEMORY,
        message: "no vector output".to_owned(),
    })?;
    let mut rects = Vec::new();
    let mut rect = vector.rectangles;
    // SAFETY: 链表的每一项都由 Zint 分配，以空指针结尾，在 symbol 释放之前有效。
    while let Some(item) = unsafe { rect.as_ref() } {
        // -1 是前景色；别的是 Ultracode 的彩色模块，这里用到的码制都没有
        if item.colour <= 0 {
            rects.push(Rect {
                x: item.x,
                y: item.y,
                width: item.width,
                height: item.height,
            });
        }
        rect = item.next;
    }
    let mut texts = Vec::new();
    let mut string = vector.strings;
    // SAFETY: 同上；text 以 NUL 结尾。
    while let Some(item) = unsafe { string.as_ref() } {
        if !item.text.is_null() {
            // SAFETY: Zint 保证 text 以 NUL 结尾。
            let text = unsafe { CStr::from_ptr(item.text.cast::<c_char>()) }
                .to_string_lossy()
                .into_owned();
            texts.push(Text {
                x: item.x,
                y: item.y,
                size: item.fsize,
                width: item.width,
                align: match item.halign {
                    1 => Align::Left,
                    2 => Align::Right,
                    _ => Align::Centre,
                },
                text,
            });
        }
        string = item.next;
    }
    Ok(Encoded {
        width: vector.width,
        height: vector.height,
        rects,
        texts,
        warning,
    })
}

#[cfg(test)]
mod tests {
    use super::consts::*;
    use super::*;

    #[test]
    fn ean13_adds_the_check_digit_and_quiet_zones() {
        let mut options = Options::new(BARCODE_EAN13);
        options.output_options = BARCODE_QUIET_ZONES;
        let ean = encode(&options, b"590123412345").unwrap();
        let text: String = ean.texts.iter().map(|t| t.text.as_str()).collect();
        assert_eq!(text, "5901234123457");
        // 95 个模块，加左 11、右 7 的静区
        assert!((ean.width - 113.0).abs() < 0.01, "{}", ean.width);
        // 12 位编进条里的数字各 2 根条，左、中、右三组护线各 2 根
        assert_eq!(ean.rects.len(), 12 * 2 + 6);
        assert!(ean.warning.is_none());
    }

    #[test]
    fn errors_carry_zints_code_and_message() {
        let error = encode(&Options::new(BARCODE_EAN13), b"5901234123450").unwrap_err();
        assert_eq!(error.code, ZINT_ERROR_INVALID_CHECK);
        assert!(error.message.starts_with("Error "), "{}", error.message);
        let error = encode(&Options::new(BARCODE_EAN13), b"59A").unwrap_err();
        assert_eq!(error.code, ZINT_ERROR_INVALID_DATA);
    }

    /// 空的输入不能让 Zint 去量 NUL 结尾的长度（模糊测试在 ASan 下找到的越界读）。
    #[test]
    fn empty_input_is_an_error_not_a_read_past_the_buffer() {
        for symbology in [
            BARCODE_EAN13,
            BARCODE_CODE39,
            BARCODE_DATAMATRIX,
            BARCODE_PDF417,
        ] {
            let error = encode(&Options::new(symbology), &[]).unwrap_err();
            assert_eq!(error.code, ZINT_ERROR_INVALID_DATA, "{}", error.message);
        }
        // 只有 NUL 的输入按长度 1 读
        assert!(encode(&Options::new(BARCODE_DATAMATRIX), b"\0").is_ok());
    }

    #[test]
    fn gs1_check_digits_fail_only_when_warnings_are_errors() {
        let mut options = Options::new(BARCODE_GS1_128);
        options.input_mode = GS1_MODE | GS1PARENS_MODE;
        // SSCC 的校验位应为 5
        let wrong = b"(00)123456789012345670";
        let lenient = encode(&options, wrong).unwrap();
        assert!(lenient.warning.is_some());
        options.warn_level = WARN_FAIL_ALL;
        assert_eq!(
            encode(&options, wrong).unwrap_err().code,
            ZINT_ERROR_NONCOMPLIANT
        );
        let right = encode(&options, b"(00)123456789012345675").unwrap();
        assert_eq!(right.texts[0].text, "(00)123456789012345675");
    }

    #[test]
    fn data_matrix_has_no_text_and_unicode_gets_an_eci() {
        let mut options = Options::new(BARCODE_DATAMATRIX);
        options.input_mode = UNICODE_MODE;
        options.option_3 = DM_SQUARE;
        let plain = encode(&options, b"ABC123").unwrap();
        assert!(plain.texts.is_empty());
        // 6 个字要 12×12；没开静区
        assert!((plain.width - 12.0).abs() < 0.01, "{}", plain.width);
        assert!((plain.width - plain.height).abs() < 0.01);
        let chinese = encode(&options, "提单".as_bytes()).unwrap();
        assert!(
            chinese.warning.is_some(),
            "非 Latin-1 的字自动加 ECI，给警告"
        );
    }
}
