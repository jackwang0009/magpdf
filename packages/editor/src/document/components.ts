import type { CheckboxParams } from '@magpdf/protocol';
import { mmToPt } from '../geometry';
import type { Point } from '../geometry';
import { t } from '../i18n';
import { code128Bars } from './code128';
import { checkParams, componentDef, givenKeys, paramDefault, readParam } from './componentParams';
import type { ParamProblem } from './componentParams';
import { formatDate } from './dates';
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
}

/**
 * 新置入时的参数：参数定义（`COMPONENT_DEFS`）里的默认值，和引擎一样。只放主尺寸、内容和这种组件特有的
 * 几项，勾选框的附加参数放在 `checkbox` 里。
 */
function definedDefaults(kind: PlaceableComponent): ComponentValues {
  const def = componentDef(kind);
  const values: Record<string, unknown> = { content: '', size: 0 };
  const checkbox: Record<string, unknown> = {};
  for (const param of def?.params ?? []) {
    const value = paramDefault(param);
    if (param.key.startsWith('checkbox.')) checkbox[param.key.slice('checkbox.'.length)] = value;
    else values[param.key] = value;
  }
  if (Object.keys(checkbox).length > 0) values.checkbox = checkbox;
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
};

export function componentDefaults(kind: PlaceableComponent): ComponentValues {
  return kind === 'date' ? definedDefaults(kind) : COMPONENT_DEFAULTS[kind];
}

/** 从组件面板拖到画布上时，`dataTransfer` 里放组件种类用的类型。 */
export const COMPONENT_DRAG_TYPE = 'application/x-magpdf-component';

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
