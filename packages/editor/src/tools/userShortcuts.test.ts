import { describe, expect, it } from 'vitest';
import { defaultShortcutMap } from './shortcuts';
import type { CommandId, KeyLike } from './shortcuts';
import {
  addCombo,
  comboLabel,
  comboProblem,
  conflictingCommand,
  isBrowserCombo,
  isChanged,
  isTypingKey,
  keyHint,
  matchesQuery,
  parseCombo,
  readImportedShortcuts,
  removeCombo,
  resetAll,
  resolveKey,
  restoreConflict,
  restoreDefault,
  shapeCycleKey,
  userShortcutMap,
} from './userShortcuts';
import type { ComboProblem } from './userShortcuts';

function key(value: string, mods: Partial<KeyLike> = {}): KeyLike {
  return { key: value, ctrlKey: false, shiftKey: false, altKey: false, ...mods };
}

describe('用户改过的快捷键', () => {
  it('没改时和默认的一样', () => {
    const map = userShortcutMap({});
    expect(map.combosFor('edit.delete')).toEqual(['Delete', 'Backspace']);
    expect(map.comboFor('file.save')).toBe('Ctrl+S');
    expect(map.comboFor('tool.select')).toBe('V');
    expect(map.comboFor('object.alignLeft')).toBeUndefined();
  });

  it('记了的用记的那几个，空数组是没有，没记的用默认的', () => {
    const map = userShortcutMap({
      'object.group': ['Ctrl+Alt+G', 'F2'],
      'view.fitPage': [],
    });
    expect(map.combosFor('object.group')).toEqual(['Ctrl+Alt+G', 'F2']);
    expect(map.commandFor('Ctrl+G')).toBeUndefined();
    expect(map.combosFor('view.fitPage')).toEqual([]);
    expect(map.comboFor('object.ungroup')).toBe('Ctrl+Shift+G');
  });

  it('用户把 A 的键给了 B，A 没另外记：A 就没有这个键了', () => {
    const map = userShortcutMap({ 'object.duplicate': ['Ctrl+J', 'Ctrl+G'] });
    expect(map.commandFor('Ctrl+G')).toBe('object.duplicate');
    expect(map.combosFor('object.group')).toEqual([]);
  });

  it('两条记的撞了：按命令表的先后，后一条不要', () => {
    // 文件组排在对象组前面，和记录里写的先后无关
    const map = userShortcutMap({
      'object.group': ['Ctrl+Alt+K'],
      'file.save': ['Ctrl+Alt+K'],
    });
    expect(map.commandFor('Ctrl+Alt+K')).toBe('file.save');
    expect(map.combosFor('object.group')).toEqual([]);
  });

  it('认不出的命令、写错的、不许用的组合键、固定命令的记录都不管', () => {
    const map = userShortcutMap({
      'future.command': ['Ctrl+Alt+Q'],
      'object.group': ['ctrl+g', 'Ctrl+Alt+Delete', 'Space', 'Ctrl+Alt+G'],
      'edit.delete': ['Ctrl+Alt+D'],
      'edit.copy': [],
      'window.togglePanels': [],
    });
    expect(map.combosFor('object.group')).toEqual(['Ctrl+Alt+G']);
    expect(map.commandFor('Ctrl+Alt+Q')).toBeUndefined();
    expect(map.commandFor('Ctrl+Alt+D')).toBeUndefined();
    expect(map.combosFor('edit.delete')).toEqual(['Delete', 'Backspace']);
    expect(map.comboFor('edit.copy')).toBe('Ctrl+C');
    expect(map.comboFor('window.togglePanels')).toBe('Tab');
  });

  it('工具的单键也能改', () => {
    const map = userShortcutMap({ 'tool.select': ['S'], 'tool.hand': ['V'] });
    expect(map.resolve(key('s'))).toBe('tool.select');
    expect(map.resolve(key('v'))).toBe('tool.hand');
    expect(map.resolve(key('h'))).toBeUndefined();
  });

  it('组合键照 comboFromEvent 的写法认', () => {
    expect(parseCombo('Ctrl+Shift+]')).toEqual({ ctrl: true, shift: true, alt: false, key: ']' });
    expect(parseCombo("Ctrl+'")).toEqual({ ctrl: true, shift: false, alt: false, key: "'" });
    expect(parseCombo('F12')?.key).toBe('F12');
    for (const combo of [
      'Shift+Ctrl+A',
      'Ctrl+Ctrl+A',
      'Ctrl+a',
      'Win+A',
      'Ctrl+',
      'Ctrl++',
      'Ctrl+{',
      'Ctrl+Process',
      'F25',
      '',
    ]) {
      expect(parseCombo(combo), combo).toBeNull();
    }
  });

  it('不许分出去的键', () => {
    const cases: [string, ComboProblem][] = [
      ['Ctrl+Control', 'modifier'],
      ['Alt+A', 'alt'],
      ['Shift+Alt+1', 'alt'],
      ['Alt+F4', 'system'],
      ['Alt+Tab', 'system'],
      ['Alt+Space', 'system'],
      ['Ctrl+Alt+Delete', 'system'],
      ['Ctrl+Escape', 'system'],
      ['Ctrl+Shift+Escape', 'system'],
      ['Space', 'space'],
      ['Ctrl+Space', 'space'],
      ['Enter', 'enter'],
      ['Ctrl+Enter', 'enter'],
      ['Escape', 'reserved'],
      ['Tab', 'reserved'],
      ['Shift+Tab', 'reserved'],
      ['Delete', 'reserved'],
      ['Backspace', 'reserved'],
      ['ArrowUp', 'reserved'],
      ['Shift+ArrowLeft', 'reserved'],
      ['Ctrl+X', 'clipboard'],
      ['Ctrl+C', 'clipboard'],
      ['Ctrl+V', 'clipboard'],
      ['A', 'bare'],
      ['7', 'bare'],
      ['ctrl+a', 'unknown'],
    ];
    for (const [combo, problem] of cases) {
      expect(comboProblem('object.group', combo), combo).toBe(problem);
    }
    for (const combo of [
      'F1',
      'F5',
      'Ctrl+F4',
      'Ctrl+Tab',
      'Ctrl+ArrowUp',
      'Shift+Delete',
      'Ctrl+Backspace',
      'Ctrl+Shift+V',
      'Shift+A',
      'Alt+;',
      'Ctrl+Alt+G',
      'Ctrl+Shift+X',
      ';',
    ]) {
      expect(comboProblem('object.group', combo), combo).toBeNull();
    }
    // 单个字母、数字给工具可以
    expect(comboProblem('tool.zoom', 'A')).toBeNull();
    expect(comboProblem('tool.zoom', '7')).toBeNull();
  });
});

describe('快捷键页上的增删', () => {
  it('添加：记下原来的几个加新的', () => {
    const user = addCombo({}, 'object.group', 'Ctrl+Alt+G');
    expect(user).toEqual({ 'object.group': ['Ctrl+G', 'Ctrl+Alt+G'] });
    expect(addCombo(user, 'object.group', 'Ctrl+G')).toBe(user);
  });

  it('换过来：默认用着的不用记，记着的从它的记录里拿掉', () => {
    // Ctrl+G 本来是编组（默认）
    let user = addCombo({}, 'object.duplicate', 'Ctrl+G');
    expect(user).toEqual({ 'object.duplicate': ['Ctrl+J', 'Ctrl+G'] });
    expect(userShortcutMap(user).combosFor('object.group')).toEqual([]);
    // 再给撤销：从复制对象的记录里拿掉，复制对象回到和默认一样，不记了
    user = addCombo(user, 'edit.undo', 'Ctrl+G');
    expect(user).toEqual({ 'edit.undo': ['Ctrl+Z', 'Ctrl+G'] });
    expect(userShortcutMap(user).comboFor('object.duplicate')).toBe('Ctrl+J');
  });

  it('换过来时认不得的命令的记录原样', () => {
    const user = addCombo({ 'future.command': ['Ctrl+Alt+K'] }, 'file.save', 'Ctrl+Alt+K');
    expect(user['future.command']).toEqual(['Ctrl+Alt+K']);
    expect(userShortcutMap(user).commandFor('Ctrl+Alt+K')).toBe('file.save');
  });

  it('去掉：默认键去掉后记空数组；改回和默认一样时不记', () => {
    expect(removeCombo({}, 'view.fitPage', 'Ctrl+0')).toEqual({ 'view.fitPage': [] });
    const user = addCombo({}, 'view.fitPage', 'F2');
    expect(removeCombo(user, 'view.fitPage', 'F2')).toEqual({});
  });

  it('恢复默认：默认键被别的命令记走了的拿回来', () => {
    const user = addCombo(removeCombo({}, 'object.group', 'Ctrl+G'), 'object.duplicate', 'Ctrl+G');
    const map = userShortcutMap(user);
    expect(isChanged(map, 'object.group')).toBe(true);
    expect(restoreConflict(map, 'object.group')).toEqual({
      combo: 'Ctrl+G',
      owner: 'object.duplicate',
    });
    const restored = restoreDefault(user, 'object.group');
    expect(restored).toEqual({});
    expect(restoreConflict(userShortcutMap({ 'object.group': [] }), 'object.group')).toBeNull();
  });

  it('默认键被记走的命令也算改过', () => {
    const map = userShortcutMap({ 'object.duplicate': ['Ctrl+G'] });
    expect(isChanged(map, 'object.group')).toBe(true);
    expect(isChanged(map, 'object.duplicate')).toBe(true);
    expect(isChanged(map, 'object.ungroup')).toBe(false);
  });

  it('全部恢复默认：认得的全去掉，认不得的留着', () => {
    expect(
      resetAll({ 'object.group': ['F2'], 'tool.pen': ['F3'], 'future.command': ['F4'] }),
    ).toEqual({ 'future.command': ['F4'] });
  });

  it('撞到谁：自己、没分给别人的、快捷键页不列的工具都不问', () => {
    const map = userShortcutMap({});
    expect(conflictingCommand(map, 'object.duplicate', 'Ctrl+G')).toBe('object.group');
    expect(conflictingCommand(map, 'object.group', 'Ctrl+G')).toBeNull();
    expect(conflictingCommand(map, 'object.group', 'Ctrl+Alt+G')).toBeNull();
    // A 是还没做的直接选择工具
    expect(conflictingCommand(map, 'tool.select', 'A')).toBeNull();
  });
});

describe('按键', () => {
  it('Shift + 工具的单键也算那个工具（给别的命令了就归那条命令）', () => {
    const map = userShortcutMap({});
    expect(resolveKey(map, key('U', { shiftKey: true }))).toEqual({
      command: 'tool.shape',
      shifted: true,
    });
    expect(resolveKey(map, key('u'))).toEqual({ command: 'tool.shape', shifted: false });
    expect(resolveKey(map, key('g', { ctrlKey: true }))).toEqual({
      command: 'object.group',
      shifted: false,
    });
    expect(resolveKey(map, key('S', { shiftKey: true, ctrlKey: true, altKey: true }))).toBeNull();
    const taken = userShortcutMap({ 'object.group': ['Shift+U'] });
    expect(resolveKey(taken, key('U', { shiftKey: true }))).toEqual({
      command: 'object.group',
      shifted: false,
    });
  });

  it('换形状的提示写形状工具的单个字母键', () => {
    expect(shapeCycleKey(defaultShortcutMap)).toBe('U');
    expect(shapeCycleKey(userShortcutMap({ 'tool.shape': ['Ctrl+Alt+U', 'R'] }))).toBe('R');
    expect(shapeCycleKey(userShortcutMap({ 'tool.shape': ['F2'] }))).toBeUndefined();
    expect(shapeCycleKey(userShortcutMap({ 'object.group': ['Shift+U'] }))).toBeUndefined();
  });

  it('打字的键、浏览器的 Ctrl 组合', () => {
    expect(isTypingKey(key('P', { shiftKey: true }))).toBe(true);
    expect(isTypingKey(key('ArrowLeft'))).toBe(true);
    expect(isTypingKey(key('F2'))).toBe(false);
    expect(isTypingKey(key('p', { ctrlKey: true }))).toBe(false);
    expect(isTypingKey(key('p', { altKey: true }))).toBe(false);
    expect(isBrowserCombo(key('h', { ctrlKey: true }))).toBe(true);
    expect(isBrowserCombo(key('h', { metaKey: true }))).toBe(true);
    expect(isBrowserCombo(key('h'))).toBe(false);
    expect(isBrowserCombo(key('=', { ctrlKey: true }))).toBe(false);
  });
});

describe('显示和搜索', () => {
  it('方向键写成箭头', () => {
    expect(comboLabel('Shift+ArrowLeft')).toBe('Shift+←');
    expect(comboLabel('Ctrl+ArrowUp')).toBe('Ctrl+↑');
    expect(comboLabel('Ctrl+Shift+Z')).toBe('Ctrl+Shift+Z');
  });

  it('提示里提键：没有快捷键时整段不写', () => {
    expect(keyHint(defaultShortcutMap, 'edit.undo', '（{key} 撤销）')).toBe('（Ctrl+Z 撤销）');
    expect(keyHint(userShortcutMap({ 'edit.undo': [] }), 'edit.undo', '（{key} 撤销）')).toBe('');
  });

  it('按名字、按键搜，不分大小写，“ctrl z”“ctrl+z”都行', () => {
    const found = (query: string, command: CommandId, label: string) =>
      matchesQuery(query, label, defaultShortcutMap.combosFor(command));
    expect(found('', 'edit.undo', '撤销')).toBe(true);
    expect(found('撤', 'edit.undo', '撤销')).toBe(true);
    expect(found('ctrl z', 'edit.undo', '撤销')).toBe(true);
    expect(found('CTRL+Z', 'edit.undo', '撤销')).toBe(true);
    expect(found('ctrl z', 'edit.redo', '重做')).toBe(false);
    expect(found('shift left', 'edit.nudgeLeftLarge', '向左大步微移')).toBe(true);
    expect(found('shift ←', 'edit.nudgeLeftLarge', '向左大步微移')).toBe(true);
    expect(found('重做', 'edit.undo', '撤销')).toBe(false);
  });
});

describe('导入的快捷键', () => {
  it('不认识的、固定的命令、不许用的键、超过 4 个的、撞的键都不要，按键数说几条', () => {
    const read = readImportedShortcuts({
      'edit.undo': ['Ctrl+Alt+Z', 'Space', 'Ctrl+Alt+Z'],
      'edit.delete': ['F9'],
      'tool.hand': ['H', 'F1', 'F2', 'F3', 'F4'],
      'file.open': [],
      'no.such': [],
    });
    expect(read.shortcuts).toEqual({
      'edit.undo': ['Ctrl+Alt+Z'],
      'tool.hand': ['H', 'F1', 'F2', 'F3'],
      'file.open': [],
    });
    expect(read.imported).toBe(6);
    expect(read.rejected).toBe(5);
  });

  it('和默认一样的不记；键全用不了的那条照默认', () => {
    const read = readImportedShortcuts({
      'file.open': ['Ctrl+O'],
      'file.save': ['Space'],
    });
    expect(read).toEqual({ shortcuts: {}, imported: 1, rejected: 1 });
    expect(userShortcutMap(read.shortcuts).combosFor('file.save')).toEqual(['Ctrl+S']);
  });
});
