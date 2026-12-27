import { useId, useRef, useState } from 'react';
import { EXPORT_MAX_PIXELS, RENDER_REGION_DPI_MAX, RENDER_REGION_DPI_MIN } from '@magpdf/protocol';
import type { ExportFormat, ExportImagesStarted } from '@magpdf/protocol';
import { hasBackdrop } from '../document/fieldOrder';
import { describeError } from '../engine/transport';
import { inflateRect, unionRects } from '../geometry';
import type { Size } from '../geometry';
import type { PageObject } from '../document/types';
import { format, t } from '../i18n';
import type { DocumentState, ExportScope } from '../store/editorStore';
import { hiddenPerPage } from '../store/hiddenObjects';
import { holdsBrowserShortcut } from './browserShortcuts';
import type { ExportImagesRequest } from './editorHost';
import type { ExportPrefs } from './exportPrefs';
import { JPEG_MAX_SIDE, areaPixels, fitsLimits, maxDpi, pagePixels } from './exportSize';
import { parsePageList, resolveRange } from './printRange';
import type { RangeChoice, RangeResult } from './printRange';
import { useModalDialog } from './useModalDialog';

export interface ExportImagesDialogProps {
  /** 文档现在的样子：页面尺寸、对象、隐藏的、套打底图都从这里取 */
  readonly doc: DocumentState;
  readonly scope: ExportScope;
  /** 上次用的格式、分辨率、质量 */
  readonly initial: ExportPrefs;
  /** 问存到哪里、开始导出（{@link EditorHost.exportImages}）；用户取消了选位置时得到 null */
  readonly exportImages: (request: ExportImagesRequest) => Promise<ExportImagesStarted | null>;
  /** 开始导出了：用的是什么格式、分辨率、质量 */
  readonly onExported: (prefs: ExportPrefs) => void;
  readonly onClose: () => void;
}

const RANGE_CHOICES: readonly RangeChoice[] = ['all', 'current', 'selected', 'custom'];
const FORMATS: readonly ExportFormat[] = ['png', 'jpeg'];
const DPI_PRESETS: readonly number[] = [72, 96, 150, 200, 300, 600];
const CUSTOM = 'custom';

/** 输入框里的整数；不是整数、不在范围里时是 null。 */
function wholeIn(text: string, min: number, max: number): number | null {
  const value = /^\s*\d+\s*$/.test(text) ? Number(text) : Number.NaN;
  return value >= min && value <= max ? value : null;
}

/** “第 3 页导出来是 9921×14031 像素，超过上限 7000 万像素，分辨率最多填 180”。 */
function tooBigMessage(
  what: string,
  { width, height }: Size,
  imageFormat: ExportFormat,
  best: number | null,
): string {
  const tooMany = width * height > EXPORT_MAX_PIXELS;
  const size = tooMany
    ? format(t.exportImages.tooManyPixels, {
        w: width,
        h: height,
        max: EXPORT_MAX_PIXELS / 10_000,
      })
    : format(width > height ? t.exportImages.tooWide : t.exportImages.tooTall, {
        n: Math.max(width, height),
        max: JPEG_MAX_SIDE,
      });
  const advice =
    best === null ? t.exportImages.noDpi : format(t.exportImages.maxDpi, { dpi: best });
  const message = format(t.exportImages.tooBig, { what, size, advice });
  return !tooMany && imageFormat === 'jpeg' ? message + t.exportImages.orPng : message;
}

/**
 * 导出为图片（《交互设计》6.12、方案 9.1）：整页的选范围（和打印一样的写法，同一页写两次只导一张，按文档先后），
 * 或者导出选中的几个对象。格式 PNG、JPEG（JPEG 有质量），分辨率选预设的或自己填。下面写要导出几张、每张多少像素，
 * 超过上限当场说、“导出”点不了。文档有套打底图时可以勾“包括底图”。点“导出”后主进程问存到哪里，取消了回到
 * 对话框，开始了对话框关掉，进度在状态栏。
 */
export function ExportImagesDialog({
  doc,
  scope,
  initial,
  exportImages,
  onExported,
  onClose,
}: ExportImagesDialogProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const rangeInput = useRef<HTMLInputElement>(null);
  const ids = useId();
  const [range, setRange] = useState<RangeChoice>(() =>
    scope.kind === 'pages' && scope.selected.length > 1 ? 'selected' : 'all',
  );
  const [rangeText, setRangeText] = useState('');
  const [imageFormat, setImageFormat] = useState<ExportFormat>(initial.format);
  const [qualityText, setQualityText] = useState(String(initial.quality));
  const [preset, setPreset] = useState(() =>
    DPI_PRESETS.includes(initial.dpi) ? String(initial.dpi) : CUSTOM,
  );
  const [dpiText, setDpiText] = useState(String(initial.dpi));
  const [backdrop, setBackdrop] = useState(false);
  const [busy, setBusy] = useState(false);
  /** 上一次点“导出”没成的原因；改了任何一项就收起来 */
  const [problem, setProblem] = useState<string | null>(null);
  useModalDialog(dialog, busy);

  const pageCount = doc.snapshot.pages.length;
  const resolved: RangeResult =
    scope.kind === 'objects'
      ? { ok: true, pages: [scope.page] }
      : range === 'custom'
        ? parsePageList(rangeText, pageCount, t.exportImages.rangeEmpty)
        : resolveRange(range, rangeText, {
            pageCount,
            currentPage: scope.currentPage,
            selected: scope.selected,
          });
  // 一页一张图：同一页写了两次只导一张，按文档先后排（主进程不收重复的页）
  const pages = resolved.ok
    ? [...new Set(resolved.pages)].filter((page) => page < pageCount).sort((a, b) => a - b)
    : [];

  const dpi =
    preset === CUSTOM
      ? wholeIn(dpiText, RENDER_REGION_DPI_MIN, RENDER_REGION_DPI_MAX)
      : Number(preset);
  const quality = wholeIn(qualityText, 1, 100);
  const qualityWrong = imageFormat === 'jpeg' && quality === null;

  // 只导出对象时：那几个对象，图的范围是它们外框的并集
  const selecting = scope.kind === 'objects';
  let objects: readonly PageObject[] = [];
  if (scope.kind === 'objects') {
    const chosen = new Set(scope.ids);
    const page = doc.snapshot.pages[scope.page];
    objects = page?.objects.filter((object) => chosen.has(object.id)) ?? [];
  }
  const area = unionRects(objects.map((object) => inflateRect(object.bbox, object.outset ?? 0)));
  const sizeAt = (page: number, at: number): Size => {
    const shown = doc.snapshot.pages[page]!;
    return area ? areaPixels(shown, area, at) : pagePixels(shown, at);
  };
  const sizes =
    dpi === null || (selecting && !area)
      ? []
      : pages.map((page) => ({ page, ...sizeAt(page, dpi) }));
  const oversized = sizes.find((size) => !fitsLimits(size, imageFormat));
  // 第一张超了的说是第几页；分辨率最多填多少按要导出的每一张都放得下算
  const tooBig = oversized
    ? tooBigMessage(
        selecting
          ? t.exportImages.tooBigSelection
          : format(t.exportImages.tooBigPage, { n: oversized.page + 1 }),
        oversized,
        imageFormat,
        maxDpi((at) => pages.every((page) => fitsLimits(sizeAt(page, at), imageFormat))),
      )
    : null;

  let sizeLine: string | null = null;
  if (sizes.length > 0) {
    const largest = sizes.reduce((a, b) => (b.width * b.height > a.width * a.height ? b : a));
    const same = sizes.every((s) => s.width === largest.width && s.height === largest.height);
    sizeLine = format(
      selecting
        ? t.exportImages.sizeSelection
        : same
          ? t.exportImages.size
          : t.exportImages.sizeLargest,
      { n: sizes.length, w: largest.width, h: largest.height },
    );
  }

  const hiddenCounts = selecting ? [] : hiddenPerPage(doc);
  const hiddenCount = pages.reduce((total, page) => total + (hiddenCounts[page] ?? 0), 0);
  const overlay = !selecting && doc.snapshot.pages.some(hasBackdrop);
  // 选中的里面有套打底图时一定要画它，不然导出来是空的
  const drawBackdrop = selecting
    ? objects.some((object) => object.backdrop === true)
    : overlay && backdrop;

  const shownProblem =
    problem ??
    (!resolved.ok
      ? resolved.problem
      : dpi === null
        ? t.exportImages.dpiInvalid
        : qualityWrong
          ? t.exportImages.qualityInvalid
          : tooBig);
  const canExport = !busy && sizes.length > 0 && !oversized && !qualityWrong;

  /** 改了一项设置：上一次没成的原因不再适用。 */
  const change = (apply: () => void) => {
    setProblem(null);
    apply();
  };

  async function start() {
    // canExport 成立时一定有分辨率
    if (!canExport || dpi === null) return;
    setBusy(true);
    setProblem(null);
    const used: ExportPrefs = {
      format: imageFormat,
      dpi,
      quality: quality ?? initial.quality,
    };
    try {
      const started = await exportImages({
        pages,
        ...(scope.kind === 'objects' ? { only: scope.ids } : {}),
        ...used,
        backdrop: drawBackdrop,
      });
      if (started) {
        onExported(used);
        onClose();
      } else {
        // 用户在“存到哪里”那一步取消了，还留在对话框里
        setBusy(false);
      }
    } catch (error) {
      setProblem(describeError(error));
      setBusy(false);
    }
  }

  const rangeName = (choice: RangeChoice) => {
    if (scope.kind !== 'pages') return '';
    if (choice === 'all') return format(t.print.rangeAll, { n: pageCount });
    if (choice === 'current') return format(t.print.rangeCurrent, { n: scope.currentPage + 1 });
    if (choice === 'selected') {
      return scope.selected.length === 0
        ? t.print.rangeSelectedNone
        : format(t.print.rangeSelected, { n: scope.selected.length });
    }
    return t.print.rangeCustom;
  };

  return (
    <dialog
      ref={dialog}
      className="mg-dialog mg-template-dialog mg-export-dialog"
      aria-label={t.exportImages.title}
      onKeyDown={(event) => {
        if (holdsBrowserShortcut(event)) event.preventDefault();
        event.stopPropagation();
      }}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
    >
      <header className="mg-dialog-title">{t.exportImages.title}</header>
      {/* 不用浏览器自带的校验气泡：填得不对时用下面的中文提示 */}
      <form
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void start();
        }}
      >
        <div className="mg-print-settings mg-export-settings">
          {scope.kind === 'objects' ? (
            <p className="mg-export-selection">
              {format(t.exportImages.selection, { n: scope.ids.length })}
            </p>
          ) : (
            <div className="mg-print-row" role="radiogroup" aria-labelledby={`${ids}-range`}>
              <span id={`${ids}-range`} className="mg-print-caption">
                {t.exportImages.range}
              </span>
              <div className="mg-print-control">
                <div className="mg-print-choices">
                  {RANGE_CHOICES.map((choice) => (
                    <div key={choice} className="mg-print-choice">
                      <label>
                        <input
                          type="radio"
                          name={`${ids}-range`}
                          checked={range === choice}
                          disabled={
                            busy ||
                            (choice === 'selected' &&
                              scope.kind === 'pages' &&
                              scope.selected.length < 2)
                          }
                          title={
                            choice === 'selected' &&
                            scope.kind === 'pages' &&
                            scope.selected.length < 2
                              ? t.print.selectedNeedsTwo
                              : undefined
                          }
                          onChange={() => {
                            change(() => setRange(choice));
                            if (choice === 'custom') rangeInput.current?.focus();
                          }}
                        />
                        <span>{rangeName(choice)}</span>
                      </label>
                      {choice === 'custom' ? (
                        <input
                          ref={rangeInput}
                          type="text"
                          aria-label={t.exportImages.rangeInput}
                          placeholder={t.print.rangePlaceholder}
                          value={rangeText}
                          disabled={busy}
                          onClick={() => change(() => setRange('custom'))}
                          onChange={(event) => {
                            const text = event.currentTarget.value;
                            change(() => {
                              setRangeText(text);
                              setRange('custom');
                            });
                          }}
                        />
                      ) : null}
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}
          <div className="mg-print-row" role="radiogroup" aria-labelledby={`${ids}-format`}>
            <span id={`${ids}-format`} className="mg-print-caption">
              {t.exportImages.imageFormat}
            </span>
            <div className="mg-print-control mg-export-formats">
              {FORMATS.map((choice) => (
                <label key={choice} className="mg-print-option">
                  <input
                    type="radio"
                    name={`${ids}-format`}
                    checked={imageFormat === choice}
                    disabled={busy}
                    onChange={() => change(() => setImageFormat(choice))}
                  />
                  {t.exportImages.formats[choice]}
                </label>
              ))}
              {selecting ? (
                <span className="mg-print-hint mg-export-background">
                  {imageFormat === 'png' ? t.exportImages.transparent : t.exportImages.white}
                </span>
              ) : null}
            </div>
          </div>
          {imageFormat === 'jpeg' ? (
            <div className="mg-print-row">
              <label htmlFor={`${ids}-quality`}>{t.exportImages.quality}</label>
              <div className="mg-print-control">
                <input
                  id={`${ids}-quality`}
                  type="number"
                  className="mg-print-number"
                  min={1}
                  max={100}
                  step={1}
                  value={qualityText}
                  disabled={busy}
                  onChange={(event) => {
                    const text = event.currentTarget.value;
                    change(() => setQualityText(text));
                  }}
                />
              </div>
            </div>
          ) : null}
          <div className="mg-print-row">
            <label htmlFor={`${ids}-dpi`}>{t.exportImages.dpi}</label>
            <div className="mg-print-control">
              <select
                id={`${ids}-dpi`}
                value={preset}
                disabled={busy}
                onChange={(event) => {
                  const next = event.currentTarget.value;
                  change(() => {
                    // 换成自定义时先填上刚才选的数
                    if (next === CUSTOM && preset !== CUSTOM) setDpiText(preset);
                    setPreset(next);
                  });
                }}
              >
                {DPI_PRESETS.map((value) => (
                  <option key={value} value={String(value)}>
                    {format(t.exportImages.dpiOption, { n: value })}
                  </option>
                ))}
                <option value={CUSTOM}>{t.exportImages.dpiCustom}</option>
              </select>
              {preset === CUSTOM ? (
                <input
                  type="number"
                  className="mg-print-number"
                  aria-label={t.exportImages.dpiValue}
                  min={RENDER_REGION_DPI_MIN}
                  max={RENDER_REGION_DPI_MAX}
                  step={1}
                  value={dpiText}
                  disabled={busy}
                  onChange={(event) => {
                    const text = event.currentTarget.value;
                    change(() => setDpiText(text));
                  }}
                />
              ) : null}
            </div>
          </div>
          {overlay ? (
            <div className="mg-export-backdrop">
              <label className="mg-print-option">
                <input
                  type="checkbox"
                  checked={backdrop}
                  disabled={busy}
                  onChange={(event) => {
                    const checked = event.currentTarget.checked;
                    change(() => setBackdrop(checked));
                  }}
                />
                {t.exportImages.backdrop}
              </label>
              <p className="mg-print-hint">{t.exportImages.backdropHint}</p>
            </div>
          ) : null}
          {sizeLine ? <p className="mg-print-hint mg-export-size">{sizeLine}</p> : null}
          {hiddenCount > 0 ? (
            <p className="mg-print-hint mg-export-hidden">
              {format(t.exportImages.hiddenObjects, { n: hiddenCount })}
            </p>
          ) : null}
        </div>
        {shownProblem ? (
          <p className="mg-template-error" role="alert">
            {shownProblem}
          </p>
        ) : null}
        <footer className="mg-dialog-actions mg-template-actions">
          <button type="button" disabled={busy} onClick={onClose}>
            {t.exportImages.cancel}
          </button>
          <button type="submit" className="mg-primary" disabled={!canExport}>
            {t.exportImages.start}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
