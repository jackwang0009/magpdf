// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_GRID } from '../document/grid';
import type { GridSettings } from '../document/grid';
import { format, t } from '../i18n';
import { DEFAULT_SETTINGS } from '../settings';
import type { AppSettings, SettingsHost } from '../settings';
import type { TemplateFolder, TemplateLibraryHost } from './editorHost';
import { PreferencesDialog } from './PreferencesDialog';

declare global {
  // React 要求测试环境显式声明支持 act()
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

beforeAll(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  // jsdom 没有模态对话框
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.open = true;
  };
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
    this.open = false;
  };
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

function setup(
  settings: AppSettings = DEFAULT_SETTINGS,
  failWith?: string,
  templateLibrary?: TemplateLibraryHost,
) {
  const patches: Partial<AppSettings>[] = [];
  const saved: AppSettings[] = [];
  const grids: GridSettings[] = [];
  let closed = 0;
  let cleared = 0;
  const host: SettingsHost = {
    get: () => Promise.resolve(settings),
    set: (patch) => {
      patches.push(patch);
      return failWith
        ? Promise.reject(new Error(failWith))
        : Promise.resolve({ ...settings, ...patch });
    },
  };
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() =>
    root!.render(
      <PreferencesDialog
        settings={settings}
        host={host}
        onSaved={(next) => saved.push(next)}
        onClose={() => closed++}
        clearOcrCache={() => {
          cleared++;
          return Promise.resolve();
        }}
        grid={DEFAULT_GRID}
        onGridSaved={(grid) => grids.push(grid)}
        {...(templateLibrary ? { templateLibrary } : {})}
      />,
    ),
  );
  const view = container;
  const button = (text: string) => {
    const found = [...view.querySelectorAll('button')].find((b) => b.textContent === text);
    if (!found) throw new Error(`没有按钮 ${text}`);
    return found;
  };
  const field = (label: string) => {
    const row = [...view.querySelectorAll('label')].find((l) => l.textContent?.startsWith(label));
    if (!row) throw new Error(`没有 ${label}`);
    return row.querySelector<HTMLInputElement | HTMLSelectElement>('input, select')!;
  };
  return {
    view,
    button,
    field,
    patches,
    saved,
    grids,
    closed: () => closed,
    cleared: () => cleared,
  };
}

function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function choose(select: HTMLSelectElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(select, value);
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

async function settle() {
  await act(async () => {
    for (let i = 0; i < 3; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe('偏好设置对话框', () => {
  it('改了的几项点「确定」一起存，存好关掉；「识别」页的勾选框和清空缓存', async () => {
    const { button, field, patches, saved, closed, cleared } = setup();
    expect((field(t.preferences.historyLimit) as HTMLInputElement).value).toBe('50');
    type(field(t.preferences.historyLimit) as HTMLInputElement, '20');
    choose(field(t.preferences.recoveryInterval) as HTMLSelectElement, '300');
    act(() => button(t.preferences.tabs.ocr).click());
    act(() => (field(t.preferences.writeOnSave) as HTMLInputElement).click());
    act(() => button(t.ocr.clearCache).click());
    expect(cleared()).toBe(1);
    act(() => button(t.preferences.ok).click());
    await settle();
    expect(patches).toEqual([
      { historyLimit: 20, recoveryIntervalSec: 300, ocrWriteOnSave: false },
    ]);
    expect(saved).toEqual([
      { ...DEFAULT_SETTINGS, historyLimit: 20, recoveryIntervalSec: 300, ocrWriteOnSave: false },
    ]);
    expect(closed()).toBe(1);
  });

  it('不合法的值不存，说明范围；什么也没改时「确定」直接关；「取消」不存', async () => {
    const first = setup();
    type(first.field(t.preferences.nudge) as HTMLInputElement, '50');
    act(() => first.button(t.preferences.ok).click());
    await settle();
    expect(first.patches).toEqual([]);
    expect(first.view.querySelector('[role="alert"]')?.textContent).toBe(
      format(t.preferences.invalid.nudgeMm, { min: 0.01, max: 10 }),
    );
    act(() => first.button(t.preferences.cancel).click());
    expect(first.closed()).toBe(1);
    act(() => root?.unmount());
    container?.remove();

    const second = setup();
    act(() => second.button(t.preferences.ok).click());
    await settle();
    expect(second.patches).toEqual([]);
    expect(second.closed()).toBe(1);
  });

  it('存不进去：说原因，不关', async () => {
    const { button, field, view, closed } = setup(DEFAULT_SETTINGS, '拒绝访问');
    type(field(t.preferences.historyLimit) as HTMLInputElement, '10');
    act(() => button(t.preferences.ok).click());
    await settle();
    expect(view.querySelector('[role="alert"]')?.textContent).toBe(
      format(t.preferences.saveFailed, { reason: '拒绝访问' }),
    );
    expect(closed()).toBe(0);
  });

  it('网格间距和细分：不在范围里说范围；只改了网格时不存别的设置', async () => {
    const { button, field, view, patches, grids, closed } = setup();
    type(field(t.preferences.gridSpacing) as HTMLInputElement, '0');
    act(() => button(t.preferences.ok).click());
    await settle();
    expect(view.querySelector('[role="alert"]')?.textContent).toBe(
      format(t.preferences.invalid.gridSpacing, { min: 1, max: 100 }),
    );
    type(field(t.preferences.gridSpacing) as HTMLInputElement, '10');
    type(field(t.preferences.gridSubdivisions) as HTMLInputElement, '4');
    act(() => button(t.preferences.ok).click());
    await settle();
    expect(grids).toEqual([{ spacing: 10, subdivisions: 4 }]);
    expect(patches).toEqual([]);
    expect(closed()).toBe(1);
  });

  it('文件里的恢复间隔不在选项里时也列出来', () => {
    const { field } = setup({ ...DEFAULT_SETTINGS, recoveryIntervalSec: 90 });
    const select = field(t.preferences.recoveryInterval) as HTMLSelectElement;
    expect(select.value).toBe('90');
    expect([...select.options].map((o) => o.textContent)).toContain(
      format(t.preferences.minutes, { n: 1.5 }),
    );
  });
});

describe('偏好设置对话框：模板', () => {
  const COMPANY: TemplateFolder = { id: 'shared-a', name: '公司', path: 'D:\\同步盘\\公司' };
  const TEAM: TemplateFolder = { id: 'shared-b', name: '部门', path: 'D:\\同步盘\\部门' };

  /** 只给偏好设置用得上的几个方法；`calls` 记下调过什么 */
  function library(extra: Partial<TemplateLibraryHost> = {}) {
    let folders: TemplateFolder[] = [COMPANY];
    const calls: string[] = [];
    const unused = () => Promise.reject(new Error('这个用例用不到'));
    const host: TemplateLibraryHost = {
      folders: () => Promise.resolve(folders),
      addFolder: () => {
        calls.push('add');
        folders = [...folders, TEAM];
        return Promise.resolve(folders);
      },
      removeFolder: (id) => {
        calls.push(`remove:${id}`);
        folders = folders.filter((folder) => folder.id !== id);
        return Promise.resolve(folders);
      },
      sharedList: unused,
      preview: unused,
      update: unused,
      remove: unused,
      edit: unused,
      exportTemplate: unused,
      importTemplates: unused,
      ...extra,
    };
    return { host, calls };
  }

  const rows = (view: HTMLElement) =>
    [...view.querySelectorAll('.mg-preferences-folders li')].map((li) => [
      li.querySelector('.mg-preferences-folder-name')?.textContent,
      li.querySelector('.mg-preferences-folder-path')?.textContent,
    ]);

  it('宿主能管理模板时才有“模板”页', () => {
    const { view } = setup();
    const tabs = () => [...view.querySelectorAll('[role="tab"]')].map((b) => b.textContent);
    expect(tabs()).toEqual(['编辑', '识别']);
    act(() => root?.unmount());
    container?.remove();
    const { view: again } = setup(DEFAULT_SETTINGS, undefined, library().host);
    expect([...again.querySelectorAll('[role="tab"]')].map((b) => b.textContent)).toEqual([
      '编辑',
      '识别',
      '模板',
    ]);
  });

  it('列出共享文件夹；添加、移除马上生效，不用点“确定”', async () => {
    const { host, calls } = library();
    const { view, button, patches, closed } = setup(DEFAULT_SETTINGS, undefined, host);
    act(() => button('模板').click());
    await settle();
    expect(rows(view)).toEqual([['公司', COMPANY.path]]);
    expect(view.textContent).toContain('移除只是不再列出，不会删掉文件夹里的文件。');
    act(() => button('添加文件夹…').click());
    await settle();
    expect(rows(view)).toEqual([
      ['公司', COMPANY.path],
      ['部门', TEAM.path],
    ]);
    const remove = view.querySelector<HTMLButtonElement>('button[aria-label="移除“公司”"]')!;
    act(() => remove.click());
    await settle();
    expect(rows(view)).toEqual([['部门', TEAM.path]]);
    expect(calls).toEqual(['add', 'remove:shared-a']);
    expect(patches).toEqual([]);
    expect(closed()).toBe(0);
  });

  it('加不进去时说原因；在系统对话框里取消了什么也不变', async () => {
    const refused = library({
      addFolder: () => Promise.reject(new Error('这个文件夹已经加过了')),
    });
    const first = setup(DEFAULT_SETTINGS, undefined, refused.host);
    act(() => first.button('模板').click());
    await settle();
    act(() => first.button('添加文件夹…').click());
    await settle();
    expect(first.view.querySelector('[role="alert"]')?.textContent).toBe('这个文件夹已经加过了');
    expect(rows(first.view)).toEqual([['公司', COMPANY.path]]);
    act(() => root?.unmount());
    container?.remove();
    const cancelled = library({ addFolder: () => Promise.resolve(null) });
    const second = setup(DEFAULT_SETTINGS, undefined, cancelled.host);
    act(() => second.button('模板').click());
    await settle();
    act(() => second.button('添加文件夹…').click());
    await settle();
    expect(rows(second.view)).toEqual([['公司', COMPANY.path]]);
    expect(second.view.querySelector('[role="alert"]')).toBeNull();
  });

  it('换了页以后才回来的清单不理，切回来重新读', async () => {
    const answers: ((folders: TemplateFolder[]) => void)[] = [];
    const { host } = library({
      folders: () => new Promise<TemplateFolder[]>((resolve) => answers.push(resolve)),
    });
    const { view, button } = setup(DEFAULT_SETTINGS, undefined, host);
    act(() => button('模板').click());
    act(() => button('编辑').click());
    act(() => button('模板').click());
    expect(answers).toHaveLength(2);
    await act(async () => {
      answers[1]!([TEAM]);
      await Promise.resolve();
      answers[0]!([COMPANY]);
    });
    await settle();
    expect(rows(view)).toEqual([['部门', TEAM.path]]);
  });
});
