//! 无损优化（方案 9.1“优化保存”）：只改文件的写法，PDFium 解出来的内容一个字节都不变。
//!
//! 1. 内容完全相同的流合成一份，只合并图片、字体文件、ToUnicode、CIDToGIDMap、ICC 这几类：用到它们的地方只看内容，
//!    不认是哪一个对象。字典（不算 `/Length`）和数据都一样才算同一份；合并之后引用它们的字典可能也一样了（图片的软
//!    蒙版、色彩空间），再比，直到没有新的。表单 XObject、内容流、元数据和别的对象一律不合并。
//! 2. 没压缩的流和只有一层 Flate 的流用最高级别重新压缩，变小了才换。预测器照旧（只解开、压回 Flate 那一层）；
//!    解不开的、解出来超过 256 MB 的不动；别的过滤器（JPEG、JPX、JBIG2、CCITT、LZW、几层过滤器）一律不动。没压缩
//!    的元数据也不动：PDF/A 要求它不压缩。
//! 3. 合并掉的和从 trailer 顺着引用找不到的对象不写；0 代的非流对象装进压缩的对象流，交叉引用写成交叉引用流
//!    （[`write_packed`]）。
//!
//! 对象号不变。结果是确定的：同一份输入两次跑出来逐字节一样。

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::hash::{DefaultHasher, Hash, Hasher};

use super::save::{is_container, named_by_trailer, push_refs, reachable_from};
use crate::pdf::encode_flate;
use crate::pdf::filter::{DecodeParams, reflate};
use crate::pdf::object::{PdfDict, PdfObject, PdfStreamRef};
use crate::pdf::reader::{EntryLocation, MAX_OBJECT_NUMBER, PdfDocument};
use crate::pdf::writer::{WriteError, write_object, write_packed};

/// Flate 流解出来超过这么多字节就原样不动。
const MAX_INFLATED: u64 = 256 * 1024 * 1024;

/// 给没压缩的流加上 `/Filter /FlateDecode`，字典要多出这么多字节。
const FILTER_ENTRY: usize = "\n/Filter /FlateDecode".len();

/// 对象号 → (代号, 对象)。
type Objects = BTreeMap<u32, (u16, PdfObject)>;

/// 优化的结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OptimizedDocument {
    /// 写出的新文件。
    pub bytes: Vec<u8>,
    pub stats: OptimizeStats,
}

/// 优化做了什么。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct OptimizeStats {
    /// 合并掉的重复流个数。
    pub merged: usize,
    /// 换成更小压缩的流个数（原来没压缩的也算）。
    pub recompressed: usize,
    /// 换掉的流数据一共小了多少字节。
    pub recompress_saved: usize,
    /// 装进对象流的对象个数。
    pub packed: usize,
    /// 没有写出的对象个数：合并掉的，和从 trailer 顺着引用找不到的。
    pub dropped: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum OptimizeError {
    #[error("加密的文件不能优化")]
    Encrypted,
    #[error(transparent)]
    Write(#[from] WriteError),
}

/// 无损优化一份文件，见本模块开头。用在完整重写出来的字节上。
pub fn optimize(doc: &PdfDocument) -> Result<OptimizedDocument, OptimizeError> {
    if doc.encrypt.is_some() {
        return Err(OptimizeError::Encrypted);
    }
    let mut trailer = doc.trailer_dict().clone();
    let mut objects = load(doc);
    let total = objects.len();
    // 先合并一遍，重复的流只压一次；重新压缩之后，原来压法不同、内容相同的也一样了，再合并一遍
    let mut merged = merge_duplicates(&mut objects, &mut trailer);
    let shrunk = recompress(&mut objects);
    merged += merge_duplicates(&mut objects, &mut trailer);
    drop_unreferenced(&mut objects, &trailer);
    let first_free = first_free(&objects, &trailer);
    let (bytes, packed) = write_packed(&objects, &trailer, first_free)?;
    let kept = shrunk
        .iter()
        .filter(|(number, _)| objects.contains_key(number));
    let stats = OptimizeStats {
        merged,
        recompressed: kept.clone().count(),
        recompress_saved: kept.map(|(_, saved)| saved).sum(),
        packed,
        dropped: total - objects.len(),
    };
    Ok(OptimizedDocument { bytes, stats })
}

/// 在用的对象。对象流、交叉引用流是容器：里面的对象各自取出来，容器本身不要（[`is_container`]）。流的 `/Length`
/// 一律换成直接写的数。
fn load(doc: &PdfDocument) -> Objects {
    let named = named_by_trailer(doc.trailer_dict());
    let mut objects = Objects::new();
    for (number, generation, location) in doc.live_entries() {
        let Some(mut object) = doc.object_uncached(number) else {
            continue;
        };
        if is_container(&object) && !named.contains(&number) {
            continue;
        }
        if let PdfObject::Stream(stream) = &mut object {
            let length = i64::try_from(stream.data.len()).unwrap_or(i64::MAX);
            stream.dict.set(b"Length", PdfObject::Int(length));
        }
        let generation = match location {
            EntryLocation::Offset(_) => generation,
            EntryLocation::InStream { .. } => 0,
        };
        objects.insert(number, (generation, object));
    }
    objects
}

fn stream(objects: &Objects, number: u32) -> Option<&PdfStreamRef> {
    match objects.get(&number) {
        Some((_, PdfObject::Stream(stream))) => Some(stream),
        _ => None,
    }
}

/// 值本身；是引用时取它指的对象（只解一层），指不到时是 `None`。
fn value_of<'a>(objects: &'a Objects, value: Option<&'a PdfObject>) -> Option<&'a PdfObject> {
    match value? {
        PdfObject::Ref(number, _) => objects.get(number).map(|(_, object)| object),
        other => Some(other),
    }
}

fn name_of<'a>(objects: &'a Objects, dict: &'a PdfDict, key: &[u8]) -> Option<&'a [u8]> {
    value_of(objects, dict.get(key)).and_then(PdfObject::as_name)
}

/// 合并内容完全相同的流（只合并 [`mergeable`] 认的那几类），引用改成指向保留下来的那一份（对象号最小的），
/// 返回去掉的个数。
fn merge_duplicates(objects: &mut Objects, trailer: &mut PdfDict) -> usize {
    let hashes: BTreeMap<u32, u64> = mergeable(objects)
        .into_iter()
        .filter_map(|number| {
            let mut hasher = DefaultHasher::new();
            stream(objects, number)?.data.hash(&mut hasher);
            Some((number, hasher.finish()))
        })
        .collect();
    // 去掉的对象号 → 同样内容、对象号更小的那一个
    let mut replaced: BTreeMap<u32, u32> = BTreeMap::new();
    loop {
        // (字典, 数据长度, 数据哈希) → 这一组里内容各不相同的对象
        let mut groups: HashMap<(Vec<u8>, usize, u64), Vec<u32>> = HashMap::new();
        let before = replaced.len();
        for (&number, &hash) in &hashes {
            if replaced.contains_key(&number) {
                continue;
            }
            let Some(current) = stream(objects, number) else {
                continue;
            };
            let key = (
                comparable(&current.dict, objects, &replaced),
                current.data.len(),
                hash,
            );
            let group = groups.entry(key).or_default();
            let same = group
                .iter()
                .find(|&&other| stream(objects, other).is_some_and(|s| s.data == current.data));
            match same {
                Some(&first) => {
                    replaced.insert(number, first);
                }
                None => group.push(number),
            }
        }
        if replaced.len() == before {
            break;
        }
    }
    let targets: BTreeMap<u32, (u32, u16)> = replaced
        .keys()
        .map(|&number| {
            let to = kept_as(&replaced, number);
            let generation = objects.get(&to).map_or(0, |(generation, _)| *generation);
            (number, (to, generation))
        })
        .collect();
    if targets.is_empty() {
        return 0;
    }
    for number in targets.keys() {
        objects.remove(number);
    }
    for (_, object) in objects.values_mut() {
        redirect(object, &targets);
    }
    for value in trailer.values_mut() {
        redirect(value, &targets);
    }
    targets.len()
}

/// 可以合并的流：图片 XObject，字体描述里的 `/FontFile`、`/FontFile2`、`/FontFile3`，字体字典里的 `/ToUnicode`、
/// `/CIDToGIDMap`，ICC 色彩配置（`[/ICCBased 流]`、输出意图的 `/DestOutputProfile`）。表单 XObject 和元数据即使被
/// 这样引用也不算。
fn mergeable(objects: &Objects) -> BTreeSet<u32> {
    let mut found = BTreeSet::new();
    for (&number, (_, object)) in objects {
        if let PdfObject::Stream(current) = object
            && name_of(objects, &current.dict, b"Subtype") == Some(b"Image")
        {
            found.insert(number);
        }
        let mut pending = vec![object];
        while let Some(value) = pending.pop() {
            match value {
                PdfObject::Dict(dict) | PdfObject::Stream(PdfStreamRef { dict, .. }) => {
                    for (key, value) in dict.iter() {
                        if matches!(
                            key,
                            b"FontFile"
                                | b"FontFile2"
                                | b"FontFile3"
                                | b"ToUnicode"
                                | b"CIDToGIDMap"
                                | b"DestOutputProfile"
                        ) && let PdfObject::Ref(target, _) = value
                        {
                            found.insert(*target);
                        }
                        pending.push(value);
                    }
                }
                PdfObject::Array(items) => {
                    if let [PdfObject::Name(name), PdfObject::Ref(target, _)] = items.as_slice()
                        && name == b"ICCBased"
                    {
                        found.insert(*target);
                    }
                    pending.extend(items);
                }
                _ => {}
            }
        }
    }
    found.retain(|&number| {
        stream(objects, number).is_some_and(|s| {
            name_of(objects, &s.dict, b"Subtype") != Some(b"Form")
                && name_of(objects, &s.dict, b"Type") != Some(b"Metadata")
        })
    });
    found
}

/// 两条流的字典是不是一个意思，比这串字节：键排好序、不算 `/Length`，引用换成合并之后保留下来的号；引用到的数组和
/// 数值展开来比（色彩空间各写各的一份也认得出来），流只比对象号，字典除了 `/DecodeParms` 也只比对象号（可选内容组
/// 这些认的就是哪一个对象）。
fn comparable(dict: &PdfDict, objects: &Objects, replaced: &BTreeMap<u32, u32>) -> Vec<u8> {
    let mut entries: Vec<(&[u8], PdfObject)> = dict
        .iter()
        .filter(|(key, _)| *key != b"Length")
        .map(|(key, value)| {
            let dicts = key == b"DecodeParms";
            (
                key,
                expand(value, objects, replaced, dicts, &mut Vec::new()),
            )
        })
        .collect();
    entries.sort_by(|a, b| a.0.cmp(b.0));
    let sorted = PdfDict::from_entries(entries.into_iter().map(|(k, v)| (k.to_vec(), v)));
    let mut out = Vec::new();
    write_object(&mut out, &PdfObject::Dict(sorted));
    out
}

/// [`comparable`] 里的一个值。`dicts` 为真时引用到的字典也展开；`open` 是正在展开的对象，绕回来或者套得太深时
/// 按引用比。
fn expand(
    value: &PdfObject,
    objects: &Objects,
    replaced: &BTreeMap<u32, u32>,
    dicts: bool,
    open: &mut Vec<u32>,
) -> PdfObject {
    match value {
        PdfObject::Ref(number, _) => {
            let number = kept_as(replaced, *number);
            match objects.get(&number) {
                Some((_, PdfObject::Stream(_))) | None => PdfObject::Ref(number, 0),
                Some((_, PdfObject::Dict(_))) if !dicts => PdfObject::Ref(number, 0),
                Some((_, target)) if open.len() < 8 && !open.contains(&number) => {
                    open.push(number);
                    let expanded = expand(target, objects, replaced, dicts, open);
                    open.pop();
                    expanded
                }
                Some(_) => PdfObject::Ref(number, 0),
            }
        }
        PdfObject::Array(items) => PdfObject::Array(
            items
                .iter()
                .map(|item| expand(item, objects, replaced, dicts, open))
                .collect(),
        ),
        PdfObject::Dict(dict) => {
            let mut entries: Vec<(Vec<u8>, PdfObject)> = dict
                .iter()
                .map(|(k, v)| (k.to_vec(), expand(v, objects, replaced, dicts, open)))
                .collect();
            entries.sort_by(|a, b| a.0.cmp(&b.0));
            PdfObject::Dict(PdfDict::from_entries(entries))
        }
        other => other.clone(),
    }
}

/// 顺着合并记录找到保留下来的那一个。记录只从大号指向小号，不会绕回来。
fn kept_as(replaced: &BTreeMap<u32, u32>, mut number: u32) -> u32 {
    while let Some(&next) = replaced.get(&number) {
        number = next;
    }
    number
}

/// 把对象里指向合并掉的对象的引用改成指向保留下来的那一个。
fn redirect(object: &mut PdfObject, targets: &BTreeMap<u32, (u32, u16)>) {
    match object {
        PdfObject::Ref(number, generation) => {
            if let Some(&(to, to_generation)) = targets.get(number) {
                *number = to;
                *generation = to_generation;
            }
        }
        PdfObject::Array(items) => items.iter_mut().for_each(|item| redirect(item, targets)),
        PdfObject::Dict(dict) => dict.values_mut().for_each(|v| redirect(v, targets)),
        PdfObject::Stream(stream) => stream.dict.values_mut().for_each(|v| redirect(v, targets)),
        _ => {}
    }
}

/// 重新压缩能变小的流，返回换掉的对象号和各自省下的字节数。
fn recompress(objects: &mut Objects) -> BTreeMap<u32, usize> {
    let numbers: Vec<u32> = objects.keys().copied().collect();
    let mut shrunk = BTreeMap::new();
    for number in numbers {
        let Some((data, add_filter)) = stream(objects, number).and_then(|s| smaller(s, objects))
        else {
            continue;
        };
        let Some((_, PdfObject::Stream(current))) = objects.get_mut(&number) else {
            continue;
        };
        shrunk.insert(number, current.data.len() - data.len());
        if add_filter {
            current
                .dict
                .set(b"Filter", PdfObject::Name(b"FlateDecode".to_vec()));
            current.dict.remove(b"DecodeParms");
        }
        let length = i64::try_from(data.len()).unwrap_or(i64::MAX);
        current.dict.set(b"Length", PdfObject::Int(length));
        current.data = data;
    }
    shrunk
}

/// 这条流重新压缩之后更小的数据，和要不要加上 `/Filter`。不该动、解不开、不会变小时是 `None`。
fn smaller(current: &PdfStreamRef, objects: &Objects) -> Option<(Vec<u8>, bool)> {
    let dict = &current.dict;
    // 数据在别的文件里
    if dict.get(b"F").is_some() {
        return None;
    }
    let kind = name_of(objects, dict, b"Type");
    // trailer 直接指着的容器原样带着
    if matches!(kind, Some(b"ObjStm" | b"XRef")) {
        return None;
    }
    match filter_names(objects, dict.get(b"Filter"))?.as_slice() {
        [] => {
            // PDF/A 要求元数据不压缩
            if kind == Some(b"Metadata") {
                return None;
            }
            let data = encode_flate(&current.data);
            (data.len() + FILTER_ENTRY < current.data.len()).then_some((data, true))
        }
        [b"FlateDecode" | b"Fl"] => {
            // 和解码时一样取参数：/Filter 是数组时只认参数数组里的第一项
            let parms = value_of(objects, dict.get(b"DecodeParms"));
            let parms = match (value_of(objects, dict.get(b"Filter")), parms) {
                (Some(PdfObject::Array(_)), Some(PdfObject::Array(items))) => {
                    value_of(objects, items.first())
                }
                (Some(PdfObject::Array(_)), _) => None,
                (_, parms) => parms,
            };
            // 参数无效时 PDFium 用原始字节，重压就变了
            DecodeParams::read(parms, &|value| value_of(objects, Some(value)).cloned())?;
            let data = reflate(&current.data, MAX_INFLATED)?;
            (data.len() < current.data.len()).then_some((data, false))
        }
        _ => None,
    }
}

/// `/Filter` 里的过滤器名；写法不对（不是名字、数组里有别的东西）时是 `None`。
fn filter_names<'a>(objects: &'a Objects, value: Option<&'a PdfObject>) -> Option<Vec<&'a [u8]>> {
    match value_of(objects, value) {
        None | Some(PdfObject::Null) => Some(Vec::new()),
        Some(PdfObject::Name(name)) => Some(vec![name]),
        Some(PdfObject::Array(items)) => items
            .iter()
            .map(|item| value_of(objects, Some(item)).and_then(PdfObject::as_name))
            .collect(),
        Some(_) => None,
    }
}

/// 去掉从 trailer 顺着引用找不到的对象：只有合并掉的流引用过的、原来单独放流长度的数。
fn drop_unreferenced(objects: &mut Objects, trailer: &PdfDict) {
    let seen = reachable_from(trailer, |number, pending| {
        if let Some((_, object)) = objects.get(&number) {
            push_refs(object, pending);
        }
    });
    objects.retain(|number, _| seen.contains(number));
}

/// 新的对象流、交叉引用流从这个号起：比写出的对象和它们引用到的号都大，免得指向不存在对象的引用指到新对象上。
/// 大得离谱的引用号不算（PDFium 本来就不认）。
fn first_free(objects: &Objects, trailer: &PdfDict) -> u32 {
    let mut refs = Vec::new();
    for (_, object) in objects.values() {
        push_refs(object, &mut refs);
    }
    for (_, value) in trailer.iter() {
        push_refs(value, &mut refs);
    }
    let referenced = refs
        .into_iter()
        .filter(|&number| number < MAX_OBJECT_NUMBER / 2)
        .max()
        .unwrap_or(0);
    let used = objects.keys().next_back().copied().unwrap_or(0);
    used.max(referenced) + 1
}

#[cfg(test)]
mod tests {
    use std::io::Write as _;

    use super::*;
    use crate::pdf::pages::walk_pages;

    /// 一个对象的字典体。
    fn object(body: &str) -> Vec<u8> {
        body.as_bytes().to_vec()
    }

    /// 一条流：`dict` 是字典里除 `/Length` 以外的项。
    fn stream_object(dict: &str, data: &[u8]) -> Vec<u8> {
        let mut out = format!("<< {dict} /Length {} >>\nstream\n", data.len()).into_bytes();
        out.extend_from_slice(data);
        out.extend_from_slice(b"\nendstream");
        out
    }

    fn flate(data: &[u8], level: u32) -> Vec<u8> {
        let mut encoder =
            flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::new(level));
        encoder.write_all(data).unwrap();
        encoder.finish().unwrap()
    }

    /// 可以压缩、又不是清一色的图片数据。
    fn pixels(seed: u8) -> Vec<u8> {
        (0..4096u32)
            .map(|i| ((i / 64 + i % 7) as u8).wrapping_add(seed))
            .collect()
    }

    /// 压不小的数据（线性同余序列）。
    fn noise(len: usize) -> Vec<u8> {
        let mut state = 1u32;
        (0..len)
            .map(|_| {
                state = state.wrapping_mul(1_103_515_245).wrapping_add(12_345);
                (state >> 16) as u8
            })
            .collect()
    }

    const GRAY: &str = "/Type /XObject /Subtype /Image /Width 64 /Height 64 /BitsPerComponent 8 \
                        /ColorSpace /DeviceGray";

    /// 1 是目录、2 是页树、3 是页面（资源字典是 `resources`），`objects` 依次从 4 号起。
    fn document(resources: &str, objects: Vec<Vec<u8>>, trailer_extra: &str) -> Vec<u8> {
        let mut all = vec![
            object("<< /Type /Catalog /Pages 2 0 R >>"),
            object("<< /Type /Pages /Kids [3 0 R] /Count 1 >>"),
            object(&format!(
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Resources {resources} >>"
            )),
        ];
        all.extend(objects);
        pdf(&all, trailer_extra)
    }

    /// 经典交叉引用表的 PDF，对象号从 1 起依次给。
    fn pdf(objects: &[Vec<u8>], trailer_extra: &str) -> Vec<u8> {
        let mut out = b"%PDF-1.6\n".to_vec();
        let mut offsets = Vec::new();
        for (index, body) in objects.iter().enumerate() {
            offsets.push(out.len());
            out.extend_from_slice(format!("{} 0 obj\n", index + 1).as_bytes());
            out.extend_from_slice(body);
            out.extend_from_slice(b"\nendobj\n");
        }
        let xref = out.len();
        let size = objects.len() + 1;
        out.extend_from_slice(format!("xref\n0 {size}\n0000000000 65535 f \n").as_bytes());
        for offset in offsets {
            out.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes());
        }
        out.extend_from_slice(
            format!(
                "trailer\n<< /Size {size} /Root 1 0 R {trailer_extra} >>\nstartxref\n{xref}\n%%EOF\n"
            )
            .as_bytes(),
        );
        out
    }

    /// 优化两遍结果要一样；返回第一遍的结果和读回来的文档。
    fn run(raw: Vec<u8>) -> (OptimizedDocument, PdfDocument) {
        let doc = PdfDocument::load(raw).unwrap();
        let first = optimize(&doc).unwrap();
        assert_eq!(optimize(&doc).unwrap(), first, "同一份输入两次结果一样");
        let again = PdfDocument::load(first.bytes.clone()).unwrap();
        assert!(!again.rebuilt, "新文件的交叉引用读得了");
        assert!(again.uses_xref_stream);
        let twice = optimize(&again).unwrap();
        assert_eq!(twice.bytes, first.bytes, "再优化一遍不变");
        (first, again)
    }

    fn stream_of(doc: &PdfDocument, number: u32) -> PdfStreamRef {
        match doc.object(number) {
            Some(PdfObject::Stream(stream)) => stream,
            other => panic!("对象 {number} 不是流：{other:?}"),
        }
    }

    fn resources(doc: &PdfDocument) -> PdfDict {
        let page = walk_pages(doc)[0].clone().unwrap();
        doc.resolve(page.dict.get(b"Resources"))
            .and_then(|r| r.as_dict().cloned())
            .unwrap()
    }

    /// 页面 `/XObject` 里名字依次指着哪些对象。
    fn xobjects(doc: &PdfDocument) -> Vec<u32> {
        let dict = doc
            .resolve(resources(doc).get(b"XObject"))
            .and_then(|x| x.as_dict().cloned())
            .unwrap();
        dict.iter()
            .map(|(_, value)| value.as_ref().unwrap().0)
            .collect()
    }

    fn has(doc: &PdfDocument, number: u32) -> bool {
        doc.object(number).is_some()
    }

    /// 写出的流对象号，不算对象流、交叉引用流（它们可以用合并掉的对象腾出来的号）。
    fn data_streams(doc: &PdfDocument) -> Vec<u32> {
        doc.live_entries()
            .into_iter()
            .map(|(number, _, _)| number)
            .filter(|&number| {
                matches!(
                    doc.object(number),
                    Some(object @ PdfObject::Stream(_)) if !is_container(&object)
                )
            })
            .collect()
    }

    #[test]
    fn the_same_image_three_times_is_kept_once() {
        let image = stream_object(
            &format!("{GRAY} /Filter /FlateDecode"),
            &flate(&pixels(0), 1),
        );
        // 7 号（/Info）不在交叉引用里：悬空引用原样留着
        let raw = document(
            "<< /XObject << /A 4 0 R /B 5 0 R /C 6 0 R >> >>",
            vec![image.clone(), image.clone(), image],
            "/Info 7 0 R /ID [<01> <02>]",
        );
        let (result, doc) = run(raw);
        assert_eq!(result.stats.merged, 2);
        assert_eq!(xobjects(&doc), [4, 4, 4]);
        assert!(has(&doc, 4) && !has(&doc, 5) && !has(&doc, 6));
        assert_eq!(doc.decode_stream(&stream_of(&doc, 4)), pixels(0));
        assert_eq!(result.stats.recompressed, 1, "压得更小了");
        // 悬空引用指的号不分给新的对象流、交叉引用流
        assert!(!has(&doc, 7));
        assert_eq!(doc.trailer_dict().get(b"Info"), Some(&PdfObject::Ref(7, 0)));
        assert_eq!(
            doc.trailer_dict()
                .get(b"ID")
                .map(|id| id.as_array().map(<[_]>::len)),
            Some(Some(2))
        );
    }

    #[test]
    fn images_with_different_soft_masks_stay_apart() {
        let mask = |seed| stream_object(GRAY, &pixels(seed));
        let image = |mask: u32| stream_object(&format!("{GRAY} /SMask {mask} 0 R"), &pixels(9));
        let raw = document(
            "<< /XObject << /A 4 0 R /B 5 0 R >> >>",
            vec![image(6), image(7), mask(1), mask(2)],
            "",
        );
        let (result, doc) = run(raw);
        assert_eq!(result.stats.merged, 0);
        assert_eq!(xobjects(&doc), [4, 5]);
        assert!(has(&doc, 6) && has(&doc, 7));
    }

    /// 软蒙版合并之后两张图的字典才一样，要再比一轮；色彩空间各写各的一份数组也认得出来。
    #[test]
    fn merging_goes_on_until_nothing_new_matches() {
        let mask = stream_object(GRAY, &pixels(1));
        let image = |mask: u32, space: u32| {
            stream_object(
                &format!(
                    "/Subtype /Image /Width 64 /Height 64 /BitsPerComponent 8 /SMask {mask} 0 R \
                     /ColorSpace {space} 0 R"
                ),
                &pixels(5),
            )
        };
        let profile = stream_object("/N 1", &pixels(3));
        let raw = document(
            "<< /XObject << /A 4 0 R /B 5 0 R >> >>",
            vec![
                image(6, 8),
                image(7, 9),
                mask.clone(),
                mask,
                object("[/ICCBased 10 0 R]"),
                object("[/ICCBased 11 0 R]"),
                profile.clone(),
                profile,
            ],
            "",
        );
        let (result, doc) = run(raw);
        assert_eq!(result.stats.merged, 3, "软蒙版、色彩配置、图片各一个");
        assert_eq!(xobjects(&doc), [4, 4]);
        assert_eq!(data_streams(&doc), [4, 6, 10]);
        assert!(has(&doc, 8) && !has(&doc, 9), "没人引用的色彩空间数组不写");
    }

    #[test]
    fn the_way_the_length_is_written_does_not_keep_streams_apart() {
        let data = b"begincmap 1 beginbfchar <01> <4E00> endbfchar endcmap";
        let mut indirect = b"<< /Length 8 0 R >>\nstream\n".to_vec();
        indirect.extend_from_slice(data);
        indirect.extend_from_slice(b"\nendstream");
        let font = |map: u32| object(&format!("<< /Type /Font /ToUnicode {map} 0 R >>"));
        let raw = document(
            "<< /Font << /F1 4 0 R /F2 5 0 R >> >>",
            vec![
                font(6),
                font(7),
                stream_object("", data),
                indirect,
                object(&data.len().to_string()),
            ],
            "",
        );
        let (result, doc) = run(raw);
        assert_eq!(result.stats.merged, 1);
        assert_eq!(data_streams(&doc), [6]);
        let number_objects = doc
            .live_entries()
            .into_iter()
            .filter(|&(n, _, _)| matches!(doc.object(n), Some(PdfObject::Int(_))))
            .count();
        assert_eq!(number_objects, 0, "单独放长度的数也不带了");
        let fonts: Vec<PdfDict> = [4, 5]
            .iter()
            .map(|&n| doc.object(n).unwrap().as_dict().unwrap().clone())
            .collect();
        for font in &fonts {
            assert_eq!(font.get(b"ToUnicode"), Some(&PdfObject::Ref(6, 0)));
        }
        assert_eq!(doc.decode_stream(&stream_of(&doc, 6)), data);
    }

    /// 表单 XObject、内容流、元数据和别的流即使一模一样也不合并。
    #[test]
    fn forms_contents_and_other_streams_are_never_merged() {
        let form = stream_object(
            "/Type /XObject /Subtype /Form /BBox [0 0 10 10]",
            b"0 0 10 10 re f",
        );
        let other = stream_object("/Type /Metadata /Subtype /XML", b"<x:xmpmeta/>");
        let content = stream_object("", b"0 0 10 10 re f");
        let mut catalog_objects = vec![
            form.clone(),
            form,
            content.clone(),
            content,
            other.clone(),
            other,
        ];
        catalog_objects.push(object("<< /Type /Annot /Metadata 8 0 R /Extra 9 0 R >>"));
        let raw = document(
            "<< /XObject << /A 4 0 R /B 5 0 R >> /Properties << /P 10 0 R >> \
              /ExtGState << /C1 6 0 R /C2 7 0 R >> >>",
            catalog_objects,
            "",
        );
        let (result, doc) = run(raw);
        assert_eq!(result.stats.merged, 0);
        for number in 4..=10 {
            assert!(has(&doc, number), "{number}");
        }
    }

    #[test]
    fn a_stream_that_would_not_shrink_is_left_alone() {
        let best = encode_flate(&pixels(0));
        let random = noise(3000);
        let raw = document(
            "<< /XObject << /A 4 0 R /B 5 0 R >> >>",
            vec![
                stream_object(&format!("{GRAY} /Filter /FlateDecode"), &best),
                stream_object(GRAY, &random),
            ],
            "",
        );
        let (result, doc) = run(raw);
        assert_eq!(result.stats.recompressed, 0);
        assert_eq!(stream_of(&doc, 4).data, best);
        let second = stream_of(&doc, 5);
        assert_eq!(second.data, random);
        assert_eq!(second.dict.get(b"Filter"), None);
    }

    #[test]
    fn unfiltered_streams_are_compressed_except_metadata() {
        let text = b"0 0 10 10 re f ".repeat(100);
        let raw = document(
            "<< /XObject << /A 4 0 R >> /Properties << /P 5 0 R >> >>",
            vec![
                stream_object("/Subtype /Form /BBox [0 0 1 1] /DecodeParms << >>", &text),
                stream_object("/Type /Metadata /Subtype /XML", &text),
            ],
            "",
        );
        let (result, doc) = run(raw);
        assert_eq!(result.stats.recompressed, 1);
        assert!(result.stats.recompress_saved > 1000);
        let form = stream_of(&doc, 4);
        assert_eq!(
            form.dict.get(b"Filter"),
            Some(&PdfObject::Name(b"FlateDecode".to_vec()))
        );
        assert_eq!(form.dict.get(b"DecodeParms"), None);
        assert_eq!(doc.decode_stream(&form), text);
        let metadata = stream_of(&doc, 5);
        assert_eq!(metadata.data, text);
        assert_eq!(metadata.dict.get(b"Filter"), None);
    }

    #[test]
    fn flate_data_that_does_not_decode_is_left_alone() {
        let good = flate(&pixels(0), 0);
        let truncated = &good[..good.len() / 2];
        let raw = document(
            "<< /XObject << /A 4 0 R /B 5 0 R /C 6 0 R >> >>",
            vec![
                stream_object(&format!("{GRAY} /Filter /FlateDecode"), b"not zlib at all"),
                stream_object(&format!("{GRAY} /Filter /FlateDecode"), truncated),
                // 预测器参数无效：PDFium 整条流按原始字节用
                stream_object(
                    &format!(
                        "{GRAY} /Filter /FlateDecode \
                         /DecodeParms << /Predictor 12 /Columns -1 >>"
                    ),
                    &good,
                ),
            ],
            "",
        );
        let (result, doc) = run(raw);
        assert_eq!(result.stats.recompressed, 0);
        assert_eq!(stream_of(&doc, 4).data, b"not zlib at all");
        assert_eq!(stream_of(&doc, 5).data, truncated);
        assert_eq!(stream_of(&doc, 6).data, good);
    }

    /// Brotli 的流比 Flate 紧，不解开重压。
    #[test]
    fn brotli_streams_are_left_alone() {
        let packed = crate::pdf::filter::brotli_stored(&pixels(0));
        let raw = document(
            "<< /XObject << /A 4 0 R >> >>",
            vec![stream_object(
                &format!("{GRAY} /Filter /BrotliDecode"),
                &packed,
            )],
            "",
        );
        let (result, doc) = run(raw);
        assert_eq!(result.stats.recompressed, 0);
        let kept = stream_of(&doc, 4);
        assert_eq!(kept.data, packed);
        assert_eq!(
            kept.dict.get(b"Filter"),
            Some(&PdfObject::Name(b"BrotliDecode".to_vec()))
        );
    }

    /// 别的过滤器、几层过滤器一律不动。
    #[test]
    fn other_filters_are_left_alone() {
        let packed = flate(&pixels(0), 0);
        let raw = document(
            "<< /XObject << /A 4 0 R /B 5 0 R >> >>",
            vec![
                stream_object(
                    &format!("{GRAY} /Filter [/FlateDecode /FlateDecode]"),
                    &packed,
                ),
                stream_object(&format!("{GRAY} /Filter /DCTDecode"), &packed),
            ],
            "",
        );
        let (result, doc) = run(raw);
        assert_eq!(result.stats.recompressed, 0);
        assert_eq!(stream_of(&doc, 4).data, packed);
        assert_eq!(stream_of(&doc, 5).data, packed);
    }

    #[test]
    fn predictor_streams_keep_their_pixels() {
        // PNG 的 Up 预测器：每行一个过滤类型字节
        let rows: Vec<u8> = (0..64u8)
            .flat_map(|row| {
                std::iter::once(2u8).chain((0..64u8).map(move |c| row.wrapping_add(c % 3)))
            })
            .collect();
        let raw = document(
            "<< /XObject << /A 4 0 R /B 5 0 R >> >>",
            vec![
                stream_object(
                    &format!(
                        "{GRAY} /Filter /FlateDecode /DecodeParms << /Predictor 12 /Columns 64 >>"
                    ),
                    &flate(&rows, 0),
                ),
                stream_object(
                    &format!("{GRAY} /Filter [/Fl] /DecodeParms [<< /Predictor 12 /Columns 64 >>]"),
                    &flate(&rows, 1),
                ),
            ],
            "",
        );
        let before = PdfDocument::load(raw.clone()).unwrap();
        let expected: Vec<Vec<u8>> = [4, 5]
            .iter()
            .map(|&n| before.decode_stream(&stream_of(&before, n)))
            .collect();
        let (result, doc) = run(raw);
        assert!(result.stats.recompressed >= 1);
        for (number, expected) in [4, 5].into_iter().zip(&expected) {
            // 两张图的数据一样、只是 /Filter 的写法不同，不合并也不改写法
            assert_eq!(&doc.decode_stream(&stream_of(&doc, number)), expected);
        }
        assert_eq!(
            stream_of(&doc, 4).dict.get(b"DecodeParms"),
            stream_of(&before, 4).dict.get(b"DecodeParms")
        );
    }

    /// 书签、附件、表单域、隐藏图层这些非流对象装进对象流，读回来和原来一样；对象流每条最多 200 个。
    #[test]
    fn objects_packed_into_object_streams_read_back_the_same() {
        let annots: Vec<String> = (0..450).map(|i| format!("{} 0 R", 4 + i)).collect();
        let mut objects: Vec<Vec<u8>> = (0..450)
            .map(|i| {
                object(&format!(
                    "<< /Type /Annot /Subtype /Widget /FT /Tx /T (f{i}) /Rect [0 0 1 1] >>"
                ))
            })
            .collect();
        objects.push(object(
            "<< /Type /Catalog /Pages 2 0 R /Outlines 455 0 R /AcroForm << /Fields [4 0 R] >> \
              /Names << /EmbeddedFiles << /Names [(a.txt) 456 0 R] >> >> \
              /OCProperties << /OCGs [458 0 R] /D << /OFF [458 0 R] >> >> >>",
        ));
        objects.push(object("<< /Type /Outlines /First 459 0 R /Count 1 >>"));
        objects.push(object(
            "<< /Type /Filespec /F (a.txt) /EF << /F 457 0 R >> >>",
        ));
        objects.push(stream_object(
            "/Type /EmbeddedFile",
            b"attached file contents",
        ));
        objects.push(object("<< /Type /OCG /Name (backdrop) >>"));
        objects.push(object(
            "<< /Title <FEFF4E66> /Parent 455 0 R /Dest [3 0 R /Fit] >>",
        ));
        let mut all = vec![
            object("<< /Type /Catalog /Pages 2 0 R >>"),
            object("<< /Type /Pages /Kids [3 0 R] /Count 1 >>"),
            object(&format!(
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100.5 100] /Annots [{}] >>",
                annots.join(" ")
            )),
        ];
        all.extend(objects);
        // /Root 换成后面那个带着书签、附件、表单、图层的目录
        let mut raw = pdf(&all, "");
        let at = raw.windows(12).rposition(|w| w == b"/Root 1 0 R ").unwrap();
        raw.splice(at..at + 12, b"/Root 454 0 R".iter().copied());
        let before = PdfDocument::load(raw.clone()).unwrap();
        let expected: Vec<(u32, PdfObject)> = reachable_from(before.trailer_dict(), |n, refs| {
            if let Some(object) = before.object(n) {
                push_refs(&object, refs);
            }
        })
        .into_iter()
        .map(|n| (n, before.object(n).unwrap()))
        .collect();
        let (result, doc) = run(raw);
        assert!(result.stats.packed > 450);
        for (number, object) in &expected {
            let again = doc.object(*number).unwrap();
            match (&again, object) {
                (PdfObject::Stream(a), PdfObject::Stream(b)) => {
                    assert_eq!(doc.decode_stream(a), before.decode_stream(b), "{number}");
                    assert!(!doc.is_compressed(*number), "流不进对象流");
                }
                _ => {
                    assert_eq!(&again, object, "{number}");
                    assert!(doc.is_compressed(*number), "{number} 装进了对象流");
                }
            }
        }
        assert!(!has(&doc, 1), "原来的目录没有引用了");
        let sizes: Vec<i64> = doc
            .live_entries()
            .into_iter()
            .filter_map(|(number, _, _)| match doc.object(number) {
                Some(PdfObject::Stream(s))
                    if s.dict.get(b"Type").and_then(PdfObject::as_name) == Some(b"ObjStm") =>
                {
                    s.dict.get(b"N").and_then(PdfObject::as_int)
                }
                _ => None,
            })
            .collect();
        assert_eq!(sizes.len(), 3);
        assert!(sizes.iter().all(|&n| n <= 200), "{sizes:?}");
        assert_eq!(sizes.iter().sum::<i64>(), result.stats.packed as i64);
    }

    /// 代号不是 0 的对象不能进对象流。
    #[test]
    fn objects_with_a_generation_stay_outside_object_streams() {
        let raw = document("<< >>", vec![object("<< /Type /Font >>")], "");
        let text = String::from_utf8(raw).unwrap();
        let text = text
            .replace("4 0 obj", "4 3 obj")
            // 换进去的和换掉的一样长，交叉引用里的偏移不变
            .replace("/Resources << >>", "/R 4 3 R        ");
        let mut text = text;
        let pos = text.rfind("00000 n").unwrap();
        text.replace_range(pos..pos + 5, "00003");
        let (_, doc) = run(text.into_bytes());
        assert_eq!(doc.generation(4), 3);
        assert!(!doc.is_compressed(4) && doc.is_compressed(3));
        assert!(has(&doc, 4));
    }

    #[test]
    fn encrypted_files_are_refused() {
        let raw = document(
            "<< >>",
            vec![object(
                "<< /Filter /Standard /V 1 /R 2 /O (o) /U (u) /P -4 >>",
            )],
            "/Encrypt 4 0 R",
        );
        let doc = PdfDocument::load(raw).unwrap();
        assert_eq!(optimize(&doc), Err(OptimizeError::Encrypted));
    }
}
