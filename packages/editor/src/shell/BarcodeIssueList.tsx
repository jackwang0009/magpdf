import type { KeyboardEvent, ReactNode } from 'react';
import type { BarcodeProblem } from '@magpdf/protocol';
import { format, t } from '../i18n';
import {
  issueLabel,
  pageText,
  problemText,
  shortText,
  symbologyName,
  templateDetail,
} from './barcodeCheck';
import type { BarcodeIssue } from './barcodeCheck';

/** 原因里的“数字 + mm”（如“0.24 mm”） */
const MEASURE = /(\d+(?:\.\d+)? mm)/;

/**
 * 数字和单位不在中间断行：把“0.24 mm”单独包一层，样式上不让它换行。文字本身不动（还是普通空格），
 * 行里的文字和读屏软件读到的都和原来一样。
 */
function keepTogether(text: string): ReactNode[] {
  return text.split(MEASURE).map((part, index) =>
    index % 2 === 1 ? (
      <span key={index} className="mg-nowrap">
        {part}
      </span>
    ) : (
      part
    ),
  );
}

/** 一个条码的原因：每个问题是一块，放不下时只在两个问题之间换行，不在一个问题的中间断开 */
function Reason({ problems }: { readonly problems: readonly BarcodeProblem[] }) {
  return (
    <span className="mg-barcode-issue-reason">
      {problems.map((problem, index) => (
        <span key={index} className="mg-barcode-problem">
          {keepTogether(problemText(problem))}
          {index < problems.length - 1 ? t.barcodeCheck.problemSeparator : null}
        </span>
      ))}
    </span>
  );
}

export interface BarcodeIssueListProps {
  readonly issues: readonly BarcodeIssue[];
  /** 现在选中的一条（`BarcodeIssue.key`）：它在预览里加重框出来 */
  readonly selected?: string | null;
  /** 点了（或者按 Enter、空格）某一行 */
  readonly onSelect: (issue: BarcodeIssue) => void;
}

/**
 * 条码检查的问题清单（《交互设计》6.3、6.6）：每行一个按钮，固定两层——
 * 上一层依次是页码、码制、“内容开头…”，不换行，放不下时内容这一段用省略号截断（完整内容放在 `title` 里）；
 * 下一层是原因，小一号、淡一点的字，放不下时换行。没检查成的页上一层写“第 3 页没有检查成”，下一层写原因；还没换
 * 内容的模板页上一层写“第 3 页是还没换内容的模板”，下一层写哪些列名没换、怎样打成品。
 * 行按钮的名字（`aria-label`）是合起来的一句话。行多了自己滚动；Tab 能走到每一行，也可以用上下方向键、Home、End
 * 在行之间移动。打印对话框和拆分之后的结果对话框共用。
 */
export function BarcodeIssueList({ issues, selected = null, onSelect }: BarcodeIssueListProps) {
  // 方向键在行之间移动焦点（行本来就是按钮，Tab 照样能走）
  const move = (event: KeyboardEvent<HTMLUListElement>) => {
    const keys = ['ArrowDown', 'ArrowUp', 'Home', 'End'];
    if (!keys.includes(event.key)) return;
    const rows = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button')];
    const at = rows.indexOf(document.activeElement as HTMLButtonElement);
    if (at < 0) return;
    const target =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? rows.length - 1
          : Math.max(0, Math.min(rows.length - 1, at + (event.key === 'ArrowDown' ? 1 : -1)));
    rows[target]?.focus();
    event.preventDefault();
  };

  return (
    <ul className="mg-barcode-issues" aria-label={t.barcodeCheck.list} onKeyDown={move}>
      {issues.map((issue) => (
        <li key={issue.key}>
          <button
            type="button"
            className={`mg-barcode-issue${issue.key === selected ? ' is-selected' : ''}`}
            aria-current={issue.key === selected ? 'true' : undefined}
            aria-label={issueLabel(issue)}
            title={issue.kind === 'barcode' && issue.barcode.text ? issue.barcode.text : undefined}
            onClick={() => onSelect(issue)}
          >
            {issue.kind === 'barcode' ? (
              <>
                <span className="mg-barcode-issue-head">
                  <span className="mg-barcode-issue-page">{pageText(issue.page)}</span>
                  <span className="mg-barcode-issue-kind">
                    {symbologyName(issue.barcode.symbology)}
                  </span>
                  {issue.barcode.text ? (
                    <span className="mg-barcode-issue-text">
                      {format(t.barcodeCheck.content, { text: shortText(issue.barcode.text) })}
                    </span>
                  ) : null}
                </span>
                <Reason problems={issue.barcode.problems} />
              </>
            ) : issue.kind === 'template' ? (
              <>
                <span className="mg-barcode-issue-head">
                  <span className="mg-barcode-issue-page">
                    {format(t.barcodeCheck.templatePageHead, { n: issue.page + 1 })}
                  </span>
                </span>
                <span className="mg-barcode-issue-reason">{templateDetail(issue)}</span>
              </>
            ) : (
              <>
                <span className="mg-barcode-issue-head">
                  <span className="mg-barcode-issue-page">
                    {format(t.barcodeCheck.pageFailedHead, { n: issue.page + 1 })}
                  </span>
                </span>
                <span className="mg-barcode-issue-reason">{issue.reason}</span>
              </>
            )}
          </button>
        </li>
      ))}
    </ul>
  );
}
