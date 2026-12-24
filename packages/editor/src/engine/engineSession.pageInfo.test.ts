// 信息面板“页面”那一节要的几项记到页面快照上：旋转、可见区域、对象取到没有、校验过没有、是不是扫描页。
import { EVENT } from '@magpdf/protocol';
import { describe, expect, it } from 'vitest';
import { createEditorStore } from '../store/editorStore';
import { EngineSession } from './engineSession';
import { FakeEngine } from './fakeEngine';
import type { FakePage } from './fakeEngine';

function page(pageId: number, patch: Partial<FakePage> = {}): FakePage {
  return {
    pageId,
    width: 300,
    height: 440,
    rotate: 0,
    cropBox: [0, 0, 300, 440],
    objects: [],
    ...patch,
  };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

async function attached(pages: FakePage[]) {
  const engine = new FakeEngine();
  const store = createEditorStore();
  const info = engine.open('提单.pdf', pages);
  const session = new EngineSession({
    transport: engine.transport,
    store,
    pickDocument: () => Promise.resolve(null),
    listDocuments: () => Promise.resolve([info]),
  });
  await session.attach();
  await flush();
  const doc = () => store.getState().documents['engine-1']!;
  const snapshot = (index: number) => doc().snapshot.pages[index]!;
  /** 这一页（页面编号）的保真校验有结论了没有 */
  const checked = (pageId: number) => doc().checkedPages?.has(pageId) === true;
  return { engine, store, session, snapshot, checked };
}

describe('EngineSession：页面的属性', () => {
  it('取过对象的页记下旋转、可见区域；没取到的页写着没取到', async () => {
    const { snapshot } = await attached([
      page(20, { rotate: 90, width: 440, height: 300 }),
      page(21),
      page(22),
      page(23),
    ]);
    expect(snapshot(0)).toMatchObject({ rotate: 90, cropBox: [0, 0, 300, 440] });
    expect(snapshot(0).unlisted).toBeUndefined();
    expect(snapshot(3).unlisted).toBe(true);
    expect(snapshot(3).rotate).toBeUndefined();
  });

  it('保真校验的结论到了记下来（打开时就有的、后来推过来的），页面快照不因此换对象', async () => {
    const { engine, snapshot, checked } = await attached([
      page(20),
      page(21, { overlayOnly: true }),
      page(22, { checked: true }),
    ]);
    expect([20, 21, 22].map(checked)).toEqual([false, false, true]);
    const before = snapshot(0);
    engine.finishBackgroundCheck(1, 20);
    engine.finishBackgroundCheck(1, 21);
    await flush();
    expect([20, 21, 22].map(checked)).toEqual([true, true, true]);
    expect(snapshot(0)).toBe(before);
    expect(snapshot(1).overlayOnly).toBeDefined();
  });

  it('问到的扫描页记下种类，普通页不记；引擎重启以后还在', async () => {
    const pages = () => [page(20, { kind: 'scan' }), page(21, { kind: 'scanWithText' }), page(22)];
    const { engine, snapshot, checked } = await attached(pages());
    expect([0, 1, 2].map((i) => snapshot(i).scan)).toEqual(['scan', 'scanWithText', undefined]);
    engine.finishBackgroundCheck(1, 20);
    await flush();
    const restored = engine.restart([{ name: '提单.pdf', pages: pages() }]);
    engine.transport.emit(EVENT.ENGINE_RESTORED, {
      docIds: restored.map((d) => d.docId),
      docs: restored,
    });
    await flush();
    expect([0, 1, 2].map((i) => snapshot(i).scan)).toEqual(['scan', 'scanWithText', undefined]);
    // 新引擎还没有校验
    expect(checked(20)).toBe(false);
  });

  it('转了页以后旋转重新取', async () => {
    const { session, snapshot } = await attached([page(20)]);
    await session.rotatePages('engine-1', [0], 90);
    await flush();
    expect(snapshot(0).rotate).toBe(90);
    expect(snapshot(0).unlisted).toBeUndefined();
  });
});
