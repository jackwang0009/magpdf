import type { DocInfo } from '@magpdf/protocol';
import { describe, expect, it } from 'vitest';
import { t } from '../i18n';
import { createEditorStore } from '../store/editorStore';
import { EngineSession } from './engineSession';
import type { DroppedFilesOutcome } from './engineSession';
import { FakeEngine } from './fakeEngine';
import type { FakePage } from './fakeEngine';

/** 等在途的请求、应答和事件都走完。 */
async function flush(): Promise<void> {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

const page: FakePage = {
  pageId: 20,
  width: 300,
  height: 440,
  rotate: 0,
  cropBox: [0, 0, 300, 440],
  objects: [{ id: 1, kind: 'path', bbox: [0, 0, 300, 440], pickable: false }],
};

function file(name: string): File {
  return new File(['%PDF-1.7'], name, { type: 'application/pdf' });
}

/** 主进程替界面处理拖进来的文件：每次拖放交给 `answers` 里排着的答案，并记下界面交来的文件。 */
function setup(alreadyOpen: readonly string[] = []) {
  const engine = new FakeEngine();
  const store = createEditorStore();
  const infos = new Map<string, DocInfo>();
  const docs = (names: readonly string[]) =>
    names.map((name) => {
      const known = infos.get(name);
      if (known) return known;
      const info = engine.open(name, [page]);
      infos.set(name, info);
      return info;
    });
  const asked: (readonly File[])[] = [];
  const answers: ((files: readonly File[]) => Promise<DroppedFilesOutcome>)[] = [];
  const open = docs(alreadyOpen);
  const session = new EngineSession({
    transport: engine.transport,
    store,
    pickDocument: () => Promise.resolve(null),
    listDocuments: () => Promise.resolve(open),
    openDroppedFiles: (files) => {
      asked.push(files);
      const answer = answers.shift();
      if (!answer) throw new Error('没有排好的答案');
      return answer(files);
    },
  });
  const titles = () =>
    store.getState().documentOrder.map((id) => store.getState().documents[id]!.snapshot.name);
  const active = () => {
    const id = store.getState().activeDocumentId;
    return id ? store.getState().documents[id]!.snapshot.name : null;
  };
  return { engine, store, session, docs, asked, answers, titles, active };
}

describe('EngineSession：拖进窗口的文件', () => {
  it('主进程没有这条路时，会话也没有这一项', () => {
    const session = new EngineSession({
      transport: new FakeEngine().transport,
      store: createEditorStore(),
      pickDocument: () => Promise.resolve(null),
      listDocuments: () => Promise.resolve([]),
    });
    expect(session.openDroppedFiles).toBeUndefined();
  });

  it('拖进来两个 PDF：文件原样交给主进程，两份都接进来，最后一份显示在前面', async () => {
    const { session, docs, asked, answers, titles, active } = setup();
    const dropped = [file('a.pdf'), file('b.pdf')];
    answers.push(() => Promise.resolve({ documents: docs(['a.pdf', 'b.pdf']), failures: [] }));
    const result = await session.openDroppedFiles!(dropped);
    await flush();
    expect(asked).toEqual([dropped]);
    expect(asked[0]![0]).toBe(dropped[0]);
    expect(result).toEqual({ opened: 2, failures: [] });
    expect(titles()).toEqual(['a.pdf', 'b.pdf']);
    expect(active()).toBe('b.pdf');
  });

  it('本来就开着的文档：不开第二份，切到它那里', async () => {
    const { session, docs, answers, store, titles, active } = setup(['a.pdf']);
    await session.attach();
    await flush();
    answers.push(() => Promise.resolve({ documents: docs(['b.pdf', 'a.pdf']), failures: [] }));
    const result = await session.openDroppedFiles!([file('b.pdf'), file('a.pdf')]);
    await flush();
    expect(result.opened).toBe(2);
    expect(store.getState().documentOrder).toHaveLength(2);
    expect(titles()).toEqual(['a.pdf', 'b.pdf']);
    // 拖进来的最后一个是已经开着的 a：它显示在前面
    expect(active()).toBe('a.pdf');
  });

  it('只拖进一个已经开着的文档：切过去，不多开', async () => {
    const { session, docs, answers, store, active } = setup(['a.pdf', 'b.pdf']);
    await session.attach();
    await flush();
    expect(active()).toBe('b.pdf');
    answers.push(() => Promise.resolve({ documents: docs(['a.pdf']), failures: [] }));
    const result = await session.openDroppedFiles!([file('a.pdf')]);
    expect(result).toEqual({ opened: 1, failures: [] });
    expect(store.getState().documentOrder).toHaveLength(2);
    expect(active()).toBe('a.pdf');
  });

  it('有的文件没能打开：打开了的照常接进来，没打开的带着原因交回去', async () => {
    const { session, docs, answers, titles } = setup();
    const failures = [
      { name: 'photo.png', message: '不是 PDF 文件' },
      { name: '坏了的.pdf', message: '文件损坏，自动修复也失败' },
    ];
    answers.push(() => Promise.resolve({ documents: docs(['ok.pdf']), failures }));
    const result = await session.openDroppedFiles!([file('photo.png'), file('ok.pdf')]);
    await flush();
    expect(result).toEqual({ opened: 1, failures });
    expect(titles()).toEqual(['ok.pdf']);
  });

  it('一份都没打开：不动现有的文档，失败照样交回去', async () => {
    const { session, answers, titles } = setup();
    const failures = [{ name: '文件夹', message: '这是文件夹' }];
    answers.push(() => Promise.resolve({ documents: [], failures }));
    const result = await session.openDroppedFiles!([file('文件夹')]);
    expect(result).toEqual({ opened: 0, failures });
    expect(titles()).toEqual([]);
  });

  it('接不进来的文档（引擎里已经没有它了）算没打开，别的不受影响', async () => {
    const { session, docs, answers, titles } = setup();
    const gone: DocInfo = { ...docs(['x.pdf'])[0]!, docId: 999, title: '消失的.pdf' };
    answers.push(() =>
      Promise.resolve({
        documents: [docs(['a.pdf'])[0]!, gone, docs(['b.pdf'])[0]!],
        failures: [{ name: 'photo.png', message: '不是 PDF 文件' }],
      }),
    );
    const result = await session.openDroppedFiles!([file('a.pdf'), file('b.pdf')]);
    await flush();
    expect(result.opened).toBe(2);
    expect(result.failures).toHaveLength(2);
    expect(result.failures[0]).toEqual({ name: 'photo.png', message: '不是 PDF 文件' });
    expect(result.failures[1]!.name).toBe('消失的.pdf');
    expect(result.failures[1]!.message).not.toBe('');
    expect(titles()).toEqual(['a.pdf', 'b.pdf']);
  });

  it('整件事做不成（主进程拒绝）：原样拒绝，原因留给外壳说', async () => {
    const { session, answers, titles } = setup();
    answers.push(() => Promise.reject(new Error(t.fileDrop.webviewTooOld)));
    await expect(session.openDroppedFiles!([file('a.pdf')])).rejects.toThrow(
      t.fileDrop.webviewTooOld,
    );
    expect(titles()).toEqual([]);
  });

  it('同时拖了两批：各自做完，后拖的先答复也不串', async () => {
    const { session, docs, answers, titles, asked } = setup();
    let answerFirst: (outcome: DroppedFilesOutcome) => void = () => undefined;
    answers.push(() => new Promise((resolve) => (answerFirst = resolve)));
    answers.push(() => Promise.resolve({ documents: docs(['second.pdf']), failures: [] }));
    const first = session.openDroppedFiles!([file('first.pdf')]);
    const second = session.openDroppedFiles!([file('second.pdf')]);
    expect(asked).toHaveLength(2);
    expect(await second).toEqual({ opened: 1, failures: [] });
    await flush();
    expect(titles()).toEqual(['second.pdf']);
    answerFirst({
      documents: docs(['first.pdf']),
      failures: [{ name: 'x.png', message: '不是 PDF 文件' }],
    });
    expect(await first).toEqual({
      opened: 1,
      failures: [{ name: 'x.png', message: '不是 PDF 文件' }],
    });
    await flush();
    expect(titles()).toEqual(['second.pdf', 'first.pdf']);
  });

  it('两批里拖了同一个文档：只接一份', async () => {
    const { session, docs, answers, store } = setup();
    answers.push(() => Promise.resolve({ documents: docs(['a.pdf']), failures: [] }));
    answers.push(() => Promise.resolve({ documents: docs(['a.pdf']), failures: [] }));
    const results = await Promise.all([
      session.openDroppedFiles!([file('a.pdf')]),
      session.openDroppedFiles!([file('a.pdf')]),
    ]);
    await flush();
    expect(results.map((result) => result.opened)).toEqual([1, 1]);
    expect(store.getState().documentOrder).toHaveLength(1);
  });
});
