//! 组件与标签服务（方案 3.1、第 10、11 节）：按《组件参数定义》生成组件，条码生成（Zint）与识别（ZXing-C++），
//! 校验位检查、批量生成与打印。桌面原型的 QR 码编码和组件参数定义在这里实现。
#![forbid(unsafe_code)]

pub mod params;
pub mod qr;
