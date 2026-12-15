import { ERROR_CODE, EVENT, METHOD } from '@magpdf/protocol';
import type {
  CompPlaceSeamSealParams,
  CompPlaceSeamSealResult,
  DocChanged,
  EditDeleteParams,
  EditResult,
  HistoryList,
  ObjectSummary,
} from '@magpdf/protocol';
import { describe, expect, it } from 'vitest';
import { displayMatrix, userBoxToPageRect } from '../document/pageSpace';
import { mmToPt } from '../geometry';
import { FakeEngine } from './fakeEngine';
import type { FakeObject, FakePage } from './fakeEngine';

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function u32(value: number): number[] {
  return [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
}

/** 只有文件头的 PNG（够假引擎读出宽高），Base64。 */
function png(width: number, height: number): string {
  const header = [0x49, 0x48, 0x44, 0x52];
  return btoa(
    String.fromCharCode(...PNG_SIGNATURE, ...u32(13), ...header, ...u32(width), ...u32(height)),
  );
}

/**
 * 三页：普通页 300×440；转了 90° 的页（MediaBox 300×200，显示 200×300）；可见区域不从原点开始的页
 * （显示 300×440）。第 1 页上原来有一个路径对象。
 */
function threePages(): FakePage[] {
  return [
    {
      pageId: 20,
      width: 300,
      height: 440,
      rotate: 0,
      cropBox: [0, 0, 300, 440],
      objects: [{ id: 1, kind: 'path', bbox: [10, 10, 60, 60] }],
    },
    { pageId: 21, width: 200, height: 300, rotate: 90, cropBox: [0, 0, 300, 200], objects: [] },
    { pageId: 22, width: 300, height: 440, rotate: 0, cropBox: [10, 20, 310, 460], objects: [] },
  ];
}

function setup(pages: FakePage[] = threePages()) {
  const engine = new FakeEngine();
  const docId = engine.open('合同.pdf', pages).docId;
  const events: DocChanged[] = [];
  engine.transport.onEvent((event) => {
    if (event.method === EVENT.DOC_CHANGED) events.push(event.params as DocChanged);
  });
  const call = <R>(method: string, params: object) => engine.transport.request<R>(method, params);
  const place = (patch: Partial<CompPlaceSeamSealParams> = {}) =>
    call<CompPlaceSeamSealResult>(METHOD.COMP_PLACE_SEAM_SEAL, {
      docId,
      baseVersion: engine.version(docId),
      pageIds: [20, 21, 22],
      name: '公章.png',
      data: png(100, 50),
      edge: 'right',
      width: 90,
      ...patch,
    });
  const remove = (patch: Partial<EditDeleteParams>) =>
    call<EditResult>(METHOD.EDIT_DELETE, {
      docId,
      baseVersion: engine.version(docId),
      ids: [],
      ...patch,
    });
  const objects = (pageId: number): FakeObject[] => engine.page(docId, pageId).objects;
  /** 这一页上盖的骑缝章分片（别的对象不算） */
  const parts = (pageId: number) => objects(pageId).filter((o) => o.image?.seam !== undefined);
  /** 对象在页面显示出来的方向里的位置和大小 */
  const shown = (pageId: number, object: FakeObject) => {
    const page = engine.page(docId, pageId);
    return userBoxToPageRect(
      displayMatrix({ cropBox: page.cropBox, rotate: page.rotate }),
      object.bbox!,
    );
  };
  const history = () => call<HistoryList>(METHOD.HISTORY_LIST, { docId });
  return { engine, docId, events, call, place, remove, objects, parts, shown, history };
}

describe('假引擎：盖骑缝章', () => {
  it('盖在右边：每页一条，第 1 页拿图片最左边的一条，贴着页面显示出来的右边、上下居中', async () => {
    const { place, parts, shown, objects } = setup();
    const result = await place();
    // 图片 100 列分 3 条：33、34、33 列；宽 90 pt，高 90 × 50 / 100 = 45 pt
    const strips = [29.7, 30.6, 29.7];
    for (const [k, pageId] of [20, 21, 22].entries()) {
      const [part] = parts(pageId);
      expect(part!.id).toBe(result.compIds[k]);
      const rect = shown(pageId, part!);
      // 旋转页显示出来是 200×300，别的页是 300×440
      const page = pageId === 21 ? { width: 200, height: 300 } : { width: 300, height: 440 };
      expect(rect.width).toBeCloseTo(strips[k]!, 9);
      expect(rect.height).toBeCloseTo(45, 9);
      expect(rect.x + rect.width).toBeCloseTo(page.width, 9);
      expect(rect.y).toBeCloseTo((page.height - 45) / 2, 9);
    }
    // 原来的对象不动
    expect(objects(20).map((o) => o.id)).toEqual([1, result.compIds[0]]);
  });

  it('每一条是一个图片印章对象：带着第几条、一共几条，同一次盖的各条共用一个组号', async () => {
    const { place, parts, call, docId } = setup();
    const first = await place();
    const second = await place({ name: 'C:\\印章\\合同章.png' });
    expect(first.group).not.toBe(second.group);
    expect(first.compIds).toHaveLength(3);
    const widths = [33, 34, 33];
    for (const [k, pageId] of [20, 21, 22].entries()) {
      const [a, b] = parts(pageId);
      expect(a!.kind).toBe('image');
      expect(a!.image).toEqual({
        kind: 'seal',
        name: '公章.png',
        pixelWidth: widths[k],
        pixelHeight: 50,
        dpi: 80,
        opacity: 0.95,
        seam: { group: first.group, index: k + 1, count: 3 },
      });
      // 文件名只留最后一段
      expect(b!.image?.name).toBe('合同章.png');
      expect(b!.image?.seam).toEqual({ group: second.group, index: k + 1, count: 3 });
    }
    // 对象列表里也报得出来，算这次新加的
    const listed = await call<ObjectSummary[]>(METHOD.OBJ_LIST, {
      docId,
      pageId: 21,
      offset: 0,
    });
    expect(listed.at(-1)).toMatchObject({
      image: { kind: 'seal', seam: { index: 2, count: 3 } },
      added: true,
    });
  });

  it('盖在左边：第 1 页拿最右边的一条，依次往左，贴着页面的左边', async () => {
    const { place, parts, shown } = setup();
    await place({ edge: 'left' });
    // 第 1 页拿第 3 条竖条（最右边的），最后一页拿第 1 条；100 列分的三条是 33、34、33 列。
    // `seam.index` 是第几个页的那一条，和盖在哪一边无关。
    const strip = [3, 2, 1];
    const widths = [29.7, 30.6, 29.7];
    for (const [k, pageId] of [20, 21, 22].entries()) {
      const [part] = parts(pageId);
      expect(part!.image?.seam?.index).toBe(k + 1);
      const rect = shown(pageId, part!);
      expect(rect.x).toBeCloseTo(0, 9);
      expect(rect.width).toBeCloseTo(widths[strip[k]! - 1]!, 9);
    }
  });

  it('给了距页面顶部：每页都从这个距离起；不给才上下居中', async () => {
    const { place, parts, shown } = setup();
    await place({ top: 30 });
    for (const pageId of [20, 21, 22]) {
      expect(shown(pageId, parts(pageId)[0]!).y).toBeCloseTo(30, 9);
    }
  });

  it('宽度正好在 20 mm 和 100 mm：可以；印章正好碰到最矮那一页的底边：可以', async () => {
    for (const width of [mmToPt(20), mmToPt(100)]) {
      const { place, parts } = setup();
      await place({ width, data: png(100, 20), pageIds: [20, 22] });
      expect(parts(20)).toHaveLength(1);
    }
    // 最矮的页（旋转页，显示高 300）：印章高 45，从 255 起刚好到底边
    const { place } = setup();
    expect((await place({ top: 255 })).compIds).toHaveLength(3);
  });

  it('读不出图片尺寸时当成 200×100 像素，和置入图片一样', async () => {
    const { place, parts } = setup();
    await place({ data: 'QUJD' });
    // 200 列分 3 条：67、66、67 列
    expect(parts(20)[0]!.image).toMatchObject({ pixelWidth: 67, pixelHeight: 100 });
    expect(parts(21)[0]!.image?.pixelWidth).toBe(66);
  });

  it('只能叠加内容的页也能盖', async () => {
    const pages = threePages();
    pages[1]!.overlayOnly = true;
    const { place, parts } = setup(pages);
    await place();
    expect(parts(21)).toHaveLength(1);
  });

  it('一步：版本号加 1，一条 doc.changed 带上盖了的每一页，历史记录里是“盖骑缝章”一条；撤销一步全部拿掉，重做一步全部回来', async () => {
    const { engine, docId, place, parts, events, history, call } = setup();
    const before = engine.version(docId);
    const result = await place();
    expect(result.version).toBe(before + 1);
    expect(events).toHaveLength(1);
    expect(events[0]!.changes.map((change) => change.pageId)).toEqual([20, 21, 22]);
    expect((await history()).entries.map((entry) => entry.label)).toEqual(['盖骑缝章']);

    await call<EditResult>(METHOD.HISTORY_UNDO, { docId });
    expect([20, 21, 22].map((pageId) => parts(pageId).length)).toEqual([0, 0, 0]);
    await call<EditResult>(METHOD.HISTORY_REDO, { docId });
    expect([20, 21, 22].map((pageId) => parts(pageId).length)).toEqual([1, 1, 1]);
  });
});

describe('假引擎：盖骑缝章被拒绝', () => {
  /** 每个例子一份新文档；拒绝时文档不变（版本号、对象都不动） */
  async function refused(patch: Partial<CompPlaceSeamSealParams>, key: string) {
    const { engine, docId, place, objects } = setup();
    const version = engine.version(docId);
    const before = objects(20).length;
    const error = await place(patch).catch((e: unknown) => e);
    expect(error).toMatchObject({
      code: ERROR_CODE.E_COMP_INVALID,
      data: { checks: [{ severity: 'error', key }] },
    });
    const { message, data } = error as { message: string; data: { checks: { message: string }[] } };
    // 原因在 message 里也有一份，和真引擎一样
    expect(data.checks[0]!.message).toBe(message);
    expect(message).not.toBe('');
    expect(engine.version(docId)).toBe(version);
    expect(objects(20)).toHaveLength(before);
    return message;
  }

  it('宽度不在 20–100 mm 之间、不是数：width', async () => {
    await refused({ width: mmToPt(20) - 1 }, 'width');
    await refused({ width: mmToPt(100) + 1 }, 'width');
    await refused({ width: Number.NaN }, 'width');
  });

  it('距页面顶部是负数、不是数、让印章伸出了最矮那一页的底边：top', async () => {
    await refused({ top: -1 }, 'top');
    await refused({ top: Number.NaN }, 'top');
    // 最矮的页是旋转页，显示高 300；印章高 45
    await refused({ top: 256 }, 'top');
  });

  it('没给距页面顶部、印章比最矮的页还高：width（调小宽度就行）', async () => {
    // 宽 90、图片 100×400：高 360 > 300
    await refused({ data: png(100, 400) }, 'width');
  });

  it('图片的像素列比页数还少：src', async () => {
    const message = await refused({ data: png(2, 2) }, 'src');
    expect(message).toContain('3');
  });

  it('每条窄得不到 0.5 mm：pages', async () => {
    const many = Array.from({ length: 41 }, (_, i): FakePage => ({
      pageId: 100 + i,
      width: 300,
      height: 440,
      rotate: 0,
      cropBox: [0, 0, 300, 440],
      objects: [],
    }));
    const { engine, docId, place } = setup(many);
    const error = await place({
      pageIds: many.map((page) => page.pageId),
      width: mmToPt(20),
      data: png(200, 100),
    }).catch((e: unknown) => e);
    expect(error).toMatchObject({
      code: ERROR_CODE.E_COMP_INVALID,
      data: { checks: [{ key: 'pages' }] },
    });
    expect(engine.version(docId)).toBe(0);
  });

  it('页数不是 2–200 页、有重复的页：参数不合法', async () => {
    const { place, engine, docId } = setup();
    for (const pageIds of [[20], [], [20, 20, 21], Array.from({ length: 201 }, (_, i) => 20 + i)]) {
      await expect(place({ pageIds })).rejects.toMatchObject({
        code: ERROR_CODE.E_INVALID_ARGUMENT,
      });
    }
    expect(engine.version(docId)).toBe(0);
  });

  it('版本号过期：文档已经被别的操作修改', async () => {
    const { place } = setup();
    await expect(place({ baseVersion: 99 })).rejects.toMatchObject({
      code: ERROR_CODE.E_VERSION_CONFLICT,
    });
  });
});

describe('假引擎：删除骑缝章的分片', () => {
  async function stamped() {
    const found = setup();
    const first = await found.place();
    const second = await found.place({ edge: 'left' });
    return { ...found, first, second };
  }

  it('带 withSeamGroup：同一枚章在各页的分片一起删，别的章和别的对象不动，一步撤销', async () => {
    const { remove, parts, objects, first, second, call, docId, history } = await stamped();
    await remove({ ids: [first.compIds[1]!], withSeamGroup: true });
    expect([20, 21, 22].map((pageId) => parts(pageId).map((o) => o.id))).toEqual([
      [second.compIds[0]],
      [second.compIds[1]],
      [second.compIds[2]],
    ]);
    expect(objects(20).map((o) => o.id)).toEqual([1, second.compIds[0]]);
    expect((await history()).entries.map((entry) => entry.label)).toEqual([
      '盖骑缝章',
      '盖骑缝章',
      '删除 3 个对象',
    ]);
    await call<EditResult>(METHOD.HISTORY_UNDO, { docId });
    expect([20, 21, 22].map((pageId) => parts(pageId).length)).toEqual([2, 2, 2]);
  });

  it('不带：只删给的那一条', async () => {
    const { remove, parts, first } = await stamped();
    await remove({ ids: [first.compIds[1]!] });
    expect(parts(20)).toHaveLength(2);
    expect(parts(21)).toHaveLength(1);
    expect(parts(22)).toHaveLength(2);
  });

  it('和别的对象一起删：别的对象照删，不是分片的对象带 withSeamGroup 也只删它自己', async () => {
    const { remove, parts, objects, first } = await stamped();
    await remove({ ids: [first.compIds[0]!, 1], withSeamGroup: true });
    expect(objects(20).map((o) => o.id)).toHaveLength(1);
    expect(parts(21)).toHaveLength(1);
    const other = setup();
    await other.place();
    await other.remove({ ids: [1], withSeamGroup: true });
    expect(other.parts(20)).toHaveLength(1);
    expect(other.parts(22)).toHaveLength(1);
  });
});
