//! 组件参数定义（《组件参数定义》第 2 节）：每种组件有哪些参数、什么类型、默认值、取值范围、界面上叫什么。
//!
//! 同一份定义有三个用处：
//! - 引擎按它检查置入、修改组件时给的参数（[`check`]）；
//! - `cargo test -p magpdf-components` 时生成 `packages/protocol/src/generated/componentDefs.ts`，属性面板按它
//!   生成参数界面，新增组件不用单独写界面；
//! - 界面按同一份定义、同一套说明文字（[`MESSAGES`]）即时检查，和引擎报的一字不差。两边都拿
//!   `tests/components/param-checks.json` 里的例子核对。
//!
//! 原型的参数还是 `comp.place` 的扁平结构（`content`、`size`、`ecLevel`……，勾选框的附加参数是 `checkbox.*`），
//! 不是《组件参数定义》第 4 节的正式键名。后加的组件把自己特有的参数放在 `extra.*` 里（协议上是一个按键存值的
//! 对象），不再每种组件加一套结构。数值一律按 pt 存，`unit` 只决定界面上用什么单位显示。

use serde::Serialize;

use crate::amount_words::{self, FigureError};
use crate::barcode::{self, GtinProblem};
use crate::freight::{self, AwbNo, ContainerNo};
use crate::template::{self, TemplateError, Vars};

/// 参数类型（《组件参数定义》2.2，原型用到的几种）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ParamType {
    /// 单行文字。
    String,
    /// 可以多行的文字。
    Text,
    /// 数值。
    Number,
    /// 长度：按 pt 存，按 `unit` 显示。
    Length,
    /// 从 `options` 里选一个。
    Enum,
    Bool,
    /// `#RRGGBB`。
    Color,
    /// `YYYY-MM-DD`。
    Date,
}

/// 界面上显示数值用的单位。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Unit {
    Pt,
    Mm,
}

impl Unit {
    /// 1 个这种单位是多少 pt。
    pub fn points(self) -> f64 {
        match self {
            Self::Pt => 1.0,
            Self::Mm => 72.0 / 25.4,
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::Pt => "pt",
            Self::Mm => "mm",
        }
    }
}

/// 文字里允许哪些控制字符。缺省时单行文字一个都不许，多行文字只许换行和制表符。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Controls {
    None,
    Lines,
    /// 除了空字符（NUL）都行，比如 QR 码里的 GS 分隔符。
    AnyButNul,
}

/// 文字只能用哪些字符。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Charset {
    /// ASCII 32–126。
    Ascii,
}

/// 编号的格式（《货代业务规则》第 1 节）。格式不对是错误；格式对、校验位不对是提示（[`advice`]），
/// 不阻止生成（《货代业务规则》1.5）。空的不检查格式，要不要必填看 `required`。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum NumberFormat {
    /// 集装箱箱号，ISO 6346。
    ContainerNo,
    /// 封号。
    SealNo,
    /// 空运单号，模 7 校验。
    AwbNo,
    /// 提单号。
    BlNo,
    /// 大写数量与金额的数值：按 `extra.mode` 是数量（正整数）还是金额（最多两位小数，日元没有小数）。
    AmountWords,
    /// 序号的格式：要有 `{n}`。
    SerialFormat,
    /// GS1 数据：括号里的应用标识符加数据，如 `(00)123456789012345675`（[`barcode::is_gs1`]）。
    Gs1,
    /// Code 39 能编的字符。
    Code39,
    /// 12 位或 13 位数字，13 位时校验位要对。
    Ean13,
    /// 11 位或 12 位数字，12 位时校验位要对。
    UpcA,
    /// 13 位或 14 位数字，14 位时校验位要对。
    Itf14,
    /// Data Matrix 的内容：`extra.gs1` 打开时按 GS1 数据写。
    DataMatrix,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(untagged)]
pub enum DefaultValue {
    Text(&'static str),
    Number(f64),
    Bool(bool),
}

/// 下拉框的一项，或者内容的一个预设。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Choice {
    pub value: &'static str,
    pub label: &'static str,
}

/// 不能超过另一个参数的几分之几。
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct Fraction {
    pub key: &'static str,
    pub factor: f64,
}

/// 显示条件，看 `key` 这个参数现在的值（没给时是默认值），几条都满足才显示：
/// `not_empty` 去掉首尾空白后不是空的；`equals` 等于这个值；`not` 不等于这个值；`also` 另一个条件也满足。
/// `positive` 看的是数值参数：大于 0。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Condition {
    pub key: &'static str,
    #[serde(skip_serializing_if = "is_false")]
    pub not_empty: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub equals: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub not: Option<&'static str>,
    #[serde(skip_serializing_if = "is_false")]
    pub positive: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub also: Option<&'static Condition>,
}

const ALWAYS: Condition = Condition {
    key: "",
    not_empty: false,
    equals: None,
    not: None,
    positive: false,
    also: None,
};

/// 能生成，但可能有问题（《组件参数定义》2.4 的 warning）：数值小于 `value`（pt）时给出 `message`。
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct Warning {
    pub below: f64,
    pub message: &'static str,
}

/// 一个参数（《组件参数定义》2.1）。数值的范围按 pt。
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ParamDef {
    pub key: &'static str,
    pub label: &'static str,
    #[serde(rename = "type")]
    pub kind: ParamType,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default: Option<DefaultValue>,
    /// 默认是当天（日期）。
    #[serde(skip_serializing_if = "is_false")]
    pub default_today: bool,
    /// 不能是空的（去掉首尾空白之后）。
    #[serde(skip_serializing_if = "is_false")]
    pub required: bool,
    /// 满足这个条件时 `required` 不算数（有框的文本可以是空的：单据上还没有填的格子）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub required_unless: Option<Condition>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unit: Option<Unit>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub min: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max: Option<f64>,
    /// `min` 本身不行，要大于它。
    #[serde(skip_serializing_if = "is_false")]
    pub exclusive_min: bool,
    /// 数值要是整数。
    #[serde(skip_serializing_if = "is_false")]
    pub integer: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_of: Option<Fraction>,
    /// 最多几个字（按 Unicode 字符数）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_chars: Option<u32>,
    /// 最多几个字节（UTF-8）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_bytes: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub controls: Option<Controls>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub charset: Option<Charset>,
    /// 可以写占位符 `{n}`、`{N}`、`{列名}`（[`crate::template`]，《组件参数定义》2.3），界面上输入框旁边有插入
    /// 按钮。
    #[serde(skip_serializing_if = "is_false")]
    pub template: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub format: Option<NumberFormat>,
    #[serde(skip_serializing_if = "<[_]>::is_empty")]
    pub options: &'static [Choice],
    /// 内容的常用写法，界面上在输入框前给一个“预设”下拉框。
    #[serde(skip_serializing_if = "<[_]>::is_empty")]
    pub presets: &'static [Choice],
    #[serde(skip_serializing_if = "Option::is_none")]
    pub visible_when: Option<Condition>,
    /// 悬停时的说明。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub help: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warning: Option<Warning>,
    /// 条码的模块尺寸：按 `extra.printerDpi` 取整到打印机的整数个点（[`barcode::printer_module`]），
    /// 取整后和填的不一样时提示实际是多少。
    #[serde(skip_serializing_if = "is_false")]
    pub printer_dots: bool,
}

fn is_false(value: &bool) -> bool {
    !*value
}

/// 一种组件的参数。
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ComponentDef {
    /// `comp.place` 的 `type`。
    pub kind: &'static str,
    pub name: &'static str,
    /// 参数区下面的说明。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<&'static str>,
    pub params: &'static [ParamDef],
}

impl ComponentDef {
    pub fn param(&self, key: &str) -> Option<&'static ParamDef> {
        self.params.iter().find(|param| param.key == key)
    }

    /// 这个数值参数的默认值。
    pub fn number_default(&self, key: &str) -> Option<f64> {
        match self.param(key)?.default? {
            DefaultValue::Number(value) => Some(value),
            _ => None,
        }
    }

    /// 这个文字参数的默认值。
    pub fn text_default(&self, key: &str) -> Option<&'static str> {
        match self.param(key)?.default? {
            DefaultValue::Text(value) => Some(value),
            _ => None,
        }
    }

    /// 这个布尔参数的默认值。
    pub fn bool_default(&self, key: &str) -> Option<bool> {
        match self.param(key)?.default? {
            DefaultValue::Bool(value) => Some(value),
            _ => None,
        }
    }
}

const BASE: ParamDef = ParamDef {
    key: "",
    label: "",
    kind: ParamType::String,
    default: None,
    default_today: false,
    required: false,
    required_unless: None,
    unit: None,
    min: None,
    max: None,
    exclusive_min: false,
    integer: false,
    max_of: None,
    max_chars: None,
    max_bytes: None,
    controls: None,
    charset: None,
    template: false,
    format: None,
    options: &[],
    presets: &[],
    visible_when: None,
    help: None,
    warning: None,
    printer_dots: false,
};

const MM: f64 = 72.0 / 25.4;

/// 字号：文本、日期、文字章的主尺寸。
const FONT_SIZE: ParamDef = ParamDef {
    key: "size",
    label: "字号",
    kind: ParamType::Number,
    unit: Some(Unit::Pt),
    min: Some(4.0),
    max: Some(200.0),
    ..BASE
};

const DATE_FORMATS: &[Choice] = &[
    Choice {
        value: "YYYY-MM-DD",
        label: "YYYY-MM-DD",
    },
    Choice {
        value: "MMM. DD, YYYY",
        label: "MMM. DD, YYYY",
    },
    Choice {
        value: "DD MMM YYYY",
        label: "DD MMM YYYY",
    },
    Choice {
        value: "DD/MM/YYYY",
        label: "DD/MM/YYYY",
    },
    Choice {
        value: "MM/DD/YYYY",
        label: "MM/DD/YYYY",
    },
    Choice {
        value: "YYYY年M月D日",
        label: "YYYY年M月D日",
    },
];

const STAMP_PRESETS: &[Choice] = &[
    Choice {
        value: "TELEX RELEASED",
        label: "电放",
    },
    Choice {
        value: "SURRENDERED",
        label: "正本已交回",
    },
    Choice {
        value: "ORIGINAL",
        label: "正本",
    },
    Choice {
        value: "COPY",
        label: "副本",
    },
    Choice {
        value: "NON-NEGOTIABLE",
        label: "不可转让",
    },
    Choice {
        value: "FREIGHT PREPAID",
        label: "运费预付",
    },
    Choice {
        value: "FREIGHT COLLECT",
        label: "运费到付",
    },
    Choice {
        value: "SHIPPED ON BOARD",
        label: "已装船",
    },
    Choice {
        value: "SHIPPER'S LOAD, COUNT AND SEAL",
        label: "托运人自行装箱",
    },
];

/// 有说明文字时才显示。
const HAS_LABEL: Option<Condition> = Some(Condition {
    key: "content",
    not_empty: true,
    ..ALWAYS
});

/// 有框的文本。
const HAS_BOX: Option<Condition> = Some(Condition {
    key: "extra.boxWidth",
    positive: true,
    ..ALWAYS
});

/// 文本：可以手动换行（P2），每行按 `extra.align` 对齐，行距是字号的 `extra.lineHeight` 倍；
/// 可以选字体（`extra.font`，空的是自动）、粗体、斜体和颜色。
pub const TEXT: ComponentDef = ComponentDef {
    kind: "text",
    name: "文本",
    note: Some(
        "按 Enter 换行。字体不选（自动）时，全是英文的行用标准字体 Helvetica（不嵌入），有中文的行共用一份系统字体，只嵌用到的字；选了字体就整段用它，里面没有的字换一款字体写，并提示换了哪些字",
    ),
    params: &[
        ParamDef {
            key: "content",
            label: "内容",
            kind: ParamType::Text,
            default: Some(DefaultValue::Text("Text")),
            required: true,
            required_unless: HAS_BOX,
            max_chars: Some(500),
            template: true,
            ..BASE
        },
        ParamDef {
            default: Some(DefaultValue::Number(12.0)),
            ..FONT_SIZE
        },
        ParamDef {
            key: "extra.font",
            label: "字体",
            default: Some(DefaultValue::Text("")),
            max_chars: Some(100),
            help: Some("系统里字体的名字，如 Arial、宋体；不填用自动字体"),
            ..BASE
        },
        ParamDef {
            key: "extra.bold",
            label: "粗体",
            kind: ParamType::Bool,
            default: Some(DefaultValue::Bool(false)),
            help: Some("选了字体而它没有粗体时生成不了，不做假粗体"),
            ..BASE
        },
        ParamDef {
            key: "extra.italic",
            label: "斜体",
            kind: ParamType::Bool,
            default: Some(DefaultValue::Bool(false)),
            help: Some("选了字体而它没有斜体时生成不了，不做假斜体"),
            ..BASE
        },
        BLACK,
        ParamDef {
            key: "extra.align",
            label: "对齐",
            kind: ParamType::Enum,
            default: Some(DefaultValue::Text("left")),
            options: &[
                Choice {
                    value: "left",
                    label: "靠左",
                },
                Choice {
                    value: "center",
                    label: "居中",
                },
                Choice {
                    value: "right",
                    label: "靠右",
                },
            ],
            help: Some("多行时各行按最长的一行对齐"),
            ..BASE
        },
        ParamDef {
            key: "extra.lineHeight",
            label: "行距",
            kind: ParamType::Number,
            default: Some(DefaultValue::Number(1.2)),
            min: Some(0.8),
            max: Some(3.0),
            help: Some("上下两行基线的距离是字号的几倍，多行时才起作用"),
            ..BASE
        },
        ParamDef {
            key: "extra.tracking",
            label: "字距",
            kind: ParamType::Number,
            default: Some(DefaultValue::Number(0.0)),
            min: Some(-200.0),
            max: Some(500.0),
            integer: true,
            help: Some("字与字之间多空出多少，单位是字号的千分之一；负数是挤紧"),
            ..BASE
        },
        ParamDef {
            key: "extra.indent",
            label: "首行缩进",
            kind: ParamType::Length,
            default: Some(DefaultValue::Number(0.0)),
            unit: Some(Unit::Mm),
            min: Some(0.0),
            max: Some(100.0 * MM),
            help: Some("每一段的第一行往右缩进多少，按 Enter 分段；自动换行的下一行不缩进"),
            ..BASE
        },
        ParamDef {
            key: "extra.boxWidth",
            label: "框宽",
            kind: ParamType::Length,
            default: Some(DefaultValue::Number(0.0)),
            unit: Some(Unit::Mm),
            min: Some(0.0),
            max: Some(5080.0 * MM),
            help: Some("文字放在这么宽的框里，到边自动换行；0 表示没有框"),
            ..BASE
        },
        ParamDef {
            key: "extra.boxHeight",
            label: "框高",
            kind: ParamType::Length,
            default: Some(DefaultValue::Number(0.0)),
            unit: Some(Unit::Mm),
            min: Some(0.0),
            max: Some(5080.0 * MM),
            visible_when: HAS_BOX,
            help: Some("0 表示不限高"),
            ..BASE
        },
        ParamDef {
            key: "extra.overflow",
            label: "超出框时",
            kind: ParamType::Enum,
            default: Some(DefaultValue::Text("none")),
            options: &[
                Choice {
                    value: "none",
                    label: "不处理",
                },
                Choice {
                    value: "shrink",
                    label: "缩小字号",
                },
                Choice {
                    value: "warn",
                    label: "只提醒",
                },
            ],
            visible_when: HAS_BOX,
            help: Some("缩小字号：逐级缩小到放得下，最小缩到“最小字号”"),
            ..BASE
        },
        ParamDef {
            key: "extra.minSize",
            label: "最小字号",
            kind: ParamType::Number,
            default: Some(DefaultValue::Number(6.0)),
            unit: Some(Unit::Pt),
            min: Some(1.0),
            max: Some(72.0),
            visible_when: Some(Condition {
                key: "extra.overflow",
                equals: Some("shrink"),
                also: Some(&Condition {
                    key: "extra.boxWidth",
                    positive: true,
                    ..ALWAYS
                }),
                ..ALWAYS
            }),
            ..BASE
        },
    ],
};

/// 日期。
pub const DATE: ComponentDef = ComponentDef {
    kind: "date",
    name: "日期",
    note: None,
    params: &[
        ParamDef {
            key: "content",
            label: "日期",
            kind: ParamType::Date,
            default_today: true,
            required: true,
            ..BASE
        },
        ParamDef {
            key: "dateFormat",
            label: "格式",
            kind: ParamType::Enum,
            default: Some(DefaultValue::Text("YYYY-MM-DD")),
            options: DATE_FORMATS,
            ..BASE
        },
        ParamDef {
            default: Some(DefaultValue::Number(12.0)),
            ..FONT_SIZE
        },
    ],
};

/// 勾选框。
pub const CHECKBOX: ComponentDef = ComponentDef {
    kind: "checkbox",
    name: "勾选框",
    note: None,
    params: &[
        ParamDef {
            key: "checkbox.state",
            label: "状态",
            kind: ParamType::Enum,
            default: Some(DefaultValue::Text("empty")),
            options: &[
                Choice {
                    value: "empty",
                    label: "空框",
                },
                Choice {
                    value: "check",
                    label: "打勾",
                },
                Choice {
                    value: "cross",
                    label: "打叉",
                },
            ],
            ..BASE
        },
        ParamDef {
            key: "content",
            label: "说明",
            default: Some(DefaultValue::Text("")),
            max_chars: Some(100),
            help: Some("方框旁边的文字，可以不填"),
            ..BASE
        },
        ParamDef {
            key: "checkbox.labelSide",
            label: "位置",
            kind: ParamType::Enum,
            default: Some(DefaultValue::Text("right")),
            options: &[
                Choice {
                    value: "left",
                    label: "方框左侧",
                },
                Choice {
                    value: "right",
                    label: "方框右侧",
                },
            ],
            visible_when: HAS_LABEL,
            ..BASE
        },
        ParamDef {
            key: "size",
            label: "边长",
            kind: ParamType::Length,
            default: Some(DefaultValue::Number(3.5 * MM)),
            unit: Some(Unit::Mm),
            min: Some(2.0 * MM),
            max: Some(10.0 * MM),
            ..BASE
        },
        ParamDef {
            key: "checkbox.lineWidth",
            label: "线宽",
            kind: ParamType::Length,
            default: Some(DefaultValue::Number(0.25 * MM)),
            unit: Some(Unit::Mm),
            min: Some(0.0),
            exclusive_min: true,
            max_of: Some(Fraction {
                key: "size",
                factor: 0.25,
            }),
            ..BASE
        },
        ParamDef {
            key: "checkbox.fontSize",
            default: Some(DefaultValue::Number(8.0)),
            visible_when: HAS_LABEL,
            ..FONT_SIZE
        },
        ParamDef {
            key: "color",
            label: "颜色",
            kind: ParamType::Color,
            default: Some(DefaultValue::Text("#000000")),
            ..BASE
        },
    ],
};

/// Code 128。
pub const CODE128: ComponentDef = ComponentDef {
    kind: "code128",
    name: "Code 128",
    note: Some("模块宽度 1 pt（0.35 mm），可读文字默认不显示"),
    params: &[
        ParamDef {
            key: "content",
            label: "内容",
            default: Some(DefaultValue::Text("SAMPLE-0001")),
            required: true,
            max_chars: Some(48),
            charset: Some(Charset::Ascii),
            template: true,
            ..BASE
        },
        ParamDef {
            key: "size",
            label: "条高",
            kind: ParamType::Length,
            default: Some(DefaultValue::Number(36.0)),
            unit: Some(Unit::Pt),
            min: Some(10.0),
            max: Some(300.0),
            ..BASE
        },
        // 默认不勾：旧文件里没有这一项，内置的标签模板也照旧
        ParamDef {
            default: Some(DefaultValue::Bool(false)),
            ..SHOW_TEXT
        },
    ],
};

/// QR 码。
pub const QR: ComponentDef = ComponentDef {
    kind: "qr",
    name: "QR 码",
    note: None,
    params: &[
        ParamDef {
            key: "content",
            label: "内容",
            kind: ParamType::Text,
            default: Some(DefaultValue::Text("SAMPLE-QR-0001")),
            required: true,
            max_bytes: Some(crate::qr::MAX_INPUT_BYTES as u32),
            controls: Some(Controls::AnyButNul),
            template: true,
            ..BASE
        },
        ParamDef {
            key: "size",
            label: "模块尺寸",
            kind: ParamType::Length,
            default: Some(DefaultValue::Number(0.5 * MM)),
            unit: Some(Unit::Mm),
            min: Some(0.1 * MM),
            max: Some(10.0 * MM),
            warning: Some(Warning {
                below: 0.3 * MM,
                message: "模块小于 0.3 mm 时，打印后可能不易识读",
            }),
            ..BASE
        },
        ParamDef {
            key: "ecLevel",
            label: "纠错等级",
            kind: ParamType::Enum,
            default: Some(DefaultValue::Text("M")),
            options: &[
                Choice {
                    value: "L",
                    label: "L",
                },
                Choice {
                    value: "M",
                    label: "M",
                },
                Choice {
                    value: "Q",
                    label: "Q",
                },
                Choice {
                    value: "H",
                    label: "H",
                },
            ],
            help: Some("L、M、Q、H 依次能容忍约 7%、15%、25%、30% 的污损；越高码越大"),
            ..BASE
        },
    ],
};

/// 文字章。
pub const TEXT_STAMP: ComponentDef = ComponentDef {
    kind: "textstamp",
    name: "文字章",
    note: None,
    params: &[
        ParamDef {
            key: "content",
            label: "内容",
            kind: ParamType::Text,
            default: Some(DefaultValue::Text("TELEX RELEASED")),
            required: true,
            max_chars: Some(100),
            presets: STAMP_PRESETS,
            ..BASE
        },
        ParamDef {
            default: Some(DefaultValue::Number(16.0)),
            ..FONT_SIZE
        },
        ParamDef {
            key: "color",
            label: "颜色",
            kind: ParamType::Color,
            default: Some(DefaultValue::Text("#c62828")),
            ..BASE
        },
        ParamDef {
            key: "border",
            label: "边框",
            kind: ParamType::Enum,
            default: Some(DefaultValue::Text("double")),
            options: &[
                Choice {
                    value: "none",
                    label: "无边框",
                },
                Choice {
                    value: "single",
                    label: "单线",
                },
                Choice {
                    value: "double",
                    label: "双线",
                },
                Choice {
                    value: "rounded",
                    label: "圆角",
                },
            ],
            ..BASE
        },
    ],
};

/// 货代编号组件的字号。
const NUMBER_SIZE: ParamDef = ParamDef {
    default: Some(DefaultValue::Number(10.0)),
    ..FONT_SIZE
};

const BLACK: ParamDef = ParamDef {
    key: "color",
    label: "颜色",
    kind: ParamType::Color,
    default: Some(DefaultValue::Text("#000000")),
    ..BASE
};

const NO_BARCODE: Choice = Choice {
    value: "none",
    label: "不加条码",
};

const CODE128_CHOICE: Choice = Choice {
    value: "code128",
    label: "Code 128",
};

/// 编号下面的 Code 128 的条高，选了 Code 128 时才显示。模块宽度和 Code 128 组件一样是 1 pt。
const BAR_HEIGHT: ParamDef = ParamDef {
    key: "extra.barHeight",
    label: "条高",
    kind: ParamType::Length,
    default: Some(DefaultValue::Number(10.0 * MM)),
    unit: Some(Unit::Mm),
    min: Some(5.0 * MM),
    max: Some(100.0 * MM),
    visible_when: Some(Condition {
        key: "extra.barcode",
        equals: Some("code128"),
        ..ALWAYS
    }),
    warning: Some(Warning {
        below: 6.35 * MM,
        message: "条高低于 6.35 mm 时，扫描枪可能读不出",
    }),
    ..BASE
};

/// 箱号前面、单号前面可以加的文字。
const NUMBER_LABEL: ParamDef = ParamDef {
    key: "extra.label",
    label: "前缀文字",
    max_chars: Some(30),
    help: Some("写在编号前面，可以清空"),
    ..BASE
};

const SIZE_TYPE_CHOICES: &[Choice] = &[
    Choice {
        value: "20GP",
        label: "20GP",
    },
    Choice {
        value: "40GP",
        label: "40GP",
    },
    Choice {
        value: "40HQ",
        label: "40HQ",
    },
    Choice {
        value: "45HQ",
        label: "45HQ",
    },
    Choice {
        value: "20RF",
        label: "20RF",
    },
    Choice {
        value: "40RH",
        label: "40RH",
    },
    Choice {
        value: "20OT",
        label: "20OT",
    },
    Choice {
        value: "40OT",
        label: "40OT",
    },
    Choice {
        value: "20FR",
        label: "20FR",
    },
    Choice {
        value: "40FR",
        label: "40FR",
    },
    Choice {
        value: "20TK",
        label: "20TK",
    },
    Choice {
        value: "other",
        label: "其他（不写箱型）",
    },
];

/// 箱号/封号（《组件参数定义》4.12）。
pub const CONTAINER: ComponentDef = ComponentDef {
    kind: "container",
    name: "箱号",
    note: Some("箱号按 ISO 6346 检查校验位，不对时提示，不阻止生成"),
    params: &[
        ParamDef {
            key: "content",
            label: "箱号",
            default: Some(DefaultValue::Text("CSQU3054383")),
            required: true,
            max_chars: Some(20),
            format: Some(NumberFormat::ContainerNo),
            ..BASE
        },
        ParamDef {
            key: "extra.sealNo",
            label: "封号",
            default: Some(DefaultValue::Text("")),
            max_chars: Some(20),
            format: Some(NumberFormat::SealNo),
            help: Some("可以不填"),
            ..BASE
        },
        ParamDef {
            key: "extra.sizeType",
            label: "箱型",
            kind: ParamType::Enum,
            default: Some(DefaultValue::Text("40HQ")),
            options: SIZE_TYPE_CHOICES,
            ..BASE
        },
        ParamDef {
            key: "extra.showIsoCode",
            label: "写箱型代码",
            kind: ParamType::Bool,
            default: Some(DefaultValue::Bool(false)),
            visible_when: Some(Condition {
                key: "extra.sizeType",
                not: Some("other"),
                ..ALWAYS
            }),
            help: Some("写 ISO 6346 的尺寸类型代码，比如 40HQ 写成 45G1"),
            ..BASE
        },
        ParamDef {
            key: "extra.layout",
            label: "版式",
            kind: ParamType::Enum,
            default: Some(DefaultValue::Text("labeled")),
            options: &[
                Choice {
                    value: "labeled",
                    label: "带标签（CNTR NO.: …）",
                },
                Choice {
                    value: "inline",
                    label: "一行（箱号/封号/箱型）",
                },
                Choice {
                    value: "stacked",
                    label: "分行",
                },
            ],
            ..BASE
        },
        NUMBER_SIZE,
        BLACK,
        ParamDef {
            key: "extra.barcode",
            label: "条码",
            kind: ParamType::Enum,
            default: Some(DefaultValue::Text("none")),
            options: &[NO_BARCODE, CODE128_CHOICE],
            help: Some("条码里是 11 位箱号"),
            ..BASE
        },
        BAR_HEIGHT,
    ],
};

/// 提单号（《组件参数定义》4.13）。
pub const BL_NO: ComponentDef = ComponentDef {
    kind: "blno",
    name: "提单号",
    note: Some("提单号没有通用的校验位，只检查格式；开头是常见承运人的 SCAC 代码时显示承运人"),
    params: &[
        ParamDef {
            key: "content",
            label: "提单号",
            default: Some(DefaultValue::Text("MAEU123456789")),
            required: true,
            max_chars: Some(30),
            format: Some(NumberFormat::BlNo),
            ..BASE
        },
        ParamDef {
            default: Some(DefaultValue::Text("B/L NO.")),
            presets: &[
                Choice {
                    value: "B/L NO.",
                    label: "B/L NO.",
                },
                Choice {
                    value: "MB/L NO.",
                    label: "MB/L NO.",
                },
                Choice {
                    value: "HB/L NO.",
                    label: "HB/L NO.",
                },
            ],
            ..NUMBER_LABEL
        },
        NUMBER_SIZE,
        BLACK,
        ParamDef {
            key: "extra.barcode",
            label: "条码",
            kind: ParamType::Enum,
            default: Some(DefaultValue::Text("none")),
            options: &[
                NO_BARCODE,
                CODE128_CHOICE,
                Choice {
                    value: "qr",
                    label: "QR 码",
                },
            ],
            help: Some("QR 码的模块是 0.5 mm，纠错等级 M"),
            ..BASE
        },
        BAR_HEIGHT,
    ],
};

/// 空运单号（《组件参数定义》4.14）。
pub const AWB_NO: ComponentDef = ComponentDef {
    kind: "awb",
    name: "运单号",
    note: Some("序号的第 8 位是校验位（前 7 位除以 7 的余数），不对时提示，不阻止生成"),
    params: &[
        ParamDef {
            key: "content",
            label: "空运单号",
            default: Some(DefaultValue::Text("999-1234 5675")),
            required: true,
            max_chars: Some(20),
            format: Some(NumberFormat::AwbNo),
            help: Some("3 位航司代码加 8 位序号，空格和连字符可有可无"),
            ..BASE
        },
        ParamDef {
            key: "extra.display",
            label: "写法",
            kind: ParamType::Enum,
            default: Some(DefaultValue::Text("dashSpace")),
            options: &[
                Choice {
                    value: "dashSpace",
                    label: "999-1234 5675",
                },
                Choice {
                    value: "dash",
                    label: "999-12345675",
                },
                Choice {
                    value: "plain",
                    label: "99912345675",
                },
            ],
            ..BASE
        },
        ParamDef {
            default: Some(DefaultValue::Text("MAWB NO.")),
            presets: &[
                Choice {
                    value: "MAWB NO.",
                    label: "主单（MAWB NO.）",
                },
                Choice {
                    value: "HAWB NO.",
                    label: "分单（HAWB NO.）",
                },
            ],
            ..NUMBER_LABEL
        },
        NUMBER_SIZE,
        BLACK,
        ParamDef {
            key: "extra.barcode",
            label: "条码",
            kind: ParamType::Enum,
            default: Some(DefaultValue::Text("none")),
            options: &[NO_BARCODE, CODE128_CHOICE],
            help: Some("条码里是 11 位数字，不含连字符"),
            ..BASE
        },
        BAR_HEIGHT,
    ],
};

const QTY_ONLY: Condition = Condition {
    key: "extra.mode",
    equals: Some("qtyEn"),
    ..ALWAYS
};

const AMOUNT_EN_ONLY: Condition = Condition {
    key: "extra.mode",
    equals: Some("amountEn"),
    ..ALWAYS
};

const CNY_ONLY: Condition = Condition {
    key: "extra.mode",
    equals: Some("amountCny"),
    ..ALWAYS
};

const ENGLISH_ONLY: Condition = Condition {
    key: "extra.mode",
    not: Some("amountCny"),
    ..ALWAYS
};

const fn choice(value: &'static str) -> Choice {
    Choice {
        value,
        label: value,
    }
}

/// 大写数量与金额（《组件参数定义》4.15，转换规则见《货代业务规则》第 4 节）。
pub const AMOUNT_WORDS: ComponentDef = ComponentDef {
    kind: "amountwords",
    name: "大写数量与金额",
    note: None,
    params: &[
        ParamDef {
            key: "extra.mode",
            label: "类型",
            kind: ParamType::Enum,
            default: Some(DefaultValue::Text("qtyEn")),
            options: &[
                Choice {
                    value: "qtyEn",
                    label: "英文数量",
                },
                Choice {
                    value: "amountEn",
                    label: "英文金额",
                },
                Choice {
                    value: "amountCny",
                    label: "人民币大写",
                },
            ],
            help: Some(
                "SAY TOTAL TWENTY (20) CARTONS ONLY. / SAY U.S. DOLLARS … ONLY. / 人民币壹万贰仟元整",
            ),
            ..BASE
        },
        ParamDef {
            key: "content",
            label: "数值",
            default: Some(DefaultValue::Text("20")),
            required: true,
            max_chars: Some(30),
            format: Some(NumberFormat::AmountWords),
            help: Some("可以带千位分隔符，如 1,234.56；数量写正整数"),
            ..BASE
        },
        ParamDef {
            key: "extra.unit",
            label: "单位",
            kind: ParamType::Enum,
            default: Some(DefaultValue::Text("CARTONS")),
            options: &[
                choice("CARTONS"),
                choice("PACKAGES"),
                choice("PALLETS"),
                choice("CASES"),
                choice("BAGS"),
                choice("ROLLS"),
                choice("PIECES"),
                choice("DRUMS"),
                choice("CRATES"),
                Choice {
                    value: "custom",
                    label: "自定义",
                },
            ],
            visible_when: Some(QTY_ONLY),
            help: Some("数量是 1 时自动用单数"),
            ..BASE
        },
        ParamDef {
            key: "extra.customUnit",
            label: "自定义单位",
            default: Some(DefaultValue::Text("")),
            required: true,
            max_chars: Some(30),
            visible_when: Some(Condition {
                key: "extra.unit",
                equals: Some("custom"),
                also: Some(&QTY_ONLY),
                ..ALWAYS
            }),
            help: Some("写复数形式，如 SKIDS"),
            ..BASE
        },
        ParamDef {
            key: "extra.currency",
            label: "币种",
            kind: ParamType::Enum,
            default: Some(DefaultValue::Text("USD")),
            options: &[
                choice("USD"),
                choice("EUR"),
                choice("GBP"),
                choice("JPY"),
                choice("HKD"),
                choice("CNY"),
            ],
            visible_when: Some(AMOUNT_EN_ONLY),
            ..BASE
        },
        ParamDef {
            key: "extra.opening",
            label: "开头",
            kind: ParamType::Enum,
            default: Some(DefaultValue::Text("auto")),
            options: &[
                Choice {
                    value: "auto",
                    label: "自动",
                },
                Choice {
                    value: "say",
                    label: "SAY",
                },
                Choice {
                    value: "sayTotal",
                    label: "SAY TOTAL",
                },
            ],
            visible_when: Some(ENGLISH_ONLY),
            help: Some("自动：数量写 SAY TOTAL，金额写 SAY"),
            ..BASE
        },
        ParamDef {
            key: "extra.showFigure",
            label: "括号里写数字",
            kind: ParamType::Bool,
            default: Some(DefaultValue::Bool(true)),
            visible_when: Some(QTY_ONLY),
            help: Some("如 TWENTY (20) CARTONS"),
            ..BASE
        },
        ParamDef {
            key: "extra.centsStyle",
            label: "分的写法",
            kind: ParamType::Enum,
            default: Some(DefaultValue::Text("words")),
            options: &[
                Choice {
                    value: "words",
                    label: "AND CENTS FIFTY-SIX",
                },
                Choice {
                    value: "fraction",
                    label: "AND 56/100",
                },
            ],
            visible_when: Some(AMOUNT_EN_ONLY),
            ..BASE
        },
        ParamDef {
            key: "extra.hyphen",
            label: "二十以上加连字符",
            kind: ParamType::Bool,
            default: Some(DefaultValue::Bool(true)),
            visible_when: Some(ENGLISH_ONLY),
            help: Some("THIRTY-FOUR 或 THIRTY FOUR"),
            ..BASE
        },
        ParamDef {
            key: "extra.britishAnd",
            label: "英式写法（加 AND）",
            kind: ParamType::Bool,
            default: Some(DefaultValue::Bool(false)),
            visible_when: Some(ENGLISH_ONLY),
            help: Some("ONE HUNDRED AND FIVE"),
            ..BASE
        },
        ParamDef {
            key: "extra.cnyPrefix",
            label: "前面加“人民币”",
            kind: ParamType::Bool,
            default: Some(DefaultValue::Bool(true)),
            visible_when: Some(CNY_ONLY),
            ..BASE
        },
        ParamDef {
            key: "extra.cnyEnding",
            label: "结尾用字",
            kind: ParamType::Enum,
            default: Some(DefaultValue::Text("整")),
            options: &[choice("整"), choice("正")],
            visible_when: Some(CNY_ONLY),
            help: Some("到“元”为止时写在最后"),
            ..BASE
        },
        ParamDef {
            key: "extra.maxWidth",
            label: "行宽",
            kind: ParamType::Length,
            default: Some(DefaultValue::Number(0.0)),
            unit: Some(Unit::Mm),
            min: Some(0.0),
            max: Some(500.0 * MM),
            help: Some("超过这个宽度时换行，英文在词之间，中文在字之间；0 表示不换行"),
            ..BASE
        },
        NUMBER_SIZE,
        BLACK,
    ],
};

const SERIAL_PRESETS: &[Choice] = &[
    Choice {
        value: "C/NO. {n}/{N}",
        label: "C/NO. {n}/{N}",
    },
    Choice {
        value: "{n} OF {N}",
        label: "{n} OF {N}",
    },
    Choice {
        value: "{n}/{N}",
        label: "{n}/{N}",
    },
    Choice {
        value: "NO. {n}",
        label: "NO. {n}",
    },
];

/// 序号的整数参数。
const SERIAL_INT: ParamDef = ParamDef {
    kind: ParamType::Number,
    integer: true,
    ..BASE
};

/// 序号（《组件参数定义》4.5）。批量生成时第 k 张（k 从 0 起）的序号是 `start` + k × `step`。
pub const SERIAL: ComponentDef = ComponentDef {
    kind: "serial",
    name: "序号",
    note: Some("批量生成时第 k 张（从 0 数）的序号是起始值 + k × 步长；编辑时按预览序号显示"),
    params: &[
        ParamDef {
            key: "content",
            label: "格式",
            default: Some(DefaultValue::Text("C/NO. {n}/{N}")),
            required: true,
            max_chars: Some(60),
            template: true,
            format: Some(NumberFormat::SerialFormat),
            presets: SERIAL_PRESETS,
            help: Some("{n} 是序号，{N} 是总数；花括号本身写成 {{、}}"),
            ..BASE
        },
        ParamDef {
            key: "extra.start",
            label: "起始值",
            default: Some(DefaultValue::Number(1.0)),
            min: Some(0.0),
            max: Some(99_999_999.0),
            ..SERIAL_INT
        },
        ParamDef {
            key: "extra.step",
            label: "步长",
            default: Some(DefaultValue::Number(1.0)),
            min: Some(1.0),
            max: Some(9_999.0),
            ..SERIAL_INT
        },
        ParamDef {
            key: "extra.pad",
            label: "补零位数",
            default: Some(DefaultValue::Number(0.0)),
            min: Some(0.0),
            max: Some(8.0),
            help: Some("3 表示 001；只补序号，总数不补"),
            ..SERIAL_INT
        },
        ParamDef {
            key: "extra.total",
            label: "总数",
            default: Some(DefaultValue::Number(1.0)),
            min: Some(1.0),
            max: Some(MAX_BATCH as f64),
            help: Some("批量生成时换成批量对话框里填的总数"),
            ..SERIAL_INT
        },
        ParamDef {
            key: "extra.preview",
            label: "预览序号",
            default: Some(DefaultValue::Number(1.0)),
            min: Some(0.0),
            max: Some(99_999_999.0),
            help: Some("只影响编辑时的显示"),
            ..SERIAL_INT
        },
        ParamDef {
            default: Some(DefaultValue::Number(12.0)),
            ..FONT_SIZE
        },
        BLACK,
    ],
};

/// 批量生成一次最多几张（按序号、按表格一样）。
pub const MAX_BATCH: u32 = 10_000;

/// 条码的打印机分辨率：模块尺寸按它取整。
const PRINTER_DPI: ParamDef = ParamDef {
    key: "extra.printerDpi",
    label: "打印机分辨率",
    kind: ParamType::Enum,
    default: Some(DefaultValue::Text("203")),
    options: &[
        Choice {
            value: "203",
            label: "203 dpi",
        },
        Choice {
            value: "300",
            label: "300 dpi",
        },
        Choice {
            value: "600",
            label: "600 dpi",
        },
        Choice {
            value: "none",
            label: "不取整",
        },
    ],
    help: Some("模块尺寸取整到打印机的整数个点，打出来每根条一样宽；不知道时选 203 dpi"),
    ..BASE
};

/// 一维码下面的可读文字。
const SHOW_TEXT: ParamDef = ParamDef {
    key: "extra.showText",
    label: "显示可读文字",
    kind: ParamType::Bool,
    default: Some(DefaultValue::Bool(true)),
    ..BASE
};

/// 一维码的条高（主尺寸）。
const BARCODE_HEIGHT: ParamDef = ParamDef {
    key: "size",
    label: "条高",
    kind: ParamType::Length,
    unit: Some(Unit::Mm),
    min: Some(3.0 * MM),
    max: Some(200.0 * MM),
    ..BASE
};

/// 一维码的模块宽度。
const MODULE_WIDTH: ParamDef = ParamDef {
    key: "extra.moduleWidth",
    label: "模块宽度",
    kind: ParamType::Length,
    unit: Some(Unit::Mm),
    min: Some(0.1 * MM),
    max: Some(2.0 * MM),
    printer_dots: true,
    ..BASE
};

/// 二维码的模块尺寸（主尺寸）。
const MODULE_SIZE: ParamDef = ParamDef {
    key: "size",
    label: "模块尺寸",
    kind: ParamType::Length,
    unit: Some(Unit::Mm),
    min: Some(0.1 * MM),
    max: Some(10.0 * MM),
    printer_dots: true,
    ..BASE
};

const SMALL_MODULE: &str = "模块小于 0.3 mm 时，打印后可能不易识读";

/// GS1-128（《组件参数定义》4.6）。
pub const GS1_128: ComponentDef = ComponentDef {
    kind: "gs1128",
    name: "GS1-128",
    note: Some("应用标识符写在圆括号里；SSCC、GTIN 的校验位要写对"),
    params: &[
        ParamDef {
            key: "content",
            label: "内容",
            default: Some(DefaultValue::Text("(00)123456789012345675")),
            required: true,
            max_chars: Some(100),
            template: true,
            format: Some(NumberFormat::Gs1),
            help: Some("一段或几段“(应用标识符)数据”，如 (00)123456789012345675"),
            ..BASE
        },
        ParamDef {
            default: Some(DefaultValue::Number(32.0 * MM)),
            warning: Some(Warning {
                below: 32.0 * MM,
                message: "物流标签上的 GS1-128 条高建议不低于 32 mm",
            }),
            ..BARCODE_HEIGHT
        },
        ParamDef {
            default: Some(DefaultValue::Number(0.5 * MM)),
            warning: Some(Warning {
                below: 0.495 * MM,
                message: "物流标签上的 GS1-128 模块宽度建议不小于 0.495 mm",
            }),
            ..MODULE_WIDTH
        },
        PRINTER_DPI,
        SHOW_TEXT,
    ],
};

/// Code 39（《组件参数定义》4.6）。
pub const CODE39: ComponentDef = ComponentDef {
    kind: "code39",
    name: "Code 39",
    note: None,
    params: &[
        ParamDef {
            key: "content",
            label: "内容",
            default: Some(DefaultValue::Text("MAG-0001")),
            required: true,
            max_chars: Some(60),
            template: true,
            format: Some(NumberFormat::Code39),
            help: Some("$ / + % 后面接字母时，开了 Full ASCII 的扫描器会读成别的字符"),
            ..BASE
        },
        ParamDef {
            default: Some(DefaultValue::Number(12.0 * MM)),
            warning: Some(Warning {
                below: 6.35 * MM,
                message: "条高低于 6.35 mm 时可能不易识读",
            }),
            ..BARCODE_HEIGHT
        },
        ParamDef {
            default: Some(DefaultValue::Number(0.375 * MM)),
            warning: Some(Warning {
                below: 0.25 * MM,
                message: "模块宽度小于 0.25 mm 时，打印后可能不易识读",
            }),
            ..MODULE_WIDTH
        },
        ParamDef {
            key: "extra.checkDigit",
            label: "加校验位",
            kind: ParamType::Bool,
            default: Some(DefaultValue::Bool(false)),
            help: Some("模 43 校验位，由扫描器核对"),
            ..BASE
        },
        PRINTER_DPI,
        SHOW_TEXT,
    ],
};

/// EAN-13、UPC-A 的条高和模块宽度（GS1 通用规范，80% 尺寸以上）。
const RETAIL_HEIGHT: ParamDef = ParamDef {
    default: Some(DefaultValue::Number(22.85 * MM)),
    warning: Some(Warning {
        below: 18.3 * MM,
        message: "条高低于 18.3 mm，可能不符合 GS1 的规定",
    }),
    ..BARCODE_HEIGHT
};

const RETAIL_MODULE: ParamDef = ParamDef {
    default: Some(DefaultValue::Number(0.33 * MM)),
    warning: Some(Warning {
        below: 0.264 * MM,
        message: "模块宽度小于 0.264 mm（标准尺寸的 80%），可能不符合 GS1 的规定",
    }),
    ..MODULE_WIDTH
};

/// EAN-13（《组件参数定义》4.6）。
pub const EAN13: ComponentDef = ComponentDef {
    kind: "ean13",
    name: "EAN-13",
    note: None,
    params: &[
        ParamDef {
            key: "content",
            label: "内容",
            default: Some(DefaultValue::Text("6901234567892")),
            required: true,
            max_chars: Some(13),
            template: true,
            format: Some(NumberFormat::Ean13),
            help: Some("12 位或 13 位数字；少写最后一位校验位时自动补上"),
            ..BASE
        },
        RETAIL_HEIGHT,
        RETAIL_MODULE,
        PRINTER_DPI,
        SHOW_TEXT,
    ],
};

/// UPC-A（《组件参数定义》4.6）。
pub const UPC_A: ComponentDef = ComponentDef {
    kind: "upca",
    name: "UPC-A",
    note: None,
    params: &[
        ParamDef {
            key: "content",
            label: "内容",
            default: Some(DefaultValue::Text("036000291452")),
            required: true,
            max_chars: Some(12),
            template: true,
            format: Some(NumberFormat::UpcA),
            help: Some("11 位或 12 位数字；少写最后一位校验位时自动补上"),
            ..BASE
        },
        RETAIL_HEIGHT,
        RETAIL_MODULE,
        PRINTER_DPI,
        SHOW_TEXT,
    ],
};

/// ITF-14（《组件参数定义》4.6）。
pub const ITF14: ComponentDef = ComponentDef {
    kind: "itf14",
    name: "ITF-14",
    note: None,
    params: &[
        ParamDef {
            key: "content",
            label: "内容",
            default: Some(DefaultValue::Text("15400141288763")),
            required: true,
            max_chars: Some(14),
            template: true,
            format: Some(NumberFormat::Itf14),
            help: Some("13 位或 14 位数字；少写最后一位校验位时自动补上"),
            ..BASE
        },
        ParamDef {
            default: Some(DefaultValue::Number(32.0 * MM)),
            warning: Some(Warning {
                below: 32.0 * MM,
                message: "ITF-14 条高建议不低于 32 mm",
            }),
            ..BARCODE_HEIGHT
        },
        ParamDef {
            default: Some(DefaultValue::Number(0.5 * MM)),
            warning: Some(Warning {
                below: 0.495 * MM,
                message: "ITF-14 模块宽度建议不小于 0.495 mm",
            }),
            ..MODULE_WIDTH
        },
        ParamDef {
            key: "extra.bearer",
            label: "保护框",
            kind: ParamType::Enum,
            default: Some(DefaultValue::Text("frame")),
            options: &[
                Choice {
                    value: "frame",
                    label: "四周",
                },
                Choice {
                    value: "topBottom",
                    label: "上下",
                },
                Choice {
                    value: "none",
                    label: "不要",
                },
            ],
            help: Some("保护框防止斜着扫时只读到一部分"),
            ..BASE
        },
        PRINTER_DPI,
        SHOW_TEXT,
    ],
};

/// Data Matrix（《组件参数定义》4.7）。
pub const DATA_MATRIX: ComponentDef = ComponentDef {
    kind: "datamatrix",
    name: "Data Matrix",
    note: None,
    params: &[
        ParamDef {
            key: "content",
            label: "内容",
            kind: ParamType::Text,
            default: Some(DefaultValue::Text("MAG-DM-0001")),
            required: true,
            max_bytes: Some(1555),
            controls: Some(Controls::AnyButNul),
            template: true,
            format: Some(NumberFormat::DataMatrix),
            ..BASE
        },
        ParamDef {
            default: Some(DefaultValue::Number(0.5 * MM)),
            warning: Some(Warning {
                below: 0.3 * MM,
                message: SMALL_MODULE,
            }),
            ..MODULE_SIZE
        },
        ParamDef {
            key: "extra.shape",
            label: "形状",
            kind: ParamType::Enum,
            default: Some(DefaultValue::Text("square")),
            options: &[
                Choice {
                    value: "square",
                    label: "正方形",
                },
                Choice {
                    value: "any",
                    label: "可以是长方形",
                },
            ],
            help: Some("可以是长方形时，内容少的会用更扁的长方形"),
            ..BASE
        },
        ParamDef {
            key: "extra.gs1",
            label: "GS1 模式",
            kind: ParamType::Bool,
            default: Some(DefaultValue::Bool(false)),
            help: Some("内容按 GS1 应用标识符编码，写成 (01)…(17)… 的样子"),
            ..BASE
        },
        PRINTER_DPI,
    ],
};

/// PDF417（《组件参数定义》4.7）。
pub const PDF417: ComponentDef = ComponentDef {
    kind: "pdf417",
    name: "PDF417",
    note: None,
    params: &[
        ParamDef {
            key: "content",
            label: "内容",
            kind: ParamType::Text,
            default: Some(DefaultValue::Text("MAG-PDF417-0001")),
            required: true,
            max_bytes: Some(1850),
            controls: Some(Controls::AnyButNul),
            template: true,
            ..BASE
        },
        ParamDef {
            label: "模块宽度",
            default: Some(DefaultValue::Number(0.33 * MM)),
            max: Some(5.0 * MM),
            warning: Some(Warning {
                below: 0.25 * MM,
                message: "模块宽度小于 0.25 mm 时，打印后可能不易识读",
            }),
            ..MODULE_SIZE
        },
        ParamDef {
            key: "extra.pdf417Ec",
            label: "纠错级别",
            kind: ParamType::Enum,
            default: Some(DefaultValue::Text("auto")),
            options: &[
                Choice {
                    value: "auto",
                    label: "自动",
                },
                Choice {
                    value: "0",
                    label: "0",
                },
                Choice {
                    value: "1",
                    label: "1",
                },
                Choice {
                    value: "2",
                    label: "2",
                },
                Choice {
                    value: "3",
                    label: "3",
                },
                Choice {
                    value: "4",
                    label: "4",
                },
                Choice {
                    value: "5",
                    label: "5",
                },
                Choice {
                    value: "6",
                    label: "6",
                },
                Choice {
                    value: "7",
                    label: "7",
                },
                Choice {
                    value: "8",
                    label: "8",
                },
            ],
            help: Some("级别越高越耐污损，条码也越大；自动时按内容多少选"),
            ..BASE
        },
        PRINTER_DPI,
    ],
};

/// 原型能置入的组件。
pub const COMPONENTS: &[ComponentDef] = &[
    TEXT,
    DATE,
    CHECKBOX,
    CODE128,
    QR,
    TEXT_STAMP,
    CONTAINER,
    BL_NO,
    AWB_NO,
    AMOUNT_WORDS,
    SERIAL,
    GS1_128,
    CODE39,
    EAN13,
    UPC_A,
    ITF14,
    DATA_MATRIX,
    PDF417,
];

/// `comp.place`、`comp.update` 的参数里可能出现的键。勾选框的附加参数整个放在 `checkbox` 里，
/// 后加的组件特有的参数整个放在 `extra` 里。
pub const WIRE_KEYS: &[&str] = &[
    "content",
    "size",
    "ecLevel",
    "color",
    "border",
    "dateFormat",
    "checkbox",
    "extra",
];

pub fn component(kind: &str) -> Option<&'static ComponentDef> {
    COMPONENTS.iter().find(|def| def.kind == kind)
}

/// 检查不通过时的说明，`{label}` 等换成参数的名字和范围。界面用同一套。
#[derive(Debug)]
pub struct Messages {
    pub required: &'static str,
    pub single_line: &'static str,
    pub control_chars: &'static str,
    pub nul: &'static str,
    pub ascii: &'static str,
    pub max_chars: &'static str,
    pub max_bytes: &'static str,
    pub number: &'static str,
    pub range: &'static str,
    pub greater: &'static str,
    pub at_least: &'static str,
    pub at_most: &'static str,
    pub max_of: &'static str,
    pub choice: &'static str,
    pub color: &'static str,
    pub date: &'static str,
    pub unknown: &'static str,
    pub container_no: &'static str,
    pub seal_no: &'static str,
    pub awb_no: &'static str,
    pub bl_no: &'static str,
    pub check_digit: &'static str,
    pub remainder_ten: &'static str,
    pub airline: &'static str,
    pub unknown_airline: &'static str,
    pub carrier: &'static str,
    pub quantity: &'static str,
    pub amount: &'static str,
    pub too_large: &'static str,
    pub no_cents: &'static str,
    pub singular_unit: &'static str,
    pub integer: &'static str,
    pub placeholder: &'static str,
    pub brace: &'static str,
    pub need_n: &'static str,
    /// 内容里写了列名占位符：文本、序号。`{names}` 是列名占位符，几个时用顿号隔开。
    pub from_table: &'static str,
    /// 同上，条码一类的组件：页面上画的是示例。
    pub from_table_sample: &'static str,
    pub gs1: &'static str,
    pub code39: &'static str,
    pub ean13: &'static str,
    pub upc_a: &'static str,
    pub itf14: &'static str,
    pub printer_dots: &'static str,
}

pub const MESSAGES: Messages = Messages {
    required: "{label}不能是空的",
    single_line: "{label}只能有一行，不能有换行、制表符这类控制字符",
    control_chars: "{label}含有无法显示的控制字符",
    nul: "{label}不能包含空字符（NUL）",
    ascii: "{label}只能是英文字母、数字和常见符号（ASCII 32–126）",
    max_chars: "{label}最多 {n} 个字",
    max_bytes: "{label}太长了，最多 {n} 个字节",
    number: "{label}要是数字",
    range: "{label}要在 {min}–{max}{unit} 之间",
    greater: "{label}要大于 {min}{unit}",
    at_least: "{label}不能小于 {min}{unit}",
    at_most: "{label}不能大于 {max}{unit}",
    max_of: "{label}不能超过{other}的 {percent}%",
    choice: "{label}只能是 {options}",
    color: "{label}要写成 #RRGGBB 的形式",
    date: "请选择有效的{label}",
    unknown: "{component}没有“{key}”这个参数",
    container_no: "{label}要是 3 位箱主代码、1 位类别识别码（U、J 或 Z）加 7 位数字，如 CSQU3054383",
    seal_no: "{label}要是 4–20 位字母或数字",
    awb_no: "{label}要是 3 位航司代码加 8 位序号，如 999-1234 5675",
    bl_no: "{label}要是 4–20 位字母或数字",
    check_digit: "校验位应为 {digit}，正确的{label}是 {number}",
    remainder_ten: "这个序号的校验余数是 10，校验位按 0 算；ISO 6346 建议不用这样的序号",
    airline: "航司：{name}",
    unknown_airline: "航司代码 {code} 不在内置列表里，请核对",
    carrier: "承运人：{name}",
    quantity: "数量要是正整数，如 20 或 1,200",
    amount: "金额要写成数字，最多两位小数，如 1,234.56",
    too_large: "整数部分最多 12 位（999,999,999,999）",
    no_cents: "日元没有小数位，请写整数",
    singular_unit: "数量是 1，自定义单位请写成单数",
    integer: "{label}要是整数",
    placeholder: "{label}里的 {text} 写得不对：花括号里写 n、N（序号，两边不加空格）或者表格的列名；花括号本身写成 {{、}}",
    brace: "{label}里有落单的花括号，花括号本身写成 {{、}}",
    need_n: "{label}里要有 {n}",
    from_table: "批量生成时，{names} 换成表格里这一列的内容",
    from_table_sample: "批量生成时，{names} 换成表格里这一列的内容；这里画的是示例",
    gs1: "{label}要写成括号里的应用标识符加数据，如 (00)123456789012345675",
    code39: "{label}只能写数字、大写字母和 - . 空格 $ / + %",
    ean13: "{label}要是 12 位或 13 位数字",
    upc_a: "{label}要是 11 位或 12 位数字",
    itf14: "{label}要是 13 位或 14 位数字",
    printer_dots: "按 {dpi} dpi 的打印机取整，{label}实际是 {value}（{dots} 个点）",
};

impl Messages {
    /// 生成 TypeScript 用：`(键, 模板)`，键是小驼峰。
    pub fn entries(&self) -> [(&'static str, &'static str); 43] {
        [
            ("required", self.required),
            ("singleLine", self.single_line),
            ("controlChars", self.control_chars),
            ("nul", self.nul),
            ("ascii", self.ascii),
            ("maxChars", self.max_chars),
            ("maxBytes", self.max_bytes),
            ("number", self.number),
            ("range", self.range),
            ("greater", self.greater),
            ("atLeast", self.at_least),
            ("atMost", self.at_most),
            ("maxOf", self.max_of),
            ("choice", self.choice),
            ("color", self.color),
            ("date", self.date),
            ("unknown", self.unknown),
            ("containerNo", self.container_no),
            ("sealNo", self.seal_no),
            ("awbNo", self.awb_no),
            ("blNo", self.bl_no),
            ("checkDigit", self.check_digit),
            ("remainderTen", self.remainder_ten),
            ("airline", self.airline),
            ("unknownAirline", self.unknown_airline),
            ("carrier", self.carrier),
            ("quantity", self.quantity),
            ("amount", self.amount),
            ("tooLarge", self.too_large),
            ("noCents", self.no_cents),
            ("singularUnit", self.singular_unit),
            ("integer", self.integer),
            ("placeholder", self.placeholder),
            ("brace", self.brace),
            ("needN", self.need_n),
            ("fromTable", self.from_table),
            ("fromTableSample", self.from_table_sample),
            ("gs1", self.gs1),
            ("code39", self.code39),
            ("ean13", self.ean13),
            ("upcA", self.upc_a),
            ("itf14", self.itf14),
            ("printerDots", self.printer_dots),
        ]
    }
}

/// 参数现在的值。
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Value<'a> {
    Str(&'a str),
    Number(f64),
    Bool(bool),
}

/// 参数的值，自己存着（`extra.*` 的参数这样存）。
#[derive(Debug, Clone, PartialEq)]
pub enum OwnedValue {
    Str(String),
    Number(f64),
    Bool(bool),
}

impl OwnedValue {
    pub fn as_value(&self) -> Value<'_> {
        match self {
            Self::Str(text) => Value::Str(text),
            Self::Number(number) => Value::Number(*number),
            Self::Bool(flag) => Value::Bool(*flag),
        }
    }

    /// 写进标记内容用的文字。
    pub fn to_mark(&self) -> String {
        match self {
            Self::Str(text) => text.clone(),
            Self::Number(number) => number.to_string(),
            Self::Bool(flag) => flag.to_string(),
        }
    }

    /// 从标记内容里的文字读回来，类型按参数定义；读不出时是 `None`。
    pub fn from_mark(param: &ParamDef, text: &str) -> Option<Self> {
        Some(match param.kind {
            ParamType::Number | ParamType::Length => Self::Number(text.parse().ok()?),
            ParamType::Bool => Self::Bool(text.parse().ok()?),
            _ => Self::Str(text.to_owned()),
        })
    }

    /// 参数定义里的默认值。
    pub fn default_of(param: &ParamDef) -> Option<Self> {
        Some(match param.default? {
            DefaultValue::Text(text) => Self::Str(text.to_owned()),
            DefaultValue::Number(number) => Self::Number(number),
            DefaultValue::Bool(flag) => Self::Bool(flag),
        })
    }
}

/// 哪个参数不对，`message` 可以直接显示给用户。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Problem {
    pub key: &'static str,
    pub message: String,
}

/// 提示的分量。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum AdviceLevel {
    /// 输入框标红，比如校验位不对（《货代业务规则》1.5）。
    Warning,
    /// 只写一行说明，比如承运人的名字、QR 码模块偏小。
    Note,
}

/// 能生成，但值得看一眼（《组件参数定义》2.4 的 warning）。不阻止生成和保存。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Advice {
    pub key: &'static str,
    pub level: AdviceLevel,
    pub message: String,
}

/// 按 [`MESSAGES`] 的模板填进参数。
fn fill(template: &str, args: &[(&str, &str)]) -> String {
    let mut out = template.to_owned();
    for (name, value) in args {
        out = out.replace(&format!("{{{name}}}"), value);
    }
    out
}

/// 显示用的数：最多 4 位小数，和 JavaScript 的 `String(Math.round(x * 1e4) / 1e4)` 写法一样。
pub fn format_number(value: f64) -> String {
    let rounded = (value * 10_000.0).round() / 10_000.0;
    format!("{}", rounded + 0.0)
}

/// 检查一种组件的参数。`given` 是调用方给了的键：[`WIRE_KEYS`] 里的，`extra` 里的每一项写成
/// `extra.键`；这种组件没有的报错，报在协议上那个键（`extra`）上。
/// `get(key)` 给出参数现在的值，`None` 表示按默认值。默认值本身都是合法的。
/// 数值按 f32 精度比较（引擎按 f32 存）。
pub fn check<'a>(
    def: &ComponentDef,
    given: &[&str],
    get: impl Fn(&str) -> Option<Value<'a>>,
) -> Result<(), Problem> {
    for &key in given {
        let known = def.params.iter().any(|param| {
            param.key == key
                || param
                    .key
                    .strip_prefix(key)
                    .is_some_and(|rest| rest.starts_with('.'))
        });
        if !known {
            let top = key.split('.').next().unwrap_or(key);
            return Err(Problem {
                // 调用方给的键都在 WIRE_KEYS 里（协议反序列化时不认识的键已经拒绝了）
                key: WIRE_KEYS
                    .iter()
                    .copied()
                    .find(|wire| *wire == top)
                    .unwrap_or("extra"),
                message: fill(MESSAGES.unknown, &[("component", def.name), ("key", key)]),
            });
        }
    }
    let number_of = |param: &ParamDef| match get(param.key) {
        Some(Value::Number(value)) => Some(value),
        Some(_) => None,
        None => def.number_default(param.key),
    };
    for param in def.params {
        let problem = |template: &str, args: &[(&str, &str)]| {
            let mut all = vec![("label", param.label)];
            all.extend_from_slice(args);
            Err(Problem {
                key: param.key,
                message: fill(template, &all),
            })
        };
        let value = get(param.key);
        match param.kind {
            ParamType::String
            | ParamType::Text
            | ParamType::Enum
            | ParamType::Color
            | ParamType::Date => {
                let text = match value {
                    Some(Value::Str(text)) => text,
                    Some(_) => return problem(MESSAGES.required, &[]),
                    None if param.default_today => continue,
                    None => match param.default {
                        Some(DefaultValue::Text(text)) => text,
                        _ => "",
                    },
                };
                // 必填只管显示出来的参数（比如选了“自定义”才显示的自定义单位）
                let required = param.required
                    && visible(def, param, &get)
                    && !param
                        .required_unless
                        .is_some_and(|condition| holds(def, &condition, &get));
                check_text(param, text, required).or_else(|template| match template {
                    Template::Plain(template) => problem(template, &[]),
                    Template::Count(template, n) => problem(template, &[("n", &n.to_string())]),
                    Template::Options => {
                        let options: Vec<&str> =
                            param.options.iter().map(|choice| choice.label).collect();
                        problem(MESSAGES.choice, &[("options", &options.join("、"))])
                    }
                })?;
                if param.template {
                    match template::check(text) {
                        // 缺列只在按表格换的时候出现，检查写法时不会有
                        Ok(()) | Err(TemplateError::Missing(_)) => {}
                        Err(TemplateError::Unknown(bad)) => {
                            return problem(MESSAGES.placeholder, &[("text", &bad)]);
                        }
                        Err(TemplateError::Stray) => return problem(MESSAGES.brace, &[]),
                    }
                }
                // 有列名占位符的，换上什么要到批量生成时才知道：条码的格式、校验位这时不查（序号的格式要有
                // {n} 是写法，照样查）
                if let Some(format) = param.format
                    && !text.trim().is_empty()
                    && !(format != NumberFormat::SerialFormat && has_column_names(param, text))
                {
                    // 可以写占位符的，条码的格式按 n = 1、N = 1 填好再查（批量生成时每张另外查）
                    let filled = if param.template {
                        template::fill(text, &Vars::default()).ok()
                    } else {
                        None
                    };
                    let subject = filled.as_deref().unwrap_or(text);
                    let mut args: Vec<(&str, String)> = Vec::new();
                    let (valid, template) = match format {
                        NumberFormat::ContainerNo => {
                            (ContainerNo::parse(text).is_some(), MESSAGES.container_no)
                        }
                        NumberFormat::SealNo => (freight::is_seal(text), MESSAGES.seal_no),
                        NumberFormat::AwbNo => (AwbNo::parse(text).is_some(), MESSAGES.awb_no),
                        NumberFormat::BlNo => (freight::parse_bl(text).is_some(), MESSAGES.bl_no),
                        NumberFormat::AmountWords => {
                            let setting = |key| match get(key) {
                                Some(Value::Str(text)) => text,
                                Some(_) => "",
                                None => def.text_default(key).unwrap_or(""),
                            };
                            match amount_figure_problem(
                                text,
                                setting("extra.mode"),
                                setting("extra.currency"),
                            ) {
                                Some(template) => (false, template),
                                None => (true, ""),
                            }
                        }
                        NumberFormat::SerialFormat => (template::uses(text).0, MESSAGES.need_n),
                        NumberFormat::Gs1 => (barcode::is_gs1(subject), MESSAGES.gs1),
                        NumberFormat::Code39 => (barcode::is_code39(subject), MESSAGES.code39),
                        NumberFormat::Ean13 | NumberFormat::UpcA | NumberFormat::Itf14 => {
                            let (length, template) = match format {
                                NumberFormat::Ean13 => (13, MESSAGES.ean13),
                                NumberFormat::UpcA => (12, MESSAGES.upc_a),
                                _ => (14, MESSAGES.itf14),
                            };
                            match barcode::check_gtin(subject, length) {
                                Ok(()) => (true, ""),
                                Err(GtinProblem::Format) => (false, template),
                                Err(GtinProblem::CheckDigit {
                                    expected,
                                    corrected,
                                }) => {
                                    args.push(("digit", expected.to_string()));
                                    args.push(("number", corrected));
                                    (false, MESSAGES.check_digit)
                                }
                            }
                        }
                        NumberFormat::DataMatrix => {
                            let gs1 = match get("extra.gs1") {
                                Some(Value::Bool(on)) => on,
                                _ => def.bool_default("extra.gs1").unwrap_or_default(),
                            };
                            (!gs1 || barcode::is_gs1(subject), MESSAGES.gs1)
                        }
                    };
                    if !valid {
                        let args: Vec<(&str, &str)> = args
                            .iter()
                            .map(|(key, value)| (*key, value.as_str()))
                            .collect();
                        return problem(template, &args);
                    }
                }
            }
            ParamType::Number | ParamType::Length => {
                let Some(number) = number_of(param) else {
                    return problem(MESSAGES.number, &[]);
                };
                let unit = param.unit.unwrap_or(Unit::Pt);
                let shown = |points: f64| format_number(points / unit.points());
                let unit_name = param
                    .unit
                    .map_or_else(String::new, |unit| format!(" {}", unit.name()));
                let value = number as f32;
                if !value.is_finite() {
                    return problem(MESSAGES.number, &[]);
                }
                if param.integer && number.fract() != 0.0 {
                    return problem(MESSAGES.integer, &[]);
                }
                let below = param.min.is_some_and(|min| {
                    if param.exclusive_min {
                        value <= min as f32
                    } else {
                        value < min as f32
                    }
                });
                let above = param.max.is_some_and(|max| value > max as f32);
                if below || above {
                    let min = param.min.map(shown).unwrap_or_default();
                    let max = param.max.map(shown).unwrap_or_default();
                    let args = [
                        ("min", min.as_str()),
                        ("max", max.as_str()),
                        ("unit", unit_name.as_str()),
                    ];
                    return match (param.min, param.max) {
                        (Some(_), Some(_)) if !param.exclusive_min => {
                            problem(MESSAGES.range, &args)
                        }
                        _ if below && param.exclusive_min => problem(MESSAGES.greater, &args),
                        _ if below => problem(MESSAGES.at_least, &args),
                        _ => problem(MESSAGES.at_most, &args),
                    };
                }
                if let Some(fraction) = param.max_of
                    && let Some(other) = def.param(fraction.key)
                    && let Some(limit) = number_of(other)
                    && value > limit as f32 * fraction.factor as f32
                {
                    let percent = format_number(fraction.factor * 100.0);
                    return problem(
                        MESSAGES.max_of,
                        &[("other", other.label), ("percent", &percent)],
                    );
                }
            }
            ParamType::Bool => {
                if matches!(value, Some(Value::Str(_) | Value::Number(_))) {
                    return problem(MESSAGES.required, &[]);
                }
            }
        }
    }
    Ok(())
}

/// 大写数量与金额的数值哪里不对：数量要是正整数，金额最多两位小数，日元没有小数。
fn amount_figure_problem(text: &str, mode: &str, currency: &str) -> Option<&'static str> {
    let figure = match amount_words::parse_figure(text) {
        Ok(figure) => figure,
        Err(FigureError::TooLarge) => return Some(MESSAGES.too_large),
        Err(FigureError::NotNumber) if mode == "qtyEn" => return Some(MESSAGES.quantity),
        Err(FigureError::NotNumber) => return Some(MESSAGES.amount),
    };
    match mode {
        "qtyEn" if figure.point || figure.integer == 0 => Some(MESSAGES.quantity),
        "amountEn"
            if figure.cents > 0
                && amount_words::currency(currency).is_some_and(|found| !found.cents) =>
        {
            Some(MESSAGES.no_cents)
        }
        _ => None,
    }
}

/// 参数现在显不显示（[`ParamDef::visible_when`]）；`get` 同 [`check`]。
pub fn visible<'a>(
    def: &ComponentDef,
    param: &ParamDef,
    get: impl Fn(&str) -> Option<Value<'a>>,
) -> bool {
    param
        .visible_when
        .is_none_or(|condition| holds(def, &condition, &get))
}

fn holds<'a>(
    def: &ComponentDef,
    condition: &Condition,
    get: &impl Fn(&str) -> Option<Value<'a>>,
) -> bool {
    let text = match get(condition.key) {
        Some(Value::Str(text)) => text,
        Some(_) => "",
        None => def.text_default(condition.key).unwrap_or(""),
    };
    (!condition.not_empty || !text.trim().is_empty())
        && condition.equals.is_none_or(|value| text == value)
        && condition.not.is_none_or(|value| text != value)
        && (!condition.positive
            || match get(condition.key) {
                Some(Value::Number(number)) => number > 0.0,
                Some(_) => false,
                None => def
                    .number_default(condition.key)
                    .is_some_and(|number| number > 0.0),
            })
        && condition.also.is_none_or(|also| holds(def, also, get))
}

/// 能生成、但值得看一眼的地方，按参数的顺序：校验位不对、承运人或航司是谁、数值低于建议值。
/// 不显示的参数不提示。参数要先通过 [`check`]；`get` 同 [`check`]。
pub fn advice<'a>(def: &ComponentDef, get: impl Fn(&str) -> Option<Value<'a>>) -> Vec<Advice> {
    let mut found = Vec::new();
    for param in def.params.iter().filter(|param| visible(def, param, &get)) {
        let mut add = |level, template: &str, args: &[(&str, &str)]| {
            let mut all = vec![("label", param.label)];
            all.extend_from_slice(args);
            found.push(Advice {
                key: param.key,
                level,
                message: fill(template, &all),
            });
        };
        let value = get(param.key);
        if let Some(warning) = param.warning {
            let number = match value {
                Some(Value::Number(number)) => Some(number),
                None => def.number_default(param.key),
                Some(_) => None,
            };
            if number.is_some_and(|number| (number as f32) < warning.below as f32) {
                add(AdviceLevel::Note, warning.message, &[]);
            }
        }
        if param.printer_dots {
            let number = match value {
                Some(Value::Number(number)) => Some(number),
                None => def.number_default(param.key),
                Some(_) => None,
            };
            let dpi = match get("extra.printerDpi") {
                Some(Value::Str(text)) => barcode::parse_dpi(text),
                Some(_) => None,
                None => def
                    .text_default("extra.printerDpi")
                    .and_then(barcode::parse_dpi),
            };
            if let (Some(number), Some(dpi)) = (number, dpi) {
                let unit = param.unit.unwrap_or(Unit::Pt);
                let snapped = barcode::printer_module(number, Some(dpi));
                let shown = format_number(snapped / unit.points());
                // 显示出来一样就不提示
                if shown != format_number(number / unit.points()) {
                    let value = format!("{shown} {}", unit.name());
                    let dots = format_number((snapped * f64::from(dpi) / 72.0).round());
                    add(
                        AdviceLevel::Note,
                        MESSAGES.printer_dots,
                        &[
                            ("dpi", &dpi.to_string()),
                            ("value", &value),
                            ("dots", &dots),
                        ],
                    );
                }
            }
        }
        let text = match value {
            Some(Value::Str(text)) => text,
            _ => def.text_default(param.key).unwrap_or(""),
        };
        // 写了列名占位符的：说一句到时换成什么，校验位一类的提示不给
        if has_column_names(param, text) {
            let names: Vec<String> = template::columns(text)
                .iter()
                .map(|name| format!("{{{name}}}"))
                .collect();
            let message = if matches!(def.kind, "text" | "serial") {
                MESSAGES.from_table
            } else {
                MESSAGES.from_table_sample
            };
            add(AdviceLevel::Note, message, &[("names", &names.join("、"))]);
            continue;
        }
        let Some(format) = param.format else { continue };
        match format {
            NumberFormat::ContainerNo => {
                let Some(number) = ContainerNo::parse(text) else {
                    continue;
                };
                if !number.is_valid() {
                    let digit = number.expected.to_string();
                    let corrected = number.corrected();
                    add(
                        AdviceLevel::Warning,
                        MESSAGES.check_digit,
                        &[("digit", &digit), ("number", &corrected)],
                    );
                } else if number.remainder_ten {
                    add(AdviceLevel::Note, MESSAGES.remainder_ten, &[]);
                }
            }
            NumberFormat::AwbNo => {
                let Some(number) = AwbNo::parse(text) else {
                    continue;
                };
                if !number.is_valid() {
                    let digit = number.expected.to_string();
                    let corrected = number.corrected("dashSpace");
                    add(
                        AdviceLevel::Warning,
                        MESSAGES.check_digit,
                        &[("digit", &digit), ("number", &corrected)],
                    );
                }
                match freight::airline(&number.prefix) {
                    Some(name) => add(AdviceLevel::Note, MESSAGES.airline, &[("name", name)]),
                    None => add(
                        AdviceLevel::Note,
                        MESSAGES.unknown_airline,
                        &[("code", &number.prefix)],
                    ),
                }
            }
            NumberFormat::BlNo => {
                if let Some(name) = freight::parse_bl(text).and_then(|n| freight::bl_carrier(&n)) {
                    add(AdviceLevel::Note, MESSAGES.carrier, &[("name", name)]);
                }
            }
            NumberFormat::AmountWords => {
                let setting = |key: &str| match get(key) {
                    Some(Value::Str(text)) => text,
                    Some(_) => "",
                    None => def.text_default(key).unwrap_or(""),
                };
                let custom = def.param("extra.customUnit");
                if let Some(custom) = custom
                    && setting("extra.mode") == "qtyEn"
                    && setting("extra.unit") == "custom"
                    && amount_words::parse_figure(text).is_ok_and(|figure| figure.integer == 1)
                {
                    found.push(Advice {
                        key: custom.key,
                        level: AdviceLevel::Note,
                        message: MESSAGES.singular_unit.to_owned(),
                    });
                }
            }
            NumberFormat::SealNo
            | NumberFormat::SerialFormat
            | NumberFormat::Gs1
            | NumberFormat::Code39
            | NumberFormat::Ean13
            | NumberFormat::UpcA
            | NumberFormat::Itf14
            | NumberFormat::DataMatrix => {}
        }
    }
    found
}

enum Template {
    Plain(&'static str),
    Count(&'static str, u32),
    Options,
}

/// 这个参数能写占位符，而且里面写了列名（`{列名}`）。
fn has_column_names(param: &ParamDef, text: &str) -> bool {
    param.template && template::has_columns(text)
}

fn check_text(param: &ParamDef, text: &str, required: bool) -> Result<(), Template> {
    match param.kind {
        ParamType::Enum => {
            return if param.options.iter().any(|choice| choice.value == text) {
                Ok(())
            } else {
                Err(Template::Options)
            };
        }
        ParamType::Color => {
            let hex = text.strip_prefix('#').unwrap_or("");
            return if hex.len() == 6 && hex.chars().all(|c| c.is_ascii_hexdigit()) {
                Ok(())
            } else {
                Err(Template::Plain(MESSAGES.color))
            };
        }
        ParamType::Date => {
            return if is_date(text) {
                Ok(())
            } else {
                Err(Template::Plain(MESSAGES.date))
            };
        }
        _ => {}
    }
    if required && text.trim().is_empty() {
        return Err(Template::Plain(MESSAGES.required));
    }
    let controls = param.controls.unwrap_or(if param.kind == ParamType::Text {
        Controls::Lines
    } else {
        Controls::None
    });
    match controls {
        Controls::None if text.chars().any(char::is_control) => {
            return Err(Template::Plain(MESSAGES.single_line));
        }
        Controls::Lines
            if text
                .chars()
                .any(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t')) =>
        {
            return Err(Template::Plain(MESSAGES.control_chars));
        }
        Controls::AnyButNul if text.contains('\0') => return Err(Template::Plain(MESSAGES.nul)),
        _ => {}
    }
    if param.charset == Some(Charset::Ascii) {
        // 有列名占位符时只看拿掉它们以后剩下的字：换上什么要到批量生成时才知道
        let literal = has_column_names(param, text)
            .then(|| template::literal_text(text))
            .flatten();
        let checked = literal.as_deref().unwrap_or(text);
        if !checked.chars().all(|c| (' '..='~').contains(&c)) {
            return Err(Template::Plain(MESSAGES.ascii));
        }
    }
    if let Some(max) = param.max_chars
        && text.chars().count() > max as usize
    {
        return Err(Template::Count(MESSAGES.max_chars, max));
    }
    if let Some(max) = param.max_bytes
        && text.len() > max as usize
    {
        return Err(Template::Count(MESSAGES.max_bytes, max));
    }
    Ok(())
}

/// `YYYY-MM-DD`，0001-01-01 到 9999-12-31 之间真有的一天。
pub fn is_date(text: &str) -> bool {
    let bytes = text.as_bytes();
    if bytes.len() != 10 || bytes[4] != b'-' || bytes[7] != b'-' {
        return false;
    }
    let number = |range: std::ops::Range<usize>| -> Option<u32> {
        let part = &text[range];
        part.bytes()
            .all(|b| b.is_ascii_digit())
            .then(|| part.parse().ok())
            .flatten()
    };
    let (Some(year), Some(month), Some(day)) = (number(0..4), number(5..7), number(8..10)) else {
        return false;
    };
    let leap = (year % 4 == 0 && year % 100 != 0) || year % 400 == 0;
    let days = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if leap => 29,
        2 => 28,
        _ => return false,
    };
    year > 0 && (1..=days).contains(&day)
}

#[cfg(test)]
mod tests {
    use std::fmt::Write as _;
    use std::path::PathBuf;

    use serde_json::Value as Json;

    use super::*;

    fn lookup<'a>(values: &'a Json, key: &str) -> Option<Value<'a>> {
        let mut node = values;
        for part in key.split('.') {
            node = node.get(part)?;
        }
        Some(match node {
            Json::String(text) => Value::Str(text),
            Json::Number(number) => Value::Number(number.as_f64()?),
            Json::Bool(flag) => Value::Bool(*flag),
            _ => return None,
        })
    }

    /// 给了哪些键：协议上的键，`extra` 里的每一项写成 `extra.键`。
    fn given(values: &Json) -> Vec<String> {
        let mut keys = Vec::new();
        for (key, value) in values.as_object().into_iter().flatten() {
            assert!(
                WIRE_KEYS.contains(&key.as_str()),
                "例子里的 {key} 不是协议里的键"
            );
            if key == "extra" {
                keys.extend(
                    value
                        .as_object()
                        .into_iter()
                        .flatten()
                        .map(|(inner, _)| format!("extra.{inner}")),
                );
            } else {
                keys.push(key.clone());
            }
        }
        keys
    }

    /// 界面和引擎共用的例子：同样的参数，两边的检查结果（出错的键和说明）一样；
    /// 写了 `advice` 的例子，两边给的提示（键、分量、说明）也一样。
    #[test]
    fn shared_cases_give_the_expected_problem() {
        let cases: Json =
            serde_json::from_str(include_str!("../../../tests/components/param-checks.json"))
                .unwrap();
        let cases = cases["cases"].as_array().unwrap();
        assert!(cases.len() > 20);
        for case in cases {
            let kind = case["kind"].as_str().unwrap();
            let def = component(kind).unwrap();
            let values = &case["values"];
            let keys = given(values);
            let keys: Vec<&str> = keys.iter().map(String::as_str).collect();
            let found = check(def, &keys, |key| lookup(values, key))
                .err()
                .map(|problem| (problem.key.to_owned(), problem.message));
            let expected = case["problem"].as_object().map(|problem| {
                (
                    problem["key"].as_str().unwrap().to_owned(),
                    problem["message"].as_str().unwrap().to_owned(),
                )
            });
            assert_eq!(found, expected, "{case}");
            if let Some(expected) = case.get("advice") {
                let advice: Vec<Json> = advice(def, |key| lookup(values, key))
                    .into_iter()
                    .map(|advice| {
                        serde_json::json!({
                            "key": advice.key,
                            "level": advice.level,
                            "message": advice.message,
                        })
                    })
                    .collect();
                assert_eq!(&Json::from(advice), expected, "{case}");
            }
        }
    }

    #[test]
    fn defaults_are_valid_and_every_parameter_is_reachable() {
        for def in COMPONENTS {
            assert_eq!(check(def, &[], |_| None), Ok(()), "{} 的默认值", def.kind);
            for param in def.params {
                let top = param.key.split('.').next().unwrap();
                assert!(WIRE_KEYS.contains(&top), "{}.{}", def.kind, param.key);
                assert!(
                    param.default.is_some() || param.default_today,
                    "{}.{} 没有默认值",
                    def.kind,
                    param.key
                );
                let mut condition = param.visible_when.as_ref();
                while let Some(current) = condition {
                    let other = def.param(current.key).unwrap();
                    for value in [current.equals, current.not].into_iter().flatten() {
                        assert!(
                            other.options.iter().any(|choice| choice.value == value),
                            "{}.{} 的显示条件",
                            def.kind,
                            param.key
                        );
                    }
                    condition = current.also;
                }
                if param.format.is_some() {
                    assert!(
                        matches!(param.kind, ParamType::String | ParamType::Text),
                        "{}.{}",
                        def.kind,
                        param.key
                    );
                }
                if let Some(fraction) = param.max_of {
                    assert!(def.number_default(fraction.key).is_some());
                }
                if let Some(Warning { below, .. }) = param.warning {
                    assert!(param.min.is_none_or(|min| below > min));
                }
            }
        }
    }

    #[test]
    fn dates_and_numbers_are_checked_like_the_interface_does() {
        assert!(is_date("2024-02-29"));
        assert!(!is_date("2023-02-29"));
        assert!(!is_date("0000-01-01"));
        assert!(!is_date("2024-1-01"));
        assert!(!is_date("２０２４-01-01"));
        assert_eq!(format_number(0.1 * MM / MM), "0.1");
        assert_eq!(format_number(200.0), "200");
        assert_eq!(format_number(-0.0), "0");
        assert_eq!(format_number(2.0 / 3.0), "0.6667");
    }

    /// ts-rs 导出类型的目录：仓库里由 `.cargo/config.toml` 指到 `packages/protocol/src/generated`。
    fn export_dir() -> PathBuf {
        std::env::var_os("TS_RS_EXPORT_DIR")
            .map_or_else(|| PathBuf::from("bindings"), PathBuf::from)
    }

    /// 和协议常量一样，`cargo test` 时把参数定义写成 TypeScript，界面按它生成参数区。
    #[test]
    fn export_component_defs() {
        let mut out = String::from(
            "// 本文件由 magpdf-components 的测试 export_component_defs 生成（cargo test -p magpdf-components），不要手工修改。\n\
             // 定义在 engine/magpdf-components/src/params.rs，人读版本是《组件参数定义》。\n\n",
        );
        out.push_str(TS_TYPES);
        out.push_str(
            "\n/** 原型能置入的组件和它们的参数。数值按 pt，`unit` 是界面上显示用的单位。 */\n",
        );
        writeln!(
            out,
            "export const COMPONENT_DEFS: readonly ComponentDef[] = {};\n",
            serde_json::to_string_pretty(COMPONENTS).unwrap()
        )
        .unwrap();
        writeln!(
            out,
            "/** 货代编号的对照表（《货代业务规则》第 1 节）：箱型代码、航司、承运人。 */\nexport const FREIGHT_TABLES = {} as const;\n",
            serde_json::to_string_pretty(&serde_json::json!({
                "sizeTypes": freight::SIZE_TYPES,
                "airlines": freight::AIRLINES,
                "carriers": freight::CARRIERS,
            }))
            .unwrap()
        )
        .unwrap();
        writeln!(
            out,
            "/** 大写数量与金额的对照表（《货代业务规则》第 4 节）：币种（`cents` 为 false 的没有小数位）、包装单位的单复数。 */\nexport const AMOUNT_TABLES = {} as const;\n",
            serde_json::to_string_pretty(&serde_json::json!({
                "currencies": amount_words::CURRENCIES,
                "packageUnits": amount_words::PACKAGE_UNITS,
            }))
            .unwrap()
        )
        .unwrap();
        out.push_str("/** 检查不通过时的说明，和引擎报的一样。 */\n");
        let messages: serde_json::Map<String, Json> = MESSAGES
            .entries()
            .into_iter()
            .map(|(key, template)| (key.to_owned(), Json::from(template)))
            .collect();
        writeln!(
            out,
            "export const PARAM_MESSAGES = {} as const;",
            serde_json::to_string_pretty(&messages).unwrap()
        )
        .unwrap();
        let dir = export_dir();
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("componentDefs.ts"), out).unwrap();
    }

    const TS_TYPES: &str = r"export type ParamType = 'string' | 'text' | 'number' | 'length' | 'enum' | 'bool' | 'color' | 'date';

export type NumberFormat =
  | 'containerNo'
  | 'sealNo'
  | 'awbNo'
  | 'blNo'
  | 'amountWords'
  | 'serialFormat'
  | 'gs1'
  | 'code39'
  | 'ean13'
  | 'upcA'
  | 'itf14'
  | 'dataMatrix';

export type AdviceLevel = 'warning' | 'note';

export interface Choice {
  readonly value: string;
  readonly label: string;
}

/** 显示条件：几条都满足才显示，`also` 是另一个也要满足的条件。 */
export interface VisibleWhen {
  readonly key: string;
  readonly notEmpty?: boolean;
  readonly equals?: string;
  readonly not?: string;
  /** 数值参数大于 0 */
  readonly positive?: boolean;
  readonly also?: VisibleWhen;
}

export interface ParamDef {
  readonly key: string;
  readonly label: string;
  readonly type: ParamType;
  readonly default?: string | number | boolean;
  readonly defaultToday?: boolean;
  readonly required?: boolean;
  /** 满足这个条件时 `required` 不算数。 */
  readonly requiredUnless?: VisibleWhen;
  readonly unit?: 'pt' | 'mm';
  readonly min?: number;
  readonly max?: number;
  readonly exclusiveMin?: boolean;
  /** 数值要是整数。 */
  readonly integer?: boolean;
  readonly maxOf?: { readonly key: string; readonly factor: number };
  readonly maxChars?: number;
  readonly maxBytes?: number;
  readonly controls?: 'none' | 'lines' | 'anyButNul';
  readonly charset?: 'ascii';
  /** 可以写占位符 `{n}`、`{N}`、`{列名}`（《组件参数定义》2.3）。 */
  readonly template?: boolean;
  readonly format?: NumberFormat;
  readonly options?: readonly Choice[];
  readonly presets?: readonly Choice[];
  readonly visibleWhen?: VisibleWhen;
  readonly help?: string;
  readonly warning?: { readonly below: number; readonly message: string };
  /** 条码的模块尺寸：按 `extra.printerDpi` 取整到打印机的整数个点。 */
  readonly printerDots?: boolean;
}

export interface ComponentDef {
  readonly kind: string;
  readonly name: string;
  readonly note?: string;
  readonly params: readonly ParamDef[];
}
";
}
