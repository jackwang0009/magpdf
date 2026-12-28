import { MAX_IMAGE_FILE_BYTES } from '@magpdf/protocol';
import { Icon, IconButton } from '@magpdf/ui';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { canvasRegistry } from '../../canvas/canvasController';
import type { ImageDropTarget } from '../../canvas/canvasController';
import { componentPreviewsOf } from '../../canvas/componentPreviews';
import { isPlaceable } from '../../document/components';
import type { ComponentCategory, RecentComponentId } from '../../document/componentUse';
import { IMAGE_FILE_ACCEPT } from '../../document/imageFile';
import type { ImageKind } from '../../document/types';
import { format, t } from '../../i18n';
import { activeDocument, editorStore, useEditorStore } from '../../store/editorStore';
import { mayAddSomewhere } from '../../store/pageAccess';
import { useEditorHost } from '../editorHost';
import { SeamSealDialog } from '../SeamSealDialog';
import { useShellCommands } from '../shellContext';
import { ComponentCell, ComponentHoverProvider } from './ComponentHoverCard';
import { ComponentPreview } from './ComponentPreview';
import type { ComponentId } from './ComponentPreview';
import { pressCard } from './componentCarry';
import { componentMatches } from './componentSearch';
import { PanelFrame, PanelSearch } from './PanelFrame';
import { StampLibraryDialog } from './StampLibraryDialog';

/** 固定的分类。“最近使用”排在它们前面，是真的用过的那几个（store 里记着），一个都没用过时不显示。 */
const CATEGORIES: readonly {
  id: Exclude<ComponentCategory, 'recent'>;
  items: readonly ComponentId[];
}[] = [
  { id: 'basic', items: ['text', 'date', 'serial', 'checkbox', 'image', 'line', 'rect'] },
  {
    id: 'barcode',
    items: ['code128', 'qr', 'gs1128', 'code39', 'ean13', 'upca', 'itf14', 'datamatrix', 'pdf417'],
  },
  { id: 'stamp', items: ['seal', 'signature', 'textstamp', 'seamseal'] },
  { id: 'freight', items: ['container', 'blno', 'awb', 'amountwords'] },
  // “标志”分类（储运标志等）等有了素材再加在这里，名字是 `components.categories.marks`
];

/** 搜索时平铺的结果列表里的组件：各个分类里的，同一个只出现一次，按分类里先出现的先后。 */
const ALL_COMPONENTS: readonly ComponentId[] = [
  ...new Set(CATEGORIES.flatMap(({ items }) => items)),
];

/**
 * “最近使用”现在画哪几个。手里拿着组件（等着点页面放下）、或者正从面板往外拖的时候不重排，免得按钮在鼠标底下
 * 换了位置；放下以后照新的顺序排。
 */
function useShownRecent(dragging: boolean): readonly RecentComponentId[] {
  const recent = useEditorStore((s) => s.recentComponents);
  const holding = useEditorStore((s) => s.placing !== null);
  const [shown, setShown] = useState(recent);
  const frozen = holding || dragging;
  // 渲染时直接改状态：React 马上拿新的重画一遍，不会先把旧顺序画出来
  if (!frozen && shown !== recent) setShown(recent);
  return frozen ? shown : recent;
}

/**
 * 组件面板：分类可展开成缩略图网格或列表。整个面板折叠时显示 32px 图标条。
 * 搜索框里写了字（名称或拼音首字母）时不分类，平铺显示对得上的组件。停在一个组件上出大图（`ComponentHoverCard`）。
 */
export function ComponentsPanel() {
  const view = useEditorStore((s) => s.componentView);
  const setView = useEditorStore((s) => s.setComponentView);
  const mode = useEditorStore((s) => s.componentPanelMode);
  const setMode = useEditorStore((s) => s.setComponentPanelMode);
  const [query, setQuery] = useState('');
  const groupsOpen = useEditorStore((s) => s.componentGroupsOpen);
  const setGroupOpen = useEditorStore((s) => s.setComponentGroupOpen);
  /** 正从面板往外拖着一个组件 */
  const dragging = useEditorStore((s) => s.carrying !== null);
  const holding = useEditorStore((s) => s.placing !== null);
  const recent = useShownRecent(dragging);
  /** 图标条上点了哪个分类：展开以后滚到它那里 */
  const [reveal, setReveal] = useState<ComponentCategory | null>(null);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!reveal || mode !== 'expanded') return;
    const group = list.current?.querySelector(`[data-category="${reveal}"]`);
    const body = group?.closest('.mg-panel-body');
    // 只滚面板自己（scrollIntoView 会连外面裁掉溢出的容器一起挪）
    if (group && body)
      body.scrollTop += group.getBoundingClientRect().top - body.getBoundingClientRect().top;
    setReveal(null);
  }, [reveal, mode]);
  if (mode === 'collapsed') {
    return (
      <ComponentStrip
        onPick={(category) => {
          setQuery('');
          setReveal(category);
        }}
      />
    );
  }
  const searching = query.trim() !== '';
  const found = searching ? ALL_COMPONENTS.filter((id) => componentMatches(id, query)) : [];
  const categories: readonly { id: ComponentCategory; items: readonly ComponentId[] }[] =
    recent.length > 0 ? [{ id: 'recent', items: recent }, ...CATEGORIES] : CATEGORIES;
  return (
    <ComponentHoverProvider blocked={holding || dragging}>
      <PanelFrame
        className="mg-components-panel"
        onKeyDown={(event) => {
          // 焦点在组件面板内时，Tab 和空格交给面板控件。
          if (event.key === 'Tab' || event.key === ' ') event.stopPropagation();
        }}
        toolbar={
          <>
            <PanelSearch
              placeholder={t.components.searchPlaceholder}
              value={query}
              onChange={setQuery}
            />
            <IconButton
              icon="gridView"
              small
              label={t.panelActions.gridView}
              active={view === 'grid'}
              onClick={() => setView('grid')}
            />
            <IconButton
              icon="listView"
              small
              label={t.panelActions.listView}
              active={view === 'list'}
              onClick={() => setView('list')}
            />
            <IconButton
              icon="collapse"
              small
              label={t.panelActions.collapseComponents}
              onClick={() => setMode('collapsed')}
            />
          </>
        }
      >
        {mode !== 'expanded' ? <CollapsedHint /> : null}
        <div ref={list}>
          {searching ? (
            found.length === 0 ? (
              <p className="mg-empty">{t.components.noMatch}</p>
            ) : (
              <ul className="mg-comp-items mg-comp-results" data-view={view}>
                {found.map((item) => (
                  <ComponentItem key={item} id={item} />
                ))}
              </ul>
            )
          ) : (
            categories.map(({ id, items }) => {
              // 第一次都开着；点过的记着
              const open = groupsOpen[id] ?? true;
              return (
                <details key={id} className="mg-comp-group" data-category={id} open={open}>
                  <summary
                    className="mg-comp-heading"
                    onClick={(event) => {
                      // 开合由 store 说了算（要记到本机），不让 details 自己切
                      event.preventDefault();
                      setGroupOpen(id, !open);
                    }}
                  >
                    <Icon name="caret" size={10} />
                    {t.components.categories[id]}
                    <span className="mg-panel-count mg-comp-count">{items.length}</span>
                  </summary>
                  <ul className="mg-comp-items" data-view={view}>
                    {items.map((item) => (
                      <ComponentItem key={item} id={item} />
                    ))}
                  </ul>
                  {id === 'stamp' ? <StampLibraryButton /> : null}
                </details>
              );
            })
          )}
        </div>
      </PanelFrame>
    </ComponentHoverProvider>
  );
}

/** 一个组件的格子：图片、印章、签名选图再放；骑缝章开对话框；线条、矩形用形状工具画；别的是生成型组件。 */
function ComponentItem({ id }: { readonly id: ComponentId }) {
  if (isImageKind(id)) return <ImageButton kind={id} />;
  if (id === 'seamseal') return <SeamSealButton />;
  if (id === 'line' || id === 'rect') return <ShapeButton shape={id} />;
  return <ComponentButton id={id} />;
}

/**
 * 线条、矩形：点了换到形状工具的对应形状（在页面上拖着画）；也能拖到页面上，按默认尺寸放。画出来的是普通路径，
 * 不是组件。
 */
function ShapeButton({ shape }: { readonly shape: 'line' | 'rect' }) {
  const documentId = useEditorStore((s) => s.activeDocumentId);
  const active = useEditorStore((s) => s.activeTool === 'shape' && s.shapeSettings.shape === shape);
  const host = useEditorHost();
  const name = t.components.items[shape];
  // 模拟文档画不了形状
  const enabled = Boolean(documentId && host?.documentEditor(documentId)?.insertShape);
  const hint = format(enabled ? t.components.shapeHint : t.components.imageNeedsPdf, { name });
  return (
    <ComponentCell id={shape} hint={hint}>
      {(describedBy) => (
        <button
          type="button"
          className={`mg-comp-item${enabled ? ' mg-comp-draggable' : ''}${active ? ' mg-on' : ''}`}
          aria-describedby={describedBy}
          disabled={!enabled}
          aria-pressed={active}
          onPointerDown={(event) => pressCard(event, editorStore, { type: 'shape', shape })}
          onClick={() => {
            const pick = () => {
              const state = editorStore.getState();
              state.setPlacing(null);
              state.setShapeSettings({ shape });
              state.setTool('shape');
            };
            // 哪一页都画不上的不换到形状工具；不许修改的先要权限密码，输对了接着换
            if (mayAddSomewhere(editorStore, documentId, pick)) pick();
          }}
        >
          <ComponentPreview id={shape} />
          <span className="mg-comp-name">{name}</span>
        </button>
      )}
    </ComponentCell>
  );
}

/** 生成型组件可点击选中后再置入，也可从面板拖到页面。 */
function ComponentButton({ id }: { readonly id: ComponentId }) {
  const documentId = useEditorStore((s) => s.activeDocumentId);
  const placing = useEditorStore((s) => s.placing);
  const setPlacing = useEditorStore((s) => s.setPlacing);
  const host = useEditorHost();
  const name = t.components.items[id];
  const kind = isPlaceable(id) ? id : null;
  const previews = componentPreviewsOf(host);
  // 停上去、焦点到了就去要预览，拖过去、点了再移到页上时一般已经回来了
  const prefetch = () => {
    if (kind) void previews.load(kind);
  };
  const active = kind !== null && placing === kind;
  const hint = format(kind ? t.components.placeHint : t.components.notYet, { name });
  return (
    <ComponentCell id={id} hint={hint}>
      {(describedBy) => (
        <button
          type="button"
          className={`mg-comp-item${kind ? ' mg-comp-draggable' : ''}${active ? ' mg-on' : ''}`}
          aria-describedby={describedBy}
          disabled={!kind}
          aria-pressed={kind ? active : undefined}
          onPointerEnter={(event) => {
            if (event.buttons === 0) prefetch();
          }}
          onFocus={prefetch}
          onPointerDown={(event) => {
            if (kind) pressCard(event, editorStore, { type: 'component', kind, previews });
          }}
          onClick={() => {
            if (active) {
              setPlacing(null);
              return;
            }
            const pick = () => setPlacing(kind);
            if (mayAddSomewhere(editorStore, documentId, pick)) pick();
          }}
        >
          <ComponentPreview id={id} />
          <span className="mg-comp-name">{name}</span>
        </button>
      )}
    </ComponentCell>
  );
}

function isImageKind(id: ComponentId): id is ImageKind {
  return id === 'image' || id === 'seal' || id === 'signature';
}

function StampLibraryButton() {
  const host = useEditorHost();
  const library = host?.stampLibrary;
  const [open, setOpen] = useState(false);
  if (!library) return null;
  return (
    <>
      <button type="button" className="mg-stamp-library-button" onClick={() => setOpen(true)}>
        {t.stampLibrary.title}
      </button>
      {open
        ? createPortal(
            <StampLibraryDialog library={library} onClose={() => setOpen(false)} />,
            document.body,
          )
        : null}
    </>
  );
}

/**
 * 图片、印章、签名：先挑一张 PNG 或 JPEG，再点页面放下；或者拖到页面上，松手以后再挑，放在松手的地方。印章和签名按
 * 正片叠底盖上去。选好的图片只对当前这份文档有效。
 */
function ImageButton({ kind }: { readonly kind: ImageKind }) {
  const host = useEditorHost();
  const documentId = useEditorStore((s) => s.activeDocumentId);
  const placing = useEditorStore((s) => s.placing);
  const input = useRef<HTMLInputElement>(null);
  /** 拖到页上松了手、等着选的这张图放哪；点卡片选图时是 null */
  const dropped = useRef<ImageDropTarget | null>(null);
  const name = t.components.items[kind];
  const hint = format(t.components.imageHint, { name });
  const enabled = Boolean(documentId && host?.documentEditor(documentId)?.placeImage);
  const active =
    placing !== null &&
    typeof placing !== 'string' &&
    placing.documentId === documentId &&
    placing.kind === kind;
  const pickForDrop = (target: ImageDropTarget) => {
    canvasRegistry.get(target.documentId)?.pickImageAt(target, () => {
      dropped.current = target;
      input.current?.click();
    });
  };
  return (
    <ComponentCell id={kind} hint={enabled ? hint : format(t.components.imageNeedsPdf, { name })}>
      {(describedBy) => (
        <>
          <button
            type="button"
            className={`mg-comp-item${enabled ? ' mg-comp-draggable' : ''}${active ? ' mg-on' : ''}`}
            aria-describedby={describedBy}
            disabled={!enabled}
            aria-pressed={active}
            onPointerDown={(event) =>
              pressCard(event, editorStore, { type: 'image', kind, pick: pickForDrop })
            }
            onClick={() => {
              dropped.current = null;
              if (active) {
                editorStore.getState().setPlacing(null);
                return;
              }
              const pick = () => input.current?.click();
              if (mayAddSomewhere(editorStore, documentId, pick)) pick();
            }}
          >
            <ComponentPreview id={kind} />
            <span className="mg-comp-name">{name}</span>
          </button>
          <input
            ref={input}
            hidden
            type="file"
            accept={IMAGE_FILE_ACCEPT}
            aria-label={hint}
            onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = '';
              const target = dropped.current;
              dropped.current = null;
              const state = editorStore.getState();
              if (!file || !documentId || state.activeDocumentId !== documentId || !enabled) return;
              if (file.size > MAX_IMAGE_FILE_BYTES) {
                state.setStatusMessage(
                  format(t.components.imageTooLarge, { n: MAX_IMAGE_FILE_BYTES / (1024 * 1024) }),
                );
                return;
              }
              if (target) {
                void canvasRegistry.get(target.documentId)?.placeCarriedImage(target, file);
                return;
              }
              state.setPlacing({ documentId, file, kind });
            }}
          />
        </>
      )}
    </ComponentCell>
  );
}

/**
 * 骑缝章：不是点了再点页面放下，点它打开「骑缝章」对话框（盖哪些页、哪一边、多宽、什么位置）。
 * 当前文档不是引擎打开的、宿主不会盖时置灰（和图片、印章按钮一样）；文档只有一页时也置灰，没法跨页。
 */
function SeamSealButton() {
  const host = useEditorHost();
  const documentId = useEditorStore((s) => s.activeDocumentId);
  const pageCount = useEditorStore((s) => activeDocument(s)?.snapshot.pages.length ?? 0);
  /** 对话框开着时是在哪份文档上打开的；没开是 null */
  const [openFor, setOpenFor] = useState<string | null>(null);
  const name = t.components.items.seamseal;
  const supported = Boolean(documentId && host?.documentEditor(documentId)?.placeSeamSeal);
  const enabled = supported && pageCount >= 2;
  const hint = !supported
    ? format(t.components.imageNeedsPdf, { name })
    : pageCount < 2
      ? t.components.seamNeedsTwoPages
      : format(t.components.seamHint, { name });
  return (
    <>
      <ComponentCell id="seamseal" hint={hint}>
        {(describedBy) => (
          <button
            type="button"
            className="mg-comp-item"
            aria-describedby={describedBy}
            disabled={!enabled}
            aria-haspopup="dialog"
            onClick={() => {
              if (!documentId || !enabled) return;
              const open = () => {
                // 正在编辑的文字先交掉，和别的对话框一样
                canvasRegistry.get(documentId)?.commitTextEdit();
                setOpenFor(documentId);
              };
              if (mayAddSomewhere(editorStore, documentId, open)) open();
            }}
          >
            <ComponentPreview id="seamseal" />
            <span className="mg-comp-name">{name}</span>
          </button>
        )}
      </ComponentCell>
      {openFor
        ? createPortal(
            <SeamSealDialog documentId={openFor} onClose={() => setOpenFor(null)} />,
            document.body,
          )
        : null}
    </>
  );
}

function CollapsedHint() {
  const setMode = useEditorStore((s) => s.setComponentPanelMode);
  return (
    <button type="button" className="mg-comp-expand" onClick={() => setMode('expanded')}>
      {t.panelActions.expandComponents}
    </button>
  );
}

/**
 * 组件面板折叠成左上方的 32px 图标条：点图标把组件面板浮回左侧；点分类图标还打开那个分类、滚到它那里。
 * 作为 dockview 面板挂在组件组里（组宽锁定 32px、隐藏标签头）。
 */
export function ComponentStrip({
  onPick,
}: {
  readonly onPick?: (category: ComponentCategory) => void;
}) {
  const commands = useShellCommands();
  const mode = useEditorStore((s) => s.componentPanelMode);
  const setGroupOpen = useEditorStore((s) => s.setComponentGroupOpen);
  return (
    <div className="mg-strip">
      <button
        type="button"
        className={`mg-strip-btn${mode === 'expanded' ? ' mg-on' : ''}`}
        title={t.panelActions.expandComponents}
        aria-label={t.panelActions.expandComponents}
        onClick={() => commands.setComponentsPanel('expanded')}
      >
        <Icon name="components" size={18} />
      </button>
      {(['barcode', 'stamp', 'freight'] as const).map((category) => (
        <button
          key={category}
          type="button"
          className="mg-strip-btn"
          title={t.components.categories[category]}
          aria-label={t.components.categories[category]}
          onClick={() => {
            setGroupOpen(category, true);
            onPick?.(category);
            commands.setComponentsPanel('expanded');
          }}
        >
          <Icon
            name={category === 'barcode' ? 'barcode' : category === 'stamp' ? 'shape' : 'listView'}
            size={18}
          />
        </button>
      ))}
    </div>
  );
}
