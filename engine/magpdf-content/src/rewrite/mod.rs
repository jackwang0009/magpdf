//! 重写层：只改被修改的对象的字节，其余字节原样保留；改过的内容流用增量更新写回文件。
//!
//! - [`plan_page`]：纯函数。输入一页的对应结果和“要改哪些对象”，输出每一段内容流的新字节。
//!   做法是在原字节上打补丁，所以没有修改时输出就是输入；写不出和 PDFium 等价的结果时明确拒绝
//!   （[`RewriteError::Unsupported`]），调用方把这一页交给 PDFium 的生成器。
//! - [`save_incremental`]：把新字节写进文件。内容流被多页共用时另建一条流并重写页字典；
//!   重写不了的页原样留着并报告出来。
//! - [`optimize`]：无损优化一份完整重写出来的文件（合并相同的流、重新压缩、装进对象流）。
//! - [`merge_color_spaces`]、[`merge_resources`]：存盘时把改颜色、改剪切时复制出来的、内容相同的定义并成一个。
//! - [`write_inks`]：给单页文件里的对象写上 CMYK、专色这些颜色，让 PDFium 重新解析。
//! - [`clip_probe`]、[`strip_clips`]：改剪切路径时要的单页文件（照形状剪切的样本、去掉剪切）。

mod clip;
mod merge;
mod optimize;
mod paint;
mod plan;
mod save;

pub use clip::{ClipOp, clip_probe, strip_clips};
pub use merge::{merge_color_spaces, merge_resources};
pub use optimize::{OptimizeError, OptimizeStats, OptimizedDocument, optimize};
pub use paint::{Ink, InkColor, ObjectInks, PaintError, probe_page, write_inks};
pub use plan::{EditSet, EditTarget, PageRewrite, RewriteError, plan_page};
pub use save::{
    CompactedDocument, PageUpdate, SavedDocument, reachable_objects, save_full_rewrite,
    save_incremental, save_reachable,
};
