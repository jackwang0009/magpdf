import { describe, expect, it } from 'vitest';
import type { DocumentEditor, EditFeedback } from '../document/documentEditor';
import type { PageObject, PageSnapshot } from '../document/types';
import { format, t } from '../i18n';
import { clipWithShape, planClip, planRelease, releaseClip } from './clipEdit';
import { createEditorStore } from './editorStore';
import type { EditorStore } from './editorStore';

const box = { x: 0, y: 0, width: 10, height: 10 };
const object = (
  id: string,
  type: PageObject['type'],
  extra: Partial<PageObject> = {},
): PageObject => ({ id, type, name: id, bbox: box, ...extra });
/** 从下到上：色块 r、文字 t、图片 i、条码 c、形状 s */
const sample = [
  object('r', 'path'),
  object('t', 'text'),
  object('i', 'image'),
  object('c', 'component'),
  object('s', 'path'),
];

/** 开一份文档：第 1 页上是这些对象，第 2 页上一条路径 p2。`page` 补充第 1 页的信息（只能添加内容等）。 */
function open(objects: readonly PageObject[], page: Partial<PageSnapshot> = {}): EditorStore {
  const store = createEditorStore();
  store.getState().openDocument({
    id: 'doc',
    name: '测试.pdf',
    dirty: false,
    version: 0,
    pages: [
      { index: 0, width: 600, height: 800, objects: [...objects], ...page },
      { index: 1, width: 600, height: 800, objects: [object('p2', 'path')] },
    ],
  });
  return store;
}

const doc = (store: EditorStore) => store.getState().documents.doc;

/** 只会剪切的修改入口：记下每次收到的参数和回调。 */
function clippingEditor() {
  const calls: {
    ids: readonly string[];
    shape: string | null;
    feedback: EditFeedback<{ count: number }> | undefined;
  }[] = [];
  const editor = {
    setClip: (
      ids: readonly string[],
      shape: string | null,
      feedback?: EditFeedback<{ count: number }>,
    ) => calls.push({ ids, shape, feedback }),
  } as unknown as DocumentEditor;
  return { editor, calls };
}

const reason = (plan: ReturnType<typeof planClip>) => (plan.ok ? null : plan.reason);
const status = (store: EditorStore) => store.getState().statusMessage;

describe('能不能用最上面的形状剪切', () => {
  const { editor } = clippingEditor();
  const clip = (ids: string[], store = open(sample)) => planClip(doc(store), ids, editor);

  it('两个以上、同一页、最上面是路径：剪其余的；按层级认最上面的，和选的先后无关', () => {
    expect(clip(['s', 'r', 'i'])).toEqual({ ok: true, shape: 's', ids: ['r', 'i'] });
    expect(clip(['t', 'r'], open([object('t', 'text'), object('r', 'path')]))).toEqual({
      ok: true,
      shape: 'r',
      ids: ['t'],
    });
  });

  it('只选一个、跨页、最上面不是路径、最上面是组件：各说各的原因', () => {
    expect(reason(clip(['s']))).toBe(t.clip.selectTwo);
    expect(reason(clip([]))).toBe(t.clip.selectTwo);
    expect(reason(clip(['r', 'p2']))).toBe(t.clip.samePage);
    expect(reason(clip(['r', 'i']))).toBe(t.clip.topNotShape);
    expect(reason(clip(['r', 'c']))).toBe(t.clip.topNotShape);
  });

  it('被剪的里有按参数生成的组件、形状自己被剪切着：不能；图片可以，已经被剪切着的对象也可以', () => {
    expect(reason(clip(['c', 's']))).toBe(t.clip.hasComponent);
    const clippedShape = open([object('r', 'path'), object('s', 'path', { clipped: true })]);
    expect(reason(clip(['r', 's'], clippedShape))).toBe(t.clip.shapeClipped);
    const clippedTarget = open([object('r', 'path', { clipped: true }), object('s', 'path')]);
    expect(clip(['r', 's'], clippedTarget).ok).toBe(true);
    expect(clip(['i', 's']).ok).toBe(true);
  });

  it('锁定、隐藏、套打底图不能剪；只能添加内容的页上原有的对象不能，本次新加的可以', () => {
    const store = open(sample);
    store.getState().setLocked('doc', ['r'], true);
    expect(reason(clip(['r', 's'], store))).toBe(t.clip.locked);
    store.getState().setLocked('doc', ['r'], false);
    store.getState().setHidden('doc', ['s'], true);
    expect(reason(clip(['r', 's'], store))).toBe(t.clip.locked);
    expect(
      reason(clip(['b', 's'], open([object('b', 'image', { backdrop: true }), sample[4]!]))),
    ).toBe(t.clip.locked);

    const frozen = { overlayOnly: { reason: '测试' } };
    expect(reason(clip(['r', 's'], open(sample, frozen)))).toBe(t.clip.overlayOnly);
    const added = [object('r', 'path', { added: true }), object('s', 'path', { added: true })];
    expect(clip(['r', 's'], open(added, frozen)).ok).toBe(true);
  });

  it('模拟文档（没有修改入口）、不会剪切的修改入口：不能', () => {
    const store = open(sample);
    expect(reason(planClip(doc(store), ['r', 's'], undefined))).toBe(t.clip.unsupported);
    expect(reason(planClip(doc(store), ['r', 's'], {} as DocumentEditor))).toBe(t.clip.unsupported);
  });
});

describe('能不能去掉剪切', () => {
  const { editor } = clippingEditor();
  const objects = [
    object('r', 'path', { clipped: true }),
    object('i', 'image', { clipped: true, cropped: true }),
    object('t', 'text'),
  ];

  it('只去有剪切的（裁剪过的图也算）；一个都没有时不能', () => {
    const store = open(objects);
    expect(planRelease(doc(store), ['r', 't', 'i'], editor)).toEqual({ ok: true, ids: ['r', 'i'] });
    expect(planRelease(doc(store), ['t'], editor)).toEqual({
      ok: false,
      reason: t.clip.notClipped,
    });
    // 什么也没选时和别的命令一样说先选中
    expect(planRelease(doc(store), [], editor)).toEqual({
      ok: false,
      reason: t.unavailable.selectFirst,
    });
  });

  it('锁定的、只能添加内容的页上原有的不能去掉；没剪切的锁着不碍事', () => {
    const store = open(objects);
    store.getState().setLocked('doc', ['t'], true);
    expect(planRelease(doc(store), ['r', 't'], editor).ok).toBe(true);
    store.getState().setLocked('doc', ['r'], true);
    expect(planRelease(doc(store), ['r'], editor)).toEqual({ ok: false, reason: t.clip.locked });
    const frozen = open(objects, { overlayOnly: { reason: '测试' } });
    expect(planRelease(doc(frozen), ['r'], editor)).toEqual({
      ok: false,
      reason: t.clip.overlayOnly,
    });
  });
});

describe('剪切、去掉剪切', () => {
  it('发一次 setClip；状态栏先说正在做，回话以后说做了几个；做着的时候不重复发', () => {
    const { editor, calls } = clippingEditor();
    const store = open(sample);
    clipWithShape(store, 'doc', ['r', 't', 's'], editor);
    expect(status(store)?.text).toBe(t.clip.clipping);
    clipWithShape(store, 'doc', ['r', 't', 's'], editor);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ ids: ['r', 't'], shape: 's' });
    calls[0]!.feedback!.done!({ count: 2 });
    expect(status(store)?.text).toBe(format(t.clip.clipped, { n: 2, undo: '，Ctrl+Z 撤销' }));
    expect(status(store)?.tone).not.toBe('warning');
    // 有了回话，同一件事能再做
    clipWithShape(store, 'doc', ['r', 't', 's'], editor);
    expect(calls).toHaveLength(2);
  });

  it('引擎拒绝：原因照写在状态栏上（警告色）', () => {
    const { editor, calls } = clippingEditor();
    const store = open([object('r', 'path', { clipped: true })]);
    releaseClip(store, 'doc', ['r'], editor);
    expect(status(store)?.text).toBe(t.clip.releasing);
    expect(calls[0]).toMatchObject({ ids: ['r'], shape: null });
    calls[0]!.feedback!.failed('剪切里有当剪切用的文字，去不掉');
    expect(status(store)).toMatchObject({
      text: '剪切里有当剪切用的文字，去不掉',
      tone: 'warning',
    });
  });

  it('做不了时不发，状态栏说原因', () => {
    const { editor, calls } = clippingEditor();
    const store = open(sample);
    clipWithShape(store, 'doc', ['s'], editor);
    expect(status(store)).toMatchObject({ text: t.clip.selectTwo, tone: 'warning' });
    releaseClip(store, 'doc', ['r'], editor);
    expect(status(store)).toMatchObject({ text: t.clip.notClipped, tone: 'warning' });
    expect(calls).toEqual([]);
  });
});
