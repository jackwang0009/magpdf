//! 写进日志文件之前的最后一道保险：像路径的、用户名、电脑名、已经知道的文件名，一律换掉。
//!
//! 日志、崩溃转储、诊断包里默认不许有客户的东西（单证里有客户名、货名、金额，文件名里也常常有）。
//! 第一道防线是代码里根本不往日志里写这些（见各处 `tracing` 调用）；这一层是兜底：`{error}` 里常常裹着路径
//! （“写 D:\客户\…pdf 失败”），第三方库的日志（WebView2、ONNX Runtime）也会带路径。
//!
//! 换的规则（只用在写文件的那一层，控制台上的输出不变）：
//! - 盘符开头（`C:\…`、`C:/…`）、`\\服务器\…`（含 `\\?\`、`\\.\`）、`file:///…` 的路径，整段换成 `<路径>`，
//!   有扩展名时留着扩展名：`<路径>.pdf`。路径放在引号里（`"…"`、`'…'`、`“…”`、`「…」`、反引号）时到收尾的引号为止，
//!   里面可以有空格；没有引号的路径也尽量认出中间有空格的文件名（`D:\客户\提单 1.pdf`）。认不准的地方宁可多换。
//! - 用户名、电脑名、域名（取自环境变量）、用户目录的文件夹名、`S-1-5-21-…` 这样的 SID，换成占位符。
//! - 登记过的私密串（打开过的文档的路径、文件名）无论出现在哪里都换成 `<文件名>`，用来兜住不带路径的裸文件名。
//!
//! 文字内容、识别出来的字、组件参数没有办法靠规则认出来，只能靠代码不往日志里写。

use std::borrow::Cow;
use std::path::Path;
use std::sync::{OnceLock, RwLock};

/// 路径被换成的占位符；有扩展名时后面跟着扩展名，例如 `<路径>.pdf`。
pub const PATH_PLACEHOLDER: &str = "<路径>";
/// Windows 用户名的占位符。
pub const USER_PLACEHOLDER: &str = "<用户名>";
/// 电脑名的占位符。
pub const COMPUTER_PLACEHOLDER: &str = "<电脑名>";
/// 域名（`USERDOMAIN`）的占位符。
pub const DOMAIN_PLACEHOLDER: &str = "<域名>";
/// 登记过的文件名的占位符。
pub const NAME_PLACEHOLDER: &str = "<文件名>";
/// 用户或电脑的 SID 的占位符。
pub const SID_PLACEHOLDER: &str = "<SID>";

/// 没有引号的路径里，遇到空格时最多往后看几个词，看后面还是不是这个路径的一部分。
const LOOKAHEAD_WORDS: usize = 8;
/// 扩展名最长几个字符（`.pdf`、`.json`、`.onnx`、`.traineddata`……）。
const MAX_EXTENSION: usize = 12;
/// 名字（用户名、电脑名、文件名）至少几个字符才拿去换：太短的会把正常的字也换掉。
const MIN_ASCII_NAME: usize = 3;
const MIN_WIDE_NAME: usize = 2;

/// 换掉不该出现在日志里的东西。可以在线程之间共用（登记私密串要加锁）。
#[derive(Debug, Default)]
pub struct Scrubber {
    /// （要换的名字，占位符），不分大小写。
    identities: Vec<(String, &'static str)>,
    /// 登记过的私密串：长的在前，免得短的先换掉一半。
    secrets: RwLock<Vec<String>>,
}

impl Scrubber {
    /// 只认路径的形状，不认任何名字（单元测试、不需要名字的地方用）。
    pub fn new() -> Self {
        Self::default()
    }

    /// 认这台电脑的用户名、电脑名、域名和用户目录的文件夹名（从环境变量取）。
    pub fn for_this_machine() -> Self {
        let mut scrubber = Self::new();
        let var = |name: &str| std::env::var(name).ok();
        let user = var("USERNAME");
        let computer = var("COMPUTERNAME");
        if let Some(user) = &user {
            scrubber.add_identity(user, USER_PLACEHOLDER);
        }
        if let Some(computer) = &computer {
            scrubber.add_identity(computer, COMPUTER_PLACEHOLDER);
        }
        if let Some(domain) = var("USERDOMAIN")
            && Some(&domain) != computer.as_ref()
        {
            scrubber.add_identity(&domain, DOMAIN_PLACEHOLDER);
        }
        // 用户目录的文件夹名不一定和用户名一样（`C:\Users\张三.JACK`）
        if let Some(profile) = var("USERPROFILE") {
            let folder = profile.rsplit(['\\', '/']).next().unwrap_or("");
            if !folder.is_empty() && Some(folder) != user.as_deref() {
                scrubber.add_identity(folder, USER_PLACEHOLDER);
            }
        }
        scrubber
    }

    /// 认得的所有名字（用户名、电脑名、域名、用户目录的文件夹名）。崩溃转储写完后用它们抹一遍。
    pub fn identity_names(&self) -> Vec<String> {
        self.identities
            .iter()
            .map(|(name, _)| name.clone())
            .collect()
    }

    /// 认一个用户名和一个电脑名（测试用，不去读环境变量）。
    pub fn with_names(user: Option<&str>, computer: Option<&str>) -> Self {
        let mut scrubber = Self::new();
        if let Some(user) = user {
            scrubber.add_identity(user, USER_PLACEHOLDER);
        }
        if let Some(computer) = computer {
            scrubber.add_identity(computer, COMPUTER_PLACEHOLDER);
        }
        scrubber
    }

    fn add_identity(&mut self, name: &str, placeholder: &'static str) {
        let name = name.trim();
        if name_is_long_enough(name)
            && !self
                .identities
                .iter()
                .any(|(known, _)| known.eq_ignore_ascii_case(name))
        {
            self.identities.push((name.to_owned(), placeholder));
            // 长的在前
            self.identities
                .sort_by_key(|(known, _)| std::cmp::Reverse(known.len()));
        }
    }

    /// 登记一个私密串（打开过的文档的路径、文件名）：以后写日志时，它出现在任何地方都换成 `<文件名>`。
    /// 太短的不登记。
    pub fn add_secret(&self, secret: &str) {
        let secret = secret.trim();
        if !name_is_long_enough(secret) {
            return;
        }
        if let Ok(mut secrets) = self.secrets.write()
            && !secrets
                .iter()
                .any(|known| known.eq_ignore_ascii_case(secret))
        {
            secrets.push(secret.to_owned());
            secrets.sort_by_key(|known| std::cmp::Reverse(known.len()));
        }
    }

    /// 登记一个文档路径：整条路径、文件名、不带扩展名的文件名（够长的话）都算私密串。
    pub fn add_private_path(&self, path: &Path) {
        if let Some(full) = path.to_str() {
            self.add_secret(full);
        }
        if let Some(name) = path.file_name().and_then(|name| name.to_str()) {
            self.add_secret(name);
        }
        if let Some(stem) = path.file_stem().and_then(|stem| stem.to_str()) {
            self.add_secret(stem);
        }
    }

    /// 换掉一行文字里不该留下的东西。没有要换的就原样返回（不分配）。
    pub fn scrub<'a>(&self, text: &'a str) -> Cow<'a, str> {
        let mut current: Cow<'a, str> = Cow::Borrowed(text);
        if let Some(replaced) = replace_paths(&current) {
            current = Cow::Owned(replaced);
        }
        if let Some(replaced) = replace_sids(&current) {
            current = Cow::Owned(replaced);
        }
        if let Ok(secrets) = self.secrets.read() {
            for secret in secrets.iter() {
                if let Some(replaced) = replace_name(&current, secret, NAME_PLACEHOLDER) {
                    current = Cow::Owned(replaced);
                }
            }
        }
        for (name, placeholder) in &self.identities {
            if let Some(replaced) = replace_name(&current, name, placeholder) {
                current = Cow::Owned(replaced);
            }
        }
        current
    }
}

/// 整个进程共用的那一个：认这台电脑的名字，登记过的私密串都在里面。
pub fn global() -> &'static Scrubber {
    static GLOBAL: OnceLock<Scrubber> = OnceLock::new();
    GLOBAL.get_or_init(Scrubber::for_this_machine)
}

/// 记下一个文档的路径，以后日志里出现它的路径、文件名都会被换掉。
pub fn note_private_path(path: &Path) {
    global().add_private_path(path);
}

fn name_is_long_enough(name: &str) -> bool {
    if name.is_ascii() {
        name.len() >= MIN_ASCII_NAME
    } else {
        name.chars().count() >= MIN_WIDE_NAME
    }
}

// ---------------------------------------------------------------------------------------------
// 名字（用户名、电脑名、私密串）

/// 把 `text` 里的 `needle` 换成 `replacement`（ASCII 字母不分大小写）。没有可换的返回 `None`。
/// 纯 ASCII 字母数字的名字要求前后不是字母数字：用户名 `bob` 不会把 `bobcat` 换掉一半。
fn replace_name(text: &str, needle: &str, replacement: &str) -> Option<String> {
    if needle.is_empty() || text.len() < needle.len() {
        return None;
    }
    let boundary = needle.bytes().all(|b| b.is_ascii_alphanumeric());
    let folded_text = text.to_ascii_lowercase();
    let folded_needle = needle.to_ascii_lowercase();
    let mut out = String::new();
    let mut copied = 0;
    let mut from = 0;
    while let Some(found) = folded_text[from..].find(&folded_needle) {
        let start = from + found;
        let end = start + folded_needle.len();
        from = end;
        if boundary {
            let before = text[..start].chars().next_back();
            let after = text[end..].chars().next();
            if before.is_some_and(char::is_alphanumeric) || after.is_some_and(char::is_alphanumeric)
            {
                continue;
            }
        }
        out.push_str(&text[copied..start]);
        out.push_str(replacement);
        copied = end;
    }
    if copied == 0 && out.is_empty() {
        return None;
    }
    out.push_str(&text[copied..]);
    Some(out)
}

// ---------------------------------------------------------------------------------------------
// SID

/// `S-1-5-21-…` 这样的 SID（带域或电脑标识的，至少五段数字）换成 `<SID>`。没有可换的返回 `None`。
fn replace_sids(text: &str) -> Option<String> {
    if !text.contains("S-1-") {
        return None;
    }
    let mut out = String::new();
    let mut copied = 0;
    let mut from = 0;
    while let Some(found) = text[from..].find("S-1-") {
        let start = from + found;
        let after_prefix = start + 4;
        let end = after_prefix
            + text[after_prefix..]
                .bytes()
                .take_while(|b| b.is_ascii_digit() || *b == b'-')
                .count();
        from = end.max(after_prefix);
        let standalone = text[..start]
            .chars()
            .next_back()
            .is_none_or(|c| !c.is_ascii_alphanumeric());
        let parts = text[after_prefix..end]
            .split('-')
            .filter(|part| !part.is_empty())
            .count();
        if standalone && parts >= 5 {
            out.push_str(&text[copied..start]);
            out.push_str(SID_PLACEHOLDER);
            copied = end;
        }
    }
    if copied == 0 {
        return None;
    }
    out.push_str(&text[copied..]);
    Some(out)
}

// ---------------------------------------------------------------------------------------------
// 路径

/// 路径是怎么开头的。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Start {
    /// `C:\`、`C:/`
    Drive,
    /// `\\服务器\`、`\\?\`、`\\.\`
    Unc,
    /// `file://`
    FileUrl,
}

/// 把文字里的路径换成 `<路径>`（有扩展名的留着扩展名）。
pub fn scrub_paths(text: &str) -> Cow<'_, str> {
    replace_paths(text).map_or(Cow::Borrowed(text), Cow::Owned)
}

/// 同 [`scrub_paths`]，没有可换的返回 `None`。
fn replace_paths(text: &str) -> Option<String> {
    if !(text.contains(":\\") || text.contains(":/") || text.contains("\\\\")) {
        return None;
    }
    let mut out = String::new();
    let mut copied = 0;
    let mut at = 0;
    while at < text.len() {
        let Some(kind) = path_start(text, at) else {
            at += text[at..].chars().next().map_or(1, char::len_utf8);
            continue;
        };
        let quote = text[..at].chars().next_back().and_then(closing_quote);
        let end = path_end(text, at, kind, quote);
        let placeholder = path_placeholder(&text[at..end]);
        out.push_str(&text[copied..at]);
        out.push_str(&placeholder);
        copied = end;
        at = if end > at {
            end
        } else {
            at + text[at..].chars().next().map_or(1, char::len_utf8)
        };
    }
    if copied == 0 {
        return None;
    }
    out.push_str(&text[copied..]);
    Some(out)
}

/// `at` 处是不是一条路径的开头。
fn path_start(text: &str, at: usize) -> Option<Start> {
    let bytes = text.as_bytes();
    let rest = &bytes[at..];
    let word_before = text[..at]
        .chars()
        .next_back()
        .is_some_and(|c| c.is_ascii_alphanumeric() || c == '_');
    if rest.len() >= 3
        && rest[0].is_ascii_alphabetic()
        && rest[1] == b':'
        && matches!(rest[2], b'\\' | b'/')
        && !word_before
    {
        return Some(Start::Drive);
    }
    if rest.len() >= 3
        && rest[0] == b'\\'
        && rest[1] == b'\\'
        && !matches!(rest[2], b'\\' | b' ' | b'\t' | b'"' | b'\'')
        && !text[..at].ends_with('\\')
    {
        return Some(Start::Unc);
    }
    if rest.len() >= 7 && rest[..7].eq_ignore_ascii_case(b"file://") && !word_before {
        return Some(Start::FileUrl);
    }
    None
}

/// 引号的另一半。
fn closing_quote(open: char) -> Option<char> {
    Some(match open {
        '"' => '"',
        '\'' => '\'',
        '`' => '`',
        '“' => '”',
        '‘' => '’',
        '「' => '」',
        '『' => '』',
        '《' => '》',
        _ => return None,
    })
}

/// 路径从 `at` 开始，到哪里为止（不含）。
fn path_end(text: &str, at: usize, kind: Start, quote: Option<char>) -> usize {
    let prefix_end = prefix_len(text, at, kind) + at;
    if let Some(close) = quote
        && let Some(end) = quoted_end(text, prefix_end, close)
    {
        return end;
    }
    let mut end = run_end(text, prefix_end);
    // 路径里有空格的话，看后面的词是不是还是这个路径
    while let Some(more) = continues_after_space(text, end) {
        end = run_end(text, more).max(more);
    }
    trim_tail(text, prefix_end, end)
}

/// 开头那一截（`C:`、`\\?\C:`、`\\server`、`file:///C:`）有多长。路径的正文从它后面起算。
fn prefix_len(text: &str, at: usize, kind: Start) -> usize {
    let rest = &text[at..];
    let bytes = rest.as_bytes();
    match kind {
        Start::Drive => 2,
        Start::Unc => {
            // `\\?\`、`\\.\` 后面可以直接跟盘符
            if bytes.len() >= 4 && matches!(bytes[2], b'?' | b'.') && bytes[3] == b'\\' {
                if bytes.len() >= 6 && bytes[4].is_ascii_alphabetic() && bytes[5] == b':' {
                    6
                } else {
                    4
                }
            } else {
                2
            }
        }
        Start::FileUrl => {
            let mut len = 7;
            if bytes.get(len) == Some(&b'/') {
                len += 1;
            }
            if bytes.len() > len + 1 && bytes[len].is_ascii_alphabetic() && bytes[len + 1] == b':' {
                len += 2;
            }
            len
        }
    }
}

/// 引号里的路径：从 `from` 找收尾的引号，找不到返回 `None`。`"` 和成对的中文引号、书名号不会出现在路径里，
/// 找到的第一个就是收尾。撇号和反引号有可能是文件名的一部分（`John's Files`）：它们后面要是一个词的边界
/// （行尾、空白、标点、中文）才算收尾。
fn quoted_end(text: &str, from: usize, close: char) -> Option<usize> {
    let strict = matches!(close, '\'' | '`');
    let mut candidate = from;
    while let Some(found) = text[candidate..].find(close) {
        let at = candidate + found;
        let after = text[at + close.len_utf8()..].chars().next();
        let boundary =
            after.is_none_or(|c| c.is_whitespace() || is_boundary_punctuation(c) || !c.is_ascii());
        if !strict || boundary {
            return Some(at);
        }
        candidate = at + close.len_utf8();
    }
    None
}

fn is_boundary_punctuation(c: char) -> bool {
    matches!(
        c,
        ',' | '.'
            | ';'
            | ':'
            | '!'
            | '?'
            | ')'
            | ']'
            | '}'
            | '>'
            | '，'
            | '。'
            | '；'
            | '：'
            | '！'
            | '？'
            | '、'
            | '）'
            | '】'
            | '》'
            | '」'
            | '』'
    )
}

/// 一段连续的路径字符到哪里为止：空白、文件名里不许有的字符、中文的句读、引号、没有配对的右括号都会截断。
fn run_end(text: &str, from: usize) -> usize {
    let mut depth = 0usize;
    let mut chars = text[from..].char_indices().peekable();
    while let Some((offset, c)) = chars.next() {
        let here = from + offset;
        let next = chars.peek().map(|&(_, next)| next);
        let stop = match c {
            c if c.is_whitespace() || c.is_control() => true,
            '"' | '<' | '>' | '|' | '*' | '?' | ':' => true,
            '“' | '”' | '‘' | '’' | '「' | '」' | '『' | '』' | '《' | '》' => true,
            '，' | '。' | '；' | '：' | '！' | '？' | '、' => true,
            // 逗号、分号、撇号、反引号：后面是空白或行尾才是断句，`A,B.pdf`、`John's` 是名字的一部分
            ',' | ';' | '\'' | '`' => next.is_none_or(|n| n.is_whitespace()),
            '(' | '[' | '{' | '（' | '【' => {
                depth += 1;
                false
            }
            ')' | ']' | '}' | '）' | '】' => {
                if depth == 0 {
                    true
                } else {
                    depth -= 1;
                    false
                }
            }
            _ => false,
        };
        if stop {
            return here;
        }
    }
    text.len()
}

/// `end` 处是一个空格的话：后面的词还算不算这个路径。算的话返回继续的位置（那几个词之后）。
///
/// 路径里的空格没有办法确切地认出来，按这几条判断，宁可多换也不留尾巴：
/// - 后面的词里有 `\` 或 `/`：是路径的下一级，算；
/// - 路径到这里还没有扩展名，后面几个词里有一个以扩展名结尾（`提单 1.pdf`）：算，连前面的词一起；
/// - 路径已经以扩展名结尾了，后面的词没有分隔符：不算（`D:\a.pdf 失败`）。
fn continues_after_space(text: &str, end: usize) -> Option<usize> {
    if !text[end..].starts_with([' ', '\u{3000}']) {
        return None;
    }
    let done = has_extension(&text[..end]);
    let mut cursor = end;
    let mut words = 0;
    while words < LOOKAHEAD_WORDS {
        let spaces = text[cursor..]
            .chars()
            .take_while(|c| matches!(c, ' ' | '\u{3000}'))
            .map(char::len_utf8)
            .sum::<usize>();
        let start = cursor + spaces;
        if spaces == 0 && words > 0 {
            break;
        }
        let word_len = word_len(&text[start..]);
        if word_len == 0 {
            return None;
        }
        let word_end = start + word_len;
        let word = &text[start..word_end];
        // `Shanghai.pdf:` 这样的词，末尾的标点不算
        let core = word.trim_end_matches(['.', ',', ';', ':', '!', '?']);
        if core.contains(['\\', '/']) {
            return Some(word_end);
        }
        if core.contains([
            '，', '。', '；', '：', '！', '？', '、', '"', '<', '>', '|', '*', ':',
        ]) {
            return None;
        }
        if !done && has_extension(core) {
            return Some(word_end);
        }
        if done {
            return None;
        }
        cursor = word_end;
        words += 1;
    }
    None
}

/// 到下一个空白为止的一个词有多长。
fn word_len(text: &str) -> usize {
    text.char_indices()
        .find(|&(_, c)| c.is_whitespace())
        .map_or(text.len(), |(at, _)| at)
}

/// 去掉路径末尾不属于它的标点（句号、逗号、冒号、叹号）。`floor` 之前的不动。
fn trim_tail(text: &str, floor: usize, end: usize) -> usize {
    let mut end = end;
    while end > floor {
        let Some(last) = text[..end].chars().next_back() else {
            break;
        };
        if matches!(last, '.' | ',' | ';' | ':' | '!' | '?' | ' ' | '\u{3000}') {
            end -= last.len_utf8();
        } else {
            break;
        }
    }
    end
}

/// 最后一级是不是以像样的扩展名结尾：一个点，后面 1–12 个字母数字，其中至少有一个字母（`v1.2` 不是），
/// 点前面还有东西。
fn has_extension(path: &str) -> bool {
    extension_of(path).is_some()
}

/// 路径最后一级的扩展名（不含点）。
fn extension_of(path: &str) -> Option<&str> {
    let last = path.rsplit(['\\', '/']).next()?;
    let last = last.trim_end_matches(['.', ',', ';', ':', '!', ')', ']']);
    let dot = last.rfind('.')?;
    let ext = &last[dot + 1..];
    let plausible = dot > 0
        && !ext.is_empty()
        && ext.len() <= MAX_EXTENSION
        && ext.bytes().all(|b| b.is_ascii_alphanumeric())
        && ext.bytes().any(|b| b.is_ascii_alphabetic());
    plausible.then_some(ext)
}

/// 路径换成什么：`<路径>`，有扩展名时加上 `.扩展名`。
fn path_placeholder(path: &str) -> String {
    match extension_of(path) {
        Some(ext) => format!("{PATH_PLACEHOLDER}.{}", ext.to_ascii_lowercase()),
        None => PATH_PLACEHOLDER.to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scrub(text: &str) -> String {
        Scrubber::new().scrub(text).into_owned()
    }

    #[test]
    fn a_plain_drive_path_becomes_a_placeholder_with_its_extension() {
        assert_eq!(scrub(r"写 D:\客户\提单.pdf 失败"), "写 <路径>.pdf 失败");
        assert_eq!(scrub(r"C:\Users\admin\a.PDF"), "<路径>.pdf");
        assert_eq!(scrub("C:/Users/admin/a.pdf"), "<路径>.pdf");
        assert_eq!(scrub(r"目录 D:\客户\2026\ 不存在"), "目录 <路径> 不存在");
    }

    #[test]
    fn chinese_paths_and_chinese_punctuation_are_handled() {
        assert_eq!(
            scrub(r"打不开 D:\客户甲\上海分公司\提单-八月.pdf，已跳过"),
            "打不开 <路径>.pdf，已跳过"
        );
        assert_eq!(
            scrub(r"文件（D:\客户甲\提单.pdf）打不开"),
            "文件（<路径>.pdf）打不开"
        );
        assert_eq!(
            scrub(r"写 E:\货代\报关单.xlsx：拒绝访问"),
            "写 <路径>.xlsx：拒绝访问"
        );
    }

    #[test]
    fn paths_with_spaces_inside_quotes_are_replaced_as_a_whole() {
        assert_eq!(
            scrub(r#"打开 "C:\Program Files\My Docs\客户 A 提单 1.pdf" 失败"#),
            r#"打开 "<路径>.pdf" 失败"#
        );
        assert_eq!(
            scrub(r"读不到 'D:\Bill of Lading\ACME Corp.pdf'。"),
            "读不到 '<路径>.pdf'。"
        );
        assert_eq!(
            scrub("找不到“E:\\新建 文件夹\\报价 单.xls”这个文件"),
            "找不到“<路径>.xls”这个文件"
        );
        assert_eq!(
            scrub("无法读取「D:\\客户 甲\\a b.pdf」"),
            "无法读取「<路径>.pdf」"
        );
        assert_eq!(scrub("path=`C:\\a b\\c d.txt`"), "path=`<路径>.txt`");
        // 路径里的撇号不算收尾的引号
        assert_eq!(
            scrub(r"读 'D:\John's Files\a b.pdf' 失败"),
            "读 '<路径>.pdf' 失败"
        );
    }

    #[test]
    fn unquoted_paths_with_spaces_do_not_leave_a_tail() {
        for (input, expected) in [
            (r"写 D:\客户\提单 1.pdf 失败", "写 <路径>.pdf 失败"),
            (r"写 D:\客户\a b c.pdf 失败", "写 <路径>.pdf 失败"),
            (r"写 D:\客户 甲\提单.pdf 失败", "写 <路径>.pdf 失败"),
            (r"写 D:\v1.2 beta\x.pdf 失败", "写 <路径>.pdf 失败"),
            (
                r"D:\Bill of Lading ACME Corp Shanghai.pdf: access denied",
                "<路径>.pdf: access denied",
            ),
        ] {
            assert_eq!(scrub(input), expected, "{input}");
        }
        // 已经以扩展名结尾的路径，后面的话留着
        assert_eq!(
            scrub(r"D:\a\b.pdf 失败 (os error 5)"),
            "<路径>.pdf 失败 (os error 5)"
        );
        // 没有扩展名的目录，后面的话留着
        assert_eq!(
            scrub(r"建不了 D:\客户\新建文件夹 失败"),
            "建不了 <路径> 失败"
        );
    }

    #[test]
    fn a_line_can_hold_several_paths() {
        assert_eq!(
            scrub(
                r"复制 C:\a\1.pdf 到 D:\b c\2.pdf 失败，又读 \\srv\share\x.pdf 和 file:///C:/z%20z/3.pdf"
            ),
            "复制 <路径>.pdf 到 <路径>.pdf 失败，又读 <路径>.pdf 和 <路径>.pdf"
        );
        assert_eq!(
            scrub(r#"["C:\x\a.pdf", "D:\y y\b.pdf"]"#),
            r#"["<路径>.pdf", "<路径>.pdf"]"#
        );
        assert_eq!(scrub(r"C:\a.pdf, D:\b.pdf"), "<路径>.pdf, <路径>.pdf");
    }

    #[test]
    fn network_and_verbatim_paths_are_replaced() {
        assert_eq!(
            scrub(r"读 \\FILESERVER\客户\提单.pdf 失败"),
            "读 <路径>.pdf 失败"
        );
        assert_eq!(
            scrub(r"\\?\C:\Users\admin\x.dll 加载失败"),
            "<路径>.dll 加载失败"
        );
        assert_eq!(
            scrub(r"管道 \\.\pipe\magpdf-1234-abcd 连不上"),
            "管道 <路径> 连不上"
        );
        assert_eq!(
            scrub("file:///C:/Users/admin/%E5%AE%A2%E6%88%B7.pdf"),
            "<路径>.pdf"
        );
        assert_eq!(scrub("FILE:///D:/a/b.PDF"), "<路径>.pdf");
    }

    #[test]
    fn debug_formatted_paths_are_replaced() {
        assert_eq!(
            scrub(r#"Os { path: "C:\\Users\\admin\\客户 甲\\a.pdf", code: 5 }"#),
            r#"Os { path: "<路径>.pdf", code: 5 }"#
        );
    }

    #[test]
    fn ordinary_text_is_left_alone() {
        for text in [
            "引擎启动 pid=1234 restored=0",
            "https://example.com/a/b.pdf 不是本地路径",
            "时间 10:30:15 开始",
            "比例 3:1，版本 v1.2",
            "文件名 a.pdf 没有目录",
            r"相对路径 src\server.rs:12 不动",
        ] {
            assert_eq!(scrub(text), text);
        }
        // 没有要换的不分配
        assert!(matches!(
            Scrubber::new().scrub("引擎启动"),
            Cow::Borrowed(_)
        ));
    }

    #[test]
    fn scrubbing_twice_changes_nothing_more() {
        let once = scrub(r#"写 "D:\客户 甲\提单 1.pdf" 和 E:\x\y.txt 失败"#);
        assert_eq!(scrub(&once), once);
    }

    #[test]
    fn user_and_computer_names_are_replaced_anywhere() {
        let scrubber = Scrubber::with_names(Some("zhangsan"), Some("JACK-PC"));
        assert_eq!(
            scrubber.scrub("用户 ZhangSan 在 jack-pc 上登录"),
            "用户 <用户名> 在 <电脑名> 上登录"
        );
        // 名字是别的词的一部分时不换
        assert_eq!(scrubber.scrub("zhangsans 不是他"), "zhangsans 不是他");
        // 路径里的用户名随路径一起没了
        assert_eq!(
            scrubber.scrub(r"C:\Users\zhangsan\AppData\Local\MagPDF\a.log"),
            "<路径>.log"
        );
        // 太短的名字不换，免得把正常的字也换掉
        let short = Scrubber::with_names(Some("ab"), None);
        assert_eq!(short.scrub("about"), "about");
    }

    #[test]
    fn chinese_user_names_are_replaced_inside_sentences() {
        let scrubber = Scrubber::with_names(Some("张三"), None);
        assert_eq!(scrubber.scrub("用户张三的文档"), "用户<用户名>的文档");
    }

    #[test]
    fn sids_are_replaced_but_short_well_known_ones_are_kept() {
        let scrubber = Scrubber::new();
        assert_eq!(
            scrubber.scrub("账户 S-1-5-21-1111111111-2222222222-3333333333-1001 的令牌"),
            "账户 <SID> 的令牌"
        );
        assert_eq!(scrubber.scrub("系统账户 S-1-5-18"), "系统账户 S-1-5-18");
    }

    #[test]
    fn private_names_are_replaced_even_without_a_path() {
        let scrubber = Scrubber::new();
        scrubber.add_private_path(Path::new(r"D:\客户甲\提单-ZXQ7731.pdf"));
        assert_eq!(
            scrubber.scrub("文档 提单-ZXQ7731.pdf 保存失败"),
            "文档 <文件名> 保存失败"
        );
        assert_eq!(
            scrubber.scrub("文档 提单-zxq7731 保存失败"),
            "文档 <文件名> 保存失败"
        );
        // 太短的不登记：文件名 a.pdf 够长，它的主名 a 不够
        scrubber.add_private_path(Path::new(r"D:\x\a.pdf"));
        assert_eq!(scrubber.scrub("a.pdf"), "<文件名>");
        assert_eq!(scrubber.scrub("a 文件"), "a 文件");
    }
}
