/**
 * 标尺刻度计算（纯函数）：单位是偏好设置的长度单位（mm、pt、px），原点在当前页左上角。
 * 返回屏幕位置（CSS px）与标签；绘制在 overlay.ts。
 */
export interface RulerTicks {
  /** 主刻度（带数字） */
  readonly major: readonly { readonly pos: number; readonly label: string }[];
  /** 次刻度 */
  readonly minor: readonly number[];
  /** 主刻度间隔（按单位） */
  readonly step: number;
}

const STEPS: readonly number[] = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000];

/** 选择主刻度间隔：两条主刻度至少隔 minMajorPx 像素 */
export function pickRulerStep(pxPerUnit: number, minMajorPx = 48): number {
  for (const step of STEPS) {
    if (step * pxPerUnit >= minMajorPx) return step;
  }
  return STEPS[STEPS.length - 1]!;
}

/**
 * @param originPx 原点（页左上角）在屏幕上的位置（沿标尺方向）
 * @param lengthPx 标尺可见长度
 * @param pxPerUnit 当前缩放下 1 个单位的像素数
 */
export function rulerTicks(originPx: number, lengthPx: number, pxPerUnit: number): RulerTicks {
  const step = pickRulerStep(pxPerUnit);
  const minorPerMajor = step === 1 || step === 2 ? 2 : step === 5 ? 5 : 10;
  const minorStep = step / minorPerMajor;
  const major: { pos: number; label: string }[] = [];
  const minor: number[] = [];
  const first = Math.floor(-originPx / pxPerUnit / minorStep) * minorStep;
  const last = (lengthPx - originPx) / pxPerUnit;
  for (let value = first; value <= last; value += minorStep) {
    const pos = originPx + value * pxPerUnit;
    if (pos < -1 || pos > lengthPx + 1) continue;
    // 浮点累加误差：用四舍五入后的值判断是否主刻度
    const rounded = Math.round(value / minorStep) * minorStep;
    if (Math.abs(rounded / step - Math.round(rounded / step)) < 1e-6) {
      major.push({ pos, label: String(Math.round(rounded)) });
    } else {
      minor.push(pos);
    }
  }
  return { major, minor, step };
}
