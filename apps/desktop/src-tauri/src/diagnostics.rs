//! 诊断（方案 13.4）：“关于”对话框、导出诊断包、界面脚本错误进日志。
//!
//! 软件不联网、不收集数据，出了问题靠用户把诊断包发给客服。所以这里每一处都守同一条：日志、转储、诊断包里默认
//! 不许有客户的东西（文档内容、文件名和路径、用户名、电脑名、打印机名……），详见 `magpdf-diag` 的说明。
//!
//! 导出诊断包在主进程里做，不经过引擎：引擎起不来的时候也要能导出。保存位置由主进程弹系统对话框拿，附上当前文档
//! 用文档编号（路径从主进程自己记的文档表里查），界面给不了任何路径。

use std::fs;
use std::path::{Component, Path, PathBuf, Prefix};
use std::sync::atomic::{AtomicU32, Ordering};

use magpdf_diag::bundle::{self, BundleDocument, BundleRequest, Inventory};
use magpdf_diag::scrub;
use magpdf_diag::sysinfo::{self, human_bytes};
use magpdf_ipc::host::EngineInfo;
use magpdf_ipc::messages::{
    AboutInfo, DiagnosticsDocument, DiagnosticsExportResult, DiagnosticsItem, DiagnosticsPreview,
    DocInfo, ErrorCode, RpcError,
};
use tauri::{State, WebviewWindow};

use crate::app::{DataDirs, Shell, UI_LOCALE, engine_bin};
use crate::reveal;
use crate::save_location::document_stem;

/// 软件名。
const PRODUCT_NAME: &str = "MagPDF";
/// 公司、版权：先和 `tauri.conf.json` 里的一样，等用户给了再改。
const COPYRIGHT: &str = "MagPDF";
/// 安装目录里的第三方许可声明（和 `magpdf-desktop.exe` 在同一个目录）。
const NOTICES_FILE: &str = "THIRD-PARTY-NOTICES.txt";
/// 测试用：设了这个环境变量，导出诊断包时不弹“另存为”，直接写到它指的文件。
const EXPORT_OVERRIDE_ENV: &str = "MAGPDF_DIAG_EXPORT";
/// 一次运行最多往日志里写多少条界面脚本错误，免得一个死循环把日志灌满。
const MAX_UI_ERRORS: u32 = 50;

/// 日志和崩溃转储放哪里：数据目录（本机那一半）下的 `logs`。
pub(crate) fn log_dir_in(dirs: &DataDirs) -> PathBuf {
    dirs.local.join("logs")
}

/// 启动时记一行：软件版本、进程号、Windows 版本和内部版本号（方案 13.4）。
pub(crate) fn log_start() {
    let windows = sysinfo::windows_version().unwrap_or_else(|| "未知".to_owned());
    tracing::info!(
        "MagPDF {} 启动，进程号 {}，{windows}",
        env!("CARGO_PKG_VERSION"),
        std::process::id()
    );
}

/// 窗口建好之后记 WebView2 的版本。
pub(crate) fn log_webview_version() {
    match tauri::webview_version() {
        Ok(version) => tracing::info!("WebView2 版本 {version}"),
        Err(error) => tracing::warn!("取不到 WebView2 版本：{error}"),
    }
}

// ---------------------------------------------------------------------------------------------
// 程序旁边的文件

/// 本程序所在的目录。
pub(crate) fn exe_dir() -> Option<PathBuf> {
    std::env::current_exe()
        .ok()?
        .parent()
        .map(Path::to_path_buf)
}

/// 识别模型的目录，找法和引擎里的 `find_models_dir` 一样（主进程不链接识别库，所以这里照写一份）：
/// 环境变量 `MAGPDF_MODELS_DIR`，程序旁边的 `models`，开发时 `target` 的上一级里的 `models`。
fn models_dir() -> Option<PathBuf> {
    if let Some(dir) = std::env::var_os("MAGPDF_MODELS_DIR").filter(|dir| !dir.is_empty()) {
        return Some(PathBuf::from(dir));
    }
    let exe_dir = exe_dir()?;
    let installed = exe_dir.join("models");
    if installed.join("manifest.json").is_file() {
        return Some(installed);
    }
    exe_dir
        .ancestors()
        .filter(|dir| {
            dir.file_name()
                .is_some_and(|name| name.eq_ignore_ascii_case("target"))
        })
        .find_map(|target| {
            let beside = target.parent()?.join("models");
            beside.join("manifest.json").is_file().then_some(beside)
        })
}

/// 模型清单（`models/manifest.json`）里这里要用的部分。
struct ModelsFacts {
    /// 清单里写的 ONNX Runtime 版本。
    runtime_version: Option<String>,
    /// （模型编号，种类，文件在不在）。
    models: Vec<(String, String, bool)>,
    /// `models/onnxruntime/onnxruntime.dll` 的文件版本。
    dll_version: Option<String>,
}

fn models_facts() -> Option<ModelsFacts> {
    let dir = models_dir()?;
    let manifest: serde_json::Value =
        serde_json::from_slice(&fs::read(dir.join("manifest.json")).ok()?).ok()?;
    let text = |value: &serde_json::Value| value.as_str().map(str::to_owned);
    let models = manifest
        .get("models")
        .and_then(serde_json::Value::as_array)
        .map(|models| {
            models
                .iter()
                .filter_map(|model| {
                    let id = text(model.get("id")?)?;
                    let kind = text(model.get("kind")?).unwrap_or_default();
                    let file = text(model.get("file")?)?;
                    // 文件路径是清单里写的相对路径，只在 models 目录里找
                    Some((id, kind, dir.join(file).is_file()))
                })
                .collect()
        })
        .unwrap_or_default();
    Some(ModelsFacts {
        runtime_version: manifest
            .get("runtime")
            .and_then(|runtime| runtime.get("version"))
            .and_then(text),
        models,
        dll_version: sysinfo::file_version(&dir.join("onnxruntime").join("onnxruntime.dll")),
    })
}

/// ONNX Runtime 的版本：优先看实际装着的 DLL 的版本资源，没有就用清单里写的。
fn onnx_runtime_version() -> Option<String> {
    let facts = models_facts()?;
    facts.dll_version.or(facts.runtime_version)
}

fn kind_name(kind: &str) -> &str {
    match kind {
        "det" => "检测",
        "rec" => "识别",
        "cls" => "方向分类",
        other => other,
    }
}

// ---------------------------------------------------------------------------------------------
// 系统信息

/// 要从 Tauri 这一头问来的事实（屏幕、WebView2），在异步线程里问好再交给阻塞线程拼文字。
struct WindowFacts {
    screens: Vec<String>,
    webview: Option<String>,
    engine: Option<EngineInfo>,
}

impl WindowFacts {
    fn collect(window: &WebviewWindow, shell: &Shell) -> Self {
        let screens = window
            .available_monitors()
            .unwrap_or_default()
            .iter()
            .enumerate()
            .map(|(index, monitor)| {
                let size = monitor.size();
                format!(
                    "显示器 {}：{}×{}（物理像素），缩放 {:.0}%",
                    index + 1,
                    size.width,
                    size.height,
                    monitor.scale_factor() * 100.0
                )
            })
            .collect();
        Self {
            screens,
            webview: tauri::webview_version().ok(),
            engine: shell.supervisor.engine_info(),
        }
    }
}

/// 盘符（`C:`），取不到（网络路径等）返回 `None`。
fn drive_of(path: &Path) -> Option<String> {
    match path.components().next()? {
        Component::Prefix(prefix) => match prefix.kind() {
            Prefix::Disk(letter) | Prefix::VerbatimDisk(letter) => {
                Some(format!("{}:", char::from(letter).to_ascii_uppercase()))
            }
            _ => None,
        },
        _ => None,
    }
}

/// 《系统信息.txt》的内容。取不到的项写“未知”，不报错。
fn system_info_text(facts: &WindowFacts, log_dir: Option<&Path>) -> String {
    let unknown = || "未知".to_owned();
    let mut lines: Vec<String> = Vec::new();
    lines.push("MagPDF 系统信息".to_owned());
    lines.push(format!("生成时间：{}", bundle::now_text()));
    lines.push(String::new());

    lines.push(format!("软件版本：{}", env!("CARGO_PKG_VERSION")));
    match &facts.engine {
        Some(engine) => {
            lines.push(format!("引擎版本：{}", engine.engine_version));
            lines.push(format!("PDFium：{}", engine.pdfium_revision));
        }
        None => {
            lines.push("引擎版本：未知（引擎没有启动成功）".to_owned());
            lines.push("PDFium：未知（引擎没有启动成功）".to_owned());
        }
    }
    let dll = engine_bin()
        .ok()
        .and_then(|engine| engine.parent().map(|dir| dir.join("pdfium.dll")));
    let sha = dll
        .as_deref()
        .and_then(|dll| sysinfo::sha256_file(dll).ok())
        .unwrap_or_else(unknown);
    lines.push(format!("pdfium.dll 的 SHA-256：{sha}"));
    match models_facts() {
        Some(models) => {
            let version = models
                .dll_version
                .clone()
                .or(models.runtime_version.clone())
                .unwrap_or_else(unknown);
            lines.push(format!("ONNX Runtime：{version}"));
            lines.push("识别模型：".to_owned());
            for (id, kind, present) in &models.models {
                lines.push(format!(
                    "  {id}（{}）：{}",
                    kind_name(kind),
                    if *present { "有" } else { "缺" }
                ));
            }
        }
        None => {
            lines.push("ONNX Runtime：未知（程序旁边没有识别模型）".to_owned());
            lines.push("识别模型：没有".to_owned());
        }
    }
    lines.push(format!("界面语言：{UI_LOCALE}"));
    lines.push(String::new());

    lines.push(format!(
        "Windows：{}",
        sysinfo::windows_version().unwrap_or_else(unknown)
    ));
    lines.push(format!(
        "处理器：{}",
        sysinfo::cpu_name().unwrap_or_else(unknown)
    ));
    lines.push(format!("逻辑处理器：{} 个", sysinfo::logical_cores()));
    lines.push(match sysinfo::memory() {
        Some(memory) => format!(
            "内存：共 {}，可用 {}",
            human_bytes(memory.total),
            human_bytes(memory.available)
        ),
        None => "内存：未知".to_owned(),
    });
    // 系统盘、程序所在的盘、日志（数据）所在的盘，各报一次剩余空间
    let mut drives: Vec<String> = Vec::new();
    let candidates = [
        std::env::var_os("SystemDrive").map(PathBuf::from),
        exe_dir(),
        log_dir.map(Path::to_path_buf),
    ];
    for path in candidates.iter().flatten() {
        if let Some(drive) = drive_of(path)
            && !drives.contains(&drive)
        {
            drives.push(drive);
        }
    }
    lines.push("磁盘剩余空间：".to_owned());
    if drives.is_empty() {
        lines.push("  未知".to_owned());
    }
    for drive in &drives {
        // 盘符根目录写成 `C:\`，不放进文字里（文字里的“C:\”会被当成路径换掉）
        let root = PathBuf::from(format!("{drive}\\"));
        lines.push(match sysinfo::disk_space(&root) {
            Some(space) => format!(
                "  {drive} 剩余 {}，共 {}",
                human_bytes(space.free),
                human_bytes(space.total)
            ),
            None => format!("  {drive} 未知"),
        });
    }
    if facts.screens.is_empty() {
        lines.push("屏幕：未知".to_owned());
    }
    lines.extend(facts.screens.iter().cloned());
    lines.push(format!(
        "WebView2：{}",
        facts.webview.clone().unwrap_or_else(unknown)
    ));
    let mut text = lines.join("\r\n");
    text.push_str("\r\n");
    text
}

// ---------------------------------------------------------------------------------------------
// “关于”

/// “关于 MagPDF”要显示的内容。
#[tauri::command]
pub(crate) async fn about_info(shell: State<'_, Shell>) -> Result<AboutInfo, RpcError> {
    let pdfium = shell
        .supervisor
        .engine_info()
        .map(|engine| engine.pdfium_revision);
    // 读文件版本、清单要碰磁盘，放到阻塞线程里
    let onnx_runtime = tauri::async_runtime::spawn_blocking(onnx_runtime_version)
        .await
        .unwrap_or(None);
    Ok(AboutInfo {
        name: PRODUCT_NAME.to_owned(),
        version: env!("CARGO_PKG_VERSION").to_owned(),
        pdfium,
        onnx_runtime,
        copyright: COPYRIGHT.to_owned(),
    })
}

/// 程序旁边的 `THIRD-PARTY-NOTICES.txt`（约 1 MB）的内容。没有这个文件（开发版）返回 `null`。
#[tauri::command]
pub(crate) async fn third_party_licenses() -> Result<Option<String>, RpcError> {
    tauri::async_runtime::spawn_blocking(|| {
        let Some(path) = exe_dir().map(|dir| dir.join(NOTICES_FILE)) else {
            return Ok(None);
        };
        match fs::read(&path) {
            Ok(bytes) => Ok(Some(String::from_utf8_lossy(&bytes).into_owned())),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => {
                Err(ErrorCode::Internal.error_with(format!("读不了第三方许可声明：{error}")))
            }
        }
    })
    .await
    .map_err(|_| ErrorCode::Internal.error_with("读第三方许可声明时出错"))?
}

// ---------------------------------------------------------------------------------------------
// 导出诊断包

/// 用户想附上的文档：按文档编号在主进程自己记的文档表里找，磁盘上的那一份。
/// 找不到、没存过盘、文件没了，`Err` 里是给用户看的原因。
fn attachment(shell: &Shell, doc_id: u32) -> Result<BundleDocument, String> {
    let doc = shell
        .docs()
        .into_iter()
        .find(|doc| doc.doc_id == doc_id)
        .ok_or_else(|| "找不到这份文档，附不了。".to_owned())?;
    let path = PathBuf::from(&doc.path);
    if doc.draft == Some(true) || shell.templates.is_draft_path(&path) {
        return Err("这份文档还没有保存过，磁盘上没有它，附不了。先保存一次再来。".to_owned());
    }
    if !path.is_file() {
        return Err("磁盘上找不到这份文档了（可能被移动或删除），附不了。".to_owned());
    }
    // 我的模板的文件都叫 template.pdf：用模板的名字
    let file_name = if doc
        .template
        .as_ref()
        .is_some_and(|template| !template.shared)
    {
        format!("{}.pdf", document_stem(&doc.title))
    } else {
        path.file_name()
            .and_then(|name| name.to_str())
            .map_or_else(|| "文档.pdf".to_owned(), str::to_owned)
    };
    Ok(BundleDocument {
        source: path,
        file_name,
    })
}

/// 导出之前给用户看的清单：会放什么、多大；当前文档能不能附。
#[tauri::command]
pub(crate) async fn diagnostics_preview(
    window: WebviewWindow,
    shell: State<'_, Shell>,
    doc_id: Option<u32>,
) -> Result<DiagnosticsPreview, RpcError> {
    let facts = WindowFacts::collect(&window, &shell);
    let log_dir = shell.log_dir.clone();
    let document = doc_id.map(|doc_id| match attachment(&shell, doc_id) {
        Ok(document) => DiagnosticsDocument {
            attachable: true,
            reason: None,
            bytes: fs::metadata(&document.source).map_or(0, |metadata| metadata.len()),
        },
        Err(reason) => DiagnosticsDocument {
            attachable: false,
            reason: Some(reason),
            bytes: 0,
        },
    });
    let items = tauri::async_runtime::spawn_blocking(move || {
        let inventory = log_dir
            .as_deref()
            .map(bundle::inventory)
            .unwrap_or_default();
        preview_items(&facts, log_dir.as_deref(), &inventory)
    })
    .await
    .map_err(|_| ErrorCode::Internal.error_with("整理诊断包的清单时出错"))?;
    Ok(DiagnosticsPreview { items, document })
}

fn preview_items(
    facts: &WindowFacts,
    log_dir: Option<&Path>,
    inventory: &Inventory,
) -> Vec<DiagnosticsItem> {
    let info = system_info_text(facts, log_dir);
    let readme = bundle::readme_text(inventory, false, &bundle::now_text());
    let count = |count: usize, empty: &str| {
        if count == 0 {
            empty.to_owned()
        } else {
            format!("{count} 个文件")
        }
    };
    vec![
        DiagnosticsItem {
            name: "说明".to_owned(),
            detail: "每个文件是什么".to_owned(),
            bytes: readme.len() as u64,
        },
        DiagnosticsItem {
            name: "系统信息".to_owned(),
            detail: "软件和 Windows 的版本、电脑配置、剩余空间".to_owned(),
            bytes: info.len() as u64,
        },
        DiagnosticsItem {
            name: "运行日志".to_owned(),
            detail: count(inventory.logs.len(), "没有"),
            bytes: inventory.log_bytes(),
        },
        DiagnosticsItem {
            name: "崩溃转储".to_owned(),
            detail: count(inventory.dumps.len(), "没有（程序没有崩溃过）"),
            bytes: inventory.dump_bytes(),
        },
    ]
}

/// 保存位置：测试时由环境变量指定，平时弹系统的“另存为”对话框。用户取消返回 `None`。
async fn choose_target(window: &WebviewWindow) -> Option<PathBuf> {
    if let Some(path) = std::env::var_os(EXPORT_OVERRIDE_ENV).filter(|path| !path.is_empty()) {
        return Some(PathBuf::from(path));
    }
    let file = rfd::AsyncFileDialog::new()
        .set_title("导出诊断包")
        .set_file_name(bundle::default_file_name())
        .add_filter("压缩包", &["zip"])
        .set_parent(window)
        .save_file()
        .await?;
    let mut path = file.path().to_path_buf();
    if path.extension().is_none() {
        path.set_extension("zip");
    }
    Some(path)
}

/// `target` 是不是正开着的某一份文档（Windows 的路径不分大小写）。
fn is_open_document(docs: &[DocInfo], target: &Path) -> bool {
    let wanted = target.to_string_lossy().to_lowercase();
    docs.iter().any(|doc| doc.path.to_lowercase() == wanted)
}

/// 导出诊断包。`attach_doc_id` 有值就把那份文档（磁盘上最后保存的那一份）也放进去。
/// 保存位置由主进程弹对话框拿；用户取消了返回 `saved: false`。
#[tauri::command]
pub(crate) async fn diagnostics_export(
    window: WebviewWindow,
    shell: State<'_, Shell>,
    attach_doc_id: Option<u32>,
) -> Result<DiagnosticsExportResult, RpcError> {
    let document = match attach_doc_id {
        Some(doc_id) => Some(
            attachment(&shell, doc_id)
                .map_err(|reason| ErrorCode::InvalidArgument.error_with(reason))?,
        ),
        None => None,
    };
    let Some(target) = choose_target(&window).await else {
        return Ok(DiagnosticsExportResult {
            saved: false,
            bytes: 0,
        });
    };
    // 和另存为、提取页面一样：不写进模板库和草稿目录，也不盖掉正开着的文档
    if shell.templates.protects(&target) {
        return Err(ErrorCode::InvalidArgument.error_with("请在模板库和草稿目录之外保存"));
    }
    if is_open_document(&shell.docs(), &target) {
        return Err(ErrorCode::InvalidArgument.error_with("这份文件正开着，请换一个文件名"));
    }
    let facts = WindowFacts::collect(&window, &shell);
    let log_dir = shell.log_dir.clone();
    let written = tauri::async_runtime::spawn_blocking({
        let target = target.clone();
        move || {
            let info = system_info_text(&facts, log_dir.as_deref());
            let log_dir = log_dir.unwrap_or_else(|| std::env::temp_dir().join("MagPDF-no-logs"));
            let request = BundleRequest {
                system_info: &info,
                log_dir: &log_dir,
                document: document.as_ref(),
            };
            bundle::write_bundle(&target, &request, scrub::global())
        }
    })
    .await
    .map_err(|_| ErrorCode::Internal.error_with("导出诊断包时出错"))?
    .map_err(|error| ErrorCode::WriteFailed.error_with(format!("诊断包没有写成：{error}")))?;
    // 路径只记在主进程里，给“打开所在文件夹”用；日志里不记
    if let Ok(mut last) = shell.last_diagnostics.lock() {
        *last = Some(target);
    }
    tracing::info!(
        "诊断包已导出：{} 个日志，{} 个转储，{}，共 {} 字节",
        written.logs,
        written.dumps,
        if written.document {
            "附了当前文档"
        } else {
            "没有附文档"
        },
        written.bytes
    );
    Ok(DiagnosticsExportResult {
        saved: true,
        bytes: written.bytes,
    })
}

/// 在资源管理器里选中最近导出的诊断包。路径在主进程手里，界面不传。
#[tauri::command]
pub(crate) fn reveal_diagnostics(shell: State<'_, Shell>) -> Result<(), RpcError> {
    let path = shell
        .last_diagnostics
        .lock()
        .ok()
        .and_then(|last| last.clone())
        .ok_or_else(|| ErrorCode::InvalidArgument.error_with("还没有导出过诊断包"))?;
    reveal::in_explorer(&path)
        .map_err(|error| ErrorCode::Internal.error_with(format!("打不开资源管理器：{error}")))
}

// ---------------------------------------------------------------------------------------------
// 界面脚本错误

static UI_ERRORS: AtomicU32 = AtomicU32::new(0);

/// 界面里的脚本出了错（`window.onerror`、`unhandledrejection`）：日志里只留一行，错误类型名和调用栈里的
/// 文件名、行号，**不留错误消息**（消息里常带文档内容、文件名）。参数不合规的部分丢掉。
#[tauri::command]
pub(crate) fn log_ui_error(kind: String, name: String, frames: Vec<String>) {
    let seen = UI_ERRORS.fetch_add(1, Ordering::Relaxed);
    if seen == MAX_UI_ERRORS {
        tracing::error!("界面脚本的错误太多，后面的不再记");
    }
    if seen >= MAX_UI_ERRORS {
        return;
    }
    tracing::error!("{}", ui_error_line(&kind, &name, &frames));
}

/// 界面脚本错误的日志行。纯函数，规则见 [`log_ui_error`]。
fn ui_error_line(kind: &str, name: &str, frames: &[String]) -> String {
    let kind = match kind {
        "error" => "脚本错误",
        "unhandledrejection" => "没人接的 Promise 拒绝",
        _ => "脚本错误",
    };
    let name = if is_error_name(name) {
        name
    } else {
        "（名称不合规）"
    };
    let frames: Vec<&str> = frames
        .iter()
        .map(String::as_str)
        .filter(|frame| is_frame(frame))
        .take(12)
        .collect();
    if frames.is_empty() {
        format!("界面{kind}：{name}，位置不明")
    } else {
        format!("界面{kind}：{name}，位置 {}", frames.join(" <- "))
    }
}

/// 错误类型名：标识符的样子（`TypeError`、`NetworkError`、`my.Error`），不超过 60 个字符。
fn is_error_name(name: &str) -> bool {
    let mut chars = name.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    name.len() <= 60
        && (first.is_ascii_alphabetic() || first == '_' || first == '$')
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '$' | '.'))
}

/// 调用栈里的一层：`文件名:行` 或 `文件名:行:列`，文件名只有字母数字和 `._-`，不带目录。
fn is_frame(frame: &str) -> bool {
    let mut parts = frame.split(':');
    let (Some(file), Some(line)) = (parts.next(), parts.next()) else {
        return false;
    };
    let column = parts.next();
    if parts.next().is_some() {
        return false;
    }
    let number = |text: &str| {
        !text.is_empty() && text.len() <= 7 && text.bytes().all(|b| b.is_ascii_digit())
    };
    !file.is_empty()
        && file.len() <= 80
        && file
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
        && number(line)
        && column.is_none_or(number)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frames(items: &[&str]) -> Vec<String> {
        items.iter().map(|item| (*item).to_owned()).collect()
    }

    #[test]
    fn a_ui_error_line_has_the_name_and_the_places_but_no_message() {
        let line = ui_error_line(
            "error",
            "TypeError",
            &frames(&["index-1a2b3c.js:12:345", "vendor.js:7:8"]),
        );
        assert_eq!(
            line,
            "界面脚本错误：TypeError，位置 index-1a2b3c.js:12:345 <- vendor.js:7:8"
        );
    }

    #[test]
    fn rejections_are_named_and_unknown_kinds_fall_back() {
        assert!(
            ui_error_line("unhandledrejection", "Error", &frames(&["a.js:1:1"]))
                .starts_with("界面没人接的 Promise 拒绝：")
        );
        assert!(ui_error_line("别的", "Error", &[]).starts_with("界面脚本错误："));
    }

    #[test]
    fn anything_that_could_carry_content_is_dropped() {
        // 名称里有空格、中文、路径：不是类型名
        for name in [
            "合同 甲 出错",
            "Error: 读 D:\\客户\\a.pdf 失败",
            "",
            "1Error",
            "Type Error",
        ] {
            let line = ui_error_line("error", name, &frames(&["a.js:1:1"]));
            assert!(line.contains("（名称不合规）"), "{name} -> {line}");
            assert!(!line.contains("客户") && !line.contains("合同"), "{line}");
        }
        // 位置里有目录、查询串、中文、多余的冒号：丢掉
        let line = ui_error_line(
            "error",
            "Error",
            &frames(&[
                "http://tauri.localhost/assets/a.js:1:2",
                "C:\\Users\\某人\\a.js:1:2",
                "合同.js:1:2",
                "a.js?t=1:2:3",
                "a.js:1:2:3",
                "a.js",
                "a.js:x:2",
                "ok.js:10:20",
            ]),
        );
        assert_eq!(line, "界面脚本错误：Error，位置 ok.js:10:20");
        assert_eq!(
            ui_error_line("error", "Error", &frames(&["合同.js:1:2"])),
            "界面脚本错误：Error，位置不明"
        );
    }

    #[test]
    fn at_most_twelve_frames_are_kept() {
        let many: Vec<String> = (0..30)
            .map(|index| format!("f{index}.js:{index}:1"))
            .collect();
        let line = ui_error_line("error", "Error", &many);
        assert_eq!(line.matches(" <- ").count(), 11);
    }

    #[test]
    fn drives_are_read_from_paths() {
        assert_eq!(drive_of(Path::new(r"c:\Users\x")).as_deref(), Some("C:"));
        assert_eq!(drive_of(Path::new(r"\\?\D:\a\b")).as_deref(), Some("D:"));
        assert_eq!(drive_of(Path::new(r"\\server\share\a")), None);
        assert_eq!(drive_of(Path::new("相对路径")), None);
    }

    #[test]
    fn an_open_document_is_recognized_whatever_the_case() {
        let docs = [DocInfo {
            doc_id: 1,
            path: r"D:\单证\Bill.PDF".to_owned(),
            title: "Bill.PDF".to_owned(),
            version: 0,
            page_count: 1,
            page_width: 595.0,
            page_height: 842.0,
            unsaved: false,
            draft: None,
            signed: None,
            encrypted: None,
            permissions: None,
            template: None,
            tagged: None,
            form_fields: None,
            pdfa: None,
        }];
        assert!(is_open_document(&docs, Path::new(r"d:\单证\bill.pdf")));
        assert!(!is_open_document(&docs, Path::new(r"d:\单证\bill.zip")));
        assert!(!is_open_document(&[], Path::new(r"d:\单证\bill.pdf")));
    }

    #[test]
    fn the_system_info_has_every_section_and_no_user_names() {
        let facts = WindowFacts {
            screens: vec!["显示器 1：2560×1440（物理像素），缩放 150%".to_owned()],
            webview: Some("131.0.0.0".to_owned()),
            engine: Some(EngineInfo {
                engine_version: "0.1.0".to_owned(),
                pdfium_revision: "chromium/7000".to_owned(),
            }),
        };
        let text = system_info_text(&facts, Some(&std::env::temp_dir()));
        for needle in [
            "软件版本：",
            "引擎版本：0.1.0",
            "PDFium：chromium/7000",
            "pdfium.dll 的 SHA-256：",
            "ONNX Runtime：",
            "识别模型：",
            "界面语言：zh-CN",
            "Windows：",
            "处理器：",
            "逻辑处理器：",
            "内存：",
            "磁盘剩余空间：",
            "显示器 1：2560×1440",
            "WebView2：131.0.0.0",
        ] {
            assert!(text.contains(needle), "缺 {needle}：\n{text}");
        }
        for variable in ["USERNAME", "COMPUTERNAME"] {
            if let Ok(value) = std::env::var(variable)
                && value.len() >= 4
            {
                assert!(
                    !text
                        .to_ascii_lowercase()
                        .contains(&value.to_ascii_lowercase()),
                    "系统信息里有 {variable}：\n{text}"
                );
            }
        }
    }
}
