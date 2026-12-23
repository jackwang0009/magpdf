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
