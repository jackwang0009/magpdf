/**
 * 组件参数定义（《组件参数定义》第 2 节）的界面一侧：定义本身在 Rust 里（`engine/magpdf-components/src/params.rs`），
 * 生成到 `@magpdf/protocol` 的 `COMPONENT_DEFS`。属性面板按它生成参数区；这里的检查和引擎的 `params::check`
 * 一条一条对应，说明文字也是同一套（`PARAM_MESSAGES`），两边都拿 `tests/components/param-checks.json` 核对。
 */
import { COMPONENT_DEFS, PARAM_MESSAGES } from '@magpdf/protocol';
import type {
  AdviceLevel,
  ComponentDef,
  NumberFormat,
  ParamDef,
  VisibleWhen,
} from '@magpdf/protocol';
import { mmToPt, ptToMm } from '../geometry';
import { format } from '../i18n';
import { currencyHasCents, parseFigure } from './amountWords';
import { checkGtin, isCode39, isGs1, parseDpi, printerModule } from './barcodes';
import { isDateValue, localDateValue } from './dates';
import {
  airline,
  awbValid,
  blCarrier,
  containerValid,
  correctedAwbNo,
  correctedContainerNo,
  isSeal,
  parseAwbNo,
  parseBl,
  parseContainerNo,
} from './freight';
import {
  checkTemplate,
  fillTemplate,
  hasColumns,
  literalText,
  templateColumns,
  usesSerial,
} from './template';

export type ParamValue = string | number | boolean;

/** 参数哪里不对：`key` 是参数的键（`content`、`checkbox.lineWidth`），`message` 可以直接显示。 */
export interface ParamProblem {
  readonly key: string;
  readonly message: string;
}

/**
 * 能生成、但值得看一眼的地方（和引擎的 `params::advice` 一致）：`warning` 是输入框要标红的（校验位不对），
 * `note` 是一行说明（航司是谁、数值低于建议值）。
 */
export interface ParamAdvice {
  readonly key: string;
  readonly level: AdviceLevel;
  readonly message: string;
}

/** `comp.place`、`comp.update` 的参数里，`content`、`size` 以外可能出现的键。 */
export const OPTIONAL_WIRE_KEYS = [
  'ecLevel',
  'color',
  'border',
  'dateFormat',
  'checkbox',
  'extra',
] as const;

/** 嵌在一个对象里的参数：勾选框的 `checkbox.*`，后加的组件特有的 `extra.*`。 */
const NESTED_KEYS = ['checkbox', 'extra'] as const;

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
  return !param.visibleWhen || holds(def, param.visibleWhen, get);
}

function holds(
  def: ComponentDef,
  condition: VisibleWhen,
  get: (key: string) => ParamValue | undefined,
): boolean {
  const text = textSetting(def, condition.key, get);
  return (
    (!condition.notEmpty || text.trim() !== '') &&
    (condition.equals === undefined || text === condition.equals) &&
    (condition.not === undefined || text !== condition.not) &&
    (!condition.positive || numberSetting(def, condition.key, get) > 0) &&
    (condition.also === undefined || holds(def, condition.also, get))
  );
}

/** 文字参数现在的值：给了的，没给时是默认值；不是文字时是空的。 */
function textSetting(
  def: ComponentDef,
  key: string,
  get: (key: string) => ParamValue | undefined,
): string {
  const value = get(key);
  if (typeof value === 'string') return value;
  if (value !== undefined) return '';
  const fallback = def.params.find((entry) => entry.key === key)?.default;
  return typeof fallback === 'string' ? fallback : '';
}

/** 数值参数现在的值：给了的（属性面板的草稿里是写着的字），没给时是默认值；不是数时是 0。 */
function numberSetting(
  def: ComponentDef,
  key: string,
  get: (key: string) => ParamValue | undefined,
): number {
  const value = get(key) ?? def.params.find((entry) => entry.key === key)?.default;
  const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof number === 'number' && Number.isFinite(number) ? number : 0;
}

function fill(template: string, param: ParamDef, args: Record<string, string> = {}): string {
  return format(template, { label: param.label, ...args });
}

/** 这个参数能写占位符，而且里面写了列名（`{列名}`，按表格批量生成时换掉）。 */
function hasColumnNames(param: ParamDef, text: string): boolean {
  return param.template === true && hasColumns(text);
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
      // 报在协议上的那个键上（`extra.display` 报在 `extra` 上），说明里写全
      const top = key.split('.')[0]!;
      const wire = (OPTIONAL_WIRE_KEYS as readonly string[]).includes(top) ? top : 'extra';
      return { key: wire, message: format(PARAM_MESSAGES.unknown, { component: def.name, key }) };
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
        // 必填只管显示出来的参数（比如选了“自定义”才显示的自定义单位）
        const required =
          param.required === true &&
          paramVisible(def, param, get) &&
          !(param.requiredUnless && holds(def, param.requiredUnless, get));
        const found = checkText(param, text, required);
        if (found) return problem(found.template, found.args);
        if (param.template) {
          const mistake = checkTemplate(text);
          if (mistake?.kind === 'unknown') {
            return problem(PARAM_MESSAGES.placeholder, { text: mistake.text });
          }
          if (mistake) return problem(PARAM_MESSAGES.brace);
        }
        // 写了列名占位符的，换上什么要到批量生成时才知道：条码的格式、校验位这时不查（序号的格式要有 {n} 是
        // 写法，照样查）
        if (
          param.format &&
          text.trim() !== '' &&
          !(param.format !== 'serialFormat' && hasColumnNames(param, text))
        ) {
          // 可以写占位符的，条码的格式按 n = 1、N = 1 填好再查（批量生成时每张另外查）
          const subject = (param.template && fillTemplate(text, '1', '1')) || text;
          const found =
            param.format === 'amountWords'
              ? amountFigureProblem(
                  text,
                  textSetting(def, 'extra.mode', get),
                  textSetting(def, 'extra.currency', get),
                )
              : param.format === 'serialFormat'
                ? usesSerial(text)
                  ? null
                  : PARAM_MESSAGES.needN
                : formatProblem(param.format, subject, def, get);
          if (typeof found === 'string') return problem(found);
          if (found) return problem(found.template, found.args);
        }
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
        if (param.integer && !Number.isInteger(number)) return problem(PARAM_MESSAGES.integer);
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

/** 大写数量与金额的数值哪里不对：数量要是正整数，金额最多两位小数，日元没有小数。 */
function amountFigureProblem(text: string, mode: string, currency: string): string | null {
  const figure = parseFigure(text);
  if (figure === 'tooLarge') return PARAM_MESSAGES.tooLarge;
  if (figure === 'notNumber')
    return mode === 'qtyEn' ? PARAM_MESSAGES.quantity : PARAM_MESSAGES.amount;
  if (mode === 'qtyEn' && (figure.point || figure.integer === 0)) return PARAM_MESSAGES.quantity;
  if (mode === 'amountEn' && figure.cents > 0 && !currencyHasCents(currency)) {
    return PARAM_MESSAGES.noCents;
  }
  return null;
}

const GTIN_LENGTHS = { ean13: 13, upcA: 12, itf14: 14 } as const;

/** 编号、条码内容的格式哪里不对，对时是 null。 */
function formatProblem(
  kind: Exclude<NumberFormat, 'amountWords' | 'serialFormat'>,
  text: string,
  def: ComponentDef,
  get: (key: string) => ParamValue | undefined,
): string | { template: string; args: Record<string, string> } | null {
  switch (kind) {
    case 'containerNo':
      return parseContainerNo(text) ? null : PARAM_MESSAGES.containerNo;
    case 'sealNo':
      return isSeal(text) ? null : PARAM_MESSAGES.sealNo;
    case 'awbNo':
      return parseAwbNo(text) ? null : PARAM_MESSAGES.awbNo;
    case 'blNo':
      return parseBl(text) ? null : PARAM_MESSAGES.blNo;
    case 'gs1':
      return isGs1(text) ? null : PARAM_MESSAGES.gs1;
    case 'code39':
      return isCode39(text) ? null : PARAM_MESSAGES.code39;
    case 'ean13':
    case 'upcA':
    case 'itf14': {
      const found = checkGtin(text, GTIN_LENGTHS[kind]);
      if (found?.kind === 'checkDigit') {
        return {
          template: PARAM_MESSAGES.checkDigit,
          args: { digit: String(found.expected), number: found.corrected },
        };
      }
      return found ? PARAM_MESSAGES[kind] : null;
    }
    case 'dataMatrix': {
      const value = get('extra.gs1');
      const gs1 =
        typeof value === 'boolean'
          ? value
          : def.params.find((param) => param.key === 'extra.gs1')?.default === true;
      return !gs1 || isGs1(text) ? null : PARAM_MESSAGES.gs1;
    }
  }
}

/**
 * 能生成、但值得看一眼的地方，按参数的顺序，和引擎的 `params::advice` 一致：校验位不对、承运人或航司是谁、
 * 数值低于建议值。不显示的参数不提示。参数要先通过 `checkParams`；`get` 同 `checkParams`。
 */
export function paramAdvice(
  def: ComponentDef,
  get: (key: string) => ParamValue | undefined,
): ParamAdvice[] {
  const found: ParamAdvice[] = [];
  for (const param of def.params) {
    if (!paramVisible(def, param, get)) continue;
    const add = (level: AdviceLevel, template: string, args?: Record<string, string>) =>
      found.push({ key: param.key, level, message: fill(template, param, args) });
    const value = get(param.key);
    if (param.warning) {
      const number =
        typeof value === 'number'
          ? value
          : value === undefined && typeof param.default === 'number'
            ? param.default
            : undefined;
      if (number !== undefined && Math.fround(number) < Math.fround(param.warning.below)) {
        add('note', param.warning.message);
      }
    }
    if (param.printerDots) {
      const number =
        typeof value === 'number'
          ? value
          : value === undefined && typeof param.default === 'number'
            ? param.default
            : undefined;
      const dpi = parseDpi(textSetting(def, 'extra.printerDpi', get));
      if (number !== undefined && dpi !== null) {
        const points = unitPoints(param);
        const snapped = printerModule(number, dpi);
        const shown = formatParamNumber(snapped / points);
        // 显示出来一样就不提示
        if (shown !== formatParamNumber(number / points)) {
          add('note', PARAM_MESSAGES.printerDots, {
            dpi: String(dpi),
            value: `${shown} ${param.unit ?? 'pt'}`,
            dots: formatParamNumber(Math.round((snapped * dpi) / 72)),
          });
        }
      }
    }
    const text =
      typeof value === 'string' ? value : typeof param.default === 'string' ? param.default : '';
    // 写了列名占位符的：说一句到时换成什么，校验位一类的提示不给
    if (hasColumnNames(param, text)) {
      const names = templateColumns(text)
        .map((name) => `{${name}}`)
        .join('、');
      const sample = def.kind !== 'text' && def.kind !== 'serial';
      add('note', sample ? PARAM_MESSAGES.fromTableSample : PARAM_MESSAGES.fromTable, { names });
      continue;
    }
    if (!param.format) continue;
    switch (param.format) {
      case 'containerNo': {
        const number = parseContainerNo(text);
        if (!number) break;
        if (!containerValid(number)) {
          add('warning', PARAM_MESSAGES.checkDigit, {
            digit: String(number.expected),
            number: correctedContainerNo(number),
          });
        } else if (number.remainderTen) {
          add('note', PARAM_MESSAGES.remainderTen);
        }
        break;
      }
      case 'awbNo': {
        const number = parseAwbNo(text);
        if (!number) break;
        if (!awbValid(number)) {
          add('warning', PARAM_MESSAGES.checkDigit, {
            digit: String(number.expected),
            number: correctedAwbNo(number, 'dashSpace'),
          });
        }
        const name = airline(number.prefix);
        if (name) add('note', PARAM_MESSAGES.airline, { name });
        else add('note', PARAM_MESSAGES.unknownAirline, { code: number.prefix });
        break;
      }
      case 'blNo': {
        const number = parseBl(text);
        const name = number && blCarrier(number);
        if (name) add('note', PARAM_MESSAGES.carrier, { name });
        break;
      }
      case 'amountWords': {
        const figure = parseFigure(text);
        if (
          textSetting(def, 'extra.mode', get) === 'qtyEn' &&
          textSetting(def, 'extra.unit', get) === 'custom' &&
          typeof figure === 'object' &&
          figure.integer === 1
        ) {
          found.push({
            key: 'extra.customUnit',
            level: 'note',
            message: PARAM_MESSAGES.singularUnit,
          });
        }
        break;
      }
      case 'sealNo':
      case 'serialFormat':
      case 'gs1':
      case 'code39':
      case 'ean13':
      case 'upcA':
      case 'itf14':
      case 'dataMatrix':
        break;
    }
  }
  return found;
}

function checkText(
  param: ParamDef,
  text: string,
  required: boolean,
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
  if (required && text.trim() === '') return { template: PARAM_MESSAGES.required };
  const controls = param.controls ?? (param.type === 'text' ? 'lines' : 'none');
  if (controls === 'none' && /\p{Cc}/u.test(text)) return { template: PARAM_MESSAGES.singleLine };
  if (controls === 'lines' && /\p{Cc}/u.test(text.replace(/[\n\r\t]/g, ''))) {
    return { template: PARAM_MESSAGES.controlChars };
  }
  if (controls === 'anyButNul' && text.includes('\0')) return { template: PARAM_MESSAGES.nul };
  if (param.charset === 'ascii') {
    // 写了列名占位符时只看拿掉占位符以后剩下的字
    const checked = (hasColumnNames(param, text) ? literalText(text) : null) ?? text;
    if (!/^[\x20-\x7e]*$/.test(checked)) return { template: PARAM_MESSAGES.ascii };
  }
  if (param.maxChars !== undefined && [...text].length > param.maxChars) {
    return { template: PARAM_MESSAGES.maxChars, args: { n: String(param.maxChars) } };
  }
  if (param.maxBytes !== undefined && new TextEncoder().encode(text).length > param.maxBytes) {
    return { template: PARAM_MESSAGES.maxBytes, args: { n: String(param.maxBytes) } };
  }
  return null;
}

/** 参数键拆成嵌套对象的名字和里面的键：`checkbox.state` → [`checkbox`, `state`]，`content` → [null, `content`]。 */
export function splitParamKey(key: string): readonly [string | null, string] {
  const dot = key.indexOf('.');
  const outer = dot < 0 ? '' : key.slice(0, dot);
  return (NESTED_KEYS as readonly string[]).includes(outer)
    ? [outer, key.slice(dot + 1)]
    : [null, key];
}

/** 组件参数（`ComponentValues` 的形状）里某个键现在的值；`checkbox.*`、`extra.*` 在嵌套的对象里。 */
export function readParam(values: object, key: string): ParamValue | undefined {
  const all = values as { readonly [key: string]: unknown };
  const [outer, inner] = splitParamKey(key);
  const holder = (outer ? all[outer] : all) as Record<string, unknown> | null | undefined;
  const value = holder?.[inner];
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
    ? value
    : undefined;
}

/** 给了哪些可选键（值不是 `null`、`undefined`）；`extra` 里的每一项写成 `extra.键`，和引擎一样。 */
export function givenKeys(values: object): string[] {
  const all = values as { readonly [key: string]: unknown };
  const keys: string[] = OPTIONAL_WIRE_KEYS.filter((key) => key !== 'extra' && all[key] != null);
  const extra = all.extra as Record<string, unknown> | null | undefined;
  for (const [key, value] of Object.entries(extra ?? {})) {
    if (value != null) keys.push(`extra.${key}`);
  }
  return keys;
}

/** `#rrggbb` 或 `rrggbb`（大小写都行）规整成 `#rrggbb`；写得不对时为 null。 */
export function normalizeHex(text: string): string | null {
  const match = /^#?([0-9a-f]{6})$/i.exec(text.trim());
  return match ? `#${match[1]!.toLowerCase()}` : null;
}
