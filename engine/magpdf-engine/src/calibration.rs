//! 打印校准页（打印偏移，方案 9.4）：一页和纸张一样大的 PDF，按现在填的偏移打出来，用户用尺子量左上角的十字线，
//! 界面据此算出新的偏移。引擎做这一页、任务进程打印（和别的打印一样），界面不直接调。
//!
//! 页上的内容（毫米从纸的左上角量起）：
//! - 主十字线：中心离左、上各 [`CALIBRATION_CROSS_MM`] mm，每一边伸出 10 mm，旁边写“20 mm”。
//! - 从主十字线向右、向下各一条标尺，画到离纸边 15 mm 处：每 1 mm 一个短刻度，5 mm 中刻度，10 mm 长刻度带数字
//!   （离纸边的毫米数）。打出来和尺子对不上就是被缩放了。刻度朝纸边那一侧，里面留给说明。
//! - 右下角的第二个十字线：中心离右、下各 20 mm，看纸有没有歪。
//! - 中间几行说明：“校准页”、打印机名、纸张、打印时的偏移、量法。放不下时只留前两行。
//!
//! 线是描边路径、纯黑、0.2 mm 宽。字是文字对象：纯 ASCII 的用标准字体 Helvetica（不嵌入），有中文的共用一份系统
//! 黑体的子集；机器上一款中文字体也没有时说明换成英文，只写数字和英文。不是组件，不打组件标记。

use magpdf_ipc::messages::CALIBRATION_CROSS_MM;
use magpdf_print::check::{check_calibration_paper, check_offset};
use magpdf_text::compose::{RunFont, compose_runs, plan_auto_cjk, plan_single_font};
use pdfium_sys::{
    DetachedObject, Document, Library, LoadedFont, Matrix, Page, PageObject, Placement,
    RenderFlags, Rgba, Rotation, SaveFlags, render_placed,
};

use crate::component::PT_PER_MM;

/// 线宽（mm）。
const LINE_MM: f32 = 0.2;
/// 十字线每一边伸出（mm）。
const ARM_MM: f32 = 10.0;
/// 标尺画到离纸边这么远（mm）。
const RULER_END_MM: f32 = 15.0;
/// 短、中、长刻度的长度（mm）。
const SHORT_TICK_MM: f32 = 1.5;
const MIDDLE_TICK_MM: f32 = 2.5;
const LONG_TICK_MM: f32 = 3.5;
/// 标尺数字和长刻度端点之间的空隙（mm）。
const LABEL_GAP_MM: f32 = 0.6;
/// 中间说明离标尺、右下角十字线所在的那四条线这么远（mm）。
const TEXT_MARGIN_MM: f32 = 2.0;
/// 字号（pt）：标尺数字、“20 mm”、标题、说明。
const RULER_SIZE: f32 = 6.0;
const CROSS_LABEL_SIZE: f32 = 7.0;
const TITLE_SIZE: f32 = 12.0;
const TEXT_SIZE: f32 = 8.0;
/// 说明的行高、基线到行顶的距离，都按字号的倍数。
const LINE_HEIGHT: f32 = 1.5;
const BASELINE: f32 = 1.1;
/// Helvetica 数字的高度（字号为 1），竖标尺的数字按它对齐刻度。
const DIGIT_HEIGHT: f32 = 0.718;
/// 打印机名、纸张名最多取这么多个字，再长的纸上也放不下。
const MAX_NAME_CHARS: usize = 120;
/// 自检时每毫米多少像素。
const CHECK_PX_PER_MM: f32 = 8.0;
const BLACK: Rgba = Rgba {
    r: 0,
    g: 0,
    b: 0,
    a: 255,
};
const WHITE: u32 = 0xFFFF_FFFF;

/// 校准页要写的内容。
#[derive(Debug, Clone, Copy)]
pub struct CalibrationPage<'a> {
    /// 纸张的宽、高（pt），已经按驱动设置的方向。
    pub paper: [f32; 2],
    /// 打印机名。
    pub printer: &'a str,
    /// 纸张名称，驱动没给时没有。
    pub paper_name: Option<&'a str>,
    /// 这次打印用的偏移 X、Y（mm）。
    pub offset_mm: [f32; 2],
}

/// 做校准页失败。
#[derive(Debug, thiserror::Error)]
pub enum CalibrationError {
    /// 纸张、偏移不合法（太小、不是正常的数、超出范围），说明可以直接给用户看。
    #[error("{0}")]
    Argument(String),
    #[error(transparent)]
    Pdfium(#[from] pdfium_sys::Error),
    #[error("校准页的字写不进去：{0}")]
    Font(String),
    /// 做出来的页打开检查时不对。不应当发生，发生时不给出文件。
    #[error("生成的校准页不对，没有生成文件")]
    SelfCheck,
}

/// 做出校准页，返回这份一页 PDF 的字节。页面大小就是 `page.paper`。
pub fn create(lib: &Library, page: &CalibrationPage<'_>) -> Result<Vec<u8>, CalibrationError> {
    build(lib, page, true)
}

/// `chinese` 为 false 时当作机器上没有中文字体（测试用）。
fn build(
    lib: &Library,
    page: &CalibrationPage<'_>,
    chinese: bool,
) -> Result<Vec<u8>, CalibrationError> {
    let invalid = |error: magpdf_print::PrintError| CalibrationError::Argument(error.to_string());
    check_calibration_paper(page.paper).map_err(invalid)?;
    check_offset(page.offset_mm).map_err(invalid)?;
    let paper_mm = page.paper.map(|side| side / PT_PER_MM);

    let (written, objects) = {
        let doc = Document::create(lib)?;
        let objects = {
            let sheet = doc.add_blank_page(0, page.paper[0], page.paper[1])?;
            draw_lines(&sheet, page.paper[1], &segments(paper_mm))?;
            let fonts = Fonts::load(&doc, &sheet, page, paper_mm, chinese)?;
            let labels = labels(&fonts, page, paper_mm);
            draw_labels(&doc, &sheet, &fonts, &labels)?;
            sheet.generate_content()?;
            sheet.object_count()
        };
        (doc.save_to_vec(SaveFlags::NO_INCREMENTAL)?, objects)
    };
    verify(lib, &written, page.paper, objects, crosses(paper_mm))?;
    Ok(written)
}

/// 两个十字线的中心（mm，纸的左上角为原点）：左上的主十字线、右下的。
fn crosses([width, height]: [f32; 2]) -> [[f32; 2]; 2] {
    let at = CALIBRATION_CROSS_MM as f32;
    [[at, at], [width - at, height - at]]
}

/// 一条线段 `[x1, y1, x2, y2]`（mm，纸的左上角为原点，y 向下）。
type Segment = [f32; 4];

/// 全部的线：两个十字线、两条标尺和刻度。
fn segments(paper_mm: [f32; 2]) -> Vec<Segment> {
    let mut segments = Vec::new();
    for [x, y] in crosses(paper_mm) {
        segments.push([x - ARM_MM, y, x + ARM_MM, y]);
        segments.push([x, y - ARM_MM, x, y + ARM_MM]);
    }
    let at = CALIBRATION_CROSS_MM as f32;
    let [width, height] = paper_mm;
    // 标尺线接在主十字线右边、下边那一臂的后面：臂和标尺在同一条线上，重叠着画两遍屏幕上会显得粗
    segments.push([at + ARM_MM, at, width - RULER_END_MM, at]);
    segments.push([at, at + ARM_MM, at, height - RULER_END_MM]);
    for (mm, length) in ticks(width) {
        let x = mm as f32;
        segments.push([x, at, x, at - length]);
    }
    for (mm, length) in ticks(height) {
        let y = mm as f32;
        segments.push([at, y, at - length, y]);
    }
    segments
}

/// 长 `side` mm 的方向上的刻度：`(离纸边多少 mm, 刻度长)`，从十字线右边（下面）第 1 个整毫米到离纸边
/// [`RULER_END_MM`] 处。
fn ticks(side: f32) -> impl Iterator<Item = (u32, f32)> {
    // 纸张尺寸从 pt 换算回来，差一点点的按整数算
    let end = (side - RULER_END_MM + 0.001).floor().max(0.0) as u32;
    (CALIBRATION_CROSS_MM + 1..=end).map(|mm| {
        let length = if mm % 10 == 0 {
            LONG_TICK_MM
        } else if mm % 5 == 0 {
            MIDDLE_TICK_MM
        } else {
            SHORT_TICK_MM
        };
        (mm, length)
    })
}

/// 把线画成一个描边路径对象。
fn draw_lines(sheet: &Page<'_>, height: f32, segments: &[Segment]) -> Result<(), CalibrationError> {
    let point = |x: f32, y: f32| (x * PT_PER_MM, height - y * PT_PER_MM);
    let Some(&[x1, y1, _, _]) = segments.first() else {
        return Ok(());
    };
    let (x, y) = point(x1, y1);
    let mut line =
        DetachedObject::adopt(PageObject::new_path(x, y).ok_or(pdfium_sys::Error::PageObject)?);
    {
        let path = line.as_object();
        for &[x1, y1, x2, y2] in segments {
            let (x, y) = point(x1, y1);
            path.move_to(x, y)?;
            let (x, y) = point(x2, y2);
            path.line_to(x, y)?;
        }
        path.set_path_stroke(LINE_MM * PT_PER_MM, BLACK)?;
    }
    sheet.attach(&mut line, sheet.object_count())?;
    Ok(())
}

/// 写字用的字体。
struct Fonts<'doc> {
    helvetica: LoadedFont<'doc>,
    /// Helvetica 可显示字符（0x20–0x7E）的进距，字号为 1。
    ascii: [f32; 95],
    /// 系统里挑的中文字体；一款也没有时是 None，说明用英文。
    chinese: Option<RunFont>,
}

impl<'doc> Fonts<'doc> {
    fn load(
        doc: &'doc Document<'_>,
        sheet: &Page<'_>,
        page: &CalibrationPage<'_>,
        paper_mm: [f32; 2],
        chinese: bool,
    ) -> Result<Self, CalibrationError> {
        let helvetica = LoadedFont::load_standard(doc, "Helvetica")?;
        let ascii = {
            let probe = DetachedObject::adopt(PageObject::new_text(
                sheet,
                &helvetica,
                1000.0,
                Matrix::IDENTITY,
            )?);
            let object = probe.as_object();
            let face = object.font().ok_or(pdfium_sys::Error::PageObject)?;
            let mut widths = [0.0; 95];
            for (code, width) in (0x20_u32..).zip(&mut widths) {
                *width = face
                    .glyph_width(code, 1000.0)
                    .ok_or(pdfium_sys::Error::PageObject)?
                    / 1000.0;
            }
            widths
        };
        let chinese = chinese.then(|| chinese_font(page, paper_mm)).flatten();
        Ok(Self {
            helvetica,
            ascii,
            chinese,
        })
    }

    /// `text` 按 `size` 号字写出来有多宽（pt）。
    fn width(&self, text: &str, size: f32) -> f32 {
        let em: f32 = if text.is_ascii() {
            text.bytes()
                .filter_map(|byte| self.ascii.get(usize::from(byte.checked_sub(0x20)?)))
                .sum()
        } else {
            self.chinese.as_ref().map_or(0.0, |font| {
                text.chars()
                    .filter_map(|c| font.face.glyph_for_char(c))
                    .map(|gid| f32::from(font.face.advance_1000(gid)) / 1000.0)
                    .sum()
            })
        };
        em * size
    }

    /// `head + name` 放得进 `width` 就原样，放不下时把 `name` 从末尾去字、加省略号；去到一个字都不剩还放不下返回
    /// None。
    fn fit_name(&self, head: &str, name: &str, size: f32, width: f32) -> Option<String> {
        let whole = format!("{head}{name}");
        if self.width(&whole, size) <= width {
            return Some(whole);
        }
        let ellipsis = if whole.is_ascii() { "..." } else { "…" };
        let chars: Vec<char> = name.chars().collect();
        (1..chars.len()).rev().find_map(|keep| {
            let kept: String = chars[..keep].iter().collect();
            let line = format!("{head}{}{ellipsis}", kept.trim_end());
            (self.width(&line, size) <= width).then_some(line)
        })
    }

    /// 按宽度换行：英文单词、数字不拆开，收尾的标点跟着前一个字；一个词比整行还宽时按字拆。
    fn wrap(&self, text: &str, size: f32, width: f32) -> Vec<String> {
        let mut lines = Vec::new();
        let mut line = String::new();
        for token in tokens(text) {
            let longer = format!("{line}{token}");
            if self.width(longer.trim_end(), size) <= width {
                line = longer;
                continue;
            }
            if !line.trim().is_empty() {
                lines.push(line.trim_end().to_owned());
            }
            line = String::new();
            for c in token.trim().chars() {
                let longer = format!("{line}{c}");
                if !line.is_empty() && self.width(&longer, size) > width {
                    lines.push(std::mem::take(&mut line));
                }
                line.push(c);
            }
            if token.ends_with(' ') {
                line.push(' ');
            }
        }
        if !line.trim().is_empty() {
            lines.push(line.trim_end().to_owned());
        }
        lines
    }
}

/// 换行时不拆开的单位：连着的 ASCII 字母、数字、符号是一个，别的一个字一个；空格、收尾的标点跟着前一个，
/// 开头的括号、引号跟着后一个，数和后面的单位（“20 mm”）不拆开。
fn tokens(text: &str) -> Vec<String> {
    const CLOSING: &str = "，。、；：！？）”";
    const OPENING: &str = "（“";
    let mut tokens: Vec<String> = Vec::new();
    let mut open = false;
    for c in text.chars() {
        match tokens.last_mut() {
            Some(last)
                if open
                    || c == ' '
                    || CLOSING.contains(c)
                    || (c.is_ascii_graphic() && last.ends_with(|p: char| p.is_ascii_graphic()))
                    || (c.is_ascii_alphabetic()
                        && last.trim_end().ends_with(|p: char| p.is_ascii_digit())) =>
            {
                last.push(c);
            }
            _ => tokens.push(c.to_string()),
        }
        open = OPENING.contains(c);
    }
    tokens
}

/// 挑一款中文字体：先要能盖住页上全部的字（打印机名、纸张名里可能有生僻字），不行再要能盖住固定的那几句。
fn chinese_font(page: &CalibrationPage<'_>, paper_mm: [f32; 2]) -> Option<RunFont> {
    let fixed = Wording::chinese(page.offset_mm, paper_mm).sample();
    let everything = format!(
        "{fixed}{}{}",
        tidy(page.printer),
        tidy(page.paper_name.unwrap_or_default())
    );
    [everything, fixed].iter().find_map(|text| {
        let plan = plan_auto_cjk(&[text.as_str()], false, false).ok()?;
        plan.fonts.into_iter().next()
    })
}

/// 外面来的名字（打印机名、纸张名）：换行、制表符这些当空格，连着的空格并成一个，别的控制字符去掉，最长
/// [`MAX_NAME_CHARS`] 个字。
fn tidy(name: &str) -> String {
    let kept: String = name
        .chars()
        .filter_map(|c| match c {
            c if c.is_whitespace() => Some(' '),
            c if c.is_control() => None,
            c => Some(c),
        })
        .take(MAX_NAME_CHARS)
        .collect();
    kept.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// 整理过的名字里写得出来的部分：中文字体没有的字换成“?”；没有中文字体时非 ASCII 的字去掉。
fn printable(name: &str, chinese: Option<&RunFont>) -> String {
    let tidied = tidy(name);
    let shown: String = match chinese {
        Some(font) => tidied
            .chars()
            .map(|c| {
                if c.is_ascii() || font.face.glyph_for_char(c).is_some() {
                    c
                } else {
                    '?'
                }
            })
            .collect(),
        None => tidied.chars().filter(char::is_ascii).collect(),
    };
    shown.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// 数字最多保留 `decimals` 位小数，末尾的零去掉。
fn number(value: f32, decimals: usize) -> String {
    let full = format!("{value:.decimals$}");
    let short = if full.contains('.') {
        full.trim_end_matches('0').trim_end_matches('.')
    } else {
        &full
    };
    if short == "-0" {
        "0".to_owned()
    } else {
        short.to_owned()
    }
}

/// 中间说明的那几句，中文或者英文。
struct Wording {
    title: String,
    /// 纸张那一行的开头、名称后面接尺寸的部分；没有名称时开头直接接尺寸。
    paper_head: &'static str,
    paper_tail: String,
    size: String,
    /// 偏移那一行的 X、Y 两半，一行放不下时各占一行。
    offset: [String; 2],
    method: String,
}

impl Wording {
    fn chinese(offset_mm: [f32; 2], paper_mm: [f32; 2]) -> Self {
        let [x, y] = offset_mm.map(|value| number(value, 2));
        let size = format!("{} × {} mm", number(paper_mm[0], 1), number(paper_mm[1], 1));
        Self {
            title: "校准页".to_owned(),
            paper_head: "纸张：",
            paper_tail: format!("（{size}）"),
            size,
            offset: [format!("偏移：X {x} mm，"), format!("Y {y} mm")],
            method: format!(
                "量左上角十字线中心到纸左边、上边的距离，不偏时都是 {CALIBRATION_CROSS_MM} mm。"
            ),
        }
    }

    fn english(offset_mm: [f32; 2], paper_mm: [f32; 2]) -> Self {
        let [x, y] = offset_mm.map(|value| number(value, 2));
        let size = format!("{} x {} mm", number(paper_mm[0], 1), number(paper_mm[1], 1));
        Self {
            title: "Calibration page".to_owned(),
            paper_head: "Paper: ",
            paper_tail: format!(" ({size})"),
            size,
            offset: [format!("Offset: X {x} mm, "), format!("Y {y} mm")],
            method: format!(
                "Measure from the top-left cross to the left and top paper edges: \
                 both are {CALIBRATION_CROSS_MM} mm when aligned."
            ),
        }
    }

    /// 固定的字，挑字体用。
    fn sample(&self) -> String {
        let [x, y] = &self.offset;
        format!(
            "{}{}{}{x}{y}{}…",
            self.title, self.paper_head, self.paper_tail, self.method
        )
    }
}

/// 一行字：左端 `x`、基线 `y`（pt，页面左下角为原点）。
#[derive(Debug, Clone, PartialEq)]
struct Label {
    text: String,
    size: f32,
    x: f32,
    y: f32,
}

/// 页上全部的字：“20 mm”、标尺数字、中间的说明。
fn labels(fonts: &Fonts<'_>, page: &CalibrationPage<'_>, paper_mm: [f32; 2]) -> Vec<Label> {
    let height = page.paper[1];
    let pt = |mm: f32| mm * PT_PER_MM;
    let at = CALIBRATION_CROSS_MM as f32;
    let [width_mm, height_mm] = paper_mm;
    let mut labels = Vec::new();

    let cross = format!("{CALIBRATION_CROSS_MM} mm");
    labels.push(Label {
        x: pt(at - 1.0) - fonts.width(&cross, CROSS_LABEL_SIZE),
        y: height - pt(at - 1.2),
        size: CROSS_LABEL_SIZE,
        text: cross,
    });
    // 标尺数字在长刻度外面一点：横的居中在刻度上方，竖的靠右对齐在刻度左边
    let beyond = at - LONG_TICK_MM - LABEL_GAP_MM;
    for (mm, _) in ticks(width_mm).filter(|(mm, _)| mm % 10 == 0) {
        let text = mm.to_string();
        labels.push(Label {
            x: pt(mm as f32) - fonts.width(&text, RULER_SIZE) / 2.0,
            y: height - pt(beyond),
            size: RULER_SIZE,
            text,
        });
    }
    for (mm, _) in ticks(height_mm).filter(|(mm, _)| mm % 10 == 0) {
        let text = mm.to_string();
        labels.push(Label {
            x: pt(beyond) - fonts.width(&text, RULER_SIZE),
            y: height - pt(mm as f32) - DIGIT_HEIGHT * RULER_SIZE / 2.0,
            size: RULER_SIZE,
            text,
        });
    }
    labels.extend(info(fonts, page, paper_mm));
    labels
}

/// 中间的说明，在两条标尺、右下角十字线围出来的框里上下左右居中；全放不下时只留前两行（“校准页”和打印机名）。
fn info(fonts: &Fonts<'_>, page: &CalibrationPage<'_>, paper_mm: [f32; 2]) -> Vec<Label> {
    let inset = (CALIBRATION_CROSS_MM as f32 + TEXT_MARGIN_MM) * PT_PER_MM;
    let [width, height] = page.paper.map(|side| side - 2.0 * inset);
    let words = match &fonts.chinese {
        Some(_) => Wording::chinese(page.offset_mm, paper_mm),
        None => Wording::english(page.offset_mm, paper_mm),
    };
    let printer = printable(page.printer, fonts.chinese.as_ref());
    let paper_name = printable(page.paper_name.unwrap_or_default(), fonts.chinese.as_ref());

    // 标题一行放不下（窄纸上的英文标题）时缩小字号
    let title_size = TITLE_SIZE * (width / fonts.width(&words.title, TITLE_SIZE)).min(1.0);
    let mut lines: Vec<(String, f32)> = vec![(words.title.clone(), title_size)];
    if !printer.is_empty()
        && let Some(line) = fonts.fit_name("", &printer, TEXT_SIZE, width)
    {
        lines.push((line, TEXT_SIZE));
    }
    // 放不下时留下的就是这些，下面换了行的不留半截
    let kept = lines.len();
    let wrap = |text: &str| fonts.wrap(text, TEXT_SIZE, width);
    let fits = |text: &str| fonts.width(text, TEXT_SIZE) <= width;
    let paper = if paper_name.is_empty() {
        wrap(&format!("{}{}", words.paper_head, words.size))
    } else {
        let whole = format!("{}{paper_name}{}", words.paper_head, words.paper_tail);
        if fits(&whole) {
            vec![whole]
        } else {
            // 名称和尺寸一行放不下：名称单独一行（还放不下就截短），尺寸另起
            let named = fonts.fit_name(words.paper_head, &paper_name, TEXT_SIZE, width);
            named
                .into_iter()
                .chain(wrap(words.paper_tail.trim()))
                .collect()
        }
    };
    let [x, y] = &words.offset;
    let whole = format!("{x}{y}");
    let offset = if fits(&whole) {
        vec![whole]
    } else {
        [wrap(x), wrap(y)].concat()
    };
    for line in paper.into_iter().chain(offset).chain(wrap(&words.method)) {
        lines.push((line, TEXT_SIZE));
    }

    let block =
        |lines: &[(String, f32)]| -> f32 { lines.iter().map(|(_, size)| size * LINE_HEIGHT).sum() };
    if block(&lines) > height {
        lines.truncate(kept);
    }
    let mut top = inset + (height - block(&lines)) / 2.0;
    lines
        .into_iter()
        .map(|(text, size)| {
            let label = Label {
                x: page.paper[0] / 2.0 - fonts.width(&text, size) / 2.0,
                y: page.paper[1] - (top + size * BASELINE),
                size,
                text,
            };
            top += size * LINE_HEIGHT;
            label
        })
        .collect()
}

/// 把字写成文字对象：纯 ASCII 的用 Helvetica，别的共用一份中文字体子集。
fn draw_labels(
    doc: &Document<'_>,
    sheet: &Page<'_>,
    fonts: &Fonts<'_>,
    labels: &[Label],
) -> Result<(), CalibrationError> {
    let chinese: Vec<String> = labels
        .iter()
        .filter(|label| !label.text.is_ascii())
        .map(|label| label.text.clone())
        .collect();
    let composed = match &fonts.chinese {
        Some(font) if !chinese.is_empty() => {
            let failed = |error: magpdf_text::compose::ComposeError| {
                CalibrationError::Font(error.to_string())
            };
            let plan = plan_single_font(font.face.clone(), font.family.clone(), &chinese)
                .map_err(failed)?;
            Some(compose_runs(doc, &plan).map_err(failed)?)
        }
        _ => None,
    };
    let mut chinese_lines = composed.iter().flat_map(|composed| &composed.lines);
    let attach = |mut object: DetachedObject| -> Result<(), CalibrationError> {
        object.as_object().set_fill_color(BLACK)?;
        sheet.attach(&mut object, sheet.object_count())?;
        Ok(())
    };
    for label in labels {
        let at = |x: f32| Matrix::translation(x, label.y);
        if label.text.is_ascii() {
            let object = DetachedObject::adopt(PageObject::new_text(
                sheet,
                &fonts.helvetica,
                label.size,
                at(label.x),
            )?);
            object.as_object().set_text(&label.text)?;
            attach(object)?;
            continue;
        }
        let (Some(composed), Some(runs)) = (composed.as_ref(), chinese_lines.next()) else {
            return Err(CalibrationError::Font("没有中文字体".to_owned()));
        };
        let mut x = label.x;
        for run in runs {
            let font = composed.fonts[run.font]
                .as_ref()
                .ok_or(pdfium_sys::Error::PageObject)?;
            let object =
                DetachedObject::adopt(PageObject::new_text(sheet, font, label.size, at(x))?);
            if !object.as_object().set_charcodes(&run.charcodes) {
                return Err(CalibrationError::Font("写不进字符码".to_owned()));
            }
            attach(object)?;
            x += run.em_width * label.size;
        }
    }
    Ok(())
}

/// 自检：重新打开，一页、大小对、对象没少，两个十字线的中心都有墨。
fn verify(
    lib: &Library,
    bytes: &[u8],
    paper: [f32; 2],
    objects: usize,
    centers: [[f32; 2]; 2],
) -> Result<(), CalibrationError> {
    let doc = Document::load_bytes(lib, bytes.to_vec(), None)?;
    if doc.page_count() != 1 {
        return Err(CalibrationError::SelfCheck);
    }
    let page = doc.page(0)?;
    if (page.width() - paper[0]).abs() > 0.5
        || (page.height() - paper[1]).abs() > 0.5
        || page.object_count() != objects
    {
        return Err(CalibrationError::SelfCheck);
    }
    // 只画每个中心周围 2 × 2 mm
    let full = paper.map(|side| (side / PT_PER_MM * CHECK_PX_PER_MM).round() as i32);
    let window = (2.0 * CHECK_PX_PER_MM) as u32;
    for [x, y] in centers {
        let offset = |mm: f32| (mm * CHECK_PX_PER_MM).round() as i32 - window as i32 / 2;
        let around = render_placed(
            &page,
            window,
            window,
            Placement {
                x: -offset(x),
                y: -offset(y),
                width: full[0],
                height: full[1],
            },
            Rotation::None,
            RenderFlags::NONE,
            WHITE,
        )?;
        let inked = (0..around.height()).any(|row| {
            around
                .row(row)
                .as_chunks::<4>()
                .0
                .iter()
                .any(|pixel| pixel[0] < 128)
        });
        if !inked {
            return Err(CalibrationError::SelfCheck);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use pdfium_sys::{Bitmap, ObjectKind};

    use super::*;
    use crate::pdfium_lock;

    fn mm(value: f32) -> f32 {
        value * PT_PER_MM
    }

    const A4: [f32; 2] = [595.28, 841.89];
    const LETTER: [f32; 2] = [612.0, 792.0];

    fn label_100x150() -> [f32; 2] {
        [mm(100.0), mm(150.0)]
    }

    fn square_60() -> [f32; 2] {
        [mm(60.0), mm(60.0)]
    }

    fn papers() -> [[f32; 2]; 4] {
        [A4, LETTER, label_100x150(), square_60()]
    }

    fn sheet(paper: [f32; 2]) -> CalibrationPage<'static> {
        CalibrationPage {
            paper,
            printer: "Microsoft Print to PDF",
            paper_name: Some("A4"),
            offset_mm: [1.5, -2.0],
        }
    }

    /// 页面上读出来的字，空白全去掉。
    fn page_text(page: &Page<'_>) -> String {
        let chars = page.text().expect("文字");
        (0..chars.char_count())
            .filter_map(|index| chars.unicode(index).and_then(char::from_u32))
            .filter(|c| !c.is_whitespace())
            .collect()
    }

    fn with_page(bytes: &[u8], lib: &Library, check: impl FnOnce(&Page<'_>)) {
        let doc = Document::load_bytes(lib, bytes.to_vec(), None).expect("打开校准页");
        assert_eq!(doc.page_count(), 1);
        check(&doc.page(0).expect("第一页"));
    }

    /// 按 300 dpi 渲染出来的整页，按毫米读。
    struct Scan {
        bitmap: Bitmap,
        /// 每毫米多少像素（横、竖）。
        scale: [f32; 2],
    }

    impl Scan {
        fn of(page: &Page<'_>, flags: RenderFlags) -> Self {
            let pixels = |side: f32| (side / 72.0 * 300.0).round() as u32;
            let (width, height) = (pixels(page.width()), pixels(page.height()));
            let bitmap = page
                .render_to_size(width, height, flags, WHITE)
                .expect("渲染");
            Self {
                scale: [
                    width as f32 / (page.width() / PT_PER_MM),
                    height as f32 / (page.height() / PT_PER_MM),
                ],
                bitmap,
            }
        }

        /// 窗口 `[x1, y1, x2, y2]`（mm）里墨的重心在 `axis`（0 是 x，1 是 y）上的位置（mm）；窗口里没有墨时是 None。
        fn centroid(&self, [x1, y1, x2, y2]: [f32; 4], axis: usize) -> Option<f32> {
            let px = |value: f32, axis: usize| (value * self.scale[axis]).round() as u32;
            let (mut weight, mut sum) = (0.0_f64, 0.0_f64);
            for y in px(y1, 1)..px(y2, 1).min(self.bitmap.height()) {
                for x in px(x1, 0)..px(x2, 0).min(self.bitmap.width()) {
                    let ink = f64::from(255 - self.bitmap.pixel(x, y)[1]);
                    weight += ink;
                    sum += ink * f64::from(if axis == 0 { x } else { y } as f32 + 0.5);
                }
            }
            (weight > 0.0).then(|| (sum / weight) as f32 / self.scale[axis])
        }

        fn line_at(&self, window: [f32; 4], axis: usize, expected: f32, what: &str) {
            let found = self
                .centroid(window, axis)
                .unwrap_or_else(|| panic!("{what}：这里没有线"));
            assert!(
                (found - expected).abs() <= 0.1,
                "{what}：在 {found} mm，应当在 {expected} mm"
            );
        }
    }

    #[test]
    fn page_is_exactly_the_paper_size() {
        let _serial = pdfium_lock::lock();
        let lib = Library::init().expect("PDFium");
        for paper in papers() {
            let bytes = create(&lib, &sheet(paper)).expect("做得出来");
            with_page(&bytes, &lib, |page| {
                assert!((page.width() - paper[0]).abs() < 0.01, "{paper:?}");
                assert!((page.height() - paper[1]).abs() < 0.01, "{paper:?}");
            });
        }
    }

    #[test]
    fn crosses_and_ticks_are_where_they_should_be() {
        let _serial = pdfium_lock::lock();
        let lib = Library::init().expect("PDFium");
        for paper in papers() {
            let bytes = create(&lib, &sheet(paper)).expect("做得出来");
            with_page(&bytes, &lib, |page| {
                let scan = Scan::of(page, RenderFlags::NONE);
                let [w, h] = paper.map(|side| side / PT_PER_MM);
                let what = |part: &str| format!("{paper:?} {part}");
                // 主十字线：竖的一臂量 x，横的一臂量 y
                scan.line_at([19.3, 11.0, 20.7, 16.0], 0, 20.0, &what("左上竖线"));
                scan.line_at([11.0, 19.3, 16.0, 20.7], 1, 20.0, &what("左上横线"));
                // 右下角十字线
                let (x, y) = (w - 20.0, h - 20.0);
                scan.line_at(
                    [x - 0.7, h - 16.0, x + 0.7, h - 11.0],
                    0,
                    x,
                    &what("右下竖线"),
                );
                scan.line_at(
                    [w - 16.0, y - 0.7, w - 11.0, y + 0.7],
                    1,
                    y,
                    &what("右下横线"),
                );
                // 刻度：横标尺量 x，竖标尺量 y。窗口避开标尺线本身
                for (side, horizontal) in [(w, true), (h, false)] {
                    let end = (side - 15.0 + 0.001).floor() as u32;
                    for k in 21..=end {
                        let at = k as f32;
                        let strip = |from: f32, to: f32| {
                            if horizontal {
                                [at - 0.45, 20.0 - to, at + 0.45, 20.0 - from]
                            } else {
                                [20.0 - to, at - 0.45, 20.0 - from, at + 0.45]
                            }
                        };
                        let axis = usize::from(!horizontal);
                        let name = what(&format!("{} mm 刻度（横={horizontal}）", k));
                        scan.line_at(strip(0.4, 1.3), axis, at, &name);
                        // 中刻度、长刻度比短刻度长
                        assert_eq!(
                            scan.centroid(strip(1.8, 2.3), axis).is_some(),
                            k % 5 == 0,
                            "{name} 中刻度"
                        );
                        assert_eq!(
                            scan.centroid(strip(2.8, 3.3), axis).is_some(),
                            k % 10 == 0,
                            "{name} 长刻度"
                        );
                    }
                    // 标尺线画到离纸边 15 mm 处为止
                    let stop = side - 15.0;
                    let across = |from: f32, to: f32| {
                        if horizontal {
                            [from, 19.3, to, 20.7]
                        } else {
                            [19.3, from, 20.7, to]
                        }
                    };
                    assert!(
                        scan.centroid(across(stop - 0.6, stop - 0.2), 0).is_some(),
                        "{}",
                        what("标尺没画到头")
                    );
                    assert!(
                        scan.centroid(across(stop + 0.3, stop + 1.3), 0).is_none(),
                        "{}",
                        what("标尺画过了头")
                    );
                }
            });
        }
    }

    #[test]
    fn everything_is_pure_black() {
        let _serial = pdfium_lock::lock();
        let lib = Library::init().expect("PDFium");
        for paper in [A4, square_60()] {
            let bytes = create(&lib, &sheet(paper)).expect("做得出来");
            with_page(&bytes, &lib, |page| {
                for object in page.objects() {
                    let color = match object.kind() {
                        ObjectKind::Path => object.stroke_color(),
                        ObjectKind::Text => object.fill_color(),
                        other => panic!("多出来的对象：{other:?}"),
                    };
                    assert_eq!(color, Some(BLACK));
                }
                let flat = RenderFlags::NO_SMOOTH_TEXT
                    .union(RenderFlags::NO_SMOOTH_PATH)
                    .union(RenderFlags::NO_SMOOTH_IMAGE);
                let scan = Scan::of(page, flat);
                for y in 0..scan.bitmap.height() {
                    for x in 0..scan.bitmap.width() {
                        let [b, g, r, _] = scan.bitmap.pixel(x, y);
                        assert!(
                            (b, g, r) == (0, 0, 0) || (b, g, r) == (255, 255, 255),
                            "({x}, {y}) 是 {r} {g} {b}"
                        );
                    }
                }
            });
        }
    }

    /// 每个字都在纸上、不压在线上。
    fn assert_text_is_clear(page: &Page<'_>, paper: [f32; 2]) {
        let paper_mm = paper.map(|side| side / PT_PER_MM);
        let half = LINE_MM / 2.0 * PT_PER_MM;
        let lines: Vec<[f32; 4]> = segments(paper_mm)
            .into_iter()
            .map(|[x1, y1, x2, y2]| {
                [
                    mm(x1.min(x2)) - half,
                    paper[1] - mm(y1.max(y2)) - half,
                    mm(x1.max(x2)) + half,
                    paper[1] - mm(y1.min(y2)) + half,
                ]
            })
            .collect();
        let mut texts = Vec::new();
        for object in page.objects() {
            if object.kind() != ObjectKind::Text {
                continue;
            }
            let bounds = object.bounds().expect("字的范围");
            assert!(
                bounds.left >= 0.0
                    && bounds.bottom >= 0.0
                    && bounds.right <= paper[0]
                    && bounds.top <= paper[1],
                "{paper:?} 出了纸：{bounds:?}"
            );
            for line in &lines {
                let apart = bounds.right < line[0]
                    || bounds.left > line[2]
                    || bounds.top < line[1]
                    || bounds.bottom > line[3];
                assert!(apart, "{paper:?} 字 {bounds:?} 压在线 {line:?} 上");
            }
            texts.push(bounds);
        }
        for (index, a) in texts.iter().enumerate() {
            for b in &texts[index + 1..] {
                let apart = a.right <= b.left
                    || b.right <= a.left
                    || a.top <= b.bottom
                    || b.top <= a.bottom;
                assert!(apart, "{paper:?} 两行字叠在一起：{a:?} {b:?}");
            }
        }
    }

    #[test]
    fn text_stays_on_the_paper_and_off_the_lines() {
        let _serial = pdfium_lock::lock();
        let lib = Library::init().expect("PDFium");
        let long = "很长很长的打印机名字 ".repeat(40);
        let long_ascii = "An Extremely Long Printer Name ".repeat(20);
        for paper in papers().into_iter().chain([
            [mm(70.0), mm(200.0)],
            [mm(297.0), mm(210.0)],
            [mm(90.0), mm(90.0)],
        ]) {
            for (printer, paper_name) in [
                (long.as_str(), long.as_str()),
                (long_ascii.as_str(), long_ascii.as_str()),
                ("HP", "A4"),
            ] {
                for chinese in [true, false] {
                    let page = CalibrationPage {
                        printer,
                        paper_name: Some(paper_name),
                        offset_mm: [-100.0, 100.0],
                        ..sheet(paper)
                    };
                    let bytes = build(&lib, &page, chinese).expect("做得出来");
                    with_page(&bytes, &lib, |page| assert_text_is_clear(page, paper));
                }
            }
        }
    }

    #[test]
    fn page_says_what_it_was_printed_with() {
        let _serial = pdfium_lock::lock();
        let lib = Library::init().expect("PDFium");
        let page = CalibrationPage {
            printer: "标签机\u{0007}\r\n二号",
            paper_name: Some("自定义\t纸"),
            ..sheet(A4)
        };
        let has_chinese = chinese_font(&page, [210.0, 297.0]).is_some();
        let bytes = create(&lib, &page).expect("做得出来");
        with_page(&bytes, &lib, |sheet| {
            let text = page_text(sheet);
            assert!(text.contains("20mm"), "{text}");
            for number in ["30", "100", "270", "280"] {
                assert!(text.contains(number), "{number}：{text}");
            }
            if has_chinese {
                for part in [
                    "校准页",
                    "标签机二号",
                    "纸张：自定义纸（210×297mm）",
                    "偏移：X1.5mm，Y-2mm",
                    "不偏时都是20mm。",
                ] {
                    assert!(text.contains(part), "{part}：{text}");
                }
            }
        });
        // 没有中文字体时只写英文和数字
        let bytes = build(&lib, &page, false).expect("没有中文字体也做得出来");
        with_page(&bytes, &lib, |sheet| {
            let text = page_text(sheet);
            assert!(text.is_ascii(), "{text}");
            for part in [
                "Calibrationpage",
                "Paper:210x297mm",
                "Offset:X1.5mm,Y-2mm",
                "20mmwhenaligned.",
            ] {
                assert!(text.contains(part), "{part}：{text}");
            }
        });
    }

    /// 纸小放不下时只留“校准页”和打印机名。
    #[test]
    fn small_paper_keeps_only_the_first_two_lines() {
        let _serial = pdfium_lock::lock();
        let lib = Library::init().expect("PDFium");
        let page = sheet(square_60());
        let has_chinese = chinese_font(&page, [60.0, 60.0]).is_some();
        let bytes = create(&lib, &page).expect("做得出来");
        with_page(&bytes, &lib, |sheet| {
            let text = page_text(sheet);
            if has_chinese {
                assert!(text.contains("校准页"), "{text}");
                assert!(!text.contains("纸张") && !text.contains("偏移"), "{text}");
            }
            // 名字太长截断
            assert!(text.contains("Microsoft") && text.contains("..."), "{text}");
        });
    }

    #[test]
    fn too_small_or_non_finite_paper_is_refused() {
        let _serial = pdfium_lock::lock();
        let lib = Library::init().expect("PDFium");
        for paper in [
            [mm(59.0), mm(297.0)],
            [mm(100.0), mm(30.0)],
            [f32::NAN, mm(100.0)],
            [mm(100.0), f32::INFINITY],
            [-mm(100.0), mm(100.0)],
            [30_000.0, mm(100.0)],
        ] {
            assert!(
                matches!(
                    create(&lib, &sheet(paper)),
                    Err(CalibrationError::Argument(_))
                ),
                "{paper:?}"
            );
        }
        for offset_mm in [[f32::NAN, 0.0], [0.0, 101.0]] {
            let page = CalibrationPage {
                offset_mm,
                ..sheet(A4)
            };
            assert!(matches!(
                create(&lib, &page),
                Err(CalibrationError::Argument(_))
            ));
        }
    }

    #[test]
    fn names_are_cleaned_up() {
        assert_eq!(tidy("  标签机\u{0000}\n\t二号  "), "标签机 二号");
        assert_eq!(tidy(&"字".repeat(500)).chars().count(), MAX_NAME_CHARS);
        assert_eq!(printable("标签 Zebra 机", None), "Zebra");
    }

    #[test]
    fn numbers_drop_trailing_zeros() {
        assert_eq!(number(210.000_02, 1), "210");
        assert_eq!(number(101.6, 1), "101.6");
        assert_eq!(number(-2.0, 2), "-2");
        assert_eq!(number(1.25, 2), "1.25");
        assert_eq!(number(-0.001, 2), "0");
        assert_eq!(number(10.0, 0), "10");
    }

    #[test]
    fn lines_wrap_without_splitting_words() {
        assert_eq!(tokens("量（210 mm），好。"), ["量", "（210 mm），", "好。"]);
        assert_eq!(tokens("X 1.5 mm"), ["X ", "1.5 mm"]);
    }
}
