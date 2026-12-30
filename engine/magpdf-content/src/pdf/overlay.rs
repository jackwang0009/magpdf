//! 套打底图的可选内容（《文件私有数据格式规范》第 6 节“桌面原型的做法”）：底图是一个自己带 `/OC` 的 Form
//! XObject，指向一个屏幕上看得见、打印不出来的可选内容组；组的字典里记着
//! `/MagPDF << /Role (OverlayBackground) >>`。
//!
//! PDFium 没有改 XObject 流字典、写 `/OCProperties` 的接口，这两样在这里用读写层补上：
//!
//! - [`add_layer`]：新建套打文档时，给底图的 Form 加 `/OC`、建可选内容组、登记进文档目录。
//! - [`register`]：PDFium 导入页面（批量生成、提取页面、插入页面、拆分）只带页面引用得到的对象，不带文档目录
//!   里的 `/OCProperties`。PDFium 自己照组的 `/Usage` 就不打印，Acrobat 这类阅读器没有登记的话会把底图打出来，
//!   所以每一条写出文件的路都要过一遍。
//! - [`has_backdrop`]：文档里有没有套打底图。

use std::collections::BTreeSet;

use super::object::{PdfDict, PdfObject};
use super::pages::walk_pages;
use super::reader::PdfDocument;
use super::writer::{IncrementalWriter, WriteError};
use crate::rewrite::save_reachable;

/// 内容流里包着底图的标记内容名；可选内容组的字典里也用这个键记身份。
pub const MARK: &str = "MagPDF";
/// 上面那个字典里 `/Role` 的值。
pub const ROLE: &str = "OverlayBackground";
/// 图层在阅读器图层面板里的名字（《文件私有数据格式规范》6.1）。
const LAYER_NAME: &str = "套打底图";

/// 补图层失败。
#[derive(Debug, thiserror::Error)]
pub enum OverlayLayerError {
    #[error(transparent)]
    Read(#[from] super::Error),
    #[error("第 {} 页上找不到唯一的底图", .0 + 1)]
    NoBackdrop(usize),
    #[error("文件没有文档目录")]
    NoCatalog,
    #[error(transparent)]
    Write(#[from] WriteError),
}

/// 给 `bytes`（PDFium 刚写出的一份）第 `page` 页上唯一的 Form XObject 套上图层：Form 的流字典里写 `/OC`，
/// 新建可选内容组并登记。返回的文件只有现存的对象，改之前的旧版本不留在里面。
pub fn add_layer(bytes: &[u8], page: usize) -> Result<Vec<u8>, OverlayLayerError> {
    let doc = PdfDocument::load(bytes.to_vec())?;
    let number = only_form(&doc, page).ok_or(OverlayLayerError::NoBackdrop(page))?;
    let Some(PdfObject::Stream(mut form)) = doc.object(number) else {
        return Err(OverlayLayerError::NoBackdrop(page));
    };
    let mut writer = IncrementalWriter::new(&doc);
    let group = writer.add(layer_group());
    form.dict.set(b"OC", PdfObject::Ref(group, 0));
    writer.replace(number, PdfObject::Stream(form))?;
    write_registration(&doc, &mut writer, &[group])?;
    let updated = PdfDocument::load(writer.finish()?)?;
    Ok(save_reachable(&updated).bytes)
}

/// 页面引用得到、但文档目录的 `/OCProperties` 里没有登记的套打底图图层补登记：`/OCGs`，`/D` 的 `/Order`、
/// `/ON`、`/AS`、`/Locked`，原有的图层和配置原样保留，只追加。返回追加了一节增量更新的文件；没有要补的返回
/// `None`。
///
/// 只用在 PDFium 写出来的字节上：PDFium 把每个对象单独写出（不压进对象流），组的身份字样照原样出现在文件里，
/// 多数文档没有套打底图，搜一遍就知道，不用解析。加了密的文件字符串是密文，这里认不出来，原样返回。
pub fn register(bytes: &[u8]) -> Result<Option<Vec<u8>>, OverlayLayerError> {
    if !mentions_role(bytes) {
        return Ok(None);
    }
    let doc = PdfDocument::load(bytes.to_vec())?;
    if doc.encrypt.is_some() {
        return Ok(None);
    }
    let properties = catalog(&doc).map(|(_, catalog)| dict_at(&doc, &catalog, b"OCProperties"));
    let missing: Vec<u32> = backdrop_groups(&doc)
        .into_iter()
        .filter(|&group| {
            !properties
                .as_ref()
                .is_some_and(|properties| registered(&doc, properties, group))
        })
        .collect();
    if missing.is_empty() {
        return Ok(None);
    }
    let mut writer = IncrementalWriter::new(&doc);
    write_registration(&doc, &mut writer, &missing)?;
    Ok(Some(writer.finish()?))
}

/// 文档里有没有套打底图：页面引用得到的可选内容组里有没有记着这个身份的。不加载页面内容。读不了的文件算没有。
pub fn has_backdrop(bytes: &[u8]) -> bool {
    // 别的软件写的文件可能把组压在对象流里，那样的要解析了才知道
    if !mentions_role(bytes) && !contains(bytes, b"/ObjStm") {
        return false;
    }
    PdfDocument::load(bytes.to_vec()).is_ok_and(|doc| !backdrop_groups(&doc).is_empty())
}

/// 文件里有没有 [`ROLE`] 这个字串：原样写的，或者写成十六进制串的。
fn mentions_role(bytes: &[u8]) -> bool {
    let hex: String = ROLE.bytes().map(|byte| format!("{byte:02X}")).collect();
    contains(bytes, ROLE.as_bytes())
        || contains(bytes, hex.as_bytes())
        || contains(bytes, hex.to_ascii_lowercase().as_bytes())
}

/// 字节里有没有这一串（Boyer–Moore–Horspool：按窗口末尾的字节跳着找。发布版里 100 MB 的文件，[`mentions_role`]
/// 的三种写法各找一遍一共约 30 毫秒）。
pub(super) fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    let length = needle.len();
    let mut skip = [length; 256];
    for (i, &byte) in needle.iter().enumerate().take(length.saturating_sub(1)) {
        skip[usize::from(byte)] = length - 1 - i;
    }
    let mut at = 0;
    while let Some(window) = haystack.get(at..at + length) {
        if window == needle {
            return true;
        }
        // 长度为 0 的串在第一轮就找到了，走到这里时窗口至少有一个字节
        at += skip[usize::from(window[length - 1])];
    }
    false
}

/// 底图图层的可选内容组（《文件私有数据格式规范》6.1）。
fn layer_group() -> PdfObject {
    let mut name = vec![0xFE, 0xFF];
    name.extend(LAYER_NAME.encode_utf16().flat_map(u16::to_be_bytes));
    let state = |key: &[u8], value: &[u8]| {
        PdfObject::Dict(PdfDict::from_entries([(key.to_vec(), name_object(value))]))
    };
    let usage = PdfDict::from_entries([
        (b"View".to_vec(), state(b"ViewState", b"ON")),
        (b"Print".to_vec(), state(b"PrintState", b"OFF")),
    ]);
    let identity =
        PdfDict::from_entries([(b"Role".to_vec(), PdfObject::Str(ROLE.as_bytes().to_vec()))]);
    PdfObject::Dict(PdfDict::from_entries([
        (b"Type".to_vec(), name_object(b"OCG")),
        (b"Name".to_vec(), PdfObject::Str(name)),
        (b"Usage".to_vec(), PdfObject::Dict(usage)),
        (MARK.as_bytes().to_vec(), PdfObject::Dict(identity)),
    ]))
}

pub(super) fn name_object(name: &[u8]) -> PdfObject {
    PdfObject::Name(name.to_vec())
}

pub(super) fn catalog(doc: &PdfDocument) -> Option<(u32, PdfDict)> {
    let (number, _) = doc.trailer_dict().get(b"Root")?.as_ref()?;
    let dict = doc.object(number)?.as_dict()?.clone();
    Some((number, dict))
}

/// `dict` 里 `key` 指着的字典（间接引用解开）；没有或者不是字典时给空的。
pub(super) fn dict_at(doc: &PdfDocument, dict: &PdfDict, key: &[u8]) -> PdfDict {
    doc.resolve(dict.get(key))
        .and_then(|object| object.as_dict().cloned())
        .unwrap_or_default()
}

/// `dict` 里 `key` 指着的数组（间接引用解开）；没有或者不是数组时给空的。
pub(super) fn array_at(doc: &PdfDocument, dict: &PdfDict, key: &[u8]) -> Vec<PdfObject> {
    match doc.resolve(dict.get(key)) {
        Some(PdfObject::Array(items)) => items,
        _ => Vec::new(),
    }
}

/// `value` 这个数组里（`/Order` 可以套子数组）有没有 `group`。
pub(super) fn lists(
    doc: &PdfDocument,
    value: Option<&PdfObject>,
    group: u32,
    depth: usize,
) -> bool {
    if depth > 8 {
        return false;
    }
    let Some(PdfObject::Array(items)) = doc.resolve(value) else {
        return false;
    };
    items.iter().any(|item| match item {
        PdfObject::Ref(number, _) if *number == group => true,
        other => lists(doc, Some(other), group, depth + 1),
    })
}

/// 登记过：在 `/OCGs` 里，并且打印时照它的 `/Usage`（`/D` 的 `/AS` 里有一条打印的规则列着它）。
pub(super) fn registered(doc: &PdfDocument, properties: &PdfDict, group: u32) -> bool {
    if !lists(doc, properties.get(b"OCGs"), group, 0) {
        return false;
    }
    let config = dict_at(doc, properties, b"D");
    array_at(doc, &config, b"AS").iter().any(|rule| {
        let Some(rule) = doc
            .resolve(Some(rule))
            .and_then(|object| object.as_dict().cloned())
        else {
            return false;
        };
        doc.resolve(rule.get(b"Event"))
            .is_some_and(|event| event.as_name() == Some(b"Print".as_slice()))
            && lists(doc, rule.get(b"OCGs"), group, 0)
    })
}

/// 把 `groups` 登记进文档目录（《文件私有数据格式规范》6.2）。`/OCProperties` 和里面要追加的数组直接写在目录里
/// （原来是间接对象的照抄内容，别的键原样带着），只改目录这一个对象。
fn write_registration(
    doc: &PdfDocument,
    writer: &mut IncrementalWriter<'_>,
    groups: &[u32],
) -> Result<(), OverlayLayerError> {
    let (number, mut catalog) = catalog(doc).ok_or(OverlayLayerError::NoCatalog)?;
    let mut properties = dict_at(doc, &catalog, b"OCProperties");
    let mut config = dict_at(doc, &properties, b"D");
    let refs: Vec<PdfObject> = groups.iter().map(|&n| PdfObject::Ref(n, 0)).collect();
    let append = |dict: &mut PdfDict, key: &[u8]| {
        let mut items = array_at(doc, dict, key);
        let listed = PdfObject::Array(items.clone());
        items.extend(
            refs.iter()
                .zip(groups)
                .filter(|&(_, &group)| !lists(doc, Some(&listed), group, 0))
                .map(|(reference, _)| reference.clone()),
        );
        dict.set(key, PdfObject::Array(items));
    };
    append(&mut properties, b"OCGs");
    append(&mut config, b"Order");
    append(&mut config, b"ON");
    append(&mut config, b"Locked");
    let mut rules = array_at(doc, &config, b"AS");
    for event in [&b"Print"[..], b"View"] {
        rules.push(PdfObject::Dict(PdfDict::from_entries([
            (b"Event".to_vec(), name_object(event)),
            (b"OCGs".to_vec(), PdfObject::Array(refs.clone())),
            (
                b"Category".to_vec(),
                PdfObject::Array(vec![name_object(event)]),
            ),
        ])));
    }
    config.set(b"AS", PdfObject::Array(rules));
    properties.set(b"D", PdfObject::Dict(config));
    catalog.set(b"OCProperties", PdfObject::Dict(properties));
    writer.replace(number, PdfObject::Dict(catalog))?;
    Ok(())
}

/// 页树引用得到的、记着套打底图身份的可选内容组。
fn backdrop_groups(doc: &PdfDocument) -> BTreeSet<u32> {
    let mut found = BTreeSet::new();
    let mut seen = BTreeSet::new();
    let mut pending: Vec<PdfObject> = doc
        .root()
        .and_then(|catalog| catalog.get(b"Pages").cloned())
        .into_iter()
        .collect();
    while let Some(object) = pending.pop() {
        match object {
            PdfObject::Ref(number, _) => {
                if seen.insert(number)
                    && let Some(target) = doc.object(number)
                {
                    if is_backdrop_group(doc, &target) {
                        found.insert(number);
                    }
                    pending.push(target);
                }
            }
            PdfObject::Array(items) => pending.extend(items),
            PdfObject::Dict(dict) => pending.extend(dict.iter().map(|(_, value)| value.clone())),
            PdfObject::Stream(stream) => {
                pending.extend(stream.dict.iter().map(|(_, value)| value.clone()));
            }
            _ => {}
        }
    }
    found
}

pub(super) fn is_backdrop_group(doc: &PdfDocument, object: &PdfObject) -> bool {
    let PdfObject::Dict(dict) = object else {
        return false;
    };
    doc.resolve(dict.get(b"Type"))
        .is_some_and(|kind| kind.as_name() == Some(b"OCG".as_slice()))
        && doc
            .resolve(dict_at(doc, dict, MARK.as_bytes()).get(b"Role"))
            .is_some_and(|role| role.as_str() == Some(ROLE.as_bytes()))
}

/// 第 `page` 页资源里唯一的 Form XObject 的对象号。
fn only_form(doc: &PdfDocument, page: usize) -> Option<u32> {
    let pages = walk_pages(doc);
    let resources = pages.get(page)?.as_ref()?.resources.clone()?;
    let objects = dict_at(doc, &resources, b"XObject");
    let mut forms = objects.iter().filter_map(|(_, value)| {
        let (number, _) = value.as_ref()?;
        let is_form = doc.object(number).is_some_and(|object| {
            object
                .as_dict()
                .and_then(|dict| dict.get(b"Subtype"))
                .and_then(PdfObject::as_name)
                == Some(b"Form".as_slice())
        });
        is_form.then_some(number)
    });
    let number = forms.next()?;
    forms.next().is_none().then_some(number)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pdf::reader::tests::{CATALOG, PAGES, build};

    /// 一页资源里有一个 Form `/F`。
    const PAGE: &str = "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Contents 7 0 R \
        /Resources << /XObject << /F 4 0 R >> >> >>";
    const CONTENT: &str = "<< /Length 5 >>\nstream\n/F Do\nendstream";
    const PLAIN_FORM: &str =
        "<< /Type /XObject /Subtype /Form /BBox [0 0 100 100] /Length 0 >>\nstream\n\nendstream";
    const LAYERED_FORM: &str = "<< /Type /XObject /Subtype /Form /BBox [0 0 100 100] /OC 6 0 R \
        /Length 0 >>\nstream\n\nendstream";
    const BACKDROP_GROUP: &str = "<< /Type /OCG /Name (x) /Usage << /Print << /PrintState /OFF >> >> \
        /MagPDF << /Role (OverlayBackground) >> >>";

    fn refs(numbers: &[u32]) -> PdfObject {
        PdfObject::Array(numbers.iter().map(|&n| PdfObject::Ref(n, 0)).collect())
    }

    fn load(bytes: &[u8]) -> PdfDocument {
        PdfDocument::load(bytes.to_vec()).expect("打开")
    }

    fn properties(doc: &PdfDocument) -> (PdfDict, PdfDict) {
        let (_, catalog) = catalog(doc).expect("目录");
        let Some(PdfObject::Dict(properties)) = catalog.get(b"OCProperties").cloned() else {
            panic!("/OCProperties 应当直接写在目录里");
        };
        let Some(PdfObject::Dict(config)) = properties.get(b"D").cloned() else {
            panic!("/D 应当直接写在里面");
        };
        (properties, config)
    }

    /// `/AS` 里每条规则的事件和组。
    fn rules(config: &PdfDict) -> Vec<(Vec<u8>, PdfObject)> {
        let Some(PdfObject::Array(rules)) = config.get(b"AS") else {
            panic!("要有 /AS");
        };
        rules
            .iter()
            .map(|rule| {
                let rule = rule.as_dict().expect("规则是字典");
                let event = rule.get(b"Event").and_then(PdfObject::as_name);
                assert_eq!(
                    rule.get(b"Category"),
                    Some(&PdfObject::Array(vec![name_object(event.expect("事件"))]))
                );
                (
                    event.expect("事件").to_vec(),
                    rule.get(b"OCGs").cloned().expect("组"),
                )
            })
            .collect()
    }

    #[test]
    fn documents_without_a_backdrop_are_returned_unchanged() {
        let plain = build(
            &[
                (1, CATALOG),
                (2, PAGES),
                (3, PAGE),
                (4, PLAIN_FORM),
                (7, CONTENT),
            ],
            "",
        );
        assert_eq!(register(&plain).expect("登记"), None);
        assert!(!has_backdrop(&plain));
    }

    #[test]
    fn a_missing_registration_is_appended_and_other_layers_are_kept() {
        let catalog = "<< /Type /Catalog /Pages 2 0 R /OCProperties << /OCGs [5 0 R] /D << \
            /Name (old) /Order [(group) [5 0 R]] /OFF [5 0 R] \
            /AS [<< /Event /View /OCGs [5 0 R] /Category [/View] >>] >> >> >>";
        let file = build(
            &[
                (1, catalog),
                (2, PAGES),
                (3, PAGE),
                (4, LAYERED_FORM),
                (5, "<< /Type /OCG /Name (other) >>"),
                (6, BACKDROP_GROUP),
                (7, CONTENT),
            ],
            "",
        );
        assert!(has_backdrop(&file));
        let registered = register(&file).expect("登记").expect("要补");
        assert!(registered.starts_with(&file), "原文件的字节不动");
        let doc = load(&registered);
        let (properties, config) = properties(&doc);
        assert_eq!(properties.get(b"OCGs"), Some(&refs(&[5, 6])));
        assert_eq!(config.get(b"Name"), Some(&PdfObject::Str(b"old".to_vec())));
        assert_eq!(
            config.get(b"Order"),
            Some(&PdfObject::Array(vec![
                PdfObject::Str(b"group".to_vec()),
                refs(&[5]),
                PdfObject::Ref(6, 0),
            ]))
        );
        assert_eq!(config.get(b"ON"), Some(&refs(&[6])));
        assert_eq!(config.get(b"OFF"), Some(&refs(&[5])));
        assert_eq!(config.get(b"Locked"), Some(&refs(&[6])));
        assert_eq!(
            rules(&config),
            [
                (b"View".to_vec(), refs(&[5])),
                (b"Print".to_vec(), refs(&[6])),
                (b"View".to_vec(), refs(&[6])),
            ]
        );
        // 补过一次就不再动
        assert_eq!(register(&registered).expect("登记"), None);
    }

    #[test]
    fn indirect_layer_settings_are_copied_into_the_catalog() {
        let file = build(
            &[
                (1, "<< /Type /Catalog /Pages 2 0 R /OCProperties 8 0 R >>"),
                (2, PAGES),
                (3, PAGE),
                (4, LAYERED_FORM),
                (5, "<< /Type /OCG /Name (other) >>"),
                (6, BACKDROP_GROUP),
                (7, CONTENT),
                (8, "<< /OCGs 9 0 R /D 10 0 R >>"),
                (9, "[5 0 R]"),
                (10, "<< /Order 11 0 R >>"),
                (11, "[5 0 R]"),
            ],
            "",
        );
        let registered = register(&file).expect("登记").expect("要补");
        let doc = load(&registered);
        let (properties, config) = properties(&doc);
        assert_eq!(properties.get(b"OCGs"), Some(&refs(&[5, 6])));
        assert_eq!(config.get(b"Order"), Some(&refs(&[5, 6])));
        assert_eq!(register(&registered).expect("登记"), None);
    }

    /// 只在 `/OCProperties` 里挂着、页面都不用的组（比如放底图的页删掉了）不算有底图，也不用补登记。
    #[test]
    fn a_group_that_no_page_uses_does_not_count() {
        let catalog =
            "<< /Type /Catalog /Pages 2 0 R /OCProperties << /OCGs [6 0 R] /D << >> >> >>";
        let file = build(
            &[
                (1, catalog),
                (2, PAGES),
                (3, PAGE),
                (4, PLAIN_FORM),
                (6, BACKDROP_GROUP),
                (7, CONTENT),
            ],
            "",
        );
        assert!(!has_backdrop(&file));
        assert_eq!(register(&file).expect("登记"), None);
    }

    #[test]
    fn the_only_form_on_the_page_gets_the_layer() {
        let file = build(
            &[
                (1, CATALOG),
                (2, PAGES),
                (3, PAGE),
                (4, PLAIN_FORM),
                (7, CONTENT),
            ],
            "",
        );
        let layered = add_layer(&file, 0).expect("套图层");
        let old_versions = layered
            .windows(8)
            .filter(|window| *window == b"\n4 0 obj".as_slice())
            .count();
        assert_eq!(old_versions, 1, "改之前的 Form 不留在文件里");
        let doc = load(&layered);
        let Some(PdfObject::Stream(form)) = doc.object(4) else {
            panic!("Form 还在原来的对象号上");
        };
        let Some(PdfObject::Ref(group, _)) = form.dict.get(b"OC").cloned() else {
            panic!("Form 要带 /OC");
        };
        let group_object = doc.object(group).expect("组");
        assert!(is_backdrop_group(&doc, &group_object));
        let dict = group_object.as_dict().expect("字典");
        assert_eq!(
            dict.get(b"Name"),
            Some(&PdfObject::Str(vec![
                0xFE, 0xFF, 0x59, 0x57, 0x62, 0x53, 0x5E, 0x95, 0x56, 0xFE
            ]))
        );
        let usage = dict_at(&doc, dict, b"Usage");
        let view = dict_at(&doc, &usage, b"View");
        let print = dict_at(&doc, &usage, b"Print");
        assert_eq!(view.get(b"ViewState"), Some(&name_object(b"ON")));
        assert_eq!(print.get(b"PrintState"), Some(&name_object(b"OFF")));
        let (properties, config) = properties(&doc);
        assert_eq!(properties.get(b"OCGs"), Some(&refs(&[group])));
        for key in [&b"Order"[..], b"ON", b"Locked"] {
            assert_eq!(config.get(key), Some(&refs(&[group])), "{key:?}");
        }
        assert_eq!(
            rules(&config),
            [
                (b"Print".to_vec(), refs(&[group])),
                (b"View".to_vec(), refs(&[group])),
            ]
        );
        // 身份字样写成了十六进制串也认得出
        assert!(has_backdrop(&layered));
        assert_eq!(register(&layered).expect("登记"), None);
    }

    #[test]
    fn a_page_without_exactly_one_form_cannot_be_layered() {
        let two = "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] \
            /Resources << /XObject << /F 4 0 R /G 5 0 R >> >> >>";
        for page in [
            two,
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>",
        ] {
            let file = build(
                &[
                    (1, CATALOG),
                    (2, PAGES),
                    (3, page),
                    (4, PLAIN_FORM),
                    (5, PLAIN_FORM),
                ],
                "",
            );
            assert!(matches!(
                add_layer(&file, 0),
                Err(OverlayLayerError::NoBackdrop(0))
            ));
        }
    }

    #[test]
    fn the_byte_search_finds_the_word_anywhere() {
        let haystack = b"..OverlayBackgroun OverlayBackground";
        assert!(contains(haystack, b"OverlayBackground"));
        assert!(contains(haystack, b".."));
        assert!(!contains(haystack, b"OverlayBackgrounds"));
        assert!(!contains(b"Over", b"OverlayBackground"));
        assert!(contains(b"OverlayBackground", b"OverlayBackground"));
    }
}
