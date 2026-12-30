import type { PanelCommand } from '../workspace/workspaceTypes';
import type { ToolId } from './tools';
import { tools } from './tools';

/**
 * 快捷键 → 命令（方案 8.4、《交互设计》第 8 节）。这里是默认表；现在实际用的是默认表加用户改的（`userShortcuts`），放在
 * store 的 `shortcutMap` 里。
 * 组合键写法：修饰键按 Ctrl、Shift、Alt 的顺序，用 `+` 连接，最后是 KeyboardEvent.key 的规范形式
 * （字母大写，如 `Ctrl+Shift+Z`、`Shift+ArrowLeft`、`Ctrl+0`）。
 */
export type CommandId =
  | `tool.${ToolId}`
  | 'view.zoomIn'
  | 'view.zoomOut'
  | 'view.fitPage'
  | 'view.actualSize'
  | 'view.toggleRulers'
  | 'view.toggleGuides'
  | 'view.lockGuides'
  | 'view.clearGuides'
  | 'view.toggleGrid'
  | 'view.toggleSnap'
  | 'view.snapToPage'
  | 'view.snapToObjects'
  | 'view.snapToGuides'
  | 'view.snapToGrid'
  | 'view.tabOrder'
  | 'edit.undo'
  | 'edit.redo'
  | 'edit.selectAll'
  | 'edit.deselect'
  | 'edit.find'
  | 'edit.findNext'
  | 'edit.findPrevious'
  | 'edit.preferences'
  | 'edit.delete'
  | 'edit.cut'
  | 'edit.copy'
  | 'edit.paste'
  | 'edit.pasteInPlace'
  | 'object.duplicate'
  | 'edit.nudgeLeft'
  | 'edit.nudgeRight'
  | 'edit.nudgeUp'
  | 'edit.nudgeDown'
  | 'edit.nudgeLeftLarge'
  | 'edit.nudgeRightLarge'
  | 'edit.nudgeUpLarge'
  | 'edit.nudgeDownLarge'
  | 'object.bringForward'
  | 'object.sendBackward'
  | 'object.bringToFront'
  | 'object.sendToBack'
  | 'object.explodeForm'
  | 'object.dissolve'
  | 'object.clipWithShape'
  | 'object.releaseClip'
  | 'object.group'
  | 'object.ungroup'
  | 'object.togglePrint'
  | 'object.freeTransform'
  | 'object.flipHorizontal'
  | 'object.flipVertical'
  | 'object.rotateRight'
  | 'object.rotateLeft'
  | 'object.rotateHalf'
  | 'object.alignLeft'
  | 'object.alignCenter'
  | 'object.alignRight'
  | 'object.alignTop'
  | 'object.alignMiddle'
  | 'object.alignBottom'
  | 'object.distributeHorizontal'
  | 'object.distributeVertical'
  | 'object.alignToSelection'
  | 'object.alignToPage'
  | 'object.exportImages'
  | 'object.cropImage'
  | 'object.replaceImage'
  | 'object.exportOriginal'
  | 'text.character'
  | 'text.paragraph'
  | 'text.recognizePage'
  | 'text.findRecognized'
  | 'page.insertBlank'
  | 'page.insertFile'
  | 'page.delete'
  | 'page.rotateRight'
  | 'page.rotateLeft'
  | 'page.rotateHalf'
  | 'page.resetCrop'
  | 'page.deskew'
  | 'page.extract'
  | 'page.split'
  | 'page.impose'
  | 'file.new'
  | 'file.open'
  | 'file.save'
  | 'file.saveAs'
  | 'file.optimizeSave'
  | 'file.saveTemplate'
  | 'file.newOverlay'
  | 'file.newFromTemplate'
  | 'file.importTemplate'
  | 'file.manageTemplates'
  | 'file.batch'
  | 'file.exportImages'
  | 'file.print'
  | 'file.close'
  | 'file.exit'
  | 'window.togglePanels'
  | PanelCommand
  | 'window.toggleFrameStats'
  | 'window.benchmark'
  | 'window.resetWorkspace'
  | 'help.about'
  | 'help.manual'
  | 'help.diagnostics';

export interface Shortcut {
  readonly combo: string;
  readonly command: CommandId;
}

export const defaultShortcuts: readonly Shortcut[] = [
  ...tools.map((tool): Shortcut => ({ combo: tool.key, command: `tool.${tool.id}` })),
  { combo: 'Ctrl+0', command: 'view.fitPage' },
  { combo: 'Ctrl+1', command: 'view.actualSize' },
  { combo: 'Ctrl+=', command: 'view.zoomIn' },
  { combo: 'Ctrl+-', command: 'view.zoomOut' },
  { combo: 'Ctrl+R', command: 'view.toggleRulers' },
  // 参考线、网格：和 Photoshop 一样
  { combo: 'Ctrl+;', command: 'view.toggleGuides' },
  { combo: 'Ctrl+Alt+;', command: 'view.lockGuides' },
  { combo: "Ctrl+'", command: 'view.toggleGrid' },
  { combo: 'Ctrl+Z', command: 'edit.undo' },
  { combo: 'Ctrl+Shift+Z', command: 'edit.redo' },
  { combo: 'Ctrl+A', command: 'edit.selectAll' },
  { combo: 'Escape', command: 'edit.deselect' },
  { combo: 'Delete', command: 'edit.delete' },
  { combo: 'Backspace', command: 'edit.delete' },
  // 剪切、复制、粘贴：按键不在这里拦，走浏览器的 cut、copy、paste 事件（见 `clipboardCommands`），这里只给菜单显示
  { combo: 'Ctrl+X', command: 'edit.cut' },
  { combo: 'Ctrl+C', command: 'edit.copy' },
  { combo: 'Ctrl+V', command: 'edit.paste' },
  // 浏览器自己的 Ctrl+Shift+V 只给 paste 事件纯文字：原位粘贴自己读系统剪贴板
  { combo: 'Ctrl+Shift+V', command: 'edit.pasteInPlace' },
  { combo: 'Ctrl+J', command: 'object.duplicate' },
  { combo: 'ArrowLeft', command: 'edit.nudgeLeft' },
  { combo: 'ArrowRight', command: 'edit.nudgeRight' },
  { combo: 'ArrowUp', command: 'edit.nudgeUp' },
  { combo: 'ArrowDown', command: 'edit.nudgeDown' },
  { combo: 'Shift+ArrowLeft', command: 'edit.nudgeLeftLarge' },
  { combo: 'Shift+ArrowRight', command: 'edit.nudgeRightLarge' },
  { combo: 'Shift+ArrowUp', command: 'edit.nudgeUpLarge' },
  { combo: 'Shift+ArrowDown', command: 'edit.nudgeDownLarge' },
  // 和 Illustrator、InDesign 一样
  { combo: 'Ctrl+]', command: 'object.bringForward' },
  { combo: 'Ctrl+[', command: 'object.sendBackward' },
  { combo: 'Ctrl+Shift+]', command: 'object.bringToFront' },
  { combo: 'Ctrl+Shift+[', command: 'object.sendToBack' },
  // 自由变换：和 Photoshop 一样
  { combo: 'Ctrl+T', command: 'object.freeTransform' },
  // 编组：和 Illustrator、InDesign 一样
  { combo: 'Ctrl+G', command: 'object.group' },
  { combo: 'Ctrl+Shift+G', command: 'object.ungroup' },
  // 剪切路径：和 Illustrator 的建立、释放剪切蒙版一样
  { combo: 'Ctrl+7', command: 'object.clipWithShape' },
  { combo: 'Ctrl+Alt+7', command: 'object.releaseClip' },
  // 查找条：整篇文档里找字（《交互设计》6.17）
  { combo: 'Ctrl+F', command: 'edit.find' },
  { combo: 'F3', command: 'edit.findNext' },
  { combo: 'Shift+F3', command: 'edit.findPrevious' },
  { combo: 'Ctrl+N', command: 'file.new' },
  { combo: 'Ctrl+O', command: 'file.open' },
  { combo: 'Ctrl+S', command: 'file.save' },
  { combo: 'Ctrl+Shift+S', command: 'file.saveAs' },
  { combo: 'Ctrl+P', command: 'file.print' },
  { combo: 'Ctrl+W', command: 'file.close' },
  { combo: 'Ctrl+K', command: 'edit.preferences' },
  { combo: 'Tab', command: 'window.togglePanels' },
];

/** KeyboardEvent 里本模块用到的字段，便于测试时构造。 */
export interface KeyLike {
  readonly key: string;
  /** 物理键位（`Semicolon`、`Quote` 这些），中文输入法下标点键要靠它认 */
  readonly code?: string;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly metaKey?: boolean;
}

/** 把按键事件规范成组合键字符串；`+`/`=` 和 `-`/`_` 归并，这样 Ctrl+Shift+= 也算放大。 */
export function comboFromEvent(event: KeyLike): string {
  let key = event.key;
  let shift = event.shiftKey;
  if (key === '+' || key === '=') {
    key = '=';
    shift = false;
  } else if (key === '-' || key === '_') {
    key = '-';
    shift = false;
  } else if (key === '{' || key === '}') {
    // 美式键盘上按着 Shift 打出来的是 { }，组合键里仍写成 [ ]，Shift 单列
    key = key === '{' ? '[' : ']';
  } else if (key === ' ') {
    key = 'Space';
  } else if ((event.code === 'Semicolon' || event.code === 'Quote') && !/^[a-z0-9]$/i.test(key)) {
    // 中文输入法下分号、引号键给的 `key` 是全角标点（`；`、`‘`）甚至 `Process`，按着 Shift 是 `:`、`"`：按键位认。
    // 别的键盘布局上这两个键位是字母的照字母算
    key = event.code === 'Semicolon' ? ';' : "'";
  } else if (key.length === 1) {
    // 单个字母或数字的大小写由 Shift 决定，组合键里仍把 Shift 单列
    key = key.toUpperCase();
  }
  const parts: string[] = [];
  if (event.ctrlKey || event.metaKey) parts.push('Ctrl');
  if (shift) parts.push('Shift');
  if (event.altKey) parts.push('Alt');
  parts.push(key);
  return parts.join('+');
}

export class ShortcutMap {
  private readonly byCombo = new Map<string, CommandId>();

  constructor(shortcuts: readonly Shortcut[] = defaultShortcuts) {
    for (const shortcut of shortcuts) {
      if (this.byCombo.has(shortcut.combo)) {
        throw new Error(`快捷键冲突：${shortcut.combo}`);
      }
      this.byCombo.set(shortcut.combo, shortcut.command);
    }
  }

  resolve(event: KeyLike): CommandId | undefined {
    return this.byCombo.get(comboFromEvent(event));
  }

  /** 这个组合键给了哪条命令。 */
  commandFor(combo: string): CommandId | undefined {
    return this.byCombo.get(combo);
  }

  /** 某命令的快捷键（用于菜单右侧的提示），没有时返回 undefined。 */
  comboFor(command: CommandId): string | undefined {
    return this.combosFor(command)[0];
  }

  /** 某命令的全部快捷键，照记的先后（菜单上写第一个）。 */
  combosFor(command: CommandId): string[] {
    const combos: string[] = [];
    for (const [combo, cmd] of this.byCombo) {
      if (cmd === command) combos.push(combo);
    }
    return combos;
  }
}

export const defaultShortcutMap = new ShortcutMap();

const TRANSFORM_COMMANDS: ReadonlySet<CommandId> = new Set<CommandId>([
  'edit.undo',
  'edit.deselect',
  'edit.preferences',
  'edit.nudgeLeft',
  'edit.nudgeRight',
  'edit.nudgeUp',
  'edit.nudgeDown',
  'edit.nudgeLeftLarge',
  'edit.nudgeRightLarge',
  'edit.nudgeUpLarge',
  'edit.nudgeDownLarge',
  'object.flipHorizontal',
  'object.flipVertical',
  'object.rotateRight',
  'object.rotateLeft',
  'object.rotateHalf',
]);

/**
 * 变换状态下还能做的命令：缩放视图、换工具（按“确定”算）、保存打印这些文件命令（先确定）、窗口和帮助；撤销、取消、
 * 微移、翻转、旋转作用在变换框上。别的改文档的命令灰着。
 */
export function allowedWhileTransforming(command: CommandId): boolean {
  if (command === 'view.tabOrder') return false;
  return /^(view|tool|window|help|file)\./.test(command) || TRANSFORM_COMMANDS.has(command);
}

/** 回车按在按钮、链接、菜单项、输入框上是按它们自己的，画布不抢。 */
export function isActionTarget(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    target.closest(
      'button, a[href], input, select, textarea, summary, [contenteditable]:not([contenteditable="false"]), [role="button"], [role="menuitem"], [role="menuitemradio"], [role="radio"], [role="checkbox"]',
    ) !== null
  );
}

/** 事件目标是否正在输入文字（输入框、可编辑区域），此时不处理单键快捷键。 */
export function isTextInputTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') {
    const type = (target as HTMLInputElement).type;
    return type !== 'checkbox' && type !== 'radio' && type !== 'button' && type !== 'range';
  }
  return false;
}
