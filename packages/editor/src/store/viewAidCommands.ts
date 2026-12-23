import type { SnapToggles } from '../document/snapContext';
import type { CommandId } from '../tools/shortcuts';
import type { EditorState, EditorStore } from './editorStore';

/** 「视图」>「吸附到」里各项的命令。 */
const SNAP_TO: Partial<Record<CommandId, keyof SnapToggles>> = {
  'view.snapToPage': 'page',
  'view.snapToObjects': 'objects',
  'view.snapToGuides': 'guides',
  'view.snapToGrid': 'grid',
};

/** 参考线、网格、吸附的命令（《交互设计》8）：菜单、快捷键、右键菜单都走这里。不是这几个时返回 false。 */
export function runViewAidCommand(store: EditorStore, command: CommandId): boolean {
  const state = store.getState();
  const { viewAids } = state;
  const target = SNAP_TO[command];
  if (target) {
    state.setViewAids({ snapTo: { ...viewAids.snapTo, [target]: !viewAids.snapTo[target] } });
    return true;
  }
  switch (command) {
    case 'view.toggleGuides':
      state.setViewAids({ showGuides: !viewAids.showGuides });
      return true;
    case 'view.lockGuides':
      state.setGuidesLocked(!state.guidesLocked);
      return true;
    case 'view.clearGuides':
      if (state.activeDocumentId) state.clearGuides(state.activeDocumentId);
      return true;
    case 'view.toggleGrid':
      state.setViewAids({ showGrid: !viewAids.showGrid });
      return true;
    case 'view.toggleSnap':
      state.setViewAids({ snap: !viewAids.snap });
      return true;
    default:
      return false;
  }
}

/** 菜单里这一项现在打不打勾；不是开关命令时 undefined。 */
export function viewAidChecked(
  { viewAids, guidesLocked }: Pick<EditorState, 'viewAids' | 'guidesLocked'>,
  command: CommandId,
): boolean | undefined {
  const target = SNAP_TO[command];
  if (target) return viewAids.snapTo[target];
  switch (command) {
    case 'view.toggleGuides':
      return viewAids.showGuides;
    case 'view.lockGuides':
      return guidesLocked;
    case 'view.toggleGrid':
      return viewAids.showGrid;
    case 'view.toggleSnap':
      return viewAids.snap;
    default:
      return undefined;
  }
}
