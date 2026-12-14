//! 文本组件（《组件参数定义》4.1）：一个矢量 Form，一行一个文字对象（选了字体的行按字体切成几段，每段一个文字
//! 对象），内容里的换行符另起一行（P2 的手动换行，不自动换行）。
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

use magpdf_text::compose::{
    ComposeError, ComposedRuns, compose_runs, plan_auto_cjk, plan_runs, shared_font_for_lines,
};
use magpdf_text::fontmatch::{Family, FontLibrary, FontProblem};
use pdfium_sys::{DetachedObject, LoadedFont, Matrix, Page, PageObject, Rect, Rgba};

use crate::component::{BuildError, ComponentProblem, ComponentSpec, Substitution, hex_color};

/// 第一行的顶至少在基线上面这么多个字号（Helvetica 大写字母的高约 0.72 em）。
const MIN_ASCENT: f32 = 0.72;

/// 默认行距（字号的倍数），和参数定义一样。
const DEFAULT_LINE_HEIGHT: f32 = 1.2;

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
}

/// 生成 Form，框的左上角放在 `(left, top)`。
pub(crate) fn build(
    page: &Page<'_>,
    spec: &ComponentSpec,
    content: &str,
    left: f32,
    top: f32,
) -> Result<Built, BuildError> {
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
    let widest = made.iter().map(|line| line.advance).fold(0.0, f32::max);

    // 第一行的基线在 y = 0，往下每行低一个行距；量出全部字形的范围（字形是在原点量的，平移过去）
    let mut ink: Option<Rect> = None;
    let mut placed = Vec::with_capacity(made.len());
    for (index, line) in made.into_iter().enumerate() {
        if line.runs.is_empty() {
            continue;
        }
        let x = align.offset(line.advance, widest);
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
        Some(name) => make_chosen_lines(page, lines, size, name, style),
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

/// 选了字体：每个字用这款字体，它没有的字换一款，一行按字体切成几段排在同一条基线上。
fn make_chosen_lines(
    page: &Page<'_>,
    lines: &[String],
    size: f32,
    name: &str,
    style: &Style,
) -> Result<(Vec<Line>, Option<Substitution>), BuildError> {
    let lib = FontLibrary::shared();
    let resolved = lib
        .resolve(name, style.bold, style.italic)
        .map_err(|problem| BuildError::Parameter(font_problem(&problem)))?;
    let plan = plan_runs(lib, &resolved, style.bold, style.italic, lines).map_err(font_error)?;
    let composed = compose_runs(page.document(), &plan).map_err(font_error)?;
    let mut made = Vec::with_capacity(lines.len());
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
        made.push(Line {
            runs: placed,
            advance: x,
        });
    }
    Ok((made, Substitution::of(&plan)))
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
