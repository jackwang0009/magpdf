/**
 * 按现在的页面、缩放、参考线、网格和“吸附到”的几个开关组出工具用的吸附（见 {@link SnapContext}）。能吸的东西在开始拖
 * 时才算。
 */
import { translateRect } from '../geometry';
import { cssPxPerPt } from '../view/viewState';
import { gridSteps } from './grid';
import type { GridSettings } from './grid';
import type { GroupScope } from './groups';
import { guidePositions, guidesOnPage } from './guides';
import type { GuideMap } from './guides';
import type { PageLayout } from './pageLayout';
import { SNAP_DISTANCE_PX, buildSnapTargets, snapObjectBoxes } from './snapping';
import type { SnapContext } from './snapping';
import type { PageSnapshot } from './types';

/** 视图菜单「吸附到」里的几项。 */
export interface SnapToggles {
  readonly page: boolean;
  readonly objects: boolean;
  readonly guides: boolean;
  readonly grid: boolean;
}

export interface SnapContextParams {
  readonly layout: PageLayout;
  /** 工具看到的页面（隐藏的对象已经拿掉） */
  readonly pages: readonly PageSnapshot[];
  readonly zoom: number;
  readonly to: SnapToggles;
  /** 参考线；没显示时不给（看不见的不吸） */
  readonly guides?: GuideMap;
  /** 网格设置；网格没显示时不给 */
  readonly grid?: GridSettings;
  /** 进到了哪一组里面 */
  readonly scope?: GroupScope;
}

const NO_GUIDES = { x: [], y: [] };

export function snapContext(params: SnapContextParams): SnapContext {
  const { layout, pages, zoom, to, guides, grid, scope } = params;
  const pxPerPt = cssPxPerPt(zoom);
  const step = to.grid && grid ? gridSteps(grid, pxPerPt)?.step : undefined;
  return {
    threshold: SNAP_DISTANCE_PX / pxPerPt,
    ...(step === undefined ? {} : { gridStep: step }),
    targets(index, exclude) {
      const page = pages[index]!;
      const rect = layout.pageRect(index);
      const objects = to.objects
        ? snapObjectBoxes(page.objects, index, new Set(exclude), scope).map((box) =>
            translateRect(box, rect.x, rect.y),
          )
        : [];
      return buildSnapTargets({
        page: rect,
        pageEdges: to.page,
        objects,
        guides: to.guides && guides ? guidePositions(guidesOnPage(guides, page), rect) : NO_GUIDES,
      });
    },
  };
}
