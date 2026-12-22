import { describe, expect, it } from 'vitest';
import type { WorkspaceStorage } from '../workspace/workspaces';
import {
  DEFAULT_EXPORT_PREFS,
  EXPORT_PREFS_KEY,
  loadExportPrefs,
  saveExportPrefs,
} from './exportPrefs';

/** 和本地存储一样用的内存实现。 */
function memoryStorage(): WorkspaceStorage {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => void map.set(key, value),
    removeItem: (key) => void map.delete(key),
  };
}

describe('导出为图片记住的设置', () => {
  it('没记过、没有地方存时用默认值：PNG、200 dpi、质量 90', () => {
    expect(DEFAULT_EXPORT_PREFS).toEqual({ format: 'png', dpi: 200, quality: 90 });
    expect(loadExportPrefs(null)).toEqual(DEFAULT_EXPORT_PREFS);
    expect(loadExportPrefs(memoryStorage())).toEqual(DEFAULT_EXPORT_PREFS);
    expect(() => saveExportPrefs(null, DEFAULT_EXPORT_PREFS)).not.toThrow();
  });

  it('记下的下次读出来', () => {
    const storage = memoryStorage();
    saveExportPrefs(storage, { format: 'jpeg', dpi: 250, quality: 60 });
    expect(loadExportPrefs(storage)).toEqual({ format: 'jpeg', dpi: 250, quality: 60 });
  });

  it('看不懂的、超出范围的那几项用默认值', () => {
    const storage = memoryStorage();
    for (const broken of ['不是 JSON', 'null', '3', '"png"']) {
      storage.setItem(EXPORT_PREFS_KEY, broken);
      expect(loadExportPrefs(storage)).toEqual(DEFAULT_EXPORT_PREFS);
    }
    storage.setItem(EXPORT_PREFS_KEY, JSON.stringify({ format: 'tiff', dpi: 5000, quality: 55.5 }));
    expect(loadExportPrefs(storage)).toEqual(DEFAULT_EXPORT_PREFS);
    storage.setItem(EXPORT_PREFS_KEY, JSON.stringify({ format: 'jpeg', dpi: 36 }));
    expect(loadExportPrefs(storage)).toEqual({ format: 'jpeg', dpi: 36, quality: 90 });
  });
});
