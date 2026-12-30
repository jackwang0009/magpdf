import { useEffect, useId, useRef, useState } from 'react';
import { Icon } from '@magpdf/ui';
import type {
  PerSheetOrder,
  PrintCheck as BarcodePageCheck,
  PrintPreview,
  PrinterCapabilities,
  PrinterInfo,
} from '@magpdf/protocol';
import { describeError } from '../engine/transport';
import { format, t } from '../i18n';
import { BarcodeIssueList } from './BarcodeIssueList';
import {
  checkHeadline,
  checkSignature,
  checkUnits,
  confirmMessage,
  positionOfIssue,
  sheetMarks,
} from './barcodeCheck';
import { holdsBrowserShortcut } from './browserShortcuts';
import type { BarcodeIssue, CheckUnit } from './barcodeCheck';
import type { PreviewSheet, PrintHost } from './editorHost';
import { PrintCalibration } from './PrintCalibration';
import { PREVIEW_BOX_WIDTH, PrintPreviewPane } from './PrintPreviewPane';
import type { BarcodeMark, PreviewUnit } from './PrintPreviewPane';
import { resolveRange } from './printRange';
import type { RangeChoice } from './printRange';
import {
  PER_SHEET_OPTIONS,
  SCALE_CHOICES,
  checkPrint,
  copiesOf,
  countText,
  defaultFields,
  dpiText,
  fieldsAfterDriver,
  fieldsForPrinter,
  hasOffset,
  mmText,
  pagesPerSheet,
  paperLabel,
  previewSettings,
  sheetsFor,
  shrinkPercent,
} from './printSettings';
import type { PerSheetChoice, PrintFields, ScaleChoice } from './printSettings';
import type { PageSize } from './splitGrid';
import { useBarcodeCheck } from './useBarcodeCheck';

/** 设置变了停多久再刷新预览（ms），和批量生成对话框一样。 */
const PREVIEW_DELAY_MS = 250;
/** 影响打出来的样子的设置变了，停多久没再变才开始（重新）检查条码（ms）。 */
export const BARCODE_CHECK_DELAY_MS = 400;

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
  /** 内容放不下的格子叫什么（套打）：顶上提醒一下，不拦着打印 */
  readonly overflowing?: readonly string[];
  /** 套打文档（有底图）：这台打印机还没记过偏移时“高级”自动展开，提一句先打校准页 */
  readonly overlay?: boolean;
  /** 每一页藏着几个对象（图层面板里隐藏的），按页序号：要打的页上有时，预览下面说一声它们不会打印 */
  readonly hiddenPerPage?: readonly number[];
  /** 第几页（从 0 数）上有几个设为不打印的对象：要打的页上有时，预览下面说一声。没给时不说 */
  readonly countNoPrint?: (page: number) => Promise<number>;
  /** 作者只许低质量打印（方案 9.4）：按图像打印（主进程把分辨率限到 150 dpi），写明一句 */
  readonly lowQuality?: boolean;
  /** 文件里有能填的表单域：“内容”里的“仅表单域内容”才能选 */
  readonly formFields?: boolean;
  /** 上次用的打印机：还在列表里就先选它，没有就选默认打印机 */
  readonly initialPrinter?: string | null;
  /** 开始打印了：用的是哪台打印机 */
  readonly onPrinterUsed?: (printer: string) => void;
  readonly onClose: () => void;
}

/** “有 4 个格子的内容放不下：货物品名、托运人、收货人等。” */
function overflowMessage(names: readonly string[]): string {
  const shown = names.slice(0, 3).join(t.print.overflowSeparator);
  return format(t.print.overflow, {
    n: names.length,
    names: names.length > 3 ? format(t.print.overflowMore, { names: shown }) : shown,
  });
}

/**
 * 打印（《交互设计》6.3、方案 9.4）：左边是设置——打印机（带状态和驱动的“属性…”）、纸张、范围、份数、每张纸
 * 几页、缩放、双面、颜色、内容，折叠的“高级”里是作为图像打印和打印偏移，偏移旁边的“打印校准页…”展开校准那一
 * 小节（6.4，{@link PrintCalibration}）；右边是预览，按所选纸张和缩放把页面排在整张纸上，可以在要打的页之间翻页，
 * 页面超出打印机可打印区域的部分用红色斜线标出，页面和纸张不一样大时上面有黄色提示条。
 * 每张纸打多页时（标签模式下没有这一项），缩放换成顺序和边框，每页自动缩放到格子里；预览一次画一张纸，按张翻。
 * 预览下面是打印前条码检查：把要打的每一页按这套设置、按它在纸上的位置检查一遍，有问题的条码列出来，点一行预览
 * 翻到那一页、框出这个条码；有问题或者还没查完时点“打印”要再确认一次。
 * 点“打印”后对话框关掉，打印在任务进程里做，进度在状态栏。
 */
export function PrintDialog({
  print,
  documentId,
  pageCount,
  currentPage,
  selectedPages,
  pageSizes,
  overflowing = [],
  overlay = false,
  hiddenPerPage = [],
  countNoPrint,
  lowQuality = false,
  formFields = false,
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
  const [calibrationOpen, setCalibrationOpen] = useState(false);
  /** 预览翻到哪里：打印顺序里的第几个（从 0 数）；每张纸打多页时预览它所在的那一张 */
  const [previewAt, setPreviewAt] = useState(0);
  const [drawn, setDrawn] = useState<DrawnPreview | null>(null);
  const [previewProblem, setPreviewProblem] = useState<string | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [propertiesBusy, setPropertiesBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  /** 清单里点中的一条：点的时候是哪一页、哪一套检查结果（翻到没有这一页的地方、设置变了就不算选中了） */
  const [selection, setSelection] = useState<{
    readonly issue: string;
    readonly page: number;
    readonly key: string;
  } | null>(null);
  /** 点了“打印”，因为条码有问题或者还没查完，在问“仍然打印吗” */
  const [confirming, setConfirming] = useState(false);
  const startButton = useRef<HTMLButtonElement>(null);
  const backButton = useRef<HTMLButtonElement>(null);
  /** 用户点了“返回”（或者按了 Esc）收起确认条：收起之后焦点回到“打印”；设置变了自己收起的不动焦点 */
  const refocusStart = useRef(false);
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
  /** 数过的页上设为不打印的对象个数（对话框开着时文档改不了，一页数一次就够） */
  const [noPrintByPage, setNoPrintByPage] = useState<ReadonlyMap<number, number>>(() => new Map());
  const countedNoPrint = useRef(new Set<number>());
  const counter = useRef(countNoPrint);
  useEffect(() => {
    counter.current = countNoPrint;
  });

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

  // 宿主能打校准页、能记偏移时才有“打印校准页…”
  const calibrates = print.calibrate !== undefined && print.rememberOffset !== undefined;
  // 套打文档、这台打印机还没记过偏移：“高级”自动展开，偏移旁边提一句先打校准页。换驱动设置时用之前问到的，
  // 不会把用户收起的“高级”又展开
  const suggestCalibration =
    calibrates &&
    overlay &&
    loaded?.printer === printer &&
    loaded.caps.remembered.offsetMm === null;
  useEffect(() => {
    if (suggestCalibration) setAdvancedOpen(true);
  }, [suggestCalibration, printer]);

  const range = resolveRange(fields.range, fields.rangeText, {
    pageCount,
    currentPage,
    selected: selectedPages,
  });
  const pages = range.ok ? range.pages : null;
  const count = pages?.length ?? 0;
  const firstPage = pages?.[0];
  // 范围里写了两次的页只算一次
  const distinct = [...new Set(pages ?? [])];
  const hiddenCount = distinct.reduce((sum, page) => sum + (hiddenPerPage[page] ?? 0), 0);
  const noPrintCount = distinct.reduce((sum, page) => sum + (noPrintByPage.get(page) ?? 0), 0);
  const rangeKey = distinct.join(' ');
  // 要打的页一页一页数设为不打印的对象（没看过的页要问引擎），数到有的页就先说出来
  useEffect(() => {
    let stopped = false;
    void (async () => {
      for (const page of rangeKey === '' ? [] : rangeKey.split(' ').map(Number)) {
        if (countedNoPrint.current.has(page)) continue;
        // 数不出来（引擎重启这类）的页下次换范围时再数
        const found = await counter.current?.(page).catch(() => undefined);
        if (stopped) return;
        if (found === undefined) continue;
        countedNoPrint.current.add(page);
        if (found > 0) setNoPrintByPage((now) => new Map(now).set(page, found));
      }
    })();
    return () => {
      stopped = true;
    };
  }, [rangeKey]);
  // 每张纸打几页（标签模式下是 1）：多页时预览、翻页按张（双面按面）
  const perSheet = pagesPerSheet(fields);
  const multi = perSheet > 1;
  const sheetCount = sheetsFor(count, perSheet);
  const shown = count > 0 ? Math.floor(Math.min(previewAt, count - 1) / perSheet) : 0;
  const sheetPages = pages?.slice(shown * perSheet, (shown + 1) * perSheet) ?? [];
  const previewPage = sheetPages[0] ?? null;
  // 只许低质量打印：一律按图像打；条码检查、预览照打出来的样子算（分辨率主进程限到 150 dpi）
  const effective = lowQuality ? { ...fields, asImage: true } : fields;
  const check =
    printer !== null && caps !== null ? checkPrint(printer, caps, effective, range) : null;
  const copies = copiesOf(fields.copies);

  // 预览：设置变了停一会儿再按最后的设置画；旧的应答晚到不能盖掉新的（换了设置时旧请求作废）
  const settings =
    printer !== null && caps !== null ? previewSettings(printer, caps, effective) : null;
  // 解开限制后分辨率不同：预览、条码检查都要重来
  const quality = lowQuality ? 'low|' : '';
  // 预览画的是哪一张：多页时是这一张上的几页，纸竖着读还是横着读照整个任务的第一页定
  const sheet: PreviewSheet | undefined =
    multi && firstPage !== undefined ? { firstPage, pages: sheetPages } : undefined;
  const sheetKey = sheet ? `${sheet.firstPage}>${sheet.pages.join(',')}` : String(previewPage);
  const previewKey =
    settings !== null && previewPage !== null
      ? `${quality}${sheetKey}|${JSON.stringify(settings)}`
      : null;
  useEffect(() => {
    if (previewKey === null || settings === null || previewPage === null) return undefined;
    let cancelled = false;
    setPreviewLoading(true);
    setPreviewProblem(null);
    const timer = setTimeout(
      () => {
        requested.current = true;
        print.preview(documentId, previewPage, settings, previewWidth, sheet).then(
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

  // 条码检查：能力问到了、设置和范围都填对了才查；只有改变“打出来什么样”的设置才重查（份数、逐份、双面、颜色、
  // 边框不算）。多页时一页按它放在第几格查：倍数、位置跟着格子走
  const checkKey =
    print.check !== undefined && settings !== null && pages !== null && count > 0
      ? quality + checkSignature(settings, pages)
      : null;
  const checkUnit =
    print.check !== undefined && settings !== null
      ? ({ page, slot }: CheckUnit): Promise<BarcodePageCheck> =>
          multi && firstPage !== undefined
            ? print.check!(documentId, page, settings, { firstPage, slot })
            : print.check!(documentId, page, settings)
      : null;
  const barcodes = useBarcodeCheck({
    key: checkKey,
    units: checkUnits(pages ?? [], perSheet),
    checkUnit,
    delayMs: BARCODE_CHECK_DELAY_MS,
    // 开始打印之后不再往下查；打印到文件时用户取消了、对话框还开着，再接着查
    paused: busy,
  });
  const issues = barcodes?.summary.issues ?? [];
  const selectedIssue =
    selection !== null && selection.key === checkKey && sheetPages.includes(selection.page)
      ? (issues.find((issue) => issue.key === selection.issue) ?? null)
      : null;
  const selectedKey = selectedIssue?.key ?? null;
  // 翻到没有这一页的地方、设置变了，选中就取消（不是翻回来又选上）
  useEffect(() => {
    if (selection !== null && selectedKey === null) setSelection(null);
  }, [selection, selectedKey]);
  // 预览这一张上有问题的条码都框出来，点中的加重；预览和现在的设置对不上时不画（框的位置是按现在的设置查的）
  const marks: BarcodeMark[] =
    current !== null && barcodes !== null
      ? sheetMarks(barcodes.results, sheetPages, selectedIssue)
      : [];
  // 有问题、或者还没查完，点“打印”前要再确认一次
  const needsConfirm =
    barcodes !== null && (!barcodes.finished || barcodes.summary.issues.length > 0);
  const confirmText =
    confirming && barcodes !== null && needsConfirm
      ? confirmMessage(barcodes.done, barcodes.total, barcodes.summary)
      : null;
  const confirmOpen = confirmText !== null;
  // 检查变成没问题了：确认条收起来，之后再有问题也不自己冒出来
  useEffect(() => {
    if (confirming && !needsConfirm) setConfirming(false);
  }, [confirming, needsConfirm]);
  // 确认条一出来，焦点放在“返回”上；用户自己收起来之后（点“返回”、按 Esc）回到“打印”。确认条盖着按钮一排的时候
  // 那排按钮是藏起来的，要等它们重新露出来才能把焦点放上去，所以放在这里而不是点的时候
  useEffect(() => {
    if (confirmOpen) {
      refocusStart.current = false;
      backButton.current?.focus();
    } else if (refocusStart.current) {
      refocusStart.current = false;
      startButton.current?.focus();
    }
  }, [confirmOpen]);

  function change(patch: Partial<PrintFields>) {
    setFields((before) => ({ ...before, ...patch }));
    setProblem(null);
    setConfirming(false);
  }

  /** 清单里点了一行：预览翻到它第一次出现的那一页（那一张）；点的是条码那一行就把它框得重一些 */
  function selectIssue(issue: BarcodeIssue) {
    if (pages === null || barcodes === null || checkKey === null) return;
    const at = positionOfIssue(issue, pages, perSheet, barcodes.results);
    if (at < 0) return;
    setPreviewAt(at);
    setSelection({ issue: issue.key, page: issue.page, key: checkKey });
  }

  /** 收起“仍然打印吗”，回到“打印”按钮 */
  function backToSettings() {
    refocusStart.current = true;
    setConfirming(false);
  }

  /** 校准时记下了这台打印机的偏移：问到的能力里也改过来（不再提“先打一张校准页”） */
  function offsetRemembered(name: string, offsetMm: [number, number]) {
    setLoaded((before) =>
      before?.printer === name
        ? {
            ...before,
            caps: { ...before.caps, remembered: { ...before.caps.remembered, offsetMm } },
          }
        : before,
    );
  }

  async function openProperties() {
    if (printer === null || busy || propertiesBusy) return;
    setPropertiesBusy(true);
    setProblem(null);
    try {
      const next = await print.properties(printer, devmode);
      if (next !== null) {
        setDevmodes((before) => ({ ...before, [printer]: next }));
        setConfirming(false);
      }
    } catch (error) {
      setProblem(describeError(error));
    } finally {
      setPropertiesBusy(false);
    }
  }

  async function startPrinting(confirmed = false) {
    if (busy || printer === null || !check?.ok) return;
    if (!confirmed && needsConfirm) {
      setConfirming(true);
      return;
    }
    setConfirming(false);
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
  const duplex = caps?.duplex === true && fields.duplex !== 'none';
  const turnBy: PreviewUnit = multi ? (duplex ? 'side' : 'sheet') : 'page';
  const canPrint = !busy && check?.ok === true;
  const shownProblem = problem ?? (check && !check.ok ? check.problem : null);
  const advancedId = `${ids}-advanced`;
  const calibrationId = `${ids}-calibration`;
  // 校准页按所选纸张的大小做；驱动里的自定义尺寸不在纸张列表里，看预览用的那张纸
  const chosenPaper = caps?.papers.find((paper) => paper.id === fields.paperId);
  const paperSize: readonly [number, number] | null = chosenPaper
    ? [chosenPaper.width, chosenPaper.height]
    : (current?.paper ?? null);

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

  // 提示条（只看和现在的设置对得上的预览）：页面和纸张不一样大；按实际大小或自定义比例会被裁掉、缩小之后才放得下。
  // 每张纸打多页时每页自动缩放到格子里，这两条都不说
  const pageSize = previewPage === null ? undefined : pageSizes[previewPage];
  const mismatch = !multi && current !== null && current.sizeMismatch && pageSize !== undefined;
  const needShrink =
    !multi &&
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
        // 对话框开着时再按打印的键：不再开一个，也不让浏览器自己的“打印网页”冒出来
        if (holdsBrowserShortcut(event)) event.preventDefault();
        event.stopPropagation();
      }}
      onCancel={(event) => {
        event.preventDefault();
        if (busy) return;
        // 先收起“仍然打印吗”，再按一次才关对话框
        if (confirmOpen) backToSettings();
        else onClose();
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
        {overflowing.length > 0 ? (
          <div className="mg-print-warning mg-print-overflow" role="status">
            <p>{overflowMessage(overflowing)}</p>
          </div>
        ) : null}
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
                    setConfirming(false);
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
                  <span className={`mg-print-status mg-print-status-${info.status}`}>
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
            {lowQuality ? (
              <p className="mg-print-info mg-print-restricted">{t.permission.lowPrintNote}</p>
            ) : null}
            {/* 标签模式说的是按打印机分辨率输出，只许低质量时不成立，不显示（渲染上照打印机的默认） */}
            {caps?.label && !lowQuality ? (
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
                          title={
                            choice === 'selected' && selectedPages.length < 2
                              ? t.print.selectedNeedsTwo
                              : undefined
                          }
                          onChange={() => {
                            change({ range: choice });
                            setPreviewAt(0);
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
                            setPreviewAt(0);
                          }}
                        />
                      ) : null}
                    </div>
                  ))}
                </div>
                {pages ? (
                  <p className="mg-print-count">{countText(count, copies, perSheet, duplex)}</p>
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
                <label className="mg-print-option">
                  <input
                    type="checkbox"
                    checked={fields.collate && (copies ?? 1) > 1}
                    disabled={locked || !caps?.collate || (copies ?? 1) < 2}
                    title={
                      caps && !caps.collate
                        ? t.print.noCollate
                        : (copies ?? 1) < 2
                          ? t.print.collateNeedsCopies
                          : undefined
                    }
                    onChange={(event) => change({ collate: event.currentTarget.checked })}
                  />
                  <span>{t.print.collate}</span>
                </label>
              </div>
            </div>
            {/* 标签要 1:1（缩小条码容易扫不出；一张标签纸上排几个用拼版），标签模式下这一行不出 */}
            {fields.label ? null : (
              <div className="mg-print-row">
                <label htmlFor={`${ids}-per-sheet`}>{t.print.perSheet}</label>
                <div className="mg-print-control">
                  <select
                    id={`${ids}-per-sheet`}
                    value={String(fields.perSheet)}
                    disabled={locked}
                    onChange={(event) =>
                      change({ perSheet: Number(event.currentTarget.value) as PerSheetChoice })
                    }
                  >
                    {PER_SHEET_OPTIONS.map((n) => (
                      <option key={n} value={String(n)}>
                        {format(t.print.perSheetOption, { n })}
                      </option>
                    ))}
                  </select>
                  {multi && current ? (
                    <span className="mg-print-per-scale">
                      {format(t.print.perSheetScale, { percent: Math.round(current.scale * 100) })}
                    </span>
                  ) : null}
                </div>
              </div>
            )}
            {multi ? (
              <div className="mg-print-row">
                <label htmlFor={`${ids}-order`}>{t.print.order}</label>
                <div className="mg-print-control">
                  <select
                    id={`${ids}-order`}
                    value={fields.order}
                    disabled={locked}
                    onChange={(event) =>
                      change({ order: event.currentTarget.value as PerSheetOrder })
                    }
                  >
                    <option value="across">{t.print.across}</option>
                    <option value="down">{t.print.down}</option>
                  </select>
                  <label className="mg-print-option">
                    <input
                      type="checkbox"
                      checked={fields.borders}
                      disabled={locked}
                      onChange={(event) => change({ borders: event.currentTarget.checked })}
                    />
                    <span>{t.print.pageBorders}</span>
                  </label>
                </div>
              </div>
            ) : (
              <div className="mg-print-row">
                <label htmlFor={`${ids}-scale`}>{t.print.scale}</label>
                <div className="mg-print-control">
                  <select
                    id={`${ids}-scale`}
                    value={fields.scale}
                    disabled={locked}
                    onChange={(event) =>
                      change({ scale: event.currentTarget.value as ScaleChoice })
                    }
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
            )}
            <div className="mg-print-row">
              <label htmlFor={`${ids}-duplex`}>{t.print.duplex}</label>
              <div className="mg-print-control">
                <select
                  id={`${ids}-duplex`}
                  value={caps?.duplex ? fields.duplex : 'none'}
                  disabled={locked || !caps?.duplex}
                  title={caps && !caps.duplex ? t.print.noDuplex : undefined}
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
                  title={caps?.color === false ? t.print.noColor : undefined}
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
              <label htmlFor={`${ids}-annotations`}>{t.print.content}</label>
              <div className="mg-print-control">
                <select
                  id={`${ids}-annotations`}
                  value={fields.annotations}
                  disabled={locked}
                  onChange={(event) =>
                    change({ annotations: event.currentTarget.value as PrintFields['annotations'] })
                  }
                >
                  {(['docAndAnnots', 'docOnly', 'formsOnly'] as const).map((mode) => {
                    const missing = mode === 'formsOnly' && !formFields;
                    return (
                      <option
                        key={mode}
                        value={mode}
                        disabled={missing}
                        title={missing ? t.print.noFormFields : undefined}
                      >
                        {t.print.contentModes[mode]}
                      </option>
                    );
                  })}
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
                  {caps && !caps.label && !lowQuality ? (
                    <label className="mg-print-option">
                      <input
                        type="checkbox"
                        checked={fields.label}
                        disabled={locked}
                        onChange={(event) => change({ label: event.currentTarget.checked })}
                      />
                      <span>{format(t.print.labelMode, { dpi: dpiText(caps.dpi) })}</span>
                    </label>
                  ) : null}
                  <label className="mg-print-option">
                    <input
                      type="checkbox"
                      checked={effective.asImage}
                      disabled={locked || lowQuality}
                      title={lowQuality ? t.permission.lowPrintNote : undefined}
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
                    {calibrates ? (
                      <button
                        type="button"
                        className="mg-print-calibrate mg-dialog-button"
                        aria-expanded={calibrationOpen}
                        aria-controls={calibrationId}
                        onClick={() => setCalibrationOpen((open) => !open)}
                      >
                        {t.print.calibration.open}
                      </button>
                    ) : null}
                  </div>
                  {suggestCalibration ? (
                    <p className="mg-print-hint mg-print-suggest">{t.print.calibration.suggest}</p>
                  ) : null}
                  <p className="mg-print-hint">{t.print.offsetHint}</p>
                </div>
              ) : null}
              {calibrates ? (
                <PrintCalibration
                  id={calibrationId}
                  shown={advancedOpen && calibrationOpen}
                  print={print}
                  printer={printer}
                  toFile={info?.toFile ?? false}
                  caps={caps}
                  fields={fields}
                  paper={paperSize}
                  busy={busy}
                  onBusy={setBusy}
                  onProblem={setProblem}
                  onStarted={(name) => onPrinterUsed?.(name)}
                  onOffset={(x, y) => change({ offsetX: x, offsetY: y })}
                  onRemembered={offsetRemembered}
                />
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
              turnBy={turnBy}
              page={previewPage}
              index={shown}
              count={sheetCount}
              marks={marks}
              onTurn={(delta) =>
                setPreviewAt(Math.max(0, Math.min(sheetCount - 1, shown + delta)) * perSheet)
              }
            />
            {hiddenCount > 0 ? (
              <p className="mg-print-hidden">{format(t.print.hiddenObjects, { n: hiddenCount })}</p>
            ) : null}
            {noPrintCount > 0 ? (
              <p className="mg-print-hidden">
                {format(t.print.noPrintObjects, { n: noPrintCount })}
              </p>
            ) : null}
            {barcodes !== null ? (
              <div
                className="mg-print-check"
                role="group"
                aria-label={t.barcodeCheck.title}
                aria-busy={!barcodes.finished}
              >
                <p className={`mg-print-check-headline${issues.length > 0 ? ' has-issues' : ''}`}>
                  {checkHeadline(barcodes.done, barcodes.total, barcodes.summary)}
                </p>
                {issues.length > 0 ? (
                  <BarcodeIssueList issues={issues} selected={selectedKey} onSelect={selectIssue} />
                ) : null}
              </div>
            ) : null}
          </div>
        </div>
        {shownProblem ? (
          <p className="mg-template-error" role="alert">
            {shownProblem}
          </p>
        ) : null}
        {/* 点“打印”时条码有问题或者还没查完：确认条盖在“取消”“打印”那一排上（那一排藏起来），对话框的大小不变 */}
        <div className="mg-print-bottom">
          <footer
            className={`mg-dialog-actions mg-template-actions mg-print-actions${confirmOpen ? ' is-covered' : ''}`}
          >
            <span className="mg-print-background">{t.print.background}</span>
            <button type="button" disabled={busy} onClick={onClose}>
              {t.print.cancel}
            </button>
            <button ref={startButton} type="submit" className="mg-primary" disabled={!canPrint}>
              {t.print.start}
            </button>
          </footer>
          {confirmText !== null ? (
            <div
              className="mg-print-confirm"
              role="alertdialog"
              aria-label={t.barcodeCheck.confirmTitle}
              aria-describedby={`${ids}-confirm`}
            >
              <p id={`${ids}-confirm`}>{confirmText}</p>
              <button type="button" disabled={busy} onClick={() => void startPrinting(true)}>
                {t.barcodeCheck.printAnyway}
              </button>
              <button
                type="button"
                className="mg-primary"
                ref={backButton}
                disabled={busy}
                onClick={backToSettings}
              >
                {t.barcodeCheck.back}
              </button>
            </div>
          ) : null}
        </div>
      </form>
    </dialog>
  );
}
