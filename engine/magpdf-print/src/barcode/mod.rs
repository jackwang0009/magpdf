//! 打印前的条码检查（方案 11.5、11.7，《交互设计》6.3、6.6）。
//!
//! 一页一页查：先把页面本身渲染成亮度图，交给 ZXing-C++ 找条码、解码（“页面上有哪些条码”），再把
//! 整张纸按打印出来的样子渲染一遍，同样找一遍，两遍对一对：原页面读得出、打印出来读不出的是 `unreadable`；
//! 条码有一部分落在可打印区域外面的是 `cut`；模块宽度（最窄的条、最小的格子，打在纸上的尺寸）低于建议值的是
//! `smallModule`。
//!
//! 原页面那一遍的分辨率按页面大小定（[`grid::page_dpi`]）：600 dpi 起步（A4 就是 600 dpi，约 3500 万个像素），
//! 页面小的时候提高，提到这一遍的总像素约 1600 万为止，最高 2400 dpi（4 × 6 英寸约 816 dpi，100 × 100 mm
//! 约 1016 dpi，30 × 30 mm 和更小的是 2400 dpi），再受每遍 4000 万个像素、一边 65000 个像素的上限约束。
//! 小页面多半是缩小过的标签，条码的模块只有 0.05–0.1 mm，600 dpi 下只有 1–2 个像素，ZXing 找不找得到要看采样的
//! 相位，所以要提高。ZXing 要每个模块至少约 2 个像素才稳稳找得到（Code 128 实测，每种模块宽度试 6 个小数位置：
//! 1.9 个像素以上 6 个都找得到，1.65 个像素左右找到 4 个，1.6 个像素以下一个也找不到），所以 A4（600 dpi）上细于约
//! 0.08 mm 的模块、比 A4 大得多（分辨率降到 600 dpi 以下）的页面上更粗一些的模块，仍然可能找不到。测的办法见引擎进程
//! 端到端测试里的 `print_check_detection_limits`（`--ignored` 才跑）。
//!
//! 分成几块：
//! - [`grid`]：两遍渲染的网格（分辨率、像素上限、能不能省掉第二遍）和位图坐标换成纸张坐标；
//! - [`measure`]：在亮度图上量模块宽度，把一维码竖向的范围量准；
//! - [`pairing`]：建议值、`cut`、`smallModule` 的判定，两遍结果的配对，排序和截断文本；
//! - `scan`（要开 `check` 特性）：用 PDFium 渲染两遍、用 ZXing 读码，把上面几块串起来（[`check_page`]）。
//!
//! 页面上选中一个对象时的回读（`barcode.read`）另有两块：[`readback`]（纯计算：画哪一块、读出来的和组件参数对
//! 不对得上、静区干不干净）和 `inspect`（要开 `check` 特性：渲染、读码、逐项核对）。
//!
//! 纯计算的几块哪个平台都能编译、能测；只有 `scan`、`inspect` 链接 PDFium 和 ZXing，主进程不开 `check` 特性，
//! 所以不会链接它们。

pub mod grid;
#[cfg(feature = "check")]
mod inspect;
pub mod measure;
pub mod pairing;
pub mod readback;
#[cfg(feature = "check")]
mod scan;

#[cfg(feature = "check")]
pub use inspect::{Capture, Inspection, capture, inspect};
#[cfg(feature = "check")]
pub use scan::{check_page, symbology_of};

use crate::layout::LayoutError;

/// 检查失败。报错文字可以直接给用户看。
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum CheckError {
    /// 页面、纸张、可打印区域、缩放或偏移不合法（排版算不出来）。
    #[error(transparent)]
    Layout(#[from] LayoutError),
    /// 打印机的点数、纸张的尺寸对不上：纸张或可打印区域换成点数之后是 0 或者负的。
    #[error("纸张尺寸或打印机分辨率不合法")]
    Device,
    /// 渲染页面或者读条码失败。
    #[error("{0}")]
    Failed(String),
}
