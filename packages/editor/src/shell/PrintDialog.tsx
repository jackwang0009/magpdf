import { useEffect, useId, useRef, useState } from 'react';
import { Icon } from '@magpdf/ui';
import type { PrintPreview, PrinterCapabilities, PrinterInfo } from '@magpdf/protocol';
import { describeError } from '../engine/transport';
import { format, t } from '../i18n';
import type { PrintHost } from './editorHost';
import { PREVIEW_BOX_WIDTH, PrintPreviewPane } from './PrintPreviewPane';
import { resolveRange } from './printRange';
import type { RangeChoice } from './printRange';
import {
  SCALE_CHOICES,
  checkPrint,
  copiesOf,
  defaultFields,
  dpiText,
  fieldsAfterDriver,
  fieldsForPrinter,
  hasOffset,
  mmText,
  paperLabel,
  previewSettings,
  shrinkPercent,
} from './printSettings';
import type { PrintFields, ScaleChoice } from './printSettings';
import type { PageSize } from './splitGrid';

/** 设置变了停多久再刷新预览（ms），和批量生成对话框一样。 */
const PREVIEW_DELAY_MS = 250;

const RANGE_CHOICES: readonly RangeChoice[] = ['all', 'current', 'selected', 'custom'];

/** 问到了的一台打印机的能力，连同问的时候带的驱动设置（对得上现在选的才算数）。 */
interface LoadedCapabilities {
  readonly printer: string;
  readonly devmode: string | null;
  readonly caps: PrinterCapabilities;
}

/** 最近一次画好的预览，连同它是哪台打印机、按什么设置画的。 */
interface DrawnPreview {
  readonly printer: string;
  readonly key: string;
  readonly value: PrintPreview;
}

export interface PrintDialogProps {
  readonly print: PrintHost;
  readonly documentId: string;
  /** 文档的页数 */
  readonly pageCount: number;
  /** 当前页（从 0 数） */
  readonly currentPage: number;
  /** 页面面板里选中的页（从 0 数，从小到大）；不超过一页时“选中的页”不能选 */
  readonly selectedPages: readonly number[];
  /** 每一页显示的宽高（pt），按页序号；“页面为 A×B mm”的提示用 */
  readonly pageSizes: readonly PageSize[];
  /** 上次用的打印机：还在列表里就先选它，没有就选默认打印机 */
  readonly initialPrinter?: string | null;
  /** 开始打印了：用的是哪台打印机 */
  readonly onPrinterUsed?: (printer: string) => void;
  readonly onClose: () => void;
}

/**
 * 打印（《交互设计》6.3、方案 9.4）：左边是设置——打印机（带状态和驱动的“属性…”）、纸张、范围、份数、缩放、
 * 双面、颜色、批注，折叠的“高级”里是作为图像打印和打印偏移；右边是预览，按所选纸张和缩放把页面排在整张纸上，
 * 可以在要打的页之间翻页，页面超出打印机可打印区域的部分用红色斜线标出，页面和纸张不一样大时上面有黄色提示条。
 * 点“打印”后对话框关掉，打印在任务进程里做，进度在状态栏。
 */
export function PrintDialog({
  print,
  documentId,
  pageCount,
  currentPage,
  selectedPages,
  pageSizes,
  initialPrinter = null,
  onPrinterUsed,
  onClose,
}: PrintDialogProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const rangeInput = useRef<HTMLInputElement>(null);
  const ids = useId();
  const [wantedPrinter] = useState(initialPrinter);
  const [printers, setPrinters] = useState<readonly PrinterInfo[] | null>(null);
  const [printersProblem, setPrintersProblem] = useState<string | null>(null);
  const [printer, setPrinter] = useState<string | null>(null);
  /** “属性…”里改过的驱动设置，按打印机 */
  const [devmodes, setDevmodes] = useState<Readonly<Record<string, string>>>({});
  const [loaded, setLoaded] = useState<LoadedCapabilities | null>(null);
  const [capsProblem, setCapsProblem] = useState<string | null>(null);
  const [fields, setFields] = useState<PrintFields>(() =>
    defaultFields(selectedPages.length > 1 ? 'selected' : 'all'),
  );
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [previewIndex, setPreviewIndex] = useState(0);
  const [drawn, setDrawn] = useState<DrawnPreview | null>(null);
  const [previewProblem, setPreviewProblem] = useState<string | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [propertiesBusy, setPropertiesBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  /** 预览图的像素宽度：框的宽度乘屏幕的缩放，最多按 2 倍 */
  const [previewWidth] = useState(() =>
    Math.round(
      PREVIEW_BOX_WIDTH *
        Math.min(2, (typeof window === 'undefined' ? 1 : window.devicePixelRatio) || 1),
    ),
  );
  /** 最近一次问到的能力，换驱动设置时和新的比（`fieldsAfterDriver`） */
  const applied = useRef<{ printer: string; caps: PrinterCapabilities } | null>(null);
  /** 发过预览请求没有：第一次不用等，之后设置变了才停一会儿 */
  const requested = useRef(false);

  useEffect(() => {
    const node = dialog.current;
    node?.showModal();
    return () => node?.close();
  }, []);

  // 打印机列表：默认打印机在最前；上次用的还在就先选它
  useEffect(() => {
    let cancelled = false;
    print.printers().then(
      (found) => {
        if (cancelled) return;
        setPrinters(found);
        const chosen =
          found.find((info) => info.name === wantedPrinter) ??
          found.find((info) => info.isDefault) ??
          found[0];
        setPrinter(chosen?.name ?? null);
      },
      (error: unknown) => {
        if (cancelled) return;
        setPrintersProblem(format(t.print.printersFailed, { reason: describeError(error) }));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [print, wantedPrinter]);

  const devmode = printer === null ? null : (devmodes[printer] ?? null);
  // 换了打印机或者驱动设置，重新问这台打印机能做什么
  useEffect(() => {
    if (printer === null) return undefined;
    let cancelled = false;
    setCapsProblem(null);
    print.capabilities(printer, devmode).then(
      (caps) => {
        if (cancelled) return;
        const before = applied.current;
        applied.current = { printer, caps };
        setLoaded({ printer, devmode, caps });
        if (before?.printer === printer) {
          setFields((current) => fieldsAfterDriver(current, caps, before.caps));
        } else {
          setFields((current) => fieldsForPrinter(current, caps));
          // 有记住的打印偏移：“高级”里有东西在生效，先展开让用户看见
          if (hasOffset(caps)) setAdvancedOpen(true);
        }
      },
      (error: unknown) => {
        if (cancelled) return;
        setCapsProblem(format(t.print.settingsFailed, { reason: describeError(error) }));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [print, printer, devmode]);

  const caps =
    loaded !== null && loaded.printer === printer && loaded.devmode === devmode
      ? loaded.caps
      : null;
  const info = printers?.find((entry) => entry.name === printer) ?? null;

  const range = resolveRange(fields.range, fields.rangeText, {
    pageCount,
    currentPage,
    selected: selectedPages,
  });
  const pages = range.ok ? range.pages : null;
  const count = pages?.length ?? 0;
  const shown = count > 0 ? Math.min(previewIndex, count - 1) : 0;
  const previewPage = pages?.[shown] ?? null;
  const check = printer !== null && caps !== null ? checkPrint(printer, caps, fields, range) : null;
  const copies = copiesOf(fields.copies);

  // 预览：设置变了停一会儿再按最后的设置画；旧的应答晚到不能盖掉新的（换了设置时旧请求作废）
  const settings =
    printer !== null && caps !== null ? previewSettings(printer, caps, fields) : null;
  const previewKey =
    settings !== null && previewPage !== null ? `${previewPage}|${JSON.stringify(settings)}` : null;
  useEffect(() => {
    if (previewKey === null || settings === null || previewPage === null) return undefined;
    let cancelled = false;
    setPreviewLoading(true);
    setPreviewProblem(null);
    const timer = setTimeout(
      () => {
        requested.current = true;
        print.preview(documentId, previewPage, settings, previewWidth).then(
          (value) => {
            if (cancelled) return;
            setDrawn({ printer: settings.printer, key: previewKey, value });
            setPreviewLoading(false);
          },
          (error: unknown) => {
            if (cancelled) return;
            setPreviewProblem(describeError(error));
            setPreviewLoading(false);
          },
        );
      },
      requested.current ? PREVIEW_DELAY_MS : 0,
    );
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
    // 设置、页都在 previewKey 里；settings 每次渲染都是新对象
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [print, documentId, previewKey, previewWidth]);

  // 还在问这台打印机的设置：先留着上一张预览（压暗），不闪成空白
  const capsPending = printer !== null && caps === null && capsProblem === null;
  // 打印机的设置有了，但填的不对（缩放比例、偏移）或者没有要打的页：写“设置填好后显示预览”。没有打印机、
  // 读不出设置时原因在左边，预览这里不再重复
  const waiting = caps !== null && previewKey === null;
  const preview = drawn !== null && drawn.printer === printer ? drawn.value : null;
  // 和现在的设置、页对得上的预览（设置刚改、新的预览还没回来时是 null）
  const current = drawn !== null && drawn.key === previewKey ? drawn.value : null;

  function change(patch: Partial<PrintFields>) {
    setFields((before) => ({ ...before, ...patch }));
    setProblem(null);
  }

  async function openProperties() {
    if (printer === null || busy || propertiesBusy) return;
    setPropertiesBusy(true);
    setProblem(null);
    try {
      const next = await print.properties(printer, devmode);
      if (next !== null) setDevmodes((before) => ({ ...before, [printer]: next }));
    } catch (error) {
      setProblem(describeError(error));
    } finally {
      setPropertiesBusy(false);
    }
  }

  async function startPrinting() {
    if (busy || printer === null || !check?.ok) return;
    setBusy(true);
    setProblem(null);
    try {
      const started = await print.start(documentId, check.pages, check.settings);
      if (started) {
        onPrinterUsed?.(printer);
        onClose();
      } else {
        // 打印到文件的打印机：用户在“存到哪里”那一步取消了，还留在对话框里
        setBusy(false);
      }
    } catch (error) {
      setProblem(describeError(error));
      setBusy(false);
    }
  }

  const locked = busy || caps === null;
  const canPrint = !busy && check?.ok === true;
  const shownProblem = problem ?? (check && !check.ok ? check.problem : null);
  const advancedId = `${ids}-advanced`;

  // 适合纸张、缩小过大的页面：选中的这一项后面写实际缩放了多少（预览按选的那一项排的）
  const scaleName = (choice: ScaleChoice) => {
    const name = t.print.scaleModes[choice];
    return fields.scale === choice && (choice === 'fit' || choice === 'shrink') && current
      ? format(t.print.scaleApplied, { name, percent: Math.round(current.scale * 100) })
      : name;
  };
  const rangeName = (choice: RangeChoice) => {
    if (choice === 'all') return format(t.print.rangeAll, { n: pageCount });
    if (choice === 'current') return format(t.print.rangeCurrent, { n: currentPage + 1 });
    if (choice === 'selected') {
      return selectedPages.length === 0
        ? t.print.rangeSelectedNone
        : format(t.print.rangeSelected, { n: selectedPages.length });
    }
    return t.print.rangeCustom;
  };

  // 提示条（只看和现在的设置对得上的预览）：页面和纸张不一样大；按实际大小或自定义比例会被裁掉、缩小之后才放得下
  const pageSize = previewPage === null ? undefined : pageSizes[previewPage];
  const mismatch = current !== null && current.sizeMismatch && pageSize !== undefined;
  const needShrink =
    current !== null &&
    (fields.scale === 'actual' || fields.scale === 'custom') &&
    current.clipped &&
    current.fitScale < 1;
  const warning = [
    mismatch
      ? format(t.print.sizeMismatch, {
          pw: mmText(pageSize.width),
          ph: mmText(pageSize.height),
          w: mmText(current.paper[0]),
          h: mmText(current.paper[1]),
        })
      : '',
    needShrink ? format(t.print.needShrink, { percent: shrinkPercent(current.fitScale) }) : '',
  ].join('');

  return (
    <dialog
      ref={dialog}
      className="mg-dialog mg-template-dialog mg-print-dialog"
      aria-label={t.print.title}
      onKeyDown={(event) => {
        // 对话框开着时再按 Ctrl+P：不再开一个，也不让浏览器自己的“打印网页”冒出来
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'p') {
          event.preventDefault();
        }
        event.stopPropagation();
      }}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
    >
      <header className="mg-dialog-title">{t.print.title}</header>
      {/* 不用浏览器自带的校验气泡：填得不对时用下面的中文提示 */}
      <form
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void startPrinting();
        }}
      >
        <div className="mg-print-body">
          <div className="mg-print-settings">
            <div className="mg-print-row">
              <label htmlFor={`${ids}-printer`}>{t.print.printer}</label>
              <div className="mg-print-control mg-print-printer">
                <select
                  id={`${ids}-printer`}
                  value={printer ?? ''}
                  disabled={busy}
                  onChange={(event) => {
                    setPrinter(event.currentTarget.value);
                    setProblem(null);
                  }}
                >
                  {(printers ?? []).map((entry) => (
                    <option key={entry.name} value={entry.name}>
                      {entry.name}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  disabled={busy || propertiesBusy || printer === null}
                  onClick={() => void openProperties()}
                >
                  {t.print.properties}
                </button>
              </div>
            </div>
            <div className="mg-print-notes">
              {printersProblem ? (
                <p className="mg-print-note mg-print-error">{printersProblem}</p>
              ) : printers === null ? (
                <p className="mg-print-note">{t.print.loadingPrinters}</p>
              ) : printers.length === 0 ? (
                <p className="mg-print-note mg-print-error">{t.print.noPrinters}</p>
              ) : null}
              {info ? (
                <p className="mg-print-note">
                  <span className={`mg-print-status-${info.status}`}>
                    {t.print.printerStatus[info.status]}
                  </span>
                  {info.toFile ? <span>{t.print.toFile}</span> : null}
                </p>
              ) : null}
              {capsProblem ? (
                <p className="mg-print-note mg-print-error">{capsProblem}</p>
              ) : printer !== null && caps === null ? (
                <p className="mg-print-note">{t.print.loadingSettings}</p>
              ) : null}
            </div>
            {caps?.label ? (
              <label className="mg-print-info">
                <input
                  type="checkbox"
                  checked={fields.label}
                  disabled={locked}
                  onChange={(event) => change({ label: event.currentTarget.checked })}
                />
                <span>{format(t.print.labelMode, { dpi: dpiText(caps.dpi) })}</span>
              </label>
            ) : null}
            <div className="mg-print-row">
              <label htmlFor={`${ids}-paper`}>{t.print.paper}</label>
              <div className="mg-print-control">
                <select
                  id={`${ids}-paper`}
                  value={fields.paperId === null ? '' : String(fields.paperId)}
                  disabled={locked}
                  onChange={(event) => {
                    const value = event.currentTarget.value;
                    change({ paperId: value === '' ? null : Number(value) });
                  }}
                >
                  {caps?.paperId === null ? <option value="">{t.print.paperDriver}</option> : null}
                  {(caps?.papers ?? []).map((paper) => (
                    <option key={paper.id} value={String(paper.id)}>
                      {paperLabel(paper)}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <div className="mg-print-row" role="radiogroup" aria-labelledby={`${ids}-range`}>
              <span id={`${ids}-range`} className="mg-print-caption">
                {t.print.range}
              </span>
              <div className="mg-print-control">
                <div className="mg-print-choices">
                  {RANGE_CHOICES.map((choice) => (
                    <div key={choice} className="mg-print-choice">
                      <label>
                        <input
                          type="radio"
                          name={`${ids}-range`}
                          checked={fields.range === choice}
                          disabled={locked || (choice === 'selected' && selectedPages.length < 2)}
                          onChange={() => {
                            change({ range: choice });
                            setPreviewIndex(0);
                            if (choice === 'custom') rangeInput.current?.focus();
                          }}
                        />
                        <span>{rangeName(choice)}</span>
                      </label>
                      {choice === 'custom' ? (
                        <input
                          ref={rangeInput}
                          type="text"
                          aria-label={t.print.rangeInput}
                          placeholder={t.print.rangePlaceholder}
                          value={fields.rangeText}
                          disabled={locked}
                          onClick={() => change({ range: 'custom' })}
                          onChange={(event) => {
                            change({ rangeText: event.currentTarget.value, range: 'custom' });
                            setPreviewIndex(0);
                          }}
                        />
                      ) : null}
                    </div>
                  ))}
                </div>
                {pages ? (
                  <p className="mg-print-count">
                    {copies !== null && copies > 1
                      ? format(t.print.rangeCountCopies, { n: count, copies })
                      : format(t.print.rangeCount, { n: count })}
                  </p>
                ) : null}
              </div>
            </div>
            <div className="mg-print-row">
              <label htmlFor={`${ids}-copies`}>{t.print.copies}</label>
              <div className="mg-print-control">
                <input
                  id={`${ids}-copies`}
                  type="number"
                  className="mg-print-number"
                  min={1}
                  max={999}
                  step={1}
                  value={fields.copies}
                  disabled={locked}
                  onChange={(event) => change({ copies: event.currentTarget.value })}
                />
                <label className="mg-print-check">
                  <input
                    type="checkbox"
                    checked={fields.collate && (copies ?? 1) > 1}
                    disabled={locked || !caps?.collate || (copies ?? 1) < 2}
                    onChange={(event) => change({ collate: event.currentTarget.checked })}
                  />
                  <span>{t.print.collate}</span>
                </label>
              </div>
            </div>
            <div className="mg-print-row">
              <label htmlFor={`${ids}-scale`}>{t.print.scale}</label>
              <div className="mg-print-control">
                <select
                  id={`${ids}-scale`}
                  value={fields.scale}
                  disabled={locked}
                  onChange={(event) => change({ scale: event.currentTarget.value as ScaleChoice })}
                >
                  {SCALE_CHOICES.map((choice) => (
                    <option key={choice} value={choice}>
                      {scaleName(choice)}
                    </option>
                  ))}
                </select>
                {fields.scale === 'custom' ? (
                  <>
                    <input
                      type="number"
                      className="mg-print-number"
                      aria-label={t.print.percent}
                      min={1}
                      max={1000}
                      step={1}
                      value={fields.percent}
                      disabled={locked}
                      onChange={(event) => change({ percent: event.currentTarget.value })}
                    />
                    <span className="mg-print-unit">%</span>
                  </>
                ) : null}
              </div>
            </div>
            <div className="mg-print-row">
              <label htmlFor={`${ids}-duplex`}>{t.print.duplex}</label>
              <div className="mg-print-control">
                <select
                  id={`${ids}-duplex`}
                  value={caps?.duplex ? fields.duplex : 'none'}
                  disabled={locked || !caps?.duplex}
                  onChange={(event) =>
                    change({ duplex: event.currentTarget.value as PrintFields['duplex'] })
                  }
                >
                  {(['none', 'long', 'short'] as const).map((mode) => (
                    <option key={mode} value={mode}>
                      {t.print.duplexModes[mode]}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <div className="mg-print-row">
              <label htmlFor={`${ids}-color`}>{t.print.color}</label>
              <div className="mg-print-control">
                <select
                  id={`${ids}-color`}
                  value={caps?.color === false ? 'gray' : fields.color}
                  disabled={locked || caps?.color === false}
                  onChange={(event) =>
                    change({ color: event.currentTarget.value as PrintFields['color'] })
                  }
                >
                  {(['color', 'gray'] as const).map((mode) => (
                    <option key={mode} value={mode}>
                      {t.print.colorModes[mode]}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <div className="mg-print-row">
              <label htmlFor={`${ids}-annotations`}>{t.print.annotations}</label>
              <div className="mg-print-control">
                <select
                  id={`${ids}-annotations`}
                  value={fields.annotations}
                  disabled={locked}
                  onChange={(event) =>
                    change({ annotations: event.currentTarget.value as PrintFields['annotations'] })
                  }
                >
                  {(['docAndAnnots', 'docOnly'] as const).map((mode) => (
                    <option key={mode} value={mode}>
                      {t.print.annotationModes[mode]}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <div className="mg-print-advanced">
              <button
                type="button"
                className="mg-print-advanced-toggle"
                aria-expanded={advancedOpen}
                aria-controls={advancedId}
                onClick={() => setAdvancedOpen((open) => !open)}
              >
                <Icon name={advancedOpen ? 'caret' : 'caretRight'} size={12} />
                {format(t.print.advanced, {
                  x: fields.offsetX.trim() || '0',
                  y: fields.offsetY.trim() || '0',
                })}
              </button>
              {advancedOpen ? (
                <div id={advancedId} className="mg-print-advanced-body">
                  {caps && !caps.label ? (
                    <label className="mg-print-check">
                      <input
                        type="checkbox"
                        checked={fields.label}
                        disabled={locked}
                        onChange={(event) => change({ label: event.currentTarget.checked })}
                      />
                      <span>{format(t.print.labelMode, { dpi: dpiText(caps.dpi) })}</span>
                    </label>
                  ) : null}
                  <label className="mg-print-check">
                    <input
                      type="checkbox"
                      checked={fields.asImage}
                      disabled={locked}
                      onChange={(event) => change({ asImage: event.currentTarget.checked })}
                    />
                    <span>{t.print.asImage}</span>
                  </label>
                  <p className="mg-print-hint">{t.print.asImageHint}</p>
                  <div className="mg-print-offset">
                    <span className="mg-print-caption">{t.print.offset}</span>
                    <label>
                      <span>{t.print.offsetX}</span>
                      <input
                        type="number"
                        step={0.1}
                        min={-100}
                        max={100}
                        value={fields.offsetX}
                        disabled={locked}
                        onChange={(event) => change({ offsetX: event.currentTarget.value })}
                      />
                    </label>
                    <label>
                      <span>{t.print.offsetY}</span>
                      <input
                        type="number"
                        step={0.1}
                        min={-100}
                        max={100}
                        value={fields.offsetY}
                        disabled={locked}
                        onChange={(event) => change({ offsetY: event.currentTarget.value })}
                      />
                    </label>
                    <span className="mg-print-unit">mm</span>
                  </div>
                  <p className="mg-print-hint">{t.print.offsetHint}</p>
                </div>
              ) : null}
            </div>
          </div>
          <div className="mg-print-right">
            {warning ? (
              <div className="mg-print-warning" role="status">
                <p>{warning}</p>
                {needShrink && (fields.scale === 'actual' || fields.scale === 'custom') ? (
                  <button type="button" disabled={busy} onClick={() => change({ scale: 'shrink' })}>
                    {t.print.useShrink}
                  </button>
                ) : null}
              </div>
            ) : null}
            <PrintPreviewPane
              preview={preview}
              loading={capsPending || (!waiting && previewLoading)}
              problem={waiting ? null : previewProblem}
              waiting={waiting}
              page={previewPage}
              index={shown}
              count={count}
              onTurn={(delta) => setPreviewIndex(Math.max(0, Math.min(count - 1, shown + delta)))}
            />
          </div>
        </div>
        {shownProblem ? (
          <p className="mg-template-error" role="alert">
            {shownProblem}
          </p>
        ) : null}
        <footer className="mg-dialog-actions mg-template-actions mg-print-actions">
          <span className="mg-print-background">{t.print.background}</span>
          <button type="button" disabled={busy} onClick={onClose}>
            {t.print.cancel}
          </button>
          <button type="submit" disabled={!canPrint}>
            {t.print.start}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
