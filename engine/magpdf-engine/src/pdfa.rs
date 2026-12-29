//! PDF/A 的声明（方案 9.1，《接口协议》12.3 的 `DocInfo.pdfa`）：文件元数据（目录的 `/Metadata` 流，XMP）里的
//! `pdfaid:part`、`pdfaid:conformance`。只看文件自己怎么声明，不校验它是不是真的符合。

use magpdf_content::PdfDocument;
use magpdf_content::pdf::PdfObject;

/// 文件声明自己符合的级别，写成“PDF/A-1b”“PDF/A-2u”“PDF/A-4”这样；没有元数据、没声明、读不出来是 `None`。
pub(crate) fn level(pdf: &PdfDocument) -> Option<String> {
    let root = pdf.root()?;
    let PdfObject::Stream(stream) = pdf.resolve(root.get(b"Metadata"))? else {
        return None;
    };
    declared(&pdf.decode_stream(&stream))
}

/// XMP 里的声明。`part` 是 1–4 的数字；`conformance` 是一个字母，转小写，没有（或者不是一个字母）就不写。按字节找
/// ASCII 的名字：UTF-16 的 XMP（少见）里找不到，当作没有声明。
fn declared(xmp: &[u8]) -> Option<String> {
    let part = values(xmp, b"pdfaid:part").find_map(|value| match value {
        [digit @ b'1'..=b'4'] => Some(char::from(*digit)),
        _ => None,
    })?;
    let conformance = values(xmp, b"pdfaid:conformance").find_map(|value| match value {
        [letter] if letter.is_ascii_alphabetic() => Some(char::from(letter.to_ascii_lowercase())),
        _ => None,
    });
    let mut level = format!("PDF/A-{part}");
    level.extend(conformance);
    Some(level)
}

/// `xmp` 里叫 `name` 的属性值和元素内容（去掉两头空白），按出现的先后。两种写法都认：`rdf:Description` 上的属性
/// `name="1"`，和元素 `<name>1</name>`。
fn values<'a>(xmp: &'a [u8], name: &'a [u8]) -> impl Iterator<Item = &'a [u8]> {
    xmp.windows(name.len())
        .enumerate()
        .filter(move |(_, window)| *window == name)
        .filter_map(move |(at, _)| value_at(xmp, at, at + name.len()))
}

/// 名字占 `start..end` 处的值。
fn value_at(xmp: &[u8], start: usize, end: usize) -> Option<&[u8]> {
    let rest = &xmp[end..];
    match start.checked_sub(1).map(|i| xmp[i]) {
        // 元素的开头。结束标签前面是 `/`，走不到这里
        Some(b'<') => {
            let next = *rest.first()?;
            if next != b'>' && !next.is_ascii_whitespace() {
                return None;
            }
            let close = rest.iter().position(|&b| b == b'>')?;
            if rest[..close].ends_with(b"/") {
                return None;
            }
            let content = &rest[close + 1..];
            let content = &content[..content.iter().position(|&b| b == b'<')?];
            Some(content.trim_ascii())
        }
        // 属性名前面是空白
        Some(before) if before.is_ascii_whitespace() => {
            let rest = rest.trim_ascii_start().strip_prefix(b"=")?;
            let (&quote, rest) = rest.trim_ascii_start().split_first()?;
            if quote != b'"' && quote != b'\'' {
                return None;
            }
            let close = rest.iter().position(|&b| b == quote)?;
            Some(rest[..close].trim_ascii())
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests;
