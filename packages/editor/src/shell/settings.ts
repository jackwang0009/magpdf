import { DEFAULT_SETTINGS, invalidSetting, invalidShortcuts, sanitizeSettings } from '../settings';
import type { AppSettings, SettingsHost } from '../settings';
import type { EditorStore } from '../store/editorStore';
import type { WorkspaceStorage } from '../workspace/workspaces';

/** 本地存储里放设置的键（没有宿主时，比如在普通浏览器里调界面）。 */
export const SETTINGS_KEY = 'magpdf.settings';
/** 偏好设置做好之前，“保存时写入文字层”单独存在本地存储里的键。读到就搬进设置，然后删掉。 */
export const LEGACY_WRITE_ON_SAVE_KEY = 'magpdf.settings.ocr.writeOnSave';

/** 设置存在本地存储里（和工作区布局一起）。 */
export function localSettingsHost(storage: WorkspaceStorage): SettingsHost {
  const read = (): AppSettings => {
    const json = storage.getItem(SETTINGS_KEY);
    if (!json) return DEFAULT_SETTINGS;
    try {
      return sanitizeSettings(JSON.parse(json));
    } catch {
      return DEFAULT_SETTINGS;
    }
  };
  return {
    get: () => Promise.resolve(read()),
    set(patch) {
      const wrong =
        invalidSetting(patch) ??
        (patch.shortcuts && invalidShortcuts(patch.shortcuts) ? 'shortcuts' : null);
      if (wrong) return Promise.reject(new Error(`${wrong} 不合法`));
      const next = { ...read(), ...patch };
      storage.setItem(SETTINGS_KEY, JSON.stringify(next));
      return Promise.resolve(next);
    },
  };
}

/**
 * 外壳启动时把设置读进 store；本地存储里有旧的“保存时写入文字层”的话搬过去再删掉。读不出来时用默认值。
 * 返回取消函数：组件卸载之后到的结果不再写进 store。
 */
export function loadSettings(
  store: EditorStore,
  host: SettingsHost,
  storage: WorkspaceStorage | null,
): () => void {
  let alive = true;
  const legacy = storage?.getItem(LEGACY_WRITE_ON_SAVE_KEY);
  const load = async () => {
    let settings = await host.get();
    if (legacy === 'true' || legacy === 'false') {
      settings = await host.set({ ocrWriteOnSave: legacy === 'true' });
    }
    if (legacy !== null && legacy !== undefined) storage?.removeItem(LEGACY_WRITE_ON_SAVE_KEY);
    return settings;
  };
  load().then(
    (settings) => {
      if (alive) store.getState().setSettings(settings);
    },
    (error: unknown) => console.warn('读偏好设置失败，用默认设置', error),
  );
  return () => {
    alive = false;
  };
}
