//! 任务进程（方案 3.3、《接口协议》6.12）：引擎程序带 `--job` 启动时不接管道，从标准输入读一行 [`JobSpec`]，
//! 做完就退出。批量生成、按网格拆分、拼版这类长任务在这里跑，不占编辑进程的 PDFium 线程；读的是编辑进程写出来的
//! 当前文档（`batch.prepare`、`batch.prepareTable`、`page.extract`），所以没保存的修改也在结果里。按表格批量生成
//! 另读一份要生成的行（`batch.prepareTable` 写的 JSON），不再读表格。
//!
//! 进度和结果按行写到标准输出（[`JobLine`]），主进程转成 `job.progress`、`job.done`、`job.failed` 事件。取消时
//! 主进程直接结束这个进程；结果先写在同目录的临时文件里，做完才换成 `output`，半截的不会留在那里。
//! 打印没有结果文件：页面直接送进打印队列，没有 `EndDoc` 就结束的任务系统会丢掉（见 [`print`]）。导出图片一页
//! 一个文件，写法见 [`export`]；优化保存见 [`optimize`]。

use std::io::{BufRead, Write};
use std::path::Path;

use anyhow::{Context, Result};
use magpdf_engine::batch::{self, BatchError, SerialBatch};
use magpdf_engine::impose::{ImposeError, Layout};
use magpdf_engine::split::{self, Grid, Margins, SplitError};
use magpdf_ipc::messages::{BatchTableData, ImposeLayout, JobLine, JobSpec, PrintSettings};
use pdfium_sys::Library;

use crate::{export, optimize};

/// 读一行任务，做完。返回进程的退出码：做成了是 0。
pub fn run() -> Result<i32> {
    let mut line = String::new();
    std::io::stdin()
        .lock()
        .read_line(&mut line)
        .context("读不到任务")?;
    let spec: JobSpec = serde_json::from_str(&line).context("任务看不懂")?;
    let outcome = match spec {
        JobSpec::BatchSerial {
            source,
            output,
            total,
            start,
            step,
        } => batch_serial(&source, &output, SerialBatch { total, start, step }).map(done),
        JobSpec::BatchTable {
            source,
            data,
            output,
        } => batch_table(&source, &data, &output).map(done),
        JobSpec::SplitGrid {
            source,
            output,
            cols,
            rows,
            margins,
            label_size,
        } => split_grid(
            &source,
            &output,
            Grid {
                cols,
                rows,
                margins: Margins {
                    top: margins.top,
                    right: margins.right,
                    bottom: margins.bottom,
                    left: margins.left,
                },
                label: label_size.map(|[width, height]| (width, height)),
            },
        )
        .map(done),
        JobSpec::Impose {
            source,
            output,
            layout,
        } => impose(&source, &output, &layout).map(done),
        JobSpec::Print {
            source,
            settings,
            output,
            hidden,
            max_dpi,
        } => print(&source, &settings, output.as_deref(), &hidden, max_dpi),
        JobSpec::ExportImages {
            source,
            files,
            format,
            dpi,
            quality,
            backdrop,
            hidden,
            only,
        } => export::run(
            &export::Export {
                source: &source,
                files: &files,
                format,
                dpi,
                quality,
                backdrop,
                hidden: &hidden,
                only: only.as_deref(),
            },
            |done, total| emit(&JobLine::Progress { done, total }),
        )
        .map(done),
        JobSpec::Optimize { source, file } => optimize::run(&source, &file, |done, total| {
            emit(&JobLine::Progress { done, total });
        }),
    };
    Ok(match outcome {
        Ok(line) => {
            emit(&line);
            0
        }
        Err(message) => {
            emit(&JobLine::Failed { message });
            1
        }
    })
}

/// 做成了、只报页数的任务。
fn done(pages: u32) -> JobLine {
    JobLine::Done {
        pages,
        spool_job: None,
    }
}

fn emit(line: &JobLine) {
    let mut out = std::io::stdout().lock();
    // 主进程不读了（已经取消）时写不出去，也就不用管
    if let Ok(text) = serde_json::to_string(line) {
        let _ = writeln!(out, "{text}");
        let _ = out.flush();
    }
}

fn batch_serial(source: &str, output: &str, batch: SerialBatch) -> Result<u32, String> {
    let bytes = std::fs::read(source).map_err(|error| format!("读不到模板：{error}"))?;
    let lib = Library::init().map_err(|error| format!("PDFium 没能启动：{error}"))?;
    let generated = batch::generate(&lib, bytes, batch, |done, total| {
        emit(&JobLine::Progress { done, total });
        true
    })
    .map_err(|error| match error {
        BatchError::Pdfium(error) => format!("生成失败：{error}"),
        other => other.to_string(),
    })?;
    write_result(output, &generated.bytes)?;
    Ok(u32::try_from(generated.pages).unwrap_or(u32::MAX))
}

fn batch_table(source: &str, data: &str, output: &str) -> Result<u32, String> {
    let bytes = std::fs::read(source).map_err(|error| format!("读不到模板：{error}"))?;
    let data = std::fs::read(data).map_err(|error| format!("读不到要生成的数据：{error}"))?;
    // 解析出错的原话里可能带着表格的内容，不往外说
    let data: BatchTableData =
        serde_json::from_slice(&data).map_err(|_| "要生成的数据读不懂".to_owned())?;
    let lib = Library::init().map_err(|error| format!("PDFium 没能启动：{error}"))?;
    let generated = batch::generate_table(&lib, bytes, &data, |done, total| {
        emit(&JobLine::Progress { done, total });
        true
    })
    .map_err(|error| match error {
        BatchError::Pdfium(error) => format!("生成失败：{error}"),
        other => other.to_string(),
    })?;
    write_result(output, &generated.bytes)?;
    Ok(u32::try_from(generated.pages).unwrap_or(u32::MAX))
}

fn split_grid(source: &str, output: &str, grid: Grid) -> Result<u32, String> {
    let bytes = std::fs::read(source).map_err(|error| format!("读不到要拆的页：{error}"))?;
    let lib = Library::init().map_err(|error| format!("PDFium 没能启动：{error}"))?;
    let result = split::split(&lib, bytes, grid, |done, total| {
        emit(&JobLine::Progress {
            done: u32::try_from(done).unwrap_or(u32::MAX),
            total: u32::try_from(total).unwrap_or(u32::MAX),
        });
        true
    })
    .map_err(|error| match error {
        SplitError::Pdfium(error) => format!("拆分失败：{error}"),
        other => other.to_string(),
    })?;
    write_result(output, &result.bytes)?;
    Ok(u32::try_from(result.pages).unwrap_or(u32::MAX))
}

/// 拼版：`source` 是主进程用 `page.extract` 写的要拼的那几页（按先后）。进度数的是纸，开始时先报一次“0 张”。
fn impose(source: &str, output: &str, layout: &ImposeLayout) -> Result<u32, String> {
    let bytes = std::fs::read(source).map_err(|error| format!("读不到要拼的页：{error}"))?;
    let lib = Library::init().map_err(|error| format!("PDFium 没能启动：{error}"))?;
    let result =
        magpdf_engine::impose::impose(&lib, bytes, &Layout::from(layout), |done, total| {
            emit(&JobLine::Progress {
                done: u32::try_from(done).unwrap_or(u32::MAX),
                total: u32::try_from(total).unwrap_or(u32::MAX),
            });
            true
        })
        .map_err(|error| match error {
            ImposeError::Pdfium(error) => format!("拼版失败：{error}"),
            other => other.to_string(),
        })?;
    write_result(output, &result.bytes)?;
    Ok(u32::try_from(result.pages).unwrap_or(u32::MAX))
}

/// 打印：`source` 是主进程用 `page.extract` 写的要打的那几页（已经是打印的先后，重复的页取了几份就打几次），
/// 一面一面送进打印机（一页一张时一面是一页，每张纸打印多页时一面排几页），每送完一面写一行进度；`output` 只有
/// 打印到文件的打印机（Microsoft Print to PDF 之类）才用，别的打印机给了也不理（给了会把输出改到文件里，纸就打不
/// 出来了）。做成了报一遍送了几页（份数不算）和打印队列里的任务编号。
///
/// 取消是主进程直接结束这个进程：打印任务没有 `EndDoc` 就中断的话，系统的后台处理程序会丢掉它，不会留下
/// 打了一半还继续出纸的任务。测试里拿 Print to PDF 验证了：被结束之后不会写出任何内容，但任务进程没了之后过
/// 0.04–0.13 秒，后台处理程序会把输出文件建成一个空文件留在那里（原来有同名文件的话就是把它清空；任务还在做的
/// 时候文件不存在，或者还是原来的内容），由主进程在取消、失败之后盯着、删掉这个空文件。
/// 出错时设备上下文析构会 `AbortDoc`，情况一样。
///
/// `hidden` 是每一页不打的对象（界面上隐藏着的，和 `source` 的页一一对应，空的就是都打）。`max_dpi` 见
/// [`JobSpec::Print`]。
#[cfg(windows)]
fn print(
    source: &str,
    settings: &PrintSettings,
    output: Option<&str>,
    hidden: &[Vec<u32>],
    max_dpi: Option<u32>,
) -> Result<JobLine, String> {
    use magpdf_engine::print_forms;
    use magpdf_ipc::messages::{PrintAnnotations, PrintDuplex, PrinterStatus};
    use magpdf_print::PrintError;
    use magpdf_print::check::check_settings;
    use magpdf_print::render::{PrintRun, RenderStyle, print_document};
    use magpdf_print::win::{prepare, printer_info};
    use pdfium_sys::Document;

    /// 打印队列里显示的任务名：不带文件名，免得文档的名字出现在系统的队列和日志里。
    const JOB_TITLE: &str = "MagPDF 文档";

    check_settings(settings).map_err(|error| error.to_string())?;
    let info = printer_info(&settings.printer).map_err(|error| error.to_string())?;
    let target = if info.to_file {
        let path = output.ok_or("这台打印机是打印到文件的，没有指定要存到哪里")?;
        Some(Path::new(path))
    } else {
        None
    };
    let bytes = std::fs::read(source).map_err(|error| format!("读不到要打印的页：{error}"))?;
    let lib = Library::init().map_err(|error| format!("PDFium 没能启动：{error}"))?;
    let load = |bytes| {
        Document::load_bytes(&lib, bytes, None)
            .map_err(|error| format!("要打印的页打不开：{error}"))
    };
    let doc = load(bytes)?;
    // PDFium 打印时不画表单域，要先画进页面内容
    let doc = match print_forms::flatten(&doc, settings.annotations)
        .map_err(|error| format!("表单域没能画到页面上：{error}"))?
    {
        Some(flattened) => load(flattened)?,
        None => doc,
    };
    // 只打表单域时页面原来的对象都去掉了，没有要跳过的
    let hidden: &[Vec<u32>] = if settings.annotations == PrintAnnotations::FormsOnly {
        &[]
    } else {
        hidden
    };
    let page_count = doc.page_count();
    let prepared = prepare(&settings.printer, settings).map_err(|error| error.to_string())?;
    let run = PrintRun {
        printer: &settings.printer,
        devmode: &prepared.devmode,
        title: JOB_TITLE,
        output: target,
        scale: settings.scale,
        offset_mm: settings.offset_mm,
        per_sheet: settings.per_sheet,
        style: RenderStyle::new(settings.color, settings.annotations, settings.label),
        as_image: settings.as_image,
        max_dpi,
        copies: prepared.software_copies,
        collate: settings.collate,
        duplex: prepared.devmode.duplex() != PrintDuplex::None,
        hidden,
    };
    print_document(&doc, page_count, &run, |done, total| {
        emit(&JobLine::Progress { done, total });
    })
    .map(|sent| JobLine::Done {
        pages: sent.pages,
        spool_job: Some(sent.spool_job),
    })
    .map_err(|error| {
        // 脱机的打印机开不了任务时，系统只给一个看不懂的错误码，换成用户能照着办的说法
        let offline = matches!(error, PrintError::Os { .. })
            && printer_info(&settings.printer)
                .is_ok_and(|now| now.status == PrinterStatus::Offline);
        if offline {
            PrintError::Offline(settings.printer.clone()).to_string()
        } else {
            error.to_string()
        }
    })
}

#[cfg(not(windows))]
fn print(
    _source: &str,
    _settings: &PrintSettings,
    _output: Option<&str>,
    _hidden: &[Vec<u32>],
    _max_dpi: Option<u32>,
) -> Result<JobLine, String> {
    Err("打印只能在 Windows 上做".to_owned())
}

/// 先写同目录的临时文件，写完再换成 `output`：取消时半截的不会留在那里。
fn write_result(output: &str, bytes: &[u8]) -> Result<(), String> {
    let target = Path::new(output);
    let partial = target.with_extension("pdf.partial");
    std::fs::write(&partial, bytes)
        .and_then(|()| std::fs::rename(&partial, target))
        .map_err(|error| {
            let _ = std::fs::remove_file(&partial);
            format!("结果写不进去：{error}")
        })
}
