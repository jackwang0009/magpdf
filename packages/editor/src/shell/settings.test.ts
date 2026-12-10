import { describe, expect, it } from 'vitest';
import { createEditorStore } from '../store/editorStore';
import { WRITE_ON_SAVE_KEY, persistSettings } from './settings';

function memory(initial: Record<string, string> = {}) {
  const items = new Map(Object.entries(initial));
  return {
    items,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
  };
}

describe('设置存在本地', () => {
  it('读回上次的“保存时写入文字层”，改了就存；取消之后不再存', () => {
    const store = createEditorStore();
    const storage = memory({ [WRITE_ON_SAVE_KEY]: 'false' });
    const stop = persistSettings(store, storage);
    expect(store.getState().ocrWriteOnSave).toBe(false);
    store.getState().setOcrWriteOnSave(true);
    expect(storage.items.get(WRITE_ON_SAVE_KEY)).toBe('true');
    stop();
    store.getState().setOcrWriteOnSave(false);
    expect(storage.items.get(WRITE_ON_SAVE_KEY)).toBe('true');
  });

  it('没存过或者存的看不懂：用默认的（开）', () => {
    for (const initial of [{}, { [WRITE_ON_SAVE_KEY]: '是' }]) {
      const store = createEditorStore();
      persistSettings(store, memory(initial))();
      expect(store.getState().ocrWriteOnSave).toBe(true);
    }
  });
});
