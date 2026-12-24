/**
 * 组件面板记在本机的两样：“最近使用”和各分类开没开着（《交互设计》5.1）。读不出来、认不出的当没记过。
 */
import { isRecentComponentId, RECENT_COMPONENT_LIMIT } from '../document/componentUse';
import type { ComponentCategory, RecentComponentId } from '../document/componentUse';
import { t } from '../i18n';
import type { WorkspaceStorage } from '../workspace/workspaces';

/** 本地存储里的键。 */
export const RECENT_COMPONENTS_KEY = 'magpdf.components.recent';
export const COMPONENT_GROUPS_KEY = 'magpdf.components.open';

/** 记过的“最近使用”，新的在前；认不出的编号丢掉，重复的只留前面那个。 */
export function loadRecentComponents(
  storage: WorkspaceStorage | null,
): readonly RecentComponentId[] {
  const saved = parse(storage, RECENT_COMPONENTS_KEY);
  if (!Array.isArray(saved)) return [];
  return [...new Set(saved.filter(isRecentComponentId))].slice(0, RECENT_COMPONENT_LIMIT);
}

export function saveRecentComponents(
  storage: WorkspaceStorage | null,
  list: readonly RecentComponentId[],
): void {
  storage?.setItem(RECENT_COMPONENTS_KEY, JSON.stringify(list));
}

/** 记过开合状态的分类。没记过的不在里面，界面照默认显示。 */
export function loadComponentGroups(
  storage: WorkspaceStorage | null,
): Partial<Record<ComponentCategory, boolean>> {
  const saved = parse(storage, COMPONENT_GROUPS_KEY);
  const groups: Partial<Record<ComponentCategory, boolean>> = {};
  if (typeof saved !== 'object' || saved === null) return groups;
  for (const category of Object.keys(t.components.categories) as ComponentCategory[]) {
    const open = (saved as Record<string, unknown>)[category];
    if (typeof open === 'boolean') groups[category] = open;
  }
  return groups;
}

export function saveComponentGroups(
  storage: WorkspaceStorage | null,
  groups: Partial<Record<ComponentCategory, boolean>>,
): void {
  storage?.setItem(COMPONENT_GROUPS_KEY, JSON.stringify(groups));
}

function parse(storage: WorkspaceStorage | null, key: string): unknown {
  try {
    return JSON.parse(storage?.getItem(key) ?? 'null');
  } catch {
    return null;
  }
}
