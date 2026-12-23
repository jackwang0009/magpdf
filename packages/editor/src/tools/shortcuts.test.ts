import { describe, expect, it } from 'vitest';
import {
  ShortcutMap,
  allowedWhileTransforming,
  comboFromEvent,
  defaultShortcutMap,
  defaultShortcuts,
} from './shortcuts';
import type { KeyLike } from './shortcuts';
import { toolForKey, v1Tools } from './tools';

function key(value: string, mods: Partial<KeyLike> = {}): KeyLike {
  return { key: value, ctrlKey: false, shiftKey: false, altKey: false, ...mods };
}

describe('快捷键映射', () => {
  it('默认表本身没有冲突（构造时会检查）', () => {
    expect(() => new ShortcutMap(defaultShortcuts)).not.toThrow();
    expect(new ShortcutMap(defaultShortcuts).resolve(key('V'))).toBe('tool.select');
  });

  it('组合键规范化：+ / = 归并、字母大写、meta 视作 Ctrl', () => {
    expect(comboFromEvent(key('+', { ctrlKey: true, shiftKey: true }))).toBe('Ctrl+=');
    expect(comboFromEvent(key('=', { ctrlKey: true }))).toBe('Ctrl+=');
    expect(comboFromEvent(key('_', { ctrlKey: true, shiftKey: true }))).toBe('Ctrl+-');
    expect(comboFromEvent(key('z', { metaKey: true }))).toBe('Ctrl+Z');
    expect(comboFromEvent(key('ArrowLeft', { shiftKey: true }))).toBe('Shift+ArrowLeft');
    expect(comboFromEvent(key(' '))).toBe('Space');
  });

  it('调整层级：Ctrl+] / Ctrl+[，按着 Shift 时打出来的 } { 也认', () => {
    const resolve = (value: string, shiftKey = false) =>
      defaultShortcutMap.resolve(key(value, { ctrlKey: true, shiftKey }));
    expect(resolve(']')).toBe('object.bringForward');
    expect(resolve('[')).toBe('object.sendBackward');
    expect(resolve('}', true)).toBe('object.bringToFront');
    expect(resolve('{', true)).toBe('object.sendToBack');
    expect(defaultShortcutMap.comboFor('object.bringToFront')).toBe('Ctrl+Shift+]');
  });

  it('剪切、去掉剪切：和 Illustrator 一样是 Ctrl+7、Ctrl+Alt+7', () => {
    expect(defaultShortcutMap.resolve(key('7', { ctrlKey: true }))).toBe('object.clipWithShape');
    expect(defaultShortcutMap.resolve(key('7', { ctrlKey: true, altKey: true }))).toBe(
      'object.releaseClip',
    );
    expect(defaultShortcutMap.comboFor('object.releaseClip')).toBe('Ctrl+Alt+7');
    // 单按 7 什么也不是
    expect(defaultShortcutMap.resolve(key('7'))).toBeUndefined();
  });

  it("参考线、网格：Ctrl+;、Ctrl+Alt+;、Ctrl+'，中文输入法下的全角标点按键位认", () => {
    const resolve = (value: string, code: string, altKey = false) =>
      defaultShortcutMap.resolve(key(value, { ctrlKey: true, altKey, code }));
    expect(resolve(';', 'Semicolon')).toBe('view.toggleGuides');
    expect(resolve('；', 'Semicolon')).toBe('view.toggleGuides');
    expect(resolve('Process', 'Semicolon')).toBe('view.toggleGuides');
    expect(resolve(';', 'Semicolon', true)).toBe('view.lockGuides');
    expect(resolve('‘', 'Quote')).toBe('view.toggleGrid');
    expect(resolve("'", 'Quote')).toBe('view.toggleGrid');
    // 别的布局上这个键位是字母的按字母算
    expect(comboFromEvent(key('m', { ctrlKey: true, code: 'Semicolon' }))).toBe('Ctrl+M');
    expect(defaultShortcutMap.comboFor('view.toggleGuides')).toBe('Ctrl+;');
    expect(allowedWhileTransforming('view.toggleGuides')).toBe(true);
    expect(allowedWhileTransforming('view.toggleSnap')).toBe(true);
  });

  it('方案 8.4 的视图命令与微移命令', () => {
    expect(defaultShortcutMap.resolve(key('0', { ctrlKey: true }))).toBe('view.fitPage');
    expect(defaultShortcutMap.resolve(key('1', { ctrlKey: true }))).toBe('view.actualSize');
    expect(defaultShortcutMap.resolve(key('+', { ctrlKey: true, shiftKey: true }))).toBe(
      'view.zoomIn',
    );
    expect(defaultShortcutMap.resolve(key('-', { ctrlKey: true }))).toBe('view.zoomOut');
    expect(defaultShortcutMap.resolve(key('r', { ctrlKey: true }))).toBe('view.toggleRulers');
    expect(defaultShortcutMap.resolve(key('ArrowRight'))).toBe('edit.nudgeRight');
    expect(defaultShortcutMap.resolve(key('ArrowDown', { shiftKey: true }))).toBe(
      'edit.nudgeDownLarge',
    );
    expect(defaultShortcutMap.resolve(key('Escape'))).toBe('edit.deselect');
    expect(defaultShortcutMap.resolve(key('Delete'))).toBe('edit.delete');
    expect(defaultShortcutMap.resolve(key('Tab'))).toBe('window.togglePanels');
  });

  it('《交互设计》第 8 节的保存、另存为', () => {
    expect(defaultShortcutMap.resolve(key('s', { ctrlKey: true }))).toBe('file.save');
    expect(defaultShortcutMap.resolve(key('S', { ctrlKey: true, shiftKey: true }))).toBe(
      'file.saveAs',
    );
  });

  it('自由变换是 Ctrl+T；变换中改文档的命令不做，看图、换工具、保存、撤销、微移、翻转、旋转照常', () => {
    expect(defaultShortcutMap.resolve(key('t', { ctrlKey: true }))).toBe('object.freeTransform');
    for (const command of [
      'view.zoomIn',
      'tool.hand',
      'file.save',
      'edit.undo',
      'edit.deselect',
      'edit.nudgeLeft',
      'object.flipHorizontal',
      'object.rotateHalf',
    ] as const) {
      expect(allowedWhileTransforming(command)).toBe(true);
    }
    for (const command of [
      'edit.delete',
      'edit.redo',
      'edit.selectAll',
      'edit.paste',
      'object.duplicate',
      'object.alignLeft',
      'object.freeTransform',
      'object.group',
      'view.tabOrder',
      'page.delete',
    ] as const) {
      expect(allowedWhileTransforming(command)).toBe(false);
    }
  });

  it('《交互设计》第 8 节的打印：Ctrl+P', () => {
    expect(defaultShortcutMap.resolve(key('p', { ctrlKey: true }))).toBe('file.print');
    expect(defaultShortcutMap.comboFor('file.print')).toBe('Ctrl+P');
    // 单按 P 不是打印
    expect(defaultShortcutMap.resolve(key('p'))).not.toBe('file.print');
  });

  it('v1.0 的 7 个工具键都能映射到工具命令', () => {
    for (const tool of v1Tools) {
      expect(defaultShortcutMap.resolve(key(tool.key.toLowerCase()))).toBe(`tool.${tool.id}`);
      expect(toolForKey(tool.key.toLowerCase())?.id).toBe(tool.id);
    }
  });

  it('未登记的按键返回 undefined；重复登记在构造时报错', () => {
    expect(defaultShortcutMap.resolve(key('F9'))).toBeUndefined();
    expect(
      () =>
        new ShortcutMap([
          { combo: 'Ctrl+K', command: 'view.zoomIn' },
          { combo: 'Ctrl+K', command: 'view.zoomOut' },
        ]),
    ).toThrow(/冲突/);
  });

  it('能反查命令的组合键（菜单右侧提示用）', () => {
    expect(defaultShortcutMap.comboFor('view.fitPage')).toBe('Ctrl+0');
    expect(defaultShortcutMap.comboFor('edit.nudgeLeftLarge')).toBe('Shift+ArrowLeft');
  });
});
