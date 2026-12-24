/** 页面尺寸对得上哪种常用纸（信息面板“页面”那一节用）。 */
import { ptToMm } from '../../geometry';
import { format, t } from '../../i18n';
import { PAPER_PRESETS } from '../blankPage';
import type { PaperPresetId } from '../blankPage';

/** 宽、高差在这以内算同一种纸（mm） */
const TOLERANCE_MM = 1;

/** 宽高（mm）按各自平常拿的方向：新建对话框的预设（标签 60×40、50×30 是横着的），加上 A3、A5、Legal。 */
const PAPERS: readonly {
  readonly name: string;
  readonly width: number;
  readonly height: number;
}[] = [
  { name: t.paperNames.a3, width: 297, height: 420 },
  { name: t.paperNames.a5, width: 148, height: 210 },
  { name: t.paperNames.legal, width: 215.9, height: 355.6 },
  ...(Object.keys(PAPER_PRESETS) as PaperPresetId[]).map((id) => ({
    name: t.paperNames[id],
    ...PAPER_PRESETS[id],
  })),
];

/**
 * 页面尺寸（pt，按显示方向）对得上的纸张名字；和这种纸平常的方向不一样时带上“横向”“纵向”。对不上是 null。
 */
export function paperName(width: number, height: number): string | null {
  const w = ptToMm(width);
  const h = ptToMm(height);
  const near = (a: number, b: number) => Math.abs(a - b) <= TOLERANCE_MM;
  const same = PAPERS.find((paper) => near(w, paper.width) && near(h, paper.height));
  if (same) return same.name;
  const turned = PAPERS.find((paper) => near(w, paper.height) && near(h, paper.width));
  if (!turned) return null;
  return format(w > h ? t.paperNames.landscape : t.paperNames.portrait, { name: turned.name });
}
