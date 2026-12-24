//! 组件与标签服务（方案 3.1、第 10、11 节）：按《组件参数定义》生成组件，条码生成（Zint）与识别（ZXing-C++），
//! 校验位检查、批量生成与打印。桌面原型的 QR 码编码、交给 Zint 的几种条码（[`barcode`]）、货代编号的校验、
//! 大写数量与金额的转换、批量生成的占位符和组件参数定义在这里实现。
#![forbid(unsafe_code)]

pub mod amount_words;
pub mod barcode;
pub mod freight;
pub mod number_scan;
pub mod params;
pub mod qr;
pub mod template;
