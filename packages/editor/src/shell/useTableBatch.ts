/**
 * “按表格”那一页的状态（《交互设计》6.5）：选的表格、各项选择、检查结果。任何一项变了重新检查（数字框停
 * 0.25 秒）；每份文档上次选的表格和选项记在内存里，对话框关了再开还在。
 */
import { useEffect, useRef, useState } from 'react';
import { ERROR_CODE } from '@magpdf/protocol';
import type { BatchNumbering, BatchTableOptions, BatchTableResult } from '@magpdf/protocol';
import { describeError, isRpcError } from '../engine/transport';
import { t } from '../i18n';
import type { BatchHost, PickedTable } from './editorHost';

/** 数字框停多久才检查（ms）。 */
const DELAY = 250;

/**
 * 对话框里选的。数字框里是写着的字；`headerRow`、`start`、`step` 是 null 时没动过（显示引擎找到的、模板里的
 * 值），空串是删掉了（不给，仍按引擎的）。
 */
export interface TableChoices {
  readonly sheet: string | null;
  readonly headerRow: string | null;
  readonly firstRow: string;
  readonly lastRow: string;
  /** 件数列的字母；空串是每行一张 */
  readonly quantity: string;
  readonly numbering: BatchNumbering;
  readonly start: string | null;
  readonly step: string | null;
  readonly skip: boolean;
}

const FRESH: TableChoices = {
  sheet: null,
  headerRow: null,
  firstRow: '',
  lastRow: '',
  quantity: '',
  numbering: 'continuous',
  start: null,
  step: null,
  skip: false,
};

/** 数字框和件数列都回到默认；工作表、编号方式、跳过照旧。 */
function withDefaults(before: TableChoices): TableChoices {
  const { sheet, numbering, skip } = before;
  return { ...FRESH, sheet, numbering, skip };
}

/** 数字框里写错了的话（那几项还没地方改时）回到默认。 */
function usable(choices: TableChoices): TableChoices {
  return 'bad' in tableOptions(choices) ? withDefaults(choices) : choices;
}

/** 换了表格：和表格里的结构有关的几项回到没选，序号怎么编、跳不跳过照旧。 */
function forNewTable(before: TableChoices): TableChoices {
  const { numbering, start, step, skip } = before;
  return usable({ ...FRESH, numbering, start, step, skip });
}

/** 选项里有没有自己填的、引擎可能不认的几项。 */
function hasOwnValues(options: BatchTableOptions): boolean {
  const { headerRow, firstRow, lastRow, quantity, start, step } = options;
  return [headerRow, firstRow, lastRow, quantity, start, step].some((value) => value !== undefined);
}

/** 一个数字框写得不对：叫什么，是要正整数还是可以写 0。 */
export interface BadNumber {
  readonly field: string;
  readonly zeroAllowed: boolean;
}

/** 填得对时换成协议的选项；哪个数字框写得不对时给出是哪个。 */
export function tableOptions(
  choices: TableChoices,
): { readonly options: BatchTableOptions } | { readonly bad: BadNumber } {
  const wrong: BadNumber[] = [];
  const number = (text: string | null, field: string, zeroAllowed: boolean, max: number) => {
    if (text === null || text.trim() === '') return undefined;
    const value = /^\s*\d+\s*$/.test(text) ? Number(text) : Number.NaN;
    if (value >= (zeroAllowed ? 0 : 1) && value <= max) return value;
    wrong.push({ field, zeroAllowed });
    return undefined;
  };
  // 行号在引擎里是 u32
  const rows = 0xffff_ffff;
  const headerRow = number(choices.headerRow, t.batch.table.headerRow, false, rows);
  const firstRow = number(choices.firstRow, t.batch.table.firstRow, false, rows);
  const lastRow = number(choices.lastRow, t.batch.table.lastRow, false, rows);
  const start = number(choices.start, t.batch.start, true, Number.MAX_SAFE_INTEGER);
  const step = number(choices.step, t.batch.step, false, Number.MAX_SAFE_INTEGER);
  if (wrong[0]) return { bad: wrong[0] };
  return {
    options: {
      ...(choices.sheet === null ? {} : { sheet: choices.sheet }),
      ...(headerRow === undefined ? {} : { headerRow }),
      ...(firstRow === undefined ? {} : { firstRow }),
      ...(lastRow === undefined ? {} : { lastRow }),
      ...(choices.quantity === '' ? {} : { quantity: choices.quantity }),
      // 每行一张时没有“每行重新编号”这回事（那两个单选也不出）
      numbering: choices.quantity === '' ? 'continuous' : choices.numbering,
      ...(start === undefined ? {} : { start }),
      ...(step === undefined ? {} : { step }),
      skip: choices.skip,
    },
  };
}

/** 检查被拒绝的原因。`parameter` 是选项不通（改对话框里的就行），别的是表格读不了。 */
export interface CheckError {
  readonly parameter: boolean;
  readonly message: string;
}

interface Remembered {
  readonly picked: PickedTable;
  readonly choices: TableChoices;
}

/** 每份文档上次选的表格和选项，只记在内存里（按宿主分开，一次运行里只有一个宿主）。 */
const memory = new WeakMap<BatchHost, Map<string, Remembered>>();

function remembered(batch: BatchHost, documentId: string): Remembered | undefined {
  return memory.get(batch)?.get(documentId);
}

/** 主进程不认识表格编号了（程序重启过、选过的太多挤掉了）：记着的那份表格用不了，要重新选。 */
function isTableGone(error: unknown): boolean {
  return isRpcError(error) && error.code === ERROR_CODE.E_TABLE_GONE;
}

/** 宿主能不能按表格生成（三个方法都有）。 */
export function canUseTables(batch: BatchHost): boolean {
  return Boolean(batch.pickTable && batch.checkTable && batch.startTable);
}

export function useTableBatch(batch: BatchHost, documentId: string, active: boolean) {
  const [picked, setPicked] = useState(() => remembered(batch, documentId)?.picked ?? null);
  const [choices, setChoices] = useState(() => {
    const saved = remembered(batch, documentId)?.choices;
    return saved ? usable(saved) : FRESH;
  });
  /** 点“重新读取”、选表格各加一，逼着重新检查 */
  const [revision, setRevision] = useState(0);
  /** 最后一次读出来的结果（换表格时清掉） */
  const [result, setResult] = useState<BatchTableResult | null>(null);
  /** 检查完的是哪一组选择 */
  const [checked, setChecked] = useState<{ key: string; error: CheckError | null } | null>(null);
  /** 选表格、开始生成没成时的原因 */
  const [failure, setFailure] = useState<string | null>(null);
  const delay = useRef(0);
  const picking = useRef(false);

  const parsed = tableOptions(choices);
  const options = 'options' in parsed ? parsed.options : null;
  const bad = 'bad' in parsed ? parsed.bad : null;
  const key = JSON.stringify([picked?.table, revision, options]);
  const stale = picked !== null && checked?.key !== key;

  useEffect(() => {
    if (!picked) {
      memory.get(batch)?.delete(documentId);
      return;
    }
    let documents = memory.get(batch);
    if (!documents) memory.set(batch, (documents = new Map()));
    documents.set(documentId, { picked, choices });
  }, [batch, documentId, picked, choices]);

  /** 编号失效：回到没选表格的样子。 */
  const forget = () => {
    setPicked(null);
    setChoices(forNewTable);
    setResult(null);
    setChecked(null);
  };

  useEffect(() => {
    if (!active || !picked || !options || !stale) return undefined;
    let cancelled = false;
    const timer = setTimeout(() => {
      batch.checkTable!(documentId, picked.table, options).then(
        (found) => {
          if (cancelled) return;
          setResult(found);
          setChecked({ key, error: null });
        },
        (error: unknown) => {
          if (cancelled) return;
          if (isTableGone(error)) {
            forget();
            setFailure(describeError(error));
            return;
          }
          const parameter = isRpcError(error) && error.code === ERROR_CODE.E_INVALID_ARGUMENT;
          // 还什么都没读出来过（换了表格、重开对话框）就被拒绝：那几项还没地方改，回到默认再查一遍，原因照说
          if (parameter && !result && hasOwnValues(options)) {
            delay.current = 0;
            setChoices(withDefaults);
            setFailure(describeError(error));
            return;
          }
          setChecked({ key, error: { parameter, message: describeError(error) } });
        },
      );
    }, delay.current);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
    // key 里有表格、选项和次数；别的每次渲染都是新的，不放进依赖里
  }, [active, batch, documentId, key, stale]);

  /** 改一项选择；`typed` 是数字框（停一会儿再查）。 */
  const change = (patch: Partial<TableChoices>, typed = false) => {
    delay.current = typed ? DELAY : 0;
    setFailure(null);
    // 换工作表：表头在哪一行、生成哪几行、件数列都是那个工作表自己的
    const reset =
      patch.sheet === undefined ? {} : { headerRow: null, firstRow: '', lastRow: '', quantity: '' };
    setChoices((before) => ({ ...before, ...reset, ...patch }));
  };

  const pick = async () => {
    // 对话框开着时再点一下不算
    if (picking.current) return;
    picking.current = true;
    try {
      const found = await batch.pickTable!(documentId);
      if (!found) return;
      delay.current = 0;
      setPicked(found);
      setChoices(forNewTable);
      setResult(null);
      setChecked(null);
      setRevision((count) => count + 1);
      setFailure(null);
    } catch (error) {
      setFailure(describeError(error));
    } finally {
      picking.current = false;
    }
  };

  const reload = () => {
    delay.current = 0;
    setFailure(null);
    setRevision((count) => count + 1);
  };

  /** 开始生成；成了是 true。 */
  const start = async (): Promise<boolean> => {
    if (!picked || !options) return false;
    setFailure(null);
    try {
      await batch.startTable!(documentId, picked.table, options);
      return true;
    } catch (error) {
      if (isTableGone(error)) forget();
      setFailure(describeError(error));
      return false;
    }
  };

  return {
    picked,
    choices,
    result,
    /** 当前选择的检查被拒绝的原因；还没查完时是 null */
    error: !stale ? (checked?.error ?? null) : null,
    /** 当前选择还没检查完 */
    stale,
    bad,
    failure,
    change,
    pick,
    reload,
    start,
  };
}

export type TableBatch = ReturnType<typeof useTableBatch>;
