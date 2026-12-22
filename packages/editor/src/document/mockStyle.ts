import type { StyleInfo } from './documentEditor';
import type { PageObject } from './types';

/** 模拟文档的颜色：方块的填充和描边，文字、文字条的颜色。属性面板、字符面板读它，颜色面板和吸管也是。 */
export function mockStyle(object: PageObject): StyleInfo {
  const look = object.appearance;
  if (look?.kind === 'rect') {
    const stroke = look.stroke ?? null;
    return {
      fill: look.fill ?? null,
      stroke,
      ...(stroke ? { lineWidth: look.strokeWidth ?? 1, dash: 'solid' as const } : {}),
      opacity: 1,
    };
  }
  if (look?.kind === 'text' || look?.kind === 'textBars') return { fill: look.color, stroke: null };
  return { fill: null, stroke: null };
}
