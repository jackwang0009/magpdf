import { useId } from 'react';
import { t } from '../i18n';
import {
  MAX_PAGES,
  MAX_SIDE_MM,
  MIN_PAGES,
  MIN_SIDE_MM,
  PAPER_CHOICES,
  blankSummary,
  chooseOrientation,
  choosePaper,
  editPages,
  editSide,
  previewSize,
} from './blankPage';
import type { BlankCheck, BlankFields } from './blankPage';

/** 示意图里页面的长边（CSS 像素）。 */
const PREVIEW_BOX = 120;

/**
 * 新建空白文档的纸张设置（《交互设计》6.1）：尺寸预设或自定义、方向、页数，旁边按比例画出页面的形状，
 * 下面一行写“210 × 297 mm · 1 页”。填错了的在输入框下面说明。
 */
export function BlankPageSettings({
  fields,
  check,
  disabled,
  onChange,
}: {
  readonly fields: BlankFields;
  readonly check: BlankCheck;
  readonly disabled: boolean;
  readonly onChange: (fields: BlankFields) => void;
}) {
  const ids = useId();
  const custom = fields.paper === 'custom';
  const frame =
    check.width !== null && check.height !== null
      ? previewSize(check.width, check.height, PREVIEW_BOX)
      : null;

  const side = (key: 'width' | 'height', label: string) => {
    const problem = check.problems[key];
    const problemId = `${ids}-${key}-problem`;
    return (
      <div className="mg-paper-field">
        <label htmlFor={`${ids}-${key}`}>{label}</label>
        <input
          id={`${ids}-${key}`}
          type="number"
          min={MIN_SIDE_MM}
          max={MAX_SIDE_MM}
          step={0.1}
          value={fields[key]}
          disabled={disabled || !custom}
          title={custom ? undefined : t.templates.paper.customOnly}
          aria-invalid={problem !== null}
          aria-describedby={problem !== null ? problemId : undefined}
          onChange={(event) => onChange(editSide(fields, key, event.currentTarget.value))}
        />
        <span className="mg-paper-unit">{t.templates.paper.unit}</span>
        {problem !== null ? (
          <p id={problemId} className="mg-paper-problem">
            {problem}
          </p>
        ) : null}
      </div>
    );
  };

  return (
    <div className="mg-paper">
      <div className="mg-paper-top">
        <div className="mg-paper-sizes" role="radiogroup" aria-labelledby={`${ids}-sizes`}>
          <span id={`${ids}-sizes`} className="mg-paper-caption">
            {t.templates.paper.sizes}
          </span>
          {PAPER_CHOICES.map((choice) => (
            <label key={choice} className="mg-paper-size">
              <input
                type="radio"
                name={`${ids}-paper`}
                checked={fields.paper === choice}
                disabled={disabled}
                onChange={() => onChange(choosePaper(fields, choice))}
              />
              <span>{t.templates.paper.presets[choice]}</span>
            </label>
          ))}
        </div>
        <figure className="mg-paper-preview" aria-label={t.templates.paper.preview}>
          <div className="mg-paper-frame">
            <div
              className={frame ? 'mg-paper-page' : 'mg-paper-page mg-paper-page-unknown'}
              style={frame ?? undefined}
            />
          </div>
          <figcaption>{blankSummary(check)}</figcaption>
        </figure>
      </div>
      <div className="mg-paper-fields">
        {side('width', t.templates.paper.width)}
        {side('height', t.templates.paper.height)}
        <div
          className="mg-paper-field mg-paper-orientation"
          role="radiogroup"
          aria-labelledby={`${ids}-orientation`}
        >
          <span id={`${ids}-orientation`}>{t.templates.paper.orientation}</span>
          <label>
            <input
              type="radio"
              name={`${ids}-orientation`}
              checked={!fields.landscape}
              disabled={disabled}
              onChange={() => onChange(chooseOrientation(fields, false))}
            />
            <span>{t.templates.paper.portrait}</span>
          </label>
          <label>
            <input
              type="radio"
              name={`${ids}-orientation`}
              checked={fields.landscape}
              disabled={disabled}
              onChange={() => onChange(chooseOrientation(fields, true))}
            />
            <span>{t.templates.paper.landscape}</span>
          </label>
        </div>
        <div className="mg-paper-field">
          <label htmlFor={`${ids}-pages`}>{t.templates.paper.pages}</label>
          <input
            id={`${ids}-pages`}
            type="number"
            min={MIN_PAGES}
            max={MAX_PAGES}
            step={1}
            value={fields.pages}
            disabled={disabled}
            aria-invalid={check.problems.pages !== null}
            aria-describedby={check.problems.pages !== null ? `${ids}-pages-problem` : undefined}
            onChange={(event) => onChange(editPages(fields, event.currentTarget.value))}
          />
          {check.problems.pages !== null ? (
            <p id={`${ids}-pages-problem`} className="mg-paper-problem">
              {check.problems.pages}
            </p>
          ) : null}
        </div>
      </div>
    </div>
  );
}
