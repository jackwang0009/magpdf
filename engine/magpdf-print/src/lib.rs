//! 打印（方案 9.4、11.7，《交互设计》6.3）。
//!
//! 五块内容：
//! - [`layout`]：一页按打印设置落在纸上的排版；每张纸打印多页时用 [`nup`]（格子是拼版的 [`sheet`]）。预览（引擎
//!   进程的 `print.preview`）和真正打印（任务进程）调同一个函数，两边排出来的版一样；[`sides`] 是份数、双面时一面
//!   一面的先后；[`geometry`] 是纸张坐标和设备坐标的换算、分条渲染的网格计算；
//!   [`label`]、[`status`] 是标签打印机、打印机状态的判断；[`check`] 是打印设置里数值范围的检查；
//!   [`output`] 是打印到文件没做成之后清理输出文件。这几块都是纯计算（或只碰文件系统），哪个平台都能编译、
//!   能测；
//! - `win`（只在 Windows 上有）：打印机列表、驱动设置（`DEVMODE`）、纸张和能力、“属性”对话框、打印设备
//!   上下文。主进程和任务进程都用它；
//! - `render`（要开 `pdfium` 特性，只在 Windows 上有）：用 PDFium 把页面画到预览位图、打印机上。主进程不开
//!   这个特性，所以主进程不会链接 PDFium；
//! - [`barcode`]：打印前的条码检查（方案 11.5）。网格、模块宽度、两遍结果的配对这些计算是纯计算；渲染两遍、读条码
//!   的 `check_page` 要开 `check` 特性（带上 PDFium 和 ZXing-C++），只有引擎进程开。
//!
//! `unsafe` 只出现在 `win` 和 `render` 里，调 Windows 接口和 PDFium 的地方，每处都写了 `// SAFETY:`。

#![deny(unsafe_code)]

pub mod barcode;
pub mod check;
pub mod error;
pub mod geometry;
pub mod label;
pub mod layout;
pub mod nup;
pub mod output;
pub mod sheet;
pub mod sides;
pub mod status;

#[cfg(feature = "pdfium")]
pub mod render;
#[cfg(windows)]
#[allow(unsafe_code)]
pub mod win;

pub use error::PrintError;
