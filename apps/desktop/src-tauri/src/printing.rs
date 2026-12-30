//! 打印（方案 9.4，《交互设计》6.3、6.4）：主进程这边的十个命令。
//!
//! - `printers_list`：系统里的打印机，默认的排最前；
//! - `printer_capabilities`：纸张、分辨率、双面、彩色、逐份、最多几份，加上驱动校验过的驱动设置（`devmode`）和这台
//!   打印机上次用的偏移、纸张（settings.json 的 `printers`）；
//! - `printer_properties`：弹驱动自己的“属性”对话框，返回改过的驱动设置，取消返回 null；
//! - `print_preview`：向打印机问好纸张和可打印区域，请引擎 `print.preview` 画一页（预览在引擎进程里，不占界面）；
//! - `print_check`：打印前的条码检查：同样向打印机问好纸张、可打印区域和分辨率，请引擎 `print.check` 查一页上的条码
//!   （ZXing-C++ 在引擎进程里，主进程不链接它）；还没选打印机时（`settings` 是 null）不问打印机，按页面本身、
//!   203 dpi 的标签打印机查；
//! - `print_start`：检查参数，（打印到文件的打印机）问存到哪里，请引擎用 `page.extract` 把要打的页写成快照，起任务
//!   进程（[`crate::batch_job`]）。打印本身在任务进程里做，进度、取消和别的任务一样；打印到文件的，任务进程做完后
//!   还要看到文件写出来了才算完（[`crate::print_output`]）；
//! - `print_calibrate`：打一张打印校准页。和 `print_start` 一样起任务进程，只是设置改成实际大小、一份、单面、没有
//!   批注，打的是请引擎 `print.calibration` 按纸张大小做的一页；
//! - `printer_remember_offset`：只记下这台打印机的打印偏移（量过校准页之后界面算出来的），不动记着的纸张。偏好设置的
//!   “打印”页改偏移也用它；
//! - `printer_memories`、`printer_forget`：记着偏移或纸张的打印机列一遍、删掉一台（偏好设置的“打印”页）。
//!
//! 作者给的权限（《接口协议》12.1）：不许打印的，`print_start` 报 2006；只许低质量打印的，不管界面传什么都按图像、
//! 位图不超过 [`LOW_QUALITY_DPI`]，预览和条码检查按打出来的样子算。
//!
//! 打印机的事（枚举、驱动设置、能力、对话框）都是同步的 Win32 调用，有的会阻塞（属性对话框、慢的网络打印机），
//! 一律放在阻塞线程里，不占 Tauri 的异步运行时。界面交回来的驱动设置（Base64）不可信，`magpdf-print` 让驱动校验
//! 过才用。日志里不记文档的内容、路径和文件名。

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use magpdf_ipc::messages::{
    DocInfo, ErrorCode, ExtractPurpose, JobKind, JobSpec, PageExtractParams, PageExtractResult,
    PermissionNeed, PrintAnnotations, PrintCalibrateParams, PrintCheck, PrintCheckParams,
    PrintDuplex, PrintLayoutCalibrationParams, PrintLayoutCheckParams, PrintLayoutPreviewParams,
    PrintPermission, PrintPreview, PrintPreviewParams, PrintScale, PrintSettings, PrintSheet,
    PrintStartParams, PrinterCapabilities, PrinterCapabilitiesParams, PrinterInfo,
    PrinterOffsetParams, PrinterPropertiesParams, RpcError, SheetSlot, method,
};
use magpdf_print::PrintError;
use magpdf_print::check::{
    check_calibration_paper, check_offset, check_printer_name, check_settings,
};
use magpdf_print::geometry::{DeviceGeometry, render_divisor};
use serde_json::Value;
use tauri::{AppHandle, Manager, WebviewWindow};

use crate::app::Shell;
use crate::batch_job::{self, JobResult};
use crate::export::name_of;
use crate::print_output::{FileKind, OutputFile};
use crate::save_location::{check_location, document_stem, start_beside};
use crate::settings::{PrinterRecord, SettingsFile};

/// 测试用：设了这个环境变量，打印到文件的打印机（Microsoft Print to PDF）不弹“另存为”，直接把输出写到它指的
/// 那个文件。界面端到端测试靠它绕开系统对话框；平时不用设。
pub(crate) const OUTPUT_ENV: &str = "MAGPDF_PRINT_OUTPUT";

/// 打校准页时“另存为”里默认的文件名（不带扩展名）。
const CALIBRATION_NAME: &str = "打印校准页";

/// 一次最多打印多少页（含重复的）：界面按范围换算出来的页号不会比这多，再多一定是传错了。
const MAX_PAGES: usize = 100_000;

/// 作者只许低质量打印时，位图最高按这个分辨率渲染（dpi）。
const LOW_QUALITY_DPI: u32 = 150;

/// 快照目录至少放多久才算是上次没清走的（启动时清理）。
const STALE_AFTER: Duration = Duration::from_secs(24 * 60 * 60);

fn invalid(message: impl Into<String>) -> RpcError {
    RpcError::new(ErrorCode::InvalidArgument, message)
}

/// 打印机接口的错误换成给界面的错误：打印机不在、脱机用 6001，驱动设置不对是参数不合法，别的是打印失败（6002）。
/// 说明文字本来就是写给用户看的，原样放进 `message`。
fn rpc(error: PrintError) -> RpcError {
    let code = match &error {
        PrintError::PrinterNotFound(_) | PrintError::Offline(_) => ErrorCode::PrinterNotFound,
        PrintError::DevMode(_) => ErrorCode::InvalidArgument,
        PrintError::Os { .. } | PrintError::Other(_) => ErrorCode::PrintFailed,
    };
    RpcError::new(code, error.to_string())
}

/// 打印设置里数值不合法：参数不合法，说明原样给用户。
fn invalid_settings(error: PrintError) -> RpcError {
    invalid(error.to_string())
}

/// 这份文档打印时位图最高按多少 dpi 渲染：作者只许低质量打印的是 [`LOW_QUALITY_DPI`]，别的不限。
fn dpi_cap(doc: &DocInfo) -> Option<u32> {
    doc.permissions
        .is_some_and(|permissions| permissions.print == PrintPermission::Low)
        .then_some(LOW_QUALITY_DPI)
}

/// 打出来实际是多少 dpi：有上限时按图像打印，网格是设备点的整数分之一（和任务进程里打印时一样，见
/// [`magpdf_print::render::PrintRun::max_dpi`]）。
fn printed_dpi(dpi: [u32; 2], cap: Option<u32>) -> [u32; 2] {
    match cap {
        Some(cap) => {
            let divisor = render_divisor(dpi, cap);
            dpi.map(|d| d / divisor)
        }
        None => dpi,
    }
}

/// 在阻塞线程上做打印机的事，出的错换成 [`RpcError`]。
async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, PrintError> + Send + 'static,
) -> Result<T, RpcError> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|_| ErrorCode::Internal.error_with("打印机操作意外中止"))?
        .map_err(rpc)
}

/// 命令 `printers_list`：系统里的打印机，默认的排最前。
pub(crate) async fn printers_list() -> Result<Vec<PrinterInfo>, RpcError> {
    blocking(os::list_printers).await
}

/// 命令 `printer_capabilities`：见模块说明。`devmode` 给了就按它查（驱动校验过，返回的是校验过的），没给按驱动
/// 的默认值；返回的 `paperId` 是这份驱动设置现在的纸张，不在 `papers` 里是 null。
pub(crate) async fn printer_capabilities(
    shell: &Shell,
    params: PrinterCapabilitiesParams,
) -> Result<PrinterCapabilities, RpcError> {
    let remembered = shell.settings.printer_memory(&params.printer);
    let mut capabilities =
        blocking(move || os::capabilities(&params.printer, params.devmode.as_deref())).await?;
    capabilities.remembered = remembered;
    Ok(capabilities)
}

/// 命令 `printer_properties`：弹驱动的“属性”对话框，父窗口是主窗口。对话框一直阻塞到用户关掉它，放在阻塞线程
/// 上；用户点“取消”返回 `None`。
pub(crate) async fn printer_properties(
    window: &WebviewWindow,
    params: PrinterPropertiesParams,
) -> Result<Option<String>, RpcError> {
    // HWND 是指针，不能带进别的线程，转成数字再还原（`magpdf-print` 里还原）
    let parent = window.hwnd().ok().map(|hwnd| hwnd.0 as isize);
    blocking(move || os::properties(parent, &params.printer, params.devmode.as_deref())).await
}

/// 命令 `print_preview`：向打印机问好这份设置下纸张和可打印区域的大小，请引擎画这一页。结果原样带回。
pub(crate) async fn print_preview(
    shell: &Shell,
    params: PrintPreviewParams,
) -> Result<PrintPreview, RpcError> {
    check_settings(&params.settings).map_err(invalid_settings)?;
    // 问打印机可能要等一阵，之后才请引擎画：认住文档（[`crate::doc_pin`]）
    let (pin, doc) = shell.pin(params.doc_id)?;
    let settings = params.settings.clone();
    let geometry = blocking(move || os::geometry(&settings)).await?;
    let settings = params.settings;
    let request = PrintLayoutPreviewParams {
        doc_id: params.doc_id,
        page_id: params.page_id,
        paper: geometry.paper_pt(),
        printable: geometry.printable_pt(),
        dpi: printed_dpi(geometry.dpi, dpi_cap(&doc)),
        scale: settings.scale,
        color: settings.color,
        annotations: settings.annotations,
        offset_mm: settings.offset_mm,
        label: settings.label,
        width: params.width,
        per_sheet: settings.per_sheet,
        sheet_pages: params.sheet_pages,
        hidden: params.hidden,
    };
    shell.still(&pin)?;
    let value = shell
        .supervisor
        .request(
            method::PRINT_PREVIEW,
            serde_json::to_value(request)
                .map_err(|_| ErrorCode::Internal.error_with("打印预览的参数编不出来"))?,
        )
        .await?;
    serde_json::from_value(value)
        .map_err(|e| ErrorCode::Internal.error_with(format!("print.preview 的返回值看不懂：{e}")))
}

/// 还没选打印机时（[`PrintCheckParams::settings`] 是 null）查条码按多少 dpi 算：203 dpi 是标签打印机最常见的分辨率。
const UNSELECTED_DPI: u32 = 203;

/// 请引擎 `print.check` 的参数。有打印设置时（`printer` 是设置和向打印机问好的纸张、可打印区域、分辨率）：排版、
/// 批注、标签模式按设置；没有时纸张就是页面本身、实际大小，按 [`UNSELECTED_DPI`] 的标签打印机算（标签模式，连批注
/// 一起画）。每张纸打印多页时（`settings.per_sheet`）`slot` 说这一页放在第几格，没有打印设置时用不着，不带。
/// `hidden`（界面上隐藏着的对象）原样带过去。分辨率按打出来实际的算（`dpi_cap` 见 [`dpi_cap`]）。
fn check_request(
    doc_id: u32,
    page_id: u32,
    printer: Option<(&PrintSettings, &DeviceGeometry)>,
    slot: Option<SheetSlot>,
    hidden: Vec<u64>,
    dpi_cap: Option<u32>,
) -> PrintLayoutCheckParams {
    match printer {
        Some((settings, geometry)) => PrintLayoutCheckParams {
            doc_id,
            page_id,
            sheet: Some(PrintSheet {
                paper: geometry.paper_pt(),
                printable: geometry.printable_pt(),
                scale: settings.scale,
                offset_mm: settings.offset_mm,
                per_sheet: settings.per_sheet,
            }),
            slot,
            dpi: printed_dpi(geometry.dpi, dpi_cap),
            annotations: settings.annotations,
            label: settings.label,
            hidden,
        },
        None => PrintLayoutCheckParams {
            doc_id,
            page_id,
            sheet: None,
            slot: None,
            dpi: printed_dpi([UNSELECTED_DPI; 2], dpi_cap),
            annotations: PrintAnnotations::DocAndAnnots,
            label: true,
            hidden,
        },
    }
}

/// 命令 `print_check`：查这一页上的条码，按打印设置排在纸上之后有没有问题（读不出来、被可打印区域切掉、模块太窄）。
/// `settings` 有的话向打印机问好这份设置下纸张、可打印区域、分辨率（和 `print_preview` 同一个接口），没有就不问。
/// 真正的检查在引擎里（`print.check`），结果原样带回：另有这一页要打出来的组件里写着的列名占位符
/// （`placeholders`，有的话这是按表格批量生成的模板，条码画的是示例）。
pub(crate) async fn print_check(
    shell: &Shell,
    params: PrintCheckParams,
) -> Result<PrintCheck, RpcError> {
    // 有打印设置时要先问打印机，之后才请引擎查
    let (pin, doc) = shell.pin(params.doc_id)?;
    let geometry = match &params.settings {
        Some(settings) => {
            check_settings(settings).map_err(invalid_settings)?;
            let settings = settings.clone();
            Some(blocking(move || os::geometry(&settings)).await?)
        }
        None => None,
    };
    let request = check_request(
        params.doc_id,
        params.page_id,
        params.settings.as_ref().zip(geometry.as_ref()),
        params.slot,
        params.hidden,
        dpi_cap(&doc),
    );
    shell.still(&pin)?;
    let value = shell
        .supervisor
        .request(
            method::PRINT_CHECK,
            serde_json::to_value(request)
                .map_err(|_| ErrorCode::Internal.error_with("条码检查的参数编不出来"))?,
        )
        .await?;
    serde_json::from_value(value)
        .map_err(|e| ErrorCode::Internal.error_with(format!("print.check 的返回值看不懂：{e}")))
}

/// 开始前检查参数：页号不空、不太多，设置里的数值在范围里。
fn check_start(params: &PrintStartParams) -> Result<(), RpcError> {
    if params.page_ids.is_empty() {
        return Err(invalid("没有要打印的页面"));
    }
    if params.page_ids.len() > MAX_PAGES {
        return Err(invalid(format!("一次最多打印 {MAX_PAGES} 页")));
    }
    check_settings(&params.settings).map_err(invalid_settings)
}

/// 命令 `print_start`：返回任务编号；打印到文件的打印机用户取消了存到哪里时返回 `None`。步骤：
/// 1. 检查参数，问打印机（在不在、驱动设置对不对）：有问题现在就报错，不用等任务进程；
/// 2. 打印到文件的打印机：问存到哪里（[`choose_output`]）；
/// 3. 请引擎把要打的页（按给的先后，重复的页取几次就有几页）写成快照，放在应用数据目录下的临时目录里，不占草稿的编号；
///    界面上隐藏着的对象照样在快照里，引擎另外说它们在每一页里排第几，任务进程打印时跳过；
/// 4. 起任务进程（[`JobKind::Print`]），做完发 `job.done`（`document` 是 null，`pages` 是送出去的页数）；
/// 5. 把这台打印机的偏移和纸张记进 settings.json。
pub(crate) async fn print_start(
    app: AppHandle,
    window: WebviewWindow,
    engine: PathBuf,
    params: PrintStartParams,
) -> Result<Option<u32>, RpcError> {
    check_start(&params)?;
    let shell = app.state::<Shell>();
    // 要问打印机、打印到文件的还要问存到哪里，之后才请引擎写快照：认住文档（[`crate::doc_pin`]）
    let (pin, doc) = shell.pin(params.doc_id)?;
    // 作者不许打印的现在就报，不问打印机、不弹框
    doc.require(&[PermissionNeed::Print])?;
    let max_dpi = dpi_cap(&doc);
    let mut settings = params.settings.clone();
    // 只许低质量打印的不管界面传什么都按图像打
    settings.as_image |= max_dpi.is_some();
    let checked = {
        let settings = settings.clone();
        blocking(move || os::check_start(&settings)).await?
    };
    // 问打印机的工夫里引擎重启过的话，别再按那个号填“另存为”的默认名
    shell.still(&pin)?;
    let save_as = SaveAs::Document(params.doc_id);
    let Some(output) = choose_output(&window, &shell, &checked.info, save_as).await? else {
        return Ok(None);
    };
    shell.still(&pin)?;
    let extract = |path: &str| {
        let request = PageExtractParams {
            doc_id: params.doc_id,
            page_ids: params.page_ids,
            path: path.to_owned(),
            hidden: params.hidden,
            purpose: ExtractPurpose::Print,
        };
        let request = serde_json::to_value(request)
            .map_err(|_| ErrorCode::Internal.error_with("打印快照的参数编不出来"))?;
        Ok((method::PAGE_EXTRACT, request))
    };
    let job_id = launch_print(
        &app,
        &engine,
        settings.clone(),
        max_dpi,
        output.map(|path| (path, &checked.info)),
        extract,
        snapshot_hidden,
    )
    .await?;

    if let Err(error) = shell.settings.remember_printer(
        &checked.info.name,
        settings.offset_mm,
        checked.paper_name.as_deref(),
    ) {
        // 记不下来不影响这次打印
        tracing::warn!("没能记下这台打印机的设置：{error}");
    }
    Ok(Some(job_id))
}

/// 命令 `print_calibrate`：打一张打印校准页（见 [`PrintCalibrateParams`]），返回任务编号；打印到文件的打印机用户取消了
/// 存到哪里时返回 `None`。步骤同 [`print_start`]，只是打的是请引擎按纸张大小做的一页（`print.calibration`），而且
/// 不记进 settings.json：量过之后界面用 `printer_remember_offset` 记。纸张的宽或高不到 60 mm 时现在就报
/// `INVALID_ARGUMENT`，不弹“另存为”。
pub(crate) async fn print_calibrate(
    app: AppHandle,
    window: WebviewWindow,
    engine: PathBuf,
    params: PrintCalibrateParams,
) -> Result<Option<u32>, RpcError> {
    let settings = calibration_settings(&params.settings);
    check_settings(&settings).map_err(invalid_settings)?;
    let (checked, paper) = {
        let settings = settings.clone();
        blocking(move || {
            let checked = os::check_start(&settings)?;
            Ok((checked, os::geometry(&settings)?.paper_pt()))
        })
        .await?
    };
    check_calibration_paper(paper).map_err(invalid_settings)?;
    let shell = app.state::<Shell>();
    let save_as = SaveAs::Named(CALIBRATION_NAME);
    let Some(output) = choose_output(&window, &shell, &checked.info, save_as).await? else {
        return Ok(None);
    };
    let offset_mm = settings.offset_mm;
    let calibration = |path: &str| {
        let request = PrintLayoutCalibrationParams {
            path: path.to_owned(),
            paper,
            printer: checked.info.name.clone(),
            paper_name: checked.paper_name,
            offset_mm,
        };
        let request = serde_json::to_value(request)
            .map_err(|_| ErrorCode::Internal.error_with("校准页的参数编不出来"))?;
        Ok((method::PRINT_CALIBRATION, request))
    };
    // 校准页是现做的一页，没有隐藏的对象，也不是文档的内容
    let output = output.map(|path| (path, &checked.info));
    let job_id = launch_print(&app, &engine, settings, None, output, calibration, |_| {
        Ok(Vec::new())
    })
    .await?;
    Ok(Some(job_id))
}

/// 打印快照（`page.extract` 的返回值）里每一页要跳过的对象，交给任务进程。
fn snapshot_hidden(value: Value) -> Result<Vec<Vec<u32>>, RpcError> {
    let extracted: PageExtractResult = serde_json::from_value(value)
        .map_err(|e| ErrorCode::Internal.error_with(format!("page.extract 的返回值看不懂：{e}")))?;
    Ok(extracted.hidden)
}

/// 打校准页用的设置（见 [`PrintCalibrateParams`]）：打印机、驱动设置、纸张、颜色、标签模式、偏移照旧；一律实际大小、
/// 一份、单面、没有批注、不作为图像打印。
fn calibration_settings(settings: &PrintSettings) -> PrintSettings {
    PrintSettings {
        copies: 1,
        collate: false,
        scale: PrintScale::Actual,
        duplex: PrintDuplex::None,
        annotations: PrintAnnotations::DocOnly,
        as_image: false,
        per_sheet: None,
        ..settings.clone()
    }
}

/// 命令 `printer_remember_offset`：记下这台打印机的打印偏移，记着的纸张不动。打印机名不能空，偏移要是有限的数、
/// 在 ±100 mm 之内。
pub(crate) fn printer_remember_offset(
    shell: &Shell,
    params: &PrinterOffsetParams,
) -> Result<(), RpcError> {
    remember_offset(&shell.settings, params)
}

fn remember_offset(settings: &SettingsFile, params: &PrinterOffsetParams) -> Result<(), RpcError> {
    check_printer_name(&params.printer).map_err(invalid_settings)?;
    check_offset(params.offset_mm).map_err(invalid_settings)?;
    settings.remember_printer(&params.printer, params.offset_mm, None)?;
    Ok(())
}

/// 命令 `printer_memories`：记着打印偏移或纸张的打印机，按名字排。
pub(crate) fn printer_memories(shell: &Shell) -> Vec<PrinterRecord> {
    shell.settings.printer_memories()
}

/// 命令 `printer_forget`：删掉这台打印机的记录（名字不分大小写，没有这一台也算成功），返回剩下的。
pub(crate) fn printer_forget(shell: &Shell, printer: &str) -> Result<Vec<PrinterRecord>, RpcError> {
    Ok(shell.settings.forget_printer(printer)?)
}

/// 请引擎把任务进程要读的内容写成快照，放在应用数据目录下的临时目录里，不占草稿的编号（打印、导出图片用）。
/// `request` 按快照的路径给出引擎方法和参数；返回临时目录（丢掉时连快照一起删）和引擎的返回值。
pub(crate) async fn snapshot(
    shell: &Shell,
    request: impl FnOnce(&str) -> Result<(&'static str, Value), RpcError>,
) -> Result<(Scratch, Value), RpcError> {
    let scratch = shell
        .print_spool
        .reserve()
        .map_err(|_| ErrorCode::WriteFailed.error_with("建不了放页面快照的临时目录"))?;
    let (method, params) = request(&scratch.source().to_string_lossy())?;
    // 引擎报错（页面不在了之类）原样给界面；临时目录随 `scratch` 一起删
    let value = shell.supervisor.request(method, params).await?;
    Ok((scratch, value))
}

/// 起打印任务：请引擎把要打的内容写成快照（[`snapshot`]，`request` 同它的），再起任务进程按 `settings` 打它，做完发
/// `job.done`。打印到文件的打印机 `output` 给要写的文件（[`choose_output`]）和这台打印机。`hidden` 从引擎的返回值里
/// 取出每一页要跳过的对象；`max_dpi` 见 [`JobSpec::Print`]。返回任务编号。
async fn launch_print(
    app: &AppHandle,
    engine: &Path,
    settings: PrintSettings,
    max_dpi: Option<u32>,
    output: Option<(PathBuf, &PrinterInfo)>,
    request: impl FnOnce(&str) -> Result<(&'static str, Value), RpcError>,
    hidden: impl FnOnce(Value) -> Result<Vec<Vec<u32>>, RpcError>,
) -> Result<u32, RpcError> {
    let shell = app.state::<Shell>();
    let (scratch, value) = snapshot(&shell, request).await?;
    let source = scratch.source();
    let spec = JobSpec::Print {
        source: source.to_string_lossy().into_owned(),
        settings,
        output: output
            .as_ref()
            .map(|(path, _)| path.to_string_lossy().into_owned()),
        hidden: hidden(value)?,
        max_dpi,
    };
    // 打印到文件的：起任务进程之前记下那个位置现在的样子，做完要看到它真的写出来了
    let output = output
        .map(|(path, printer)| OutputFile::new(path, printer.name.clone(), file_kind(printer)));
    let result = JobResult::Pages {
        scratch: scratch.release(),
        output,
    };
    batch_job::launch(app.clone(), engine, &spec, result, source, JobKind::Print)
}

/// “另存为”里默认填什么。
#[derive(Debug, Clone, Copy)]
enum SaveAs {
    /// 打印打开的文档：用文档的名字，从文档所在的目录开始（草稿除外）。
    Document(u32),
    /// 用这个名字（不带扩展名）。
    Named(&'static str),
}

/// 打印到文件的打印机问输出存到哪里，别的打印机不用问（`Some(None)`）；用户取消返回 `None`。设了 [`OUTPUT_ENV`] 就
/// 直接用它（测试用）；否则弹“另存为”（系统对话框自己会问要不要覆盖）。Microsoft Print to PDF 这类写 PDF 的默认
/// 存成 `.pdf`，别的存成 `.prn`，用户没写扩展名时补上。不能存进模板库和草稿目录，也不能存到正开着的文档上（打印会把
/// 它清空）。那里原来有文件、这时写不进去的现在就报（[`check_writable`]）。
async fn choose_output(
    window: &WebviewWindow,
    shell: &Shell,
    printer: &PrinterInfo,
    save_as: SaveAs,
) -> Result<Option<Option<PathBuf>>, RpcError> {
    if !printer.to_file {
        return Ok(Some(None));
    }
    let docs = shell.docs();
    let extension = output_extension(printer);
    let path = if let Some(path) = output_override(std::env::var_os(OUTPUT_ENV)) {
        path
    } else {
        let mut dialog = rfd::AsyncFileDialog::new()
            .set_title("打印到文件")
            .set_parent(window);
        dialog = if extension == "pdf" {
            dialog.add_filter("PDF 文档", &["pdf"])
        } else {
            dialog.add_filter("打印文件", &[extension])
        };
        match save_as {
            SaveAs::Named(stem) => dialog = dialog.set_file_name(format!("{stem}.{extension}")),
            SaveAs::Document(doc_id) => {
                if let Some(current) = docs.iter().find(|doc| doc.doc_id == doc_id) {
                    let stem = document_stem(&current.title);
                    dialog = dialog.set_file_name(format!("{stem}.{extension}"));
                    dialog = start_beside(dialog, current);
                }
            }
        }
        let Some(file) = dialog.save_file().await else {
            return Ok(None);
        };
        let mut path = file.path().to_path_buf();
        if path.extension().is_none() {
            path.set_extension(extension);
        }
        path
    };
    check_location(&shell.templates, &docs, &path, true)?;
    check_writable(&path)?;
    Ok(Some(Some(path)))
}

/// 打印到文件选的位置原来有文件的话，先试着以写方式打开（不清空、让别的程序照样读写）再关掉。打不开的话任务进程开始
/// 打印任务时会一直卡住（实测：旧文件被别的程序独占打开着时超过 5 分钟没返回），现在就报。没有文件的不管。
fn check_writable(path: &Path) -> Result<(), RpcError> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows::Win32::Foundation::{ERROR_LOCK_VIOLATION, ERROR_SHARING_VIOLATION};
    use windows::Win32::Storage::FileSystem::{FILE_SHARE_READ, FILE_SHARE_WRITE};

    if !path.is_file() {
        return Ok(());
    }
    let opened = fs::OpenOptions::new()
        .write(true)
        .share_mode(FILE_SHARE_READ.0 | FILE_SHARE_WRITE.0)
        .open(path);
    let Err(error) = opened else {
        return Ok(());
    };
    let name = name_of(path);
    let code = error
        .raw_os_error()
        .and_then(|code| u32::try_from(code).ok());
    let held = [ERROR_SHARING_VIOLATION.0, ERROR_LOCK_VIOLATION.0];
    let message = if code.is_some_and(|code| held.contains(&code)) {
        format!("“{name}”正被别的程序打开着，写不进去。关掉它，或者换个文件名再打印。")
    } else if fs::metadata(path).is_ok_and(|meta| meta.permissions().readonly()) {
        format!("“{name}”是只读的，写不进去。去掉它的只读属性，或者换个文件名再打印。")
    } else if error.kind() == io::ErrorKind::PermissionDenied {
        format!("没有权限写“{name}”。换个文件名，或者换个文件夹再打印。")
    } else {
        format!("“{name}”写不进去：{error}。换个文件名再打印。")
    };
    Err(RpcError::new(ErrorCode::WriteFailed, message))
}

/// 打印到文件的打印机写的是什么：名字或驱动里有 PDF 的是 PDF，别的是打印机语言的 `.prn`。
fn file_kind(printer: &PrinterInfo) -> FileKind {
    let is_pdf = |text: &str| text.to_lowercase().contains("pdf");
    if is_pdf(&printer.name) || is_pdf(&printer.driver) {
        FileKind::Pdf
    } else {
        FileKind::Prn
    }
}

/// “另存为”里默认的扩展名。
fn output_extension(printer: &PrinterInfo) -> &'static str {
    match file_kind(printer) {
        FileKind::Pdf => "pdf",
        FileKind::Prn => "prn",
    }
}

/// [`OUTPUT_ENV`]（和导出图片的那个）的值：空的当没设。
pub(crate) fn output_override(value: Option<std::ffi::OsString>) -> Option<PathBuf> {
    value.filter(|value| !value.is_empty()).map(PathBuf::from)
}

/// 放要打、要导出的页的快照的地方：应用数据目录下的 `print\<编号>\source.pdf`，一个任务一个目录。
#[derive(Debug, Clone)]
pub(crate) struct PrintSpool {
    root: PathBuf,
}

static NEXT_SCRATCH: AtomicU64 = AtomicU64::new(1);

impl PrintSpool {
    pub(crate) fn new(local: &Path) -> Self {
        Self {
            root: local.join("print"),
        }
    }

    /// 清掉上次没清走的快照（程序被结束、断电时留下的）。只清放了一天以上的：同时开着的另一个 MagPDF 正在打的
    /// 不动。启动时调一次。
    pub(crate) fn sweep(&self) {
        self.sweep_older_than(STALE_AFTER);
    }

    fn sweep_older_than(&self, age: Duration) {
        let Ok(entries) = fs::read_dir(&self.root) else {
            return;
        };
        for entry in entries.flatten() {
            let stale = entry
                .metadata()
                .and_then(|meta| meta.modified())
                .ok()
                .and_then(|modified| SystemTime::now().duration_since(modified).ok())
                .is_some_and(|elapsed| elapsed >= age);
            let is_dir = entry.file_type().is_ok_and(|kind| kind.is_dir());
            if stale && is_dir {
                let _ = fs::remove_dir_all(entry.path());
            }
        }
    }

    /// 给一个任务开一个新目录。目录里的快照由调用方写；`Scratch` 丢掉时连目录一起删（任务起来之后交给
    /// [`Scratch::release`]，由 [`crate::batch_job`] 在任务结束时删）。
    pub(crate) fn reserve(&self) -> io::Result<Scratch> {
        fs::create_dir_all(&self.root)?;
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        loop {
            let number = NEXT_SCRATCH.fetch_add(1, Ordering::Relaxed);
            let dir = self
                .root
                .join(format!("{now:x}-{:x}-{number:x}", std::process::id()));
            match fs::create_dir(&dir) {
                Ok(()) => return Ok(Scratch { dir: Some(dir) }),
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
                Err(error) => return Err(error),
            }
        }
    }
}

/// 一个打印或导出任务的临时目录。
#[derive(Debug)]
pub(crate) struct Scratch {
    dir: Option<PathBuf>,
}

impl Scratch {
    /// 快照文件的路径。
    pub(crate) fn source(&self) -> PathBuf {
        self.dir
            .as_deref()
            .map_or_else(|| PathBuf::from("source.pdf"), |dir| dir.join("source.pdf"))
    }

    /// 不再由这里删：返回目录，交给任务结束时的清理。
    pub(crate) fn release(mut self) -> PathBuf {
        self.dir.take().unwrap_or_default()
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        if let Some(dir) = self.dir.take() {
            let _ = fs::remove_file(dir.join("source.pdf"));
            let _ = fs::remove_dir(&dir);
        }
    }
}

/// 打印机的 Windows 接口（`magpdf-print`）的几个组合。
mod os {
    use magpdf_ipc::messages::{PrintSettings, PrinterCapabilities, PrinterInfo, PrinterMemory};
    use magpdf_print::PrintError;
    use magpdf_print::geometry::DeviceGeometry;
    use magpdf_print::label::looks_like_label_printer;
    use magpdf_print::win::{self, DevMode};

    pub(super) fn list_printers() -> Result<Vec<PrinterInfo>, PrintError> {
        win::list_printers()
    }

    /// 按（界面交回来的、不可信的）驱动设置，没有就按驱动默认值，校验好。
    fn devmode_of(printer: &str, text: Option<&str>) -> Result<DevMode, PrintError> {
        match text {
            Some(text) if !text.is_empty() => DevMode::from_untrusted(printer, text),
            _ => DevMode::default_for(printer),
        }
    }

    pub(super) fn capabilities(
        printer: &str,
        devmode: Option<&str>,
    ) -> Result<PrinterCapabilities, PrintError> {
        let info = win::printer_info(printer)?;
        let devmode = devmode_of(&info.name, devmode)?;
        let caps = win::capabilities(&info.name, Some(&devmode))?;
        let geometry = win::device_geometry(&info.name, &devmode)?;
        let paper_id = devmode
            .paper_id()
            .filter(|id| caps.papers.iter().any(|paper| paper.id == *id));
        Ok(PrinterCapabilities {
            papers: caps.papers,
            paper_id,
            dpi: geometry.dpi,
            duplex: caps.duplex,
            color: caps.color,
            collate: caps.collate,
            max_copies: caps.max_copies,
            label: looks_like_label_printer(&info.driver, geometry.dpi),
            devmode: devmode.to_base64(),
            remembered: PrinterMemory::default(),
        })
    }

    pub(super) fn properties(
        parent: Option<isize>,
        printer: &str,
        devmode: Option<&str>,
    ) -> Result<Option<String>, PrintError> {
        let info = win::printer_info(printer)?;
        let current = match devmode {
            Some(text) if !text.is_empty() => Some(DevMode::from_untrusted(&info.name, text)?),
            _ => None,
        };
        let edited = win::show_properties(parent, &info.name, current.as_ref())?;
        Ok(edited.map(|devmode| devmode.to_base64()))
    }

    /// 这份设置下纸张和可打印区域的大小（预览用）。
    pub(super) fn geometry(settings: &PrintSettings) -> Result<DeviceGeometry, PrintError> {
        let devmode = win::devmode_for_settings(&settings.printer, settings)?;
        win::device_geometry(&settings.printer, &devmode)
    }

    /// 开始打印前问打印机的结果。
    pub(super) struct Checked {
        pub(super) info: PrinterInfo,
        /// 这份设置选的纸张的名字（记进 settings.json）；驱动的自定义尺寸不在纸张列表里时没有。
        pub(super) paper_name: Option<String>,
    }

    /// 打印机在不在，驱动设置、纸张、双面这些对不对：不对的现在就报错。
    pub(super) fn check_start(settings: &PrintSettings) -> Result<Checked, PrintError> {
        let info = win::printer_info(&settings.printer)?;
        let devmode = win::devmode_for_settings(&info.name, settings)?;
        let caps = win::capabilities(&info.name, Some(&devmode))?;
        let paper_name = devmode.paper_id().and_then(|id| {
            caps.papers
                .iter()
                .find(|paper| paper.id == id)
                .map(|paper| paper.name.clone())
        });
        Ok(Checked { info, paper_name })
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use std::ffi::OsString;

    use magpdf_ipc::messages::{
        DocPermissions, PerSheet, PerSheetOrder, PrintColor, PrinterStatus,
    };
    use serde_json::json;

    use super::*;

    fn scratch_dir(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("magpdf-printing-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn settings(printer: &str) -> PrintSettings {
        PrintSettings {
            printer: printer.to_owned(),
            devmode: None,
            paper_id: None,
            copies: 1,
            collate: false,
            scale: PrintScale::Actual,
            duplex: PrintDuplex::None,
            color: PrintColor::Color,
            annotations: PrintAnnotations::DocAndAnnots,
            offset_mm: [0.0, 0.0],
            as_image: false,
            label: false,
            per_sheet: None,
        }
    }

    fn start(printer: &str, pages: Vec<u32>) -> PrintStartParams {
        PrintStartParams {
            doc_id: 1,
            page_ids: pages,
            settings: settings(printer),
            hidden: Vec::new(),
        }
    }

    fn message_of(error: &RpcError) -> (i32, &str) {
        (error.code, error.message.as_str())
    }

    #[test]
    fn print_start_checks_pages_copies_scale_and_offset() {
        assert!(
            check_start(&start("P", vec![0, 0, 2, 1])).is_ok(),
            "重复、倒着的页号可以"
        );

        let error = check_start(&start("P", vec![])).unwrap_err();
        assert_eq!(message_of(&error), (3005, "没有要打印的页面"));

        let error = check_start(&start("P", vec![0; MAX_PAGES + 1])).unwrap_err();
        assert_eq!(error.code, 3005);

        let mut params = start("P", vec![0]);
        for copies in [0, 1000] {
            params.settings.copies = copies;
            let error = check_start(&params).unwrap_err();
            assert_eq!(message_of(&error), (3005, "份数要在 1 到 999 之间"));
        }
        params.settings.copies = 999;
        assert!(check_start(&params).is_ok());

        params.settings.scale = PrintScale::Custom { percent: 1001.0 };
        assert_eq!(check_start(&params).unwrap_err().code, 3005);
        params.settings.scale = PrintScale::Custom { percent: 0.0 };
        assert_eq!(check_start(&params).unwrap_err().code, 3005);
        params.settings.scale = PrintScale::Custom { percent: 1000.0 };
        assert!(check_start(&params).is_ok());

        params.settings.offset_mm = [100.5, 0.0];
        let error = check_start(&params).unwrap_err();
        assert_eq!(error.code, 3005);
        assert!(error.message.contains("偏移"), "{}", error.message);
        params.settings.offset_mm = [-100.0, 100.0];
        assert!(check_start(&params).is_ok());

        params.settings.printer = String::new();
        assert_eq!(check_start(&params).unwrap_err().code, 3005);
    }

    #[test]
    fn a_calibration_page_is_one_actual_size_copy_with_the_chosen_offset() {
        let mut chosen = PrintSettings {
            devmode: Some("AAAA".to_owned()),
            paper_id: Some(9),
            copies: 3,
            collate: true,
            scale: PrintScale::Fit,
            duplex: PrintDuplex::Long,
            color: PrintColor::Gray,
            annotations: PrintAnnotations::DocAndAnnots,
            offset_mm: [1.5, -2.0],
            as_image: true,
            label: true,
            per_sheet: Some(several(4)),
            ..settings("标签机")
        };
        let used = calibration_settings(&chosen);
        assert_eq!(
            (used.copies, used.collate, used.as_image),
            (1, false, false)
        );
        assert_eq!(used.per_sheet, None, "校准页一页一张");
        assert_eq!(used.scale, PrintScale::Actual);
        assert_eq!(used.duplex, PrintDuplex::None);
        assert_eq!(used.annotations, PrintAnnotations::DocOnly);
        // 打印机、驱动设置、纸张、颜色、标签模式、偏移照旧
        assert_eq!(used.printer, "标签机");
        assert_eq!(used.devmode.as_deref(), Some("AAAA"));
        assert_eq!(used.paper_id, Some(9));
        assert_eq!(used.color, PrintColor::Gray);
        assert!(used.label);
        assert_eq!(used.offset_mm, [1.5, -2.0]);

        // 打校准页不管的设置写错了也不挡着它；偏移还是要在范围里
        chosen.copies = 0;
        chosen.scale = PrintScale::Custom { percent: 0.0 };
        assert!(check_settings(&calibration_settings(&chosen)).is_ok());
        chosen.offset_mm = [0.0, 100.5];
        assert!(check_settings(&calibration_settings(&chosen)).is_err());
    }

    fn offset_of(printer: &str, offset_mm: [f32; 2]) -> PrinterOffsetParams {
        PrinterOffsetParams {
            printer: printer.to_owned(),
            offset_mm,
        }
    }

    #[test]
    fn remembering_an_offset_keeps_the_remembered_paper() {
        let dir = scratch_dir("offset");
        let file = SettingsFile::load(&dir);
        file.remember_printer("标签机", [0.0, 0.0], Some("4×6 英寸"))
            .unwrap();
        remember_offset(&file, &offset_of("标签机", [1.5, -2.004])).unwrap();
        let memory = SettingsFile::load(&dir).printer_memory("标签机");
        assert_eq!(memory.offset_mm, Some([1.5, -2.0]));
        assert_eq!(memory.paper.as_deref(), Some("4×6 英寸"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn remembering_an_offset_checks_the_printer_name_and_the_range() {
        let dir = scratch_dir("offset-bad");
        let file = SettingsFile::load(&dir);
        for (printer, offset_mm, said) in [
            ("  ", [0.0, 0.0], "没有选打印机"),
            ("P", [100.5, 0.0], "偏移"),
            ("P", [0.0, f32::NAN], "偏移"),
            ("P", [f32::NEG_INFINITY, 0.0], "偏移"),
        ] {
            let error = remember_offset(&file, &offset_of(printer, offset_mm)).unwrap_err();
            assert_eq!(error.code, ErrorCode::InvalidArgument.code());
            assert!(error.message.contains(said), "{}", error.message);
        }
        assert!(!dir.join("settings.json").exists(), "什么也没写");
        let _ = fs::remove_dir_all(&dir);
    }

    /// 4 × 6 英寸的标签纸，203 dpi，四周各 3 mm（24 点）不能打。
    fn label_geometry() -> DeviceGeometry {
        DeviceGeometry::new([203, 203], [812, 1218], [24, 24], [764, 1170]).unwrap()
    }

    #[test]
    fn a_check_with_settings_uses_the_printers_paper_printable_area_and_dpi() {
        let mut chosen = settings("标签机");
        chosen.scale = PrintScale::Custom { percent: 80.0 };
        chosen.offset_mm = [1.5, -2.0];
        chosen.annotations = PrintAnnotations::DocOnly;
        chosen.label = true;
        let geometry = label_geometry();
        let request = check_request(7, 3, Some((&chosen, &geometry)), None, vec![12, 4], None);
        assert_eq!((request.doc_id, request.page_id), (7, 3));
        assert_eq!(request.hidden, [12, 4]);
        assert_eq!(request.dpi, [203, 203]);
        assert_eq!(request.annotations, PrintAnnotations::DocOnly);
        assert!(request.label);
        let sheet = request.sheet.unwrap();
        assert_eq!(sheet.paper, geometry.paper_pt());
        assert_eq!(sheet.printable, geometry.printable_pt());
        assert_eq!(sheet.scale, PrintScale::Custom { percent: 80.0 });
        assert_eq!(sheet.offset_mm, [1.5, -2.0]);
        // 纸张是 288 × 432 pt，可打印区域每边缩进 24 点（8.5 pt）
        assert!((sheet.paper[0] - 288.0).abs() < 0.1 && (sheet.paper[1] - 431.9).abs() < 0.2);
        assert!(
            (sheet.printable[0] - 8.51).abs() < 0.05,
            "{:?}",
            sheet.printable
        );

        // 不是标签模式、带批注：照设置
        chosen.label = false;
        chosen.annotations = PrintAnnotations::DocAndAnnots;
        let request = check_request(7, 3, Some((&chosen, &geometry)), None, Vec::new(), None);
        assert!(!request.label);
        assert_eq!(request.annotations, PrintAnnotations::DocAndAnnots);
    }

    fn several(pages: u32) -> PerSheet {
        PerSheet {
            pages,
            order: PerSheetOrder::Across,
            borders: true,
        }
    }

    #[test]
    fn a_check_for_several_pages_per_sheet_carries_the_layout_and_the_slot() {
        let mut chosen = settings("P");
        chosen.per_sheet = Some(several(4));
        let geometry = label_geometry();
        let slot = SheetSlot {
            first_page_id: 2,
            slot: 3,
        };
        let request = check_request(
            7,
            3,
            Some((&chosen, &geometry)),
            Some(slot),
            Vec::new(),
            None,
        );
        assert_eq!(request.sheet.unwrap().per_sheet, Some(several(4)));
        assert_eq!(request.slot, Some(slot));
        let json = serde_json::to_value(&request).unwrap();
        assert_eq!(
            json["sheet"]["perSheet"],
            json!({ "pages": 4, "order": "across", "borders": true })
        );
        assert_eq!(json["slot"], json!({ "firstPageId": 2, "slot": 3 }));
        // 没有打印设置时格子用不着
        let request = check_request(7, 3, None, Some(slot), Vec::new(), None);
        assert_eq!((request.sheet, request.slot), (None, None));
    }

    #[test]
    fn a_check_without_settings_takes_the_page_as_it_is_on_a_203_dpi_label_printer() {
        let request = check_request(7, 3, None, None, vec![5], None);
        assert_eq!(request.hidden, [5]);
        assert_eq!(request.sheet, None);
        assert_eq!(request.dpi, [203, 203]);
        assert!(request.label);
        assert_eq!(request.annotations, PrintAnnotations::DocAndAnnots);
        assert_eq!((request.doc_id, request.page_id), (7, 3));
    }

    #[test]
    fn the_check_request_has_the_shape_the_engine_expects() {
        let json = serde_json::to_value(check_request(1, 2, None, None, Vec::new(), None)).unwrap();
        assert_eq!(
            json,
            json!({
                "docId": 1, "pageId": 2, "sheet": null, "dpi": [203, 203],
                "annotations": "docAndAnnots", "label": true,
            })
        );
        let json = serde_json::to_value(check_request(1, 2, None, None, vec![3, 9], None)).unwrap();
        assert_eq!(json["hidden"], json!([3, 9]), "隐藏的对象带给引擎");
        let geometry = label_geometry();
        let request = check_request(
            1,
            2,
            Some((&settings("P"), &geometry)),
            None,
            Vec::new(),
            None,
        );
        let json = serde_json::to_value(request).unwrap();
        assert_eq!(json["sheet"]["scale"], json!({ "mode": "actual" }));
        assert_eq!(json["sheet"]["offsetMm"], json!([0.0, 0.0]));
        assert_eq!(json["dpi"], json!([203, 203]));
        assert_eq!(json["label"], false);
        // 回来的结果界面认得
        let result = json!({
            "barcodes": [{
                "symbology": "qrCode", "text": "A", "rect": [1.0, 2.0, 3.0, 4.0],
                "moduleMm": 0.5, "problems": [{ "kind": "cut" }],
            }],
            "paper": [288.0, 432.0], "placement": [0.0, 0.0, 288.0, 432.0],
            "placeholders": ["箱号"],
        });
        let parsed: PrintCheck = serde_json::from_value(result.clone()).unwrap();
        assert_eq!(parsed.barcodes.len(), 1);
        assert_eq!(
            serde_json::to_value(&parsed).unwrap()["placeholders"],
            result["placeholders"]
        );
    }

    #[test]
    fn low_quality_only_documents_print_and_check_at_no_more_than_150_dpi() {
        let mut doc = DocInfo {
            doc_id: 1,
            path: "a.pdf".to_owned(),
            title: "a.pdf".to_owned(),
            version: 1,
            page_count: 1,
            page_width: 1.0,
            page_height: 1.0,
            unsaved: false,
            draft: None,
            signed: None,
            encrypted: Some(true),
            permissions: None,
            template: None,
            tagged: None,
            form_fields: None,
            pdfa: None,
        };
        assert_eq!(dpi_cap(&doc), None);
        let only = |print| {
            Some(DocPermissions {
                print,
                ..DocPermissions::ALL
            })
        };
        doc.permissions = only(PrintPermission::Low);
        assert_eq!(dpi_cap(&doc), Some(150));
        for print in [PrintPermission::None, PrintPermission::Full] {
            doc.permissions = only(print);
            assert_eq!(dpi_cap(&doc), None);
        }

        // 设备点的整数分之一，不超过 150
        let cap = Some(150);
        for (device, printed) in [
            (72, 72),
            (150, 150),
            (203, 101),
            (300, 150),
            (360, 120),
            (600, 150),
            (1200, 150),
            (2400, 150),
        ] {
            assert_eq!(printed_dpi([device; 2], cap), [printed; 2], "{device}");
            assert_eq!(printed_dpi([device; 2], None), [device; 2]);
        }
        let geometry = label_geometry();
        let chosen = check_request(
            1,
            2,
            Some((&settings("P"), &geometry)),
            None,
            Vec::new(),
            cap,
        );
        assert_eq!(chosen.dpi, [101, 101]);
        assert_eq!(
            check_request(1, 2, None, None, Vec::new(), cap).dpi,
            [101, 101]
        );
    }

    #[test]
    fn printer_errors_map_to_the_documented_codes() {
        let not_found = rpc(PrintError::PrinterNotFound("标签机".to_owned()));
        assert_eq!(not_found.code, ErrorCode::PrinterNotFound.code());
        assert!(not_found.message.contains("标签机"));
        let offline = rpc(PrintError::Offline("标签机".to_owned()));
        assert_eq!(offline.code, 6001);
        let devmode = rpc(PrintError::DevMode(
            "驱动设置的长度不对，请重新选择打印机".to_owned(),
        ));
        assert_eq!(devmode.code, ErrorCode::InvalidArgument.code());
        let failed = rpc(PrintError::Os {
            what: "开始打印任务",
            code: 1722,
        });
        assert_eq!(failed.code, ErrorCode::PrintFailed.code());
        assert!(failed.message.contains("1722"));
        assert_eq!(rpc(PrintError::Other("x".to_owned())).code, 6002);
    }

    #[test]
    fn output_extension_follows_what_the_printer_writes() {
        let printer = |name: &str, driver: &str| PrinterInfo {
            name: name.to_owned(),
            driver: driver.to_owned(),
            is_default: false,
            status: PrinterStatus::Ready,
            to_file: true,
        };
        assert_eq!(
            output_extension(&printer("Microsoft Print to PDF", "Microsoft Print To PDF")),
            "pdf"
        );
        assert_eq!(
            output_extension(&printer("虚拟打印机", "Some PDF Writer")),
            "pdf"
        );
        assert_eq!(
            output_extension(&printer("Generic / Text Only", "Generic / Text Only")),
            "prn"
        );
    }

    #[test]
    fn an_output_file_that_cannot_be_written_is_refused_and_left_alone() {
        use std::os::windows::fs::OpenOptionsExt;

        let dir = scratch_dir("writable");
        let path = dir.join("提单.pdf");
        // 没有文件：不管，也不建
        check_writable(&path).unwrap();
        assert!(!path.exists());

        fs::write(&path, b"%PDF-1.7 old").unwrap();
        // 改动时间拨到一小时前，写过没有看得出来
        let hour_ago = SystemTime::now() - Duration::from_secs(3600);
        let file = fs::File::options().write(true).open(&path).unwrap();
        file.set_modified(hour_ago).unwrap();
        drop(file);
        let before = fs::metadata(&path).unwrap().modified().unwrap();
        check_writable(&path).unwrap();
        // 别的程序开着、让别人照样读写
        let shared = fs::File::open(&path).unwrap();
        check_writable(&path).unwrap();
        drop(shared);

        // 让别人读、不让写（不少阅读器这样锁着），和独占打开
        for share in [1, 0] {
            let held = fs::OpenOptions::new()
                .read(true)
                .share_mode(share)
                .open(&path)
                .unwrap();
            let error = check_writable(&path).unwrap_err();
            assert_eq!(error.code, ErrorCode::WriteFailed.code(), "{share}");
            assert_eq!(
                error.message,
                "“提单.pdf”正被别的程序打开着，写不进去。关掉它，或者换个文件名再打印。"
            );
            drop(held);
        }

        let mut permissions = fs::metadata(&path).unwrap().permissions();
        permissions.set_readonly(true);
        fs::set_permissions(&path, permissions.clone()).unwrap();
        let error = check_writable(&path).unwrap_err();
        assert_eq!(error.code, ErrorCode::WriteFailed.code());
        assert_eq!(
            error.message,
            "“提单.pdf”是只读的，写不进去。去掉它的只读属性，或者换个文件名再打印。"
        );
        // 这里只在 Windows 上跑，去掉只读属性不会让别人都能写
        #[allow(clippy::permissions_set_readonly_false)]
        permissions.set_readonly(false);
        fs::set_permissions(&path, permissions).unwrap();

        assert_eq!(fs::read(&path).unwrap(), b"%PDF-1.7 old");
        assert_eq!(fs::metadata(&path).unwrap().modified().unwrap(), before);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn output_override_ignores_unset_and_empty_values() {
        assert_eq!(output_override(None), None);
        assert_eq!(output_override(Some(OsString::new())), None);
        assert_eq!(
            output_override(Some(OsString::from(r"C:\temp\out.pdf"))),
            Some(PathBuf::from(r"C:\temp\out.pdf"))
        );
    }

    #[test]
    fn spool_gives_every_job_its_own_directory_and_cleans_up() {
        let root = scratch_dir("spool");
        let spool = PrintSpool::new(&root);
        let first = spool.reserve().unwrap();
        let second = spool.reserve().unwrap();
        assert_ne!(first.source(), second.source());
        assert!(first.source().parent().unwrap().is_dir());
        assert!(first.source().starts_with(root.join("print")));
        // 丢掉就连目录和快照一起删
        let dropped = first.source();
        fs::write(&dropped, b"%PDF").unwrap();
        drop(first);
        assert!(!dropped.exists());
        assert!(!dropped.parent().unwrap().exists());
        // 交出去（release）之后不再由它删
        let dir = second.release();
        assert!(dir.is_dir());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn sweep_only_removes_directories_older_than_the_limit() {
        let root = scratch_dir("sweep");
        let spool = PrintSpool::new(&root);
        let kept = spool.reserve().unwrap().release();
        fs::write(kept.join("source.pdf"), b"%PDF").unwrap();
        // 刚建的：按一天的标准不算旧
        spool.sweep();
        assert!(kept.is_dir(), "新的不能清");
        // 按“零秒”的标准全都算旧，连里面的快照一起清
        spool.sweep_older_than(Duration::ZERO);
        assert!(!kept.exists());
        // 目录不存在时什么也不做
        PrintSpool::new(&root.join("没有这个目录")).sweep();
        let _ = fs::remove_dir_all(&root);
    }

    /// 这台机器上有没有 Microsoft Print to PDF；没有的话真问打印机的测试跳过。
    fn print_to_pdf() -> Option<PrinterInfo> {
        let found = os::list_printers()
            .ok()?
            .into_iter()
            .find(|printer| printer.name == "Microsoft Print to PDF");
        if found.is_none() {
            eprintln!("这台机器没有 Microsoft Print to PDF，跳过");
        }
        found
    }

    #[test]
    fn printers_are_listed_with_the_default_first() {
        let Ok(printers) = os::list_printers() else {
            panic!("列不出打印机");
        };
        if let Some(position) = printers.iter().position(|printer| printer.is_default) {
            assert_eq!(position, 0, "默认打印机排最前");
        }
        let mut names: Vec<_> = printers.iter().map(|p| p.name.to_lowercase()).collect();
        names.sort();
        names.dedup();
        assert_eq!(names.len(), printers.len(), "没有重复的");
        if let Some(pdf) = print_to_pdf() {
            assert!(pdf.to_file, "Print to PDF 是打印到文件的");
        }
    }

    #[test]
    fn capabilities_return_a_normalized_devmode_and_the_current_paper() {
        let Some(pdf) = print_to_pdf() else { return };
        let plain = os::capabilities(&pdf.name, None).unwrap();
        assert!(plain.papers.len() > 5);
        assert!(plain.dpi[0] >= 300);
        assert!(plain.max_copies >= 1);
        assert!(!plain.devmode.is_empty());
        assert!(!plain.label, "Print to PDF 不是标签机");
        // 现在的纸张在列表里：编号对得上
        let paper_id = plain.paper_id.expect("驱动默认的纸张在列表里");
        assert!(plain.papers.iter().any(|paper| paper.id == paper_id));
        // 交回校验过的驱动设置，得到同样的东西；乱填的字节被拒绝
        let again = os::capabilities(&pdf.name, Some(&plain.devmode)).unwrap();
        assert_eq!(again.devmode, plain.devmode);
        assert_eq!(again.paper_id, plain.paper_id);
        let bad = os::capabilities(&pdf.name, Some("AAAA")).unwrap_err();
        assert!(matches!(bad, PrintError::DevMode(_)), "{bad:?}");
        let unknown = os::capabilities("没有这台打印机", None).unwrap_err();
        assert!(
            matches!(unknown, PrintError::PrinterNotFound(_)),
            "{unknown:?}"
        );
    }

    #[test]
    fn geometry_and_start_check_follow_the_chosen_paper() {
        let Some(pdf) = print_to_pdf() else { return };
        let plain = os::capabilities(&pdf.name, None).unwrap();
        let a4 = plain
            .papers
            .iter()
            .find(|paper| paper.id == 9)
            .expect("Print to PDF 有 A4");
        let letter = plain
            .papers
            .iter()
            .find(|paper| paper.id == 1)
            .expect("Print to PDF 有 Letter");

        let mut chosen = settings(&pdf.name);
        chosen.devmode = Some(plain.devmode.clone());
        chosen.paper_id = Some(a4.id);
        let geometry = os::geometry(&chosen).unwrap();
        let [width, height] = geometry.paper_pt();
        assert!((width - a4.width).abs() < 1.0 && (height - a4.height).abs() < 1.0);
        let printable = geometry.printable_pt();
        assert!(printable[2] <= width + 0.5 && printable[3] <= height + 0.5);
        let checked = os::check_start(&chosen).unwrap();
        assert_eq!(checked.paper_name.as_deref(), Some(a4.name.as_str()));
        assert!(checked.info.to_file);

        chosen.paper_id = Some(letter.id);
        let geometry = os::geometry(&chosen).unwrap();
        assert!((geometry.paper_pt()[0] - letter.width).abs() < 1.0);
        let checked = os::check_start(&chosen).unwrap();
        assert_eq!(checked.paper_name.as_deref(), Some(letter.name.as_str()));

        // 没给纸张编号：用驱动设置里的纸张，不报错
        chosen.paper_id = None;
        assert!(os::geometry(&chosen).is_ok());
        // 不认识的纸张编号、不存在的打印机：报错
        chosen.paper_id = Some(32_000);
        assert!(os::check_start(&chosen).is_err());
        let missing = settings("没有这台打印机");
        assert!(matches!(
            os::check_start(&missing),
            Err(PrintError::PrinterNotFound(_))
        ));
    }
}
