import type { ComponentDef, ParamDef, SystemFont } from '@magpdf/protocol';
import { Icon } from '@magpdf/ui';
import { Fragment, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import {
  componentDef,
  formatParamNumber,
  fromDisplayUnit,
  normalizeHex,
  paramDefault,
  paramVisible,
  readParam,
  splitParamKey,
  toDisplayUnit,
} from '../../document/componentParams';
import type { ParamValue } from '../../document/componentParams';
import { checkComponent, componentAdvice } from '../../document/components';
import type { ComponentProblem, ComponentValues } from '../../document/components';
import { findSystemFont, styleAfterFontChange } from '../../document/fontMatch';
import type { PageObject } from '../../document/types';
import { t } from '../../i18n';
import { FontPicker } from '../FontPicker';
import { useSystemFonts } from '../useSystemFonts';
import { PropertySection } from './PropertySection';

type Draft = Readonly<Record<string, string>>;

/** 文本组件里放字体的参数：用字体下拉填，不是一个光秃秃的文字框。 */
const FONT_KEY = 'extra.font';
const BOLD_KEY = 'extra.bold';
const ITALIC_KEY = 'extra.italic';

interface ComponentParamsFormProps {
  readonly component: NonNullable<PageObject['component']>;
  readonly readOnly: boolean;
  readonly apply: (values: Partial<ComponentValues>) => void;
}

/** `checkbox.lineWidth` → `mg-comp-checkbox-line-width`。 */
function fieldId(key: string): string {
  return `mg-comp-${key.replace(/\./g, '-').replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;
}

const isNumeric = (param: ParamDef) => param.type === 'number' || param.type === 'length';

/** 参数现在的值，没给的按默认值。 */
function current(values: ComponentValues, param: ParamDef): ParamValue | undefined {
  return readParam(values, param.key) ?? paramDefault(param);
}

/** 输入框里显示的文字：数值按定义的单位换算，最多 4 位小数。 */
function draftOf(def: ComponentDef, values: ComponentValues): Draft {
  const draft: Record<string, string> = {};
  for (const param of def.params) {
    const value = current(values, param);
    draft[param.key] =
      typeof value === 'number' && isNumeric(param)
        ? formatParamNumber(toDisplayUnit(param, value))
        : String(value ?? '');
  }
  return draft;
}

/** 输入框里的文字换回参数值。数值没改时用原来的值，免得换算来回丢精度。 */
function parse(param: ParamDef, text: string, before: string, value: ParamValue | undefined) {
  if (isNumeric(param)) {
    if (text === before && typeof value === 'number') return value;
    return text.trim() === '' ? Number.NaN : fromDisplayUnit(param, Number(text));
  }
  if (param.type === 'bool') return text === 'true';
  if (param.type === 'color') return normalizeHex(text) ?? text;
  return text;
}

/** 文本组件的“字体”参数：字体下拉，空字符串是“自动”。系统字体列表只有有这个参数的组件才去要。 */
function FontParam({
  id,
  label,
  value,
  disabled,
  onChoose,
}: {
  readonly id: string;
  readonly label: string;
  readonly value: string;
  readonly disabled: boolean;
  readonly onChoose: (family: string, font: SystemFont | undefined) => void;
}) {
  const fonts = useSystemFonts();
  return (
    <FontPicker
      id={id}
      label={label}
      value={value}
      fonts={fonts}
      allowAuto
      disabled={disabled}
      onChange={(family) => onChoose(family, findSystemFont(family, fonts.fonts))}
    />
  );
}

/**
 * 组件参数区：按参数定义（`COMPONENT_DEFS`，《组件参数定义》第 2 节）生成，新增组件不用另写界面。
 * 回车（多行文字是 Ctrl+Enter）或焦点离开参数区时，先按定义检查，再把改了的几项交给引擎重新生成；
 * 下拉框、勾选框、预设选了就生效。Esc 放弃没生效的修改。
 * 生成之后再按定义给提示（校验位不对的输入框标红并给出正确值，航司是谁、条高偏低写在下面），不拦生成。
 */
export function ComponentParamsForm({ component, readOnly, apply }: ComponentParamsFormProps) {
  const { kind, values } = component;
  const def = componentDef(kind);
  const [initial] = useState(() => (def ? draftOf(def, values) : {}));
  const [draft, setDraft] = useState<Draft>(initial);
  const [problem, setProblem] = useState<ComponentProblem | null>(null);
  if (!def) return null;

  const commit = (next: Draft = draft) => {
    if (readOnly) return;
    // 嵌套的参数（`checkbox.*`、`extra.*`）放回各自的对象里；patch 里只放改了的几项
    const merged: Record<string, unknown> = { ...values };
    const patch: Record<string, unknown> = {};
    const copied = new Set<unknown>();
    /** `holder` 里放这个参数的对象：顶层的是它自己，嵌套的第一次用到时复制一份放进去。 */
    const slot = (holder: Record<string, unknown>, outer: string | null) => {
      if (!outer) return holder;
      if (!copied.has(holder[outer])) {
        holder[outer] = { ...(holder[outer] as object | null | undefined) };
        copied.add(holder[outer]);
      }
      return holder[outer] as Record<string, unknown>;
    };
    let normalized = next;
    for (const param of def.params) {
      const before = current(values, param);
      const value = parse(param, next[param.key] ?? '', initial[param.key] ?? '', before);
      const [outer, name] = splitParamKey(param.key);
      slot(merged, outer)[name] = value;
      if (value !== before) slot(patch, outer)[name] = value;
      if (param.type === 'color' && value !== next[param.key]) {
        normalized = { ...normalized, [param.key]: String(value) };
      }
    }
    const found = checkComponent(kind, merged as unknown as ComponentValues);
    setProblem(found);
    if (found) return;
    setDraft(normalized);
    if (Object.keys(patch).length > 0) apply(patch as Partial<ComponentValues>);
  };
  const update = (key: string, text: string, immediate = false) => {
    const next = { ...draft, [key]: text };
    setDraft(next);
    if (immediate) commit(next);
  };
  /** 选了字体：新字体里没有的粗体、斜体一起关掉，同一次生效（引擎不收没有的粗细）。 */
  const chooseFont = (family: string, font: SystemFont | undefined) => {
    const next: Record<string, string> = { ...draft, [FONT_KEY]: family };
    const keep = styleAfterFontChange(font, {
      bold: draft[BOLD_KEY] === 'true',
      italic: draft[ITALIC_KEY] === 'true',
    });
    if (draft[BOLD_KEY] === 'true' && !keep.bold) next[BOLD_KEY] = 'false';
    if (draft[ITALIC_KEY] === 'true' && !keep.italic) next[ITALIC_KEY] = 'false';
    setDraft(next);
    commit(next);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing) return;
    const target = event.target as HTMLElement;
    if (
      event.key === 'Enter' &&
      (target instanceof HTMLInputElement ||
        (target instanceof HTMLTextAreaElement && (event.ctrlKey || event.metaKey)))
    ) {
      event.preventDefault();
      commit();
    } else if (event.key === 'Escape') {
      setDraft(initial);
      setProblem(null);
    }
  };
  const visible = def.params.filter((param) =>
    paramVisible(def, param, (key) => draft[key] ?? undefined),
  );
  const multiline = visible.some((param) => param.type === 'text');
  // 提示按已经生效的参数算（引擎生成的就是这些），改动还没生效、有错时不显示
  const advice = problem ? [] : componentAdvice(kind, values);
  const bad = (key: string) =>
    problem?.key === key ||
    (!problem && advice.some((entry) => entry.key === key && entry.level === 'warning'))
      ? ' mg-bad'
      : '';

  /** 在光标处插入 `{n}`（可以写占位符的参数，《组件参数定义》2.2 的 template）。 */
  const insertSerial = (param: ParamDef) => {
    const field = document.getElementById(fieldId(param.key));
    const text = draft[param.key] ?? '';
    const editable = field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement;
    const from = editable ? (field.selectionStart ?? text.length) : text.length;
    const to = editable ? (field.selectionEnd ?? from) : from;
    update(param.key, `${text.slice(0, from)}{n}${text.slice(to)}`, true);
  };
  const withInsert = (param: ParamDef, field: ReactNode) =>
    param.template ? (
      <span className="mg-template-field">
        {field}
        <button
          type="button"
          className="mg-template-insert"
          title={t.properties.insertSerial}
          disabled={readOnly}
          // 不抢输入框的焦点，光标位置还在
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => insertSerial(param)}
        >
          {t.properties.serialPlaceholder}
        </button>
      </span>
    ) : (
      field
    );

  const control = (param: ParamDef) => {
    const id = fieldId(param.key);
    const text = draft[param.key] ?? '';
    const common = {
      id,
      disabled: readOnly,
      title: param.help,
    };
    switch (param.type) {
      case 'enum':
        return (
          <select
            {...common}
            className={`mg-input${bad(param.key)}`}
            value={text}
            onChange={(event) => update(param.key, event.target.value, true)}
          >
            {(param.options ?? []).map((choice) => (
              <option key={choice.value} value={choice.value}>
                {choice.label}
              </option>
            ))}
          </select>
        );
      case 'bool':
        return (
          <input
            {...common}
            type="checkbox"
            className={bad(param.key).trim()}
            checked={text === 'true'}
            onChange={(event) => update(param.key, String(event.target.checked), true)}
          />
        );
      case 'text':
        return (
          <textarea
            {...common}
            className={`mg-input mg-component-content${bad(param.key)}`}
            value={text}
            spellCheck={false}
            onChange={(event) => update(param.key, event.target.value)}
          />
        );
      case 'number':
      case 'length':
        return (
          <span className="mg-props-number">
            <input
              {...common}
              className={`mg-input${bad(param.key)}`}
              type="number"
              step="any"
              value={text}
              onChange={(event) => update(param.key, event.target.value)}
            />
            <span className="mg-field-unit">{param.unit ?? ''}</span>
          </span>
        );
      case 'color':
        return (
          <span className="mg-color-field">
            <span
              className="mg-color-swatch"
              style={{ background: normalizeHex(text) ?? initial[param.key] }}
              aria-hidden
            />
            <input
              {...common}
              className={`mg-input mg-mono${bad(param.key)}`}
              value={text}
              spellCheck={false}
              onChange={(event) => update(param.key, event.target.value)}
            />
          </span>
        );
      case 'date':
      case 'string':
        if (param.key === FONT_KEY) {
          return (
            <FontParam
              id={id}
              label={param.label}
              value={text}
              disabled={readOnly}
              onChoose={chooseFont}
            />
          );
        }
        return (
          <input
            {...common}
            className={`mg-input${param.charset === 'ascii' ? ' mg-mono' : ''}${bad(param.key)}`}
            type={param.type === 'date' ? 'date' : 'text'}
            min={param.type === 'date' ? '0001-01-01' : undefined}
            max={param.type === 'date' ? '9999-12-31' : undefined}
            value={text}
            spellCheck={false}
            onChange={(event) => update(param.key, event.target.value)}
          />
        );
    }
  };

  return (
    <PropertySection title={t.properties.componentParams}>
      <div
        className="mg-props-form mg-params-form"
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) commit();
        }}
        onKeyDown={onKeyDown}
      >
        {visible.map((param) => (
          <Fragment key={param.key}>
            {param.presets?.length ? (
              <>
                <label htmlFor={`${fieldId(param.key)}-preset`}>{t.properties.preset}</label>
                <select
                  id={`${fieldId(param.key)}-preset`}
                  className="mg-input"
                  value={
                    param.presets.find((preset) => preset.value === draft[param.key])?.value ?? ''
                  }
                  disabled={readOnly}
                  onChange={(event) => {
                    if (event.target.value) update(param.key, event.target.value, true);
                  }}
                >
                  <option value="" disabled>
                    {t.properties.custom}
                  </option>
                  {param.presets.map((preset) => (
                    <option key={preset.value} value={preset.value}>
                      {preset.label}
                    </option>
                  ))}
                </select>
              </>
            ) : null}
            <label htmlFor={fieldId(param.key)} title={param.help}>
              {param.label}
            </label>
            {withInsert(param, control(param))}
          </Fragment>
        ))}
      </div>
      {problem ? (
        <p className="mg-check-line mg-bad" role="alert">
          <Icon name="close" size={12} /> {problem.message}
        </p>
      ) : (
        <p className="mg-props-hint">
          {multiline ? t.properties.paramsMultilineApplyHint : t.properties.paramsApplyHint}
        </p>
      )}
      {advice.map((entry) =>
        entry.level === 'warning' ? (
          <p key={entry.message} className="mg-check-line mg-bad">
            <Icon name="info" size={12} /> {entry.message}
          </p>
        ) : (
          <p key={entry.message} className="mg-props-hint">
            {entry.message}
          </p>
        ),
      )}
      {def.note ? <p className="mg-props-hint">{def.note}</p> : null}
    </PropertySection>
  );
}
