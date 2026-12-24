import { afterEach, describe, expect, it, vi } from 'vitest';
import { attachChecks, checkPages, flush } from '../engine/checksFixture';
import { format, t } from '../i18n';
import { componentIds, dissolveComponents, dissolveOffer } from './dissolve';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('解散组件：什么时候出现、能不能做', () => {
  it('只在选中的里有组件时出现；只算组件', async () => {
    const { editor, document } = await attachChecks();
    const offer = (ids: string[]) => dissolveOffer(document(), ids, editor);
    expect(offer(['p0-3', 'p0-4'])).toBeNull();
    expect(offer([])).toBeNull();
    expect(offer(['p0-1', 'p0-4'])).toBe('');
    expect(componentIds(document(), ['p0-1', 'p0-3', 'p0-2'])).toEqual(['p0-1', 'p0-2']);
    // 模拟文档没有修改入口
    expect(dissolveOffer(document(), ['p0-1'], undefined)).toBeNull();
  });

  it('藏起来、锁定的组件：灰着说原因', async () => {
    const { editor, document, store, documentId } = await attachChecks();
    store.getState().setHidden(documentId, ['p0-1'], true);
    expect(dissolveOffer(document(), ['p0-1'], editor)).toBe(t.dissolve.hidden);
    store.getState().setHidden(documentId, ['p0-1'], false);
    store.getState().setLocked(documentId, ['p0-2'], true);
    expect(dissolveOffer(document(), ['p0-1', 'p0-2'], editor)).toBe(t.dissolve.locked);
  });

  it('不许修改的文档：灰着说权限那一句', async () => {
    const { editor, document } = await attachChecks({
      protection: {
        permissions: { modify: false, assemble: false, copy: true, print: 'full' },
        ownerPassword: 'x',
      },
    });
    expect(dissolveOffer(document(), ['p0-1'], editor)).toBe(t.permission.modify);
  });

  it('连添加都不行的页：说引擎给的原因', async () => {
    const pages = checkPages();
    pages[0] = { ...pages[0]!, overlayOnly: true, readOnly: true };
    const { engine, editor, document } = await attachChecks({ pages });
    engine.finishBackgroundCheck(1, 20);
    await flush();
    const reason = dissolveOffer(document(), ['p0-1'], editor);
    expect(reason).toBe(document().snapshot.pages[0]!.overlayOnly!.reason);
  });

  it('做完状态栏说解散了几个；拆不开的另说；引擎拒绝用警告的样子说', async () => {
    const pages = checkPages();
    pages[1]!.objects[0] = { ...pages[1]!.objects[0]!, kind: 'form', keptWhole: true };
    const { editor, store, documentId } = await attachChecks({ pages });
    const status = () => store.getState().statusMessage;
    dissolveComponents(store, documentId, ['p0-1', 'p0-2'], editor);
    // 做完之前不重复发
    dissolveComponents(store, documentId, ['p0-1', 'p0-2'], editor);
    await flush();
    expect(status()?.text).toBe(format(t.dissolve.done, { n: 2, undo: '，Ctrl+Z 撤销' }));
    dissolveComponents(store, documentId, ['p1-6'], editor);
    await flush();
    expect(status()?.text).toBe(
      format(t.dissolve.keptWhole, { n: 1, kept: 1, undo: '，Ctrl+Z 撤销' }),
    );
  });

  it('一次很多个：先说正在做，做完换成结果；几个的不说', async () => {
    const pages = checkPages();
    const barcode = pages[0]!.objects[0]!;
    pages[0]!.objects = Array.from({ length: 10 }, (_, i) => ({ ...barcode, id: 100 + i }));
    const { editor, store, documentId, ids } = await attachChecks({ pages });
    const status = () => store.getState().statusMessage?.text;
    const all = ids(0);
    expect(all).toHaveLength(10);
    dissolveComponents(store, documentId, all.slice(0, 9), editor);
    expect(status()).toBeUndefined();
    await flush();
    expect(status()).toBe(format(t.dissolve.done, { n: 9, undo: '，Ctrl+Z 撤销' }));
    editor.undo();
    await flush();
    expect(ids(0)).toEqual(all);
    dissolveComponents(store, documentId, all, editor);
    expect(status()).toBe(format(t.dissolve.running, { n: 10 }));
    await flush();
    expect(status()).toBe(format(t.dissolve.done, { n: 10, undo: '，Ctrl+Z 撤销' }));
  });
});
