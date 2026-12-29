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
//! - 文本、序号的格式和条码一类（Code 128、QR 码、GS1-128、Code 39、EAN-13、UPC-A、ITF-14、Data Matrix、PDF417）
//!   的内容可以写占位符（《组件参数定义》2.3）：`{n}`、`{N}`，和表格的列名 `{列名}`。标记内容里存的是写的样子，画
//!   出来的是换过的。`{n}`、`{N}` 编辑时按这一页的序号组件换（[`crate::serial_component::page_vars`]），批量生成
//!   时按每一张的序号换（[`crate::batch`]）；`{列名}` 按表格批量生成时换成那一行的字，编辑时文本、序号照样写
//!   出来（`{PO号}`），条码画这种组件默认内容的示例。
//! - 后加的组件特有的参数在 `extra` 里（[`ComponentSpec::extra`]），标记内容里每一项存成 `extra.键`。
//! - 文本加了框（`extra.boxWidth`）时按框换行、缩小字号，标记内容里另记框在 Form 里的位置、实际用的字号这些
//!   （[`BoxMarks`]）；没有框时框的几项参数不记，生成的东西和有框以前一样。
//! - 套打的字段名、填写顺序记在标记内容里（[`FieldMarks`]），重新生成组件时带过去。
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
use pdfium_sys::{
    DetachedObject, Document, LoadedFont, MarkValue, Matrix, Page, PageObject, Rect, Rgba,
};

use crate::{
    amount_component, barcode_component, checkbox, date_component, freight_component,
    serial_component, text_component, text_stamp,
};
pub use checkbox::CheckboxOptions;

/// 标记内容的名字。
pub const MARK: &str = "MagComponent";

/// 字段名、填写顺序在标记内容里的键（套打，方案 10.6）。
pub(crate) const FIELD_NAME_MARK: &str = "fieldName";
pub(crate) const TAB_MARK: &str = "tab";

/// 组件参数结构的版本在标记内容里的键，值是十进制整数的字符串（《文件私有数据格式规范》4.3）。没有就是 1。版本是 1
/// 时不写：生成的内容和没有这一项时一个字节不差，校验值也照旧。
pub(crate) const VERSION_MARK: &str = "ver";

/// 只在有框时起作用的文本参数（键不带 `extra.`）：没有框时不记进标记内容，改参数时也不算数。
const BOX_PARAMS: [&str; 4] = ["boxWidth", "boxHeight", "overflow", "minSize"];

/// 是 0 就等于没有的文本参数（字距、首行缩进）：是 0 时同样不记进标记内容。不用它们的组件生成的内容和加这两项之前
/// 一个字节不差。
const NOTHING_AT_ZERO: [&str; 2] = ["tracking", "indent"];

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

    /// 条码（含二维码）。翻了、斜了扫不出来，不许翻转、斜切（`edit.transform`、`edit.transformEach`）。
    pub fn is_barcode(self) -> bool {
        matches!(self, Self::Code128 | Self::Qr) || self.symbology().is_some()
    }

    /// 对象是组件时的种类：只读标记内容里的 `type`，比 [`ComponentSpec::read`] 便宜。
    pub(crate) fn of(object: &PageObject<'_>) -> Option<Self> {
        Self::parse(&object.mark_string(MARK, "type")?)
    }

    /// 这一版软件认得的这种组件参数的版本；比它高的是太新（[`too_new`]）。现在都是 1。
    pub(crate) fn supported_version(self) -> u32 {
        1
    }

    /// 是不是字段（套打时页面上可以填写的组件，方案 10.6）：序号和文字章以外的都是。
    pub fn is_field(self) -> bool {
        !matches!(self, Self::Serial | Self::TextStamp)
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

/// 有框的文本排好之后记在标记内容里的几样：框的左上角在 Form 坐标里的位置、框的宽高（不限高时高是文字排出来的
/// 高）、实际用的字号、是不是超出。对象摘要的包围盒、改参数时保留左上角靠它。
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct BoxMarks {
    pub left: f32,
    pub top: f32,
    pub width: f32,
    pub height: f32,
    pub size: f32,
    pub overflow: bool,
}

impl BoxMarks {
    /// 读回有框的文本记的这几样；没有框的对象是 `None`。
    pub(crate) fn read(object: &PageObject<'_>) -> Option<Self> {
        let number = |key: &str| {
            object
                .mark_string(MARK, key)?
                .parse::<f32>()
                .ok()
                .filter(|value| value.is_finite())
        };
        Some(Self {
            left: number("boxLeft")?,
            top: number("boxTop")?,
            width: number("extra.boxWidth").filter(|width| *width > 0.0)?,
            height: number("layoutHeight")?,
            size: number("usedSize")?,
            overflow: object.mark_string(MARK, "overflowed").is_some(),
        })
    }

    /// 写进标记内容的几项（框宽在参数里，不另记）。
    fn params(self) -> Vec<(&'static str, String)> {
        let mut params = vec![
            ("boxLeft", self.left.to_string()),
            ("boxTop", self.top.to_string()),
            ("layoutHeight", self.height.to_string()),
            ("usedSize", self.size.to_string()),
        ];
        if self.overflow {
            params.push(("overflowed", "1".to_owned()));
        }
        params
    }
}

/// 字段的名字和填写顺序（套打，方案 10.6）。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct FieldMarks {
    pub name: Option<String>,
    /// 在这一页上的填写顺序，从 1 数。
    pub tab: Option<u32>,
}

impl FieldMarks {
    pub(crate) fn read(object: &PageObject<'_>) -> Self {
        Self {
            name: object
                .mark_string(MARK, FIELD_NAME_MARK)
                .filter(|name| !name.is_empty()),
            tab: object
                .mark_string(MARK, TAB_MARK)
                .and_then(|tab| tab.parse().ok())
                .filter(|&tab| tab > 0),
        }
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.name.is_none() && self.tab.is_none()
    }

    /// 写进对象的组件标记内容（重新生成的组件带上原来的名字和顺序）。
    fn write(&self, object: &PageObject<'_>, doc: &Document<'_>) -> pdfium_sys::Result<()> {
        if let Some(name) = &self.name {
            object.set_mark_string(doc, MARK, FIELD_NAME_MARK, name)?;
        }
        if let Some(tab) = self.tab {
            object.set_mark_string(doc, MARK, TAB_MARK, &tab.to_string())?;
        }
        Ok(())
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
pub(crate) const MODULE: f32 = 1.0;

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

    /// 内容里有没有列名占位符（`{PO号}`）：有的话只能按表格批量生成，每一行不一样。序号组件也算。
    pub fn uses_columns(&self) -> bool {
        self.content_is_template() && template::has_columns(&self.content)
    }

    /// 条码一类写了列名、又没有表格时画的示例：这种组件默认的内容。GS1 模式的 Data Matrix 要 GS1 数据，用
    /// GS1-128 默认的。
    fn sample_content(&self) -> &'static str {
        let def = if self.kind == ComponentKind::DataMatrix && self.extra_bool("gs1") {
            &params::GS1_128
        } else {
            self.kind.def()
        };
        def.text_default("content").unwrap_or_default()
    }

    /// 页面上画示例：条码一类写了列名，而没有表格（换不出内容）。
    fn draws_sample(&self, vars: Option<&Vars>) -> bool {
        self.kind.is_barcode()
            && vars.is_none_or(|vars| vars.columns.is_none())
            && self.uses_columns()
    }

    fn content_is_template(&self) -> bool {
        self.kind
            .def()
            .param("content")
            .is_some_and(|param| param.template)
    }

    /// 画出来的内容：可以写占位符的，占位符换成 `vars`（`None` 时按页面上的序号组件），`{{`、`}}` 换成单个花括号；
    /// 别的原样。条码一类写了列名、`vars` 里又没有表格时是示例（[`Self::sample_content`]）。参数已经通过检查。
    pub(crate) fn drawn_content(
        &self,
        page: &Page<'_>,
        vars: Option<&Vars>,
    ) -> Result<Cow<'_, str>, BuildError> {
        if !self.content_is_template() || self.kind == ComponentKind::Serial {
            return Ok(Cow::Borrowed(&self.content));
        }
        if self.draws_sample(vars) {
            return Ok(Cow::Borrowed(self.sample_content()));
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
    /// 粗体斜体、许可允许嵌入。用不着页面，批量生成前逐张检查用；内容里的占位符要先换好（没换的列名占位符，条码
    /// 一类按示例查）。字里有没有缺的字要生成时才知道。
    pub fn check_drawable(&self) -> Result<(), ComponentProblem> {
        self.validate()?;
        if self.kind == ComponentKind::Text {
            text_component::check_font(self)?;
        }
        if self.kind == ComponentKind::Qr {
            let level = self.qr_correction()?;
            qr::encode(&self.checked_content(), level).map_err(|_| ComponentProblem {
                key: "content",
                message: QR_TOO_LONG.to_owned(),
            })?;
        }
        if let Some(symbology) = self.kind.symbology() {
            barcode_component::draw(self, symbology, &self.checked_content())?;
        }
        Ok(())
    }

    /// [`Self::check_drawable`] 编条码用的内容：写了列名的用示例，别的按 n = 1、N = 1 换。
    fn checked_content(&self) -> Cow<'_, str> {
        if self.draws_sample(None) {
            return Cow::Borrowed(self.sample_content());
        }
        Cow::Owned(template::fill(&self.content, &Vars::default()).unwrap_or_default())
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

    /// 有框的文本的框宽（pt）；没有框（框宽是 0）、不是文本时是 `None`。
    pub fn box_width(&self) -> Option<f32> {
        if self.kind != ComponentKind::Text {
            return None;
        }
        self.extra_number("boxWidth").filter(|width| *width > 0.0)
    }

    /// 写进标记内容的特有参数（起作用的那些）现在的值：没有框时框的几项不算，字距、首行缩进是 0 时也不算，不写。
    pub(crate) fn marked_extras(&self) -> BTreeMap<String, OwnedValue> {
        let mut extras = self.resolved_extras();
        // Code 128 不带可读文字（默认）时不记，和加这个参数以前生成的一个字节不差
        if self.kind == ComponentKind::Code128
            && extras.get("showText") == Some(&OwnedValue::Bool(false))
        {
            extras.remove("showText");
        }
        if self.kind == ComponentKind::Text {
            if self.box_width().is_none() {
                extras.retain(|key, _| !BOX_PARAMS.contains(&key.as_str()));
            }
            extras.retain(|key, value| {
                !(NOTHING_AT_ZERO.contains(&key.as_str())
                    && matches!(value, OwnedValue::Number(number) if *number == 0.0))
            });
        }
        extras
    }

    /// 和 `other` 实际起作用的参数是不是一样（没给的按默认值算）：一样的话改参数什么也不做。
    pub(crate) fn same_effect(&self, other: &Self) -> bool {
        self.kind == other.kind
            && self.content == other.content
            && self.size == other.size
            && self.qr_level() == other.qr_level()
            && self.resolved_color() == other.resolved_color()
            && self.stamp_border() == other.stamp_border()
            && self.resolved_date_format() == other.resolved_date_format()
            && self.resolved_checkbox() == other.resolved_checkbox()
            && self.marked_extras() == other.marked_extras()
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
        let mut boxed = None;
        let object = match self.kind {
            ComponentKind::Text => {
                let built = text_component::build(page, self, &content, left, top)?;
                form_height = Some(built.height.to_string());
                substituted = built.substituted;
                boxed = built.boxed;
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
                // 带可读文字时是一个 Form（条和字），不带时还是原来那一条路径，内容流一个字节不差
                if self.extra_bool("showText") {
                    barcode_component::build_code128(
                        page, &modules, &content, self.size, left, top,
                    )?
                } else {
                    code128_bars(&modules, left, top - self.size, top)?
                }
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
            .marked_extras()
            .into_iter()
            .map(|(key, value)| (format!("extra.{key}"), value.to_mark()))
            .collect();
        params.extend(
            extras
                .iter()
                .map(|(key, value)| (key.as_str(), value.as_str())),
        );
        let box_params = boxed.map(BoxMarks::params).unwrap_or_default();
        params.extend(box_params.iter().map(|(key, value)| (*key, value.as_str())));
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

/// 标记内容里记的组件参数版本。没记、记坏了（不是正整数）的当 1。
fn version(object: &PageObject<'_>) -> u32 {
    if let Some(text) = object.mark_string(MARK, VERSION_MARK) {
        if text.is_empty() || !text.bytes().all(|byte| byte.is_ascii_digit()) {
            return 1;
        }
        // 全是数字、大得装不下的，肯定比认得的新
        return text.parse::<u32>().map_or(u32::MAX, |number| number.max(1));
    }
    // 我们写的是字符串；写成数字的正整数也认，宁可当太新，不要照旧规矩重画
    let number = object
        .marks()
        .find(|mark| mark.name() == MARK)
        .and_then(|mark| mark.value(VERSION_MARK));
    match number {
        Some(MarkValue::Number(number)) if number.fract() == 0.0 && number >= 1.0 => number as u32,
        _ => 1,
    }
}

/// 是不是用更新版本的软件做的组件（《文件私有数据格式规范》第 8 节）：参数的含义可能变了，只能整体挪、删、复制，
/// 不能按参数重新生成（`comp.update`、改色、跟着序号换、批量生成），也不查校验值。
pub(crate) fn too_new(object: &PageObject<'_>) -> bool {
    ComponentKind::of(object).is_some_and(|kind| version(object) > kind.supported_version())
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

/// 组件放在哪里：改参数、批量生成时按它重新生成，锚点不动（方案 11.4）。字段名、填写顺序也带过去。
#[derive(Debug, Clone)]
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
    /// Code 128 和 QR 码被转过（置入在转过方向的页面上时摆正，或者自由变换里转了）：重新生成的那一份要绕锚点
    /// 转得和原来一样。它们的锚点就是包围盒的左上角，不记 Form 的高，上面的 `matrix` 对它们不管用。
    turn: Option<Matrix>,
    /// 有框的文本：框的左上角在原来对象坐标里的位置，它就是锚点。
    box_anchor: Option<(f32, f32)>,
    /// 字段名、填写顺序。
    field: FieldMarks,
}

/// 把线性变换 `linear`（只取 `a`、`b`、`c`、`d`）绕 `anchor` 这一点做：`anchor` 自己不动。
/// 用在刚生成、还没变换过的对象上，对象的矩阵左乘它（[`pdfium_sys::PageObject::transform`]）。
pub(crate) fn turn_about(linear: Matrix, anchor: (f32, f32)) -> Matrix {
    let (x, y) = anchor;
    Matrix {
        e: x - (linear.a * x + linear.c * y),
        f: y - (linear.b * x + linear.d * y),
        ..linear
    }
}

/// 转过方向的页面（`/Rotate` 不是 0）上新置入的组件，绕锚点 `at`（PDF 用户空间）要转多少才显示得正：
/// 组件自己的 +x 落在显示的 +x 上，自己的 +y（向上）落在显示的 −y 上（显示坐标的 y 向下）。
/// 转完之后组件的左上角还在 `at`，显示出来就在 `at` 换到显示坐标的那一点上，往右、往下展开，和没转过的页一样。
///
/// `display` 是页面的显示矩阵（[`pdfium_sys::PageGeometry::display_matrix`]），旋转和可见区域的原点都在里面；
/// 要的转动用它的逆矩阵算，不按角度分支。页面没转过时组件本来就是正的，返回 `None`：一点变换都不做，
/// 生成的对象和没有这一步时逐位相同。
pub(crate) fn upright_turn(display: Matrix, at: (f32, f32)) -> Option<Matrix> {
    let back = display.inverse()?;
    // 转动的第一列是显示的 +x 在用户空间里的方向，第二列是显示的 −y 的方向。
    // 加减 0.0 是为了不留负零（写进内容流会多一个负号）。
    let linear = Matrix {
        a: back.a + 0.0,
        b: back.b + 0.0,
        c: 0.0 - back.c,
        d: 0.0 - back.d,
        ..Matrix::IDENTITY
    };
    if (linear.a, linear.b, linear.c, linear.d) == (1.0, 0.0, 0.0, 1.0) {
        return None;
    }
    Some(turn_about(linear, at))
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
        let (mut left, mut top) = if !legacy_text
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
        let matrix = object.matrix();
        let turn = match turned_anchor(page, current, bounds, matrix)? {
            Some(turned) => {
                (left, top) = turned.anchor;
                Some(turned.turn)
            }
            None => None,
        };
        let box_anchor = (kind == ComponentKind::Text)
            .then(|| BoxMarks::read(object))
            .flatten()
            .map(|marks| (marks.left, marks.top));
        Ok(Self {
            kind,
            left,
            top,
            matrix,
            size: current.size,
            form_height,
            turn,
            box_anchor,
            field: FieldMarks::read(object),
        })
    }

    /// 锚点现在在哪（PDF 用户空间）。
    pub(crate) fn anchor(&self) -> (f32, f32) {
        match (self.matrix, self.local_anchor()) {
            (Some(matrix), Some((x, y))) => matrix.apply(x, y),
            _ => (self.left, self.top),
        }
    }

    /// 锚点在原来对象坐标里的位置（按对象矩阵定位的那几种）：日期在基线上面一个字号，画成 Form 的组件是 Form 的
    /// 左上角，有框的文本是框的左上角。条码、QR 码和旧的文字对象的文本按 `(left, top)` 定位，是 `None`。
    fn local_anchor(&self) -> Option<(f32, f32)> {
        match self.kind {
            ComponentKind::Date => Some((0.0, self.size)),
            kind if kind.is_form() => self
                .box_anchor
                .or_else(|| self.form_height.map(|height| (0.0, height))),
            _ => None,
        }
    }

    /// 把锚点挪到 `at`（`comp.update` 的 `at`），重新生成时就放在那里。
    pub(crate) fn move_to(&mut self, at: (f32, f32)) {
        let (x, y) = self.anchor();
        if let Some(matrix) = &mut self.matrix {
            matrix.e += at.0 - x;
            matrix.f += at.1 - y;
        }
        self.turn = self.turn.map(|turn| turn_about(turn, at));
        (self.left, self.top) = at;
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
            && let Some(turn) = self.turn
        {
            replacement.as_object().transform(turn)?;
        }
        if spec.kind == self.kind
            && let Some(matrix) = self.matrix
        {
            // 新的一份里锚点在哪
            let new_anchor = match self.kind {
                ComponentKind::Date => Some((0.0, spec.size)),
                kind if kind.is_form() => {
                    let object = replacement.as_object();
                    BoxMarks::read(&object)
                        .map(|marks| (marks.left, marks.top))
                        .or_else(|| form_height(&object).map(|height| (0.0, height)))
                }
                _ => None,
            };
            if let Some(((old_x, old_y), (new_x, new_y))) = self.local_anchor().zip(new_anchor) {
                // 沿用线性变换（旋转、缩放），只补偿锚点在对象里挪了位置带来的平移
                let (dx, dy) = (old_x - new_x, old_y - new_y);
                replacement.as_object().set_matrix(Matrix {
                    e: matrix.e + matrix.a * dx + matrix.c * dy,
                    f: matrix.f + matrix.b * dx + matrix.d * dy,
                    ..matrix
                })?;
            }
        }
        if !self.field.is_empty() && spec.kind.is_field() {
            self.field
                .write(&replacement.as_object(), page.document())?;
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

/// 被转过的 Code 128、QR 码：锚点（PDF 用户空间），和绕锚点重现这个转动的矩阵（[`Placement::turn`]）。
struct Turned {
    anchor: (f32, f32),
    turn: Matrix,
}

/// Code 128、QR 码被转过时的锚点和转动（[`Turned`]）；没转过时是 `None`。
///
/// 这两种组件的锚点就是没转时包围盒的左上角，对象转过之后包围盒的左上角不再是锚点。按现在的参数在原点生成一份
/// （没转的），把它的四个角按对象现在的线性变换转过去，转过之后的包围盒相对锚点偏了多少就量出来了，对象的包围盒
/// 减去这个偏移就是锚点。QR 码的矩阵里还带着模块尺寸的缩放，先除掉，改了尺寸的话新的缩放由重新生成的那一份自己带。
/// 只是平移、矩阵读不出来的，照没转过的办法找锚点。
fn turned_anchor(
    page: &Page<'_>,
    current: &ComponentSpec,
    bounds: Rect,
    matrix: Option<Matrix>,
) -> Result<Option<Turned>, BuildError> {
    if !matches!(current.kind, ComponentKind::Code128 | ComponentKind::Qr) {
        return Ok(None);
    }
    let Some(matrix) = matrix else {
        return Ok(None);
    };
    let scale = if current.kind == ComponentKind::Qr {
        current.size
    } else {
        1.0
    };
    if !scale.is_finite() || scale <= 0.0 {
        return Ok(None);
    }
    let linear = Matrix {
        a: matrix.a / scale,
        b: matrix.b / scale,
        c: matrix.c / scale,
        d: matrix.d / scale,
        e: 0.0,
        f: 0.0,
    };
    // 没转过的矩阵是正的缩放（对角线为正，b、c 为 0）；存盘再读回来的矩阵有一点小数位上的误差，不算转
    const SLACK: f32 = 1e-3;
    let turned =
        linear.a <= 0.0 || linear.d <= 0.0 || linear.b.abs() > SLACK || linear.c.abs() > SLACK;
    if !turned {
        return Ok(None);
    }
    let probe = current.build(page, 0.0, 0.0)?;
    // 还没插进页面的路径对象没算过包围盒（读出来是全 0），变换一下（单位矩阵）PDFium 才会算
    probe.as_object().mark_modified()?;
    let rect = probe
        .as_object()
        .bounds()
        .ok_or(pdfium_sys::Error::PageObject)?;
    let moved = [
        (rect.left, rect.bottom),
        (rect.right, rect.bottom),
        (rect.right, rect.top),
        (rect.left, rect.top),
    ]
    .map(|(x, y)| linear.apply(x, y));
    let left = moved.iter().map(|corner| corner.0).fold(f32::MAX, f32::min);
    let bottom = moved.iter().map(|corner| corner.1).fold(f32::MAX, f32::min);
    let anchor = (bounds.left - left, bounds.bottom - bottom);
    Ok(Some(Turned {
        anchor,
        turn: turn_about(linear, anchor),
    }))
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

/// Code 128 的条：一条填充路径，每根条一个矩形子路径，从 `(left, bottom)` 往右铺到 `top`。
pub(crate) fn code128_bars(
    modules: &[u8],
    left: f32,
    bottom: f32,
    top: f32,
) -> pdfium_sys::Result<DetachedObject> {
    let object = PageObject::new_path(left, bottom).ok_or(pdfium_sys::Error::PageObject)?;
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
    Ok(object)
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

    /// 可见区域是 `[10 20 210 120]`、`/Rotate` 为 `quarter_turns` 个 90° 的页面的显示矩阵。
    fn display_of(quarter_turns: i32) -> Matrix {
        let bounds = Rect {
            left: 10.0,
            bottom: 20.0,
            right: 210.0,
            top: 120.0,
        };
        pdfium_sys::PageGeometry {
            index: 0,
            width: if quarter_turns % 2 == 0 { 200.0 } else { 100.0 },
            height: if quarter_turns % 2 == 0 { 100.0 } else { 200.0 },
            rotation: quarter_turns,
            bounds: Some(bounds),
        }
        .display_matrix()
        .expect("有可见区域")
    }

    /// 转过方向的页上新置入的组件：锚点不动，组件自己的 +x 显示成向右，+y 显示成向上（显示坐标 y 向下，
    /// 所以是 (0, -1)）。没转过的页什么也不做。
    #[test]
    fn upright_turn_keeps_the_anchor_and_puts_the_axes_right_way_up() {
        let at = (60.0, 90.0);
        for rotation in 0..4 {
            let display = display_of(rotation);
            let Some(turn) = upright_turn(display, at) else {
                assert_eq!(rotation, 0, "只有没转过的页不用转");
                continue;
            };
            assert_ne!(rotation, 0);
            let shown = |dx: f32, dy: f32| {
                let (x, y) = turn.apply(at.0 + dx, at.1 + dy);
                display.apply(x, y)
            };
            let (ox, oy) = display.apply(at.0, at.1);
            assert!(
                (turn.apply(at.0, at.1).0 - at.0).abs() < 1e-4
                    && (turn.apply(at.0, at.1).1 - at.1).abs() < 1e-4,
                "/Rotate {}：锚点动了",
                rotation * 90
            );
            let (rx, ry) = shown(1.0, 0.0);
            assert!(
                (rx - ox - 1.0).abs() < 1e-4 && (ry - oy).abs() < 1e-4,
                "/Rotate {}：+x 显示成 ({}, {})",
                rotation * 90,
                rx - ox,
                ry - oy
            );
            let (ux, uy) = shown(0.0, 1.0);
            assert!(
                (ux - ox).abs() < 1e-4 && (uy - oy + 1.0).abs() < 1e-4,
                "/Rotate {}：+y 显示成 ({}, {})",
                rotation * 90,
                ux - ox,
                uy - oy
            );
        }
    }

    /// 90 逆时针转 90°，180 转 180°，270 顺时针转 90°（`upright_turn` 是用矩阵算的，这里单独列出结果）。
    #[test]
    fn upright_turn_is_the_quarter_turn_that_undoes_the_page_rotation() {
        let linear =
            |rotation| upright_turn(display_of(rotation), (0.0, 0.0)).map(|m| (m.a, m.b, m.c, m.d));
        assert_eq!(linear(0), None);
        assert_eq!(linear(1), Some((0.0, 1.0, -1.0, 0.0)));
        assert_eq!(linear(2), Some((-1.0, 0.0, 0.0, -1.0)));
        assert_eq!(linear(3), Some((0.0, -1.0, 1.0, 0.0)));
        // 没有可见区域的页算不出显示矩阵，调用的地方不转
        let none = pdfium_sys::PageGeometry {
            index: 0,
            width: 100.0,
            height: 200.0,
            rotation: 1,
            bounds: None,
        };
        assert!(none.display_matrix().is_none());
    }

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
