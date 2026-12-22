//! 一个值连同它引用到的对象，从一份文档里复制出来单独存着：颜色空间定义搬到别的文件里用、按内容比较。
//!
//! 复制出来的对象按“先子后父”排，引用改成指向它们的下标（从 1 起）。按内容写出的键里，数字只看值、
//! 字典按键排序、流看解开之后的数据，数组、字典、流按内容编号：对象号、直接写还是间接写、压没压缩都
//! 不影响。

use std::collections::{BTreeMap, BTreeSet, HashMap};

use super::object::{PdfDict, PdfObject, PdfStreamRef};
use super::reader::PdfDocument;
use super::writer::format_real;

/// 复制时的上限：超过了就不复制。
#[derive(Debug, Clone, Copy)]
pub struct Limits {
    pub objects: usize,
    pub depth: usize,
    /// 原始字节数（流数据加字符串）。
    pub bytes: usize,
}

impl Limits {
    /// 颜色空间定义：几百 KB 的 ICC 特性文件常见，几 MB 的很少。
    pub const COLOR_SPACE: Self = Self {
        objects: 512,
        depth: 32,
        bytes: 8 << 20,
    };
}

/// 复制出来的一个值。
#[derive(Debug, Clone)]
pub struct Closure {
    root: PdfObject,
    /// 第 i 个的编号是 i + 1。
    objects: Vec<PdfObject>,
    key: Vec<u8>,
}

impl Closure {
    /// 从 `doc` 里复制 `value`。引用成环、超过 `limits` 时返回 `None`；指向没有的对象的引用当作 null。
    pub fn copy(doc: &PdfDocument, value: &PdfObject, limits: Limits) -> Option<Self> {
        let mut copier = Copier::new(doc, limits);
        let mut root_key = Vec::new();
        let root = copier.value(value, 0, &mut root_key)?;
        let mut key = Vec::new();
        for content in &copier.contents.list {
            write_bytes(&mut key, b'o', content);
        }
        write_bytes(&mut key, b'r', &root_key);
        Some(Self {
            root,
            objects: copier.objects,
            key,
        })
    }

    /// 内容相同的两个值给出同一个键。
    pub fn key(&self) -> &[u8] {
        &self.key
    }

    /// 写进另一份文件：引用到的对象从 `first` 起编号。返回根值和这些对象。
    pub fn renumbered(&self, first: u32) -> (PdfObject, Vec<(u32, PdfObject)>) {
        // 里面的引用是从 1 起的下标
        let number = move |index: u32| Some(first + index - 1);
        let objects = (first..)
            .zip(&self.objects)
            .map(|(own, object)| (own, remap(object, &number)))
            .collect();
        (remap(&self.root, &number), objects)
    }
}

/// 按 `map` 换掉里面的引用号；`map` 返回 `None` 的不换。
pub(crate) fn remap(value: &PdfObject, map: &dyn Fn(u32) -> Option<u32>) -> PdfObject {
    match value {
        PdfObject::Ref(number, generation) => match map(*number) {
            Some(new) => PdfObject::Ref(new, 0),
            None => PdfObject::Ref(*number, *generation),
        },
        PdfObject::Array(items) => PdfObject::Array(items.iter().map(|v| remap(v, map)).collect()),
        PdfObject::Dict(dict) => PdfObject::Dict(remap_dict(dict, map)),
        PdfObject::Stream(stream) => PdfObject::Stream(PdfStreamRef {
            dict: remap_dict(&stream.dict, map),
            data: stream.data.clone(),
            span: stream.span,
        }),
        other => other.clone(),
    }
}

pub(crate) fn remap_dict(dict: &PdfDict, map: &dyn Fn(u32) -> Option<u32>) -> PdfDict {
    PdfDict::from_entries(dict.iter().map(|(k, v)| (k.to_vec(), remap(v, map))))
}

/// 内容的编号表：同样的内容同一个号。
#[derive(Debug, Default)]
struct Contents {
    ids: HashMap<Vec<u8>, u32>,
    list: Vec<Vec<u8>>,
}

impl Contents {
    fn id(&mut self, content: Vec<u8>) -> u32 {
        if let Some(&id) = self.ids.get(&content) {
            return id;
        }
        let id = self.list.len() as u32;
        self.ids.insert(content.clone(), id);
        self.list.push(content);
        id
    }
}

/// 复制过的一个对象。
#[derive(Debug)]
struct Copied {
    /// 在 [`Copier::objects`] 里的编号。
    index: u32,
    /// 它在键里的写法：引用它和直接写着它写出来一样。
    repr: Vec<u8>,
    /// 数组、字典、流的内容编号；别的值没有。
    content: Option<u32>,
}

/// 复制器。同一个复制器复制过的对象不再复制第二遍。
pub(crate) struct Copier<'a> {
    doc: &'a PdfDocument,
    limits: Limits,
    /// 原来的对象号 → 复制结果。
    copied: BTreeMap<u32, Copied>,
    /// 正在复制的对象，判环用。
    open: BTreeSet<u32>,
    objects: Vec<PdfObject>,
    contents: Contents,
    /// 最后一个写完的数组、字典、流的内容编号。
    last: Option<u32>,
    bytes: usize,
}

impl<'a> Copier<'a> {
    pub(crate) fn new(doc: &'a PdfDocument, limits: Limits) -> Self {
        Self {
            doc,
            limits,
            copied: BTreeMap::new(),
            open: BTreeSet::new(),
            objects: Vec::new(),
            contents: Contents::default(),
            last: None,
            bytes: 0,
        }
    }

    /// 数组、字典、流的样子按内容编号，键里写编号。
    fn intern(&mut self, content: Vec<u8>, key: &mut Vec<u8>) {
        let id = self.contents.id(content);
        self.last = Some(id);
        key.extend_from_slice(format!("R{id};").as_bytes());
    }

    /// 复制一个值，返回换过引用的值，按内容写出的样子接在 `key` 后面。
    pub(crate) fn value(
        &mut self,
        value: &PdfObject,
        depth: usize,
        key: &mut Vec<u8>,
    ) -> Option<PdfObject> {
        if depth > self.limits.depth {
            return None;
        }
        Some(match value {
            PdfObject::Ref(number, _) => {
                if let Some(copied) = self.copied.get(number) {
                    key.extend_from_slice(&copied.repr);
                    return Some(PdfObject::Ref(copied.index, 0));
                }
                let Some(object) = self.doc.object(*number) else {
                    key.push(b'n');
                    return Some(PdfObject::Null);
                };
                if !self.open.insert(*number) {
                    return None;
                }
                let mut repr = Vec::new();
                self.last = None;
                let copied = self.value(&object, depth + 1, &mut repr);
                self.open.remove(number);
                let copied = copied?;
                let composite = matches!(
                    copied,
                    PdfObject::Array(_) | PdfObject::Dict(_) | PdfObject::Stream(_)
                );
                let content = self.last.filter(|_| composite);
                if self.objects.len() >= self.limits.objects {
                    return None;
                }
                self.objects.push(copied);
                let index = self.objects.len() as u32;
                key.extend_from_slice(&repr);
                self.copied.insert(
                    *number,
                    Copied {
                        index,
                        repr,
                        content,
                    },
                );
                PdfObject::Ref(index, 0)
            }
            PdfObject::Array(items) => {
                let mut own = vec![b'['];
                let items = items
                    .iter()
                    .map(|v| self.value(v, depth + 1, &mut own))
                    .collect::<Option<Vec<_>>>()?;
                self.intern(own, key);
                PdfObject::Array(items)
            }
            PdfObject::Dict(dict) => {
                let mut own = Vec::new();
                let dict = self.dict(dict, depth, &[], &mut own)?;
                self.intern(own, key);
                PdfObject::Dict(dict)
            }
            PdfObject::Stream(stream) => {
                self.count(stream.data.len())?;
                let (decoded, complete) = self.doc.decode_stream_checked(stream);
                // 解得开的按解开之后比，过滤器不进键；解不开的连过滤器带原始字节一起比
                let skipped: &[&[u8]] = if complete {
                    &[b"Length", b"Filter", b"DecodeParms"]
                } else {
                    &[b"Length"]
                };
                let mut own = vec![if complete { b'S' } else { b's' }];
                let mut dict = self.dict(&stream.dict, depth, skipped, &mut own)?;
                if complete {
                    // 写回去用原始字节，过滤器照抄（引用换成直接写）
                    for filter in [&b"Filter"[..], b"DecodeParms"] {
                        if let Some(value) = stream.dict.get(filter) {
                            dict.set(filter, self.inline(value, 0));
                        }
                    }
                }
                write_bytes(
                    &mut own,
                    b'd',
                    if complete { &decoded } else { &stream.data },
                );
                self.intern(own, key);
                PdfObject::Stream(PdfStreamRef {
                    dict,
                    data: stream.data.clone(),
                    span: (0, 0),
                })
            }
            PdfObject::Null => {
                key.push(b'n');
                PdfObject::Null
            }
            PdfObject::Bool(b) => {
                key.push(if *b { b't' } else { b'f' });
                value.clone()
            }
            PdfObject::Int(i) => {
                write_bytes(key, b'#', i.to_string().as_bytes());
                value.clone()
            }
            PdfObject::Real(r) => {
                let text = if r.fract() == 0.0 && r.abs() < 1e15 {
                    (*r as i64).to_string()
                } else {
                    format_real(*r)
                };
                write_bytes(key, b'#', text.as_bytes());
                value.clone()
            }
            PdfObject::Str(s) => {
                self.count(s.len())?;
                write_bytes(key, b's', s);
                value.clone()
            }
            PdfObject::Name(n) => {
                write_bytes(key, b'/', n);
                value.clone()
            }
        })
    }

    /// 字典按键排序复制，`skipped` 里的键不要。
    fn dict(
        &mut self,
        dict: &PdfDict,
        depth: usize,
        skipped: &[&[u8]],
        key: &mut Vec<u8>,
    ) -> Option<PdfDict> {
        let mut entries: Vec<(&[u8], &PdfObject)> =
            dict.iter().filter(|(k, _)| !skipped.contains(k)).collect();
        entries.sort_by(|a, b| a.0.cmp(b.0));
        key.push(b'<');
        let mut copied = Vec::with_capacity(entries.len());
        for (name, value) in entries {
            write_bytes(key, b'k', name);
            copied.push((name.to_vec(), self.value(value, depth + 1, key)?));
        }
        key.push(b'>');
        Some(PdfDict::from_entries(copied))
    }

    /// 把引用全部换成直接写（过滤器、解码参数用），太深的当 null。
    fn inline(&self, value: &PdfObject, depth: usize) -> PdfObject {
        if depth > 4 {
            return PdfObject::Null;
        }
        match self.doc.resolve(Some(value)).unwrap_or(PdfObject::Null) {
            PdfObject::Array(items) => {
                PdfObject::Array(items.iter().map(|v| self.inline(v, depth + 1)).collect())
            }
            PdfObject::Dict(dict) => PdfObject::Dict(PdfDict::from_entries(
                dict.iter()
                    .map(|(k, v)| (k.to_vec(), self.inline(v, depth + 1))),
            )),
            PdfObject::Stream(_) | PdfObject::Ref(..) => PdfObject::Null,
            other => other,
        }
    }

    fn count(&mut self, bytes: usize) -> Option<()> {
        self.bytes = self.bytes.saturating_add(bytes);
        (self.bytes <= self.limits.bytes).then_some(())
    }

    /// 复制到一半失败之后接着复制别的。
    pub(crate) fn abandon(&mut self) {
        self.open.clear();
    }

    /// 复制过的数组、字典、流：原来的号和它的内容编号，按号从小到大。
    pub(crate) fn copied(&self) -> impl Iterator<Item = (u32, u32)> + '_ {
        self.copied
            .iter()
            .filter_map(|(&number, copied)| Some((number, copied.content?)))
    }
}

/// 带长度的一段，键里前后两段不会混在一起。
fn write_bytes(out: &mut Vec<u8>, tag: u8, bytes: &[u8]) {
    out.push(tag);
    out.extend_from_slice(bytes.len().to_string().as_bytes());
    out.push(b':');
    out.extend_from_slice(bytes);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pdf::reader::tests::{CATALOG, PAGE, PAGES, build};

    fn document(extra: &[(u32, &str)]) -> PdfDocument {
        let mut objects = vec![(1, CATALOG), (2, PAGES), (3, PAGE)];
        objects.extend_from_slice(extra);
        PdfDocument::load(build(&objects, "")).expect("测试文档应当读得进来")
    }

    fn key(doc: &PdfDocument, number: u32) -> Option<Vec<u8>> {
        Closure::copy(doc, &PdfObject::Ref(number, 0), Limits::COLOR_SPACE)
            .map(|c| c.key().to_vec())
    }

    const ICC: &str = "<< /N 4 /Length 3 >>\nstream\nabc\nendstream";

    #[test]
    fn equal_content_has_the_same_key_whatever_the_numbers_and_order_are() {
        let doc = document(&[
            (10, "[/ICCBased 11 0 R]"),
            (11, ICC),
            (20, "[/ICCBased 21 0 R]"),
            (21, "<< /Length 3 /N 4 >>\nstream\nabc\nendstream"),
            (30, "[/ICCBased 31 0 R]"),
            (31, "<< /N 4 /Length 3 >>\nstream\nabd\nendstream"),
            (40, "[/DeviceN [/A] 41 0 R 42 0 R 42 0 R]"),
            (41, "<< /X 1 >>"),
            (42, "<< /Y 1.0 >>"),
            (50, "[/DeviceN [/A] 51 0 R 52 0 R 53 0 R]"),
            (51, "<< /X 1.0 >>"),
            (52, "<< /Y 1 >>"),
            (53, "<< /Y 1 >>"),
        ]);
        assert_eq!(key(&doc, 10), key(&doc, 20));
        assert_ne!(key(&doc, 10), key(&doc, 30), "流的内容不一样");
        assert_eq!(key(&doc, 40), key(&doc, 50), "共用一份和各存一份一样");
        // 直接写着和间接引用的同一个定义
        let inline = |text: &str| {
            let doc = document(&[(10, text), (11, "<< /FunctionType 2 >>")]);
            key(&doc, 10)
        };
        assert_eq!(
            inline("[/Separation /A /DeviceGray 11 0 R]"),
            inline("[/Separation /A /DeviceGray << /FunctionType 2 >>]")
        );
        let direct = PdfObject::Array(vec![
            PdfObject::Name(b"ICCBased".to_vec()),
            PdfObject::Ref(11, 0),
        ]);
        let copy = Closure::copy(&doc, &direct, Limits::COLOR_SPACE).unwrap();
        assert_eq!(Some(copy.key().to_vec()), key(&doc, 10));
    }

    #[test]
    fn cycles_and_oversized_definitions_are_refused() {
        let doc = document(&[
            (10, "[/Separation /A /DeviceGray 11 0 R]"),
            (11, "<< /Next 10 0 R >>"),
            (20, "[/ICCBased 11 0 R 99 0 R]"),
        ]);
        assert_eq!(key(&doc, 10), None);
        assert!(key(&doc, 20).is_none(), "间接地绕回去也算成环");
        let small = Limits {
            objects: 0,
            depth: 32,
            bytes: 100,
        };
        let doc = document(&[(10, "[/ICCBased 11 0 R]"), (11, ICC)]);
        assert!(Closure::copy(&doc, &PdfObject::Ref(10, 0), small).is_none());
    }

    #[test]
    fn renumbering_keeps_the_references_between_the_copies() {
        let doc = document(&[
            (10, "[/ICCBased 11 0 R]"),
            (
                11,
                "<< /N 3 /Alternate /DeviceRGB /Metadata 12 0 R /Length 3 >>\nstream\nabc\nendstream",
            ),
            (12, "<< /A 1 >>"),
        ]);
        let closure = Closure::copy(&doc, &PdfObject::Ref(10, 0), Limits::COLOR_SPACE).unwrap();
        let (root, objects) = closure.renumbered(100);
        let numbers: Vec<u32> = objects.iter().map(|(n, _)| *n).collect();
        assert_eq!(numbers, [100, 101, 102]);
        assert_eq!(root, PdfObject::Ref(102, 0));
        let PdfObject::Stream(icc) = &objects[1].1 else {
            panic!("{objects:?}");
        };
        assert_eq!(icc.dict.get(b"Metadata"), Some(&PdfObject::Ref(100, 0)));
        assert_eq!(icc.data, b"abc");
        assert_eq!(
            objects[2].1,
            PdfObject::Array(vec![
                PdfObject::Name(b"ICCBased".to_vec()),
                PdfObject::Ref(101, 0)
            ])
        );
    }
}
