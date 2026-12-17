//! 子进程退出码的写法：日志里记“引擎异常退出，退出码 0xC0000005（访问冲突）”。

/// 退出码写成日志里的样子。Windows 的异常退出码是 NTSTATUS（`0xC0000005` 这一类，按 `i32` 读是负数），
/// 用十六进制写，认识的带上名字；普通的小数字（0、1、101）按十进制写。取不到退出码写“未知”。
pub fn describe(code: Option<i32>) -> String {
    let Some(code) = code else {
        return "未知".to_owned();
    };
    if (0..0x1000).contains(&code) {
        return code.to_string();
    }
    // 按无符号数读：-1073741819 就是 0xC0000005
    let unsigned = code as u32;
    let name = match unsigned {
        0xC000_0005 => Some("访问冲突"),
        0xC000_001D => Some("非法指令"),
        0xC000_0094 => Some("整数除以零"),
        0xC000_00FD => Some("栈溢出"),
        0xC000_0374 => Some("堆损坏"),
        0xC000_0409 => Some("程序主动中止或栈缓冲区溢出"),
        0xC000_013A => Some("被 Ctrl+C 终止"),
        _ => None,
    };
    match name {
        Some(name) => format!("{unsigned:#010X}（{name}）"),
        None => format!("{unsigned:#010X}"),
    }
}

#[cfg(test)]
mod tests {
    use super::describe;

    #[test]
    fn small_codes_are_decimal() {
        assert_eq!(describe(Some(0)), "0");
        assert_eq!(describe(Some(1)), "1");
        assert_eq!(describe(Some(101)), "101");
    }

    #[test]
    fn ntstatus_codes_are_hex_with_a_name() {
        assert_eq!(
            describe(Some(0xC000_0005_u32 as i32)),
            "0xC0000005（访问冲突）"
        );
        assert_eq!(describe(Some(-1_073_741_819)), "0xC0000005（访问冲突）");
        assert_eq!(
            describe(Some(0xC000_00FD_u32 as i32)),
            "0xC00000FD（栈溢出）"
        );
        assert_eq!(describe(Some(0xE06D_7363_u32 as i32)), "0xE06D7363");
    }

    #[test]
    fn a_missing_code_is_unknown() {
        assert_eq!(describe(None), "未知");
    }
}
