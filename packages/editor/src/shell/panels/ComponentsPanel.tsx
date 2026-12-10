import { MAX_IMAGE_FILE_BYTES } from '@magpdf/protocol';
import { Icon, IconButton } from '@magpdf/ui';
import { useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { COMPONENT_DRAG_TYPE, isPlaceable } from '../../document/components';
import { IMAGE_FILE_ACCEPT } from '../../document/imageFile';
import type { ImageKind } from '../../document/types';
import { format, t } from '../../i18n';
import { editorStore, useEditorStore } from '../../store/editorStore';
import { useEditorHost } from '../editorHost';
import { useShellCommands } from '../shellContext';
import { ComponentPreview } from './ComponentPreview';
import type { ComponentId } from './ComponentPreview';
import { PanelFrame, PanelMenuButton, PanelSearch } from './PanelFrame';
import { StampLibraryDialog } from './StampLibraryDialog';

type Category = keyof typeof t.components.categories;

const CATEGORIES: readonly { id: Category; items: readonly ComponentId[] }[] = [
  { id: 'recent', items: ['code128', 'text', 'date', 'seal'] },
  { id: 'basic', items: ['text', 'date', 'serial', 'checkbox', 'image'] },
  {
    id: 'barcode',
    items: ['code128', 'qr', 'gs1128', 'code39', 'ean13', 'upca', 'itf14', 'datamatrix', 'pdf417'],
  },
  { id: 'stamp', items: ['seal', 'signature', 'textstamp'] },
  { id: 'freight', items: ['container', 'blno', 'awb', 'amountwords'] },
  { id: 'marks', items: ['seal', 'signature'] },
];

/**
 * 组件面板：分类可展开成缩略图网格或列表。整个面板折叠时显示 32px 图标条。
 */
export function ComponentsPanel() {
  const view = useEditorStore((s) => s.componentView);
  const setView = useEditorStore((s) => s.setComponentView);
  const mode = useEditorStore((s) => s.componentPanelMode);
  const setMode = useEditorStore((s) => s.setComponentPanelMode);
  if (mode === 'collapsed') return <ComponentStrip />;
  return (
    <PanelFrame
      className="mg-components-panel"
      onKeyDown={(event) => {
        // 焦点在组件面板内时，Tab 和空格交给面板控件。
        if (event.key === 'Tab' || event.key === ' ') event.stopPropagation();
      }}
      toolbar={
        <>
          <PanelSearch placeholder={t.components.searchPlaceholder} />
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
          <PanelMenuButton />
        </>
      }
    >
      {mode !== 'expanded' ? <CollapsedHint /> : null}
      {CATEGORIES.map(({ id, items }) => (
        <details key={id} className="mg-comp-group" open={id !== 'marks'}>
          <summary className="mg-comp-heading">
            <Icon name="caret" size={10} />
            {t.components.categories[id]}
            <span className="mg-panel-count mg-comp-count">{items.length}</span>
          </summary>
          <ul className="mg-comp-items" data-view={view}>
            {items.map((item) => (
              <li key={item}>
                {isImageKind(item) ? <ImageButton kind={item} /> : <ComponentButton id={item} />}
              </li>
            ))}
          </ul>
          {id === 'stamp' ? <StampLibraryButton /> : null}
        </details>
      ))}
    </PanelFrame>
  );
}

/** 生成型组件可点击选中后再置入，也可从面板拖到页面。 */
function ComponentButton({ id }: { readonly id: ComponentId }) {
  const placing = useEditorStore((s) => s.placing);
  const setPlacing = useEditorStore((s) => s.setPlacing);
  const name = t.components.items[id];
  const kind = isPlaceable(id) ? id : null;
  const active = kind !== null && placing === kind;
  return (
    <button
      type="button"
      className={`mg-comp-item${active ? ' mg-on' : ''}`}
      title={format(kind ? t.components.placeHint : t.components.notYet, { name })}
      disabled={!kind}
      aria-pressed={kind ? active : undefined}
      draggable={kind !== null}
      onClick={() => setPlacing(active ? null : kind)}
      onDragStart={(event) => {
        if (kind) {
          event.dataTransfer.setData(COMPONENT_DRAG_TYPE, kind);
          event.dataTransfer.effectAllowed = 'copy';
        }
      }}
    >
      <ComponentPreview id={id} />
      <span className="mg-comp-name">{name}</span>
    </button>
  );
}

function isImageKind(id: ComponentId): id is ImageKind {
  return id === 'image' || id === 'seal' || id === 'signature';
}

/**
 * 图片、印章、签名：先挑一张 PNG 或 JPEG，再点页面放下。印章和签名按正片叠底盖上去。
 * 选好的图片只对当前这份文档有效。
 */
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

function ImageButton({ kind }: { readonly kind: ImageKind }) {
  const host = useEditorHost();
  const documentId = useEditorStore((s) => s.activeDocumentId);
  const placing = useEditorStore((s) => s.placing);
  const input = useRef<HTMLInputElement>(null);
  const name = t.components.items[kind];
  const hint = format(t.components.imageHint, { name });
  const enabled = Boolean(documentId && host?.documentEditor(documentId)?.placeImage);
  const active =
    placing !== null &&
    typeof placing !== 'string' &&
    placing.documentId === documentId &&
    placing.kind === kind;
  return (
    <>
      <button
        type="button"
        className={`mg-comp-item${active ? ' mg-on' : ''}`}
        title={enabled ? hint : format(t.components.imageNeedsPdf, { name })}
        disabled={!enabled}
        aria-pressed={active}
        onClick={() => {
          if (active) editorStore.getState().setPlacing(null);
          else input.current?.click();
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
          const state = editorStore.getState();
          if (!file || !documentId || state.activeDocumentId !== documentId || !enabled) return;
          if (file.size > MAX_IMAGE_FILE_BYTES) {
            state.setStatusMessage(
              format(t.components.imageTooLarge, { n: MAX_IMAGE_FILE_BYTES / (1024 * 1024) }),
            );
            return;
          }
          state.setPlacing({ documentId, file, kind });
        }}
      />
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
 * 组件面板折叠成左上方的 32px 图标条：点图标把组件面板浮回左侧。
 * 作为 dockview 面板挂在组件组里（组宽锁定 32px、隐藏标签头）。
 */
export function ComponentStrip() {
  const commands = useShellCommands();
  const mode = useEditorStore((s) => s.componentPanelMode);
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
          onClick={() => commands.setComponentsPanel('expanded')}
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
