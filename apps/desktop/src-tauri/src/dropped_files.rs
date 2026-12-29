//! 把拖进窗口的 PDF 交给引擎打开（《用户手册》第 4 节“把 PDF 拖进窗口”），或者导进“我的模板”（拖到模板库对话框
//! 上，《用户手册》10.6）。
//!
//! 窗口的 `dragDropEnabled` 是关着的（`tauri.conf.json`）：开着它时 Tauri 会换掉 WebView2 自己的拖放目标，
//! 页面里 HTML5 的拖放（组件拖到画布、图层和页面换序、面板标签）在 Windows 上就收不到了。关掉之后文件能拖到
//! 页面上，可页面里的 `File` 没有路径，而引擎要按路径打开、保存要写回原文件，所以不能把字节读出来再传过来。
//! WebView2 有现成的办法：页面调 `window.chrome.webview.postMessageWithAdditionalObjects(消息, [File…])`，
//! 主进程在 `WebMessageReceived` 里从 `AdditionalObjects` 取出每个 `File` 的真实路径。
//!
//! 只认两种消息：字符串，内容是 JSON 对象 `{"magpdfDroppedFiles": <token>}`（打开）或者
//! `{"magpdfDroppedTemplates": <token>}`（导入模板）。必须发字符串，不能直接发对象：
//! wry 建 WebView 时先挂了自己的 `WebMessageReceived` 处理器，它用 `TryGetWebMessageAsString` 取内容，碰到对象、
//! 数组就返回失败；实测 WebView2 这时不再把这条消息交给后挂的处理器，这里就收不到（页面发对象，这里的处理器
//! 一次也没被调到）。字符串消息 wry 照常收下、转给 Tauri 的 IPC，Tauri 认不出是命令，只往页面的控制台写一行
//! 错误，别的什么也不做。`token` 是页面给这一次拖放编的号，打开的结果用事件 [`DROPPED_EVENT`]
//! （`{ token, documents, failures }`）、导入的结果用事件 [`TEMPLATES_EVENT`]（`{ token, imported, failures }`）
//! 按同一个 token 交回去，页面同时拖了几批也对得上。
//!
//! 回调在窗口线程上，只做取路径、排队两件事，不等引擎。打开、导入在 Tauri 的异步运行时上做：一批一批按到的先后，
//! 一批里的文件按页面里的先后一个一个做（命令行给了几份文档也是这样）。只收扩展名是 `.pdf`（不分大小写）的普通
//! 文件，文件夹和别的文件不收，连同引擎打不开的一起写进 `failures`。打开时有打开密码的两边都不进：主进程记下来问
//! 界面（[`crate::password`]），后面的文件不等它；导入时有打开密码的进 `failures`。
//!
//! 日志里不记文件名和路径（《工程规范》第 4 节）。

use std::future::Future;
use std::path::{Path, PathBuf};

use magpdf_ipc::messages::{DocInfo, RpcError};
use serde::Serialize;
use serde_json::Value;
use tauri::webview::PlatformWebview;
use tauri::{AppHandle, Emitter, Manager, Url, WebviewWindow};
use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender, unbounded_channel};
use webview2_com::Microsoft::Web::WebView2::Win32::{
    ICoreWebView2Controller, ICoreWebView2Controller4, ICoreWebView2File,
    ICoreWebView2ObjectCollectionView, ICoreWebView2WebMessageReceivedEventArgs,
    ICoreWebView2WebMessageReceivedEventArgs2,
};
use webview2_com::{WebMessageReceivedEventHandler, take_pwstr};
use windows::core::{BOOL, Interface, PWSTR};

use crate::app::{Opened, Shell};
use crate::template_commands::{self, TemplateImport};
use crate::template_library::TemplateEntry;

/// 主进程发给界面的事件：一批拖进来的文件打开的结果。
pub(crate) const DROPPED_EVENT: &str = "files-dropped";
/// 主进程发给界面的事件：一批拖进来的文件导入模板的结果。
pub(crate) const TEMPLATES_EVENT: &str = "templates-dropped";

/// 页面消息里唯一认的两个字段。
const MESSAGE_KEY: &str = "magpdfDroppedFiles";
const TEMPLATES_KEY: &str = "magpdfDroppedTemplates";
/// 我们的消息只有几十个字节，比这长的一定是别的消息，连解析都不用。
const MAX_MESSAGE_BYTES: usize = 128;
/// token 是 JavaScript 的数，超过安全整数就回不去了。
const MAX_TOKEN: u64 = (1 << 53) - 1;

/// 拿不到路径的文件（页面自己造的 `File`，或者路径是空的）。
const NO_PATH: &str = "没有取到文件的路径";
const IS_FOLDER: &str = "这是文件夹";
const NOT_PDF: &str = "不是 PDF 文件";
const NOT_FOUND: &str = "找不到这个文件";
const NOT_REGULAR: &str = "不是普通文件";

/// 拖进来的文件要做什么。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DropKind {
    /// 打开。
    Documents,
    /// 导进“我的模板”。
    Templates,
}

/// 页面发来的一批文件。
#[derive(Debug)]
struct Batch {
    token: u64,
    /// 按页面里的先后；`None` 是没取到路径的那一项。
    files: Vec<Option<PathBuf>>,
}

/// 事件 [`DROPPED_EVENT`] 的载荷。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct FilesDropped {
    token: u64,
    /// 打开了的文档，按页面里的先后（已经开着的也在里面，界面会切过去）。要密码的不在里面。
    documents: Vec<DocInfo>,
    /// 没打开的文件和原因。
    failures: Vec<Failure>,
}

/// 事件 [`TEMPLATES_EVENT`] 的载荷：`{token, imported, failures}`。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TemplatesDropped {
    token: u64,
    #[serde(flatten)]
    result: TemplateImport,
}

/// 一批处理完发给界面的东西。
#[derive(Debug)]
enum Answer {
    Documents(FilesDropped),
    Templates(TemplatesDropped),
}

/// 一个没打开、没导入的文件。`name` 只给界面显示，不写日志。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct Failure {
    name: String,
    message: String,
}

impl Failure {
    fn new(name: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            message: message.into(),
        }
    }
}

/// 页面发来的字符串消息是不是“拖进来的文件”：内容是 `{"magpdfDroppedFiles": token}` 或者
/// `{"magpdfDroppedTemplates": token}` 就返回要做什么和 token，别的消息（不是 JSON 对象、别的对象、缺字段、多字段、
/// token 不是正整数）一律返回 `None`。
fn parse_message(text: &str) -> Option<(DropKind, u64)> {
    if text.len() > MAX_MESSAGE_BYTES {
        return None;
    }
    let Value::Object(object) = serde_json::from_str::<Value>(text).ok()? else {
        return None;
    };
    if object.len() != 1 {
        return None;
    }
    let (kind, value) = match (object.get(MESSAGE_KEY), object.get(TEMPLATES_KEY)) {
        (Some(value), None) => (DropKind::Documents, value),
        (None, Some(value)) => (DropKind::Templates, value),
        _ => return None,
    };
    let token = value.as_u64()?;
    (1..=MAX_TOKEN).contains(&token).then_some((kind, token))
}

/// 这个地址是不是应用自己的页面：发消息的页面、窗口要跳去的页面都这样判断（`origins` 的写法同 `Shell::origins`：`scheme://host[:port]`）。
pub(crate) fn source_allowed(source: &str, origins: &[String]) -> bool {
    Url::parse(source).is_ok_and(|url| origins.contains(&url.origin().ascii_serialization()))
}

/// 路径指着什么。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PathKind {
    File,
    Directory,
    /// 存在，但既不是文件也不是文件夹（设备、管道之类）。
    Other,
    /// 不存在，或者读不了它的信息。
    Missing,
}

fn probe(path: &Path) -> PathKind {
    match std::fs::metadata(path) {
        Ok(meta) if meta.is_dir() => PathKind::Directory,
        Ok(meta) if meta.is_file() => PathKind::File,
        Ok(_) => PathKind::Other,
        Err(_) => PathKind::Missing,
    }
}

/// 扩展名是 `.pdf`（不分大小写）。
fn is_pdf_name(path: &Path) -> bool {
    path.extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("pdf"))
}

/// 这个路径为什么不能打开；能打开返回 `None`。说法是写给用户看的一句话。
fn refusal(path: &Path, kind: PathKind) -> Option<&'static str> {
    match kind {
        PathKind::Directory => Some(IS_FOLDER),
        PathKind::Missing => Some(NOT_FOUND),
        _ if !is_pdf_name(path) => Some(NOT_PDF),
        PathKind::Other => Some(NOT_REGULAR),
        PathKind::File => None,
    }
}

/// 给界面看的文件名：路径的最后一段；没有最后一段（盘符之类）就用整个路径。
fn display_name(path: &Path) -> String {
    path.file_name()
        .unwrap_or(path.as_os_str())
        .to_string_lossy()
        .into_owned()
}

/// 把一批文件一个一个交给 `take`。看着不是 PDF、不存在的不交；没交的、`take` 报错的记进第二项，不影响后面的。
/// `take` 返回 `None` 的两边都不记（有打开密码，问界面去了）。
async fn each_file<T, Take, Taking>(
    files: Vec<Option<PathBuf>>,
    take: Take,
) -> (Vec<T>, Vec<Failure>)
where
    Take: Fn(PathBuf) -> Taking,
    Taking: Future<Output = Result<Option<T>, RpcError>>,
{
    let mut taken = Vec::new();
    let mut failures = Vec::new();
    for file in files {
        let Some(path) = file else {
            failures.push(Failure::new("", NO_PATH));
            continue;
        };
        let name = display_name(&path);
        // 文件系统可能很慢（网络盘）：不占异步运行时的线程
        let kind = {
            let path = path.clone();
            tokio::task::spawn_blocking(move || probe(&path))
                .await
                .unwrap_or(PathKind::Missing)
        };
        if let Some(message) = refusal(&path, kind) {
            failures.push(Failure::new(name, message));
            continue;
        }
        match take(path).await {
            Ok(Some(item)) => taken.push(item),
            Ok(None) => {}
            Err(error) => {
                tracing::warn!(code = error.code, "拖进来或选中的一个文件没能处理");
                failures.push(Failure::new(name, error.message));
            }
        }
    }
    (taken, failures)
}

/// 把一批文件一个一个交给 `open` 打开。打不开的记进 `failures`，不影响后面的。有打开密码的 `open` 返回 `None`：
/// 既不算打开了，也不算没打开。
async fn open_batch<Open, Opening>(batch: Batch, open: Open) -> FilesDropped
where
    Open: Fn(PathBuf) -> Opening,
    Opening: Future<Output = Result<Option<DocInfo>, RpcError>>,
{
    let (documents, failures) = each_file(batch.files, open).await;
    FilesDropped {
        token: batch.token,
        documents,
        failures,
    }
}

/// 把一批文件一个一个导进“我的模板”（打开对话框选的、拖进来的共用）。
pub(crate) async fn import_batch<Import, Importing>(
    files: Vec<Option<PathBuf>>,
    import: Import,
) -> TemplateImport
where
    Import: Fn(PathBuf) -> Importing,
    Importing: Future<Output = Result<TemplateEntry, RpcError>>,
{
    let (imported, failures) = each_file(files, |path| {
        let importing = import(path);
        async move { importing.await.map(Some) }
    })
    .await;
    TemplateImport { imported, failures }
}

/// 一批一批按到的先后处理，做完一批交一次结果。同时拖进来几批时各做各的，先到的先做完。
async fn serve<Open, Opening, Import, Importing>(
    mut batches: UnboundedReceiver<(DropKind, Batch)>,
    open: Open,
    import: Import,
    mut emit: impl FnMut(Answer),
) where
    Open: Fn(PathBuf) -> Opening,
    Opening: Future<Output = Result<Option<DocInfo>, RpcError>>,
    Import: Fn(PathBuf) -> Importing,
    Importing: Future<Output = Result<TemplateEntry, RpcError>>,
{
    while let Some((kind, batch)) = batches.recv().await {
        emit(match kind {
            DropKind::Documents => Answer::Documents(open_batch(batch, &open).await),
            DropKind::Templates => Answer::Templates(TemplatesDropped {
                token: batch.token,
                result: import_batch(batch.files, &import).await,
            }),
        });
    }
}

/// 窗口建好之后调：挂上接文件的处理器，并起打开文件的任务。`origins` 是允许发这种消息的页面来源。
pub(crate) fn attach(window: &WebviewWindow, origins: Vec<String>) {
    let (sender, queue) = unbounded_channel();
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn(run(app, queue));
    if let Err(error) = window.with_webview(move |webview| register(&webview, origins, sender)) {
        tracing::warn!("拖进窗口的文件接不上：{error}");
    }
}

async fn run(app: AppHandle, queue: UnboundedReceiver<(DropKind, Batch)>) {
    let opener = app.clone();
    let importer = app.clone();
    serve(
        queue,
        move |path| {
            let app = opener.clone();
            async move {
                let opened = app.state::<Shell>().open(&path).await;
                opened.map(Opened::document)
            }
        },
        move |path| {
            let app = importer.clone();
            async move {
                let shell = app.state::<Shell>();
                template_commands::import_file(&shell, path).await
            }
        },
        |answer| {
            let sent = match answer {
                Answer::Documents(dropped) => {
                    tracing::debug!(
                        token = dropped.token,
                        opened = dropped.documents.len(),
                        failed = dropped.failures.len(),
                        "一批拖进窗口的文件处理完了"
                    );
                    app.emit(DROPPED_EVENT, dropped)
                }
                Answer::Templates(dropped) => {
                    tracing::debug!(
                        token = dropped.token,
                        imported = dropped.result.imported.len(),
                        failed = dropped.result.failures.len(),
                        "一批拖进来的模板导完了"
                    );
                    app.emit(TEMPLATES_EVENT, dropped)
                }
            };
            if let Err(error) = sent {
                tracing::warn!("拖进来的文件的结果没有发到界面：{error}");
            }
        },
    )
    .await;
}

/// 在窗口线程上：记下外部拖放开没开，再挂 `WebMessageReceived` 的处理器。
fn register(
    webview: &PlatformWebview,
    origins: Vec<String>,
    batches: UnboundedSender<(DropKind, Batch)>,
) {
    let controller = webview.controller();
    log_external_drop(&controller);
    // SAFETY: 在窗口线程上调 WebView2 的 COM 接口；接口指针来自 Tauri，有效。
    let core = match unsafe { controller.CoreWebView2() } {
        Ok(core) => core,
        Err(error) => {
            tracing::warn!("拖进窗口的文件接不上，取不到 CoreWebView2：{error}");
            return;
        }
    };
    let handler = WebMessageReceivedEventHandler::create(Box::new(move |_, args| {
        if let Some(args) = args {
            on_message(&args, &origins, &batches);
        }
        // 返回值 WebView2 不看。这个处理器排在 wry 的后面，只收得到 wry 的处理器没拒绝的消息，也就是字符串
        Ok(())
    }));
    let mut token = 0_i64;
    // SAFETY: 同上；`handler` 在调用期间有效，`token` 是有效的输出指针。处理器跟着 WebView 活到窗口关掉，不取消注册。
    if let Err(error) = unsafe { core.add_WebMessageReceived(&handler, &mut token) } {
        tracing::warn!("拖进窗口的文件接不上，WebView2 不收消息处理器：{error}");
    }
}

/// 把 WebView2 的“允许外部拖放”开关记进调试日志。`dragDropEnabled: false` 才会让它保持开着：Tauri 开着拖放时
/// wry 会把它关掉，页面就收不到系统发来的拖放了。界面端到端测试读这一行来核对配置生效了。
fn log_external_drop(controller: &ICoreWebView2Controller) {
    let Ok(controller) = controller.cast::<ICoreWebView2Controller4>() else {
        tracing::warn!("这台电脑上的 WebView2 太旧，读不到外部拖放的开关");
        return;
    };
    let mut allow = BOOL::default();
    // SAFETY: 在窗口线程上调 WebView2 的 COM 接口；`allow` 是有效的输出指针。
    match unsafe { controller.AllowExternalDrop(&mut allow) } {
        Ok(()) => tracing::debug!(allow_external_drop = allow.as_bool(), "WebView2 的外部拖放"),
        Err(error) => tracing::warn!("读不到 WebView2 外部拖放的开关：{error}"),
    }
}

/// 一条网页消息：是“拖进来的文件”并且来自应用自己的页面，就把附带的文件路径排进队列；别的消息不理。
fn on_message(
    args: &ICoreWebView2WebMessageReceivedEventArgs,
    origins: &[String],
    batches: &UnboundedSender<(DropKind, Batch)>,
) {
    let text = match message_text(args) {
        Ok(text) => text,
        Err(error) => {
            tracing::debug!("读不到网页消息的内容：{error}");
            return;
        }
    };
    let Some((kind, token)) = parse_message(&text) else {
        tracing::debug!(bytes = text.len(), "网页消息不是拖进窗口的文件，没有理会");
        return;
    };
    if !message_source(args).is_ok_and(|source| source_allowed(&source, origins)) {
        tracing::warn!("来源不认识的页面发来了拖进窗口的文件，没有理会");
        return;
    }
    let files = dropped_paths(args).unwrap_or_else(|error| {
        tracing::warn!("取不到拖进来的文件的路径：{error}");
        vec![None]
    });
    tracing::debug!(token, files = files.len(), "拖进窗口的文件排队等着打开");
    if batches.send((kind, Batch { token, files })).is_err() {
        tracing::warn!("拖进来的文件没有排上队：打开文件的任务已经停了");
    }
}

/// 消息的内容；消息不是字符串时返回错误。
fn message_text(args: &ICoreWebView2WebMessageReceivedEventArgs) -> windows::core::Result<String> {
    let mut text = PWSTR::null();
    // SAFETY: 在窗口线程上调 WebView2 的 COM 接口；`text` 是有效的输出指针，取到的字符串由 `take_pwstr` 释放。
    unsafe { args.TryGetWebMessageAsString(&mut text) }?;
    Ok(take_pwstr(text))
}

fn message_source(
    args: &ICoreWebView2WebMessageReceivedEventArgs,
) -> windows::core::Result<String> {
    let mut text = PWSTR::null();
    // SAFETY: 同 `message_text`。
    unsafe { args.Source(&mut text) }?;
    Ok(take_pwstr(text))
}

/// 这条消息附带的每个 `File` 的真实路径；不是文件、路径是空的记成 `None`。运行时太旧、没有这个接口时返回错误。
fn dropped_paths(
    args: &ICoreWebView2WebMessageReceivedEventArgs,
) -> windows::core::Result<Vec<Option<PathBuf>>> {
    let args: ICoreWebView2WebMessageReceivedEventArgs2 = args.cast()?;
    // SAFETY: 在窗口线程上调 WebView2 的 COM 接口，接口指针有效。
    let objects = match unsafe { args.AdditionalObjects() } {
        Ok(objects) => objects,
        // 消息没附带任何对象时，WebView2 返回成功和一个空指针，windows 库把它报成“错误码是成功”的错误
        Err(error) if error.code().is_ok() => return Ok(Vec::new()),
        Err(error) => return Err(error),
    };
    let mut count = 0_u32;
    // SAFETY: 同上；`count` 是有效的输出指针。
    unsafe { objects.Count(&mut count) }?;
    Ok((0..count).map(|index| file_path(&objects, index)).collect())
}

fn file_path(objects: &ICoreWebView2ObjectCollectionView, index: u32) -> Option<PathBuf> {
    // SAFETY: 在窗口线程上调 WebView2 的 COM 接口，`index` 小于 `Count` 报的个数。
    let item = unsafe { objects.GetValueAtIndex(index) }.ok()?;
    let file: ICoreWebView2File = item.cast().ok()?;
    let mut text = PWSTR::null();
    // SAFETY: 同上；`text` 是有效的输出指针，取到的字符串由 `take_pwstr` 释放。
    unsafe { file.Path(&mut text) }.ok()?;
    let path = take_pwstr(text);
    (!path.is_empty()).then(|| PathBuf::from(path))
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    use magpdf_ipc::messages::ErrorCode;

    use super::*;

    fn token_of(text: &str) -> Option<u64> {
        parse_message(text).map(|(_, token)| token)
    }

    #[test]
    fn the_dropped_files_message_carries_a_positive_token() {
        assert_eq!(token_of(r#"{"magpdfDroppedFiles":1}"#), Some(1));
        assert_eq!(token_of(r#"{ "magpdfDroppedFiles" : 42 }"#), Some(42));
        assert_eq!(
            token_of(r#"{"magpdfDroppedFiles":9007199254740991}"#),
            Some(MAX_TOKEN)
        );
    }

    #[test]
    fn other_messages_are_not_ours() {
        for json in [
            // 别的字符串消息，和套了一层引号的（内容本身得是对象的 JSON 文本）
            r#""hello""#,
            r#""{\"magpdfDroppedFiles\":1}""#,
            "hello",
            "",
            "null",
            "1",
            "[]",
            r#"[{"magpdfDroppedFiles":1}]"#,
            // 别的对象
            "{}",
            r#"{"ipc":"x"}"#,
            r#"{"magpdfDropped":1}"#,
            r#"{"MagpdfDroppedFiles":1}"#,
            // 多了别的字段：不是这一种消息
            r#"{"magpdfDroppedFiles":1,"extra":true}"#,
            // 坏的 JSON
            r#"{"magpdfDroppedFiles":1"#,
            r#"{"magpdfDroppedFiles":}"#,
        ] {
            assert_eq!(token_of(json), None, "{json}");
        }
    }

    #[test]
    fn the_token_must_be_a_positive_safe_integer() {
        for value in [
            "0",
            "-1",
            "-9007199254740991",
            "1.5",
            "1.0",
            "1e3",
            "9007199254740992",
            "18446744073709551615",
            "18446744073709551616",
            r#""1""#,
            "null",
            "true",
            "[1]",
            r#"{"n":1}"#,
        ] {
            let json = format!(r#"{{"magpdfDroppedFiles":{value}}}"#);
            assert_eq!(token_of(&json), None, "{json}");
        }
    }

    #[test]
    fn templates_dropped_on_the_library_use_their_own_key() {
        assert_eq!(
            parse_message(r#"{"magpdfDroppedTemplates":7}"#),
            Some((DropKind::Templates, 7))
        );
        assert_eq!(
            parse_message(r#"{"magpdfDroppedFiles":7}"#),
            Some((DropKind::Documents, 7))
        );
        for json in [
            r#"{"magpdfDroppedTemplates":0}"#,
            r#"{"magpdfDroppedTemplates":1,"magpdfDroppedFiles":1}"#,
            r#"{"magpdfDroppedTemplates":1,"extra":true}"#,
        ] {
            assert_eq!(parse_message(json), None, "{json}");
        }
    }

    #[tokio::test]
    async fn imports_list_what_failed_and_why() {
        let (dir, mut paths) = make_files("import", &["a.pdf", "locked.pdf", "photo.png"]);
        paths.push(dir.join("gone.pdf"));
        let files = paths.iter().cloned().map(Some).collect();
        let result = import_batch(files, |path| async move {
            if display_name(&path) == "locked.pdf" {
                Err(RpcError::new(ErrorCode::InvalidArgument, "有打开密码"))
            } else {
                Ok(TemplateEntry::shared(
                    "shared:0".to_owned(),
                    display_name(&path),
                    "未分类".to_owned(),
                    "shared-0".to_owned(),
                    None,
                ))
            }
        })
        .await;
        let imported: Vec<_> = result.imported.iter().map(|entry| entry.name()).collect();
        assert_eq!(imported, ["a.pdf"]);
        let failures: Vec<_> = result
            .failures
            .iter()
            .map(|f| (f.name.as_str(), f.message.as_str()))
            .collect();
        assert_eq!(
            failures,
            [
                ("locked.pdf", "有打开密码"),
                ("photo.png", NOT_PDF),
                ("gone.pdf", NOT_FOUND)
            ]
        );
        let shown = serde_json::to_value(TemplatesDropped { token: 9, result }).unwrap();
        assert_eq!(
            (
                &shown["token"],
                &shown["imported"][0]["name"],
                &shown["failures"][0]["name"]
            ),
            (
                &serde_json::json!(9),
                &serde_json::json!("a.pdf"),
                &serde_json::json!("locked.pdf")
            )
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_long_message_is_not_parsed_at_all() {
        // 别的消息可能很大；这一种只有几十个字节
        let padding = " ".repeat(MAX_MESSAGE_BYTES);
        let json = format!(r#"{{"magpdfDroppedFiles":1{padding}}}"#);
        assert_eq!(token_of(&json), None);
    }

    fn origins() -> Vec<String> {
        vec![
            "http://tauri.localhost".to_owned(),
            "https://tauri.localhost".to_owned(),
            "http://localhost:1420".to_owned(),
        ]
    }

    #[test]
    fn only_the_apps_own_pages_may_send_files() {
        for source in [
            "http://tauri.localhost/",
            "http://tauri.localhost/index.html",
            "https://tauri.localhost/?a=1#b",
            "http://localhost:1420/",
            "HTTP://TAURI.LOCALHOST/",
        ] {
            assert!(source_allowed(source, &origins()), "{source}");
        }
        for source in [
            "",
            "about:blank",
            "null",
            "tauri.localhost",
            "file:///C:/page.html",
            "http://tauri.localhost.evil.example/",
            "http://evil.example/http://tauri.localhost/",
            "http://tauri.localhost:8080/",
            "http://localhost:1421/",
            "http://localhost/",
            "ftp://tauri.localhost/",
            "data:text/html,<p>x</p>",
        ] {
            assert!(!source_allowed(source, &origins()), "{source}");
        }
        assert!(!source_allowed("http://tauri.localhost/", &[]));
    }

    #[test]
    fn a_pdf_name_ends_in_pdf_in_any_case() {
        for name in [
            "a.pdf",
            "A.PDF",
            "a.Pdf",
            "提单 01.pdf",
            "a.b.pdf",
            r"C:\dir\a.pdf",
        ] {
            assert!(is_pdf_name(Path::new(name)), "{name}");
        }
        for name in [
            "a.png",
            "a.pdf.txt",
            "a.pdfx",
            "a",
            "pdf",
            ".pdf",
            "a.",
            "",
            r"C:\dir.pdf\b.txt",
        ] {
            assert!(!is_pdf_name(Path::new(name)), "{name}");
        }
    }

    #[test]
    fn only_regular_pdf_files_are_opened() {
        let pdf = Path::new(r"C:\x\a.PDF");
        assert_eq!(refusal(pdf, PathKind::File), None);
        assert_eq!(refusal(pdf, PathKind::Directory), Some(IS_FOLDER));
        assert_eq!(refusal(pdf, PathKind::Missing), Some(NOT_FOUND));
        assert_eq!(refusal(pdf, PathKind::Other), Some(NOT_REGULAR));
        let png = Path::new(r"C:\x\a.png");
        assert_eq!(refusal(png, PathKind::File), Some(NOT_PDF));
        assert_eq!(refusal(png, PathKind::Other), Some(NOT_PDF));
        // 文件夹先说是文件夹，哪怕名字像 PDF；文件夹的名字不像 PDF 也一样
        assert_eq!(
            refusal(Path::new(r"C:\x\folder"), PathKind::Directory),
            Some(IS_FOLDER)
        );
        // 不存在的先说找不到，不管扩展名
        assert_eq!(refusal(png, PathKind::Missing), Some(NOT_FOUND));
    }

    #[test]
    fn the_name_for_the_user_is_the_last_part_of_the_path() {
        assert_eq!(
            display_name(Path::new(r"C:\a\b\提单 01.pdf")),
            "提单 01.pdf"
        );
        assert_eq!(display_name(Path::new("x.pdf")), "x.pdf");
        // 没有最后一段（盘符的根）就用整个路径
        assert_eq!(display_name(Path::new(r"C:\")), r"C:\");
    }

    fn scratch(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("magpdf-dropped-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn a_path_is_told_apart_into_file_folder_and_missing() {
        let dir = scratch("probe");
        let file = dir.join("a.pdf");
        std::fs::write(&file, b"%PDF-1.7").unwrap();
        let folder = dir.join("b.pdf");
        std::fs::create_dir_all(&folder).unwrap();
        assert_eq!(probe(&file), PathKind::File);
        assert_eq!(probe(&folder), PathKind::Directory);
        assert_eq!(probe(&dir), PathKind::Directory);
        assert_eq!(probe(&dir.join("gone.pdf")), PathKind::Missing);
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn info(path: &Path) -> DocInfo {
        DocInfo {
            doc_id: 1,
            path: path.to_string_lossy().into_owned(),
            title: display_name(path),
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
        }
    }

    /// 在临时目录里放几个文件，按名字给出路径；名字以 `/` 结尾的是文件夹。
    fn make_files(name: &str, entries: &[&str]) -> (PathBuf, Vec<PathBuf>) {
        let dir = scratch(name);
        let paths = entries
            .iter()
            .map(|entry| {
                let path = dir.join(entry.trim_end_matches('/'));
                if entry.ends_with('/') {
                    std::fs::create_dir_all(&path).unwrap();
                } else {
                    std::fs::write(&path, b"x").unwrap();
                }
                path
            })
            .collect();
        (dir, paths)
    }

    #[tokio::test]
    async fn pdfs_are_opened_one_by_one_in_the_order_given() {
        let (dir, paths) = make_files("order", &["b.pdf", "a.PDF", "c 中文.pdf"]);
        let calls = Arc::new(Mutex::new(Vec::new()));
        let running = Arc::new(AtomicUsize::new(0));
        let dropped = open_batch(
            Batch {
                token: 7,
                files: paths.iter().cloned().map(Some).collect(),
            },
            |path| {
                let calls = Arc::clone(&calls);
                let running = Arc::clone(&running);
                async move {
                    assert_eq!(running.fetch_add(1, Ordering::SeqCst), 0, "不能同时开两份");
                    tokio::time::sleep(Duration::from_millis(5)).await;
                    running.fetch_sub(1, Ordering::SeqCst);
                    calls.lock().unwrap().push(display_name(&path));
                    Ok(Some(info(&path)))
                }
            },
        )
        .await;
        assert_eq!(dropped.token, 7);
        assert!(dropped.failures.is_empty());
        let names: Vec<_> = dropped.documents.iter().map(|d| d.title.as_str()).collect();
        assert_eq!(names, ["b.pdf", "a.PDF", "c 中文.pdf"]);
        assert_eq!(*calls.lock().unwrap(), ["b.pdf", "a.PDF", "c 中文.pdf"]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn files_that_cannot_be_opened_are_listed_and_the_rest_go_on() {
        let (dir, mut paths) = make_files(
            "mixed",
            &["good.pdf", "photo.png", "folder/", "bad.pdf", "notes.txt"],
        );
        paths.push(dir.join("gone.pdf"));
        let mut files: Vec<_> = paths.iter().cloned().map(Some).collect();
        files.insert(2, None);
        let opened = Arc::new(Mutex::new(Vec::new()));
        let dropped = open_batch(Batch { token: 3, files }, |path| {
            let opened = Arc::clone(&opened);
            async move {
                let name = display_name(&path);
                opened.lock().unwrap().push(name.clone());
                if name == "bad.pdf" {
                    Err(ErrorCode::FileDamaged.error())
                } else {
                    Ok(Some(info(&path)))
                }
            }
        })
        .await;
        // 只有看着像 PDF 的、真有这个文件的才交给引擎
        assert_eq!(*opened.lock().unwrap(), ["good.pdf", "bad.pdf"]);
        let titles: Vec<_> = dropped.documents.iter().map(|d| d.title.as_str()).collect();
        assert_eq!(titles, ["good.pdf"]);
        let failures: Vec<_> = dropped
            .failures
            .iter()
            .map(|f| (f.name.as_str(), f.message.as_str()))
            .collect();
        assert_eq!(
            failures,
            [
                ("photo.png", NOT_PDF),
                ("", NO_PATH),
                ("folder", IS_FOLDER),
                // 引擎说的原因原样带回去
                ("bad.pdf", ErrorCode::FileDamaged.message()),
                ("notes.txt", NOT_PDF),
                ("gone.pdf", NOT_FOUND),
            ]
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_file_waiting_for_its_password_is_neither_opened_nor_failed() {
        let (dir, paths) = make_files("password", &["a.pdf", "locked.pdf", "b.pdf"]);
        let files = paths.iter().cloned().map(Some).collect();
        let dropped = open_batch(Batch { token: 4, files }, |path| async move {
            Ok((display_name(&path) != "locked.pdf").then(|| info(&path)))
        })
        .await;
        let titles: Vec<_> = dropped.documents.iter().map(|d| d.title.as_str()).collect();
        assert_eq!(titles, ["a.pdf", "b.pdf"]);
        assert!(dropped.failures.is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn an_empty_batch_still_gets_an_answer() {
        let dropped = open_batch(
            Batch {
                token: 9,
                files: Vec::new(),
            },
            |path| async move { Ok(Some(info(&path))) },
        )
        .await;
        assert_eq!(
            dropped,
            FilesDropped {
                token: 9,
                documents: Vec::new(),
                failures: Vec::new()
            }
        );
    }

    #[tokio::test]
    async fn batches_are_answered_in_the_order_they_arrived_each_with_its_own_token() {
        let (dir, paths) = make_files("batches", &["one.pdf", "two.pdf", "three.pdf"]);
        let (sender, queue) = unbounded_channel();
        // 第一批开得慢：后面两批要等它，但各自的结果不丢、不串
        let batches = [
            (1, vec![paths[0].clone(), paths[1].clone()]),
            (2, vec![paths[2].clone()]),
            (3, vec![paths[0].clone()]),
        ];
        for (token, files) in batches {
            sender
                .send((
                    DropKind::Documents,
                    Batch {
                        token,
                        files: files.into_iter().map(Some).collect(),
                    },
                ))
                .unwrap();
        }
        drop(sender);
        let answers = Mutex::new(Vec::new());
        serve(
            queue,
            |path| async move {
                if display_name(&path) == "one.pdf" {
                    tokio::time::sleep(Duration::from_millis(30)).await;
                }
                Ok(Some(info(&path)))
            },
            |_| async move { Err(RpcError::new(ErrorCode::Internal, "这一批不导入")) },
            |answer| {
                if let Answer::Documents(dropped) = answer {
                    answers.lock().unwrap().push(dropped);
                }
            },
        )
        .await;
        let answers = answers.into_inner().unwrap();
        let summary: Vec<_> = answers
            .iter()
            .map(|a| {
                (
                    a.token,
                    a.documents
                        .iter()
                        .map(|d| d.title.clone())
                        .collect::<Vec<_>>(),
                )
            })
            .collect();
        assert_eq!(
            summary,
            [
                (1, vec!["one.pdf".to_owned(), "two.pdf".to_owned()]),
                (2, vec!["three.pdf".to_owned()]),
                (3, vec!["one.pdf".to_owned()]),
            ]
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_event_payload_is_camel_case_json() {
        let dropped = FilesDropped {
            token: 5,
            documents: vec![info(Path::new(r"C:\x\a.pdf"))],
            failures: vec![Failure::new("b.png", NOT_PDF)],
        };
        let value = serde_json::to_value(&dropped).unwrap();
        assert_eq!(value["token"], 5);
        assert_eq!(value["documents"][0]["docId"], 1);
        assert_eq!(value["documents"][0]["title"], "a.pdf");
        assert_eq!(
            value["failures"],
            serde_json::json!([{ "name": "b.png", "message": NOT_PDF }])
        );
        assert_eq!(value.as_object().unwrap().len(), 3);
    }
}
