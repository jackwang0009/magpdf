//! PDFium 的 Rust 绑定（方案 12 的 `engine/pdfium-sys/`）。
//!
//! 分两层：
//! - [`raw`]：bindgen 生成的原始 FFI，一比一对应 PDFium 公共头文件；
//! - 顶层类型：最小的安全封装，把句柄寿命、线程约束和错误码翻译成 Rust 类型。
//!   工作区内只有本 crate 允许出现 `unsafe`（《工程规范》4），其他 crate 一律通过这一层调用。
//!
//! 线程模型：PDFium 不是线程安全的，[`Library`] 不 `Send`/`Sync`，由它派生的所有句柄都借用它，
//! 因此所有 PDFium 调用必然在同一线程（方案 3.3 的"PDFium 专用线程"）。
//!
//! 默认链接的是我们自己的修补版 PDFium 预编译库（`scripts/fetch-pdfium-prebuilt.ps1`；magpdf-pdfium 的 `mag/main`，
//! 上游 `chromium/8138` 加 12 个补丁，补丁只改内容流生成器，清单见 `third_party/pdfium/README.md`）。
//! P0 往返基线（V02）当初用的 pdfium-binaries 原版，现在用 `-Flavor stock` 装到 `third_party/pdfium-prebuilt-stock/`，
//! 只给两种 PDFium 对比的实验用。`MAG_*` 扩展（目前没有）将来通过同一套机制暴露。
#![deny(unsafe_op_in_unsafe_fn)]

pub mod raw;

mod annot;
mod bitmap;
mod clip;
mod document;
/// 编辑相关（P0 V08）：文字对象读写、新建字体与文字对象、字形度量与路径对象。
pub mod edit;
mod error;
mod font;
mod geom;
mod image;
mod library;
mod object;
mod page;
mod placed;
mod text;
mod tile;

pub use annot::{Annot, Annotation, FormEnvironment, generates_appearance};
pub use bitmap::Bitmap;
pub use clip::ClipBoxes;
pub use document::{Document, PageGeometry, PageXObject, SaveFlags, Security};
pub use edit::{ContentMark, LoadedFont, MarkValue};
pub use error::{Error, LoadError, Result};
pub use font::Font;
pub use geom::{Matrix, Rect, Rgba};
pub use library::Library;
pub use object::{
    ClipPoint, FillMode, LineCap, LineJoin, ObjectKind, PageObject, PathSegment, SegmentKind,
    TextRenderMode,
};
pub use page::{DetachedObject, Page, RenderFlags, RenderOptions};
#[cfg(windows)]
pub use placed::DeviceContext;
pub use placed::{Placement, Rotation, render_placed};
pub use text::{CharInfo, TextPage};
pub use tile::{
    HiddenObjects, LayerFilter, PageSurface, PixelRect, TILE_SIZE, draw_over,
    draw_over_in_strips_view, render_rect, render_rect_filtered, render_rect_in_strips,
    render_with_matrix,
};
