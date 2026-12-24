//! 组件内容的校验值（《私有数据格式》4.5）：认出组件在别的软件里改过。
//!
//! 生成组件时按页面实际写出来的内容算一个值，记进 `/MagComponent` 的 `hash`；以后读对象列表时重算，对不上
//! 就是被改过。两边都只读写出来的内容流，不读内存里的值：PDFium 写数用最短往返写法、读数正确舍入，同一个数
//! 写出去读回来一个比特不差，按 3 位小数写规范文本不会在进位边上翻。
//!
//! - 内容组组件（含二维码和各种条码）：内容组的 `/BBox`、`/Matrix` 和内容流逐个操作符写一遍，字体、XObject、
//!   图形状态这些按资源里的内容写（不看资源名），嵌套的内容组展开。内容组生成一次以后编辑器从不重写。
//! - 直接放在页面上的组件（日期是文字、Code 128 是路径）：字体、字号、渲染模式、颜色、字符码；或者画法、颜色、
//!   路径各段。页面的内容流会重写，PDFium 写法和读法不一样的地方（补回起点的线、矩形写成 `re`）规范掉。
//! - 对象自己的矩阵（移动、旋转、缩放）不进校验值。
//!
//! **算法定下来就不能改**：一改，旧文件里的组件全部误报。要改就换一个参数名。

use std::fmt::Write as _;

use magpdf_content::PdfDocument;
use magpdf_content::content::parser::{Element, Number, Obj, StreamParser, name_decode};
use magpdf_content::map::{
    Detail, FillRule, MappedObject, ObjKind, PageMap, PaintColor, PaintSpace, PathDetail,
    TextDetail, map_page,
};
use magpdf_content::pdf::object::{PdfDict, PdfObject, PdfStreamRef};
use magpdf_content::pdf::pages::{PageInfo, walk_pages};
use sha2::{Digest, Sha256};

/// `/MagComponent` 里记校验值的参数：32 位小写十六进制。
pub(crate) const HASH: &str = "hash";

/// 内容组、资源里的字典最多往下走几层。
const MAX_DEPTH: usize = 8;

/// 要算校验值的一份文件。
pub(crate) struct Digester {
    doc: PdfDocument,
    pages: Vec<Option<PageInfo>>,
}

impl Digester {
    pub(crate) fn new(bytes: Vec<u8>) -> Option<Self> {
        let doc = PdfDocument::load(bytes).ok()?;
        let pages = walk_pages(&doc);
        Some(Self { doc, pages })
    }

    /// 第 `page` 页（从 0 数）上第 `zs` 几个对象的校验值。页面上应当有 `count` 个对象；内容解释不了、个数对不上、
    /// 不是组件会画出来的那几类对象时是 `None`。
    pub(crate) fn page(&self, page: usize, count: usize, zs: &[usize]) -> Vec<Option<String>> {
        let Some(info) = self.pages.get(page).and_then(Option::as_ref) else {
            return vec![None; zs.len()];
        };
        let map = map_page(&self.doc, info);
        if map.blocked.is_some() || map.objects.len() != count {
            return vec![None; zs.len()];
        }
        let resources = info.resources.clone().unwrap_or_default();
        zs.iter()
            .map(|&z| self.object(&map, &resources, z))
            .collect()
    }

    fn object(&self, map: &PageMap, resources: &PdfDict, z: usize) -> Option<String> {
        let object = map.objects.get(z)?;
        let data = &map.content.data;
        let mut out = String::new();
        match (object.kind, &object.detail) {
            (ObjKind::Form, _) => self.placed_form(data, object, resources, &mut out)?,
            (ObjKind::Path, Detail::Path(path)) => self.path(data, object, path, &mut out)?,
            (ObjKind::Text, Detail::Text(text)) => self.text(data, object, text, &mut out)?,
            _ => return None,
        }
        Some(hex(&Sha256::digest(out.as_bytes())[..16]))
    }

    /// 页面上画内容组的那个对象：`/名字 Do` 里的内容组。
    fn placed_form(
        &self,
        data: &[u8],
        object: &MappedObject,
        resources: &PdfDict,
        out: &mut String,
    ) -> Option<()> {
        let operation = operations(data.get(object.op_operands..object.op.end)?).last()?;
        let stream = match self.resource(resources, b"XObject", last_name(&operation.operands)?) {
            Some(PdfObject::Stream(stream)) => stream,
            _ => return None,
        };
        self.form(&stream, resources, 0, out)
    }

    /// 内容组：框、矩阵和内容。自己没有资源字典时用画它的那一层的。
    fn form(
        &self,
        stream: &PdfStreamRef,
        outer: &PdfDict,
        depth: usize,
        out: &mut String,
    ) -> Option<()> {
        if depth > MAX_DEPTH {
            return None;
        }
        out.push_str("form\n");
        self.value(stream.dict.get(b"BBox"), depth, out);
        self.value(stream.dict.get(b"Matrix"), depth, out);
        out.push('\n');
        let resources = match self.doc.resolve(stream.dict.get(b"Resources")) {
            Some(PdfObject::Dict(resources)) => resources,
            _ => outer.clone(),
        };
        self.content(&self.doc.decode_stream(stream), &resources, depth, out)?;
        out.push_str("end\n");
        Some(())
    }

    /// 内容流逐个操作符写一遍，一个操作符一行。
    fn content(
        &self,
        data: &[u8],
        resources: &PdfDict,
        depth: usize,
        out: &mut String,
    ) -> Option<()> {
        for operation in operations(data) {
            let Operation {
                operator,
                operands,
                end,
            } = operation;
            match operator.as_slice() {
                // 标记内容、兼容段不画东西
                b"BMC" | b"BDC" | b"EMC" | b"MP" | b"DP" | b"BX" | b"EX" => continue,
                b"Tf" => {
                    let font = last_name(&operands)
                        .and_then(|name| self.resource(resources, b"Font", name));
                    out.push_str("Tf ");
                    match font.as_ref().and_then(|font| self.base_font(font)) {
                        Some(base) => write_name(out, &base),
                        None => out.push_str("? "),
                    }
                    for size in operands.iter().filter(|o| matches!(o, Obj::Number(_))) {
                        write_operand(out, size);
                    }
                }
                b"Do" => {
                    let xobject = last_name(&operands)
                        .and_then(|name| self.resource(resources, b"XObject", name));
                    match xobject {
                        Some(PdfObject::Stream(stream))
                            if stream.dict.get(b"Subtype").and_then(PdfObject::as_name)
                                == Some(b"Form".as_slice()) =>
                        {
                            self.form(&stream, resources, depth + 1, out)?;
                        }
                        Some(other) => {
                            out.push_str("Do ");
                            self.value(Some(&other), depth, out);
                        }
                        None => out.push_str("Do ? "),
                    }
                }
                // 内联图像的数据不能按词切：从这里到末尾整个算摘要
                b"BI" => {
                    out.push_str("BI ");
                    out.push_str(&hex(&Sha256::digest(data.get(end..)?)));
                    out.push('\n');
                    return Some(());
                }
                operator => {
                    let table: Option<&[u8]> = match operator {
                        b"gs" => Some(b"ExtGState"),
                        b"cs" | b"CS" => Some(b"ColorSpace"),
                        b"sh" => Some(b"Shading"),
                        b"scn" | b"SCN" => Some(b"Pattern"),
                        _ => None,
                    };
                    // 按资源名引用的写资源里的内容；名字在资源里查不到的（`/DeviceRGB`）写名字
                    for operand in &operands {
                        let found = match (table, operand) {
                            (Some(table), Obj::Name(name)) => self.resource(resources, table, name),
                            _ => None,
                        };
                        match found {
                            Some(found) => self.value(Some(&found), depth, out),
                            None => write_operand(out, operand),
                        }
                    }
                    out.push_str(&String::from_utf8_lossy(operator));
                }
            }
            out.push('\n');
        }
        Some(())
    }

    /// 页面上的文字组件（日期）：字体、字号、渲染模式、颜色和写的字符码。
    fn text(
        &self,
        data: &[u8],
        object: &MappedObject,
        text: &TextDetail,
        out: &mut String,
    ) -> Option<()> {
        out.push_str("text ");
        let font = &object.params.font;
        let base = font.split_once(':').map_or(font.as_str(), |(_, base)| base);
        write_name(out, strip_subset(base.as_bytes()));
        write_number(out, text.font_size);
        let _ = write!(out, "{} ", text.render_mode);
        self.paint(object, out);
        for operation in operations(data.get(object.span.clone())?) {
            for operand in &operation.operands {
                write_operand(out, operand);
            }
        }
        Some(())
    }

    /// 页面上的路径组件（Code 128）：画法、颜色和各段。
    fn path(
        &self,
        data: &[u8],
        object: &MappedObject,
        path: &PathDetail,
        out: &mut String,
    ) -> Option<()> {
        out.push_str("path ");
        out.push_str(match path.fill {
            FillRule::None => "n ",
            FillRule::NonZero => "f ",
            FillRule::EvenOdd => "f* ",
        });
        out.push_str(if path.stroke { "S " } else { "n " });
        self.paint(object, out);
        out.push('\n');
        for subpath in subpaths(data.get(object.span.clone())?) {
            subpath.write(out);
        }
        Some(())
    }

    /// 画这个对象实际用到的颜色和线宽。
    fn paint(&self, object: &MappedObject, out: &mut String) {
        let (fill, stroke) = object.painted_colors();
        if let Some(color) = fill {
            out.push_str("fill ");
            self.color(color, out);
        }
        if let Some(color) = stroke {
            out.push_str("stroke ");
            self.color(color, out);
            write_number(out, object.params.line_width as f32);
        }
    }

    fn color(&self, color: &PaintColor, out: &mut String) {
        match &color.space {
            PaintSpace::Gray => out.push_str("g "),
            PaintSpace::Rgb => out.push_str("rg "),
            PaintSpace::Cmyk => out.push_str("k "),
            PaintSpace::Defined(space) => self.value(Some(space.as_ref()), 0, out),
            PaintSpace::Pattern { pattern, .. } => {
                out.push_str("pattern ");
                self.value(pattern.as_deref(), 0, out);
            }
            PaintSpace::Unknown => out.push_str("? "),
        }
        for &component in &color.components {
            write_number(out, component);
        }
    }

    /// 资源里的一项（引用解开）。
    fn resource(&self, resources: &PdfDict, kind: &[u8], name: &[u8]) -> Option<PdfObject> {
        let table = self.doc.resolve(resources.get(kind))?;
        self.doc.resolve(table.as_dict()?.get(name))
    }

    /// 字体字典的基础字体名，子集前缀去掉。
    fn base_font(&self, font: &PdfObject) -> Option<Vec<u8>> {
        let base = self.doc.resolve(font.as_dict()?.get(b"BaseFont"))?;
        Some(strip_subset(base.as_name()?).to_vec())
    }

    /// 一个 PDF 对象的规范写法：引用解开，字典按键排序，流写字典和解码后数据的摘要。
    fn value(&self, value: Option<&PdfObject>, depth: usize, out: &mut String) {
        if depth > MAX_DEPTH {
            out.push_str("... ");
            return;
        }
        match value {
            None | Some(PdfObject::Null) => out.push_str("null "),
            Some(PdfObject::Bool(value)) => {
                let _ = write!(out, "{value} ");
            }
            Some(PdfObject::Int(value)) => write_number(out, *value as f32),
            Some(PdfObject::Real(value)) => write_number(out, *value as f32),
            Some(PdfObject::Str(value)) => {
                let _ = write!(out, "<{}> ", hex(value));
            }
            Some(PdfObject::Name(value)) => write_name(out, value),
            Some(PdfObject::Array(items)) => {
                out.push_str("[ ");
                for item in items {
                    self.value(Some(item), depth + 1, out);
                }
                out.push_str("] ");
            }
            Some(PdfObject::Dict(dict)) => self.dict(dict, depth, out),
            Some(PdfObject::Stream(stream)) => {
                out.push_str("stream ");
                self.dict(&stream.dict, depth, out);
                let data = self.doc.decode_stream(stream);
                let _ = write!(out, "{} ", hex(&Sha256::digest(data)));
            }
            Some(reference @ PdfObject::Ref(..)) => {
                let resolved = self.doc.resolve(Some(reference));
                self.value(resolved.as_ref(), depth + 1, out);
            }
        }
    }

    fn dict(&self, dict: &PdfDict, depth: usize, out: &mut String) {
        // 长度、压缩方式随存盘变（优化保存会重新压缩），不算内容
        let mut entries: Vec<(&[u8], &PdfObject)> = dict
            .iter()
            .filter(|(key, _)| !matches!(*key, b"Length" | b"Filter" | b"DecodeParms"))
            .collect();
        entries.sort_unstable_by_key(|(key, _)| *key);
        out.push_str("<< ");
        for (key, value) in entries {
            write_name(out, key);
            self.value(Some(value), depth + 1, out);
        }
        out.push_str(">> ");
    }
}

/// 内容流里的一个操作符和它的操作数。
struct Operation {
    operator: Vec<u8>,
    operands: Vec<Obj>,
    /// 操作符后面的位置。
    end: usize,
}

/// 按操作符切开一段内容流。
fn operations(data: &[u8]) -> impl Iterator<Item = Operation> + '_ {
    let mut parser = StreamParser::new(data);
    std::iter::from_fn(move || {
        let mut operands = Vec::new();
        loop {
            match parser.next_element() {
                Element::EndOfData => return None,
                Element::Number => operands.push(Obj::Number(Number::parse(parser.word()))),
                Element::Name => operands.push(Obj::Name(name_decode(
                    parser.word().get(1..).unwrap_or_default(),
                ))),
                Element::Other => operands.extend(parser.take_object()),
                Element::Keyword => {
                    return Some(Operation {
                        operator: parser.word().to_vec(),
                        operands: std::mem::take(&mut operands),
                        end: parser.pos(),
                    });
                }
            }
        }
    })
}

fn last_name(operands: &[Obj]) -> Option<&[u8]> {
    operands.iter().rev().find_map(|operand| match operand {
        Obj::Name(name) => Some(name.as_slice()),
        _ => None,
    })
}

/// 子集字体名前面的 `ABCDEF+` 去掉。
fn strip_subset(name: &[u8]) -> &[u8] {
    match name.split_at_checked(7) {
        Some((tag, rest))
            if tag.ends_with(b"+") && tag.iter().take(6).all(u8::is_ascii_uppercase) =>
        {
            rest
        }
        _ => name,
    }
}

/// 数按 3 位小数写（四舍五入），-0 记 0。放大成整数以后一位位拼，比格式化快好几倍——一个二维码组件就有几千个数。
fn write_number(out: &mut String, value: f32) {
    // 超出 i64 的（内容里不会有）按上下限记，NaN 记 0
    let scaled = (f64::from(value) * 1000.0).round() as i64;
    if scaled < 0 {
        out.push('-');
    }
    // 从低位往高位取：三位小数、小数点，整数部分至少一位
    let mut digits = [0u8; 24];
    let mut at = digits.len();
    let mut rest = scaled.unsigned_abs();
    for place in 0.. {
        if place == 3 {
            at -= 1;
            digits[at] = b'.';
        }
        at -= 1;
        digits[at] = b'0' + (rest % 10) as u8;
        rest /= 10;
        if place >= 3 && rest == 0 {
            break;
        }
    }
    out.extend(digits[at..].iter().map(|&digit| char::from(digit)));
    out.push(' ');
}

fn write_name(out: &mut String, name: &[u8]) {
    out.push('/');
    for &byte in name {
        if byte.is_ascii_graphic() && byte != b'#' && byte != b'/' {
            out.push(char::from(byte));
        } else {
            let _ = write!(out, "#{byte:02X}");
        }
    }
    out.push(' ');
}

fn write_operand(out: &mut String, operand: &Obj) {
    match operand {
        Obj::Null => out.push_str("null "),
        Obj::Bool(value) => {
            let _ = write!(out, "{value} ");
        }
        Obj::Number(number) => write_number(out, number.to_f32()),
        Obj::Name(name) => write_name(out, name),
        Obj::Str(bytes) => {
            let _ = write!(out, "<{}> ", hex(bytes));
        }
        Obj::Array(items) => {
            out.push_str("[ ");
            for item in items {
                write_operand(out, item);
            }
            out.push_str("] ");
        }
        Obj::Dict(entries) => {
            let mut sorted: Vec<&(Vec<u8>, Obj)> = entries.iter().collect();
            sorted.sort_unstable_by(|a, b| a.0.cmp(&b.0));
            out.push_str("<< ");
            for (key, value) in sorted {
                write_name(out, key);
                write_operand(out, value);
            }
            out.push_str(">> ");
        }
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes
        .iter()
        .fold(String::with_capacity(bytes.len() * 2), |mut text, byte| {
            let _ = write!(text, "{byte:02x}");
            text
        })
}

/// 一条子路径：起点、各段（直线一个点，曲线三个点）、有没有关上。
#[derive(Debug, PartialEq)]
struct Subpath {
    start: (f32, f32),
    segments: Vec<Vec<(f32, f32)>>,
    closed: bool,
}

impl Subpath {
    fn new(start: (f32, f32)) -> Self {
        Self {
            start,
            segments: Vec::new(),
            closed: false,
        }
    }

    fn current(&self) -> (f32, f32) {
        self.segments
            .last()
            .and_then(|segment| segment.last())
            .copied()
            .unwrap_or(self.start)
    }

    /// 关上。最后一段是回到起点的直线时去掉：`h` 时当前点不在起点，PDFium 重新解析会补这样一段。
    fn close(&mut self) {
        if let Some([point]) = self.segments.last().map(Vec::as_slice)
            && *point == self.start
        {
            self.segments.pop();
        }
        self.closed = true;
    }

    fn write(&self, out: &mut String) {
        let point = |out: &mut String, (x, y): (f32, f32)| {
            write_number(out, x);
            write_number(out, y);
        };
        out.push_str("m ");
        point(out, self.start);
        for segment in &self.segments {
            out.push_str(if segment.len() == 1 { "l " } else { "c " });
            for &to in segment {
                point(out, to);
            }
        }
        if self.closed {
            out.push('h');
        }
        out.push('\n');
    }
}

/// 路径构造操作符读成子路径。
fn subpaths(data: &[u8]) -> Vec<Subpath> {
    let mut found: Vec<Subpath> = Vec::new();
    for operation in operations(data) {
        let n: Vec<f32> = operation.operands.iter().map(Obj::get_number).collect();
        match (operation.operator.as_slice(), n.as_slice()) {
            (b"m", &[x, y]) => found.push(Subpath::new((x, y))),
            (b"l", &[x, y]) => {
                if let Some(path) = found.last_mut() {
                    path.segments.push(vec![(x, y)]);
                }
            }
            (b"c", &[a, b, c, d, x, y]) => {
                if let Some(path) = found.last_mut() {
                    path.segments.push(vec![(a, b), (c, d), (x, y)]);
                }
            }
            (b"v", &[c, d, x, y]) => {
                if let Some(path) = found.last_mut() {
                    let current = path.current();
                    path.segments.push(vec![current, (c, d), (x, y)]);
                }
            }
            (b"y", &[a, b, x, y]) => {
                if let Some(path) = found.last_mut() {
                    path.segments.push(vec![(a, b), (x, y), (x, y)]);
                }
            }
            (b"h" | b"s" | b"b" | b"b*", _) => {
                if let Some(path) = found.last_mut() {
                    path.close();
                }
            }
            (b"re", &[x, y, w, h]) => {
                let mut rect = Subpath::new((x, y));
                rect.segments = vec![vec![(x + w, y)], vec![(x + w, y + h)], vec![(x, y + h)]];
                rect.close();
                found.push(rect);
            }
            _ => {}
        }
    }
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    fn written(data: &str) -> String {
        let mut out = String::new();
        for path in subpaths(data.as_bytes()) {
            path.write(&mut out);
        }
        out
    }

    /// `h` 前面补没补回起点的线、矩形写没写成 `re`，规范文本一样。
    #[test]
    fn closing_lines_and_rectangles_are_written_the_same_way() {
        let by_hand = written("1 2 m 4 2 l 4 6 l 1 6 l h f");
        assert_eq!(
            by_hand,
            "m 1.000 2.000 l 4.000 2.000 l 4.000 6.000 l 1.000 6.000 h\n"
        );
        assert_eq!(written("1 2 m 4 2 l 4 6 l 1 6 l 1 2 l h f"), by_hand);
        assert_eq!(written("1 2 3 4 re f"), by_hand);
        // 没关上的子路径最后回到起点的线是画出来的，留着
        assert_ne!(written("1 2 m 4 2 l 1 2 l S"), written("1 2 m 4 2 l S"));
    }

    #[test]
    fn numbers_are_rounded_to_three_decimals_without_negative_zero() {
        let mut out = String::new();
        for value in [-0.0, -0.000_1, 1.234_56, -2.5, 0.05, 1000.0, -12345.678] {
            write_number(&mut out, value);
        }
        assert_eq!(out, "0.000 0.000 1.235 -2.500 0.050 1000.000 -12345.678 ");
    }

    #[test]
    fn subset_prefixes_are_removed_from_font_names() {
        assert_eq!(strip_subset(b"ABCDEF+SimHei"), b"SimHei");
        assert_eq!(strip_subset(b"Helvetica"), b"Helvetica");
        assert_eq!(strip_subset(b"ABCDE1+Arial"), b"ABCDE1+Arial");
    }
}
