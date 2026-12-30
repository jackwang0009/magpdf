import { useEffect, useMemo, useRef, useState } from 'react';
import type { PrintCheck } from '@magpdf/protocol';
import { startUnitCheck, summarizeChecks, uniquePages } from './barcodeCheck';
import type {
  BarcodeCheckRun,
  CheckProgress,
  CheckSummary,
  CheckUnit,
  PageCheck,
} from './barcodeCheck';

export interface BarcodeCheckInput {
  /**
   * 这次检查的指纹（`checkSignature`）：变了就停掉在查的、重新来过。null 是现在不查（宿主没有条码检查、设置还没
   * 填对、没有要打的页）。
   */
  readonly key: string | null;
  /** 要查的单位（页序号和放在第几格，`checkUnits`），重复的只查一次 */
  readonly units: readonly CheckUnit[];
  /** 怎么查一个单位；`key` 不是 null 时才用 */
  readonly checkUnit: ((unit: CheckUnit) => Promise<PrintCheck>) | null;
  /** 指纹停多久没再变才开始查（ms） */
  readonly delayMs: number;
  /** 暂停：停掉在查的，已有的结果留着；不再暂停时从没查的接着查（开始打印之后） */
  readonly paused: boolean;
}

/** 检查做到哪里了（按页数），到现在为止的问题清单，和查到的各个结果（预览上画框用）。 */
export interface BarcodeCheckState {
  readonly done: number;
  readonly total: number;
  readonly finished: boolean;
  readonly summary: CheckSummary;
  readonly results: readonly PageCheck[];
}

interface Stored {
  readonly key: string;
  readonly progress: CheckProgress;
}

/** 一个结果也没有时用的，免得每次渲染都是新数组。 */
const NOTHING: readonly PageCheck[] = [];

/**
 * 打印对话框里的条码检查：`key` 有了就在停 `delayMs` 之后开始一个一个地查，`key` 变了、暂停、组件卸载时停掉。
 * 返回现在的进度和问题清单；`key` 是 null 时返回 null。进度每查完一个更新一次。
 */
export function useBarcodeCheck(input: BarcodeCheckInput): BarcodeCheckState | null {
  const { key, paused, delayMs } = input;
  const [stored, setStored] = useState<Stored | null>(null);
  // 开始查的那一刻用最新一次渲染给的单位、查法和已有的结果；`key` 变了计时就重来
  const latest = useRef({ input, stored });
  useEffect(() => {
    latest.current = { input, stored };
  });

  useEffect(() => {
    if (key === null || paused) return undefined;
    let run: BarcodeCheckRun | null = null;
    const timer = setTimeout(() => {
      const { input: now, stored: before } = latest.current;
      if (now.checkUnit === null) return;
      // 同一个指纹下已经查完的不再查（暂停之后接着查）
      const known = before !== null && before.key === key ? before.progress.results : [];
      run = startUnitCheck(
        now.units,
        now.checkUnit,
        (progress) => setStored({ key, progress }),
        known,
      );
    }, delayMs);
    return () => {
      clearTimeout(timer);
      run?.stop();
    };
  }, [key, paused, delayMs]);

  // 别的指纹留下的结果不算数：设置刚变、新的检查还没开始时按“一页也没查”算
  const progress = stored !== null && stored.key === key ? stored.progress : null;
  const results = progress?.results ?? NOTHING;
  const summary = useMemo(() => summarizeChecks(results), [results]);
  if (key === null) return null;
  const total = progress?.total ?? uniquePages(input.units.map((unit) => unit.page)).length;
  const done = progress?.done ?? 0;
  return { done, total, finished: done >= total, summary, results };
}
