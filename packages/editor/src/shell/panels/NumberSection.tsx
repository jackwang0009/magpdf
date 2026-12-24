import { canvasRegistry } from '../../canvas/canvasController';
import type { DocumentEditor } from '../../document/documentEditor';
import { expandToUnits } from '../../document/groups';
import { quadBounds } from '../../document/ocr';
import type { PageObject } from '../../document/types';
import type { Point, Rect } from '../../geometry';
import { format, t } from '../../i18n';
import { editorStore, useEditorStore } from '../../store/editorStore';
import type { DocumentState } from '../../store/editorStore';
import { foundNumbers, numberItem, numberProgress } from '../../store/numberCheck';
import type { FoundNumber } from '../../store/numberCheck';

/** 跳过去以后那一页的对象列表最多等这么久 */
const OBJECTS_WAIT_MS = 5000;

/**
 * 信息面板里的“编号检查”（《交互设计》5）：查到哪了、校验位不对的箱号和空运单号，点一条跳过去选中那一行字。
 * “在页面上标出”开着时页面上画虚线框。引擎没有这个功能、模拟文档时没有这一节。
 */
export function NumberSection({
  doc,
  editor,
}: {
  readonly doc: DocumentState;
  readonly editor: DocumentEditor | null | undefined;
}) {
  const markNumbers = useEditorStore((s) => s.viewAids.markNumbers);
  const setViewAids = useEditorStore((s) => s.setViewAids);
  if (!editor?.checkNumbers || doc.numberCheckOff) return null;
  const { done, total, failed } = numberProgress(doc);
  const found = foundNumbers(doc);
  return (
    <section className="mg-info-section mg-number-check" aria-label={t.numberCheck.section}>
      <div className="mg-number-head">
        <h3 className="mg-panel-caption">{t.numberCheck.section}</h3>
        <label>
          <input
            type="checkbox"
            role="switch"
            checked={markNumbers}
            onChange={(event) => setViewAids({ markNumbers: event.target.checked })}
          />
          {t.numberCheck.show}
        </label>
      </div>
      {done < total ? (
        <p className="mg-info-note">{format(t.numberCheck.scanning, { done, total })}</p>
      ) : null}
      <div role="status">
        {found.length > 0 ? (
          <ul className="mg-number-list">
            {found.map((entry, index) => (
              <li key={index}>
                <button
                  type="button"
                  onClick={() => void jumpToNumber(doc.snapshot.id, entry, editor)}
                >
                  {numberItem(entry)}
                </button>
              </li>
            ))}
          </ul>
        ) : done === total ? (
          <p className="mg-info-note">{t.numberCheck.none}</p>
        ) : null}
      </div>
      {failed > 0 ? (
        <p className="mg-info-note">{format(t.numberCheck.failedPages, { n: failed })}</p>
      ) : null}
    </section>
  );
}

/** 点得快时只认最后点的那一条 */
let jumps = 0;

/** 跳到这个编号所在的地方，选中那一行字。那一页的对象还没列出来时等一下。 */
async function jumpToNumber(
  documentId: string,
  { page, number }: FoundNumber,
  editor: DocumentEditor,
): Promise<void> {
  const jump = ++jumps;
  const canvas = canvasRegistry.get(documentId);
  canvas?.commitTextEdit();
  const bounds = quadBounds(number.quad.map(([x, y]) => ({ x, y })));
  canvas?.revealPageRect(page, bounds);
  const hit = await objectAt(documentId, page, bounds);
  if (jump !== jumps || !hit) return;
  // 一行字常常是几个文字对象：问引擎整行是哪几个，问不到就只选点到的这一个
  const line = await editor.readTextLine?.(hit.id).catch(() => null);
  if (jump !== jumps) return;
  const state = editorStore.getState();
  const doc = state.documents[documentId];
  if (!doc) return;
  const ids = line?.ids ?? [hit.id];
  state.setSelection(documentId, expandToUnits(doc.snapshot.pages, ids, doc.groupScope));
}

/** 框里的那个对象：优先文字对象，再是盖住框中心的别的对象（内容组里的字）。藏起来的不算。 */
function findAt(doc: DocumentState, page: number, bounds: Rect): PageObject | undefined {
  const center = { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
  const objects = (doc.snapshot.pages[page]?.objects ?? []).filter(
    (object) => !doc.hidden?.includes(object.id) && object.pickable !== false,
  );
  const covers = (object: PageObject) => inside(object.bbox, center);
  const text = objects.find(
    (object) =>
      object.type === 'text' &&
      !object.component &&
      !object.ocrText &&
      (covers(object) || inside(bounds, centerOf(object.bbox))),
  );
  return text ?? [...objects].reverse().find(covers);
}

/** 等那一页的对象列出来（引擎按需取）。文档关了、等太久是 undefined。 */
function objectAt(documentId: string, page: number, bounds: Rect): Promise<PageObject | undefined> {
  return new Promise((resolve) => {
    let unsubscribe: (() => void) | null = null;
    const finish = (object: PageObject | undefined) => {
      clearTimeout(timer);
      unsubscribe?.();
      resolve(object);
    };
    const look = () => {
      const doc = editorStore.getState().documents[documentId];
      const found = doc ? findAt(doc, page, bounds) : undefined;
      // 文档关了也不再等
      if (found || !doc) finish(found);
    };
    const timer = setTimeout(() => finish(undefined), OBJECTS_WAIT_MS);
    unsubscribe = editorStore.subscribe(look);
    look();
  });
}

function centerOf(rect: Rect): Point {
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
}

function inside(rect: Rect, point: Point): boolean {
  return (
    point.x >= rect.x &&
    point.x <= rect.x + rect.width &&
    point.y >= rect.y &&
    point.y <= rect.y + rect.height
  );
}
