import type * as Editor from '@magpdf/editor';
import type { EngineSessionOptions } from '@magpdf/editor';
import { describe, expect, it, vi } from 'vitest';
import { createEngineHost } from './engineHost';

/** 主进程命令的桩，和界面会话拿到的选项。 */
const bridge = vi.hoisted(() => ({
  options: null as EngineSessionOptions | null,
  invoke: vi.fn<(command: string, args?: unknown) => Promise<unknown>>(),
}));

vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => true, invoke: bridge.invoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen: () => Promise.resolve(() => undefined) }));
vi.mock('@magpdf/editor', async (importOriginal) => ({
  ...(await importOriginal<typeof Editor>()),
  EngineSession: class {
    constructor(options: EngineSessionOptions) {
      bridge.options = options;
    }
    attach(): Promise<void> {
      return Promise.resolve();
    }
  },
}));

describe('优化保存的两个主进程命令', () => {
  it('先选位置，取消了就到此为止；选好了先写文字层，再起任务', async () => {
    const calls: unknown[] = [];
    let chosen = false;
    bridge.invoke.mockImplementation((command, args) => {
      calls.push([command, args]);
      if (command === 'choose_optimize_path') return Promise.resolve(chosen);
      if (command === 'optimize_save') return Promise.resolve({ jobId: 3, name: '提单-优化.pdf' });
      return Promise.resolve('protocol');
    });
    createEngineHost();
    const optimizeSave = bridge.options!.optimizeSave!;
    const prepare = () => {
      calls.push('prepare');
      return Promise.resolve();
    };

    calls.length = 0;
    expect(await optimizeSave(7, prepare)).toBeNull();
    expect(calls).toEqual([['choose_optimize_path', { docId: 7 }]]);

    chosen = true;
    calls.length = 0;
    expect(await optimizeSave(7, prepare)).toEqual({ jobId: 3, name: '提单-优化.pdf' });
    expect(calls).toEqual([
      ['choose_optimize_path', { docId: 7 }],
      'prepare',
      ['optimize_save', { docId: 7 }],
    ]);
  });
});

describe('打开用户手册的主进程命令', () => {
  it('命令名照接口约定，不带参数', async () => {
    const calls: unknown[] = [];
    bridge.invoke.mockImplementation((command, args) => {
      calls.push([command, args]);
      return Promise.resolve(null);
    });
    createEngineHost();
    calls.length = 0;

    await bridge.options!.openManual!();
    expect(calls).toEqual([['open_manual', undefined]]);
  });
});

describe('导出原图的两个主进程命令', () => {
  it('命令名和参数照接口约定', async () => {
    const calls: unknown[] = [];
    bridge.invoke.mockImplementation((command, args) => {
      calls.push([command, args]);
      return Promise.resolve(null);
    });
    createEngineHost();
    calls.length = 0;

    await bridge.options!.exportOriginal!({ docId: 7, id: 12 });
    await bridge.options!.revealOriginal!(3);
    expect(calls).toEqual([
      ['export_original', { params: { docId: 7, id: 12 } }],
      ['export_original_reveal', { exportId: 3 }],
    ]);
  });
});

describe('按表格批量生成的三个主进程命令', () => {
  it('命令名和参数照接口约定', async () => {
    const calls: unknown[] = [];
    bridge.invoke.mockImplementation((command, args) => {
      calls.push([command, args]);
      return Promise.resolve(command === 'batch_table' ? 9 : null);
    });
    createEngineHost();
    const { pickTable, checkTable, startTable } = bridge.options!;
    calls.length = 0;

    const options = { numbering: 'continuous', skip: false, quantity: 'C' } as const;
    await pickTable!(2);
    await checkTable!(2, 5, options);
    expect(await startTable!(2, 5, options)).toBe(9);
    expect(calls).toEqual([
      ['batch_table_pick', { docId: 2 }],
      ['batch_table_check', { docId: 2, table: 5, options }],
      ['batch_table', { docId: 2, table: 5, options }],
    ]);
  });
});

describe('拼版的主进程命令', () => {
  it('命令名和参数照接口约定，和按网格拆分一样放在 params 里', async () => {
    const calls: unknown[] = [];
    bridge.invoke.mockImplementation((command, args) => {
      calls.push([command, args]);
      return Promise.resolve(command === 'impose_pages' ? 4 : null);
    });
    createEngineHost();
    calls.length = 0;

    const params = {
      docId: 2,
      pageIds: [21, 23],
      layout: {
        sheet: [595.3, 841.9] as [number, number],
        cols: 2,
        rows: 4,
        margins: { top: 0, right: 0, bottom: 0, left: 0 },
        gaps: [0, 0] as [number, number],
        scale: 'fit' as const,
        rotate: true,
        copies: 1,
        fill: false,
        start: 0,
        order: 'across' as const,
        borders: false,
        annotations: true,
      },
    };
    expect(await bridge.options!.startImpose!(params)).toBe(4);
    expect(calls).toEqual([['impose_pages', { params }]]);
  });
});

describe('模板的主进程命令', () => {
  it('命令名和参数照接口约定', async () => {
    const calls: unknown[] = [];
    bridge.invoke.mockImplementation((command, args) => {
      calls.push([command, args]);
      return Promise.resolve(null);
    });
    createEngineHost();
    const options = bridge.options!;
    const library = options.templateLibrary!;
    calls.length = 0;

    await options.storeTemplate!(7, '提单', '货代', 'shared-0123', true);
    await library.folders();
    await library.addFolder();
    await library.removeFolder('shared-0123');
    await library.sharedList('shared-0123');
    await library.preview('shared:ab');
    await library.update('shared:ab', '新名', '新类');
    await library.remove('box');
    await library.edit('box');
    await library.exportTemplate('box');
    await library.importTemplates();
    expect(calls).toEqual([
      [
        'store_template',
        { docId: 7, name: '提单', category: '货代', folder: 'shared-0123', replace: true },
      ],
      ['template_folders', undefined],
      ['template_folder_add', undefined],
      ['template_folder_remove', { id: 'shared-0123' }],
      ['template_shared_list', { folder: 'shared-0123' }],
      ['template_preview', { id: 'shared:ab' }],
      ['template_update', { id: 'shared:ab', name: '新名', category: '新类' }],
      ['template_remove', { id: 'box' }],
      ['template_edit', { id: 'box' }],
      ['template_export', { id: 'box' }],
      ['template_import', undefined],
    ]);
    expect(library.importDropped).toBeDefined();
  });
});

describe('偏好设置用的主进程命令', () => {
  it('读写设置、打印机记录的命令名和参数照接口约定', async () => {
    const calls: unknown[] = [];
    bridge.invoke.mockImplementation((command, args) => {
      calls.push([command, args]);
      return Promise.resolve(null);
    });
    createEngineHost();
    const options = bridge.options!;
    calls.length = 0;

    await options.settings!.get();
    await options.settings!.set({ theme: 'dark-4', shortcuts: { 'object.group': [] } });
    await options.settings!.exportShortcuts!({ 'object.group': [] });
    await options.settings!.importShortcuts!();
    await options.printerMemories!();
    await options.forgetPrinter!('Office');
    await options.rememberPrinterOffset!({ printer: 'Office', offsetMm: [1, -2] });
    expect(calls).toEqual([
      ['settings_get', undefined],
      ['settings_set', { patch: { theme: 'dark-4', shortcuts: { 'object.group': [] } } }],
      ['shortcuts_export', { shortcuts: { 'object.group': [] } }],
      ['shortcuts_import', undefined],
      ['printer_memories', undefined],
      ['printer_forget', { printer: 'Office' }],
      ['printer_remember_offset', { params: { printer: 'Office', offsetMm: [1, -2] } }],
    ]);
  });
});

describe('最近使用的主进程命令', () => {
  it('命令名和参数照接口约定：清空整个列表时不带编号', async () => {
    const calls: unknown[] = [];
    bridge.invoke.mockImplementation((command, args) => {
      calls.push([command, args]);
      return Promise.resolve(null);
    });
    createEngineHost();
    const options = bridge.options!;
    calls.length = 0;

    await options.recentTemplates!();
    await options.recent!.documents();
    await options.recent!.open('0123456789abcdef');
    await options.recent!.remove('0123456789abcdef');
    await options.recent!.remove();
    expect(calls).toEqual([
      ['recent_templates', undefined],
      ['recent_documents', undefined],
      ['open_recent', { id: '0123456789abcdef' }],
      ['recent_document_remove', { id: '0123456789abcdef' }],
      ['recent_document_remove', {}],
    ]);
  });
});
