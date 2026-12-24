/**
 * “存储为模板”对话框字段下面的“检查”（《交互设计》6.2）：一行一项，前面是在查、没问题、要注意、只是说明的记号。
 * 只提示，不拦着存；一项都查不了时整块不出现。
 */
import { Icon } from '@magpdf/ui';
import { format, t } from '../i18n';
import type { CheckState, ScanRow } from './templateCheckRows';
import { useTemplateChecks } from './useTemplateChecks';

export function TemplateChecks({ documentId }: { readonly documentId: string }) {
  const { rows, recognize } = useTemplateChecks(documentId);
  if (rows.length === 0) return null;
  return (
    <section className="mg-template-checks" aria-label={t.templates.check.title}>
      <h3>{t.templates.check.title}</h3>
      <ul>
        {rows.map((row) => (
          <li key={row.id} data-check={row.id} data-state={row.state}>
            <Mark state={row.state} />
            <div>
              {row.lines.map((line) => (
                <p key={line.text} title={line.title}>
                  {line.text}
                </p>
              ))}
              {row.id === 'scan' ? <Recognize row={row} recognize={recognize} /> : null}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Mark({ state }: { readonly state: CheckState }) {
  const label = t.templates.check.states[state];
  return (
    <span className="mg-check-mark" role="img" aria-label={label} title={label}>
      {state === 'ok' ? <Icon name="check" /> : null}
      {state === 'warn' ? <Icon name="warning" /> : null}
    </span>
  );
}

/** 「识别这几页」；点了以后换成进度 */
function Recognize({ row, recognize }: { readonly row: ScanRow; readonly recognize: () => void }) {
  if (row.progress) {
    return <p role="status">{format(t.templates.check.recognizing, row.progress)}</p>;
  }
  if (row.pending.length === 0) return null;
  return (
    <button type="button" onClick={recognize}>
      {t.templates.check.recognize}
    </button>
  );
}
