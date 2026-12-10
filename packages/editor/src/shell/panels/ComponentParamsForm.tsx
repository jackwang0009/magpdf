import type { ComponentDef, ParamDef } from '@magpdf/protocol';
import { Icon } from '@magpdf/ui';
import { Fragment, useState } from 'react';
import type { KeyboardEvent } from 'react';
import {
  componentDef,
  formatParamNumber,
  fromDisplayUnit,
  normalizeHex,
  paramDefault,
  paramVisible,
  readParam,
  toDisplayUnit,
} from '../../document/componentParams';
import type { ParamValue } from '../../document/componentParams';
import { checkComponent } from '../../document/components';
import type { ComponentProblem, ComponentValues } from '../../document/components';
import type { PageObject } from '../../document/types';
import { t } from '../../i18n';
import { PropertySection } from './PropertySection';

type Draft = Readonly<Record<string, string>>;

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

/**
 * 组件参数区：按参数定义（`COMPONENT_DEFS`，《组件参数定义》第 2 节）生成，新增组件不用另写界面。
 * 回车（多行文字是 Ctrl+Enter）或焦点离开参数区时，先按定义检查，再把改了的几项交给引擎重新生成；
 * 下拉框、勾选框、预设选了就生效。Esc 放弃没生效的修改。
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
    const merged: Record<string, unknown> = { ...values };
    const checkbox: Record<string, unknown> = { ...values.checkbox };
    const patch: Record<string, unknown> = {};
    const checkboxPatch: Record<string, unknown> = {};
    let normalized = next;
    for (const param of def.params) {
      const before = current(values, param);
      const value = parse(param, next[param.key] ?? '', initial[param.key] ?? '', before);
      const inner = param.key.startsWith('checkbox.');
      const name = inner ? param.key.slice('checkbox.'.length) : param.key;
      (inner ? checkbox : merged)[name] = value;
      if (value !== before) (inner ? checkboxPatch : patch)[name] = value;
      if (param.type === 'color' && value !== next[param.key]) {
        normalized = { ...normalized, [param.key]: String(value) };
      }
    }
    if (def.params.some((param) => param.key.startsWith('checkbox.'))) merged.checkbox = checkbox;
    const found = checkComponent(kind, merged as unknown as ComponentValues);
    setProblem(found);
    if (found) return;
    setDraft(normalized);
    if (Object.keys(checkboxPatch).length > 0) patch.checkbox = checkboxPatch;
    if (Object.keys(patch).length > 0) apply(patch as Partial<ComponentValues>);
  };
  const update = (key: string, text: string, immediate = false) => {
    const next = { ...draft, [key]: text };
    setDraft(next);
    if (immediate) commit(next);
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
  const bad = (key: string) => (problem?.key === key ? ' mg-bad' : '');
  const warnings = problem
    ? []
    : visible.flatMap((param) => {
        const value = current(values, param);
        return param.warning && typeof value === 'number' && value < param.warning.below
          ? [param.warning.message]
          : [];
      });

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
            {control(param)}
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
      {def.note ? <p className="mg-props-hint">{def.note}</p> : null}
      {warnings.map((message) => (
        <p key={message} className="mg-props-hint">
          {message}
        </p>
      ))}
    </PropertySection>
  );
}
