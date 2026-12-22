// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import type { OverlayBase, OverlayBaseCut, OverlayBasePage } from '@magpdf/protocol';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { mmToPt } from '../geometry';
import { format, t } from '../i18n';
import type { OverlayHost } from './editorHost';
import { OverlayDialog } from './OverlayDialog';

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

/** 一页 A4 的扫描件。 */
function basePage(patch: Partial<OverlayBasePage> = {}): OverlayBasePage {
  return {
    pageCount: 1,
    page: 0,
    pageWidth: mmToPt(210),
    pageHeight: mmToPt(297),
    sizeGuessed: false,
    width: 420,
    height: 594,
    png: 'AAAA',
    ...patch,
  };
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (error: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

/** 图在测试里占 420×594 像素：页面上 1 mm 是 2 像素。 */
const PX_PER_MM = 2;

function setup(options: { readonly base?: OverlayBase } = {}) {
  const picks: Deferred<OverlayBase | null>[] = [];
  const pageRequests: { readonly page: number; readonly reply: Deferred<OverlayBasePage> }[] = [];
  const creates: { readonly cut: OverlayBaseCut; readonly reply: Deferred<void> }[] = [];
  const overlay: OverlayHost = {
    pickBase: () => {
      const reply = deferred<OverlayBase | null>();
      picks.push(reply);
      return reply.promise;
    },
    basePage: (page) => {
      const reply = deferred<OverlayBasePage>();
      pageRequests.push({ page, reply });
      return reply.promise;
    },
    create: (cut) => {
      const reply = deferred<void>();
      creates.push({ cut, reply });
      return reply.promise;
    },
  };
  let closed = 0;
  let created = 0;
  const base = options.base ?? { name: '提单.pdf', first: basePage() };
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() =>
    root!.render(
      <OverlayDialog
        overlay={overlay}
        base={base}
        onCreated={() => created++}
        onClose={() => closed++}
      />,
    ),
  );
  const view = container;
  const dialog = view.querySelector('dialog')!;
  const find = <T extends Element>(selector: string) => view.querySelector<T>(selector)!;
  /** 单选框：按它旁边的文字找 */
  const radio = (text: string) => {
    const label = [...view.querySelectorAll('label')].find((l) => l.textContent === text);
    if (!label) throw new Error(`没有选项 ${text}`);
    return label.querySelector('input')!;
  };
  const button = (text: string) => {
    const found = [...view.querySelectorAll('button')].find((b) => b.textContent === text);
    if (!found) throw new Error(`没有按钮 ${text}`);
    return found;
  };
  const stage = () => {
    const node = find<HTMLDivElement>('.mg-overlay-stage');
    layOut(node);
    return node;
  };
  const crop = (side: string) => find<HTMLInputElement>(`input[data-side="${side}"]`);
  const crops = () => ['left', 'top', 'right', 'bottom'].map((side) => crop(side).value);
  const actual = () => find<HTMLInputElement>('input.mg-overlay-actual');
  const widthInput = () => find<HTMLInputElement>('input.mg-overlay-width');
  const handle = (name: string) => find<HTMLButtonElement>(`[data-handle="${name}"]`);
  const marker = (index: number) => find<HTMLButtonElement>(`[data-point="${index}"]`);
  const markers = () => view.querySelectorAll('[data-point]').length;
  const submit = () => find<HTMLButtonElement>('.mg-overlay-actions button[type="submit"]');
  const cancel = () => find<HTMLButtonElement>('.mg-overlay-actions button[type="button"]');
  const result = () => find('.mg-overlay-result > p').textContent;
  const alerts = () => [...view.querySelectorAll('[role="alert"]')].map((a) => a.textContent);
  const notes = () => [...view.querySelectorAll('.mg-overlay-note')].map((p) => p.textContent);
  const measured = () => view.querySelector('.mg-overlay-measured')?.textContent ?? null;
  return {
    view,
    dialog,
    radio,
    button,
    stage,
    crop,
    crops,
    actual,
    widthInput,
    handle,
    marker,
    markers,
    submit,
    cancel,
    result,
    alerts,
    notes,
    measured,
    picks,
    pageRequests,
    creates,
    closed: () => closed,
    created: () => created,
  };
}

function layOut(node: HTMLElement) {
  node.getBoundingClientRect = () =>
    ({
      left: 0,
      top: 0,
      right: 420,
      bottom: 594,
      width: 420,
      height: 594,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }) as DOMRect;
}

/** 在图上（或图里的手柄、十字上）的 `(x, y)` mm 处发一个指针事件。 */
function pointer(
  target: Element,
  type: 'pointerdown' | 'pointermove' | 'pointerup',
  x: number,
  y: number,
) {
  act(() => {
    target.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        clientX: x * PX_PER_MM,
        clientY: y * PX_PER_MM,
        button: 0,
        pointerId: 1,
      }),
    );
  });
}

function click(element: HTMLElement) {
  act(() => element.click());
}

function key(element: Element, name: string, shiftKey = false) {
  const event = new KeyboardEvent('keydown', {
    key: name,
    shiftKey,
    bubbles: true,
    cancelable: true,
  });
  act(() => {
    element.dispatchEvent(event);
  });
  return event;
}

function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

/** 让应答和随后的更新过去。 */
async function answer(reply: () => void) {
  await act(async () => {
    reply();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/** 在图上点两个点：离得 100 mm */
function twoPoints(stage: HTMLElement) {
  pointer(stage, 'pointerdown', 10, 10);
  pointer(stage, 'pointerup', 10, 10);
  pointer(stage, 'pointerdown', 110, 10);
  pointer(stage, 'pointerup', 110, 10);
}

describe('新建套打模板对话框：打开、新建、关闭', () => {
  it('一开始裁剪整页、不校正，写出文件名和新页面的大小，可以新建', () => {
    const { view, dialog, radio, crops, result, submit } = setup();
    expect(dialog.getAttribute('aria-label')).toBe(t.overlayDialog.title);
    expect(view.textContent).toContain('提单.pdf');
    expect(view.textContent).toContain(t.overlayDialog.note);
    expect(view.textContent).not.toContain(t.overlayDialog.sizeGuessed);
    expect(radio(t.overlayDialog.modeCrop).checked).toBe(true);
    expect(radio(t.overlayDialog.zoomFit).checked).toBe(true);
    expect(radio(t.overlayDialog.correctionNone).checked).toBe(true);
    expect(crops()).toEqual(['0.0', '0.0', '0.0', '0.0']);
    expect(result()).toBe('新文档的页面：210.0 × 297.0 mm');
    expect(submit().disabled).toBe(false);
    // 只有一页的文件没有翻页
    expect(view.querySelector('input.mg-overlay-page')).toBeNull();
  });

  it('点“新建”把取法交给宿主；建好之前按钮写“正在新建…”，对话框不能关', async () => {
    const { dialog, submit, cancel, creates, closed, created, radio } = setup({
      base: { name: '单.jpg', first: basePage({ page: 0 }) },
    });
    click(submit());
    expect(creates).toHaveLength(1);
    expect(creates[0]!.cut.page).toBe(0);
    expect(creates[0]!.cut.scale).toBe(1);
    expect(creates[0]!.cut.crop).toEqual([
      0,
      0,
      expect.closeTo(mmToPt(210), 6),
      expect.closeTo(mmToPt(297), 6),
    ]);
    expect(submit().textContent).toBe(t.overlayDialog.creating);
    expect(submit().disabled).toBe(true);
    expect(cancel().disabled).toBe(true);
    expect(radio(t.overlayDialog.modeMeasure).disabled).toBe(true);

    const escape = new Event('cancel', { cancelable: true });
    act(() => {
      dialog.dispatchEvent(escape);
    });
    expect(escape.defaultPrevented).toBe(true);
    expect(key(document.body, 'Escape').defaultPrevented).toBe(true);
    // 万一浏览器还是把它关了：马上再打开
    const shown = vi.spyOn(dialog, 'showModal').mockImplementation(() => undefined);
    dialog.removeAttribute('open');
    act(() => {
      dialog.dispatchEvent(new Event('close'));
    });
    expect(shown).toHaveBeenCalledTimes(1);
    shown.mockRestore();
    expect(closed()).toBe(0);

    await answer(() => creates[0]!.reply.resolve());
    expect(created()).toBe(1);
  });

  it('没建成：原因写在底下，对话框留着，可以再点一次', async () => {
    const { submit, alerts, creates, created, closed } = setup();
    click(submit());
    await answer(() => creates[0]!.reply.reject({ code: 1, message: '磁盘满了' }));
    expect(alerts()).toEqual([format(t.overlayDialog.createFailed, { reason: '磁盘满了' })]);
    expect(submit().disabled).toBe(false);
    expect(submit().textContent).toBe(t.overlayDialog.create);
    expect(created()).toBe(0);
    expect(closed()).toBe(0);
    click(submit());
    expect(creates).toHaveLength(2);
    expect(alerts()).toEqual([]);
  });

  it('点“取消”或者按 Esc 关掉对话框', () => {
    const { dialog, cancel, closed } = setup();
    click(cancel());
    expect(closed()).toBe(1);
    const escape = new Event('cancel', { cancelable: true });
    act(() => {
      dialog.dispatchEvent(escape);
    });
    expect(closed()).toBe(2);
  });
});

describe('新建套打模板对话框：裁剪', () => {
  it('拖右边的手柄，右边裁掉多少跟着变，别的边不动', () => {
    const { stage, handle, crops, result } = setup();
    const picture = stage();
    pointer(handle('e'), 'pointerdown', 210, 148);
    pointer(picture, 'pointermove', 190, 30);
    pointer(picture, 'pointerup', 190, 30);
    expect(crops()).toEqual(['0.0', '0.0', '20.0', '0.0']);
    expect(result()).toBe('新文档的页面：190.0 × 297.0 mm');
    // 松开之后再挪指针不再动
    pointer(picture, 'pointermove', 100, 30);
    expect(crops()).toEqual(['0.0', '0.0', '20.0', '0.0']);
  });

  it('点在图上别处不动裁剪框', () => {
    const { stage, crops } = setup();
    pointer(stage(), 'pointerdown', 50, 50);
    pointer(stage(), 'pointermove', 80, 80);
    expect(crops()).toEqual(['0.0', '0.0', '0.0', '0.0']);
  });

  it('选中手柄后按方向键挪 0.1 mm，按住 Shift 挪 1 mm', () => {
    const { handle, crops } = setup();
    key(handle('nw'), 'ArrowRight');
    key(handle('nw'), 'ArrowDown', true);
    expect(crops()).toEqual(['0.1', '1.0', '0.0', '0.0']);
    key(handle('s'), 'ArrowUp', true);
    // 下边的手柄只管上下
    key(handle('s'), 'ArrowRight', true);
    expect(crops()).toEqual(['0.1', '1.0', '0.0', '1.0']);
    expect(handle('nw').getAttribute('aria-label')).toBe('裁剪框左上角');
  });

  it('在格子里打数，框跟着变；离开格子换成一位小数；按回车不会新建', () => {
    const { crop, view, creates } = setup();
    type(crop('left'), '10');
    const box = view.querySelector<HTMLElement>('.mg-overlay-box')!;
    // jsdom 会把样式里的数舍到四位小数
    expect(parseFloat(box.style.left)).toBeCloseTo((10 / 210) * 100, 2);
    expect(crop('left').value).toBe('10');
    const enter = key(crop('left'), 'Enter');
    expect(enter.defaultPrevented).toBe(true);
    expect(crop('left').value).toBe('10.0');
    expect(creates).toHaveLength(0);
  });

  it('格子里写得不对时说明原因，不能新建；“恢复整页”清掉', () => {
    const { crop, crops, alerts, submit, button, result } = setup();
    type(crop('top'), '-1');
    expect(alerts()).toEqual([t.overlayDialog.cropNotNumber]);
    expect(submit().disabled).toBe(true);
    type(crop('top'), '400');
    expect(alerts()).toEqual([format(t.overlayDialog.cropTooTall, { size: '297.0' })]);
    click(button(t.overlayDialog.resetCrop));
    expect(crops()).toEqual(['0.0', '0.0', '0.0', '0.0']);
    expect(alerts()).toEqual([]);
    expect(submit().disabled).toBe(false);
    expect(result()).toBe('新文档的页面：210.0 × 297.0 mm');
  });

  it('裁得只剩一窄条时说明新页面太小', () => {
    const { crop, alerts, submit } = setup();
    type(crop('right'), '205');
    expect(alerts()).toEqual([t.overlayDialog.sizeAfterCrop]);
    expect(submit().disabled).toBe(true);
  });
});

describe('新建套打模板对话框：尺寸校正', () => {
  it('尺寸是猜的：黄字提醒，默认按实际宽度，填了宽度才能新建', () => {
    const { view, radio, widthInput, notes, submit, result, creates } = setup({
      base: { name: '扫描.png', first: basePage({ sizeGuessed: true }) },
    });
    expect(view.textContent).toContain(t.overlayDialog.sizeGuessed);
    expect(radio(t.overlayDialog.correctionWidth).checked).toBe(true);
    expect(notes()).toContain(t.overlayDialog.needWidth);
    expect(submit().disabled).toBe(true);
    expect(result()).toBe(t.overlayDialog.resultUnknown);
    type(widthInput(), '241.3');
    expect(result()).toBe('新文档的页面：241.3 × 341.3 mm（放大到 114.9%）');
    click(submit());
    expect(creates[0]!.cut.scale).toBeCloseTo(241.3 / 210, 9);
  });

  it('按单据的实际宽度：是裁剪之后的宽度；超出范围时说明', () => {
    const { radio, crop, widthInput, alerts, result, submit } = setup();
    type(crop('left'), '10');
    type(widthInput(), '180');
    // 打字就选上了这一项
    expect(radio(t.overlayDialog.correctionWidth).checked).toBe(true);
    expect(result()).toBe('新文档的页面：180.0 × 267.3 mm（缩小到 90.0%）');
    type(widthInput(), '1200');
    expect(alerts()).toEqual([format(t.overlayDialog.scaleTooBig, { percent: '600.0' })]);
    expect(submit().disabled).toBe(true);
    type(widthInput(), 'x');
    expect(alerts()).toEqual([t.overlayDialog.badWidth]);
  });

  it('选“按两点的实际距离”，左边换成量两点；点两个点、填实际距离', () => {
    const { radio, stage, measured, actual, result, submit, notes, creates } = setup();
    click(radio(t.overlayDialog.correctionPoints));
    expect(radio(t.overlayDialog.modeMeasure).checked).toBe(true);
    expect(notes()).toContain(t.overlayDialog.needTwoPoints);
    pointer(stage(), 'pointerdown', 10, 10);
    pointer(stage(), 'pointerup', 10, 10);
    expect(notes()).toContain(t.overlayDialog.needSecondPoint);
    expect(measured()).toBeNull();
    pointer(stage(), 'pointerdown', 110, 10);
    pointer(stage(), 'pointerup', 110, 10);
    expect(measured()).toBe('量得 100.0 mm');
    expect(stage().querySelector('.mg-overlay-distance')?.textContent).toBe('100.0 mm');
    expect(notes()).toContain(t.overlayDialog.needActual);
    expect(submit().disabled).toBe(true);
    type(actual(), '101.2');
    expect(result()).toBe('新文档的页面：212.5 × 300.6 mm（放大到 101.2%）');
    click(submit());
    expect(creates[0]!.cut.scale).toBeCloseTo(1.012, 9);
  });

  it('左边换成量两点时右边跟着选按两点；换回裁剪时右边不变', () => {
    const { radio } = setup();
    click(radio(t.overlayDialog.modeMeasure));
    expect(radio(t.overlayDialog.correctionPoints).checked).toBe(true);
    click(radio(t.overlayDialog.modeCrop));
    expect(radio(t.overlayDialog.correctionPoints).checked).toBe(true);
  });

  it('两个点都有时，点别处挪近的那个；点可以拖', () => {
    const { radio, stage, marker, markers, measured } = setup();
    click(radio(t.overlayDialog.modeMeasure));
    twoPoints(stage());
    pointer(stage(), 'pointerdown', 110, 40);
    pointer(stage(), 'pointerup', 110, 40);
    expect(markers()).toBe(2);
    expect(measured()).toBe('量得 104.4 mm');
    // 从点上抓住拖：一起走
    pointer(marker(1), 'pointerdown', 110, 40);
    pointer(stage(), 'pointermove', 130, 10);
    pointer(stage(), 'pointerup', 130, 10);
    expect(measured()).toBe('量得 120.0 mm');
    expect(document.activeElement).toBe(marker(1));
  });

  it('选中点后按方向键微调，两个点离得太近时说明', () => {
    const { radio, stage, marker, measured, alerts, actual, submit } = setup();
    click(radio(t.overlayDialog.modeMeasure));
    twoPoints(stage());
    key(marker(1), 'ArrowRight');
    expect(measured()).toBe('量得 100.1 mm');
    key(marker(1), 'ArrowLeft', true);
    expect(measured()).toBe('量得 99.1 mm');
    type(actual(), '100');
    pointer(marker(1), 'pointerdown', 109, 10);
    pointer(stage(), 'pointermove', 13, 10);
    pointer(stage(), 'pointerup', 13, 10);
    expect(alerts()).toEqual([t.overlayDialog.pointsTooClose]);
    expect(submit().disabled).toBe(true);
  });

  it('不用鼠标：在图上按回车放两个点', () => {
    const { radio, stage, marker, markers, measured } = setup();
    click(radio(t.overlayDialog.modeMeasure));
    const picture = stage();
    expect(picture.tabIndex).toBe(0);
    key(picture, 'Enter');
    expect(document.activeElement).toBe(marker(0));
    key(picture, ' ');
    expect(markers()).toBe(2);
    expect(measured()).toBe('量得 105.0 mm');
    key(picture, 'Enter');
    expect(markers()).toBe(2);
  });

  it('放大 2 倍、4 倍时图变大', () => {
    const { radio, stage } = setup();
    const fit = parseFloat(stage().style.width);
    expect(fit).toBeGreaterThan(0);
    click(radio(format(t.overlayDialog.zoomTimes, { n: 4 })));
    expect(parseFloat(stage().style.width)).toBeCloseTo(fit * 4, 1);
    click(radio(format(t.overlayDialog.zoomTimes, { n: 2 })));
    expect(parseFloat(stage().style.width)).toBeCloseTo(fit * 2, 1);
    click(radio(t.overlayDialog.zoomFit));
    expect(parseFloat(stage().style.width)).toBeCloseTo(fit, 1);
  });
});

describe('新建套打模板对话框：换页、换文件', () => {
  const threePages = () => ({ name: '单据.pdf', first: basePage({ pageCount: 3 }) });
  const secondPage = () =>
    basePage({ pageCount: 3, page: 1, pageWidth: mmToPt(100), pageHeight: mmToPt(150) });

  it('翻到另一页：读出来之前不能新建，读出来后裁剪和两个点清掉', async () => {
    const { view, crop, crops, radio, stage, markers, pageRequests, submit, result, button } =
      setup({ base: threePages() });
    type(crop('left'), '10');
    click(radio(t.overlayDialog.modeMeasure));
    twoPoints(stage());
    click(radio(t.overlayDialog.correctionNone));
    expect(submit().disabled).toBe(false);

    click(
      view.querySelector<HTMLButtonElement>(`button[aria-label="${t.overlayDialog.nextPage}"]`)!,
    );
    expect(pageRequests.map((request) => request.page)).toEqual([1]);
    expect(view.textContent).toContain(t.overlayDialog.loadingPage);
    expect(submit().disabled).toBe(true);

    await answer(() => pageRequests[0]!.reply.resolve(secondPage()));
    expect(view.textContent).not.toContain(t.overlayDialog.loadingPage);
    expect(submit().disabled).toBe(false);
    expect(markers()).toBe(0);
    expect(crops()).toEqual(['0.0', '0.0', '0.0', '0.0']);
    expect(result()).toBe('新文档的页面：100.0 × 150.0 mm');
    expect(view.querySelector<HTMLInputElement>('input.mg-overlay-page')!.value).toBe('2');
    expect(button('›').disabled).toBe(false);
  });

  it('页读不出来时说明原因，停在原来那一页', async () => {
    const { view, pageRequests, alerts, submit } = setup({ base: threePages() });
    const page = view.querySelector<HTMLInputElement>('input.mg-overlay-page')!;
    type(page, '3');
    expect(pageRequests.map((request) => request.page)).toEqual([2]);
    await answer(() => pageRequests[0]!.reply.reject({ code: 2004, message: '这一页坏了' }));
    expect(alerts()).toEqual([format(t.overlayDialog.pageFailed, { reason: '这一页坏了' })]);
    expect(page.value).toBe('1');
    expect(submit().disabled).toBe(false);
  });

  it('连着翻页只认最后一次的结果', async () => {
    const { view, pageRequests, submit, creates } = setup({ base: threePages() });
    const page = view.querySelector<HTMLInputElement>('input.mg-overlay-page')!;
    type(page, '2');
    type(page, '3');
    await answer(() => pageRequests[1]!.reply.resolve(basePage({ pageCount: 3, page: 2 })));
    await answer(() => pageRequests[0]!.reply.resolve(secondPage()));
    click(submit());
    expect(creates[0]!.cut.page).toBe(2);
  });

  it('换一个文件：取消时什么都不变', async () => {
    const { view, button, crop, picks, submit } = setup();
    type(crop('left'), '10');
    click(button(t.overlayDialog.changeFile));
    expect(submit().disabled).toBe(true);
    expect(button(t.overlayDialog.changeFile).disabled).toBe(true);
    await answer(() => picks[0]!.resolve(null));
    expect(view.textContent).toContain('提单.pdf');
    expect(crop('left').value).toBe('10');
    expect(submit().disabled).toBe(false);
  });

  it('换一个文件：裁剪、两点、缩放、校正都从头来，默认校正按新文件定', async () => {
    const { view, button, crop, crops, radio, widthInput, actual, picks } = setup();
    type(crop('left'), '10');
    type(actual(), '50');
    click(radio(format(t.overlayDialog.zoomTimes, { n: 2 })));
    click(button(t.overlayDialog.changeFile));
    await answer(() =>
      picks[0]!.resolve({ name: '新单.jpg', first: basePage({ sizeGuessed: true }) }),
    );
    expect(view.textContent).toContain('新单.jpg');
    expect(view.textContent).not.toContain('提单.pdf');
    expect(crops()).toEqual(['0.0', '0.0', '0.0', '0.0']);
    expect(radio(t.overlayDialog.modeCrop).checked).toBe(true);
    expect(radio(t.overlayDialog.zoomFit).checked).toBe(true);
    expect(radio(t.overlayDialog.correctionWidth).checked).toBe(true);
    expect(actual().value).toBe('');
    expect(widthInput().value).toBe('');
  });

  it('换的文件打不开时说明原因，原来的还在', async () => {
    const { view, button, picks, alerts, submit } = setup();
    click(button(t.overlayDialog.changeFile));
    const reason = '这份 PDF 设了打开密码，不能当底图';
    await answer(() => picks[0]!.reject({ code: 2002, message: reason }));
    expect(alerts()).toEqual([reason]);
    expect(view.textContent).toContain('提单.pdf');
    expect(submit().disabled).toBe(false);
  });
});
