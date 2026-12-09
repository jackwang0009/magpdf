//! 桌面组件原型（方案第 11 节）：文本、日期、勾选框、Code 128、QR 码和文字章。
//!
//! 组件在文件里是普通的页面对象，参数存在它的标记内容里（`/MagComponent << /type … /content … /size … >> BDC`），
//! 存盘再打开还认得出来；改参数时按参数重新生成一个对象换掉旧的（方案 11.4）。
//! 《文件私有数据格式规范》4.3 定的格式是 `/MagPDF << /Comp /Ver /Params … >>`，参数按《组件参数定义》。
//! 原型的参数对不上那套结构，故意用另一个名字，原型存出来的文件不会被当成正式的组件。
//!
//! 原型的限制：
//! - 一个组件对应一个对象。文本和日期是文字对象，Code 128 是路径，QR 码、勾选框和文字章是矢量 Form。
//! - 文本只有一行。全是英文字母、数字和常见符号时用标准字体 Helvetica，不嵌入；有别的字（中文）时挑一份
//!   覆盖这段文字的系统字体（先找黑体），只嵌用到的字（[`magpdf_text::compose`]），找不到就报参数不合法。
//! - Code 128 是自己编的（全是数字且位数为偶数时用 C 码集，否则用 B 码集），没有用方案定的 Zint；
//!   和 ZXing 的识别对过（`tests/prototypes/components/`）。
//! - 改参数时保留放置的位置（[`ComponentSpec::build`] 的锚点）。日期、勾选框和文字章同时保留旋转和缩放。

use magpdf_components::qr;
use magpdf_text::compose::{ComposeError, new_text_object};
use magpdf_text::fontmatch::Family;
use pdfium_sys::{DetachedObject, LoadedFont, Matrix, Page, PageObject, Rgba};

use crate::{checkbox, date_component, text_stamp};
pub use checkbox::CheckboxOptions;

/// 标记内容的名字。
pub const MARK: &str = "MagComponent";

/// 文本组件最多几个字。
const TEXT_MAX_CHARS: usize = 100;
pub(crate) const PT_PER_MM: f32 = 72.0 / 25.4;

/// 生成组件失败。
#[derive(Debug, thiserror::Error)]
pub enum BuildError {
    #[error(transparent)]
    Pdfium(#[from] pdfium_sys::Error),
    /// 找不到能显示这些字的字体（或者嵌不进去），说明可以直接给用户看。
    #[error("{0}")]
    Font(String),
    #[error("{}", .0.message)]
    Parameter(ComponentProblem),
}

/// 组件的种类。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ComponentKind {
    Text,
    Date,
    Checkbox,
    Code128,
    Qr,
    TextStamp,
}

impl ComponentKind {
    /// 协议和标记内容里的名字。
    pub fn name(self) -> &'static str {
        match self {
            Self::Text => "text",
            Self::Date => "date",
            Self::Checkbox => "checkbox",
            Self::Code128 => "code128",
            Self::Qr => "qr",
            Self::TextStamp => "textstamp",
        }
    }

    /// 历史记录里的叫法。西文名两边带空格，夹在中文里不用再加。
    pub fn display_name(self) -> &'static str {
        match self {
            Self::Text => "文本",
            Self::Date => "日期",
            Self::Checkbox => "勾选框",
            Self::Code128 => " Code 128 ",
            Self::Qr => " QR 码",
            Self::TextStamp => "文字章",
        }
    }

    pub fn parse(name: &str) -> Option<Self> {
        match name {
            "text" => Some(Self::Text),
            "date" => Some(Self::Date),
            "checkbox" => Some(Self::Checkbox),
            "code128" => Some(Self::Code128),
            "qr" => Some(Self::Qr),
            "textstamp" => Some(Self::TextStamp),
            _ => None,
        }
    }

    /// 组件主尺寸的默认值（pt）。
    pub fn default_size(self) -> f32 {
        match self {
            Self::Text | Self::Date => 12.0,
            Self::Checkbox => 3.5 * PT_PER_MM,
            Self::Code128 => 36.0,
            Self::Qr => 0.5 * PT_PER_MM,
            Self::TextStamp => 16.0,
        }
    }

    /// 没给内容时用的。
    pub fn default_content(self) -> String {
        let sample = match self {
            Self::Text => "Text",
            Self::Date => return date_component::today(),
            Self::Checkbox => "",
            Self::Code128 => "SAMPLE-0001",
            Self::Qr => "SAMPLE-QR-0001",
            Self::TextStamp => "TELEX RELEASED",
        };
        sample.to_owned()
    }

    fn size_range(self) -> (f32, f32) {
        match self {
            Self::Text | Self::Date | Self::TextStamp => (4.0, 200.0),
            Self::Checkbox => (2.0 * PT_PER_MM, 10.0 * PT_PER_MM),
            Self::Code128 => (10.0, 300.0),
            Self::Qr => (0.1 * PT_PER_MM, 10.0 * PT_PER_MM),
        }
    }
}

/// 一个组件的参数。
#[derive(Debug, Clone, PartialEq)]
pub struct ComponentSpec {
    pub kind: ComponentKind,
    pub content: String,
    /// 字号、框边长、条高或 QR 模块尺寸，单位 pt。
    pub size: f32,
    pub ec_level: Option<String>,
    pub color: Option<String>,
    pub border: Option<String>,
    pub date_format: Option<String>,
    pub checkbox: Option<CheckboxOptions>,
}

/// 条码一个模块的宽度（pt），约 0.35 mm。
const MODULE: f32 = 1.0;

/// 参数哪里不对：`key` 是参数名（`content`、`size`），`message` 可以直接显示给用户。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ComponentProblem {
    pub key: &'static str,
    pub message: String,
}

impl ComponentSpec {
    /// 参数能不能生成。
    pub fn validate(&self) -> Result<(), ComponentProblem> {
        let content = |message: &str| ComponentProblem {
            key: "content",
            message: message.to_owned(),
        };
        if self.content.is_empty()
            && !matches!(self.kind, ComponentKind::Date | ComponentKind::Checkbox)
        {
            return Err(content("内容不能是空的"));
        }
        if self.kind != ComponentKind::Qr && self.ec_level.is_some() {
            return Err(ComponentProblem {
                key: "ecLevel",
                message: "纠错等级用于 QR 码".to_owned(),
            });
        }
        if self.kind != ComponentKind::Date && self.date_format.is_some() {
            return Err(ComponentProblem {
                key: "dateFormat",
                message: "日期格式用于日期组件".to_owned(),
            });
        }
        if self.kind != ComponentKind::Checkbox && self.checkbox.is_some() {
            return Err(ComponentProblem {
                key: "checkbox",
                message: "这些参数用于勾选框".to_owned(),
            });
        }
        if !matches!(
            self.kind,
            ComponentKind::TextStamp | ComponentKind::Checkbox
        ) && self.color.is_some()
        {
            return Err(ComponentProblem {
                key: "color",
                message: "此组件不支持这个颜色参数".to_owned(),
            });
        }
        if self.kind != ComponentKind::TextStamp && self.border.is_some() {
            return Err(ComponentProblem {
                key: "border",
                message: "边框参数用于文字章".to_owned(),
            });
        }
        match self.kind {
            ComponentKind::Text => {
                if self.content.chars().any(char::is_control) {
                    return Err(content(
                        "原型的文本组件只有一行，不能有换行、制表符这类控制字符",
                    ));
                }
                if self.content.chars().count() > TEXT_MAX_CHARS {
                    return Err(content("文本最多 100 个字"));
                }
            }
            ComponentKind::Date => {
                self.formatted_date()?;
            }
            ComponentKind::Checkbox => {
                if self.content.chars().any(char::is_control) {
                    return Err(content("勾选框说明须为单行文字"));
                }
                if self.content.chars().count() > TEXT_MAX_CHARS {
                    return Err(content("勾选框说明最多 100 个字"));
                }
            }
            ComponentKind::Code128 => {
                if !self.content.chars().all(|c| (' '..='~').contains(&c)) {
                    return Err(content(
                        "Code 128 只能编码英文字母、数字和常见符号（ASCII 32–126）",
                    ));
                }
                if self.content.chars().count() > 48 {
                    return Err(content("条码内容最多 48 个字符"));
                }
            }
            ComponentKind::Qr => {
                if self.content.contains('\0') {
                    return Err(content("QR 码内容不能包含空字符（NUL）"));
                }
                if self.content.len() > qr::MAX_INPUT_BYTES {
                    return Err(content("内容超出 QR 码的容量"));
                }
                self.qr_correction()?;
            }
            ComponentKind::TextStamp => {
                if self.content.trim().is_empty() {
                    return Err(content("文字章内容不能是空的"));
                }
                if self
                    .content
                    .chars()
                    .any(|ch| ch.is_control() && !matches!(ch, '\n' | '\r' | '\t'))
                {
                    return Err(content("文字章内容含有无法显示的控制字符"));
                }
                if self.content.chars().count() > TEXT_MAX_CHARS {
                    return Err(content("文字章最多 100 个字"));
                }
                self.stamp_style()?;
            }
        }
        let (min, max) = self.kind.size_range();
        if !(self.size.is_finite() && (min..=max).contains(&self.size)) {
            let message = match self.kind {
                ComponentKind::Text | ComponentKind::Date | ComponentKind::TextStamp => {
                    format!("字号要在 {min}–{max} pt 之间")
                }
                ComponentKind::Code128 => format!("条高要在 {min}–{max} pt 之间"),
                ComponentKind::Qr => "模块尺寸要在 0.1–10 mm 之间".to_owned(),
                ComponentKind::Checkbox => "框边长要在 2–10 mm 之间".to_owned(),
            };
            return Err(ComponentProblem {
                key: "size",
                message,
            });
        }
        if self.kind == ComponentKind::Checkbox {
            self.checkbox_style()?;
        }
        Ok(())
    }

    pub fn qr_level(&self) -> Option<&str> {
        (self.kind == ComponentKind::Qr).then(|| self.ec_level.as_deref().unwrap_or("M"))
    }

    pub fn resolved_date_format(&self) -> Option<&str> {
        (self.kind == ComponentKind::Date).then(|| {
            self.date_format
                .as_deref()
                .unwrap_or(date_component::DEFAULT_FORMAT)
        })
    }

    fn formatted_date(&self) -> Result<String, ComponentProblem> {
        date_component::render(
            &self.content,
            self.date_format
                .as_deref()
                .unwrap_or(date_component::DEFAULT_FORMAT),
        )
    }

    pub fn resolved_color(&self) -> Option<&str> {
        let default = match self.kind {
            ComponentKind::TextStamp => text_stamp::DEFAULT_COLOR,
            ComponentKind::Checkbox => checkbox::DEFAULT_COLOR,
            _ => return None,
        };
        Some(self.color.as_deref().unwrap_or(default))
    }

    pub fn resolved_checkbox(&self) -> Option<CheckboxOptions> {
        (self.kind == ComponentKind::Checkbox).then(|| self.checkbox.clone().unwrap_or_default())
    }

    fn checkbox_style(&self) -> Result<checkbox::Style, ComponentProblem> {
        checkbox::Style::parse(
            &self.checkbox.clone().unwrap_or_default(),
            self.size,
            self.color.as_deref().unwrap_or(checkbox::DEFAULT_COLOR),
        )
    }

    pub fn stamp_border(&self) -> Option<&str> {
        (self.kind == ComponentKind::TextStamp)
            .then(|| self.border.as_deref().unwrap_or(text_stamp::DEFAULT_BORDER))
    }

    fn stamp_style(&self) -> Result<text_stamp::Style, ComponentProblem> {
        text_stamp::Style::parse(
            self.color.as_deref().unwrap_or(text_stamp::DEFAULT_COLOR),
            self.border.as_deref().unwrap_or(text_stamp::DEFAULT_BORDER),
        )
    }

    fn qr_correction(&self) -> Result<qr::ErrorCorrection, ComponentProblem> {
        qr::correction_level(self.ec_level.as_deref().unwrap_or("M")).ok_or_else(|| {
            ComponentProblem {
                key: "ecLevel",
                message: "QR 码纠错等级应为 L、M、Q 或 H".to_owned(),
            }
        })
    }

    /// 生成对象，锚点放在 `(left, top)`（PDF 用户空间），带上记参数的标记内容。还没插进页面。
    /// 锚点：条码是包围盒的左上角；文字是基线往上一个字号处，大致是大写字母的左上角。
    pub fn build(
        &self,
        page: &Page<'_>,
        left: f32,
        top: f32,
    ) -> Result<DetachedObject, BuildError> {
        let mut form_height = None;
        let object = match self.kind {
            ComponentKind::Text => build_text(page, &self.content, self.size, left, top)?,
            ComponentKind::Date => {
                let date = self.formatted_date().map_err(BuildError::Parameter)?;
                build_text(page, &date, self.size, left, top)?
            }
            ComponentKind::Checkbox => {
                let style = self.checkbox_style().map_err(BuildError::Parameter)?;
                let (form, height) =
                    checkbox::build(page, &self.content, self.size, style, left, top)?;
                form_height = Some(height.to_string());
                form
            }
            ComponentKind::Code128 => {
                let modules =
                    code128_modules(&self.content).map_err(|_| pdfium_sys::Error::PageObject)?;
                let bottom = top - self.size;
                let object =
                    PageObject::new_path(left, bottom).ok_or(pdfium_sys::Error::PageObject)?;
                let object = DetachedObject::adopt(object);
                let live = object.as_object();
                let mut x = left;
                let mut first = true;
                for (index, width) in modules.iter().enumerate() {
                    let w = f32::from(*width) * MODULE;
                    if index.is_multiple_of(2) {
                        // 条（黑），一个矩形子路径
                        if !first {
                            live.move_to(x, bottom)?;
                        }
                        first = false;
                        live.line_to(x + w, bottom)?;
                        live.line_to(x + w, top)?;
                        live.line_to(x, top)?;
                        live.close_path()?;
                    }
                    x += w;
                }
                live.set_path_fill(true, false)?;
                live.set_fill_color(Rgba {
                    r: 0,
                    g: 0,
                    b: 0,
                    a: 255,
                })?;
                object
            }
            ComponentKind::Qr => self.build_qr(page, left, top)?,
            ComponentKind::TextStamp => {
                let style = self.stamp_style().map_err(BuildError::Parameter)?;
                let (form, height) =
                    text_stamp::build(page, &self.content, self.size, style, left, top)?;
                form_height = Some(height.to_string());
                form
            }
        };
        let size = format!("{}", self.size);
        let mut params = vec![
            ("type", self.kind.name()),
            ("content", self.content.as_str()),
            ("size", size.as_str()),
        ];
        if let Some(level) = self.qr_level() {
            params.push(("ecLevel", level));
        }
        if let Some(format) = self.resolved_date_format() {
            params.push(("dateFormat", format));
        }
        if let Some(color) = self.resolved_color() {
            params.push(("color", color));
        }
        if let Some(border) = self.stamp_border() {
            params.push(("border", border));
        }
        if let Some(height) = form_height.as_deref() {
            params.push(("formHeight", height));
        }
        let checkbox = self.resolved_checkbox().map(|options| {
            [
                ("state", options.state),
                ("labelSide", options.label_side),
                ("lineWidth", options.line_width.to_string()),
                ("fontSize", options.font_size.to_string()),
            ]
        });
        if let Some(fields) = checkbox.as_ref() {
            params.extend(fields.iter().map(|(key, value)| (*key, value.as_str())));
        }
        object
            .as_object()
            .add_string_mark(page.document(), MARK, &params)?;
        Ok(object)
    }

    fn build_qr(&self, page: &Page<'_>, left: f32, top: f32) -> Result<DetachedObject, BuildError> {
        let level = self.qr_correction().map_err(BuildError::Parameter)?;
        let code = qr::encode(&self.content, level).map_err(|_| {
            BuildError::Parameter(ComponentProblem {
                key: "content",
                message: "当前纠错等级下，QR 码装不下这些内容".to_owned(),
            })
        })?;
        let side = code.size() + 2 * qr::QUIET_ZONE;
        // Form 局部坐标以模块为单位。白底让四周的静区不受页面底图影响。
        let form = page
            .document()
            .create_form(side as f32, side as f32, |symbol| {
                let white = new_qr_path()?;
                rect_subpath(&white.as_object(), 0.0, 0.0, side as f32, side as f32)?;
                attach_qr_path(symbol, white, 255)?;

                let ink = new_qr_path()?;
                let path = ink.as_object();
                for row in 0..code.size() {
                    let top = (side - qr::QUIET_ZONE - row) as f32;
                    let mut col = 0;
                    while col < code.size() {
                        if !code.get_module(col, row) {
                            col += 1;
                            continue;
                        }
                        let start = col;
                        while col < code.size() && code.get_module(col, row) {
                            col += 1;
                        }
                        rect_subpath(
                            &path,
                            (start + qr::QUIET_ZONE) as f32,
                            top - 1.0,
                            (col + qr::QUIET_ZONE) as f32,
                            top,
                        )?;
                    }
                }
                attach_qr_path(symbol, ink, 0)
            })?;
        form.as_object().set_matrix(Matrix {
            e: left,
            f: top - side as f32 * self.size,
            ..Matrix::scale(self.size, self.size)
        })?;
        Ok(form)
    }

    /// 从对象的标记内容读回参数；不是组件时为 `None`。
    pub fn read(object: &PageObject<'_>) -> Option<Self> {
        let kind = ComponentKind::parse(&object.mark_string(MARK, "type")?)?;
        let content = object.mark_string(MARK, "content")?;
        let size = object
            .mark_string(MARK, "size")
            .and_then(|s| s.parse().ok())
            .unwrap_or_else(|| kind.default_size());
        Some(Self {
            kind,
            content,
            size,
            ec_level: object.mark_string(MARK, "ecLevel"),
            color: object.mark_string(MARK, "color"),
            border: object.mark_string(MARK, "border"),
            date_format: object.mark_string(MARK, "dateFormat"),
            checkbox: (kind == ComponentKind::Checkbox).then(|| checkbox::read_options(object)),
        })
    }
}

pub(crate) fn build_text(
    page: &Page<'_>,
    content: &str,
    size: f32,
    left: f32,
    top: f32,
) -> Result<DetachedObject, BuildError> {
    // 基线放在锚点往下一个字号的位置，以便改字号时保留锚点。
    let matrix = Matrix::translation(left, top - size);
    if !content.is_ascii() {
        let made = new_text_object(page.document(), page, content, size, matrix, Family::Hei)
            .map_err(|error| match error {
                ComposeError::NoFont { .. } => BuildError::Font(error.to_string()),
                ComposeError::Failed(reason) => {
                    BuildError::Font(format!("这段文字的字体嵌不进去：{reason}"))
                }
            })?;
        return Ok(DetachedObject::adopt(made.object));
    }
    let font = LoadedFont::load_standard(page.document(), "Helvetica")?;
    let object = DetachedObject::adopt(PageObject::new_text(page, &font, size, matrix)?);
    let live = object.as_object();
    live.set_text(content)?;
    live.set_fill_color(Rgba {
        r: 0,
        g: 0,
        b: 0,
        a: 255,
    })?;
    Ok(object)
}

pub(crate) fn preserve_top_anchor(
    original: &PageObject<'_>,
    replacement: &PageObject<'_>,
    old_height: f32,
    new_height: f32,
) -> pdfium_sys::Result<()> {
    if let Some(matrix) = original.matrix() {
        // 锚点在局部坐标 (0, height)。沿用线性变换，只补偿高度带来的平移。
        let change = old_height - new_height;
        replacement.set_matrix(Matrix {
            e: matrix.e + matrix.c * change,
            f: matrix.f + matrix.d * change,
            ..matrix
        })?;
    }
    Ok(())
}

pub(crate) fn preserve_form_top_anchor(
    original: &PageObject<'_>,
    replacement: &PageObject<'_>,
) -> pdfium_sys::Result<()> {
    let height = |object: &PageObject<'_>| {
        object
            .mark_string(MARK, "formHeight")
            .and_then(|height| height.parse::<f32>().ok())
            .filter(|height| height.is_finite() && *height > 0.0)
    };
    if let (Some(old_height), Some(new_height)) = (height(original), height(replacement)) {
        preserve_top_anchor(original, replacement, old_height, new_height)?;
    }
    Ok(())
}

pub(crate) fn hex_color(color: &str, alpha: u8) -> Result<Rgba, ComponentProblem> {
    let rgb = color
        .strip_prefix('#')
        .filter(|hex| hex.len() == 6 && hex.bytes().all(|byte| byte.is_ascii_hexdigit()))
        .and_then(|hex| u32::from_str_radix(hex, 16).ok())
        .ok_or_else(|| ComponentProblem {
            key: "color",
            message: "请输入 #RRGGBB 格式的颜色".to_owned(),
        })?;
    Ok(Rgba {
        r: (rgb >> 16) as u8,
        g: (rgb >> 8) as u8,
        b: rgb as u8,
        a: alpha,
    })
}

fn new_qr_path() -> pdfium_sys::Result<DetachedObject> {
    PageObject::new_path(0.0, 0.0)
        .map(DetachedObject::adopt)
        .ok_or(pdfium_sys::Error::PageObject)
}

pub(crate) fn rect_subpath(
    path: &PageObject<'_>,
    left: f32,
    bottom: f32,
    right: f32,
    top: f32,
) -> pdfium_sys::Result<()> {
    path.move_to(left, bottom)?;
    path.line_to(right, bottom)?;
    path.line_to(right, top)?;
    path.line_to(left, top)?;
    path.close_path()
}

fn attach_qr_path(page: &Page<'_>, mut object: DetachedObject, gray: u8) -> pdfium_sys::Result<()> {
    let path = object.as_object();
    path.set_path_fill(true, false)?;
    path.set_fill_color(Rgba {
        r: gray,
        g: gray,
        b: gray,
        a: 255,
    })?;
    page.attach(&mut object, page.object_count())
}

/// Code 128 的 107 个符号（值 0–105 和终止符 106），每个是条、空交替的模块宽度（从条开始）。
const PATTERNS: [&str; 107] = [
    "212222", "222122", "222221", "121223", "121322", "131222", "122213", "122312", "132212",
    "221213", "221312", "231212", "112232", "122132", "122231", "113222", "123122", "123221",
    "223211", "221132", "221231", "213212", "223112", "312131", "311222", "321122", "321221",
    "312212", "322112", "322211", "212123", "212321", "232121", "111323", "131123", "131321",
    "112313", "132113", "132311", "211313", "231113", "231311", "112133", "112331", "132131",
    "113123", "113321", "133121", "313121", "211331", "231131", "213113", "213311", "213131",
    "311123", "311321", "331121", "312113", "312311", "332111", "314111", "221411", "431111",
    "111224", "111422", "121124", "121421", "141122", "141221", "112214", "112412", "122114",
    "122411", "142112", "142211", "241211", "221114", "413111", "241112", "134111", "111242",
    "121142", "121241", "114212", "124112", "124211", "411212", "421112", "421211", "212141",
    "214121", "412121", "111143", "111341", "131141", "114113", "114311", "411113", "411311",
    "113141", "114131", "311141", "411131", "211412", "211214", "211232", "2331112",
];
const START_B: u8 = 104;
const START_C: u8 = 105;
const STOP: u8 = 106;

/// 内容编成的符号值：起始符、数据、校验符、终止符。
pub fn code128_symbols(content: &str) -> Result<Vec<u8>, String> {
    let bytes = content.as_bytes();
    if bytes.is_empty() || !bytes.iter().all(|b| (32..=126).contains(b)) {
        return Err("Code 128 只能编码 ASCII 32–126".to_owned());
    }
    let mut symbols = Vec::with_capacity(bytes.len() + 3);
    if bytes.len().is_multiple_of(2) && bytes.iter().all(u8::is_ascii_digit) {
        symbols.push(START_C);
        for pair in bytes.chunks(2) {
            symbols.push((pair[0] - b'0') * 10 + (pair[1] - b'0'));
        }
    } else {
        symbols.push(START_B);
        symbols.extend(bytes.iter().map(|b| b - 32));
    }
    let checksum = symbols
        .iter()
        .enumerate()
        .map(|(i, &v)| u32::from(v) * u32::try_from(i.max(1)).unwrap_or(1))
        .sum::<u32>()
        % 103;
    symbols.push(u8::try_from(checksum).unwrap_or(0));
    symbols.push(STOP);
    Ok(symbols)
}

/// 内容编成的条、空模块宽度，从条开始交替。
pub fn code128_modules(content: &str) -> Result<Vec<u8>, String> {
    Ok(code128_symbols(content)?
        .into_iter()
        .flat_map(|s| PATTERNS[usize::from(s)].bytes().map(|d| d - b'0'))
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_symbol_is_eleven_modules_and_the_stop_is_thirteen() {
        for (value, pattern) in PATTERNS.iter().enumerate() {
            let sum: u32 = pattern.bytes().map(|d| u32::from(d - b'0')).sum();
            let (len, total) = if value == 106 { (7, 13) } else { (6, 11) };
            assert_eq!((pattern.len(), sum), (len, total), "符号 {value}");
        }
        let mut unique = PATTERNS.to_vec();
        unique.sort_unstable();
        unique.dedup();
        assert_eq!(unique.len(), 107, "符号不能重复");
    }

    #[test]
    fn checksum_and_code_set_choice() {
        // B 码集：A=33、B=34、C=35，校验 (104 + 33·1 + 34·2 + 35·3) mod 103 = 1
        assert_eq!(
            code128_symbols("ABC").unwrap(),
            vec![104, 33, 34, 35, 1, 106]
        );
        // 全是数字且位数为偶数：C 码集两位一个符号，(105 + 12·1 + 34·2) mod 103 = 82
        assert_eq!(code128_symbols("1234").unwrap(), vec![105, 12, 34, 82, 106]);
        // 奇数位数字走 B 码集
        assert_eq!(code128_symbols("123").unwrap()[0], START_B);
        assert!(code128_symbols("提单").is_err());
        assert_eq!(
            code128_modules("ABC")
                .unwrap()
                .iter()
                .map(|&m| u32::from(m))
                .sum::<u32>(),
            11 * 5 + 13
        );
    }

    #[test]
    fn validation_messages() {
        let spec = |kind, content: &str, size| ComponentSpec {
            kind,
            content: content.to_owned(),
            size,
            ec_level: None,
            color: None,
            border: None,
            date_format: None,
            checkbox: None,
        };
        assert!(spec(ComponentKind::Text, "Hello", 12.0).validate().is_ok());
        assert!(spec(ComponentKind::Text, "", 12.0).validate().is_err());
        assert!(
            spec(ComponentKind::Text, "提单号 BL-0042", 12.0)
                .validate()
                .is_ok()
        );
        let problem = spec(ComponentKind::Text, "两\n行", 12.0)
            .validate()
            .unwrap_err();
        assert_eq!(problem.key, "content");
        assert!(problem.message.contains("一行"));
        assert!(
            spec(ComponentKind::Text, &"字".repeat(101), 12.0)
                .validate()
                .is_err()
        );
        assert!(
            spec(ComponentKind::Code128, "提单", 36.0)
                .validate()
                .is_err()
        );
        assert!(
            spec(ComponentKind::Code128, "ABC-123", 36.0)
                .validate()
                .is_ok()
        );
        let problem = spec(ComponentKind::Code128, "ABC", 5.0)
            .validate()
            .unwrap_err();
        assert_eq!(problem.key, "size");
        assert!(problem.message.contains("条高"));
        assert!(
            spec(ComponentKind::Code128, &"9".repeat(49), 36.0)
                .validate()
                .is_err()
        );
    }
}
