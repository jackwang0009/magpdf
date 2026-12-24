//! 文本组件（《组件参数定义》4.1）：一个矢量 Form，一行一个文字对象（选了字体的行按字体切成几段，每段一个文字
//! 对象），内容里的换行符另起一行（P2 的手动换行）。没有框时不自动换行；有框（`extra.boxWidth` > 0）时按框宽换行、
//! 放不下时缩小字号，见下面“有框时”。
//!
//! 字体有两种排法：
//! - **自动**（`extra.font` 是空的）：全是 ASCII 的行用标准字体 Helvetica，不嵌入（和货代编号的文字块一样，黑体的
//!   英文字母是等宽的，不好看），要粗体、斜体时用 Helvetica-Bold、Helvetica-Oblique、Helvetica-BoldOblique；
//!   有别的字（中文）的行挑一份覆盖这些行的系统字体（先找黑体；要粗体、斜体时尽量挑有的，没有就用常规的，
//!   不报错），共用一份只含用到的字的子集（[`shared_font_for_lines`]、[`plan_auto_cjk`]），找不到就报参数不合法。
//!   不要粗体、斜体时，生成的东西和有字体参数以前一模一样。
//! - **选了字体**：整段（连英文、数字）用这款字体。粗体、斜体要这个族里有对应的字体文件，没有就报错，不做假粗体、
//!   假斜体；许可不允许嵌入也报错。字体里没有的字换一款字体写（衬线的用宋体一类，别的用黑体一类，要粗体、斜体
//!   时尽量挑有的），一行里按字体切成几段，排在同一条基线上；每款字体只嵌一份子集，所有行、所有段共用
//!   （[`plan_runs`]、[`compose_runs`]）。换了哪些字记下来（[`Substitution`]）。
//!
//! 排版：
//! - 各行的宽是各段的宽加起来，按子集字体的进距算（PDF 里画字用的就是它；字偶距画不出来，量也不量）：开头的
//!   空格算进去（可以用空格缩进），结尾的空格不算；`extra.align` 按最长的一行靠左、居中或靠右。
//!   只有空白的行不画字，照样占一行。
//! - 上下两行基线的距离是字号的 `extra.lineHeight` 倍。Form 的框从第一行的顶（至少 0.72 个字号，大约是大写
//!   字母的高）到最后一行的基线，并包住全部字形，免得被框裁掉。
//! - 整个组件一种颜色（`color`）。
//! - 制表符换成 4 个空格；`\r\n`、`\r` 当成换行。
//!
//! 字距和首行缩进：
//! - 字距（`extra.tracking`，千分之一 em）做进嵌入子集的字宽（[`magpdf_text::subset::space_out`]），不在内容流里逐字
//!   移位：移开超过约七分之一个字号，PDFium 读文字时会在两个字之间补空格，编号就认不出了。一行最后一个字后面的字距
//!   不算进行宽。字距不是 0 时，自动字体的 ASCII 行改用进距一样的 Arial（没嵌入的 Helvetica 改不了字宽）。
//! - 首行缩进（`extra.indent`，pt）：每个手动换行分出来的段的第一行右移。没有框时一行就是一段，缩进算进最长的一行；
//!   有框时缩进占这一行的可用宽，见 [`crate::text_box`]。
//! - 两项都是 0 时生成的内容和没有这两项时一个字节不差。
//!
//! 有框时：
//! - 换行、缩小字号见 [`crate::text_box`]。锚点是框的左上角，对齐相对框宽，第一行从框顶往下排；框外的墨迹照样画，
//!   不裁（Form 包住框和全部字形）。没有看得见的字时是一个空的 Form。
//! - 字体和没有框时一样挑；宽度按字体的进距量（不塑形，一个字一个字形），所以断行处可以随便切开。

use std::collections::BTreeMap;
use std::collections::btree_map::Entry;

use magpdf_text::compose::{
    ComposeError, ComposedRuns, RunPlan, compose_runs, compose_runs_spaced, plan_auto_cjk,
    plan_runs, shared_font_for_lines,
};
use magpdf_text::fontfile::FontFace;
use magpdf_text::fontmatch::{Family, FontLibrary, FontProblem};
use pdfium_sys::{DetachedObject, Document, LoadedFont, Matrix, Page, PageObject, Rect, Rgba};

use crate::component::{
    BoxMarks, BuildError, ComponentProblem, ComponentSpec, Substitution, hex_color,
};
use crate::text_box::{self, BoxRule, MIN_ASCENT, Overflow, Paragraph};

/// 默认行距（字号的倍数），和参数定义一样。
const DEFAULT_LINE_HEIGHT: f32 = 1.2;

/// 缩小字号默认最小到多少（pt），和参数定义一样。
const DEFAULT_MIN_SIZE: f32 = 6.0;

/// 量字形用的字号：大一些，量出来的小数位够用。
const PROBE_SIZE: f32 = 1000.0;

/// 自动字体要字距时写 ASCII 行的字体：进距和 Helvetica 一样，能嵌进去改字宽。
const SPACED_LATIN: &str = "Arial";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Align {
    Left,
    Center,
    Right,
}

impl Align {
    fn parse(value: Option<&str>) -> Self {
        match value {
            Some("center") => Self::Center,
            Some("right") => Self::Right,
            _ => Self::Left,
        }
    }

    /// 宽 `width` 的一行在最长的一行（宽 `widest`）里从哪里开始。
    fn offset(self, width: f32, widest: f32) -> f32 {
        match self {
            Self::Left => 0.0,
            Self::Center => (widest - width) / 2.0,
            Self::Right => widest - width,
        }
    }
}

/// 内容拆成行：统一换行符，制表符换成空格，去掉每行结尾的空白。
pub(crate) fn split_lines(content: &str) -> Vec<String> {
    content
        .replace("\r\n", "\n")
        .replace('\r', "\n")
        .replace('\t', "    ")
        .split('\n')
        .map(|line| line.trim_end().to_owned())
        .collect()
}

const BLACK: Rgba = Rgba {
    r: 0,
    g: 0,
    b: 0,
    a: 255,
};

/// 字体、颜色这几个参数。
struct Style {
    /// 选的字体的族名；`None` 是自动。
    font: Option<String>,
    bold: bool,
    italic: bool,
    fill: Rgba,
    /// 字距，千分之一 em。
    tracking: i32,
    /// 首行缩进，pt。
    indent: f32,
}

impl Style {
    /// 字距是几个字号。
    fn tracking_em(&self) -> f32 {
        self.tracking as f32 / 1000.0
    }
}

/// 选了字体的话是哪个族：空的、只有空白的都当没选。
fn chosen_font(spec: &ComponentSpec) -> Option<String> {
    spec.extra_text("font")
        .map(|name| name.trim().to_owned())
        .filter(|name| !name.is_empty())
}

impl Style {
    fn of(spec: &ComponentSpec) -> Result<Self, BuildError> {
        let fill = match spec.resolved_color() {
            Some(color) => hex_color(color, 255).map_err(BuildError::Parameter)?,
            None => BLACK,
        };
        Ok(Self {
            font: chosen_font(spec),
            bold: spec.extra_bool("bold"),
            italic: spec.extra_bool("italic"),
            fill,
            tracking: spec.extra_number("tracking").unwrap_or(0.0).round() as i32,
            indent: spec.extra_number("indent").unwrap_or(0.0).max(0.0),
        })
    }
}

/// 选字体选不了：说法写给用户看，`key` 标出是哪个参数的问题（字体不存在、不许嵌入是字体，缺粗体、斜体是对应的开关）。
fn font_problem(problem: &FontProblem) -> ComponentProblem {
    let key = match problem {
        FontProblem::NotFound { .. } | FontProblem::NotEmbeddable { .. } => "extra.font",
        FontProblem::NoStyle { bold: true, .. } => "extra.bold",
        FontProblem::NoStyle { .. } => "extra.italic",
    };
    ComponentProblem {
        key,
        message: problem.to_string(),
    }
}

/// 选的字体找不找得到、有没有要的粗体斜体、许可让不让嵌入（批量生成前逐张检查用，不生成）。没选字体的没问题。
pub(crate) fn check_font(spec: &ComponentSpec) -> Result<(), ComponentProblem> {
    let Some(name) = chosen_font(spec) else {
        return Ok(());
    };
    FontLibrary::shared()
        .resolve(&name, spec.extra_bool("bold"), spec.extra_bool("italic"))
        .map(|_| ())
        .map_err(|problem| font_problem(&problem))
}

/// 生成好的文本组件。
pub(crate) struct Built {
    pub form: DetachedObject,
    /// Form 的高（改参数时保留左上角用）。
    pub height: f32,
    /// 选的字体里缺字、换了别的字体的字。
    pub substituted: Option<Substitution>,
    /// 有框时框在 Form 里的位置、实际用的字号这些（写进标记内容）。
    pub boxed: Option<BoxMarks>,
}

/// 生成 Form，左上角放在 `(left, top)`；有框时 `(left, top)` 是框的左上角。
pub(crate) fn build(
    page: &Page<'_>,
    spec: &ComponentSpec,
    content: &str,
    left: f32,
    top: f32,
) -> Result<Built, BuildError> {
    if let Some(width) = spec.box_width() {
        return build_boxed(page, spec, content, width, left, top);
    }
    let style = Style::of(spec)?;
    let align = Align::parse(spec.extra_text("align").as_deref());
    let factor = spec
        .extra_number("lineHeight")
        .unwrap_or(DEFAULT_LINE_HEIGHT);
    let lines = split_lines(content);
    let mut substituted = None;
    let (form, (_, height)) = page.document().create_measured_form(|block| {
        let (extent, replaced) = draw(block, &lines, spec.size, align, factor * spec.size, &style)?;
        substituted = replaced;
        Ok::<_, BuildError>(extent)
    })?;
    form.as_object()
        .set_matrix(Matrix::translation(left, top - height))?;
    Ok(Built {
        form,
        height,
        substituted,
        boxed: None,
    })
}

/// 有框的文本。
fn build_boxed(
    page: &Page<'_>,
    spec: &ComponentSpec,
    content: &str,
    width: f32,
    left: f32,
    top: f32,
) -> Result<Built, BuildError> {
    let style = Style::of(spec)?;
    let align = Align::parse(spec.extra_text("align").as_deref());
    let rule = BoxRule {
        width,
        height: spec.extra_number("boxHeight").unwrap_or(0.0),
        line_height: spec
            .extra_number("lineHeight")
            .unwrap_or(DEFAULT_LINE_HEIGHT),
        size: spec.size,
        min_size: spec.extra_number("minSize").unwrap_or(DEFAULT_MIN_SIZE),
        overflow: Overflow::parse(spec.extra_text("overflow").as_deref()),
        tracking: style.tracking_em(),
        indent: style.indent,
    };
    let lines = split_lines(content);
    let mut made = None;
    let (form, (_, height)) = page.document().create_measured_form(|block| {
        let drawn = draw_boxed(block, &lines, &rule, align, &style)?;
        made = Some((drawn.marks, drawn.substituted));
        Ok::<_, BuildError>(drawn.extent)
    })?;
    let (marks, substituted) = made.ok_or(pdfium_sys::Error::PageObject)?;
    form.as_object()
        .set_matrix(Matrix::translation(left - marks.left, top - marks.top))?;
    Ok(Built {
        form,
        height,
        substituted,
        boxed: Some(marks),
    })
}

/// 有框时一个字用哪份字体、字符码，和进距（按字号 1；标准字体的量字形时才知道）。
#[derive(Debug, Clone, Copy)]
struct Cell {
    font: usize,
    code: u32,
    advance: Option<f32>,
}

/// 有框时用到的一份字体。
struct BoxFont<'doc> {
    font: LoadedFont<'doc>,
    /// 标准字体 Helvetica：按文字写（`SetText`），嵌入的子集按字符码写。
    standard: bool,
}

/// 各段用到的字体和每个字。
struct BoxGlyphs<'doc> {
    /// [`Cell::font`] 是这里的下标；计划里列了、没用上的是 `None`。
    fonts: Vec<Option<BoxFont<'doc>>>,
    /// 和手动换行分出来的段一一对应，每个字一个。
    paragraphs: Vec<Vec<Cell>>,
}

impl<'doc> BoxGlyphs<'doc> {
    fn font(&self, index: usize) -> Result<&BoxFont<'doc>, BuildError> {
        self.fonts
            .get(index)
            .and_then(Option::as_ref)
            .ok_or_else(|| pdfium_sys::Error::PageObject.into())
    }
}

/// 一个字形按字号 1 的进距（加上字距）。
fn em_advance(face: &FontFace, c: char, tracking: i32) -> f32 {
    face.glyph_for_char(c).map_or(0.0, |gid| {
        f32::from(face.spaced_advance_1000(gid, tracking)) / 1000.0
    })
}

/// 自动字体：纯 ASCII 的段用标准字体 Helvetica，别的段共用一份系统字体的子集（挑法同没有框时）。
fn auto_glyphs<'doc>(
    doc: &'doc Document<'_>,
    lines: &[String],
    style: &Style,
) -> Result<BoxGlyphs<'doc>, BuildError> {
    let mut fonts = Vec::new();
    let standard = if lines.iter().any(|line| line.is_ascii() && !blank(line)) {
        fonts.push(Some(BoxFont {
            font: LoadedFont::load_standard(doc, helvetica(style.bold, style.italic))?,
            standard: true,
        }));
        Some(fonts.len() - 1)
    } else {
        None
    };
    let chinese: Vec<&str> = lines
        .iter()
        .map(String::as_str)
        .filter(|line| !line.is_ascii() && !blank(line))
        .collect();
    let mut composed = Vec::new().into_iter();
    if !chinese.is_empty() {
        let plan = plan_auto_cjk(&chinese, style.bold, style.italic).map_err(font_error)?;
        let ComposedRuns {
            fonts: loaded,
            lines: runs,
        } = compose_runs(doc, &plan).map_err(font_error)?;
        let index = fonts.len();
        let font = loaded
            .into_iter()
            .next()
            .flatten()
            .ok_or(pdfium_sys::Error::PageObject)?;
        fonts.push(Some(BoxFont {
            font,
            standard: false,
        }));
        let face = &plan
            .fonts
            .first()
            .ok_or(pdfium_sys::Error::PageObject)?
            .face;
        let cells: Vec<Vec<Cell>> = chinese
            .iter()
            .zip(runs)
            .map(|(line, runs)| {
                line.chars()
                    .zip(runs.iter().flat_map(|run| run.charcodes.iter()))
                    .map(|(c, &code)| Cell {
                        font: index,
                        code,
                        advance: Some(em_advance(face, c, 0)),
                    })
                    .collect()
            })
            .collect();
        composed = cells.into_iter();
    }
    let paragraphs = lines
        .iter()
        .map(|line| {
            if blank(line) {
                return Ok(Vec::new());
            }
            match standard {
                Some(font) if line.is_ascii() => Ok(line
                    .bytes()
                    .map(|byte| Cell {
                        font,
                        code: u32::from(byte),
                        advance: None,
                    })
                    .collect()),
                _ => composed.next().ok_or(pdfium_sys::Error::PageObject),
            }
        })
        .collect::<Result<Vec<_>, _>>()?;
    Ok(BoxGlyphs { fonts, paragraphs })
}

/// 选了字体时怎么用字体：每个字用这款字体，它没有的换一款。
fn chosen_plan(lines: &[String], name: &str, style: &Style) -> Result<RunPlan, BuildError> {
    let lib = FontLibrary::shared();
    let resolved = lib
        .resolve(name, style.bold, style.italic)
        .map_err(|problem| BuildError::Parameter(font_problem(&problem)))?;
    plan_runs(lib, &resolved, style.bold, style.italic, lines).map_err(font_error)
}

/// 自动字体、要字距时怎么用字体：ASCII 行用 [`SPACED_LATIN`]，别的行和没有字距时一样用黑体一类（没有 Arial 时全用
/// 黑体一类）。字体计划和选了字体时是一样的东西，后面走同一条路。
fn spaced_auto_plan(lines: &[String], style: &Style) -> Result<RunPlan, BuildError> {
    let lib = FontLibrary::shared();
    let latin = lib.resolve(SPACED_LATIN, style.bold, style.italic).ok();
    let by_latin = |line: &String| latin.is_some() && line.is_ascii();
    let ascii: Vec<String> = lines
        .iter()
        .map(|line| {
            if by_latin(line) {
                line.clone()
            } else {
                String::new()
            }
        })
        .collect();
    let mut plan = match &latin {
        Some(resolved) => {
            plan_runs(lib, resolved, style.bold, style.italic, &ascii).map_err(font_error)?
        }
        None => RunPlan {
            fonts: Vec::new(),
            lines: vec![Vec::new(); lines.len()],
            substituted: Vec::new(),
            first_substitute: None,
        },
    };
    let others: Vec<(usize, &str)> = lines
        .iter()
        .enumerate()
        .filter(|(_, line)| !by_latin(line) && !blank(line))
        .map(|(index, line)| (index, line.as_str()))
        .collect();
    if !others.is_empty() {
        let texts: Vec<&str> = others.iter().map(|&(_, line)| line).collect();
        let other = plan_auto_cjk(&texts, style.bold, style.italic).map_err(font_error)?;
        let base = plan.fonts.len();
        plan.fonts.extend(other.fonts);
        for ((index, _), runs) in others.into_iter().zip(other.lines) {
            let slot = plan
                .lines
                .get_mut(index)
                .ok_or(pdfium_sys::Error::PageObject)?;
            *slot = runs;
            for run in slot {
                run.font += base;
            }
        }
    }
    Ok(plan)
}

/// 按字体计划排好每个字（有框时用）。
fn planned_glyphs<'doc>(
    doc: &'doc Document<'_>,
    plan: &RunPlan,
    style: &Style,
) -> Result<BoxGlyphs<'doc>, BuildError> {
    let ComposedRuns {
        fonts,
        lines: composed,
    } = compose_runs_spaced(doc, plan, style.tracking).map_err(font_error)?;
    let paragraphs = plan
        .lines
        .iter()
        .zip(&composed)
        .map(|(runs, done)| {
            runs.iter()
                .zip(done)
                .flat_map(|(run, done)| {
                    let face = &plan.fonts[run.font].face;
                    run.text
                        .chars()
                        .zip(&done.charcodes)
                        .map(move |(c, &code)| Cell {
                            font: run.font,
                            code,
                            advance: Some(em_advance(face, c, style.tracking)),
                        })
                })
                .collect()
        })
        .collect();
    let fonts = fonts
        .into_iter()
        .map(|font| {
            font.map(|font| BoxFont {
                font,
                standard: false,
            })
        })
        .collect();
    Ok(BoxGlyphs { fonts, paragraphs })
}

/// 给有框的文字对象写字：标准字体按文字写，嵌入的子集按字符码写（Identity-H 下 `SetText` 用不了）。
fn write_glyphs(
    object: &PageObject<'_>,
    font: &BoxFont<'_>,
    text: &str,
    codes: &[u32],
) -> Result<(), BuildError> {
    if font.standard {
        object.set_text(text)?;
    } else if !object.set_charcodes(codes) {
        return Err(BuildError::Font(
            "这段文字的字体嵌不进去：写不进字符码".to_owned(),
        ));
    }
    Ok(())
}

/// 量一个字形：返回进距（只给标准字体用）和顶高出基线多少，都按字号 1。
fn probe(
    page: &Page<'_>,
    font: &BoxFont<'_>,
    c: char,
    code: u32,
) -> Result<(f32, f32), BuildError> {
    if c.is_whitespace() && !font.standard {
        return Ok((0.0, 0.0));
    }
    let text = DetachedObject::adopt(PageObject::new_text(
        page,
        &font.font,
        PROBE_SIZE,
        Matrix::IDENTITY,
    )?);
    let object = text.as_object();
    let advance = if font.standard {
        object
            .font()
            .and_then(|face| face.glyph_width(code, PROBE_SIZE))
            .ok_or(pdfium_sys::Error::PageObject)?
    } else {
        0.0
    };
    // 空格没有轮廓，不算顶高
    let top = if c.is_whitespace() {
        0.0
    } else {
        write_glyphs(&object, font, c.encode_utf8(&mut [0; 4]), &[code])?;
        object.bounds().map_or(0.0, |bounds| bounds.top)
    };
    Ok((advance / PROBE_SIZE, top / PROBE_SIZE))
}

/// 画好的有框文本。
struct Drawn {
    /// Form 的宽、高。
    extent: (f32, f32),
    /// 框在 Form 里的位置这些（写进标记内容）。
    marks: BoxMarks,
    /// 换了字体的字。
    substituted: Option<Substitution>,
}

/// 画有框的各行。
fn draw_boxed(
    page: &Page<'_>,
    lines: &[String],
    rule: &BoxRule,
    align: Align,
    style: &Style,
) -> Result<Drawn, BuildError> {
    let (glyphs, substituted) = match style.font.as_deref() {
        Some(name) => {
            let plan = chosen_plan(lines, name, style)?;
            let glyphs = planned_glyphs(page.document(), &plan, style)?;
            (glyphs, Substitution::of(&plan))
        }
        None if style.tracking != 0 => {
            let plan = spaced_auto_plan(lines, style)?;
            (planned_glyphs(page.document(), &plan, style)?, None)
        }
        None => (auto_glyphs(page.document(), lines, style)?, None),
    };
    // 每种字形（哪份字体的哪个字符码）量一次
    let mut measured: BTreeMap<(usize, u32), (f32, f32)> = BTreeMap::new();
    let mut paragraphs = Vec::with_capacity(lines.len());
    for (line, cells) in lines.iter().zip(&glyphs.paragraphs) {
        let chars: Vec<char> = line.chars().collect();
        if chars.len() != cells.len() {
            return Err(pdfium_sys::Error::PageObject.into());
        }
        let mut paragraph = Paragraph::default();
        for (&c, cell) in chars.iter().zip(cells) {
            let (advance, top) = match measured.entry((cell.font, cell.code)) {
                Entry::Occupied(found) => *found.get(),
                Entry::Vacant(slot) => {
                    *slot.insert(probe(page, glyphs.font(cell.font)?, c, cell.code)?)
                }
            };
            paragraph.advances.push(cell.advance.unwrap_or(advance));
            paragraph.tops.push(top);
        }
        paragraph.chars = chars;
        paragraphs.push(paragraph);
    }
    let fitted = text_box::fit(&paragraphs, rule);

    // 框的左上角在 (0, 0)，第一行的基线在它下面 `ascent` 个字号
    let size = fitted.size;
    let mut ink: Option<Rect> = None;
    let mut placed = Vec::new();
    for (row, line) in fitted.lines.iter().enumerate() {
        let cells = &glyphs.paragraphs[line.paragraph][line.chars.clone()];
        let paragraph = &paragraphs[line.paragraph];
        let chars = &paragraph.chars[line.chars.clone()];
        let advances = &paragraph.advances[line.chars.clone()];
        let indent = line.indent * size;
        let mut x = align.offset((line.width + line.indent) * size, rule.width) + indent;
        let y = -(fitted.ascent + row as f32 * rule.line_height) * size;
        // 一行按字体切成几段，每段一个文字对象
        let mut start = 0;
        while start < cells.len() {
            let index = cells[start].font;
            let end = start
                + cells[start..]
                    .iter()
                    .take_while(|cell| cell.font == index)
                    .count();
            let font = glyphs.font(index)?;
            let text: String = chars[start..end].iter().collect();
            let codes: Vec<u32> = cells[start..end].iter().map(|cell| cell.code).collect();
            let object = DetachedObject::adopt(PageObject::new_text(
                page,
                &font.font,
                size,
                Matrix::IDENTITY,
            )?);
            write_glyphs(&object.as_object(), font, &text, &codes)?;
            object.as_object().set_fill_color(style.fill)?;
            if let Some(bounds) = object.as_object().bounds() {
                let moved = Rect {
                    left: bounds.left + x,
                    bottom: bounds.bottom + y,
                    right: bounds.right + x,
                    top: bounds.top + y,
                };
                ink = Some(ink.map_or(moved, |all| union(all, moved)));
            }
            placed.push((object, x, y));
            x += advances[start..end].iter().sum::<f32>() * size;
            start = end;
        }
    }
    let height = if rule.height > 0.0 {
        rule.height
    } else {
        fitted.height
    };
    let area = Rect {
        left: 0.0,
        bottom: -height,
        right: rule.width,
        top: 0.0,
    };
    let outer = ink.map_or(area, |ink| union(ink, area));
    // 摆进 Form：Form 的原点是 `outer` 的左下角
    for (mut object, x, y) in placed {
        object
            .as_object()
            .set_matrix(Matrix::translation(x - outer.left, y - outer.bottom))?;
        page.attach(&mut object, page.object_count())?;
    }
    let marks = BoxMarks {
        left: -outer.left,
        top: -outer.bottom,
        width: rule.width,
        height,
        size,
        overflow: fitted.overflow,
    };
    Ok(Drawn {
        extent: (outer.width().max(1.0), outer.height().max(1.0)),
        marks,
        substituted,
    })
}

/// 一行里的一段：文字对象和它在行里从哪里开始（pt）。
struct Run {
    text: DetachedObject,
    x: f32,
}

/// 一行：几段文字（只有空白的行没有）和按字形进距算的宽。
struct Line {
    runs: Vec<Run>,
    advance: f32,
}

/// 只有空白的行：不画字，照样占一行。
fn blank_line() -> Line {
    Line {
        runs: Vec::new(),
        advance: 0.0,
    }
}

fn blank(line: &str) -> bool {
    line.trim().is_empty()
}

/// 画好各行，量出 Form 的框。返回框的宽高和换了字体的字。
fn draw(
    page: &Page<'_>,
    lines: &[String],
    size: f32,
    align: Align,
    line_height: f32,
    style: &Style,
) -> Result<((f32, f32), Option<Substitution>), BuildError> {
    let (made, substituted) = make_lines(page, lines, size, style)?;
    // 没有框时一行就是一段，有字的行都缩进，最长的一行按缩进后算
    let indent = style.indent;
    let widest = made
        .iter()
        .filter(|line| !line.runs.is_empty())
        .map(|line| line.advance + indent)
        .fold(0.0, f32::max);

    // 第一行的基线在 y = 0，往下每行低一个行距；量出全部字形的范围（字形是在原点量的，平移过去）
    let mut ink: Option<Rect> = None;
    let mut placed = Vec::with_capacity(made.len());
    for (index, line) in made.into_iter().enumerate() {
        if line.runs.is_empty() {
            continue;
        }
        let x = align.offset(line.advance + indent, widest) + indent;
        let y = -(index as f32) * line_height;
        for run in &line.runs {
            if let Some(bounds) = run.text.as_object().bounds() {
                let moved = Rect {
                    left: bounds.left + x + run.x,
                    bottom: bounds.bottom + y,
                    right: bounds.right + x + run.x,
                    top: bounds.top + y,
                };
                ink = Some(ink.map_or(moved, |all| union(all, moved)));
            }
        }
        placed.push((line.runs, x, y));
    }
    let last_baseline = -(lines.len().saturating_sub(1) as f32) * line_height;
    let left = ink.map_or(0.0, |r| r.left.min(0.0));
    let right = ink.map_or(widest, |r| r.right.max(widest));
    let top = ink.map_or(0.0, |r| r.top).max(MIN_ASCENT * size);
    let bottom = ink.map_or(last_baseline, |r| r.bottom.min(last_baseline));
    let width = (right - left).max(1.0);
    let height = (top - bottom).max(1.0);

    // 摆进框里：框的左下角是 Form 的原点
    for (runs, x, y) in placed {
        for mut run in runs {
            run.text
                .as_object()
                .set_matrix(Matrix::translation(x + run.x - left, y - bottom))?;
            page.attach(&mut run.text, page.object_count())?;
        }
    }
    Ok(((width, height), substituted))
}

fn union(a: Rect, b: Rect) -> Rect {
    Rect {
        left: a.left.min(b.left),
        bottom: a.bottom.min(b.bottom),
        right: a.right.max(b.right),
        top: a.top.max(b.top),
    }
}

/// 逐行生成文字对象。返回各行，和选的字体里缺字、换了别的字体的字（自动字体没有这回事）。
fn make_lines(
    page: &Page<'_>,
    lines: &[String],
    size: f32,
    style: &Style,
) -> Result<(Vec<Line>, Option<Substitution>), BuildError> {
    match style.font.as_deref() {
        Some(name) => {
            let plan = chosen_plan(lines, name, style)?;
            let made = make_planned_lines(page, &plan, size, style)?;
            Ok((made, Substitution::of(&plan)))
        }
        None if style.tracking != 0 => {
            let plan = spaced_auto_plan(lines, style)?;
            Ok((make_planned_lines(page, &plan, size, style)?, None))
        }
        None => Ok((make_auto_lines(page, lines, size, style)?, None)),
    }
}

/// 标准字体 Helvetica 的四个样子。
fn helvetica(bold: bool, italic: bool) -> &'static str {
    match (bold, italic) {
        (false, false) => "Helvetica",
        (true, false) => "Helvetica-Bold",
        (false, true) => "Helvetica-Oblique",
        (true, true) => "Helvetica-BoldOblique",
    }
}

/// 有中文的行共用的那份字体，和每行的字符码、宽度（字号为 1 时，单位 em）。
struct ChineseLines<'doc> {
    font: LoadedFont<'doc>,
    lines: Vec<(Vec<u32>, f32)>,
}

/// 自动字体：全是 ASCII 的行用标准字体 Helvetica（WinAnsi 编码，字符码就是 ASCII 码）；有中文的行共用一份
/// 系统字体的子集，字体里缺字时报错（不像 OCR 文字层那样丢掉）。
fn make_auto_lines(
    page: &Page<'_>,
    lines: &[String],
    size: f32,
    style: &Style,
) -> Result<Vec<Line>, BuildError> {
    let helvetica = if lines.iter().any(|line| line.is_ascii() && !blank(line)) {
        Some(LoadedFont::load_standard(
            page.document(),
            helvetica(style.bold, style.italic),
        )?)
    } else {
        None
    };
    let chinese: Vec<&str> = lines
        .iter()
        .map(String::as_str)
        .filter(|line| !line.is_ascii() && !blank(line))
        .collect();
    let shared = if chinese.is_empty() {
        None
    } else if style.bold || style.italic {
        // 要粗体、斜体：黑体一类里挑有这种样式的字体文件，没有就用常规的
        let plan = plan_auto_cjk(&chinese, style.bold, style.italic).map_err(font_error)?;
        let composed = compose_runs(page.document(), &plan).map_err(font_error)?;
        let ComposedRuns { fonts, lines } = composed;
        let font = fonts
            .into_iter()
            .next()
            .flatten()
            .ok_or(pdfium_sys::Error::PageObject)?;
        let lines = lines
            .into_iter()
            .map(|mut runs| {
                (!runs.is_empty()).then(|| {
                    let run = runs.swap_remove(0);
                    (run.charcodes, run.em_width)
                })
            })
            .collect::<Option<Vec<_>>>()
            .ok_or(pdfium_sys::Error::PageObject)?;
        Some(ChineseLines { font, lines })
    } else {
        let shared =
            shared_font_for_lines(page.document(), &chinese, Family::Hei).map_err(font_error)?;
        if !shared.dropped.is_empty() {
            return Err(font_error(ComposeError::NoFont {
                missing: shared.dropped,
            }));
        }
        Some(ChineseLines {
            font: shared.font,
            lines: shared
                .lines
                .into_iter()
                .map(|line| (line.charcodes, line.em_width))
                .collect(),
        })
    };
    let mut composed = shared.iter().flat_map(|shared| shared.lines.iter());

    let mut made = Vec::with_capacity(lines.len());
    for line in lines {
        if blank(line) {
            made.push(blank_line());
            continue;
        }
        let (font, codes) = match (&helvetica, &shared) {
            (Some(font), _) if line.is_ascii() => (font, None),
            (_, Some(shared)) => {
                let (codes, em_width) = composed.next().ok_or(pdfium_sys::Error::PageObject)?;
                (&shared.font, Some((codes, em_width * size)))
            }
            _ => return Err(pdfium_sys::Error::PageObject.into()),
        };
        let text = DetachedObject::adopt(PageObject::new_text(page, font, size, Matrix::IDENTITY)?);
        let object = text.as_object();
        let advance = match codes {
            // 复合字体走 Identity-H：字符码是子集里的新 GID，不能用 SetText
            Some((codes, advance)) => {
                if !object.set_charcodes(codes) {
                    return Err(BuildError::Font(
                        "这段文字的字体嵌不进去：写不进字符码".to_owned(),
                    ));
                }
                advance
            }
            None => {
                object.set_text(line)?;
                let face = object.font().ok_or(pdfium_sys::Error::PageObject)?;
                line.bytes()
                    .map(|byte| face.glyph_width(u32::from(byte), size).unwrap_or(0.0))
                    .sum()
            }
        };
        object.set_fill_color(style.fill)?;
        made.push(Line {
            runs: vec![Run { text, x: 0.0 }],
            advance,
        });
    }
    Ok(made)
}

/// 按字体计划生成：一行按字体切成几段，每段一个文字对象，排在同一条基线上。
fn make_planned_lines(
    page: &Page<'_>,
    plan: &RunPlan,
    size: f32,
    style: &Style,
) -> Result<Vec<Line>, BuildError> {
    let composed =
        compose_runs_spaced(page.document(), plan, style.tracking).map_err(font_error)?;
    let mut made = Vec::with_capacity(composed.lines.len());
    for runs in &composed.lines {
        let mut placed = Vec::with_capacity(runs.len());
        let mut x = 0.0;
        for run in runs {
            let font = composed
                .fonts
                .get(run.font)
                .and_then(Option::as_ref)
                .ok_or(pdfium_sys::Error::PageObject)?;
            let text =
                DetachedObject::adopt(PageObject::new_text(page, font, size, Matrix::IDENTITY)?);
            let object = text.as_object();
            if !object.set_charcodes(&run.charcodes) {
                return Err(BuildError::Font(
                    "这段文字的字体嵌不进去：写不进字符码".to_owned(),
                ));
            }
            object.set_fill_color(style.fill)?;
            placed.push(Run { text, x });
            x += run.em_width * size;
        }
        // 最后一个字后面的字距不算进行宽；没字的行宽还是 0
        let advance = if placed.is_empty() {
            0.0
        } else {
            (x - style.tracking_em() * size).max(0.0)
        };
        made.push(Line {
            runs: placed,
            advance,
        });
    }
    Ok(made)
}

fn font_error(error: ComposeError) -> BuildError {
    match error {
        ComposeError::NoFont { .. } => BuildError::Font(error.to_string()),
        ComposeError::Failed(reason) => {
            BuildError::Font(format!("这段文字的字体嵌不进去：{reason}"))
        }
    }
}

#[cfg(test)]
mod tests {
    use magpdf_text::fontmatch::FontProblem;

    use super::{Align, font_problem, split_lines};

    #[test]
    fn lines_split_on_any_newline_and_lose_trailing_blanks() {
        assert_eq!(
            split_lines("SHIPPER:\r\n  MAGPDF CO.  \rTEL\t1\n\n"),
            ["SHIPPER:", "  MAGPDF CO.", "TEL    1", "", ""]
        );
        assert_eq!(split_lines("一行"), ["一行"]);
    }

    #[test]
    fn lines_align_inside_the_widest_one() {
        assert_eq!(Align::Left.offset(30.0, 100.0), 0.0);
        assert_eq!(Align::Center.offset(30.0, 100.0), 35.0);
        assert_eq!(Align::Right.offset(30.0, 100.0), 70.0);
        assert_eq!(Align::parse(Some("center")), Align::Center);
        assert_eq!(Align::parse(None), Align::Left);
    }

    /// 选字体选不了：错误标在对应的参数上（界面据此标红），说法照 `FontProblem` 的。
    /// 不许嵌入的字体这台机器上不一定有，直接拿伪造的原因测。
    #[test]
    fn font_problems_point_at_the_parameter_that_causes_them() {
        let key_of = |problem: FontProblem| font_problem(&problem).key;
        let missing = FontProblem::NotFound {
            family: "某某体".to_owned(),
        };
        let locked = FontProblem::NotEmbeddable {
            family: "某某体".to_owned(),
        };
        let no_style = |bold, italic| FontProblem::NoStyle {
            family: "某某体".to_owned(),
            style: "斜体",
            bold,
            italic,
        };
        assert_eq!(key_of(missing), "extra.font");
        assert_eq!(key_of(locked.clone()), "extra.font");
        assert_eq!(
            font_problem(&locked).message,
            "“某某体”这款字体的许可不允许嵌入，换一款"
        );
        assert_eq!(key_of(no_style(true, false)), "extra.bold");
        assert_eq!(key_of(no_style(false, true)), "extra.italic");
        assert_eq!(key_of(no_style(true, true)), "extra.bold");
    }
}
