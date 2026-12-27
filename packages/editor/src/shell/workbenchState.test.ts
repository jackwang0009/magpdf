import type { DockviewApi } from 'dockview-react';
import { describe, expect, it, vi } from 'vitest';
import { RIGHT_BOTTOM_GROUP_ID, RIGHT_TOP_GROUP_ID } from '../workspace/workspaceTypes';
import { noteRightDock, resizeWorkspace, sizeComponentsPanel } from './workbenchState';

/**
 * 只实现 noteRightDock、resizeWorkspace 用到的几样：高度、layout、getGroup、组的高度和 setSize。
 * layout 模拟 Dockview 改窗口高度时把高度平均分给右侧上下两组，原来的比例丢了。
 */
function fakeDock(height: number, topHeight: number) {
  const group = (size: number) => ({ height: size, api: { isVisible: true, setSize: vi.fn() } });
  const top = group(topHeight);
  const bottom = group(height - topHeight);
  const groups = new Map([
    [RIGHT_TOP_GROUP_ID, top],
    [RIGHT_BOTTOM_GROUP_ID, bottom],
  ]);
  const layout = vi.fn((...size: number[]) => {
    const half = (size[1] ?? 0) / 2;
    top.height = half;
    bottom.height = half;
  });
  const api = {
    height,
    layout,
    getGroup: (id: string) => groups.get(id),
  } as unknown as DockviewApi;
  return { api, layout, top };
}

describe('resizeWorkspace', () => {
  it('改窗口大小后，右侧上下两组按改之前记下的比例分（拖过的分隔条不动）', () => {
    const dock = fakeDock(800, 240);
    noteRightDock(dock.api);
    resizeWorkspace(dock.api, 1440, 1000);
    expect(dock.layout).toHaveBeenCalledWith(1440, 1000);
    expect(dock.top.api.setSize).toHaveBeenCalledWith({ height: 300 });
  });

  it('没拖过的分隔条按新高度下的默认比例分', () => {
    const dock = fakeDock(600, 300);
    noteRightDock(dock.api);
    resizeWorkspace(dock.api, 1440, 1000);
    expect(dock.top.api.setSize).toHaveBeenCalledWith({ height: 625 });
  });

  it('比例已经对上时不再调整', () => {
    const dock = fakeDock(700, 350);
    noteRightDock(dock.api);
    resizeWorkspace(dock.api, 1440, 700);
    expect(dock.top.api.setSize).not.toHaveBeenCalled();
  });

  it('没有记下比例时只重排，不动右侧分隔', () => {
    const dock = fakeDock(800, 500);
    resizeWorkspace(dock.api, 1440, 1000);
    expect(dock.layout).toHaveBeenCalledWith(1440, 1000);
    expect(dock.top.api.setSize).not.toHaveBeenCalled();
  });
});

describe('sizeComponentsPanel', () => {
  /** 组件面板那一组：藏着没有、现在多宽、被设成多宽 */
  function componentsDock(visible: boolean, width: number) {
    const api = {
      isVisible: visible,
      width,
      setVisible: vi.fn(),
      setSize: vi.fn(),
      setConstraints: vi.fn(),
    };
    const group = { id: 'components', api, header: { hidden: false } };
    const dock = { getPanel: () => ({ group }) } as unknown as DockviewApi;
    return { dock, api };
  }

  it('藏着的放出来：照藏之前拖成的宽度', () => {
    const { dock, api } = componentsDock(false, 290);
    sizeComponentsPanel(dock, 'expanded', 248);
    expect(api.setVisible).toHaveBeenCalledWith(true);
    expect(api.setSize).toHaveBeenCalledWith({ width: 290 });
  });

  it('藏之前是图标条的：放出来用记下的宽度', () => {
    const { dock, api } = componentsDock(false, 32);
    sizeComponentsPanel(dock, 'expanded', 248);
    expect(api.setSize).toHaveBeenCalledWith({ width: 248 });
  });

  it('藏起来只藏，不改大小', () => {
    const { dock, api } = componentsDock(true, 248);
    sizeComponentsPanel(dock, 'hidden', 248);
    expect(api.setVisible).toHaveBeenCalledWith(false);
    expect(api.setSize).not.toHaveBeenCalled();
  });
});
