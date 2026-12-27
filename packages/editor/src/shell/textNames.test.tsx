// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DocumentEditor } from '../document/documentEditor';
import type { PageObject } from '../document/types';
import { editorStore, useEditorStore } from '../store/editorStore';
import { TEXT_NAMES_DELAY_MS, useTextNames } from './textNames';

declare global {
  // React 要求测试环境显式声明支持 act()
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

beforeAll(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
});

const DOC = 'names-doc';
const text = (id: string, name: string): PageObject => ({
  id,
  type: 'text',
  name,
  bbox: { x: 0, y: 0, width: 10, height: 10 },
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  vi.useFakeTimers();
  editorStore.getState().openDocument({
    id: DOC,
    name: '测试.pdf',
    dirty: false,
    version: 0,
    pages: [
      { index: 0, width: 600, height: 800, objects: [text('p0-1', '文字 1')] },
      { index: 1, width: 600, height: 800, objects: [text('p1-7', '文字 7')] },
    ],
  });
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  act(() => editorStore.getState().closeDocument(DOC));
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** 回一次名字：`answers[i]` 是第 i 次问的回应（名字表、失败、或者先不回）。 */
function namesEditor() {
  const pending: ((found: ReadonlyMap<string, string> | Error) => void)[] = [];
  const textNames = vi.fn(
    (page: number) =>
      new Promise<ReadonlyMap<string, string>>((resolve, reject) => {
        void page;
        pending.push((found) => (found instanceof Error ? reject(found) : resolve(found)));
      }),
  );
  const answer = (found: ReadonlyMap<string, string> | Error) =>
    act(async () => pending.shift()!(found));
  return { textNames, editor: { textNames } as unknown as DocumentEditor, answer };
}

function Names({ editor, active }: { editor: DocumentEditor; active: boolean }) {
  const doc = useEditorStore((s) => s.documents[DOC]);
  const page = doc?.snapshot.pages[doc.currentPage];
  const textOf = useTextNames(doc, page, editor, active);
  return <p>{page?.objects.map((object) => textOf(object) ?? object.name).join('|')}</p>;
}

async function render(node: React.ReactNode) {
  container ??= document.body.appendChild(document.createElement('div'));
  root ??= createRoot(container);
  await act(async () => root!.render(node));
}

const shown = () => [...container!.querySelectorAll('p')].map((p) => p.textContent);
const change = (version: number) =>
  act(async () => {
    const { snapshot } = editorStore.getState().documents[DOC]!;
    editorStore.getState().updateSnapshot(DOC, { ...snapshot, version });
  });
const wait = (ms: number) => act(async () => void vi.advanceTimersByTime(ms));

describe('文字对象的名字', () => {
  it('几个地方同时要只问一次；用不着时不问', async () => {
    const fake = namesEditor();
    await render(<Names editor={fake.editor} active={false} />);
    expect(fake.textNames).not.toHaveBeenCalled();
    expect(shown()).toEqual(['文字 1']);
    await render(
      <>
        <Names editor={fake.editor} active />
        <Names editor={fake.editor} active />
      </>,
    );
    expect(fake.textNames.mock.calls).toEqual([[0]]);
    await fake.answer(new Map([['p0-1', '收货人']]));
    expect(shown()).toEqual(['收货人', '收货人']);
  });

  it('版本变了停住 150 ms 才重新问，新的到之前照旧用原来的名字', async () => {
    const fake = namesEditor();
    await render(<Names editor={fake.editor} active />);
    await fake.answer(new Map([['p0-1', '旧']]));
    await change(1);
    await wait(TEXT_NAMES_DELAY_MS - 50);
    await change(2);
    await wait(TEXT_NAMES_DELAY_MS - 50);
    expect(fake.textNames).toHaveBeenCalledTimes(1);
    expect(shown()).toEqual(['旧']);
    await wait(50);
    expect(fake.textNames).toHaveBeenCalledTimes(2);
    expect(shown()).toEqual(['旧']);
    await fake.answer(new Map([['p0-1', '新']]));
    expect(shown()).toEqual(['新']);
  });

  it('问失败了不提示、不重试，下次版本变了再问', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const fake = namesEditor();
    await render(<Names editor={fake.editor} active />);
    await fake.answer(new Error('坏了'));
    await wait(10_000);
    expect(fake.textNames).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledOnce();
    expect(editorStore.getState().statusMessage).toBeNull();
    await change(1);
    await wait(TEXT_NAMES_DELAY_MS);
    await fake.answer(new Map([['p0-1', '好了']]));
    expect(shown()).toEqual(['好了']);
  });

  it('换页以后，上一页迟到的回应不串到这一页', async () => {
    const fake = namesEditor();
    await render(<Names editor={fake.editor} active />);
    await act(async () => editorStore.getState().setCurrentPage(DOC, 1));
    expect(fake.textNames.mock.calls).toEqual([[0], [1]]);
    // 第一页的回应后到第二页的前面
    await fake.answer(new Map([['p0-1', '第一页']]));
    expect(shown()).toEqual(['文字 7']);
    await fake.answer(new Map([['p1-7', '第二页']]));
    expect(shown()).toEqual(['第二页']);
    await act(async () => editorStore.getState().setCurrentPage(DOC, 0));
    expect(shown()).toEqual(['第一页']);
    expect(fake.textNames).toHaveBeenCalledTimes(2);
  });
});
