import type { DocInfo } from '@magpdf/protocol';
import { t } from '@magpdf/editor';
import { describe, expect, it } from 'vitest';
import {
  createDroppedFilesOpener,
  createDroppedTemplatesImporter,
  pageWebview,
} from './droppedFiles';
import type { FilesDropped, TemplatesDropped, WebView2Messaging } from './droppedFiles';

function info(docId: number, title: string): DocInfo {
  return {
    docId,
    path: `C:\\docs\\${title}`,
    title,
    version: 0,
    pageCount: 1,
    pageWidth: 595,
    pageHeight: 842,
    unsaved: false,
  };
}

function pdf(name: string): File {
  return new File(['%PDF-1.7'], name, { type: 'application/pdf' });
}

/** 等已经排上的异步的事都做完。 */
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** 假的页面和主进程：记下发生的事，要回话时由测试自己发事件。 */
function setup(options: { webview?: boolean; listenFails?: number } = {}) {
  const log: string[] = [];
  const posted: { message: string; files: ArrayLike<File> }[] = [];
  let handler: ((dropped: FilesDropped) => void) | null = null;
  let listenFailures = options.listenFails ?? 0;
  const webview: WebView2Messaging = {
    postMessageWithAdditionalObjects(message, files) {
      log.push('post');
      posted.push({ message, files });
    },
  };
  const open = createDroppedFilesOpener({
    listen: (next) => {
      log.push('listen');
      if (listenFailures > 0) {
        listenFailures -= 1;
        return Promise.reject(new Error('订阅失败'));
      }
      handler = next;
      return Promise.resolve(() => undefined);
    },
    webview: () => (options.webview === false ? undefined : webview),
  });
  /** 主进程回话 */
  const reply = (dropped: FilesDropped) => {
    if (!handler) throw new Error('还没订阅');
    handler(dropped);
  };
  /** 第 `index` 条消息里的编号（消息是字符串，内容是 `{"magpdfDroppedFiles":编号}`） */
  const tokenOf = (index: number) =>
    (JSON.parse(posted[index]?.message ?? 'null') as { magpdfDroppedFiles: number })
      .magpdfDroppedFiles;
  return { open, log, posted, reply, tokenOf, webview };
}

describe('把拖进窗口的文件交给主进程', () => {
  it('先订阅事件再发消息；消息是字符串，内容是带编号的对象，文件原样附在后面', async () => {
    const { open, log, posted, reply, tokenOf } = setup();
    const files = [pdf('a.pdf'), pdf('b.pdf')];
    const opening = open(files);
    await settle();
    expect(log).toEqual(['listen', 'post']);
    expect(posted).toHaveLength(1);
    // 必须是字符串：直接发对象的话，主进程里 wry 先挂的处理器会拒绝它，后面的处理器就收不到
    expect(typeof posted[0]!.message).toBe('string');
    expect(posted[0]!.message).toBe('{"magpdfDroppedFiles":1}');
    expect(tokenOf(0)).toBe(1);
    expect(posted[0]!.files).toBe(files);
    const documents = [info(1, 'a.pdf'), info(2, 'b.pdf')];
    reply({ token: 1, documents, failures: [{ name: 'c.png', message: '不是 PDF 文件' }] });
    expect(await opening).toEqual({
      documents,
      failures: [{ name: 'c.png', message: '不是 PDF 文件' }],
    });
  });

  it('订阅只做一次；每次拖放的编号都比上一次大', async () => {
    const { open, log, posted, reply, tokenOf } = setup();
    const first = open([pdf('a.pdf')]);
    await settle();
    reply({ token: tokenOf(0), documents: [], failures: [] });
    await first;
    const second = open([pdf('b.pdf')]);
    await settle();
    reply({ token: tokenOf(1), documents: [], failures: [] });
    await second;
    expect(log).toEqual(['listen', 'post', 'post']);
    expect(posted.map((_, index) => tokenOf(index))).toEqual([1, 2]);
  });

  it('同时拖了几批：按编号对号入座，后发的先回来也不串', async () => {
    const { open, reply, posted, tokenOf } = setup();
    const first = open([pdf('first.pdf')]);
    const second = open([pdf('second.pdf')]);
    const third = open([pdf('third.pdf')]);
    await settle();
    expect(posted).toHaveLength(3);
    const tokens = posted.map((_, index) => tokenOf(index));
    expect(new Set(tokens).size).toBe(3);
    const answer = (token: number, title: string) =>
      reply({ token, documents: [info(token, title)], failures: [] });
    answer(tokens[2]!, 'third.pdf');
    answer(tokens[0]!, 'first.pdf');
    answer(tokens[1]!, 'second.pdf');
    expect((await first).documents[0]!.title).toBe('first.pdf');
    expect((await second).documents[0]!.title).toBe('second.pdf');
    expect((await third).documents[0]!.title).toBe('third.pdf');
  });

  it('不认识的编号、已经回过话的编号：不理', async () => {
    const { open, reply, tokenOf } = setup();
    const opening = open([pdf('a.pdf')]);
    await settle();
    reply({ token: 999, documents: [info(9, 'x.pdf')], failures: [] });
    reply({ token: 0, documents: [info(9, 'x.pdf')], failures: [] });
    let settled = false;
    void opening.then(() => (settled = true));
    await settle();
    expect(settled).toBe(false);
    reply({ token: tokenOf(0), documents: [info(1, 'a.pdf')], failures: [] });
    expect((await opening).documents).toEqual([info(1, 'a.pdf')]);
    // 同一个编号再回一次：已经没人等了，什么也不会发生
    reply({ token: tokenOf(0), documents: [info(2, 'b.pdf')], failures: [] });
  });

  it('这台电脑上的 WebView2 太旧（页面里没有发文件的办法）：拒绝，也不去订阅、不发消息', async () => {
    for (const webview of [false, true]) {
      const { open, log, webview: host } = setup({ webview });
      if (webview) delete host.postMessageWithAdditionalObjects;
      await expect(open([pdf('a.pdf')])).rejects.toThrow(t.fileDrop.webviewTooOld);
      expect(log).toEqual([]);
    }
    expect(t.fileDrop.webviewTooOld).toBe(
      '这台电脑上的 WebView2 太旧，不能拖进来打开，请用「文件 > 打开」',
    );
  });

  it('发消息出错（WebView2 不发不在磁盘上的文件）：拒绝并说明白，这一次的编号作废；下一次拖放照常', async () => {
    const { open, reply, webview, tokenOf, posted } = setup();
    const original = webview.postMessageWithAdditionalObjects!.bind(webview);
    const refusal = new TypeError(
      'Failed to post a message: additional File object is not a file on the disk.',
    );
    let failNext = true;
    webview.postMessageWithAdditionalObjects = (message, files) => {
      if (failNext) {
        failNext = false;
        throw refusal;
      }
      original(message, files);
    };
    const failed = await open([pdf('a.pdf')]).catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(Error);
    expect((failed as Error).message).toBe(t.fileDrop.notOnDisk);
    expect((failed as Error).cause).toBe(refusal);
    expect(posted).toHaveLength(0);
    const again = open([pdf('b.pdf')]);
    await settle();
    expect(posted).toHaveLength(1);
    reply({ token: tokenOf(0), documents: [info(1, 'b.pdf')], failures: [] });
    expect((await again).documents).toHaveLength(1);
  });

  it('订阅事件没成功：拒绝，没发消息；下一次拖放重新订阅', async () => {
    const { open, log, posted, reply, tokenOf } = setup({ listenFails: 1 });
    await expect(open([pdf('a.pdf')])).rejects.toThrow('订阅失败');
    expect(log).toEqual(['listen']);
    expect(posted).toHaveLength(0);
    const again = open([pdf('b.pdf')]);
    await settle();
    expect(log).toEqual(['listen', 'listen', 'post']);
    reply({ token: tokenOf(0), documents: [], failures: [] });
    expect(await again).toEqual({ documents: [], failures: [] });
  });

  it('一个文件也没有：不用打扰主进程', async () => {
    const { open, log } = setup();
    expect(await open([])).toEqual({ documents: [], failures: [] });
    expect(log).toEqual([]);
  });

  it('页面里取 chrome.webview：没有就是 undefined', () => {
    expect(pageWebview()).toBeUndefined();
    const host: WebView2Messaging = { postMessageWithAdditionalObjects: () => undefined };
    (window as unknown as { chrome?: unknown }).chrome = { webview: host };
    try {
      expect(pageWebview()).toBe(host);
    } finally {
      delete (window as unknown as { chrome?: unknown }).chrome;
    }
  });
});

describe('拖到模板对话框上导入', () => {
  it('消息的字段是 magpdfDroppedTemplates，结果按编号从 templates-dropped 回来', async () => {
    const posted: string[] = [];
    let handler: ((dropped: TemplatesDropped) => void) | null = null;
    const importer = createDroppedTemplatesImporter({
      listen: (next) => {
        handler = next;
        return Promise.resolve();
      },
      webview: () => ({ postMessageWithAdditionalObjects: (message) => posted.push(message) }),
    });
    const importing = importer([pdf('a.pdf')]);
    await settle();
    expect(posted).toEqual(['{"magpdfDroppedTemplates":1}']);
    const result = { imported: [], failures: [{ name: 'a.pdf', message: '有打开密码' }] };
    handler!({ token: 1, ...result });
    expect(await importing).toEqual(result);
    expect(await importer([])).toEqual({ imported: [], failures: [] });
  });

  it('WebView2 太旧、文件不在磁盘上时，说法是导入的', async () => {
    const old = createDroppedTemplatesImporter({
      listen: () => Promise.resolve(),
      webview: () => undefined,
    });
    await expect(old([pdf('a.pdf')])).rejects.toThrow(t.templates.webviewTooOld);
    const refused = createDroppedTemplatesImporter({
      listen: () => Promise.resolve(),
      webview: () => ({
        postMessageWithAdditionalObjects: () => {
          throw new TypeError('not on disk');
        },
      }),
    });
    await expect(refused([pdf('a.pdf')])).rejects.toThrow(t.templates.notOnDisk);
  });
});
