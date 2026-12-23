/**
 * “导出原图…”（《交互设计》6.16）的判断和做法：菜单栏“对象”、画布和图层面板的右键菜单、属性面板都走这里，能不能做、
 * 灰着的原因、状态栏上的话只写这一份。
 *
 * 取的是文件里那张图本身（像素、压缩不变，朝向是文件里存的，裁掉的部分也在里面）。只读，不改文档，所以和裁剪、
 * 替换（`imageEdit`）不一样：锁定的、藏起来的、只能添加内容的页上的图照样能导出。
 */
import type { DocumentEditor } from '../document/documentEditor';
import { isSeamPart } from '../document/objectLabel';
import type { PageObject } from '../document/types';
import { describeError } from '../engine/transport';
import { format, t } from '../i18n';
import type { EditorHost } from '../shell/editorHost';
import { findObject } from './editorStore';
import type { DocumentState, EditorStore, StatusAction } from './editorStore';
import { isImageObject } from './imageEdit';
import { permitted } from './pageAccess';

/** 这份文档有没有导出原图这条路：主进程能弹对话框、写文件，文档是引擎打开的（模拟文档、浏览器里看界面时没有）。 */
export function originalsAvailable(
  host: Pick<EditorHost, 'exportOriginal'> | null | undefined,
  editor: DocumentEditor | null | undefined,
): boolean {
  return Boolean(host?.exportOriginal) && Boolean(editor);
}

/**
 * 对着这几个对象（选区、右键点的那一个）现在能不能导出原图：能时是 null，不能时是给用户看的原因，写在灰着的菜单项、
 * 按钮上。`available` 见 {@link originalsAvailable}。图片印章、签名也是图；套打底图当别的对象看。
 */
export function exportOriginalBlocked(
  doc: DocumentState | undefined,
  ids: readonly string[],
  available: boolean,
): string | null {
  if (!doc || !available) return t.exportOriginal.unavailable;
  const [only] = ids;
  if (only === undefined) return t.exportOriginal.nothingSelected;
  if (ids.length > 1) return t.exportOriginal.several;
  const object = findObject(doc, only)?.object;
  if (!object) return t.exportOriginal.notImage;
  if (object.type === 'form' && !object.ocrText && !object.backdrop) {
    return t.exportOriginal.insideForm;
  }
  if (!isImageObject(object)) return t.exportOriginal.notImage;
  return isSeamPart(object) ? t.exportOriginal.seamPart : null;
}

/** 裁过、剪切过的图导出的是整张：能导出时菜单项、按钮上提示一句（裁掉的部分可能是不想给人看的）。 */
export function exportOriginalNote(
  object: Pick<PageObject, 'cropped' | 'clipped'> | null | undefined,
): string | undefined {
  return object?.cropped || object?.clipped ? t.exportOriginal.wholeImage : undefined;
}

/**
 * 正在导出的，按宿主记：一次只导一张，上一次没有结果之前再点不重复发（引擎重新编码一张大图要几秒，这时界面还点得
 * 动）。记在 store 外面：这是一次调用的进行状态，不是文档的内容。
 */
const running = new WeakSet<EditorHost>();

/**
 * 导出 `objectId` 这张图的原图。状态栏先说“正在导出原图…”；主进程弹“另存为”、写好之后说写成了哪个文件、多少像素，
 * 旁边带“打开文件夹”（裁过、剪切过的接一句“裁掉的部分也在里面”，用“要注意”的色调）。用户取消了什么也不说；做不成、
 * 打不开文件夹交给 `fail` 弹提示。能不能做由调用的人先看过（{@link exportOriginalBlocked}）。
 */
export async function exportOriginalImage(
  store: EditorStore,
  host: EditorHost,
  documentId: string,
  objectId: string,
  fail: (message: string) => void,
): Promise<void> {
  if (!host.exportOriginal) return;
  // 导出要复制的权限（方案 9.4）：不许复制的弹权限密码框，输对了接着导这一张
  const again = () => void exportOriginalImage(store, host, documentId, objectId, fail);
  if (!permitted(store, documentId, 'copy', again, { objects: [objectId] })) return;
  // 上一次还没完时再点一次：只把这句重新说一遍
  store.getState().setStatusMessage(t.exportOriginal.running);
  if (running.has(host)) return;
  running.add(host);
  /** 把“正在导出”收掉；这中间别的事已经换了一句的话留着 */
  const clear = () => {
    if (store.getState().statusMessage?.text === t.exportOriginal.running) {
      store.getState().setStatusMessage(null);
    }
  };
  try {
    const result = await host.exportOriginal(documentId, objectId);
    // 用户在“另存为”里取消了
    if (!result) {
      clear();
      return;
    }
    const text = format(result.cropped ? t.exportOriginal.doneWhole : t.exportOriginal.done, {
      name: result.name,
      w: result.width,
      h: result.height,
    });
    const tone = result.cropped ? 'warning' : undefined;
    store.getState().setStatusMessage(text, tone, revealAction(host, result.exportId, fail));
  } catch (error) {
    clear();
    fail(format(t.exportOriginal.failed, { reason: describeError(error) }));
  } finally {
    running.delete(host);
  }
}

/** 做完的提示旁边的“打开文件夹”；主进程没有这条路时没有。 */
function revealAction(
  host: EditorHost,
  exportId: number,
  fail: (message: string) => void,
): StatusAction | undefined {
  if (!host.revealOriginal) return undefined;
  return {
    label: t.exportOriginal.reveal,
    run: () => {
      host.revealOriginal?.(exportId).catch((error: unknown) => {
        fail(format(t.exportOriginal.revealFailed, { reason: describeError(error) }));
      });
    },
  };
}
