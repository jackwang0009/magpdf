import type { KeyboardEvent } from 'react';

/** 这些键在滑块上是滑块自己的。 */
const SLIDER_KEYS = [
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'ArrowDown',
  'Home',
  'End',
  'PageUp',
  'PageDown',
  'Tab',
  ' ',
];

/** 滑块（`input[type=range]`）的 `onKeyDown`：上面这些键不往外传，免得外壳当成挪对象、切换面板。 */
export function keepSliderKeys(event: KeyboardEvent): void {
  if (SLIDER_KEYS.includes(event.key)) event.stopPropagation();
}
