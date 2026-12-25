// 自定义快捷键（方案 8.4，约定第 2、3 节）：默认表加用户改的算出现在用哪些键，撞了、不许用的键，“快捷键”页上的增删和
// 搜索。都是纯函数，页面只管画。用户改的（`AppSettings.shortcuts`）读进来时不对的忽略，文件里原样留着。
import { format } from '../i18n';
import { SHORTCUT_LIMITS } from '../settings';
import type { ShortcutSettings } from '../settings';
import { commandEntry, commandList } from './commandList';
import { ShortcutMap, defaultShortcutMap, defaultShortcuts } from './shortcuts';
import type { CommandId, KeyLike, Shortcut } from './shortcuts';

/**
 * 快捷键改不了的命令：Esc 取消选择、Tab 收起面板、Delete 删除、方向键微移是固定写法处理的，剪切、复制、粘贴走浏览器的
 * 剪贴板事件。
 */
export const FIXED_COMMANDS: ReadonlySet<CommandId> = new Set<CommandId>([
  'edit.deselect',
  'window.togglePanels',
  'edit.delete',
  'edit.nudgeLeft',
  'edit.nudgeRight',
  'edit.nudgeUp',
  'edit.nudgeDown',
  'edit.nudgeLeftLarge',
  'edit.nudgeRightLarge',
  'edit.nudgeUpLarge',
  'edit.nudgeDownLarge',
  'edit.cut',
  'edit.copy',
  'edit.paste',
]);

/** 这个组合键为什么不能分给这条命令。 */
export type ComboProblem =
  | 'unknown'
  | 'modifier'
  | 'meta'
  | 'space'
  | 'enter'
  | 'reserved'
  | 'clipboard'
  | 'alt'
  | 'system'
  | 'bare';

export interface Combo {
  readonly ctrl: boolean;
  readonly shift: boolean;
  readonly alt: boolean;
  readonly key: string;
}

/** 修饰键本身的 `KeyboardEvent.key` */
const MODIFIERS = new Set(['Control', 'Shift', 'Alt', 'AltGraph', 'Meta']);

const NAMED_KEYS = new Set([
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'ArrowDown',
  'Home',
  'End',
  'PageUp',
  'PageDown',
  'Insert',
  'Delete',
  'Backspace',
  'Tab',
  'Enter',
  'Escape',
  'Space',
]);

function knownKey(key: string): boolean {
  if (NAMED_KEYS.has(key) || MODIFIERS.has(key) || /^F([1-9]|1\d|2[0-4])$/.test(key)) return true;
  // 单个字符：`comboFromEvent` 里字母是大写的，`+`、`_`、`{`、`}` 归并到别的写法上了
  return [...key].length === 1 && !/[\s\p{Cc}+_{}]/u.test(key) && key === key.toUpperCase();
}

/** 按 `comboFromEvent` 的写法拆开组合键；写法不对（顺序、认不出的键）给 null。 */
export function parseCombo(combo: string): Combo | null {
  const parts = combo.split('+');
  const key = parts.pop()!;
  let at = 0;
  const [ctrl, shift, alt] = ['Ctrl', 'Shift', 'Alt'].map((name) => {
    if (parts[at] !== name) return false;
    at += 1;
    return true;
  }) as [boolean, boolean, boolean];
  if (at !== parts.length || !knownKey(key)) return null;
  return { ctrl, shift, alt, key };
}

/** 这个组合键能不能分给 `command`：能给是 null。Win 键在按键时另外查（组合键写法里没有它）。 */
export function comboProblem(command: CommandId, combo: string): ComboProblem | null {
  const parsed = parseCombo(combo);
  if (!parsed) return 'unknown';
  const { ctrl, shift, alt, key } = parsed;
  if (MODIFIERS.has(key)) return 'modifier';
  // Alt+F4、Alt+Tab、Alt+空格、Ctrl+Alt+Delete、Ctrl+Esc、Ctrl+Shift+Esc 由 Windows 拿去
  if (alt && (key === 'F4' || key === 'Tab' || key === 'Space')) return 'system';
  if ((ctrl && alt && key === 'Delete') || (ctrl && key === 'Escape')) return 'system';
  if (key === 'Space') return 'space';
  if (key === 'Enter') return 'enter';
  if (key === 'Escape' || (key === 'Tab' && !ctrl)) return 'reserved';
  if (!ctrl && !alt) {
    if (key.startsWith('Arrow') || ((key === 'Delete' || key === 'Backspace') && !shift)) {
      return 'reserved';
    }
  }
  if (ctrl && !shift && !alt && (key === 'X' || key === 'C' || key === 'V')) return 'clipboard';
  const letterOrDigit = /^[A-Z0-9]$/.test(key);
  if (alt && !ctrl && letterOrDigit) return 'alt';
  if (!ctrl && !shift && !alt && letterOrDigit && !command.startsWith('tool.')) return 'bare';
  return null;
}

const KNOWN: ReadonlySet<string> = new Set(commandList.map((entry) => entry.id));

/**
 * 现在用哪些键：先放用户记的（照命令表的先后，撞了的后一条不要；认不出的命令、写错的、不许用的、固定命令的记录都
 * 不管），再放没记的命令的默认键（用户记走了的不算）。记了空数组的命令没有快捷键。
 */
export function userShortcutMap(user: ShortcutSettings): ShortcutMap {
  const taken = new Set<string>();
  const shortcuts: Shortcut[] = [];
  const add = (command: CommandId, combo: string) => {
    if (taken.has(combo)) return;
    taken.add(combo);
    shortcuts.push({ command, combo });
  };
  const recorded = new Set<CommandId>();
  for (const { id } of commandList) {
    const combos = user[id];
    if (!combos || FIXED_COMMANDS.has(id)) continue;
    recorded.add(id);
    for (const combo of combos.slice(0, SHORTCUT_LIMITS.combos)) {
      if (comboProblem(id, combo) === null) add(id, combo);
    }
  }
  for (const { command, combo } of defaultShortcuts) {
    if (!recorded.has(command)) add(command, combo);
  }
  return new ShortcutMap(shortcuts);
}

/**
 * 导入的快捷键文件里能用的那些（《交互设计》6.8）：不认识的命令、固定的命令、不许用的键、一条命令超过 4 个的、互相
 * 撞的键（照命令表的先后，后一条的不要）都不要。`imported`、`rejected` 按键数，“这条命令不设快捷键”的记录算一条。
 */
export function readImportedShortcuts(file: ShortcutSettings): {
  readonly shortcuts: ShortcutSettings;
  readonly imported: number;
  readonly rejected: number;
} {
  const taken = new Set<string>();
  let shortcuts: ShortcutSettings = {};
  let imported = 0;
  let rejected = 0;
  for (const [command, combos] of Object.entries(file)) {
    if (!KNOWN.has(command) || FIXED_COMMANDS.has(command as CommandId)) {
      rejected += Math.max(1, combos.length);
    }
  }
  for (const { id } of commandList) {
    const combos = file[id];
    if (!combos || FIXED_COMMANDS.has(id)) continue;
    const kept: string[] = [];
    for (const combo of combos) {
      const full = kept.length >= SHORTCUT_LIMITS.combos;
      if (full || taken.has(combo) || comboProblem(id, combo) !== null) {
        rejected += 1;
        continue;
      }
      taken.add(combo);
      kept.push(combo);
    }
    // 原来就是不设快捷键的算一条；键全用不了的那条照默认，不记
    imported += combos.length === 0 ? 1 : kept.length;
    if (combos.length === 0 || kept.length > 0) shortcuts = record(shortcuts, id, kept);
  }
  return { shortcuts, imported, rejected };
}

export interface KeyCommand {
  readonly command: CommandId;
  /** 按着 Shift 打的工具单键：换到这个工具；已经在形状工具上时换下一种形状 */
  readonly shifted: boolean;
}

/** 按下的键是哪条命令；Shift + 工具的单键（这个组合没另外分给别的命令时）也算那个工具。 */
export function resolveKey(map: ShortcutMap, event: KeyLike): KeyCommand | null {
  const command = map.resolve(event);
  if (command) return { command, shifted: false };
  if (!event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return null;
  if (!/^[a-z0-9]$/i.test(event.key)) return null;
  const tool = map.commandFor(event.key.toUpperCase());
  return tool?.startsWith('tool.') ? { command: tool, shifted: true } : null;
}

/** “Shift + 它换下一种形状”里的那个字母；形状工具没有单个字母键、或者 Shift 加它另分给了别的命令时没有。 */
export function shapeCycleKey(map: ShortcutMap): string | undefined {
  return map
    .combosFor('tool.shape')
    .find((combo) => /^[A-Z]$/.test(combo) && map.commandFor(`Shift+${combo}`) === undefined);
}

/** 打字、挪光标用的键（没有 Ctrl、Alt，也不是 F 键）：在输入框里归输入框，不当快捷键。 */
export function isTypingKey(event: KeyLike): boolean {
  return !event.ctrlKey && !event.metaKey && !event.altKey && !/^F\d{1,2}$/.test(event.key);
}

/** 带字母的 Ctrl 组合：没分给命令时也要拦下，别让浏览器自带的“打印网页”“保存网页”这些冒出来。 */
export function isBrowserCombo(event: KeyLike): boolean {
  return Boolean(event.ctrlKey || event.metaKey) && /^[a-z]$/i.test(event.key);
}

/** 菜单、设置里写的样子：和菜单一样是 `Ctrl+Shift+Z`，方向键写成箭头。 */
export function comboLabel(combo: string): string {
  const arrows: Record<string, string> = { Left: '←', Right: '→', Up: '↑', Down: '↓' };
  return combo.replace(/Arrow(Left|Right|Up|Down)$/, (_, side: string) => arrows[side]!);
}

/** 按现在的快捷键写进界面文字：有就用 `template`（`{key}` 处是第一个组合键），没有是空串。 */
export function keyHint(map: ShortcutMap, command: CommandId, template: string): string {
  const combo = map.comboFor(command);
  return combo ? format(template, { key: comboLabel(combo) }) : '';
}

/** 默认的几个键 */
function defaultCombos(command: CommandId): string[] {
  return defaultShortcutMap.combosFor(command);
}

function sameCombos(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((combo, index) => combo === b[index]);
}

/** 记下 `command` 的几个键；和默认的一样就不记了。 */
function record(
  user: ShortcutSettings,
  command: string,
  combos: readonly string[],
): ShortcutSettings {
  const { [command]: _old, ...rest } = user;
  return sameCombos(combos, defaultCombos(command as CommandId))
    ? rest
    : { ...rest, [command]: combos };
}

/** 别的（认得的）命令记着 `combo` 的去掉它。 */
function takeFromOthers(
  user: ShortcutSettings,
  command: CommandId,
  combo: string,
): ShortcutSettings {
  let next = user;
  for (const [id, combos] of Object.entries(user)) {
    if (id === command || !KNOWN.has(id) || !combos.includes(combo)) continue;
    next = record(
      next,
      id,
      combos.filter((other) => other !== combo),
    );
  }
  return next;
}

/** 给 `command` 加一个键：别的命令记着它的从那边拿走（默认用着它的自然就没有了）。 */
export function addCombo(
  user: ShortcutSettings,
  command: CommandId,
  combo: string,
): ShortcutSettings {
  const combos = userShortcutMap(user).combosFor(command);
  if (combos.includes(combo)) return user;
  return record(takeFromOthers(user, command, combo), command, [...combos, combo]);
}

export function removeCombo(
  user: ShortcutSettings,
  command: CommandId,
  combo: string,
): ShortcutSettings {
  const combos = userShortcutMap(user)
    .combosFor(command)
    .filter((other) => other !== combo);
  return record(user, command, combos);
}

/** `command` 改回默认：默认的键被别的命令记走了的，从那边拿回来。 */
export function restoreDefault(user: ShortcutSettings, command: CommandId): ShortcutSettings {
  const { [command]: _old, ...rest } = user;
  return defaultCombos(command).reduce(
    (next: ShortcutSettings, combo) => takeFromOthers(next, command, combo),
    rest,
  );
}

/** 现在的键和默认的不一样（自己改过，或者默认键被别的命令记走了）。 */
export function isChanged(map: ShortcutMap, command: CommandId): boolean {
  return !sameCombos(map.combosFor(command), defaultCombos(command));
}

/** 全部恢复默认：认得的命令的记录全去掉，认不得的（新版本写的）留着。 */
export function resetAll(user: ShortcutSettings): ShortcutSettings {
  return Object.fromEntries(Object.entries(user).filter(([id]) => !KNOWN.has(id)));
}

/**
 * 把 `combo` 给 `command` 要从哪条命令那儿拿走（“快捷键”页上问“换过来”）。快捷键页不列的工具不算，直接拿。
 */
export function conflictingCommand(
  map: ShortcutMap,
  command: CommandId,
  combo: string,
): CommandId | null {
  const owner = map.commandFor(combo);
  if (!owner || owner === command || commandEntry(owner)?.hidden) return null;
  return owner;
}

/** “恢复默认”要从别的命令那儿拿回来的第一个键；没有要拿的是 null。 */
export function restoreConflict(
  map: ShortcutMap,
  command: CommandId,
): { readonly combo: string; readonly owner: CommandId } | null {
  for (const combo of defaultCombos(command)) {
    const owner = conflictingCommand(map, command, combo);
    if (owner) return { combo, owner };
  }
  return null;
}

/** 搜索快捷键页的一行：命令名或键里有这几个字。不分大小写，空格和 `+` 不算（“ctrl z”“ctrl+z”都行）。 */
export function matchesQuery(query: string, label: string, combos: readonly string[]): boolean {
  const squash = (text: string) => text.toLowerCase().replace(/[\s+]/g, '');
  const wanted = squash(query);
  if (wanted === '') return true;
  const texts = [label, ...combos, ...combos.map(comboLabel)];
  // “shift left”也找得到 Shift+ArrowLeft
  texts.push(...combos.map((combo) => combo.replace('Arrow', '')));
  return texts.some((text) => squash(text).includes(wanted));
}
