// @vitest-environment jsdom
import { StrictMode, act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { palette } from '@magpdf/ui';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { format, t } from '../i18n';
import { FileDropOverlay } from './FileDropOverlay';
import type { DroppedFileFailure, DroppedFilesResult, EditorHost, HostNotice } from './editorHost';
import { dropFailureMessage, useFileDrop } from './useFileDrop';

declare global {
  // React 要求测试环境显式声明支持 act()
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

beforeAll(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  document.querySelectorAll('dialog, .test-extra').forEach((node) => node.remove());
  root = null;
  container = null;
  vi.useRealTimers();
});

/** 假的拖动数据：jsdom 没有 DataTransfer，只做外壳用到的那几项。 */
interface Transfer {
  types: string[];
  items: { kind: string; type: string }[];
  files: File[];
  dropEffect: string;
}

function files(...dropped: File[]): Transfer {
  return {
    types: ['Files'],
    items: dropped.map((file) => ({ kind: 'file', type: file.type })),
    files: dropped,
    dropEffect: 'none',
  };
}

const pdf = (name = '提单.pdf') => new File(['%PDF-1.7'], name, { type: 'application/pdf' });
const png = (name = '照片.png') => new File(['x'], name, { type: 'image/png' });
/** 文件夹、不认识的扩展名：浏览器给不出类型 */
const untyped = (name = '资料') => new File([], name, { type: '' });

function other(type: string): Transfer {
  return { types: [type], items: [{ kind: 'string', type }], files: [], dropEffect: 'move' };
}

function dragEvent(type: string, transfer: Transfer | null): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'dataTransfer', { value: transfer });
  return event;
}

/** 在 `target` 上发一个拖动的事件，返回这个事件（看它有没有被拦下）。 */
function fire(type: string, transfer: Transfer | null, target: Element = document.body): Event {
  const event = dragEvent(type, transfer);
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

/** 等拖进来的文件交给宿主之后的异步事做完。 */
const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));

function Harness({
  host,
  report,
}: {
  host: EditorHost | undefined;
  report: (notice: HostNotice) => void;
}) {
  const active = useFileDrop(host, report);
  return active ? <FileDropOverlay /> : null;
}

function mount(host: EditorHost | undefined, strict = false) {
  const notices: HostNotice[] = [];
  const report = (notice: HostNotice) => notices.push(notice);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const element = <Harness host={host} report={report} />;
  act(() => root!.render(strict ? <StrictMode>{element}</StrictMode> : element));
  const overlay = () => document.querySelector('.mg-file-drop');
  return { notices, overlay };
}

/** 能打开拖进来的文件的宿主：记下每一批，答复由测试给。 */
function fakeHost(answer: (batch: readonly File[]) => Promise<DroppedFilesResult> = ok) {
  const batches: (readonly File[])[] = [];
  const host: EditorHost = {
    openDocument: () => Promise.resolve(),
    tileProvider: () => undefined,
    documentEditor: () => undefined,
    onNotice: () => () => undefined,
    openDroppedFiles: (batch) => {
      batches.push(batch);
      return answer(batch);
    },
  };
  return { host, batches };
}

function ok(batch: readonly File[]): Promise<DroppedFilesResult> {
  return Promise.resolve({ opened: batch.length, failures: [] });
}

/** 开着一个对话框：原生模态对话框（`open`）或者整窗盖住的提示框（`aria-modal`）。 */
function openDialog(kind: 'native' | 'backdrop'): HTMLElement {
  const node = document.createElement(kind === 'native' ? 'dialog' : 'div');
  node.className = 'test-extra';
  if (kind === 'native') node.setAttribute('open', '');
  else node.setAttribute('aria-modal', 'true');
  document.body.appendChild(node);
  return node;
}

describe('把 PDF 拖进窗口：窗口上的监听', () => {
  it('拖着 PDF 进窗口：拦下，光标显示“复制”，出现“松开鼠标，打开 PDF”', () => {
    const { host } = fakeHost();
    const { overlay } = mount(host);
    expect(overlay()).toBeNull();
    const transfer = files(pdf());
    const enter = fire('dragenter', transfer);
    expect(enter.defaultPrevented).toBe(true);
    expect(transfer.dropEffect).toBe('copy');
    expect(overlay()?.textContent).toBe(t.fileDrop.release);
    expect(overlay()?.getAttribute('role')).toBe('status');
    const over = fire('dragover', transfer);
    expect(over.defaultPrevented).toBe(true);
    expect(transfer.dropEffect).toBe('copy');
    expect(overlay()).not.toBeNull();
  });

  it('只管带文件的拖动：组件、图层、页面、dockview 标签的拖动一概不碰', () => {
    const { host, batches } = fakeHost();
    const { overlay } = mount(host);
    for (const type of [
      'application/x-magpdf-component',
      'application/x-magpdf-layers',
      'application/x-magpdf-pages',
      'text/plain',
    ]) {
      const transfer = other(type);
      for (const name of ['dragenter', 'dragover', 'dragleave', 'drop']) {
        expect(fire(name, transfer).defaultPrevented, `${type} ${name}`).toBe(false);
      }
      expect(transfer.dropEffect).toBe('move');
      expect(overlay()).toBeNull();
    }
    expect(batches).toEqual([]);
    // 没有 dataTransfer 的事件也不碰
    expect(fire('dragover', null).defaultPrevented).toBe(false);
  });

  it('外面拖进来的链接：拦下、不让放，没有提示也不打开；拖到输入框里是放文字，不拦', () => {
    const { host, batches } = fakeHost();
    const { overlay, notices } = mount(host);
    for (const type of ['dragenter', 'dragover', 'drop']) {
      const transfer = other('text/uri-list');
      expect(fire(type, transfer).defaultPrevented, type).toBe(true);
      expect(transfer.dropEffect, type).toBe('none');
      expect(overlay(), type).toBeNull();
    }
    const field = document.createElement('input');
    field.className = 'test-extra';
    document.body.appendChild(field);
    for (const type of ['dragenter', 'dragover', 'drop']) {
      const transfer = other('text/uri-list');
      expect(fire(type, transfer, field).defaultPrevented, type).toBe(false);
      expect(transfer.dropEffect, type).toBe('move');
    }
    expect(batches).toEqual([]);
    expect(notices).toEqual([]);
  });

  it('拖出窗口提示就消失；里面一层层进出的时候不闪', () => {
    const { host } = fakeHost();
    const { overlay } = mount(host);
    const transfer = files(pdf());
    const outer = document.body.appendChild(document.createElement('div'));
    outer.className = 'test-extra';
    const inner = outer.appendChild(document.createElement('span'));
    fire('dragenter', transfer, outer);
    // 进到里面一层：先 dragenter 新的，再 dragleave 旧的
    fire('dragenter', transfer, inner);
    fire('dragleave', transfer, outer);
    expect(overlay()).not.toBeNull();
    fire('dragleave', transfer, inner);
    expect(overlay()).toBeNull();
  });

  it('离开的事件不带文件类型也一样算离开', () => {
    const { host } = fakeHost();
    const { overlay } = mount(host);
    fire('dragenter', files(pdf()));
    expect(overlay()).not.toBeNull();
    fire('dragleave', { ...other('text/plain'), types: [] });
    expect(overlay()).toBeNull();
  });

  it('只有 dragover（漏了 dragenter）也出提示，一次 dragleave 就收', () => {
    const { host } = fakeHost();
    const { overlay } = mount(host);
    fire('dragover', files(pdf()));
    expect(overlay()).not.toBeNull();
    fire('dragleave', files(pdf()));
    expect(overlay()).toBeNull();
  });

  it('松手：提示消失，文件原样交给宿主打开，事件被拦下', async () => {
    const { host, batches } = fakeHost();
    const { overlay, notices } = mount(host);
    const dropped = [pdf('a.pdf'), pdf('b.pdf'), pdf('c.pdf')];
    const transfer = files(...dropped);
    fire('dragenter', transfer);
    expect(overlay()).not.toBeNull();
    const drop = fire('drop', transfer);
    await settle();
    expect(drop.defaultPrevented).toBe(true);
    expect(overlay()).toBeNull();
    expect(batches).toHaveLength(1);
    expect(batches[0]).toEqual(dropped);
    expect(batches[0]![1]).toBe(dropped[1]);
    // 都打开了：没有提示
    expect(notices).toEqual([]);
  });

  it('松手之后又拖一次：从头来，上一次的计数不留', async () => {
    const { host, batches } = fakeHost();
    const { overlay } = mount(host);
    const transfer = files(pdf());
    fire('dragenter', transfer);
    fire('dragenter', transfer);
    fire('drop', transfer);
    await settle();
    expect(overlay()).toBeNull();
    fire('dragenter', transfer);
    expect(overlay()).not.toBeNull();
    fire('dragleave', transfer);
    expect(overlay()).toBeNull();
    expect(batches).toHaveLength(1);
  });

  it('拖进来的文件一个也取不到（拖放被别的程序抢走了）：拦下，不打开', async () => {
    const { host, batches } = fakeHost();
    mount(host);
    const transfer = files();
    expect(fire('drop', transfer).defaultPrevented).toBe(true);
    await settle();
    expect(batches).toEqual([]);
  });

  it('拖的明显不是 PDF（全是图片）：拦下，光标显示“不能放”，没有提示，松手也不打开；有一个 PDF、没有类型的就让它试', async () => {
    const { host, batches } = fakeHost();
    const { overlay, notices } = mount(host);
    const images = files(png('a.png'), png('b.png'));
    expect(fire('dragenter', images).defaultPrevented).toBe(true);
    expect(images.dropEffect).toBe('none');
    expect(overlay()).toBeNull();
    // 光标说了不能放：合成的拖放硬把 drop 送来，也不打开，也不提示
    expect(fire('drop', images).defaultPrevented).toBe(true);
    await settle();
    expect(batches).toEqual([]);
    expect(notices).toEqual([]);
    for (const canOpen of [
      files(png(), pdf()),
      files(untyped()),
      { ...files(), items: [] },
      { ...files(png()), items: [{ kind: 'string', type: 'text/plain' }] },
    ]) {
      fire('dragleave', canOpen);
      fire('dragover', canOpen);
      expect(canOpen.dropEffect).toBe('copy');
      expect(overlay()).not.toBeNull();
      fire('dragleave', canOpen);
      expect(overlay()).toBeNull();
    }
  });

  it('开着对话框（模态、提示框两种）：拦下但不让放，没有提示，松手也不打开', async () => {
    for (const kind of ['native', 'backdrop'] as const) {
      const { host, batches } = fakeHost();
      const { overlay } = mount(host);
      const dialog = openDialog(kind);
      const transfer = files(pdf());
      expect(fire('dragenter', transfer, dialog).defaultPrevented).toBe(true);
      expect(fire('dragover', transfer, dialog).defaultPrevented).toBe(true);
      expect(transfer.dropEffect).toBe('none');
      expect(overlay()).toBeNull();
      // 用真实鼠标放不下来；但事件来了也不能让页面被换掉
      expect(fire('drop', transfer, dialog).defaultPrevented).toBe(true);
      await settle();
      expect(batches).toEqual([]);
      act(() => root!.unmount());
      container!.remove();
      dialog.remove();
    }
  });

  it('对话框自己接了文件（提取印章的对话框收图片）：这里不插手，光标、事件都由它说了算', async () => {
    const { host, batches } = fakeHost();
    const { overlay } = mount(host);
    const dialog = openDialog('native');
    let dialogDrops = 0;
    dialog.addEventListener('dragover', (event) => {
      event.preventDefault();
      (event as unknown as { dataTransfer: Transfer }).dataTransfer.dropEffect = 'copy';
    });
    dialog.addEventListener('drop', (event) => {
      event.preventDefault();
      dialogDrops += 1;
    });
    const transfer = files(png('印章.png'));
    // 第一个 dragenter 对话框没接：这里先拦下
    expect(fire('dragenter', transfer, dialog).defaultPrevented).toBe(true);
    expect(transfer.dropEffect).toBe('none');
    // 之后对话框接了：光标留给它
    fire('dragover', transfer, dialog);
    expect(transfer.dropEffect).toBe('copy');
    expect(overlay()).toBeNull();
    fire('drop', transfer, dialog);
    await settle();
    expect(dialogDrops).toBe(1);
    expect(batches).toEqual([]);
  });

  it('没有对话框时，里面的元素已经拦过（dockview 对任何拖动都拦）也照样是这里的事', async () => {
    const { host, batches } = fakeHost();
    const { overlay } = mount(host);
    const group = document.body.appendChild(document.createElement('div'));
    group.className = 'test-extra';
    for (const name of ['dragover', 'drop']) {
      group.addEventListener(name, (event) => event.preventDefault(), true);
    }
    const transfer = files(pdf());
    fire('dragenter', transfer, group);
    expect(fire('dragover', transfer, group).defaultPrevented).toBe(true);
    expect(transfer.dropEffect).toBe('copy');
    expect(overlay()).not.toBeNull();
    fire('drop', transfer, group);
    await settle();
    expect(overlay()).toBeNull();
    expect(batches).toHaveLength(1);
  });

  it('没有宿主（浏览器里看界面），或者宿主没有这一项：只拦下，不让放、不打开', async () => {
    const withoutMethod: EditorHost = {
      ...fakeHost().host,
    };
    delete withoutMethod.openDroppedFiles;
    for (const host of [undefined, withoutMethod]) {
      const { overlay, notices } = mount(host);
      const transfer = files(pdf());
      expect(fire('dragenter', transfer).defaultPrevented).toBe(true);
      expect(fire('dragover', transfer).defaultPrevented).toBe(true);
      expect(transfer.dropEffect).toBe('none');
      expect(overlay()).toBeNull();
      expect(fire('drop', transfer).defaultPrevented).toBe(true);
      await settle();
      expect(notices).toEqual([]);
      act(() => root!.unmount());
      container!.remove();
    }
  });

  it('拖到一半，浏览器没发 dragleave（元素换掉了）：2 秒没有拖动的事件，提示自己收掉；再拖就再出', () => {
    vi.useFakeTimers();
    const { host } = fakeHost();
    const { overlay } = mount(host);
    const transfer = files(pdf());
    fire('dragenter', transfer);
    fire('dragenter', transfer);
    expect(overlay()).not.toBeNull();
    act(() => {
      vi.advanceTimersByTime(1500);
    });
    expect(overlay()).not.toBeNull();
    // 还在拖：dragover 一直来，提示一直在
    fire('dragover', transfer);
    act(() => {
      vi.advanceTimersByTime(1500);
    });
    expect(overlay()).not.toBeNull();
    act(() => {
      vi.advanceTimersByTime(1500);
    });
    expect(overlay()).toBeNull();
    fire('dragover', transfer);
    expect(overlay()).not.toBeNull();
    // 收掉之后计数也清了：一次 dragleave 就够
    fire('dragleave', transfer);
    expect(overlay()).toBeNull();
  });

  it('卸载之后监听都撤掉了；StrictMode 里挂两次也只处理一次', async () => {
    const { host, batches } = fakeHost();
    const { overlay } = mount(host, true);
    const transfer = files(pdf());
    fire('dragenter', transfer);
    expect(overlay()).not.toBeNull();
    fire('drop', transfer);
    await settle();
    expect(batches).toHaveLength(1);
    act(() => root!.unmount());
    root = null;
    expect(fire('dragenter', transfer).defaultPrevented).toBe(false);
    expect(fire('drop', transfer).defaultPrevented).toBe(false);
    await settle();
    expect(batches).toHaveLength(1);
  });

  it('宿主换了（重新渲染）：后面的拖放交给新的宿主', async () => {
    const first = fakeHost();
    const second = fakeHost();
    mount(first.host);
    act(() => root!.render(<Harness host={second.host} report={() => undefined} />));
    fire('drop', files(pdf()));
    await settle();
    expect(first.batches).toEqual([]);
    expect(second.batches).toHaveLength(1);
  });
});

describe('把 PDF 拖进窗口：没打开的文件', () => {
  const failure = (name: string, message: string): DroppedFileFailure => ({ name, message });

  it('只拖了一个文件、它没打开：和“文件 > 打开”失败时一样的话', async () => {
    const { host } = fakeHost(() =>
      Promise.resolve({ opened: 0, failures: [failure('a.png', '不是 PDF 文件')] }),
    );
    const { notices } = mount(host);
    fire('drop', files(untyped('a.png')));
    await settle();
    expect(notices).toEqual([
      { kind: 'error', message: format(t.host.openFailed, { reason: '不是 PDF 文件' }) },
    ]);
  });

  it('一次拖了好几个、有几个没打开：合成一条提示，一行一个“文件名：原因”', async () => {
    const { host } = fakeHost(() =>
      Promise.resolve({
        opened: 1,
        failures: [
          failure('照片.png', '不是 PDF 文件'),
          failure('坏了的.pdf', '文件损坏，自动修复也失败'),
        ],
      }),
    );
    const { notices } = mount(host);
    fire('drop', files(pdf(), png(), pdf('坏了的.pdf')));
    await settle();
    expect(notices).toHaveLength(1);
    expect(notices[0]!.kind).toBe('error');
    expect(notices[0]!.message.split('\n')).toEqual([
      '有 2 个文件没能打开：',
      '“照片.png”：不是 PDF 文件',
      '“坏了的.pdf”：文件损坏，自动修复也失败',
    ]);
  });

  it('拖了好几个、只有一个没打开：也带上文件名，不然看不出是哪个', async () => {
    const { host } = fakeHost(() =>
      Promise.resolve({ opened: 2, failures: [failure('c.pdf', '需要打开密码')] }),
    );
    const { notices } = mount(host);
    fire('drop', files(pdf('a.pdf'), pdf('b.pdf'), pdf('c.pdf')));
    await settle();
    expect(notices.map((notice) => notice.message)).toEqual([
      '有 1 个文件没能打开：\n“c.pdf”：需要打开密码',
    ]);
  });

  it('同时拖了两批：各自提示各自的，不混在一起', async () => {
    const answers: ((result: DroppedFilesResult) => void)[] = [];
    const { host } = fakeHost(() => new Promise((resolve) => answers.push(resolve)));
    const { notices } = mount(host);
    // 浏览器认不出类型的文件（文件夹、不认识的扩展名）照样让主进程试：每一批都有主进程拒绝的
    fire('drop', files(untyped('一.xyz')));
    fire('drop', files(untyped('二.xyz'), untyped('三.xyz')));
    await settle();
    expect(answers).toHaveLength(2);
    answers[1]!({
      opened: 0,
      failures: [failure('二.xyz', '不是 PDF 文件'), failure('三.xyz', '不是 PDF 文件')],
    });
    await settle();
    answers[0]!({ opened: 0, failures: [failure('一.xyz', '不是 PDF 文件')] });
    await settle();
    expect(notices.map((notice) => notice.message)).toEqual([
      '有 2 个文件没能打开：\n“二.xyz”：不是 PDF 文件\n“三.xyz”：不是 PDF 文件',
      format(t.host.openFailed, { reason: '不是 PDF 文件' }),
    ]);
  });

  it('整件事做不成（宿主拒绝）：用和“文件 > 打开”失败时一样的话说原因', async () => {
    const { host } = fakeHost(() => Promise.reject(new Error(t.fileDrop.webviewTooOld)));
    const { notices } = mount(host);
    fire('drop', files(pdf()));
    await settle();
    expect(notices).toEqual([
      { kind: 'error', message: format(t.host.openFailed, { reason: t.fileDrop.webviewTooOld }) },
    ]);
  });
});

describe('没打开的文件：提示的写法', () => {
  const failure = (name: string, message: string): DroppedFileFailure => ({ name, message });

  it('都打开了：没有提示', () => {
    expect(dropFailureMessage(3, [])).toBeNull();
  });

  it('没有名字的（主进程没取到路径）：只说原因', () => {
    expect(
      dropFailureMessage(2, [failure('', '没有取到文件的路径'), failure('a.png', '不是 PDF')]),
    ).toBe('有 2 个文件没能打开：\n没有取到文件的路径\n“a.png”：不是 PDF');
    expect(dropFailureMessage(1, [failure('', '没有取到文件的路径')])).toBe(
      format(t.host.openFailed, { reason: '没有取到文件的路径' }),
    );
  });

  it('没打开的太多：只列前 10 个，再说还有几个', () => {
    const many = Array.from({ length: 13 }, (_, index) =>
      failure(`${index + 1}.png`, '不是 PDF 文件'),
    );
    const lines = dropFailureMessage(13, many)!.split('\n');
    expect(lines).toHaveLength(12);
    expect(lines[0]).toBe('有 13 个文件没能打开：');
    expect(lines[1]).toBe('“1.png”：不是 PDF 文件');
    expect(lines[10]).toBe('“10.png”：不是 PDF 文件');
    expect(lines[11]).toBe('还有 3 个……');
  });
});

describe('“松开鼠标，打开 PDF”提示层', () => {
  /** WCAG 的相对亮度和对比度。 */
  function luminance(hex: string): number {
    const [r, g, b] = [1, 3, 5].map((at) => {
      const channel = Number.parseInt(hex.slice(at, at + 2), 16) / 255;
      return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    }) as [number, number, number];
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }
  const contrast = (a: string, b: string) => {
    const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
    return (high + 0.05) / (low + 0.05);
  };

  it('字用主文字色、卡片用面板色：对比度够 4.5', () => {
    expect(contrast(palette.text, palette.panel)).toBeGreaterThanOrEqual(4.5);
  });

  it('文字写在 i18n 里', () => {
    expect(t.fileDrop.release).toBe('松开鼠标，打开 PDF');
  });
});
