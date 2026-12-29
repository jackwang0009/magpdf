//! 最近使用（方案 8、10.4，《交互设计》5.1、6.1）：最近打开过的文档、最近用来新建过的模板，记在
//! `%LOCALAPPDATA%\MagPDF\recent.json`（《文件私有数据格式规范》9.7；路径只对这台电脑有意义，不放漫游目录）：
//! `{fmt: 1, documents: [{path, at}], templates: [{id, at}]}`，新的在前，`at` 是 Unix 毫秒。
//!
//! 读和写都排进一个队列，由一个专门的线程按先后做：打开文档只是排一下队，不等写完；连着打开几份顺序不会乱；读到的
//! 总是前面排着的都写完之后的样子。退出程序前等队列做完（[`Recent::flush`]）。可能同时开着两个 MagPDF，所以每次改
//! 之前重新读一遍文件，改完整份写回（先写临时文件再改名），认不得的键原样留着。写不成只记日志，不影响打开文档。
//!
//! 界面只看得到编号、文件名和所在文件夹；按编号打开、去掉时，路径在这里的记录里查。

use std::fs::{self, File};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Sender};
use std::time::Duration;

use magpdf_ipc::messages::{DocInfo, ErrorCode, RpcError};
use serde::Serialize;
use serde_json::{Map, Value, json};
use tauri::State;
use tokio::sync::oneshot;

use crate::app::{Shell, now_ms};
use crate::save_location::invalid;
use crate::shared_templates::hex_digest;
use crate::template_docs::path_key;

/// 文件格式的版本。
const FMT: u64 = 1;
/// 文件最大多少字节（十几条记录远小于这个数），再大的当坏了。
const MAX_FILE_BYTES: u64 = 1024 * 1024;
/// 时间（Unix 毫秒）最大到多少：JavaScript 的 `Date` 能表示的上限，再大的是乱写的。
const MAX_AT_MS: u64 = 8_640_000_000_000_000;
/// 模板编号最长多少个字符。
const MAX_ID_CHARS: usize = 100;
/// 退出时最多等多久，让排着的写完。
const FLUSH_TIMEOUT: Duration = Duration::from_secs(3);
/// 从最近里打开时文件不在了。
const GONE: &str = "找不到这个文件，可能被移走、改名或者删掉了";

/// 排进队列的一件事，参数是 recent.json 的路径。
type Job = Box<dyn FnOnce(&Path) + Send>;

/// 最近使用的记录。
#[derive(Debug)]
pub(crate) struct Recent {
    queue: Sender<Job>,
}

impl Recent {
    /// `local` 是本机数据目录（`%LOCALAPPDATA%\MagPDF`）。起一个专门读写记录的线程。
    pub(crate) fn new(local: &Path) -> Self {
        let file = local.join("recent.json");
        let (queue, jobs) = mpsc::channel::<Job>();
        let worker = std::thread::Builder::new().name("recent".to_owned());
        if let Err(error) = worker.spawn(move || jobs.into_iter().for_each(|job| job(&file))) {
            tracing::warn!("记最近使用的线程起不来：{error}");
        }
        Self { queue }
    }

    fn push(&self, job: impl FnOnce(&Path) + Send + 'static) {
        if self.queue.send(Box::new(job)).is_err() {
            tracing::warn!("记最近使用的线程没有了");
        }
    }

    /// 排进队列，等轮到它做完；线程没了是 `None`。
    async fn ask<T: Send + 'static>(
        &self,
        job: impl FnOnce(&Path) -> T + Send + 'static,
    ) -> Option<T> {
        let (answer, waiting) = oneshot::channel();
        self.push(move |file| {
            let _ = answer.send(job(file));
        });
        waiting.await.ok()
    }

    /// 等已经排进队列的都做完（退出前调）；写盘卡住了最多等 [`FLUSH_TIMEOUT`]。
    pub(crate) fn flush(&self) {
        let (done, waiting) = mpsc::channel();
        self.push(move |_| {
            let _ = done.send(());
        });
        if waiting.recv_timeout(FLUSH_TIMEOUT).is_err() {
            tracing::warn!("最近使用的记录可能没写完就退出了");
        }
    }

    /// 记一份打开成功（已经开着又打开一次也算）、另存为成功的文档，提到最前。草稿、模板（“编辑模板”打开的）不记。
    pub(crate) fn add_document(&self, doc: &DocInfo) {
        if doc.draft == Some(true) || doc.template.is_some() {
            return;
        }
        // 命令行给的可能是相对路径，记完整的
        let Ok(path) = std::path::absolute(&doc.path) else {
            return;
        };
        let Some(path) = path.to_str().map(str::to_owned) else {
            return;
        };
        let at = now_ms();
        self.push(move |file| {
            update(file, |content| touch(content, List::Documents, &path, at));
        });
    }

    /// 记一个刚用来新建过的模板。
    pub(crate) fn add_template(&self, id: &str) {
        let (id, at) = (id.to_owned(), now_ms());
        self.push(move |file| {
            update(file, |content| touch(content, List::Templates, &id, at));
        });
    }

    /// 模板换了编号（共享模板改名、换分类），记录跟着换。
    pub(crate) fn rename_template(&self, from: &str, to: &str) {
        let (from, to) = (from.to_owned(), to.to_owned());
        self.push(move |file| {
            update(file, |content| rename(content, &from, &to));
        });
    }

    /// 模板删掉了。
    pub(crate) fn remove_template(&self, id: &str) {
        let id = id.to_owned();
        self.push(move |file| {
            update(file, |content| {
                forget(content, List::Templates, |entry| entry.identity == id)
            });
        });
    }

    /// 记着的文档，新的在前。
    async fn documents(&self) -> Vec<Document> {
        self.ask(|file| documents_in(&read(file)))
            .await
            .unwrap_or_default()
    }

    /// 去掉编号是 `id` 的那一份，没给编号就全部清空；返回剩下的。
    async fn remove_documents(&self, id: Option<String>) -> Vec<Document> {
        self.ask(move |file| {
            let content = update(file, |content| match &id {
                Some(id) => forget(content, List::Documents, |entry| {
                    hex_digest(&entry.identity, 16) == *id
                }),
                None => clear(content, List::Documents),
            });
            documents_in(&content)
        })
        .await
        .unwrap_or_default()
    }

    /// 记着的模板编号，新的在前。
    async fn templates(&self) -> Vec<String> {
        self.ask(|file| {
            entries(&read(file), List::Templates)
                .into_iter()
                .map(|entry| entry.value)
                .collect()
        })
        .await
        .unwrap_or_default()
    }
}

/// 记着的一份文档。
#[derive(Debug, Clone, PartialEq, Eq)]
struct Document {
    path: PathBuf,
    at: u64,
}

fn documents_in(content: &Map<String, Value>) -> Vec<Document> {
    entries(content, List::Documents)
        .into_iter()
        .map(|entry| Document {
            path: PathBuf::from(entry.value),
            at: entry.at,
        })
        .collect()
}

/// recent.json 里的两个列表。
#[derive(Debug, Clone, Copy)]
enum List {
    Documents,
    Templates,
}

impl List {
    /// 在文件里的键。
    fn key(self) -> &'static str {
        match self {
            Self::Documents => "documents",
            Self::Templates => "templates",
        }
    }

    /// 一条里认东西的键。
    fn field(self) -> &'static str {
        match self {
            Self::Documents => "path",
            Self::Templates => "id",
        }
    }

    /// 最多几条。
    fn limit(self) -> usize {
        match self {
            Self::Documents => 10,
            Self::Templates => 8,
        }
    }

    /// `value` 认得出来时，返回比是不是同一条用的写法。文档只认带文件名的完整路径，按 [`path_key`] 比。
    fn identity(self, value: &str) -> Option<String> {
        match self {
            Self::Documents => {
                let path = Path::new(value);
                (path.is_absolute() && path.file_name().is_some()).then(|| path_key(path))
            }
            Self::Templates => (!value.is_empty() && value.chars().count() <= MAX_ID_CHARS)
                .then(|| value.to_owned()),
        }
    }
}

/// 列表里认得出的一条。
struct Entry {
    identity: String,
    /// 路径，或者模板编号。
    value: String,
    at: u64,
    /// 原来的整条：认不得的键写回时一起留着。
    raw: Map<String, Value>,
}

/// 列表里合法的几条，照文件里的先后（新的在前）：同一个只留靠前的那一条，最多 [`List::limit`] 条。乱写的（不是对象、
/// 值或时间不对、相对路径）不算。
fn entries(content: &Map<String, Value>, list: List) -> Vec<Entry> {
    let mut found: Vec<Entry> = Vec::new();
    let items = content.get(list.key()).and_then(Value::as_array);
    for raw in items.into_iter().flatten().filter_map(Value::as_object) {
        let Some(value) = raw.get(list.field()).and_then(Value::as_str) else {
            continue;
        };
        let at = raw.get("at").and_then(Value::as_u64);
        let Some(at) = at.filter(|at| *at <= MAX_AT_MS) else {
            continue;
        };
        let Some(identity) = list.identity(value) else {
            continue;
        };
        if found.len() < list.limit() && found.iter().all(|entry| entry.identity != identity) {
            found.push(Entry {
                identity,
                value: value.to_owned(),
                at,
                raw: raw.clone(),
            });
        }
    }
    found
}

/// 把列表换成这几条。
fn put(content: &mut Map<String, Value>, list: List, entries: Vec<Entry>) {
    let items = entries
        .into_iter()
        .map(|entry| Value::Object(entry.raw))
        .collect();
    content.insert(list.key().to_owned(), Value::Array(items));
}

/// `value` 提到最前（原来没有就新加一条），超出的去掉最旧的。认不出的值不记。返回有没有改。
fn touch(content: &mut Map<String, Value>, list: List, value: &str, at: u64) -> bool {
    let Some(identity) = list.identity(value) else {
        return false;
    };
    let mut all = entries(content, list);
    let mut raw = all
        .iter()
        .position(|entry| entry.identity == identity)
        .map(|index| all.remove(index).raw)
        .unwrap_or_default();
    raw.insert(list.field().to_owned(), json!(value));
    raw.insert("at".to_owned(), json!(at));
    all.insert(
        0,
        Entry {
            identity,
            value: value.to_owned(),
            at,
            raw,
        },
    );
    all.truncate(list.limit());
    put(content, list, all);
    true
}

/// 去掉 `unwanted` 认出来的那些；一条都没认出来时什么也不改。
fn forget(content: &mut Map<String, Value>, list: List, unwanted: impl Fn(&Entry) -> bool) -> bool {
    let mut all = entries(content, list);
    let before = all.len();
    all.retain(|entry| !unwanted(entry));
    if all.len() == before {
        return false;
    }
    put(content, list, all);
    true
}

/// 清空。坏了的文件、认不出的条目里可能还有路径，所以不管认出了几条，只要文件里不是空列表就写掉。
fn clear(content: &mut Map<String, Value>, list: List) -> bool {
    let empty = Value::Array(Vec::new());
    content.insert(list.key().to_owned(), empty.clone()) != Some(empty)
}

/// 模板换了编号，先后和时间不变。
fn rename(content: &mut Map<String, Value>, from: &str, to: &str) -> bool {
    if from == to {
        return false;
    }
    let mut all = entries(content, List::Templates);
    let Some(entry) = all.iter_mut().find(|entry| entry.identity == from) else {
        return false;
    };
    entry.raw.insert("id".to_owned(), json!(to));
    put(content, List::Templates, all);
    // 换成的编号原来就记着的话，只留靠前的那一条
    let unique = entries(content, List::Templates);
    put(content, List::Templates, unique);
    true
}

/// 读进来。没有这个文件、内容看不懂（不是 JSON 对象、大得离谱）的当空的；别的读错（比如一时被别的程序占着）报出来：
/// 这时拿空的写回去会把记着的都盖掉。
fn load(file: &Path) -> io::Result<Map<String, Value>> {
    let mut bytes = Vec::new();
    match File::open(file) {
        Ok(opened) => opened.take(MAX_FILE_BYTES + 1).read_to_end(&mut bytes)?,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Map::new()),
        Err(error) => return Err(error),
    };
    if bytes.len() as u64 <= MAX_FILE_BYTES
        && let Ok(Value::Object(content)) = serde_json::from_slice(&bytes)
    {
        return Ok(content);
    }
    tracing::warn!("recent.json 坏了，当成空的");
    Ok(Map::new())
}

/// 只是看一看：读不出来的当空的。
fn read(file: &Path) -> Map<String, Value> {
    load(file).unwrap_or_else(|error| {
        tracing::warn!("最近使用的记录读不了：{error}");
        Map::new()
    })
}

/// 重新读一遍、改、有变化才整份写回；返回现在记着的内容（写不成时是改之前的）。
fn update(file: &Path, change: impl FnOnce(&mut Map<String, Value>) -> bool) -> Map<String, Value> {
    let before = match load(file) {
        Ok(content) => content,
        Err(error) => {
            tracing::warn!("最近使用的记录读不了，这次不改：{error}");
            return Map::new();
        }
    };
    let mut after = before.clone();
    if !change(&mut after) {
        return before;
    }
    after.entry("fmt".to_owned()).or_insert_with(|| json!(FMT));
    match store(file, &after) {
        Ok(()) => after,
        Err(error) => {
            tracing::warn!("最近使用的记录没写成：{error}");
            before
        }
    }
}

/// 先写临时文件再改名：另一个 MagPDF 同时在读时，读到的要么是老的要么是新的。
fn store(file: &Path, content: &Map<String, Value>) -> io::Result<()> {
    if let Some(dir) = file.parent() {
        fs::create_dir_all(dir)?;
    }
    let bytes = serde_json::to_vec_pretty(content).map_err(io::Error::other)?;
    let temp = file.with_extension(format!("json.{}.tmp", std::process::id()));
    let written = fs::write(&temp, bytes).and_then(|()| fs::rename(&temp, file));
    if written.is_err() {
        let _ = fs::remove_file(&temp);
    }
    written
}

/// 给界面的一条“最近打开的文档”。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct RecentDocument {
    /// [`document_id`]。
    id: String,
    /// 文件名。
    name: String,
    /// 所在文件夹的完整路径，只给界面显示。
    folder: String,
    /// 打开的时间（Unix 毫秒）。
    at: u64,
}

impl RecentDocument {
    fn new(document: &Document) -> Self {
        let path = &document.path;
        Self {
            id: document_id(path),
            name: path
                .file_name()
                .map(|name| name.to_string_lossy().into_owned())
                .unwrap_or_default(),
            folder: path.parent().map(plain).unwrap_or_default(),
            at: document.at,
        }
    }
}

/// 一份文档的编号：[`path_key`] 的 SHA-256 前 16 位。
fn document_id(path: &Path) -> String {
    hex_digest(&path_key(path), 16)
}

/// 给人看的写法：去掉 `\\?\` 前缀。
fn plain(path: &Path) -> String {
    let text = path.to_string_lossy();
    if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = text.strip_prefix(r"\\?\") {
        rest.to_owned()
    } else {
        text.into_owned()
    }
}

/// 交给界面的列表；读出来的路径登记成私密串（日志里出现会换掉）。
fn shown(shell: &Shell, documents: &[Document]) -> Vec<RecentDocument> {
    documents
        .iter()
        .map(|document| {
            shell.note_path(&document.path);
            RecentDocument::new(document)
        })
        .collect()
}

/// 最近打开的文档，新的在前。不去看文件还在不在（可能在断开的网络盘上，会卡）。
#[tauri::command]
pub(crate) async fn recent_documents(
    shell: State<'_, Shell>,
) -> Result<Vec<RecentDocument>, RpcError> {
    Ok(shown(&shell, &shell.recent.documents().await))
}

/// 打开最近列表里编号是 `id` 的那一份，和别的打开一样；有打开密码的返回 `null`（界面另外收到要密码的事件）。文件不在了
/// 报错，列表里那一条不自动去掉。
#[tauri::command]
pub(crate) async fn open_recent(
    shell: State<'_, Shell>,
    id: String,
) -> Result<Option<DocInfo>, RpcError> {
    let Some(document) = shell
        .recent
        .documents()
        .await
        .into_iter()
        .find(|document| document_id(&document.path) == id)
    else {
        return Err(invalid("最近打开的文档里没有这一项"));
    };
    match shell.open(&document.path).await {
        Ok(opened) => Ok(opened.document()),
        Err(error) if error.code == ErrorCode::FileNotFound.code() => {
            Err(RpcError::new(ErrorCode::FileNotFound, GONE))
        }
        Err(error) => Err(error),
    }
}

/// 从最近列表里去掉一份（只改记录，不动文件）；没给 `id` 就全部清空。返回剩下的。
#[tauri::command]
pub(crate) async fn recent_document_remove(
    shell: State<'_, Shell>,
    id: Option<String>,
) -> Result<Vec<RecentDocument>, RpcError> {
    Ok(shown(&shell, &shell.recent.remove_documents(id).await))
}

/// 最近用来新建过文档的模板编号，新的在前；模板还在不在由界面对着模板列表看。
#[tauri::command]
pub(crate) async fn recent_templates(shell: State<'_, Shell>) -> Result<Vec<String>, RpcError> {
    Ok(shell.recent.templates().await)
}

#[cfg(test)]
mod tests {
    use magpdf_ipc::messages::DocTemplate;
    use tauri::async_runtime::block_on;

    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("magpdf-recent-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn doc(path: &str) -> DocInfo {
        DocInfo {
            doc_id: 1,
            path: path.to_owned(),
            title: "提单.pdf".to_owned(),
            page_count: 1,
            page_width: 0.0,
            page_height: 0.0,
            unsaved: false,
            version: 0,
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

    fn paths(recent: &Recent) -> Vec<String> {
        block_on(recent.documents())
            .into_iter()
            .map(|document| document.path.to_string_lossy().into_owned())
            .collect()
    }

    fn templates(recent: &Recent) -> Vec<String> {
        block_on(recent.templates())
    }

    fn written(dir: &Path) -> Value {
        serde_json::from_slice(&fs::read(dir.join("recent.json")).unwrap()).unwrap()
    }

    #[test]
    fn the_latest_document_comes_first_and_is_listed_once() {
        let dir = scratch("order");
        let recent = Recent::new(&dir);
        recent.add_document(&doc(r"C:\Dir\a.pdf"));
        recent.add_document(&doc(r"C:\Dir\b.pdf"));
        assert_eq!(paths(&recent), [r"C:\Dir\b.pdf", r"C:\Dir\a.pdf"]);
        // 大小写、`/`、`\\?\` 写法不同的是同一个文件：只留一条、提到最前
        for spelled in [r"c:\dir\A.PDF", "C:/Dir/a.pdf", r"\\?\C:\Dir\a.pdf"] {
            recent.add_document(&doc(spelled));
            let listed = paths(&recent);
            assert_eq!(listed.len(), 2, "{spelled}：{listed:?}");
            assert_eq!(
                path_key(Path::new(&listed[0])),
                r"c:\dir\a.pdf",
                "{spelled}"
            );
            assert_eq!(listed[1], r"C:\Dir\b.pdf");
            recent.add_document(&doc(r"C:\Dir\b.pdf"));
        }
        // 命令行给的相对路径记成完整的
        recent.add_document(&doc("相对的.pdf"));
        let first = PathBuf::from(&paths(&recent)[0]);
        assert!(first.is_absolute() && first.ends_with("相对的.pdf"));
        assert_eq!(written(&dir)["fmt"], 1);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn only_ten_documents_and_eight_templates_are_kept() {
        let dir = scratch("limit");
        let recent = Recent::new(&dir);
        for i in 0..12 {
            recent.add_document(&doc(&format!(r"C:\d\{i}.pdf")));
            recent.add_template(&format!("t-{i}"));
        }
        let documents = paths(&recent);
        assert_eq!(documents.len(), 10);
        assert_eq!(
            (documents[0].as_str(), documents[9].as_str()),
            (r"C:\d\11.pdf", r"C:\d\2.pdf")
        );
        assert_eq!(
            templates(&recent),
            ["t-11", "t-10", "t-9", "t-8", "t-7", "t-6", "t-5", "t-4"]
        );
        let file = written(&dir);
        assert_eq!(file["documents"].as_array().unwrap().len(), 10);
        assert_eq!(file["templates"].as_array().unwrap().len(), 8);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn drafts_and_templates_are_not_recorded() {
        let dir = scratch("skip");
        let recent = Recent::new(&dir);
        let mut draft = doc(r"C:\drafts\未命名-1.pdf");
        draft.draft = Some(true);
        let mut template = doc(r"D:\共享\提单.pdf");
        template.template = Some(DocTemplate {
            name: "提单".to_owned(),
            shared: true,
        });
        recent.add_document(&draft);
        recent.add_document(&template);
        assert!(paths(&recent).is_empty());
        assert!(!dir.join("recent.json").exists(), "没记东西就不建文件");
        recent.add_document(&doc(r"C:\d\a.pdf"));
        assert_eq!(paths(&recent), [r"C:\d\a.pdf"]);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_broken_file_counts_as_empty_and_is_overwritten() {
        let dir = scratch("broken");
        let file = dir.join("recent.json");
        let huge = format!(r#"{{"x":"{}"}}"#, "a".repeat(2 * 1024 * 1024));
        for broken in ["{ not json", "[1,2]", "", huge.as_str()] {
            fs::write(&file, broken).unwrap();
            let recent = Recent::new(&dir);
            assert!(paths(&recent).is_empty() && templates(&recent).is_empty());
            recent.add_document(&doc(r"C:\d\a.pdf"));
            assert_eq!(paths(&recent), [r"C:\d\a.pdf"]);
            assert_eq!(written(&dir)["documents"][0]["path"], r"C:\d\a.pdf");
        }
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn junk_entries_are_skipped_and_unknown_keys_are_kept() {
        let dir = scratch("junk");
        fs::write(
            dir.join("recent.json"),
            r#"{"fmt":1,"future":{"keep":true},
                "documents":[
                  {"path":"C:\\a.pdf","at":5,"pinned":true},
                  {"path":"rel.pdf","at":1},
                  {"path":"C:rel.pdf","at":1},
                  {"path":"\\rooted.pdf","at":1},
                  {"path":3,"at":1},
                  {"path":"C:\\","at":1},
                  {"path":"C:\\negative.pdf","at":-1},
                  {"path":"C:\\huge.pdf","at":1e300},
                  {"path":"C:\\toobig.pdf","at":18446744073709551615},
                  {"path":"C:\\text.pdf","at":"1"},
                  {"path":"C:\\none.pdf"},
                  "text",
                  {"path":"c:/A.PDF","at":2}
                ],
                "templates":[
                  {"id":"t1","at":1,"x":1},
                  {"id":5,"at":1},
                  {"id":"","at":1},
                  {"id":"t1","at":2}
                ]}"#,
        )
        .unwrap();
        let recent = Recent::new(&dir);
        assert_eq!(paths(&recent), [r"C:\a.pdf"]);
        assert_eq!(templates(&recent), ["t1"]);
        recent.add_document(&doc(r"C:\b.pdf"));
        recent.add_template("t2");
        assert_eq!(paths(&recent), [r"C:\b.pdf", r"C:\a.pdf"]);
        let file = written(&dir);
        assert_eq!(file["future"]["keep"], true, "顶层认不得的键留着");
        assert_eq!(file["documents"][1]["pinned"], true, "条目里认不得的键留着");
        assert_eq!(file["templates"][1]["x"], 1);
        // 再打开那一份：提到最前，它自己的键跟着走
        recent.add_document(&doc(r"C:\a.pdf"));
        assert_eq!(paths(&recent), [r"C:\a.pdf", r"C:\b.pdf"]);
        let file = written(&dir);
        assert_eq!(file["documents"][0]["pinned"], true);
        assert!(file["documents"][0]["at"].as_u64().unwrap() > 5);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn templates_follow_renames_and_removals() {
        let dir = scratch("templates");
        let recent = Recent::new(&dir);
        for id in ["builtin:carton-mark", "1-2-3", "shared:aaa"] {
            recent.add_template(id);
        }
        assert_eq!(
            templates(&recent),
            ["shared:aaa", "1-2-3", "builtin:carton-mark"]
        );
        recent.rename_template("shared:aaa", "shared:bbb");
        recent.rename_template("没有的", "shared:ccc");
        assert_eq!(
            templates(&recent),
            ["shared:bbb", "1-2-3", "builtin:carton-mark"]
        );
        recent.remove_template("1-2-3");
        recent.remove_template("没有的");
        assert_eq!(templates(&recent), ["shared:bbb", "builtin:carton-mark"]);
        recent.add_template("builtin:carton-mark");
        assert_eq!(templates(&recent), ["builtin:carton-mark", "shared:bbb"]);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn two_recents_on_one_file_keep_each_others_entries() {
        let dir = scratch("two");
        let (first, second) = (Recent::new(&dir), Recent::new(&dir));
        first.add_document(&doc(r"C:\d\a.pdf"));
        first.flush();
        second.add_document(&doc(r"C:\d\b.pdf"));
        second.flush();
        first.add_template("t1");
        first.flush();
        second.add_template("t2");
        second.flush();
        assert_eq!(paths(&first), [r"C:\d\b.pdf", r"C:\d\a.pdf"]);
        assert_eq!(templates(&second), ["t2", "t1"]);
        // 写完不留临时文件
        let names: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        assert_eq!(names, ["recent.json"]);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn one_document_or_all_of_them_can_be_removed() {
        let dir = scratch("remove");
        let recent = Recent::new(&dir);
        recent.add_document(&doc(r"C:\d\a.pdf"));
        recent.add_document(&doc(r"C:\d\b.pdf"));
        recent.add_template("t1");
        let id = document_id(Path::new("c:/d/A.pdf"));
        let left = block_on(recent.remove_documents(Some(id.clone())));
        assert_eq!(left.len(), 1);
        assert_eq!(left[0].path, Path::new(r"C:\d\b.pdf"));
        assert_eq!(
            block_on(recent.remove_documents(Some(id))),
            left,
            "没有的编号什么也不改"
        );
        assert!(block_on(recent.remove_documents(None)).is_empty());
        assert_eq!(written(&dir)["documents"], json!([]));
        assert_eq!(templates(&recent), ["t1"], "清空文档不动模板");
        // 坏了的文件里可能有路径：清空时盖掉
        fs::write(
            dir.join("recent.json"),
            r#"{"documents":[{"path":"rel.pdf"}]}"#,
        )
        .unwrap();
        assert!(block_on(recent.remove_documents(None)).is_empty());
        assert_eq!(written(&dir)["documents"], json!([]));
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn the_interface_gets_an_id_the_file_name_and_its_folder() {
        let shown = RecentDocument::new(&Document {
            path: PathBuf::from(r"\\?\C:\Dir\提单.pdf"),
            at: 7,
        });
        assert_eq!(shown.name, "提单.pdf");
        assert_eq!(shown.folder, r"C:\Dir");
        assert_eq!(shown.at, 7);
        assert_eq!(shown.id.len(), 16);
        assert_eq!(shown.id, hex_digest(r"c:\dir\提单.pdf", 16));
        let network = RecentDocument::new(&Document {
            path: PathBuf::from(r"\\?\UNC\server\share\单证\a.pdf"),
            at: 0,
        });
        assert_eq!(network.folder, r"\\server\share\单证");
        assert_eq!(
            serde_json::to_value(&network).unwrap(),
            json!({ "id": network.id, "name": "a.pdf", "folder": r"\\server\share\单证", "at": 0 })
        );
    }
}
