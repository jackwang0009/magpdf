/**
 * 条码回读、编号检查、解散组件的测试共用：接进假引擎里一份三页的文档。不在包的出口里，只给测试用。
 *
 * 第 1 页（pageId 20）从下到上：1 Code 128 组件、2 日期组件、3 图片（里面有一个二维码）、4 带错箱号的一行字、
 * 5 带错空运单号的一行字。第 2 页（21）：6 Code 128 组件、7 一行对的箱号。第 3 页（22）是空的。页面都是
 * 300×440 pt。
 */
import { ERROR_CODE, EVENT } from '@magpdf/protocol';
import type { RpcError } from '@magpdf/protocol';
import { componentDefaults } from '../document/components';
import type { PlaceableComponent } from '../document/components';
import type { EditorHost, HostNotice } from '../shell/editorHost';
import { createEditorStore } from '../store/editorStore';
import type { EditorStore } from '../store/editorStore';
import { EngineSession } from './engineSession';
import { FakeEngine } from './fakeEngine';
import type { FakeObject, FakePage, FakeProtection, UserBox } from './fakeEngine';

export const FOUND_QR = 'https://example.com/a';

function component(
  id: number,
  type: PlaceableComponent,
  content: string,
  bbox: UserBox,
): FakeObject {
  const params = { ...componentDefaults(type), content };
  return { id, kind: type === 'date' ? 'text' : 'path', bbox, comp: { type, params } };
}

function text(id: number, content: string, bbox: UserBox): FakeObject {
  return { id, kind: 'text', bbox, text: { content, font: 'Helvetica', size: 10 } };
}

export function checkPages(): FakePage[] {
  const page = (pageId: number, objects: FakeObject[]): FakePage => ({
    pageId,
    width: 300,
    height: 440,
    rotate: 0,
    cropBox: [0, 0, 300, 440],
    objects,
  });
  const image: FakeObject = {
    id: 3,
    kind: 'image',
    bbox: [20, 100, 120, 200],
    barcode: { found: [{ symbology: 'qrCode', text: FOUND_QR, problems: [] }] },
  };
  return [
    page(20, [
      component(1, 'code128', 'ABC123', [20, 300, 220, 360]),
      component(2, 'date', '', [20, 250, 120, 270]),
      image,
      text(4, 'Container No. CSQU3054380', [20, 60, 200, 72]),
      text(5, 'AWB 160-12345670', [20, 40, 200, 52]),
    ]),
    page(21, [
      component(6, 'code128', 'XYZ', [20, 300, 220, 360]),
      text(7, 'CSQU3054383', [20, 60, 200, 72]),
    ]),
    page(22, []),
  ];
}

/** 等在途的请求、应答和事件都走完（真的定时器）。 */
export async function flush(): Promise<void> {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

export async function attachChecks(
  options: {
    readonly store?: EditorStore;
    readonly pages?: FakePage[];
    readonly protection?: FakeProtection;
  } = {},
) {
  const engine = new FakeEngine();
  engine.eventFirst = true;
  const store = options.store ?? createEditorStore();
  const info = engine.open('订舱单.pdf', options.pages ?? checkPages(), false, options.protection);
  const session = new EngineSession({
    transport: engine.transport,
    store,
    pickDocument: () => Promise.resolve(null),
    listDocuments: () => Promise.resolve([info]),
  });
  const notices: HostNotice[] = [];
  session.onNotice((notice) => notices.push(notice));
  await session.attach();
  await flush();
  const documentId = store.getState().activeDocumentId!;
  const editor = session.documentEditor(documentId)!;
  const document = () => store.getState().documents[documentId]!;
  const objects = (index: number) => document().snapshot.pages[index]!.objects;
  const ids = (index: number) => objects(index).map((o) => o.id);
  /** 面板、菜单只用到修改入口 */
  const host = { documentEditor: (id: string) => session.documentEditor(id) } as EditorHost;
  /** 引擎换了一个：同一份文件按原样重新打开 */
  const restartEngine = (pages: FakePage[] = checkPages()) => {
    engine.transport.emit(EVENT.ENGINE_RESTARTING, {});
    const restored = engine.restart([{ name: '订舱单.pdf', pages }]);
    engine.transport.emit(EVENT.ENGINE_RESTORED, {
      docIds: restored.map((d) => d.docId),
      docs: restored,
    });
  };
  /** 引擎回“未知方法”（真引擎还没实现时） */
  const forget = (...methods: string[]) => {
    const handle = engine.transport.handle;
    engine.transport.handle = (method, params) => {
      if (methods.includes(method)) {
        const unknown: RpcError = {
          code: ERROR_CODE.E_PROTOCOL,
          message: '协议版本不符或消息格式错误',
          data: { detail: `未知方法 ${method}` },
        };
        throw unknown;
      }
      return handle(method, params);
    };
  };
  return {
    engine,
    info,
    store,
    session,
    host,
    editor,
    documentId,
    notices,
    document,
    objects,
    ids,
    restartEngine,
    forget,
  };
}
