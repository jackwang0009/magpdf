import type { WrongNumber } from '@magpdf/protocol';
import type { DocumentEditor } from '../document/documentEditor';
import { quadBounds } from '../document/ocr';
import type { PageObject, PageSnapshot } from '../document/types';
import { engineIds, pageOfObject } from '../engine/objectIds';
import { isEngineRestarted } from '../engine/transport';
import type { Point, Rect } from '../geometry';
import { format, t } from '../i18n';
import type { DocumentState, EditorStore } from './editorStore';

/**
 * 按页查原有文字里校验位不对的箱号、空运单号（`text.checkNumbers`）：打开以后空闲时查，看得见的页先查，一次只有
 * 一页在查，画面还没画完时让路。页面内容（或者藏起来的对象）变了只重查那一页；重查完之前，字没动过的那几个照样
 * 标着（{@link carryNumbers}）。页面上画虚线框、信息面板列出来都用这里的结果。
 */

/** 改过的页等这么久没再变才重查（连着改字时不是每改一下就查一遍） */
export const NUMBER_RESCAN_DELAY_MS = 500;
/** 打开、切换文档、改了东西以后等这么久才开始查 */
const START_DELAY_MS = 300;
/** 一页查完隔这么久查下一页：记下结果以后叠加层先画完这一帧 */
const NEXT_PAGE_DELAY_MS = 30;
/** 画面还在画时过这么久再看一次；等够 {@link BUSY_LIMIT_MS} 不再让（画面一直画不完时也能查完） */
const BUSY_WAIT_MS = 100;
const BUSY_LIMIT_MS = 3000;

export interface NumberPageEntry {
  /** 查的时候这一页的样子，见 {@link numberStamp}；和现在的对不上就要重查 */
  readonly stamp: string;
  /** 查出来的（从上到下），页面改了以后只留字没动过的（{@link carryNumbers}）；没查成是 null */
  readonly numbers: readonly WrongNumber[] | null;
}

/** 一条查出来的编号和它在哪一页（页序号）。 */
export interface FoundNumber {
  readonly page: number;
  readonly number: WrongNumber;
}

/** 页在结果里按什么记：引擎的页面编号（页挪了位置跟着走）。 */
export function numberPageKey(page: PageSnapshot): number {
  return page.key ?? page.index;
}

/** 藏起来的对象按页分好（页序号 → 引擎编号）。每一页都要问，页多、藏得多时不各过滤一遍 */
const hiddenByPage = new WeakMap<readonly string[], ReadonlyMap<number, string>>();

function hiddenOn(hidden: readonly string[] | undefined, page: number): string {
  if (!hidden?.length) return '';
  let pages = hiddenByPage.get(hidden);
  if (!pages) {
    const lists = new Map<number, string[]>();
    for (const id of hidden) {
      const index = pageOfObject(id);
      if (index === null) continue;
      const list = lists.get(index);
      if (list) list.push(id);
      else lists.set(index, [id]);
    }
    pages = new Map([...lists].map(([index, ids]) => [index, engineIds(ids).join(' ')]));
    hiddenByPage.set(hidden, pages);
  }
  return pages.get(page) ?? '';
}

/** 这一页的样子：画面的修订号和藏起来的对象，变了就要重查。 */
export function numberStamp(doc: DocumentState, page: number): string {
  const revision = doc.snapshot.pages[page]?.revision ?? doc.snapshot.version;
  return `${revision}/${hiddenOn(doc.hidden, page)}`;
}

/** 这一页现在还算数的结果；没查过、过时了是 undefined。 */
export function currentNumberPage(
  doc: DocumentState | undefined,
  page: number,
): NumberPageEntry | undefined {
  const snapshot = doc?.snapshot.pages[page];
  if (!doc || !snapshot) return undefined;
  const entry = doc.numberPages?.get(numberPageKey(snapshot));
  return entry && entry.stamp === numberStamp(doc, page) ? entry : undefined;
}

/** 这一页上现在要标出来的编号。页面刚改过、还没重查完时，是字没动过的那几个。 */
export function shownNumbers(doc: DocumentState | undefined, page: number): readonly WrongNumber[] {
  const snapshot = doc?.snapshot.pages[page];
  return (snapshot && doc?.numberPages?.get(numberPageKey(snapshot))?.numbers) ?? [];
}

/** 整份文档现在查到的编号，按页、页里从上到下。 */
export function foundNumbers(doc: DocumentState | undefined): readonly FoundNumber[] {
  return (doc?.snapshot.pages ?? []).flatMap((_, page) =>
    shownNumbers(doc, page).map((number) => ({ page, number })),
  );
}

/**
 * 文档从 `before` 变成 `after`（对象列表换了、藏了对象）：写着编号的字还在原处的留着，挪了、改了、删了、藏了的马上
 * 去掉，这一页等着重查。这样改页面上别的东西时框和清单不会先消失、过一会儿又回来。
 */
export function carryNumbers(before: DocumentState, after: DocumentState): DocumentState {
  const entries = after.numberPages;
  if (!entries) return after;
  if (before.snapshot.pages === after.snapshot.pages && before.hidden === after.hidden)
    return after;
  let kept: Map<number, NumberPageEntry> | null = null;
  let earlier: Map<number, PageSnapshot> | null = null;
  for (const page of after.snapshot.pages) {
    const key = numberPageKey(page);
    const numbers = entries.get(key)?.numbers;
    if (!numbers?.length) continue;
    earlier ??= new Map(before.snapshot.pages.map((old) => [numberPageKey(old), old]));
    const old = earlier.get(key)?.objects ?? [];
    // 原来还没有对象列表的（刚列出来），没什么可比
    if (old.length === 0 || (old === page.objects && before.hidden === after.hidden)) continue;
    const still = numbers.filter((number) => isUntouched(number, old, page.objects, after.hidden));
    if (still.length === numbers.length) continue;
    kept ??= new Map(entries);
    // 样子写成空的：修改没做成、页面又回到原样时也要重查
    kept.set(key, { stamp: '', numbers: still });
  }
  return kept ? { ...after, numberPages: kept } : after;
}

/** 写着这个编号的对象（一行字、几段拼成的一行，或者装着它的内容组）是不是都原样在原处、没藏起来。 */
function isUntouched(
  number: WrongNumber,
  before: readonly PageObject[],
  after: readonly PageObject[],
  hidden: readonly string[] | undefined,
): boolean {
  const bounds = quadBounds(number.quad.map(([x, y]) => ({ x, y })));
  const carriers = before.filter(
    (object) =>
      object.type !== 'path' &&
      object.type !== 'image' &&
      object.type !== 'shading' &&
      !object.component &&
      !object.ocrText &&
      overlaps(object.bbox, bounds),
  );
  return (
    carriers.length > 0 &&
    carriers.every((old) =>
      after.some(
        (now) =>
          now.type === old.type &&
          now.name === old.name &&
          sameRect(now.bbox, old.bbox) &&
          !hidden?.includes(now.id),
      ),
    )
  );
}

/** 两个框在同一行上、左右有重叠（挨着的上一行、下一行不算）。 */
function overlaps(a: Rect, b: Rect): boolean {
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return width > 0.5 && height > Math.min(a.height, b.height) / 2;
}

function sameRect(a: Rect, b: Rect): boolean {
  const near = (x: number, y: number) => Math.abs(x - y) < 0.05;
  return near(a.x, b.x) && near(a.y, b.y) && near(a.width, b.width) && near(a.height, b.height);
}

/** 查到哪了：一共几页、查过几页（没查成的也算）、几页没查成。 */
export function numberProgress(doc: DocumentState): {
  total: number;
  done: number;
  failed: number;
} {
  const entries = doc.snapshot.pages.map((_, page) => currentNumberPage(doc, page));
  return {
    total: entries.length,
    done: entries.filter(Boolean).length,
    failed: entries.filter((entry) => entry?.numbers === null).length,
  };
}

/** 点（页面坐标）在哪个编号的框里；框是四个点按顺序围成的凸四边形。没有是 undefined。 */
export function numberAt(
  doc: DocumentState | undefined,
  page: number,
  point: Point,
): WrongNumber | undefined {
  return shownNumbers(doc, page).find(({ quad }) => {
    const sides = quad.map(([ax, ay], index) => {
      const [bx, by] = quad[(index + 1) % quad.length] ?? [ax, ay];
      return Math.sign((bx - ax) * (point.y - ay) - (by - ay) * (point.x - ax));
    });
    return sides.some((side) => side !== 0) && !(sides.includes(1) && sides.includes(-1));
  });
}

/** 页面上虚线框的悬停说明：“箱号 CSQU3054380 的校验位应为 3。” */
export function numberHint(number: WrongNumber): string {
  return format(t.numberCheck.hint, numberWords(number));
}

/** 信息面板列表里的一条。 */
export function numberItem({ page, number }: FoundNumber): string {
  return format(t.numberCheck.item, { ...numberWords(number), page: page + 1 });
}

function numberWords(number: WrongNumber): { kind: string; text: string; digit: string } {
  return {
    kind: t.numberCheck.kinds[number.kind],
    text: number.text,
    // 改正的写法只换了校验位（最后一位）
    digit: number.corrected.slice(-1),
  };
}

export interface NumberScanHost {
  /** 这份文档的画面还没画完：瓦片和修改命令先走 */
  busy(documentId: string): boolean;
  /** 现在看得见的页（页序号） */
  visiblePages(documentId: string): readonly number[];
}

/** 下一页要查的：先看得见的，再从当前页往后、回头；都查过了是 null。 */
function nextPage(doc: DocumentState, visible: readonly number[]): number | null {
  const total = doc.snapshot.pages.length;
  const onward = Array.from({ length: total }, (_, i) => (doc.currentPage + i) % total);
  return [...visible, ...onward].find((page) => !currentNumberPage(doc, page)) ?? null;
}

/** 在后台按页查当前文档。返回停止的函数。 */
export function scanNumbers(
  store: EditorStore,
  editorOf: (documentId: string) => DocumentEditor | null | undefined,
  host: NumberScanHost,
): () => void {
  let stopped = false;
  let running = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** 为让路已经等了多久 */
  let waited = 0;
  /** 在等它停下来的改过的页（文档、页、样子）和开始等的时刻 */
  let settling: { readonly key: string; readonly since: number } | null = null;

  const later = (delay: number) => {
    clearTimeout(timer);
    timer = setTimeout(() => void step(), delay);
  };

  const step = async () => {
    const state = store.getState();
    const documentId = state.activeDocumentId;
    const doc = documentId === null ? undefined : state.documents[documentId];
    if (stopped || running || documentId === null || !doc || doc.numberCheckOff) return;
    const editor = editorOf(documentId);
    if (!editor?.checkNumbers) return;
    const page = nextPage(doc, host.visiblePages(documentId));
    const snapshot = page === null ? undefined : doc.snapshot.pages[page];
    if (page === null || !snapshot) return;
    const key = numberPageKey(snapshot);
    const stamp = numberStamp(doc, page);
    // 查过、又改了的页：等它停下来再查
    if (doc.numberPages?.has(key)) {
      const wanted = `${documentId}/${key}/${stamp}`;
      if (settling?.key !== wanted) settling = { key: wanted, since: Date.now() };
      const left = settling.since + NUMBER_RESCAN_DELAY_MS - Date.now();
      if (left > 0) {
        later(left);
        return;
      }
    }
    if (waited < BUSY_LIMIT_MS && host.busy(documentId)) {
      waited += BUSY_WAIT_MS;
      later(BUSY_WAIT_MS);
      return;
    }
    waited = 0;
    running = true;
    let numbers: readonly WrongNumber[] | null = null;
    /** 引擎按哪个版本的文档查的；没查成是 0 */
    let version = 0;
    let off = false;
    try {
      const result = await editor.checkNumbers(page);
      if (result) ({ numbers, version } = result);
      else off = true;
    } catch (error) {
      // 引擎重启：过一会儿再查，那时页面已经换了新样子
      if (isEngineRestarted(error)) {
        if (!stopped) later(START_DELAY_MS);
        return;
      }
    } finally {
      running = false;
    }
    if (stopped) return;
    const now = store.getState().documents[documentId];
    const index = now?.snapshot.pages.findIndex((other) => numberPageKey(other) === key) ?? -1;
    if (off) store.getState().setNumberCheckOff(documentId);
    // 引擎比界面走得靠前（`doc.changed` 还没到）：结果先不记，等界面跟上再查
    else if (now && version > now.snapshot.version) {
      later(BUSY_WAIT_MS);
      return;
    }
    // 查的时候改了、撤销了、页删了、文档关了：这次的结果不要了，按新的样子再查
    else if (now && index >= 0 && numberStamp(now, index) === stamp) {
      store.getState().setNumberPage(documentId, key, { stamp, numbers });
    }
    later(NEXT_PAGE_DELAY_MS);
  };

  // 换了文档、内容变了、藏了对象：停一会儿接着查。别的（鼠标位置、选区、滚动）不管：查的时候按最新的页算
  const unsubscribe = store.subscribe((state, previous) => {
    const id = state.activeDocumentId;
    const doc = id === null ? undefined : state.documents[id];
    const before = previous.documents[previous.activeDocumentId ?? ''];
    if (
      id !== previous.activeDocumentId ||
      doc?.snapshot !== before?.snapshot ||
      doc?.hidden !== before?.hidden
    ) {
      if (!running) later(START_DELAY_MS);
    }
  });
  later(START_DELAY_MS);
  return () => {
    stopped = true;
    clearTimeout(timer);
    unsubscribe();
  };
}
