//! 交给 PDFium 改之前要补的两样东西。补好的文件是原文件后面追加一节改过的对象，原来的字节一个不动。
//!
//! - 没写自己 `/Resources` 的内容组（PDF 1.1 的老写法）用页面的资源。PDFium 生成内容流时只数页面对象自己记着的名字，
//!   内容组里用的字体、图像、图形状态会从页面资源里删掉，内容组就画坏了。给这种内容组补一份自己的资源：会被删的
//!   那几类（[`PRUNED`]）只收它用到的名字，别的类整个照抄。几页用同一个内容组、用到的名字指的东西不一样时，后面的
//!   页复制一份内容组，页面资源改指过去。软蒙版组、批注的外观流也是内容组，同样处理。
//! - 页树里 `/Type` 写了但不是 `Page` 的页 PDFium 打不开，生成任何一页的内容流时还会因此中止
//!   （[`super::pages::generator_may_abort`]）。改成 `Page`。
//!
//! 哪些对象改过、哪一页用到哪些记在 [`Record`] 里：保存时只有改过内容的页用到的才写进文件。

use std::collections::{BTreeMap, BTreeSet};
use std::rc::Rc;
use std::sync::Arc;

use super::object::{PdfDict, PdfObject, PdfStreamRef};
use super::pages::{Contents, Mistyped, mistyped_pages, page_attr, walk_pages};
use super::reader::{EntryLocation, PdfDocument};
use super::writer::{IncrementalWriter, WriteError};
use crate::content::inline::handle_begin_image;
use crate::content::parser::{Element, StreamParser, name_decode};

/// PDFium 生成内容流时，把没有页面对象记着的名字删掉的几类资源（`cpdf_pagecontentgenerator.cpp` 的
/// `kResourceKeys`）。
pub const PRUNED: [&[u8]; 3] = [b"ExtGState", b"Font", b"XObject"];

/// 内容组套内容组最多跟这么深。
const MAX_DEPTH: usize = 32;

/// 看一个对象提没提到 `/Form` 时最多看这么多字节，再长的直接解析。
const PEEK: usize = 1 << 16;

/// 补好的文件。
#[derive(Debug)]
pub struct Repair {
    /// 原文件的字节后面追加一节改过、新加的对象。
    pub bytes: Vec<u8>,
    pub record: Record,
    /// 补不了的页（页序号）。
    pub unrepaired: BTreeSet<usize>,
    /// 有内容组借着会被删的名字：不补的话，改这样的页就会画坏。
    pub risky: bool,
}

/// 补过哪些对象、哪一页用到哪些。
#[derive(Debug, Clone, Default)]
pub struct Record {
    /// 改过、新加的对象号。
    pub objects: BTreeSet<u32>,
    /// 改了页类型的对象 → 页序号。
    retyped: BTreeMap<u32, usize>,
    /// 每一页画到的内容组、为它改过的对象。
    pages: BTreeMap<usize, BTreeSet<u32>>,
    /// 内容组里画到的内容组。
    children: BTreeMap<u32, BTreeSet<u32>>,
}

impl Record {
    /// 画到了内容组的页。
    pub fn pages(&self) -> impl Iterator<Item = usize> + '_ {
        self.pages.keys().copied()
    }

    /// 改过内容的页是 `touched` 时，改过、新加的对象里哪些要写进文件。`reordered`：页序改过，页树要重写，改了类型
    /// 的页都要写。
    pub fn needed(&self, touched: &BTreeSet<usize>, reordered: bool) -> BTreeSet<u32> {
        let mut queue: Vec<u32> = touched
            .iter()
            .filter_map(|page| self.pages.get(page))
            .flatten()
            .copied()
            .collect();
        queue.extend(
            self.retyped
                .iter()
                .filter(|&(_, page)| reordered || touched.contains(page))
                .map(|(&number, _)| number),
        );
        let mut seen = BTreeSet::new();
        while let Some(number) = queue.pop() {
            if seen.insert(number)
                && let Some(children) = self.children.get(&number)
            {
                queue.extend(children.iter().copied());
            }
        }
        seen.retain(|number| self.objects.contains(number));
        seen
    }
}

/// 文件里有没有借页面资源的内容组。只看直接写在文件里的对象（流不会放进对象流）：字典里提到 `/Form`、最外层又
/// 没看到 `/Resources` 的才解析，所以很便宜；加了密的文件也能看（名字不加密）。
pub fn may_borrow(doc: &PdfDocument) -> bool {
    doc.live_entries().into_iter().any(|(number, _, location)| {
        matches!(location, EntryLocation::Offset(_))
            && doc
                .source(number)
                .is_some_and(|data| mentions_form(data) && !writes_resources(doc, data))
            && form(doc, number).is_some_and(|stream| resources_of(doc, &stream.dict).is_none())
    })
}

/// `data` 从一个对象的开头起：它的字典最外层写没写 `/Resources`（直接的字典，或者指向字典的引用）。只扫字节，
/// 看不准的（`#xx` 写的名字等）返回 `false`，解析以后再认。
fn writes_resources(doc: &PdfDocument, data: &[u8]) -> bool {
    let data = &data[..data.len().min(PEEK)];
    let Some(start) = data.windows(2).position(|pair| pair == b"<<") else {
        return false;
    };
    let regular =
        |byte: u8| !byte.is_ascii_whitespace() && byte != 0 && !b"()<>[]{}/%".contains(&byte);
    let mut depth = 0usize;
    let mut at = start;
    while let Some(&byte) = data.get(at) {
        match byte {
            b'<' if data.get(at + 1) == Some(&b'<') => {
                depth += 1;
                at += 2;
                continue;
            }
            b'>' if data.get(at + 1) == Some(&b'>') => {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    return false;
                }
                at += 2;
                continue;
            }
            // 十六进制字符串
            b'<' => {
                at += data[at..]
                    .iter()
                    .position(|&b| b == b'>')
                    .unwrap_or(data.len())
            }
            // 注释
            b'%' => {
                at += data[at..]
                    .iter()
                    .position(|&b| b == b'\n' || b == b'\r')
                    .unwrap_or(data.len());
            }
            // 字符串：括号可以成对嵌套，反斜杠转义
            b'(' => {
                let mut open = 0usize;
                while let Some(&byte) = data.get(at) {
                    match byte {
                        b'\\' => at += 1,
                        b'(' => open += 1,
                        b')' => open -= 1,
                        _ => {}
                    }
                    if open == 0 {
                        break;
                    }
                    at += 1;
                }
            }
            b'/' if depth == 1 => {
                let name = &data[at + 1..];
                let length = name.iter().position(|&b| !regular(b)).unwrap_or(name.len());
                if &name[..length] == b"Resources" {
                    return dictionary_follows(doc, &name[length..]);
                }
                at += length;
            }
            _ => {}
        }
        at += 1;
    }
    false
}

/// `data` 开头是一个直接写的字典，或者指向字典（流）的引用。
fn dictionary_follows(doc: &PdfDocument, data: &[u8]) -> bool {
    let data = data.trim_ascii_start();
    if data.starts_with(b"<<") {
        return true;
    }
    let mut words = data
        .split(|b| b.is_ascii_whitespace() || b"/<>[]()".contains(b))
        .filter(|word| !word.is_empty());
    let (Some(number), Some(_), Some(b"R")) = (words.next(), words.next(), words.next()) else {
        return false;
    };
    std::str::from_utf8(number)
        .ok()
        .and_then(|number| number.parse().ok())
        .and_then(|number| doc.object(number))
        .is_some_and(|object| object.as_dict().is_some())
}

/// 补。加了密的文件补不了，调用方先查；`borrowing` 是 [`may_borrow`] 的结论。没什么要补的时返回 `None`。
pub fn repair(doc: &PdfDocument, borrowing: bool) -> Result<Option<Repair>, WriteError> {
    let mistyped = mistyped_pages(doc);
    if !borrowing && mistyped.is_empty() {
        return Ok(None);
    }
    let mut fixer = Fixer::new(doc);
    for page in &mistyped {
        fixer.retype(page);
    }
    if borrowing {
        fixer.lend(&mistyped);
    }
    fixer.finish()
}

/// 这份文件（导出来的一页）里有没有借着会被删的名字的内容组：有的话往页面上加东西、改东西就会画坏。
pub fn breaks_when_generated(doc: &PdfDocument) -> bool {
    if !may_borrow(doc) {
        return false;
    }
    match repair(doc, true) {
        Ok(Some(fixed)) => fixed.risky || !fixed.unrepaired.is_empty(),
        Ok(None) => false,
        Err(_) => true,
    }
}

/// `data` 从一个对象的开头起：它的字典有没有提到 `/Form`。看到字典后面的 `stream`、没有流的看到 `endobj` 为止。
/// 有 `#xx` 写法的当作提到了，解析以后再认。
fn mentions_form(data: &[u8]) -> bool {
    let window = &data[..data.len().min(PEEK)];
    for (at, &byte) in window.iter().enumerate() {
        let rest = &window[at..];
        match byte {
            b'/' if rest.starts_with(b"/Form") => return true,
            b'#' => return true,
            b's' if rest.starts_with(b"stream")
                && window[..at].trim_ascii_end().ends_with(b">>") =>
            {
                return false;
            }
            b'e' if rest.starts_with(b"endobj") => return false,
            _ => {}
        }
    }
    data.len() > PEEK
}

/// 对象号 `number` 是内容组（`/Subtype /Form` 的流）时返回它。
fn form(doc: &PdfDocument, number: u32) -> Option<PdfStreamRef> {
    let PdfObject::Stream(stream) = doc.object_uncached(number)? else {
        return None;
    };
    let subtype = doc.resolve(stream.dict.get(b"Subtype"))?;
    (subtype.as_name() == Some(b"Form")).then_some(stream)
}

/// 字典自己的 `/Resources`，照 PDFium 的 `GetDictFor`：解一层引用，是字典或流（取流的字典）才算。
fn resources_of(doc: &PdfDocument, dict: &PdfDict) -> Option<PdfDict> {
    doc.resolve(dict.get(b"Resources"))?.as_dict().cloned()
}

/// 页面资源写在哪个间接对象里（页面自己的，或者从上层节点继承的）；直接写在字典里时是 `None`。
fn resources_number(doc: &PdfDocument, page: &PdfDict) -> Option<u32> {
    let mut current = page.clone();
    for _ in 0..MAX_DEPTH {
        if let Some(value) = current.get(b"Resources") {
            return value.as_ref().map(|(number, _)| number);
        }
        current = doc.resolve(current.get(b"Parent"))?.as_dict()?.clone();
    }
    None
}

/// 内容里出现的全部名字；内联图像跳不过去时是 `None`（不知道后面还用了什么）。
fn names_in(data: &[u8]) -> Option<BTreeSet<Vec<u8>>> {
    let mut parser = StreamParser::new(data);
    let mut names = BTreeSet::new();
    loop {
        match parser.next_element() {
            Element::EndOfData => return Some(names),
            Element::Name => {
                names.insert(name_decode(&parser.word()[1..]));
            }
            // 内联图像的数据不是内容，跳过去
            Element::Keyword if parser.word() == b"BI" => {
                handle_begin_image(&mut parser, &|_| None).ok()?;
            }
            _ => {}
        }
    }
}

/// 补的资源里有没有会被生成器删的名字。
fn borrows_pruned(lent: &PdfDict) -> bool {
    PRUNED.iter().any(|key| {
        lent.get(key)
            .and_then(PdfObject::as_dict)
            .is_some_and(|entries| !entries.is_empty())
    })
}

/// 一份页面资源处理出来的结果。
struct PageForms {
    /// （页面资源里的名字，内容组现在的对象号）：`/XObject` 里的内容组，`/ExtGState` 里软蒙版的组。
    drawn: Vec<(Vec<u8>, u32)>,
    /// 页面资源的 `/XObject` 要换指向的项。
    changes: Vec<(Vec<u8>, u32)>,
    /// 有补不了的软蒙版组。
    conflicts: bool,
}

struct Fixer<'a> {
    doc: &'a PdfDocument,
    /// 改过、新加的对象现在的样子。
    patched: BTreeMap<u32, PdfObject>,
    record: Record,
    unrepaired: BTreeSet<usize>,
    risky: bool,
    /// 下一个新对象号。
    next: u32,
    forms: BTreeMap<u32, Option<Arc<PdfStreamRef>>>,
    /// 内容组内容里出现的名字；解不开的记 `None`（当作什么都用到）。
    names: BTreeMap<u32, Option<Arc<BTreeSet<Vec<u8>>>>>,
    /// 借资源的内容组补成过的样子：原对象号 → [（补的资源，用的对象号）]。
    made: BTreeMap<u32, Vec<(PdfDict, u32)>>,
    /// 有自己资源的内容组已经处理过。
    owned: BTreeSet<u32>,
    /// 处理一份页面资源时，（借资源的内容组，外层自己有资源的内容组；页面是 0）→ 用的对象号。
    seen: BTreeMap<(u32, u32), u32>,
    /// 正在处理的地方出现了补不了的软蒙版组、外观流。
    conflicts: bool,
}

impl<'a> Fixer<'a> {
    fn new(doc: &'a PdfDocument) -> Self {
        Self {
            doc,
            patched: BTreeMap::new(),
            record: Record::default(),
            unrepaired: BTreeSet::new(),
            risky: false,
            next: IncrementalWriter::new(doc).next_number(),
            forms: BTreeMap::new(),
            names: BTreeMap::new(),
            made: BTreeMap::new(),
            owned: BTreeSet::new(),
            seen: BTreeMap::new(),
            conflicts: false,
        }
    }

    fn get(&self, number: u32) -> Option<PdfObject> {
        self.patched
            .get(&number)
            .cloned()
            .or_else(|| self.doc.object(number))
    }

    fn put(&mut self, number: u32, object: PdfObject) {
        self.patched.insert(number, object);
        self.record.objects.insert(number);
    }

    fn form(&mut self, number: u32) -> Option<Arc<PdfStreamRef>> {
        let doc = self.doc;
        self.forms
            .entry(number)
            .or_insert_with(|| form(doc, number).map(Arc::new))
            .clone()
    }

    fn lacks_resources(&mut self, number: u32) -> bool {
        let doc = self.doc;
        self.form(number)
            .is_some_and(|stream| resources_of(doc, &stream.dict).is_none())
    }

    fn names(&mut self, number: u32) -> Option<Arc<BTreeSet<Vec<u8>>>> {
        if let Some(known) = self.names.get(&number) {
            return known.clone();
        }
        let doc = self.doc;
        let names = self.form(number).and_then(|stream| {
            let (data, complete) = doc.decode_stream_checked(&stream);
            complete.then(|| names_in(&data)).flatten().map(Arc::new)
        });
        self.names.insert(number, names.clone());
        names
    }

    fn dict_in(&self, dict: &PdfDict, key: &[u8]) -> Option<PdfDict> {
        self.doc.resolve(dict.get(key))?.as_dict().cloned()
    }

    /// `resources` 的 `/XObject` 里指向内容组的项：（资源名，对象号）。
    fn xobject_forms(&mut self, resources: &PdfDict) -> Vec<(Vec<u8>, u32)> {
        let Some(entries) = self.dict_in(resources, b"XObject") else {
            return Vec::new();
        };
        entries
            .iter()
            .filter_map(|(name, value)| value.as_ref().map(|(number, _)| (name, number)))
            .filter_map(|(name, number)| self.form(number).map(|_| (name.to_vec(), number)))
            .collect()
    }

    /// 内容组 `number` 的内容里画到的内容组：（资源名，对象号）。名字按 `resources` 找。
    fn drawn_forms(&mut self, number: u32, resources: &PdfDict) -> Vec<(Vec<u8>, u32)> {
        let mut forms = self.xobject_forms(resources);
        if !forms.is_empty()
            && let Some(names) = self.names(number)
        {
            forms.retain(|(name, _)| names.contains(name));
        }
        forms
    }

    /// 内容组 `number` 和它里面同样借资源的内容组用到的名字（内容组按 `resources` 找）；有一个内容解不开时是
    /// `None`。
    fn all_names(&mut self, number: u32, resources: &PdfDict) -> Option<BTreeSet<Vec<u8>>> {
        let mut all = BTreeSet::new();
        let mut found = BTreeSet::from([number]);
        let mut queue = vec![number];
        while let Some(next) = queue.pop() {
            all.extend(self.names(next)?.iter().cloned());
            for (_, child) in self.drawn_forms(next, resources) {
                if self.lacks_resources(child) && found.insert(child) {
                    queue.push(child);
                }
            }
        }
        Some(all)
    }

    /// 补给借资源的内容组的资源：会被生成器删的几类只收 `names` 里的（`None` 全收），别的照抄。
    fn lent(&self, resources: &PdfDict, names: Option<&BTreeSet<Vec<u8>>>) -> PdfDict {
        let mut lent = PdfDict::new();
        for (key, value) in resources.iter() {
            let pruned = PRUNED
                .contains(&key)
                .then(|| self.doc.resolve(Some(value)))
                .flatten();
            let Some(entries) = pruned.as_ref().and_then(PdfObject::as_dict) else {
                lent.set(key, value.clone());
                continue;
            };
            let kept = entries
                .iter()
                .filter(|(name, _)| names.is_none_or(|names| names.contains(*name)))
                .map(|(name, value)| (name.to_vec(), value.clone()));
            lent.set(key, PdfObject::Dict(PdfDict::from_entries(kept)));
        }
        lent
    }

    /// `resources` 的 `/XObject` 里几项换指向，`/XObject` 写成直接的字典。
    fn remapped(&self, resources: &PdfDict, changes: &[(Vec<u8>, u32)]) -> PdfDict {
        let mut out = resources.clone();
        let mut entries = self.dict_in(resources, b"XObject").unwrap_or_default();
        for (name, number) in changes {
            entries.set(name, PdfObject::Ref(*number, 0));
        }
        out.set(b"XObject", PdfObject::Dict(entries));
        out
    }

    /// 内容组 `number` 画在资源是 `around` 的地方（页面，`owner` 是 0；或者自己有资源的内容组 `owner`），页面资源是
    /// `page`。返回这个地方该用哪个对象号：借资源的内容组在资源不一样的地方要复制一份。
    fn visit(
        &mut self,
        number: u32,
        around: &PdfDict,
        owner: u32,
        page: &PdfDict,
        path: &mut Vec<u32>,
    ) -> u32 {
        if self.owned.contains(&number) || path.len() >= MAX_DEPTH || path.contains(&number) {
            return number;
        }
        if let Some(&target) = self.seen.get(&(number, owner)) {
            return target;
        }
        let Some(stream) = self.form(number) else {
            return number;
        };
        path.push(number);
        let target = match resources_of(self.doc, &stream.dict) {
            Some(own) => {
                self.visit_owner(number, &stream, &own, page, path);
                number
            }
            None => {
                let target = self.visit_borrower(number, &stream, around, owner, page, path);
                self.seen.insert((number, owner), target);
                target
            }
        };
        path.pop();
        target
    }

    /// 自己有资源的内容组：里面借它资源的内容组照样补。和画在哪儿无关，做一次。
    fn visit_owner(
        &mut self,
        number: u32,
        stream: &PdfStreamRef,
        own: &PdfDict,
        page: &PdfDict,
        path: &mut Vec<u32>,
    ) {
        self.owned.insert(number);
        let (mut used, changes) = self.visit_children(number, own, number, page, path);
        used.extend(
            self.soft_masks(own, page)
                .into_iter()
                .map(|(_, target)| target),
        );
        self.record.children.entry(number).or_default().extend(used);
        if !changes.is_empty() {
            let mut patched = stream.clone();
            patched
                .dict
                .set(b"Resources", PdfObject::Dict(self.remapped(own, &changes)));
            self.put(number, PdfObject::Stream(patched));
        }
    }

    /// 借资源的内容组：从 `around` 补一份。
    fn visit_borrower(
        &mut self,
        number: u32,
        stream: &PdfStreamRef,
        around: &PdfDict,
        owner: u32,
        page: &PdfDict,
        path: &mut Vec<u32>,
    ) -> u32 {
        let names = self.all_names(number, around);
        let mut lent = self.lent(around, names.as_ref());
        let (used, changes) = self.visit_children(number, around, owner, page, path);
        if !changes.is_empty() {
            lent = self.remapped(&lent, &changes);
        }
        self.risky |= borrows_pruned(&lent);
        let known = self.made.get(&number).and_then(|made| {
            made.iter()
                .find(|(resources, _)| *resources == lent)
                .map(|&(_, target)| target)
        });
        let target = known.unwrap_or_else(|| {
            // 第一种资源补在原来的对象上，再有不一样的复制一份
            let target = if self.made.contains_key(&number) {
                self.next += 1;
                self.next - 1
            } else {
                number
            };
            let mut patched = stream.clone();
            patched
                .dict
                .set(b"Resources", PdfObject::Dict(lent.clone()));
            self.put(target, PdfObject::Stream(patched));
            self.made.entry(number).or_default().push((lent, target));
            target
        });
        self.record.children.entry(target).or_default().extend(used);
        target
    }

    /// 内容组 `number` 画到的内容组挨个处理，返回用到的对象号和要换指向的项（资源名，新对象号）。
    fn visit_children(
        &mut self,
        number: u32,
        resources: &PdfDict,
        owner: u32,
        page: &PdfDict,
        path: &mut Vec<u32>,
    ) -> (BTreeSet<u32>, Vec<(Vec<u8>, u32)>) {
        let mut used = BTreeSet::new();
        let mut changes = Vec::new();
        for (name, child) in self.drawn_forms(number, resources) {
            let target = self.visit(child, resources, owner, page, path);
            used.insert(target);
            if target != child {
                changes.push((name, target));
            }
        }
        (used, changes)
    }

    /// `resources` 的图形状态里的软蒙版组。它们没有资源时用的总是页面资源（`page`），不跟着内容组走。返回
    /// （图形状态名，组的对象号）；要复制的（不同页面资源不一样）图形状态改不了指向，记为补不了。
    fn soft_masks(&mut self, resources: &PdfDict, page: &PdfDict) -> Vec<(Vec<u8>, u32)> {
        let mut used = Vec::new();
        let Some(states) = self.dict_in(resources, b"ExtGState") else {
            return used;
        };
        for (name, value) in states.iter() {
            let group = self
                .doc
                .resolve(Some(value))
                .and_then(|state| state.as_dict().cloned())
                .and_then(|state| self.dict_in(&state, b"SMask"))
                .and_then(|mask| mask.get(b"G").and_then(PdfObject::as_ref));
            if let Some((number, _)) = group
                && self.form(number).is_some()
            {
                let target = self.visit(number, page, 0, page, &mut Vec::new());
                used.push((name.to_vec(), target));
                self.conflicts |= target != number;
            }
        }
        used
    }

    /// 批注的外观流也是内容组，没写资源的同样用页面资源。批注换不了指向，要复制的记为补不了。
    fn annotations(&mut self, page: &PdfDict, resources: &PdfDict) -> BTreeSet<u32> {
        let mut used = BTreeSet::new();
        let Some(PdfObject::Array(annots)) = self.doc.resolve(page.get(b"Annots")) else {
            return used;
        };
        for annot in &annots {
            let appearance = self
                .doc
                .resolve(Some(annot))
                .and_then(|annot| annot.as_dict().cloned())
                .and_then(|annot| self.dict_in(&annot, b"AP"));
            let Some(appearance) = appearance else {
                continue;
            };
            for (_, value) in appearance.iter() {
                for number in self.appearance_streams(value) {
                    let target = self.visit(number, resources, 0, resources, &mut Vec::new());
                    used.insert(target);
                    self.conflicts |= target != number;
                }
            }
        }
        used
    }

    /// 外观字典的一项：一条流，或者按状态分开的几条。
    fn appearance_streams(&self, value: &PdfObject) -> Vec<u32> {
        match (value, self.doc.resolve(Some(value))) {
            (PdfObject::Ref(number, _), Some(PdfObject::Stream(_))) => vec![*number],
            (_, Some(PdfObject::Dict(states))) => states
                .iter()
                .filter_map(|(_, state)| state.as_ref().map(|(number, _)| number))
                .collect(),
            _ => Vec::new(),
        }
    }

    /// 页面资源里的内容组、软蒙版组挨个处理。
    fn page_forms(&mut self, resources: &PdfDict) -> PageForms {
        self.seen.clear();
        self.conflicts = false;
        let mut drawn = Vec::new();
        let mut changes = Vec::new();
        for (name, number) in self.xobject_forms(resources) {
            let target = self.visit(number, resources, 0, resources, &mut Vec::new());
            drawn.push((name.clone(), target));
            if target != number {
                changes.push((name, target));
            }
        }
        drawn.extend(self.soft_masks(resources, resources));
        PageForms {
            drawn,
            changes,
            conflicts: self.conflicts,
        }
    }

    /// 页面内容里出现的名字；有一条流解不开时是 `None`（当作什么都用到）。
    fn page_names(&self, contents: &Contents) -> Option<BTreeSet<Vec<u8>>> {
        let streams: Vec<u32> = match contents {
            Contents::None => Vec::new(),
            Contents::Single(number) => vec![*number],
            Contents::Array(items) => items.iter().filter_map(|item| *item).collect(),
        };
        let mut data = Vec::new();
        for number in streams {
            if let Some(PdfObject::Stream(stream)) = self.doc.object_uncached(number) {
                let (decoded, complete) = self.doc.decode_stream_checked(&stream);
                if !complete {
                    return None;
                }
                data.extend(decoded);
                data.push(b' ');
            }
        }
        names_in(&data)
    }

    /// 给每一页画到的、借页面资源的内容组补资源。
    fn lend(&mut self, mistyped: &[Mistyped]) {
        // 类型写错的页没解析出内容，当作什么都画到
        let mut pages: Vec<Option<(u32, PdfDict, Option<Contents>)>> = walk_pages(self.doc)
            .into_iter()
            .map(|page| page.map(|page| (page.number, page.dict, Some(page.contents))))
            .collect();
        for page in mistyped {
            if let Some(slot) = pages.get_mut(page.index) {
                *slot = Some((page.number, page.dict.clone(), None));
            }
        }
        // 同一份间接的页面资源只处理一次
        let mut shared: BTreeMap<u32, Rc<PageForms>> = BTreeMap::new();
        for (index, page) in pages.into_iter().enumerate() {
            let Some((number, dict, contents)) = page else {
                continue;
            };
            let Some(resources) = page_attr(self.doc, &dict, b"Resources")
                .and_then(|resources| resources.as_dict().cloned())
            else {
                continue;
            };
            let key = resources_number(self.doc, &dict);
            let forms = match key.and_then(|key| shared.get(&key)) {
                Some(forms) => Rc::clone(forms),
                None => {
                    let forms = Rc::new(self.page_forms(&resources));
                    if let Some(key) = key {
                        shared.insert(key, Rc::clone(&forms));
                    }
                    forms
                }
            };
            self.seen.clear();
            self.conflicts = false;
            let mut used = self.annotations(&dict, &resources);
            let mut conflicts = forms.conflicts || self.conflicts;
            // 页面内容没画到的内容组改这一页用不着
            let names = contents
                .filter(|_| !forms.drawn.is_empty())
                .and_then(|contents| self.page_names(&contents));
            used.extend(
                forms
                    .drawn
                    .iter()
                    .filter(|(name, _)| names.as_ref().is_none_or(|names| names.contains(name)))
                    .map(|&(_, target)| target),
            );
            if !forms.changes.is_empty() {
                if self.repoint(number, &resources, &forms.changes) {
                    used.insert(number);
                } else {
                    conflicts = true;
                }
            }
            if conflicts {
                self.unrepaired.insert(index);
            }
            self.record.pages.insert(index, used);
        }
    }

    /// 页面资源换指向：写成页面字典里直接的一份。页字典没有对象号的改不了。
    fn repoint(&mut self, number: u32, resources: &PdfDict, changes: &[(Vec<u8>, u32)]) -> bool {
        let Some(PdfObject::Dict(mut page)) = (number != 0).then(|| self.get(number)).flatten()
        else {
            return false;
        };
        page.set(
            b"Resources",
            PdfObject::Dict(self.remapped(resources, changes)),
        );
        self.put(number, PdfObject::Dict(page));
        true
    }

    /// 类型写错的页改成 `Page`。
    fn retype(&mut self, page: &Mistyped) {
        let kind = PdfObject::Name(b"Page".to_vec());
        let number = if page.number != 0 {
            // 写进 /Kids 的是一条流时 PDFium 当不成页，生成时也不会因此中止
            let Some(PdfObject::Dict(mut dict)) = self.get(page.number) else {
                return;
            };
            dict.set(b"Type", kind);
            self.put(page.number, PdfObject::Dict(dict));
            page.number
        } else {
            // 页字典直接写在上层节点的 /Kids 里
            let Some(step) = page.path.last().filter(|step| step.node != 0) else {
                return;
            };
            let Some(PdfObject::Dict(mut node)) = self.get(step.node) else {
                return;
            };
            let Some(PdfObject::Array(mut kids)) = node.get(b"Kids").cloned() else {
                return;
            };
            let Some(PdfObject::Dict(dict)) = kids.get_mut(step.kid) else {
                return;
            };
            dict.set(b"Type", kind);
            node.set(b"Kids", PdfObject::Array(kids));
            self.put(step.node, PdfObject::Dict(node));
            step.node
        };
        self.record.retyped.insert(number, page.index);
    }

    fn finish(self) -> Result<Option<Repair>, WriteError> {
        if self.patched.is_empty() && self.unrepaired.is_empty() {
            return Ok(None);
        }
        let mut writer = IncrementalWriter::new(self.doc);
        for (number, object) in self.patched {
            if self.doc.has_object(number) {
                writer.replace(number, object)?;
            } else {
                writer.insert(number, 0, object);
            }
        }
        Ok(Some(Repair {
            bytes: writer.finish()?,
            record: self.record,
            unrepaired: self.unrepaired,
            risky: self.risky,
        }))
    }
}

#[cfg(test)]
mod tests;
