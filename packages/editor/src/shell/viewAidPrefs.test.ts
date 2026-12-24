import { describe, expect, it } from 'vitest';
import { DEFAULT_VIEW_AIDS } from '../document/viewAids';
import { VIEW_AID_PREFS_KEY, checkGrid, loadViewAidPrefs, saveViewAidPrefs } from './viewAidPrefs';

function storageWith(value: string | null) {
  let saved = value;
  return {
    getItem: (key: string) => (key === VIEW_AID_PREFS_KEY ? saved : null),
    setItem: (_key: string, next: string) => {
      saved = next;
    },
    removeItem: () => {
      saved = null;
    },
  };
}

describe('记住的视图开关', () => {
  it('没记过、看不懂、写错的那几项用默认值；存了读得回来', () => {
    expect(loadViewAidPrefs(null)).toEqual(DEFAULT_VIEW_AIDS);
    expect(loadViewAidPrefs(storageWith('{'))).toEqual(DEFAULT_VIEW_AIDS);
    expect(loadViewAidPrefs(storageWith('"开"'))).toEqual(DEFAULT_VIEW_AIDS);
    const broken = '{"snap":"no","snapTo":{"page":0},"grid":{"spacing":500,"subdivisions":2.5}}';
    expect(loadViewAidPrefs(storageWith(broken))).toEqual(DEFAULT_VIEW_AIDS);
    const storage = storageWith(null);
    const aids = {
      showGuides: false,
      showGrid: true,
      snap: false,
      snapTo: { page: false, objects: true, guides: false, grid: true },
      grid: { spacing: 2.5, subdivisions: 1 },
      markNumbers: false,
    };
    saveViewAidPrefs(storage, aids);
    expect(loadViewAidPrefs(storage)).toEqual(aids);
  });

  it('偏好设置里填的间距和细分：不在范围里、细分不是整数时说是哪一项', () => {
    expect(checkGrid('10', '4')).toEqual({ spacing: 10, subdivisions: 4 });
    expect(checkGrid('2.5', '10')).toEqual({ spacing: 2.5, subdivisions: 10 });
    expect(checkGrid('', '4')).toBe('spacing');
    expect(checkGrid('0.5', '4')).toBe('spacing');
    expect(checkGrid('101', '4')).toBe('spacing');
    expect(checkGrid('5', '0')).toBe('subdivisions');
    expect(checkGrid('5', '2.5')).toBe('subdivisions');
    expect(checkGrid('5', '')).toBe('subdivisions');
  });
});
