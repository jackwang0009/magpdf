import { useEffect, useId, useRef, useState } from 'react';
import { IMPOSE_MAX_COPIES, IMPOSE_MAX_SIDE } from '@magpdf/protocol';
import { describeError } from '../engine/transport';
import { format, t } from '../i18n';
import type { WorkspaceStorage } from '../workspace/workspaces';
import type { ImposeHost } from './editorHost';
import { ImposeDiagram } from './ImposeDiagram';
import { cellMmLabel, cellProblem, cellSize, checkImpose, rangeProblem } from './imposeLayout';
import { loadImposePrefs, saveImposePrefs } from './imposePrefs';
import type { ImposePreset } from './imposePrefs';
import { DeletePresetDialog, SavePresetDialog } from './ImposePresetDialogs';
import {
  BUILTIN_PRESETS,
  IMPOSE_PAPERS,
  applyGeometry,
  chooseOrientation,
  choosePaper,
  editPaperSide,
  geometryOf,
  layoutOf,
  sameGeometry,
} from './imposeSettings';
import type { ImposeFields, ImposeMode, ImposePaper } from './imposeSettings';
import { parsePageList, resolveRange } from './printRange';
import type { PageSize } from './splitGrid';
import { TemplateDialog } from './TemplateDialog';

/** 缩略图按这么大的框取（像素）：比示意图里最大的格子清楚一点。 */
const THUMBNAIL_SIZE = 480;

type Range = 'all' | 'selected' | 'custom';

export interface ImposeDialogProps {
  readonly impose: ImposeHost;
  readonly documentId: string;
  /** 打开时每一页显示的宽高（pt），按页序号 */
  readonly pageSizes: readonly PageSize[];
  /** 页面面板里选中的页（页序号，从小到大）；不超过一页时没有“选中的页” */
  readonly selectedPages: readonly number[];
  /** 记上次用的设置和自己存的预设 */
  readonly storage: WorkspaceStorage | null;
  /** 第 `page` 页画进 `width` × `height` 像素的框里（示意图里的第一页用） */
  readonly thumbnail?: (page: number, width: number, height: number) => Promise<string | null>;
  readonly onClose: () => void;
}

/**
 * 拼版（《交互设计》6.18）：左边是第一张纸的示意图，右边从上到下是范围、预设、纸张、行列和页边距、每页怎么放、排
 * 多少、边框和批注；下面一行是结论（几页排成几张纸），拼不了时换成原因，“拼版”按钮点不了。开始以后对话框关掉，
 * 进度在状态栏。关掉对话框时记下设置（范围不记），下次打开还在。
 */
export function ImposeDialog({
  impose,
  documentId,
  pageSizes,
  selectedPages,
  storage,
  thumbnail,
  onClose,
}: ImposeDialogProps) {
  const ids = useId();
  const [saved] = useState(() => loadImposePrefs(storage));
  const [fields, setFields] = useState(saved.last);
  const [presets, setPresets] = useState<readonly ImposePreset[]>(saved.presets);
  /** 最后一次选的预设；数改过了就不算数 */
  const [chosen, setChosen] = useState<string | null>(null);
  const hasSelection = selectedPages.length > 1;
  const [range, setRange] = useState<Range>(hasSelection ? 'selected' : 'all');
  const [rangeText, setRangeText] = useState('');
  const [asking, setAsking] = useState<'save' | 'delete' | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const saveButton = useRef<HTMLButtonElement>(null);
  const deleteButton = useRef<HTMLButtonElement>(null);
  const presetSelect = useRef<HTMLSelectElement>(null);

  const pageCount = pageSizes.length;
  const wanted =
    range === 'custom'
      ? parsePageList(rangeText, pageCount, t.impose.rangeEmpty)
      : resolveRange(range, '', { pageCount, currentPage: 0, selected: selectedPages });
  const pages = wanted.ok ? wanted.pages : [];
  const sizes = pages.flatMap((page) => pageSizes[page] ?? []);
  const layout = layoutOf(fields);
  const check = wanted.ok ? checkImpose(layout, sizes) : null;
  const problem = !wanted.ok ? wanted.problem : check?.ok ? null : (check?.message ?? null);
  const ranges = rangeProblem(layout);
  const presetBlocked = (ranges ?? cellProblem(layout))?.message ?? null;

  const options = [
    ...BUILTIN_PRESETS.map((preset) => ({
      key: `builtin:${preset.id}`,
      geometry: preset.geometry,
    })),
    ...presets.map((preset) => ({ key: `user:${preset.name}`, geometry: preset.geometry })),
  ];
  const holds = options.filter((option) => sameGeometry(fields, option.geometry));
  // 选过的那个还对得上就显示它（两个预设一样时认选过的）；否则显示对得上的第一个
  const shownPreset =
    holds.find((option) => option.key === chosen)?.key ?? holds[0]?.key ?? 'custom';
  const shownUser = presets.find((preset) => `user:${preset.name}` === shownPreset);

  // 第一页的缩略图：换了范围、第一页变了才重新取
  const first = pages[0];
  const [drawn, setDrawn] = useState<{ page: number; url: string | null } | null>(null);
  useEffect(() => {
    if (!thumbnail || first === undefined) return undefined;
    let cancelled = false;
    thumbnail(first, THUMBNAIL_SIZE, THUMBNAIL_SIZE)
      .then((url) => {
        if (!cancelled) setDrawn({ page: first, url });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [thumbnail, first]);
  const image = drawn && drawn.page === first ? drawn.url : null;

  const change = (patch: Partial<ImposeFields>) => {
    setFields((before) => ({ ...before, ...patch }));
    setFailure(null);
  };
  const update = (next: (before: ImposeFields) => ImposeFields) => {
    setFields(next);
    setFailure(null);
  };

  function close() {
    saveImposePrefs(storage, { last: fields, presets });
    onClose();
  }

  async function start() {
    if (!check?.ok || busy) return;
    setBusy(true);
    setFailure(null);
    try {
      await impose.start(documentId, pages, layout);
      close();
    } catch (error) {
      setFailure(describeError(error));
      setBusy(false);
    }
  }

  function choosePreset(key: string) {
    const option = options.find((item) => item.key === key);
    if (!option) return;
    update((before) => applyGeometry(before, option.geometry));
    setChosen(key);
  }

  function keepPresets(next: readonly ImposePreset[]) {
    setPresets(next);
    saveImposePrefs(storage, { last: fields, presets: next });
  }

  function savePreset(name: string) {
    const geometry = geometryOf(fields);
    if (!geometry) return;
    const preset = { name, geometry };
    keepPresets(
      presets.some((item) => item.name === name)
        ? presets.map((item) => (item.name === name ? preset : item))
        : [...presets, preset],
    );
    setChosen(`user:${name}`);
    closeAsking(saveButton);
  }

  function deletePreset(name: string) {
    keepPresets(presets.filter((item) => item.name !== name));
    setChosen(null);
    // “删除预设”按钮跟着没了，焦点放到下拉框上
    closeAsking(presetSelect);
  }

  /** 关掉小对话框，焦点放回原来的地方。 */
  function closeAsking(target: { readonly current: HTMLElement | null }) {
    setAsking(null);
    queueMicrotask(() => target.current?.focus());
  }

  const radio = (name: string, checked: boolean, text: string, onChoose: () => void) => (
    <label className="mg-impose-option">
      <input
        type="radio"
        name={`${ids}-${name}`}
        checked={checked}
        disabled={busy}
        onChange={onChoose}
      />
      <span>{text}</span>
    </label>
  );
  const checkbox = (key: 'rotate' | 'borders' | 'annotations', text: string) => (
    <label className="mg-impose-option">
      <input
        type="checkbox"
        checked={fields[key]}
        disabled={busy}
        onChange={(event) => change({ [key]: event.currentTarget.checked })}
      />
      <span>{text}</span>
    </label>
  );
  type Numeric = 'cols' | 'rows' | 'top' | 'right' | 'bottom' | 'left' | 'gapX' | 'gapY';
  const number = (key: Numeric, text: string, max?: number) => (
    <label className="mg-impose-field">
      <span>{text}</span>
      <input
        type="number"
        min={max === undefined ? 0 : 1}
        {...(max === undefined ? { step: 0.1 } : { max, step: 1 })}
        value={fields[key]}
        disabled={busy}
        onChange={(event) => change({ [key]: event.currentTarget.value })}
      />
    </label>
  );
  const side = (key: 'width' | 'height', text: string) => (
    <label className="mg-impose-field">
      <span>{text}</span>
      <input
        type="number"
        min={0}
        step={0.1}
        value={fields[key]}
        disabled={busy}
        onChange={(event) => {
          const value = event.currentTarget.value;
          update((before) => editPaperSide(before, key, value));
        }}
      />
    </label>
  );
  const paperName = (paper: ImposePaper) =>
    paper === 'custom' ? t.impose.paperCustom : t.paperNames[paper];
  const amount = (mode: ImposeMode, text: string) =>
    radio('amount', fields.mode === mode, text, () => change({ mode }));

  return (
    <TemplateDialog title={t.impose.title} busy={busy} close={close} className="mg-impose-dialog">
      <form
        className="mg-impose-form"
        onSubmit={(event) => {
          event.preventDefault();
          void start();
        }}
      >
        <div className="mg-impose-body">
          <ImposeDiagram layout={layout} pages={pages} sizes={sizes} check={check} image={image} />
          <div className="mg-impose-settings">
            <fieldset>
              <legend>{t.impose.range}</legend>
              <div className="mg-impose-row">
                {radio('range', range === 'all', format(t.impose.rangeAll, { n: pageCount }), () =>
                  setRange('all'),
                )}
                {hasSelection
                  ? radio(
                      'range',
                      range === 'selected',
                      format(t.impose.rangeSelected, { n: selectedPages.length }),
                      () => setRange('selected'),
                    )
                  : null}
                <span className="mg-impose-range">
                  {radio('range', range === 'custom', t.impose.rangeCustom, () =>
                    setRange('custom'),
                  )}
                  <input
                    type="text"
                    aria-label={t.impose.rangeInput}
                    placeholder={t.impose.rangePlaceholder}
                    value={rangeText}
                    disabled={busy}
                    onChange={(event) => {
                      setRangeText(event.currentTarget.value);
                      setRange('custom');
                    }}
                  />
                </span>
              </div>
            </fieldset>
            <fieldset>
              <legend>{t.impose.preset}</legend>
              <div className="mg-impose-row">
                <select
                  ref={presetSelect}
                  aria-label={t.impose.preset}
                  value={shownPreset}
                  disabled={busy}
                  onChange={(event) => choosePreset(event.currentTarget.value)}
                >
                  <optgroup label={t.impose.builtinGroup}>
                    {BUILTIN_PRESETS.map((preset) => (
                      <option key={preset.id} value={`builtin:${preset.id}`}>
                        {preset.name}
                      </option>
                    ))}
                  </optgroup>
                  {presets.length > 0 ? (
                    <optgroup label={t.impose.userGroup}>
                      {presets.map((preset) => (
                        <option key={preset.name} value={`user:${preset.name}`}>
                          {preset.name}
                        </option>
                      ))}
                    </optgroup>
                  ) : null}
                  {shownPreset === 'custom' ? (
                    <option value="custom">{t.impose.customPreset}</option>
                  ) : null}
                </select>
                <button
                  ref={saveButton}
                  type="button"
                  className="mg-dialog-button"
                  disabled={busy || presetBlocked !== null}
                  title={presetBlocked ?? (busy ? t.impose.busy : undefined)}
                  onClick={() => setAsking('save')}
                >
                  {t.impose.savePreset}
                </button>
                {shownUser ? (
                  <button
                    ref={deleteButton}
                    type="button"
                    className="mg-dialog-button"
                    disabled={busy}
                    title={busy ? t.impose.busy : undefined}
                    onClick={() => setAsking('delete')}
                  >
                    {t.impose.deletePreset}
                  </button>
                ) : null}
              </div>
            </fieldset>
            <fieldset>
              <legend>{t.impose.paper}</legend>
              <div className="mg-impose-row">
                <select
                  aria-label={t.impose.paper}
                  value={fields.paper}
                  disabled={busy}
                  onChange={(event) => {
                    const paper = event.currentTarget.value as ImposePaper;
                    update((before) => choosePaper(before, paper));
                  }}
                >
                  {IMPOSE_PAPERS.map((paper) => (
                    <option key={paper} value={paper}>
                      {paperName(paper)}
                    </option>
                  ))}
                </select>
                <span className="mg-impose-row" role="radiogroup" aria-label={t.impose.orientation}>
                  {radio('orientation', !fields.landscape, t.impose.portrait, () =>
                    update((before) => chooseOrientation(before, false)),
                  )}
                  {radio('orientation', fields.landscape, t.impose.landscape, () =>
                    update((before) => chooseOrientation(before, true)),
                  )}
                </span>
              </div>
              {fields.paper === 'custom' ? (
                <div className="mg-impose-row">
                  {side('width', t.impose.paperWidth)}
                  {side('height', t.impose.paperHeight)}
                </div>
              ) : null}
            </fieldset>
            <div className="mg-impose-pair">
              <fieldset>
                <legend>{t.impose.grid}</legend>
                <div className="mg-impose-row">
                  {number('cols', t.impose.cols, IMPOSE_MAX_SIDE)}
                  {number('rows', t.impose.rows, IMPOSE_MAX_SIDE)}
                </div>
              </fieldset>
              <fieldset>
                <legend>{t.impose.gaps}</legend>
                <div className="mg-impose-row">
                  {number('gapX', t.impose.gapX)}
                  {number('gapY', t.impose.gapY)}
                </div>
              </fieldset>
            </div>
            <fieldset>
              <legend>{t.impose.margins}</legend>
              <div className="mg-impose-row">
                {number('top', t.impose.top)}
                {number('right', t.impose.right)}
                {number('bottom', t.impose.bottom)}
                {number('left', t.impose.left)}
              </div>
            </fieldset>
            {ranges === null ? (
              <p className="mg-impose-cell-size">
                {format(t.impose.cellSize, {
                  w: cellMmLabel(cellSize(layout).width),
                  h: cellMmLabel(cellSize(layout).height),
                })}
              </p>
            ) : null}
            <fieldset>
              <legend>{t.impose.placing}</legend>
              <div className="mg-impose-row">
                {radio('scale', fields.scale === 'actual', t.impose.actual, () =>
                  change({ scale: 'actual' }),
                )}
                {radio('scale', fields.scale === 'fit', t.impose.fit, () =>
                  change({ scale: 'fit' }),
                )}
                {checkbox('rotate', t.impose.rotate)}
              </div>
            </fieldset>
            <fieldset>
              <legend>{t.impose.amount}</legend>
              <div className="mg-impose-row">
                {amount('once', t.impose.once)}
                <span className="mg-impose-inline">
                  {amount('copies', t.impose.repeatBefore)}
                  <input
                    type="number"
                    className="mg-impose-copies"
                    aria-label={t.impose.copiesInput}
                    min={1}
                    max={IMPOSE_MAX_COPIES}
                    step={1}
                    value={fields.copies}
                    disabled={busy}
                    onChange={(event) =>
                      change({ mode: 'copies', copies: event.currentTarget.value })
                    }
                  />
                  <span>{t.impose.repeatAfter}</span>
                </span>
                {amount('fill', t.impose.fill)}
              </div>
              {/* 铺满时每格是同一页，从第几格开始、顺序都用不上 */}
              {fields.mode === 'fill' ? null : (
                <div className="mg-impose-row">
                  <label className="mg-impose-inline">
                    <span>{t.impose.start}</span>
                    <input
                      type="number"
                      className="mg-impose-start"
                      min={1}
                      step={1}
                      value={fields.start}
                      disabled={busy}
                      onChange={(event) => change({ start: event.currentTarget.value })}
                    />
                  </label>
                  <span className="mg-impose-inline" role="radiogroup" aria-label={t.impose.order}>
                    <span>{t.impose.order}</span>
                    {radio('order', fields.order === 'across', t.impose.across, () =>
                      change({ order: 'across' }),
                    )}
                    {radio('order', fields.order === 'down', t.impose.down, () =>
                      change({ order: 'down' }),
                    )}
                  </span>
                </div>
              )}
            </fieldset>
            <div className="mg-impose-extras">
              {checkbox('borders', t.impose.borders)}
              {checkbox('annotations', t.impose.annotations)}
            </div>
          </div>
        </div>
        <div className="mg-impose-result">
          {problem !== null ? (
            <p className="mg-template-error" role="alert">
              {problem}
            </p>
          ) : check?.ok ? (
            <p className="mg-dialog-meta" role="status">
              {format(t.impose.summary, {
                n: pages.length,
                sheets: check.sheets,
                per: check.perSheet,
              })}
            </p>
          ) : null}
          {check?.ok && check.shrink !== null ? (
            <p className="mg-impose-warning" role="status">
              {format(t.impose.shrink, { percent: Math.floor(check.shrink * 100 + 1e-6) })}
            </p>
          ) : null}
          {failure ? (
            <p className="mg-template-error" role="alert">
              {failure}
            </p>
          ) : null}
        </div>
        <footer className="mg-dialog-actions mg-template-actions">
          <button
            type="button"
            disabled={busy}
            title={busy ? t.impose.busy : undefined}
            onClick={close}
          >
            {t.impose.cancel}
          </button>
          <button
            type="submit"
            className="mg-primary"
            disabled={problem !== null || busy}
            title={problem ?? (busy ? t.impose.busy : undefined)}
          >
            {t.impose.submit}
          </button>
        </footer>
      </form>
      {asking === 'save' ? (
        <SavePresetDialog
          names={presets.map((preset) => preset.name)}
          onSave={savePreset}
          onClose={() => closeAsking(saveButton)}
        />
      ) : null}
      {asking === 'delete' && shownUser ? (
        <DeletePresetDialog
          name={shownUser.name}
          onDelete={() => deletePreset(shownUser.name)}
          onClose={() => closeAsking(deleteButton)}
        />
      ) : null}
    </TemplateDialog>
  );
}
