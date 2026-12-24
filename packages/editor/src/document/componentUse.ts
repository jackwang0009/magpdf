/**
 * 组件面板记的两样（《交互设计》5.1）：“最近使用”里是什么，分类开没开着。
 *
 * “最近使用”记的是面板上的哪一项真的放到了页面上，不是点过哪一项：点着放、拖进去、画线条矩形、图片印章签名放下
 * （印章库里挑的也算）、骑缝章盖好，都由放成功的地方经 `noteComponentUsed` 报给 store。
 */
import type { Strings } from '../i18n/zh-CN';
import { isPlaceable } from './components';
import type { PlaceableComponent } from './components';
import type { ImageKind } from './types';

/** 能进“最近使用”的项目：生成型组件、图片类、线条和矩形、骑缝章。 */
export type RecentComponentId = PlaceableComponent | ImageKind | 'line' | 'rect' | 'seamseal';

/** 组件面板的分类。 */
export type ComponentCategory = keyof Strings['components']['categories'];

/** “最近使用”最多几个。 */
export const RECENT_COMPONENT_LIMIT = 6;

const NOT_PLACEABLE: readonly string[] = ['image', 'seal', 'signature', 'line', 'rect', 'seamseal'];

export function isRecentComponentId(id: unknown): id is RecentComponentId {
  return typeof id === 'string' && (isPlaceable(id) || NOT_PLACEABLE.includes(id));
}

/** 用过 `id` 以后的列表：它排到最前面，最多留 {@link RECENT_COMPONENT_LIMIT} 个。本来就在最前面时原样返回。 */
export function withRecentComponent(
  list: readonly RecentComponentId[],
  id: RecentComponentId,
): readonly RecentComponentId[] {
  if (list[0] === id) return list;
  return [id, ...list.filter((other) => other !== id)].slice(0, RECENT_COMPONENT_LIMIT);
}
