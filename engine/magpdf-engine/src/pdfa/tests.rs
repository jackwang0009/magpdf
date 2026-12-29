//! PDF/A 的声明：属性和元素两种写法、有没有 `conformance`、没声明和认不出来的，打开的文档（压缩的元数据流、
//! 加了密的）。

use magpdf_content::PdfDocument;
use magpdf_content::pdf::encode_flate;
use pdfium_sys::{Document, Library};

use super::level;
use crate::edit::Session;

/// 一页空白的 PDF。`metadata` 是元数据流的字典（不含 `/Length`）和内容，`None` 时目录里没有 `/Metadata`；`extra`
/// 是后面的对象，`trailer` 是 trailer 里多加的项。
fn pdf(metadata: Option<(&str, &[u8])>, extra: &[&str], trailer: &str) -> Vec<u8> {
    let catalog = match metadata {
        Some(_) => "<< /Type /Catalog /Pages 2 0 R /Metadata 4 0 R >>",
        None => "<< /Type /Catalog /Pages 2 0 R >>",
    };
    let mut objects: Vec<Vec<u8>> = vec![
        catalog.into(),
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".into(),
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>".into(),
    ];
    if let Some((dict, data)) = metadata {
        let mut stream = format!(
            "<< /Type /Metadata /Subtype /XML {dict} /Length {} >>\nstream\n",
            data.len()
        )
        .into_bytes();
        stream.extend_from_slice(data);
        stream.extend_from_slice(b"\nendstream");
        objects.push(stream);
    }
    objects.extend(extra.iter().map(|object| object.as_bytes().to_vec()));
    let mut out = b"%PDF-1.7\n".to_vec();
    let mut offsets = Vec::new();
    for (index, object) in objects.iter().enumerate() {
        offsets.push(out.len());
        out.extend(format!("{} 0 obj\n", index + 1).into_bytes());
        out.extend_from_slice(object);
        out.extend_from_slice(b"\nendobj\n");
    }
    let xref = out.len();
    out.extend(format!("xref\n0 {}\n0000000000 65535 f \n", objects.len() + 1).into_bytes());
    for offset in offsets {
        out.extend(format!("{offset:010} 00000 n \n").into_bytes());
    }
    out.extend(
        format!(
            "trailer\n<< /Size {} /Root 1 0 R {trailer} >>\nstartxref\n{xref}\n%%EOF\n",
            objects.len() + 1
        )
        .into_bytes(),
    );
    out
}

/// 一个 XMP 包：`inside` 是 `rdf:RDF` 里面的内容。
fn xmp(inside: &str) -> Vec<u8> {
    format!(
        "<?xpacket begin=\"\u{FEFF}\" id=\"W5M0MpCehiHzreSzNTczkc9d\"?>\n\
         <x:xmpmeta xmlns:x=\"adobe:ns:meta/\">\n\
         <rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\n{inside}\n\
         </rdf:RDF>\n</x:xmpmeta>\n<?xpacket end=\"w\"?>"
    )
    .into_bytes()
}

/// 属性写法。
fn attributes(rest: &str) -> String {
    format!(
        "<rdf:Description rdf:about=\"\" xmlns:pdfaid=\"http://www.aiim.org/pdfa/ns/id/\" {rest}/>"
    )
}

/// 元素写法。
fn elements(rest: &str) -> String {
    format!(
        "<rdf:Description rdf:about=\"\" xmlns:pdfaid=\"http://www.aiim.org/pdfa/ns/id/\">\
         {rest}</rdf:Description>"
    )
}

fn read(bytes: &[u8]) -> Option<String> {
    level(&PdfDocument::load(bytes.to_vec()).unwrap())
}

fn of(inside: &str) -> Option<String> {
    read(&pdf(Some(("", &xmp(inside))), &[], ""))
}

#[test]
fn both_spellings_are_read_with_the_conformance_in_lower_case() {
    for (inside, expected) in [
        (
            attributes(r#"pdfaid:part="1" pdfaid:conformance="B""#),
            "PDF/A-1b",
        ),
        (
            attributes("pdfaid:conformance = 'a' pdfaid:part = '2'"),
            "PDF/A-2a",
        ),
        (
            elements("<pdfaid:part>2</pdfaid:part><pdfaid:conformance>U</pdfaid:conformance>"),
            "PDF/A-2u",
        ),
        (
            elements(
                "\n <pdfaid:part>\n 3 </pdfaid:part>\n <pdfaid:conformance>A</pdfaid:conformance>",
            ),
            "PDF/A-3a",
        ),
        // PDF/A-4 没有 conformance
        (
            elements("<pdfaid:part>4</pdfaid:part><pdfaid:rev>2020</pdfaid:rev>"),
            "PDF/A-4",
        ),
        (attributes(r#"pdfaid:part="4""#), "PDF/A-4"),
        // conformance 不是一个字母的当没写
        (
            attributes(r#"pdfaid:part="1" pdfaid:conformance="AB""#),
            "PDF/A-1",
        ),
        (
            elements("<pdfaid:part>1</pdfaid:part><pdfaid:conformance/>"),
            "PDF/A-1",
        ),
    ] {
        assert_eq!(of(&inside).as_deref(), Some(expected), "{inside}");
    }
}

#[test]
fn a_file_that_declares_nothing_usable_has_no_level() {
    for inside in [
        String::new(),
        attributes(""),
        elements("<dc:title>pdfaid:part</dc:title>"),
        attributes(r#"pdfaid:part="0""#),
        attributes(r#"pdfaid:part="5""#),
        attributes(r#"pdfaid:part="12""#),
        attributes(r#"pdfaid:part="""#),
        attributes("pdfaid:part=1"),
        elements("<pdfaid:part></pdfaid:part>"),
        elements("<pdfaid:partial>1</pdfaid:partial>"),
        // 只有结束标签
        elements("</pdfaid:part>1<x/>"),
        attributes(r#"pdfaid:conformance="B""#),
    ] {
        assert_eq!(of(&inside), None, "{inside}");
    }
    // 没有元数据流
    assert_eq!(read(&pdf(None, &[], "")), None);
}

#[test]
fn utf16_metadata_is_not_misread() {
    let text = String::from_utf8(xmp(&attributes(r#"pdfaid:part="1""#))).unwrap();
    let mut utf16 = vec![0xFE, 0xFF];
    utf16.extend(text.encode_utf16().flat_map(u16::to_be_bytes));
    assert_eq!(read(&pdf(Some(("", &utf16)), &[], "")), None);
}

#[test]
fn a_compressed_metadata_stream_is_decoded() {
    let data = encode_flate(&xmp(&elements(
        "<pdfaid:part>2</pdfaid:part><pdfaid:conformance>B</pdfaid:conformance>",
    )));
    let bytes = pdf(Some(("/Filter /FlateDecode", &data)), &[], "");
    assert_eq!(read(&bytes).as_deref(), Some("PDF/A-2b"));
    assert_eq!(opened(bytes).as_deref(), Some("PDF/A-2b"));
}

/// 按打开编辑的路看到的级别。
fn opened(bytes: Vec<u8>) -> Option<String> {
    let _guard = crate::pdfium_lock::lock();
    let lib = Library::init().unwrap();
    let doc = Document::load_bytes(&lib, bytes, None).unwrap();
    Session::from_document(&lib, doc).pdfa().map(str::to_owned)
}

#[test]
fn an_opened_document_reports_its_level() {
    let data = xmp(&attributes(r#"pdfaid:part="1" pdfaid:conformance="B""#));
    assert_eq!(
        opened(pdf(Some(("", &data)), &[], "")).as_deref(),
        Some("PDF/A-1b")
    );
    assert_eq!(opened(pdf(None, &[], "")), None);
}

/// RC4。
fn rc4(key: &[u8], data: &[u8]) -> Vec<u8> {
    let mut s: Vec<u8> = (0..=255).collect();
    let mut j = 0u8;
    for i in 0..256 {
        j = j.wrapping_add(s[i]).wrapping_add(key[i % key.len()]);
        s.swap(i, usize::from(j));
    }
    let (mut i, mut j) = (0u8, 0u8);
    data.iter()
        .map(|byte| {
            i = i.wrapping_add(1);
            j = j.wrapping_add(s[usize::from(i)]);
            s.swap(usize::from(i), usize::from(j));
            byte ^ s[usize::from(s[usize::from(i)].wrapping_add(s[usize::from(j)]))]
        })
        .collect()
}

/// 加了密（标准安全处理器 40 位 RC4，两个口令都是空的，和 `prepare` 的测试同一份加密字典和 `/ID`）。
#[test]
fn an_encrypted_document_reports_its_level() {
    // 按这份加密字典和 /ID 算出的第 4 号对象（元数据流）的 RC4 密钥（ISO 32000-1 算法 1、2；文件密钥按算法 4 对过 U）
    const OBJECT_KEY: [u8; 10] = [0x69, 0x66, 0x5c, 0x12, 0x84, 0x66, 0x56, 0xe8, 0x2e, 0x24];
    let encrypt = "<< /Filter /Standard /V 1 /R 2 /P -4 \
        /O <2055C756C72E1AD702608E8196ACAD447AD32D17CFF583235F6DD15FED7DAB67> \
        /U <B6271BB74F4FD4BF931172DCDE8682912EDC27B84AD0DC7CB83DC19FB91734D5> >>";
    let id = "/ID [<000102030405060708090A0B0C0D0E0F> <000102030405060708090A0B0C0D0E0F>]";
    let data = rc4(
        &OBJECT_KEY,
        &xmp(&attributes(r#"pdfaid:part="3" pdfaid:conformance="B""#)),
    );
    let bytes = pdf(
        Some(("", &data)),
        &[encrypt],
        &format!("/Encrypt 5 0 R {id}"),
    );
    // 读写层解不开：直接读认不出来
    assert_eq!(read(&bytes), None);
    assert_eq!(opened(bytes).as_deref(), Some("PDF/A-3b"));
}
