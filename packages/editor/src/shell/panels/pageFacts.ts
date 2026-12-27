/** 页面的几样属性：信息面板的“页面”一节和属性面板没选中对象时的当前页用同一套算法。 */
import type { PageSnapshot } from '../../document/types';
import { format, t } from '../../i18n';
import type { DocumentState } from '../../store/editorStore';
import { documentRestriction, readOnlyReason } from '../../store/pageAccess';
import { lengthNumber, lengthWithUnit } from '../../units';
import type { LengthUnit } from '../../units';
import { paperName } from './paperName';

export interface PageFacts {
  /** 能不能改 */
  readonly editable: keyof typeof t.info.editableStates;
  /** 只能往上添加、只能查看的原因；能改时是 null */
  readonly reason: string | null;
  /** 扫描页；问过引擎的页才有 */
  readonly scan: keyof typeof t.info.scanKinds | undefined;
  /** 对象个数；对象还没读出来时是 null */
  readonly objects: number | null;
}

export function pageFacts(doc: DocumentState, page: PageSnapshot): PageFacts {
  // 页本身连添加都不行、整份文档不许修改的只能查看；只是改不了原有内容的能往上添加
  const blocked = readOnlyReason(page) ?? documentRestriction(doc, 'modify');
  // 引擎打开的页（有页面编号）没有结论时不能说可以修改
  const unchecked = page.key !== undefined && !doc.checkedPages?.has(page.key);
  const [editable, reason] =
    blocked !== null
      ? (['viewOnly', blocked] as const)
      : page.overlayOnly
        ? (['addOnly', format(t.overlayOnly.onePage, { pages: page.index + 1 })] as const)
        : ([unchecked ? 'unchecked' : 'full', null] as const);
  // 识别文字层写上之后，扫描页就有文字层了
  const scan =
    page.scan === 'scan' && page.objects.some((object) => object.ocrText)
      ? 'scanWithText'
      : page.scan;
  return { editable, reason, scan, objects: page.unlisted ? null : page.objects.length };
}

/**
 * 页面尺寸（显示出来的宽 × 高），按偏好设置的单位；`points` 时后面再写一遍 pt（单位就是 pt 时只写一遍）。
 * 对得上常用纸张时写名字。
 */
export function pageSizeText(page: PageSnapshot, unit: LengthUnit, points: boolean): string {
  const size =
    unit === 'pt' || !points
      ? `${lengthNumber(page.width, unit)} × ${lengthWithUnit(page.height, unit)}`
      : format(t.info.pageSizeValue, {
          w: lengthNumber(page.width, unit),
          h: lengthNumber(page.height, unit),
          unit,
          wpt: page.width.toFixed(2),
          hpt: page.height.toFixed(2),
        });
  const paper = paperName(page.width, page.height);
  return paper === null ? size : format(t.info.pagePaper, { size, paper });
}
