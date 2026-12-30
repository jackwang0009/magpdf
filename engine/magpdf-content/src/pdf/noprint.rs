//! 不打印的对象（方案 10.6，《文件私有数据格式规范》6.5）：会话里只在对象身上记私有标记
//! `/MagPDF << /NoPrint (1) >>`；写文件时把带标记的那一段内容包进 `/OC /MagPDFNoPrint BDC … EMC`，页面（或内容组）
//! 资源的 `/Properties` 里指向一个“打印时关掉”的可选内容组，组登记进文档目录。别的阅读器照组的打印状态就不打了。
//! PDFium 的接口写不了按资源名字引用的标记内容、也改不了资源，这里用读写层补。加了密的文件照样改（[`Crypt`]）。

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::Arc;

use super::crypt::Crypt;
use super::filter::encode_flate;
use super::object::{PdfDict, PdfObject, PdfStreamRef};
use super::overlay::{array_at, catalog, contains, dict_at, lists, name_object, registered};
use super::pages::{PageInfo, walk_pages};
use super::reader::PdfDocument;
use super::writer::{IncrementalWriter, WriteError};
use crate::content::inline::handle_begin_image;
use crate::content::parser::{Element, Obj, StreamParser, dict_get, name_decode};

/// 对象私有标记 `/MagPDF` 里记“不打印”的键。
pub const KEY: &str = "NoPrint";
/// 页面资源 `/Properties` 里的名字；可选内容组的字典里也用这个键记身份。
pub const GROUP: &str = "MagPDFNoPrint";
/// 私有标记的名字（和套打底图、OCR 文字层用的同一个）。
const MARK: &[u8] = b"MagPDF";
/// 图层在阅读器图层面板里的名字。
const LAYER_NAME: &str = "不打印";
/// 内容组最多往下看几层。
const MAX_DEPTH: usize = 16;

#[derive(Debug, thiserror::Error)]
pub enum NoPrintError {
    #[error("写不打印的设置时文件读不了：{0}")]
    Read(#[from] super::Error),
    #[error("这份加密的文件推不出密钥，不打印的设置写不进去")]
    Crypt,
    #[error("文件没有文档目录")]
    NoCatalog,
    #[error(transparent)]
    Write(#[from] WriteError),
}

/// `bytes` 里有没有提到我们的组（名字不会加密，PDFium 写出的文件里原样出现）。
pub fn mentioned(bytes: &[u8]) -> bool {
    contains(bytes, GROUP.as_bytes())
}

/// 给 `bytes`（PDFium 刚写出的一份）里带不打印标记的内容补上图层、登记可选内容组；没有带标记的了就把我们的组
/// 和资源里的名字去掉。`candidates`：可能有新记号的页（`bytes` 里的页序号）；资源里已经提到我们的组的页总是看。
/// `password`：打开文件的口令（没有时给空串）。什么都不用改时返回 `None`。
pub fn apply(
    bytes: &Arc<Vec<u8>>,
    candidates: &BTreeSet<usize>,
    password: &str,
) -> Result<Option<Vec<u8>>, NoPrintError> {
    let pdf = PdfDocument::load_shared(Arc::clone(bytes))?;
    let crypt = match pdf.encrypt {
        Some(_) => Some(Crypt::open(&pdf, password).ok_or(NoPrintError::Crypt)?),
        None => None,
    };
    let mut editor = Editor::new(&pdf, crypt);
    let registered_groups = editor.registered_groups();
    let pages = walk_pages(&pdf);
    let mut memo = HashMap::new();
    let targets: Vec<&PageInfo> = pages
        .iter()
        .enumerate()
        .filter_map(|(index, page)| Some((index, page.as_ref()?)))
        .filter(|&(index, page)| {
            page.number != 0
                && (candidates.contains(&index)
                    || editor.mentions(page.resources.as_ref(), &mut memo, 0))
        })
        .map(|(_, page)| page)
        .collect();
    if targets.is_empty() && registered_groups.is_empty() {
        return Ok(None);
    }
    let pieces = editor.pieces(&pages, &targets);
    if pieces.iter().any(|piece| piece.scan.marked) {
        let group = editor.group(&registered_groups, &pieces);
        for piece in &pieces {
            if !piece.scan.wraps.is_empty() {
                editor.rewrite(piece);
            }
            if !piece.scan.wraps.is_empty() || piece.scan.uses || editor.has_entry(&piece.resources)
            {
                editor.set_entry(&piece.resources, group);
            }
        }
        editor.register(group)?;
    } else {
        for piece in &pieces {
            editor.remove_entry(&piece.resources);
        }
        editor.unregister(&registered_groups)?;
    }
    editor.finish()
}

/// 导出图片画页面快照用：把我们这个组的打印状态改成打开，带着它的对象照屏幕上的样子画。没有时是 `None`。
pub fn shown_in_print(bytes: &[u8]) -> Option<Vec<u8>> {
    if !mentioned(bytes) {
        return None;
    }
    let pdf = PdfDocument::load(bytes.to_vec()).ok()?;
    if pdf.encrypt.is_some() {
        return None;
    }
    let mut writer = IncrementalWriter::new(&pdf);
    for (number, _, _) in pdf.live_entries() {
        let Some(PdfObject::Dict(mut dict)) = pdf.object(number) else {
            continue;
        };
        if !is_group(&pdf, &dict) {
            continue;
        }
        let mut usage = dict_at(&pdf, &dict, b"Usage");
        usage.set(b"Print", state(b"PrintState", b"ON"));
        dict.set(b"Usage", PdfObject::Dict(usage));
        writer.replace(number, PdfObject::Dict(dict)).ok()?;
    }
    if writer.is_empty() {
        return None;
    }
    writer.finish().ok()
}

pub(super) fn is_group(pdf: &PdfDocument, dict: &PdfDict) -> bool {
    dict.get(GROUP.as_bytes()).is_some()
        && pdf
            .resolve(dict.get(b"Type"))
            .is_some_and(|kind| kind.as_name() == Some(b"OCG".as_slice()))
}

fn state(key: &[u8], value: &[u8]) -> PdfObject {
    PdfObject::Dict(PdfDict::from_entries([(key.to_vec(), name_object(value))]))
}

/// 不打印图层的可选内容组。`name`：`/Name` 的字节（加了密的文件里是密文）。
fn layer_group(name: Vec<u8>) -> PdfObject {
    let usage = PdfDict::from_entries([
        (b"View".to_vec(), state(b"ViewState", b"ON")),
        (b"Print".to_vec(), state(b"PrintState", b"OFF")),
    ]);
    PdfObject::Dict(PdfDict::from_entries([
        (b"Type".to_vec(), name_object(b"OCG")),
        (b"Name".to_vec(), PdfObject::Str(name)),
        (b"Usage".to_vec(), PdfObject::Dict(usage)),
        (GROUP.as_bytes().to_vec(), PdfObject::Int(1)),
    ]))
}

/// 资源字典在哪：从 `owner` 号对象的字典起依次走 `path` 这几个键，碰到间接引用换到那个对象上。
#[derive(Debug, Clone)]
struct Place {
    owner: u32,
    path: Vec<Vec<u8>>,
}

impl Place {
    fn key(&self) -> Vec<&[u8]> {
        self.path.iter().map(Vec::as_slice).collect()
    }
}

/// 一段要看的内容：页面的一条内容流（或几条接在一起），或者一个内容组。
struct Piece {
    resources: Place,
    data: Vec<u8>,
    scan: Scan,
    target: Target,
}

/// 改过的内容写到哪。
#[derive(Debug, Clone, Copy)]
enum Target {
    /// 原地换掉这条流的数据：内容组，或者只归一页用的页面内容流。
    Stream(u32),
    /// 这一页的内容换成新的一条流（原来是几条接起来看的，或者流和别的页共用）。
    Page(u32),
}

/// 一段内容里和不打印有关的东西。
#[derive(Debug, Default, PartialEq, Eq)]
struct Scan {
    /// 要包起来的几段（起止偏移），不重叠、从前到后。
    wraps: Vec<(usize, usize)>,
    /// 有带不打印标记的内容。
    marked: bool,
    /// 内容里有按名字引用我们这个组的地方。
    uses: bool,
    /// 这一段里开的标记内容都在这一段里合上，也没有合上别处开的。
    balanced: bool,
}

struct Editor<'a> {
    pdf: &'a PdfDocument,
    crypt: Option<Crypt>,
    /// 改过的、新加的对象。
    edits: BTreeMap<u32, PdfObject>,
    /// 下一个新对象的号。
    next: u32,
}

impl<'a> Editor<'a> {
    fn new(pdf: &'a PdfDocument, crypt: Option<Crypt>) -> Self {
        Self {
            pdf,
            crypt,
            edits: BTreeMap::new(),
            next: IncrementalWriter::new(pdf).next_number(),
        }
    }

    fn current(&self, number: u32) -> Option<PdfObject> {
        self.edits
            .get(&number)
            .cloned()
            .or_else(|| self.pdf.object(number))
    }

    /// 解开一层引用。
    fn resolve(&self, value: Option<&PdfObject>) -> Option<PdfObject> {
        match value? {
            PdfObject::Ref(number, _) => self.current(*number),
            other => Some(other.clone()),
        }
    }

    fn resolve_dict(&self, value: Option<&PdfObject>) -> Option<PdfDict> {
        self.resolve(value)?.as_dict().cloned()
    }

    /// `number` 号对象里沿 `path`（不经间接引用）走到的字典。
    fn read(&self, number: u32, path: &[Vec<u8>]) -> Option<PdfDict> {
        let mut dict = self.current(number)?.as_dict()?.clone();
        for key in path {
            dict = match dict.get(key)? {
                PdfObject::Dict(inner) => inner.clone(),
                _ => return None,
            };
        }
        Some(dict)
    }

    /// 从 `owner` 起沿 `path` 走，碰到间接引用换到那个对象上：最后那个字典写在哪个对象里、在里面的路径。
    fn locate(&self, owner: u32, path: &[&[u8]]) -> (u32, Vec<Vec<u8>>) {
        let mut at = owner;
        let mut inline: Vec<Vec<u8>> = Vec::new();
        for &key in path {
            match self
                .read(at, &inline)
                .as_ref()
                .and_then(|dict| dict.get(key))
            {
                Some(&PdfObject::Ref(number, _)) => {
                    at = number;
                    inline.clear();
                }
                _ => inline.push(key.to_vec()),
            }
        }
        (at, inline)
    }

    /// 改 [`Self::locate`] 找到的那个字典，路上缺的字典补空的。
    fn modify(&mut self, owner: u32, path: &[&[u8]], change: impl FnOnce(&mut PdfDict)) {
        let (number, inline) = self.locate(owner, path);
        let Some(mut object) = self.current(number) else {
            return;
        };
        let mut dict = match &mut object {
            PdfObject::Dict(dict) => dict,
            PdfObject::Stream(stream) => &mut stream.dict,
            _ => return,
        };
        for key in &inline {
            if !matches!(dict.get(key), Some(PdfObject::Dict(_))) {
                dict.set(key, PdfObject::Dict(PdfDict::new()));
            }
            dict = match dict.get_mut(key) {
                Some(PdfObject::Dict(inner)) => inner,
                _ => return,
            };
        }
        change(dict);
        self.edits.insert(number, object);
    }

    /// 改 `owner` 沿 `path` 走到的字典里 `key` 这个数组（数组是间接对象时改那个对象），没有时补一个。
    fn modify_array(
        &mut self,
        owner: u32,
        path: &[&[u8]],
        key: &[u8],
        change: impl FnOnce(&mut Vec<PdfObject>),
    ) {
        let (number, inline) = self.locate(owner, path);
        let held = self
            .read(number, &inline)
            .and_then(|dict| dict.get(key).cloned());
        if let Some(PdfObject::Ref(array, _)) = held {
            if let Some(PdfObject::Array(mut items)) = self.current(array) {
                change(&mut items);
                self.edits.insert(array, PdfObject::Array(items));
            }
            return;
        }
        let mut items = match held {
            Some(PdfObject::Array(items)) => items,
            _ => Vec::new(),
        };
        change(&mut items);
        self.modify(owner, path, |dict| dict.set(key, PdfObject::Array(items)));
    }

    /// 资源里（连同用到的内容组里）有没有提到我们的组。
    fn mentions(
        &self,
        resources: Option<&PdfDict>,
        memo: &mut HashMap<u32, bool>,
        depth: usize,
    ) -> bool {
        let Some(resources) = resources else {
            return false;
        };
        if self
            .resolve_dict(resources.get(b"Properties"))
            .is_some_and(|properties| properties.get(GROUP.as_bytes()).is_some())
        {
            return true;
        }
        if depth >= MAX_DEPTH {
            return false;
        }
        self.forms(resources).into_iter().any(|(number, dict)| {
            if let Some(&known) = memo.get(&number) {
                return known;
            }
            // 先记“没有”，内容组引用到自己时不会转圈
            memo.insert(number, false);
            let own = self.resolve_dict(dict.get(b"Resources"));
            let found = self.mentions(own.as_ref(), memo, depth + 1);
            memo.insert(number, found);
            found
        })
    }

    /// 资源里的内容组：对象号和流字典。
    fn forms(&self, resources: &PdfDict) -> Vec<(u32, PdfDict)> {
        let Some(xobjects) = self.resolve_dict(resources.get(b"XObject")) else {
            return Vec::new();
        };
        xobjects
            .iter()
            .filter_map(|(_, value)| {
                let &PdfObject::Ref(number, _) = value else {
                    return None;
                };
                match self.current(number)? {
                    PdfObject::Stream(stream)
                        if stream.dict.get(b"Subtype").and_then(PdfObject::as_name)
                            == Some(b"Form".as_slice()) =>
                    {
                        Some((number, stream.dict))
                    }
                    _ => None,
                }
            })
            .collect()
    }

    /// 页面的资源字典写在哪：页面自己的，或者页树上第一个带 `/Resources` 的节点。
    fn page_resources(&self, page: &PageInfo) -> Place {
        let mut owner = page.number;
        let mut dict = page.dict.clone();
        let mut seen = BTreeSet::new();
        while dict.get(b"Resources").is_none() && seen.insert(owner) {
            let Some(&PdfObject::Ref(parent, _)) = dict.get(b"Parent") else {
                break;
            };
            let Some(next) = self.resolve_dict(dict.get(b"Parent")) else {
                break;
            };
            owner = parent;
            dict = next;
        }
        if dict.get(b"Resources").is_none() {
            owner = page.number;
        }
        Place {
            owner,
            path: vec![b"Resources".to_vec()],
        }
    }

    /// 流对象解开（解密、解过滤器）以后的数据；不是流、解不全时是 `None`。
    fn plain(&self, number: u32) -> Option<Vec<u8>> {
        let PdfObject::Stream(mut stream) = self.pdf.object(number)? else {
            return None;
        };
        if let Some(crypt) = &self.crypt {
            stream.data = crypt.decrypt_stream(number, self.pdf.generation(number), &stream.data);
        }
        let (data, complete) = self.pdf.decode_stream_checked(&stream);
        complete.then_some(data)
    }

    /// 资源里 `/Properties` 这一项的字典。
    fn property(&self, resources: &Place, name: &[u8]) -> Option<PdfDict> {
        let (owner, path) = self.locate(resources.owner, &resources.key());
        let resources = self.read(owner, &path)?;
        let properties = self.resolve_dict(resources.get(b"Properties"))?;
        self.resolve_dict(properties.get(name))
    }

    fn scan(&self, data: &[u8], resources: &Place) -> Scan {
        scan(data, &|name| self.property(resources, name))
    }

    /// 要看的页的内容和用到的内容组。`pages` 是全部页（数内容流被用了几次）。
    fn pieces(&self, pages: &[Option<PageInfo>], targets: &[&PageInfo]) -> Vec<Piece> {
        let mut uses: HashMap<u32, usize> = HashMap::new();
        for page in pages.iter().flatten() {
            for number in page.contents.stream_numbers() {
                *uses.entry(number).or_default() += 1;
            }
        }
        let mut pieces = Vec::new();
        let mut visited = BTreeSet::new();
        for &page in targets {
            let resources = self.page_resources(page);
            self.page_pieces(page, &resources, &uses, &mut pieces);
            let mut queue = vec![(page.resources.clone(), resources, 0)];
            while let Some((dict, place, depth)) = queue.pop() {
                let Some(dict) = dict else {
                    continue;
                };
                for (number, form) in self.forms(&dict) {
                    if !visited.insert(number) {
                        continue;
                    }
                    // 内容组没有自己的资源时用页面的
                    let (own, place) = match self.resolve_dict(form.get(b"Resources")) {
                        Some(own) => (
                            Some(own),
                            Place {
                                owner: number,
                                path: vec![b"Resources".to_vec()],
                            },
                        ),
                        None => (page.resources.clone(), place.clone()),
                    };
                    if let Some(data) = self.plain(number) {
                        let scan = self.scan(&data, &place);
                        pieces.push(Piece {
                            resources: place.clone(),
                            data,
                            scan,
                            target: Target::Stream(number),
                        });
                    }
                    if depth < MAX_DEPTH {
                        queue.push((own, place, depth + 1));
                    }
                }
            }
        }
        pieces
    }

    /// 一页自己的内容。几条流里的标记内容不成对、或者流和别处共用时接在一起看。
    fn page_pieces(
        &self,
        page: &PageInfo,
        resources: &Place,
        uses: &HashMap<u32, usize>,
        pieces: &mut Vec<Piece>,
    ) {
        let numbers = page.contents.stream_numbers();
        let streams: Vec<(u32, Option<Vec<u8>>)> = numbers
            .iter()
            .map(|&number| (number, self.plain(number)))
            .collect();
        let scans: Vec<Option<Scan>> = streams
            .iter()
            .map(|(_, data)| data.as_deref().map(|data| self.scan(data, resources)))
            .collect();
        let shared = numbers
            .iter()
            .any(|number| uses.get(number).copied().unwrap_or(0) > 1);
        let balanced = scans.iter().flatten().all(|scan| scan.balanced);
        if streams.len() > 1 && (!balanced || shared) && scans.iter().all(Option::is_some) {
            let data = streams
                .iter()
                .filter_map(|(_, data)| data.as_deref())
                .collect::<Vec<_>>()
                .join(&b'\n');
            let scan = self.scan(&data, resources);
            pieces.push(Piece {
                resources: resources.clone(),
                data,
                scan,
                target: Target::Page(page.number),
            });
            return;
        }
        // 只有一条流、又和别处共用时给这一页另起一条；几条流的原地改（改到的记号在流里面，共用的页看到的一样）
        let alone = streams.len() == 1 && shared;
        for ((number, data), scan) in streams.into_iter().zip(scans) {
            if let (Some(data), Some(scan)) = (data, scan) {
                let target = if alone {
                    Target::Page(page.number)
                } else {
                    Target::Stream(number)
                };
                pieces.push(Piece {
                    resources: resources.clone(),
                    data,
                    scan,
                    target,
                });
            }
        }
    }

    /// 把这一段里要包的地方包上，写回去。
    fn rewrite(&mut self, piece: &Piece) {
        let data = wrapped(&piece.data, &piece.scan.wraps);
        match piece.target {
            Target::Stream(number) => {
                let Some(PdfObject::Stream(stream)) = self.current(number) else {
                    return;
                };
                let generation = self.pdf.generation(number);
                self.set_stream(number, generation, stream.dict, &data);
            }
            Target::Page(page) => {
                let number = self.next;
                self.next += 1;
                self.set_stream(number, 0, PdfDict::new(), &data);
                self.modify(page, &[], |dict| {
                    dict.set(b"Contents", PdfObject::Ref(number, 0));
                });
            }
        }
    }

    /// 把第 `number` 号流对象的内容换成 `data`：重新压缩，加了密的加密。
    fn set_stream(&mut self, number: u32, generation: u16, mut dict: PdfDict, data: &[u8]) {
        for key in [&b"DecodeParms"[..], b"DL"] {
            dict.remove(key);
        }
        dict.set(b"Filter", name_object(b"FlateDecode"));
        let mut data = encode_flate(data);
        if let Some(crypt) = &self.crypt {
            data = crypt.encrypt_stream(number, generation, &data);
        }
        self.edits.insert(
            number,
            PdfObject::Stream(PdfStreamRef {
                dict,
                data,
                span: (0, 0),
            }),
        );
    }

    /// 页树引用得到、登记在目录里的我们的组。
    fn registered_groups(&self) -> Vec<u32> {
        let Some((_, catalog)) = catalog(self.pdf) else {
            return Vec::new();
        };
        let properties = dict_at(self.pdf, &catalog, b"OCProperties");
        array_at(self.pdf, &properties, b"OCGs")
            .iter()
            .filter_map(|item| item.as_ref().map(|(number, _)| number))
            .filter(|&number| self.is_our_group(number))
            .collect()
    }

    fn is_our_group(&self, number: u32) -> bool {
        self.current(number)
            .and_then(|object| object.as_dict().cloned())
            .is_some_and(|dict| is_group(self.pdf, &dict))
    }

    /// 全文件用同一个组：登记过的，页面资源里指着的，都没有时新建一个。
    fn group(&mut self, registered_groups: &[u32], pieces: &[Piece]) -> u32 {
        if let Some(&group) = registered_groups.first() {
            return group;
        }
        let pointed = pieces.iter().find_map(|piece| {
            let (owner, path) = self.locate(piece.resources.owner, &piece.resources.key());
            let properties = self.resolve_dict(self.read(owner, &path)?.get(b"Properties"))?;
            let (number, _) = properties.get(GROUP.as_bytes())?.as_ref()?;
            self.is_our_group(number).then_some(number)
        });
        if let Some(group) = pointed {
            return group;
        }
        let number = self.next;
        self.next += 1;
        let mut name = vec![0xFE, 0xFF];
        name.extend(LAYER_NAME.encode_utf16().flat_map(u16::to_be_bytes));
        if let Some(crypt) = &self.crypt {
            name = crypt.encrypt_string(number, 0, &name);
        }
        self.edits.insert(number, layer_group(name));
        number
    }

    /// 资源的 `/Properties` 里有没有我们的名字。
    fn has_entry(&self, resources: &Place) -> bool {
        let (owner, path) = self.locate(resources.owner, &resources.key());
        self.read(owner, &path)
            .and_then(|resources| self.resolve_dict(resources.get(b"Properties")))
            .is_some_and(|properties| properties.get(GROUP.as_bytes()).is_some())
    }

    fn set_entry(&mut self, resources: &Place, group: u32) {
        let mut path = resources.key();
        path.push(b"Properties");
        let target = PdfObject::Ref(group, 0);
        let (owner, inline) = self.locate(resources.owner, &path);
        if self
            .read(owner, &inline)
            .is_some_and(|properties| properties.get(GROUP.as_bytes()) == Some(&target))
        {
            return;
        }
        self.modify(resources.owner, &path, |properties| {
            properties.set(GROUP.as_bytes(), target);
        });
    }

    fn remove_entry(&mut self, resources: &Place) {
        if !self.has_entry(resources) {
            return;
        }
        let mut path = resources.key();
        path.push(b"Properties");
        let mut empty = false;
        self.modify(resources.owner, &path, |properties| {
            properties.remove(GROUP.as_bytes());
            empty = properties.is_empty();
        });
        if empty {
            self.modify(resources.owner, &resources.key(), |resources| {
                if matches!(resources.get(b"Properties"), Some(PdfObject::Dict(d)) if d.is_empty())
                {
                    resources.remove(b"Properties");
                }
            });
        }
    }

    /// 把组登记进文档目录：`/OCGs`，`/D` 的 `/Order`、`/ON`、`/AS`、`/Locked`，原有的图层和配置原样保留。
    /// 在原来写着的对象里改（加密文件里的字符串不能挪地方）。
    fn register(&mut self, group: u32) -> Result<(), NoPrintError> {
        let pdf = self.pdf;
        let (number, catalog) = catalog(pdf).ok_or(NoPrintError::NoCatalog)?;
        if registered(pdf, &dict_at(pdf, &catalog, b"OCProperties"), group) {
            return Ok(());
        }
        let reference = PdfObject::Ref(group, 0);
        self.modify_array(number, &[b"OCProperties"], b"OCGs", |items| {
            if !lists(pdf, Some(&PdfObject::Array(items.clone())), group, 0) {
                items.push(PdfObject::Ref(group, 0));
            }
        });
        for key in [&b"Order"[..], b"ON", b"Locked"] {
            let append = |items: &mut Vec<PdfObject>| {
                if !items.contains(&reference) {
                    items.push(reference.clone());
                }
            };
            self.modify_array(number, &[b"OCProperties", b"D"], key, append);
        }
        self.modify_array(number, &[b"OCProperties", b"D"], b"AS", |rules| {
            for event in [&b"Print"[..], b"View"] {
                rules.push(PdfObject::Dict(PdfDict::from_entries([
                    (b"Event".to_vec(), name_object(event)),
                    (b"OCGs".to_vec(), PdfObject::Array(vec![reference.clone()])),
                    (
                        b"Category".to_vec(),
                        PdfObject::Array(vec![name_object(event)]),
                    ),
                ])));
            }
        });
        Ok(())
    }

    /// 把这几个组从目录里撤掉；一个组都不剩时连 `/OCProperties` 一起去掉。
    fn unregister(&mut self, groups: &[u32]) -> Result<(), NoPrintError> {
        if groups.is_empty() {
            return Ok(());
        }
        let (number, _) = catalog(self.pdf).ok_or(NoPrintError::NoCatalog)?;
        let gone: BTreeSet<u32> = groups.iter().copied().collect();
        let keep = |items: &mut Vec<PdfObject>| retain(items, &gone);
        self.modify_array(number, &[b"OCProperties"], b"OCGs", keep);
        for key in [&b"Order"[..], b"ON", b"OFF", b"Locked"] {
            self.modify_array(number, &[b"OCProperties", b"D"], key, keep);
        }
        // 自动状态的规则只含名字和引用，读出来改好再整个写回去
        let rules: Vec<PdfObject> = {
            let (owner, path) = self.locate(number, &[b"OCProperties", b"D"]);
            let rules = self
                .read(owner, &path)
                .and_then(|config| self.resolve(config.get(b"AS")));
            let items = match rules {
                Some(PdfObject::Array(items)) => items,
                _ => Vec::new(),
            };
            items
                .into_iter()
                .filter_map(|rule| {
                    let mut dict = self.resolve_dict(Some(&rule))?;
                    let mut listed = match self.resolve(dict.get(b"OCGs")) {
                        Some(PdfObject::Array(items)) => items,
                        _ => Vec::new(),
                    };
                    let before = listed.len();
                    retain(&mut listed, &gone);
                    if listed.len() == before {
                        return Some(rule);
                    }
                    if listed.is_empty() {
                        return None;
                    }
                    dict.set(b"OCGs", PdfObject::Array(listed));
                    Some(PdfObject::Dict(dict))
                })
                .collect()
        };
        self.modify_array(number, &[b"OCProperties", b"D"], b"AS", |items| {
            *items = rules;
        });
        let (owner, path) = self.locate(number, &[b"OCProperties"]);
        let left = self
            .read(owner, &path)
            .and_then(|properties| self.resolve(properties.get(b"OCGs")));
        if matches!(left, Some(PdfObject::Array(ref items)) if items.is_empty()) {
            self.modify(number, &[], |catalog| catalog.remove(b"OCProperties"));
        }
        Ok(())
    }

    fn finish(self) -> Result<Option<Vec<u8>>, NoPrintError> {
        if self.edits.is_empty() {
            return Ok(None);
        }
        let mut writer = IncrementalWriter::new(self.pdf);
        for (number, object) in self.edits {
            if self.pdf.has_object(number) {
                writer.replace(number, object)?;
            } else {
                writer.insert(number, 0, object);
            }
        }
        Ok(Some(writer.finish()?))
    }
}

/// 数组里去掉指向 `gone` 的引用（`/Order` 里套着的子数组一起找）。
fn retain(items: &mut Vec<PdfObject>, gone: &BTreeSet<u32>) {
    items.retain_mut(|item| match item {
        PdfObject::Ref(number, _) => !gone.contains(number),
        PdfObject::Array(inner) => {
            retain(inner, gone);
            true
        }
        _ => true,
    });
}

/// 在 `wraps` 这几段外面套上 `/OC /MagPDFNoPrint BDC … EMC`。
fn wrapped(data: &[u8], wraps: &[(usize, usize)]) -> Vec<u8> {
    let mut out = Vec::with_capacity(data.len() + wraps.len() * 40);
    let mut at = 0;
    for &(start, end) in wraps {
        out.extend_from_slice(&data[at..start]);
        out.extend_from_slice(format!("/OC /{GROUP} BDC\n").as_bytes());
        out.extend_from_slice(&data[start..end]);
        out.extend_from_slice(b"\nEMC");
        at = end;
    }
    out.extend_from_slice(&data[at..]);
    out
}

/// 一个操作数。
enum Operand {
    Name(Vec<u8>),
    Dict(Vec<(Vec<u8>, Obj)>),
    Other,
}

/// 开着的一层标记内容。
enum Open {
    /// 我们的图层。
    Ours,
    /// 要包起来的不打印标记，从这个偏移起。
    Wrap(usize),
    Other,
}

fn scan(data: &[u8], property: &dyn Fn(&[u8]) -> Option<PdfDict>) -> Scan {
    let mut found = Scan {
        balanced: true,
        ..Scan::default()
    };
    let mut parser = StreamParser::new(data);
    let mut operands: Vec<(usize, Operand)> = Vec::new();
    let mut open: Vec<Open> = Vec::new();
    loop {
        match parser.next_element() {
            Element::EndOfData => break,
            Element::Number => operands.push((parser.start(), Operand::Other)),
            Element::Name => {
                let name = name_decode(parser.word().get(1..).unwrap_or_default());
                operands.push((parser.start(), Operand::Name(name)));
            }
            Element::Other => {
                let start = parser.start();
                let operand = match parser.take_object() {
                    Some(Obj::Dict(dict)) => Operand::Dict(dict),
                    _ => Operand::Other,
                };
                operands.push((start, operand));
            }
            Element::Keyword => {
                match parser.word() {
                    b"BDC" => {
                        let layer = match operands.as_slice() {
                            [.., (start, tag), (_, props)] => {
                                classify(*start, tag, props, property, &open, &mut found)
                            }
                            _ => Open::Other,
                        };
                        open.push(layer);
                    }
                    b"BMC" => open.push(Open::Other),
                    b"EMC" => match open.pop() {
                        Some(Open::Wrap(start)) => found.wraps.push((start, parser.pos())),
                        Some(_) => {}
                        None => found.balanced = false,
                    },
                    b"BI" => {
                        // 内联图像的数据不是内容，跳过去；读不下去就到这里为止
                        let skipped = handle_begin_image(&mut parser, &|_| None);
                        if skipped.is_err() {
                            break;
                        }
                    }
                    _ => {}
                }
                operands.clear();
            }
        }
    }
    found.balanced &= open.is_empty();
    found
}

/// `tag props BDC` 开的是哪一种。`start` 是标签的偏移，`open` 是外面开着的几层。
fn classify(
    start: usize,
    tag: &Operand,
    props: &Operand,
    property: &dyn Fn(&[u8]) -> Option<PdfDict>,
    open: &[Open],
    found: &mut Scan,
) -> Open {
    let Operand::Name(tag) = tag else {
        return Open::Other;
    };
    if tag == b"OC" {
        let Operand::Name(name) = props else {
            return Open::Other;
        };
        let ours = name == GROUP.as_bytes()
            || property(name).is_some_and(|dict| dict.get(GROUP.as_bytes()).is_some());
        if ours {
            found.uses = true;
            return Open::Ours;
        }
        return Open::Other;
    }
    if tag != MARK {
        return Open::Other;
    }
    let marked = match props {
        Operand::Dict(dict) => dict_get(dict, KEY.as_bytes()).is_some_and(|value| match value {
            Obj::Str(text) => text == b"1",
            Obj::Bool(on) => *on,
            other => other.get_number() != 0.0,
        }),
        Operand::Name(name) => {
            property(name).is_some_and(|dict| dict.get(KEY.as_bytes()).is_some_and(on))
        }
        Operand::Other => false,
    };
    if !marked {
        return Open::Other;
    }
    found.marked = true;
    let inside = open
        .iter()
        .any(|layer| matches!(layer, Open::Ours | Open::Wrap(_)));
    if inside {
        Open::Other
    } else {
        Open::Wrap(start)
    }
}

/// 记号的值算不算开着：`(1)`、非零的数、`true`。
fn on(value: &PdfObject) -> bool {
    match value {
        PdfObject::Str(text) => text == b"1",
        PdfObject::Bool(on) => *on,
        other => other.get_number() != 0.0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::content::Content;
    use crate::pdf::reader::tests::{CATALOG, PAGES, build};

    fn stream(content: &str) -> String {
        format!(
            "<< /Length {} >>\nstream\n{content}\nendstream",
            content.len()
        )
    }

    const MARKED: &str = "q 1 0 0 rg 10 10 20 20 re f Q\n/MagPDF <</NoPrint (1)>> BDC\n\
        q 0 1 0 rg 40 10 20 20 re f Q\nEMC\n";

    fn one_page(content: &str) -> Vec<u8> {
        let page = "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Contents 4 0 R \
                    /Resources << >> >>";
        build(
            &[(1, CATALOG), (2, PAGES), (3, page), (4, &stream(content))],
            "",
        )
    }

    fn contents(doc: &PdfDocument, page: usize) -> String {
        let info = walk_pages(doc).swap_remove(page).unwrap();
        String::from_utf8(Content::read(doc, &info.contents).data).unwrap()
    }

    fn all(pages: usize) -> BTreeSet<usize> {
        (0..pages).collect()
    }

    fn run(bytes: Vec<u8>, pages: &BTreeSet<usize>) -> Option<Vec<u8>> {
        apply(&Arc::new(bytes), pages, "").unwrap()
    }

    #[test]
    fn marked_content_is_wrapped_and_the_group_registered_once() {
        let out = run(one_page(MARKED), &all(1)).expect("要改");
        assert!(mentioned(&out));
        let doc = PdfDocument::load(out.clone()).unwrap();
        let content = contents(&doc, 0);
        assert!(
            content.contains("/OC /MagPDFNoPrint BDC\n/MagPDF <</NoPrint (1)>> BDC"),
            "{content}"
        );
        assert_eq!(content.matches("EMC").count(), 2);
        // 组登记了，资源指着它
        let (_, catalog) = catalog(&doc).unwrap();
        let properties = dict_at(&doc, &catalog, b"OCProperties");
        let groups = array_at(&doc, &properties, b"OCGs");
        assert_eq!(groups.len(), 1);
        let (group, _) = groups[0].as_ref().unwrap();
        assert!(registered(&doc, &properties, group));
        let info = walk_pages(&doc).swap_remove(0).unwrap();
        let names = dict_at(&doc, &info.resources.unwrap(), b"Properties");
        assert_eq!(names.get(GROUP.as_bytes()), Some(&PdfObject::Ref(group, 0)));
        // 再过一遍什么都不改
        assert_eq!(run(out, &all(1)), None);
    }

    #[test]
    fn a_file_without_marks_is_left_alone() {
        let plain = one_page("q 1 0 0 rg 10 10 20 20 re f Q");
        assert_eq!(run(plain, &all(1)), None);
    }

    #[test]
    fn the_group_goes_away_with_the_last_mark() {
        let out = run(one_page(MARKED), &all(1)).unwrap();
        let doc = PdfDocument::load(out).unwrap();
        // 去掉记号（内容里的图层还在）以后再过一遍
        let info = walk_pages(&doc).swap_remove(0).unwrap();
        let [number] = info.contents.stream_numbers()[..] else {
            panic!("一条流")
        };
        let mut writer = IncrementalWriter::new(&doc);
        let cleared = "q 0 1 0 rg 40 10 20 20 re f Q";
        writer
            .replace(
                number,
                PdfObject::Stream(PdfStreamRef {
                    dict: PdfDict::new(),
                    data: cleared.as_bytes().to_vec(),
                    span: (0, 0),
                }),
            )
            .unwrap();
        let again = run(writer.finish().unwrap(), &BTreeSet::new()).expect("要撤掉组");
        let doc = PdfDocument::load(again).unwrap();
        let (_, catalog) = catalog(&doc).unwrap();
        assert!(catalog.get(b"OCProperties").is_none());
        let info = walk_pages(&doc).swap_remove(0).unwrap();
        assert!(info.resources.unwrap().get(b"Properties").is_none());
    }

    #[test]
    fn streams_shared_between_pages_are_copied() {
        let page = "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Contents 5 0 R \
                    /Resources << >> >>";
        let pages = "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>";
        let bytes = build(
            &[
                (1, CATALOG),
                (2, pages),
                (3, page),
                (4, page),
                (5, &stream(MARKED)),
            ],
            "",
        );
        // 只有第 2 页是候选
        let out = run(bytes, &BTreeSet::from([1])).unwrap();
        let doc = PdfDocument::load(out).unwrap();
        assert!(
            !contents(&doc, 0).contains("/OC"),
            "第 1 页用的还是原来那条"
        );
        assert!(contents(&doc, 1).contains("/OC /MagPDFNoPrint BDC"));
    }

    #[test]
    fn marks_split_across_streams_are_joined_and_forms_are_followed() {
        let page = "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] \
                    /Contents [4 0 R 5 0 R] /Resources << /XObject << /F 6 0 R >> >> >>";
        let form = format!(
            "<< /Type /XObject /Subtype /Form /BBox [0 0 100 100] /Resources << >> \
             /Length {} >>\nstream\n{}\nendstream",
            MARKED.len(),
            MARKED
        );
        let bytes = build(
            &[
                (1, CATALOG),
                (2, PAGES),
                (3, page),
                (4, &stream("/MagPDF <</NoPrint 1>> BDC q 0 0 5 5 re f Q")),
                (5, &stream("EMC /F Do")),
                (6, &form),
            ],
            "",
        );
        let out = run(bytes, &all(1)).unwrap();
        let doc = PdfDocument::load(out).unwrap();
        let content = contents(&doc, 0);
        assert!(content.starts_with("/OC /MagPDFNoPrint BDC\n"), "{content}");
        // 内容组里的也包上，内容组的资源指着同一个组
        let PdfObject::Stream(form) = doc.object(6).unwrap() else {
            panic!("内容组")
        };
        let data = String::from_utf8(doc.decode_stream(&form)).unwrap();
        assert!(data.contains("/OC /MagPDFNoPrint BDC"), "{data}");
        let resources = dict_at(&doc, &form.dict, b"Resources");
        let names = dict_at(&doc, &resources, b"Properties");
        assert!(names.get(GROUP.as_bytes()).is_some());
    }

    #[test]
    fn the_export_snapshot_shows_the_group_in_print() {
        let out = run(one_page(MARKED), &all(1)).unwrap();
        let shown = shown_in_print(&out).expect("有组");
        let doc = PdfDocument::load(shown).unwrap();
        let (_, catalog) = catalog(&doc).unwrap();
        let properties = dict_at(&doc, &catalog, b"OCProperties");
        let (group, _) = array_at(&doc, &properties, b"OCGs")[0].as_ref().unwrap();
        let dict = doc.object(group).unwrap().as_dict().cloned().unwrap();
        let usage = dict_at(&doc, &dict, b"Usage");
        assert_eq!(usage.get(b"Print"), Some(&state(b"PrintState", b"ON")));
        assert_eq!(shown_in_print(&one_page(MARKED)), None);
    }
}
