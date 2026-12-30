//! 复制页面时带上源文件的图层设置（文档目录的 `/OCProperties`）。
//!
//! PDFium 复制页面（导入页面、几页做到一页上）只复制页面引用得到的对象：页面内容用到的可选内容组（OCG）跟着过去了，记着哪些组默认关着、
//! 只在屏幕上显示还是只打印的 `/OCProperties` 写在文档目录里，不过去——原来看不见的内容在结果里看得见、打得出来。
//! 分两步补上：
//!
//! 1. 复制之前 [`mark`]：给每个组记上自己的对象号（组字典里的私有键 `/MagSrc`，PDFium 复制字典时原样带着）；
//! 2. 复制之后 [`restore`]：照记号认出结果里的每个组是源文件的哪一个，把源文件的 `/OCProperties` 照抄进结果的目录。
//!
//! 一个源组复制出好几份（批量生成分批导入、一页一页导入）时并成号最小的那一份：各处引用都改指它，在阅读器的图层
//! 面板里一开一关还是管到全部内容。结果里没有的组从各个数组里去掉。组字典自己的 `/Usage` 本来就跟着字典走。
//!
//! 套打底图、不打印的内容另由 [`super::overlay::register`]、[`super::noprint`] 登记，它们认得这里照抄过去的组、不
//! 重复登记，所以 [`restore`] 要在它们之前做。只有这两种我们自己的组时用不着照抄（[`has_foreign_layers`]）。

use std::cell::Cell;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use super::closure::{remap, remap_dict};
use super::noprint;
use super::object::{PdfDict, PdfObject};
use super::overlay::{self, array_at, catalog};
use super::reader::PdfDocument;
use super::writer::{IncrementalWriter, WriteError};
use crate::rewrite::reachable_objects;

/// 组字典里记源对象号的私有键。
const SOURCE: &[u8] = b"MagSrc";

/// `/OCProperties` 里数组、字典、间接引用最多套几层（正常不过三四层），再深的当作没有。
const MAX_DEPTH: usize = 16;

/// 照抄 `/OCProperties` 最多走多少个值（几千个图层的工程图也只有几万个）：防着故意做出来的、展开起来没完的引用。
const MAX_VALUES: usize = 1_000_000;

/// 带不过图层设置的原因。
#[derive(Debug, thiserror::Error)]
pub enum LayerCarryError {
    #[error("读图层设置时文件读不了：{0}")]
    Read(#[from] super::Error),
    #[error("加了密的文件带不过图层设置")]
    Encrypted,
    #[error("图层设置太大，照抄不过去")]
    TooLarge,
    #[error("文件没有文档目录")]
    NoCatalog,
    #[error("结果里已经有图层设置，不能再照抄一份")]
    AlreadySet,
    #[error(transparent)]
    Write(#[from] WriteError),
}

/// 图层设置里有没有别的软件做的组：既不是套打底图（[`super::overlay`]），也不是不打印（[`super::noprint`]）那一个。
/// 只有我们自己的组时用不着照抄图层设置：写出文件的每条路本来就登记它们。加了密的文件里字符串是密文，认不出套打
/// 底图的身份，要看去掉加密的那一份。
pub fn has_foreign_layers(doc: &PdfDocument) -> bool {
    properties(doc).is_some_and(|properties| any_foreign(doc, &groups(doc, &properties)))
}

fn any_foreign(doc: &PdfDocument, groups: &BTreeSet<u32>) -> bool {
    groups.iter().any(|&number| {
        doc.object(number).is_some_and(|object| {
            object.as_dict().is_some_and(|dict| {
                !overlay::is_backdrop_group(doc, &object) && !noprint::is_group(doc, dict)
            })
        })
    })
}

/// 给 `bytes` 的图层设置里提到的每个可选内容组记上对象号，返回追加了一节增量更新的文件，照它复制页面、再
/// [`restore`]。没有别的软件做的图层（[`has_foreign_layers`]，绝大多数文件）时返回 `None`：照原样复制就行。
pub fn mark(bytes: &Arc<Vec<u8>>) -> Result<Option<Arc<Vec<u8>>>, LayerCarryError> {
    let doc = PdfDocument::load_shared(Arc::clone(bytes))?;
    let Some(properties) = properties(&doc) else {
        return Ok(None);
    };
    let groups = groups(&doc, &properties);
    if !any_foreign(&doc, &groups) {
        return Ok(None);
    }
    // 追加的对象是明文的，加密文件里写不进去
    if doc.encrypt.is_some() {
        return Err(LayerCarryError::Encrypted);
    }
    let mut writer = IncrementalWriter::new(&doc);
    for number in groups {
        if let Some(PdfObject::Dict(mut group)) = doc.object(number) {
            group.set(SOURCE, PdfObject::Int(i64::from(number)));
            writer.replace(number, PdfObject::Dict(group))?;
        }
    }
    Ok(Some(Arc::new(writer.finish()?)))
}

/// `copied` 是照 `marked`（[`mark`] 给的那一份）复制页面得到的文件：把源文件的图层设置照抄进它的目录，同一个组的
/// 几份并成一份，去掉记号，返回追加了一节增量更新的文件。结果里一个带记号的组都没有（复制过去的页没用到图层）时
/// 原样返回 `copied`。
pub fn restore(copied: Vec<u8>, marked: &Arc<Vec<u8>>) -> Result<Vec<u8>, LayerCarryError> {
    let copied = Arc::new(copied);
    let out = PdfDocument::load_shared(Arc::clone(&copied))?;
    let reachable = reachable_objects(&out);
    // 源组号 → 结果里留下的那一份；多出来的份 → 留下的那一份
    let mut copies: BTreeMap<u32, u32> = BTreeMap::new();
    let mut extra: BTreeMap<u32, u32> = BTreeMap::new();
    // 留下的那几份，记号已经去掉
    let mut kept: BTreeMap<u32, PdfDict> = BTreeMap::new();
    for &number in &reachable {
        let Some(PdfObject::Dict(mut group)) = out.object(number) else {
            continue;
        };
        let Some(Ok(source)) = group
            .get(SOURCE)
            .and_then(PdfObject::as_int)
            .map(u32::try_from)
        else {
            continue;
        };
        match copies.get(&source) {
            Some(&first) => {
                extra.insert(number, first);
            }
            None => {
                copies.insert(source, number);
                group.remove(SOURCE);
                kept.insert(number, group);
            }
        }
    }
    if copies.is_empty() {
        drop(out);
        return Ok(Arc::unwrap_or_clone(copied));
    }

    let source = PdfDocument::load_shared(Arc::clone(marked))?;
    let translation = Translation {
        source: &source,
        copies: &copies,
        left: Cell::new(MAX_VALUES),
    };
    let properties = properties(&source).unwrap_or_default();
    let properties = translation.dict(&properties, 0);
    if translation.left.get() == 0 {
        return Err(LayerCarryError::TooLarge);
    }
    let (root, catalog) = catalog(&out).ok_or(LayerCarryError::NoCatalog)?;
    if catalog.get(b"OCProperties").is_some() {
        return Err(LayerCarryError::AlreadySet);
    }

    let merge = |number: u32| extra.get(&number).copied();
    let mut writer = IncrementalWriter::new(&out);
    for &number in &reachable {
        if number == root || extra.contains_key(&number) {
            continue;
        }
        if let Some(group) = kept.remove(&number) {
            writer.replace(number, remap(&PdfObject::Dict(group), &merge))?;
        } else if !extra.is_empty()
            && let Some(object) = out.object(number)
        {
            let changed = remap(&object, &merge);
            if changed != object {
                writer.replace(number, changed)?;
            }
        }
    }
    let mut catalog = remap_dict(&catalog, &merge);
    catalog.set(b"OCProperties", PdfObject::Dict(properties));
    writer.replace(root, PdfObject::Dict(catalog))?;
    Ok(writer.finish()?)
}

/// 文档目录的 `/OCProperties`。
fn properties(doc: &PdfDocument) -> Option<PdfDict> {
    let (_, catalog) = catalog(doc)?;
    doc.resolve(catalog.get(b"OCProperties"))?
        .as_dict()
        .cloned()
}

/// 图层设置里提到的组：`/OCGs` 列着的，和别处引用到、写着 `/Type /OCG` 的。
fn groups(doc: &PdfDocument, properties: &PdfDict) -> BTreeSet<u32> {
    let mut found: BTreeSet<u32> = array_at(doc, properties, b"OCGs")
        .iter()
        .filter_map(|item| item.as_ref().map(|(number, _)| number))
        .collect();
    let mut seen = BTreeSet::new();
    let mut pending: Vec<PdfObject> = properties.iter().map(|(_, value)| value.clone()).collect();
    while let Some(object) = pending.pop() {
        match object {
            PdfObject::Ref(number, _) if seen.insert(number) => {
                let Some(target) = doc.object(number) else {
                    continue;
                };
                let is_group = target.as_dict().is_some_and(|dict| {
                    doc.resolve(dict.get(b"Type"))
                        .is_some_and(|kind| kind.as_name() == Some(b"OCG".as_slice()))
                });
                if is_group {
                    found.insert(number);
                } else {
                    pending.push(target);
                }
            }
            PdfObject::Array(items) => pending.extend(items),
            PdfObject::Dict(dict) => pending.extend(dict.iter().map(|(_, value)| value.clone())),
            _ => {}
        }
    }
    found
}

/// 照抄源文件的图层设置：指向组的引用换成结果里那一份的（结果里没有的组去掉），别的间接对象就地展开。
struct Translation<'a> {
    source: &'a PdfDocument,
    /// 源组号 → 结果里的组号。
    copies: &'a BTreeMap<u32, u32>,
    /// 还能走多少个值；用完了当作没抄完。
    left: Cell<usize>,
}

impl Translation<'_> {
    /// `value` 照抄过去是什么；去掉的（结果里没有的组、太深的、流）返回 `None`。`prune`：在 `/Order`、`/RBGroups`
    /// 里面，一个组都不剩的子数组（连同小标题）也去掉。
    fn value(&self, value: &PdfObject, prune: bool, depth: usize) -> Option<PdfObject> {
        let left = self.left.get();
        if depth > MAX_DEPTH || left == 0 {
            return None;
        }
        self.left.set(left - 1);
        match value {
            PdfObject::Ref(number, _) => {
                let target = self.source.object(*number)?;
                if target
                    .as_dict()
                    .is_some_and(|dict| dict.get(SOURCE).is_some())
                {
                    return self.copies.get(number).map(|&copy| PdfObject::Ref(copy, 0));
                }
                self.value(&target, prune, depth + 1)
            }
            PdfObject::Array(items) => Some(PdfObject::Array(
                items
                    .iter()
                    .filter_map(|item| self.value(item, prune, depth + 1))
                    .filter(|item| !emptied(item, prune))
                    .collect(),
            )),
            PdfObject::Dict(dict) => Some(PdfObject::Dict(self.dict(dict, depth))),
            PdfObject::Stream(_) => None,
            other => Some(other.clone()),
        }
    }

    fn dict(&self, dict: &PdfDict, depth: usize) -> PdfDict {
        PdfDict::from_entries(dict.iter().filter_map(|(key, value)| {
            let prune = matches!(key, b"Order" | b"RBGroups");
            Some((key.to_vec(), self.value(value, prune, depth + 1)?))
        }))
    }
}

/// 组去掉以后只剩空壳的项：`/Order`、`/RBGroups` 里没有组的子数组（`prune` 时），`/AS` 里一个组都没有的规则。
fn emptied(item: &PdfObject, prune: bool) -> bool {
    match item {
        PdfObject::Array(items) => {
            prune
                && !items
                    .iter()
                    .any(|item| matches!(item, PdfObject::Ref(..) | PdfObject::Array(_)))
        }
        PdfObject::Dict(rule) => {
            matches!(rule.get(b"OCGs"), Some(PdfObject::Array(groups)) if groups.is_empty())
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pdf::reader::tests::{PAGES, build};

    /// 三个组：A、B 在用，C 结果里没有。
    fn source() -> Arc<Vec<u8>> {
        let catalog = "<< /Type /Catalog /Pages 2 0 R /OCProperties 20 0 R >>";
        let properties = "<< /OCGs [5 0 R 6 0 R 7 0 R] /D 21 0 R /Configs [<< /Name (印刷) /ON [5 0 R] \
                          /OFF [7 0 R] >>] >>";
        let config = "<< /BaseState /OFF /ON [5 0 R] /OFF [6 0 R 7 0 R] /Locked [7 0 R] \
                      /Order [5 0 R [(只剩标题) 7 0 R] [(有组) 6 0 R]] /RBGroups [[7 0 R] [5 0 R 6 0 R]] \
                      /AS [<< /Event /Print /OCGs [5 0 R 7 0 R] /Category [/Print] >> \
                      << /Event /View /OCGs [7 0 R] /Category [/View] >>] >>";
        Arc::new(build(
            &[
                (1, catalog),
                (2, PAGES),
                (3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>"),
                (5, "<< /Type /OCG /Name (A) >>"),
                (
                    6,
                    "<< /Type /OCG /Name (B) /Usage << /View << /ViewState /OFF >> >> >>",
                ),
                (7, "<< /Type /OCG /Name (C) >>"),
                (20, properties),
                (21, config),
            ],
            "",
        ))
    }

    fn int(value: i64) -> PdfObject {
        PdfObject::Int(value)
    }

    #[test]
    fn groups_are_marked_with_their_own_numbers() {
        let marked = mark(&source()).unwrap().expect("有图层");
        let doc = PdfDocument::load_shared(marked).unwrap();
        for number in [5, 6, 7] {
            let group = doc.object(number).unwrap();
            assert_eq!(
                group.as_dict().unwrap().get(SOURCE),
                Some(&int(number.into()))
            );
        }
        assert_eq!(doc.object(21).unwrap().as_dict().unwrap().get(SOURCE), None);
    }

    #[test]
    fn only_our_own_layers_need_no_carrying() {
        let backdrop = "<< /Type /OCG /Name (x) /MagPDF << /Role (OverlayBackground) >> >>";
        let no_print = "<< /Type /OCG /Name (y) /MagPDFNoPrint 1 >>";
        let theirs = "<< /Type /OCG /Name (z) >>";
        let file = |listed: &str| {
            Arc::new(build(
                &[
                    (
                        1,
                        &format!(
                            "<< /Type /Catalog /Pages 2 0 R /OCProperties << /OCGs [{listed}] /D << >> >> >>"
                        ),
                    ),
                    (2, PAGES),
                    (5, backdrop),
                    (6, no_print),
                    (7, theirs),
                ],
                "",
            ))
        };
        for listed in ["5 0 R", "6 0 R", "5 0 R 6 0 R", "9 0 R"] {
            let bytes = file(listed);
            let doc = PdfDocument::load_shared(Arc::clone(&bytes)).unwrap();
            assert!(!has_foreign_layers(&doc), "{listed}");
            assert!(mark(&bytes).unwrap().is_none(), "{listed}");
        }
        // 有一个别人的，连我们的一起记号、照抄
        let bytes = file("5 0 R 7 0 R");
        let doc = PdfDocument::load_shared(Arc::clone(&bytes)).unwrap();
        assert!(has_foreign_layers(&doc));
        let marked = PdfDocument::load_shared(mark(&bytes).unwrap().expect("有别人的")).unwrap();
        for number in [5, 7] {
            let group = marked.object(number).unwrap();
            assert!(group.as_dict().unwrap().get(SOURCE).is_some());
        }
    }

    #[test]
    fn documents_without_layers_are_left_alone() {
        let plain = Arc::new(build(
            &[(1, "<< /Type /Catalog /Pages 2 0 R >>"), (2, PAGES)],
            "",
        ));
        assert!(mark(&plain).unwrap().is_none());
        let empty = Arc::new(build(
            &[
                (
                    1,
                    "<< /Type /Catalog /Pages 2 0 R /OCProperties << /OCGs [] /D << >> >> >>",
                ),
                (2, PAGES),
            ],
            "",
        ));
        assert!(mark(&empty).unwrap().is_none());
    }

    /// 复制出来的样子：组带着记号换了号，A 复制了两份，C 没复制。
    fn copied() -> Vec<u8> {
        let page = "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Resources << /Properties \
                    << /A 10 0 R /A2 11 0 R /B 12 0 R >> /XObject << /F 13 0 R >> >> >>";
        let form = "<< /Type /XObject /Subtype /Form /BBox [0 0 1 1] /OC << /Type /OCMD /OCGs [11 0 R 12 0 R] >> \
                    /Length 0 >>\nstream\n\nendstream";
        build(
            &[
                (1, "<< /Type /Catalog /Pages 2 0 R >>"),
                (2, PAGES),
                (3, page),
                (10, "<< /Type /OCG /Name (A) /MagSrc 5 >>"),
                (11, "<< /Type /OCG /Name (A) /MagSrc 5 >>"),
                (12, "<< /Type /OCG /Name (B) /MagSrc 6 >>"),
                (13, form),
            ],
            "",
        )
    }

    fn refs(numbers: &[u32]) -> PdfObject {
        PdfObject::Array(numbers.iter().map(|&n| PdfObject::Ref(n, 0)).collect())
    }

    #[test]
    fn the_layer_settings_follow_the_copies() {
        let marked = mark(&source()).unwrap().expect("有图层");
        let restored = restore(copied(), &marked).unwrap();
        let doc = PdfDocument::load(restored).unwrap();
        let catalog = doc.root().unwrap();
        let properties = catalog
            .get(b"OCProperties")
            .and_then(PdfObject::as_dict)
            .unwrap();
        assert_eq!(properties.get(b"OCGs"), Some(&refs(&[10, 12])));
        let config = properties.get(b"D").and_then(PdfObject::as_dict).unwrap();
        assert_eq!(
            config.get(b"BaseState"),
            Some(&PdfObject::Name(b"OFF".to_vec()))
        );
        assert_eq!(config.get(b"ON"), Some(&refs(&[10])));
        assert_eq!(config.get(b"OFF"), Some(&refs(&[12])));
        assert_eq!(config.get(b"Locked"), Some(&refs(&[])));
        // 只剩小标题的子数组去掉
        assert_eq!(
            config.get(b"Order"),
            Some(&PdfObject::Array(vec![
                PdfObject::Ref(10, 0),
                PdfObject::Array(vec![
                    PdfObject::Str("有组".as_bytes().to_vec()),
                    PdfObject::Ref(12, 0)
                ]),
            ]))
        );
        assert_eq!(
            config.get(b"RBGroups"),
            Some(&PdfObject::Array(vec![refs(&[10, 12])]))
        );
        // 一个组都不剩的规则去掉
        let rules = config.get(b"AS").and_then(PdfObject::as_array).unwrap();
        assert_eq!(rules.len(), 1);
        assert_eq!(rules[0].as_dict().unwrap().get(b"OCGs"), Some(&refs(&[10])));
        let configs = properties
            .get(b"Configs")
            .and_then(PdfObject::as_array)
            .unwrap();
        assert_eq!(configs[0].as_dict().unwrap().get(b"ON"), Some(&refs(&[10])));

        // 两份 A 并成一份，引用都改指它；记号去掉
        let page = doc.object(3).unwrap();
        let properties = page
            .as_dict()
            .and_then(|page| page.get(b"Resources"))
            .and_then(PdfObject::as_dict)
            .and_then(|resources| resources.get(b"Properties"))
            .and_then(PdfObject::as_dict)
            .unwrap();
        assert_eq!(properties.get(b"A2"), Some(&PdfObject::Ref(10, 0)));
        let form = doc.object(13).unwrap();
        let PdfObject::Stream(form) = form else {
            panic!("表单是流");
        };
        let membership = form.dict.get(b"OC").and_then(PdfObject::as_dict).unwrap();
        assert_eq!(membership.get(b"OCGs"), Some(&refs(&[10, 12])));
        for number in reachable_objects(&doc) {
            let object = doc.object(number);
            let marked = object
                .as_ref()
                .and_then(PdfObject::as_dict)
                .is_some_and(|dict| dict.get(SOURCE).is_some());
            assert!(!marked, "对象 {number} 还带着记号");
        }
        assert!(!reachable_objects(&doc).contains(&11));
    }

    #[test]
    fn copies_without_layers_stay_as_they_are() {
        let marked = mark(&source()).unwrap().expect("有图层");
        let plain = build(&[(1, "<< /Type /Catalog /Pages 2 0 R >>"), (2, PAGES)], "");
        assert_eq!(restore(plain.clone(), &marked).unwrap(), plain);
    }
}
