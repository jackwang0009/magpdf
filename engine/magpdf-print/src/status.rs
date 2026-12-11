//! 打印机状态和端口的判断（纯函数，哪个平台都能测）：把 `EnumPrintersW` 报的状态位、属性位和端口名翻成
//! 界面认的几个状态、是不是打印到文件。

use magpdf_ipc::messages::PrinterStatus;

// `PRINTER_STATUS_*`（winspool.h）。写成数字而不是引 `windows` 的常量，这样这个模块在别的系统上也能编。
const STATUS_PAUSED: u32 = 0x0000_0001;
const STATUS_ERROR: u32 = 0x0000_0002;
const STATUS_PAPER_JAM: u32 = 0x0000_0008;
const STATUS_PAPER_OUT: u32 = 0x0000_0010;
const STATUS_PAPER_PROBLEM: u32 = 0x0000_0040;
const STATUS_OFFLINE: u32 = 0x0000_0080;
const STATUS_OUTPUT_BIN_FULL: u32 = 0x0000_0800;
const STATUS_NOT_AVAILABLE: u32 = 0x0000_1000;
const STATUS_NO_TONER: u32 = 0x0004_0000;
const STATUS_USER_INTERVENTION: u32 = 0x0010_0000;
const STATUS_OUT_OF_MEMORY: u32 = 0x0020_0000;
const STATUS_DOOR_OPEN: u32 = 0x0040_0000;
const STATUS_SERVER_UNKNOWN: u32 = 0x0080_0000;
/// `PRINTER_ATTRIBUTE_WORK_OFFLINE`：用户在系统里选了“脱机使用打印机”。
const ATTRIBUTE_WORK_OFFLINE: u32 = 0x0000_0400;

/// 脱机、暂停、出错之外都算就绪（正在打印、在预热、在处理，都还能收新任务）。几个状态同时出现时，脱机
/// 最根本，其次是暂停，最后才是出错。
pub fn status_from_flags(status: u32, attributes: u32) -> PrinterStatus {
    let offline = STATUS_OFFLINE | STATUS_NOT_AVAILABLE | STATUS_SERVER_UNKNOWN;
    let error = STATUS_ERROR
        | STATUS_PAPER_JAM
        | STATUS_PAPER_OUT
        | STATUS_PAPER_PROBLEM
        | STATUS_OUTPUT_BIN_FULL
        | STATUS_NO_TONER
        | STATUS_USER_INTERVENTION
        | STATUS_OUT_OF_MEMORY
        | STATUS_DOOR_OPEN;
    if status & offline != 0 || attributes & ATTRIBUTE_WORK_OFFLINE != 0 {
        PrinterStatus::Offline
    } else if status & STATUS_PAUSED != 0 {
        PrinterStatus::Paused
    } else if status & error != 0 {
        PrinterStatus::Error
    } else {
        PrinterStatus::Ready
    }
}

/// 这台打印机是不是打印到文件：端口是 `PORTPROMPT:`（开始打印时弹“另存为”，Microsoft Print to PDF 就是）
/// 或者 `FILE:`。一台打印机可以挂几个端口，`EnumPrintersW` 用逗号隔开，有一个是就算。
pub fn port_prints_to_file(ports: &str) -> bool {
    ports.split(',').any(|port| {
        let port = port.trim();
        port.eq_ignore_ascii_case("PORTPROMPT:") || port.eq_ignore_ascii_case("FILE:")
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn idle_printer_is_ready() {
        assert_eq!(status_from_flags(0, 0), PrinterStatus::Ready);
        // 正在打印（0x400）、预热（0x10000）、处理中（0x4000）都还能收任务
        assert_eq!(
            status_from_flags(0x400 | 0x4000 | 0x1_0000, 0),
            PrinterStatus::Ready
        );
    }

    #[test]
    fn offline_flags_map_to_offline() {
        assert_eq!(status_from_flags(STATUS_OFFLINE, 0), PrinterStatus::Offline);
        assert_eq!(
            status_from_flags(STATUS_NOT_AVAILABLE, 0),
            PrinterStatus::Offline
        );
        assert_eq!(
            status_from_flags(STATUS_SERVER_UNKNOWN, 0),
            PrinterStatus::Offline
        );
        assert_eq!(
            status_from_flags(0, ATTRIBUTE_WORK_OFFLINE),
            PrinterStatus::Offline
        );
    }

    #[test]
    fn paused_and_error_are_told_apart() {
        assert_eq!(status_from_flags(STATUS_PAUSED, 0), PrinterStatus::Paused);
        for flag in [
            STATUS_ERROR,
            STATUS_PAPER_JAM,
            STATUS_PAPER_OUT,
            STATUS_PAPER_PROBLEM,
            STATUS_OUTPUT_BIN_FULL,
            STATUS_NO_TONER,
            STATUS_USER_INTERVENTION,
            STATUS_OUT_OF_MEMORY,
            STATUS_DOOR_OPEN,
        ] {
            assert_eq!(
                status_from_flags(flag, 0),
                PrinterStatus::Error,
                "{flag:#x}"
            );
        }
    }

    #[test]
    fn offline_wins_over_paused_and_error() {
        assert_eq!(
            status_from_flags(STATUS_OFFLINE | STATUS_PAUSED, 0),
            PrinterStatus::Offline
        );
        assert_eq!(
            status_from_flags(STATUS_PAUSED | STATUS_ERROR, 0),
            PrinterStatus::Paused
        );
    }

    #[test]
    fn print_to_file_ports_are_recognized() {
        assert!(port_prints_to_file("PORTPROMPT:"));
        assert!(port_prints_to_file("portprompt:"));
        assert!(port_prints_to_file("FILE:"));
        assert!(port_prints_to_file("LPT1:, FILE:"));
        assert!(!port_prints_to_file("USB001"));
        assert!(!port_prints_to_file("192.168.1.20"));
        assert!(!port_prints_to_file("nul:"));
        assert!(!port_prints_to_file(""));
        // 打印到固定文件的端口是静默写文件，不会弹“另存为”
        assert!(!port_prints_to_file("C:\\out\\print.prn"));
    }
}
