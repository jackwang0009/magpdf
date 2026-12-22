/**
 * 有框的文本（`extra.boxWidth` 大于 0，方案 10.6）：框的参数、放不下时说什么；模拟文档、假引擎里估算框里的字
 * 排成什么样。真正的换行、缩小字号在引擎里（《组件参数定义》4.1）。
 */
import { format, t } from '../i18n';
import { mmToPt, ptToMm } from '../geometry';
import { formatParamNumber, readParam } from './componentParams';
import type { ComponentValues } from './components';
import type { PageObject } from './types';

/** 超出框时怎么办（`extra.overflow`）：不处理、缩小字号、只提醒。 */
export type TextOverflow = 'none' | 'shrink' | 'warn';

export interface BoxSettings {
  /** 框宽（pt，组件自己的坐标里） */
  readonly width: number;
  /** 框高（pt）；0 是不限高 */
  readonly height: number;
  readonly overflow: TextOverflow;
  /** 缩小字号最小缩到多少（pt） */
  readonly minSize: number;
}

/** 框拖出来小于这个就当点了一下；拖控制点改框时也不让它比这个还小（pt）。 */
export const MIN_BOX_PT = mmToPt(2);

/** 拖出来的框宽、框高（pt）取整到 0.01 mm：属性面板里按 mm 显示，免得写成 60.0004 mm。 */
export function roundBoxLength(points: number): number {
  return mmToPt(Math.round(ptToMm(points) * 100) / 100);
}

/** 文本组件现在的框；没有框（或者不是有框的文本）时是 null。 */
export function boxSettings(values: ComponentValues): BoxSettings | null {
  const width = Number(readParam(values, 'extra.boxWidth') ?? 0);
  if (!(width > 0)) return null;
  const height = Number(readParam(values, 'extra.boxHeight') ?? 0);
  const overflow = readParam(values, 'extra.overflow');
  const minSize = Number(readParam(values, 'extra.minSize') ?? 6);
  return {
    width,
    height: height > 0 ? height : 0,
    overflow: overflow === 'shrink' || overflow === 'warn' ? overflow : 'none',
    minSize,
  };
}

/** 框里的字排成什么样（估的）。 */
export interface EstimatedBox {
  /** 实际用的字号 */
  readonly size: number;
  /** 放不下（只在缩小字号、只提醒时算） */
  readonly overflow: boolean;
  /** 换好行的各行 */
  readonly lines: readonly string[];
  /** 框的高：限高时就是框高，不限高时是各行排出来的高 */
  readonly height: number;
}

/** 估字宽用：ASCII 字符 0.55 em，别的 1 em。 */
function charWidth(ch: string): number {
  return ch.charCodeAt(0) < 0x80 ? 0.55 : 1;
}

/** 这几个字大约多宽（pt）。 */
function textWidth(text: string, size: number): number {
  return [...text].reduce((sum, ch) => sum + charWidth(ch) * size, 0);
}

/** 一段（手动换行之间的一行）按框宽拆开：英文尽量断在空格处，别的在字符间断。 */
function wrap(line: string, size: number, width: number): string[] {
  const lines: string[] = [];
  let current = '';
  for (const ch of line) {
    if (current !== '' && textWidth(current + ch, size) > width + 0.01) {
      const space = current.lastIndexOf(' ');
      if (space > 0 && /[\x21-\x7e]/.test(ch)) {
        // 半个英文词挪到下一行
        lines.push(current.slice(0, space).trimEnd());
        current = current.slice(space + 1);
      } else {
        lines.push(current.trimEnd());
        current = '';
        // 断行处的空格去掉
        if (ch === ' ') continue;
      }
    }
    current += ch;
  }
  lines.push(current);
  return lines;
}

/**
 * 估算有框的文本排成什么样（模拟文档、假引擎用，和引擎的结果只是大概一致）：按字宽换行，缩小字号的话每次
 * 小 0.5 pt 直到放得下或者到最小字号。没有框时是 null。
 */
export function estimateTextBox(values: ComponentValues): EstimatedBox | null {
  const box = boxSettings(values);
  if (!box) return null;
  const lineHeight = Number(readParam(values, 'extra.lineHeight') ?? 1.2);
  const paragraphs = values.content.replace(/\r\n?/g, '\n').replace(/\t/g, '    ').split('\n');
  const layout = (size: number) => {
    const lines = paragraphs.flatMap((paragraph) => wrap(paragraph, size, box.width));
    const widest = Math.max(...lines.map((line) => textWidth(line, size)));
    // 第一行的顶到最后一行基线再往下 0.21 字号
    const needed = (lines.length - 1) * lineHeight * size + 1.03 * size;
    const fits = widest <= box.width + 0.01 && (box.height === 0 || needed <= box.height + 0.01);
    return { lines, fits, height: box.height || lines.length * lineHeight * size };
  };
  let size = values.size;
  let result = layout(size);
  if (box.overflow === 'shrink') {
    while (!result.fits && size > box.minSize) {
      size = Math.max(box.minSize, size - 0.5);
      result = layout(size);
    }
  }
  return {
    size,
    overflow: box.overflow !== 'none' && !result.fits,
    lines: result.lines,
    height: result.height,
  };
}

/** 放不下时属性面板上写的话。 */
export function overflowText(object: PageObject): string {
  const component = object.component!;
  return boxSettings(component.values)?.overflow === 'warn'
    ? t.field.overflowed
    : format(t.field.shrunk, { size: formatParamNumber(component.box!.size) });
}

/** 放不下时状态栏上说的话：带上字段名（没起名的用内容开头几个字）。 */
export function overflowStatus(object: PageObject): string {
  const component = object.component!;
  const first = Array.from(component.values.content.split(/[\r\n]/)[0]!);
  const snippet = first.length > 12 ? `${first.slice(0, 12).join('')}…` : first.join('');
  const values = {
    name: component.field?.name ?? (snippet || t.components.items[component.kind]),
  };
  return boxSettings(component.values)?.overflow === 'warn'
    ? format(t.field.overflowedStatus, values)
    : format(t.field.shrunkStatus, { ...values, size: formatParamNumber(component.box!.size) });
}

/**
 * 改完之后第一个放不下的对象（给状态栏说一次）：原来就放不下、字和参数都没变的不算。`before`、`after`
 * 是这一页改之前、改之后的对象。
 */
export function newlyOverflowing(
  before: readonly PageObject[],
  after: readonly PageObject[],
): PageObject | null {
  const old = new Map(before.map((object) => [object.id, object]));
  return (
    after.find(
      (object) => object.component?.box?.overflow && !sameOverflow(old.get(object.id), object),
    ) ?? null
  );
}

function sameOverflow(before: PageObject | undefined, after: PageObject): boolean {
  const was = before?.component;
  const now = after.component!;
  return (
    was?.box?.overflow === true &&
    was.box.size === now.box!.size &&
    sortedJson(was.values) === sortedJson(now.values)
  );
}

/** 键按字母排好的 JSON：引擎每次给的 `extra` 键的先后可能不一样。 */
function sortedJson(value: unknown): string {
  return JSON.stringify(value, (_key, entry: unknown) =>
    entry && typeof entry === 'object' && !Array.isArray(entry)
      ? Object.fromEntries(Object.entries(entry).sort(([a], [b]) => a.localeCompare(b)))
      : entry,
  );
}
