import { describe, expect, it } from 'vitest';
import { mmToPt } from '../geometry';
import { DEFAULT_SETTINGS, sanitizeSettings } from '../settings';
import type { AppSettings, SettingsHost } from '../settings';
import { createEditorStore } from '../store/editorStore';
import {
  LEGACY_WRITE_ON_SAVE_KEY,
  SETTINGS_KEY,
  loadSettings,
  localSettingsHost,
} from './settings';

function memory(initial: Record<string, string> = {}) {
  const items = new Map(Object.entries(initial));
  return {
    items,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
  };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('偏好设置', () => {
  it('本地存储：没存过是默认值；改几项存成 JSON；不合法的拒绝', async () => {
    const storage = memory();
    const host = localSettingsHost(storage);
    expect(await host.get()).toEqual(DEFAULT_SETTINGS);
    const next = await host.set({ historyLimit: 20, ocrAutoStart: false });
    expect(next).toEqual({ ...DEFAULT_SETTINGS, historyLimit: 20, ocrAutoStart: false });
    expect(JSON.parse(storage.items.get(SETTINGS_KEY)!)).toEqual(next);
    expect(await localSettingsHost(storage).get()).toEqual(next);
    await expect(host.set({ historyLimit: 0 })).rejects.toThrow();
    await expect(host.set({ historyLimit: 2.5 })).rejects.toThrow();
    await expect(host.set({ nudgeMm: Number.NaN })).rejects.toThrow();
    expect(await host.get()).toEqual(next);
  });

  it('看不懂的值按默认值', () => {
    expect(sanitizeSettings('x')).toEqual(DEFAULT_SETTINGS);
    expect(
      sanitizeSettings({ historyLimit: 9999, nudgeMm: 0.5, ocrWriteOnSave: 'no', extra: 1 }),
    ).toEqual({ ...DEFAULT_SETTINGS, nudgeMm: 0.5 });
  });

  it('界面颜色只认那五档；快捷键只留样子对的条目', () => {
    expect(sanitizeSettings({ theme: 'dark-4' }).theme).toBe('dark-4');
    expect(sanitizeSettings({ theme: 'light' }).theme).toBe('light');
    expect(sanitizeSettings({ theme: 'white' }).theme).toBe('dark-2');
    expect(
      sanitizeSettings({
        shortcuts: {
          'object.group': ['Ctrl+Alt+G'],
          'edit.undo': [],
          'edit redo': ['Ctrl+Y'],
          'file.open': ['Ctrl+1', 'Ctrl+2', 'Ctrl+3', 'Ctrl+4', 'Ctrl+5'],
          'file.save': 'Ctrl+S',
        },
      }).shortcuts,
    ).toEqual({ 'object.group': ['Ctrl+Alt+G'], 'edit.undo': [] });
    expect(sanitizeSettings({ shortcuts: null }).shortcuts).toEqual({});
  });

  it('界面字号只认“标准”“大”', () => {
    expect(sanitizeSettings({ fontSize: 'large' }).fontSize).toBe('large');
    for (const bad of ['Large', 'medium', 14, null]) {
      expect(sanitizeSettings({ fontSize: bad }).fontSize, String(bad)).toBe('standard');
    }
  });

  it('本地存储：快捷键样子不对的整个拒绝', async () => {
    const host = localSettingsHost(memory());
    const next = await host.set({ theme: 'dark-1', shortcuts: { 'tool.hand': ['H'] } });
    expect(next).toEqual({
      ...DEFAULT_SETTINGS,
      theme: 'dark-1',
      shortcuts: { 'tool.hand': ['H'] },
    });
    await expect(host.set({ shortcuts: { 'tool.hand': [''] } })).rejects.toThrow();
    await expect(host.set({ shortcuts: { 工具: ['H'] } })).rejects.toThrow();
    const many = Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`x.${i}`, []]));
    await expect(host.set({ shortcuts: many })).rejects.toThrow();
    expect(await host.get()).toEqual(next);
  });

  it('启动时读进 store，微移步长换成 pt 进工具选项；旧的“保存时写入文字层”搬进设置后删掉', async () => {
    const store = createEditorStore();
    const saved: AppSettings = { ...DEFAULT_SETTINGS, nudgeMm: 0.5 };
    const patches: Partial<AppSettings>[] = [];
    const host: SettingsHost = {
      get: () => Promise.resolve(saved),
      set: (patch) => {
        patches.push(patch);
        return Promise.resolve({ ...saved, ...patch });
      },
    };
    const storage = memory({ [LEGACY_WRITE_ON_SAVE_KEY]: 'false' });
    loadSettings(store, host, storage);
    await flush();
    expect(patches).toEqual([{ ocrWriteOnSave: false }]);
    expect(store.getState().settings).toEqual({ ...saved, ocrWriteOnSave: false });
    expect(store.getState().toolOptions.nudgeStep).toBeCloseTo(mmToPt(0.5), 9);
    expect(storage.items.has(LEGACY_WRITE_ON_SAVE_KEY)).toBe(false);

    // 卸载之后到的结果不写进 store
    const other = createEditorStore();
    loadSettings(other, host, null)();
    await flush();
    expect(other.getState().settings).toEqual(DEFAULT_SETTINGS);
  });
});
