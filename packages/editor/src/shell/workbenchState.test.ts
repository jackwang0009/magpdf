import type { DockviewApi } from 'dockview-react';
import { describe, expect, it, vi } from 'vitest';
import { RIGHT_BOTTOM_GROUP_ID, RIGHT_TOP_GROUP_ID } from '../workspace/workspaceTypes';
import { resizeWorkspace } from './workbenchState';

/**
 * 只实现 resizeWorkspace 用到的几样：layout、getGroup、组的高度和 setSize。
 * layout 模拟 Dockview 改窗口高度时把高度平均分给右侧上下两组，原来的比例丢了。
 */
function fakeDock() {
  const group = () => ({ height: 0, api: { setSize: vi.fn() } });
  const top = group();
  const bottom = group();
  const groups = new Map([
    [RIGHT_TOP_GROUP_ID, top],
    [RIGHT_BOTTOM_GROUP_ID, bottom],
  ]);
  const layout = vi.fn((...size: number[]) => {
    const half = (size[1] ?? 0) / 2;
    top.height = half;
    bottom.height = half;
  });
  const api = { layout, getGroup: (id: string) => groups.get(id) } as unknown as DockviewApi;
  return { api, layout, top };
}

describe('resizeWorkspace', () => {
  it('改窗口大小后，右侧上下两组按改之前记下的比例分', () => {
    const dock = fakeDock();
    resizeWorkspace(dock.api, 1440, 1000, 5 / 8);
    expect(dock.layout).toHaveBeenCalledWith(1440, 1000);
    expect(dock.top.api.setSize).toHaveBeenCalledWith({ height: 625 });
  });

  it('比例已经对上时不再调整', () => {
    const dock = fakeDock();
    resizeWorkspace(dock.api, 1440, 1000, 1 / 2);
    expect(dock.top.api.setSize).not.toHaveBeenCalled();
  });

  it('没有记下比例时只重排，不动右侧分隔', () => {
    const dock = fakeDock();
    resizeWorkspace(dock.api, 1440, 1000, undefined);
    expect(dock.layout).toHaveBeenCalledWith(1440, 1000);
    expect(dock.top.api.setSize).not.toHaveBeenCalled();
  });
});
