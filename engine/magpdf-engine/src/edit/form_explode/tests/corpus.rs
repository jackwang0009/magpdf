//! 仓库语料（`tests/corpus/synthetic`）：每一份的第 0 页包成一个 Form 放在新文档的第 0 页上，再拆。
//! 每一份要么拆开、存出来重开后画面一致、颜色空间没被换，要么被拒绝、文档什么都没变。不许出现“拆了但走样”。

use std::collections::BTreeMap;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::PathBuf;

use magpdf_content::content::Content;
use magpdf_content::map::{DocResources, map_content};

use super::*;

fn corpus_files() -> Vec<PathBuf> {
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../tests/corpus/synthetic");
    let mut files: Vec<PathBuf> = std::fs::read_dir(&dir)
        .unwrap_or_else(|error| panic!("读不了语料目录 {}：{error}", dir.display()))
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "pdf"))
        .collect();
    files.sort();
    files
}

/// 包出来的文档第 0 页上那个 Form 里的各个对象，在“页面上 `Do` 那一刻填充色、描边色都是 RGB”这个前提下画它们用的颜色空间
/// （独立于引擎里的分析：只读 Form 的内容流，前面加一段 RGB 颜色设置）。读不下去时是 `None`。
pub(super) fn form_spaces(wrapped: &[u8]) -> Option<Vec<(Option<String>, Option<String>)>> {
    let pdf = PdfDocument::load(wrapped.to_vec()).ok()?;
    let info = walk_pages(&pdf).into_iter().next().flatten()?;
    let holder = pdf
        .deref(info.resources.as_ref()?.get(b"XObject")?)?
        .as_dict()?
        .clone();
    let (_, value) = holder.iter().next()?;
    let PdfObject::Stream(stream) = pdf.deref(value)? else {
        return None;
    };
    let resources = pdf
        .deref(stream.dict.get(b"Resources")?)?
        .as_dict()?
        .clone();
    let (data, complete) = pdf.decode_stream_checked(&stream);
    if !complete {
        return None;
    }
    let mut bytes = b"0 0 0 rg 0 0 0 RG\n".to_vec();
    bytes.extend_from_slice(&data);
    let map = map_content(
        Content::from_single(0, bytes),
        &DocResources::new(&pdf, Some(resources)),
    );
    map.blocked.is_none().then(|| {
        map.objects
            .iter()
            .map(|object| {
                let (fill, stroke) = object.painted_spaces();
                (fill.map(str::to_owned), stroke.map(str::to_owned))
            })
            .collect()
    })
}

#[derive(Default)]
struct Tally {
    exploded: Vec<(String, usize)>,
    refused: Vec<(String, String)>,
    page_refused: Vec<(String, &'static str)>,
    skipped: Vec<(String, String)>,
    colors_checked: usize,
    /// 拆开之后内存里的这一页画得不对、关掉页面重新解析才对的（内存画面核对的补救，见 `form_explode` 模块说明）。
    reparsed: Vec<String>,
    /// 拆了但走样的，或者拒绝之后文档变了的：一份也不许有。
    broken: Vec<String>,
}

#[test]
fn every_corpus_page_is_exploded_faithfully_or_refused_cleanly() {
    let _guard = crate::pdfium_lock::lock();
    let lib = Library::init().expect("PDFium");
    let mut tally = Tally::default();
    let files = corpus_files();
    let file_count = files.len();
    assert!(file_count > 40, "语料目录里只有 {file_count} 份");

    for path in files {
        let name = path.file_stem().unwrap().to_string_lossy().into_owned();
        let Ok(source) = std::fs::read(&path) else {
            tally.skipped.push((name, "读不了".to_owned()));
            continue;
        };
        let wrapped = match wrap_page_as_form(&lib, &source) {
            Ok(wrapped) => wrapped,
            Err(error) => {
                tally.skipped.push((name, format!("包不成 Form：{error}")));
                continue;
            }
        };
        let Ok(doc) = Document::load_bytes(&lib, wrapped.clone(), None) else {
            tally.skipped.push((name, "包出来的文档打不开".to_owned()));
            continue;
        };
        let mut session = Session::from_document(&lib, doc);
        let found = forms(&mut session, 0);
        if found.len() != 1 {
            tally
                .skipped
                .push((name, format!("页面上有 {} 个 Form", found.len())));
            continue;
        }
        // 一份不过不耽误别的：全部跑完再一起报，好知道是个别样本还是普遍的。
        let checked = catch_unwind(AssertUnwindSafe(|| {
            let before = render(&mut session, 0);
            let snapshot = Snapshot::take(&mut session, 0);
            let reparses = REPARSES.get();
            match session.explode_form(found[0]) {
                Ok((ids, _)) => {
                    if REPARSES.get() > reparses {
                        tally.reparsed.push(name.clone());
                    }
                    assert_same_picture(
                        &before,
                        &render(&mut session, 0),
                        &format!("{name}：内存里"),
                    );
                    let full = check_saved(&lib, &mut session, 0, &before, &name);
                    // 颜色空间：和“Form 的内容在 RGB 状态下读出来的”逐个对象比。
                    if let Some(expected) = form_spaces(&wrapped) {
                        assert_eq!(
                            painted_spaces(&full, 0),
                            expected,
                            "{name}：拆开之后的颜色空间和 Form 里的不一样"
                        );
                        tally.colors_checked += 1;
                    }
                    // 撤销回到原来的样子，重做再拆开。
                    session.undo().unwrap();
                    assert_same_picture(
                        &before,
                        &render(&mut session, 0),
                        &format!("{name}：撤销"),
                    );
                    session.redo().unwrap();
                    assert_same_picture(
                        &before,
                        &render(&mut session, 0),
                        &format!("{name}：重做"),
                    );
                    tally.exploded.push((name.clone(), ids.len()));
                }
                Err(EditError::FormNotExplodable(message)) => {
                    snapshot.assert_unchanged(&mut session, 0, &format!("{name}：被拒绝之后"));
                    tally.refused.push((name.clone(), message));
                }
                Err(EditError::PageNotEditable { reason, .. }) => {
                    snapshot.assert_unchanged(&mut session, 0, &format!("{name}：页面不能改"));
                    tally.page_refused.push((name.clone(), reason));
                }
                Err(other) => panic!("{name}：没想到的错误 {other:?}"),
            }
        }));
        if let Err(panic) = checked {
            let why = panic
                .downcast_ref::<String>()
                .cloned()
                .or_else(|| panic.downcast_ref::<&str>().map(|why| (*why).to_owned()))
                .unwrap_or_default();
            tally.broken.push(format!("{name}：{why}"));
        }
    }

    // 汇总，给报告用。
    eprintln!(
        "语料 {} 份：拆开 {}，拆开这一步拒绝 {}，页面保真校验先拦下 {}，没法包成 Form 的 {}（拆开的里面独立比过颜色空间的 {} 份）",
        tally.exploded.len() + tally.refused.len() + tally.page_refused.len() + tally.skipped.len(),
        tally.exploded.len(),
        tally.refused.len(),
        tally.page_refused.len(),
        tally.skipped.len(),
        tally.colors_checked,
    );
    for (name, count) in &tally.exploded {
        eprintln!("  拆开 {name}：{count} 个对象");
    }
    let mut reasons: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    for (name, message) in &tally.refused {
        reasons.entry(message.as_str()).or_default().push(name);
    }
    for (message, names) in &reasons {
        eprintln!("  拒绝（{}）{message}：{}", names.len(), names.join("、"));
    }
    let mut verdicts: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    for (name, reason) in &tally.page_refused {
        verdicts.entry(reason).or_default().push(name);
    }
    for (reason, names) in &verdicts {
        eprintln!(
            "  页面不能改（{}）{reason}：{}",
            names.len(),
            names.join("、")
        );
    }
    for (name, why) in &tally.skipped {
        eprintln!("  跳过 {name}：{why}");
    }
    eprintln!(
        "  拆开之后内存里的画面不对、关掉页面重新解析才对的 {} 份：{}",
        tally.reparsed.len(),
        tally.reparsed.join("、")
    );
    assert!(tally.broken.is_empty(), "{}", tally.broken.join("\n"));
    assert!(!tally.exploded.is_empty(), "语料里至少要有拆得开的");
    // 每一份都有交代：拆开、拒绝、页面不能改、没法包成 Form，四样加起来就是语料的份数。
    assert_eq!(
        tally.exploded.len() + tally.refused.len() + tally.page_refused.len() + tally.skipped.len(),
        file_count,
        "有的语料既没拆开、也没被拒绝"
    );
    // 拆得开的页数不能少于这个数。默认链接的修补版把灰度、CMYK、专色、渐变、图案、字距、叠印、内联图像都写对了，
    // 语料里只有这几份被拒绝：Type3 文字（生成器写不出）、可选内容图层（图层的开关管不到摘出来的对象）、
    // 网格渐变、空页。原版 PDFium 上这个数小得多（写不好的都被拒绝），换回原版时这条会失败，是预期的。
    assert!(
        tally.exploded.len() >= MIN_EXPLODED,
        "语料里拆得开的只有 {} 份，应该不少于 {MIN_EXPLODED} 份：拒绝的是 {:?}",
        tally.exploded.len(),
        tally
            .refused
            .iter()
            .map(|(name, _)| name)
            .collect::<Vec<_>>()
    );
}

/// 修补版上语料里拆得开的页数的下限（见 [`every_corpus_page_is_exploded_faithfully_or_refused_cleanly`]）。
const MIN_EXPLODED: usize = 56;
