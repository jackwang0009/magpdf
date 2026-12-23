//! 有打开密码的文档（《交互设计》6.9“密码”，《用户手册》第 4 节），和解开过作者限制的文档记着的权限密码（方案 9.4，
//! `unlock_document`）。
//!
//! 引擎打开这样的文档要在 `doc.open` 里带上密码：没带回 `E_PASSWORD_REQUIRED`，带错回 `E_PASSWORD_WRONG`。不管从哪条
//! 路打开（“打开”对话框、拖进窗口、命令行、崩溃恢复、从模板新建），碰到要密码的，主进程把它记进“等着输密码”的
//! 队列，发事件请界面问；界面拿编号回话（`open_with_password`、`cancel_password`），路径一直在主进程手里。
//!
//! 密码只在内存里：按文档号记着，引擎崩溃、自动重启时用它把文档重新打开（权限密码用来再解一次限制），文档关了就丢掉。不写进日志、恢复文件、
//! 设置和诊断包；放在丢掉时清零的内存里，`Debug` 打不出来。发给引擎时要拷进请求的 JSON，那一份和别的请求一样走
//! 管道，不清零。

use std::collections::HashMap;
use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, PoisonError};

use serde::{Deserialize, Deserializer, Serialize};
use zeroize::Zeroizing;

/// PDF 的 AES-256 加密（修订 6）只用密码的前 127 个字节（ISO 32000-2 7.6.4.3.3）。
const PASSWORD_BYTES: usize = 127;

/// 一个打开密码。丢掉时清零，`Debug` 打不出内容。
#[derive(Clone)]
pub(crate) struct Secret(Zeroizing<String>);

impl Secret {
    pub(crate) fn new(text: String) -> Self {
        Self(Zeroizing::new(text))
    }

    /// 密码本身。只在发给引擎时用。
    pub(crate) fn expose(&self) -> &str {
        &self.0
    }

    /// 超长的密码按规范截短的样子。PDFium 不截，超长的密码照原样打不开时用它再试一次。没超长是 `None`；截的地方
    /// 落在一个字中间（多见于中文）也是 `None`：引擎收的是字符串，半个字表达不了。
    pub(crate) fn truncated(&self) -> Option<Self> {
        let text = self.expose();
        (text.len() > PASSWORD_BYTES && text.is_char_boundary(PASSWORD_BYTES))
            .then(|| Self::new(text[..PASSWORD_BYTES].to_owned()))
    }
}

impl<'de> Deserialize<'de> for Secret {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        String::deserialize(deserializer).map(Self::new)
    }
}

impl fmt::Debug for Secret {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("Secret(…)")
    }
}

/// 等着输密码的一份文档。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Waiting {
    pub(crate) token: u32,
    pub(crate) path: PathBuf,
    /// 从这份自动备份打开（崩溃恢复来的、有没保存的修改的）。
    pub(crate) snapshot: Option<PathBuf>,
    pub(crate) draft: bool,
    /// 从崩溃恢复来的：取消、退出都不能删它的自动备份。里面是那份恢复记录的时间（Unix 毫秒）。
    pub(crate) recovered: Option<u64>,
}

/// 发给界面的：号和文件名，不给路径。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct PasswordRequest {
    pub(crate) token: u32,
    pub(crate) name: String,
}

impl Waiting {
    fn request(&self) -> PasswordRequest {
        PasswordRequest {
            token: self.token,
            name: self.path.file_name().map_or_else(
                || self.path.to_string_lossy().into_owned(),
                |name| name.to_string_lossy().into_owned(),
            ),
        }
    }
}

/// 开着的、要密码的文档记着的东西。
struct Known {
    secret: Secret,
    /// 引擎重启后补开它连着试了几次还没开成（开成了清零）。
    attempts: u32,
}

#[derive(Default)]
struct State {
    waiting: Vec<Waiting>,
    /// 按引擎里的文档号。
    known: HashMap<u32, Known>,
    /// 用权限密码解开过作者限制的文档的权限密码，按引擎里的文档号。
    owners: HashMap<u32, Secret>,
    next_token: u32,
}

/// 等着输密码的、开着的文档记着的密码。
#[derive(Default)]
pub(crate) struct Passwords {
    state: Mutex<State>,
    /// 一次只做一个“用密码打开”，崩溃恢复没做完时也让它等着：同一份文档连着交两次不能开出两份，也不能抢在恢复
    /// 记下备份之前从磁盘上打开。
    pub(crate) opening: tokio::sync::Mutex<()>,
}

/// Windows 的路径不分大小写。
fn same_path(a: &Path, b: &Path) -> bool {
    a.as_os_str().eq_ignore_ascii_case(b.as_os_str())
}

impl Passwords {
    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// 记下一份要密码的文档，返回它和发给界面的请求。同一个文件已经在等了就并进去，号不变：备份、草稿、恢复来的
    /// 身份，有一次带了就记着。
    pub(crate) fn wait(
        &self,
        path: &Path,
        snapshot: Option<&Path>,
        draft: bool,
        recovered: Option<u64>,
    ) -> (Waiting, PasswordRequest) {
        let mut state = self.state();
        if let Some(waiting) = state.waiting.iter_mut().find(|w| same_path(&w.path, path)) {
            if let Some(snapshot) = snapshot {
                waiting.snapshot = Some(snapshot.to_owned());
            }
            waiting.draft |= draft;
            waiting.recovered = recovered.or(waiting.recovered);
            return (waiting.clone(), waiting.request());
        }
        state.next_token += 1;
        let waiting = Waiting {
            token: state.next_token,
            path: path.to_owned(),
            snapshot: snapshot.map(Path::to_owned),
            draft,
            recovered,
        };
        let request = waiting.request();
        state.waiting.push(waiting.clone());
        (waiting, request)
    }

    /// 还在等的，按来的先后。
    pub(crate) fn requests(&self) -> Vec<PasswordRequest> {
        self.state().waiting.iter().map(Waiting::request).collect()
    }

    pub(crate) fn get(&self, token: u32) -> Option<Waiting> {
        self.state()
            .waiting
            .iter()
            .find(|w| w.token == token)
            .cloned()
    }

    /// 不等了（开成了、用户取消了）。
    pub(crate) fn remove(&self, token: u32) -> Option<Waiting> {
        let mut state = self.state();
        let at = state.waiting.iter().position(|w| w.token == token)?;
        Some(state.waiting.remove(at))
    }

    /// 程序要退出了：拿走还在等的全部。
    pub(crate) fn drain(&self) -> Vec<Waiting> {
        std::mem::take(&mut self.state().waiting)
    }

    /// 记下开着的文档 `doc_id` 的密码。
    pub(crate) fn remember(&self, doc_id: u32, secret: Secret) {
        self.state().known.insert(
            doc_id,
            Known {
                secret,
                attempts: 0,
            },
        );
    }

    /// 记下解开了 `doc_id` 这份文档限制的权限密码。
    pub(crate) fn remember_owner(&self, doc_id: u32, secret: Secret) {
        self.state().owners.insert(doc_id, secret);
    }

    /// 这份文档解开过限制的话，当时的权限密码。
    pub(crate) fn owner(&self, doc_id: u32) -> Option<Secret> {
        self.state().owners.get(&doc_id).cloned()
    }

    /// 文档关了：密码丢掉。
    pub(crate) fn forget(&self, doc_id: u32) {
        let mut state = self.state();
        state.known.remove(&doc_id);
        state.owners.remove(&doc_id);
    }

    /// 引擎重启之后要补开这一份：拿出它的密码，记一次，返回这是第几次试。没记着密码返回 `None`。
    pub(crate) fn retry(&self, doc_id: u32) -> Option<(Secret, u32)> {
        let mut state = self.state();
        let known = state.known.get_mut(&doc_id)?;
        known.attempts += 1;
        Some((known.secret.clone(), known.attempts))
    }

    /// 补开成了：试的次数清零（别的文档让引擎又没了，下一轮它照样补开）。
    pub(crate) fn succeeded(&self, doc_id: u32) {
        if let Some(known) = self.state().known.get_mut(&doc_id) {
            known.attempts = 0;
        }
    }

    /// 引擎重启之后文档换了新号：按 `moved`（旧号、新号）重新记，没列出来的丢掉。
    ///
    /// 新引擎的号从头排，可能和别的文档的旧号撞上，所以整张表一次换掉。
    pub(crate) fn renumber(&self, moved: &[(u32, u32)]) {
        let mut state = self.state();
        let mut known = std::mem::take(&mut state.known);
        let mut owners = std::mem::take(&mut state.owners);
        for &(from, to) in moved {
            if let Some(entry) = known.remove(&from) {
                state.known.insert(to, entry);
            }
            if let Some(secret) = owners.remove(&from) {
                state.owners.insert(to, secret);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn secret(text: &str) -> Secret {
        Secret::new(text.to_owned())
    }

    fn remembered(passwords: &Passwords, doc_id: u32) -> Option<String> {
        passwords
            .state()
            .known
            .get(&doc_id)
            .map(|known| known.secret.expose().to_owned())
    }

    #[test]
    fn debug_output_never_shows_the_password() {
        let password = secret("提单 secret 123");
        assert_eq!(format!("{password:?}"), "Secret(…)");
        assert_eq!(format!("{:?}", Some(password)), "Some(Secret(…))");
    }

    #[test]
    fn the_password_comes_from_the_page_as_a_plain_string() {
        let password: Secret = serde_json::from_str(r#"" 带 空格 ""#).unwrap();
        assert_eq!(password.expose(), " 带 空格 ", "前后的空格照算");
        assert!(serde_json::from_str::<Secret>("123").is_err());
    }

    #[test]
    fn overlong_passwords_are_cut_to_the_first_127_bytes() {
        let ascii = "x".repeat(200);
        assert_eq!(secret(&ascii).truncated().unwrap().expose(), &ascii[..127]);
        assert!(
            secret(&"x".repeat(127)).truncated().is_none(),
            "刚好 127 字节不用截"
        );
        assert!(secret("密码").truncated().is_none());
        // 截的地方正好在两个字之间的能截，落在一个字中间的表达不了
        let aligned = "a".repeat(124) + &"中".repeat(10);
        assert_eq!(
            secret(&aligned).truncated().unwrap().expose(),
            "a".repeat(124) + "中"
        );
        assert!(secret(&"中".repeat(60)).truncated().is_none());
    }

    #[test]
    fn a_file_waits_only_once_and_keeps_what_it_learned() {
        let passwords = Passwords::default();
        let (first, request) = passwords.wait(Path::new(r"C:\a\提单.pdf"), None, false, None);
        assert_eq!(
            request,
            PasswordRequest {
                token: first.token,
                name: "提单.pdf".to_owned()
            }
        );
        // 大小写不同的同一个文件：并进去，号不变；崩溃恢复带来的备份、时间记上
        let (again, _) = passwords.wait(
            Path::new(r"c:\A\提单.PDF"),
            Some(Path::new(r"C:\r\session-1-2-doc1.pdf")),
            false,
            Some(42),
        );
        assert_eq!(again.token, first.token);
        assert_eq!(
            again.snapshot.as_deref(),
            Some(Path::new(r"C:\r\session-1-2-doc1.pdf"))
        );
        assert_eq!(again.recovered, Some(42));
        // 之后不带这些再来一次，也不丢
        let (third, _) = passwords.wait(Path::new(r"C:\a\提单.pdf"), None, false, None);
        assert_eq!(third, again);

        let (other, _) = passwords.wait(Path::new(r"C:\a\箱单.pdf"), None, true, None);
        assert_ne!(other.token, first.token);
        let names: Vec<_> = passwords.requests().into_iter().map(|r| r.name).collect();
        assert_eq!(names, ["提单.pdf", "箱单.pdf"]);

        assert_eq!(passwords.remove(first.token), Some(third));
        assert_eq!(passwords.remove(first.token), None);
        assert_eq!(passwords.get(other.token), Some(other.clone()));
        assert_eq!(passwords.drain(), [other]);
        assert!(passwords.requests().is_empty());
    }

    #[test]
    fn a_new_wait_gets_a_new_token_after_the_old_one_is_answered() {
        let passwords = Passwords::default();
        let (first, _) = passwords.wait(Path::new("a.pdf"), None, false, None);
        passwords.remove(first.token);
        let (second, _) = passwords.wait(Path::new("a.pdf"), None, false, None);
        assert_ne!(first.token, second.token, "界面里旧的那一次不能答到新的上");
    }

    #[test]
    fn passwords_follow_documents_to_their_new_ids() {
        let passwords = Passwords::default();
        passwords.remember(2, secret("two"));
        passwords.remember(3, secret("three"));
        passwords.remember(4, secret("four"));
        assert_eq!(passwords.retry(2).map(|(_, attempt)| attempt), Some(1));
        assert_eq!(passwords.retry(2).map(|(_, attempt)| attempt), Some(2));
        passwords.succeeded(2);
        assert_eq!(passwords.retry(2).map(|(_, attempt)| attempt), Some(1));
        assert!(passwords.retry(9).is_none());

        // 新号和别的旧号撞上也不串：2→3、3→1；4 没开成，丢掉
        passwords.renumber(&[(2, 3), (3, 1)]);
        assert_eq!(remembered(&passwords, 3).as_deref(), Some("two"));
        assert_eq!(remembered(&passwords, 1).as_deref(), Some("three"));
        assert_eq!(remembered(&passwords, 2), None);
        assert_eq!(remembered(&passwords, 4), None);

        passwords.forget(3);
        assert_eq!(remembered(&passwords, 3), None, "文档关了就丢掉");
    }

    #[test]
    fn permission_passwords_follow_documents_and_go_with_them() {
        let passwords = Passwords::default();
        let owner = |id| passwords.owner(id).map(|secret| secret.expose().to_owned());
        passwords.remember_owner(1, secret("一"));
        passwords.remember_owner(2, secret("二"));
        passwords.remember(2, secret("打开"));
        assert_eq!(owner(1).as_deref(), Some("一"));
        assert!(passwords.retry(1).is_none(), "权限密码不当打开密码用");

        // 1 → 2、2 → 1 对调；没列出来的丢掉
        passwords.remember_owner(3, secret("三"));
        passwords.renumber(&[(1, 2), (2, 1)]);
        assert_eq!(owner(2).as_deref(), Some("一"));
        assert_eq!(owner(1).as_deref(), Some("二"));
        assert_eq!(remembered(&passwords, 1).as_deref(), Some("打开"));
        assert_eq!(owner(3), None);

        passwords.forget(1);
        assert_eq!(owner(1), None, "文档关了就丢掉");
        assert_eq!(remembered(&passwords, 1), None);
    }
}
