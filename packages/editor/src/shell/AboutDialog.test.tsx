// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import type { AboutInfo } from '@magpdf/protocol';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { format, t } from '../i18n';
import { AboutDialog } from './AboutDialog';
import type { DiagnosticsHost } from './editorHost';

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

const INFO: AboutInfo = {
  name: 'MagPDF',
  version: '1.2.3',
  pdfium: '7001',
  onnxRuntime: '1.22.0',
  copyright: 'MagPDF 版权所有',
};

function setup(overrides: Partial<Pick<DiagnosticsHost, 'about' | 'thirdPartyLicenses'>> = {}) {
  let closed = 0;
  const host = {
    about: () => Promise.resolve(INFO),
    thirdPartyLicenses: () => Promise.resolve<string | null>('许可一\n许可二'),
    ...overrides,
  };
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() => root!.render(<AboutDialog host={host} onClose={() => closed++} />));
  const view = container;
  const button = (text: string) => {
    const found = [...view.querySelectorAll('button')].find((b) => b.textContent === text);
    if (!found) throw new Error(`没有按钮 ${text}`);
    return found;
  };
  return { view, button, closed: () => closed };
}

async function settle() {
  await act(async () => {
    for (let i = 0; i < 3; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe('关于对话框', () => {
  it('显示软件名、版本、PDFium、ONNX Runtime 的版本和版权', async () => {
    const { view } = setup();
    expect(view.textContent).toContain(t.about.loading);
    await settle();
    const text = view.querySelector('.mg-about-body')!.textContent!;
    expect(text).toContain('MagPDF');
    expect(text).toContain(format(t.about.version, { version: '1.2.3' }));
    expect(text).toContain(format(t.about.pdfium, { version: '7001' }));
    expect(text).toContain(format(t.about.onnxRuntime, { version: '1.22.0' }));
    expect(text).toContain('MagPDF 版权所有');
    // 不查更新，也没有授权信息
    expect(view.textContent).not.toMatch(/更新|授权|许可证/);
  });

  it('没有 PDFium、识别引擎的版本（引擎没起来、开发版）时不写这两行', async () => {
    const { view } = setup({
      about: () => Promise.resolve({ name: 'MagPDF', version: '0.1.0', copyright: 'MagPDF' }),
    });
    await settle();
    const text = view.querySelector('.mg-about-body')!.textContent!;
    expect(text).not.toContain('PDFium');
    expect(text).not.toContain('ONNX');
  });

  it('读版本出错：说明原因', async () => {
    const { view } = setup({ about: () => Promise.reject(new Error('主进程没回应')) });
    await settle();
    expect(view.querySelector('[role="alert"]')?.textContent).toBe(
      format(t.about.failed, { reason: '主进程没回应' }),
    );
  });

  it('「第三方许可…」换成一个只读、可滚动的文本框，里面是声明全文；「返回」回来', async () => {
    const { view, button } = setup();
    await settle();
    act(() => button(t.about.licenses).click());
    await settle();
    const box = view.querySelector<HTMLTextAreaElement>('textarea.mg-about-licenses')!;
    expect(box.readOnly).toBe(true);
    expect(box.value).toBe('许可一\n许可二');
    expect(view.querySelector('.mg-dialog-title')?.textContent).toBe(t.about.licensesTitle);
    act(() => button(t.about.licensesBack).click());
    expect(view.querySelector('textarea')).toBeNull();
    expect(view.querySelector('.mg-about-body')).not.toBeNull();
  });

  it('一兆多的声明也能放进文本框，不要几秒钟', async () => {
    const big = '第三方组件 许可全文 Apache-2.0 MIT BSD\n'.repeat(40_000);
    expect(big.length).toBeGreaterThan(1_000_000);
    const { view, button } = setup({ thirdPartyLicenses: () => Promise.resolve(big) });
    await settle();
    const started = performance.now();
    act(() => button(t.about.licenses).click());
    await settle();
    expect(view.querySelector<HTMLTextAreaElement>('textarea')!.value).toHaveLength(big.length);
    expect(performance.now() - started).toBeLessThan(3000);
  });

  it('开发版没有声明文件：说“安装版里才有”', async () => {
    const { view, button } = setup({ thirdPartyLicenses: () => Promise.resolve(null) });
    await settle();
    act(() => button(t.about.licenses).click());
    await settle();
    expect(view.textContent).toContain(t.about.licensesMissing);
    expect(view.textContent).toContain('安装版里才有');
    expect(view.querySelector('textarea')).toBeNull();
  });

  it('读声明出错：说明原因', async () => {
    const { view, button } = setup({
      thirdPartyLicenses: () => Promise.reject(new Error('读不了')),
    });
    await settle();
    act(() => button(t.about.licenses).click());
    await settle();
    expect(view.querySelector('[role="alert"]')?.textContent).toBe(
      format(t.about.licensesFailed, { reason: '读不了' }),
    );
  });

  it('「关闭」和 Esc 都关；对话框里的按键不传给外壳的快捷键', async () => {
    const first = setup();
    await settle();
    act(() => first.button(t.about.close).click());
    expect(first.closed()).toBe(1);
    const dialog = first.view.querySelector('dialog')!;
    const cancel = new Event('cancel', { cancelable: true });
    act(() => {
      dialog.dispatchEvent(cancel);
    });
    expect(cancel.defaultPrevented).toBe(true);
    expect(first.closed()).toBe(2);
    let reached = false;
    const watch = () => (reached = true);
    document.body.addEventListener('keydown', watch);
    act(() => {
      dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }));
    });
    document.body.removeEventListener('keydown', watch);
    expect(reached).toBe(false);
  });
});
