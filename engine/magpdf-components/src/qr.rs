use qrcodegen::{DataTooLong, QrCode, QrSegment, Version};

pub use qrcodegen::QrCodeEcc as ErrorCorrection;

pub const QUIET_ZONE: i32 = 4;
/// 版本 40-L 最多能写入 7089 个数字。更长的输入在编码前即可拒绝。
pub const MAX_INPUT_BYTES: usize = 7089;

pub fn correction_level(code: &str) -> Option<ErrorCorrection> {
    match code {
        "L" => Some(ErrorCorrection::Low),
        "M" => Some(ErrorCorrection::Medium),
        "Q" => Some(ErrorCorrection::Quartile),
        "H" => Some(ErrorCorrection::High),
        _ => None,
    }
}

pub fn encode(content: &str, level: ErrorCorrection) -> Result<QrCode, DataTooLong> {
    let segments = if content.is_ascii() {
        QrSegment::make_segments(content)
    } else {
        vec![
            QrSegment::make_eci(26), // UTF-8
            QrSegment::make_bytes(content.as_bytes()),
        ]
    };
    QrCode::encode_segments_advanced(&segments, level, Version::MIN, Version::MAX, None, false)
}
