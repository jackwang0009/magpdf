//! 系统错误码。

use windows::Win32::Foundation::GetLastError;

/// 刚才那个 Win32 调用失败的原因（`GetLastError`）。
pub(super) fn last_error() -> u32 {
    // SAFETY: 没有参数，只读本线程的错误码。
    unsafe { GetLastError().0 }
}

/// `windows` crate 的 `Error` 里是 HRESULT：来自 Win32 错误码的（`0x8007xxxx`）还原成原来的错误码，别的原样给。
pub(super) fn code_of(error: &windows::core::Error) -> u32 {
    let hresult = error.code().0.cast_unsigned();
    if hresult >> 16 == 0x8007 {
        hresult & 0xFFFF
    } else {
        hresult
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::core::HRESULT;

    #[test]
    fn win32_hresult_is_turned_back_into_the_error_code() {
        let error = windows::core::Error::from(HRESULT::from_win32(1801));
        assert_eq!(code_of(&error), 1801);
        let error = windows::core::Error::from(HRESULT(0x8000_4005_u32.cast_signed()));
        assert_eq!(code_of(&error), 0x8000_4005);
    }
}
