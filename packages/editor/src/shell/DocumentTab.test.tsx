// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { IDockviewPanelHeaderProps } from 'dockview-react';
import { beforeAll, describe, expect, it } from 'vitest';
import { createMockDocument } from '../document/mockDocument';
import { editorStore } from '../store/editorStore';
import { DocumentTab } from './DocumentTab';
import type { DocumentTabParams } from './DocumentTab';
import { ShellContext } from './shellContext';
import type { ShellCommands } from './shellContext';

declare global {
  // React 要求测试环境显式声明支持 act()
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

beforeAll(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
});

describe('文档标签页', () => {
  it('开着的是模板本身时名字前标“模板”', async () => {
    const id = 'template-tab';
    editorStore
      .getState()
      .openDocument(createMockDocument({ id, name: '箱唛.pdf', pageCount: 1, template: 'report' }));
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const props = {
      params: { documentId: id },
      api: { isActive: true, onDidActiveChange: () => ({ dispose: () => undefined }) },
    } as unknown as IDockviewPanelHeaderProps<DocumentTabParams>;
    await act(async () => {
      root.render(
        <ShellContext.Provider value={{} as ShellCommands}>
          <DocumentTab {...props} />
        </ShellContext.Provider>,
      );
    });
    const tab = () => container.querySelector('.mg-doc-tab')!;
    expect(tab().querySelector('.mg-doc-tab-tag')).toBeNull();
    await act(async () => {
      editorStore.getState().setTemplate(id, { name: '箱唛', shared: false });
    });
    expect(tab().querySelector('.mg-doc-tab-tag')?.textContent).toBe('模板');
    expect(tab().querySelector('.mg-doc-tab-title')?.textContent).toBe('箱唛.pdf');
    await act(async () => {
      root.unmount();
    });
    container.remove();
    editorStore.getState().closeDocument(id);
  });
});
