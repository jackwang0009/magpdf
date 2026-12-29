// 本文件由 magpdf-components 的测试 export_component_defs 生成（cargo test -p magpdf-components），不要手工修改。
// 定义在 engine/magpdf-components/src/params.rs，人读版本是《组件参数定义》。

export type ParamType = 'string' | 'text' | 'number' | 'length' | 'enum' | 'bool' | 'color' | 'date';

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

/** 原型能置入的组件和它们的参数。数值按 pt，`unit` 是界面上显示用的单位。 */
export const COMPONENT_DEFS: readonly ComponentDef[] = [
  {
    "kind": "text",
    "name": "文本",
    "note": "按 Enter 换行。字体不选（自动）时，全是英文的行用标准字体 Helvetica（不嵌入），有中文的行共用一份系统字体，只嵌用到的字；选了字体就整段用它，里面没有的字换一款字体写，并提示换了哪些字",
    "params": [
      {
        "key": "content",
        "label": "内容",
        "type": "text",
        "default": "Text",
        "required": true,
        "requiredUnless": {
          "key": "extra.boxWidth",
          "positive": true
        },
        "maxChars": 500,
        "template": true
      },
      {
        "key": "size",
        "label": "字号",
        "type": "number",
        "default": 12.0,
        "unit": "pt",
        "min": 4.0,
        "max": 200.0
      },
      {
        "key": "extra.font",
        "label": "字体",
        "type": "string",
        "default": "",
        "maxChars": 100,
        "help": "系统里字体的名字，如 Arial、宋体；不填用自动字体"
      },
      {
        "key": "extra.bold",
        "label": "粗体",
        "type": "bool",
        "default": false,
        "help": "选了字体而它没有粗体时生成不了，不做假粗体"
      },
      {
        "key": "extra.italic",
        "label": "斜体",
        "type": "bool",
        "default": false,
        "help": "选了字体而它没有斜体时生成不了，不做假斜体"
      },
      {
        "key": "color",
        "label": "颜色",
        "type": "color",
        "default": "#000000"
      },
      {
        "key": "extra.align",
        "label": "对齐",
        "type": "enum",
        "default": "left",
        "options": [
          {
            "value": "left",
            "label": "靠左"
          },
          {
            "value": "center",
            "label": "居中"
          },
          {
            "value": "right",
            "label": "靠右"
          }
        ],
        "help": "多行时各行按最长的一行对齐"
      },
      {
        "key": "extra.lineHeight",
        "label": "行距",
        "type": "number",
        "default": 1.2,
        "min": 0.8,
        "max": 3.0,
        "help": "上下两行基线的距离是字号的几倍，多行时才起作用"
      },
      {
        "key": "extra.tracking",
        "label": "字距",
        "type": "number",
        "default": 0.0,
        "min": -200.0,
        "max": 500.0,
        "integer": true,
        "help": "字与字之间多空出多少，单位是字号的千分之一；负数是挤紧"
      },
      {
        "key": "extra.indent",
        "label": "首行缩进",
        "type": "length",
        "default": 0.0,
        "unit": "mm",
        "min": 0.0,
        "max": 283.46456692913387,
        "help": "每一段的第一行往右缩进多少，按 Enter 分段；自动换行的下一行不缩进"
      },
      {
        "key": "extra.boxWidth",
        "label": "框宽",
        "type": "length",
        "default": 0.0,
        "unit": "mm",
        "min": 0.0,
        "max": 14400.000000000002,
        "help": "文字放在这么宽的框里，到边自动换行；0 表示没有框"
      },
      {
        "key": "extra.boxHeight",
        "label": "框高",
        "type": "length",
        "default": 0.0,
        "unit": "mm",
        "min": 0.0,
        "max": 14400.000000000002,
        "visibleWhen": {
          "key": "extra.boxWidth",
          "positive": true
        },
        "help": "0 表示不限高"
      },
      {
        "key": "extra.overflow",
        "label": "超出框时",
        "type": "enum",
        "default": "none",
        "options": [
          {
            "value": "none",
            "label": "不处理"
          },
          {
            "value": "shrink",
            "label": "缩小字号"
          },
          {
            "value": "warn",
            "label": "只提醒"
          }
        ],
        "visibleWhen": {
          "key": "extra.boxWidth",
          "positive": true
        },
        "help": "缩小字号：逐级缩小到放得下，最小缩到“最小字号”"
      },
      {
        "key": "extra.minSize",
        "label": "最小字号",
        "type": "number",
        "default": 6.0,
        "unit": "pt",
        "min": 1.0,
        "max": 72.0,
        "visibleWhen": {
          "key": "extra.overflow",
          "equals": "shrink",
          "also": {
            "key": "extra.boxWidth",
            "positive": true
          }
        }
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
    "note": "模块宽度 1 pt（0.35 mm），可读文字默认不显示",
    "params": [
      {
        "key": "content",
        "label": "内容",
        "type": "string",
        "default": "SAMPLE-0001",
        "required": true,
        "maxChars": 48,
        "charset": "ascii",
        "template": true
      },
      {
        "key": "size",
        "label": "条高",
        "type": "length",
        "default": 36.0,
        "unit": "pt",
        "min": 10.0,
        "max": 300.0
      },
      {
        "key": "extra.showText",
        "label": "显示可读文字",
        "type": "bool",
        "default": false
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
        "controls": "anyButNul",
        "template": true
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
  },
  {
    "kind": "amountwords",
    "name": "大写数量与金额",
    "params": [
      {
        "key": "extra.mode",
        "label": "类型",
        "type": "enum",
        "default": "qtyEn",
        "options": [
          {
            "value": "qtyEn",
            "label": "英文数量"
          },
          {
            "value": "amountEn",
            "label": "英文金额"
          },
          {
            "value": "amountCny",
            "label": "人民币大写"
          }
        ],
        "help": "SAY TOTAL TWENTY (20) CARTONS ONLY. / SAY U.S. DOLLARS … ONLY. / 人民币壹万贰仟元整"
      },
      {
        "key": "content",
        "label": "数值",
        "type": "string",
        "default": "20",
        "required": true,
        "maxChars": 30,
        "format": "amountWords",
        "help": "可以带千位分隔符，如 1,234.56；数量写正整数"
      },
      {
        "key": "extra.unit",
        "label": "单位",
        "type": "enum",
        "default": "CARTONS",
        "options": [
          {
            "value": "CARTONS",
            "label": "CARTONS"
          },
          {
            "value": "PACKAGES",
            "label": "PACKAGES"
          },
          {
            "value": "PALLETS",
            "label": "PALLETS"
          },
          {
            "value": "CASES",
            "label": "CASES"
          },
          {
            "value": "BAGS",
            "label": "BAGS"
          },
          {
            "value": "ROLLS",
            "label": "ROLLS"
          },
          {
            "value": "PIECES",
            "label": "PIECES"
          },
          {
            "value": "DRUMS",
            "label": "DRUMS"
          },
          {
            "value": "CRATES",
            "label": "CRATES"
          },
          {
            "value": "custom",
            "label": "自定义"
          }
        ],
        "visibleWhen": {
          "key": "extra.mode",
          "equals": "qtyEn"
        },
        "help": "数量是 1 时自动用单数"
      },
      {
        "key": "extra.customUnit",
        "label": "自定义单位",
        "type": "string",
        "default": "",
        "required": true,
        "maxChars": 30,
        "visibleWhen": {
          "key": "extra.unit",
          "equals": "custom",
          "also": {
            "key": "extra.mode",
            "equals": "qtyEn"
          }
        },
        "help": "写复数形式，如 SKIDS"
      },
      {
        "key": "extra.currency",
        "label": "币种",
        "type": "enum",
        "default": "USD",
        "options": [
          {
            "value": "USD",
            "label": "USD"
          },
          {
            "value": "EUR",
            "label": "EUR"
          },
          {
            "value": "GBP",
            "label": "GBP"
          },
          {
            "value": "JPY",
            "label": "JPY"
          },
          {
            "value": "HKD",
            "label": "HKD"
          },
          {
            "value": "CNY",
            "label": "CNY"
          }
        ],
        "visibleWhen": {
          "key": "extra.mode",
          "equals": "amountEn"
        }
      },
      {
        "key": "extra.opening",
        "label": "开头",
        "type": "enum",
        "default": "auto",
        "options": [
          {
            "value": "auto",
            "label": "自动"
          },
          {
            "value": "say",
            "label": "SAY"
          },
          {
            "value": "sayTotal",
            "label": "SAY TOTAL"
          }
        ],
        "visibleWhen": {
          "key": "extra.mode",
          "not": "amountCny"
        },
        "help": "自动：数量写 SAY TOTAL，金额写 SAY"
      },
      {
        "key": "extra.showFigure",
        "label": "括号里写数字",
        "type": "bool",
        "default": true,
        "visibleWhen": {
          "key": "extra.mode",
          "equals": "qtyEn"
        },
        "help": "如 TWENTY (20) CARTONS"
      },
      {
        "key": "extra.centsStyle",
        "label": "分的写法",
        "type": "enum",
        "default": "words",
        "options": [
          {
            "value": "words",
            "label": "AND CENTS FIFTY-SIX"
          },
          {
            "value": "fraction",
            "label": "AND 56/100"
          }
        ],
        "visibleWhen": {
          "key": "extra.mode",
          "equals": "amountEn"
        }
      },
      {
        "key": "extra.hyphen",
        "label": "二十以上加连字符",
        "type": "bool",
        "default": true,
        "visibleWhen": {
          "key": "extra.mode",
          "not": "amountCny"
        },
        "help": "THIRTY-FOUR 或 THIRTY FOUR"
      },
      {
        "key": "extra.britishAnd",
        "label": "英式写法（加 AND）",
        "type": "bool",
        "default": false,
        "visibleWhen": {
          "key": "extra.mode",
          "not": "amountCny"
        },
        "help": "ONE HUNDRED AND FIVE"
      },
      {
        "key": "extra.cnyPrefix",
        "label": "前面加“人民币”",
        "type": "bool",
        "default": true,
        "visibleWhen": {
          "key": "extra.mode",
          "equals": "amountCny"
        }
      },
      {
        "key": "extra.cnyEnding",
        "label": "结尾用字",
        "type": "enum",
        "default": "整",
        "options": [
          {
            "value": "整",
            "label": "整"
          },
          {
            "value": "正",
            "label": "正"
          }
        ],
        "visibleWhen": {
          "key": "extra.mode",
          "equals": "amountCny"
        },
        "help": "到“元”为止时写在最后"
      },
      {
        "key": "extra.maxWidth",
        "label": "行宽",
        "type": "length",
        "default": 0.0,
        "unit": "mm",
        "min": 0.0,
        "max": 1417.3228346456694,
        "help": "超过这个宽度时换行，英文在词之间，中文在字之间；0 表示不换行"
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
      }
    ]
  },
  {
    "kind": "serial",
    "name": "序号",
    "note": "批量生成时第 k 张（从 0 数）的序号是起始值 + k × 步长；编辑时按预览序号显示",
    "params": [
      {
        "key": "content",
        "label": "格式",
        "type": "string",
        "default": "C/NO. {n}/{N}",
        "required": true,
        "maxChars": 60,
        "template": true,
        "format": "serialFormat",
        "presets": [
          {
            "value": "C/NO. {n}/{N}",
            "label": "C/NO. {n}/{N}"
          },
          {
            "value": "{n} OF {N}",
            "label": "{n} OF {N}"
          },
          {
            "value": "{n}/{N}",
            "label": "{n}/{N}"
          },
          {
            "value": "NO. {n}",
            "label": "NO. {n}"
          }
        ],
        "help": "{n} 是序号，{N} 是总数；花括号本身写成 {{、}}"
      },
      {
        "key": "extra.start",
        "label": "起始值",
        "type": "number",
        "default": 1.0,
        "min": 0.0,
        "max": 99999999.0,
        "integer": true
      },
      {
        "key": "extra.step",
        "label": "步长",
        "type": "number",
        "default": 1.0,
        "min": 1.0,
        "max": 9999.0,
        "integer": true
      },
      {
        "key": "extra.pad",
        "label": "补零位数",
        "type": "number",
        "default": 0.0,
        "min": 0.0,
        "max": 8.0,
        "integer": true,
        "help": "3 表示 001；只补序号，总数不补"
      },
      {
        "key": "extra.total",
        "label": "总数",
        "type": "number",
        "default": 1.0,
        "min": 1.0,
        "max": 10000.0,
        "integer": true,
        "help": "批量生成时换成批量对话框里填的总数"
      },
      {
        "key": "extra.preview",
        "label": "预览序号",
        "type": "number",
        "default": 1.0,
        "min": 0.0,
        "max": 99999999.0,
        "integer": true,
        "help": "只影响编辑时的显示"
      },
      {
        "key": "size",
        "label": "字号",
        "type": "number",
        "default": 12.0,
        "unit": "pt",
        "min": 4.0,
        "max": 200.0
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
    "kind": "gs1128",
    "name": "GS1-128",
    "note": "应用标识符写在圆括号里；SSCC、GTIN 的校验位要写对",
    "params": [
      {
        "key": "content",
        "label": "内容",
        "type": "string",
        "default": "(00)123456789012345675",
        "required": true,
        "maxChars": 100,
        "template": true,
        "format": "gs1",
        "help": "一段或几段“(应用标识符)数据”，如 (00)123456789012345675"
      },
      {
        "key": "size",
        "label": "条高",
        "type": "length",
        "default": 90.70866141732284,
        "unit": "mm",
        "min": 8.503937007874017,
        "max": 566.9291338582677,
        "warning": {
          "below": 90.70866141732284,
          "message": "物流标签上的 GS1-128 条高建议不低于 32 mm"
        }
      },
      {
        "key": "extra.moduleWidth",
        "label": "模块宽度",
        "type": "length",
        "default": 1.4173228346456694,
        "unit": "mm",
        "min": 0.2834645669291339,
        "max": 5.669291338582678,
        "warning": {
          "below": 1.4031496062992128,
          "message": "物流标签上的 GS1-128 模块宽度建议不小于 0.495 mm"
        },
        "printerDots": true
      },
      {
        "key": "extra.printerDpi",
        "label": "打印机分辨率",
        "type": "enum",
        "default": "203",
        "options": [
          {
            "value": "203",
            "label": "203 dpi"
          },
          {
            "value": "300",
            "label": "300 dpi"
          },
          {
            "value": "600",
            "label": "600 dpi"
          },
          {
            "value": "none",
            "label": "不取整"
          }
        ],
        "help": "模块尺寸取整到打印机的整数个点，打出来每根条一样宽；不知道时选 203 dpi"
      },
      {
        "key": "extra.showText",
        "label": "显示可读文字",
        "type": "bool",
        "default": true
      }
    ]
  },
  {
    "kind": "code39",
    "name": "Code 39",
    "params": [
      {
        "key": "content",
        "label": "内容",
        "type": "string",
        "default": "MAG-0001",
        "required": true,
        "maxChars": 60,
        "template": true,
        "format": "code39",
        "help": "$ / + % 后面接字母时，开了 Full ASCII 的扫描器会读成别的字符"
      },
      {
        "key": "size",
        "label": "条高",
        "type": "length",
        "default": 34.01574803149607,
        "unit": "mm",
        "min": 8.503937007874017,
        "max": 566.9291338582677,
        "warning": {
          "below": 18.0,
          "message": "条高低于 6.35 mm 时可能不易识读"
        }
      },
      {
        "key": "extra.moduleWidth",
        "label": "模块宽度",
        "type": "length",
        "default": 1.062992125984252,
        "unit": "mm",
        "min": 0.2834645669291339,
        "max": 5.669291338582678,
        "warning": {
          "below": 0.7086614173228347,
          "message": "模块宽度小于 0.25 mm 时，打印后可能不易识读"
        },
        "printerDots": true
      },
      {
        "key": "extra.checkDigit",
        "label": "加校验位",
        "type": "bool",
        "default": false,
        "help": "模 43 校验位，由扫描器核对"
      },
      {
        "key": "extra.printerDpi",
        "label": "打印机分辨率",
        "type": "enum",
        "default": "203",
        "options": [
          {
            "value": "203",
            "label": "203 dpi"
          },
          {
            "value": "300",
            "label": "300 dpi"
          },
          {
            "value": "600",
            "label": "600 dpi"
          },
          {
            "value": "none",
            "label": "不取整"
          }
        ],
        "help": "模块尺寸取整到打印机的整数个点，打出来每根条一样宽；不知道时选 203 dpi"
      },
      {
        "key": "extra.showText",
        "label": "显示可读文字",
        "type": "bool",
        "default": true
      }
    ]
  },
  {
    "kind": "ean13",
    "name": "EAN-13",
    "params": [
      {
        "key": "content",
        "label": "内容",
        "type": "string",
        "default": "6901234567892",
        "required": true,
        "maxChars": 13,
        "template": true,
        "format": "ean13",
        "help": "12 位或 13 位数字；少写最后一位校验位时自动补上"
      },
      {
        "key": "size",
        "label": "条高",
        "type": "length",
        "default": 64.7716535433071,
        "unit": "mm",
        "min": 8.503937007874017,
        "max": 566.9291338582677,
        "warning": {
          "below": 51.8740157480315,
          "message": "条高低于 18.3 mm，可能不符合 GS1 的规定"
        }
      },
      {
        "key": "extra.moduleWidth",
        "label": "模块宽度",
        "type": "length",
        "default": 0.9354330708661419,
        "unit": "mm",
        "min": 0.2834645669291339,
        "max": 5.669291338582678,
        "warning": {
          "below": 0.7483464566929136,
          "message": "模块宽度小于 0.264 mm（标准尺寸的 80%），可能不符合 GS1 的规定"
        },
        "printerDots": true
      },
      {
        "key": "extra.printerDpi",
        "label": "打印机分辨率",
        "type": "enum",
        "default": "203",
        "options": [
          {
            "value": "203",
            "label": "203 dpi"
          },
          {
            "value": "300",
            "label": "300 dpi"
          },
          {
            "value": "600",
            "label": "600 dpi"
          },
          {
            "value": "none",
            "label": "不取整"
          }
        ],
        "help": "模块尺寸取整到打印机的整数个点，打出来每根条一样宽；不知道时选 203 dpi"
      },
      {
        "key": "extra.showText",
        "label": "显示可读文字",
        "type": "bool",
        "default": true
      }
    ]
  },
  {
    "kind": "upca",
    "name": "UPC-A",
    "params": [
      {
        "key": "content",
        "label": "内容",
        "type": "string",
        "default": "036000291452",
        "required": true,
        "maxChars": 12,
        "template": true,
        "format": "upcA",
        "help": "11 位或 12 位数字；少写最后一位校验位时自动补上"
      },
      {
        "key": "size",
        "label": "条高",
        "type": "length",
        "default": 64.7716535433071,
        "unit": "mm",
        "min": 8.503937007874017,
        "max": 566.9291338582677,
        "warning": {
          "below": 51.8740157480315,
          "message": "条高低于 18.3 mm，可能不符合 GS1 的规定"
        }
      },
      {
        "key": "extra.moduleWidth",
        "label": "模块宽度",
        "type": "length",
        "default": 0.9354330708661419,
        "unit": "mm",
        "min": 0.2834645669291339,
        "max": 5.669291338582678,
        "warning": {
          "below": 0.7483464566929136,
          "message": "模块宽度小于 0.264 mm（标准尺寸的 80%），可能不符合 GS1 的规定"
        },
        "printerDots": true
      },
      {
        "key": "extra.printerDpi",
        "label": "打印机分辨率",
        "type": "enum",
        "default": "203",
        "options": [
          {
            "value": "203",
            "label": "203 dpi"
          },
          {
            "value": "300",
            "label": "300 dpi"
          },
          {
            "value": "600",
            "label": "600 dpi"
          },
          {
            "value": "none",
            "label": "不取整"
          }
        ],
        "help": "模块尺寸取整到打印机的整数个点，打出来每根条一样宽；不知道时选 203 dpi"
      },
      {
        "key": "extra.showText",
        "label": "显示可读文字",
        "type": "bool",
        "default": true
      }
    ]
  },
  {
    "kind": "itf14",
    "name": "ITF-14",
    "params": [
      {
        "key": "content",
        "label": "内容",
        "type": "string",
        "default": "15400141288763",
        "required": true,
        "maxChars": 14,
        "template": true,
        "format": "itf14",
        "help": "13 位或 14 位数字；少写最后一位校验位时自动补上"
      },
      {
        "key": "size",
        "label": "条高",
        "type": "length",
        "default": 90.70866141732284,
        "unit": "mm",
        "min": 8.503937007874017,
        "max": 566.9291338582677,
        "warning": {
          "below": 90.70866141732284,
          "message": "ITF-14 条高建议不低于 32 mm"
        }
      },
      {
        "key": "extra.moduleWidth",
        "label": "模块宽度",
        "type": "length",
        "default": 1.4173228346456694,
        "unit": "mm",
        "min": 0.2834645669291339,
        "max": 5.669291338582678,
        "warning": {
          "below": 1.4031496062992128,
          "message": "ITF-14 模块宽度建议不小于 0.495 mm"
        },
        "printerDots": true
      },
      {
        "key": "extra.bearer",
        "label": "保护框",
        "type": "enum",
        "default": "frame",
        "options": [
          {
            "value": "frame",
            "label": "四周"
          },
          {
            "value": "topBottom",
            "label": "上下"
          },
          {
            "value": "none",
            "label": "不要"
          }
        ],
        "help": "保护框防止斜着扫时只读到一部分"
      },
      {
        "key": "extra.printerDpi",
        "label": "打印机分辨率",
        "type": "enum",
        "default": "203",
        "options": [
          {
            "value": "203",
            "label": "203 dpi"
          },
          {
            "value": "300",
            "label": "300 dpi"
          },
          {
            "value": "600",
            "label": "600 dpi"
          },
          {
            "value": "none",
            "label": "不取整"
          }
        ],
        "help": "模块尺寸取整到打印机的整数个点，打出来每根条一样宽；不知道时选 203 dpi"
      },
      {
        "key": "extra.showText",
        "label": "显示可读文字",
        "type": "bool",
        "default": true
      }
    ]
  },
  {
    "kind": "datamatrix",
    "name": "Data Matrix",
    "params": [
      {
        "key": "content",
        "label": "内容",
        "type": "text",
        "default": "MAG-DM-0001",
        "required": true,
        "maxBytes": 1555,
        "controls": "anyButNul",
        "template": true,
        "format": "dataMatrix"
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
        },
        "printerDots": true
      },
      {
        "key": "extra.shape",
        "label": "形状",
        "type": "enum",
        "default": "square",
        "options": [
          {
            "value": "square",
            "label": "正方形"
          },
          {
            "value": "any",
            "label": "可以是长方形"
          }
        ],
        "help": "可以是长方形时，内容少的会用更扁的长方形"
      },
      {
        "key": "extra.gs1",
        "label": "GS1 模式",
        "type": "bool",
        "default": false,
        "help": "内容按 GS1 应用标识符编码，写成 (01)…(17)… 的样子"
      },
      {
        "key": "extra.printerDpi",
        "label": "打印机分辨率",
        "type": "enum",
        "default": "203",
        "options": [
          {
            "value": "203",
            "label": "203 dpi"
          },
          {
            "value": "300",
            "label": "300 dpi"
          },
          {
            "value": "600",
            "label": "600 dpi"
          },
          {
            "value": "none",
            "label": "不取整"
          }
        ],
        "help": "模块尺寸取整到打印机的整数个点，打出来每根条一样宽；不知道时选 203 dpi"
      }
    ]
  },
  {
    "kind": "pdf417",
    "name": "PDF417",
    "params": [
      {
        "key": "content",
        "label": "内容",
        "type": "text",
        "default": "MAG-PDF417-0001",
        "required": true,
        "maxBytes": 1850,
        "controls": "anyButNul",
        "template": true
      },
      {
        "key": "size",
        "label": "模块宽度",
        "type": "length",
        "default": 0.9354330708661419,
        "unit": "mm",
        "min": 0.2834645669291339,
        "max": 14.173228346456694,
        "warning": {
          "below": 0.7086614173228347,
          "message": "模块宽度小于 0.25 mm 时，打印后可能不易识读"
        },
        "printerDots": true
      },
      {
        "key": "extra.pdf417Ec",
        "label": "纠错级别",
        "type": "enum",
        "default": "auto",
        "options": [
          {
            "value": "auto",
            "label": "自动"
          },
          {
            "value": "0",
            "label": "0"
          },
          {
            "value": "1",
            "label": "1"
          },
          {
            "value": "2",
            "label": "2"
          },
          {
            "value": "3",
            "label": "3"
          },
          {
            "value": "4",
            "label": "4"
          },
          {
            "value": "5",
            "label": "5"
          },
          {
            "value": "6",
            "label": "6"
          },
          {
            "value": "7",
            "label": "7"
          },
          {
            "value": "8",
            "label": "8"
          }
        ],
        "help": "级别越高越耐污损，条码也越大；自动时按内容多少选"
      },
      {
        "key": "extra.printerDpi",
        "label": "打印机分辨率",
        "type": "enum",
        "default": "203",
        "options": [
          {
            "value": "203",
            "label": "203 dpi"
          },
          {
            "value": "300",
            "label": "300 dpi"
          },
          {
            "value": "600",
            "label": "600 dpi"
          },
          {
            "value": "none",
            "label": "不取整"
          }
        ],
        "help": "模块尺寸取整到打印机的整数个点，打出来每根条一样宽；不知道时选 203 dpi"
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

/** 大写数量与金额的对照表（《货代业务规则》第 4 节）：币种（`cents` 为 false 的没有小数位）、包装单位的单复数。 */
export const AMOUNT_TABLES = {
  "currencies": [
    {
      "cents": true,
      "code": "USD",
      "name": "U.S. DOLLARS"
    },
    {
      "cents": true,
      "code": "EUR",
      "name": "EUROS"
    },
    {
      "cents": true,
      "code": "GBP",
      "name": "POUNDS STERLING"
    },
    {
      "cents": false,
      "code": "JPY",
      "name": "JAPANESE YEN"
    },
    {
      "cents": true,
      "code": "HKD",
      "name": "HONG KONG DOLLARS"
    },
    {
      "cents": true,
      "code": "CNY",
      "name": "CHINESE YUAN"
    }
  ],
  "packageUnits": [
    {
      "plural": "CARTONS",
      "singular": "CARTON"
    },
    {
      "plural": "PACKAGES",
      "singular": "PACKAGE"
    },
    {
      "plural": "PALLETS",
      "singular": "PALLET"
    },
    {
      "plural": "CASES",
      "singular": "CASE"
    },
    {
      "plural": "BAGS",
      "singular": "BAG"
    },
    {
      "plural": "ROLLS",
      "singular": "ROLL"
    },
    {
      "plural": "PIECES",
      "singular": "PIECE"
    },
    {
      "plural": "DRUMS",
      "singular": "DRUM"
    },
    {
      "plural": "CRATES",
      "singular": "CRATE"
    }
  ]
} as const;

/** 检查不通过时的说明，和引擎报的一样。 */
export const PARAM_MESSAGES = {
  "airline": "航司：{name}",
  "amount": "金额要写成数字，最多两位小数，如 1,234.56",
  "ascii": "{label}只能是英文字母、数字和常见符号（ASCII 32–126）",
  "atLeast": "{label}不能小于 {min}{unit}",
  "atMost": "{label}不能大于 {max}{unit}",
  "awbNo": "{label}要是 3 位航司代码加 8 位序号，如 999-1234 5675",
  "blNo": "{label}要是 4–20 位字母或数字",
  "brace": "{label}里有落单的花括号，花括号本身写成 {{、}}",
  "carrier": "承运人：{name}",
  "checkDigit": "校验位应为 {digit}，正确的{label}是 {number}",
  "choice": "{label}只能是 {options}",
  "code39": "{label}只能写数字、大写字母和 - . 空格 $ / + %",
  "color": "{label}要写成 #RRGGBB 的形式",
  "containerNo": "{label}要是 3 位箱主代码、1 位类别识别码（U、J 或 Z）加 7 位数字，如 CSQU3054383",
  "controlChars": "{label}含有无法显示的控制字符",
  "date": "请选择有效的{label}",
  "ean13": "{label}要是 12 位或 13 位数字",
  "fromTable": "批量生成时，{names} 换成表格里这一列的内容",
  "fromTableSample": "批量生成时，{names} 换成表格里这一列的内容；这里画的是示例",
  "greater": "{label}要大于 {min}{unit}",
  "gs1": "{label}要写成括号里的应用标识符加数据，如 (00)123456789012345675",
  "integer": "{label}要是整数",
  "itf14": "{label}要是 13 位或 14 位数字",
  "maxBytes": "{label}太长了，最多 {n} 个字节",
  "maxChars": "{label}最多 {n} 个字",
  "maxOf": "{label}不能超过{other}的 {percent}%",
  "needN": "{label}里要有 {n}",
  "noCents": "日元没有小数位，请写整数",
  "nul": "{label}不能包含空字符（NUL）",
  "number": "{label}要是数字",
  "placeholder": "{label}里的 {text} 写得不对：花括号里写 n、N（序号，两边不加空格）或者表格的列名；花括号本身写成 {{、}}",
  "printerDots": "按 {dpi} dpi 的打印机取整，{label}实际是 {value}（{dots} 个点）",
  "quantity": "数量要是正整数，如 20 或 1,200",
  "range": "{label}要在 {min}–{max}{unit} 之间",
  "remainderTen": "这个序号的校验余数是 10，校验位按 0 算；ISO 6346 建议不用这样的序号",
  "required": "{label}不能是空的",
  "sealNo": "{label}要是 4–20 位字母或数字",
  "singleLine": "{label}只能有一行，不能有换行、制表符这类控制字符",
  "singularUnit": "数量是 1，自定义单位请写成单数",
  "tooLarge": "整数部分最多 12 位（999,999,999,999）",
  "unknown": "{component}没有“{key}”这个参数",
  "unknownAirline": "航司代码 {code} 不在内置列表里，请核对",
  "upcA": "{label}要是 11 位或 12 位数字"
} as const;
