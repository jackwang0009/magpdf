// 改不了时说的那一句：只能添加内容的页说“这一页只能添加内容…”，连添加都不行的页换成引擎给的原因。
import { describe, expect, it } from 'vitest';
import type { DocumentEditor } from '../document/documentEditor';
import type { PageObject } from '../document/types';
import { t } from '../i18n';
import { planClip } from './clipEdit';
import { cutBlocked } from './clipboard';
import { createEditorStore } from './editorStore';
import { groupBlocked, renameBlocked, ungroupBlocked } from './grouping';
import { undeletableHidden } from './hiddenObjects';
import { paintTarget } from './paint';
import { moveReason } from './transformLimits';

const REASON = '这份文件里有坏的页，只能查看';

/** 一页上两个单独的方框 `a`、`b`，一组两个方框 `c`、`d`。 */
function objects(page: number): PageObject[] {
  const path = (name: string, x: number): PageObject => ({
    id: `p${page}-${name}`,
    type: 'path',
    name,
    bbox: { x, y: 10, width: 10, height: 10 },
  });
  const grouped = (name: string, x: number): PageObject => ({
    ...path(name, x),
    groups: [{ id: `g${page}` }],
  });
  return [path('a', 0), path('b', 20), grouped('c', 40), grouped('d', 60)];
}

/** 第 1 页只能添加内容，第 2 页连添加都不行。 */
function open(hidden: readonly string[] = []) {
  const store = createEditorStore();
  store.getState().openDocument({
    id: 'doc',
    name: '测试.pdf',
    dirty: false,
    version: 0,
    pages: [
      { index: 0, width: 100, height: 100, objects: objects(0), overlayOnly: { reason: 'x' } },
      {
        index: 1,
        width: 100,
        height: 100,
        objects: objects(1),
        overlayOnly: { reason: REASON, readOnly: true },
      },
    ],
  });
  if (hidden.length > 0) store.getState().setHidden('doc', hidden, true);
  return store.getState().documents.doc!;
}

const editor = {
  setClip: () => undefined,
  groupObjects: () => undefined,
  ungroupObjects: () => undefined,
  setMeta: () => undefined,
  copyObjects: () => undefined,
  cutObjects: () => undefined,
} as unknown as DocumentEditor;

/** 同一件事在两种页上各问一次。 */
function both<T>(ask: (page: number) => T): T[] {
  return [ask(0), ask(1)];
}

describe('改不了时的说法', () => {
  const doc = open();

  it('移动、缩放、旋转', () => {
    expect(both((page) => moveReason(doc, [`p${page}-a`]))).toEqual([
      t.transform.overlayOnly,
      REASON,
    ]);
  });

  it('剪切路径、剪切', () => {
    expect(
      both((page) => {
        const plan = planClip(doc, [`p${page}-a`, `p${page}-b`], editor);
        return plan.ok ? null : plan.reason;
      }),
    ).toEqual([t.clip.overlayOnly, REASON]);
    expect(both((page) => cutBlocked(doc, [`p${page}-a`], editor))).toEqual([
      t.clipboard.cutFrozen,
      REASON,
    ]);
  });

  it('编组、取消编组、改名', () => {
    expect(both((page) => groupBlocked(doc, [`p${page}-a`, `p${page}-b`], editor))).toEqual([
      t.grouping.overlayOnly,
      REASON,
    ]);
    expect(both((page) => ungroupBlocked(doc, [`p${page}-c`, `p${page}-d`], editor))).toEqual([
      t.grouping.ungroupOverlayOnly,
      REASON,
    ]);
    expect(both((page) => renameBlocked(doc, { ids: [`p${page}-a`] }, editor))).toEqual([
      t.grouping.renameOverlayOnly,
      REASON,
    ]);
  });

  it('改颜色', () => {
    expect(both((page) => paintTarget(doc.snapshot, [`p${page}-a`]))).toEqual([
      { kind: 'refused', reason: t.colors.refused.frozen },
      { kind: 'refused', reason: REASON },
    ]);
  });

  it('保存前删隐藏的对象', () => {
    expect(both((page) => undeletableHidden(open([`p${page}-a`])))).toEqual([
      { reason: 'frozen', count: 1 },
      { reason: 'readOnly', count: 1, detail: REASON },
    ]);
  });
});
