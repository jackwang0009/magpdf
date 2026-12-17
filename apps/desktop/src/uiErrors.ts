/**
 * 界面脚本出错时记一行日志（方案 13.4）：只有错误的类型名和调用栈里的 `文件名:行:列`，**不记错误消息**——
 * 消息里常带文档内容、文件名、路径。位置只留文件名（去掉目录和查询串），函数名也不留。主进程那边（命令
 * `log_ui_error`）还会再核对一遍格式，不合规的丢掉。
 */

/** 发给主进程的一条：`kind` 是 `error`（`window.onerror`）或 `unhandledrejection`。 */
export interface UiErrorReport {
  readonly kind: 'error' | 'unhandledrejection';
  readonly name: string;
  readonly frames: readonly string[];
}

/** 错误类型名的样子：标识符，不超过 60 个字符（和主进程的核对一致）。 */
const NAME = /^[A-Za-z_$][A-Za-z0-9_$.]{0,59}$/;
/** 文件名的样子：字母数字和 `._-`，不超过 80 个字符。 */
const FILE = /^[A-Za-z0-9._-]{1,80}$/;
/** 一份报告里最多放几层调用栈。 */
export const MAX_FRAMES = 12;
/** 一次运行最多发几条（主进程那边也限了 50 条）：脚本在循环里出错时不把日志灌满。 */
export const MAX_REPORTS = 50;

/** 错误对象的类型名；不是错误对象（抛出的字符串、数字、普通对象）只说它是什么类型，不碰内容。 */
function errorName(error: unknown): string {
  if (typeof error === 'object' && error !== null) {
    const { name } = error as { name?: unknown };
    if (typeof name === 'string') return NAME.test(name) ? name : 'Error';
    return 'object';
  }
  return typeof error;
}

/** `http://host/assets/index-1a2b.js?v=3` 取成 `index-1a2b.js`；取不出合规的文件名时是 null。 */
function fileName(location: string): string | null {
  const [path = ''] = location.split(/[?#]/);
  const name = path.split(/[/\\]/).pop() ?? '';
  return FILE.test(name) ? name : null;
}

/** 调用栈的一层：`文件名:行:列`；列可以没有。取不出时是 null。 */
function frameOf(location: string, line: unknown, column: unknown): string | null {
  const name = fileName(location);
  if (name === null || typeof line !== 'number' || !Number.isInteger(line) || line < 0) return null;
  const col = typeof column === 'number' && Number.isInteger(column) && column >= 0 ? column : null;
  return col === null ? `${name}:${line}` : `${name}:${line}:${col}`;
}

/**
 * 从 `error.stack`（V8 的格式）里取各层的位置。只看 `at ` 开头的行：第一行是 `类型名: 消息`，不能碰。
 * 每行取最后的 `地址:行:列`，括号包着的和没包的都认。
 */
export function framesFromStack(stack: unknown): string[] {
  if (typeof stack !== 'string') return [];
  const frames: string[] = [];
  for (const line of stack.split('\n')) {
    const text = line.trim();
    if (!text.startsWith('at ')) continue;
    const match = /([^\s()]+):(\d+):(\d+)\)?$/.exec(text);
    if (!match) continue;
    const frame = frameOf(match[1] ?? '', Number(match[2]), Number(match[3]));
    if (frame !== null) frames.push(frame);
    if (frames.length >= MAX_FRAMES) break;
  }
  return frames;
}

/** `window.onerror` 给的出错位置（`ErrorEvent` 的文件、行、列），没有错误对象或没有调用栈时用它。 */
export interface ErrorLocation {
  readonly filename?: string;
  readonly lineno?: number;
  readonly colno?: number;
}

/** 把捕到的错误变成要发的内容。纯函数。 */
export function describeUiError(
  kind: UiErrorReport['kind'],
  error: unknown,
  location?: ErrorLocation,
): UiErrorReport {
  const stack =
    typeof error === 'object' && error !== null ? (error as { stack?: unknown }).stack : undefined;
  let frames = framesFromStack(stack);
  if (frames.length === 0 && location?.filename) {
    const frame = frameOf(location.filename, location.lineno, location.colno);
    if (frame !== null) frames = [frame];
  }
  return { kind, name: errorName(error), frames };
}

/**
 * 接上 `error` 和 `unhandledrejection`：每次出错调一次 `send`（最多 {@link MAX_REPORTS} 次）。
 * 不拦截错误，浏览器控制台里照旧能看到。返回取消的函数。
 */
export function installUiErrorLog(
  send: (report: UiErrorReport) => void,
  target: Pick<Window, 'addEventListener' | 'removeEventListener'> = window,
): () => void {
  let sent = 0;
  const report = (next: UiErrorReport) => {
    if (sent >= MAX_REPORTS) return;
    sent += 1;
    try {
      send(next);
    } catch {
      // 记日志失败不能再引出错误
    }
  };
  const onError = (event: Event) => {
    const { error, filename, lineno, colno } = event as ErrorEvent;
    report(describeUiError('error', error, { filename, lineno, colno }));
  };
  const onRejection = (event: Event) => {
    report(describeUiError('unhandledrejection', (event as PromiseRejectionEvent).reason));
  };
  target.addEventListener('error', onError);
  target.addEventListener('unhandledrejection', onRejection);
  return () => {
    target.removeEventListener('error', onError);
    target.removeEventListener('unhandledrejection', onRejection);
  };
}
