//! 换掉一个文字对象的文字（界面上选中文字、在属性面板里改字）。
//!
//! 和 [`crate::edit`]（V08“改一行字”）用同一套三级回退（方案 5.2）：用原字体 → 补字形 → 换字体。
//! 不同的是**不动页面**：三级都生成一个新的文字对象交给调用方，调用方用它换掉旧对象，撤销时再换回来，
//! 旧对象原样留着。第 1 级也是新对象：用旧对象正在用的那份字体新建，不嵌新字体。
//!
//! 照抄的只有矩阵、字号、填充色、描边色、渲染模式。字间距、词间距、水平缩放这些文字状态 PDFium 的
//! 公开接口读不到，剪切路径和标记内容也不跟过来（原型的限制）。

use std::sync::Arc;

use pdfium_sys::{Document, Page, PageObject};

use crate::edit::{
    EditTier, SkipOrErr, TierSkipped, build_with_face_sized, copy_text_style, covering_match,
    embedded_full_face, font_map_from_page_font, same_name_font,
};
use crate::error::{EditError, Result};
use crate::fontfile::{FontFace, coverage};
use crate::fontmap::{self, FontMap};
use crate::fontmatch::{FLAG_ITALIC, Family, FontLibrary};
use crate::glyph::PageText;
use crate::layout::LayoutParams;
use crate::subset;
use crate::verify::verify_one;

/// 一个文字对象现在的文字。
#[derive(Debug, Clone, PartialEq)]
pub struct ObjectText {
    pub text: String,
    /// 字体名（去掉子集前缀）
    pub font: String,
    /// 页面上看到的字号（pt）：`Tf` 字号乘上文字矩阵的竖向缩放（[`visible_size`]），矩阵没缩放时就是 `Tf`。
    pub size: f32,
    /// 不能改的原因；能改时为 `None`。
    pub blocked: Option<String>,
}

/// 换好的文字对象，还没插进页面。
#[derive(Debug)]
pub struct Retext {
    pub object: PageObject<'static>,
    pub tier: EditTier,
    /// 换了字体（第 3 级）：界面提示“字体已替换”（方案 5.2）。
    pub font_replaced: bool,
    /// 新对象用的字体
    pub font: String,
    /// 前面几级为什么没用上
    pub skipped: Vec<TierSkipped>,
}

/// 这个对象在页面文字里的字（PDFium 排版插入的空格不算）、字体信息和能不能改。
struct Inspected {
    text: String,
    font_name: String,
    weight: i32,
    italic: bool,
    blocked: Option<EditError>,
}

fn inspect(page: &Page<'_>, object: &PageObject<'_>) -> Result<Inspected> {
    if !object.is_text() {
        return Err(EditError::NoTextPage);
    }
    let page_text = PageText::from_page(page, LayoutParams::default().ruling_max_thickness)
        .map_err(|_| EditError::NoTextPage)?;
    let id = object.handle_id();
    let glyphs: Vec<_> = page_text
        .glyphs
        .iter()
        .filter(|g| g.text_object == Some(id) && !g.generated)
        .collect();
    let text: String = glyphs
        .iter()
        .filter_map(|g| char::from_u32(g.unicode))
        .collect();
    let info = glyphs.first().and_then(|g| page_text.font(g.font_id));
    let font = object.font();
    let blocked = if font.is_some_and(|f| f.is_type3()) {
        Some(EditError::Type3Font)
    } else if glyphs.iter().any(|g| g.blocks_editing()) || glyphs.is_empty() {
        Some(EditError::NotEditable)
    } else {
        None
    };
    let font_name = font
        .map(|f| f.base_name())
        .filter(|n| !n.is_empty())
        .or_else(|| info.map(|f| f.name.clone()))
        .unwrap_or_default();
    Ok(Inspected {
        text,
        font_name: subset::strip_subset_prefix(&font_name).to_owned(),
        weight: info.and_then(|f| f.weight).unwrap_or(400),
        italic: info.is_some_and(|f| f.flags & FLAG_ITALIC as i32 != 0),
        blocked,
    })
}

/// 文字在页面上竖着放大了几倍：文字矩阵里“文字空间的竖直方向”对应的长度（行列式除以横向的长度，
/// 斜体那样的错切不算在内）。字号 Tf 乘它才是页面上看到的字号：有的生成器把字号写成 `1 Tf`，放大靠矩阵。
/// 读不到矩阵、矩阵退化时按 1。
pub fn vertical_scale(object: &PageObject<'_>) -> f32 {
    let Some(m) = object.matrix() else {
        return 1.0;
    };
    let across = m.a.hypot(m.b);
    let scale = if across > f32::EPSILON {
        (m.a * m.d - m.b * m.c).abs() / across
    } else {
        m.c.hypot(m.d)
    };
    if scale.is_finite() && scale > f32::EPSILON {
        scale
    } else {
        1.0
    }
}

/// 页面上看到的字号（pt）：Tf 字号乘上矩阵的竖向缩放（[`vertical_scale`]）。矩阵没缩放时就是 Tf。
pub fn visible_size(object: &PageObject<'_>) -> f32 {
    object.font_size().unwrap_or(0.0) * vertical_scale(object)
}

/// 读一个文字对象现在的文字和能不能改。
pub fn object_text(page: &Page<'_>, object: &PageObject<'_>) -> Result<ObjectText> {
    let inspected = inspect(page, object)?;
    Ok(ObjectText {
        text: inspected.text,
        font: inspected.font_name,
        size: visible_size(object),
        blocked: inspected.blocked.map(|e| match e {
            EditError::Type3Font => {
                "这段文字用的是 Type3 字体，原型改不了（方案 5.5 放到 P4）".to_owned()
            }
            EditError::NotEditable => {
                "这段文字没有 Unicode 映射，读不出原来的字，改不了（方案 5.1 第 2 条）".to_owned()
            }
            other => other.to_string(),
        }),
    })
}

/// 生成一个文字换成 `new_text` 的新对象替换 `object`（三级回退，见本模块开头），页面不动。
pub fn retext_object(
    doc: &Document<'_>,
    page: &Page<'_>,
    object: &PageObject<'_>,
    new_text: &str,
) -> Result<Retext> {
    let inspected = inspect(page, object)?;
    retext_with(doc, page, object, inspected, new_text, None, true)
}

/// 生成一个只改了字号的新对象替换 `object`：文字、字体、基线起点、颜色、渲染模式都不变。`visible` 是页面上看到的
/// 字号（[`visible_size`] 的口径）：新对象的 Tf 字号是它除以矩阵的竖向缩放，矩阵原样带过去，所以起点不动、
/// 宽高比不变。只走用原来这份字体的两级（第 1、2 级），不换字体。
///
/// PDFium 的 `FPDFTextObj_SetFontSize` 只改字号、不重新算每个字的位置，页面上的字会挤在原来的位置，
/// 所以要新建对象。
pub fn resize_object(
    doc: &Document<'_>,
    page: &Page<'_>,
    object: &PageObject<'_>,
    visible: f32,
) -> Result<Retext> {
    let inspected = inspect(page, object)?;
    let text = inspected.text.clone();
    let size = visible / vertical_scale(object);
    retext_with(doc, page, object, inspected, &text, Some(size), false)
}

/// 生成一个换了字体（`face`）的新对象替换 `object`，文字内容不变，只嵌入用到的字的子集；`visible` 有值时
/// 同时改字号（口径同 [`resize_object`]）。矩阵（基线起点）、颜色、渲染模式照抄。字体里没有这段文字里的
/// 某些字时报 [`EditError::MissingGlyphs`]，不换成别的字体。
pub fn restyle_object(
    doc: &Document<'_>,
    page: &Page<'_>,
    object: &PageObject<'_>,
    face: &Arc<FontFace>,
    visible: Option<f32>,
) -> Result<Retext> {
    use crate::compose::{ComposeError, compose_runs, plan_single_font};

    let inspected = inspect(page, object)?;
    if let Some(blocked) = inspected.blocked {
        return Err(blocked);
    }
    let size = match visible {
        Some(visible) => visible / vertical_scale(object),
        None => object.font_size().unwrap_or(12.0),
    };
    let to_edit_error = |error: ComposeError| match error {
        ComposeError::NoFont { missing } => EditError::MissingGlyphs(missing),
        ComposeError::Failed(reason) => EditError::Subset(reason),
    };
    let plan = plan_single_font(
        Arc::clone(face),
        face.postscript_name().to_owned(),
        std::slice::from_ref(&inspected.text),
    )
    .map_err(to_edit_error)?;
    let composed = compose_runs(doc, &plan).map_err(to_edit_error)?;
    let (Some(Some(font)), Some(run)) = (
        composed.fonts.first(),
        composed.lines.first().and_then(|runs| runs.first()),
    ) else {
        return Err(EditError::NotEditable);
    };
    let matrix = object.matrix().ok_or(EditError::NoTextPage)?;
    let new = PageObject::new_text(page, font, size, matrix)?;
    // 复合字体走 Identity-H：字符码是子集里的新 GID，不能用 SetText
    if !new.set_charcodes(&run.charcodes) {
        page.destroy_object(new);
        return Err(EditError::Subset("写不进字符码".to_owned()));
    }
    copy_text_style(object, &new);
    // 读回来和原来的字对不上就不换（这份字体写出来的字会变样），不留半截
    let Some(new) = verify_one(doc, page, new, &inspected.text)? else {
        return Err(EditError::Unreadable);
    };
    Ok(Retext {
        object: new,
        tier: EditTier::Tier3,
        font_replaced: true,
        font: face.postscript_name().to_owned(),
        skipped: Vec::new(),
    })
}

/// 三级回退的主体。`size` 有值时新对象用这个 Tf 字号（不然照旧）；`substitute` 为假时不走第 3 级（不换字体）。
fn retext_with(
    doc: &Document<'_>,
    page: &Page<'_>,
    object: &PageObject<'_>,
    inspected: Inspected,
    new_text: &str,
    size: Option<f32>,
    substitute: bool,
) -> Result<Retext> {
    if let Some(blocked) = inspected.blocked {
        return Err(blocked);
    }
    let font = object.font().ok_or(EditError::NoTextPage)?;
    let mut skipped = Vec::new();

    // 每一级生成的对象都先读回来核对（[`crate::verify`]）：写出来的字会变样的，当作这一级不行，换下一级
    // 第 1 级：原字体里有这些字，用同一份字体新建
    match tier1(page, object, &font, &inspected.text, new_text, size) {
        Ok(new) => match verify_one(doc, page, new, new_text)? {
            Some(new) => {
                return Ok(Retext {
                    object: new,
                    tier: EditTier::Tier1,
                    font_replaced: false,
                    font: inspected.font_name,
                    skipped,
                });
            }
            None => skipped.push(TierSkipped::ReadBackDiffers {
                tier: EditTier::Tier1,
            }),
        },
        Err(SkipOrErr::Skip(s)) => skipped.push(s),
        Err(SkipOrErr::Err(e)) => return Err(e),
    }

    // 第 2 级：嵌入的是整份字体，或者系统里有同名字体 → 补字形
    let lib = FontLibrary::shared();
    let same = embedded_full_face(&font, new_text).or_else(|| {
        same_name_font(lib, &inspected.font_name)
            .and_then(|c| lib.face(c).ok())
            .filter(|face| coverage(face, new_text).missing.is_empty())
    });
    match same {
        Some(face) => match build_with_face_sized(doc, page, object, &face, new_text, size) {
            Ok(new) => match verify_one(doc, page, new, new_text)? {
                Some(new) => {
                    return Ok(Retext {
                        object: new,
                        tier: EditTier::Tier2,
                        font_replaced: false,
                        font: inspected.font_name,
                        skipped,
                    });
                }
                None => skipped.push(TierSkipped::ReadBackDiffers {
                    tier: EditTier::Tier2,
                }),
            },
            Err(SkipOrErr::Skip(s)) => skipped.push(s),
            Err(SkipOrErr::Err(e)) => return Err(e),
        },
        None => skipped.push(TierSkipped::NoSameNameFont {
            name: inspected.font_name.clone(),
        }),
    }

    // 第 3 级：按族、字重、斜体换一份覆盖这些字的字体（只改字号时不换字体）
    if substitute {
        let family = Family::from_name(&inspected.font_name);
        match covering_match(lib, family, inspected.weight, inspected.italic, new_text) {
            Some(candidate) => {
                let face = lib.face(candidate)?;
                match build_with_face_sized(doc, page, object, &face, new_text, size) {
                    Ok(new) => match verify_one(doc, page, new, new_text)? {
                        Some(new) => {
                            return Ok(Retext {
                                object: new,
                                tier: EditTier::Tier3,
                                font_replaced: true,
                                font: face.postscript_name().to_owned(),
                                skipped,
                            });
                        }
                        None => skipped.push(TierSkipped::ReadBackDiffers {
                            tier: EditTier::Tier3,
                        }),
                    },
                    Err(SkipOrErr::Skip(s)) => skipped.push(s),
                    Err(SkipOrErr::Err(e)) => return Err(e),
                }
            }
            None => skipped.push(TierSkipped::NoFamilyMatch {
                family: format!("{family:?}"),
            }),
        }
    }
    // 有一级是因为读回来对不上才放弃的：说的是“写进去会变样”，不是“找不到字体”
    if skipped
        .iter()
        .any(|s| matches!(s, TierSkipped::ReadBackDiffers { .. }))
    {
        return Err(EditError::Unreadable);
    }
    let detail = skipped
        .iter()
        .map(ToString::to_string)
        .collect::<Vec<_>>()
        .join("；");
    Err(EditError::NoTier(detail))
}

/// 不嵌入的标准字体（Helvetica、Times、Courier 和常见的别名 Arial、Times New Roman）。
pub(crate) fn is_standard_font(font: &pdfium_sys::Font<'_>) -> bool {
    const STANDARD: [&str; 6] = [
        "helvetica",
        "times",
        "courier",
        "arial",
        "timesnewroman",
        "couriernew",
    ];
    let name = subset::strip_subset_prefix(&font.base_name()).to_ascii_lowercase();
    font.is_embedded() == Some(false)
        && STANDARD
            .iter()
            .any(|s| name.replace([' ', '-', ','], "").starts_with(s))
}

/// 标准字体的字符码就是 WinAnsi 编码：ASCII 和拉丁 1。
pub(crate) fn in_winansi(c: char) -> bool {
    (' '..='~').contains(&c) || ('\u{a0}'..='\u{ff}').contains(&c)
}

/// 不嵌入的标准字体、新字都在 WinAnsi 编码里（ASCII 和拉丁 1）：PDFium 自己知道这些字体的编码，用同一份字体新建、
/// `SetText` 就对。按原字体映射反查的路要先在系统里找同名字体，Windows 上没有叫 Helvetica 的字体，会一路落到换字体。
/// 不是这种情况返回 `None`。
fn standard_font_object(
    page: &Page<'_>,
    old: &PageObject<'_>,
    font: &pdfium_sys::Font<'_>,
    new_text: &str,
    size: Option<f32>,
) -> std::result::Result<Option<PageObject<'static>>, SkipOrErr> {
    if !is_standard_font(font) || !new_text.chars().all(in_winansi) {
        return Ok(None);
    }
    let (size, matrix) = size_and_matrix(old, size)?;
    standard_font_object_with(page, old, font, new_text, size, matrix)
}

/// 同 [`standard_font_object`]，字号和矩阵由调用方给，样式（颜色、渲染模式）抄 `style` 的。
pub(crate) fn standard_font_object_with(
    page: &Page<'_>,
    style: &PageObject<'_>,
    font: &pdfium_sys::Font<'_>,
    new_text: &str,
    size: f32,
    matrix: pdfium_sys::Matrix,
) -> std::result::Result<Option<PageObject<'static>>, SkipOrErr> {
    if !is_standard_font(font) || !new_text.chars().all(in_winansi) {
        return Ok(None);
    }
    let new = PageObject::new_text_with_font(page, font, size, matrix).map_err(EditError::from)?;
    if new.set_text(new_text).is_err() {
        page.destroy_object(new);
        return Ok(None);
    }
    copy_text_style(style, &new);
    Ok(Some(new))
}

/// 新对象用的字号（没指定就照旧对象的 Tf）和矩阵（旧对象的）。
fn size_and_matrix(
    old: &PageObject<'_>,
    size: Option<f32>,
) -> std::result::Result<(f32, pdfium_sys::Matrix), SkipOrErr> {
    let matrix = old.matrix().ok_or_else(|| {
        SkipOrErr::Skip(TierSkipped::ReplaceFailed {
            reason: "读不到文字矩阵".into(),
        })
    })?;
    Ok((
        size.unwrap_or_else(|| old.font_size().unwrap_or(12.0)),
        matrix,
    ))
}

/// 第 1 级：用旧对象的字体新建，字符码按原字体的映射反查（同 [`crate::edit`] 的第 1 级）。
fn tier1(
    page: &Page<'_>,
    old: &PageObject<'_>,
    font: &pdfium_sys::Font<'_>,
    sample: &str,
    new_text: &str,
    size: Option<f32>,
) -> std::result::Result<PageObject<'static>, SkipOrErr> {
    if let Some(new) = standard_font_object(page, old, font, new_text, size)? {
        return Ok(new);
    }
    let (size, matrix) = size_and_matrix(old, size)?;
    tier1_with(page, old, font, sample, new_text, size, matrix)
}

/// 同 [`tier1`]：字体是 `font`（可以是另一个对象正在用的），字号和矩阵由调用方给，样式（颜色、渲染模式）抄 `style` 的。
/// 按整行改字时，缺字的那一段拿同一行里别的对象的字体写，就走这里。
pub(crate) fn tier1_with(
    page: &Page<'_>,
    style: &PageObject<'_>,
    font: &pdfium_sys::Font<'_>,
    sample: &str,
    new_text: &str,
    size: f32,
    matrix: pdfium_sys::Matrix,
) -> std::result::Result<PageObject<'static>, SkipOrErr> {
    if let Some(new) = standard_font_object_with(page, style, font, new_text, size, matrix)? {
        return Ok(new);
    }
    let needed: String = sample.chars().chain(new_text.chars()).collect();
    let map = font_map_from_page_font(font, sample, &needed);
    if let FontMap::Unavailable { reason } = &map {
        return Err(SkipOrErr::Skip(TierSkipped::MapUnavailable {
            reason: reason.clone(),
        }));
    }
    let charcodes = fontmap::tier1_charcodes(&map, new_text).map_err(|chars| {
        SkipOrErr::Skip(TierSkipped::MissingGlyphs {
            tier: EditTier::Tier1,
            chars,
        })
    })?;
    let new = PageObject::new_text_with_font(page, font, size, matrix).map_err(EditError::from)?;
    // 同 edit 的第 1 级：嵌入字体先试 SetText（按原字体的 ToUnicode 反查），不行再写字符码
    let wrote = if font.is_embedded() == Some(true) {
        new.set_text(new_text).is_ok() || new.set_charcodes(&charcodes)
    } else {
        new.set_charcodes(&charcodes)
    };
    if !wrote {
        page.destroy_object(new);
        return Err(SkipOrErr::Skip(TierSkipped::SetCharcodesFailed));
    }
    copy_text_style(style, &new);
    Ok(new)
}
