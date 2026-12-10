/**
 * 组件参数定义（《组件参数定义》第 2 节）的界面一侧：定义本身在 Rust 里（`engine/magpdf-components/src/params.rs`），
 * 生成到 `@magpdf/protocol` 的 `COMPONENT_DEFS`。属性面板按它生成参数区；这里的检查和引擎的 `params::check`
 * 一条一条对应，说明文字也是同一套（`PARAM_MESSAGES`），两边都拿 `tests/components/param-checks.json` 核对。
 */
import { COMPONENT_DEFS, PARAM_MESSAGES } from '@magpdf/protocol';
import type { CheckboxParams, ComponentDef, ParamDef } from '@magpdf/protocol';
import { mmToPt, ptToMm } from '../geometry';
import { format } from '../i18n';
import { isDateValue, localDateValue } from './dates';

export type ParamValue = string | number | boolean;

/** 参数哪里不对：`key` 是参数的键（`content`、`checkbox.lineWidth`），`message` 可以直接显示。 */
export interface ParamProblem {
  readonly key: string;
  readonly message: string;
}

/** `comp.place`、`comp.update` 的参数里，`content`、`size` 以外可能出现的键。 */
export const OPTIONAL_WIRE_KEYS = ['ecLevel', 'color', 'border', 'dateFormat', 'checkbox'] as const;

const UNIT_POINTS = { pt: 1, mm: 72 / 25.4 } as const;

export function componentDef(kind: string): ComponentDef | undefined {
  return COMPONENT_DEFS.find((def) => def.kind === kind);
}

/** 显示用的数：最多 4 位小数，和引擎的 `format_number` 一样。 */
export function formatParamNumber(value: number): string {
  return String(Math.round(value * 1e4) / 1e4 + 0);
}

/** 1 个显示单位是多少 pt。 */
export function unitPoints(param: ParamDef): number {
  return UNIT_POINTS[param.unit ?? 'pt'];
}

/** 按 pt 存的数值换成界面上显示的单位。 */
export function toDisplayUnit(param: ParamDef, points: number): number {
  return param.unit === 'mm' ? ptToMm(points) : points;
}

/** 界面上输入的数值换回 pt。 */
export function fromDisplayUnit(param: ParamDef, value: number): number {
  return param.unit === 'mm' ? mmToPt(value) : value;
}

/** 参数的默认值；日期默认当天。 */
export function paramDefault(param: ParamDef): ParamValue | undefined {
  if (param.defaultToday) return localDateValue();
  return param.default;
}

/** 有显示条件的参数现在显不显示。`get` 给出参数现在的值。 */
export function paramVisible(
  def: ComponentDef,
  param: ParamDef,
  get: (key: string) => ParamValue | undefined,
): boolean {
  const condition = param.visibleWhen;
  if (!condition) return true;
  const other = def.params.find((entry) => entry.key === condition.key);
  const value = get(condition.key) ?? (other ? paramDefault(other) : undefined);
  return !condition.notEmpty || String(value ?? '').trim() !== '';
}

function fill(template: string, param: ParamDef, args: Record<string, string> = {}): string {
  return format(template, { label: param.label, ...args });
}

/**
 * 检查一种组件的参数，和引擎的 `params::check` 一致。`given` 是给了的可选键（这种组件没有的报错），
 * `get(key)` 给出参数现在的值，`undefined` 表示按默认值。数值按 f32 精度比较。
 */
export function checkParams(
  def: ComponentDef,
  given: readonly string[],
  get: (key: string) => ParamValue | undefined,
): ParamProblem | null {
  for (const key of given) {
    const known = def.params.some((param) => param.key === key || param.key.startsWith(`${key}.`));
    if (!known) {
      return { key, message: format(PARAM_MESSAGES.unknown, { component: def.name, key }) };
    }
  }
  const numberOf = (param: ParamDef): number | undefined => {
    const value = get(param.key);
    if (value === undefined) return typeof param.default === 'number' ? param.default : undefined;
    return typeof value === 'number' ? value : undefined;
  };
  for (const param of def.params) {
    const problem = (template: string, args?: Record<string, string>): ParamProblem => ({
      key: param.key,
      message: fill(template, param, args),
    });
    const value = get(param.key);
    switch (param.type) {
      case 'string':
      case 'text':
      case 'enum':
      case 'color':
      case 'date': {
        let text: string;
        if (typeof value === 'string') text = value;
        else if (value !== undefined) return problem(PARAM_MESSAGES.required);
        else if (param.defaultToday) continue;
        else text = typeof param.default === 'string' ? param.default : '';
        const found = checkText(param, text);
        if (found) return problem(found.template, found.args);
        break;
      }
      case 'number':
      case 'length': {
        const number = numberOf(param);
        if (number === undefined) return problem(PARAM_MESSAGES.number);
        const points = unitPoints(param);
        const shown = (pt: number) => formatParamNumber(pt / points);
        const unit = param.unit ? ` ${param.unit}` : '';
        const v = Math.fround(number);
        if (!Number.isFinite(v)) return problem(PARAM_MESSAGES.number);
        const below =
          param.min !== undefined &&
          (param.exclusiveMin ? v <= Math.fround(param.min) : v < Math.fround(param.min));
        const above = param.max !== undefined && v > Math.fround(param.max);
        if (below || above) {
          const args = {
            min: param.min === undefined ? '' : shown(param.min),
            max: param.max === undefined ? '' : shown(param.max),
            unit,
          };
          if (param.min !== undefined && param.max !== undefined && !param.exclusiveMin) {
            return problem(PARAM_MESSAGES.range, args);
          }
          if (below) {
            return problem(
              param.exclusiveMin ? PARAM_MESSAGES.greater : PARAM_MESSAGES.atLeast,
              args,
            );
          }
          return problem(PARAM_MESSAGES.atMost, args);
        }
        const fraction = param.maxOf;
        const other = fraction && def.params.find((entry) => entry.key === fraction.key);
        const limit = other && numberOf(other);
        if (
          fraction &&
          other &&
          limit !== undefined &&
          v > Math.fround(Math.fround(limit) * Math.fround(fraction.factor))
        ) {
          return problem(PARAM_MESSAGES.maxOf, {
            other: other.label,
            percent: formatParamNumber(fraction.factor * 100),
          });
        }
        break;
      }
      case 'bool':
        if (typeof value === 'string' || typeof value === 'number') {
          return problem(PARAM_MESSAGES.required);
        }
        break;
    }
  }
  return null;
}

function checkText(
  param: ParamDef,
  text: string,
): { template: string; args?: Record<string, string> } | null {
  if (param.type === 'enum') {
    if ((param.options ?? []).some((choice) => choice.value === text)) return null;
    const options = (param.options ?? []).map((choice) => choice.label).join('、');
    return { template: PARAM_MESSAGES.choice, args: { options } };
  }
  if (param.type === 'color') {
    return /^#[0-9a-f]{6}$/i.test(text) ? null : { template: PARAM_MESSAGES.color };
  }
  if (param.type === 'date') {
    return isDateValue(text) ? null : { template: PARAM_MESSAGES.date };
  }
  if (param.required && text.trim() === '') return { template: PARAM_MESSAGES.required };
  const controls = param.controls ?? (param.type === 'text' ? 'lines' : 'none');
  if (controls === 'none' && /\p{Cc}/u.test(text)) return { template: PARAM_MESSAGES.singleLine };
  if (controls === 'lines' && /\p{Cc}/u.test(text.replace(/[\n\r\t]/g, ''))) {
    return { template: PARAM_MESSAGES.controlChars };
  }
  if (controls === 'anyButNul' && text.includes('\0')) return { template: PARAM_MESSAGES.nul };
  if (param.charset === 'ascii' && !/^[\x20-\x7e]*$/.test(text)) {
    return { template: PARAM_MESSAGES.ascii };
  }
  if (param.maxChars !== undefined && [...text].length > param.maxChars) {
    return { template: PARAM_MESSAGES.maxChars, args: { n: String(param.maxChars) } };
  }
  if (param.maxBytes !== undefined && new TextEncoder().encode(text).length > param.maxBytes) {
    return { template: PARAM_MESSAGES.maxBytes, args: { n: String(param.maxBytes) } };
  }
  return null;
}

/** 组件参数（`ComponentValues` 的形状）里某个键现在的值；勾选框的附加参数是 `checkbox.*`。 */
export function readParam(values: object, key: string): ParamValue | undefined {
  const all = values as {
    readonly [key: string]: unknown;
    readonly checkbox?: CheckboxParams | null;
  };
  const inner = key.startsWith('checkbox.');
  const holder = (inner ? all.checkbox : all) as Record<string, unknown> | null | undefined;
  const value = holder?.[inner ? key.slice('checkbox.'.length) : key];
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
    ? value
    : undefined;
}

/** 给了哪些可选键（值不是 `null`、`undefined`）。 */
export function givenKeys(values: object): string[] {
  const all = values as { readonly [key: string]: unknown };
  return OPTIONAL_WIRE_KEYS.filter((key) => all[key] != null);
}

/** `#rrggbb` 或 `rrggbb`（大小写都行）规整成 `#rrggbb`；写得不对时为 null。 */
export function normalizeHex(text: string): string | null {
  const match = /^#?([0-9a-f]{6})$/i.exec(text.trim());
  return match ? `#${match[1]!.toLowerCase()}` : null;
}
