import { useEffect, useMemo } from 'react';
import { parseAmount, sumAmounts, writeSum } from '../document/amounts';
import type { AmountTotal } from '../document/amounts';
import { annotKindName } from '../document/annots';
import { componentName } from '../document/components';
import { fillSummary } from '../document/fillFields';
import { selectedGroup } from '../document/groups';
import { autoOcrDone } from '../document/ocr';
import type { PageSnapshot } from '../document/types';
import { jobWords } from '../engine/jobWords';
import { format, t } from '../i18n';
import { selectedAnnots } from '../store/annots';
import { activeDocument, useEditorStore } from '../store/editorStore';
import type { DocumentState } from '../store/editorStore';
import { fixed, fromPt, lengthNumber } from '../units';
import { formatMs } from '../canvas/frameStats';
import { copyDocumentText } from './copyText';
import { useEditorHost } from './editorHost';
import { useShellCommands } from './shellContext';
import { pageKey, useTextNames, useTextNamesCurrent } from './textNames';

/** 状态栏上的结果提示至少留多久（ms）。 */
const STATUS_MESSAGE_MS = 4000;
/** 长的提示按字数多留一会儿：每个字这么久（ms），最多 [`STATUS_MESSAGE_MAX_MS`]。 */
const STATUS_MESSAGE_MS_PER_CHAR = 150;
const STATUS_MESSAGE_MAX_MS = 10000;

/**
 * 这句提示留多久：短的 4 秒，长的（比如从模板新建之后那句 40 多个字的）按字数加长，来得及读完；后面带按钮的
 * （“打开文件夹”）按最长的留，来得及点。
 */
export function statusMessageMs(text: string, withAction = false): number {
  if (withAction) return STATUS_MESSAGE_MAX_MS;
  const byLength = Array.from(text).length * STATUS_MESSAGE_MS_PER_CHAR;
  return Math.min(STATUS_MESSAGE_MAX_MS, Math.max(STATUS_MESSAGE_MS, byLength));
}

/** 单位不一样时最多列几个 */
const MAX_LISTED_UNITS = 3;

/**
 * “已选 n 个对象”后面的合计：当前页上选中两个以上写着数的文字对象时，写合计（点一下复制）、个数和平均；单位不
 * 一样时只说有哪几种单位。认出合计时把是哪几个数记进仓库，两个面板的“填入合计”用。不是数的对象（标题、编码、
 * 图片）不算。
 * `off`：选中的是编组、批注，或者正在放组件。
 */
function SelectionSum({
  doc,
  page,
  off,
}: {
  readonly doc: DocumentState;
  readonly page: PageSnapshot;
  readonly off: boolean;
}) {
  const host = useEditorHost();
  const documentId = doc.snapshot.id;
  const editor = host?.documentEditor(documentId);
  const texts = useMemo(() => {
    const wanted = new Set(doc.selection);
    return page.objects.filter((object) => object.type === 'text' && wanted.has(object.id));
  }, [page, doc.selection]);
  // 只选了一个文字对象的时候不问引擎
  const active = !off && texts.length >= 2;
  const textOf = useTextNames(doc, page, editor, active);
  // 版本变了、名字还没读回来的时候手上是旧的字：合计先不露出来，也不记
  const current = useTextNamesCurrent(doc, page, editor, active);
  const found = useMemo(() => {
    if (!active) return [];
    return texts.flatMap((object) => {
      const amount = parseAmount(textOf(object) ?? '');
      return amount ? [{ id: object.id, amount }] : [];
    });
  }, [active, texts, textOf]);
  const sum = useMemo(() => sumAmounts(found.map(({ amount }) => amount)), [found]);
  const setLastSum = useEditorStore((s) => s.setLastSum);
  // 记下认出来的是哪几个数（不记合计的值）：面板的“填入合计”要用时按它们那时的字现算
  useEffect(() => {
    if (current && sum?.kind === 'total') {
      setLastSum(documentId, { page: pageKey(page), ids: found.map(({ id }) => id) });
    }
  }, [current, sum, found, page, documentId, setLastSum]);

  if (!sum) return null;
  const hidden = current ? '' : ' mg-status-stale';
  let content;
  if (sum.kind === 'mixedUnits') {
    const listed = sum.units
      .slice(0, MAX_LISTED_UNITS)
      .map((unit) => unit || t.status.noUnit)
      .join('、');
    const units =
      sum.units.length > MAX_LISTED_UNITS ? format(t.status.moreUnits, { units: listed }) : listed;
    const text = format(t.status.sumMixedUnits, { units });
    content = <span title={text}>{text}</span>;
  } else {
    const copy = (total: AmountTotal) => {
      const text = writeSum(total, total.total);
      copyDocumentText(
        documentId,
        text,
        { objects: found.map(({ id }) => id) },
        { done: format(t.status.sumCopied, { sum: text }), failed: t.status.sumCopyFailed },
      );
    };
    const rest = [
      format(t.status.sumCount, { n: sum.count }),
      format(t.status.sumAverage, { avg: writeSum(sum, sum.average) }),
    ].join(' · ');
    content = (
      <>
        <button
          type="button"
          className="mg-status-btn mg-status-total"
          title={t.status.sumCopyHint}
          onClick={() => copy(sum)}
        >
          {format(t.status.sum, { sum: writeSum(sum, sum.total) })}
        </button>
        {/* 只为念出来、复制出去时两段之间有空格：弹性布局里只有空白的文字不占地方，间距不变 */}{' '}
        <span title={rest}>{`· ${rest}`}</span>
      </>
    );
  }
  return (
    <>
      <span className={`mg-status-sep${hidden}`} />
      <span className={`mg-status-sum${hidden}`}>{content}</span>
    </>
  );
}

/**
 * 状态栏 22px：页码、页面尺寸、光标坐标（按偏好设置的单位）、选区数量（选中几个数时接着写合计）。开发版（`devTools`）
 * 另有帧时间开关和性能基准两个按钮。
 */
export function StatusBar({ devTools = false }: { readonly devTools?: boolean }) {
  const commands = useShellCommands();
  const doc = useEditorStore(activeDocument);
  const pointer = useEditorStore((s) => s.pointer);
  const unit = useEditorStore((s) => s.settings.unit);
  const showFrameStats = useEditorStore((s) => s.showFrameStats);
  const stats = useEditorStore((s) => s.frameStats);
  const running = useEditorStore((s) => s.benchmarkRunning);
  const placing = useEditorStore((s) => s.placing);
  const statusMessage = useEditorStore((s) => s.statusMessage);
  const runningJob = useEditorStore((s) => s.runningJob);
  const host = useEditorHost();
  const setStatusMessage = useEditorStore((s) => s.setStatusMessage);
  // 结果提示（“已保存”）留几秒就消失
  useEffect(() => {
    if (!statusMessage) return undefined;
    const { text, action } = statusMessage;
    const ms = statusMessageMs(text, action !== undefined);
    const timer = setTimeout(() => setStatusMessage(null), ms);
    return () => clearTimeout(timer);
  }, [statusMessage, setStatusMessage]);

  const pageIndex = doc?.currentPage ?? 0;
  const page = doc?.snapshot.pages[pageIndex];
  // 套打文档：填了几项、几项放不下
  const pages = doc?.snapshot.pages;
  const fill = useMemo(() => (pages ? fillSummary(pages) : null), [pages]);
  const selected = doc?.selection ?? [];
  const wanted = new Set(selected);
  const objects = page?.objects.filter((o) => wanted.has(o.id)) ?? [];
  const group = pages ? selectedGroup(pages, selected) : undefined;

  let selectionText = '';
  if (group && group.page === pageIndex) {
    selectionText = format(t.status.selectionGroup, { n: group.count });
  } else if (objects.length === 1) {
    const object = objects[0]!;
    if (object.type === 'component' && object.componentKind) {
      selectionText = format(t.status.selectionOneComponent, {
        kind: t.componentKinds[object.componentKind],
      });
    } else if (object.component) {
      selectionText = format(t.status.selectionOneComponent, {
        kind: componentName(object.component.kind),
      });
    } else {
      selectionText = format(t.status.selectionOne, { type: t.objectTypes[object.type] });
    }
  } else if (objects.length > 1) {
    selectionText = format(t.status.selectionMany, { n: objects.length });
  }
  // 后台自动识别扫描页还没做完时，状态栏上留一个进度（识别面板可能没开着）
  const auto = doc?.ocrAuto;
  const autoDone = auto ? autoOcrDone(auto, doc.ocr) : 0;
  const autoText =
    auto && auto.scanPages.length > 0 && (!auto.checked || autoDone < auto.scanPages.length)
      ? format(auto.paused ? t.ocr.statusPaused : t.ocr.statusRunning, {
          done: autoDone,
          total: auto.scanPages.length,
        })
      : '';

  const annots = selectedAnnots(doc);
  if (annots) {
    const [only] = annots.annots;
    selectionText =
      only && annots.annots.length === 1
        ? format(t.annots.selectedOne, { kind: annotKindName(only) })
        : format(t.annots.selectedMany, { n: annots.annots.length });
  }

  if (placing) {
    selectionText = format(t.components.placing, {
      name: typeof placing === 'string' ? componentName(placing) : t.components.items[placing.kind],
    });
  }

  return (
    <footer className="mg-status">
      <span className="mg-status-zoom">
        {doc
          ? `${(doc.view.zoom * 100).toFixed(Math.round(doc.view.zoom * 100) === doc.view.zoom * 100 ? 0 : 1)}%`
          : '—'}
      </span>
      <span className="mg-status-sep" />
      <span>
        {doc && page
          ? `${format(t.status.page, { n: pageIndex + 1, total: doc.snapshot.pages.length })}  ·  ${format(
              t.status.pageSize,
              {
                w: fixed(fromPt(page.width, unit), 0),
                h: fixed(fromPt(page.height, unit), 0),
                unit,
              },
            )}`
          : t.documents.none}
      </span>
      {fill ? (
        <>
          <span className="mg-status-sep" />
          <span className="mg-status-fill">
            {format(t.status.fillCount, { filled: fill.filled, total: fill.total })}
            {fill.overflow > 0 ? format(t.status.fillOverflow, { n: fill.overflow }) : ''}
          </span>
        </>
      ) : null}
      <span className="mg-status-grow" />
      {statusMessage ? (
        <span
          className={`mg-status-message${statusMessage.tone === 'warning' ? ' is-warning' : ''}`}
          role="status"
          title={statusMessage.text}
        >
          {statusMessage.text}
        </span>
      ) : null}
      {statusMessage?.action ? (
        <button
          type="button"
          className="mg-status-btn mg-status-action"
          onClick={statusMessage.action.run}
        >
          {statusMessage.action.label}
        </button>
      ) : null}
      {autoText ? <span className="mg-status-ocr">{autoText}</span> : null}
      {runningJob ? (
        <span className="mg-status-batch" role="status">
          {format(jobWords(runningJob.kind).running, {
            done: runningJob.done,
            total: runningJob.total,
          })}
          {host?.cancelJob ? (
            <button
              type="button"
              className="mg-status-btn"
              onClick={() => host.cancelJob?.(runningJob.jobId)}
            >
              {t.batch.stop}
            </button>
          ) : null}
        </span>
      ) : null}
      {/* 一直在（空着时只给读屏，不占地方）：选中了什么，读屏软件念得到 */}
      <span className={selectionText ? undefined : 'mg-visually-hidden'} aria-live="polite">
        {selectionText}
      </span>
      {doc && page ? (
        <SelectionSum
          doc={doc}
          page={page}
          off={placing !== null || annots !== null || group?.page === pageIndex}
        />
      ) : null}
      {pointer ? (
        <span className="mg-status-pointer">
          {format(t.status.pointer, {
            x: lengthNumber(pointer.x, unit),
            y: lengthNumber(pointer.y, unit),
            unit,
          })}
        </span>
      ) : null}
      {devTools ? (
        <>
          <button
            type="button"
            className={`mg-status-btn${showFrameStats ? ' mg-on' : ''}`}
            onClick={() => commands.toggleFrameStats()}
            title={t.menuItems.frameStats}
          >
            {running
              ? t.status.benchmarkRunning
              : stats
                ? format(t.status.frameStats, {
                    p50: formatMs(stats.intervalP50),
                    p95: formatMs(stats.intervalP95),
                    work95: formatMs(stats.workP95),
                    n: stats.samples,
                  })
                : t.status.frameStatsOff}
          </button>
          <button type="button" className="mg-status-btn" onClick={() => commands.runBenchmark()}>
            {t.menuItems.benchmark}
          </button>
        </>
      ) : null}
    </footer>
  );
}
