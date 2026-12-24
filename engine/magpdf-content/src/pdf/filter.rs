//! 流过滤器：只实现内容流和常见结构里会遇到的几种。
//!
//! 两套入口：[`apply_filter_chain`] 严格，解不开就报错；[`decode_like_pdfium`] 照 PDFium 的容错规则，
//! 从不报错。取内容流、交叉引用流、对象流一律用后者，这样拿到的字节才和 PDFium 解释的那一串相同。

use std::io::{Read, Write};

use brotli_decompressor::{BrotliDecompressStream, BrotliResult, BrotliState, StandardAlloc};

use super::object::{PdfObject, hex_value, is_whitespace};
use crate::content::parser::{Element, StreamParser};

/// 解一层引用的函数。
type Resolve<'a> = &'a dyn Fn(&PdfObject) -> Option<PdfObject>;

/// Brotli 解出来的上限，和 PDFium 一样（`kMaxDecodeBytes`）。
const BROTLI_LIMIT: usize = 1 << 30;

#[derive(Debug, thiserror::Error)]
pub enum FilterError {
    #[error("不支持的过滤器 {0}（内容流层只解码 Flate/LZW/ASCIIHex/ASCII85/RunLength）")]
    Unsupported(String),
    #[error("CRC 校验失败")]
    Checksum,
    #[error("Flate 解压失败：{0}")]
    Inflate(String),
    #[error("ASCII85 数据损坏")]
    Ascii85,
    #[error("LZW 数据损坏")]
    Lzw,
    #[error("预测器的参数无效")]
    Predictor,
}

fn name_of(obj: &PdfObject) -> Option<String> {
    obj.as_name()
        .map(|n| String::from_utf8_lossy(n).into_owned())
}

/// 按 `/Filter`（名字或名字数组）与 `/DecodeParms`（字典或字典数组）依次解码。
pub fn apply_filter_chain(
    data: &[u8],
    filter: Option<&PdfObject>,
    parms: Option<&PdfObject>,
) -> Result<Vec<u8>, FilterError> {
    let filters: Vec<PdfObject> = match filter {
        None | Some(PdfObject::Null) => return Ok(data.to_vec()),
        Some(PdfObject::Array(a)) => a.clone(),
        Some(other) => vec![other.clone()],
    };
    let mut out = data.to_vec();
    for (i, f) in filters.iter().enumerate() {
        let parm = match parms {
            Some(PdfObject::Array(a)) => a.get(i).cloned(),
            other => {
                // 单个字典只对第一个过滤器有效（多余的参数在规范里被忽略）。
                if i == 0 { other.cloned() } else { None }
            }
        };
        out = apply_one(&out, f, parm.as_ref())?;
    }
    Ok(out)
}

/// `/DecodeParms` 里的解码参数（PDFium 的 `GetAndCheckDecodeParams`）。
#[derive(Debug, Clone, Copy)]
pub(crate) struct DecodeParams {
    predictor: i32,
    early_change: bool,
    colors: i32,
    bits: i32,
    columns: i32,
}

impl DecodeParams {
    /// 参数无效、或者要反解预测器而一行的长度是 0 时是 `None`：PDFium 这时不解码，整条流按原始字节用。
    pub(crate) fn read(parms: Option<&PdfObject>, resolve: Resolve<'_>) -> Option<Self> {
        let dict = parms.and_then(PdfObject::as_dict);
        // `GetIntegerFor`：键不在时用默认值；在但不是数的当 0，引用解一层
        Self::check(|key, default| {
            let Some(value) = dict.and_then(|d| d.get(key)) else {
                return default;
            };
            let resolved = match value {
                PdfObject::Ref(..) => resolve(value),
                _ => None,
            };
            match resolved.as_ref().unwrap_or(value) {
                PdfObject::Bool(b) => i32::from(*b),
                other => other.get_integer(),
            }
        })
    }

    /// 同 [`Self::read`]，参数由 `int` 取（键、默认值）：内联图像的参数不是 [`PdfObject`]。
    pub(crate) fn check(int: impl Fn(&[u8], i32) -> i32) -> Option<Self> {
        let params = Self {
            predictor: int(b"Predictor", 0),
            early_change: int(b"EarlyChange", 1) != 0,
            colors: int(b"Colors", 1),
            bits: int(b"BitsPerComponent", 8),
            columns: int(b"Columns", 1),
        };
        if params.colors < 0 || params.bits < 0 || params.columns < 0 {
            return None;
        }
        let bits = params
            .columns
            .checked_mul(params.colors)?
            .checked_mul(params.bits)?;
        if bits > i32::MAX - 7 {
            return None;
        }
        if (params.predictor >= 10 || params.predictor == 2) && bits == 0 {
            return None;
        }
        Some(params)
    }

    /// 一行有几个字节（`CalculatePitch8`）。参数在 [`Self::read`] 里查过，乘不出界。
    fn row_size(&self) -> usize {
        (self.bits as usize * self.colors as usize * self.columns as usize).div_ceil(8)
    }

    /// 照 PDFium 的 `ApplyPredictor` 反解预测器（10 以上是 PNG，2 是 TIFF，别的不动）；PNG 一行都凑不出时是
    /// `None`。
    pub(crate) fn apply_predictor(&self, mut data: Vec<u8>) -> Option<Vec<u8>> {
        if self.predictor >= 10 {
            return self.png(&data);
        }
        if self.predictor == 2 {
            for row in data.chunks_mut(self.row_size()) {
                self.tiff_row(row);
            }
        }
        Some(data)
    }

    /// `PngPredictor`：每行开头是这一行的滤波方式。最后一行不完整时照样处理已有的部分。
    fn png(&self, data: &[u8]) -> Option<Vec<u8>> {
        let row_size = self.row_size();
        if (data.len() + row_size) / (row_size + 1) == 0 {
            return None;
        }
        let bpp = (self.colors as usize * self.bits as usize).div_ceil(8);
        let mut out = Vec::with_capacity(data.len());
        // 上一行在 `out` 里的起点；第一行没有
        let mut above: Option<usize> = None;
        for chunk in data.chunks(row_size + 1) {
            let (tag, line) = (chunk[0], &chunk[1..]);
            let start = out.len();
            for (i, &byte) in line.iter().enumerate() {
                let left = if i >= bpp { out[start + i - bpp] } else { 0 };
                let up = above.map_or(0, |at| out[at + i]);
                let up_left = above.filter(|_| i >= bpp).map_or(0, |at| out[at + i - bpp]);
                let predicted = match tag {
                    1 => left,
                    2 => up,
                    3 => ((u16::from(left) + u16::from(up)) / 2) as u8,
                    4 => paeth(left, up, up_left),
                    _ => 0,
                };
                out.push(byte.wrapping_add(predicted));
            }
            above = Some(start);
        }
        Some(out)
    }

    /// `TiffPredictLine`。位数乘颜色数不足 8（每个分量 2、4 位的单色）时它把每个字节翻倍，照做。
    fn tiff_row(&self, row: &mut [u8]) {
        if self.bits == 1 {
            // 一位一位地和前一位（已经改好的）异或
            let row_bits = (self.colors as usize * self.columns as usize).min(row.len() * 8);
            for i in 1..row_bits {
                let previous = (row[(i - 1) / 8] >> (7 - (i - 1) % 8)) & 1;
                row[i / 8] ^= previous << (7 - i % 8);
            }
            return;
        }
        let bpp = (self.bits as usize * self.colors as usize) / 8;
        if self.bits == 16 {
            let mut i = bpp;
            while i + 1 < row.len() {
                let left = u16::from_be_bytes([row[i - bpp], row[i - bpp + 1]]);
                let value = left.wrapping_add(u16::from_be_bytes([row[i], row[i + 1]]));
                row[i..i + 2].copy_from_slice(&value.to_be_bytes());
                i += 2;
            }
        } else {
            for i in bpp..row.len() {
                row[i] = row[i].wrapping_add(row[i - bpp]);
            }
        }
    }
}

pub(crate) fn apply_one(
    data: &[u8],
    filter: &PdfObject,
    parms: Option<&PdfObject>,
) -> Result<Vec<u8>, FilterError> {
    let Some(name) = name_of(filter) else {
        return Err(FilterError::Unsupported(format!("{filter:?}")));
    };
    let params =
        || DecodeParams::read(parms, &|value| Some(value.clone())).ok_or(FilterError::Predictor);
    match name.as_str() {
        "FlateDecode" | "Fl" => {
            let params = params()?;
            let raw = inflate(data)?;
            params.apply_predictor(raw).ok_or(FilterError::Predictor)
        }
        "LZWDecode" | "LZW" => {
            let params = params()?;
            let raw = lzw_decode(data, params.early_change)?;
            params.apply_predictor(raw).ok_or(FilterError::Predictor)
        }
        "ASCIIHexDecode" | "AHx" => Ok(ascii_hex(data)),
        "ASCII85Decode" | "A85" => ascii85(data),
        "RunLengthDecode" | "RL" => Ok(run_length(data)),
        _ => Err(FilterError::Unsupported(name)),
    }
}

/// zlib 解压。FlateDecode 的数据按规范是 zlib 包装（带 2 字节头）。
pub fn inflate(data: &[u8]) -> Result<Vec<u8>, FilterError> {
    let mut out = Vec::new();
    let mut decoder = flate2::read::ZlibDecoder::new(data);
    decoder
        .read_to_end(&mut out)
        .map_err(|e| FilterError::Inflate(e.to_string()))?;
    Ok(out)
}

/// zlib 压缩（写回用）。
pub fn encode_flate(data: &[u8]) -> Vec<u8> {
    let mut enc = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::best());
    // 写内存缓冲不会失败；失败时退回未压缩数据由调用方处理。
    if enc.write_all(data).is_err() {
        return data.to_vec();
    }
    enc.finish().unwrap_or_default()
}

/// 照 PDFium 的 `CPDF_StreamAcc::LoadAllDataFiltered` 解码一条流，从不报错
/// （`GetDecoderArray`、`PDF_DataDecode`，BSD-3-Clause，见 `PDFIUM-NOTICE.md`）。
///
/// 内容流的字节必须和 PDFium 解释的那一串完全相同，所以解不开时怎么办也得照它的来：
///
/// - `/Filter` 既不是名字也不是数组、数组里有不是名字的项、除最后一个以外有不属于文本类的过滤器（Brotli、
///   Crypt 也不算文本类）：整条流按原始字节用；
/// - Flate 解到哪儿算哪儿，数据损坏时保留已经解出来的部分；
/// - Brotli（只认全名 `BrotliDecode`）要整条解完，空的、坏的、被截断的、解出来超过 1 GiB 的都算失败；
/// - LZW、Brotli 解码失败，预测器的参数无效或者反解失败：整条流按原始字节用；
/// - 遇到不认识的过滤器（图像类的）就停下，用到此为止解出来的数据；
/// - 最后一个字节都没解出来时，用原始字节（只有一种例外：完好的、压缩过的空流按空的算，PDFium 读那几个字节也
///   什么都不画）。
///
/// `filter`、`parms` 是已经解过一层引用的 `/Filter` 和 `/DecodeParms`；`resolve` 用来解数组里、参数字典里的引用。
pub fn decode_like_pdfium(
    data: &[u8],
    filter: Option<&PdfObject>,
    parms: Option<&PdfObject>,
    resolve: &dyn Fn(&PdfObject) -> Option<PdfObject>,
) -> Vec<u8> {
    decode_like_pdfium_checked(data, filter, parms, resolve).0
}

/// 同 [`decode_like_pdfium`]，另外说明这次解码是不是**完整**的：`/Filter` 里的每一个过滤器都认得、
/// 都解成功了（没有过滤器也算）。
///
/// 不完整时，PDFium 用的那一串字节（返回的第一项）只是它自己的看法：停在不认得的过滤器前面、解码失败后
/// 退回原始字节……别的阅读器（比如认得那种过滤器的）读同一条流，得到的可以是另一串。写回层不能拿这样的
/// 字节配上一个新的 `/Filter` 把原来的流换掉，见 `rewrite::save`。
///
/// 没有管的一种情况：Flate 数据损坏时 PDFium 用已经解出来的那一部分，这里照样算完整。
pub fn decode_like_pdfium_checked(
    data: &[u8],
    filter: Option<&PdfObject>,
    parms: Option<&PdfObject>,
    resolve: &dyn Fn(&PdfObject) -> Option<PdfObject>,
) -> (Vec<u8>, bool) {
    let (decoded, outcome) = decode(data, filter, parms, resolve);
    (decoded, outcome == Outcome::Whole)
}

/// 这条内容流解出来是不是乱码。是的话这一页连往上添加内容都不行：PDFium 读的是没解开的原始字节（停在不认得的
/// 过滤器前面时是半截解出来的数据），新加的内容接在这串字节后面，可能被它吞掉，存盘重开就没了；生成内容流时
/// PDFium 还会删掉它没看到用上的页面资源，能解开这条流的别的阅读器读这一页就缺东西了。
///
/// 解不开却照样读到正常内容的不算：只跳过了 `/Crypt`、压缩过的空流、`/Filter` 写错了而数据本来就是明文。
pub(crate) fn content_is_garbled(
    data: &[u8],
    filter: Option<&PdfObject>,
    parms: Option<&PdfObject>,
    resolve: Resolve<'_>,
) -> bool {
    let (decoded, outcome) = decode(data, filter, parms, resolve);
    match outcome {
        Outcome::Whole | Outcome::Decrypted => false,
        Outcome::Stopped | Outcome::Raw => {
            !is_deflated_nothing(data) && !looks_like_content(&decoded)
        }
    }
}

/// 一次解码走到哪一步。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Outcome {
    /// 每个过滤器都认得、都解成了。
    Whole,
    /// 跳过了 `/Crypt`，别的都解成了：PDFium 读到的就是正常内容；数据要是真的另外加过密，这里看到的不是明文
    /// （加了密的文档读写层本来就解不开）。
    Decrypted,
    /// 停在不认得的过滤器前面：读到的是半截解出来的数据。
    Stopped,
    /// 解不开：读原始字节。
    Raw,
}

fn decode(
    data: &[u8],
    filter: Option<&PdfObject>,
    parms: Option<&PdfObject>,
    resolve: Resolve<'_>,
) -> (Vec<u8>, Outcome) {
    if data.is_empty() {
        return (Vec::new(), Outcome::Whole);
    }
    let raw = || (data.to_vec(), Outcome::Raw);
    let mut decoders: Vec<(Vec<u8>, Option<PdfObject>)> = Vec::new();
    match filter {
        None | Some(PdfObject::Null) => return (data.to_vec(), Outcome::Whole),
        Some(PdfObject::Array(items)) => {
            // 空数组：PDFium 直接用原始字节，那就是内容
            if items.is_empty() {
                return (data.to_vec(), Outcome::Whole);
            }
            let mut names = Vec::with_capacity(items.len());
            for item in items {
                match resolve(item) {
                    Some(PdfObject::Name(name)) => names.push(name),
                    _ => return raw(),
                }
            }
            let text_only = names.len() - 1;
            if names[..text_only].iter().any(|n| !is_text_decoder(n)) {
                return raw();
            }
            let parm_items = match parms {
                Some(PdfObject::Array(a)) => Some(a),
                _ => None,
            };
            for (i, name) in names.into_iter().enumerate() {
                let parm = parm_items
                    .and_then(|a| a.get(i))
                    .and_then(resolve)
                    .filter(|p| p.as_dict().is_some());
                decoders.push((name, parm));
            }
        }
        Some(PdfObject::Name(name)) => {
            decoders.push((
                name.clone(),
                parms.filter(|p| p.as_dict().is_some()).cloned(),
            ));
        }
        Some(_) => return raw(),
    }

    let (mut crypt, mut stopped) = (false, false);
    let mut decoded: Option<Vec<u8>> = None;
    for (name, parm) in &decoders {
        let src: &[u8] = decoded.as_deref().unwrap_or(data);
        let parm = parm.as_ref();
        let out = match name.as_slice() {
            // PDFium 跳过它。
            b"Crypt" => {
                crypt = true;
                continue;
            }
            b"FlateDecode" | b"Fl" => flate_or_lzw(false, src, parm, resolve),
            b"LZWDecode" | b"LZW" => flate_or_lzw(true, src, parm, resolve),
            b"ASCII85Decode" | b"A85" => Some(a85_decode_pdfium(src).0),
            b"ASCIIHexDecode" | b"AHx" => Some(hex_decode_pdfium(src).0),
            b"RunLengthDecode" | b"RL" => run_length_decode_pdfium(src).map(|r| r.0),
            b"BrotliDecode" => DecodeParams::read(parm, resolve).and_then(|params| {
                brotli_decode_pdfium(src, 0).and_then(|(out, _)| params.apply_predictor(out))
            }),
            // 当作图像解码器：到此为止。
            _ => {
                stopped = true;
                break;
            }
        };
        match out {
            Some(out) => decoded = Some(out),
            None => return raw(),
        }
    }
    let outcome = match (stopped, crypt) {
        (true, _) => Outcome::Stopped,
        (false, true) => Outcome::Decrypted,
        (false, false) => Outcome::Whole,
    };
    match decoded {
        Some(out) if !out.is_empty() => (out, outcome),
        // 压缩过的空流（PDFium 整份重写时会把空的内容流写成这样）：真正的内容就是空的。
        Some(_)
            if outcome == Outcome::Whole && decoders.len() == 1 && is_deflated_nothing(data) =>
        {
            (Vec::new(), Outcome::Whole)
        }
        // 只有 /Crypt：原始字节就是内容。
        None if outcome == Outcome::Decrypted => (data.to_vec(), outcome),
        // 有过滤器而一个字节都没解出来：PDFium 退回去用原始字节，那不是这条流真正的内容。
        _ => raw(),
    }
}

/// PDFium 的 `BrotliDecoder::Decode`：整条解完才算数。空输入、数据坏了或者被截断、解出来超过 [`BROTLI_LIMIT`]
/// 都是失败（`None`）。`expected` 是预计解出多长（内联图像按图像大小给，别的给 0，按输入长度算）。返回（解出来
/// 的数据，用掉的输入字节数）：流结束以后多出来的字节不算用掉。
pub(crate) fn brotli_decode_pdfium(src: &[u8], expected: usize) -> Option<(Vec<u8>, usize)> {
    brotli_decode_within(src, expected, BROTLI_LIMIT)
}

fn brotli_decode_within(src: &[u8], expected: usize, limit: usize) -> Option<(Vec<u8>, usize)> {
    if src.is_empty() {
        return None;
    }
    let expected = if expected == 0 { src.len() } else { expected };
    if expected > limit {
        return None;
    }
    let mut state = BrotliState::new(
        StandardAlloc::default(),
        StandardAlloc::default(),
        StandardAlloc::default(),
    );
    let mut out = vec![0u8; expected];
    let (mut available_in, mut consumed, mut written, mut total) = (src.len(), 0, 0, 0);
    loop {
        let mut available_out = out.len() - written;
        let result = BrotliDecompressStream(
            &mut available_in,
            &mut consumed,
            src,
            &mut available_out,
            &mut written,
            &mut out,
            &mut total,
            &mut state,
        );
        match result {
            BrotliResult::NeedsMoreOutput if out.len() < limit => {
                let size = out.len().saturating_mul(2).min(limit);
                out.resize(size, 0);
            }
            BrotliResult::ResultSuccess => {
                out.truncate(written);
                return Some((out, consumed));
            }
            _ => return None,
        }
    }
}

/// 这串字节像不像一段正常的内容流（`/Filter` 写错了、数据其实是明文时就是这样）：只有可打印的字符和空白，
/// 关键字都是认得的操作符，字符串、数组、字典都有结束（后面接的内容不会被它吞进去）。内联图像不认：它的数据
/// 不是明文。
fn looks_like_content(data: &[u8]) -> bool {
    // 接一个记号在后面：前面有没结束的字符串、字典这些，它就读不出来
    const END: &[u8] = b"magpdf-end";
    let printable = |b: &u8| matches!(*b, b' '..=b'~' | b'\t' | b'\n' | b'\r' | 0x0C);
    if !data.iter().all(printable) {
        return false;
    }
    let probe = [data, b"\n", END].concat();
    let mut parser = StreamParser::new(&probe);
    loop {
        match parser.next_element() {
            Element::EndOfData => return false,
            Element::Keyword if parser.word() == END => return true,
            Element::Keyword if !is_operator(parser.word()) => return false,
            _ => {}
        }
    }
}

/// 是不是内容流里的操作符（PDF 规范附录 A，内联图像的三个除外）。
fn is_operator(word: &[u8]) -> bool {
    const OPERATORS: &str = "b B b* B* BDC BMC BT BX c cm CS cs d d0 d1 Do DP EMC ET EX f F f* G g gs h i j J \
                             K k l m M MP n q Q re RG rg ri s S SC sc SCN scn sh T* Tc Td TD Tf Tj TJ TL Tm \
                             Tr Ts Tw Tz v w W W* y ' \"";
    OPERATORS.split(' ').any(|op| op.as_bytes() == word)
}

/// 是不是完好的、什么都没压的 zlib 数据（`78 9c 03 00 00 00 00 01` 这样的十来个字节）。
///
/// PDFium 解不出东西时把这几个字节当内容流读，读到的是一两个不认得的操作符，什么也不画，和空的一样。长了的
/// 不算：空块可以接很多个，不去保证里面凑不出别的操作符。
fn is_deflated_nothing(data: &[u8]) -> bool {
    const LONGEST: usize = 16;
    data.len() <= LONGEST
        && inflate(data).is_ok_and(|out| out.is_empty())
        && data[inflate_lenient(data).1.min(data.len())..]
            .iter()
            .all(u8::is_ascii_whitespace)
}

fn is_text_decoder(name: &[u8]) -> bool {
    matches!(
        name,
        b"FlateDecode"
            | b"Fl"
            | b"LZWDecode"
            | b"LZW"
            | b"ASCII85Decode"
            | b"A85"
            | b"ASCIIHexDecode"
            | b"AHx"
            | b"RunLengthDecode"
            | b"RL"
    )
}

/// `FlateOrLZWDecode`：参数无效、LZW 失败、预测器失败时返回 `None`。
fn flate_or_lzw(
    lzw: bool,
    src: &[u8],
    parms: Option<&PdfObject>,
    resolve: Resolve<'_>,
) -> Option<Vec<u8>> {
    let params = DecodeParams::read(parms, resolve)?;
    let raw = if lzw {
        lzw_decode_pdfium(src, params.early_change)?.0
    } else {
        inflate_lenient(src).0
    };
    params.apply_predictor(raw)
}

/// 解开一层 zlib 数据，用最高级别重新压一遍；边解边压，内存里不放解出来的那一份。数据坏了或者没有结尾、解出来
/// 超过 `limit` 字节、什么也没解出来时是 `None`。预测器不用管：它作用在解出来的数据上，原样压回去。
pub(crate) fn reflate(data: &[u8], limit: u64) -> Option<Vec<u8>> {
    let mut source = flate2::read::ZlibDecoder::new(data).take(limit.saturating_add(1));
    let mut target = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::best());
    let length = std::io::copy(&mut source, &mut target).ok()?;
    if length == 0 || length > limit {
        return None;
    }
    target.finish().ok()
}

/// zlib 解压，解到流结束、出错或者输入用完为止；出错时保留已经解出来的部分。
/// 返回（解出来的数据，用掉的输入字节数）。
pub(crate) fn inflate_lenient(src: &[u8]) -> (Vec<u8>, usize) {
    let mut inflater = flate2::Decompress::new(true);
    let mut out: Vec<u8> = Vec::with_capacity(src.len().saturating_mul(3).clamp(256, 1 << 22));
    loop {
        if out.len() == out.capacity() {
            out.reserve(out.capacity().max(4096));
        }
        let before_in = inflater.total_in();
        let before_out = inflater.total_out();
        let offset = usize::try_from(before_in)
            .unwrap_or(src.len())
            .min(src.len());
        let status =
            inflater.decompress_vec(&src[offset..], &mut out, flate2::FlushDecompress::Sync);
        match status {
            Ok(flate2::Status::StreamEnd) | Err(_) => break,
            Ok(_) => {
                // 既没读也没写，而且输出还有空位：输入用完了。
                if inflater.total_in() == before_in
                    && inflater.total_out() == before_out
                    && out.len() < out.capacity()
                {
                    break;
                }
            }
        }
    }
    let consumed = usize::try_from(inflater.total_in())
        .unwrap_or(src.len())
        .min(src.len());
    (out, consumed)
}

/// `CLZWDecoder::Decode`。返回（解出来的数据，用掉的输入字节数）；一个字节都没解出来、
/// 或者码表引用无效时返回 `None`。
pub(crate) fn lzw_decode_pdfium(src: &[u8], early_change: bool) -> Option<(Vec<u8>, usize)> {
    const NO_CODE: u32 = 0xFFFF_FFFF;
    const STACK: usize = 4000;
    let early = u32::from(early_change);
    let mut codes = vec![0u32; 5021];
    let mut current_code = 0u32;
    let mut code_len = 9u32;
    let mut bit_pos = 0usize;
    let mut old_code = NO_CODE;
    let mut last_char = 0u8;
    let mut out: Vec<u8> = Vec::new();
    let mut stack: Vec<u8> = Vec::with_capacity(STACK);

    // `DecodeString`：把一个码展开成字节，倒着压栈。
    fn decode_string(mut code: u32, codes: &[u32], current: u32, stack: &mut Vec<u8>) {
        while let Some(index) = code.checked_sub(258).filter(|i| *i < current) {
            let data = codes[index as usize];
            if stack.len() >= STACK {
                return;
            }
            stack.push(data as u8);
            code = data >> 16;
        }
        if stack.len() >= STACK {
            return;
        }
        stack.push(code as u8);
    }

    // `AddCode`：码表加一项，项数到了临界值时码长加一位。
    fn add_code(
        codes: &mut [u32],
        current: &mut u32,
        len: &mut u32,
        early: u32,
        prefix: u32,
        append: u8,
    ) {
        if *current + early == 4094 {
            return;
        }
        codes[*current as usize] = (prefix << 16) | u32::from(append);
        *current += 1;
        match *current + early {
            254 => *len = 10,
            766 => *len = 11,
            1790 => *len = 12,
            _ => {}
        }
    }

    loop {
        if bit_pos + code_len as usize > src.len() * 8 {
            break;
        }
        let mut byte = bit_pos / 8;
        let shift = (bit_pos % 8) as u32;
        let mut left = code_len;
        let mut code = 0u32;
        if shift != 0 {
            left -= 8 - shift;
            code = (u32::from(src[byte]) & ((1 << (8 - shift)) - 1)) << left;
            byte += 1;
        }
        if left < 8 {
            code |= u32::from(src[byte]) >> (8 - left);
        } else {
            left -= 8;
            code |= u32::from(src[byte]) << left;
            byte += 1;
            if left != 0 {
                code |= u32::from(src[byte]) >> (8 - left);
            }
        }
        bit_pos += code_len as usize;

        if code < 256 {
            out.push(code as u8);
            last_char = code as u8;
            if old_code != NO_CODE {
                add_code(
                    &mut codes,
                    &mut current_code,
                    &mut code_len,
                    early,
                    old_code,
                    last_char,
                );
            }
            old_code = code;
            continue;
        }
        if code == 256 {
            code_len = 9;
            current_code = 0;
            old_code = NO_CODE;
            continue;
        }
        if code == 257 {
            break;
        }
        if old_code == NO_CODE {
            return None;
        }
        stack.clear();
        if code - 258 >= current_code {
            // 码表里还没有这个码：是“上一串加上它自己的第一个字节”。
            stack.push(last_char);
            decode_string(old_code, &codes, current_code, &mut stack);
        } else {
            decode_string(code, &codes, current_code, &mut stack);
        }
        if out.len() + stack.len() > u32::MAX as usize {
            return None;
        }
        out.extend(stack.iter().rev());
        last_char = stack.last().copied().unwrap_or(last_char);
        if old_code >= 258 && old_code - 258 >= current_code {
            break;
        }
        add_code(
            &mut codes,
            &mut current_code,
            &mut code_len,
            early,
            old_code,
            last_char,
        );
        old_code = code;
    }
    if out.is_empty() {
        return None;
    }
    Some((out, bit_pos.div_ceil(8)))
}

fn is_a85_space(ch: u8) -> bool {
    matches!(ch, b'\r' | b'\n' | b' ' | b'\t')
}

/// PDFium 的 `A85Decode`：返回（数据，用掉的字节数）。遇到不合法的字符就停，之前的照常解。
pub(crate) fn a85_decode_pdfium(src: &[u8]) -> (Vec<u8>, usize) {
    // 开头就不是合法字符时，什么都不解。
    match src.first() {
        None => return (Vec::new(), 0),
        Some(&ch) if ch != b'z' && !(b'!'..=b'u').contains(&ch) && !is_a85_space(ch) => {
            return (Vec::new(), 0);
        }
        Some(_) => {}
    }
    let mut out = Vec::with_capacity(src.len() / 5 * 4 + 4);
    let mut state = 0usize;
    let mut res = 0u32;
    let mut pos = 0usize;
    while pos < src.len() {
        let ch = src[pos];
        pos += 1;
        if is_a85_space(ch) {
            continue;
        }
        if ch == b'z' {
            out.extend_from_slice(&[0, 0, 0, 0]);
            state = 0;
            res = 0;
            continue;
        }
        if !(b'!'..=b'u').contains(&ch) {
            break;
        }
        res = res.wrapping_mul(85).wrapping_add(u32::from(ch - 33));
        if state < 4 {
            state += 1;
            continue;
        }
        out.extend_from_slice(&res.to_be_bytes());
        state = 0;
        res = 0;
    }
    if state > 0 {
        for _ in state..5 {
            res = res.wrapping_mul(85).wrapping_add(84);
        }
        out.extend_from_slice(&res.to_be_bytes()[..state - 1]);
    }
    if pos < src.len() && src[pos] == b'>' {
        pos += 1;
    }
    (out, pos)
}

/// PDFium 的 `HexDecode`：返回（数据，用掉的字节数）。
pub(crate) fn hex_decode_pdfium(src: &[u8]) -> (Vec<u8>, usize) {
    let mut out = Vec::with_capacity(src.len() / 2 + 1);
    let mut hi: Option<u8> = None;
    let mut i = 0usize;
    while i < src.len() {
        let ch = src[i];
        if ch == b'>' {
            i += 1;
            break;
        }
        if let Some(v) = hex_value(ch) {
            match hi {
                None => hi = Some(v * 16),
                Some(h) => {
                    out.push(h + v);
                    hi = None;
                }
            }
        }
        i += 1;
    }
    if let Some(h) = hi {
        out.push(h);
    }
    (out, i)
}

/// PDFium 的 `RunLengthDecode`：返回（数据，用掉的字节数）；解出来的长度溢出或超过上限时返回 `None`。
pub(crate) fn run_length_decode_pdfium(src: &[u8]) -> Option<(Vec<u8>, usize)> {
    const MAX_STREAM_SIZE: u32 = 20 * 1024 * 1024;
    let mut dest_size = 0u32;
    let mut i = 0usize;
    while i < src.len() {
        let b = src[i];
        if b == 128 {
            break;
        }
        if b < 128 {
            dest_size = dest_size.checked_add(u32::from(b) + 1)?;
            i += usize::from(b) + 2;
        } else {
            dest_size = dest_size.checked_add(257 - u32::from(b))?;
            i += 2;
        }
    }
    if dest_size >= MAX_STREAM_SIZE {
        return None;
    }
    let mut out = Vec::with_capacity(dest_size as usize);
    i = 0;
    while i < src.len() {
        let b = src[i];
        if b == 128 {
            break;
        }
        if b < 128 {
            let want = usize::from(b) + 1;
            let have = (src.len() - i - 1).min(want);
            out.extend_from_slice(&src[i + 1..i + 1 + have]);
            // 数据不够时补 0。
            out.extend(std::iter::repeat_n(0u8, want - have));
            i += want + 1;
        } else {
            let fill = src.get(i + 1).copied().unwrap_or(0);
            out.extend(std::iter::repeat_n(fill, 257 - usize::from(b)));
            i += 2;
        }
    }
    Some((out, (i + 1).min(src.len())))
}

fn paeth(a: u8, b: u8, c: u8) -> u8 {
    let p = i32::from(a) + i32::from(b) - i32::from(c);
    let pa = (p - i32::from(a)).abs();
    let pb = (p - i32::from(b)).abs();
    let pc = (p - i32::from(c)).abs();
    if pa <= pb && pa <= pc {
        a
    } else if pb <= pc {
        b
    } else {
        c
    }
}

fn ascii_hex(data: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(data.len() / 2);
    let mut hi: Option<u8> = None;
    for &b in data {
        if b == b'>' {
            break;
        }
        if let Some(v) = hex_value(b) {
            match hi {
                None => hi = Some(v),
                Some(h) => {
                    out.push(h * 16 + v);
                    hi = None;
                }
            }
        }
    }
    if let Some(h) = hi {
        out.push(h * 16);
    }
    out
}

fn ascii85(data: &[u8]) -> Result<Vec<u8>, FilterError> {
    let mut out = Vec::with_capacity(data.len());
    let mut group = [0u8; 5];
    let mut n = 0;
    let mut i = 0;
    // 跳过可选的 `<~` 前缀。
    while i < data.len() && is_whitespace(data[i]) {
        i += 1;
    }
    if data.get(i) == Some(&b'<') && data.get(i + 1) == Some(&b'~') {
        i += 2;
    }
    while i < data.len() {
        let b = data[i];
        i += 1;
        if is_whitespace(b) {
            continue;
        }
        if b == b'~' {
            break;
        }
        if b == b'z' && n == 0 {
            out.extend_from_slice(&[0, 0, 0, 0]);
            continue;
        }
        if !(b'!'..=b'u').contains(&b) {
            return Err(FilterError::Ascii85);
        }
        group[n] = b - b'!';
        n += 1;
        if n == 5 {
            let mut v: u32 = 0;
            for &g in &group {
                v = v.wrapping_mul(85).wrapping_add(u32::from(g));
            }
            out.extend_from_slice(&v.to_be_bytes());
            n = 0;
        }
    }
    if n > 0 {
        if n == 1 {
            return Err(FilterError::Ascii85);
        }
        let mut v: u32 = 0;
        for (i, &g) in group.iter().enumerate() {
            let g = if i < n { g } else { 84 };
            v = v.wrapping_mul(85).wrapping_add(u32::from(g));
        }
        let bytes = v.to_be_bytes();
        out.extend_from_slice(&bytes[..n - 1]);
    }
    Ok(out)
}

fn run_length(data: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < data.len() {
        let len = data[i];
        i += 1;
        if len == 128 {
            break;
        }
        if len < 128 {
            let n = len as usize + 1;
            let end = (i + n).min(data.len());
            out.extend_from_slice(&data[i..end]);
            i = end;
        } else if i < data.len() {
            let n = 257 - len as usize;
            out.extend(std::iter::repeat_n(data[i], n));
            i += 1;
        }
    }
    out
}

fn lzw_decode(data: &[u8], early_change: bool) -> Result<Vec<u8>, FilterError> {
    const CLEAR: u16 = 256;
    const EOD: u16 = 257;
    let mut out = Vec::new();
    let mut table: Vec<Vec<u8>> = (0..256u16).map(|i| vec![i as u8]).collect();
    table.push(Vec::new());
    table.push(Vec::new());
    let mut width = 9u32;
    let mut prev: Option<u16> = None;
    let mut bitpos = 0usize;
    let mut bitbuf = 0u32;
    let mut nbits = 0u32;
    loop {
        while nbits < width {
            let byte = data.get(bitpos / 8).copied();
            bitpos += 8;
            bitbuf = (bitbuf << 8) | u32::from(byte.unwrap_or(0));
            nbits += 8;
            if byte.is_none() && nbits < width {
                return Ok(out);
            }
        }
        let code = ((bitbuf >> (nbits - width)) & ((1 << width) - 1)) as u16;
        nbits -= width;
        if code == CLEAR {
            table.truncate(258);
            width = 9;
            prev = None;
            continue;
        }
        if code == EOD {
            break;
        }
        // 码表里还没有的码只能是正要加的那一项（KwKwK）；再往后的码是坏数据，不然 `prev` 会指到表外面。
        let entry = if (code as usize) < table.len() {
            table[code as usize].clone()
        } else if let Some(p) = prev.filter(|_| code as usize == table.len()) {
            let mut e = table[p as usize].clone();
            e.push(table[p as usize][0]);
            e
        } else {
            return Err(FilterError::Lzw);
        };
        if let Some(p) = prev {
            let mut e = table[p as usize].clone();
            e.push(entry[0]);
            if table.len() < 4096 {
                table.push(e);
            }
        }
        out.extend_from_slice(&entry);
        prev = Some(code);
        let limit = table.len() + usize::from(early_change);
        width = match limit {
            0..=511 => 9,
            512..=1023 => 10,
            1024..=2047 => 11,
            _ => 12,
        };
    }
    Ok(out)
}

/// 不压缩的 Brotli 流（测试用，不用带编码器）：一个原样照抄的元数据块（WBITS=16）加一个空的结束块。
/// `data` 是 1 到 65536 字节。
#[cfg(test)]
pub(crate) fn brotli_stored(data: &[u8]) -> Vec<u8> {
    let last = data.len() - 1;
    let mut out = vec![
        ((last & 0x0F) << 4) as u8,
        ((last >> 4) & 0xFF) as u8,
        (((last >> 12) & 0x0F) | 0x10) as u8,
    ];
    out.extend_from_slice(data);
    out.push(0x03);
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pdf::object::PdfDict;

    #[test]
    fn flate_roundtrip() {
        let data = b"BT /F1 12 Tf (hello) Tj ET".repeat(10);
        let packed = encode_flate(&data);
        assert_eq!(inflate(&packed).unwrap(), data);
    }

    #[test]
    fn reflate_only_takes_complete_data_within_the_limit() {
        let data = b"q 1 0 0 1 0 0 cm Q ".repeat(200);
        let packed = encode_flate(&data);
        let smaller = reflate(&packed, data.len() as u64).expect("完整的数据");
        assert_eq!(inflate(&smaller).unwrap(), data);
        // 超过上限、被截断、不是 zlib、解出来什么也没有：都不动
        assert_eq!(reflate(&packed, data.len() as u64 - 1), None);
        assert_eq!(reflate(&packed[..packed.len() - 5], 1 << 20), None);
        assert_eq!(reflate(b"not zlib", 1 << 20), None);
        assert_eq!(reflate(&encode_flate(b""), 1 << 20), None);
    }

    #[test]
    fn png_up_predictor() {
        // 3 列、1 字节/列、Up 预测器：每行数据是 [滤 2, 1, 2, 3]，第 0 列的差值等于原值。
        let parms = PdfObject::Dict(PdfDict::from_entries([(
            b"Columns".to_vec(),
            PdfObject::Int(3),
        )]));
        let raw = [2u8, 1, 2, 3, 2, 1, 2, 3];
        let out = predicted(&parms, 12, &raw);
        assert_eq!(out, Some(vec![1, 2, 3, 2, 4, 6]));
    }

    /// `parms` 加上 `/Predictor`，反解 `data`。
    fn predicted(parms: &PdfObject, predictor: i64, data: &[u8]) -> Option<Vec<u8>> {
        let mut dict = parms.as_dict().unwrap().clone();
        dict.set(b"Predictor", PdfObject::Int(predictor));
        DecodeParams::read(Some(&PdfObject::Dict(dict)), &|o| Some(o.clone()))?
            .apply_predictor(data.to_vec())
    }

    #[test]
    fn predictors_behave_like_pdfium_on_odd_parameters() {
        let parms = |entries: &[(&[u8], i64)]| {
            PdfObject::Dict(PdfDict::from_entries(
                entries
                    .iter()
                    .map(|&(k, v)| (k.to_vec(), PdfObject::Int(v))),
            ))
        };
        // PNG：最后一行不完整照样处理；只有滤波字节的行什么也不出；一行都凑不出时失败
        let three = parms(&[(b"Columns", 3)]);
        assert_eq!(predicted(&three, 10, &[1, 5, 5]), Some(vec![5, 10]));
        assert_eq!(predicted(&three, 10, &[0, 1, 2, 3, 2]), Some(vec![1, 2, 3]));
        assert_eq!(predicted(&three, 10, &[]), None);
        // TIFF：1 位按位异或（只到这一行用到的位数），8 位按像素，16 位按大端整数
        assert_eq!(
            predicted(
                &parms(&[(b"Columns", 6), (b"BitsPerComponent", 1)]),
                2,
                &[0x80]
            ),
            Some(vec![0xFC])
        );
        assert_eq!(
            predicted(&parms(&[(b"Columns", 2), (b"Colors", 2)]), 2, &[1, 2, 3, 4]),
            Some(vec![1, 2, 4, 6])
        );
        assert_eq!(
            predicted(
                &parms(&[(b"Columns", 2), (b"BitsPerComponent", 16)]),
                2,
                &[0, 250, 0, 10]
            ),
            Some(vec![0, 250, 1, 4])
        );
        // 不足 8 位一个像素：PDFium 把每个字节翻倍
        assert_eq!(
            predicted(
                &parms(&[(b"Columns", 2), (b"BitsPerComponent", 4)]),
                2,
                &[0x21]
            ),
            Some(vec![0x42])
        );
        // 别的值什么也不做；参数无效时整个失败
        assert_eq!(predicted(&three, 1, &[9, 9]), Some(vec![9, 9]));
        assert_eq!(predicted(&parms(&[(b"Colors", -1)]), 1, &[9]), None);
        assert_eq!(predicted(&parms(&[(b"Columns", 0)]), 12, &[9]), None);
        assert_eq!(
            predicted(&parms(&[(b"Columns", 1 << 30), (b"Colors", 4)]), 1, &[9]),
            None
        );
        // 参数里的引用解一层
        let resolve = |o: &PdfObject| match o {
            PdfObject::Ref(7, _) => Some(PdfObject::Int(12)),
            other => Some(other.clone()),
        };
        let indirect = PdfObject::Dict(PdfDict::from_entries([(
            b"Predictor".to_vec(),
            PdfObject::Ref(7, 0),
        )]));
        let params = DecodeParams::read(Some(&indirect), &resolve).unwrap();
        assert_eq!(params.apply_predictor(vec![1, 5]), Some(vec![5]));
    }

    #[test]
    fn brotli_streams_are_decoded_as_a_whole_or_not_at_all() {
        let data = b"q 1 0 0 RG 0 0 10 10 re S Q".to_vec();
        let packed = brotli_stored(&data);
        assert_eq!(
            brotli_decode_pdfium(&packed, 0),
            Some((data.clone(), packed.len()))
        );
        // 后面多出来的字节不算用掉
        let padded = [&packed[..], b"\r\nEI"].concat();
        assert_eq!(
            brotli_decode_pdfium(&padded, 0),
            Some((data.clone(), packed.len()))
        );
        // 空的 Brotli 流
        assert_eq!(brotli_decode_pdfium(&[0x06], 0), Some((Vec::new(), 1)));
        // 空输入、截断、坏数据、超过上限（给出的预计长度超过也算）：失败
        assert_eq!(brotli_decode_pdfium(b"", 0), None);
        assert_eq!(brotli_decode_pdfium(&packed[..packed.len() - 1], 0), None);
        assert_eq!(brotli_decode_pdfium(b"not brotli at all", 0), None);
        assert_eq!(brotli_decode_within(&packed, 0, data.len()), None);
        assert_eq!(brotli_decode_within(&packed, 100, 99), None);
        let expanded = brotli_decode_within(&packed, 1, 1 << 20);
        assert_eq!(expanded, Some((data, packed.len())));
    }

    #[test]
    fn brotli_fails_over_to_the_raw_bytes_like_pdfium() {
        let name = |n: &[u8]| PdfObject::Name(n.to_vec());
        let resolve = |o: &PdfObject| Some(o.clone());
        let brotli = name(b"BrotliDecode");
        let check = |data: &[u8], filter: &PdfObject, parms: Option<&PdfObject>| {
            decode_like_pdfium_checked(data, Some(filter), parms, &resolve)
        };
        let content = b"0 g 0 0 5 5 re f".to_vec();
        let packed = brotli_stored(&content);
        assert_eq!(check(&packed, &brotli, None), (content.clone(), true));
        // 文本类过滤器后面接 Brotli 可以；Brotli 放前面整条按原始字节用
        let hex: Vec<u8> = packed
            .iter()
            .flat_map(|b| format!("{b:02x}").into_bytes())
            .collect();
        let after = PdfObject::Array(vec![name(b"ASCIIHexDecode"), brotli.clone()]);
        assert_eq!(check(&hex, &after, None), (content.clone(), true));
        let before = PdfObject::Array(vec![brotli.clone(), name(b"ASCIIHexDecode")]);
        assert_eq!(check(&packed, &before, None), (packed.clone(), false));
        // 参数无效、预测器失败、解出来什么也没有：原始字节
        let bad = PdfObject::Dict(PdfDict::from_entries([(
            b"Colors".to_vec(),
            PdfObject::Int(-1),
        )]));
        assert_eq!(check(&packed, &brotli, Some(&bad)), (packed.clone(), false));
        assert_eq!(check(&[0x06], &brotli, None), (vec![0x06], false));
        // 只认全名
        assert_eq!(check(&packed, &name(b"Br"), None), (packed.clone(), false));
    }

    #[test]
    fn content_is_garbled_only_when_pdfium_reads_something_else() {
        let name = |n: &[u8]| PdfObject::Name(n.to_vec());
        let resolve = |o: &PdfObject| Some(o.clone());
        let garbled = |data: &[u8], filter: Option<&PdfObject>| {
            content_is_garbled(data, filter, None, &resolve)
        };
        let brotli = name(b"BrotliDecode");
        let flate = name(b"FlateDecode");
        // 解得开的、只跳过 /Crypt 的、空的、完好的空流、截断但解出一部分的 Flate：不算
        assert!(!garbled(&brotli_stored(b"q Q"), Some(&brotli)));
        assert!(!garbled(b"q Q", Some(&name(b"Crypt"))));
        assert!(!garbled(b"", Some(&brotli)));
        assert!(!garbled(&encode_flate(b""), Some(&flate)));
        let varied: String = (0..200).map(|i| format!("{i} {i} m {i} 0 l S ")).collect();
        let long = encode_flate(varied.as_bytes());
        assert!(!garbled(&long[..long.len() * 3 / 4], Some(&flate)));
        assert!(!garbled(b"q Q", Some(&PdfObject::Array(Vec::new()))));
        // /Filter 写错了、数据是明文：PDFium 读到的就是正常内容
        let text = b"q 0 0 1 rg BT /F1 9 Tf (a \\) b) Tj ET [2] 0 d Q";
        for filter in [flate.clone(), name(b"Foo"), PdfObject::Int(5)] {
            assert!(!garbled(text, Some(&filter)), "{filter:?}");
        }
        // 解不开：不认得的过滤器、坏的 Brotli、Flate，一开头就是码表里没有的码的 LZW
        for filter in [brotli, flate, name(b"Foo")] {
            assert!(
                garbled(b"\x1b\x51\x80\x02 binary", Some(&filter)),
                "{filter:?}"
            );
        }
        assert!(garbled(b"\x96\x00 binary", Some(&name(b"LZWDecode"))));
        // 明文但会把后面的内容吞进去、或者关键字不认得：照样算
        for text in [
            &b"q (unterminated"[..],
            b"q <6869",
            b"q << /A 1",
            b"q [1 2",
            b"q BI /W 1 /H 1 ID x",
            b"unrecognized compressed payload",
        ] {
            assert!(
                garbled(text, Some(&name(b"Foo"))),
                "{}",
                String::from_utf8_lossy(text)
            );
        }
    }

    #[test]
    fn ascii_filters() {
        assert_eq!(ascii_hex(b"48 65 6c6c 6F>"), b"Hello");
        assert_eq!(ascii_hex(b"414>"), [0x41, 0x40]);
        let enc: Vec<u8> = b"Hello World!".to_vec();
        // "Hello World!" 的 ASCII85：87cURD]i,"Ebo80
        let decoded = ascii85(b"87cURD]i,\"Ebo80~>").unwrap();
        assert_eq!(decoded, enc);
        let used = run_length(&[2, b'a', b'b', b'c', 253, b'z', 128]);
        assert_eq!(used, b"abczzzz");
    }

    #[test]
    fn lzw_small() {
        // 256(Clear) 65 66 65 257(EOD)，9 位码。
        let codes: [u16; 5] = [256, 65, 66, 65, 257];
        let mut bits: Vec<bool> = Vec::new();
        for c in codes {
            for b in (0..9).rev() {
                bits.push((c >> b) & 1 == 1);
            }
        }
        let mut bytes = vec![0u8; bits.len().div_ceil(8)];
        for (i, b) in bits.iter().enumerate() {
            if *b {
                bytes[i / 8] |= 0x80 >> (i % 8);
            }
        }
        assert_eq!(lzw_decode(&bytes, true).unwrap(), b"ABA");
    }

    /// 模糊测试找到的（`tests/fuzz/filters/`）：码比码表下一项还大时报错，不能越界。
    #[test]
    fn lzw_code_past_the_next_entry_is_an_error() {
        // 65、然后 300（码表这时只有 258 项，下一项是 258）。
        let codes: [u16; 2] = [65, 300];
        let mut bits: Vec<bool> = Vec::new();
        for c in codes {
            for b in (0..9).rev() {
                bits.push((c >> b) & 1 == 1);
            }
        }
        let mut bytes = vec![0u8; bits.len().div_ceil(8)];
        for (i, b) in bits.iter().enumerate() {
            if *b {
                bytes[i / 8] |= 0x80 >> (i % 8);
            }
        }
        assert!(matches!(lzw_decode(&bytes, true), Err(FilterError::Lzw)));
        let lzw = PdfObject::Name(b"LZWDecode".to_vec());
        assert!(apply_filter_chain(b" E ET", Some(&lzw), None).is_err());
    }

    #[test]
    fn unsupported_filter_is_error() {
        let f = PdfObject::Name(b"DCTDecode".to_vec());
        assert!(apply_filter_chain(b"x", Some(&f), None).is_err());
    }

    #[test]
    fn checked_decode_tells_whether_every_filter_was_applied() {
        let name = |n: &[u8]| PdfObject::Name(n.to_vec());
        let resolve = |o: &PdfObject| Some(o.clone());
        let check = |data: &[u8], filter: Option<&PdfObject>| {
            decode_like_pdfium_checked(data, filter, None, &resolve)
        };
        // 没有过滤器、认得的过滤器：完整。
        assert_eq!(check(b"q Q", None), (b"q Q".to_vec(), true));
        assert_eq!(
            check(b"712051>", Some(&name(b"ASCIIHexDecode"))),
            (b"q Q".to_vec(), true)
        );
        let packed = encode_flate(b"0 g");
        assert_eq!(
            check(&packed, Some(&name(b"FlateDecode"))),
            (b"0 g".to_vec(), true)
        );
        // Brotli 解不开（这两个字节不是一条完整的 Brotli 流）：整条按原始字节用。
        assert_eq!(
            check(b"\x1b\x51", Some(&name(b"BrotliDecode"))),
            (b"\x1b\x51".to_vec(), false)
        );
        // 不认得的过滤器：PDFium 停在它前面，用到此为止解出来的数据（一步都没解时是原始字节）。
        let chain = PdfObject::Array(vec![name(b"ASCIIHexDecode"), name(b"JBIG2Decode")]);
        assert_eq!(check(b"1b51>", Some(&chain)), (b"\x1b\x51".to_vec(), false));
        // /Crypt 被跳过；/Filter 的写法不对、图像过滤器不在最后：整条按原始字节用。都不算完整。
        assert_eq!(
            check(b"q Q", Some(&name(b"Crypt"))),
            (b"q Q".to_vec(), false)
        );
        assert_eq!(
            check(b"q Q", Some(&PdfObject::Int(1))),
            (b"q Q".to_vec(), false)
        );
        let wrong_order = PdfObject::Array(vec![name(b"DCTDecode"), name(b"ASCIIHexDecode")]);
        assert_eq!(
            check(b"712051>", Some(&wrong_order)),
            (b"712051>".to_vec(), false)
        );
        // 有过滤器而什么都没解出来：PDFium 用原始字节，那不是真正的内容。
        assert_eq!(
            check(b">", Some(&name(b"ASCIIHexDecode"))),
            (b">".to_vec(), false)
        );
        // 压缩过的空流：内容就是空的，是完整的。后面多出东西、数据坏了、串了别的过滤器的不算。
        let nothing = encode_flate(b"");
        let flate = name(b"FlateDecode");
        assert_eq!(check(&nothing, Some(&flate)), (Vec::new(), true));
        let with = |tail: &[u8]| [&nothing[..], tail].concat();
        assert_eq!(check(&with(b"\r\n"), Some(&flate)), (Vec::new(), true));
        for wrong in [with(b" q"), nothing[..nothing.len() - 1].to_vec()] {
            assert_eq!(check(&wrong, Some(&flate)), (wrong.clone(), false));
        }
        let twice = PdfObject::Array(vec![flate.clone(), flate.clone()]);
        assert!(!check(&encode_flate(&nothing), Some(&twice)).1);
        // 空数据谈不上解码。
        assert_eq!(check(b"", Some(&name(b"BrotliDecode"))), (Vec::new(), true));
        // 不带“完整”标记的那个函数给的字节不变。
        assert_eq!(
            decode_like_pdfium(b"1b51>", Some(&chain), None, &resolve),
            b"\x1b\x51"
        );
    }
}
