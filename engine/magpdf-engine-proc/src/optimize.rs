//! 优化保存的任务进程部分（《接口协议》12.3）：主进程用 `doc.writeCopy` 把文档现在的内容写成一份快照，这里做无损
//! 优化、拿 PDFium 逐页自检（[`magpdf_engine::optimize`]），写到用户选的位置。进度按自检比过的页数报。
//!
//! 写法和导出图片一样（[`write_file`]）：写完整了才换成目标名，半截的结果不会留在那里。用户在“另存为”里点过覆盖，
//! 原来的同名文件换掉。

use std::io::Write as _;
use std::path::Path;
use std::sync::Arc;

use magpdf_engine::optimize::optimize_copy;
use magpdf_ipc::messages::JobLine;
use pdfium_sys::Library;

use crate::output_file::{explain, write_file};

/// 优化 `source` 写到 `file`，返回做完了要报的那一行。`progress(比完几页, 一共几页)`。
pub fn run(source: &str, file: &str, progress: impl FnMut(u32, u32)) -> Result<JobLine, String> {
    let bytes = std::fs::read(source).map_err(|error| format!("读不到要优化的文档：{error}"))?;
    let lib = Library::init().map_err(|error| format!("PDFium 没能启动：{error}"))?;
    let copy = optimize_copy(&lib, Arc::new(bytes), progress).map_err(|error| error.to_string())?;
    let target = Path::new(file);
    write_file(target, true, |out| {
        out.write_all(&copy.bytes)?;
        out.flush()?;
        out.get_ref().sync_all()
    })
    .map_err(|error| {
        let name = target.file_name().unwrap_or_default().to_string_lossy();
        format!("写不了 {name}：{}", explain(&error))
    })?;
    Ok(JobLine::Optimized {
        pages: copy.pages,
        bytes: copy.bytes.len() as u64,
        fallback: copy.fallback,
    })
}
