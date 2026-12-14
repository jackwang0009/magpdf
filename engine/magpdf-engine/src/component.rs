//! 桌面组件原型（方案第 11 节）：文本、日期、勾选框、Code 128、QR 码、文字章、序号（[`crate::serial_component`]），
//! 货代的箱号、提单号、空运单号（[`crate::freight_component`]）、大写数量与金额（[`crate::amount_component`]），
//! 以及交给 Zint 编码的 GS1-128、Code 39、EAN-13、UPC-A、ITF-14、Data Matrix、PDF417
//! （[`crate::barcode_component`]）。
//!
//! 组件在文件里是普通的页面对象，参数存在它的标记内容里（`/MagComponent << /type … /content … /size … >> BDC`），
//! 存盘再打开还认得出来；改参数时按参数重新生成一个对象换掉旧的（方案 11.4）。
//! 《文件私有数据格式规范》4.3 定的格式是 `/MagPDF << /Comp /Ver /Params … >>`，参数按《组件参数定义》。
//! 原型的参数对不上那套结构，故意用另一个名字，原型存出来的文件不会被当成正式的组件。
//!
//! 原型的限制：
//! - 一个组件对应一个对象。日期是文字对象，Code 128 是路径，文本、QR 码、勾选框、文字章、序号、货代编号、
//!   大写数量与金额和 Zint 编码的条码是矢量 Form。
//! - 文本、Code 128、QR 码、GS1-128、Code 39、Data Matrix、PDF417 的内容和序号的格式可以写占位符 `{n}`、`{N}`（《组件参数定义》2.3）：标记内容里存的是
//!   写的样子，画出来的是换过的；编辑时按这一页的序号组件换（[`crate::serial_component::page_vars`]），批量生成时
//!   按每一张的序号换（[`crate::batch`]）。
//! - 后加的组件特有的参数在 `extra` 里（[`ComponentSpec::extra`]），标记内容里每一项存成 `extra.键`。
//! - 文本可以用换行符手动换行，每行一个文字对象，按 `extra.align` 对齐（[`crate::text_component`]）。
//!   全是英文字母、数字和常见符号的行用标准字体 Helvetica，不嵌入；有别的字（中文）的行挑一份覆盖这些行的
//!   系统字体（先找黑体），共用一份只含用到的字的子集（[`magpdf_text::compose`]），找不到就报参数不合法。
//!   选了字体（`extra.font`）的文本整段用这款字体，它没有的字换一款字体写，换了哪些字记在标记内容里
//!   （[`Substitution`]）。P2 以前的文本是一个文字对象，改参数时换成 Form，字形留在原来的位置。
//! - Code 128 是自己编的（全是数字且位数为偶数时用 C 码集，否则用 B 码集），QR 码用 qrcodegen，没有改用 Zint；
//!   和 ZXing 的识别对过（`tests/prototypes/components/`）。
//! - 改参数时保留放置的位置（[`Placement`]）。日期和画成 Form 的组件同时保留旋转和缩放。

use std::borrow::Cow;
use std::collections::BTreeMap;

use magpdf_components::barcode::Symbology;
pub use magpdf_components::params::OwnedValue;
use magpdf_components::template::{self, Vars};
use magpdf_components::{params, qr};
use magpdf_text::compose::{ComposeError, new_text_object};
use magpdf_text::fontmatch::Family;
use pdfium_sys::{DetachedObject, LoadedFont, Matrix, Page, PageObject, Rgba};

use crate::{
    amount_component, barcode_component, checkbox, date_component, freight_component,
    serial_component, text_component, text_stamp,
};
pub use checkbox::CheckboxOptions;

/// 标记内容的名字。
pub const MARK: &str = "MagComponent";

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
    Container,
    BlNo,
    Awb,
    AmountWords,
    Serial,
    Gs1128,
    Code39,
    Ean13,
    UpcA,
    Itf14,
    DataMatrix,
    Pdf417,
}

impl ComponentKind {
    /// 交给 Zint 编码的条码是哪一种；别的组件是 `None`。
    pub fn symbology(self) -> Option<Symbology> {
        match self {
            Self::Gs1128 => Some(Symbology::Gs1128),
            Self::Code39 => Some(Symbology::Code39),
            Self::Ean13 => Some(Symbology::Ean13),
            Self::UpcA => Some(Symbology::UpcA),
            Self::Itf14 => Some(Symbology::Itf14),
            Self::DataMatrix => Some(Symbology::DataMatrix),
            Self::Pdf417 => Some(Symbology::Pdf417),
            _ => None,
        }
    }

    /// 协议和标记内容里的名字。
    pub fn name(self) -> &'static str {
        match self {
            Self::Text => "text",
            Self::Date => "date",
            Self::Checkbox => "checkbox",
            Self::Code128 => "code128",
            Self::Qr => "qr",
            Self::TextStamp => "textstamp",
            Self::Container => "container",
            Self::BlNo => "blno",
            Self::Awb => "awb",
            Self::AmountWords => "amountwords",
            Self::Serial => "serial",
            Self::Gs1128 => "gs1128",
            Self::Code39 => "code39",
            Self::Ean13 => "ean13",
            Self::UpcA => "upca",
            Self::Itf14 => "itf14",
            Self::DataMatrix => "datamatrix",
            Self::Pdf417 => "pdf417",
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
            Self::Container => "箱号",
            Self::BlNo => "提单号",
            Self::Awb => "运单号",
            Self::AmountWords => "大写数量与金额",
            Self::Serial => "序号",
            Self::Gs1128 => " GS1-128 ",
            Self::Code39 => " Code 39 ",
            Self::Ean13 => " EAN-13 ",
            Self::UpcA => " UPC-A ",
            Self::Itf14 => " ITF-14 ",
            Self::DataMatrix => " Data Matrix ",
            Self::Pdf417 => " PDF417 ",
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
            "container" => Some(Self::Container),
            "blno" => Some(Self::BlNo),
            "awb" => Some(Self::Awb),
            "amountwords" => Some(Self::AmountWords),
            "serial" => Some(Self::Serial),
            "gs1128" => Some(Self::Gs1128),
            "code39" => Some(Self::Code39),
            "ean13" => Some(Self::Ean13),
            "upca" => Some(Self::UpcA),
            "itf14" => Some(Self::Itf14),
            "datamatrix" => Some(Self::DataMatrix),
            "pdf417" => Some(Self::Pdf417),
            _ => None,
        }
    }

    /// 参数定义（《组件参数定义》，界面按它生成参数区）。
    pub fn def(self) -> &'static params::ComponentDef {
        match self {
            Self::Text => &params::TEXT,
            Self::Date => &params::DATE,
            Self::Checkbox => &params::CHECKBOX,
            Self::Code128 => &params::CODE128,
            Self::Qr => &params::QR,
            Self::TextStamp => &params::TEXT_STAMP,
            Self::Container => &params::CONTAINER,
            Self::BlNo => &params::BL_NO,
            Self::Awb => &params::AWB_NO,
            Self::AmountWords => &params::AMOUNT_WORDS,
            Self::Serial => &params::SERIAL,
            Self::Gs1128 => &params::GS1_128,
            Self::Code39 => &params::CODE39,
            Self::Ean13 => &params::EAN13,
            Self::UpcA => &params::UPC_A,
            Self::Itf14 => &params::ITF14,
            Self::DataMatrix => &params::DATA_MATRIX,
            Self::Pdf417 => &params::PDF417,
        }
    }

    /// 画成一个矢量 Form、标记内容里记着 Form 高度的组件：改参数时保留左上角、旋转和缩放。
    pub(crate) fn is_form(self) -> bool {
        matches!(
            self,
            Self::Text
                | Self::Checkbox
                | Self::TextStamp
                | Self::Container
                | Self::BlNo
                | Self::Awb
                | Self::AmountWords
                | Self::Serial
        ) || self.symbology().is_some()
    }

    /// 组件主尺寸的默认值（pt）。参数定义的测试保证每种组件的尺寸都有默认值。
    pub fn default_size(self) -> f32 {
        self.def().number_default("size").unwrap_or_default() as f32
    }

    /// 没给内容时用的。
    pub fn default_content(self) -> String {
        match self.def().text_default("content") {
            Some(sample) => sample.to_owned(),
            None => date_component::today(),
        }
    }
}

/// 文本组件里选的字体缺字、换了别的字体的那些字（方案 5.2“不静默替换”）。生成时算好，写进组件的标记内容
/// （`substFont`、`substChars`），所以存盘再打开还在，列对象时直接读，不用重新排一遍。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Substitution {
    /// 换上去的字体的族名（`font.system` 里的 `family` 那样）；用了不止一款时是第一款。
    pub font: String,
    /// 被换的字，不重复，按出现的先后，最多 [`Substitution::MAX_CHARS`] 个。
    pub chars: String,
}

impl Substitution {
    pub const MAX_CHARS: usize = 20;

    /// 从文本组件排字的结果里取：没有字换字体时是 `None`。
    pub(crate) fn of(plan: &magpdf_text::compose::RunPlan) -> Option<Self> {
        let font = plan.fonts.get(plan.first_substitute?)?.family.clone();
        let chars: String = plan.substituted.iter().take(Self::MAX_CHARS).collect();
        (!chars.is_empty()).then_some(Self { font, chars })
    }

    /// 读回组件的标记内容里记的；没有记（没换过字体、旧文件）时是 `None`。
    pub fn read(object: &PageObject<'_>) -> Option<Self> {
        let font = object.mark_string(MARK, "substFont")?;
        let chars = object.mark_string(MARK, "substChars")?;
        (!font.is_empty() && !chars.is_empty()).then_some(Self { font, chars })
    }
}

/// 一个组件的参数。
#[derive(Debug, Clone, PartialEq)]
pub struct ComponentSpec {
    pub kind: ComponentKind,
    pub content: String,
    /// 字号、框边长、条高或二维码的模块尺寸，单位 pt。
    pub size: f32,
    pub ec_level: Option<String>,
    pub color: Option<String>,
    pub border: Option<String>,
    pub date_format: Option<String>,
    pub checkbox: Option<CheckboxOptions>,
    /// 这种组件特有的参数（参数定义里 `extra.` 开头的），键不带 `extra.`。只放给了的，没给的按默认值。
    pub extra: BTreeMap<String, OwnedValue>,
}

/// 条码一个模块的宽度（pt），约 0.35 mm。
const MODULE: f32 = 1.0;

const QR_TOO_LONG: &str = "当前纠错等级下，QR 码装不下这些内容";

/// 参数哪里不对：`key` 是参数名（`content`、`size`），`message` 可以直接显示给用户。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ComponentProblem {
    pub key: &'static str,
    pub message: String,
}

impl ComponentSpec {
    /// 参数能不能生成：先按参数定义（[`params::check`]，界面用同一套）检查，再查定义里写不下的。
    pub fn validate(&self) -> Result<(), ComponentProblem> {
        let def = self.kind.def();
        let extra: Vec<String> = self
            .extra
            .keys()
            .map(|key| format!("extra.{key}"))
            .collect();
        let given: Vec<&str> = [
            ("ecLevel", self.ec_level.is_some()),
            ("color", self.color.is_some()),
            ("border", self.border.is_some()),
            ("dateFormat", self.date_format.is_some()),
            ("checkbox", self.checkbox.is_some()),
        ]
        .into_iter()
        .filter_map(|(key, given)| given.then_some(key))
        .chain(extra.iter().map(String::as_str))
        .collect();
        params::check(def, &given, |key| self.param_value(key)).map_err(|problem| {
            ComponentProblem {
                key: problem.key,
                message: problem.message,
            }
        })?;
        match self.kind {
            ComponentKind::Date => {
                self.formatted_date()?;
            }
            ComponentKind::Qr => {
                self.qr_correction()?;
            }
            ComponentKind::TextStamp => {
                self.stamp_style()?;
            }
            ComponentKind::Checkbox => {
                self.checkbox_style()?;
            }
            ComponentKind::Text
            | ComponentKind::Code128
            | ComponentKind::Container
            | ComponentKind::BlNo
            | ComponentKind::Awb
            | ComponentKind::AmountWords
            | ComponentKind::Serial
            | ComponentKind::Gs1128
            | ComponentKind::Code39
            | ComponentKind::Ean13
            | ComponentKind::UpcA
            | ComponentKind::Itf14
            | ComponentKind::DataMatrix
            | ComponentKind::Pdf417 => {}
        }
        Ok(())
    }

    /// 内容里有没有 `{n}`、`{N}`：有的话，批量生成时每一张不一样，序号组件变了时跟着变。序号组件本身不算。
    pub fn uses_placeholders(&self) -> bool {
        self.kind != ComponentKind::Serial
            && self.content_is_template()
            && template::has_placeholders(&self.content)
    }

    fn content_is_template(&self) -> bool {
        self.kind
            .def()
            .param("content")
            .is_some_and(|param| param.template)
    }

    /// 画出来的内容：可以写占位符的，占位符换成 `vars`（`None` 时按页面上的序号组件），`{{`、`}}` 换成单个花括号；
    /// 别的原样。参数已经通过检查。
    fn drawn_content(
        &self,
        page: &Page<'_>,
        vars: Option<&Vars>,
    ) -> Result<Cow<'_, str>, BuildError> {
        if !self.content_is_template() || self.kind == ComponentKind::Serial {
            return Ok(Cow::Borrowed(&self.content));
        }
        let page_vars;
        let vars = match vars {
            Some(vars) => vars,
            None if template::has_placeholders(&self.content) => {
                page_vars = serial_component::page_vars(page);
                &page_vars
            }
            None => {
                page_vars = Vars::default();
                &page_vars
            }
        };
        template::fill(&self.content, vars)
            .map(Cow::Owned)
            .map_err(|_| {
                BuildError::Parameter(ComponentProblem {
                    key: "content",
                    message: "内容里的占位符写错了".to_owned(),
                })
            })
    }

    /// 能不能画出来：参数通过检查（[`Self::validate`]），QR 码在这个纠错等级下装得下，文本选的字体找得到、有要的
    /// 粗体斜体、许可允许嵌入。用不着页面，批量生成前逐张检查用；内容里的占位符要先换好。字里有没有缺的字
    /// 要生成时才知道。
    pub fn check_drawable(&self) -> Result<(), ComponentProblem> {
        self.validate()?;
        if self.kind == ComponentKind::Text {
            text_component::check_font(self)?;
        }
        if self.kind == ComponentKind::Qr {
            let level = self.qr_correction()?;
            let content = template::fill(&self.content, &Vars::default()).unwrap_or_default();
            qr::encode(&content, level).map_err(|_| ComponentProblem {
                key: "content",
                message: QR_TOO_LONG.to_owned(),
            })?;
        }
        if let Some(symbology) = self.kind.symbology() {
            let content = template::fill(&self.content, &Vars::default()).unwrap_or_default();
            barcode_component::draw(self, symbology, &content)?;
        }
        Ok(())
    }

    /// 参数现在的值；没给的（`None`）按定义里的默认值。
    pub(crate) fn param_value(&self, key: &str) -> Option<params::Value<'_>> {
        use params::Value;
        let checkbox = || self.checkbox.as_ref();
        Some(match key {
            "content" => Value::Str(&self.content),
            "size" => Value::Number(f64::from(self.size)),
            "ecLevel" => Value::Str(self.ec_level.as_deref()?),
            "color" => Value::Str(self.color.as_deref()?),
            "border" => Value::Str(self.border.as_deref()?),
            "dateFormat" => Value::Str(self.date_format.as_deref()?),
            "checkbox.state" => Value::Str(&checkbox()?.state),
            "checkbox.labelSide" => Value::Str(&checkbox()?.label_side),
            "checkbox.lineWidth" => Value::Number(f64::from(checkbox()?.line_width)),
            "checkbox.fontSize" => Value::Number(f64::from(checkbox()?.font_size)),
            _ => self.extra.get(key.strip_prefix("extra.")?)?.as_value(),
        })
    }

    /// 特有参数现在的值（键不带 `extra.`）：给了的，没给时按参数定义里的默认值；这种组件没有这个参数时是 `None`。
    pub fn resolved_extra(&self, key: &str) -> Option<OwnedValue> {
        let param = self.kind.def().param(&format!("extra.{key}"))?;
        self.extra
            .get(key)
            .cloned()
            .or_else(|| OwnedValue::default_of(param))
    }

    /// 这种组件的全部特有参数和现在的值；没有特有参数的组件是空的。
    pub fn resolved_extras(&self) -> BTreeMap<String, OwnedValue> {
        self.kind
            .def()
            .params
            .iter()
            .filter_map(|param| param.key.strip_prefix("extra."))
            .filter_map(|key| Some((key.to_owned(), self.resolved_extra(key)?)))
            .collect()
    }

    pub(crate) fn extra_text(&self, key: &str) -> Option<String> {
        match self.resolved_extra(key)? {
            OwnedValue::Str(text) => Some(text),
            _ => None,
        }
    }

    pub(crate) fn extra_bool(&self, key: &str) -> bool {
        matches!(self.resolved_extra(key), Some(OwnedValue::Bool(true)))
    }

    pub(crate) fn extra_number(&self, key: &str) -> Option<f32> {
        match self.resolved_extra(key)? {
            OwnedValue::Number(number) => Some(number as f32),
            _ => None,
        }
    }

    pub fn qr_level(&self) -> Option<&str> {
        (self.kind == ComponentKind::Qr).then(|| self.ec_level.as_deref().unwrap_or("M"))
    }

    /// 文字参数现在的值：没给时按参数定义里的默认值；这种组件没有这个参数时是 `None`。
    fn text_or_default<'a>(&'a self, given: Option<&'a str>, key: &str) -> Option<&'a str> {
        let default = self.kind.def().text_default(key)?;
        Some(given.unwrap_or(default))
    }

    pub fn resolved_date_format(&self) -> Option<&str> {
        self.text_or_default(self.date_format.as_deref(), "dateFormat")
    }

    fn formatted_date(&self) -> Result<String, ComponentProblem> {
        date_component::render(
            &self.content,
            self.resolved_date_format()
                .unwrap_or(date_component::DEFAULT_FORMAT),
        )
    }

    pub fn resolved_color(&self) -> Option<&str> {
        self.text_or_default(self.color.as_deref(), "color")
    }

    pub fn resolved_checkbox(&self) -> Option<CheckboxOptions> {
        (self.kind == ComponentKind::Checkbox).then(|| self.checkbox.clone().unwrap_or_default())
    }

    fn checkbox_style(&self) -> Result<checkbox::Style, ComponentProblem> {
        checkbox::Style::parse(
            &self.checkbox.clone().unwrap_or_default(),
            self.size,
            self.resolved_color().unwrap_or_default(),
        )
    }

    pub fn stamp_border(&self) -> Option<&str> {
        self.text_or_default(self.border.as_deref(), "border")
    }

    fn stamp_style(&self) -> Result<text_stamp::Style, ComponentProblem> {
        text_stamp::Style::parse(
            self.resolved_color().unwrap_or_default(),
            self.stamp_border().unwrap_or_default(),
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
    /// 内容里的 `{n}`、`{N}` 按页面上的序号组件换。
    pub fn build(
        &self,
        page: &Page<'_>,
        left: f32,
        top: f32,
    ) -> Result<DetachedObject, BuildError> {
        self.build_with(page, left, top, None)
    }

    /// 同 [`Self::build`]，内容里的 `{n}`、`{N}` 换成 `vars`；`None` 时按页面上的序号组件。
    pub fn build_with(
        &self,
        page: &Page<'_>,
        left: f32,
        top: f32,
        vars: Option<&Vars>,
    ) -> Result<DetachedObject, BuildError> {
        let content = self.drawn_content(page, vars)?;
        let mut form_height = None;
        let mut substituted = None;
        let object = match self.kind {
            ComponentKind::Text => {
                let built = text_component::build(page, self, &content, left, top)?;
                form_height = Some(built.height.to_string());
                substituted = built.substituted;
                built.form
            }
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
                    code128_modules(&content).map_err(|_| pdfium_sys::Error::PageObject)?;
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
            ComponentKind::Qr => self.build_qr(page, &content, left, top)?,
            ComponentKind::TextStamp => {
                let style = self.stamp_style().map_err(BuildError::Parameter)?;
                let (form, height) =
                    text_stamp::build(page, &self.content, self.size, style, left, top)?;
                form_height = Some(height.to_string());
                form
            }
            ComponentKind::Container | ComponentKind::BlNo | ComponentKind::Awb => {
                let (form, height) = freight_component::build(page, self, left, top)?;
                form_height = Some(height.to_string());
                form
            }
            ComponentKind::AmountWords => {
                let (form, height) = amount_component::build(page, self, left, top)?;
                form_height = Some(height.to_string());
                form
            }
            ComponentKind::Serial => {
                let (form, height) = serial_component::build(page, self, left, top)?;
                form_height = Some(height.to_string());
                form
            }
            ComponentKind::Gs1128
            | ComponentKind::Code39
            | ComponentKind::Ean13
            | ComponentKind::UpcA
            | ComponentKind::Itf14
            | ComponentKind::DataMatrix
            | ComponentKind::Pdf417 => {
                let symbology = self.kind.symbology().ok_or(pdfium_sys::Error::PageObject)?;
                let (form, height) =
                    barcode_component::build(page, self, symbology, &content, left, top)?;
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
        // 文本的颜色只在用户给过的时候记：没给的文本组件（旧文件里的、没动过颜色的）读回来还是“没给”，
        // 显示时按默认的黑色
        let marked_color = if self.kind == ComponentKind::Text {
            self.color.as_deref()
        } else {
            self.resolved_color()
        };
        if let Some(color) = marked_color {
            params.push(("color", color));
        }
        if let Some(border) = self.stamp_border() {
            params.push(("border", border));
        }
        if let Some(height) = form_height.as_deref() {
            params.push(("formHeight", height));
        }
        if let Some(substituted) = substituted.as_ref() {
            params.push(("substFont", substituted.font.as_str()));
            params.push(("substChars", substituted.chars.as_str()));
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
        let extras: Vec<(String, String)> = self
            .resolved_extras()
            .into_iter()
            .map(|(key, value)| (format!("extra.{key}"), value.to_mark()))
            .collect();
        params.extend(
            extras
                .iter()
                .map(|(key, value)| (key.as_str(), value.as_str())),
        );
        object
            .as_object()
            .add_string_mark(page.document(), MARK, &params)?;
        Ok(object)
    }

    fn build_qr(
        &self,
        page: &Page<'_>,
        content: &str,
        left: f32,
        top: f32,
    ) -> Result<DetachedObject, BuildError> {
        let level = self.qr_correction().map_err(BuildError::Parameter)?;
        let code = qr::encode(content, level).map_err(|_| {
            BuildError::Parameter(ComponentProblem {
                key: "content",
                message: QR_TOO_LONG.to_owned(),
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
            extra: kind
                .def()
                .params
                .iter()
                .filter_map(|param| {
                    let key = param.key.strip_prefix("extra.")?;
                    let text = object.mark_string(MARK, param.key)?;
                    Some((key.to_owned(), OwnedValue::from_mark(param, &text)?))
                })
                .collect(),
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

/// 组件放在哪里：改参数、批量生成时按它重新生成，锚点不动（方案 11.4）。
#[derive(Debug, Clone, Copy)]
pub(crate) struct Placement {
    kind: ComponentKind,
    /// 锚点（[`ComponentSpec::build`]），PDF 用户空间。
    left: f32,
    top: f32,
    /// 原来的对象的变换矩阵：日期和画成 Form 的组件沿用它的线性部分，旋转和缩放跟着保留。
    matrix: Option<Matrix>,
    /// 原来的字号（日期按它保留左上角）。
    size: f32,
    /// 原来的 Form 的高（标记内容里的 `formHeight`）。
    form_height: Option<f32>,
}

impl Placement {
    /// 页面上这个组件对象现在的放置；`current` 是它现在的参数。
    pub(crate) fn of(
        page: &Page<'_>,
        object: &PageObject<'_>,
        current: &ComponentSpec,
    ) -> Result<Self, BuildError> {
        let bounds = object.bounds().ok_or(pdfium_sys::Error::PageObject)?;
        let kind = current.kind;
        let form_height = form_height(object);
        // P2 以前的文本是文字对象，没有记 Form 的高：按下面的办法找锚点，换成的 Form 字形不挪地方
        let legacy_text = kind == ComponentKind::Text && form_height.is_none();
        // 包围盒的左上角不一定是放置时的锚点（文字的顶边在字形上）。按现在的参数在原点生成一份，
        // 量出包围盒相对锚点偏了多少，减回去就是锚点；不然每改一次文字都会往下漂。
        let (left, top) = if !legacy_text
            && (kind.is_form() || matches!(kind, ComponentKind::Qr | ComponentKind::Date))
        {
            (bounds.left, bounds.top)
        } else {
            let probe = current.build(page, 0.0, 0.0)?;
            let offset = probe
                .as_object()
                .bounds()
                .ok_or(pdfium_sys::Error::PageObject)?;
            (bounds.left - offset.left, bounds.top - offset.top)
        };
        Ok(Self {
            kind,
            left,
            top,
            matrix: object.matrix(),
            size: current.size,
            form_height,
        })
    }

    /// 按 `spec` 在这里重新生成；`vars` 同 [`ComponentSpec::build_with`]。
    pub(crate) fn rebuild(
        &self,
        page: &Page<'_>,
        spec: &ComponentSpec,
        vars: Option<&Vars>,
    ) -> Result<DetachedObject, BuildError> {
        let replacement = spec.build_with(page, self.left, self.top, vars)?;
        if spec.kind == self.kind
            && let Some(matrix) = self.matrix
        {
            let heights = match self.kind {
                ComponentKind::Date => Some((self.size, spec.size)),
                kind if kind.is_form() => {
                    self.form_height.zip(form_height(&replacement.as_object()))
                }
                _ => None,
            };
            if let Some((old_height, new_height)) = heights {
                // 锚点在局部坐标 (0, height)。沿用线性变换，只补偿高度带来的平移。
                let change = old_height - new_height;
                replacement.as_object().set_matrix(Matrix {
                    e: matrix.e + matrix.c * change,
                    f: matrix.f + matrix.d * change,
                    ..matrix
                })?;
            }
        }
        Ok(replacement)
    }
}

fn form_height(object: &PageObject<'_>) -> Option<f32> {
    object
        .mark_string(MARK, "formHeight")
        .and_then(|height| height.parse::<f32>().ok())
        .filter(|height| height.is_finite() && *height > 0.0)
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
            extra: BTreeMap::new(),
        };
        assert!(spec(ComponentKind::Text, "Hello", 12.0).validate().is_ok());
        assert!(spec(ComponentKind::Text, "", 12.0).validate().is_err());
        assert!(
            spec(ComponentKind::Text, "提单号 BL-0042", 12.0)
                .validate()
                .is_ok()
        );
        // P2 起文本可以手动换行，最多 500 个字（换行符也算）
        assert!(spec(ComponentKind::Text, "两\n行", 12.0).validate().is_ok());
        assert!(
            spec(ComponentKind::Text, &"字".repeat(500), 12.0)
                .validate()
                .is_ok()
        );
        let problem = spec(ComponentKind::Text, &"字".repeat(501), 12.0)
            .validate()
            .unwrap_err();
        assert_eq!(problem.key, "content");
        assert!(problem.message.contains("500"));
        let problem = spec(ComponentKind::Date, "2026-05-06\n", 12.0)
            .validate()
            .unwrap_err();
        assert_eq!(problem.key, "content");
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
