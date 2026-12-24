/**
 * 模板卡片和卡片网格：新建对话框、模板库对话框共用（《交互设计》6.1）。
 */
import { ptToMm } from '../geometry';
import { format, t } from '../i18n';
import type { TemplateEntry } from './editorHost';

/** 打开卡片右键菜单的位置；键盘打开的没有，按卡片放。 */
export interface MenuPoint {
  readonly x: number;
  readonly y: number;
}

export interface TemplateCardActions {
  readonly onSelect: (entry: TemplateEntry) => void;
  /** 双击、按 Enter：从它新建（打不开的那种由调用的人挡住） */
  readonly onCreate: (entry: TemplateEntry) => void;
  /** 右键、Shift+F10、菜单键；没有时不拦右键 */
  readonly onMenu?: ((entry: TemplateEntry, card: HTMLElement, at?: MenuPoint) => void) | undefined;
}

/**
 * 卡片：缩略图、名字、页面尺寸和页数，我的模板和共享模板再多一行分类；套打模板在缩略图角上标“套打”。共享模板的
 * 页数、缩略图还没读到时只有名字和占位图；有打开密码的写“有打开密码”；打不开的写“打不开”，鼠标停上去是原因。
 * 单击选中，双击或者按 Enter 新建。
 */
function TemplateCard({
  item,
  selected,
  busy,
  showCategory,
  onSelect,
  onCreate,
  onMenu,
}: TemplateCardActions & {
  readonly item: TemplateEntry;
  readonly selected: boolean;
  readonly busy: boolean;
  /** 卡片上写不写分类那一行 */
  readonly showCategory: boolean;
}) {
  let details: string | null = null;
  if (!item.pending) {
    if (item.locked) details = t.templates.locked;
    else if (item.problem) details = t.templates.broken;
    else {
      const size = `${Math.round(ptToMm(item.pageWidth))} × ${Math.round(ptToMm(item.pageHeight))} mm`;
      details = `${size} · ${format(t.templates.pageCount, { n: item.pageCount })}`;
    }
  }
  return (
    <button
      type="button"
      className="mg-template-card"
      data-template-id={item.id}
      aria-pressed={selected}
      disabled={busy}
      title={item.problem ?? item.name}
      onClick={() => onSelect(item)}
      onDoubleClick={() => onCreate(item)}
      {...(onMenu
        ? {
            onContextMenu: (event) => {
              event.preventDefault();
              // 键盘（菜单键）发来的右键没有指针位置
              const keyboard = event.clientX === 0 && event.clientY === 0;
              onMenu(
                item,
                event.currentTarget,
                keyboard ? undefined : { x: event.clientX, y: event.clientY },
              );
            },
          }
        : {})}
      onKeyDown={(event) => {
        // 卡片上按 Enter：就是它，直接新建（不然 Enter 只是“点”了这张卡片）
        if (event.key === 'Enter') {
          event.preventDefault();
          onSelect(item);
          onCreate(item);
          return;
        }
        if (onMenu && (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))) {
          event.preventDefault();
          onMenu(item, event.currentTarget);
        }
      }}
    >
      <span className="mg-template-preview">
        {item.thumbnail ? (
          <img src={`data:image/png;base64,${item.thumbnail}`} alt="" draggable={false} />
        ) : (
          <span className="mg-template-blank" />
        )}
        {item.overlay ? <span className="mg-template-tag">{t.templates.overlayTag}</span> : null}
      </span>
      <span className="mg-template-card-name">{item.name}</span>
      {details !== null ? (
        <span
          className={
            item.problem && !item.locked
              ? 'mg-template-card-details mg-template-card-broken'
              : 'mg-template-card-details'
          }
        >
          {details}
        </span>
      ) : null}
      {showCategory && !item.pending ? (
        <span className="mg-template-card-details" title={item.category}>
          {item.category}
        </span>
      ) : null}
    </button>
  );
}

export function TemplateGrid({
  entries,
  selected,
  busy,
  showCategory,
  ...actions
}: TemplateCardActions & {
  readonly entries: readonly TemplateEntry[];
  /** 选中的那张（模板编号） */
  readonly selected: string | null;
  readonly busy: boolean;
  readonly showCategory: boolean;
}) {
  return (
    <ul className="mg-template-grid">
      {entries.map((item) => (
        <li key={item.id}>
          <TemplateCard
            item={item}
            selected={selected === item.id}
            busy={busy}
            // 内置模板的分类都是“标签”，和别的混在一起（最近使用）时也不写
            showCategory={showCategory && !item.builtin}
            {...actions}
          />
        </li>
      ))}
    </ul>
  );
}
