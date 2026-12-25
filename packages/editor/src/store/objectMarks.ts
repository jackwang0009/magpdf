/**
 * 对象身上要提醒的事（《交互设计》4.3）：条码回读读不出、对不上、别的问题，框里的字放不下，组件是更新版本的软件做的，
 * 内容被别的软件改过。图层面板行末尾的记号、画布选框角上的记号都问这里，判断只写一处。
 */
import type { BarcodeRead } from '@magpdf/protocol';
import { overflowText } from '../document/textBox';
import type { PageObject } from '../document/types';
import { format, t } from '../i18n';
import { isReadError, readProblemText } from '../shell/barcodeCheck';
import { currentRead, readProblems } from './barcodeReads';
import type { DocumentState } from './editorStore';

/** 记号从重到轻：红圆点、黄三角、太新的锁、改过的灰感叹号。几样都有时只画最重的。 */
export type MarkKind = 'error' | 'warning' | 'tooNew' | 'modified';

export interface ObjectMark {
  readonly kind: MarkKind;
  /** 这个对象上各样事的说明，重的在前，用“；”连着：悬停和读屏用 */
  readonly note: string;
}

/** 回读查出的问题：读不出来、对不上是错误，别的是提醒。 */
export interface ReadMark {
  readonly error: boolean;
  readonly note: string;
}

/** 读出来的结果里有问题才有标记。 */
export function readMark(result: BarcodeRead): ReadMark | null {
  const problems = readProblems(result);
  if (problems.length === 0) return null;
  const listed = [...new Set(problems.map(readProblemText))].join(t.barcodeRead.problemSeparator);
  return {
    error: problems.some(isReadError),
    note: format(t.barcodeRead.mark, { problems: listed }),
  };
}

/** 查过回读、结果现在还算数、有问题的对象（按对象 id）。 */
export function barcodeMarks(doc: DocumentState | undefined): ReadonlyMap<string, ReadMark> {
  const marks = new Map<string, ReadMark>();
  for (const id of doc?.barcodeReads?.keys() ?? []) {
    const result = currentRead(doc, id)?.result;
    const mark = result ? readMark(result) : null;
    if (mark) marks.set(id, mark);
  }
  return marks;
}

/** 这个对象要画什么记号；`read` 是它回读查出的问题（{@link barcodeMarks}）。没有要提醒的是 null。 */
export function objectMark(object: PageObject, read: ReadMark | undefined): ObjectMark | null {
  const component = object.component;
  const found: ObjectMark[] = [];
  if (read) found.push({ kind: read.error ? 'error' : 'warning', note: read.note });
  if (component?.box?.overflow) found.push({ kind: 'warning', note: overflowText(object) });
  if (component?.tooNew) found.push({ kind: 'tooNew', note: t.layers.tooNew });
  if (component?.modified) found.push({ kind: 'modified', note: t.layers.modified });
  const [heaviest] = found;
  if (!heaviest) return null;
  return { kind: heaviest.kind, note: found.map((each) => each.note).join('；') };
}
