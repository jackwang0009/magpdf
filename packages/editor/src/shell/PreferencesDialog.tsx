import { useEffect, useRef, useState } from 'react';
import type { FontSizeName, ThemeName } from '@magpdf/ui';
import { GRID_RANGES } from '../document/grid';
import type { GridSettings } from '../document/grid';
import { describeError } from '../engine/transport';
import { format, t } from '../i18n';
import { SETTING_RANGES, invalidSetting, invalidShortcuts } from '../settings';
import type { AppSettings, SettingsHost, ShortcutSettings } from '../settings';
import { holdsBrowserShortcut } from './browserShortcuts';
import type { PrinterMemoryHost, TemplateLibraryHost } from './editorHost';
import { GeneralSettings } from './GeneralSettings';
import { PrinterSettings } from './PrinterSettings';
import { ShortcutEditor } from './ShortcutEditor';
import { TemplateFolderSettings } from './TemplateFolderSettings';
import { checkGrid } from './viewAidPrefs';

type Tab = 'general' | 'edit' | 'ocr' | 'templates' | 'print' | 'shortcuts';
/** 恢复文件间隔的几个选项（秒）。文件里是别的值时把它也列上。 */
const INTERVALS = [30, 60, 120, 300, 600, 1800, 3600];

/**
 * 偏好设置（《交互设计》6.8，Ctrl+K）。做有功能撑着的几页：「常规」（单位、启动页开关、界面颜色，打开时在这页）、「编辑」（历史记录
 * 步数、恢复文件间隔、微移步长、网格间距和细分）、「识别」（打开扫描件时自动识别、保存时写入文字层、清空识别缓存）、
 * 「模板」（共享模板文件夹，宿主能管理模板时才有）、「打印」（各台打印机的偏移，宿主给得出记录时才有）和「快捷键」。
 * 改完点「确定」一起存，「取消」或 Esc 什么也不改（试看的灰度换回去；快捷键页正在等按键时 Esc 只取消那一下）；
 * 「清空识别缓存」、添加和移除共享文件夹、打印页的改动是马上做的动作。网格的两项和「视图」里的开关一样记在本机
 * （`shell/viewAidPrefs`），不在 `AppSettings` 里。
 */
export function PreferencesDialog({
  settings,
  host,
  onSaved,
  onClose,
  clearOcrCache,
  grid,
  onGridSaved,
  templateLibrary,
  printerMemory,
  onPreviewTheme,
  onPreviewFontSize,
}: {
  readonly settings: AppSettings;
  readonly host: SettingsHost;
  readonly onSaved: (settings: AppSettings) => void;
  readonly onClose: () => void;
  readonly clearOcrCache?: () => Promise<void>;
  readonly grid: GridSettings;
  readonly onGridSaved: (grid: GridSettings) => void;
  readonly templateLibrary?: TemplateLibraryHost;
  readonly printerMemory?: PrinterMemoryHost;
  /** 整个界面换成这一档试看；null 是换回存着的那一档 */
  readonly onPreviewTheme?: (theme: ThemeName | null) => void;
  /** 整个界面换成这一档字号试看；null 是换回存着的那一档 */
  readonly onPreviewFontSize?: (size: FontSizeName | null) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [tab, setTab] = useState<Tab>('general');
  const [theme, setTheme] = useState(settings.theme);
  const [fontSize, setFontSize] = useState(settings.fontSize);
  const [unit, setUnit] = useState(settings.unit);
  const [startPage, setStartPage] = useState(settings.startPage);
  const [shortcuts, setShortcuts] = useState<ShortcutSettings>(settings.shortcuts);
  // 快捷键页正在等按键时放着“取消它”的函数
  const cancelCapture = useRef<(() => void) | null>(null);
  const [historyLimit, setHistoryLimit] = useState(String(settings.historyLimit));
  const [intervalSec, setIntervalSec] = useState(settings.recoveryIntervalSec);
  const [nudgeMm, setNudgeMm] = useState(String(settings.nudgeMm));
  const [autoStart, setAutoStart] = useState(settings.ocrAutoStart);
  const [writeOnSave, setWriteOnSave] = useState(settings.ocrWriteOnSave);
  const [spacing, setSpacing] = useState(String(grid.spacing));
  const [subdivisions, setSubdivisions] = useState(String(grid.subdivisions));
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const tabs: readonly Tab[] = [
    'general',
    'edit',
    'ocr',
    ...(templateLibrary ? (['templates'] as const) : []),
    ...(printerMemory ? (['print'] as const) : []),
    'shortcuts',
  ];

  useEffect(() => {
    const node = dialog.current;
    node?.showModal();
    return () => node?.close();
  }, []);

  /** 关掉对话框：试看的颜色、字号结束（点了“确定”的话，这时显示的就是刚存的那一档） */
  function close() {
    onPreviewTheme?.(null);
    onPreviewFontSize?.(null);
    onClose();
  }

  async function save() {
    if (busy) return;
    const next: AppSettings = {
      historyLimit: Number(historyLimit),
      recoveryIntervalSec: intervalSec,
      nudgeMm: Number(nudgeMm),
      ocrAutoStart: autoStart,
      ocrWriteOnSave: writeOnSave,
      theme,
      fontSize,
      unit,
      startPage,
      // 没改过的用原来那一份（下面按是不是同一个值挑出改过的）
      shortcuts: sameShortcuts(shortcuts, settings.shortcuts) ? settings.shortcuts : shortcuts,
    };
    const patch = Object.fromEntries(
      (Object.keys(next) as (keyof AppSettings)[])
        .filter((key) => next[key] !== settings[key])
        .map((key) => [key, next[key]]),
    ) as Partial<AppSettings>;
    const wrong = invalidSetting(patch);
    if (wrong) {
      setTab('edit');
      setProblem(format(t.preferences.invalid[wrong], SETTING_RANGES[wrong]));
      return;
    }
    // 主进程不认的样子会让整个 patch 都存不进去，先在这儿查
    if (patch.shortcuts && invalidShortcuts(patch.shortcuts)) {
      setTab('shortcuts');
      setProblem(format(t.preferences.saveFailed, { reason: t.preferences.shortcutsTooMany }));
      return;
    }
    const nextGrid = checkGrid(spacing, subdivisions);
    if (typeof nextGrid === 'string') {
      setTab('edit');
      const key = nextGrid === 'spacing' ? 'gridSpacing' : 'gridSubdivisions';
      setProblem(format(t.preferences.invalid[key], GRID_RANGES[nextGrid]));
      return;
    }
    const gridChanged =
      nextGrid.spacing !== grid.spacing || nextGrid.subdivisions !== grid.subdivisions;
    if (Object.keys(patch).length === 0) {
      if (gridChanged) onGridSaved(nextGrid);
      close();
      return;
    }
    setBusy(true);
    setProblem(null);
    try {
      onSaved(await host.set(patch));
      if (gridChanged) onGridSaved(nextGrid);
      close();
    } catch (error) {
      setProblem(format(t.preferences.saveFailed, { reason: describeError(error) }));
    } finally {
      setBusy(false);
    }
  }

  const intervals = INTERVALS.includes(intervalSec)
    ? INTERVALS
    : [...INTERVALS, intervalSec].sort((a, b) => a - b);

  return (
    <dialog
      ref={dialog}
      className="mg-dialog mg-template-dialog mg-preferences-dialog"
      aria-label={t.preferences.title}
      onKeyDown={(event) => {
        if (holdsBrowserShortcut(event)) event.preventDefault();
        event.stopPropagation();
      }}
      onCancel={(event) => {
        event.preventDefault();
        if (cancelCapture.current) cancelCapture.current();
        else if (!busy) close();
      }}
    >
      <header className="mg-dialog-title">{t.preferences.title}</header>
      {/* 不用浏览器自带的校验气泡：范围不对时用下面的中文提示 */}
      <form
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <div className="mg-preferences-body">
          <div className="mg-preferences-tabs" role="tablist">
            {tabs.map((id) => (
              <button
                key={id}
                type="button"
                className="mg-preferences-tab"
                role="tab"
                aria-selected={tab === id}
                onClick={() => setTab(id)}
              >
                {t.preferences.tabs[id]}
              </button>
            ))}
          </div>
          <div className="mg-preferences-page" role="tabpanel">
            {tab === 'general' ? (
              <GeneralSettings
                theme={theme}
                fontSize={fontSize}
                unit={unit}
                startPage={startPage}
                disabled={busy}
                onChange={(next) => {
                  setTheme(next);
                  onPreviewTheme?.(next);
                }}
                onFontSizeChange={(next) => {
                  setFontSize(next);
                  onPreviewFontSize?.(next);
                }}
                onUnitChange={setUnit}
                onStartPageChange={setStartPage}
              />
            ) : tab === 'print' && printerMemory ? (
              <PrinterSettings host={printerMemory} />
            ) : tab === 'edit' ? (
              <>
                <label className="mg-preferences-row">
                  <span>{t.preferences.historyLimit}</span>
                  <input
                    type="number"
                    min={SETTING_RANGES.historyLimit.min}
                    max={SETTING_RANGES.historyLimit.max}
                    step={1}
                    value={historyLimit}
                    disabled={busy}
                    onChange={(event) => setHistoryLimit(event.currentTarget.value)}
                  />
                  <span className="mg-preferences-unit">{t.preferences.steps}</span>
                </label>
                <label className="mg-preferences-row">
                  <span>{t.preferences.recoveryInterval}</span>
                  <select
                    value={intervalSec}
                    disabled={busy}
                    onChange={(event) => setIntervalSec(Number(event.currentTarget.value))}
                  >
                    {intervals.map((seconds) => (
                      <option key={seconds} value={seconds}>
                        {intervalLabel(seconds)}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="mg-preferences-row">
                  <span>{t.preferences.nudge}</span>
                  <input
                    type="number"
                    min={SETTING_RANGES.nudgeMm.min}
                    max={SETTING_RANGES.nudgeMm.max}
                    step={0.01}
                    value={nudgeMm}
                    disabled={busy}
                    onChange={(event) => setNudgeMm(event.currentTarget.value)}
                  />
                  <span className="mg-preferences-unit">mm</span>
                </label>
                <label className="mg-preferences-row">
                  <span>{t.preferences.gridSpacing}</span>
                  <input
                    type="number"
                    min={GRID_RANGES.spacing.min}
                    max={GRID_RANGES.spacing.max}
                    step={0.5}
                    value={spacing}
                    disabled={busy}
                    onChange={(event) => setSpacing(event.currentTarget.value)}
                  />
                  <span className="mg-preferences-unit">mm</span>
                </label>
                <label className="mg-preferences-row">
                  <span>{t.preferences.gridSubdivisions}</span>
                  <input
                    type="number"
                    min={GRID_RANGES.subdivisions.min}
                    max={GRID_RANGES.subdivisions.max}
                    step={1}
                    value={subdivisions}
                    disabled={busy}
                    onChange={(event) => setSubdivisions(event.currentTarget.value)}
                  />
                  <span className="mg-preferences-unit">{t.preferences.gridParts}</span>
                </label>
                <p className="mg-preferences-hint">{t.preferences.editHint}</p>
              </>
            ) : tab === 'templates' && templateLibrary ? (
              <TemplateFolderSettings library={templateLibrary} />
            ) : tab === 'shortcuts' ? (
              <ShortcutEditor
                value={shortcuts}
                onChange={setShortcuts}
                disabled={busy}
                cancelRef={cancelCapture}
                files={shortcutFiles(host)}
              />
            ) : (
              <>
                <label className="mg-preferences-check">
                  <input
                    type="checkbox"
                    checked={autoStart}
                    disabled={busy}
                    onChange={(event) => setAutoStart(event.currentTarget.checked)}
                  />
                  <span>{t.preferences.autoStart}</span>
                </label>
                <label className="mg-preferences-check">
                  <input
                    type="checkbox"
                    checked={writeOnSave}
                    disabled={busy}
                    onChange={(event) => setWriteOnSave(event.currentTarget.checked)}
                  />
                  <span>{t.preferences.writeOnSave}</span>
                </label>
                <p className="mg-preferences-hint">{t.preferences.writeOnSaveHint}</p>
                {clearOcrCache ? (
                  <div className="mg-preferences-row">
                    <button type="button" disabled={busy} onClick={() => void clearOcrCache()}>
                      {t.ocr.clearCache}
                    </button>
                    <span className="mg-preferences-hint">{t.preferences.cacheHint}</span>
                  </div>
                ) : null}
              </>
            )}
          </div>
        </div>
        {problem ? (
          <p className="mg-dialog-meta mg-preferences-problem" role="alert">
            {problem}
          </p>
        ) : null}
        <footer className="mg-dialog-actions">
          <button type="button" disabled={busy} onClick={close}>
            {t.preferences.cancel}
          </button>
          <button type="submit" className="mg-primary" disabled={busy}>
            {t.preferences.ok}
          </button>
        </footer>
      </form>
    </dialog>
  );
}

/** 宿主能导入、导出快捷键时（桌面应用）给“快捷键”页。 */
function shortcutFiles(host: SettingsHost) {
  const { exportShortcuts, importShortcuts } = host;
  return exportShortcuts && importShortcuts ? { exportShortcuts, importShortcuts } : undefined;
}

/** 两份快捷键记录一样不一样（键的先后不算）。 */
function sameShortcuts(a: ShortcutSettings, b: ShortcutSettings): boolean {
  const commands = Object.keys(a);
  return (
    commands.length === Object.keys(b).length &&
    commands.every((command) => {
      const combos = b[command];
      return (
        combos !== undefined &&
        combos.length === a[command]!.length &&
        combos.every((combo, index) => combo === a[command]![index])
      );
    })
  );
}

function intervalLabel(seconds: number): string {
  return seconds < 60
    ? format(t.preferences.seconds, { n: seconds })
    : format(t.preferences.minutes, { n: Math.round((seconds / 60) * 10) / 10 });
}
