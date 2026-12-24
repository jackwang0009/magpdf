import type { BarcodeRead, BarcodeReadProblem } from '@magpdf/protocol';
import { hasBarcode } from '../document/components';
import type { DocumentEditor } from '../document/documentEditor';
import type { PageObject } from '../document/types';
import { pageOfObject } from '../engine/objectIds';
import { describeError, isEngineRestarted } from '../engine/transport';
import { findObject } from './editorStore';
import type { DocumentState, EditorStore } from './editorStore';

/**
 * 选中一个对象时读它里面的条码（`barcode.read`）：条码组件看回读检查过没过，图片、内容组、路径看读得出什么
 * （《交互设计》4.2）。结果只对得上查的那一刻：文档版本、所在页的画面、这一页藏着的对象有一样变了，旧的结果
 * 就不显示了（图层面板的标记也跟着没了），再选中它时重新查。
 */
export type BarcodeReadEntry = {
  /** 查的时候对象所在页的样子，见 {@link readStamp} */
  readonly stamp: string;
} & (
  | { readonly result: BarcodeRead }
  /** 没查成：引擎说的原因 */
  | { readonly result: null; readonly failed: string }
);

/** 选中一个对象停这么久再查（《方案》11.3），连着点别的对象时不一个个查过去。 */
export const BARCODE_READ_DELAY_MS = 300;

/** 这个对象要不要读条码：带条码的组件，或者里面可能有条码的图片、内容组、路径。 */
export function canReadBarcode(object: PageObject): boolean {
  if (object.component) return hasBarcode(object.component.kind, object.component.values);
  return object.type === 'image' || object.type === 'form' || object.type === 'path';
}

/** 现在要读的是哪个对象：正好选中一个、要读条码、没藏起来的；没有是 null。 */
export function readTarget(doc: DocumentState | undefined): string | null {
  const id = doc?.selection.length === 1 ? doc.selection[0] : undefined;
  if (!doc || id === undefined || doc.hidden?.includes(id)) return null;
  const object = findObject(doc, id)?.object;
  return object && canReadBarcode(object) ? id : null;
}

/** 读条码时对象所在页的样子；对象不在了是 null。 */
export function readStamp(doc: DocumentState, id: string): string | null {
  const found = findObject(doc, id);
  if (!found) return null;
  const hidden = doc.hidden?.filter((other) => pageOfObject(other) === found.page) ?? [];
  const revision = doc.snapshot.pages[found.page]?.revision ?? '';
  return `${doc.snapshot.version}/${revision}/${hidden.join(' ')}`;
}

/** 对得上现在样子的读取结果；没查过、过时了是 undefined。 */
export function currentRead(
  doc: DocumentState | undefined,
  id: string,
): BarcodeReadEntry | undefined {
  const entry = doc?.barcodeReads?.get(id);
  return doc && entry && entry.stamp === readStamp(doc, id) ? entry : undefined;
}

/** 读出来的全部问题：条码组件的在 `checks` 里，别的对象的在各个条码上。 */
export function readProblems(result: BarcodeRead): readonly BarcodeReadProblem[] {
  return result.checks ?? result.barcodes.flatMap((barcode) => barcode.problems);
}

/**
 * 选中对象时读它的条码：停 {@link BARCODE_READ_DELAY_MS} 再查，结果回来时样子变了、文档关了就扔掉。返回停止
 * 监视的函数。
 */
export function watchSelectedBarcode(
  store: EditorStore,
  editorOf: (documentId: string) => DocumentEditor | null | undefined,
): () => void {
  let scheduled: string | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  /** 发出去还没回来的，同一个样子的同一个对象不重复发 */
  const reading = new Set<string>();

  const read = async (documentId: string, id: string, stamp: string, key: string) => {
    const editor = editorOf(documentId);
    if (!editor?.readBarcode || reading.has(key)) return;
    reading.add(key);
    /** null 是引擎还没有这个功能 */
    let entry: BarcodeReadEntry | null;
    try {
      const result = await editor.readBarcode(id);
      entry = result && { stamp, result };
    } catch (error) {
      // 引擎重启以后页面换新的样子，还选着的话会再查
      if (isEngineRestarted(error)) return;
      entry = { stamp, result: null, failed: describeError(error) };
    } finally {
      reading.delete(key);
    }
    const doc = store.getState().documents[documentId];
    // 查的时候改了、撤销了、藏了对象、关了文档：旧的结果不记
    if (stopped || !doc || readStamp(doc, id) !== stamp) return;
    // 这份文档不再问，面板里也不留“正在检查…”
    if (!entry) store.getState().setBarcodeReadOff(documentId);
    // 引擎已经往前走了（`doc.changed` 还没到）的话不记，等它到了样子变了再查
    else if (!entry.result || entry.result.version === doc.snapshot.version) {
      store.getState().setBarcodeRead(documentId, id, entry);
    }
  };

  const check = () => {
    const state = store.getState();
    const documentId = state.activeDocumentId;
    const doc = documentId === null ? undefined : state.documents[documentId];
    const id = doc?.barcodeReadOff ? null : readTarget(doc);
    const stamp = doc && id !== null ? readStamp(doc, id) : null;
    const key = stamp === null ? null : `${documentId}/${id}/${stamp}`;
    if (key === scheduled) return;
    scheduled = key;
    clearTimeout(timer);
    if (key === null || stamp === null || id === null || documentId === null) return;
    // 这个样子的已经查成过
    if (currentRead(doc, id)?.result) return;
    timer = setTimeout(() => void read(documentId, id, stamp, key), BARCODE_READ_DELAY_MS);
  };

  const unsubscribe = store.subscribe(check);
  check();
  return () => {
    stopped = true;
    clearTimeout(timer);
    unsubscribe();
  };
}
