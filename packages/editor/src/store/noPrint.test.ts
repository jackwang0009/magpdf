// 设为不打印、恢复打印的统一入口：写哪一句、什么时候做不了、模拟文档怎么改、发给引擎什么。
import { describe, expect, it } from 'vitest';
import type { DocumentEditor, MetaPatch, MetaTarget } from '../document/documentEditor';
import type { PageObject, PageSnapshot } from '../document/types';
import { format, t } from '../i18n';
import { createEditorStore } from './editorStore';
import { noPrintOffer, noPrintOnPage, toggleNoPrint } from './noPrint';

const box = { x: 0, y: 0, width: 10, height: 10 };
const object = (id: string, extra: Partial<PageObject> = {}): PageObject => ({
  id,
  type: 'path',
  name: id,
  bbox: box,
  ...extra,
});

/** 第 1 页：1、2 单独的（2 锁着），3 套打底图，4 识别文字层；第 2 页：5 已经不打印。第 3 页只能叠加：6 原有、7 新加。 */
function pages(): PageSnapshot[] {
  const page = (index: number, objects: PageObject[], overlayOnly = false): PageSnapshot => ({
    index,
    width: 300,
    height: 440,
    objects,
    ...(overlayOnly ? { overlayOnly: { reason: '测试' } } : {}),
  });
  return [
    page(0, [
      object('p0-1'),
      object('p0-2', { locked: true }),
      object('p0-3', { backdrop: true, locked: true }),
      object('p0-4', { ocrText: true }),
    ]),
    page(1, [object('p1-5', { noPrint: true })]),
    page(2, [object('p2-6'), object('p2-7', { added: true })], true),
  ];
}

function setup() {
  const store = createEditorStore();
  store.getState().openDocument({
    id: 'doc',
    name: '合同.pdf',
    dirty: false,
    version: 0,
    pages: pages(),
  });
  const calls: { target: MetaTarget; patch: MetaPatch }[] = [];
  const editor = {
    setMeta: (target: MetaTarget, patch: MetaPatch) => {
      calls.push({ target, patch });
    },
  } as unknown as DocumentEditor;
  const doc = () => store.getState().documents['doc']!;
  const object = (id: string) =>
    doc()
      .snapshot.pages.flatMap((each) => each.objects)
      .find((each) => each.id === id)!;
  const status = () => store.getState().statusMessage?.text;
  return { store, editor, calls, doc, object, status };
}

describe('不打印：菜单上那一项', () => {
  it('全是不打印的写“恢复打印”，一部分是、一个都不是写“设为不打印”', () => {
    const { doc, editor } = setup();
    expect(noPrintOffer(doc(), ['p1-5'], editor)).toEqual({ restore: true, blocked: null });
    expect(noPrintOffer(doc(), ['p0-1', 'p1-5'], editor).restore).toBe(false);
    expect(noPrintOffer(doc(), ['p0-1'], editor).restore).toBe(false);
  });

  it('做不了的原因：没选、套打底图、识别出的文字层；锁定的能设', () => {
    const { doc, editor } = setup();
    expect(noPrintOffer(doc(), [], editor).blocked).toBe(t.grouping.nothingSelected);
    expect(noPrintOffer(doc(), ['p0-1', 'p0-3'], editor).blocked).toBe(t.noPrint.backdrop);
    expect(noPrintOffer(doc(), ['p0-4'], editor).blocked).toBe(t.noPrint.ocrText);
    expect(noPrintOffer(doc(), ['p0-2'], editor).blocked).toBeNull();
    expect(noPrintOffer(doc(), ['p0-1'], {} as DocumentEditor).blocked).toBe(t.noPrint.unsupported);
  });

  it('只能叠加内容的页上原有的设不了、新加的可以；整份不许修改时说权限', () => {
    const { store, doc, editor } = setup();
    expect(noPrintOffer(doc(), ['p2-6'], editor).blocked).toBe(t.noPrint.overlayOnly);
    expect(noPrintOffer(doc(), ['p2-7'], editor).blocked).toBeNull();
    store.getState().setProtection('doc', {
      permissions: { print: 'full', modify: false, copy: true, assemble: false },
    });
    expect(noPrintOffer(doc(), ['p0-1'], editor).blocked).toBe(t.permission.modify);
  });
});

describe('不打印：做', () => {
  it('模拟文档在界面上改，记“设为不打印”“恢复打印”，状态栏说几个', () => {
    const { store, doc, object, status } = setup();
    toggleNoPrint(store, 'doc', ['p0-1', 'p1-5'], null);
    expect(object('p0-1').noPrint).toBe(true);
    expect(doc().history.at(-1)).toBe(t.history.noPrint);
    expect(status()).toBe(format(t.noPrint.done, { n: 1 }));
    toggleNoPrint(store, 'doc', ['p0-1', 'p1-5'], null);
    expect(object('p0-1').noPrint).toBeUndefined();
    expect(object('p1-5').noPrint).toBeUndefined();
    expect(doc().history.at(-1)).toBe(t.history.restorePrint);
    expect(status()).toBe(format(t.noPrint.restored, { n: 2 }));
  });

  it('引擎文档按页发 edit.setMeta，本来就是这样的页不发', () => {
    const { store, editor, calls } = setup();
    toggleNoPrint(store, 'doc', ['p0-1', 'p0-2', 'p1-5', 'p2-7'], editor);
    expect(calls).toEqual([
      { target: { ids: ['p0-1', 'p0-2'] }, patch: { noPrint: true } },
      { target: { ids: ['p2-7'] }, patch: { noPrint: true } },
    ]);
  });

  it('做不了时状态栏说原因，什么也不发', () => {
    const { store, editor, calls, status } = setup();
    toggleNoPrint(store, 'doc', ['p0-3'], editor);
    expect(calls).toEqual([]);
    expect(status()).toBe(t.noPrint.backdrop);
  });

  it('数一页上设为不打印的', () => {
    const { doc } = setup();
    expect([0, 1, 9].map((page) => noPrintOnPage(doc(), page))).toEqual([0, 1, 0]);
  });
});
