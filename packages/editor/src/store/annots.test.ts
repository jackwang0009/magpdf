// 批注的状态：清单旧版本不要、和对象选择互斥、点清单挑选、只对对象有意义的命令、种类的中文名。
import type { AnnotKind, FormFieldKind } from '@magpdf/protocol';
import { describe, expect, it } from 'vitest';
import {
  annotKindName,
  annotLabel,
  annotsAt,
  annotsNoun,
  annotsTopDown,
  topAnnotAt,
} from '../document/annots';
import type { PageAnnot } from '../document/annots';
import { format, t } from '../i18n';
import {
  annotDeleteBlocked,
  annotMoveBlocked,
  isObjectCommand,
  pickAnnot,
  refusedForAnnots,
  selectAnnots,
  selectedAnnots,
} from './annots';
import { createEditorStore } from './editorStore';
import { deselectBlocked } from './selectionCommands';
import { annotOnlyReason } from './unavailable';

const annot = (id: number, extra: Partial<PageAnnot> = {}): PageAnnot => ({
  id,
  kind: 'square',
  bbox: { x: 0, y: 0, width: 10, height: 10 },
  ...extra,
});

function opened(annots: readonly PageAnnot[] = [annot(0), annot(1)]) {
  const store = createEditorStore();
  store.getState().openDocument({
    id: 'doc',
    name: '测试.pdf',
    dirty: false,
    version: 0,
    pages: [
      {
        index: 0,
        key: 10,
        width: 600,
        height: 800,
        objects: [
          { id: 'p0-1', type: 'path', name: '框', bbox: { x: 0, y: 0, width: 9, height: 9 } },
        ],
      },
      { index: 1, key: 11, width: 600, height: 800, objects: [] },
    ],
  });
  store.getState().setPageAnnots('doc', 10, { version: 3, annots });
  store.getState().setPageAnnots('doc', 11, { version: 3, annots: [annot(0)] });
  const doc = () => store.getState().documents['doc']!;
  const chosen = () => selectedAnnots(doc())?.annots.map((each) => each.id) ?? [];
  const status = () => store.getState().statusMessage?.text;
  return { store, doc, chosen, status };
}

describe('批注清单', () => {
  it('比手里那一版旧的不要，同一版、更新的换上', () => {
    const { store, doc } = opened();
    store.getState().setPageAnnots('doc', 10, { version: 2, annots: [] });
    expect(doc().annotPages?.get(10)?.annots).toHaveLength(2);
    store.getState().setPageAnnots('doc', 10, { version: 4, annots: [annot(5)] });
    expect(
      doc()
        .annotPages?.get(10)
        ?.annots.map((each) => each.id),
    ).toEqual([5]);
  });

  it('删掉的页的清单丢掉', () => {
    const { store, doc } = opened();
    store.getState().dropAnnots('doc', [11]);
    expect([...doc().annotPages!.keys()]).toEqual([11]);
  });
});

describe('批注的选择', () => {
  it('和对象选择互斥：选这一边，另一边清掉', () => {
    const { store, doc, chosen } = opened();
    store.getState().setSelection('doc', ['p0-1']);
    selectAnnots(store, 'doc', { page: 0, ids: [0] });
    expect(doc().selection).toEqual([]);
    expect(chosen()).toEqual([0]);
    store.getState().setSelection('doc', ['p0-1']);
    expect(chosen()).toEqual([]);
    expect(doc().annotSelection).toBeUndefined();
    selectAnnots(store, 'doc', { page: 0, ids: [1] });
    store.getState().setSelection('doc', []);
    expect(doc().annotSelection).toBeUndefined();
  });

  it('删掉的还记着：清单里回来就照样选中', () => {
    const { store, doc, chosen } = opened();
    selectAnnots(store, 'doc', { page: 0, ids: [1] });
    store.getState().setPageAnnots('doc', 10, { version: 4, annots: [annot(0)] });
    expect(chosen()).toEqual([]);
    expect(deselectBlocked(doc())).not.toBeNull();
    store.getState().setPageAnnots('doc', 10, { version: 5, annots: [annot(0), annot(1)] });
    expect(chosen()).toEqual([1]);
  });

  it('同一份文档状态给同一个结果（面板按它比较）', () => {
    const { store, doc } = opened();
    selectAnnots(store, 'doc', { page: 0, ids: [0] });
    expect(selectedAnnots(doc())).toBe(selectedAnnots(doc()));
  });

  it('清单里点一个换选，按着 Shift、Ctrl 加减；另一页的不能加', () => {
    const { store, chosen, status } = opened();
    pickAnnot(store, 'doc', 0, 1, false);
    pickAnnot(store, 'doc', 0, 0, true);
    expect(chosen()).toEqual([0, 1]);
    pickAnnot(store, 'doc', 0, 1, true);
    expect(chosen()).toEqual([0]);
    pickAnnot(store, 'doc', 1, 0, true);
    expect(chosen()).toEqual([0]);
    expect(status()).toBe(t.annots.samePage);
  });

  it('选中时取消选择能用，对象的命令灰着说原因', () => {
    const { store, doc } = opened();
    expect(annotOnlyReason(doc())).toBeNull();
    selectAnnots(store, 'doc', { page: 0, ids: [0] });
    expect(deselectBlocked(doc())).toBeNull();
    expect(annotOnlyReason(doc())).toBe(t.annots.objectsOnly);
    expect(annotDeleteBlocked(doc())).toBeNull();
  });

  it('只对对象有意义的命令：快捷键按了说一声', () => {
    const { store, status } = opened();
    expect(refusedForAnnots(store, 'object.group')).toBe(false);
    selectAnnots(store, 'doc', { page: 0, ids: [0] });
    for (const command of [
      'object.group',
      'object.flipVertical',
      'edit.cut',
      'edit.copy',
    ] as const) {
      expect(isObjectCommand(command)).toBe(true);
      expect(refusedForAnnots(store, command)).toBe(true);
    }
    expect(status()).toBe(t.annots.objectsOnly);
    for (const command of ['edit.delete', 'edit.paste', 'object.alignToPage'] as const) {
      expect(refusedForAnnots(store, command)).toBe(false);
    }
  });

  it('不能动的、只能看的页各说各的原因', () => {
    const { store, doc } = opened([annot(0, { fixed: '不能动' }), annot(1)]);
    selectAnnots(store, 'doc', { page: 0, ids: [0, 1] });
    expect(annotMoveBlocked(doc(), selectedAnnots(doc())!)).toBe('不能动');
    expect(annotDeleteBlocked(doc())).toBe('不能动');
    selectAnnots(store, 'doc', { page: 0, ids: [1] });
    expect(annotMoveBlocked(doc(), selectedAnnots(doc())!)).toBeNull();
  });
});

describe('上下次序', () => {
  it('表单域在别的批注上面，同一类里编号大的在上', () => {
    const list = [annot(1, { kind: 'widget' }), annot(9), annot(3, { kind: 'widget' }), annot(4)];
    const at = { x: 5, y: 5 };
    expect(annotsTopDown(list).map((each) => each.id)).toEqual([3, 1, 9, 4]);
    expect(annotsAt(list, at, 0).map((each) => each.id)).toEqual([3, 1, 9, 4]);
    expect(topAnnotAt(list, at, 0)?.id).toBe(3);
    expect(topAnnotAt(list, { x: 20, y: 20 }, 0)).toBeNull();
  });
});

describe('种类的名字', () => {
  it('每一种批注、每一种域都有中文名', () => {
    const kinds: AnnotKind[] = [
      'text',
      'freeText',
      'highlight',
      'underline',
      'strikeOut',
      'squiggly',
      'line',
      'square',
      'circle',
      'polygon',
      'polyLine',
      'ink',
      'stamp',
      'caret',
      'fileAttachment',
      'redact',
      'watermark',
      'widget',
      'other',
    ];
    const fields: FormFieldKind[] = ['text', 'button', 'choice', 'signature'];
    for (const kind of kinds) expect(annotKindName({ kind })).toMatch(/[一-龥]/);
    for (const field of fields) {
      expect(annotKindName({ kind: 'widget', field })).toContain(t.annots.fieldKinds[field]);
    }
  });

  it('内容开头、域名接在后面；几个说个数', () => {
    expect(annotLabel({ kind: 'text', text: '请核对数量' })).toBe('便签：请核对数量');
    expect(annotLabel({ kind: 'widget', field: 'text', text: 'PO号' })).toBe(
      '表单域（文本框）：PO号',
    );
    expect(annotLabel({ kind: 'widget', text: 'qty' })).toBe('表单域：qty');
    expect(annotLabel({ kind: 'stamp' })).toBe('图章');
    expect(annotsNoun([annot(0)])).toBe('矩形');
    expect(annotsNoun([annot(0), annot(1)])).toBe(format(t.annots.count, { n: 2 }));
  });
});
