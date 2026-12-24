import { describe, expect, it } from 'vitest';
import {
  COMPONENT_GROUPS_KEY,
  loadComponentGroups,
  loadRecentComponents,
  RECENT_COMPONENTS_KEY,
  saveComponentGroups,
  saveRecentComponents,
} from './componentPrefs';

function memoryStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
}

describe('组件面板记在本机的两样', () => {
  it('“最近使用”和分类开合记下再读出来是一样的', () => {
    const storage = memoryStorage();
    saveRecentComponents(storage, ['qr', 'seal', 'line']);
    saveComponentGroups(storage, { recent: false, marks: true });
    expect(loadRecentComponents(storage)).toEqual(['qr', 'seal', 'line']);
    expect(loadComponentGroups(storage)).toEqual({ recent: false, marks: true });
  });

  it('没记过、看不懂的当没记过', () => {
    expect(loadRecentComponents(null)).toEqual([]);
    expect(loadComponentGroups(null)).toEqual({});
    for (const text of ['', '{', '"qr"', '{"qr":1}', 'null', '3']) {
      const storage = memoryStorage({ [RECENT_COMPONENTS_KEY]: text });
      expect(loadRecentComponents(storage), text).toEqual([]);
    }
    for (const text of ['{', '[true]', '"recent"', 'null']) {
      const storage = memoryStorage({ [COMPONENT_GROUPS_KEY]: text });
      expect(loadComponentGroups(storage), text).toEqual({});
    }
  });

  it('认不出的编号、认不出的分类丢掉，重复的只留前面那个，最多 6 个', () => {
    const storage = memoryStorage({
      [RECENT_COMPONENTS_KEY]: JSON.stringify([
        'qr',
        'rocket',
        7,
        null,
        'qr',
        'image',
        'seamseal',
        'rect',
        'text',
        'date',
        'awb',
      ]),
      [COMPONENT_GROUPS_KEY]: JSON.stringify({ basic: false, nothing: true, stamp: 'no' }),
    });
    expect(loadRecentComponents(storage)).toEqual([
      'qr',
      'image',
      'seamseal',
      'rect',
      'text',
      'date',
    ]);
    expect(loadComponentGroups(storage)).toEqual({ basic: false });
  });
});
