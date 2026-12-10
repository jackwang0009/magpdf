import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DocumentEditor } from '../document/documentEditor';
import { t } from '../i18n';
import { editorStore } from '../store/editorStore';
import type { EditorHost } from './editorHost';
import { deletePages, insertBlankPage, movePages, selectedPages } from './pageActions';
import type { PageTarget } from './pageActions';

const ID = 'page-actions-doc';

beforeEach(() => {
  editorStore.getState().openDocument({
    id: ID,
    name: '三页.pdf',
    dirty: false,
    version: 0,
    pages: [0, 1, 2].map((index) => ({ index, width: 600, height: 800 + index, objects: [] })),
  });
});

afterEach(() => {
  editorStore.getState().closeDocument(ID);
});

const doc = () => editorStore.getState().documents[ID]!;

/** 像引擎会话一样：页面列表换成做过之后的样子，再完成。 */
function target(calls: unknown[][], scrolled: number[]): PageTarget {
  const relist = (pages: { width: number; height: number }[]) =>
    editorStore.getState().remapPages(
      ID,
      pages.map((page, index) => ({ index, ...page, objects: [] })),
      () => null,
      (id) => id,
    );
  const host: EditorHost = {
    openDocument: () => Promise.resolve(),
    tileProvider: () => undefined,
    documentEditor: () => ({}) as DocumentEditor,
    onNotice: () => () => undefined,
    deletePages: (documentId, pages) => {
      calls.push(['delete', pages]);
      relist(doc().snapshot.pages.filter((page) => !pages.includes(page.index)));
      return Promise.resolve();
    },
    insertBlankPage: (documentId, at, width, height) => {
      calls.push(['insert', at, width, height]);
      const pages = [...doc().snapshot.pages];
      pages.splice(at, 0, { index: at, width, height, objects: [] });
      relist(pages);
      return Promise.resolve(true);
    },
    movePages: (documentId, pages, to) => {
      calls.push(['move', pages, to]);
      return Promise.resolve(false);
    },
  };
  return { host, documentId: ID, scrollToPage: (index) => scrolled.push(index) };
}

describe('页面命令', () => {
  it('没在页面面板里选过页时，对当前页', () => {
    editorStore.getState().setCurrentPage(ID, 2);
    expect(selectedPages(doc())).toEqual([2]);
    editorStore.getState().setPageSelection(ID, [0, 1]);
    expect(selectedPages(doc())).toEqual([0, 1]);
  });

  it('插入空白页：和第 like 页一样大，插完选中新页、翻过去', async () => {
    const calls: unknown[][] = [];
    const scrolled: number[] = [];
    expect(await insertBlankPage(target(calls, scrolled), 3, 2)).toBe(true);
    expect(calls).toEqual([['insert', 3, 600, 802]]);
    expect(doc().pageSelection).toEqual([3]);
    expect(doc().currentPage).toBe(3);
    expect(scrolled).toEqual([3]);
  });

  it('删页：删完停在原来的位置；要删掉全部页面时只在状态栏说一声', async () => {
    const calls: unknown[][] = [];
    const scrolled: number[] = [];
    expect(await deletePages(target(calls, scrolled), [0, 1, 2])).toBe(false);
    expect(calls).toEqual([]);
    expect(editorStore.getState().statusMessage?.text).toBe(t.pages.cannotDeleteAll);
    expect(await deletePages(target(calls, scrolled), [2])).toBe(true);
    expect(doc().snapshot.pages).toHaveLength(2);
    expect(doc().pageSelection).toEqual([1]);
    expect(scrolled).toEqual([1]);
  });

  it('宿主没挪成时选中的页不动', async () => {
    editorStore.getState().setPageSelection(ID, [0]);
    expect(await movePages(target([], []), [0], 2)).toBe(false);
    expect(doc().pageSelection).toEqual([0]);
  });
});
