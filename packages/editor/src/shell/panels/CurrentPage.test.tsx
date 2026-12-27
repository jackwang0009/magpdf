// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PageSnapshot } from '../../document/types';
import { mmToPt } from '../../geometry';
import { format, t } from '../../i18n';
import { DEFAULT_SETTINGS } from '../../settings';
import { editorStore } from '../../store/editorStore';
import { ShellContext } from '../shellContext';
import type { ShellCommands } from '../shellContext';
import { PropertiesPanel } from './PropertiesPanel';

declare global {
  // React 要求测试环境显式声明支持 act()
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

beforeAll(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
});

const ID = 'page-doc';
const openPanel = vi.fn();
let root: Root | null = null;
let container: HTMLDivElement | null = null;

const page = (index: number, width: number, height: number): PageSnapshot => ({
  index,
  width,
  height,
  objects: [],
});

beforeEach(() => {
  openPanel.mockClear();
  editorStore.getState().openDocument({
    id: ID,
    name: '提单.pdf',
    dirty: false,
    version: 0,
    pages: [
      {
        ...page(0, mmToPt(210), mmToPt(297)),
        objects: [
          { id: 'p0-1', type: 'path', name: '框', bbox: { x: 10, y: 10, width: 20, height: 20 } },
        ],
      },
      page(1, mmToPt(297), mmToPt(210)),
      page(2, 200, 200),
    ],
  });
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  act(() => {
    editorStore.getState().closeDocument(ID);
    editorStore.getState().setSettings(DEFAULT_SETTINGS);
  });
});

function render(commands: Partial<ShellCommands> | null = { openPanel }) {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() =>
    root!.render(
      <ShellContext.Provider value={commands as ShellCommands | null}>
        <PropertiesPanel />
      </ShellContext.Provider>,
    ),
  );
}

const section = () => container!.querySelector<HTMLElement>('.mg-current-page');
const rows = () =>
  Object.fromEntries(
    [...section()!.querySelectorAll('dt')].map((dt) => [
      dt.textContent,
      dt.nextElementSibling!.textContent,
    ]),
  );
const notes = () =>
  [...section()!.querySelectorAll('.mg-info-note')].map((note) => note.textContent);
const goTo = (index: number) => act(() => editorStore.getState().setCurrentPage(ID, index));

/** 改第一页快照里的几项 */
function patchPage(patch: Partial<PageSnapshot>) {
  act(() => {
    const { snapshot } = editorStore.getState().documents[ID]!;
    editorStore.getState().updateSnapshot(ID, {
      ...snapshot,
      pages: snapshot.pages.map((p, i) => (i === 0 ? { ...p, ...patch } : p)),
    });
  });
}

describe('属性面板：没选中对象时的当前页', () => {
  it('第几页、尺寸（认得的纸张名）、方向、对象个数；换页跟着换', () => {
    render();
    expect(container!.textContent).toContain(t.properties.noSelection);
    expect(section()!.getAttribute('aria-label')).toBe('第 1 页（共 3 页）');
    expect(rows()).toEqual({
      [t.info.pageSize]: '210.00 × 297.00 mm（A4）',
      [t.properties.orientation]: '纵向',
      [t.info.objects]: '1 个',
    });
    expect(notes()).toEqual([]);
    goTo(1);
    expect(section()!.getAttribute('aria-label')).toBe('第 2 页（共 3 页）');
    expect(rows()[t.info.pageSize]).toBe('297.00 × 210.00 mm（A4 横向）');
    expect(rows()[t.properties.orientation]).toBe('横向');
    goTo(2);
    expect(rows()[t.properties.orientation]).toBe('正方形');
  });

  it('尺寸按偏好设置的单位', () => {
    act(() => editorStore.getState().setSettings({ ...DEFAULT_SETTINGS, unit: 'pt' }));
    render();
    expect(rows()[t.info.pageSize]).toBe('595.3 × 841.9 pt（A4）');
  });

  it('只能往上添加、作者不许修改、扫描页各写一行', () => {
    render();
    patchPage({ overlayOnly: { reason: '混合模式' }, scan: 'scan' });
    expect(notes()).toEqual([format(t.overlayOnly.onePage, { pages: 1 }), t.info.scanKinds.scan]);
    act(() =>
      editorStore.getState().setProtection(ID, {
        permissions: { modify: false, assemble: false, copy: true, print: 'full' },
      }),
    );
    expect(notes()).toEqual([t.permission.modify, t.info.scanKinds.scan]);
    patchPage({ unlisted: true });
    expect(rows()[t.info.objects]).toBe(t.info.objectsListing);
  });

  it('“页面属性…”打开信息面板、滚到“页面”那一节；选中了对象就不写当前页', () => {
    render();
    const before = editorStore.getState().pageInfoRequest;
    const link = [...section()!.querySelectorAll('button')].find(
      (button) => button.textContent === t.properties.pageProperties,
    )!;
    act(() => link.click());
    expect(openPanel).toHaveBeenCalledWith('info');
    expect(editorStore.getState().pageInfoRequest).toBeGreaterThan(before);
    act(() => editorStore.getState().setSelection(ID, ['p0-1']));
    expect(section()).toBeNull();
  });
});
