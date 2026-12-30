//! 任务进程（方案 3.3、《接口协议》6.12）：按序号和按表格批量生成、按网格拆分、拼版、打印、导出为图片、优化保存
//! 这类长任务交给引擎程序带 `--job` 起的另一个进程，不占编辑进程的 PDFium 线程，编辑照常。
//!
//! 一次任务：
//! 1. 批量生成、拆分、拼版：在草稿目录里占一个位置（结果是一份新的草稿文档，和新建的一样，没存过）；打印、
//!    导出图片、优化保存的结果不是文档，在应用数据目录里占一个临时目录放快照（[`crate::printing`]、
//!    [`crate::export`]、[`crate::optimize`]）；
//! 2. 请引擎把文档现在的样子（连同没保存的修改）写到同一个目录的 `source.pdf`：批量生成用 `batch.prepare`、
//!    `batch.prepareTable`（再逐张检查一遍，通过了才写；按表格的另在旁边写一份要生成的行 `rows.json`，里面是客户
//!    表格的内容，跟快照一样用完就删），拆分、拼版、打印、导出用 `page.extract`（只写要拆、要拼、要打、要导出的
//!    那几页），优化保存用 `doc.writeCopy`（整份文档）；
//! 3. 起任务进程，从标准输入交给它一行任务；它按行报进度（[`JobLine`]），这里转成 `job.progress` 事件；
//! 4. 做完了：批量生成、拆分、拼版打开结果，发 `job.done`（带 `document`）；打印、导出、优化保存只发 `job.done`
//!    （`document` 是 null，`pages` 是送出去的页数、写出的张数、文档的页数；优化保存另带 `optimized`）。失败或取消发
//!    `job.failed`。快照随后删掉。打印到文件的，任务进程报做完之后还要看到文件真的写出来了才发 `job.done`（带
//!    `file`），打印服务把任务丢了的发 `job.failed`（[`crate::print_output`]）。
//!
//! 取消时直接结束任务进程（[`Jobs::cancel`]），没写完的结果在临时文件里，一并删掉（导出写完整的图留着）；打印到
//! 文件的打印机，系统的后台处理程序在任务被结束之后才把输出文件建成（或清空）一个空文件，任务没做成时也要删掉它
//! （[`magpdf_print::output::remove_empty_output`]）。

use std::collections::{HashMap, HashSet};
use std::ffi::OsStr;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

use magpdf_ipc::messages::{
    BatchPrepareParams, BatchTableOptions, BatchTablePrepareParams, ErrorCode, ImposeParams,
    JobDone, JobFailed, JobKind, JobLine, JobProgress, JobSpec, OptimizeOutcome, PermissionNeed,
    RpcError, SplitGridParams, event, method,
};
use serde_json::json;
use tauri::{AppHandle, Emitter, Manager};

use crate::app::{ENGINE_EVENT, Shell};
use crate::export::name_of;
use crate::print_output::{Outcome, OutputFile};
use crate::save_location::{document_stem, open_document};
use crate::template_library::{DraftFile, JOB_DATA, JOB_SOURCE};

/// 任务做完之后结果怎么处理。
pub(crate) enum JobResult {
    /// 结果是一份新的草稿文档（批量生成、拆分、拼版）：做完打开它，没做成就删掉。
    Draft(DraftFile),
    /// 没有结果文件，做完只报送了几页（打印）。
    Pages {
        /// 放要打的页的快照的临时目录，任务结束之后连里面的快照一起删掉。
        scratch: PathBuf,
        /// 打印到文件的打印机要写的文件：任务进程做完后要看到它写出来了（[`crate::print_output`]）；任务没做成时，
        /// 系统的后台处理程序随后留下的那个空文件由 [`magpdf_print::output::remove_empty_output`] 删掉。
        output: Option<OutputFile>,
    },
    /// 导出为图片：做完只报写了几张，记下第一张给“打开所在文件夹”用；没做成时清掉写了一半的东西（写完整的图
    /// 留着，见 [`remove_partial_files`]）。
    Images {
        /// 同 [`JobResult::Pages`] 的 `scratch`。
        scratch: PathBuf,
        /// 要写的图片。
        files: Vec<PathBuf>,
    },
    /// 优化保存：做完报原来和写出来的大小；没做成时清掉写了一半的临时文件。
    Optimized {
        /// 同 [`JobResult::Pages`] 的 `scratch`。
        scratch: PathBuf,
        /// 要写的文件。
        file: PathBuf,
        /// 原来多大（`job.done` 的 `optimized.before`）。
        before: u64,
    },
}

impl JobResult {
    /// 任务进程直接写到用户选的地方的文件：没做成时照着它们清掉写了一半的东西（[`remove_partial_files`]）。
    fn outputs(&self) -> Option<Vec<PathBuf>> {
        match self {
            JobResult::Images { files, .. } => Some(files.clone()),
            JobResult::Optimized { file, .. } => Some(vec![file.clone()]),
            JobResult::Draft(_) | JobResult::Pages { .. } => None,
        }
    }
}

/// 正在跑的任务进程。
#[derive(Default)]
pub(crate) struct Jobs {
    next: AtomicU32,
    running: Mutex<HashMap<u32, Running>>,
    /// 做完的任务写出的文件（`export_reveal` 用）：导出为图片的第一张图、打印到文件的那个文件。
    written: Mutex<HashMap<u32, (JobKind, PathBuf)>>,
}

#[derive(Clone)]
struct Running {
    child: Arc<Mutex<Child>>,
    cancelled: Arc<AtomicBool>,
    /// 任务进程直接写到用户选的地方的文件（[`JobResult::outputs`]）。
    outputs: Option<Arc<Vec<PathBuf>>>,
}

impl Jobs {
    /// 这个任务做完写出的文件（导出是第一张图）和任务的种类；没做完、没做成、没有这个任务时返回 `None`。
    pub(crate) fn written_file(&self, job_id: u32) -> Option<(JobKind, PathBuf)> {
        self.written
            .lock()
            .ok()
            .and_then(|written| written.get(&job_id).cloned())
    }

    fn remember_written(&self, job_id: u32, kind: JobKind, file: PathBuf) {
        if let Ok(mut written) = self.written.lock() {
            written.insert(job_id, (kind, file));
        }
    }

    /// 取消：结束任务进程。已经做完或者没有这个任务时什么也不做。
    pub(crate) fn cancel(&self, job_id: u32) {
        let running = self
            .running
            .lock()
            .ok()
            .and_then(|running| running.get(&job_id).cloned());
        if let Some(running) = running {
            running.cancelled.store(true, Ordering::SeqCst);
            if let Ok(mut child) = running.child.lock() {
                let _ = child.kill();
            }
        }
    }

    /// 退出程序时：还在跑的都结束掉。导出、优化保存写了一半的东西当场清掉（退出时来不及等 [`follow`] 收尾）。
    pub(crate) fn cancel_all(&self) {
        let running: Vec<(u32, Running)> = self
            .running
            .lock()
            .map(|running| {
                running
                    .iter()
                    .map(|(&id, running)| (id, running.clone()))
                    .collect()
            })
            .unwrap_or_default();
        for (id, running) in running {
            self.cancel(id);
            if let Some(outputs) = &running.outputs
                && let Ok(mut child) = running.child.lock()
            {
                let _ = child.wait();
                remove_partial_files(outputs, child.id());
            }
        }
    }
}

/// 导出、优化保存没做完（取消、出错、任务进程崩了）：删掉任务进程写了一半的临时文件（`<目标文件名>.<进程号>….part`），
/// 导出多张时还有它占名字用的空文件。写完整的图留着。只写一个文件时原有的同名文件是用户同意覆盖的，不动。
fn remove_partial_files(files: &[PathBuf], pid: u32) {
    let Some(folder) = files.first().and_then(|file| file.parent()) else {
        return;
    };
    let targets: HashSet<&OsStr> = files.iter().filter_map(|file| file.file_name()).collect();
    let pid = pid.to_string();
    for entry in std::fs::read_dir(folder).into_iter().flatten().flatten() {
        let name = entry.file_name();
        let ours = name
            .to_str()
            .and_then(|name| name.strip_suffix(".part"))
            .and_then(|name| name.rsplit_once('.'))
            .is_some_and(|(target, writer)| {
                targets.contains(OsStr::new(target))
                    && (writer == pid
                        || writer
                            .strip_prefix(&pid)
                            .is_some_and(|number| number.starts_with('-')))
            });
        if ours {
            let _ = std::fs::remove_file(entry.path());
        }
    }
    if files.len() > 1 {
        for file in files {
            if file
                .metadata()
                .is_ok_and(|meta| meta.is_file() && meta.len() == 0)
            {
                let _ = std::fs::remove_file(file);
            }
        }
    }
}

/// `CreateProcess` 的 `CREATE_NO_WINDOW`：不给控制台程序开窗口。
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// 起任务进程。`log_dir` 是日志和崩溃转储的目录（方案 13.4）：任务进程崩溃时把转储写在那里；它的标准错误
/// 接成管道，一行一行读进日志文件（来源“任务进程”），不转到控制台。
fn spawn_job(engine: &Path, spec: &JobSpec, log_dir: Option<&Path>) -> std::io::Result<Child> {
    let mut command = Command::new(engine);
    command
        .arg("--job")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(dir) = log_dir {
        command.env(magpdf_diag::LOG_DIR_ENV, dir);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = command.spawn()?;
    if let Some(stderr) = child.stderr.take() {
        // 读线程起不来时丢掉读端：任务进程写标准错误会失败，但失败被忽略，不会卡住它
        let _ = magpdf_diag::relay::spawn_relay(stderr, magpdf_diag::logfile::Source::Job, false);
    }
    let line = serde_json::to_string(spec).map_err(std::io::Error::other)?;
    if let Some(mut stdin) = child.stdin.take() {
        writeln!(stdin, "{line}")?;
    }
    Ok(child)
}

/// 开始按序号批量生成（见本模块开头），返回任务编号；进度和结果走事件。检查不通过时直接报错，不起任务进程。
pub(crate) async fn start_serial_batch(
    app: AppHandle,
    engine: PathBuf,
    doc_id: u32,
    total: u32,
    start: u64,
    step: u64,
) -> Result<u32, RpcError> {
    let shell = app.state::<Shell>();
    // 生成出来的是新文件，原文档要又能改又能复制（《接口协议》12.1）
    shell.require(doc_id, &[PermissionNeed::Modify, PermissionNeed::Copy])?;
    let draft = shell.templates.prepare_draft()?;
    let source = draft.path.with_file_name(JOB_SOURCE);
    let prepare = BatchPrepareParams {
        doc_id,
        path: source.to_string_lossy().into_owned(),
        total,
        start,
        step,
    };
    let prepared = shell
        .supervisor
        .request(
            method::BATCH_PREPARE,
            serde_json::to_value(prepare).map_err(|_| ErrorCode::Internal.error())?,
        )
        .await;
    if let Err(error) = prepared {
        let _ = std::fs::remove_file(&source);
        return Err(error);
    }
    let spec = JobSpec::BatchSerial {
        source: source.to_string_lossy().into_owned(),
        output: draft.path.to_string_lossy().into_owned(),
        total,
        start,
        step,
    };
    launch(
        app,
        &engine,
        &spec,
        JobResult::Draft(draft),
        source,
        JobKind::BatchSerial,
    )
}

/// 开始按表格批量生成（见本模块开头），返回任务编号；进度和结果走事件。`table` 是用户选的表格文件。检查不通过时
/// 直接报错，不起任务进程。
pub(crate) async fn start_table_batch(
    app: AppHandle,
    engine: PathBuf,
    doc_id: u32,
    table: PathBuf,
    options: BatchTableOptions,
) -> Result<u32, RpcError> {
    let shell = app.state::<Shell>();
    shell.require(doc_id, &[PermissionNeed::Modify, PermissionNeed::Copy])?;
    let draft = shell.templates.prepare_draft()?;
    let source = draft.path.with_file_name(JOB_SOURCE);
    let data = draft.path.with_file_name(JOB_DATA);
    let prepare = BatchTablePrepareParams {
        doc_id,
        table: table.to_string_lossy().into_owned(),
        options,
        path: source.to_string_lossy().into_owned(),
        data: data.to_string_lossy().into_owned(),
    };
    let prepared = shell
        .supervisor
        .request(
            method::BATCH_PREPARE_TABLE,
            serde_json::to_value(prepare).map_err(|_| ErrorCode::Internal.error())?,
        )
        .await;
    if let Err(error) = prepared {
        let _ = std::fs::remove_file(&source);
        let _ = std::fs::remove_file(&data);
        return Err(error);
    }
    let spec = JobSpec::BatchTable {
        source: source.to_string_lossy().into_owned(),
        data: data.to_string_lossy().into_owned(),
        output: draft.path.to_string_lossy().into_owned(),
    };
    launch(
        app,
        &engine,
        &spec,
        JobResult::Draft(draft),
        source,
        JobKind::BatchTable,
    )
}

/// 开始按网格拆分（见本模块开头），返回任务编号；进度和结果走事件。参数不对时任务进程报 `job.failed`。
pub(crate) async fn start_split_grid(
    app: AppHandle,
    engine: PathBuf,
    params: SplitGridParams,
) -> Result<u32, RpcError> {
    if params.page_ids.is_empty() {
        return Err(ErrorCode::InvalidArgument.error_with("pageIds 不能是空的"));
    }
    let shell = app.state::<Shell>();
    shell.require(params.doc_id, &[PermissionNeed::Copy])?;
    let draft = shell.templates.prepare_draft()?;
    let source = draft.path.with_file_name(JOB_SOURCE);
    let extracted = shell
        .supervisor
        .request(
            method::PAGE_EXTRACT,
            json!({
                "docId": params.doc_id,
                "pageIds": params.page_ids,
                "path": source.to_string_lossy(),
            }),
        )
        .await;
    if let Err(error) = extracted {
        let _ = std::fs::remove_file(&source);
        return Err(error);
    }
    let spec = JobSpec::SplitGrid {
        source: source.to_string_lossy().into_owned(),
        output: draft.path.to_string_lossy().into_owned(),
        cols: params.cols,
        rows: params.rows,
        margins: params.margins,
        label_size: params.label_size,
    };
    launch(
        app,
        &engine,
        &spec,
        JobResult::Draft(draft),
        source,
        JobKind::SplitGrid,
    )
}

/// 开始拼版（见本模块开头），返回任务编号；进度和结果走事件。版面不对时任务进程报 `job.failed`。结果叫
/// “原名-拼版.pdf”。
pub(crate) async fn start_impose(
    app: AppHandle,
    engine: PathBuf,
    params: ImposeParams,
) -> Result<u32, RpcError> {
    if params.page_ids.is_empty() {
        return Err(ErrorCode::InvalidArgument.error_with("pageIds 不能是空的"));
    }
    let shell = app.state::<Shell>();
    shell.require(params.doc_id, &[PermissionNeed::Copy])?;
    let title = open_document(&shell.docs(), params.doc_id)?.title.clone();
    let draft = shell
        .templates
        .prepare_imposed_draft(&document_stem(&title))?;
    let source = draft.path.with_file_name(JOB_SOURCE);
    let extracted = shell
        .supervisor
        .request(
            method::PAGE_EXTRACT,
            json!({
                "docId": params.doc_id,
                "pageIds": params.page_ids,
                "path": source.to_string_lossy(),
            }),
        )
        .await;
    if let Err(error) = extracted {
        let _ = std::fs::remove_file(&source);
        return Err(error);
    }
    let spec = JobSpec::Impose {
        source: source.to_string_lossy().into_owned(),
        output: draft.path.to_string_lossy().into_owned(),
        layout: params.layout,
    };
    launch(
        app,
        &engine,
        &spec,
        JobResult::Draft(draft),
        source,
        JobKind::Impose,
    )
}

/// 起任务进程，记下它，开始跟着它的输出。起不来时快照和打印的临时目录都删掉（草稿由 `result` 的析构删）。
pub(crate) fn launch(
    app: AppHandle,
    engine: &Path,
    spec: &JobSpec,
    result: JobResult,
    source: PathBuf,
    kind: JobKind,
) -> Result<u32, RpcError> {
    let shell = app.state::<Shell>();
    let mut child = match spawn_job(engine, spec, shell.log_dir.as_deref()) {
        Ok(child) => child,
        Err(error) => {
            discard_source(&source, &result);
            return Err(ErrorCode::Internal.error_with(format!("任务进程没有起来：{error}")));
        }
    };
    let Some(stdout) = child.stdout.take() else {
        let _ = child.kill();
        discard_source(&source, &result);
        return Err(ErrorCode::Internal.error_with("任务进程没有输出"));
    };
    let job_id = shell.jobs.next.fetch_add(1, Ordering::Relaxed) + 1;
    tracing::info!("任务进程已启动：{}（任务 {job_id}）", kind_name(kind));
    let running = Running {
        child: Arc::new(Mutex::new(child)),
        cancelled: Arc::new(AtomicBool::new(false)),
        outputs: result.outputs().map(Arc::new),
    };
    if let Ok(mut jobs) = shell.jobs.running.lock() {
        jobs.insert(job_id, running.clone());
    }
    tauri::async_runtime::spawn(follow(
        app.clone(),
        job_id,
        running,
        stdout,
        result,
        source,
        kind,
    ));
    Ok(job_id)
}

/// 快照用完了：删掉（按表格批量生成的连同要生成的行），打印、导出、优化保存的话连放快照的临时目录一起删（里面
/// 只有它）。任务做成、失败、取消、没起来都走这里。
fn discard_source(source: &Path, result: &JobResult) {
    let _ = std::fs::remove_file(source);
    match result {
        JobResult::Draft(draft) => {
            let _ = std::fs::remove_file(source.with_file_name(JOB_DATA));
            let _ = std::fs::remove_file(draft.path.with_extension("pdf.partial"));
        }
        JobResult::Pages { scratch, .. }
        | JobResult::Images { scratch, .. }
        | JobResult::Optimized { scratch, .. } => {
            let _ = std::fs::remove_dir(scratch);
        }
    }
}

/// 任务的种类，日志和界面上都这么叫。
fn kind_name(kind: JobKind) -> &'static str {
    match kind {
        JobKind::BatchSerial | JobKind::BatchTable => "批量生成",
        JobKind::SplitGrid => "拆分",
        JobKind::Impose => "拼版",
        JobKind::Print => "打印",
        JobKind::ExportImages => "导出图片",
        JobKind::Optimize => "优化保存",
    }
}

fn emit(app: &AppHandle, name: &str, params: serde_json::Value) {
    if let Err(error) = app.emit(ENGINE_EVENT, json!({ "method": name, "params": params })) {
        tracing::warn!("事件没有发到界面：{error}");
    }
}

/// 读任务进程的输出直到它结束，进度转成事件；结束之后照它最后说的收尾（[`settle`]）。
async fn follow(
    app: AppHandle,
    job_id: u32,
    running: Running,
    stdout: ChildStdout,
    result: JobResult,
    source: PathBuf,
    kind: JobKind,
) {
    let reader = app.clone();
    let child = Arc::clone(&running.child);
    let ended = tauri::async_runtime::spawn_blocking(move || {
        let mut last = None;
        for line in BufReader::new(stdout).lines() {
            let Ok(line) = line else { break };
            match serde_json::from_str::<JobLine>(&line) {
                Ok(JobLine::Progress { done, total }) => emit(
                    &reader,
                    event::JOB_PROGRESS,
                    json!(JobProgress {
                        job_id,
                        kind,
                        done,
                        total,
                    }),
                ),
                Ok(other) => last = Some(other),
                Err(_) => {}
            }
        }
        let status = child.lock().ok().and_then(|mut child| child.wait().ok());
        // 只记退出码：任务进程报的失败原因里可能有路径、打印机名，不进日志
        tracing::info!(
            "任务进程已结束：{}（任务 {job_id}），退出码 {}",
            kind_name(kind),
            magpdf_diag::exit_code::describe(status.and_then(|status| status.code()))
        );
        let success = status.is_some_and(|status| status.success());
        (last, success)
    })
    .await
    .unwrap_or((None, false));
    discard_source(&source, &result);
    settle(&app, job_id, kind, &running, ended, result).await;
    // 打印到文件的到这里才算完：在等文件写出来的工夫里照样能取消
    if let Ok(mut jobs) = app.state::<Shell>().jobs.running.lock() {
        jobs.remove(&job_id);
    }
}

/// 任务进程结束了：照它最后说的打开结果（批量生成、拆分、拼版），发 `job.done` 或 `job.failed`（打印、导出、优化保存没有
/// 新文档，只报页数、张数、大小）。打印到文件的，看到文件写出来了才发 `job.done`。`ended` 是任务进程的最后一行和它
/// 是不是正常退出。
async fn settle(
    app: &AppHandle,
    job_id: u32,
    kind: JobKind,
    running: &Running,
    ended: (Option<JobLine>, bool),
    result: JobResult,
) {
    let shell = app.state::<Shell>();
    // 打印到文件的输出文件：任务没做成时要清掉空文件。任务进程报了做完的话，内容已经送进打印队列，这时取消是“送出去
    // 的不管”，不去动它
    let sent = matches!(ended.0, Some(JobLine::Done { .. }));
    let print_output = match &result {
        JobResult::Pages { output, .. } if !sent => {
            output.as_ref().map(|output| output.path().to_path_buf())
        }
        _ => None,
    };
    // 导出、优化保存写了一半的东西：任务没做成时也要清掉
    let partial = running
        .outputs
        .clone()
        .zip(running.child.lock().ok().map(|child| child.id()));
    let finished = |pages: u32, optimized: Option<OptimizeOutcome>, file: Option<String>| {
        emit(
            app,
            event::JOB_DONE,
            json!(JobDone {
                job_id,
                kind,
                pages,
                document: None,
                optimized,
                file,
            }),
        );
    };
    let failed = |message: String, cancelled: bool| {
        emit(
            app,
            event::JOB_FAILED,
            json!(JobFailed {
                job_id,
                kind,
                message,
                cancelled,
            }),
        );
    };
    if running.cancelled.load(Ordering::SeqCst) {
        failed("已取消".to_owned(), true);
        clean_up(print_output, partial).await;
        return;
    }
    match (ended, result) {
        ((Some(JobLine::Done { .. }), true), JobResult::Draft(draft)) => {
            // 任务做出来的结果没有打开密码
            match shell.load(&draft.path, None, None).await {
                Ok(document) => {
                    draft.keep();
                    emit(
                        app,
                        event::JOB_DONE,
                        json!(JobDone {
                            job_id,
                            kind,
                            pages: document.page_count,
                            document: Some(document),
                            optimized: None,
                            file: None,
                        }),
                    );
                }
                Err(error) => failed(format!("结果打不开：{}", error.message), false),
            }
        }
        (
            (Some(JobLine::Done { pages, spool_job }), true),
            JobResult::Pages {
                output: Some(output),
                ..
            },
        ) => {
            let name = name_of(output.path());
            let waiting = output.clone();
            let cancelled = Arc::clone(&running.cancelled);
            let outcome =
                tauri::async_runtime::spawn_blocking(move || waiting.wait(spool_job, &cancelled))
                    .await;
            match outcome {
                Ok(Outcome::Written) => {
                    // 先记下文件：界面收到 job.done 就可能来要“打开所在文件夹”
                    shell
                        .jobs
                        .remember_written(job_id, kind, output.path().to_path_buf());
                    finished(pages, None, Some(name));
                }
                Ok(Outcome::Cancelled) => failed("已取消".to_owned(), true),
                Ok(Outcome::Lost) => {
                    tracing::warn!(
                        "打印到文件没有写出来：打印队列里已经没有这个任务（任务 {job_id}）"
                    );
                    failed(
                        format!(
                            "“{name}”没有写出来：Windows 的打印服务把这次任务丢了。请再打印一次。"
                        ),
                        false,
                    );
                    output.remove_empty_leftover();
                }
                Ok(Outcome::TimedOut) => {
                    tracing::warn!("打印到文件等了 10 分钟还没写出来（任务 {job_id}）");
                    failed(
                        format!(
                            "“{name}”等了 10 分钟还没写出来。请看看 Windows 的打印队列，或者再打印一次。"
                        ),
                        false,
                    );
                }
                Err(_) => failed(format!("{}意外中止", kind_name(kind)), false),
            }
        }
        ((Some(JobLine::Done { pages, .. }), true), JobResult::Pages { .. }) => {
            finished(pages, None, None);
        }
        ((Some(JobLine::Done { pages, .. }), true), JobResult::Images { files, .. }) => {
            // 先记下第一张：界面收到 job.done 就可能来要“打开所在文件夹”
            if let Some(first) = files.into_iter().next() {
                shell.jobs.remember_written(job_id, kind, first);
            }
            finished(pages, None, None);
        }
        (
            (
                Some(JobLine::Optimized {
                    pages,
                    bytes,
                    fallback,
                }),
                true,
            ),
            JobResult::Optimized { before, .. },
        ) => finished(
            pages,
            Some(OptimizeOutcome {
                before,
                after: bytes,
                fallback,
            }),
            None,
        ),
        ((Some(JobLine::Failed { message }), _), _) => {
            failed(message, false);
            clean_up(print_output, partial).await;
        }
        _ => {
            failed(format!("{}意外中止", kind_name(kind)), false);
            clean_up(print_output, partial).await;
        }
    }
}

/// 任务没做成时收拾残局，放在阻塞线程里做，不拖慢事件：
/// - 打印：盯着输出文件，系统的后台处理程序留下空文件就删掉（它在任务被结束之后才建，建好还拿着一小会儿，要等
///   一会儿，见 [`magpdf_print::output::remove_empty_output`]）；
/// - 导出图片、优化保存：删掉写了一半的临时文件（[`remove_partial_files`]）。
async fn clean_up(output: Option<PathBuf>, partial: Option<(Arc<Vec<PathBuf>>, u32)>) {
    if output.is_none() && partial.is_none() {
        return;
    }
    let _ = tauri::async_runtime::spawn_blocking(move || {
        if let Some(output) = output {
            magpdf_print::output::remove_empty_output(&output);
        }
        if let Some((files, pid)) = partial {
            remove_partial_files(&files, pid);
        }
    })
    .await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::template_library::TemplateLibrary;

    #[test]
    fn the_rows_of_a_table_batch_are_removed_with_the_snapshot() {
        let root = std::env::temp_dir().join(format!("magpdf-rows-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let library = TemplateLibrary::new(&root.join("roaming"), &root.join("local"));
        // 做成了：结果留着，快照和要生成的行删掉
        let done = library.prepare_draft().unwrap();
        let output = done.path.clone();
        let source = output.with_file_name(JOB_SOURCE);
        let rows = output.with_file_name(JOB_DATA);
        for file in [&output, &source, &rows] {
            std::fs::write(file, b"x").unwrap();
        }
        let result = JobResult::Draft(done);
        discard_source(&source, &result);
        assert!(!source.exists() && !rows.exists());
        assert!(output.exists());
        if let JobResult::Draft(draft) = result {
            draft.keep();
        }
        // 没做成（失败、取消、没起来）：连草稿的目录一起清掉
        let failed = library.prepare_draft().unwrap();
        let dir = failed.path.parent().unwrap().to_path_buf();
        let source = failed.path.with_file_name(JOB_SOURCE);
        let rows = failed.path.with_file_name(JOB_DATA);
        for file in [&source, &rows] {
            std::fs::write(file, b"x").unwrap();
        }
        let result = JobResult::Draft(failed);
        discard_source(&source, &result);
        drop(result);
        assert!(!dir.exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn only_the_half_written_files_of_that_job_are_removed() {
        let dir = std::env::temp_dir().join(format!("magpdf-partial-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let put = |name: &str, content: &str| std::fs::write(dir.join(name), content).unwrap();
        // 做完的、占着名字还没写的、写了一半的（临时文件名带任务进程号）
        put("a.b-1.png", "done");
        put("a.b-2.png", "");
        put("a.b-2.png.77.part", "half");
        put("a.b-3.png.77-1.part", "half");
        // 别的任务的、别的文件的，不动
        put("a.b-2.png.771.part", "other job");
        put("x.png.77.part", "other file");
        put("x.png", "");
        let files: Vec<PathBuf> = ["a.b-1.png", "a.b-2.png", "a.b-3.png"]
            .iter()
            .map(|name| dir.join(name))
            .collect();
        let left = || {
            let mut names: Vec<String> = std::fs::read_dir(&dir)
                .unwrap()
                .map(|entry| entry.unwrap().file_name().into_string().unwrap())
                .collect();
            names.sort();
            names
        };
        remove_partial_files(&files, 77);
        assert_eq!(
            left(),
            ["a.b-1.png", "a.b-2.png.771.part", "x.png", "x.png.77.part"]
        );
        // 单张：原来就有的空文件是用户同意覆盖的那一个，留着
        remove_partial_files(&[dir.join("x.png")], 77);
        assert_eq!(left(), ["a.b-1.png", "a.b-2.png.771.part", "x.png"]);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
