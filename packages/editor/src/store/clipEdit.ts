/**
 * “用最上面的形状剪切”“去掉剪切”（《交互设计》6.15）的判断和做法：菜单栏“对象”、快捷键、画布和图层面板的右键菜单、
 * 属性面板都走这里，能不能做、不能做的原因、进行中和结果的提示只写这一份。
 *
 * 只看界面上知道的；引擎还会拒绝的（形状围不出面、有对象剪完一点都露不出来、剪切里有当剪切用的文字）要按页面
 * 内容算才知道，由它说原因。
 */
import type { DocumentEditor } from '../document/documentEditor';
import type { PageObject } from '../document/types';
import { format, t } from '../i18n';
import { keyHint } from '../tools/userShortcuts';
import type { DocumentState, EditorStore } from './editorStore';
import { isFrozenObject, unmodifiableReason } from './pageAccess';

/** 能不能用形状剪切：能时是拿哪个对象当形状、剪哪几个，不能时是给用户看的原因。 */
export type ClipPlan =
  | { readonly ok: true; readonly shape: string; readonly ids: readonly string[] }
  | { readonly ok: false; readonly reason: string };

/** 能不能去掉剪切：能时是要去掉的那几个（只含有剪切的），不能时是原因。 */
export type ReleasePlan =
  | { readonly ok: true; readonly ids: readonly string[] }
  | { readonly ok: false; readonly reason: string };

interface Found {
  readonly object: PageObject;
  readonly page: number;
}

/**
 * 找齐这些对象，按页、按层级从下到上排。按页扫一遍、找齐了就停：整页全选时有几千个对象，一个一个地找太慢；菜单
 * 能不能按在每次状态变化时都要算，页数多时不能总扫到底。
 */
function findAll(doc: DocumentState, ids: readonly string[]): Found[] {
  const wanted = new Set(ids);
  const found: Found[] = [];
  for (const [index, page] of doc.snapshot.pages.entries()) {
    if (found.length === wanted.size) break;
    for (const object of page.objects) {
      if (wanted.has(object.id)) found.push({ object, page: index });
    }
  }
  return found;
}

/**
 * 这几个对象能不能改，和别的修改命令一样：锁定、隐藏、套打底图、只能添加内容的页上原有的对象都不行（本次新加的
 * 可以），整份文档不许修改也不行。能改时是 null。
 */
function editBlocked(doc: DocumentState, found: readonly Found[]): string | null {
  const locked = new Set([...(doc.locked ?? []), ...(doc.hidden ?? [])]);
  if (found.some(({ object }) => object.locked || object.backdrop || locked.has(object.id))) {
    return t.clip.locked;
  }
  const frozen = found.find(({ object, page }) =>
    isFrozenObject(doc, doc.snapshot.pages[page], object),
  );
  return frozen
    ? (unmodifiableReason(doc, doc.snapshot.pages[frozen.page]) ?? t.clip.overlayOnly)
    : null;
}

/**
 * 用 `ids` 里最上面的那个形状剪切其余的：至少两个、在同一页上、最上面的是形状（路径，不是组件）而且自己没有被
 * 剪切着、其余没有条码和文本这类按参数生成的组件（重新生成时剪切会丢；图片、印章、签名可以）。
 */
export function planClip(
  doc: DocumentState | undefined,
  ids: readonly string[],
  editor: DocumentEditor | null | undefined,
): ClipPlan {
  const no = (reason: string): ClipPlan => ({ ok: false, reason });
  if (!doc || !editor?.setClip) return no(t.clip.unsupported);
  if (ids.length < 2) return no(t.clip.selectTwo);
  const found = findAll(doc, ids);
  if (found.length !== ids.length) return no(t.host.cannotEdit);
  if (found.some((each) => each.page !== found[0]!.page)) return no(t.clip.samePage);
  const blocked = editBlocked(doc, found);
  if (blocked !== null) return no(blocked);
  const shape = found[found.length - 1]!.object;
  const targets = found.slice(0, -1).map((each) => each.object);
  if (shape.type !== 'path') return no(t.clip.topNotShape);
  if (shape.clipped) return no(t.clip.shapeClipped);
  if (targets.some((object) => object.type === 'component')) return no(t.clip.hasComponent);
  return { ok: true, shape: shape.id, ids: targets.map((object) => object.id) };
}

/** 去掉 `ids` 里有剪切的对象的剪切（裁剪过的图也算，去掉就是恢复整张图）；没有剪切的跳过。 */
export function planRelease(
  doc: DocumentState | undefined,
  ids: readonly string[],
  editor: DocumentEditor | null | undefined,
): ReleasePlan {
  const no = (reason: string): ReleasePlan => ({ ok: false, reason });
  if (!doc || !editor?.setClip) return no(t.clip.unsupported);
  if (ids.length === 0) return no(t.unavailable.selectFirst);
  const clipped = findAll(doc, ids).filter(({ object }) => object.clipped);
  if (clipped.length === 0) return no(t.clip.notClipped);
  if (clipped.some((each) => each.page !== clipped[0]!.page)) return no(t.clip.samePage);
  const blocked = editBlocked(doc, clipped);
  if (blocked !== null) return no(blocked);
  return { ok: true, ids: clipped.map((each) => each.object.id) };
}

/**
 * 正在做的几个对象，按修改入口分开记（一份文档一个入口）：引擎要核对一两秒，这期间同一件事不重复发（连按两下
 * Ctrl+7）。记在 store 外面：这是一次调用的进行状态，不是文档的内容。
 */
const running = new WeakMap<DocumentEditor, Set<string>>();

/** 发一条 `edit.setClip`：状态栏先说正在做，引擎回话之后说做了几个，或者引擎说的拒绝原因（警告色）。 */
function send(
  store: EditorStore,
  editor: DocumentEditor,
  ids: readonly string[],
  shape: string | null,
): void {
  if (!editor.setClip) return;
  store.getState().setStatusMessage(shape === null ? t.clip.releasing : t.clip.clipping);
  const sent = running.get(editor) ?? new Set<string>();
  running.set(editor, sent);
  const key = `${shape ?? ''}:${ids.join(' ')}`;
  if (sent.has(key)) return;
  sent.add(key);
  editor.setClip(ids, shape, {
    done: ({ count }) => {
      sent.delete(key);
      const said = shape === null ? t.clip.released : t.clip.clipped;
      const undo = keyHint(store.getState().shortcutMap, 'edit.undo', t.shortcuts.undoAfterComma);
      store.getState().setStatusMessage(format(said, { n: count, undo }));
    },
    failed: (message) => {
      sent.delete(key);
      store.getState().setStatusMessage(message, 'warning');
    },
  });
}

/** 用最上面的形状剪切 `ids`。做不了时状态栏说原因（快捷键按下去总要有个回话）。 */
export function clipWithShape(
  store: EditorStore,
  documentId: string,
  ids: readonly string[],
  editor: DocumentEditor | null | undefined,
): void {
  const plan = planClip(store.getState().documents[documentId], ids, editor);
  if (!plan.ok) store.getState().setStatusMessage(plan.reason, 'warning');
  else if (editor) send(store, editor, plan.ids, plan.shape);
}

/** 去掉 `ids` 的剪切。做不了时状态栏说原因。 */
export function releaseClip(
  store: EditorStore,
  documentId: string,
  ids: readonly string[],
  editor: DocumentEditor | null | undefined,
): void {
  const plan = planRelease(store.getState().documents[documentId], ids, editor);
  if (!plan.ok) store.getState().setStatusMessage(plan.reason, 'warning');
  else if (editor) send(store, editor, plan.ids, null);
}
