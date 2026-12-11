//! 任务进程（方案 3.3、《接口协议》6.12）：按序号批量生成、按网格拆分这类长任务交给引擎程序带 `--job` 起的
//! 另一个进程，不占编辑进程的 PDFium 线程，编辑照常。
//!
//! 一次任务：
//! 1. 在草稿目录里占一个位置（结果是一份新的草稿文档，和新建的一样，没存过）；
//! 2. 请引擎把文档现在的样子（连同没保存的修改）写到同一个目录的 `source.pdf`：批量生成用 `batch.prepare`
//!    （再逐张检查一遍，通过了才写），拆分用 `page.extract`（只写要拆的那几页）；
//! 3. 起任务进程，从标准输入交给它一行任务；它按行报进度（[`JobLine`]），这里转成 `job.progress` 事件；
//! 4. 做完了打开结果，发 `job.done`；失败或取消发 `job.failed`。快照随后删掉。
//!
//! 取消时直接结束任务进程（[`Jobs::cancel`]），没写完的结果在临时文件里，一并删掉。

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

fn spawn_job(engine: &Path, spec: &JobSpec) -> std::io::Result<Child> {
    let mut command = Command::new(engine);
    command
        .arg("--job")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = command.spawn()?;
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
    launch(app, &engine, &spec, draft, source, JobKind::BatchSerial)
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
    launch(app, &engine, &spec, draft, source, JobKind::SplitGrid)
}

/// 起任务进程，记下它，开始跟着它的输出。
fn launch(
    app: AppHandle,
    engine: &Path,
    spec: &JobSpec,
    draft: DraftFile,
    source: PathBuf,
    kind: JobKind,
) -> Result<u32, RpcError> {
    let shell = app.state::<Shell>();
    let mut child = match spawn_job(engine, spec) {
        Ok(child) => child,
        Err(error) => {
            let _ = std::fs::remove_file(&source);
            return Err(ErrorCode::Internal.error_with(format!("任务进程没有起来：{error}")));
        }
    };
    let Some(stdout) = child.stdout.take() else {
        let _ = child.kill();
        let _ = std::fs::remove_file(&source);
        return Err(ErrorCode::Internal.error_with("任务进程没有输出"));
    };
    let job_id = shell.jobs.next.fetch_add(1, Ordering::Relaxed) + 1;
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
        draft,
        source,
        kind,
    ));
    Ok(job_id)
}

fn emit(app: &AppHandle, name: &str, params: serde_json::Value) {
    if let Err(error) = app.emit(ENGINE_EVENT, json!({ "method": name, "params": params })) {
        tracing::warn!("事件没有发到界面：{error}");
    }
}

/// 读任务进程的输出直到它结束，转成事件；做完了打开结果。
async fn follow(
    app: AppHandle,
    job_id: u32,
    running: Running,
    stdout: ChildStdout,
    draft: DraftFile,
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
        let success = child
            .lock()
            .ok()
            .and_then(|mut child| child.wait().ok())
            .is_some_and(|status| status.success());
        (last, success)
    })
    .await
    .unwrap_or((None, false));
    let shell = app.state::<Shell>();
    if let Ok(mut jobs) = shell.jobs.running.lock() {
        jobs.remove(&job_id);
    }
    let _ = std::fs::remove_file(&source);
    let _ = std::fs::remove_file(draft.path.with_extension("pdf.partial"));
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
        return;
    }
    match ended {
        (Some(JobLine::Done { .. }), true) => match shell.open(&draft.path).await {
            Ok(document) => {
                draft.keep();
                emit(
                    &app,
                    event::JOB_DONE,
                    json!(JobDone {
                        job_id,
                        kind,
                        document
                    }),
                );
            }
            Err(error) => failed(format!("结果打不开：{}", error.message), false),
        },
        (Some(JobLine::Failed { message }), _) => failed(message, false),
        _ => {
            let what = match kind {
                JobKind::BatchSerial => "批量生成",
                JobKind::SplitGrid => "拆分",
            };
            failed(format!("{what}意外中止"), false);
        }
    }
}
