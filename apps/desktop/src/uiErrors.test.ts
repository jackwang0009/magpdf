import { describe, expect, it } from 'vitest';
import {
  MAX_FRAMES,
  MAX_REPORTS,
  describeUiError,
  framesFromStack,
  installUiErrorLog,
} from './uiErrors';
import type { UiErrorReport } from './uiErrors';

/** V8 抛出的错误长这样：第一行是“类型名: 消息”，后面是调用栈。 */
function stackOf(message: string, ...frames: string[]): string {
  return [`TypeError: ${message}`, ...frames.map((frame) => `    at ${frame}`)].join('\n');
}

describe('界面脚本错误', () => {
  it('只取类型名和调用栈里的文件名:行:列，消息一个字也不带', () => {
    const message = 'D:\\客户\\合同甲-998877.pdf 读不出来';
    const error = Object.assign(new TypeError(message), {
      stack: stackOf(
        message,
        'openFile (http://tauri.localhost/assets/index-1a2b3c.js:12:345)',
        'http://tauri.localhost/assets/vendor.js:7:8',
        'async Object.run (http://tauri.localhost/assets/index-1a2b3c.js?v=3:99:1)',
      ),
    });
    const report = describeUiError('error', error);
    expect(report).toEqual({
      kind: 'error',
      name: 'TypeError',
      frames: ['index-1a2b3c.js:12:345', 'vendor.js:7:8', 'index-1a2b3c.js:99:1'],
    });
    const text = JSON.stringify(report);
    expect(text).not.toContain('客户');
    expect(text).not.toContain('合同');
    expect(text).not.toContain('998877');
    expect(text).not.toContain('tauri.localhost');
  });

  it('抛出的不是错误对象时，只说它是什么类型', () => {
    expect(describeUiError('unhandledrejection', '合同甲 读不出来')).toEqual({
      kind: 'unhandledrejection',
      name: 'string',
      frames: [],
    });
    expect(describeUiError('unhandledrejection', undefined).name).toBe('undefined');
    expect(describeUiError('unhandledrejection', 42).name).toBe('number');
    expect(describeUiError('unhandledrejection', null).name).toBe('object');
    // 主进程命令失败时拒绝的是带 code、message 的普通对象：消息不碰
    const rpc = { code: 1007, message: '打开 D:\\客户\\a.pdf 失败' };
    const report = describeUiError('unhandledrejection', rpc);
    expect(report).toEqual({ kind: 'unhandledrejection', name: 'object', frames: [] });
  });

  it('类型名不像标识符就退回 Error', () => {
    const odd = Object.assign(new Error('x'), { name: '读 合同甲 失败', stack: '' });
    expect(describeUiError('error', odd).name).toBe('Error');
    const custom = Object.assign(new Error('x'), { name: 'RpcFailure', stack: '' });
    expect(describeUiError('error', custom).name).toBe('RpcFailure');
  });

  it('只看 at 开头的行：第一行里的消息即使长得像位置也不取', () => {
    const stack = stackOf('读 evil.js:1:2 失败', 'f (a.js:3:4)');
    expect(framesFromStack(stack)).toEqual(['a.js:3:4']);
    expect(framesFromStack(undefined)).toEqual([]);
    expect(framesFromStack(42)).toEqual([]);
    // 文件名里有中文、目录、不像文件的都丢掉
    expect(
      framesFromStack(
        stackOf('x', 'f (http://h/合同.js:1:2)', 'g (<anonymous>)', 'h (native)', 'ok (a.js:5:6)'),
      ),
    ).toEqual(['a.js:5:6']);
  });

  it('调用栈很长时最多留 12 层', () => {
    const many = Array.from({ length: 40 }, (_, index) => `f${index} (a.js:${index + 1}:1)`);
    expect(framesFromStack(stackOf('x', ...many))).toHaveLength(MAX_FRAMES);
  });

  it('没有调用栈时用出错事件自带的文件、行、列', () => {
    const noStack = Object.assign(new Error('x'), { stack: '' });
    const report = describeUiError('error', noStack, {
      filename: 'http://tauri.localhost/assets/index-9.js',
      lineno: 7,
      colno: 3,
    });
    expect(report.frames).toEqual(['index-9.js:7:3']);
    const noColumn = describeUiError('error', null, { filename: 'a.js', lineno: 7 });
    expect(noColumn.frames).toEqual(['a.js:7']);
    expect(describeUiError('error', null, { filename: '', lineno: 7 }).frames).toEqual([]);
  });

  it('error 和 unhandledrejection 都会发，发满上限就不再发，取消之后也不发', () => {
    const listeners = new Map<string, (event: Event) => void>();
    const target = {
      addEventListener: (type: string, listener: EventListenerOrEventListenerObject) => {
        listeners.set(type, listener as (event: Event) => void);
      },
      removeEventListener: (type: string) => {
        listeners.delete(type);
      },
    };
    const sent: UiErrorReport[] = [];
    const stop = installUiErrorLog((report) => sent.push(report), target);
    const reason = Object.assign(new RangeError('秘密'), {
      stack: stackOf('秘密', 'f (a.js:1:2)'),
    });
    listeners.get('unhandledrejection')?.({ reason } as unknown as Event);
    expect(sent).toEqual([
      { kind: 'unhandledrejection', name: 'RangeError', frames: ['a.js:1:2'] },
    ]);
    for (let index = 0; index < MAX_REPORTS + 10; index++) {
      listeners.get('error')?.({
        error: new Error('x'),
        filename: 'a.js',
        lineno: 1,
      } as unknown as Event);
    }
    expect(sent).toHaveLength(MAX_REPORTS);
    stop();
    expect(listeners.size).toBe(0);
  });

  it('发送时出错不会再引出错误', () => {
    const listeners = new Map<string, (event: Event) => void>();
    const target = {
      addEventListener: (type: string, listener: EventListenerOrEventListenerObject) => {
        listeners.set(type, listener as (event: Event) => void);
      },
      removeEventListener: () => undefined,
    };
    installUiErrorLog(() => {
      throw new Error('发不出去');
    }, target);
    expect(() =>
      listeners.get('error')?.({ error: new Error('x') } as unknown as Event),
    ).not.toThrow();
  });
});
