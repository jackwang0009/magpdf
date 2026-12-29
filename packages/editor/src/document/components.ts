import type { CheckboxParams } from '@magpdf/protocol';
import { mmToPt } from '../geometry';
import type { Point } from '../geometry';
import { t } from '../i18n';
import { isZintBarcode, parseDpi, printerModule } from './barcodes';
import type { ZintBarcode } from './barcodes';
import { code128Bars } from './code128';
import {
  checkParams,
  componentDef,
  givenKeys,
  paramAdvice,
  paramDefault,
  readParam,
  splitParamKey,
} from './componentParams';
import type { ParamAdvice, ParamProblem, ParamValue } from './componentParams';
import { formatDate } from './dates';
import { displayAwbNo, isoSizeType, parseAwbNo, parseBl, parseContainerNo } from './freight';
import { fillTemplate, hasColumns } from './template';
import { boxSettings, estimateTextBox } from './textBox';
import type { PageObject } from './types';

/**
 * 能置入的组件（方案第 11 节）。尺寸是字号、条高或模块尺寸，统一用 pt。
 */
export type PlaceableComponent =
  | 'text'
  | 'date'
  | 'checkbox'
  | 'code128'
  | 'qr'
  | 'textstamp'
  | 'container'
  | 'blno'
  | 'awb'
  | 'amountwords'
  | 'serial'
  | ZintBarcode;

export const PLACEABLE_COMPONENTS: readonly PlaceableComponent[] = [
  'text',
  'date',
  'checkbox',
  'code128',
  'qr',
  'textstamp',
  'container',
  'blno',
  'awb',
  'amountwords',
  'serial',
  'gs1128',
  'code39',
  'ean13',
  'upca',
  'itf14',
  'datamatrix',
  'pdf417',
];

/** 货代编号组件：一到三行文字，下面可以带条码（引擎生成矢量 Form）。 */
export const FREIGHT_COMPONENTS: readonly PlaceableComponent[] = ['container', 'blno', 'awb'];
export const STAMP_BORDERS = ['none', 'single', 'double', 'rounded'] as const;
export type StampBorder = (typeof STAMP_BORDERS)[number];
export const CHECKBOX_LABEL_GAP = mmToPt(1.5);

export interface CheckboxOptions {
  readonly state: string;
  readonly labelSide: string;
  readonly lineWidth: number;
  readonly fontSize: number;
}

/** 参数定义里的默认值（文字）。 */
function textDefault(kind: PlaceableComponent, key: string): string {
  const value = componentDef(kind)?.params.find((param) => param.key === key)?.default;
  return typeof value === 'string' ? value : '';
}

/** 参数定义里的默认值（数值，pt）。 */
function numberDefault(kind: PlaceableComponent, key: string): number {
  const value = componentDef(kind)?.params.find((param) => param.key === key)?.default;
  return typeof value === 'number' ? value : 0;
}

export const DEFAULT_STAMP_COLOR = textDefault('textstamp', 'color');
export const DEFAULT_STAMP_BORDER = textDefault('textstamp', 'border') as StampBorder;
export const DEFAULT_CHECKBOX_COLOR = textDefault('checkbox', 'color');

const CHECKBOX_DEFAULT_OPTIONS: CheckboxOptions = {
  state: textDefault('checkbox', 'checkbox.state'),
  labelSide: textDefault('checkbox', 'checkbox.labelSide'),
  lineWidth: numberDefault('checkbox', 'checkbox.lineWidth'),
  fontSize: numberDefault('checkbox', 'checkbox.fontSize'),
};

export function resolveCheckbox(
  patch?: CheckboxParams | null,
  current = CHECKBOX_DEFAULT_OPTIONS,
): CheckboxOptions {
  return {
    state: patch?.state ?? current.state,
    labelSide: patch?.labelSide ?? current.labelSide,
    lineWidth: patch?.lineWidth ?? current.lineWidth,
    fontSize: patch?.fontSize ?? current.fontSize,
  };
}

export function isPlaceable(id: string): id is PlaceableComponent {
  return (PLACEABLE_COMPONENTS as readonly string[]).includes(id);
}

export interface ComponentValues {
  readonly content: string;
  /** 字号、框边长、条高或 QR 模块尺寸（pt）。 */
  readonly size: number;
  readonly ecLevel?: string | null;
  readonly color?: string | null;
  readonly border?: string | null;
  readonly dateFormat?: string | null;
  readonly checkbox?: CheckboxParams | null;
  /** 这种组件特有的参数（箱号的封号、箱型……），键不带 `extra.`。 */
  readonly extra?: Readonly<Record<string, ParamValue>>;
}

/**
 * 新置入时的参数：参数定义（`COMPONENT_DEFS`）里的默认值，和引擎一样。只放主尺寸、内容和这种组件特有的
 * 几项，勾选框的附加参数放在 `checkbox` 里，后加的组件特有的放在 `extra` 里。
 */
function definedDefaults(kind: PlaceableComponent): ComponentValues {
  const def = componentDef(kind);
  const values: Record<string, unknown> = { content: '', size: 0 };
  for (const param of def?.params ?? []) {
    // Code 128 的“显示可读文字”默认不勾时引擎不记（和没有这一项以前生成的一个字节不差），默认值里也不带
    if (kind === 'code128' && param.key === 'extra.showText') continue;
    const value = paramDefault(param);
    const [outer, inner] = splitParamKey(param.key);
    if (outer) {
      const nested = (values[outer] ?? {}) as Record<string, unknown>;
      nested[inner] = value;
      values[outer] = nested;
    } else {
      values[inner] = value;
    }
  }
  return values as unknown as ComponentValues;
}

/** 新置入时的参数，和引擎的默认值相同。日期默认当天，见 `componentDefaults`。 */
export const COMPONENT_DEFAULTS: Readonly<
  Record<Exclude<PlaceableComponent, 'date'>, ComponentValues>
> = {
  text: definedDefaults('text'),
  checkbox: definedDefaults('checkbox'),
  code128: definedDefaults('code128'),
  qr: definedDefaults('qr'),
  textstamp: definedDefaults('textstamp'),
  container: definedDefaults('container'),
  blno: definedDefaults('blno'),
  awb: definedDefaults('awb'),
  amountwords: definedDefaults('amountwords'),
  serial: definedDefaults('serial'),
  gs1128: definedDefaults('gs1128'),
  code39: definedDefaults('code39'),
  ean13: definedDefaults('ean13'),
  upca: definedDefaults('upca'),
  itf14: definedDefaults('itf14'),
  datamatrix: definedDefaults('datamatrix'),
  pdf417: definedDefaults('pdf417'),
};

export function componentDefaults(kind: PlaceableComponent): ComponentValues {
  return kind === 'date' ? definedDefaults(kind) : COMPONENT_DEFAULTS[kind];
}

export type ComponentProblem = ParamProblem;

/** 参数能不能生成；不能时给出出错的参数和可以直接显示的说明（按参数定义，和引擎一样）。 */
export function checkComponent(
  kind: PlaceableComponent,
  values: ComponentValues,
): ComponentProblem | null {
  const def = componentDef(kind);
  if (!def) return null;
  return checkParams(def, givenKeys(values), (key) => readParam(values, key));
}

/** 能生成、但值得看一眼的地方（校验位不对、航司是谁……），和引擎一样。参数要先通过 `checkComponent`。 */
export function componentAdvice(kind: PlaceableComponent, values: ComponentValues): ParamAdvice[] {
  const def = componentDef(kind);
  return def ? paramAdvice(def, (key) => readParam(values, key)) : [];
}

/** 特有参数现在的值：给了的，没给时按参数定义里的默认值。 */
function extraValue(kind: PlaceableComponent, values: ComponentValues, key: string): ParamValue {
  const given = values.extra?.[key];
  if (given !== undefined) return given;
  const param = componentDef(kind)?.params.find((entry) => entry.key === `extra.${key}`);
  return (param && paramDefault(param)) ?? '';
}

/** 带条码的组件：条码组件本身，和下面带条码的箱号、提单号、空运单号。选中时回读验证它们。 */
export function hasBarcode(kind: PlaceableComponent, values: ComponentValues): boolean {
  if (kind === 'code128' || kind === 'qr' || isZintBarcode(kind)) return true;
  return FREIGHT_COMPONENTS.includes(kind) && extraValue(kind, values, 'barcode') !== 'none';
}

/**
 * 序号编辑时显示的文字，和引擎一样：占位符换成预览序号（按补零位数写）和总数（《组件参数定义》4.5）。
 */
export function serialText(values: ComponentValues): string {
  const number = (key: string) =>
    Math.max(0, Math.trunc(Number(extraValue('serial', values, key))));
  const n = String(number('preview')).padStart(number('pad'), '0');
  return fillTemplate(values.content, n, String(number('total'))) ?? values.content;
}

/**
 * 交给 Zint 的条码在模拟文档里占多大（pt）：按码制粗算模块数，模块尺寸和引擎一样按打印机分辨率取整。
 * 只是占位，真实大小以引擎生成的为准。
 */
function zintMockSize(
  kind: ZintBarcode,
  values: ComponentValues,
): { width: number; height: number } {
  const dpi = parseDpi(String(extraValue(kind, values, 'printerDpi')));
  const bytes = new TextEncoder().encode(values.content).length;
  if (kind === 'datamatrix' || kind === 'pdf417') {
    const module = printerModule(values.size, dpi);
    if (kind === 'datamatrix') {
      const side = Math.max(10, Math.ceil(Math.sqrt(bytes) * 2.2)) + 2;
      return { width: side * module, height: side * module };
    }
    return { width: 120 * module, height: (Math.max(3, Math.ceil(bytes / 8)) * 3 + 4) * module };
  }
  const module = printerModule(Number(extraValue(kind, values, 'moduleWidth')), dpi);
  const characters = values.content.length;
  const modules =
    kind === 'ean13' || kind === 'upca'
      ? 113
      : kind === 'itf14'
        ? 165
        : kind === 'code39'
          ? (characters + 2 + (extraValue(kind, values, 'checkDigit') === true ? 1 : 0)) * 16 + 19
          : 11 * (Math.ceil(characters / 2) + 4) + 22;
  const text = extraValue(kind, values, 'showText') === true ? 10 * module : 0;
  return { width: modules * module, height: values.size + text };
}

/** 货代编号组件上写的几行文字，和引擎生成的一样（编号规整成大写、去掉多余的空格）。 */
export function freightLines(kind: PlaceableComponent, values: ComponentValues): string[] {
  const text = (key: string) => String(extraValue(kind, values, key));
  const withLabel = (number: string) => {
    const label = text('label').trim();
    return label ? `${label} ${number}` : number;
  };
  if (kind === 'awb') {
    const found = parseAwbNo(values.content);
    return [withLabel(found ? displayAwbNo(found, text('display')) : values.content.trim())];
  }
  if (kind === 'blno') {
    return [withLabel(parseBl(values.content) ?? values.content.trim().toUpperCase())];
  }
  const number = parseContainerNo(values.content)?.number ?? values.content.trim().toUpperCase();
  const seal = text('sealNo').trim().toUpperCase();
  const chosen = text('sizeType');
  const sizeType =
    extraValue(kind, values, 'showIsoCode') === true
      ? isoSizeType(chosen)
      : chosen === 'other'
        ? null
        : chosen;
  const parts = [number, seal, sizeType ?? ''].filter((part) => part !== '');
  const layout = text('layout');
  if (layout === 'inline') return [parts.join('/')];
  if (layout === 'stacked') return parts;
  let line = `CNTR NO.: ${number}`;
  if (seal) line += `  SEAL NO.: ${seal}`;
  if (sizeType) line += `  TYPE: ${sizeType}`;
  return [line];
}

/** 组件在图层面板、属性面板里的名字。 */
export function componentName(kind: PlaceableComponent): string {
  return t.components.items[kind];
}

export function componentTitle(kind: PlaceableComponent, values: ComponentValues): string {
  const content = displayContent(kind, values);
  // 勾选框、套打的空格子可以没有内容
  if (!content.trim()) return componentName(kind);
  return `${componentName(kind)} · ${content}`;
}

function displayContent(kind: PlaceableComponent, values: ComponentValues): string {
  if (kind === 'date') return formatDate(values.content, values.dateFormat ?? undefined);
  if (kind === 'container') return parseContainerNo(values.content)?.number ?? values.content;
  if (kind === 'awb') {
    const found = parseAwbNo(values.content);
    return found ? displayAwbNo(found, 'dashSpace') : values.content;
  }
  if (kind === 'blno') return parseBl(values.content) ?? values.content;
  if (kind === 'serial') return serialText(values);
  return values.content;
}

/**
 * 条码内容里写了列名（`{PO号}`）时页面上画示例：和引擎一样用这种组件默认的内容（GS1 模式的 Data Matrix 要 GS1
 * 数据，用 GS1-128 的）。别的原样。
 */
function sampled(kind: 'code128' | ZintBarcode, values: ComponentValues): ComponentValues {
  if (!hasColumns(values.content)) return values;
  const gs1 = kind === 'datamatrix' && extraValue(kind, values, 'gs1') === true;
  return { ...values, content: COMPONENT_DEFAULTS[gs1 ? 'gs1128' : kind].content };
}

/**
 * 模拟文档里的组件对象：外观交给模拟渲染画，大小按参数估算。左上角在 `at`（页面坐标）。
 * 条码的模块宽 1 pt，两边各留 10 个模块的静区（模拟渲染就是这么画的）。
 */
export function mockComponentObject(
  id: string,
  kind: PlaceableComponent,
  values: ComponentValues,
  at: Point,
): PageObject {
  const base = {
    id,
    type: 'component' as const,
    name: componentTitle(kind, values),
    component: { kind, values },
    added: true,
  };
  if (kind === 'code128') {
    const { content } = sampled(kind, values);
    const width = code128Bars(content).modules;
    const showText = values.extra?.showText === true;
    return {
      ...base,
      // 可读文字在条码下面，高度多出一行（和 GS1-128 的估法一样）
      bbox: { x: at.x, y: at.y, width, height: values.size + (showText ? 10 : 0) },
      appearance: {
        kind: 'barcode',
        content,
        moduleWidth: 1,
        barHeight: values.size,
        showText,
      },
    };
  }
  if (isZintBarcode(kind)) {
    // 浏览器的模拟文档只画占位，桌面版由引擎（Zint）生成
    const { width, height } = zintMockSize(kind, sampled(kind, values));
    return {
      ...base,
      bbox: { x: at.x, y: at.y, width, height },
      appearance: { kind: 'image', color: '#eeeeee', label: componentName(kind) },
    };
  }
  if (kind === 'qr') {
    // 浏览器的模拟文档只画占位。桌面版由引擎生成可识读的真实 QR 码。
    const side = 29 * values.size;
    return {
      ...base,
      bbox: { x: at.x, y: at.y, width: side, height: side },
      appearance: { kind: 'image', color: '#eeeeee', label: componentName(kind) },
    };
  }
  if (kind === 'checkbox') {
    const options = resolveCheckbox(values.checkbox);
    const label = values.content.trim() ? values.content : '';
    const labelWidth =
      [...label].reduce(
        (width, character) => width + (/^[\x20-\x7e]$/.test(character) ? 0.55 : 1),
        0,
      ) * options.fontSize;
    return {
      ...base,
      bbox: {
        x: at.x,
        y: at.y,
        width: values.size + (label ? CHECKBOX_LABEL_GAP + labelWidth : 0),
        height: label ? Math.max(values.size, options.fontSize) : values.size,
      },
      appearance: {
        kind: 'checkbox',
        ...options,
        boxSize: values.size,
        label,
        color: values.color ?? DEFAULT_CHECKBOX_COLOR,
      },
    };
  }
  if (kind === 'textstamp') {
    const lines = values.content.replace(/\r\n?/g, '\n').split('\n');
    const padding = mmToPt(2);
    const longestLine = Math.max(...lines.map((line) => [...line].length));
    return {
      ...base,
      bbox: {
        x: at.x,
        y: at.y,
        width: Math.max(values.size, longestLine * values.size * 0.65) + 2 * padding,
        height: lines.length * values.size * 1.25 + 2 * padding,
      },
      appearance: {
        kind: 'stamp',
        text: values.content,
        color: values.color ?? DEFAULT_STAMP_COLOR,
        angle: 0,
        border: STAMP_BORDERS.find((border) => border === values.border) ?? DEFAULT_STAMP_BORDER,
        fontSize: values.size,
      },
    };
  }
  if (FREIGHT_COMPONENTS.includes(kind)) {
    // 模拟文档只画文字；条码的位置留出来，不画条
    const lines = freightLines(kind, values);
    const barcode = String(extraValue(kind, values, 'barcode'));
    const barHeight = Number(extraValue(kind, values, 'barHeight'));
    const longest = Math.max(...lines.map((line) => line.length));
    const textHeight = lines.length * values.size * 1.2;
    const barBlock =
      barcode === 'code128' ? values.size * 0.3 + barHeight : barcode === 'qr' ? mmToPt(15) : 0;
    return {
      ...base,
      bbox: {
        x: at.x,
        y: at.y,
        width: Math.max(values.size, longest * values.size * 0.6),
        height: textHeight + barBlock,
      },
      appearance: {
        kind: 'text',
        text: lines.join('\n'),
        fontSize: values.size,
        color: values.color ?? '#000000',
        lineHeight: values.size * 1.2,
      },
    };
  }
  if (kind === 'amountwords') {
    // 模拟文档不做转换（转换在引擎里），写出组件名和数值占个位置
    const text = `${componentName(kind)}：${values.content}`;
    return {
      ...base,
      bbox: {
        x: at.x,
        y: at.y,
        width: Math.max(values.size, [...text].length * values.size * 0.8),
        height: values.size * 1.2,
      },
      appearance: {
        kind: 'text',
        text,
        fontSize: values.size,
        color: values.color ?? '#000000',
      },
    };
  }
  if (kind === 'text') {
    // 手动换行：和引擎一样统一换行符、制表符换成 4 个空格、去掉行尾空白；宽按字数估
    const lines = textLines(displayContent(kind, values));
    const lineHeight = Number(extraValue(kind, values, 'lineHeight')) * values.size;
    const chosen = String(extraValue(kind, values, 'align'));
    const align = chosen === 'center' || chosen === 'right' ? chosen : 'left';
    const font = String(extraValue(kind, values, 'font'));
    const longest = Math.max(...lines.map((line) => [...line].length));
    const style = {
      kind: 'text' as const,
      color: values.color ?? '#000000',
      align,
      ...(font ? { font } : {}),
      ...(extraValue(kind, values, 'bold') === true ? { bold: true } : {}),
      ...(extraValue(kind, values, 'italic') === true ? { italic: true } : {}),
    } as const;
    // 有框的：外框就是框，字按框宽换行、按需要缩小（估的，和引擎差不多）
    const box = estimateTextBox(values);
    if (box) {
      return {
        ...base,
        component: {
          kind,
          values,
          box: { size: box.size, overflow: box.overflow, scale: 1 },
        },
        bbox: { x: at.x, y: at.y, width: boxSettings(values)!.width, height: box.height },
        appearance: {
          ...style,
          text: box.lines.join('\n'),
          fontSize: box.size,
          lineHeight: (lineHeight / values.size) * box.size,
        },
      };
    }
    return {
      ...base,
      bbox: {
        x: at.x,
        y: at.y,
        width: Math.max(values.size, longest * values.size * 0.55),
        height: lines.length * lineHeight,
      },
      appearance: { ...style, text: lines.join('\n'), fontSize: values.size, lineHeight },
    };
  }
  const text = displayContent(kind, values);
  return {
    ...base,
    bbox: {
      x: at.x,
      y: at.y,
      width: Math.max(values.size, text.length * values.size * 0.55),
      height: values.size * 1.2,
    },
    appearance: { kind: 'text', text, fontSize: values.size, color: '#000000' },
  };
}

/** 文本组件的内容拆成行（引擎 `text_component::split_lines` 的同一套规则）。 */
export function textLines(content: string): string[] {
  return content
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, '    ')
    .split('\n')
    .map((line) => line.trimEnd());
}

/** 文本组件的字号参数：文字工具新建文字的字号范围和默认值都取它，和属性面板、引擎一致。 */
const textSizeParam = componentDef('text')?.params.find((param) => param.key === 'size');
export const TEXT_SIZE_MIN = textSizeParam?.min ?? 4;
export const TEXT_SIZE_MAX = textSizeParam?.max ?? 200;
export const TEXT_SIZE_DEFAULT =
  typeof textSizeParam?.default === 'number' ? textSizeParam.default : 12;

/**
 * 文本组件的版式：对齐，和行距（字号的倍数）。参数里给了的用给了的，没给的用参数定义里的默认值。
 * 原位编辑框照它排版，和引擎生成的一样。
 */
export function textLayout(values: ComponentValues): {
  readonly align: 'left' | 'center' | 'right';
  readonly lineHeight: number;
} {
  const chosen = String(extraValue('text', values, 'align'));
  const lineHeight = Number(extraValue('text', values, 'lineHeight'));
  return {
    align: chosen === 'center' || chosen === 'right' ? chosen : 'left',
    lineHeight: Number.isFinite(lineHeight) && lineHeight > 0 ? lineHeight : 1.2,
  };
}
