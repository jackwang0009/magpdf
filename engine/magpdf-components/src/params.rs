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
//! 不是《组件参数定义》第 4 节的正式键名。数值一律按 pt 存，`unit` 只决定界面上用什么单位显示。

use serde::Serialize;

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

/// 显示条件：`key` 这个参数去掉首尾空白后不是空的。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Condition {
    pub key: &'static str,
    pub not_empty: bool,
}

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
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unit: Option<Unit>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub min: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max: Option<f64>,
    /// `min` 本身不行，要大于它。
    #[serde(skip_serializing_if = "is_false")]
    pub exclusive_min: bool,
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
}

const BASE: ParamDef = ParamDef {
    key: "",
    label: "",
    kind: ParamType::String,
    default: None,
    default_today: false,
    required: false,
    unit: None,
    min: None,
    max: None,
    exclusive_min: false,
    max_of: None,
    max_chars: None,
    max_bytes: None,
    controls: None,
    charset: None,
    options: &[],
    presets: &[],
    visible_when: None,
    help: None,
    warning: None,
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
});

/// 文本。
pub const TEXT: ComponentDef = ComponentDef {
    kind: "text",
    name: "文本",
    note: Some("英文用标准字体 Helvetica（不嵌入）；有中文时嵌入系统字体，只嵌用到的字"),
    params: &[
        ParamDef {
            key: "content",
            label: "内容",
            default: Some(DefaultValue::Text("Text")),
            required: true,
            max_chars: Some(100),
            ..BASE
        },
        ParamDef {
            default: Some(DefaultValue::Number(12.0)),
            ..FONT_SIZE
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
    note: Some("模块宽度 1 pt（0.35 mm），不带可读文字"),
    params: &[
        ParamDef {
            key: "content",
            label: "内容",
            default: Some(DefaultValue::Text("SAMPLE-0001")),
            required: true,
            max_chars: Some(48),
            charset: Some(Charset::Ascii),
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

/// 原型能置入的组件，按组件面板里的顺序。
pub const COMPONENTS: &[ComponentDef] = &[TEXT, DATE, CHECKBOX, CODE128, QR, TEXT_STAMP];

/// `comp.place`、`comp.update` 的参数里可能出现的键。勾选框的附加参数整个放在 `checkbox` 里。
pub const WIRE_KEYS: &[&str] = &[
    "content",
    "size",
    "ecLevel",
    "color",
    "border",
    "dateFormat",
    "checkbox",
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
};

impl Messages {
    /// 生成 TypeScript 用：`(键, 模板)`，键是小驼峰。
    pub fn entries(&self) -> [(&'static str, &'static str); 17] {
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

/// 哪个参数不对，`message` 可以直接显示给用户。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Problem {
    pub key: &'static str,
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

/// 检查一种组件的参数。`given` 是调用方给了的键（[`WIRE_KEYS`] 里的），这种组件没有的报错；
/// `get(key)` 给出参数现在的值，`None` 表示按默认值。默认值本身都是合法的。
/// 数值按 f32 精度比较（引擎按 f32 存）。
pub fn check<'a>(
    def: &ComponentDef,
    given: &[&'static str],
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
            return Err(Problem {
                key,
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
                check_text(param, text).or_else(|template| match template {
                    Template::Plain(template) => problem(template, &[]),
                    Template::Count(template, n) => problem(template, &[("n", &n.to_string())]),
                    Template::Options => {
                        let options: Vec<&str> =
                            param.options.iter().map(|choice| choice.label).collect();
                        problem(MESSAGES.choice, &[("options", &options.join("、"))])
                    }
                })?;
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

enum Template {
    Plain(&'static str),
    Count(&'static str, u32),
    Options,
}

fn check_text(param: &ParamDef, text: &str) -> Result<(), Template> {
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
    if param.required && text.trim().is_empty() {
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
    if param.charset == Some(Charset::Ascii) && !text.chars().all(|c| (' '..='~').contains(&c)) {
        return Err(Template::Plain(MESSAGES.ascii));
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

    fn given(values: &Json) -> Vec<&'static str> {
        values
            .as_object()
            .into_iter()
            .flat_map(|map| map.keys())
            .map(|key| {
                *WIRE_KEYS
                    .iter()
                    .find(|wire| *wire == key)
                    .unwrap_or_else(|| panic!("例子里的 {key} 不是协议里的键"))
            })
            .collect()
    }

    /// 界面和引擎共用的例子：同样的参数，两边的检查结果（出错的键和说明）一样。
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
            let found = check(def, &given(values), |key| lookup(values, key))
                .err()
                .map(|problem| (problem.key.to_owned(), problem.message));
            let expected = case["problem"].as_object().map(|problem| {
                (
                    problem["key"].as_str().unwrap().to_owned(),
                    problem["message"].as_str().unwrap().to_owned(),
                )
            });
            assert_eq!(found, expected, "{case}");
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
                if let Some(condition) = param.visible_when {
                    assert!(def.param(condition.key).is_some());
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

export interface Choice {
  readonly value: string;
  readonly label: string;
}

export interface ParamDef {
  readonly key: string;
  readonly label: string;
  readonly type: ParamType;
  readonly default?: string | number | boolean;
  readonly defaultToday?: boolean;
  readonly required?: boolean;
  readonly unit?: 'pt' | 'mm';
  readonly min?: number;
  readonly max?: number;
  readonly exclusiveMin?: boolean;
  readonly maxOf?: { readonly key: string; readonly factor: number };
  readonly maxChars?: number;
  readonly maxBytes?: number;
  readonly controls?: 'none' | 'lines' | 'anyButNul';
  readonly charset?: 'ascii';
  readonly options?: readonly Choice[];
  readonly presets?: readonly Choice[];
  readonly visibleWhen?: { readonly key: string; readonly notEmpty: boolean };
  readonly help?: string;
  readonly warning?: { readonly below: number; readonly message: string };
}

export interface ComponentDef {
  readonly kind: string;
  readonly name: string;
  readonly note?: string;
  readonly params: readonly ParamDef[];
}
";
}
