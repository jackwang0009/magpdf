//! 打印机接口的错误。报错文字是中文，可以直接给用户看（任务进程原样写进 `Failed`，主进程原样放进
//! `RpcError`）。不带文档内容、文件路径和文件名。

/// 打印机接口的错误。
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum PrintError {
    /// 系统里没有这台打印机。
    #[error("找不到打印机“{0}”，它可能已经被删除，或者没有连上")]
    PrinterNotFound(String),
    /// 打印机现在脱机，开不了打印任务。
    #[error(
        "打印机“{0}”现在是脱机状态。请先把打印机连好、开机，或者在系统的打印机设置里取消“脱机使用打印机”，然后再打印"
    )]
    Offline(String),
    /// 驱动设置（`DEVMODE`）有问题：格式不对、不是这台打印机的、驱动不认。文字说明原因。
    #[error("{0}")]
    DevMode(String),
    /// Windows 接口返回了错误。`what` 说明在做什么，`code` 是系统错误码，方便查问题。
    #[error("{what}失败（系统错误码 {code}）")]
    Os { what: &'static str, code: u32 },
    /// 别的、已经写成了能给用户看的说明。
    #[error("{0}")]
    Other(String),
}

impl PrintError {
    /// 按系统错误码生成错误：认得的几个码换成更具体的说明，不认得的写成 [`PrintError::Os`]。
    pub fn from_os(what: &'static str, code: u32) -> Self {
        /// `ERROR_ACCESS_DENIED`
        const ACCESS_DENIED: u32 = 5;
        /// `ERROR_PATH_NOT_FOUND`
        const PATH_NOT_FOUND: u32 = 3;
        /// `ERROR_SHARING_VIOLATION`
        const SHARING_VIOLATION: u32 = 32;
        /// `ERROR_DISK_FULL`
        const DISK_FULL: u32 = 112;
        /// `ERROR_PRINT_CANCELLED`
        const PRINT_CANCELLED: u32 = 63;
        match code {
            ACCESS_DENIED => Self::Other(format!(
                "{what}失败：没有权限（系统错误码 {code}）。如果是打印到文件，请换一个有写入权限的文件夹"
            )),
            PATH_NOT_FOUND => Self::Other(format!(
                "{what}失败：找不到要写入的文件夹（系统错误码 {code}）"
            )),
            SHARING_VIOLATION => Self::Other(format!(
                "{what}失败：输出文件正被别的程序占用（系统错误码 {code}），请关闭它或者换一个文件名"
            )),
            DISK_FULL => Self::Other(format!("{what}失败：磁盘空间不足（系统错误码 {code}）")),
            PRINT_CANCELLED => Self::Other(format!("{what}被取消了（系统错误码 {code}）")),
            _ => Self::Os { what, code },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn known_os_codes_have_specific_messages() {
        let message = PrintError::from_os("开始打印任务", 5).to_string();
        assert!(message.contains("没有权限"), "{message}");
        let message = PrintError::from_os("开始打印任务", 32).to_string();
        assert!(message.contains("占用"), "{message}");
        let message = PrintError::from_os("开始打印任务", 112).to_string();
        assert!(message.contains("磁盘空间不足"), "{message}");
    }

    #[test]
    fn unknown_os_codes_keep_the_code_in_the_message() {
        let error = PrintError::from_os("读取打印机", 1722);
        assert_eq!(
            error,
            PrintError::Os {
                what: "读取打印机",
                code: 1722
            }
        );
        assert!(error.to_string().contains("1722"));
    }

    #[test]
    fn printer_not_found_names_the_printer() {
        let message = PrintError::PrinterNotFound("标签机".to_owned()).to_string();
        assert!(message.contains("标签机"));
    }
}
