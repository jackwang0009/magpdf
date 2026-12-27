// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import type { FontSizeName, ThemeName } from '@magpdf/ui';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_GRID } from '../document/grid';
import type { GridSettings } from '../document/grid';
import { format, t } from '../i18n';
import { DEFAULT_SETTINGS } from '../settings';
import type { AppSettings, SettingsHost } from '../settings';
import type { PrinterMemoryHost, TemplateFolder, TemplateLibraryHost } from './editorHost';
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
  printerMemory?: PrinterMemoryHost,
  files?: Pick<SettingsHost, 'exportShortcuts' | 'importShortcuts'>,
) {
  const patches: Partial<AppSettings>[] = [];
  const saved: AppSettings[] = [];
  const grids: GridSettings[] = [];
  /** 试看灰度：依次换成过哪一档，null 是换回存着的 */
  const previews: (ThemeName | null)[] = [];
  /** 试看字号：同上 */
  const sizePreviews: (FontSizeName | null)[] = [];
  let closed = 0;
  let cleared = 0;
  const host: SettingsHost = {
    ...files,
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
        {...(printerMemory ? { printerMemory } : {})}
        onPreviewTheme={(theme) => previews.push(theme)}
        onPreviewFontSize={(size) => sizePreviews.push(size)}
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
  /** 点到某一页（打开时在“常规”） */
  const open = (label: string) => act(() => button(label).click());
  return {
    view,
    button,
    field,
    open,
    patches,
    saved,
    grids,
    previews,
    sizePreviews,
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
    const { button, field, open, patches, saved, closed, cleared } = setup();
    open(t.preferences.tabs.edit);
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
    first.open(t.preferences.tabs.edit);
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
    const { button, field, open, view, closed } = setup(DEFAULT_SETTINGS, '拒绝访问');
    open(t.preferences.tabs.edit);
    type(field(t.preferences.historyLimit) as HTMLInputElement, '10');
    act(() => button(t.preferences.ok).click());
    await settle();
    expect(view.querySelector('[role="alert"]')?.textContent).toBe(
      format(t.preferences.saveFailed, { reason: '拒绝访问' }),
    );
    expect(closed()).toBe(0);
  });

  it('网格间距和细分：不在范围里说范围；只改了网格时不存别的设置', async () => {
    const { button, field, open, view, patches, grids, closed } = setup();
    open(t.preferences.tabs.edit);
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
    const { field, open } = setup({ ...DEFAULT_SETTINGS, recoveryIntervalSec: 90 });
    open(t.preferences.tabs.edit);
    const select = field(t.preferences.recoveryInterval) as HTMLSelectElement;
    expect(select.value).toBe('90');
    expect([...select.options].map((o) => o.textContent)).toContain(
      format(t.preferences.minutes, { n: 1.5 }),
    );
  });
});

describe('偏好设置对话框：常规', () => {
  const radios = (view: HTMLElement) => [
    ...view.querySelectorAll<HTMLInputElement>('.mg-preferences-themes input[type="radio"]'),
  ];
  const radio = (view: HTMLElement, name: string) =>
    radios(view).find((input) => input.parentElement?.textContent === name)!;

  it('打开时在“常规”页：五档颜色单选，默认是“深（默认）”', () => {
    const { view } = setup();
    expect(view.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe('常规');
    expect(view.querySelector('.mg-preferences-themes legend')?.textContent).toBe('界面颜色');
    expect(radios(view).map((input) => input.parentElement?.textContent)).toEqual([
      '最深',
      '深（默认）',
      '中灰',
      '浅灰',
      '白',
    ]);
    expect(radio(view, '深（默认）').checked).toBe(true);
    expect(view.querySelectorAll('.mg-preferences-swatch')).toHaveLength(5);
  });

  it('点一档马上试看；“取消”换回去，什么也不存', async () => {
    const { view, button, previews, patches, closed } = setup();
    act(() => radio(view, '浅灰').click());
    act(() => radio(view, '白').click());
    act(() => radio(view, '最深').click());
    expect(previews).toEqual(['dark-4', 'light', 'dark-1']);
    act(() => button(t.preferences.cancel).click());
    expect(previews.at(-1)).toBeNull();
    expect(patches).toEqual([]);
    expect(closed()).toBe(1);
  });

  it('按 Esc（浏览器的 cancel 事件）和“取消”一样换回去', () => {
    const { view, previews, closed } = setup();
    act(() => radio(view, '中灰').click());
    act(() => {
      view.querySelector('dialog')!.dispatchEvent(new Event('cancel', { cancelable: true }));
    });
    expect(previews).toEqual(['dark-3', null]);
    expect(closed()).toBe(1);
  });

  it('“确定”才存；切到别的页再回来，选的还在', async () => {
    const { view, button, open, patches, saved, previews, closed } = setup();
    act(() => radio(view, '白').click());
    open(t.preferences.tabs.edit);
    open(t.preferences.tabs.general);
    expect(radio(view, '白').checked).toBe(true);
    act(() => button(t.preferences.ok).click());
    await settle();
    expect(patches).toEqual([{ theme: 'light' }]);
    expect(saved.map((settings) => settings.theme)).toEqual(['light']);
    expect(previews).toEqual(['light', null]);
    expect(closed()).toBe(1);
  });

  const sizes = (view: HTMLElement) => [
    ...view.querySelectorAll<HTMLInputElement>('.mg-preferences-sizes input[type="radio"]'),
  ];
  const size = (view: HTMLElement, name: string) =>
    sizes(view).find((input) => input.parentElement?.textContent === name)!;

  it('界面字号两档，默认是“标准”', () => {
    const { view } = setup();
    expect(view.querySelector('.mg-preferences-sizes legend')?.textContent).toBe('界面字号');
    expect(sizes(view).map((input) => input.parentElement?.textContent)).toEqual(['标准', '大']);
    expect(size(view, '标准').checked).toBe(true);
    expect(view.textContent).toContain(t.preferences.themeHint);
  });

  it('点“大”马上试看；“取消”换回去，什么也不存', () => {
    const { view, button, sizePreviews, previews, patches } = setup();
    act(() => size(view, '大').click());
    expect(sizePreviews).toEqual(['large']);
    expect(previews).toEqual([]);
    act(() => button(t.preferences.cancel).click());
    expect(sizePreviews).toEqual(['large', null]);
    expect(patches).toEqual([]);
  });

  it('“确定”才存字号；按 Esc 一样换回去', async () => {
    const saving = setup();
    act(() => size(saving.view, '大').click());
    act(() => saving.button(t.preferences.ok).click());
    await settle();
    expect(saving.patches).toEqual([{ fontSize: 'large' }]);
    expect(saving.saved.map((settings) => settings.fontSize)).toEqual(['large']);
    expect(saving.sizePreviews).toEqual(['large', null]);

    act(() => root!.unmount());
    container!.remove();
    const leaving = setup({ ...DEFAULT_SETTINGS, fontSize: 'large' });
    expect(size(leaving.view, '大').checked).toBe(true);
    act(() => size(leaving.view, '标准').click());
    act(() => {
      leaving.view
        .querySelector('dialog')!
        .dispatchEvent(new Event('cancel', { cancelable: true }));
    });
    expect(leaving.sizePreviews).toEqual(['standard', null]);
    expect(leaving.patches).toEqual([]);
  });
});

describe('偏好设置对话框：单位和启动页', () => {
  it('“常规”页选单位、关掉启动页，点“确定”一起存', async () => {
    const { button, field, patches, saved, closed } = setup();
    const unit = field(t.preferences.unit) as HTMLSelectElement;
    expect(unit.value).toBe('mm');
    expect([...unit.options].map((option) => option.textContent)).toEqual([
      '毫米（mm）',
      '点（pt）',
      '像素（px，1/96 英寸）',
    ]);
    const startPage = field(t.preferences.startPage) as HTMLInputElement;
    expect(startPage.checked).toBe(true);
    choose(unit, 'px');
    act(() => startPage.click());
    // 还没点“确定”：不存
    expect(patches).toEqual([]);
    act(() => button(t.preferences.ok).click());
    await settle();
    expect(patches).toEqual([{ unit: 'px', startPage: false }]);
    expect(saved[0]).toMatchObject({ unit: 'px', startPage: false });
    expect(closed()).toBe(1);
  });
});

describe('偏好设置对话框：快捷键导入导出', () => {
  const imported = {
    'tool.hand': ['H', 'Ctrl+O'],
    'edit.undo': ['Ctrl+Alt+Z'],
    'edit.redo': ['Ctrl+Alt+Z'],
    'no.such.command': ['F2'],
  };

  it('导入换掉对话框里的，用不了的说几条；导出的是对话框里现在的样子；点“确定”才存', async () => {
    const exported: unknown[] = [];
    const { view, button, open, patches } = setup(
      { ...DEFAULT_SETTINGS, shortcuts: { 'object.group': ['F4'] } },
      undefined,
      undefined,
      undefined,
      {
        importShortcuts: () => Promise.resolve({ shortcuts: imported }),
        exportShortcuts: (shortcuts) => {
          exported.push(shortcuts);
          return Promise.resolve('D:\\备份\\快捷键.json');
        },
      },
    );
    open(t.preferences.tabs.shortcuts);
    const status = () => view.querySelector('[role="status"]')?.textContent;
    await act(async () => button(t.shortcuts.import).click());
    // 编辑里的撤销和重做撞了同一个键，不认识的命令：2 条用不了
    expect(status()).toBe(format(t.shortcuts.importedSome, { n: 3, m: 2 }));
    expect(view.textContent).toContain('Ctrl+Alt+Z');
    await act(async () => button(t.shortcuts.export).click());
    expect(exported).toEqual([{ 'tool.hand': ['H', 'Ctrl+O'], 'edit.undo': ['Ctrl+Alt+Z'] }]);
    expect(status()).toBe(format(t.shortcuts.exported, { path: 'D:\\备份\\快捷键.json' }));
    expect(patches).toEqual([]);
    act(() => button(t.preferences.ok).click());
    await settle();
    expect(patches).toEqual([
      { shortcuts: { 'tool.hand': ['H', 'Ctrl+O'], 'edit.undo': ['Ctrl+Alt+Z'] } },
    ]);
  });

  it('全都能用时说点“确定”生效，“取消”就当没导入；用户取消选文件什么也不说，出错说原因', async () => {
    const answers: (() => Promise<{ shortcuts: Record<string, string[]> } | null>)[] = [
      () => Promise.resolve({ shortcuts: { 'edit.undo': ['Ctrl+Alt+Z'], 'edit.redo': [] } }),
      () => Promise.resolve(null),
      () => Promise.reject(new Error('这不是 MagPDF 的快捷键文件')),
    ];
    const { view, button, open, patches, closed } = setup(
      DEFAULT_SETTINGS,
      undefined,
      undefined,
      undefined,
      {
        importShortcuts: () => answers.shift()!(),
        exportShortcuts: () => Promise.resolve(null),
      },
    );
    open(t.preferences.tabs.shortcuts);
    const status = () => view.querySelector('[role="status"]')?.textContent;
    await act(async () => button(t.shortcuts.import).click());
    expect(status()).toBe(format(t.shortcuts.imported, { n: 2 }));
    await act(async () => button(t.shortcuts.import).click());
    expect(status()).toBeUndefined();
    await act(async () => button(t.shortcuts.export).click());
    expect(status()).toBeUndefined();
    await act(async () => button(t.shortcuts.import).click());
    expect(status()).toBe(
      format(t.shortcuts.importFailed, { reason: '这不是 MagPDF 的快捷键文件' }),
    );
    act(() => button(t.preferences.cancel).click());
    expect(patches).toEqual([]);
    expect(closed()).toBe(1);
  });

  it('没有主进程时没有导入、导出按钮', () => {
    const { view, open } = setup();
    open(t.preferences.tabs.shortcuts);
    const labels = [...view.querySelectorAll('button')].map((b) => b.textContent);
    expect(labels).not.toContain(t.shortcuts.import);
    expect(labels).not.toContain(t.shortcuts.export);
  });
});

describe('偏好设置对话框：快捷键', () => {
  const capture = (view: HTMLElement) =>
    view.querySelector<HTMLInputElement>('.mg-shortcut-capture');
  const add = (view: HTMLElement, name: string) =>
    view.querySelector<HTMLButtonElement>(`button[aria-label="给“${name}”添加快捷键"]`)!;
  const press = (view: HTMLElement, key: string, init: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
    act(() => {
      capture(view)!.dispatchEvent(event);
    });
    return event;
  };
  const cancel = (view: HTMLElement) => {
    act(() => {
      view.querySelector('dialog')!.dispatchEvent(new Event('cancel', { cancelable: true }));
    });
  };

  it('“确定”才存，只在改过时放进 patch；切到别的页再回来改的还在', async () => {
    const { view, button, open, patches, saved } = setup();
    open(t.preferences.tabs.shortcuts);
    act(() => add(view, '编组').click());
    press(view, 'g', { ctrlKey: true, altKey: true });
    open(t.preferences.tabs.general);
    open(t.preferences.tabs.shortcuts);
    expect(view.textContent).toContain('Ctrl+Alt+G');
    act(() => button(t.preferences.ok).click());
    await settle();
    expect(patches).toEqual([{ shortcuts: { 'object.group': ['Ctrl+G', 'Ctrl+Alt+G'] } }]);
    expect(saved[0]!.shortcuts).toEqual({ 'object.group': ['Ctrl+G', 'Ctrl+Alt+G'] });
  });

  it('改回原样就不放进 patch', async () => {
    const stored: AppSettings = {
      ...DEFAULT_SETTINGS,
      shortcuts: { 'object.group': ['F2'], 'file.save': ['F3'] },
    };
    const { view, button, open, patches, closed } = setup(stored);
    open(t.preferences.tabs.shortcuts);
    act(() =>
      view.querySelector<HTMLButtonElement>('button[aria-label="去掉“编组”的 F2"]')!.click(),
    );
    act(() => add(view, '编组').click());
    press(view, 'F2');
    act(() => button(t.preferences.ok).click());
    await settle();
    expect(patches).toEqual([]);
    expect(closed()).toBe(1);
  });

  it('等按键时 Esc 只取消那一下，不关对话框；再按一次才关', () => {
    const { view, open, closed } = setup();
    open(t.preferences.tabs.shortcuts);
    act(() => add(view, '编组').click());
    const down = press(view, 'Escape');
    expect(down.defaultPrevented).toBe(true);
    expect(capture(view)).toBeNull();
    expect(closed()).toBe(0);
    // 浏览器没把按键的默认动作当回事、照样发来 cancel 时也一样
    act(() => add(view, '编组').click());
    cancel(view);
    expect(capture(view)).toBeNull();
    expect(closed()).toBe(0);
    cancel(view);
    expect(closed()).toBe(1);
  });

  it('对话框里按 Ctrl+S 不落到浏览器的“保存网页”上', () => {
    const { view } = setup();
    const event = new KeyboardEvent('keydown', {
      key: 's',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      view.querySelector('dialog')!.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(true);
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
    expect(tabs()).toEqual(['常规', '编辑', '识别', '快捷键']);
    act(() => root?.unmount());
    container?.remove();
    const { view: again } = setup(DEFAULT_SETTINGS, undefined, library().host);
    expect([...again.querySelectorAll('[role="tab"]')].map((b) => b.textContent)).toEqual([
      '常规',
      '编辑',
      '识别',
      '模板',
      '快捷键',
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
