//! 一批真实文件上的整行改字：每页挑一行，在末尾补一个字，再撤销。平时不跑：
//!
//! ```text
//! MAGPDF_LINE_CORPUS=<目录>[;<目录>…] cargo test -p magpdf-engine --lib text_line_tests::corpus -- --ignored --nocapture
//! ```
//!
//! 目录只读：只从里面读文件，不往里写任何东西（Windows 上多个目录用 `;` 隔开，Linux 上用 `:`；`MAGPDF_LINE_ONLY=<名字里的一段>`
//! 只跑名字里带这段的文件，调试用）。每个文件在 PDFium 里
//! 打开成会话，每页（最多 [`MAX_PAGES`] 页）从前面几个文字对象里找第一个读得出一行的，在这一行末尾补一个英文字母、
//! 再补一个汉字（各一次）：补完这一行读出来是新文字，撤销之后整页的画面和改之前逐字节一样。打印各种原因（读不出一行、
//! 改不了）各有多少页，出了问题的列出来；有问题时测试失败。
//!
//! 能不能改取决于文件本身：Type3 字体、没有 Unicode 映射、页面保真校验没过（只能叠加内容）、文字压在一起这些情形，
//! 引擎老实说改不了，这里只统计，不算问题。

use std::collections::BTreeMap;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::{Path, PathBuf};

use pdfium_sys::{Bitmap, Library, ObjectKind, RenderOptions};

use crate::edit::{EditError, ObjectId, Session, TextScope};

/// 已知会让 PDFium 崩溃的文件（V14 报告），和改字无关。
const SKIP: &[&str] = &["bad_page_type.pdf"];
/// 一个文件最多看几页。
const MAX_PAGES: usize = 30;
/// 一页最多试几个文字对象（前面的读不出一行就试下一个）。
const MAX_TRIES: usize = 8;
/// 画面的长边最多多少像素。
const SHOT_SIDE: f32 = 600.0;

#[derive(Default)]
struct Stats {
    opened: usize,
    unopened: Vec<String>,
    pages: usize,
    pages_with_text: usize,
    pages_editable: usize,
    /// 读不出一行的原因（`blocked`，或者 `text.line` 出的错）→ 对象数
    unreadable: BTreeMap<String, usize>,
    /// 改字被拒绝的原因 → 次数
    refused: BTreeMap<String, usize>,
    /// 改成功了的次数
    edits: usize,
    /// 有字换了字体的次数
    substituted: usize,
    /// 一行里有几个对象 → 页数
    line_sizes: BTreeMap<usize, usize>,
    /// 改完再读一行，读到的不是新文字（不算出错：版面分析的结论可能因为多了一个字变）
    reread_differs: Vec<String>,
    problems: Vec<String>,
}

/// 一个错误归到哪一类（页码、对象号不放进去，同样的原因合在一起数）。
fn reason_of(error: &EditError) -> String {
    match error {
        EditError::PageNotEditable { reason, .. } => format!("页面只能叠加内容：{reason}"),
        EditError::Text(message) | EditError::Argument(message) => message.clone(),
        EditError::NotText(_) => "不是能直接改字的文字对象".to_owned(),
        other => other.to_string(),
    }
}

fn shot(session: &mut Session<'_>, page: usize) -> Option<Bitmap> {
    let page = session.page(page).ok()?;
    let scale = (SHOT_SIDE / page.width().max(page.height()).max(1.0)).min(2.0);
    page.render(RenderOptions {
        scale,
        ..RenderOptions::default()
    })
    .ok()
}

/// 一批对象各自的文字、字体、位置，出了问题时给人看。
fn describe(session: &mut Session<'_>, page: usize, ids: &[ObjectId]) -> String {
    let all = session.objects(page).unwrap_or_default();
    let mut parts = Vec::new();
    for &id in ids {
        let bounds = all
            .iter()
            .find(|o| o.id == id)
            .and_then(|o| o.bounds)
            .map(|b| {
                format!(
                    "[{:.1} {:.1} {:.1} {:.1}]",
                    b.left, b.bottom, b.right, b.top
                )
            });
        match session.text_info(id) {
            Ok(info) => parts.push(format!(
                "#{} {:?} {} {:.1}pt {}",
                id.0,
                info.text,
                info.font,
                info.size,
                bounds.unwrap_or_default()
            )),
            Err(error) => parts.push(format!("#{} 读不出：{error}", id.0)),
        }
    }
    parts.join(" | ")
}

fn check_page(session: &mut Session<'_>, page: usize, name: &str, stats: &mut Stats) {
    let Ok(objects) = session.objects(page) else {
        return;
    };
    stats.pages += 1;
    let texts: Vec<_> = objects
        .iter()
        .filter(|object| object.kind == ObjectKind::Text)
        .map(|object| object.id)
        .collect();
    if texts.is_empty() {
        return;
    }
    stats.pages_with_text += 1;
    let mut chosen = None;
    for &id in texts.iter().take(MAX_TRIES) {
        match session.text_line(id) {
            Ok(line) if line.blocked.is_none() => {
                chosen = Some((id, line));
                break;
            }
            Ok(line) => {
                let why = line.blocked.unwrap_or_default();
                *stats.unreadable.entry(format!("读行：{why}")).or_default() += 1;
            }
            Err(error) => {
                *stats
                    .unreadable
                    .entry(format!("读行：{}", reason_of(&error)))
                    .or_default() += 1;
            }
        }
    }
    let Some((id, line)) = chosen else {
        return;
    };
    stats.pages_editable += 1;
    *stats.line_sizes.entry(line.ids.len()).or_default() += 1;
    let Some(before) = shot(session, page) else {
        return;
    };
    let at = format!("{name} 第 {} 页", page + 1);
    let was = describe(session, page, &line.ids);
    // 整行改和只改这一个对象各做一遍
    for scope in [TextScope::Line, TextScope::Object] {
        let base = match scope {
            TextScope::Line => line.text.clone(),
            TextScope::Object => match session.text_info(id) {
                Ok(info) => info.text,
                Err(_) => continue,
            },
        };
        for suffix in ["x", "字"] {
            let wanted = format!("{base}{suffix}");
            let label = format!("{at}（{scope:?}）");
            match session.set_text_scoped(id, &wanted, scope) {
                Ok((_, outcome)) => {
                    stats.edits += 1;
                    if !outcome.substituted.is_empty() {
                        stats.substituted += 1;
                    }
                    let reread = match scope {
                        TextScope::Line => session
                            .text_line(id)
                            .map(|again| (again.text, again.blocked))
                            .map_err(|error| error.to_string()),
                        // 缺的字另成对象时，这个对象的字不全；一起读才是新文字
                        TextScope::Object => outcome
                            .ids
                            .iter()
                            .map(|&one| session.text_info(one).map(|again| again.text))
                            .collect::<Result<String, _>>()
                            .map(|text| (text, None))
                            .map_err(|error| error.to_string()),
                    };
                    match reread {
                        Ok((text, _)) if text == wanted => {}
                        Ok((text, blocked)) => {
                            let now = describe(session, page, &outcome.ids);
                            stats.reread_differs.push(format!(
                                "{label}：想要 {wanted:?}，读到 {text:?}（{blocked:?}）第 {} 级、字体 {}\n      原来：{was}\n      改后：{now}",
                                outcome.tier, outcome.font
                            ));
                        }
                        Err(error) => stats
                            .reread_differs
                            .push(format!("{label}：改完读不出：{error}")),
                    }
                    if let Err(error) = session.undo() {
                        stats.problems.push(format!("{label}：撤销失败：{error}"));
                        return;
                    }
                    match shot(session, page) {
                        Some(after) if after.bgra() == before.bgra() => {}
                        Some(_) => stats
                            .problems
                            .push(format!("{label}：补“{suffix}”再撤销之后画面变了")),
                        None => stats.problems.push(format!("{label}：撤销之后画不出来")),
                    }
                }
                Err(error) => {
                    *stats
                        .refused
                        .entry(format!("{scope:?}：{}", reason_of(&error)))
                        .or_default() += 1;
                }
            }
        }
    }
}

fn pdf_files(root: &Path) -> Vec<PathBuf> {
    let mut files = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                stack.push(path);
            } else if path
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("pdf"))
                && !SKIP
                    .iter()
                    .any(|skip| path.file_name().is_some_and(|name| name == *skip))
            {
                files.push(path);
            }
        }
    }
    files.sort();
    files
}

fn print_counts(title: &str, counts: &BTreeMap<String, usize>) {
    println!("{title}：");
    let mut sorted: Vec<_> = counts.iter().collect();
    sorted.sort_by(|a, b| b.1.cmp(a.1).then(a.0.cmp(b.0)));
    for (reason, count) in sorted {
        println!("  {count:5}  {reason}");
    }
}

#[test]
#[ignore = "要指定样本目录：MAGPDF_LINE_CORPUS"]
fn every_page_of_the_corpus_takes_a_line_edit_and_undoes_it() {
    let Some(roots) = std::env::var_os("MAGPDF_LINE_CORPUS") else {
        return;
    };
    let _guard = crate::pdfium_lock::lock();
    let lib = Library::init().expect("PDFium");
    let mut stats = Stats::default();
    // 只看名字里带这段的文件（调试用）
    let only = std::env::var("MAGPDF_LINE_ONLY").ok();
    for root in std::env::split_paths(&roots) {
        for path in pdf_files(&root) {
            let name = path
                .strip_prefix(&root)
                .unwrap_or(&path)
                .to_string_lossy()
                .into_owned();
            if only.as_deref().is_some_and(|part| !name.contains(part)) {
                continue;
            }
            // 加了密的样本用 PDFium 自己的测试里用的口令试一下
            let attempt = [None, Some("foo"), Some("bar"), Some("test"), Some("1234")]
                .into_iter()
                .find_map(|password| Session::open(&lib, &path, password).ok());
            let Some(mut session) = attempt else {
                stats.unopened.push(name);
                continue;
            };
            stats.opened += 1;
            let pages: Vec<usize> = session.pages().iter().copied().take(MAX_PAGES).collect();
            let outcome = catch_unwind(AssertUnwindSafe(|| {
                for page in pages {
                    check_page(&mut session, page, &name, &mut stats);
                }
            }));
            if outcome.is_err() {
                stats.problems.push(format!("{name}：改字的代码 panic 了"));
            }
        }
    }

    println!(
        "打开 {} 个文件（{} 个打不开），看了 {} 页，{} 页有文字，{} 页读得出一行",
        stats.opened,
        stats.unopened.len(),
        stats.pages,
        stats.pages_with_text,
        stats.pages_editable
    );
    println!(
        "补一个字再撤销：改成了 {} 次，其中有字换了字体 {} 次，被拒绝 {} 次",
        stats.edits,
        stats.substituted,
        stats.refused.values().sum::<usize>()
    );
    print_counts("读不出一行的原因（按对象数）", &stats.unreadable);
    print_counts("改字被拒绝的原因（按次数）", &stats.refused);
    println!("一行里的对象数（页数）：{:?}", stats.line_sizes);
    for line in &stats.reread_differs {
        println!("改完再读一行不一样：{line}");
    }
    println!(
        "改完再读一行不一样的共 {} 次（不算出错）",
        stats.reread_differs.len()
    );
    for problem in &stats.problems {
        println!("出问题：{problem}");
    }
    assert!(
        stats.problems.is_empty(),
        "{} 个问题，见上面",
        stats.problems.len()
    );
}
