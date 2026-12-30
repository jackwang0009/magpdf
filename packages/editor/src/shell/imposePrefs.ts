/**
 * 拼版记在本机的两样（《交互设计》6.18）：上次用的设置（范围不记）和用户自己存的预设。读回来的数不在范围里的那一项
 * 用默认值，名字不合格、重名、超过上限的预设丢掉。
 */
import {
  IMPOSE_GAP_MAX_MM,
  IMPOSE_MAX_COPIES,
  IMPOSE_MAX_SIDE,
  IMPOSE_SHEET_MAX_MM,
  IMPOSE_SHEET_MIN_MM,
} from '@magpdf/protocol';
import type { WorkspaceStorage } from '../workspace/workspaces';
import { DEFAULT_IMPOSE_FIELDS, IMPOSE_PAPERS, decimalOf, wholeOf } from './imposeSettings';
import type { ImposeFields, ImposeGeometry, ImposePaper } from './imposeSettings';

export const IMPOSE_PREFS_KEY = 'magpdf.impose';
/** 预设最多存几个 */
export const MAX_IMPOSE_PRESETS = 50;
/** 预设的名字最多几个字 */
export const MAX_PRESET_NAME = 30;

export interface ImposePreset {
  readonly name: string;
  readonly geometry: ImposeGeometry;
}

export interface ImposePrefs {
  readonly last: ImposeFields;
  readonly presets: readonly ImposePreset[];
}

export function loadImposePrefs(storage: WorkspaceStorage | null): ImposePrefs {
  let saved: unknown;
  try {
    saved = JSON.parse(storage?.getItem(IMPOSE_PREFS_KEY) ?? 'null');
  } catch {
    saved = null;
  }
  const record = asRecord(saved);
  return { last: fieldsFrom(asRecord(record.last)), presets: presetsFrom(record.presets) };
}

export function saveImposePrefs(storage: WorkspaceStorage | null, prefs: ImposePrefs): void {
  storage?.setItem(IMPOSE_PREFS_KEY, JSON.stringify(prefs));
}

/** 名字合不合格（两头的空格不算）。 */
export function validPresetName(name: string): boolean {
  const length = [...name.trim()].length;
  return length >= 1 && length <= MAX_PRESET_NAME;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

/** 记下的输入框文字：读得成数、在范围里才用。 */
function text(value: unknown, ok: (text: string) => boolean, fallback: string): string {
  return typeof value === 'string' && ok(value) ? value : fallback;
}

function choice<T extends string>(value: unknown, choices: readonly T[], fallback: T): T {
  return choices.includes(value as T) ? (value as T) : fallback;
}

function flag(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

const between = (min: number, max: number, read: (text: string) => number) => (value: string) => {
  const number = read(value);
  return number >= min && number <= max;
};

const side = between(IMPOSE_SHEET_MIN_MM, IMPOSE_SHEET_MAX_MM, decimalOf);
const count = between(1, IMPOSE_MAX_SIDE, wholeOf);
const margin = between(0, Number.MAX_VALUE, decimalOf);
const gap = between(0, IMPOSE_GAP_MAX_MM, decimalOf);

function fieldsFrom(saved: Record<string, unknown>): ImposeFields {
  const base = DEFAULT_IMPOSE_FIELDS;
  return {
    paper: choice<ImposePaper>(saved.paper, IMPOSE_PAPERS, base.paper),
    width: text(saved.width, side, base.width),
    height: text(saved.height, side, base.height),
    landscape: flag(saved.landscape, base.landscape),
    cols: text(saved.cols, count, base.cols),
    rows: text(saved.rows, count, base.rows),
    top: text(saved.top, margin, base.top),
    right: text(saved.right, margin, base.right),
    bottom: text(saved.bottom, margin, base.bottom),
    left: text(saved.left, margin, base.left),
    gapX: text(saved.gapX, gap, base.gapX),
    gapY: text(saved.gapY, gap, base.gapY),
    scale: choice(saved.scale, ['actual', 'fit'] as const, base.scale),
    rotate: flag(saved.rotate, base.rotate),
    mode: choice(saved.mode, ['once', 'copies', 'fill'] as const, base.mode),
    copies: text(saved.copies, between(1, IMPOSE_MAX_COPIES, wholeOf), base.copies),
    start: text(saved.start, between(1, IMPOSE_MAX_SIDE ** 2, wholeOf), base.start),
    order: choice(saved.order, ['across', 'down'] as const, base.order),
    borders: flag(saved.borders, base.borders),
    annotations: flag(saved.annotations, base.annotations),
  };
}

function geometryFrom(saved: Record<string, unknown>): ImposeGeometry {
  const base = DEFAULT_IMPOSE_FIELDS;
  const number = (value: unknown, ok: (text: string) => boolean, fallback: string) =>
    typeof value === 'number' && ok(String(value)) ? value : Number(fallback);
  return {
    paper: choice<ImposePaper>(saved.paper, IMPOSE_PAPERS, base.paper),
    width: number(saved.width, side, base.width),
    height: number(saved.height, side, base.height),
    landscape: flag(saved.landscape, base.landscape),
    cols: number(saved.cols, count, base.cols),
    rows: number(saved.rows, count, base.rows),
    top: number(saved.top, margin, base.top),
    right: number(saved.right, margin, base.right),
    bottom: number(saved.bottom, margin, base.bottom),
    left: number(saved.left, margin, base.left),
    gapX: number(saved.gapX, gap, base.gapX),
    gapY: number(saved.gapY, gap, base.gapY),
  };
}

function presetsFrom(saved: unknown): ImposePreset[] {
  const presets: ImposePreset[] = [];
  for (const item of Array.isArray(saved) ? saved : []) {
    const { name, geometry } = asRecord(item);
    if (typeof name !== 'string' || !validPresetName(name)) continue;
    const trimmed = name.trim();
    if (presets.some((preset) => preset.name === trimmed)) continue;
    presets.push({ name: trimmed, geometry: geometryFrom(asRecord(geometry)) });
    if (presets.length === MAX_IMPOSE_PRESETS) break;
  }
  return presets;
}
