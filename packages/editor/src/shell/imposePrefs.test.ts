import { describe, expect, it } from 'vitest';
import type { WorkspaceStorage } from '../workspace/workspaces';
import {
  IMPOSE_PREFS_KEY,
  MAX_IMPOSE_PRESETS,
  loadImposePrefs,
  saveImposePrefs,
  validPresetName,
} from './imposePrefs';
import { BUILTIN_PRESETS, DEFAULT_IMPOSE_FIELDS } from './imposeSettings';

function storageWith(value: string | null): WorkspaceStorage {
  const map = new Map<string, string>();
  if (value !== null) map.set(IMPOSE_PREFS_KEY, value);
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, text) => void map.set(key, text),
    removeItem: (key) => void map.delete(key),
  };
}

const defaults = { last: DEFAULT_IMPOSE_FIELDS, presets: [] };

describe('拼版记在本机的设置和预设', () => {
  it('没记过、读不出来、没有存储时都是默认', () => {
    expect(loadImposePrefs(null)).toEqual(defaults);
    expect(loadImposePrefs(storageWith(null))).toEqual(defaults);
    expect(loadImposePrefs(storageWith('{'))).toEqual(defaults);
    expect(loadImposePrefs(storageWith('[1, 2]'))).toEqual(defaults);
  });

  it('存进去读回来一样', () => {
    const storage = storageWith(null);
    const prefs = {
      last: { ...DEFAULT_IMPOSE_FIELDS, paper: 'custom' as const, width: '100', gapX: '2.5' },
      presets: [{ name: '三联', geometry: BUILTIN_PRESETS[2]!.geometry }],
    };
    saveImposePrefs(storage, prefs);
    expect(loadImposePrefs(storage)).toEqual(prefs);
  });

  it('不在范围里的那一项用默认值，别的照记的', () => {
    const { last } = loadImposePrefs(
      storageWith(
        JSON.stringify({
          last: {
            paper: 'a5',
            width: '19',
            cols: '21',
            rows: '7',
            top: '-1',
            gapY: '101',
            scale: 'stretch',
            copies: '1001',
            start: '401',
            borders: 'yes',
            annotations: false,
          },
        }),
      ),
    );
    expect(last).toEqual({
      ...DEFAULT_IMPOSE_FIELDS,
      paper: 'a5',
      rows: '7',
      annotations: false,
    });
  });

  it('预设名字要 1–30 个字、不重名、最多 50 个；尺寸里不对的那一项用默认值', () => {
    expect(validPresetName('  ')).toBe(false);
    expect(validPresetName('标'.repeat(30))).toBe(true);
    expect(validPresetName('标'.repeat(31))).toBe(false);
    const many = Array.from({ length: MAX_IMPOSE_PRESETS + 5 }, (_, index) => ({
      name: `预设${index}`,
      geometry: { cols: 3, rows: 99, left: 4 },
    }));
    const { presets } = loadImposePrefs(
      storageWith(
        JSON.stringify({
          presets: [
            { name: '', geometry: {} },
            { name: 7, geometry: {} },
            { name: ' 重名 ', geometry: {} },
            { name: '重名', geometry: {} },
            ...many,
          ],
        }),
      ),
    );
    expect(presets).toHaveLength(MAX_IMPOSE_PRESETS);
    expect(presets[0]!.name).toBe('重名');
    expect(presets[1]).toEqual({
      name: '预设0',
      geometry: {
        paper: 'a4',
        width: 210,
        height: 297,
        landscape: false,
        cols: 3,
        rows: 2,
        top: 0,
        right: 0,
        bottom: 0,
        left: 4,
        gapX: 0,
        gapY: 0,
      },
    });
  });

  it('自带的预设按 A4 等分，名字写出每格多大', () => {
    expect(BUILTIN_PRESETS.map((preset) => preset.name)).toContain(
      'A4 等分 3×8（每格 70 × 37.1 mm）',
    );
    expect(BUILTIN_PRESETS.map((preset) => preset.name)).toContain(
      'A4 等分 2×4（每格 105 × 74.3 mm）',
    );
  });
});
