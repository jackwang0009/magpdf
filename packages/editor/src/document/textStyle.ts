import { componentDef, normalizeHex, paramDefault, readParam } from './componentParams';
import type { ParamValue } from './componentParams';
import { TEXT_SIZE_DEFAULT } from './components';
import type { ComponentValues } from './components';

/**
 * 文本组件的样式：字体、粗体、斜体、字号、颜色、对齐、行距。字符面板、段落面板、选项栏改的是这几项；
 * 文字工具新建文字的样式也是这几项（放在 store 里）。没给的项用参数定义里的默认值，和引擎一样。
 */
export type TextAlign = 'left' | 'center' | 'right';

export interface TextStyle {
  /** 字体的族名；空字符串是“自动”（英文用 Helvetica，中文用黑体）。 */
  readonly font: string;
  readonly bold: boolean;
  readonly italic: boolean;
  /** 字号（pt） */
  readonly size: number;
  /** `#rrggbb` */
  readonly color: string;
  readonly align: TextAlign;
  /** 行距，字号的倍数 */
  readonly lineHeight: number;
}

function defaultOf(key: string): ParamValue | undefined {
  const param = componentDef('text')?.params.find((entry) => entry.key === key);
  return param ? paramDefault(param) : undefined;
}

function numberDefault(key: string, fallback: number): number {
  const value = defaultOf(key);
  return typeof value === 'number' ? value : fallback;
}

function flagDefault(key: string): boolean {
  return defaultOf(key) === true;
}

function colorDefault(): string {
  const value = defaultOf('color');
  return (typeof value === 'string' && normalizeHex(value)) || '#000000';
}

/** 行距的范围：属性面板、段落面板、引擎用的是同一份参数定义。 */
const lineHeightParam = componentDef('text')?.params.find(
  (param) => param.key === 'extra.lineHeight',
);
export const TEXT_LINE_HEIGHT_MIN = lineHeightParam?.min ?? 0.8;
export const TEXT_LINE_HEIGHT_MAX = lineHeightParam?.max ?? 3;
/** 段落面板里行距框按上下键一次走多少。 */
export const TEXT_LINE_HEIGHT_STEP = 0.1;

/** 字体名最长多少个字（参数定义里 `extra.font` 的上限）。 */
export const TEXT_FONT_MAX_CHARS =
  componentDef('text')?.params.find((param) => param.key === 'extra.font')?.maxChars ?? 100;

/** 参数定义里的默认样式：新建的文本组件、文字工具一开始的样式。 */
export const TEXT_STYLE_DEFAULT: TextStyle = {
  font: '',
  bold: flagDefault('extra.bold'),
  italic: flagDefault('extra.italic'),
  size: TEXT_SIZE_DEFAULT,
  color: colorDefault(),
  align: 'left',
  lineHeight: numberDefault('extra.lineHeight', 1.2),
};

/** 文本组件现在的样式：参数里给了的用给了的，没给的（或者写得不对的）用默认值。 */
export function textStyleOf(values: ComponentValues): TextStyle {
  const font = readParam(values, 'extra.font');
  const bold = readParam(values, 'extra.bold');
  const italic = readParam(values, 'extra.italic');
  const align = readParam(values, 'extra.align');
  const lineHeight = readParam(values, 'extra.lineHeight');
  return {
    font: typeof font === 'string' ? font.trim() : TEXT_STYLE_DEFAULT.font,
    bold: typeof bold === 'boolean' ? bold : TEXT_STYLE_DEFAULT.bold,
    italic: typeof italic === 'boolean' ? italic : TEXT_STYLE_DEFAULT.italic,
    size: Number.isFinite(values.size) ? values.size : TEXT_STYLE_DEFAULT.size,
    color: normalizeHex(values.color ?? '') ?? TEXT_STYLE_DEFAULT.color,
    align: align === 'center' || align === 'right' ? align : TEXT_STYLE_DEFAULT.align,
    lineHeight:
      typeof lineHeight === 'number' && Number.isFinite(lineHeight) && lineHeight > 0
        ? lineHeight
        : TEXT_STYLE_DEFAULT.lineHeight,
  };
}

/** 两份样式是不是一样。 */
export function sameTextStyle(a: TextStyle, b: TextStyle): boolean {
  return (
    a.font === b.font &&
    a.bold === b.bold &&
    a.italic === b.italic &&
    a.size === b.size &&
    a.color === b.color &&
    a.align === b.align &&
    a.lineHeight === b.lineHeight
  );
}

/**
 * 样式里要改的几项换成 `comp.update` 的参数（只放给了的项）。`font`、`bold`、`italic`、`align`、`lineHeight`
 * 在 `extra` 里，`size`、`color` 在外面。
 */
export function textStyleValues(patch: Partial<TextStyle>): Partial<ComponentValues> {
  const extra: Record<string, ParamValue> = {};
  if (patch.font !== undefined) extra.font = patch.font;
  if (patch.bold !== undefined) extra.bold = patch.bold;
  if (patch.italic !== undefined) extra.italic = patch.italic;
  if (patch.align !== undefined) extra.align = patch.align;
  if (patch.lineHeight !== undefined) extra.lineHeight = patch.lineHeight;
  return {
    ...(patch.size !== undefined ? { size: patch.size } : {}),
    ...(patch.color !== undefined ? { color: patch.color } : {}),
    ...(Object.keys(extra).length > 0 ? { extra } : {}),
  };
}

/**
 * 文字工具新建文字时 `comp.place` 的参数：内容和字号一定带，样式里不是默认值的项带上，还是默认值的不带
 * （和引擎的默认值一样，少发一点）。
 */
export function newTextValues(content: string, style: TextStyle): ComponentValues {
  const extra: Record<string, ParamValue> = {};
  if (style.font !== TEXT_STYLE_DEFAULT.font) extra.font = style.font;
  if (style.bold !== TEXT_STYLE_DEFAULT.bold) extra.bold = style.bold;
  if (style.italic !== TEXT_STYLE_DEFAULT.italic) extra.italic = style.italic;
  if (style.align !== TEXT_STYLE_DEFAULT.align) extra.align = style.align;
  if (style.lineHeight !== TEXT_STYLE_DEFAULT.lineHeight) extra.lineHeight = style.lineHeight;
  return {
    content,
    size: style.size,
    ...(style.color !== TEXT_STYLE_DEFAULT.color ? { color: style.color } : {}),
    ...(Object.keys(extra).length > 0 ? { extra } : {}),
  };
}

/** “字体已替换”提示里最多写出几个被换的字，多的用“等”。 */
export const SUBSTITUTED_CHARS_SHOWN = 10;

/** 被换的字，太多时只留前 {@link SUBSTITUTED_CHARS_SHOWN} 个，后面加“等”。按字（码点）数，不拆开代理对。 */
export function shownSubstitutedChars(chars: string): string {
  const all = Array.from(chars);
  return all.length > SUBSTITUTED_CHARS_SHOWN
    ? `${all.slice(0, SUBSTITUTED_CHARS_SHOWN).join('')}等`
    : chars;
}
