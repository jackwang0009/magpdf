import { describe, expect, it } from 'vitest';
import { DEFAULT_SHAPE_SETTINGS } from '../document/shapes';
import type { ShapeSettings } from '../document/shapes';
import type { WorkspaceStorage } from '../workspace/workspaces';
import { loadShapeSettings, saveShapeSettings, SHAPE_PREFS_KEY } from './shapePrefs';

function memoryStorage(entries: Record<string, string> = {}) {
  const map = new Map(Object.entries(entries));
  const storage: WorkspaceStorage = {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => void map.set(key, value),
    removeItem: (key) => void map.delete(key),
  };
  return { map, storage };
}

const spot = {
  color: { space: 'named' as const, components: [1], id: 2 },
  named: { kind: 'separation' as const, colorants: ['Orange'] },
  documentId: 'engine-1',
};

describe('形状工具记住上次用的颜色', () => {
  it('CMYK、灰度的原色记得住', () => {
    const { storage } = memoryStorage();
    const settings: ShapeSettings = {
      ...DEFAULT_SHAPE_SETTINGS,
      fillNone: false,
      fillColor: '#00ffff',
      fillOriginal: { color: { space: 'cmyk', components: [1, 0, 0, 0] } },
      strokeColor: '#666666',
      strokeOriginal: { color: { space: 'gray', components: [0.4] } },
    };
    saveShapeSettings(storage, settings);
    expect(loadShapeSettings(storage)).toEqual(settings);
  });

  it('专色这些只在那份文档里能用：不存，存着的读出来也不认，只剩看到的颜色', () => {
    const { map, storage } = memoryStorage();
    saveShapeSettings(storage, {
      ...DEFAULT_SHAPE_SETTINGS,
      strokeColor: '#ff6600',
      strokeOriginal: spot,
    });
    expect(map.get(SHAPE_PREFS_KEY)).not.toContain('named');
    expect(loadShapeSettings(storage)).toEqual({
      ...DEFAULT_SHAPE_SETTINGS,
      strokeColor: '#ff6600',
    });
    map.set(
      SHAPE_PREFS_KEY,
      JSON.stringify({ strokeColor: '#ff6600', strokeOriginal: spot, fillOriginal: null }),
    );
    expect(loadShapeSettings(storage)).toEqual({
      ...DEFAULT_SHAPE_SETTINGS,
      strokeColor: '#ff6600',
    });
  });
});
