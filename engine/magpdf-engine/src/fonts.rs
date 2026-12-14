//! 系统字体列表（《接口协议》6.10 `font.system`）：常规、粗体、斜体的字体文件按族合成一项，
//! 族名的取法、排序、过滤都在 [`magpdf_text::fontmatch`] 里。
//!
//! 列表在进程里只扫一次（[`FontLibrary::shared`]），之后直接用。第一次要扫描字体目录，花的时间和机器上装的
//! 字体多少有关，所以不要在 PDFium 线程里第一个去调它。

use magpdf_text::fontmatch::FontLibrary;
pub use magpdf_text::fontmatch::SystemFamily;

/// 系统里的字体族：有常用汉字的在前，各自按族名排，没有重复的族，不含 `@` 打头的竖排字体和符号字体。
pub fn system_families() -> &'static [SystemFamily] {
    FontLibrary::shared().families()
}
