import { describe, expect, it } from 'vitest';
import type { PageObject, PageSnapshot } from '../document/types';
import { format, t } from '../i18n';
import { createEditorStore } from './editorStore';
import {
  addBlockedEverywhere,
  addBlockedOnPages,
  addBlockedReason,
  isFrozenObject,
  readOnlyReason,
} from './pageAccess';

const REASON = '这一页的内容组借用页面的字体，改了会变样，暂时改不了';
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
    expect([original, added].map((object) => isFrozenObject(addOnly, object))).toEqual([
      true,
      false,
    ]);
    expect([original, added].map((object) => isFrozenObject(readOnly, object))).toEqual([
      true,
      true,
    ]);
    expect(isFrozenObject({}, original)).toBe(false);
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
    expect(addBlockedEverywhere(open(readOnly, {}))).toBeNull();
    expect(addBlockedEverywhere(open(readOnly, readOnly))).toBe(
      format(t.overlayOnly.onPages, { pages: '1', reason: REASON }),
    );
    expect(addBlockedEverywhere(undefined)).toBeNull();
  });
});
