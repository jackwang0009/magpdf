import { useEffect, useRef, useState } from 'react';
import { describeError } from '../engine/transport';
import { format, t } from '../i18n';
import type { DroppedFileFailure, EditorHost, HostNotice } from './editorHost';

/** 没打开的文件最多在提示里一个一个列出几个，再多的只说还有几个。 */
const MAX_LISTED = 10;
/** 拖着文件在窗口上方时，隔这么久（ms）一个拖动的事件也没收到，就当这次拖动已经结束了。 */
const IDLE_MS = 2000;
/** 上面这件事隔多久（ms）查一次。 */
const WATCH_MS = 500;

/** 这次拖动带着文件。别的拖动（组件、图层、页面、dockview 的标签）一概不管。 */
function carriesFiles(event: DragEvent): boolean {
  const types = event.dataTransfer?.types;
  return types !== undefined && Array.from(types).includes('Files');
}

/**
 * 从浏览器之类的地方拖进来的链接（不带文件），而且不是拖到能输入文字的地方。浏览器对它的老办法是跳过去，
 * 整个界面会被换掉，所以要拦下。拖到输入框里是把地址当文字放进去，不碰。
 */
function strayLink(event: DragEvent): boolean {
  const types = event.dataTransfer?.types;
  if (types === undefined || !Array.from(types).includes('text/uri-list')) return false;
  const target = event.target;
  return !(
    target instanceof Element &&
    target.closest('input, textarea, [contenteditable]:not([contenteditable="false"])') !== null
  );
}

/** 拦下一个链接的拖动：光标显示“不能放”，松手什么也不发生。 */
function refuse(event: DragEvent): void {
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'none';
}

/**
 * 拖着的东西里有没有可能是 PDF：浏览器按扩展名给出文件类型，PDF 是 `application/pdf`；没有类型的（文件夹、
 * 不认识的扩展名）也让它试，不能打开的由主进程说明原因。拖动还没落下时读不到文件，条目也看不到就让它试。
 */
function mightBePdf(transfer: DataTransfer): boolean {
  const files = Array.from(transfer.items ?? []).filter((item) => item.kind === 'file');
  if (files.length === 0) return true;
  return files.some((item) => item.type === 'application/pdf' || item.type === '');
}

/** 有对话框开着（模态对话框，或者整窗盖住的提示框）：窗口里别的东西这时都不能动。 */
function modalOpen(): boolean {
  return document.querySelector('dialog[open], [aria-modal="true"]') !== null;
}

/**
 * 拖进来的文件里有没打开的，给用户看的话。只拖了一个文件、它没打开：和“文件 > 打开”失败时一样的话；
 * 否则一条提示里列全“文件名：原因”，没打开的太多就只列前几个。都打开了返回 null。
 */
export function dropFailureMessage(
  dropped: number,
  failures: readonly DroppedFileFailure[],
): string | null {
  const [first] = failures;
  if (!first) return null;
  if (dropped === 1 && failures.length === 1) {
    return format(t.host.openFailed, { reason: first.message });
  }
  const lines = failures
    .slice(0, MAX_LISTED)
    .map((failure) =>
      failure.name === ''
        ? format(t.fileDrop.failedLineNoName, { reason: failure.message })
        : format(t.fileDrop.failedLine, { name: failure.name, reason: failure.message }),
    );
  if (failures.length > MAX_LISTED) {
    lines.push(format(t.fileDrop.andMore, { n: failures.length - MAX_LISTED }));
  }
  return [format(t.fileDrop.someFailed, { n: failures.length }), ...lines].join('\n');
}

/** 把拖进来的文件交给宿主打开，没打开的告诉用户。同时拖了几批各做各的，各自提示。 */
async function openDropped(
  host: EditorHost,
  files: readonly File[],
  report: (notice: HostNotice) => void,
): Promise<void> {
  try {
    const result = await host.openDroppedFiles?.(files);
    const message = result ? dropFailureMessage(files.length, result.failures) : null;
    if (message !== null) report({ kind: 'error', message });
  } catch (error) {
    report({
      kind: 'error',
      message: format(t.host.openFailed, { reason: describeError(error) }),
    });
  }
}

/**
 * 把 PDF 拖进窗口打开（《用户手册》第 4 节）。在整个窗口上收文件的拖动，返回现在要不要显示“松开鼠标，打开 PDF”的提示。
 *
 * - 只管带文件的拖动：组件拖到画布、图层和页面换序、面板标签这些窗口里面的拖动不碰。外面拖进来的链接只拦下，
 *   不打开（{@link strayLink}）。
 * - 带文件的拖动一律拦下，不让浏览器按它的老办法把文件当网页打开：那样整个界面会被换掉，没保存的修改也丢了。
 *   宿主打不开文件（没有宿主、开着对话框、拖的明显不是 PDF）时光标显示“不能放”，松手什么也不会发生。
 * - 开着对话框时，里面的处理器比这里先看到事件。它拦下了的（提取印章的对话框收图片）就是它的事，这里不插手。
 *   没有对话框时不能看这一点：dockview 对任何拖动都会拦，不代表有谁接了文件。
 */
export function useFileDrop(
  host: EditorHost | undefined,
  report: (notice: HostNotice) => void,
): boolean {
  const [active, setActive] = useState(false);
  const hostRef = useRef(host);
  hostRef.current = host;
  const reportRef = useRef(report);
  reportRef.current = report;

  useEffect(() => {
    /** 文件拖动里进了几层元素还没出来：dragenter 加一，dragleave 减一，回到 0 就是拖出了窗口 */
    let depth = 0;
    let lastSeen = 0;
    let shown = false;
    let watchdog: ReturnType<typeof setInterval> | null = null;

    const hide = () => {
      if (shown) {
        shown = false;
        setActive(false);
      }
      if (watchdog !== null) {
        clearInterval(watchdog);
        watchdog = null;
      }
    };
    const show = () => {
      if (!shown) {
        shown = true;
        setActive(true);
      }
      // 拖到一半，浏览器没把 dragleave 发过来（元素被换掉了）也不能让提示一直盖着
      watchdog ??= setInterval(() => {
        if (Date.now() - lastSeen < IDLE_MS) return;
        depth = 0;
        hide();
      }, WATCH_MS);
    };

    /** 拦下这个文件拖动的 dragenter、dragover，告诉浏览器能不能放。 */
    const accept = (event: DragEvent) => {
      const modal = modalOpen();
      if (modal && event.defaultPrevented) {
        hide();
        return;
      }
      event.preventDefault();
      const transfer = event.dataTransfer;
      const openable =
        !modal &&
        hostRef.current?.openDroppedFiles !== undefined &&
        transfer !== null &&
        mightBePdf(transfer);
      if (transfer) transfer.dropEffect = openable ? 'copy' : 'none';
      lastSeen = Date.now();
      if (openable) show();
      else hide();
    };

    const onDragEnter = (event: DragEvent) => {
      if (!carriesFiles(event)) {
        if (strayLink(event)) refuse(event);
        return;
      }
      depth += 1;
      accept(event);
    };
    const onDragOver = (event: DragEvent) => {
      if (!carriesFiles(event)) {
        if (strayLink(event)) refuse(event);
        return;
      }
      // 漏了 dragenter（拖到一半才开始听）：已经在窗口里了，后面的 dragleave 才对得上
      if (depth === 0) depth = 1;
      accept(event);
    };
    const onDragLeave = (event: DragEvent) => {
      // 离开的事件不一定还带着文件的类型；之前进来过就算
      if (depth === 0 && !carriesFiles(event)) return;
      depth = Math.max(0, depth - 1);
      if (depth === 0) hide();
    };
    const onDrop = (event: DragEvent) => {
      if (!carriesFiles(event)) {
        if (strayLink(event)) refuse(event);
        return;
      }
      depth = 0;
      hide();
      const modal = modalOpen();
      if (modal && event.defaultPrevented) return;
      event.preventDefault();
      const current = hostRef.current;
      const transfer = event.dataTransfer;
      // 光标说了“不能放”的，就算事件还是来了（真实的拖放不会，测试里的合成拖放会）也不打开
      if (modal || !current?.openDroppedFiles || !transfer || !mightBePdf(transfer)) return;
      // 文件要在这里就取出来：事件处理完，浏览器就把拖进来的文件收回去了
      const files = Array.from(transfer.files);
      if (files.length === 0) return;
      void openDropped(current, files, (notice) => reportRef.current(notice));
    };

    window.addEventListener('dragenter', onDragEnter);
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('dragleave', onDragLeave);
    window.addEventListener('drop', onDrop);
    return () => {
      window.removeEventListener('dragenter', onDragEnter);
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('dragleave', onDragLeave);
      window.removeEventListener('drop', onDrop);
      hide();
    };
  }, []);

  return active;
}
