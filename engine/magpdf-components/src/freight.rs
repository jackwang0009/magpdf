//! 货代编号（《货代业务规则》第 1 节）：集装箱箱号的 ISO 6346 校验位、空运单号的模 7 校验位、提单号和封号的格式，
//! 以及箱型代码、航司代码、承运人 SCAC 代码三张对照表。
//!
//! 输入宽松、输出规整：大小写都认，空格和连字符先去掉再检查，生成时一律写成规整的样子。
//! 格式不对是错误；格式对、校验位不对只是提示，不阻止生成和保存（《货代业务规则》1.5）。
//! 界面在 `packages/editor/src/document/freight.ts` 里按同样的规则写了一份，两边都拿
//! `tests/components/param-checks.json` 核对；三张表由 `cargo test -p magpdf-components` 生成给界面。

use serde::Serialize;

/// 对照表的一项：代码和名字。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Entry {
    pub code: &'static str,
    pub name: &'static str,
}

/// 常用箱型的业务叫法和 ISO 6346 尺寸类型代码（《货代业务规则》1.1）。
pub const SIZE_TYPES: &[Entry] = &[
    Entry {
        code: "20GP",
        name: "22G1",
    },
    Entry {
        code: "40GP",
        name: "42G1",
    },
    Entry {
        code: "40HQ",
        name: "45G1",
    },
    Entry {
        code: "45HQ",
        name: "L5G1",
    },
    Entry {
        code: "20RF",
        name: "22R1",
    },
    Entry {
        code: "40RH",
        name: "45R1",
    },
    Entry {
        code: "20OT",
        name: "22U1",
    },
    Entry {
        code: "40OT",
        name: "42U1",
    },
    Entry {
        code: "20FR",
        name: "22P1",
    },
    Entry {
        code: "40FR",
        name: "42P1",
    },
    Entry {
        code: "20TK",
        name: "22T1",
    },
];

/// 常见航司的空运单号前缀（《货代业务规则》1.2，示例，以 IATA 公布的为准）。
pub const AIRLINES: &[Entry] = &[
    Entry {
        code: "001",
        name: "美国航空",
    },
    Entry {
        code: "006",
        name: "达美航空",
    },
    Entry {
        code: "016",
        name: "美国联合航空",
    },
    Entry {
        code: "020",
        name: "汉莎航空",
    },
    Entry {
        code: "057",
        name: "法国航空",
    },
    Entry {
        code: "074",
        name: "荷兰皇家航空",
    },
    Entry {
        code: "112",
        name: "中国货运航空",
    },
    Entry {
        code: "125",
        name: "英国航空",
    },
    Entry {
        code: "131",
        name: "日本航空",
    },
    Entry {
        code: "157",
        name: "卡塔尔航空",
    },
    Entry {
        code: "160",
        name: "国泰航空",
    },
    Entry {
        code: "172",
        name: "卢森堡货运航空",
    },
    Entry {
        code: "176",
        name: "阿联酋航空",
    },
    Entry {
        code: "180",
        name: "大韩航空",
    },
    Entry {
        code: "205",
        name: "全日空",
    },
    Entry {
        code: "235",
        name: "土耳其航空",
    },
    Entry {
        code: "297",
        name: "中华航空",
    },
    Entry {
        code: "618",
        name: "新加坡航空",
    },
    Entry {
        code: "695",
        name: "长荣航空",
    },
    Entry {
        code: "781",
        name: "中国东方航空",
    },
    Entry {
        code: "784",
        name: "中国南方航空",
    },
    Entry {
        code: "880",
        name: "海南航空",
    },
    Entry {
        code: "988",
        name: "韩亚航空",
    },
    Entry {
        code: "999",
        name: "中国国际航空",
    },
];

/// 常见船公司的 SCAC 代码（《货代业务规则》1.3，示例，以 NMFTA 的登记为准）。
pub const CARRIERS: &[Entry] = &[
    Entry {
        code: "MAEU",
        name: "Maersk",
    },
    Entry {
        code: "MSCU",
        name: "MSC",
    },
    Entry {
        code: "CMDU",
        name: "CMA CGM",
    },
    Entry {
        code: "COSU",
        name: "COSCO",
    },
    Entry {
        code: "EGLV",
        name: "Evergreen",
    },
    Entry {
        code: "ONEY",
        name: "ONE",
    },
    Entry {
        code: "HLCU",
        name: "Hapag-Lloyd",
    },
    Entry {
        code: "OOLU",
        name: "OOCL",
    },
    Entry {
        code: "YMLU",
        name: "Yang Ming",
    },
    Entry {
        code: "ZIMU",
        name: "ZIM",
    },
    Entry {
        code: "HDMU",
        name: "HMM",
    },
];

fn lookup(table: &[Entry], code: &str) -> Option<&'static str> {
    table
        .iter()
        .find(|entry| entry.code == code)
        .map(|entry| entry.name)
}

/// 箱型的 ISO 6346 尺寸类型代码；`other` 和表里没有的是 `None`。
pub fn iso_size_type(size_type: &str) -> Option<&'static str> {
    lookup(SIZE_TYPES, size_type)
}

pub fn airline(prefix: &str) -> Option<&'static str> {
    lookup(AIRLINES, prefix)
}

pub fn carrier(scac: &str) -> Option<&'static str> {
    lookup(CARRIERS, scac)
}

/// 去掉空格和连字符，字母转大写。
fn compact(text: &str) -> String {
    text.chars()
        .filter(|c| !matches!(c, ' ' | '-'))
        .map(|c| c.to_ascii_uppercase())
        .collect()
}

/// 规整之后的集装箱箱号。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContainerNo {
    /// 11 位，如 `CSQU3054383`。
    pub number: String,
    /// 按前 10 位算出来的校验位。
    pub expected: u8,
    /// 前 10 位除以 11 余 10，校验位按 0 算；ISO 6346 建议箱主不要用这样的序号。
    pub remainder_ten: bool,
}

impl ContainerNo {
    /// 3 位箱主代码、1 位类别识别码（`U`、`J`、`Z`）、6 位序号、1 位校验位。格式不对时是 `None`。
    pub fn parse(text: &str) -> Option<Self> {
        let number = compact(text);
        let bytes = number.as_bytes();
        let valid = bytes.len() == 11
            && bytes[..3].iter().all(u8::is_ascii_uppercase)
            && matches!(bytes[3], b'U' | b'J' | b'Z')
            && bytes[4..].iter().all(u8::is_ascii_digit);
        if !valid {
            return None;
        }
        let (expected, remainder_ten) = container_check_digit(&bytes[..10]);
        Some(Self {
            number,
            expected,
            remainder_ten,
        })
    }

    pub fn check_digit(&self) -> u8 {
        self.number.as_bytes()[10] - b'0'
    }

    pub fn is_valid(&self) -> bool {
        self.check_digit() == self.expected
    }

    /// 换上正确校验位的箱号。
    pub fn corrected(&self) -> String {
        format!("{}{}", &self.number[..10], self.expected)
    }
}

/// ISO 6346 的字母取值：从 10 起，跳过 11 的倍数（A=10、B=12……K=21、L=23……U=32、V=34……Z=38）。
fn letter_value(letter: u8) -> u32 {
    let n = u32::from(letter - b'A');
    10 + n + u32::from(n >= 1) + u32::from(n >= 11) + u32::from(n >= 21)
}

/// 前 10 位（4 个大写字母、6 个数字）的校验位，和余数是不是 10。
fn container_check_digit(first_ten: &[u8]) -> (u8, bool) {
    let sum: u32 = first_ten
        .iter()
        .enumerate()
        .map(|(i, &c)| {
            let value = if c.is_ascii_digit() {
                u32::from(c - b'0')
            } else {
                letter_value(c)
            };
            value << i
        })
        .sum();
    let remainder = sum % 11;
    ((remainder % 10) as u8, remainder == 10)
}

/// 规整之后的空运单号。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AwbNo {
    /// 3 位航司代码。
    pub prefix: String,
    /// 8 位序号，最后一位是校验位。
    pub serial: String,
    /// 序号前 7 位除以 7 的余数。
    pub expected: u8,
}

impl AwbNo {
    /// 11 位数字，空格和连字符可有可无。格式不对时是 `None`。
    pub fn parse(text: &str) -> Option<Self> {
        let digits = compact(text);
        if digits.len() != 11 || !digits.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        let seven: u32 = digits[3..10].parse().ok()?;
        Some(Self {
            prefix: digits[..3].to_owned(),
            serial: digits[3..].to_owned(),
            expected: (seven % 7) as u8,
        })
    }

    pub fn check_digit(&self) -> u8 {
        self.serial.as_bytes()[7] - b'0'
    }

    pub fn is_valid(&self) -> bool {
        self.check_digit() == self.expected
    }

    /// 按显示格式写：`dashSpace` 是 `999-1234 5675`，`dash` 是 `999-12345675`，`plain` 是 `99912345675`。
    pub fn display(&self, style: &str) -> String {
        match style {
            "dash" => format!("{}-{}", self.prefix, self.serial),
            "plain" => self.digits(),
            _ => format!(
                "{}-{} {}",
                self.prefix,
                &self.serial[..4],
                &self.serial[4..]
            ),
        }
    }

    /// 11 位数字，条码里用这个。
    pub fn digits(&self) -> String {
        format!("{}{}", self.prefix, self.serial)
    }

    /// 换上正确校验位、按 `style` 写出的单号。
    pub fn corrected(&self, style: &str) -> String {
        let serial = format!("{}{}", &self.serial[..7], self.expected);
        Self {
            serial,
            ..self.clone()
        }
        .display(style)
    }
}

/// 提单号：4–20 位大写字母或数字（空格去掉、字母转大写之后）。格式不对时是 `None`。
pub fn parse_bl(text: &str) -> Option<String> {
    let number: String = text
        .chars()
        .filter(|c| *c != ' ')
        .map(|c| c.to_ascii_uppercase())
        .collect();
    ((4..=20).contains(&number.len()) && number.bytes().all(|b| b.is_ascii_alphanumeric()))
        .then_some(number)
}

/// 提单号开头是常见承运人的 SCAC 代码时，承运人的名字。
pub fn bl_carrier(number: &str) -> Option<&'static str> {
    carrier(number.get(..4)?)
}

/// 封号：4–20 位字母或数字。
pub fn is_seal(text: &str) -> bool {
    (4..=20).contains(&text.len()) && text.bytes().all(|b| b.is_ascii_alphanumeric())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn container_example_from_the_rules() {
        // 《货代业务规则》1.1 的例子：CSQU305438 加权和 6185，除以 11 余 3
        let found = ContainerNo::parse("CSQU3054383").unwrap();
        assert_eq!(found.expected, 3);
        assert!(found.is_valid() && !found.remainder_ten);
        let typed = ContainerNo::parse("csqu 305438-3").unwrap();
        assert_eq!(typed.number, "CSQU3054383");
        let wrong = ContainerNo::parse("CSQU3054384").unwrap();
        assert!(!wrong.is_valid());
        assert_eq!(wrong.corrected(), "CSQU3054383");
    }

    #[test]
    fn letter_values_skip_multiples_of_eleven() {
        let values: Vec<u32> = (b'A'..=b'Z').map(letter_value).collect();
        assert_eq!(values[0], 10);
        assert_eq!(values[1], 12);
        assert_eq!(values[10], 21);
        assert_eq!(values[11], 23);
        assert_eq!(values[20], 32);
        assert_eq!(values[21], 34);
        assert_eq!(values[25], 38);
        assert!(values.iter().all(|v| v % 11 != 0));
    }

    #[test]
    fn container_format() {
        for bad in [
            "CSQU305438",
            "CSQU30543833",
            "CSQX3054383",
            "CS1U3054383",
            "CSQU30543A3",
            "",
        ] {
            assert_eq!(ContainerNo::parse(bad), None, "{bad}");
        }
        assert!(ContainerNo::parse("CSQJ3054383").is_some());
        assert!(ContainerNo::parse("CSQZ3054383").is_some());
    }

    #[test]
    fn remainder_ten_counts_as_zero() {
        // 找一个余数是 10 的序号：校验位按 0 算，同时标出来
        let ten = (0..1_000_000)
            .map(|serial| format!("CSQU{serial:06}0"))
            .find_map(|text| ContainerNo::parse(&text).filter(|found| found.remainder_ten))
            .unwrap();
        assert_eq!(ten.expected, 0);
        assert!(ten.is_valid());
    }

    #[test]
    fn awb_example_from_the_rules() {
        // 《货代业务规则》1.2：1234567 除以 7 余 5
        let found = AwbNo::parse("999-1234 5675").unwrap();
        assert_eq!(found.expected, 5);
        assert!(found.is_valid());
        assert_eq!(found.display("dashSpace"), "999-1234 5675");
        assert_eq!(found.display("dash"), "999-12345675");
        assert_eq!(found.display("plain"), "99912345675");
        assert_eq!(found.digits(), "99912345675");
        let wrong = AwbNo::parse("99912345670").unwrap();
        assert!(!wrong.is_valid());
        assert_eq!(wrong.corrected("dashSpace"), "999-1234 5675");
        for bad in ["999-1234567", "999-123456789", "999-1234 567A", ""] {
            assert_eq!(AwbNo::parse(bad), None, "{bad}");
        }
        assert_eq!(airline("999"), Some("中国国际航空"));
        assert_eq!(airline("123"), None);
    }

    #[test]
    fn bills_and_seals() {
        assert_eq!(parse_bl("maeu 123456789").as_deref(), Some("MAEU123456789"));
        assert_eq!(bl_carrier("MAEU123456789"), Some("Maersk"));
        assert_eq!(bl_carrier("XYZ1"), None);
        assert_eq!(parse_bl("AB1"), None);
        assert_eq!(parse_bl(&"A".repeat(21)), None);
        assert_eq!(parse_bl("BL-001"), None);
        assert!(is_seal("ML1234"));
        assert!(!is_seal("ML1"));
        assert!(!is_seal("ML-1234"));
        assert_eq!(iso_size_type("40HQ"), Some("45G1"));
        assert_eq!(iso_size_type("other"), None);
    }
}
