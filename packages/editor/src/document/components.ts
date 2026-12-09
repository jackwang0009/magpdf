import type { CheckboxParams } from '@magpdf/protocol';
import { mmToPt } from '../geometry';
import type { Point } from '../geometry';
import { format, t } from '../i18n';
import { code128Bars } from './code128';
import {
  DATE_FORMATS,
  DEFAULT_DATE_FORMAT,
  formatDate,
  isDateValue,
  localDateValue,
} from './dates';
import type { PageObject } from './types';

/**
 * 能置入的组件（方案第 11 节）。尺寸是字号、条高或模块尺寸，统一用 pt。
 */
export type PlaceableComponent = 'text' | 'date' | 'checkbox' | 'code128' | 'qr' | 'textstamp';

export const PLACEABLE_COMPONENTS: readonly PlaceableComponent[] = [
  'text',
  'date',
  'checkbox',
  'code128',
  'qr',
  'textstamp',
];
export const QR_EC_LEVELS = ['L', 'M', 'Q', 'H'] as const;
export const STAMP_BORDERS = ['none', 'single', 'double', 'rounded'] as const;
export type StampBorder = (typeof STAMP_BORDERS)[number];
export const TEXT_STAMP_PRESETS = [
  { id: 'telexReleased', content: 'TELEX RELEASED' },
  { id: 'surrendered', content: 'SURRENDERED' },
  { id: 'original', content: 'ORIGINAL' },
  { id: 'copy', content: 'COPY' },
  { id: 'nonNegotiable', content: 'NON-NEGOTIABLE' },
  { id: 'freightPrepaid', content: 'FREIGHT PREPAID' },
  { id: 'freightCollect', content: 'FREIGHT COLLECT' },
  { id: 'shippedOnBoard', content: 'SHIPPED ON BOARD' },
  { id: 'slcs', content: "SHIPPER'S LOAD, COUNT AND SEAL" },
] as const;
export const DEFAULT_STAMP_COLOR = '#c62828';
export const DEFAULT_STAMP_BORDER: StampBorder = 'double';
export const CHECKBOX_STATES = ['empty', 'check', 'cross'] as const;
export const CHECKBOX_LABEL_SIDES = ['left', 'right'] as const;
export const DEFAULT_CHECKBOX_COLOR = '#000000';
export const CHECKBOX_LABEL_GAP = mmToPt(1.5);

export interface CheckboxOptions {
  readonly state: string;
  readonly labelSide: string;
  readonly lineWidth: number;
  readonly fontSize: number;
}

const CHECKBOX_DEFAULT_OPTIONS: CheckboxOptions = {
  state: 'empty',
  labelSide: 'right',
  lineWidth: mmToPt(0.25),
  fontSize: 8,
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
}

/** 新置入时的参数，和引擎的默认值相同。 */
export const COMPONENT_DEFAULTS: Readonly<
  Record<Exclude<PlaceableComponent, 'date'>, ComponentValues>
> = {
  text: { content: 'Text', size: 12 },
  checkbox: {
    content: '',
    size: mmToPt(3.5),
    color: DEFAULT_CHECKBOX_COLOR,
    checkbox: CHECKBOX_DEFAULT_OPTIONS,
  },
  code128: { content: 'SAMPLE-0001', size: 36 },
  qr: { content: 'SAMPLE-QR-0001', size: mmToPt(0.5), ecLevel: 'M' },
  textstamp: {
    content: TEXT_STAMP_PRESETS[0].content,
    size: 16,
    color: DEFAULT_STAMP_COLOR,
    border: DEFAULT_STAMP_BORDER,
  },
};

export function componentDefaults(kind: PlaceableComponent): ComponentValues {
  if (kind === 'date') {
    return { content: localDateValue(), size: 12, dateFormat: DEFAULT_DATE_FORMAT };
  }
  return COMPONENT_DEFAULTS[kind];
}

const SIZE_RANGE: Readonly<Record<PlaceableComponent, readonly [number, number]>> = {
  text: [4, 200],
  date: [4, 200],
  checkbox: [Math.fround(mmToPt(2)), Math.fround(mmToPt(10))],
  code128: [10, 300],
  qr: [Math.fround(mmToPt(0.1)), Math.fround(mmToPt(10))],
  textstamp: [4, 200],
};

const CODE128_MAX_LENGTH = 48;
const TEXT_MAX_LENGTH = 100;
const QR_MAX_INPUT_BYTES = 7089;

/** 从组件面板拖到画布上时，`dataTransfer` 里放组件种类用的类型。 */
export const COMPONENT_DRAG_TYPE = 'application/x-magpdf-component';

export interface ComponentProblem {
  readonly key: keyof ComponentValues | `checkbox.${keyof CheckboxOptions}`;
  readonly message: string;
}

/** 参数能不能生成；不能时给出出错的参数和可以直接显示的说明。 */
export function checkComponent(
  kind: PlaceableComponent,
  values: ComponentValues,
): ComponentProblem | null {
  const strings = t.componentChecks;
  if (values.content.length === 0 && kind !== 'date' && kind !== 'checkbox') {
    return { key: 'content', message: strings.empty };
  }
  if (kind === 'qr') {
    if (values.content.includes('\0')) return { key: 'content', message: strings.qrNul };
    if (
      values.content.length > QR_MAX_INPUT_BYTES ||
      new TextEncoder().encode(values.content).length > QR_MAX_INPUT_BYTES
    ) {
      return { key: 'content', message: strings.qrTooLong };
    }
    if (values.ecLevel != null && !QR_EC_LEVELS.some((level) => level === values.ecLevel)) {
      return { key: 'ecLevel', message: strings.qrEcLevel };
    }
  } else if (values.ecLevel != null) {
    return { key: 'ecLevel', message: strings.qrOnlyEcLevel };
  }
  if (kind !== 'date' && values.dateFormat != null) {
    return { key: 'dateFormat', message: strings.dateOnlyFormat };
  }
  if (kind !== 'checkbox' && values.checkbox != null) {
    return { key: 'checkbox', message: strings.checkboxOnly };
  }
  if (kind === 'text') {
    // 中文可以写：引擎会嵌一份系统字体的子集；只有一行，不能有控制字符
    if (/\p{Cc}/u.test(values.content)) {
      return { key: 'content', message: strings.textControl };
    }
    if ([...values.content].length > TEXT_MAX_LENGTH) {
      return { key: 'content', message: format(strings.textTooLong, { n: TEXT_MAX_LENGTH }) };
    }
  } else if (kind === 'date') {
    if (!isDateValue(values.content)) return { key: 'content', message: strings.dateValue };
    if (values.dateFormat != null && !DATE_FORMATS.some((entry) => entry === values.dateFormat)) {
      return { key: 'dateFormat', message: strings.dateFormat };
    }
  } else if (kind === 'checkbox') {
    if (/\p{Cc}/u.test(values.content))
      return { key: 'content', message: strings.checkboxLabelLine };
    if ([...values.content].length > TEXT_MAX_LENGTH) {
      return { key: 'content', message: strings.checkboxLabelLength };
    }
  } else if (kind === 'code128') {
    if (!/^[\x20-\x7e]*$/.test(values.content)) {
      return { key: 'content', message: strings.code128AsciiOnly };
    }
    if (values.content.length > CODE128_MAX_LENGTH) {
      return { key: 'content', message: format(strings.tooLong, { n: CODE128_MAX_LENGTH }) };
    }
  } else if (kind === 'textstamp') {
    const visible = values.content.trim();
    if (!visible) return { key: 'content', message: strings.stampEmpty };
    if (/\p{Cc}/u.test(values.content.replace(/[\r\n\t]/g, ''))) {
      return { key: 'content', message: strings.stampControl };
    }
    if ([...values.content].length > TEXT_MAX_LENGTH) {
      return { key: 'content', message: strings.stampTooLong };
    }
    if (values.color != null && !/^#[0-9a-f]{6}$/i.test(values.color)) {
      return { key: 'color', message: strings.hexColor };
    }
    if (values.border != null && !STAMP_BORDERS.some((border) => border === values.border)) {
      return { key: 'border', message: strings.stampBorder };
    }
  }
  const [min, max] = SIZE_RANGE[kind];
  // 和引擎一样，按 f32 精度比较以毫米输入的主尺寸。
  const size = kind === 'qr' || kind === 'checkbox' ? Math.fround(values.size) : values.size;
  if (!Number.isFinite(size) || size < min || size > max) {
    return {
      key: 'size',
      message:
        kind === 'qr'
          ? strings.qrModuleRange
          : kind === 'checkbox'
            ? strings.checkboxSize
            : format(strings.sizeRange, { what: sizeLabel(kind), min, max }),
    };
  }
  if (kind === 'checkbox') {
    const options = resolveCheckbox(values.checkbox);
    if (!CHECKBOX_STATES.some((state) => state === options.state)) {
      return { key: 'checkbox.state', message: strings.checkboxState };
    }
    if (!CHECKBOX_LABEL_SIDES.some((side) => side === options.labelSide)) {
      return { key: 'checkbox.labelSide', message: strings.checkboxLabelSide };
    }
    const line = Math.fround(options.lineWidth);
    if (!Number.isFinite(line) || line <= 0 || line > size / 4) {
      return { key: 'checkbox.lineWidth', message: strings.checkboxLineWidth };
    }
    if (!Number.isFinite(options.fontSize) || options.fontSize < 4 || options.fontSize > 200) {
      return {
        key: 'checkbox.fontSize',
        message: format(strings.sizeRange, { what: t.properties.fontSize, min: 4, max: 200 }),
      };
    }
    if (values.color != null && !/^#[0-9a-f]{6}$/i.test(values.color)) {
      return { key: 'color', message: strings.hexColor };
    }
  }
  return null;
}

/** 组件在图层面板、属性面板里的名字。 */
export function componentName(kind: PlaceableComponent): string {
  return t.components.items[kind];
}

export function componentTitle(kind: PlaceableComponent, values: ComponentValues): string {
  const content = displayContent(kind, values);
  if (kind === 'checkbox' && !content.trim()) return componentName(kind);
  return `${componentName(kind)} · ${content}`;
}

function displayContent(kind: PlaceableComponent, values: ComponentValues): string {
  return kind === 'date'
    ? formatDate(values.content, values.dateFormat ?? undefined)
    : values.content;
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
    const width = code128Bars(values.content).modules;
    return {
      ...base,
      bbox: { x: at.x, y: at.y, width, height: values.size },
      appearance: {
        kind: 'barcode',
        content: values.content,
        moduleWidth: 1,
        barHeight: values.size,
        showText: false,
      },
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

/** 尺寸字段的界面名称。 */
export function sizeLabel(kind: PlaceableComponent): string {
  const labels = {
    text: t.properties.fontSize,
    date: t.properties.fontSize,
    checkbox: t.checkbox.boxSize,
    code128: t.properties.barHeight,
    qr: t.properties.moduleSize,
    textstamp: t.properties.fontSize,
  };
  return labels[kind];
}
