//! 任务进程（方案 3.3、《接口协议》6.12）：按序号批量生成、按网格拆分、打印这类长任务交给引擎程序带 `--job` 起的
//! 另一个进程，不占编辑进程的 PDFium 线程，编辑照常。
//!
//! 一次任务：
//! 1. 批量生成、拆分：在草稿目录里占一个位置（结果是一份新的草稿文档，和新建的一样，没存过）；打印没有结果
//!    文件，在应用数据目录里占一个临时目录放快照（[`crate::printing`]）；
//! 2. 请引擎把文档现在的样子（连同没保存的修改）写到同一个目录的 `source.pdf`：批量生成用 `batch.prepare`
//!    （再逐张检查一遍，通过了才写），拆分、打印用 `page.extract`（只写要拆、要打的那几页）；
//! 3. 起任务进程，从标准输入交给它一行任务；它按行报进度（[`JobLine`]），这里转成 `job.progress` 事件；
//! 4. 做完了：批量生成、拆分打开结果，发 `job.done`（带 `document`）；打印只发 `job.done`（`document` 是
//!    null，`pages` 是送出去的页数）。失败或取消发 `job.failed`。快照随后删掉。
//!
//! 取消时直接结束任务进程（[`Jobs::cancel`]），没写完的结果在临时文件里，一并删掉；打印到文件的打印机，系统的
//! 后台处理程序在任务被结束之后才把输出文件建成（或清空）一个空文件，任务没做成时也要删掉它
//! （[`magpdf_print::output::remove_empty_output`]）。

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

use magpdf_ipc::messages::{
    BatchPrepareParams, ErrorCode, JobDone, JobFailed, JobKind, JobLine, JobProgress, JobSpec,
    RpcError, SplitGridParams, event, method,
};
use serde_json::json;
use tauri::{AppHandle, Emitter, Manager};

use crate::app::{ENGINE_EVENT, Shell};
use crate::template_library::DraftFile;

/// 任务做完之后结果怎么处理。
pub(crate) enum JobResult {
    /// 结果是一份新的草稿文档（批量生成、拆分）：做完打开它，没做成就删掉。
    Draft(DraftFile),
    /// 没有结果文件，做完只报送了几页（打印）。
    Pages {
        /// 放要打的页的快照的临时目录，任务结束之后连里面的快照一起删掉。
        scratch: PathBuf,
        /// 打印到文件的打印机要写的文件。任务没做成时，系统的后台处理程序随后留下的那个空文件由
        /// [`magpdf_print::output::remove_empty_output`] 删掉。
        output: Option<PathBuf>,
    },
}

/// 正在跑的任务进程。
#[derive(Default)]
pub(crate) struct Jobs {
    next: AtomicU32,
    running: Mutex<HashMap<u32, Running>>,
}

#[derive(Clone)]
struct Running {
    child: Arc<Mutex<Child>>,
    cancelled: Arc<AtomicBool>,
}

impl Jobs {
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

    /// 退出程序时：还在跑的都结束掉。
    pub(crate) fn cancel_all(&self) {
        let ids: Vec<u32> = self
            .running
            .lock()
            .map(|running| running.keys().copied().collect())
            .unwrap_or_default();
        for id in ids {
            self.cancel(id);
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
    let draft = shell.templates.prepare_draft()?;
    let source = draft.path.with_file_name("source.pdf");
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
    let draft = shell.templates.prepare_draft()?;
    let source = draft.path.with_file_name("source.pdf");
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

/// 快照用完了：删掉，打印的话连放快照的临时目录一起删（里面只有它）。
fn discard_source(source: &Path, result: &JobResult) {
    let _ = std::fs::remove_file(source);
    match result {
        JobResult::Draft(draft) => {
            let _ = std::fs::remove_file(draft.path.with_extension("pdf.partial"));
        }
        JobResult::Pages { scratch, .. } => {
            let _ = std::fs::remove_dir(scratch);
        }
    }
}

/// 任务的种类，日志和界面上都这么叫。
fn kind_name(kind: JobKind) -> &'static str {
    match kind {
        JobKind::BatchSerial => "批量生成",
        JobKind::SplitGrid => "拆分",
        JobKind::Print => "打印",
    }
}

fn emit(app: &AppHandle, name: &str, params: serde_json::Value) {
    if let Err(error) = app.emit(ENGINE_EVENT, json!({ "method": name, "params": params })) {
        tracing::warn!("事件没有发到界面：{error}");
    }
}

/// 读任务进程的输出直到它结束，转成事件；做完了打开结果（打印没有结果，只报页数）。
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
    let shell = app.state::<Shell>();
    if let Ok(mut jobs) = shell.jobs.running.lock() {
        jobs.remove(&job_id);
    }
    discard_source(&source, &result);
    // 打印到文件的输出文件：任务没做成时要清掉空文件，先记下路径（`result` 在做成的那一支里会被拿走）
    let print_output = match &result {
        JobResult::Pages { output, .. } => output.clone(),
        JobResult::Draft(_) => None,
    };
    let failed = |message: String, cancelled: bool| {
        emit(
            &app,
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
        clean_output(print_output).await;
        return;
    }
    match (ended, result) {
        ((Some(JobLine::Done { .. }), true), JobResult::Draft(draft)) => {
            match shell.open(&draft.path).await {
                Ok(document) => {
                    draft.keep();
                    emit(
                        &app,
                        event::JOB_DONE,
                        json!(JobDone {
                            job_id,
                            kind,
                            pages: document.page_count,
                            document: Some(document),
                        }),
                    );
                }
                Err(error) => failed(format!("结果打不开：{}", error.message), false),
            }
        }
        ((Some(JobLine::Done { pages }), true), JobResult::Pages { .. }) => emit(
            &app,
            event::JOB_DONE,
            json!(JobDone {
                job_id,
                kind,
                pages,
                document: None,
            }),
        ),
        ((Some(JobLine::Failed { message }), _), _) => {
            failed(message, false);
            clean_output(print_output).await;
        }
        _ => {
            failed(format!("{}意外中止", kind_name(kind)), false);
            clean_output(print_output).await;
        }
    }
}

/// 打印没做成：盯着输出文件，系统的后台处理程序留下空文件就删掉（它在任务被结束之后才建，建好还拿着一小会儿，
/// 要等一会儿，见 [`magpdf_print::output::remove_empty_output`]）。放在阻塞线程里做，不拖慢事件。
async fn clean_output(output: Option<PathBuf>) {
    if let Some(output) = output {
        let _ = tauri::async_runtime::spawn_blocking(move || {
            magpdf_print::output::remove_empty_output(&output);
        })
        .await;
    }
}
