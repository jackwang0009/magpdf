//! 按整行改字（`text.line`、`edit.setText` 的 `scope: "line"`）在引擎层的测试。
//!
//! PDF 都是现做的：手写的内容流（`TJ` 字距、`1 Tf` 加矩阵缩放、斜体、旋转、页面 `/Rotate`、标准字体、简单编码）
//! 和 PDFium 现做的（中文子集字体和标准字体混排）。一个进程里同时只能有一个 PDFium，用到它的测试都先拿
//! [`crate::pdfium_lock`]；机器上缺要用的中文字体时，测试打印一句说明就跳过，不当成失败。
//!
//! 每个改字的用例都要查：改完这一行的字对（存盘重开之后复制出来的字和重新读出来的一行都是新文字，PDFium 的查找
//! 找得到跨中英文界限的词），没碰到的对象一个像素都没变（前面的）或者只沿基线平移（后面的；靠右、居中的栏位前面的
//! 也平移，见 `align`），撤销、重做之后对象、层级、编号、画面、保存出来的文件都回到原样。

mod align;
mod basic;
mod check;
mod corpus;
mod geometry;
mod limits;
mod mixed;
mod perf;
mod spacing;
mod support;
mod verify;
