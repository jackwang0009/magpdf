import type { DocPermissions } from '@magpdf/protocol';
import { describe, expect, it } from 'vitest';
import type { PageObject, PageSnapshot } from '../document/types';
import { format, t } from '../i18n';
import { createEditorStore } from './editorStore';
import {
  addBlockedEverywhereByPage,
  addBlockedOnPages,
  addBlockedReason,
  documentRestriction,
  isFrozenObject,
  lowQualityPrint,
  permitted,
  readOnlyReason,
  restrictedItems,
  restrictedNeed,
} from './pageAccess';

const REASON = '这一页的内容组借用页面的资源，改了会变样，暂时改不了';
const readOnly = { overlayOnly: { reason: REASON, readOnly: true as const } };
const addOnly = { overlayOnly: { reason: '测试' } };

function open(...patches: Partial<PageSnapshot>[]) {
  const store = createEditorStore();
  store.getState().openDocument({
    id: 'doc',
    name: '测试.pdf',
    dirty: false,
    version: 0,
    pages: patches.map((patch, index) => ({
      index,
      width: 100,
      height: 100,
      objects: [],
      ...patch,
    })),
  });
  return store.getState().documents.doc!;
}

const original = { added: false } as PageObject;
const added = { added: true } as PageObject;

describe('页面上哪些能做', () => {
  it('只能添加内容的页：原有的对象改不了，新加的能改；连添加都不行的页：都改不了', () => {
    expect([original, added].map((object) => isFrozenObject({}, addOnly, object))).toEqual([
      true,
      false,
    ]);
    expect([original, added].map((object) => isFrozenObject({}, readOnly, object))).toEqual([
      true,
      true,
    ]);
    expect(isFrozenObject({}, {}, original)).toBe(false);
    expect([readOnlyReason(addOnly), readOnlyReason(readOnly), readOnlyReason({})]).toEqual([
      null,
      REASON,
      null,
    ]);
  });

  it('往一页上加东西：连添加都不行的页说页码和原因，别的页能加', () => {
    const doc = open({}, readOnly, addOnly);
    expect(addBlockedReason(doc, 0)).toBeNull();
    expect(addBlockedReason(doc, 1)).toBe(
      format(t.overlayOnly.onPages, { pages: '2', reason: REASON }),
    );
    expect(addBlockedReason(doc, 2)).toBeNull();
    expect(addBlockedReason(undefined, 0)).toBeNull();
  });

  it('一次写几页：只说不行的那几页，页多时只列前几个', () => {
    const doc = open(readOnly, {}, readOnly, readOnly, readOnly);
    expect(addBlockedOnPages(doc, [1])).toBeNull();
    expect(addBlockedOnPages(doc, [0, 1, 2])).toBe(
      format(t.overlayOnly.onPages, { pages: '1、3', reason: REASON }),
    );
    expect(addBlockedOnPages(doc, [0, 1, 2, 3, 4])).toBe(
      format(t.overlayOnly.onManyPages, { pages: '1、3、4', n: 4, reason: REASON }),
    );
  });

  it('整份文档哪一页都加不了时按当前页说；有一页能加就不说', () => {
    expect(addBlockedEverywhereByPage(open(readOnly, {}))).toBeNull();
    expect(addBlockedEverywhereByPage(open(readOnly, readOnly))).toBe(
      format(t.overlayOnly.onPages, { pages: '1', reason: REASON }),
    );
    expect(addBlockedEverywhereByPage(undefined)).toBeNull();
  });
});

const NO_MODIFY = { modify: false, assemble: false, copy: true, print: 'full' } as const;

/** 一份不许修改、复制的引擎文档：两页（引擎页号 10、11），第 1 页上一个对象。 */
function restricted(permissions: DocPermissions = { ...NO_MODIFY, copy: false }) {
  const store = createEditorStore();
  const snapshot = {
    id: 'doc',
    name: '测试.pdf',
    dirty: false,
    version: 0,
    pages: [10, 11].map((key, index) => ({
      index,
      key,
      width: 100,
      height: 100,
      objects:
        index === 0
          ? [
              {
                id: 'a',
                type: 'path' as const,
                name: '框',
                bbox: { x: 0, y: 0, width: 1, height: 1 },
              },
            ]
          : [],
    })),
  };
  store.getState().openDocument(snapshot);
  store.getState().setProtection('doc', { permissions });
  const resume = () => store.getState().permissionRequest?.resume?.();
  return { store, snapshot, resume };
}

describe('整份文档的权限限制', () => {
  it('提示条只列不许的；按哪一种问密码、每一种的原因', () => {
    const permissions = { modify: false, assemble: false, copy: true, print: 'none' as const };
    // 页面也不许动时“不能修改”已经说了，不重复列
    expect(restrictedItems(permissions)).toEqual([t.permission.noModify, t.permission.noPrint]);
    expect(restrictedNeed(permissions)).toBe('modify');
    expect(restrictedItems({ modify: true, assemble: true, copy: true, print: 'low' })).toEqual([
      t.permission.lowPrint,
    ]);
    const doc = { permissions };
    expect(
      (['modify', 'assemble', 'copy', 'print'] as const).map((need) =>
        documentRestriction(doc, need),
      ),
    ).toEqual([t.permission.modify, t.permission.assemble, null, t.permission.print]);
    expect(documentRestriction({}, 'modify')).toBeNull();
    expect(lowQualityPrint(doc)).toBe(false);
    expect(lowQualityPrint({ permissions: { ...permissions, print: 'low' } })).toBe(true);
  });

  it('只限制了一样时别的照常：只不许打印的文档一点不拦编辑', () => {
    const value = restricted({ modify: true, assemble: true, copy: true, print: 'none' });
    const doc = value.store.getState().documents.doc!;
    expect(addBlockedReason(doc, 0)).toBeNull();
    expect(isFrozenObject(doc, doc.snapshot.pages[0], original)).toBe(false);
  });

  it('不许修改：原有的、新加的对象都改不了，哪一页都加不了', () => {
    const doc = restricted().store.getState().documents.doc!;
    expect([original, added].map((object) => isFrozenObject(doc, {}, object))).toEqual([
      true,
      true,
    ]);
    expect(addBlockedReason(doc, 1)).toBe(t.permission.modify);
    expect(addBlockedOnPages(doc, [0, 1])).toBe(t.permission.modify);
  });

  it('缺两样也只问一次；页和对象都还在时接着做', () => {
    const { store, resume } = restricted();
    const done: string[] = [];
    const target = { pages: [1], objects: ['a'] };
    expect(permitted(store, 'doc', ['copy', 'modify'], () => done.push('a'), target)).toBe(false);
    const request = store.getState().permissionRequest;
    expect(request).toMatchObject({ documentId: 'doc', need: 'copy' });
    // 连着点：不弹第二个，也不换掉记着的那一步
    expect(permitted(store, 'doc', 'modify', () => done.push('b'))).toBe(false);
    expect(store.getState().permissionRequest).toBe(request);
    resume();
    expect(done).toEqual(['a']);
  });

  it('文档关了、换了别的文档、页没了、页挪了、对象没了：接着做的那一步不做', () => {
    const cases: ((value: ReturnType<typeof restricted>) => void)[] = [
      ({ store }) => store.getState().closeDocument('doc'),
      ({ store, snapshot }) =>
        store.getState().openDocument({ ...snapshot, id: 'other', name: '别的.pdf' }),
      ({ store, snapshot }) =>
        store.getState().updateSnapshot('doc', { ...snapshot, pages: [snapshot.pages[0]!] }),
      ({ store, snapshot }) =>
        store.getState().updateSnapshot('doc', {
          ...snapshot,
          pages: [snapshot.pages[0]!, { ...snapshot.pages[1]!, key: 12 }],
        }),
      ({ store, snapshot }) =>
        store.getState().updateSnapshot('doc', {
          ...snapshot,
          pages: snapshot.pages.map((page) => ({ ...page, objects: [] })),
        }),
    ];
    for (const change of cases) {
      const value = restricted();
      const done: string[] = [];
      permitted(value.store, 'doc', 'modify', () => done.push('做了'), {
        pages: [1],
        objects: ['a'],
      });
      const resume = value.store.getState().permissionRequest!.resume!;
      change(value);
      resume();
      expect(done).toEqual([]);
    }
  });
});
