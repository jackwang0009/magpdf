// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import type { ImageCropInfo } from '@magpdf/protocol';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { DocumentEditor, EditFeedback } from '../document/documentEditor';
import { mmToPt } from '../geometry';
import { format, t } from '../i18n';
import { ImageCropDialog } from './ImageCropDialog';

declare global {
  // React 要求测试环境显式声明支持 act()
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

beforeAll(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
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

/** 整张图在页面上 100 × 50 mm。 */
function info(rect: ImageCropInfo['rect'] = [0, 0, 1, 1]): ImageCropInfo {
  return { png: 'AAAA', width: 200, height: 100, sizePt: [mmToPt(100), mmToPt(50)], rect };
}

function setup({ clippedByShape = false } = {}) {
  const reads: { readonly id: string; readonly reply: Deferred<ImageCropInfo> }[] = [];
  const crops: {
    readonly id: string;
    readonly rect: ImageCropInfo['rect'] | null;
    readonly feedback: EditFeedback;
  }[] = [];
  const editor = {
    readImageCrop: (id: string) => {
      const reply = deferred<ImageCropInfo>();
      reads.push({ id, reply });
      return reply.promise;
    },
    cropImage: (id: string, rect: ImageCropInfo['rect'] | null, feedback: EditFeedback) =>
      crops.push({ id, rect, feedback }),
  } as unknown as DocumentEditor;
  let closed = 0;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() =>
    root!.render(
      <ImageCropDialog
        editor={editor}
        objectId="p0-2"
        clippedByShape={clippedByShape}
        onClose={() => void closed++}
      />,
    ),
  );
  const view = container;
  const dialog = view.querySelector('dialog')!;
  const inputs = () => [...view.querySelectorAll<HTMLInputElement>('.mg-image-crop-field input')];
  const values = () => inputs().map((input) => input.value);
  const input = (side: 'left' | 'top' | 'right' | 'bottom') =>
    inputs()[['left', 'top', 'right', 'bottom'].indexOf(side)]!;
  const submit = () => view.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  const button = (text: string) =>
    [...view.querySelectorAll('button')].find((found) => found.textContent === text)!;
  const size = () => view.querySelector('.mg-image-crop-size')?.textContent;
  const box = () => view.querySelector<HTMLElement>('.mg-overlay-box')!;
  const handle = (name: string) =>
    view.querySelector<HTMLButtonElement>(`[data-handle="${name}"]`)!;
  const alerts = () => [...view.querySelectorAll('[role="alert"]')].map((a) => a.textContent);
  const ready = async (rect?: ImageCropInfo['rect']) => {
    await act(async () => reads[0]!.reply.resolve(info(rect)));
  };
  const type = (side: 'left' | 'top' | 'right' | 'bottom', text: string) => {
    const field = input(side);
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(field, text);
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };
  const press = (node: Element, key: string) => {
    act(() => {
      node.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    });
  };
  return {
    view,
    dialog,
    reads,
    crops,
    ready,
    inputs,
    values,
    input,
    submit,
    button,
    size,
    box,
    handle,
    alerts,
    type,
    press,
    closed: () => closed,
  };
}

const result = (w: string, h: string) => format(t.imageCrop.result, { w, h });

describe('裁剪图片对话框', () => {
  it('打开时说正在读取图片；读到以后四格是裁掉的长度，没改动时“裁剪”灰着', async () => {
    const { view, reads, ready, values, input, size, submit, box } = setup();
    expect(view.textContent).toContain(t.imageCrop.loading);
    expect(reads.map((read) => read.id)).toEqual(['p0-2']);
    expect(submit().disabled).toBe(true);
    expect(submit().title).toBe(t.imageCrop.loading);
    await ready([0.1, 0, 1, 0.8]);
    expect(values()).toEqual(['10.0', '0.0', '0.0', '10.0']);
    expect(size()).toBe(result('90.0', '40.0'));
    expect(submit().disabled).toBe(true);
    // 灰着的时候停上去说为什么
    expect(submit().title).toBe(t.imageCrop.unchanged);
    expect(box().style.left).toBe('10%');
    expect(document.activeElement).toBe(input('left'));
    expect(view.textContent).toContain(t.imageCrop.note);
  });

  it('改格子时框和大小跟着变；点“裁剪”交出比例，做成了才关', async () => {
    const { ready, type, size, box, submit, crops, closed } = setup();
    await ready();
    type('right', '20');
    expect(size()).toBe(result('80.0', '50.0'));
    expect(box().style.width).toBe('80%');
    expect(submit().disabled).toBe(false);
    expect(submit().title).toBe('');
    act(() => submit().click());
    expect(crops).toHaveLength(1);
    expect(crops[0]!.id).toBe('p0-2');
    expect(crops[0]!.rect![2]).toBeCloseTo(0.8, 10);
    expect([crops[0]!.rect![0], crops[0]!.rect![1], crops[0]!.rect![3]]).toEqual([0, 0, 1]);
    expect(submit().textContent).toBe(t.imageCrop.cropping);
    expect(submit().disabled).toBe(true);
    expect(closed()).toBe(0);
    act(() => crops[0]!.feedback.done?.());
    expect(closed()).toBe(1);
  });

  it('没做成时原因写在底部、不关，可以再试；改了框原因收起来', async () => {
    const { ready, type, submit, crops, alerts, closed } = setup();
    await ready();
    type('left', '5');
    act(() => submit().click());
    act(() => crops[0]!.feedback.failed('裁剪后外观会变，不能裁剪这张图'));
    expect(alerts()).toEqual(['裁剪后外观会变，不能裁剪这张图']);
    expect(submit().disabled).toBe(false);
    expect(closed()).toBe(0);
    type('left', '6');
    expect(alerts()).toEqual([]);
  });

  it('“恢复整张图”把四边都改回 0，交给引擎的是 null', async () => {
    const { ready, button, values, submit, crops } = setup();
    await ready([0.2, 0.2, 0.8, 0.8]);
    act(() => button(t.imageCrop.restore).click());
    expect(values()).toEqual(['0.0', '0.0', '0.0', '0.0']);
    act(() => submit().click());
    expect(crops.map((crop) => crop.rect)).toEqual([null]);
  });

  it('露出来的不到 1 mm 时标红、写原因，“裁剪”灰着；写的不是数也一样', async () => {
    const { ready, type, input, alerts, submit, size } = setup();
    await ready();
    type('left', '99.5');
    expect(input('left').getAttribute('aria-invalid')).toBe('true');
    expect(input('left').className).toContain('mg-bad');
    expect(alerts()).toEqual([format(t.imageCrop.tooNarrow, { size: '100.0' })]);
    expect(submit().disabled).toBe(true);
    expect(size()).toBe(t.imageCrop.resultUnknown);
    // 打的字原样留着
    expect(input('left').value).toBe('99.5');
    type('left', 'abc');
    expect(alerts()).toEqual([t.imageCrop.badNumber]);
    expect(submit().disabled).toBe(true);
    type('left', '1');
    expect(alerts()).toEqual([]);
    expect(submit().disabled).toBe(false);
  });

  it('手柄上按方向键挪 0.1 mm，按住 Shift 是 1 mm', async () => {
    const { ready, handle, values, press } = setup();
    await ready();
    press(handle('w'), 'ArrowRight');
    press(handle('n'), 'ArrowDown');
    expect(values()).toEqual(['0.1', '0.1', '0.0', '0.0']);
    act(() => {
      handle('se').dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowLeft', shiftKey: true, bubbles: true }),
      );
    });
    expect(values()).toEqual(['0.1', '0.1', '1.0', '0.0']);
  });

  it('回车是确定；正在裁剪时 Esc 关不掉，裁完能关', async () => {
    const { ready, type, input, press, crops, dialog, closed } = setup();
    await ready();
    // 没改动时回车什么也不做
    press(input('top'), 'Enter');
    expect(crops).toHaveLength(0);
    type('top', '10');
    press(input('top'), 'Enter');
    expect(crops).toHaveLength(1);
    act(() => {
      dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
    });
    expect(closed()).toBe(0);
    act(() => crops[0]!.feedback.failed('失败'));
    act(() => {
      dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
    });
    expect(closed()).toBe(1);
  });

  it('读不出来时写原因，只能关', async () => {
    const { view, reads, inputs, submit, button, alerts, closed } = setup();
    await act(async () => reads[0]!.reply.reject(new Error('引擎没有回话')));
    expect(alerts()).toEqual([format(t.imageCrop.loadFailed, { reason: '引擎没有回话' })]);
    expect(view.textContent).not.toContain(t.imageCrop.loading);
    expect(inputs()).toHaveLength(0);
    expect(submit().disabled).toBe(true);
    act(() => button(t.imageCrop.cancel).click());
    expect(closed()).toBe(1);
  });

  it('引擎说做不了的（参数错误），原样写它的话', async () => {
    const { reads, submit, alerts } = setup();
    const message = '这张图已经被别的形状剪切，不能再裁剪';
    await act(async () => reads[0]!.reply.reject({ code: 3005, message }));
    expect(alerts()).toEqual([message]);
    expect(submit().disabled).toBe(true);
  });

  it('图被别的形状剪切着时，引擎说的原因后面接着说先去掉剪切；读图本身出错不接这一句', async () => {
    const refused = setup({ clippedByShape: true });
    const message = '这张图已经被别的形状剪切，不能再裁剪';
    await act(async () => refused.reads[0]!.reply.reject({ code: 3005, message }));
    expect(refused.alerts()).toEqual([`${message}。${t.clip.cropFirst}`]);
    act(() => root?.unmount());
    container?.remove();

    const broken = setup({ clippedByShape: true });
    await act(async () => broken.reads[0]!.reply.reject(new Error('引擎没有回话')));
    expect(broken.alerts()).toEqual([format(t.imageCrop.loadFailed, { reason: '引擎没有回话' })]);
  });

  it('关掉以后焦点不留在打开它的按钮上', async () => {
    const opener = document.createElement('button');
    document.body.append(opener);
    const { ready } = setup();
    await ready();
    // 浏览器关掉对话框时会把焦点还给打开它的元素：这里照样做一次
    act(() => opener.focus());
    act(() => root?.unmount());
    root = null;
    expect(document.activeElement).toBe(document.body);
    opener.remove();
  });
});
