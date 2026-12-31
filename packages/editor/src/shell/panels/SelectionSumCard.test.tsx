// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DocumentEditor } from '../../document/documentEditor';
import type { PageObject } from '../../document/types';
import { t } from '../../i18n';
import { editorStore } from '../../store/editorStore';
import { EditorHostContext } from '../editorHost';
import type { EditorHost } from '../editorHost';
import { TEXT_NAMES_DELAY_MS } from '../textNames';
import { SelectionSumCard } from './SelectionSumCard';

declare global {
  // React 要求测试环境显式声明支持 act()
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

beforeAll(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
});

const DOC = 'card-doc';
let root: Root | null = null;
let container: HTMLDivElement | null = null;
/** 换掉的系统剪贴板：写进来的字记在这里，不碰真的剪贴板。 */
let writeText = vi.fn<(text: string) => Promise<void>>();

beforeEach(() => {
  writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  act(() => {
    const state = editorStore.getState();
    state.setPlacing(null);
    state.clearPermissionRequest();
    state.setStatusMessage(null);
    state.closeDocument(DOC);
  });
  Reflect.deleteProperty(navigator, 'clipboard');
  vi.useRealTimers();
});

const textObject = (id: string, value?: string): PageObject => ({
  id,
  type: 'text',
  name: '文字',
  bbox: { x: 10, y: 10, width: 60, height: 12 },
  ...(value === undefined
    ? {}
    : { appearance: { kind: 'text', text: value, fontSize: 9, color: '#000' } }),
});

/** 开一份模拟文档，一页上几段字（`t0`、`t1`……），全选上。 */
function open(values: readonly string[], extra: Partial<PageObject> = {}) {
  act(() => {
    const state = editorStore.getState();
    state.openDocument({
      id: DOC,
      name: '金额.pdf',
      dirty: false,
      version: 0,
      pages: [
        {
          index: 0,
          width: 600,
          height: 800,
          objects: values.map((value, i) => ({ ...textObject(`t${i}`, value), ...extra })),
        },
      ],
    });
    state.setSelection(
      DOC,
      values.map((_, i) => `t${i}`),
    );
  });
}

async function render(host: EditorHost | null = null): Promise<void> {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root!.render(
      <EditorHostContext.Provider value={host}>
        <SelectionSumCard />
      </EditorHostContext.Provider>,
    ),
  );
}

const select = (...ids: string[]) => act(() => editorStore.getState().setSelection(DOC, ids));
const card = () => container!.querySelector<HTMLElement>('.mg-sum-card');
const total = () => container!.querySelector('.mg-sum-total')?.textContent ?? null;
const rest = () => container!.querySelector('.mg-sum-rest')?.textContent ?? null;
const copyButton = () => container!.querySelector<HTMLButtonElement>('.mg-sum-card button');
const hint = () => container!.querySelector('.mg-sum-card .mg-props-hint')?.textContent ?? null;
const status = () => editorStore.getState().statusMessage;

describe('面板里选了几个数的合计', () => {
  it('认出两个以上的数：大字写合计，小字写个数和平均，下面是复制按钮和怎么填进别的数', async () => {
    open(['      8,650.96', '0.00', ' 53.40', 'Duty']);
    await render();
    expect(total()).toBe('合计 8,704.36');
    expect(rest()).toBe('3 个数 · 平均 2,901.45');
    expect(copyButton()!.textContent).toBe(t.properties.sumCopy);
    expect(hint()).toBe(t.properties.sumNext);
    expect(card()!.classList.contains('mg-sum-stale')).toBe(false);
    // 记下是哪几个数只在状态栏里做
    expect(editorStore.getState().documents[DOC]!.lastSum).toBeUndefined();
  });

  it('点“复制合计”和状态栏上点“合计”一样：写进剪贴板，状态栏说一声；写不进去用黄字说原因', async () => {
    open(['8,650.96', '53.40']);
    await render();
    await act(async () => copyButton()!.click());
    expect(writeText).toHaveBeenCalledWith('8,704.36');
    expect(status()?.text).toBe('已复制合计 8,704.36');
    expect(status()?.tone).toBeUndefined();

    writeText.mockRejectedValueOnce(new Error('被别的程序占着'));
    await act(async () => copyButton()!.click());
    expect(status()).toMatchObject({ text: '没能复制合计：被别的程序占着', tone: 'warning' });
  });

  it('不许复制的文档：按钮照样能点，点了弹权限密码框，不写剪贴板', async () => {
    open(['1.00', '2.00']);
    act(() =>
      editorStore.getState().setProtection(DOC, {
        permissions: { modify: true, assemble: true, copy: false, print: 'full' },
      }),
    );
    await render();
    expect(copyButton()!.disabled).toBe(false);
    await act(async () => copyButton()!.click());
    expect(writeText).not.toHaveBeenCalled();
    expect(editorStore.getState().permissionRequest).toMatchObject({
      documentId: DOC,
      need: 'copy',
    });
  });

  it('作者不许修改的文档：照样出合计和按钮，不写“填进别的数”那一句', async () => {
    open(['1.00', '2.00']);
    act(() =>
      editorStore.getState().setProtection(DOC, {
        permissions: { modify: false, assemble: false, copy: true, print: 'full' },
      }),
    );
    await render();
    expect(total()).toBe('合计 3.00');
    expect(copyButton()).not.toBeNull();
    expect(hint()).toBeNull();
  });

  it('单位不一样：只写状态栏上的那一句，没有合计和按钮', async () => {
    open(['3264 KG', '98 CTN']);
    await render();
    expect(card()!.textContent).toBe('选中的数单位不一样（KG、CTN），没有合计');
    expect(copyButton()).toBeNull();
    expect(total()).toBeNull();
  });

  it('认出的数不到两个（只有一个数、只选了一个、什么也没选）：什么也不出', async () => {
    open(['8,650.96', 'Duty', '37.']);
    await render();
    expect(container!.innerHTML).toBe('');
    select('t0');
    expect(container!.innerHTML).toBe('');
    select();
    expect(container!.innerHTML).toBe('');
  });

  it('选中的是编组、正在放组件时不出', async () => {
    open(['1.00', '2.00'], { groups: [{ id: 'aaaaaaaa' }] });
    await render();
    expect(card()).toBeNull();
    act(() => editorStore.getState().closeDocument(DOC));
    open(['1.00', '2.00']);
    expect(total()).toBe('合计 3.00');
    act(() => editorStore.getState().setPlacing('text'));
    expect(card()).toBeNull();
    act(() => editorStore.getState().setPlacing(null));
    expect(total()).toBe('合计 3.00');
  });

  it('引擎的文档：字读回来以后才出；版本变了、新的字读回来之前不露出旧的合计', async () => {
    vi.useFakeTimers();
    const pending: ((names: ReadonlyMap<string, string>) => void)[] = [];
    const editor = {
      textNames: () => new Promise<ReadonlyMap<string, string>>((resolve) => pending.push(resolve)),
    } as unknown as DocumentEditor;
    const host = { documentEditor: () => editor } as unknown as EditorHost;
    const answer = (names: Record<string, string>) =>
      act(async () => pending.shift()!(new Map(Object.entries(names))));
    act(() => {
      const state = editorStore.getState();
      state.openDocument({
        id: DOC,
        name: '金额.pdf',
        dirty: false,
        version: 0,
        pages: [
          {
            index: 0,
            width: 600,
            height: 800,
            objects: ['p0-1', 'p0-2'].map((id) => textObject(id)),
          },
        ],
      });
      state.setSelection(DOC, ['p0-1', 'p0-2']);
    });
    await render(host);
    expect(card()).toBeNull();
    await answer({ 'p0-1': '1,000.00', 'p0-2': '2.50' });
    expect(total()).toBe('合计 1,002.50');

    await act(async () => {
      const state = editorStore.getState();
      const { snapshot } = state.documents[DOC]!;
      state.updateSnapshot(DOC, { ...snapshot, version: 1 });
    });
    expect(card()!.classList.contains('mg-sum-stale')).toBe(true);
    await act(async () => void vi.advanceTimersByTime(TEXT_NAMES_DELAY_MS));
    await answer({ 'p0-1': '10.00', 'p0-2': '2.50' });
    expect(card()!.classList.contains('mg-sum-stale')).toBe(false);
    expect(total()).toBe('合计 12.50');
  });
});
