// 本文件由 magpdf-components 的测试 export_component_defs 生成（cargo test -p magpdf-components），不要手工修改。
// 定义在 engine/magpdf-components/src/params.rs，人读版本是《组件参数定义》。

export type ParamType = 'string' | 'text' | 'number' | 'length' | 'enum' | 'bool' | 'color' | 'date';

export type NumberFormat = 'containerNo' | 'sealNo' | 'awbNo' | 'blNo';

export type AdviceLevel = 'warning' | 'note';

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
  readonly format?: NumberFormat;
  readonly options?: readonly Choice[];
  readonly presets?: readonly Choice[];
  readonly visibleWhen?: {
    readonly key: string;
    readonly notEmpty?: boolean;
    readonly equals?: string;
    readonly not?: string;
  };
  readonly help?: string;
  readonly warning?: { readonly below: number; readonly message: string };
}

export interface ComponentDef {
  readonly kind: string;
  readonly name: string;
  readonly note?: string;
  readonly params: readonly ParamDef[];
}

/** 原型能置入的组件和它们的参数。数值按 pt，`unit` 是界面上显示用的单位。 */
export const COMPONENT_DEFS: readonly ComponentDef[] = [
  {
    "kind": "text",
    "name": "文本",
    "note": "英文用标准字体 Helvetica（不嵌入）；有中文时嵌入系统字体，只嵌用到的字",
    "params": [
      {
        "key": "content",
        "label": "内容",
        "type": "string",
        "default": "Text",
        "required": true,
        "maxChars": 100
      },
      {
        "key": "size",
        "label": "字号",
        "type": "number",
        "default": 12.0,
        "unit": "pt",
        "min": 4.0,
        "max": 200.0
      }
    ]
  },
  {
    "kind": "date",
    "name": "日期",
    "params": [
      {
        "key": "content",
        "label": "日期",
        "type": "date",
        "defaultToday": true,
        "required": true
      },
      {
        "key": "dateFormat",
        "label": "格式",
        "type": "enum",
        "default": "YYYY-MM-DD",
        "options": [
          {
            "value": "YYYY-MM-DD",
            "label": "YYYY-MM-DD"
          },
          {
            "value": "MMM. DD, YYYY",
            "label": "MMM. DD, YYYY"
          },
          {
            "value": "DD MMM YYYY",
            "label": "DD MMM YYYY"
          },
          {
            "value": "DD/MM/YYYY",
            "label": "DD/MM/YYYY"
          },
          {
            "value": "MM/DD/YYYY",
            "label": "MM/DD/YYYY"
          },
          {
            "value": "YYYY年M月D日",
            "label": "YYYY年M月D日"
          }
        ]
      },
      {
        "key": "size",
        "label": "字号",
        "type": "number",
        "default": 12.0,
        "unit": "pt",
        "min": 4.0,
        "max": 200.0
      }
    ]
  },
  {
    "kind": "checkbox",
    "name": "勾选框",
    "params": [
      {
        "key": "checkbox.state",
        "label": "状态",
        "type": "enum",
        "default": "empty",
        "options": [
          {
            "value": "empty",
            "label": "空框"
          },
          {
            "value": "check",
            "label": "打勾"
          },
          {
            "value": "cross",
            "label": "打叉"
          }
        ]
      },
      {
        "key": "content",
        "label": "说明",
        "type": "string",
        "default": "",
        "maxChars": 100,
        "help": "方框旁边的文字，可以不填"
      },
      {
        "key": "checkbox.labelSide",
        "label": "位置",
        "type": "enum",
        "default": "right",
        "options": [
          {
            "value": "left",
            "label": "方框左侧"
          },
          {
            "value": "right",
            "label": "方框右侧"
          }
        ],
        "visibleWhen": {
          "key": "content",
          "notEmpty": true
        }
      },
      {
        "key": "size",
        "label": "边长",
        "type": "length",
        "default": 9.921259842519685,
        "unit": "mm",
        "min": 5.669291338582678,
        "max": 28.34645669291339
      },
      {
        "key": "checkbox.lineWidth",
        "label": "线宽",
        "type": "length",
        "default": 0.7086614173228347,
        "unit": "mm",
        "min": 0.0,
        "exclusiveMin": true,
        "maxOf": {
          "key": "size",
          "factor": 0.25
        }
      },
      {
        "key": "checkbox.fontSize",
        "label": "字号",
        "type": "number",
        "default": 8.0,
        "unit": "pt",
        "min": 4.0,
        "max": 200.0,
        "visibleWhen": {
          "key": "content",
          "notEmpty": true
        }
      },
      {
        "key": "color",
        "label": "颜色",
        "type": "color",
        "default": "#000000"
      }
    ]
  },
  {
    "kind": "code128",
    "name": "Code 128",
    "note": "模块宽度 1 pt（0.35 mm），不带可读文字",
    "params": [
      {
        "key": "content",
        "label": "内容",
        "type": "string",
        "default": "SAMPLE-0001",
        "required": true,
        "maxChars": 48,
        "charset": "ascii"
      },
      {
        "key": "size",
        "label": "条高",
        "type": "length",
        "default": 36.0,
        "unit": "pt",
        "min": 10.0,
        "max": 300.0
      }
    ]
  },
  {
    "kind": "qr",
    "name": "QR 码",
    "params": [
      {
        "key": "content",
        "label": "内容",
        "type": "text",
        "default": "SAMPLE-QR-0001",
        "required": true,
        "maxBytes": 7089,
        "controls": "anyButNul"
      },
      {
        "key": "size",
        "label": "模块尺寸",
        "type": "length",
        "default": 1.4173228346456694,
        "unit": "mm",
        "min": 0.2834645669291339,
        "max": 28.34645669291339,
        "warning": {
          "below": 0.8503937007874016,
          "message": "模块小于 0.3 mm 时，打印后可能不易识读"
        }
      },
      {
        "key": "ecLevel",
        "label": "纠错等级",
        "type": "enum",
        "default": "M",
        "options": [
          {
            "value": "L",
            "label": "L"
          },
          {
            "value": "M",
            "label": "M"
          },
          {
            "value": "Q",
            "label": "Q"
          },
          {
            "value": "H",
            "label": "H"
          }
        ],
        "help": "L、M、Q、H 依次能容忍约 7%、15%、25%、30% 的污损；越高码越大"
      }
    ]
  },
  {
    "kind": "textstamp",
    "name": "文字章",
    "params": [
      {
        "key": "content",
        "label": "内容",
        "type": "text",
        "default": "TELEX RELEASED",
        "required": true,
        "maxChars": 100,
        "presets": [
          {
            "value": "TELEX RELEASED",
            "label": "电放"
          },
          {
            "value": "SURRENDERED",
            "label": "正本已交回"
          },
          {
            "value": "ORIGINAL",
            "label": "正本"
          },
          {
            "value": "COPY",
            "label": "副本"
          },
          {
            "value": "NON-NEGOTIABLE",
            "label": "不可转让"
          },
          {
            "value": "FREIGHT PREPAID",
            "label": "运费预付"
          },
          {
            "value": "FREIGHT COLLECT",
            "label": "运费到付"
          },
          {
            "value": "SHIPPED ON BOARD",
            "label": "已装船"
          },
          {
            "value": "SHIPPER'S LOAD, COUNT AND SEAL",
            "label": "托运人自行装箱"
          }
        ]
      },
      {
        "key": "size",
        "label": "字号",
        "type": "number",
        "default": 16.0,
        "unit": "pt",
        "min": 4.0,
        "max": 200.0
      },
      {
        "key": "color",
        "label": "颜色",
        "type": "color",
        "default": "#c62828"
      },
      {
        "key": "border",
        "label": "边框",
        "type": "enum",
        "default": "double",
        "options": [
          {
            "value": "none",
            "label": "无边框"
          },
          {
            "value": "single",
            "label": "单线"
          },
          {
            "value": "double",
            "label": "双线"
          },
          {
            "value": "rounded",
            "label": "圆角"
          }
        ]
      }
    ]
  },
  {
    "kind": "container",
    "name": "箱号",
    "note": "箱号按 ISO 6346 检查校验位，不对时提示，不阻止生成",
    "params": [
      {
        "key": "content",
        "label": "箱号",
        "type": "string",
        "default": "CSQU3054383",
        "required": true,
        "maxChars": 20,
        "format": "containerNo"
      },
      {
        "key": "extra.sealNo",
        "label": "封号",
        "type": "string",
        "default": "",
        "maxChars": 20,
        "format": "sealNo",
        "help": "可以不填"
      },
      {
        "key": "extra.sizeType",
        "label": "箱型",
        "type": "enum",
        "default": "40HQ",
        "options": [
          {
            "value": "20GP",
            "label": "20GP"
          },
          {
            "value": "40GP",
            "label": "40GP"
          },
          {
            "value": "40HQ",
            "label": "40HQ"
          },
          {
            "value": "45HQ",
            "label": "45HQ"
          },
          {
            "value": "20RF",
            "label": "20RF"
          },
          {
            "value": "40RH",
            "label": "40RH"
          },
          {
            "value": "20OT",
            "label": "20OT"
          },
          {
            "value": "40OT",
            "label": "40OT"
          },
          {
            "value": "20FR",
            "label": "20FR"
          },
          {
            "value": "40FR",
            "label": "40FR"
          },
          {
            "value": "20TK",
            "label": "20TK"
          },
          {
            "value": "other",
            "label": "其他（不写箱型）"
          }
        ]
      },
      {
        "key": "extra.showIsoCode",
        "label": "写箱型代码",
        "type": "bool",
        "default": false,
        "visibleWhen": {
          "key": "extra.sizeType",
          "not": "other"
        },
        "help": "写 ISO 6346 的尺寸类型代码，比如 40HQ 写成 45G1"
      },
      {
        "key": "extra.layout",
        "label": "版式",
        "type": "enum",
        "default": "labeled",
        "options": [
          {
            "value": "labeled",
            "label": "带标签（CNTR NO.: …）"
          },
          {
            "value": "inline",
            "label": "一行（箱号/封号/箱型）"
          },
          {
            "value": "stacked",
            "label": "分行"
          }
        ]
      },
      {
        "key": "size",
        "label": "字号",
        "type": "number",
        "default": 10.0,
        "unit": "pt",
        "min": 4.0,
        "max": 200.0
      },
      {
        "key": "color",
        "label": "颜色",
        "type": "color",
        "default": "#000000"
      },
      {
        "key": "extra.barcode",
        "label": "条码",
        "type": "enum",
        "default": "none",
        "options": [
          {
            "value": "none",
            "label": "不加条码"
          },
          {
            "value": "code128",
            "label": "Code 128"
          }
        ],
        "help": "条码里是 11 位箱号"
      },
      {
        "key": "extra.barHeight",
        "label": "条高",
        "type": "length",
        "default": 28.34645669291339,
        "unit": "mm",
        "min": 14.173228346456694,
        "max": 283.46456692913387,
        "visibleWhen": {
          "key": "extra.barcode",
          "equals": "code128"
        },
        "warning": {
          "below": 18.0,
          "message": "条高低于 6.35 mm 时，扫描枪可能读不出"
        }
      }
    ]
  },
  {
    "kind": "blno",
    "name": "提单号",
    "note": "提单号没有通用的校验位，只检查格式；开头是常见承运人的 SCAC 代码时显示承运人",
    "params": [
      {
        "key": "content",
        "label": "提单号",
        "type": "string",
        "default": "MAEU123456789",
        "required": true,
        "maxChars": 30,
        "format": "blNo"
      },
      {
        "key": "extra.label",
        "label": "前缀文字",
        "type": "string",
        "default": "B/L NO.",
        "maxChars": 30,
        "presets": [
          {
            "value": "B/L NO.",
            "label": "B/L NO."
          },
          {
            "value": "MB/L NO.",
            "label": "MB/L NO."
          },
          {
            "value": "HB/L NO.",
            "label": "HB/L NO."
          }
        ],
        "help": "写在编号前面，可以清空"
      },
      {
        "key": "size",
        "label": "字号",
        "type": "number",
        "default": 10.0,
        "unit": "pt",
        "min": 4.0,
        "max": 200.0
      },
      {
        "key": "color",
        "label": "颜色",
        "type": "color",
        "default": "#000000"
      },
      {
        "key": "extra.barcode",
        "label": "条码",
        "type": "enum",
        "default": "none",
        "options": [
          {
            "value": "none",
            "label": "不加条码"
          },
          {
            "value": "code128",
            "label": "Code 128"
          },
          {
            "value": "qr",
            "label": "QR 码"
          }
        ],
        "help": "QR 码的模块是 0.5 mm，纠错等级 M"
      },
      {
        "key": "extra.barHeight",
        "label": "条高",
        "type": "length",
        "default": 28.34645669291339,
        "unit": "mm",
        "min": 14.173228346456694,
        "max": 283.46456692913387,
        "visibleWhen": {
          "key": "extra.barcode",
          "equals": "code128"
        },
        "warning": {
          "below": 18.0,
          "message": "条高低于 6.35 mm 时，扫描枪可能读不出"
        }
      }
    ]
  },
  {
    "kind": "awb",
    "name": "运单号",
    "note": "序号的第 8 位是校验位（前 7 位除以 7 的余数），不对时提示，不阻止生成",
    "params": [
      {
        "key": "content",
        "label": "空运单号",
        "type": "string",
        "default": "999-1234 5675",
        "required": true,
        "maxChars": 20,
        "format": "awbNo",
        "help": "3 位航司代码加 8 位序号，空格和连字符可有可无"
      },
      {
        "key": "extra.display",
        "label": "写法",
        "type": "enum",
        "default": "dashSpace",
        "options": [
          {
            "value": "dashSpace",
            "label": "999-1234 5675"
          },
          {
            "value": "dash",
            "label": "999-12345675"
          },
          {
            "value": "plain",
            "label": "99912345675"
          }
        ]
      },
      {
        "key": "extra.label",
        "label": "前缀文字",
        "type": "string",
        "default": "MAWB NO.",
        "maxChars": 30,
        "presets": [
          {
            "value": "MAWB NO.",
            "label": "主单（MAWB NO.）"
          },
          {
            "value": "HAWB NO.",
            "label": "分单（HAWB NO.）"
          }
        ],
        "help": "写在编号前面，可以清空"
      },
      {
        "key": "size",
        "label": "字号",
        "type": "number",
        "default": 10.0,
        "unit": "pt",
        "min": 4.0,
        "max": 200.0
      },
      {
        "key": "color",
        "label": "颜色",
        "type": "color",
        "default": "#000000"
      },
      {
        "key": "extra.barcode",
        "label": "条码",
        "type": "enum",
        "default": "none",
        "options": [
          {
            "value": "none",
            "label": "不加条码"
          },
          {
            "value": "code128",
            "label": "Code 128"
          }
        ],
        "help": "条码里是 11 位数字，不含连字符"
      },
      {
        "key": "extra.barHeight",
        "label": "条高",
        "type": "length",
        "default": 28.34645669291339,
        "unit": "mm",
        "min": 14.173228346456694,
        "max": 283.46456692913387,
        "visibleWhen": {
          "key": "extra.barcode",
          "equals": "code128"
        },
        "warning": {
          "below": 18.0,
          "message": "条高低于 6.35 mm 时，扫描枪可能读不出"
        }
      }
    ]
  }
];

/** 货代编号的对照表（《货代业务规则》第 1 节）：箱型代码、航司、承运人。 */
export const FREIGHT_TABLES = {
  "airlines": [
    {
      "code": "001",
      "name": "美国航空"
    },
    {
      "code": "006",
      "name": "达美航空"
    },
    {
      "code": "016",
      "name": "美国联合航空"
    },
    {
      "code": "020",
      "name": "汉莎航空"
    },
    {
      "code": "057",
      "name": "法国航空"
    },
    {
      "code": "074",
      "name": "荷兰皇家航空"
    },
    {
      "code": "112",
      "name": "中国货运航空"
    },
    {
      "code": "125",
      "name": "英国航空"
    },
    {
      "code": "131",
      "name": "日本航空"
    },
    {
      "code": "157",
      "name": "卡塔尔航空"
    },
    {
      "code": "160",
      "name": "国泰航空"
    },
    {
      "code": "172",
      "name": "卢森堡货运航空"
    },
    {
      "code": "176",
      "name": "阿联酋航空"
    },
    {
      "code": "180",
      "name": "大韩航空"
    },
    {
      "code": "205",
      "name": "全日空"
    },
    {
      "code": "235",
      "name": "土耳其航空"
    },
    {
      "code": "297",
      "name": "中华航空"
    },
    {
      "code": "618",
      "name": "新加坡航空"
    },
    {
      "code": "695",
      "name": "长荣航空"
    },
    {
      "code": "781",
      "name": "中国东方航空"
    },
    {
      "code": "784",
      "name": "中国南方航空"
    },
    {
      "code": "880",
      "name": "海南航空"
    },
    {
      "code": "988",
      "name": "韩亚航空"
    },
    {
      "code": "999",
      "name": "中国国际航空"
    }
  ],
  "carriers": [
    {
      "code": "MAEU",
      "name": "Maersk"
    },
    {
      "code": "MSCU",
      "name": "MSC"
    },
    {
      "code": "CMDU",
      "name": "CMA CGM"
    },
    {
      "code": "COSU",
      "name": "COSCO"
    },
    {
      "code": "EGLV",
      "name": "Evergreen"
    },
    {
      "code": "ONEY",
      "name": "ONE"
    },
    {
      "code": "HLCU",
      "name": "Hapag-Lloyd"
    },
    {
      "code": "OOLU",
      "name": "OOCL"
    },
    {
      "code": "YMLU",
      "name": "Yang Ming"
    },
    {
      "code": "ZIMU",
      "name": "ZIM"
    },
    {
      "code": "HDMU",
      "name": "HMM"
    }
  ],
  "sizeTypes": [
    {
      "code": "20GP",
      "name": "22G1"
    },
    {
      "code": "40GP",
      "name": "42G1"
    },
    {
      "code": "40HQ",
      "name": "45G1"
    },
    {
      "code": "45HQ",
      "name": "L5G1"
    },
    {
      "code": "20RF",
      "name": "22R1"
    },
    {
      "code": "40RH",
      "name": "45R1"
    },
    {
      "code": "20OT",
      "name": "22U1"
    },
    {
      "code": "40OT",
      "name": "42U1"
    },
    {
      "code": "20FR",
      "name": "22P1"
    },
    {
      "code": "40FR",
      "name": "42P1"
    },
    {
      "code": "20TK",
      "name": "22T1"
    }
  ]
} as const;

/** 检查不通过时的说明，和引擎报的一样。 */
export const PARAM_MESSAGES = {
  "airline": "航司：{name}",
  "ascii": "{label}只能是英文字母、数字和常见符号（ASCII 32–126）",
  "atLeast": "{label}不能小于 {min}{unit}",
  "atMost": "{label}不能大于 {max}{unit}",
  "awbNo": "{label}要是 3 位航司代码加 8 位序号，如 999-1234 5675",
  "blNo": "{label}要是 4–20 位字母或数字",
  "carrier": "承运人：{name}",
  "checkDigit": "校验位应为 {digit}，正确的{label}是 {number}",
  "choice": "{label}只能是 {options}",
  "color": "{label}要写成 #RRGGBB 的形式",
  "containerNo": "{label}要是 3 位箱主代码、1 位类别识别码（U、J 或 Z）加 7 位数字，如 CSQU3054383",
  "controlChars": "{label}含有无法显示的控制字符",
  "date": "请选择有效的{label}",
  "greater": "{label}要大于 {min}{unit}",
  "maxBytes": "{label}太长了，最多 {n} 个字节",
  "maxChars": "{label}最多 {n} 个字",
  "maxOf": "{label}不能超过{other}的 {percent}%",
  "nul": "{label}不能包含空字符（NUL）",
  "number": "{label}要是数字",
  "range": "{label}要在 {min}–{max}{unit} 之间",
  "remainderTen": "这个序号的校验余数是 10，校验位按 0 算；ISO 6346 建议不用这样的序号",
  "required": "{label}不能是空的",
  "sealNo": "{label}要是 4–20 位字母或数字",
  "singleLine": "{label}只能有一行，不能有换行、制表符这类控制字符",
  "unknown": "{component}没有“{key}”这个参数",
  "unknownAirline": "航司代码 {code} 不在内置列表里，请核对"
} as const;
