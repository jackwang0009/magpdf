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

const ENTRIES: readonly TemplateEntry[] = [
  {
    id: 'box',
    name: '箱唛',
    category: '标签',
    pageCount: 1,
    pageWidth: mmToPt(100),
    pageHeight: mmToPt(100),
    thumbnail: null,
  },
  {
    id: 'bl',
    name: '提单',
    category: '货代',
    pageCount: 2,
    pageWidth: mmToPt(210),
    pageHeight: mmToPt(297),
    thumbnail: null,
  },
];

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
  act(() => root!.render(<NewPdfDialog templates={templates} onClose={() => closed++} />));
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
    create: () => button(t.templates.create),
    text: () => view.textContent ?? '',
    alert: () => view.querySelector('[role="alert"]')?.textContent ?? null,
    problems: () => [...view.querySelectorAll('.mg-paper-problem')].map((p) => p.textContent),
    creates,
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
  it('左边是“空白文档”“我的模板”两个单选项，一开始选的是空白文档', async () => {
    const { view, radio } = setup();
    await settle();
    const group = view.querySelector('[role="radiogroup"][aria-label="新建方式"]');
    expect(group).not.toBeNull();
    const names = [...group!.querySelectorAll('label')].map((l) => l.textContent);
    expect(names).toEqual(['空白文档', '我的模板']);
    expect(radio('空白文档').checked).toBe(true);
    expect(radio('我的模板').checked).toBe(false);
    // 单选的组：键盘上下走靠的是同一个 name
    expect(radio('空白文档').name).toBe(radio('我的模板').name);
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

  it('在两组之间来回切：空白文档填的东西留着，选中的模板也留着', async () => {
    const { radio, field, card, create, creates } = setup();
    await settle();
    click(radio('60×40 mm'));
    type(field('页数'), '4');
    click(radio('我的模板'));
    click(card('箱唛'));
    click(radio('空白文档'));
    expect(radio('60×40 mm').checked).toBe(true);
    expect(field('页数').value).toBe('4');
    click(radio('我的模板'));
    expect(card('箱唛').getAttribute('aria-pressed')).toBe('true');
    click(create());
    await settle();
    expect(creates).toEqual([{ kind: 'template', id: 'box' }]);
  });
});
