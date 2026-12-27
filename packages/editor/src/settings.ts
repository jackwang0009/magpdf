/**
 * 偏好设置（《交互设计》6.8）。桌面应用里存在 `%APPDATA%\MagPDF\settings.json`（《文件私有数据格式规范》9.6），
 * 由主进程读写；在普通浏览器里调界面时存在本地存储（`shell/settings.ts`）。
 */
import { DEFAULT_FONT_SIZE, DEFAULT_THEME, fontSizeNames, themeNames } from '@magpdf/ui';
import type { FontSizeName, ThemeName } from '@magpdf/ui';
import { LENGTH_UNITS } from './units';
import type { LengthUnit } from './units';

/**
 * 用户改过的快捷键：命令编号 → 组合键（写法同 `comboFromEvent`），空数组是去掉了全部。没记的命令用默认的；界面不
 * 认识的命令、写错的组合键原样带着、原样存回去（怎么算见 `tools/userShortcuts`）。
 */
export type ShortcutSettings = Readonly<Record<string, readonly string[]>>;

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
  /** 界面颜色（`ui.theme`，偏好设置「常规」页） */
  readonly theme: ThemeName;
  /** 界面字号（`ui.fontSize`，「常规」页） */
  readonly fontSize: FontSizeName;
  /** 界面上长度按什么单位显示和输入（`ui.unit`，「常规」页）；存进文件的一律还是 pt */
  readonly unit: LengthUnit;
  /** 没有打开文档时显示启动页（`ui.startPage`，「常规」页） */
  readonly startPage: boolean;
  /** 改过的快捷键（`shortcuts`，偏好设置「快捷键」页） */
  readonly shortcuts: ShortcutSettings;
}

export const DEFAULT_SETTINGS: AppSettings = {
  historyLimit: 50,
  recoveryIntervalSec: 120,
  nudgeMm: 0.1,
  ocrAutoStart: true,
  ocrWriteOnSave: true,
  theme: DEFAULT_THEME,
  fontSize: DEFAULT_FONT_SIZE,
  unit: 'mm',
  startPage: true,
  shortcuts: {},
};

/** 快捷键表的样子（和主进程查的一样）：最多记 200 条命令，每条最多 4 个组合键。 */
export const SHORTCUT_LIMITS = { entries: 200, combos: 4 } as const;

/** 一条记录的样子对不对：命令编号 1–64 个字母、数字、点、减号；最多 4 个 1–32 个字符、没有控制字符的组合键。 */
function isShortcutEntry(command: string, combos: unknown): combos is string[] {
  return (
    /^[A-Za-z0-9.-]{1,64}$/.test(command) &&
    Array.isArray(combos) &&
    combos.length <= SHORTCUT_LIMITS.combos &&
    combos.every(
      (combo) =>
        typeof combo === 'string' &&
        combo.length > 0 &&
        [...combo].length <= 32 &&
        !/\p{Cc}/u.test(combo),
    )
  );
}

/** 整份快捷键表能不能交给主进程存：每条样子都对、条数不超。 */
export function invalidShortcuts(shortcuts: ShortcutSettings): boolean {
  const entries = Object.entries(shortcuts);
  return (
    entries.length > SHORTCUT_LIMITS.entries ||
    !entries.every(([command, combos]) => isShortcutEntry(command, combos))
  );
}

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
  /**
   * 快捷键导出成文件（`shortcuts_export`）：存到哪里主进程问，返回完整路径，用户取消是 null。没有主进程时没有
   * 导入、导出。
   */
  exportShortcuts?(shortcuts: ShortcutSettings): Promise<string | null>;
  /** 从文件读快捷键（`shortcuts_import`）：只读出来交给界面，不存；用户取消是 null */
  importShortcuts?(): Promise<{ readonly shortcuts: ShortcutSettings } | null>;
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
  const flag = (key: 'ocrAutoStart' | 'ocrWriteOnSave' | 'startPage') =>
    typeof record[key] === 'boolean' ? (record[key] as boolean) : DEFAULT_SETTINGS[key];
  const theme = themeNames.find((name) => name === record['theme']) ?? DEFAULT_SETTINGS.theme;
  const fontSize =
    fontSizeNames.find((name) => name === record['fontSize']) ?? DEFAULT_SETTINGS.fontSize;
  const unit = LENGTH_UNITS.find((name) => name === record['unit']) ?? DEFAULT_SETTINGS.unit;
  const shortcuts =
    typeof record['shortcuts'] === 'object' && record['shortcuts'] !== null
      ? Object.entries(record['shortcuts'])
          .filter(([command, combos]) => isShortcutEntry(command, combos))
          .slice(0, SHORTCUT_LIMITS.entries)
      : [];
  return {
    historyLimit: Math.round(number('historyLimit')),
    recoveryIntervalSec: Math.round(number('recoveryIntervalSec')),
    nudgeMm: number('nudgeMm'),
    ocrAutoStart: flag('ocrAutoStart'),
    ocrWriteOnSave: flag('ocrWriteOnSave'),
    theme,
    fontSize,
    unit,
    startPage: flag('startPage'),
    shortcuts: Object.fromEntries(shortcuts) as ShortcutSettings,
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
