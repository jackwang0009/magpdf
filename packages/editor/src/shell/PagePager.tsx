import { useState } from 'react';
import { format } from '../i18n';

export interface PagePagerLabels {
  readonly previous: string;
  readonly next: string;
  /** 已经在第一页时，停在“上一页”上说的话 */
  readonly atFirst: string;
  /** 已经在最后一页时，停在“下一页”上说的话 */
  readonly atLast: string;
  /** 页码框前面的字，也是它的名字 */
  readonly page: string;
  /** 页码框后面的字，`{n}` 是一共几页 */
  readonly total: string;
}

/**
 * 对话框里翻页的一排：上一页、页码框、共几页、下一页（提取印章、新建套打模板用）。页码框里打的字只有是范围内的
 * 整数时才翻过去；离开框或按回车换回现在的页码，回车不提交对话框。样式类按 `prefix` 起名，各对话框自己定样子。
 * 只有一页时不出两个箭头（灰着的按钮看着像坏了）；翻到头的那个箭头灰着，停上去说“已经是第一页／最后一页”。
 */
export function PagePager({
  page,
  count,
  disabled,
  onChange,
  labels,
  prefix,
}: {
  /** 现在的页，从 0 数 */
  readonly page: number;
  readonly count: number;
  readonly disabled: boolean;
  readonly onChange: (page: number) => void;
  readonly labels: PagePagerLabels;
  readonly prefix: 'mg-extract' | 'mg-overlay';
}) {
  const [draft, setDraft] = useState(() => ({ page, text: String(page + 1) }));
  // 页从外面换了（换了文件、翻页没成退回去），框里跟着换
  if (draft.page !== page) setDraft({ page, text: String(page + 1) });
  const restore = () => setDraft({ page, text: String(page + 1) });
  const go = (next: number) => onChange(Math.min(Math.max(0, next), Math.max(0, count - 1)));
  const single = count <= 1;
  return (
    <div className={`${prefix}-row ${prefix}-pager`}>
      {single ? null : (
        <button
          type="button"
          aria-label={labels.previous}
          title={page <= 0 ? labels.atFirst : labels.previous}
          disabled={disabled || page <= 0}
          onClick={() => go(page - 1)}
        >
          ‹
        </button>
      )}
      <label className={`${prefix}-option`}>
        <span>{labels.page}</span>
        <input
          type="number"
          className={`${prefix}-page`}
          aria-label={labels.page}
          min={1}
          max={count}
          step={1}
          value={draft.text}
          disabled={disabled}
          onChange={(event) => {
            const text = event.currentTarget.value;
            setDraft({ page, text });
            const n = Number(text);
            if (text.trim() !== '' && Number.isInteger(n) && n >= 1 && n <= count) onChange(n - 1);
          }}
          onBlur={restore}
          onKeyDown={(event) => {
            // 页码框里按回车是确认页码，不是提交对话框
            if (event.key === 'Enter') {
              event.preventDefault();
              restore();
            }
          }}
        />
      </label>
      <span className={`${prefix}-note`}>{format(labels.total, { n: count })}</span>
      {single ? null : (
        <button
          type="button"
          aria-label={labels.next}
          title={page >= count - 1 ? labels.atLast : labels.next}
          disabled={disabled || page >= count - 1}
          onClick={() => go(page + 1)}
        >
          ›
        </button>
      )}
    </div>
  );
}
