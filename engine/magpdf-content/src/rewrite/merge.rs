//! 把内容相同的颜色空间定义并成一个。
//!
//! 改颜色的时候，定义是连着一页临时页导进文档的，每改一次复制一份（ICC 特性文件常有几百 KB）。存盘时
//! 内容相同的只用号最小的那个：只改指向号不小于 `first_new` 的对象（这次会话里新建的）的引用，文件原有
//! 的对象之间不动。没人引用的副本随后在重写或增量追加时丢掉。

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use super::save::reachable_objects;
use crate::pdf::closure::{Copier, Limits, remap, remap_dict};
use crate::pdf::object::{PdfDict, PdfObject, PdfStreamRef};
use crate::pdf::reader::PdfDocument;
use crate::pdf::writer::IncrementalWriter;

/// 返回追加了改动的文件；没什么可并的、读不了或者加了密时返回 `None`。
pub fn merge_color_spaces(bytes: &Arc<Vec<u8>>, first_new: u32) -> Option<Vec<u8>> {
    let doc = PdfDocument::load_shared(Arc::clone(bytes)).ok()?;
    if doc.trailer_dict().get(b"Encrypt").is_some() {
        return None;
    }
    let reachable = reachable_objects(&doc);
    let mut spaces = Spaces::default();
    for &number in &reachable {
        if let Some(object) = doc.object(number) {
            spaces.collect(&doc, &object);
        }
    }

    // 上限只是防着成环之外的意外；定义本身多大都照并
    let limits = Limits {
        objects: usize::MAX,
        depth: 64,
        bytes: usize::MAX,
    };
    let mut copier = Copier::new(&doc, limits);
    let mut key = Vec::new();
    for entry in &spaces.entries {
        key.clear();
        if copier.value(entry, 0, &mut key).is_none() {
            copier.abandon();
        }
    }
    // 每种内容里号最小的对象（`copied` 按号从小到大给）
    let mut firsts: BTreeMap<u32, u32> = BTreeMap::new();
    let mut replacements: BTreeMap<u32, u32> = BTreeMap::new();
    let mut definitions = BTreeSet::new();
    for (number, content) in copier.copied() {
        definitions.insert(number);
        let first = *firsts.entry(content).or_insert(number);
        if first != number && number >= first_new {
            replacements.insert(number, first);
        }
    }
    if replacements.is_empty() {
        return None;
    }

    let map = |number: u32| replacements.get(&number).copied();
    let mut writer = IncrementalWriter::new(&doc);
    for &number in &reachable {
        let Some(object) = doc.object(number) else {
            continue;
        };
        let changed = if definitions.contains(&number) || spaces.categories.contains(&number) {
            remap(&object, &map)
        } else {
            remap_categories(&object, &map)
        };
        if changed != object {
            writer.replace(number, changed).ok()?;
        }
    }
    writer.finish().ok()
}

/// 资源字典里 `/ColorSpace` 那一类的内容。
#[derive(Debug, Default)]
struct Spaces {
    /// 各条目的值。
    entries: Vec<PdfObject>,
    /// 单独成对象的 `/ColorSpace` 类别字典。
    categories: BTreeSet<u32>,
}

impl Spaces {
    /// 找出 `value` 里直接写着的字典的 `/ColorSpace` 类别（图像、渐变字典里的 `/ColorSpace` 是名字或数组，
    /// 不是类别字典）。
    fn collect(&mut self, doc: &PdfDocument, value: &PdfObject) {
        let dict = match value {
            PdfObject::Dict(dict) => dict,
            PdfObject::Stream(stream) => &stream.dict,
            PdfObject::Array(items) => {
                for item in items {
                    self.collect(doc, item);
                }
                return;
            }
            _ => return,
        };
        for (key, value) in dict.iter() {
            if key == b"ColorSpace"
                && let Some(PdfObject::Dict(category)) = doc.deref(value)
            {
                if let PdfObject::Ref(number, _) = value {
                    self.categories.insert(*number);
                }
                self.entries
                    .extend(category.iter().map(|(_, entry)| entry.clone()));
            }
            self.collect(doc, value);
        }
    }
}

/// 只换直接写着的 `/ColorSpace` 类别字典里的引用。
fn remap_categories(value: &PdfObject, map: &dyn Fn(u32) -> Option<u32>) -> PdfObject {
    let dict = |dict: &PdfDict| {
        PdfDict::from_entries(dict.iter().map(|(key, value)| {
            let value = match value {
                PdfObject::Dict(category) if key == b"ColorSpace" => {
                    PdfObject::Dict(remap_dict(category, map))
                }
                other => remap_categories(other, map),
            };
            (key.to_vec(), value)
        }))
    };
    match value {
        PdfObject::Dict(d) => PdfObject::Dict(dict(d)),
        PdfObject::Stream(stream) => PdfObject::Stream(PdfStreamRef {
            dict: dict(&stream.dict),
            data: stream.data.clone(),
            span: stream.span,
        }),
        PdfObject::Array(items) => PdfObject::Array(
            items
                .iter()
                .map(|item| remap_categories(item, map))
                .collect(),
        ),
        other => other.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pdf::reader::tests::{CATALOG, PAGES, build};

    fn color_spaces(doc: &PdfDocument) -> Vec<(Vec<u8>, PdfObject)> {
        let page = doc.object(3).unwrap();
        let resources = page.as_dict().unwrap().get(b"Resources").unwrap();
        let spaces = resources.as_dict().unwrap().get(b"ColorSpace").unwrap();
        doc.deref(spaces)
            .unwrap()
            .as_dict()
            .unwrap()
            .iter()
            .map(|(k, v)| (k.to_vec(), v.clone()))
            .collect()
    }

    #[test]
    fn copies_of_a_definition_are_merged_into_the_first_one() {
        let icc = "<< /N 4 /Length 3 >>\nstream\nabc\nendstream";
        let page = "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Resources << /ColorSpace \
                    << /A 10 0 R /B 20 0 R /C [/Separation /S 21 0 R 30 0 R] /D [/Separation /S 11 0 R 30 0 R] >> \
                    >> >>";
        let bytes = Arc::new(build(
            &[
                (1, CATALOG),
                (2, PAGES),
                (3, page),
                (10, "[/ICCBased 11 0 R]"),
                (11, icc),
                (20, "[/ICCBased 21 0 R]"),
                (21, icc),
                (30, "<< /FunctionType 2 /Domain [0 1] /N 1 >>"),
            ],
            "",
        ));
        let merged = merge_color_spaces(&bytes, 20).expect("有可并的");
        let doc = PdfDocument::load(merged).unwrap();
        let spaces = color_spaces(&doc);
        assert_eq!(spaces[0].1, PdfObject::Ref(10, 0));
        assert_eq!(spaces[1].1, PdfObject::Ref(10, 0));
        for (_, value) in &spaces[2..] {
            assert_eq!(value.as_array().unwrap()[2], PdfObject::Ref(11, 0));
        }
        assert!(!reachable_objects(&doc).contains(&21));

        // 号都比 first_new 小：原有的重复不动
        assert_eq!(merge_color_spaces(&bytes, 100), None);
    }
}
