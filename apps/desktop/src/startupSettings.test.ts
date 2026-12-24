import { DEFAULT_SETTINGS } from '@magpdf/editor';
import type { AppSettings, SettingsHost } from '@magpdf/editor';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { preloadSettings } from './startupSettings';

const DARK: AppSettings = { ...DEFAULT_SETTINGS, theme: 'dark-4' };

function host(get: SettingsHost['get']): SettingsHost {
  return { get, set: () => Promise.reject(new Error('这个用例用不到')) };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('画第一帧之前读设置', () => {
  it('读到了先交出去，再往下画', async () => {
    const applied: AppSettings[] = [];
    await preloadSettings(
      host(() => Promise.resolve(DARK)),
      (settings) => applied.push(settings),
    );
    expect(applied).toEqual([DARK]);
    await preloadSettings(undefined, (settings) => applied.push(settings));
    expect(applied).toEqual([DARK]);
  });

  it('读不出来、读得太慢都照默认画，不卡住', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const applied: AppSettings[] = [];
    await preloadSettings(
      host(() => Promise.reject(new Error('坏了'))),
      (settings) => applied.push(settings),
    );
    expect(warn).toHaveBeenCalledOnce();
    vi.useFakeTimers();
    let late: (settings: AppSettings) => void = () => undefined;
    const done = preloadSettings(
      host(() => new Promise<AppSettings>((resolve) => (late = resolve))),
      (settings) => applied.push(settings),
      500,
    );
    await vi.advanceTimersByTimeAsync(500);
    await done;
    late(DARK);
    await vi.advanceTimersByTimeAsync(0);
    expect(applied).toEqual([]);
  });
});
