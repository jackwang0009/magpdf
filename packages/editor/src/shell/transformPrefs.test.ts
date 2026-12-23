import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TRANSFORM_PREFS,
  TRANSFORM_PREFS_KEY,
  loadTransformPrefs,
  saveTransformPrefs,
} from './transformPrefs';

function storageWith(value: string | null) {
  let saved = value;
  return {
    getItem: (key: string) => (key === TRANSFORM_PREFS_KEY ? saved : null),
    setItem: (_key: string, next: string) => {
      saved = next;
    },
    removeItem: () => {
      saved = null;
    },
  };
}

describe('记住的变换开关', () => {
  it('没记过、看不懂、写错的那几项用默认值；存了读得回来', () => {
    expect(loadTransformPrefs(null)).toEqual(DEFAULT_TRANSFORM_PREFS);
    expect(loadTransformPrefs(storageWith('{'))).toEqual(DEFAULT_TRANSFORM_PREFS);
    expect(loadTransformPrefs(storageWith('{"alignTo":"页面","lockRatio":"yes"}'))).toEqual(
      DEFAULT_TRANSFORM_PREFS,
    );
    const storage = storageWith(null);
    saveTransformPrefs(storage, { marqueeMode: 'contain', alignTo: 'page', lockRatio: true });
    expect(loadTransformPrefs(storage)).toEqual({
      marqueeMode: 'contain',
      alignTo: 'page',
      lockRatio: true,
    });
  });
});
