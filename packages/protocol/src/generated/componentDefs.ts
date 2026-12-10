// 本文件由 magpdf-components 的测试 export_component_defs 生成（cargo test -p magpdf-components），不要手工修改。
// 定义在 engine/magpdf-components/src/params.rs，人读版本是《组件参数定义》。

export type ParamType = 'string' | 'text' | 'number' | 'length' | 'enum' | 'bool' | 'color' | 'date';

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
  }
];

/** 检查不通过时的说明，和引擎报的一样。 */
export const PARAM_MESSAGES = {
  "ascii": "{label}只能是英文字母、数字和常见符号（ASCII 32–126）",
  "atLeast": "{label}不能小于 {min}{unit}",
  "atMost": "{label}不能大于 {max}{unit}",
  "choice": "{label}只能是 {options}",
  "color": "{label}要写成 #RRGGBB 的形式",
  "controlChars": "{label}含有无法显示的控制字符",
  "date": "请选择有效的{label}",
  "greater": "{label}要大于 {min}{unit}",
  "maxBytes": "{label}太长了，最多 {n} 个字节",
  "maxChars": "{label}最多 {n} 个字",
  "maxOf": "{label}不能超过{other}的 {percent}%",
  "nul": "{label}不能包含空字符（NUL）",
  "number": "{label}要是数字",
  "range": "{label}要在 {min}–{max}{unit} 之间",
  "required": "{label}不能是空的",
  "singleLine": "{label}只能有一行，不能有换行、制表符这类控制字符",
  "unknown": "{component}没有“{key}”这个参数"
} as const;
