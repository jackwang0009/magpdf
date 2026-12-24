// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { mmToPt } from '../geometry';
import { t } from '../i18n';
import type { NewDocumentSource, TemplateEntry, TemplateHost } from './editorHost';
import { NewPdfDialog } from './TemplateDialogs';

declare global {
  // React 要求测试环境显式声明支持 act()
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

beforeAll(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  // jsdom 没有模态对话框
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.open = true;
  };
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
    this.open = false;
  };
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

/** 四个内置模板，顺序和主进程给的一样（《货代业务规则》第 2 节） */
const BUILTIN_ENTRIES: readonly TemplateEntry[] = [
  {
    id: 'builtin:carton-mark',
    name: '箱唛（主唛、侧唛）',
    category: '标签',
    builtin: true,
    overlay: false,
    pageCount: 2,
    pageWidth: mmToPt(100),
    pageHeight: mmToPt(100),
    thumbnail: null,
    folder: null,
    pending: false,
    problem: null,
    locked: false,
  },
  {
    id: 'builtin:warehouse-receipt',
    name: '进仓标签',
    category: '标签',
    builtin: true,
    overlay: false,
    pageCount: 1,
    pageWidth: mmToPt(100),
    pageHeight: mmToPt(100),
    thumbnail: null,
    folder: null,
    pending: false,
    problem: null,
    locked: false,
  },
  {
    id: 'builtin:air-cargo',
    name: '空运货物标签',
    category: '标签',
    builtin: true,
    overlay: false,
    pageCount: 1,
    pageWidth: mmToPt(100),
    pageHeight: mmToPt(150),
    thumbnail: null,
    folder: null,
    pending: false,
    problem: null,
    locked: false,
  },
  {
    id: 'builtin:sorting',
    name: '分拣标签',
    category: '标签',
    builtin: true,
    overlay: false,
    pageCount: 1,
    pageWidth: mmToPt(100),
    pageHeight: mmToPt(150),
    thumbnail: null,
    folder: null,
    pending: false,
    problem: null,
    locked: false,
  },
];

/** 用户自己存的两份：有一份和内置的分类一样都是“标签” */
const MY_ENTRIES: readonly TemplateEntry[] = [
  {
    id: 'box',
    name: '箱唛',
    category: '标签',
    builtin: false,
    overlay: false,
    pageCount: 1,
    pageWidth: mmToPt(100),
    pageHeight: mmToPt(100),
    thumbnail: null,
    folder: null,
    pending: false,
    problem: null,
    locked: false,
  },
  {
    id: 'bl',
    name: '提单',
    category: '货代',
    builtin: false,
    overlay: false,
    pageCount: 2,
    pageWidth: mmToPt(210),
    pageHeight: mmToPt(297),
    thumbnail: null,
    folder: null,
    pending: false,
    problem: null,
    locked: false,
  },
];

/** 主进程给的样子：内置模板排在用户的前面 */
const ENTRIES: readonly TemplateEntry[] = [...BUILTIN_ENTRIES, ...MY_ENTRIES];

/** 从内置模板新建成功后状态栏上的那一句（箱唛） */
const CARTON_MARK_STATUS =
  '已从模板“箱唛（主唛、侧唛）”新建。改好内容后，用 文件 > 批量生成… 按件数生成。';

interface Options {
  readonly entries?: readonly TemplateEntry[];
  /** 新建时拒绝，说明是这句话 */
  readonly refuse?: string;
  /** 读模板库时失败，说明是这句话 */
  readonly listFails?: string;
  /** 新建一直不返回，直到调 `release` */
  readonly hold?: boolean;
}

function setup({ entries = ENTRIES, refuse, listFails, hold = false }: Options = {}) {
  const creates: NewDocumentSource[] = [];
  /** 对话框要状态栏说的话 */
  const statuses: string[] = [];
  let release: () => void = () => undefined;
  let closed = 0;
  const templates: TemplateHost = {
    list: () => (listFails ? Promise.reject(new Error(listFails)) : Promise.resolve(entries)),
    create: (source) => {
      creates.push(source);
      if (refuse) return Promise.reject(new Error(refuse));
      if (hold) {
        return new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      return Promise.resolve();
    },
    store: () => Promise.reject(new Error('这个对话框用不到')),
  };
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() =>
    root!.render(
      <NewPdfDialog
        templates={templates}
        setStatusMessage={(text) => {
          statuses.push(text);
        }}
        onClose={() => closed++}
      />,
    ),
  );
  const view = container;
  const dialog = () => view.querySelector('dialog')!;
  const radio = (name: string) => {
    const label = [...view.querySelectorAll('label')].find((l) => l.textContent === name);
    const input = label?.querySelector('input[type="radio"]');
    if (!(input instanceof HTMLInputElement)) throw new Error(`没有单选项 ${name}`);
    return input;
  };
  const field = (name: string) => {
    const label = [...view.querySelectorAll('label')].find((l) => l.textContent === name);
    const input = label ? document.getElementById(label.htmlFor) : null;
    if (!(input instanceof HTMLInputElement)) throw new Error(`没有输入框 ${name}`);
    return input;
  };
  const button = (text: string) => {
    const found = [...view.querySelectorAll('button')].find((b) => b.textContent === text);
    if (!found) throw new Error(`没有按钮 ${text}`);
    return found;
  };
  const card = (name: string) => {
    const found = [...view.querySelectorAll<HTMLButtonElement>('.mg-template-card')].find(
      (b) => b.title === name,
    );
    if (!found) throw new Error(`没有模板卡片 ${name}`);
    return found;
  };
  return {
    view,
    dialog,
    radio,
    field,
    button,
    card,
    cards: () => view.querySelectorAll('.mg-template-card').length,
    /** 现在列着的卡片，从上到下（按模板名字） */
    cardNames: () =>
      [...view.querySelectorAll<HTMLButtonElement>('.mg-template-card')].map((b) => b.title),
    create: () => button(t.templates.create),
    text: () => view.textContent ?? '',
    alert: () => view.querySelector('[role="alert"]')?.textContent ?? null,
    problems: () => [...view.querySelectorAll('.mg-paper-problem')].map((p) => p.textContent),
    creates,
    statuses,
    release: () => release(),
    closed: () => closed,
  };
}

function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function click(element: HTMLElement) {
  act(() => element.click());
}

function press(element: HTMLElement, key: string) {
  act(() => {
    element.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  });
}

async function settle() {
  await act(async () => {
    for (let i = 0; i < 3; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe('新建 PDF 对话框：空白文档', () => {
  it('左边从上到下是“空白文档”“内置模板”“我的模板”三个单选项，一开始选的是空白文档', async () => {
    const { view, radio } = setup();
    await settle();
    const group = view.querySelector('[role="radiogroup"][aria-label="新建方式"]');
    expect(group).not.toBeNull();
    const names = [...group!.querySelectorAll('label')].map((l) => l.textContent);
    expect(names).toEqual(['空白文档', '内置模板', '我的模板']);
    expect(radio('空白文档').checked).toBe(true);
    expect(radio('内置模板').checked).toBe(false);
    expect(radio('我的模板').checked).toBe(false);
    // 单选的组：键盘上下走靠的是同一个 name
    expect(radio('空白文档').name).toBe(radio('内置模板').name);
    expect(radio('内置模板').name).toBe(radio('我的模板').name);
    // 默认的空白文档：右边是纸张设置，不是模板卡片
    expect(view.querySelector('.mg-paper')).not.toBeNull();
    expect(view.querySelectorAll('.mg-template-card')).toHaveLength(0);
  });

  it('默认是 A4、纵向、一页：宽高不能改，示意图下写“210 × 297 mm · 1 页”；直接新建就是一页 A4', async () => {
    const { view, radio, field, create, creates, closed, text } = setup();
    await settle();
    expect(radio('A4（210×297 mm）').checked).toBe(true);
    expect(radio('纵向').checked).toBe(true);
    expect(radio('横向').checked).toBe(false);
    expect(field('宽').value).toBe('210');
    expect(field('宽').disabled).toBe(true);
    expect(field('高').value).toBe('297');
    expect(field('高').disabled).toBe(true);
    expect(field('页数').value).toBe('1');
    expect(text()).toContain('210 × 297 mm · 1 页');
    expect(view.querySelector('.mg-paper-page')).not.toBeNull();
    expect(create().disabled).toBe(false);

    click(create());
    await settle();
    expect(creates).toHaveLength(1);
    const [source] = creates;
    expect(source).toMatchObject({ kind: 'blank', pages: 1 });
    if (source?.kind !== 'blank') throw new Error('应当是空白文档');
    expect(source.width).toBeCloseTo(595.28, 1);
    expect(source.height).toBeCloseTo(841.89, 1);
    expect(closed()).toBe(1);
  });

  it('列出 A4、Letter、五种标签尺寸和自定义', async () => {
    const { view } = setup();
    await settle();
    const names = [...view.querySelectorAll('.mg-paper-size')].map((l) => l.textContent);
    expect(names).toEqual([
      'A4（210×297 mm）',
      'Letter（215.9×279.4 mm）',
      '100×150 mm',
      '100×100 mm',
      '4×6 英寸（101.6×152.4 mm）',
      '60×40 mm',
      '50×30 mm',
      '自定义',
    ]);
  });

  it('选 100×150、切横向、页数改成 3：新建 3 页 150×100 mm（pt）', async () => {
    const { radio, field, create, creates, text } = setup();
    await settle();
    click(radio('100×150 mm'));
    expect(field('宽').value).toBe('100');
    expect(field('高').value).toBe('150');
    expect(radio('纵向').checked).toBe(true);
    click(radio('横向'));
    expect(radio('横向').checked).toBe(true);
    expect(field('宽').value).toBe('150');
    expect(field('高').value).toBe('100');
    type(field('页数'), '3');
    expect(text()).toContain('150 × 100 mm · 3 页');

    click(create());
    await settle();
    const [source] = creates;
    if (source?.kind !== 'blank') throw new Error('应当是空白文档');
    expect(source.width).toBeCloseTo(mmToPt(150), 6);
    expect(source.height).toBeCloseTo(mmToPt(100), 6);
    expect(source.pages).toBe(3);
  });

  it('60×40、50×30 是横向的预设，点纵向就把宽高对调；换回纵向的预设方向也回来', async () => {
    const { radio, field } = setup();
    await settle();
    click(radio('60×40 mm'));
    expect(radio('横向').checked).toBe(true);
    expect([field('宽').value, field('高').value]).toEqual(['60', '40']);
    click(radio('纵向'));
    expect([field('宽').value, field('高').value]).toEqual(['40', '60']);
    click(radio('50×30 mm'));
    expect(radio('横向').checked).toBe(true);
    expect([field('宽').value, field('高').value]).toEqual(['50', '30']);
    click(radio('4×6 英寸（101.6×152.4 mm）'));
    expect(radio('纵向').checked).toBe(true);
    expect([field('宽').value, field('高').value]).toEqual(['101.6', '152.4']);
  });

  it('正方形的预设两个方向都能点，宽高没有变化', async () => {
    const { radio, field, create, creates } = setup();
    await settle();
    click(radio('100×100 mm'));
    click(radio('横向'));
    expect(radio('横向').checked).toBe(true);
    expect([field('宽').value, field('高').value]).toEqual(['100', '100']);
    click(radio('纵向'));
    expect(radio('纵向').checked).toBe(true);
    click(create());
    await settle();
    const [source] = creates;
    if (source?.kind !== 'blank') throw new Error('应当是空白文档');
    expect(source.width).toBeCloseTo(mmToPt(100), 6);
    expect(source.height).toBeCloseTo(mmToPt(100), 6);
  });

  it('选预设时宽高不能改；选自定义才能填，现在显示的数留着，方向跟着宽高变', async () => {
    const { radio, field, create, creates } = setup();
    await settle();
    click(radio('Letter（215.9×279.4 mm）'));
    expect(field('宽').disabled).toBe(true);
    click(radio('自定义'));
    expect(field('宽').disabled).toBe(false);
    expect(field('高').disabled).toBe(false);
    expect([field('宽').value, field('高').value]).toEqual(['215.9', '279.4']);
    type(field('宽'), '80');
    type(field('高'), '120');
    expect(radio('纵向').checked).toBe(true);
    type(field('宽'), '130');
    expect(radio('横向').checked).toBe(true);
    // 点方向也是交换宽高
    click(radio('纵向'));
    expect([field('宽').value, field('高').value]).toEqual(['120', '130']);
    click(radio('横向'));
    expect([field('宽').value, field('高').value]).toEqual(['130', '120']);

    click(create());
    await settle();
    const [source] = creates;
    if (source?.kind !== 'blank') throw new Error('应当是空白文档');
    expect(source.width).toBeCloseTo(mmToPt(130), 6);
    expect(source.height).toBeCloseTo(mmToPt(120), 6);
    expect(source.pages).toBe(1);
  });

  it('自定义的宽、高不在 10–5080 mm 里：说明写在输入框下面，不能新建；改对了就能新建', async () => {
    const { view, radio, field, create, creates, problems, closed } = setup();
    await settle();
    click(radio('自定义'));
    type(field('宽'), '9');
    expect(problems()).toEqual(['宽度要在 10 到 5080 mm 之间']);
    expect(field('宽').getAttribute('aria-invalid')).toBe('true');
    expect(field('宽').getAttribute('aria-describedby')).toBe(
      view.querySelector('.mg-paper-problem')?.id,
    );
    expect(create().disabled).toBe(true);
    type(field('高'), '5081');
    expect(problems()).toEqual(['宽度要在 10 到 5080 mm 之间', '高度要在 10 到 5080 mm 之间']);
    type(field('宽'), '');
    expect(problems()[0]).toBe('宽度要填数字，单位是 mm');
    type(field('宽'), '5080');
    type(field('高'), '10');
    expect(problems()).toEqual([]);
    expect(create().disabled).toBe(false);
    click(create());
    await settle();
    expect(creates).toHaveLength(1);
    expect(closed()).toBe(1);
  });

  it('页数要是 1–500 的整数：不对时说明写在页数下面，不能新建', async () => {
    const { field, create, problems, creates } = setup();
    await settle();
    for (const pages of ['0', '501', '1.5', '']) {
      type(field('页数'), pages);
      expect(problems(), `页数 “${pages}”`).toEqual(['页数要填 1 到 500 之间的整数']);
      expect(create().disabled).toBe(true);
    }
    type(field('页数'), '500');
    expect(problems()).toEqual([]);
    expect(create().disabled).toBe(false);
    click(create());
    await settle();
    expect(creates).toMatchObject([{ kind: 'blank', pages: 500 }]);
  });

  it('宽或高没填对时示意图画虚线框，说明里写“—”', async () => {
    const { view, radio, field, text } = setup();
    await settle();
    click(radio('自定义'));
    type(field('宽'), '3');
    expect(view.querySelector('.mg-paper-page-unknown')).not.toBeNull();
    expect(text()).toContain('— × 297 mm · 1 页');
    type(field('宽'), '50');
    expect(view.querySelector('.mg-paper-page-unknown')).toBeNull();
  });

  it('示意图按比例画：横向的页比纵向的宽', async () => {
    const { view, radio } = setup();
    await settle();
    const page = () => view.querySelector<HTMLElement>('.mg-paper-page')!;
    click(radio('100×150 mm'));
    const portrait = {
      width: parseFloat(page().style.width),
      height: parseFloat(page().style.height),
    };
    expect(portrait.width / portrait.height).toBeCloseTo(100 / 150, 1);
    click(radio('横向'));
    const landscape = {
      width: parseFloat(page().style.width),
      height: parseFloat(page().style.height),
    };
    expect(landscape.width).toBe(portrait.height);
    expect(landscape.height).toBe(portrait.width);
  });

  it('提交表单（输入框里按 Enter）时纸张没问题才新建', async () => {
    const { view, field, creates } = setup();
    await settle();
    const form = view.querySelector('form')!;
    type(field('页数'), '0');
    act(() => form.requestSubmit());
    await settle();
    expect(creates).toHaveLength(0);
    type(field('页数'), '2');
    act(() => form.requestSubmit());
    await settle();
    expect(creates).toMatchObject([{ kind: 'blank', pages: 2 }]);
  });

  it('Esc（对话框的 cancel 事件）关掉，什么也不新建', async () => {
    const { dialog, creates, closed } = setup();
    await settle();
    const event = new Event('cancel', { cancelable: true });
    act(() => {
      dialog().dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(true);
    expect(closed()).toBe(1);
    expect(creates).toHaveLength(0);
  });

  it('点“取消”关掉', async () => {
    const { button, creates, closed } = setup();
    await settle();
    click(button(t.templates.cancel));
    expect(closed()).toBe(1);
    expect(creates).toHaveLength(0);
  });

  it('新建的时候“新建”和输入都停用，做完关掉对话框', async () => {
    const { radio, field, create, closed, release, button } = setup({ hold: true });
    await settle();
    click(create());
    expect(create().disabled).toBe(true);
    expect(button(t.templates.cancel).disabled).toBe(true);
    expect(field('页数').disabled).toBe(true);
    expect(radio('A4（210×297 mm）').disabled).toBe(true);
    expect(radio('内置模板').disabled).toBe(true);
    expect(radio('我的模板').disabled).toBe(true);
    expect(closed()).toBe(0);
    release();
    await settle();
    expect(closed()).toBe(1);
  });

  it('新建失败：原因写在对话框里，对话框不关，改了之后可以再试', async () => {
    const { create, alert, closed, creates, field } = setup({ refuse: '页数要在 1 到 500 之间' });
    await settle();
    click(create());
    await settle();
    expect(alert()).toBe('页数要在 1 到 500 之间');
    expect(closed()).toBe(0);
    expect(create().disabled).toBe(false);
    // 改了填的东西，旧的说明去掉
    type(field('页数'), '2');
    expect(alert()).toBeNull();
    click(create());
    await settle();
    expect(creates).toHaveLength(2);
  });
});

describe('新建 PDF 对话框：我的模板', () => {
  it('选“我的模板”：搜索框和模板卡片，没有“空白 A4”那一张；没选中卡片时“新建”不能点', async () => {
    const { view, radio, cards, create, text } = setup();
    await settle();
    click(radio('我的模板'));
    expect(radio('我的模板').checked).toBe(true);
    expect(view.querySelector('input[type="search"]')).not.toBeNull();
    expect(view.querySelector('.mg-paper')).toBeNull();
    expect(cards()).toBe(2);
    expect(text()).toContain('箱唛');
    expect(text()).toContain('100 × 100 mm · 1 页');
    expect(text()).toContain('提单');
    expect(text()).not.toContain('空白 A4');
    expect(create().disabled).toBe(true);
  });

  it('“我的模板”只列不是内置的：内置的四张不在里面，和内置模板同名分类的也一样', async () => {
    const { radio, cardNames, text } = setup();
    await settle();
    click(radio('我的模板'));
    expect(cardNames()).toEqual(['箱唛', '提单']);
    for (const builtin of BUILTIN_ENTRIES) expect(text()).not.toContain(builtin.name);
    // 用户自己的卡片除了尺寸页数还有分类这一行
    expect(text()).toContain('标签');
    expect(text()).toContain('货代');
  });

  it('只有内置模板、用户一份也没存过：“我的模板”照样写“还没有模板…”，不能新建', async () => {
    const { radio, text, cards, create } = setup({ entries: BUILTIN_ENTRIES });
    await settle();
    click(radio('我的模板'));
    expect(text()).toContain('还没有模板。可以用 文件 > 存储为模板… 把当前文档存进来。');
    expect(cards()).toBe(0);
    expect(create().disabled).toBe(true);
  });

  it('宿主给的老数据没有 builtin：按用户自己的模板算，列在“我的模板”里，不在“内置模板”里', async () => {
    // 类型上 builtin 一定有；这里模拟主进程还没带这个字段的老数据，界面按“不是内置”处理
    const { builtin: _builtin, ...rest } = MY_ENTRIES[1]!;
    const legacy = { ...rest, id: 'legacy', name: '旧模板' } as unknown as TemplateEntry;
    const { radio, cardNames } = setup({ entries: [...BUILTIN_ENTRIES, legacy] });
    await settle();
    click(radio('我的模板'));
    expect(cardNames()).toEqual(['旧模板']);
    click(radio('内置模板'));
    expect(cardNames()).toEqual(BUILTIN_ENTRIES.map((entry) => entry.name));
  });

  it('选中一张卡片再点“新建”：从这份模板新建', async () => {
    const { radio, card, create, creates, closed } = setup();
    await settle();
    click(radio('我的模板'));
    click(card('提单'));
    expect(card('提单').getAttribute('aria-pressed')).toBe('true');
    expect(card('箱唛').getAttribute('aria-pressed')).toBe('false');
    expect(create().disabled).toBe(false);
    click(create());
    await settle();
    expect(creates).toEqual([{ kind: 'template', id: 'bl' }]);
    expect(closed()).toBe(1);
  });

  it('双击卡片直接新建', async () => {
    const { radio, card, creates } = setup();
    await settle();
    click(radio('我的模板'));
    act(() => {
      card('箱唛').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    await settle();
    expect(creates).toEqual([{ kind: 'template', id: 'box' }]);
  });

  it('卡片上按 Enter 就是新建这一张', async () => {
    const { radio, card, creates } = setup();
    await settle();
    click(radio('我的模板'));
    press(card('提单'), 'Enter');
    await settle();
    expect(creates).toEqual([{ kind: 'template', id: 'bl' }]);
  });

  it('模板有一份也没有：写“还没有模板…”，不能新建；切回空白文档照常', async () => {
    const { radio, text, create, cards } = setup({ entries: [] });
    await settle();
    click(radio('我的模板'));
    expect(text()).toContain('还没有模板。可以用 文件 > 存储为模板… 把当前文档存进来。');
    expect(cards()).toBe(0);
    expect(create().disabled).toBe(true);
    click(radio('空白文档'));
    expect(text()).not.toContain('还没有模板');
    expect(create().disabled).toBe(false);
  });

  it('有模板时不写“还没有模板”；读模板库时还在等，写“正在读取模板…”', async () => {
    const waiting = setup();
    click(waiting.radio('我的模板'));
    expect(waiting.text()).toContain(t.templates.loading);
    expect(waiting.text()).not.toContain('还没有模板');
    await settle();
    expect(waiting.text()).not.toContain(t.templates.loading);
    expect(waiting.text()).not.toContain('还没有模板');
  });

  it('模板库读不出来：显示原因，不说“还没有模板”', async () => {
    const { radio, alert, text } = setup({ listFails: '没有权限访问本机模板库' });
    await settle();
    expect(alert()).toBe('没有权限访问本机模板库');
    click(radio('我的模板'));
    expect(text()).not.toContain('还没有模板');
  });

  it('搜索按名称或分类筛，筛完原来选中的取消；没有匹配时说一声', async () => {
    const { view, radio, card, cards, create, text } = setup();
    await settle();
    click(radio('我的模板'));
    click(card('箱唛'));
    expect(create().disabled).toBe(false);
    const search = view.querySelector<HTMLInputElement>('input[type="search"]')!;
    type(search, '货代');
    expect(cards()).toBe(1);
    expect(text()).toContain('提单');
    expect(text()).not.toContain('箱唛');
    expect(create().disabled).toBe(true);
    type(search, '标');
    expect(cards()).toBe(1);
    expect(text()).toContain('箱唛');
    type(search, '不存在的模板');
    expect(cards()).toBe(0);
    expect(text()).toContain(t.templates.noMatches);
    expect(text()).not.toContain('还没有模板');
    type(search, '');
    expect(cards()).toBe(2);
  });

  it('搜索只搜“我的模板”：内置模板的名字、分类（也是“标签”）都搜不出来', async () => {
    const { view, radio, cardNames, text } = setup();
    await settle();
    click(radio('我的模板'));
    const search = view.querySelector<HTMLInputElement>('input[type="search"]')!;
    // “标签”既是内置四张的分类，也是用户那份“箱唛”的分类：只搜到用户的
    type(search, '标签');
    expect(cardNames()).toEqual(['箱唛']);
    type(search, '进仓');
    expect(cardNames()).toEqual([]);
    expect(text()).toContain(t.templates.noMatches);
    type(search, '空运');
    expect(cardNames()).toEqual([]);
    type(search, '');
    expect(cardNames()).toEqual(['箱唛', '提单']);
    // 搜的字留在“我的模板”里，内置模板那一组照样是四张
    type(search, '提单');
    click(radio('内置模板'));
    expect(cardNames()).toEqual(BUILTIN_ENTRIES.map((entry) => entry.name));
  });

  it('在三组之间来回切：空白文档填的东西留着，两组模板各自选中的那张也留着', async () => {
    const { radio, field, card, create, creates } = setup();
    await settle();
    click(radio('60×40 mm'));
    type(field('页数'), '4');
    click(radio('我的模板'));
    click(card('箱唛'));
    click(radio('内置模板'));
    click(card('空运货物标签'));
    click(radio('空白文档'));
    expect(radio('60×40 mm').checked).toBe(true);
    expect(field('页数').value).toBe('4');
    click(radio('我的模板'));
    expect(card('箱唛').getAttribute('aria-pressed')).toBe('true');
    click(radio('内置模板'));
    expect(card('空运货物标签').getAttribute('aria-pressed')).toBe('true');
    expect(card('箱唛（主唛、侧唛）').getAttribute('aria-pressed')).toBe('false');
    click(create());
    await settle();
    expect(creates).toEqual([{ kind: 'template', id: 'builtin:air-cargo' }]);
  });
});

describe('新建 PDF 对话框：套打模板', () => {
  const OVERLAY: TemplateEntry = {
    ...MY_ENTRIES[1]!,
    id: 'overlay-bl',
    name: '海运提单',
    overlay: true,
  };
  const entries = [...ENTRIES, OVERLAY];

  it('卡片上标“套打”，搜“套打”找得到', async () => {
    const { view, radio, card, cardNames } = setup({ entries });
    await settle();
    click(radio('我的模板'));
    expect(card('海运提单').querySelector('.mg-template-tag')?.textContent).toBe('套打');
    expect(card('提单').querySelector('.mg-template-tag')).toBeNull();
    type(view.querySelector<HTMLInputElement>('input[type="search"]')!, '套打');
    expect(cardNames()).toEqual(['海运提单']);
  });

  it('从套打模板新建：状态栏说底图不打印', async () => {
    const { radio, card, create, creates, statuses } = setup({ entries });
    await settle();
    click(radio('我的模板'));
    click(card('海运提单'));
    click(create());
    await settle();
    expect(creates).toEqual([{ kind: 'template', id: 'overlay-bl' }]);
    expect(statuses).toEqual(['已从套打模板“海运提单”新建。底图只显示、不打印。']);
  });
});

describe('新建 PDF 对话框：内置模板', () => {
  it('选“内置模板”：右边是四张内置模板的卡片，顺序固定；没有搜索框和纸张设置，上面有一行说明', async () => {
    const { view, radio, cardNames, text } = setup();
    await settle();
    click(radio('内置模板'));
    expect(radio('内置模板').checked).toBe(true);
    expect(cardNames()).toEqual(['箱唛（主唛、侧唛）', '进仓标签', '空运货物标签', '分拣标签']);
    expect(view.querySelector('input[type="search"]')).toBeNull();
    expect(view.querySelector('.mg-paper')).toBeNull();
    expect(text()).toContain(
      '模板里的字段都是组件，新建后在属性面板里改内容；要出一批，用 文件 > 批量生成…。',
    );
    // 只列内置的：用户自己的“箱唛”“提单”不在这里
    expect(text()).not.toContain('提单');
    expect(text()).not.toContain(t.templates.loading);
    expect(text()).not.toContain(t.templates.builtinUnavailable);
  });

  it('卡片上是名字、页面尺寸和页数，不再写分类；我的模板的卡片才有分类这一行', async () => {
    const { radio, card } = setup();
    await settle();
    click(radio('内置模板'));
    expect(card('箱唛（主唛、侧唛）').textContent).toBe('箱唛（主唛、侧唛）100 × 100 mm · 2 页');
    expect(card('进仓标签').textContent).toBe('进仓标签100 × 100 mm · 1 页');
    expect(card('空运货物标签').textContent).toBe('空运货物标签100 × 150 mm · 1 页');
    expect(card('分拣标签').textContent).toBe('分拣标签100 × 150 mm · 1 页');
    click(radio('我的模板'));
    expect(card('提单').textContent).toBe('提单210 × 297 mm · 2 页货代');
  });

  it('有缩略图时卡片上画缩略图（第一页），没有就画空白页', async () => {
    const withThumbnail = BUILTIN_ENTRIES.map((entry, index) =>
      index === 0 ? { ...entry, thumbnail: 'AAAA' } : entry,
    );
    const { view, radio, card } = setup({ entries: withThumbnail });
    await settle();
    click(radio('内置模板'));
    expect(card('箱唛（主唛、侧唛）').querySelector('img')?.getAttribute('src')).toBe(
      'data:image/png;base64,AAAA',
    );
    expect(card('进仓标签').querySelector('img')).toBeNull();
    expect(view.querySelectorAll('.mg-template-blank')).toHaveLength(3);
  });

  it('进这一组时先选中第一张，“新建”能点：直接点它，编号原样传回去，对话框关掉', async () => {
    const { radio, card, create, creates, closed } = setup();
    await settle();
    click(radio('内置模板'));
    expect(card('箱唛（主唛、侧唛）').getAttribute('aria-pressed')).toBe('true');
    expect(card('进仓标签').getAttribute('aria-pressed')).toBe('false');
    expect(create().disabled).toBe(false);
    click(create());
    await settle();
    expect(creates).toEqual([{ kind: 'template', id: 'builtin:carton-mark' }]);
    expect(closed()).toBe(1);
  });

  it('提交表单（单选项上按 Enter）就是从选中的那张新建；第一张是默认的', async () => {
    const { view, radio, creates } = setup();
    await settle();
    click(radio('内置模板'));
    act(() => view.querySelector('form')!.requestSubmit());
    await settle();
    expect(creates).toEqual([{ kind: 'template', id: 'builtin:carton-mark' }]);
  });

  it('点另一张卡片选中它，再点“新建”：新建的是点中的那张', async () => {
    const { radio, card, create, creates } = setup();
    await settle();
    click(radio('内置模板'));
    click(card('空运货物标签'));
    expect(card('空运货物标签').getAttribute('aria-pressed')).toBe('true');
    expect(card('箱唛（主唛、侧唛）').getAttribute('aria-pressed')).toBe('false');
    click(create());
    await settle();
    expect(creates).toEqual([{ kind: 'template', id: 'builtin:air-cargo' }]);
  });

  it('双击卡片直接新建', async () => {
    const { radio, card, creates } = setup();
    await settle();
    click(radio('内置模板'));
    act(() => {
      card('分拣标签').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    await settle();
    expect(creates).toEqual([{ kind: 'template', id: 'builtin:sorting' }]);
  });

  it('卡片上按 Enter 就是新建这一张', async () => {
    const { radio, card, creates } = setup();
    await settle();
    click(radio('内置模板'));
    press(card('进仓标签'), 'Enter');
    await settle();
    expect(creates).toEqual([{ kind: 'template', id: 'builtin:warehouse-receipt' }]);
  });

  it('列表还没读到：写“正在读取模板…”，没有卡片，“新建”不能点；读到之后第一张自动选中', async () => {
    const { radio, text, cards, create, card } = setup();
    click(radio('内置模板'));
    expect(text()).toContain('正在读取模板…');
    expect(text()).not.toContain(t.templates.builtinUnavailable);
    expect(cards()).toBe(0);
    expect(create().disabled).toBe(true);
    await settle();
    expect(text()).not.toContain('正在读取模板…');
    expect(cards()).toBe(4);
    expect(card('箱唛（主唛、侧唛）').getAttribute('aria-pressed')).toBe('true');
    expect(create().disabled).toBe(false);
  });

  it('读到了但一个内置模板也没有（引擎没起来）：写“内置模板暂时读不到，请稍后再试。”，不能新建', async () => {
    // 用户自己的模板读得到、内置的一个也没有
    const { radio, text, cards, create } = setup({ entries: MY_ENTRIES });
    await settle();
    click(radio('内置模板'));
    expect(text()).toContain('内置模板暂时读不到，请稍后再试。');
    expect(text()).not.toContain('还没有模板');
    expect(cards()).toBe(0);
    expect(create().disabled).toBe(true);
    // 空白文档、我的模板不受影响
    click(radio('我的模板'));
    expect(text()).not.toContain('内置模板暂时读不到');
    expect(cards()).toBe(2);
    click(radio('空白文档'));
    expect(create().disabled).toBe(false);
  });

  it('整个模板库都读不出来：对话框里写原因，内置模板那一组写“暂时读不到”', async () => {
    const { radio, alert, text, create } = setup({ listFails: '没有权限访问本机模板库' });
    await settle();
    expect(alert()).toBe('没有权限访问本机模板库');
    click(radio('内置模板'));
    expect(text()).toContain('内置模板暂时读不到，请稍后再试。');
    expect(create().disabled).toBe(true);
  });

  it('新建失败：原因写在对话框里，对话框不关，状态栏什么也不说；可以再试', async () => {
    const { radio, create, alert, closed, creates, statuses } = setup({
      refuse: '内置模板暂时不能用',
    });
    await settle();
    click(radio('内置模板'));
    click(create());
    await settle();
    expect(alert()).toBe('内置模板暂时不能用');
    expect(closed()).toBe(0);
    expect(statuses).toEqual([]);
    expect(create().disabled).toBe(false);
    click(create());
    await settle();
    expect(creates).toHaveLength(2);
  });
});

describe('新建 PDF 对话框：新建之后状态栏的提示', () => {
  it('从内置模板新建成功：状态栏说“已从模板……新建。改好内容后，用 文件 > 批量生成… 按件数生成。”', async () => {
    const { radio, create, statuses, closed } = setup();
    await settle();
    click(radio('内置模板'));
    click(create());
    await settle();
    expect(statuses).toEqual([CARTON_MARK_STATUS]);
    expect(closed()).toBe(1);
  });

  it('提示里写的是新建的那一张的名字，双击、卡片上按 Enter 也说', async () => {
    const { radio, card, statuses } = setup();
    await settle();
    click(radio('内置模板'));
    act(() => {
      card('分拣标签').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    await settle();
    press(card('进仓标签'), 'Enter');
    await settle();
    expect(statuses).toEqual([
      '已从模板“分拣标签”新建。改好内容后，用 文件 > 批量生成… 按件数生成。',
      '已从模板“进仓标签”新建。改好内容后，用 文件 > 批量生成… 按件数生成。',
    ]);
  });

  it('新建做完才说：新建还没返回时状态栏没有话，做完了才有', async () => {
    const { radio, create, statuses, release } = setup({ hold: true });
    await settle();
    click(radio('内置模板'));
    click(create());
    await settle();
    expect(statuses).toEqual([]);
    release();
    await settle();
    expect(statuses).toEqual([CARTON_MARK_STATUS]);
  });

  it('从“我的模板”新建不说这句（用户那份“箱唛”的分类也是“标签”，照样不说）', async () => {
    const { radio, card, create, creates, statuses, closed } = setup();
    await settle();
    click(radio('我的模板'));
    click(card('箱唛'));
    click(create());
    await settle();
    expect(creates).toEqual([{ kind: 'template', id: 'box' }]);
    expect(statuses).toEqual([]);
    expect(closed()).toBe(1);
  });

  it('从空白文档新建不说这句', async () => {
    const { create, creates, statuses, closed } = setup();
    await settle();
    click(create());
    await settle();
    expect(creates).toMatchObject([{ kind: 'blank', pages: 1 }]);
    expect(statuses).toEqual([]);
    expect(closed()).toBe(1);
  });
});
