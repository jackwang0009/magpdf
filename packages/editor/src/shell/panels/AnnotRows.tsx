/**
 * 图层面板最上面的“批注和表单域”一组（《交互设计》2.8、5.2）：当前页有批注时才有。一行一个，种类名后面是内容开头或
 * 字段名。和对象行不同：没有显示、锁定两个开关，不能改名、拖动。
 */
import { Icon } from '@magpdf/ui';
import type { MouseEvent } from 'react';
import { annotLabel } from '../../document/annots';
import type { PageAnnot } from '../../document/annots';
import { format, t } from '../../i18n';
import { annotIcon } from './objectTypeIcons';

/** 组那一行的行标识；批注行是 `annot:编号`。 */
export const ANNOT_GROUP_KEY = 'annots';
export const ANNOT_ROW_PREFIX = 'annot:';

export function annotRowKey(id: number): string {
  return `${ANNOT_ROW_PREFIX}${id}`;
}

export interface AnnotRowsProps {
  /** 列出来的批注，从上到下 */
  readonly annots: readonly PageAnnot[];
  readonly open: boolean;
  /** 选中的编号 */
  readonly chosen: ReadonlySet<number>;
  readonly onToggle: (open: boolean) => void;
  /** 点了一行：`extend` 为真（按着 Shift 或 Ctrl）时加上或拿掉 */
  readonly onPick: (id: number, extend: boolean) => void;
  readonly onMenu: (event: MouseEvent<HTMLLIElement>, id: number) => void;
}

/** 两个开关的位置空着，名字和对象行对齐。 */
function Gaps() {
  return (
    <>
      <span className="mg-layer-gap" aria-hidden="true" />
      <span className="mg-layer-gap" aria-hidden="true" />
    </>
  );
}

export function AnnotRows({ annots, open, chosen, onToggle, onPick, onMenu }: AnnotRowsProps) {
  return (
    <>
      <li
        className="mg-layer-row"
        role="treeitem"
        aria-level={1}
        aria-expanded={open}
        data-row={ANNOT_GROUP_KEY}
      >
        <Gaps />
        <button
          type="button"
          className="mg-layer-fold"
          aria-label={`${open ? t.layers.collapse : t.layers.expand} ${t.annots.group}`}
          onClick={() => onToggle(!open)}
        >
          <Icon name={open ? 'caret' : 'caretRight'} size={12} />
        </button>
        <button type="button" className="mg-layer" onClick={() => onToggle(!open)}>
          <Icon name="annotation" size={15} className="mg-layer-type" />
          <span className="mg-layer-name">{t.annots.group}</span>
          <span className="mg-layer-count">{format(t.annots.itemCount, { n: annots.length })}</span>
        </button>
      </li>
      {open
        ? annots.map((annot) => {
            const on = chosen.has(annot.id);
            const label = annotLabel(annot);
            return (
              <li
                key={annot.id}
                className={`mg-layer-row${on ? ' mg-on' : ''}`}
                role="treeitem"
                aria-level={2}
                aria-selected={on}
                data-row={annotRowKey(annot.id)}
                style={{ paddingInlineStart: '14px' }}
                onContextMenu={(event) => onMenu(event, annot.id)}
              >
                <Gaps />
                <span className="mg-layer-fold" aria-hidden="true" />
                <button
                  type="button"
                  className={`mg-layer${on ? ' mg-on' : ''}`}
                  aria-pressed={on}
                  title={annot.fixed === undefined ? label : `${label}（${annot.fixed}）`}
                  onClick={(event) =>
                    onPick(annot.id, event.shiftKey || event.ctrlKey || event.metaKey)
                  }
                >
                  <Icon name={annotIcon(annot)} size={15} className="mg-layer-type" />
                  <span className="mg-layer-name">{label}</span>
                </button>
              </li>
            );
          })
        : null}
    </>
  );
}
