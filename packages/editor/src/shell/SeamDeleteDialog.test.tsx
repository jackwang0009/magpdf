// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { format, t } from '../i18n';
import { SeamDeleteDialog } from './SeamDeleteDialog';
import type { SeamDeleteDialogProps } from './SeamDeleteDialog';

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
  root = null;
  container = null;
});

function render(props: Partial<SeamDeleteDialogProps> = {}) {
  const calls: string[] = [];
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() =>
    root!.render(
      <SeamDeleteDialog
        parts={1}
        others={0}
        onAll={() => calls.push('all')}
        onOnly={() => calls.push('only')}
        onCancel={() => calls.push('cancel')}
        {...props}
      />,
    ),
  );
  return { view: container, calls };
}

const labels = (view: HTMLElement) =>
  [...view.querySelectorAll('button')].map((button) => button.textContent);

describe('删除骑缝章分片时的确认框', () => {
  it('选中一条：一个对话框、三个按钮，“全部删除”有焦点；说明里问整枚是不是都删', () => {
    const { view, calls } = render();
    const dialog = view.querySelector('.mg-dialog-backdrop[role="alertdialog"]')!;
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(dialog.getAttribute('aria-label')).toBe(t.seam.delete.title);
    expect(
      dialog.querySelector('.mg-dialog.mg-notice.mg-seam-delete > .mg-dialog-title')?.textContent,
    ).toBe(t.seam.delete.title);
    expect(dialog.querySelector('.mg-notice-message')?.textContent).toBe(t.seam.delete.one);
    expect(labels(view)).toEqual([t.seam.delete.all, t.seam.delete.only, t.seam.delete.cancel]);
    expect(document.activeElement).toBe(view.querySelector('.mg-seam-delete-all'));

    act(() => view.querySelector<HTMLButtonElement>('.mg-seam-delete-all')!.click());
    act(() => view.querySelector<HTMLButtonElement>('.mg-seam-delete-only')!.click());
    act(() => view.querySelector<HTMLButtonElement>('.mg-seam-delete-cancel')!.click());
    expect(calls).toEqual(['all', 'only', 'cancel']);
  });

  it('选中好几条：说明里写条数，“只删这一条”改成“只删选中的”', () => {
    const { view } = render({ parts: 3 });
    expect(view.querySelector('.mg-notice-message')?.textContent).toBe(
      format(t.seam.delete.many, { n: 3 }),
    );
    expect(labels(view)[1]).toBe(t.seam.delete.onlySelected);
  });

  it('一条分片加别的对象：说明里补一句别的对象会一起删，按钮写“只删选中的”', () => {
    const { view } = render({ parts: 1, others: 2 });
    expect(view.querySelector('.mg-notice-message')?.textContent).toBe(
      `${t.seam.delete.one}${t.seam.delete.others}`,
    );
    expect(labels(view)[1]).toBe(t.seam.delete.onlySelected);
  });

  it('Esc 等于取消；对话框里按的键不往外传，不会触发外面的 Delete 等快捷键', () => {
    const { view, calls } = render();
    let reachedWindow = 0;
    const onWindowKey = () => reachedWindow++;
    window.addEventListener('keydown', onWindowKey);
    try {
      const target = view.querySelector('.mg-seam-delete-all')!;
      act(() =>
        target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true })),
      );
      expect(calls).toEqual([]);
      act(() =>
        target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })),
      );
    } finally {
      window.removeEventListener('keydown', onWindowKey);
    }
    expect(calls).toEqual(['cancel']);
    expect(reachedWindow).toBe(0);
  });
});
