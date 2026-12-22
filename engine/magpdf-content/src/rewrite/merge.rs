//! 把内容相同的定义（颜色空间、字体、图像……）并成一个。
//!
//! 改颜色、改剪切的时候，定义是连着一页临时页或者草稿页导进文档的，每改一次复制一份（ICC 特性文件常有几百
//! KB，内嵌字体、图像更大）。存盘时内容相同的只用号最小的那个：只改指向号不小于 `first_new` 的对象（这次
//! 会话里新建的）的引用，文件原有的对象之间不动。没人引用的副本随后在重写或增量追加时丢掉。

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use super::save::reachable_objects;
use crate::pdf::closure::{Copier, Limits, remap, remap_dict};
use crate::pdf::object::{PdfDict, PdfObject, PdfStreamRef};
use crate::pdf::reader::PdfDocument;
use crate::pdf::writer::IncrementalWriter;

/// 资源字典里按名字引用定义的类别。`/Properties` 不并：里面的可选内容组两个内容一样也是两个图层。
const RESOURCE_CATEGORIES: [&[u8]; 6] = [
    b"ColorSpace",
    b"ExtGState",
    b"Font",
    b"Pattern",
    b"Shading",
    b"XObject",
];

/// 并颜色空间定义。返回追加了改动的文件；没什么可并的、读不了或者加了密时返回 `None`。
pub fn merge_color_spaces(bytes: &Arc<Vec<u8>>, first_new: u32) -> Option<Vec<u8>> {
    merge(bytes, first_new, &[b"ColorSpace"])
}

/// 同 [`merge_color_spaces`]，资源里的字体、图像和表单、图形状态、图案、渐变也并。
pub fn merge_resources(bytes: &Arc<Vec<u8>>, first_new: u32) -> Option<Vec<u8>> {
    merge(bytes, first_new, &RESOURCE_CATEGORIES)
}

fn merge(bytes: &Arc<Vec<u8>>, first_new: u32, kinds: &[&[u8]]) -> Option<Vec<u8>> {
    let doc = PdfDocument::load_shared(Arc::clone(bytes)).ok()?;
    if doc.trailer_dict().get(b"Encrypt").is_some() {
        return None;
    }
    let reachable = reachable_objects(&doc);
    let mut spaces = Spaces::default();
    for &number in &reachable {
        if let Some(object) = doc.object(number) {
            spaces.collect(&doc, &object, kinds);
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
        // 可选内容组内容一样也是两个图层
        if is_layer(&doc, number) {
            continue;
        }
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
            remap_categories(&object, &map, kinds)
        };
        if changed != object {
            writer.replace(number, changed).ok()?;
        }
    }
    writer.finish().ok()
}

/// 这个对象是不是可选内容组或者成员字典。
fn is_layer(doc: &PdfDocument, number: u32) -> bool {
    doc.object(number)
        .and_then(|object| {
            let kind = object.as_dict()?.get(b"Type")?.as_name()?;
            Some(matches!(kind, b"OCG" | b"OCMD"))
        })
        .unwrap_or(false)
}

/// 资源字典里要并的那几类的内容。
#[derive(Debug, Default)]
struct Spaces {
    /// 各条目的值。
    entries: Vec<PdfObject>,
    /// 单独成对象的类别字典。
    categories: BTreeSet<u32>,
}

impl Spaces {
    /// 找出 `value` 里直接写着的字典的 `kinds` 类别（图像、渐变字典里的 `/ColorSpace` 是名字或数组，不是类别
    /// 字典）。
    fn collect(&mut self, doc: &PdfDocument, value: &PdfObject, kinds: &[&[u8]]) {
        let dict = match value {
            PdfObject::Dict(dict) => dict,
            PdfObject::Stream(stream) => &stream.dict,
            PdfObject::Array(items) => {
                for item in items {
                    self.collect(doc, item, kinds);
                }
                return;
            }
            _ => return,
        };
        for (key, value) in dict.iter() {
            if kinds.contains(&key)
                && let Some(PdfObject::Dict(category)) = doc.deref(value)
            {
                if let PdfObject::Ref(number, _) = value {
                    self.categories.insert(*number);
                }
                self.entries
                    .extend(category.iter().map(|(_, entry)| entry.clone()));
            }
            self.collect(doc, value, kinds);
        }
    }
}

/// 只换直接写着的 `kinds` 类别字典里的引用。
fn remap_categories(
    value: &PdfObject,
    map: &dyn Fn(u32) -> Option<u32>,
    kinds: &[&[u8]],
) -> PdfObject {
    let dict = |dict: &PdfDict| {
        PdfDict::from_entries(dict.iter().map(|(key, value)| {
            let value = match value {
                PdfObject::Dict(category) if kinds.contains(&key) => {
                    PdfObject::Dict(remap_dict(category, map))
                }
                other => remap_categories(other, map, kinds),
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
                .map(|item| remap_categories(item, map, kinds))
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

    #[test]
    fn copies_of_fonts_and_images_are_merged_but_layers_stay_apart() {
        let image = "<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray \
                     /BitsPerComponent 8 /Length 1 >>\nstream\nx\nendstream";
        let page = "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Resources << /XObject \
                    << /A 10 0 R /B 20 0 R >> /Font << /F1 11 0 R /F2 21 0 R >> \
                    /Properties << /P1 12 0 R /P2 22 0 R >> >> >>";
        let font = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";
        let layer = "<< /Type /OCG /Name (a) >>";
        let bytes = Arc::new(build(
            &[
                (1, CATALOG),
                (2, PAGES),
                (3, page),
                (10, image),
                (11, font),
                (12, layer),
                (20, image),
                (21, font),
                (22, layer),
            ],
            "",
        ));
        assert_eq!(merge_color_spaces(&bytes, 20), None, "只并颜色空间时不动");
        let merged = merge_resources(&bytes, 20).expect("有可并的");
        let doc = PdfDocument::load(merged).unwrap();
        let page = doc.object(3).unwrap();
        let resources = page.as_dict().unwrap().get(b"Resources").unwrap();
        let entry = |category: &[u8], name: &[u8]| {
            resources
                .as_dict()
                .unwrap()
                .get(category)
                .unwrap()
                .as_dict()
                .unwrap()
                .get(name)
                .cloned()
        };
        assert_eq!(entry(b"XObject", b"B"), Some(PdfObject::Ref(10, 0)));
        assert_eq!(entry(b"Font", b"F2"), Some(PdfObject::Ref(11, 0)));
        assert_eq!(entry(b"Properties", b"P2"), Some(PdfObject::Ref(22, 0)));
        let reachable = reachable_objects(&doc);
        assert!(!reachable.contains(&20) && !reachable.contains(&21));
    }
}
