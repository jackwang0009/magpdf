import { describe, expect, it } from 'vitest';
import type { GroupScope } from './groups';
import {
  expandToUnits,
  groupCarried,
  metaPatcher,
  pageIndex,
  scopeMembers,
  selectedGroup,
  trimScope,
  unitIds,
} from './groups';
import type { PageObject, PageSnapshot } from './types';

const A = { id: '000000a1' };
const B = { id: '000000b2' };

const object = (id: string, extra: Partial<PageObject> = {}): PageObject => ({
  id,
  type: 'path',
  name: id,
  bbox: { x: 0, y: 0, width: 10, height: 10 },
  ...extra,
});

/** 从下到上：1（组 A 里的组 B）、2（不在组里）、3（组 A 里的组 B）、4（组 A）。组不挨着。 */
const objects: PageObject[] = [
  object('p0-1', { groups: [A, B] }),
  object('p0-2'),
  object('p0-3', { groups: [A, B] }),
  object('p0-4', { groups: [A] }),
];
const page: PageSnapshot = { index: 0, width: 300, height: 440, objects };
const pages = [page];

const ids = (list: readonly PageObject[]) => list.map((each) => each.id);
const inA: GroupScope = { page: 0, ids: [A.id] };
const inB: GroupScope = { page: 0, ids: [A.id, B.id] };

describe('按编组选中', () => {
  it('组里的成员里层小组的也算在外层里，从下到上', () => {
    const { members } = pageIndex(objects);
    expect(ids(members.get(A.id)!)).toEqual(['p0-1', 'p0-3', 'p0-4']);
    expect(ids(members.get(B.id)!)).toEqual(['p0-1', 'p0-3']);
  });

  it('组外点一个成员选中最外层的整组，不在组里的只选它自己', () => {
    expect(unitIds(page, objects[0]!, undefined)).toEqual(['p0-1', 'p0-3', 'p0-4']);
    expect(unitIds(page, objects[1]!, undefined)).toEqual(['p0-2']);
  });

  it('进到组里按这一层算：小组整个选、组里的单个对象单选', () => {
    expect(unitIds(page, objects[0]!, inA)).toEqual(['p0-1', 'p0-3']);
    expect(unitIds(page, objects[3]!, inA)).toEqual(['p0-4']);
    expect(unitIds(page, objects[0]!, inB)).toEqual(['p0-1']);
  });

  it('进到里层组以后，组外的对象照样选它最外层的整组', () => {
    expect(unitIds(page, objects[3]!, inB)).toEqual(['p0-1', 'p0-3', 'p0-4']);
  });

  it('一串对象换成各自的单位，不重复，找不到的原样留着', () => {
    expect(expandToUnits(pages, ['p0-3', 'p0-2', 'p0-1', 'p9-9'], undefined)).toEqual([
      'p0-1',
      'p0-3',
      'p0-4',
      'p0-2',
      'p9-9',
    ]);
  });

  it('选中的正好是一个组的全部成员时认出这一组，少一个、多一个都不算', () => {
    expect(selectedGroup(pages, ['p0-4', 'p0-1', 'p0-3'])).toMatchObject({
      info: A,
      depth: 0,
      count: 3,
    });
    expect(selectedGroup(pages, ['p0-3', 'p0-1'])).toMatchObject({ info: B, depth: 1, count: 2 });
    expect(selectedGroup(pages, ['p0-1', 'p0-4'])).toBeUndefined();
    expect(selectedGroup(pages, ['p0-1', 'p0-3', 'p0-4', 'p0-2'])).toBeUndefined();
    expect(selectedGroup(pages, ['p0-2'])).toBeUndefined();
  });

  it('整组选上时藏着的成员跟着走，只选了一部分、整组都藏着时不算', () => {
    const all = ['p0-1', 'p0-3', 'p0-4'];
    expect(groupCarried(pages, all, new Set(['p0-1']))('p0-1')).toBe(true);
    expect(groupCarried(pages, ['p0-1'], new Set(['p0-1']))('p0-1')).toBe(false);
    expect(groupCarried(pages, all, new Set(all))('p0-1')).toBe(false);
    // 里层小组整个选上、还看得见时，小组里藏着的也算
    expect(groupCarried(pages, ['p0-1', 'p0-3'], new Set(['p0-3']))('p0-3')).toBe(true);
    expect(groupCarried(pages, ['p0-2'], new Set(['p0-2']))('p0-2')).toBe(false);
  });

  it('进到的那一层里的对象', () => {
    expect(ids(scopeMembers(pages, inA))).toEqual(['p0-1', 'p0-3', 'p0-4']);
    expect(ids(scopeMembers(pages, inB))).toEqual(['p0-1', 'p0-3']);
  });

  it('里层的组没了退到外层，都没了就出来', () => {
    const noB = [{ ...page, objects: objects.map((o) => (o.groups ? { ...o, groups: [A] } : o)) }];
    expect(trimScope(pages, inB)).toBe(inB);
    expect(trimScope(noB, inB)).toEqual(inA);
    const none = [{ ...page, objects: objects.map(({ groups: _groups, ...rest }) => rest) }];
    expect(trimScope(none, inB)).toBeUndefined();
    expect(trimScope(pages, { page: 1, ids: [A.id] })).toBeUndefined();
  });
});

describe('改名、锁定后的对象', () => {
  it('对象的名字：起名、去掉；别的对象原样返回', () => {
    const named = metaPatcher({ ids: ['p0-2'] }, { name: '二维码' })(objects[1]!);
    expect(named.customName).toBe('二维码');
    const cleared = metaPatcher({ ids: ['p0-2'] }, { name: '' })(named);
    expect('customName' in cleared).toBe(false);
    expect(metaPatcher({ ids: ['p0-2'] }, { name: '别的' })(objects[0]!)).toBe(objects[0]);
  });

  it('对象的锁：套打底图解锁后还是锁着', () => {
    const locked = metaPatcher({ ids: ['p0-2'] }, { locked: true })(objects[1]!);
    expect(locked.locked).toBe(true);
    expect('locked' in metaPatcher({ ids: ['p0-2'] }, { locked: false })(locked)).toBe(false);
    const backdrop = object('p0-9', { backdrop: true, locked: true });
    expect(metaPatcher({ ids: ['p0-9'] }, { locked: false })(backdrop).locked).toBe(true);
  });

  it('编组的名字和锁记在各个成员的组上，锁上后成员都锁着', () => {
    const target = { group: { page: 0, id: B.id } };
    const changed = objects.map(metaPatcher(target, { name: '抬头', locked: true }));
    expect(changed[0]!.groups).toEqual([A, { ...B, name: '抬头', locked: true }]);
    expect(changed.map((o) => Boolean(o.locked))).toEqual([true, false, true, false]);
    const back = changed.map(metaPatcher(target, { name: '', locked: false }));
    expect(back[0]!.groups).toEqual([A, B]);
    expect(back.map((o) => Boolean(o.locked))).toEqual([false, false, false, false]);
  });

  it('解开里层组时，外层组锁着的话成员还是锁着', () => {
    const locked = objects.map(metaPatcher({ group: { page: 0, id: A.id } }, { locked: true }));
    const unlockedB = locked.map(metaPatcher({ group: { page: 0, id: B.id } }, { locked: false }));
    expect(unlockedB.map((o) => Boolean(o.locked))).toEqual([true, false, true, true]);
  });
});
