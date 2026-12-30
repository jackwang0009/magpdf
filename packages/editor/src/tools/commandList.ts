// 命令表：快捷键页列哪些命令、归哪一组、叫什么名字（约定第 3 节）。名字取菜单里现有的文字；先后同时决定两条用户记
// 的快捷键撞了时谁算数（排后面的那条不要，见 `userShortcuts`）。菜单里加了新命令要在这里补上（有测试盯着）。
import { format, t } from '../i18n';
import { panelCommand, WINDOW_PANELS } from '../workspace/workspaceTypes';
import type { CommandId } from './shortcuts';
import { tools } from './tools';

/** 快捷键页的分组：工具排最前，别的照菜单栏的顺序。 */
export const COMMAND_GROUPS = [
  'tool',
  'file',
  'edit',
  'object',
  'text',
  'page',
  'view',
  'window',
  'help',
] as const;

export type CommandGroup = (typeof COMMAND_GROUPS)[number];

export interface CommandEntry {
  readonly id: CommandId;
  readonly group: CommandGroup;
  readonly label: string;
  /** 还没做出来的工具：默认键照样管着，快捷键页不列、撞到了也不问 */
  readonly hidden?: boolean;
}

export function commandGroupLabel(group: CommandGroup): string {
  return group === 'tool' ? t.shortcuts.toolGroup : t.menu[group];
}

const items = t.menuItems;
const names = t.shortcuts;

function group(id: CommandGroup, list: readonly (readonly [CommandId, string])[]): CommandEntry[] {
  return list.map(([command, label]) => ({ id: command, group: id, label }));
}

/** 子菜单里的项目单看名字分不清是什么（“吸附到”下面的“页面”“网格”），带上子菜单的名字。 */
const snapTo = (item: string) => format(names.submenu, { menu: items.snapTo, item });

export const commandList: readonly CommandEntry[] = [
  ...tools.map((tool): CommandEntry => ({
    id: `tool.${tool.id}`,
    group: 'tool',
    label: t.tools[tool.id],
    ...(tool.v1_0 ? {} : { hidden: true }),
  })),
  ...group('file', [
    ['file.new', items.new],
    ['file.open', items.open],
    ['file.close', items.close],
    ['file.save', items.save],
    ['file.saveAs', items.saveAs],
    ['file.optimizeSave', items.optimizeSave],
    ['file.saveTemplate', items.saveTemplate],
    ['file.newOverlay', items.newOverlay],
    ['file.newFromTemplate', items.newFromTemplate],
    ['file.importTemplate', items.importTemplate],
    ['file.manageTemplates', items.manageTemplates],
    ['file.batch', items.batch],
    ['file.exportImages', items.exportImages],
    ['file.print', items.print],
    ['file.exit', items.exit],
  ]),
  ...group('edit', [
    ['edit.undo', items.undo],
    ['edit.redo', items.redo],
    ['edit.cut', items.cut],
    ['edit.copy', items.copy],
    ['edit.paste', items.paste],
    ['edit.pasteInPlace', items.pasteInPlace],
    ['edit.delete', items.delete],
    ['object.dissolve', items.dissolve],
    ['edit.selectAll', items.selectAll],
    ['edit.deselect', items.deselect],
    ['edit.find', items.find],
    ['edit.findNext', items.findNext],
    ['edit.findPrevious', items.findPrevious],
    ['edit.preferences', items.preferences],
    ['edit.nudgeLeft', names.nudge.left],
    ['edit.nudgeRight', names.nudge.right],
    ['edit.nudgeUp', names.nudge.up],
    ['edit.nudgeDown', names.nudge.down],
    ['edit.nudgeLeftLarge', names.nudge.leftLarge],
    ['edit.nudgeRightLarge', names.nudge.rightLarge],
    ['edit.nudgeUpLarge', names.nudge.upLarge],
    ['edit.nudgeDownLarge', names.nudge.downLarge],
  ]),
  ...group('object', [
    ['object.freeTransform', items.freeTransform],
    ['object.flipHorizontal', t.transform.flipHorizontal],
    ['object.flipVertical', t.transform.flipVertical],
    ['object.rotateRight', t.transform.rotateRight],
    ['object.rotateLeft', t.transform.rotateLeft],
    ['object.rotateHalf', t.transform.rotateHalf],
    ['object.alignLeft', t.options.alignLeft],
    ['object.alignCenter', t.options.alignCenter],
    ['object.alignRight', t.options.alignRight],
    ['object.alignTop', t.options.alignTop],
    ['object.alignMiddle', t.options.alignMiddle],
    ['object.alignBottom', t.options.alignBottom],
    ['object.distributeHorizontal', t.transform.distributeHorizontal],
    ['object.distributeVertical', t.transform.distributeVertical],
    ['object.alignToSelection', t.transform.alignToSelection],
    ['object.alignToPage', t.transform.alignToPage],
    ['object.duplicate', items.duplicate],
    ['object.group', items.group],
    ['object.ungroup', items.ungroup],
    ['object.togglePrint', items.togglePrint],
    ['object.explodeForm', items.explodeForm],
    ['object.bringToFront', items.bringToFront],
    ['object.bringForward', items.bringForward],
    ['object.sendBackward', items.sendBackward],
    ['object.sendToBack', items.sendToBack],
    ['object.clipWithShape', items.clipWithShape],
    ['object.releaseClip', items.releaseClip],
    ['object.cropImage', items.cropImage],
    ['object.replaceImage', items.replaceImage],
    ['object.exportOriginal', items.exportOriginal],
    ['object.exportImages', items.exportImages],
  ]),
  ...group('text', [
    ['text.character', items.character],
    ['text.paragraph', items.paragraph],
    ['text.recognizePage', items.recognizePage],
    ['text.findRecognized', items.findRecognized],
  ]),
  ...group('page', [
    ['page.insertBlank', items.insertBlankPage],
    ['page.insertFile', items.insertPagesFromFile],
    ['page.delete', items.deletePages],
    ['page.rotateRight', items.rotatePageRight],
    ['page.rotateLeft', items.rotatePageLeft],
    ['page.rotateHalf', items.rotatePageHalf],
    ['page.resetCrop', items.resetCrop],
    ['page.deskew', items.deskewPages],
    ['page.extract', items.extractPages],
    ['page.split', items.splitPages],
    ['page.impose', items.impose],
  ]),
  ...group('view', [
    ['view.zoomIn', items.zoomIn],
    ['view.zoomOut', items.zoomOut],
    ['view.fitPage', items.fitPage],
    ['view.actualSize', items.actualSize],
    ['view.toggleRulers', items.rulers],
    ['view.toggleGuides', items.guides],
    ['view.lockGuides', items.lockGuides],
    ['view.clearGuides', items.clearGuides],
    ['view.toggleGrid', items.grid],
    ['view.toggleSnap', items.snap],
    ['view.snapToPage', snapTo(t.snapTo.page)],
    ['view.snapToObjects', snapTo(t.snapTo.objects)],
    ['view.snapToGuides', snapTo(t.snapTo.guides)],
    ['view.snapToGrid', snapTo(t.snapTo.grid)],
    ['view.tabOrder', items.showTabOrder],
  ]),
  ...group('window', [
    ['window.resetWorkspace', items.resetWorkspace],
    ['window.togglePanels', items.togglePanels],
    ...WINDOW_PANELS.map((id) => [panelCommand(id), t.panels[id]] as const),
  ]),
  ...group('help', [
    ['help.manual', items.manual],
    ['help.diagnostics', items.diagnostics],
    ['help.about', items.about],
  ]),
];

const byId: ReadonlyMap<CommandId, CommandEntry> = new Map(
  commandList.map((entry) => [entry.id, entry]),
);

export function commandEntry(id: CommandId): CommandEntry | undefined {
  return byId.get(id);
}

/** 提示里怎么叫这条命令：别的组里有同名的（“顺时针旋转 90°”对象和页面各一条）带上组名。 */
export function commandName(id: CommandId): string {
  const entry = byId.get(id);
  if (!entry) return id;
  const shared = commandList.some(
    (other) => other.id !== id && !other.hidden && other.label === entry.label,
  );
  return shared
    ? format(names.submenu, { menu: commandGroupLabel(entry.group), item: entry.label })
    : entry.label;
}
