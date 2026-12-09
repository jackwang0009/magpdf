import { Icon, IconButton } from '@magpdf/ui';
import { COMPONENT_DRAG_TYPE, isPlaceable } from '../../document/components';
import { format, t } from '../../i18n';
import { useEditorStore } from '../../store/editorStore';
import { useShellCommands } from '../shellContext';
import { ComponentPreview } from './ComponentPreview';
import type { ComponentId } from './ComponentPreview';
import { PanelFrame, PanelMenuButton, PanelSearch } from './PanelFrame';

type Category = keyof typeof t.components.categories;

const CATEGORIES: readonly { id: Category; items: readonly ComponentId[] }[] = [
  { id: 'recent', items: ['code128', 'text', 'date', 'seal'] },
  { id: 'basic', items: ['text', 'date', 'serial', 'checkbox', 'image'] },
  { id: 'barcode', items: ['code128', 'qr', 'gs1', 'ean', 'itf', 'dm'] },
  { id: 'stamp', items: ['seal', 'signature', 'textstamp'] },
  { id: 'freight', items: ['container', 'bl', 'awb', 'amount'] },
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
                <ComponentButton id={item} />
              </li>
            ))}
          </ul>
        </details>
      ))}
    </PanelFrame>
  );
}

/**
 * 一个组件。能用的（文本、Code 128）点一下进入放置状态，再点页面放下去；也可以直接拖到页面上。
 * 别的组件 P1 才有，按钮是灰的。
 */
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
