//! 新建一段文字（组件原型的文本组件；以后的文字工具）：挑一份覆盖这段文字、许可允许嵌入的字体，塑形、
//! 子集化，以 Identity-H 嵌入（方案 5.3、5.4）。和改字第 3 级（[`crate::edit`]）用同一套字体匹配和子集化。
//!
//! 每次生成都嵌一份只含这段文字的子集：改了文字就再嵌一份新的，旧的随旧对象不再被引用，保存时去掉。

use std::collections::{BTreeMap, BTreeSet};

use pdfium_sys::{Document, LoadedFont, Matrix, Page, PageObject, Rgba};

use crate::edit::{covering_match, load_subset_font, subset_text};
use crate::fontfile::coverage;
use crate::fontmatch::{Family, FontLibrary};
use crate::shaping;
use crate::subset::subset_face;

/// 生成好的文字对象，还没插进页面。
#[derive(Debug)]
pub struct NewText {
    pub object: PageObject<'static>,
    /// 用的字体（字体文件里的 PS 名），诊断用。
    pub font: String,
}

#[derive(Debug, thiserror::Error)]
pub enum ComposeError {
    /// 系统字体（和内置字体）里没有一份能覆盖这段文字、又允许嵌入的。
    #[error("找不到能显示这些字的字体：{}", .missing.iter().collect::<String>())]
    NoFont { missing: Vec<char> },
    #[error("{0}")]
    Failed(String),
}

/// 用 `family` 族（找不到就退到同类、再退到任意一份）里覆盖 `text` 的字体生成文字对象，字号 `size`，
/// 文字矩阵 `matrix`（原点在第一个字的基线上），黑色填充。
pub fn new_text_object(
    doc: &Document<'_>,
    page: &Page<'_>,
    text: &str,
    size: f32,
    matrix: Matrix,
    family: Family,
) -> Result<NewText, ComposeError> {
    new_text_object_with_weight(doc, page, text, size, matrix, family, 400)
}

/// 新建文字，并按指定字重匹配可以嵌入的字体。
pub fn new_text_object_with_weight(
    doc: &Document<'_>,
    page: &Page<'_>,
    text: &str,
    size: f32,
    matrix: Matrix,
    family: Family,
    weight: i32,
) -> Result<NewText, ComposeError> {
    let lib = FontLibrary::shared();
    let Some(candidate) = covering_match(lib, family, weight, false, text) else {
        let missing = lib
            .best_match(family, weight, false)
            .and_then(|c| lib.face(c).ok())
            .map(|face| coverage(&face, text).missing)
            .unwrap_or_else(|| text.chars().collect());
        return Err(ComposeError::NoFont { missing });
    };
    let face = lib
        .face(candidate)
        .map_err(|e| ComposeError::Failed(e.to_string()))?;
    let (subset, charcodes) =
        subset_text(&face, text).map_err(|e| ComposeError::Failed(e.to_string()))?;
    let loaded = load_subset_font(doc, &subset).map_err(ComposeError::Failed)?;
    let object = PageObject::new_text(page, &loaded, size, matrix)
        .map_err(|e| ComposeError::Failed(e.to_string()))?;
    // 复合字体走 Identity-H：字符码是子集里的新 GID，不能用 SetText（见改字第 3 级）
    if !object.set_charcodes(&charcodes) {
        page.destroy_object(object);
        return Err(ComposeError::Failed("写不进字符码".to_owned()));
    }
    let _ = object.set_fill_color(Rgba {
        r: 0,
        g: 0,
        b: 0,
        a: 255,
    });
    Ok(NewText {
        object,
        font: face.postscript_name().to_owned(),
    })
}

/// 几行文字共用的一份子集字体（OCR 文字层，方案 6.2 第 4 步）。一页几十行各嵌一份子集太浪费，
/// 所以先把全部行一起子集化，再给每行算字符码。
#[derive(Debug)]
pub struct SharedLines<'doc> {
    pub font: LoadedFont<'doc>,
    /// 和传入的行一一对应。
    pub lines: Vec<ComposedLine>,
    /// 用的字体（字体文件里的 PS 名），诊断用。
    pub font_name: String,
    /// 字体里没有、只好丢掉的字（按出现的先后，不重复）。
    pub dropped: Vec<char>,
}

/// 一行的字符码（Identity-H，= 子集里的新 GID）和宽度。
#[derive(Debug, Clone, PartialEq)]
pub struct ComposedLine {
    pub charcodes: Vec<u32>,
    /// 字号为 1 时这一行有多宽（em），按字体的进距，不算字偶距。
    pub em_width: f32,
}

/// 给 `lines` 挑一份覆盖它们的字体（`family` 族，有中文时按 [`covering_match`] 换成黑体），
/// 只嵌一份含全部用到的字的子集。没有一份字体覆盖全部的字时，用覆盖得了常用字的那份，
/// 盖不住的字丢掉、记在 [`SharedLines::dropped`]：OCR 文字层少一个生僻字，总比整页写不成强。
pub fn shared_font_for_lines<'doc>(
    doc: &'doc Document<'_>,
    lines: &[&str],
    family: Family,
) -> Result<SharedLines<'doc>, ComposeError> {
    let lib = FontLibrary::shared();
    let joined: String = lines.concat();
    let probe = if !joined.is_ascii() { "中A" } else { "A" };
    let Some(candidate) = covering_match(lib, family, 400, false, &joined)
        .or_else(|| covering_match(lib, family, 400, false, probe))
    else {
        return Err(ComposeError::NoFont {
            missing: joined.chars().collect(),
        });
    };
    let face = lib
        .face(candidate)
        .map_err(|e| ComposeError::Failed(e.to_string()))?;
    let mut dropped = Vec::new();
    for ch in coverage(&face, &joined).missing {
        if !dropped.contains(&ch) {
            dropped.push(ch);
        }
    }
    let mut glyphs = BTreeSet::from([0_u16]);
    let mut codepoints = BTreeMap::new();
    let mut shaped_lines = Vec::with_capacity(lines.len());
    for line in lines {
        let kept: String = line.chars().filter(|c| !dropped.contains(c)).collect();
        let shaped = shaping::shape(face.data(), face.index(), &kept)
            .map_err(|e| ComposeError::Failed(e.to_string()))?;
        for ch in kept.chars() {
            if let Some(gid) = face.glyph_for_char(ch) {
                glyphs.insert(gid);
                codepoints.entry(gid).or_insert(ch);
            }
        }
        for g in &shaped.glyphs {
            glyphs.insert(g.gid);
            if let Some(ch) = kept.get(g.cluster..).and_then(|s| s.chars().next()) {
                codepoints.entry(g.gid).or_insert(ch);
            }
        }
        shaped_lines.push(shaped);
    }
    let subset = subset_face(&face, &glyphs, &codepoints)
        .map_err(|e| ComposeError::Failed(e.to_string()))?;
    let mut composed = Vec::with_capacity(shaped_lines.len());
    for shaped in &shaped_lines {
        let charcodes = shaped
            .glyphs
            .iter()
            .map(|g| {
                subset
                    .charcode(g.gid)
                    .ok_or_else(|| ComposeError::Failed(format!("塑形 GID {} 不在子集里", g.gid)))
            })
            .collect::<Result<Vec<_>, _>>()?;
        // 按字体本身的进距量（PDF 里画字用的就是它），不用塑形的结果：塑形带了字偶距（“TA”挤近一点），
        // 而写进去的字符码之间没有调整，按塑形的宽度拉伸会超出去。
        let em_width = charcodes
            .iter()
            .filter_map(|code| u16::try_from(*code).ok())
            .map(|gid| f32::from(subset.advance.get(&gid).copied().unwrap_or(0)))
            .sum::<f32>()
            / 1000.0;
        composed.push(ComposedLine {
            charcodes,
            em_width,
        });
    }
    let font = load_subset_font(doc, &subset).map_err(ComposeError::Failed)?;
    Ok(SharedLines {
        font,
        lines: composed,
        font_name: face.postscript_name().to_owned(),
        dropped,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 一个进程里同时只能有一个 PDFium `Library`：用到它的测试一个一个跑。
    static PDFIUM: std::sync::Mutex<()> = std::sync::Mutex::new(());

    fn pdfium_lock() -> std::sync::MutexGuard<'static, ()> {
        PDFIUM
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// 几行共用一份字体：每行的字符码都在同一份子集里，宽度按字形进距算。
    #[test]
    fn lines_share_one_subset() {
        let lib = FontLibrary::shared();
        if covering_match(lib, Family::Sans, 400, false, "提单号").is_none() {
            eprintln!("跳过：这台机器上没有覆盖中文的字体");
            return;
        }
        let _guard = pdfium_lock();
        let pdfium = pdfium_sys::Library::init().expect("PDFium");
        let doc = Document::create(&pdfium).unwrap();
        let page = doc.add_blank_page(0, 300.0, 100.0).unwrap();
        let shared =
            shared_font_for_lines(&doc, &["提单号 BL-0042", "SHIPPER", ""], Family::Sans).unwrap();
        assert_eq!(shared.lines.len(), 3);
        assert!(shared.dropped.is_empty());
        assert_eq!(shared.lines[1].charcodes.len(), 7);
        assert!(shared.lines[2].charcodes.is_empty());
        assert_eq!(shared.lines[2].em_width, 0.0);
        assert!(shared.lines[0].em_width > shared.lines[1].em_width * 0.8);
        for (z, line) in shared.lines[..2].iter().enumerate() {
            let object = PageObject::new_text(
                &page,
                &shared.font,
                10.0,
                Matrix::translation(10.0, 80.0 - 30.0 * z as f32),
            )
            .unwrap();
            assert!(object.set_charcodes(&line.charcodes));
            page.insert_object_at(object, z).unwrap();
        }
        page.generate_content().unwrap();
        let chars = page.text().unwrap();
        let text: String = (0..chars.char_count())
            .filter_map(|i| chars.unicode(i).and_then(char::from_u32))
            .filter(|c| !c.is_whitespace())
            .collect();
        assert_eq!(text, "提单号BL-0042SHIPPER");
    }

    /// 没有覆盖中文的字体时（GitHub 的 Windows 机器上就缺中文字体）跳过。
    #[test]
    fn chinese_text_gets_an_embedded_subset() {
        let lib = FontLibrary::shared();
        if covering_match(lib, Family::Hei, 400, false, "提单号").is_none() {
            eprintln!("跳过：这台机器上没有覆盖中文的字体");
            return;
        }
        let _guard = pdfium_lock();
        let pdfium = pdfium_sys::Library::init().expect("PDFium");
        let doc = Document::create(&pdfium).unwrap();
        let page = doc.add_blank_page(0, 300.0, 100.0).unwrap();
        let made = new_text_object(
            &doc,
            &page,
            "提单号 BL-0042",
            12.0,
            Matrix::translation(10.0, 50.0),
            Family::Hei,
        )
        .unwrap();
        assert!(!made.font.is_empty());
        page.insert_object_at(made.object, 0).unwrap();
        page.generate_content().unwrap();
        let text: String = {
            let chars = page.text().unwrap();
            (0..chars.char_count())
                .filter_map(|i| chars.unicode(i).and_then(char::from_u32))
                .collect()
        };
        assert_eq!(
            text.trim(),
            "提单号 BL-0042",
            "提取得到原文（ToUnicode 写对了）"
        );
        let bytes = doc
            .save_to_vec(pdfium_sys::SaveFlags::NO_INCREMENTAL)
            .unwrap();
        // 只嵌了用到的几个字：整份中文字体有几 MB
        assert!(bytes.len() < 200_000, "文件 {} 字节", bytes.len());
    }
}
