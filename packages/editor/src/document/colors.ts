import type { Color, NamedSpace, NamedSpaceKind, PickSource, Swatch } from '@magpdf/protocol';
import { format, t } from '../i18n';
import { normalizeHex } from './componentParams';

/*
 * 界面里的颜色（颜色面板、吸管）。一个颜色 = 看到的 `#rrggbb`，加上可省略的原色（文件里的写法：CMYK、灰度，或者
 * 文件里定义的色彩空间）。RGB 的颜色没有原色。`named` 的原色用的是引擎给某一份文档编的号，只在那份文档里能用：
 * 拿到别的文档里、存进本地设置里时，只剩看到的颜色。
 *
 * 这里只放纯函数：换算、名字、模式之间的换算、几页颜色的合并。
 */

/** 颜色的原色。 */
export interface OriginalColor {
  readonly color: Color;
  /** `named` 的色彩空间是什么：种类和墨的名字 */
  readonly named?: NamedSpace;
  /** `named` 的编号只在这份文档里能用（界面里的文档 id）；`named` 的一定有 */
  readonly documentId?: string;
}

/** 界面里的一个颜色。 */
export interface AppColor {
  /** 看到的颜色 `#rrggbb` */
  readonly hex: string;
  readonly original?: OriginalColor;
}

/** 填充还是描边。 */
export type PaintRole = 'fill' | 'stroke';

export function otherRole(role: PaintRole): PaintRole {
  return role === 'fill' ? 'stroke' : 'fill';
}

/** 一个对象的颜色（`color.objects`）。不填充（描边）的、图案颜色的是 null。 */
export interface ObjectColorInfo {
  /** 界面里的对象 id */
  readonly id: string;
  readonly fill: AppColor | null;
  readonly stroke: AppColor | null;
}

/** 一个颜色和用了几处。 */
export interface UsedColorInfo {
  readonly color: AppColor;
  readonly count: number;
}

/** 一页上用到的颜色（`color.document`）。 */
export interface PageColorList {
  /** 页序号 */
  readonly page: number;
  readonly colors: readonly UsedColorInfo[];
}

/** 吸管吸到的颜色（`color.pick`）。 */
export interface PickedColorInfo {
  readonly color: AppColor;
  readonly source: PickSource;
  /** 哪个对象的颜色（界面里的对象 id）；看到的颜色（`pixel`）没有 */
  readonly objectId?: string;
}

// ---------- 换算 ----------

function unit(value: number | undefined): number {
  return Math.min(1, Math.max(0, value ?? 0));
}

/** 0–255 的 RGB 换成 `#rrggbb`。 */
export function rgbToHex(rgb: readonly number[]): string {
  const hex = (value: number | undefined) =>
    Math.round(Math.min(255, Math.max(0, value ?? 0)))
      .toString(16)
      .padStart(2, '0');
  return `#${hex(rgb[0])}${hex(rgb[1])}${hex(rgb[2])}`;
}

/** `#rrggbb` 换成 0–255 的三个分量；写错了返回 null。 */
export function hexToRgb(hex: string): [number, number, number] | null {
  const color = normalizeHex(hex);
  if (!color) return null;
  return [1, 3, 5].map((at) => parseInt(color.slice(at, at + 2), 16)) as [number, number, number];
}

/** CMYK（分量 0–1）换成看到的 RGB（0–255）的估计。 */
export function cmykToRgb(cmyk: readonly number[]): [number, number, number] {
  const k = 1 - unit(cmyk[3]);
  return [0, 1, 2].map((i) => Math.round(255 * (1 - unit(cmyk[i])) * k)) as [
    number,
    number,
    number,
  ];
}

/** RGB（0–255）换成 CMYK（分量 0–1），用 `k = 1 - max` 起头的简单公式。 */
export function rgbToCmyk(rgb: readonly number[]): [number, number, number, number] {
  const [r, g, b] = [0, 1, 2].map((i) => unit((rgb[i] ?? 0) / 255)) as [number, number, number];
  const k = 1 - Math.max(r, g, b);
  if (k >= 1) return [0, 0, 0, 1];
  // 浮点误差可能算出很小的负数，收进 0–1
  return [unit((1 - r - k) / (1 - k)), unit((1 - g - k) / (1 - k)), unit((1 - b - k) / (1 - k)), k];
}

/** 灰度（1 是白）看到的 RGB。 */
function grayToRgb(gray: number): [number, number, number] {
  const value = Math.round(unit(gray) * 255);
  return [value, value, value];
}

/** 看到的 RGB（0–255）换成灰度（1 是白），按亮度算。 */
export function rgbToGray(rgb: readonly number[]): number {
  return unit((0.299 * (rgb[0] ?? 0) + 0.587 * (rgb[1] ?? 0) + 0.114 * (rgb[2] ?? 0)) / 255);
}

// ---------- 和引擎之间 ----------

function copyColor(color: Color): Color {
  return {
    space: color.space,
    components: [...color.components],
    ...(color.id === undefined ? {} : { id: color.id }),
  };
}

/** 引擎给的色板颜色换成界面的颜色。`documentId` 是它来自的文档（`named` 的编号只在里面能用）。 */
export function swatchColor(swatch: Swatch, documentId: string): AppColor {
  const hex = rgbToHex(swatch.rgb);
  if (swatch.color.space === 'rgb') return { hex };
  return {
    hex,
    original: {
      color: copyColor(swatch.color),
      ...(swatch.named
        ? { named: { kind: swatch.named.kind, colorants: [...swatch.named.colorants] } }
        : {}),
      ...(swatch.color.space === 'named' ? { documentId } : {}),
    },
  };
}

/** 这个颜色在 `documentId` 这份文档里还能怎么用：别的文档的 `named` 原色去掉，只剩看到的颜色。 */
export function usableColor(color: AppColor, documentId: string | null): AppColor {
  const original = color.original;
  if (original?.color.space !== 'named' || original.documentId === documentId) return color;
  return { hex: color.hex };
}

/** 发给引擎的颜色（`edit.setStyle`、`edit.insertShape`、`color.show`）。写错的 `hex` 返回 null。 */
export function wireColor(color: AppColor, documentId: string | null): Color | null {
  const original = usableColor(color, documentId).original;
  if (original) return copyColor(original.color);
  const rgb = hexToRgb(color.hex);
  return rgb ? { space: 'rgb', components: rgb.map((value) => value / 255) } : null;
}

/** 认同一种颜色用的键：原色按色彩空间和分量（`named` 还看编号和文档），RGB 按看到的颜色。 */
export function colorKey(color: AppColor): string {
  const original = color.original;
  if (!original) return `rgb|${color.hex}`;
  const { space, components, id } = original.color;
  const values = components.map((value) => value.toFixed(4)).join(',');
  return space === 'named'
    ? `named|${original.documentId ?? ''}|${id ?? ''}|${values}`
    : `${space}|${values}`;
}

export function sameColor(a: AppColor, b: AppColor): boolean {
  return colorKey(a) === colorKey(b);
}

const ORIGINAL_SPACES = ['cmyk', 'gray', 'named'] as const;
const NAMED_KINDS: readonly NamedSpaceKind[] = [
  'separation',
  'deviceN',
  'icc',
  'lab',
  'calibrated',
  'indexed',
];

/**
 * 来路不明的值（本地存储里读出来的）是不是一个原色；不是、写得不对的返回 null。RGB 没有原色；`named` 要有编号和
 * 它来自哪份文档。
 */
export function parseOriginal(value: unknown): OriginalColor | null {
  if (typeof value !== 'object' || value === null) return null;
  const { color, named, documentId } = value as Record<string, unknown>;
  if (typeof color !== 'object' || color === null) return null;
  const { space, components, id } = color as Record<string, unknown>;
  const known = ORIGINAL_SPACES.find((entry) => entry === space);
  if (!known || !Array.isArray(components) || components.length === 0) return null;
  if (!components.every((n) => typeof n === 'number' && Number.isFinite(n))) return null;
  const numbers = components as number[];
  const inUnit = numbers.every((n) => n >= 0 && n <= 1);
  if (known === 'cmyk') {
    return numbers.length === 4 && inUnit
      ? { color: { space: 'cmyk', components: [...numbers] } }
      : null;
  }
  if (known === 'gray') {
    return numbers.length === 1 && inUnit
      ? { color: { space: 'gray', components: [...numbers] } }
      : null;
  }
  if (typeof documentId !== 'string' || !Number.isInteger(id) || (id as number) < 0) return null;
  const space_ = parseNamedSpace(named);
  return {
    color: { space: 'named', components: [...numbers], id: id as number },
    ...(space_ ? { named: space_ } : {}),
    documentId,
  };
}

function parseNamedSpace(value: unknown): NamedSpace | null {
  if (typeof value !== 'object' || value === null) return null;
  const { kind, colorants } = value as Record<string, unknown>;
  const known = NAMED_KINDS.find((entry) => entry === kind);
  if (!known || !Array.isArray(colorants) || !colorants.every((name) => typeof name === 'string')) {
    return null;
  }
  return { kind: known, colorants: [...(colorants as string[])] };
}

// ---------- 名字 ----------

/** 百分比的数字：0–1 换成 0–100，最多一位小数。 */
export function percentValue(value: number): number {
  return Math.round(value * 1000) / 10;
}

function percentList(values: readonly number[]): string {
  return values.map((value) => String(percentValue(value))).join('/');
}

/** 专色（含几个墨一起的 DeviceN）。 */
export function isSpot(color: AppColor): boolean {
  const kind = color.original?.named?.kind;
  return kind === 'separation' || kind === 'deviceN';
}

/** `named` 里能改数值的：专色、DeviceN、ICC。Lab、校准色、索引色只能整个用。 */
export function editableNamed(named: NamedSpace | undefined): boolean {
  return named?.kind === 'separation' || named?.kind === 'deviceN' || named?.kind === 'icc';
}

/** 专色、DeviceN 的墨名；没有名字时写“专色”。 */
export function inkNames(color: AppColor): string {
  const names = color.original?.named?.colorants.filter((name) => name !== '') ?? [];
  return names.length > 0 ? names.join(' + ') : t.colors.unnamedInk;
}

/** 浓度（专色、DeviceN 的分量），如 `80%`、`60%/40%`。 */
export function tintText(color: AppColor): string {
  return (color.original?.color.components ?? [])
    .map((value) => `${percentValue(value)}%`)
    .join('/');
}

/** 色彩空间的名字（模式下拉里专色、ICC 那一项用）。 */
export function namedSpaceName(color: AppColor): string {
  const original = color.original;
  const named = original?.named;
  if (!original || !named) return t.colors.names.other;
  const count = original.color.components.length;
  switch (named.kind) {
    case 'separation':
    case 'deviceN':
      return inkNames(color);
    case 'icc':
      return format(t.colors.names.iccSpace, { space: iccFamily(count) });
    case 'lab':
      return t.colors.names.lab;
    case 'calibrated':
      return t.colors.names.calibrated;
    case 'indexed':
      return t.colors.names.indexed;
  }
}

/** ICC 色彩空间按分量个数认：灰度、RGB、CMYK。 */
export function iccFamily(count: number): string {
  if (count === 1) return t.colors.modes.gray;
  return count === 4 ? t.colors.modes.cmyk : t.colors.modes.rgb;
}

/** 一个颜色叫什么，可以直接显示：`CMYK 100/60/0/10`、`专色 PANTONE 286 C（80%）`、`#1A6FD0`…… */
export function colorName(color: AppColor): string {
  const original = color.original;
  if (!original) return color.hex.toUpperCase();
  const { space, components } = original.color;
  if (space === 'cmyk') return format(t.colors.names.cmyk, { values: percentList(components) });
  if (space === 'gray') {
    return format(t.colors.names.gray, { value: percentValue(1 - (components[0] ?? 0)) });
  }
  const named = original.named;
  if (!named) return t.colors.names.other;
  switch (named.kind) {
    case 'separation':
    case 'deviceN':
      return format(t.colors.names.spot, { name: inkNames(color), tint: tintText(color) });
    case 'icc':
      return format(t.colors.names.icc, {
        space: iccFamily(components.length),
        values:
          components.length === 1
            ? `${percentValue(1 - (components[0] ?? 0))}%`
            : percentList(components),
      });
    default:
      return namedSpaceName(color);
  }
}

// ---------- 颜色面板的几种改法 ----------

/** 颜色面板里改的方式：`named` 是文件里定义的色彩空间（专色、ICC），只有现在就是它时才有。 */
export type ColorMode = 'rgb' | 'cmyk' | 'gray' | 'named';

/** 现在这个颜色原来是哪一种，缺省用哪一项。 */
export function modeOf(color: AppColor | null): ColorMode {
  const space = color?.original?.color.space;
  return space === 'cmyk' || space === 'gray' || space === 'named' ? space : 'rgb';
}

/** 一种改法的一个数值框：名字和最大值。RGB 是 0–255，别的是百分比。 */
export interface Channel {
  readonly label: string;
  readonly max: number;
}

/** 这种改法有哪几个数值。`named` 时看现在的颜色是什么色彩空间。 */
export function channelsOf(mode: ColorMode, color: AppColor | null): readonly Channel[] {
  const c = t.colors.channels;
  if (mode === 'rgb') return [c.r, c.g, c.b].map((label) => ({ label, max: 255 }));
  if (mode === 'cmyk') return [c.c, c.m, c.y, c.k].map((label) => ({ label, max: 100 }));
  if (mode === 'gray') return [{ label: c.k, max: 100 }];
  const original = color?.original;
  const named = original?.named;
  if (!original || !named) return [];
  const count = original.color.components.length;
  const labels: string[] = [];
  if (named.kind === 'separation' || named.kind === 'deviceN') {
    for (let i = 0; i < count; i++) labels.push(named.colorants[i] || c.tint);
  } else if (count === 1) {
    labels.push(c.k);
  } else if (count === 4) {
    labels.push(c.c, c.m, c.y, c.k);
  } else {
    labels.push(c.r, c.g, c.b);
  }
  return labels.slice(0, count).map((label) => ({ label, max: 100 }));
}

/** 只有一个分量的 ICC 灰度色彩空间：分量 1 是白，数值框里写黑的多少。 */
function invertedNamed(color: AppColor): boolean {
  const original = color.original;
  return original?.named?.kind === 'icc' && original.color.components.length === 1;
}

/** 按 `mode` 读出现在的数值（和 {@link channelsOf} 一一对应）；没有颜色时是空的。 */
export function channelValues(mode: ColorMode, color: AppColor): readonly number[] {
  const rgb = hexToRgb(color.hex) ?? [0, 0, 0];
  const original = color.original;
  if (mode === 'rgb') return rgb;
  if (mode === 'cmyk') {
    const cmyk = original?.color.space === 'cmyk' ? original.color.components : rgbToCmyk(rgb);
    return cmyk.map(percentValue);
  }
  if (mode === 'gray') {
    const gray =
      original?.color.space === 'gray' ? (original.color.components[0] ?? 0) : rgbToGray(rgb);
    return [percentValue(1 - gray)];
  }
  const components = original?.color.components ?? [];
  if (invertedNamed(color)) return [percentValue(1 - (components[0] ?? 0))];
  return components.map(percentValue);
}

/**
 * 按 `mode` 的数值写出一个颜色。看到的颜色先按公式估（引擎渲染的要另外问 `color.show`）；`base` 是改之前的颜色，
 * `named` 的色彩空间、估专色时用。`named` 但 `base` 不是 `named` 时返回 null。
 */
export function colorFromValues(
  mode: ColorMode,
  values: readonly number[],
  base: AppColor | null,
): AppColor | null {
  if (mode === 'rgb') return { hex: rgbToHex(values) };
  if (mode === 'cmyk') {
    const components = [0, 1, 2, 3].map((i) => unit((values[i] ?? 0) / 100));
    return {
      hex: rgbToHex(cmykToRgb(components)),
      original: { color: { space: 'cmyk', components } },
    };
  }
  if (mode === 'gray') {
    const gray = unit(1 - (values[0] ?? 0) / 100);
    return {
      hex: rgbToHex(grayToRgb(gray)),
      original: { color: { space: 'gray', components: [gray] } },
    };
  }
  const original = base?.original;
  if (!base || !original?.named || original.color.space !== 'named') return null;
  const components = original.color.components.map((old, i) =>
    values[i] === undefined ? old : unit(values[i]! / 100),
  );
  if (invertedNamed(base) && values[0] !== undefined) components[0] = unit(1 - values[0] / 100);
  const next: OriginalColor = { ...original, color: { ...original.color, components } };
  return { hex: estimateNamed(base, next), original: next };
}

/**
 * 引擎渲染的颜色回来之前，估一个看到的颜色。专色按浓度在纸白和原来的颜色之间插；ICC 按分量个数照 CMYK、RGB、灰度
 * 估；别的（几个墨一起的）照原来的。
 */
function estimateNamed(base: AppColor, next: OriginalColor): string {
  const components = next.color.components;
  const before = base.original?.color.components ?? [];
  const rgb = hexToRgb(base.hex) ?? [0, 0, 0];
  if (next.named?.kind === 'separation') {
    const was = unit(before[0]);
    const tint = unit(components[0]);
    // 原来浓度是 0 时看到的是纸白，认不出满墨是什么颜色，留着白
    if (was === 0) return base.hex;
    return rgbToHex(rgb.map((value) => 255 - (255 - value) * (tint / was)));
  }
  if (next.named?.kind === 'icc') {
    if (components.length === 4) return rgbToHex(cmykToRgb(components));
    if (components.length === 1) return rgbToHex(grayToRgb(components[0]!));
    return rgbToHex(components.map((value) => value * 255));
  }
  return base.hex;
}

// ---------- 文档里的颜色 ----------

/** 几页上用到的颜色合起来：同一种颜色算一项，几处加在一起；用得多的在前（一样多时按页的先后）。 */
export function mergeColors(pages: ReadonlyMap<number, readonly UsedColorInfo[]>): UsedColorInfo[] {
  const merged = new Map<string, { color: AppColor; count: number }>();
  for (const page of [...pages.keys()].sort((a, b) => a - b)) {
    for (const { color, count } of pages.get(page) ?? []) {
      const key = colorKey(color);
      const seen = merged.get(key);
      if (seen) seen.count += count;
      else merged.set(key, { color, count });
    }
  }
  // sort 是稳定的：一样多的保持出现的先后
  return [...merged.values()].sort((a, b) => b.count - a.count);
}
