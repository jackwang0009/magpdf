import { describe, expect, it } from 'vitest';
import menuSource from '../shell/MenuBar.tsx?raw';
import { COMMAND_GROUPS, commandEntry, commandList, commandName } from './commandList';
import { defaultShortcuts } from './shortcuts';
import type { CommandId } from './shortcuts';
import { v1Tools } from './tools';

/** 开发版才有的两条，不列进设置 */
const DEV_ONLY = ['window.toggleFrameStats', 'window.benchmark'];

describe('命令表', () => {
  it('菜单里写的每条命令都在表里', () => {
    const inMenu = [
      ...menuSource.matchAll(/'((?:file|edit|object|text|page|view|window|help)\.[A-Za-z]+)'/g),
    ].map((match) => match[1]!);
    // 认得出菜单（改了写法、正则认不出时这条会先报）
    expect(inMenu.length).toBeGreaterThan(60);
    const missing = inMenu.filter(
      (command) => !DEV_ONLY.includes(command) && !commandEntry(command as CommandId),
    );
    expect(missing).toEqual([]);
  });

  it('默认快捷键里每条命令都在表里（开发用的两条除外）', () => {
    const missing = defaultShortcuts
      .map((shortcut) => shortcut.command)
      .filter((command) => !DEV_ONLY.includes(command) && !commandEntry(command));
    expect(missing).toEqual([]);
  });

  it('一条命令只列一次，组里的都有名字，组都有命令', () => {
    const ids = commandList.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const entry of commandList) expect(entry.label, entry.id).toBeTruthy();
    for (const group of COMMAND_GROUPS) {
      expect(commandList.some((entry) => entry.group === group && !entry.hidden)).toBe(true);
    }
  });

  it('还没做的工具不列出来', () => {
    const shown = commandList.filter((entry) => entry.group === 'tool' && !entry.hidden);
    expect(shown.map((entry) => entry.id)).toEqual(v1Tools.map((tool) => `tool.${tool.id}`));
  });

  it('提示里的名字：菜单上同名的带上组名', () => {
    expect(commandName('object.group')).toBe('编组');
    expect(commandName('page.rotateRight')).toBe('页面：顺时针旋转 90°');
    expect(commandName('object.rotateRight')).toBe('对象：顺时针旋转 90°');
    expect(commandName('view.snapToGrid')).toBe('吸附到：网格');
    // 还没做的工具和别的同名不算
    expect(commandName('view.toggleGrid')).toBe('网格');
  });
});
