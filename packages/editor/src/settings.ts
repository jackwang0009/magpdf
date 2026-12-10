/**
 * 偏好设置（《交互设计》6.8）。桌面应用里存在 `%APPDATA%\MagPDF\settings.json`（《文件私有数据格式规范》9.6），
 * 由主进程读写；在普通浏览器里调界面时存在本地存储（`shell/settings.ts`）。
 */
export interface AppSettings {
  /** 每份文档最多记几步撤销（`editor.historyLimit`），1–500 */
  readonly historyLimit: number;
  /** 自动备份的间隔，秒（`editor.recoveryIntervalSec`），30–3600 */
  readonly recoveryIntervalSec: number;
  /** 方向键微移一下的距离，mm（`editor.nudgeMm`），0.01–10 */
  readonly nudgeMm: number;
  /** 打开扫描件时自动识别（`ocr.autoStart`）；关掉时后台识别一开始就是暂停的 */
  readonly ocrAutoStart: boolean;
  /** 保存时写入文字层（`ocr.writeOnSave`，方案 6.2 第 5 步） */
  readonly ocrWriteOnSave: boolean;
}

export const DEFAULT_SETTINGS: AppSettings = {
  historyLimit: 50,
  recoveryIntervalSec: 120,
  nudgeMm: 0.1,
  ocrAutoStart: true,
  ocrWriteOnSave: true,
};

/** 各项的取值范围（和主进程查的一样）。 */
export const SETTING_RANGES = {
  historyLimit: { min: 1, max: 500 },
  recoveryIntervalSec: { min: 30, max: 3600 },
  nudgeMm: { min: 0.01, max: 10 },
} as const;

/** 读写设置的地方。`set` 只改给了的几项，返回改完的全部设置；值不合法时拒绝。 */
export interface SettingsHost {
  get(): Promise<AppSettings>;
  set(patch: Partial<AppSettings>): Promise<AppSettings>;
}

/** 不合法的值换成默认值（读本地存储、看不懂的旧数据时用）。 */
export function sanitizeSettings(value: unknown): AppSettings {
  const record =
    typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
  const number = (key: keyof typeof SETTING_RANGES) => {
    const v = record[key];
    const { min, max } = SETTING_RANGES[key];
    return typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max
      ? v
      : DEFAULT_SETTINGS[key];
  };
  const flag = (key: 'ocrAutoStart' | 'ocrWriteOnSave') =>
    typeof record[key] === 'boolean' ? (record[key] as boolean) : DEFAULT_SETTINGS[key];
  return {
    historyLimit: Math.round(number('historyLimit')),
    recoveryIntervalSec: Math.round(number('recoveryIntervalSec')),
    nudgeMm: number('nudgeMm'),
    ocrAutoStart: flag('ocrAutoStart'),
    ocrWriteOnSave: flag('ocrWriteOnSave'),
  };
}

/** 一个值不合法时说哪里不对；合法时返回 null。 */
export function invalidSetting(patch: Partial<AppSettings>): keyof typeof SETTING_RANGES | null {
  for (const key of Object.keys(SETTING_RANGES) as (keyof typeof SETTING_RANGES)[]) {
    const v = patch[key];
    if (v === undefined) continue;
    const { min, max } = SETTING_RANGES[key];
    const whole = key === 'nudgeMm' || Number.isInteger(v);
    if (!Number.isFinite(v) || v < min || v > max || !whole) return key;
  }
  return null;
}
