//! 读写层解流的结果和 PDFium 逐字节对比：把要比的流当附件装进一份 PDF，PDFium 读附件走的是和内容流同一条解码
//! （`LoadAllDataFiltered`），读写层读同一份文件。
//!
//! 流有两批：挑出来的几种情形，和按固定种子生成的一大批（过滤器、参数、好数据和弄坏的数据随意搭配）。
// 测试代码允许 unwrap/expect（《工程规范》4）；集成测试不在 #[cfg(test)] 下，需显式放开。
#![allow(clippy::unwrap_used, clippy::expect_used)]

use magpdf_content::PdfDocument;
use magpdf_content::pdf::{PdfObject, apply_filter_chain, encode_flate};
use pdfium_sys::{Document, Library};

/// 一条流：字典里除 `/Length` 以外的项和原始数据。
struct Case {
    entries: String,
    data: Vec<u8>,
}

fn case(entries: &str, data: impl Into<Vec<u8>>) -> Case {
    Case {
        entries: entries.to_owned(),
        data: data.into(),
    }
}

/// 固定种子的伪随机数（线性同余），测试每次一样。
struct Random(u64);

impl Random {
    fn next(&mut self) -> u64 {
        self.0 = self
            .0
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        self.0 >> 33
    }

    fn below(&mut self, n: usize) -> usize {
        (self.next() % n as u64) as usize
    }

    fn pick<'a>(&mut self, options: &[&'a str]) -> &'a str {
        options[self.below(options.len())]
    }

    /// 长度不超过 `max` 的字节：一半是随机的，一半只用几种值（压得小、预测器的结果也有看头）。
    fn bytes(&mut self, max: usize) -> Vec<u8> {
        let length = self.below(max + 1);
        let few = self.below(2) == 0;
        (0..length)
            .map(|_| {
                if few {
                    [0, 1, 2, 3, 4, 7, 0x20, 0xFF][self.below(8)]
                } else {
                    self.next() as u8
                }
            })
            .collect()
    }
}

/// 不压缩的 Brotli 流，按 `chunk` 字节分成几个元数据块。
fn brotli_stored(data: &[u8], chunk: usize) -> Vec<u8> {
    if data.is_empty() {
        return vec![0x06];
    }
    let mut out = Vec::new();
    for (i, part) in data.chunks(chunk.clamp(1, 65_536)).enumerate() {
        let last = part.len() - 1;
        if i == 0 {
            out.extend_from_slice(&[
                ((last & 0x0F) << 4) as u8,
                ((last >> 4) & 0xFF) as u8,
                (((last >> 12) & 0x0F) | 0x10) as u8,
            ]);
        } else {
            out.extend_from_slice(&[
                ((last & 0x1F) << 3) as u8,
                ((last >> 5) & 0xFF) as u8,
                (((last >> 13) & 0x07) | 0x08) as u8,
            ]);
        }
        out.extend_from_slice(part);
    }
    out.push(0x03);
    out
}

/// LZW：清表码、逐字节的字面码（隔一段清一次表，码长不变）、结束码。
fn lzw_literals(data: &[u8]) -> Vec<u8> {
    let mut codes = Vec::new();
    for part in data.chunks(200) {
        codes.push(256u16);
        codes.extend(part.iter().map(|&b| u16::from(b)));
    }
    codes.push(257);
    let mut out = Vec::new();
    let (mut buffer, mut bits) = (0u32, 0);
    for code in codes {
        buffer = (buffer << 9) | u32::from(code);
        bits += 9;
        while bits >= 8 {
            out.push((buffer >> (bits - 8)) as u8);
            bits -= 8;
        }
    }
    if bits > 0 {
        out.push((buffer << (8 - bits)) as u8);
    }
    out
}

fn ascii85(data: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    for part in data.chunks(4) {
        let mut word = [0u8; 4];
        word[..part.len()].copy_from_slice(part);
        let mut value = u32::from_be_bytes(word);
        let mut digits = [0u8; 5];
        for digit in digits.iter_mut().rev() {
            *digit = b'!' + (value % 85) as u8;
            value /= 85;
        }
        out.extend_from_slice(&digits[..part.len() + 1]);
    }
    out.extend_from_slice(b"~>");
    out
}

fn run_length(data: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    for part in data.chunks(128) {
        out.push((part.len() - 1) as u8);
        out.extend_from_slice(part);
    }
    out.push(128);
    out
}

fn hex(data: &[u8]) -> Vec<u8> {
    let mut out: Vec<u8> = data
        .iter()
        .flat_map(|b| format!("{b:02X}").into_bytes())
        .collect();
    out.push(b'>');
    out
}

fn encode(filter: &str, data: &[u8], random: &mut Random) -> Vec<u8> {
    match filter {
        "/FlateDecode" | "/Fl" => encode_flate(data),
        "/BrotliDecode" => brotli_stored(data, 1 + random.below(64)),
        "/LZWDecode" | "/LZW" => lzw_literals(data),
        "/ASCII85Decode" | "/A85" => ascii85(data),
        "/ASCIIHexDecode" | "/AHx" => hex(data),
        "/RunLengthDecode" | "/RL" => run_length(data),
        _ => data.to_vec(),
    }
}

fn params(random: &mut Random) -> String {
    let mut out = String::from("<<");
    for (key, values) in [
        (
            "Predictor",
            ["1", "2", "10", "11", "12", "14", "15", "0", "-3", "true"],
        ),
        (
            "Colors",
            ["1", "3", "4", "2", "1", "3", "0", "33", "-1", "/X"],
        ),
        (
            "BitsPerComponent",
            ["8", "8", "1", "2", "4", "16", "16", "0", "12", "null"],
        ),
        (
            "Columns",
            [
                "1",
                "3",
                "5",
                "7",
                "2",
                "16",
                "1000",
                "0",
                "-1",
                "1073741824",
            ],
        ),
        (
            "EarlyChange",
            ["0", "1", "1", "0", "1", "2", "false", "/X", "1", "0"],
        ),
    ] {
        if random.below(3) != 0 {
            out.push_str(&format!(" /{key} {}", random.pick(&values)));
        }
    }
    out.push_str(" >>");
    out
}

/// 按固定种子生成的一批。
fn random_cases(count: usize) -> Vec<Case> {
    const FILTERS: [&str; 16] = [
        "/FlateDecode",
        "/Fl",
        "/BrotliDecode",
        "/BrotliDecode",
        "/BrotliDecode",
        "/LZWDecode",
        "/LZW",
        "/ASCII85Decode",
        "/A85",
        "/ASCIIHexDecode",
        "/AHx",
        "/RunLengthDecode",
        "/RL",
        "/Crypt",
        "/Foo",
        "/DCTDecode",
    ];
    let mut random = Random(20_261_223);
    (0..count)
        .map(|_| {
            let length = [1, 1, 1, 2, 2, 3][random.below(6)];
            let chain: Vec<&str> = (0..length).map(|_| random.pick(&FILTERS)).collect();
            let mut data = random.bytes(300);
            for filter in chain.iter().rev() {
                data = encode(filter, &data, &mut random);
            }
            // 弄坏：截断、改一个字节、后面接东西、换成随机数据。串里有 Flate 的不改字节：坏了的 Flate 数据上，
            // 读写层用的 miniz 和 PDFium 的 zlib 停下的地方可能不一样（解坏数据的老问题，不归这个测试管）
            let flate = chain.iter().any(|f| matches!(*f, "/FlateDecode" | "/Fl"));
            match random.below(8) {
                0 => data.truncate(random.below(data.len() + 1)),
                1 if !data.is_empty() && !flate => {
                    let at = random.below(data.len());
                    data[at] ^= 1 << random.below(8);
                }
                2 => data.extend(random.bytes(8)),
                3 => data = random.bytes(60),
                _ => {}
            }
            let filter = if length == 1 && random.below(3) != 0 {
                chain[0].to_owned()
            } else {
                format!("[{}]", chain.join(" "))
            };
            let mut entries = format!("/Filter {filter}");
            match random.below(4) {
                0 => entries.push_str(&format!(" /DecodeParms {}", params(&mut random))),
                1 => {
                    let each: Vec<String> = (0..length)
                        .map(|_| {
                            if random.below(2) == 0 {
                                params(&mut random)
                            } else {
                                "null".to_owned()
                            }
                        })
                        .collect();
                    entries.push_str(&format!(" /DecodeParms [{}]", each.join(" ")));
                }
                _ => {}
            }
            Case { entries, data }
        })
        .collect()
}

/// 挑出来的情形。对象 4 是整数 12，给间接引用用。
fn chosen_cases() -> Vec<Case> {
    let text = b"q 1 0 0 RG 10 10 20 20 re S Q".to_vec();
    let packed = brotli_stored(&text, 65_536);
    let mut out = vec![
        case("", text.clone()),
        case("", Vec::new()),
        case("/Filter /BrotliDecode", packed.clone()),
        case("/Filter /BrotliDecode", Vec::new()),
        case("/Filter /BrotliDecode", vec![0x06]),
        case("/Filter /BrotliDecode", packed[..packed.len() - 1].to_vec()),
        case("/Filter /BrotliDecode", [&packed[..], b"trailing"].concat()),
        case("/Filter /BrotliDecode", b"not a brotli stream".to_vec()),
        case("/Filter /BrotliDecode", brotli_stored(&text, 1)),
        case("/Filter /Br", packed.clone()),
        case("/Filter [/ASCIIHexDecode /BrotliDecode]", hex(&packed)),
        case(
            "/Filter [/BrotliDecode /ASCIIHexDecode]",
            brotli_stored(&hex(&text), 65_536),
        ),
        case(
            "/Filter [/FlateDecode /BrotliDecode]",
            encode_flate(&packed),
        ),
        case("/Filter [/Crypt /FlateDecode]", encode_flate(&text)),
        case("/Filter [/FlateDecode /Crypt]", encode_flate(&text)),
        case("/Filter /Crypt", text.clone()),
        case("/Filter []", text.clone()),
        case("/Filter null", text.clone()),
        case("/Filter 5", text.clone()),
        case("/Filter /Foo", text.clone()),
        case("/Filter [/ASCIIHexDecode /Foo]", hex(&text)),
        case("/Filter [/FlateDecode null]", encode_flate(&text)),
        case("/Filter /FlateDecode", encode_flate(b"")),
        case(
            "/Filter /BrotliDecode /DecodeParms << /Predictor 4 0 R /Columns 3 >>",
            brotli_stored(&[2, 1, 2, 3, 2, 1, 1, 1], 65_536),
        ),
        case(
            "/Filter /FlateDecode /DecodeParms << /Predictor 12 /Columns 3 >>",
            encode_flate(b""),
        ),
        case(
            "/Filter /BrotliDecode /DecodeParms << /Predictor 12 /Columns -1 >>",
            packed.clone(),
        ),
        case(
            "/Filter /BrotliDecode /DecodeParms [<< /Predictor 12 >>]",
            packed.clone(),
        ),
    ];
    // PNG 各种滤波方式，TIFF 各种位数
    let rows: Vec<u8> = (0..97u32).map(|i| (i * 37 % 251) as u8).collect();
    let mut png = rows.clone();
    for (i, row) in png.chunks_mut(8).enumerate() {
        row[0] = (i % 6) as u8;
    }
    for (colors, bits, columns) in [(1, 8, 7), (3, 8, 2), (2, 16, 3), (1, 1, 56), (7, 8, 1)] {
        let parms = format!("/Colors {colors} /BitsPerComponent {bits} /Columns {columns}");
        out.push(case(
            &format!("/Filter /BrotliDecode /DecodeParms << /Predictor 15 {parms} >>"),
            brotli_stored(&png, 65_536),
        ));
        out.push(case(
            &format!("/Filter /BrotliDecode /DecodeParms << /Predictor 2 {parms} >>"),
            brotli_stored(&rows, 65_536),
        ));
    }
    for bits in [2, 4] {
        out.push(case(
            &format!("/Filter /BrotliDecode /DecodeParms << /Predictor 2 /BitsPerComponent {bits} /Columns 9 >>"),
            brotli_stored(&rows, 65_536),
        ));
    }
    out
}

/// 装成一份 PDF：每条流是一个附件。返回字节和各条流的对象号。
fn attach(cases: &[Case]) -> (Vec<u8>, Vec<u32>) {
    let first = 5u32;
    let names: String = (0..cases.len())
        .map(|i| format!("(a{i:05}) {} 0 R ", first + 2 * i as u32))
        .collect();
    let mut objects: Vec<Vec<u8>> = vec![
        b"<< /Type /Catalog /Pages 2 0 R /Names << /EmbeddedFiles 3 0 R >> >>".to_vec(),
        b"<< /Type /Pages /Kids [] /Count 0 >>".to_vec(),
        format!("<< /Names [{names}] >>").into_bytes(),
        b"12".to_vec(),
    ];
    let mut numbers = Vec::with_capacity(cases.len());
    for (i, case) in cases.iter().enumerate() {
        let stream = first + 2 * i as u32 + 1;
        objects.push(
            format!("<< /Type /Filespec /F (a{i:05}) /EF << /F {stream} 0 R >> >>").into_bytes(),
        );
        let mut body = format!(
            "<< /Type /EmbeddedFile /Length {} {} >>\nstream\n",
            case.data.len(),
            case.entries
        )
        .into_bytes();
        body.extend_from_slice(&case.data);
        body.extend_from_slice(b"\nendstream");
        objects.push(body);
        numbers.push(stream);
    }

    let mut out = b"%PDF-1.7\n".to_vec();
    let mut offsets = Vec::new();
    for (i, body) in objects.iter().enumerate() {
        offsets.push(out.len());
        out.extend_from_slice(format!("{} 0 obj\n", i + 1).as_bytes());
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
        format!("trailer\n<< /Size {size} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n").as_bytes(),
    );
    (out, numbers)
}

/// 压缩过的空数据（十来个字节的 zlib 流）。
fn deflated_nothing(data: &[u8]) -> bool {
    let flate = PdfObject::Name(b"FlateDecode".to_vec());
    data.len() <= 16 && apply_filter_chain(data, Some(&flate), None).is_ok_and(|out| out.is_empty())
}

#[test]
fn streams_decode_exactly_like_pdfium() {
    let lib = Library::init().expect("PDFium");
    // PDFium 的附件按下标查名称树，一份里放太多会很慢，分几份
    let batches = [
        chosen_cases(),
        random_cases(1500),
        random_cases(3000).split_off(1500),
    ];
    let mut compared = 0;
    for cases in &batches {
        let (bytes, numbers) = attach(cases);
        let pdfium = Document::load_bytes(&lib, bytes.clone(), None).expect("PDFium 打得开");
        let theirs = pdfium.attachment_data();
        assert_eq!(theirs.len(), cases.len());
        let ours = PdfDocument::load(bytes).expect("读写层打得开");
        for ((case, number), theirs) in cases.iter().zip(numbers).zip(&theirs) {
            let Some(PdfObject::Stream(stream)) = ours.object(number) else {
                panic!("对象 {number} 不是流");
            };
            let decoded = ours.decode_stream(&stream);
            compared += 1;
            // 读写层唯一故意和 PDFium 不一样的地方：完好的、压缩过的空流按空的算（PDFium 读那几个字节也什么都不画）
            if decoded.is_empty() && *theirs == case.data && deflated_nothing(theirs) {
                continue;
            }
            assert_eq!(
                &decoded, theirs,
                "{}，原始数据 {:02x?}",
                case.entries, case.data
            );
        }
    }
    assert!(compared > 3000, "{compared}");
}
