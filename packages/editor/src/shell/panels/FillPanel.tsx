/**
 * “填写”页（套打，方案 10.6、《交互设计》6.7）：按填写顺序列出整份文档的字段，一项一个序号、名称和输入框。
 * 只改各个组件的主参数（内容；勾选框是状态），别的参数到属性面板改。
 *
 * 框里改了还没交的字记在面板里（按文档、引擎对象编号），离开输入框、单行按 Enter、多行按 Ctrl+Enter 时值变了才发
 * 一条 `comp.update`；引擎的结果回来、撤销、重做时，没在改的框跟着文档变。光标在哪一项，画布上那个字段就描蓝框
 * （`DocumentState.fillFocus`）。在画布上点字段、从套打模板新建、在画布上按 Tab 时，经 `fillRequest` 把光标放进来。
 */
import { Icon } from '@magpdf/ui';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { FocusEvent, KeyboardEvent } from 'react';
import { canvasRegistry } from '../../canvas/canvasController';
import { checkComponent, componentAdvice } from '../../document/components';
import { hasBackdrop } from '../../document/fieldOrder';
import {
  fillFields,
  mainParam,
  mainPatch,
  mainValue,
  withMainValue,
} from '../../document/fillFields';
import type { FillField } from '../../document/fillFields';
import { boxSettings, overflowText } from '../../document/textBox';
import { engineIds } from '../../engine/objectIds';
import { format, t } from '../../i18n';
import { activeDocument, editorStore, useEditorStore } from '../../store/editorStore';
import {
  guardNativeCopy,
  isFrozenObject,
  tooNewReason,
  unmodifiableReason,
} from '../../store/pageAccess';
import { isTypingKey } from '../../tools/userShortcuts';
import { overlayOnlyDetail } from '../DocumentBanner';
import { useEditorHost } from '../editorHost';
import { useShellCommands } from '../shellContext';
import { PanelFrame } from './PanelFrame';
import { ParamControl, ParamPresets } from './ParamControl';
import type { ControlAttributes } from './ParamControl';
import { usePanelVisible } from './usePanelVisible';
import type { PanelVisibility } from './usePanelVisible';

/** 过了这么久还没能把光标放进去（ms），就算了，免得很久以后突然抢光标。 */
const REQUEST_TTL_MS = 5000;
/** 放不进去时（对话框还没关、面板刚显示、对象还没读到）隔这么久再试一次（ms）。 */
const FOCUS_RETRY_MS = 50;

/** 一个改过、还没和文档对上的框。没改过的框没有记录，直接显示文档里的值。 */
interface Edit {
  /** 框里现在的字 */
  readonly text: string;
  /** 开始改的时候文档里的值；文档被别处改了就换成新的 */
  readonly base: string;
  /** 已经交出去、还没从引擎回来的值 */
  readonly sent?: string;
  /** 交出去还没回音的命令数 */
  readonly pending: number;
  /** 检查不过、引擎拒绝的原因 */
  readonly problem?: string;
}

type Edits = Readonly<Record<string, Edit>>;

/** 改着的字按“文档、引擎里的对象编号”记：删页、挪页后界面上的对象 id 换了，编号不变。模拟文档没有编号，用 id。 */
function editKey(documentId: string, objectId: string): string {
  return `${documentId}:${engineIds([objectId])[0] ?? objectId}`;
}

/** 按改动记录的键找文档里现在的那个字段。 */
function locate(documentId: string, key: string) {
  for (const page of editorStore.getState().documents[documentId]?.snapshot.pages ?? []) {
    for (const object of page.objects) {
      if (object.component && editKey(documentId, object.id) === key) return { page, object };
    }
  }
  return null;
}

/**
 * 文档里的值变了（引擎的结果回来、撤销、重做、属性面板改了）时，一个改过的框怎么办。返回 null 是不用记了，
 * 框里跟着文档显示。
 */
function reconcile(edit: Edit, value: string, focused: boolean): Edit | null {
  const { sent, ...rest } = edit;
  if (sent !== undefined) {
    if (value === sent) return edit.text === sent ? null : { ...rest, base: value };
    if (value === edit.base) return edit; // 还没回来
    // 回来的是别的值：前一次交的结果，或者引擎改了写法
    if (edit.pending > 0) return { ...edit, base: value };
    return edit.text === sent ? null : { ...rest, base: value };
  }
  if (value === edit.base) return edit;
  // 别处改了文档：没在改的框跟着变，正在写的字不动
  if (!focused || edit.text === edit.base) return null;
  return { ...edit, base: value };
}

/** 多行文字框光标放到末尾，单行文字框全选（和浏览器按 Tab 进框一样）。 */
function focusStop(element: HTMLElement): void {
  element.focus();
  if (element instanceof HTMLTextAreaElement) {
    element.setSelectionRange(element.value.length, element.value.length);
  } else if (element instanceof HTMLInputElement && element.type === 'text') {
    element.select();
  }
}

export function FillPanel({ api }: { readonly api?: PanelVisibility }) {
  const visible = usePanelVisible(api);
  const doc = useEditorStore(activeDocument);
  const request = useEditorStore((s) => s.fillRequest);
  const documentId = doc?.snapshot.id ?? null;
  const pages = doc?.snapshot.pages;
  const overlay = useMemo(() => pages?.some(hasBackdrop) ?? false, [pages]);
  const fields = useMemo(() => (pages && overlay ? fillFields(pages) : []), [pages, overlay]);
  const host = useEditorHost();
  const commands = useShellCommands();
  const ids = useId();
  const [edits, setEdits] = useState<Edits>({});
  // 失焦、引擎回音这些事件里要看最新的记录，不能用渲染时的那一份
  const editsRef = useRef<Edits>(edits);
  const hostRef = useRef(host);
  hostRef.current = host;
  const list = useRef<HTMLDivElement>(null);
  const printButton = useRef<HTMLButtonElement>(null);
  /** 每份文档上次填的那一格（改动记录的键）：在画布上按 Tab 时回到这里 */
  const lastFocused = useRef(new Map<string, string>());
  /** 正在按“在画布上点的”请求放光标：画布不用滚 */
  const keepView = useRef(false);

  const setEdit = useCallback((key: string, next: Edit | null) => {
    if (!next && !(key in editsRef.current)) return;
    const copy: Record<string, Edit> = { ...editsRef.current };
    if (next) copy[key] = next;
    else delete copy[key];
    editsRef.current = copy;
    setEdits(copy);
  }, []);

  /** 引擎对一次修改有了回音。 */
  const settle = useCallback(
    (key: string, text: string, failure: string | null) => {
      const edit = editsRef.current[key];
      if (!edit) return;
      const pending = Math.max(0, edit.pending - 1);
      if (failure === null || edit.sent !== text) {
        setEdit(key, { ...edit, pending });
        return;
      }
      const { sent: _refused, ...rest } = edit;
      setEdit(key, { ...rest, pending, ...(edit.text === text ? { problem: failure } : {}) });
    },
    [setEdit],
  );

  /** 把一个框里改过的字交出去：值变了才发；检查不过的标红，不发。 */
  const commit = useCallback(
    (documentId: string, key: string) => {
      const edit = editsRef.current[key];
      if (!edit) return;
      const found = locate(documentId, key);
      const doc = editorStore.getState().documents[documentId];
      if (!found || isFrozenObject(doc, found.page, found.object) || tooNewReason(found.object)) {
        setEdit(key, null);
        return;
      }
      const { id, component } = found.object;
      const { kind, values } = component!;
      const text = edit.text;
      if (text === (edit.sent ?? mainValue(kind, values))) {
        if (edit.sent === undefined) setEdit(key, null);
        return;
      }
      const problem = checkComponent(kind, withMainValue(kind, values, text));
      if (problem) {
        setEdit(key, { ...edit, problem: problem.message });
        return;
      }
      const { problem: _fixed, ...rest } = edit;
      setEdit(key, { ...rest, sent: text, pending: edit.pending + 1 });
      const patch = mainPatch(kind, text);
      const editor = hostRef.current?.documentEditor(documentId);
      if (editor) {
        editor.updateComponent(id, patch, {
          done: () => settle(key, text, null),
          failed: (message) => settle(key, text, message),
        });
      } else {
        editorStore.getState().updateComponent(documentId, id, patch);
        settle(key, text, null);
      }
    },
    [setEdit, settle],
  );

  const commitAll = useCallback(
    (documentId: string) => {
      for (const key of Object.keys(editsRef.current)) {
        if (key.startsWith(`${documentId}:`)) commit(documentId, key);
      }
    },
    [commit],
  );

  // 换到别的文档、面板看不见了、面板关掉：正在写的先交掉，蓝框收起
  useEffect(() => {
    if (!documentId || !visible) return undefined;
    return () => {
      commitAll(documentId);
      editorStore.getState().setFillFocus(documentId, null);
    };
  }, [documentId, visible, commitAll]);

  const open = visible && fields.length > 0;
  useEffect(() => {
    editorStore.getState().setFillViewOpen(open);
    return () => editorStore.getState().setFillViewOpen(false);
  }, [open]);

  useLayoutEffect(() => {
    if (!documentId) return;
    const focused = document.activeElement?.getAttribute('data-fill-key');
    const current = new Map(
      fields.map((field) => {
        const { kind, values } = field.object.component!;
        return [editKey(documentId, field.object.id), mainValue(kind, values)];
      }),
    );
    for (const [key, edit] of Object.entries(editsRef.current)) {
      if (!key.startsWith(`${documentId}:`)) continue;
      const value = current.get(key);
      // 字段没了（删掉了，或者引擎重启、对象换了编号）：不记了
      const next = value === undefined ? null : reconcile(edit, value, focused === key);
      if (next !== edit) setEdit(key, next);
    }
  }, [documentId, fields, edits, setEdit]);

  /** 能放光标的输入框，按面板里的先后。 */
  const inputs = useCallback(
    () =>
      [...(list.current?.querySelectorAll<HTMLElement>('[data-fill-key]') ?? [])].filter(
        (element) => !element.hasAttribute('disabled'),
      ),
    [],
  );

  /** 要放光标的框：指名的那个字段；没指名的是上次填的那格，没有就第一个。 */
  const targetOf = useCallback(
    (documentId: string, objectId: string | null) => {
      const stops = inputs();
      const byKey = (key: string) => stops.find((element) => element.dataset.fillKey === key);
      if (objectId !== null) return byKey(editKey(documentId, objectId));
      const last = lastFocused.current.get(documentId);
      return (last === undefined ? undefined : byKey(last)) ?? stops[0];
    },
    [inputs],
  );

  useEffect(() => {
    if (!request || !visible || !documentId || request.documentId !== documentId) return undefined;
    let timer: ReturnType<typeof setTimeout>;
    const attempt = () => {
      // 过期了；或者正在画布上改字（双击进了编辑框），不抢
      if (
        Date.now() - request.at > REQUEST_TTL_MS ||
        document.activeElement?.classList.contains('mg-canvas-text-edit')
      ) {
        editorStore.getState().clearFillRequest();
        return;
      }
      const target = targetOf(documentId, request.objectId);
      if (target) {
        keepView.current = !request.reveal;
        focusStop(target);
        keepView.current = false;
        if (document.activeElement === target) {
          editorStore.getState().clearFillRequest();
          return;
        }
      }
      timer = setTimeout(attempt, FOCUS_RETRY_MS);
    };
    // 等这一轮事件处理完：双击的第二下、对话框关掉时交还光标都在这之前
    timer = setTimeout(attempt, 0);
    return () => clearTimeout(timer);
  }, [request, visible, documentId, fields, targetOf]);

  if (!doc || !documentId) {
    return (
      <PanelFrame className="mg-fill-panel">
        <p className="mg-empty">{t.documents.none}</p>
      </PanelFrame>
    );
  }
  if (!overlay) {
    // 从套打模板新建时对象还没读到：先空着，不闪一下“不是套打文档”
    const waiting = request?.documentId === documentId;
    return (
      <PanelFrame className="mg-fill-panel">
        {waiting ? null : <p className="mg-empty">{t.fill.notOverlay}</p>}
      </PanelFrame>
    );
  }

  const change = (field: FillField, key: string, text: string, immediate: boolean) => {
    const { kind, values } = field.object.component!;
    const previous: Edit = editsRef.current[key] ?? {
      text,
      base: mainValue(kind, values),
      pending: 0,
    };
    const { problem: _stale, ...rest } = previous;
    setEdit(key, { ...rest, text });
    if (immediate) commit(documentId, key);
  };

  const onFocus = (field: FillField, key: string, event: FocusEvent<HTMLElement>) => {
    const state = editorStore.getState();
    // 光标已经在框里了（请求办成了，或者用户自己点了进来）
    state.clearFillRequest();
    lastFocused.current.set(documentId, key);
    // 切到别的窗口再回来还是这一格，画布不用再滚
    const same = state.documents[documentId]?.fillFocus === field.object.id;
    state.setFillFocus(documentId, field.object.id);
    event.target.closest('li')?.scrollIntoView?.({ block: 'nearest' });
    if (!same && !keepView.current) {
      canvasRegistry.get(documentId)?.revealPageRect(field.page, field.object.bbox);
    }
  };

  const onBlur = (key: string, event: FocusEvent<HTMLElement>) => {
    commit(documentId, key);
    // 只是窗口失去焦点时光标还在框里，蓝框留着
    if (document.activeElement !== event.target) {
      editorStore.getState().setFillFocus(documentId, null);
    }
  };

  /** Esc：放弃还没交出去的修改。 */
  const restore = (key: string) => {
    const edit = editsRef.current[key];
    if (!edit) return;
    if (edit.sent === undefined) {
      setEdit(key, null);
      return;
    }
    const { problem: _discarded, ...rest } = edit;
    setEdit(key, { ...rest, text: edit.sent });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing) return;
    const target = event.target as HTMLElement;
    const key = target.dataset.fillKey;
    const command = isTypingKey(event.nativeEvent)
      ? undefined
      : editorStore.getState().shortcutMap.resolve(event.nativeEvent);
    // 保存、打印之前先交掉正在写的。打印仍由外壳处理；保存在这里做，免得外壳让输入框失焦
    if (key && command === 'file.print') commit(documentId, key);
    if (key && (command === 'file.save' || command === 'file.saveAs')) {
      commit(documentId, key);
      commands.run(command);
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (event.key === 'Tab' && !event.ctrlKey && !event.metaKey && !event.altKey) {
      // 外壳的 Tab 是收起面板
      event.stopPropagation();
      const stops = [...inputs(), ...(printButton.current ? [printButton.current] : [])];
      const at = stops.indexOf(target);
      const next = at < 0 ? targetOf(documentId, null) : stops[at + (event.shiftKey ? -1 : 1)];
      // 第一项往前、“打印…”往后：照浏览器自己的走
      if (!next) return;
      event.preventDefault();
      focusStop(next);
      return;
    }
    if (!key) {
      // “打印…”上的空格、回车照按钮处理，别让外壳拿去当临时抓手
      if (target === printButton.current && (event.key === ' ' || event.key === 'Enter')) {
        event.stopPropagation();
      }
      return;
    }
    if (event.key === 'Enter') {
      const multiline = target instanceof HTMLTextAreaElement;
      // 多行框里的回车是换行
      if (multiline && !event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      commit(documentId, key);
      if (multiline) return;
      const stops = [...inputs(), ...(printButton.current ? [printButton.current] : [])];
      const next = stops[stops.indexOf(target) + 1];
      if (next) focusStop(next);
    } else if (event.key === 'Escape') {
      restore(key);
    }
  };

  const print = () => {
    commitAll(documentId);
    commands.run('file.print');
  };

  const item = (field: FillField) => {
    const { object } = field;
    const { kind, values, box } = object.component!;
    const param = mainParam(kind);
    if (!param) return null;
    const key = editKey(documentId, object.id);
    const inputId = `${ids}-${key}`;
    const messageId = `${inputId}-message`;
    const page = doc.snapshot.pages[field.page]!;
    // 只能添加内容的页上原有的组件改不了，连添加都不行的页上、作者不许修改的文档里哪个都改不了；更新版本的软件做的
    // 组件也改不了
    const frozenByAccess = isFrozenObject(doc, page, object);
    const outdated = frozenByAccess ? null : tooNewReason(object);
    const frozen = frozenByAccess || outdated !== null;
    const blockedReason = unmodifiableReason(doc, page) ?? outdated;
    const edit = edits[key];
    const value = mainValue(kind, values);
    const text = frozen ? value : (edit?.text ?? value);
    const problem = edit?.problem;
    const overflow = box?.overflow === true;
    // 和属性面板一样：箱号、运单号校验位不对的标红，给出正确的
    const warnings = problem
      ? []
      : componentAdvice(kind, values).filter((entry) => entry.level === 'warning');
    const bad = problem !== undefined || overflow || warnings.length > 0;
    const attributes: ControlAttributes = {
      'data-fill-key': key,
      'aria-invalid': bad || undefined,
      'aria-describedby': bad || frozen ? messageId : undefined,
      onFocus: (event) => onFocus(field, key, event),
      onBlur: (event) => onBlur(key, event),
    };
    return (
      <li key={key} className={`mg-fill-item${object.id === doc.fillFocus ? ' mg-on' : ''}`}>
        <span className="mg-fill-number" aria-hidden>
          {field.number}
        </span>
        <div className="mg-fill-body">
          <label className="mg-fill-name" htmlFor={inputId}>
            {field.label}
          </label>
          {param.presets?.length ? (
            <ParamPresets
              param={param}
              id={`${inputId}-preset`}
              value={text}
              disabled={frozen}
              tabIndex={-1}
              onChoose={(preset) => change(field, key, preset, true)}
            />
          ) : null}
          <ParamControl
            param={param}
            id={inputId}
            value={text}
            bad={bad ? ' mg-bad' : ''}
            readOnly={frozen}
            rows={1}
            attributes={attributes}
            onChange={(next, immediate) => change(field, key, next, immediate)}
          />
          {bad || frozen ? (
            <div id={messageId}>
              {problem ? (
                <p className="mg-check-line mg-bad" role="alert">
                  <Icon name="close" size={12} /> {problem}
                </p>
              ) : null}
              {overflow && !problem ? (
                <p className="mg-check-line mg-bad">
                  <Icon name="info" size={12} />{' '}
                  {boxSettings(values)?.overflow === 'warn'
                    ? t.fill.overflowed
                    : overflowText(object)}
                </p>
              ) : null}
              {warnings.map((entry) => (
                <p key={entry.message} className="mg-check-line mg-bad">
                  <Icon name="info" size={12} /> {entry.message}
                </p>
              ))}
              {frozen ? (
                <p
                  className="mg-props-readonly"
                  title={blockedReason === null ? overlayOnlyDetail([page]) : undefined}
                >
                  <Icon name="lock" size={12} /> {blockedReason ?? t.fill.frozen}
                </p>
              ) : null}
            </div>
          ) : null}
        </div>
      </li>
    );
  };

  const groups: { readonly page: number; readonly items: FillField[] }[] = [];
  for (const field of fields) {
    const last = groups.at(-1);
    if (last?.page === field.page) last.items.push(field);
    else groups.push({ page: field.page, items: [field] });
  }
  const multiPage = doc.snapshot.pages.length > 1;

  return (
    <PanelFrame
      className="mg-fill-panel"
      onKeyDown={onKeyDown}
      footer={
        <div className="mg-fill-footer">
          <button type="button" ref={printButton} className="mg-fill-print" onClick={print}>
            {t.fill.print}
          </button>
          <span className="mg-fill-keys">{t.fill.keys}</span>
        </div>
      }
    >
      {/* 不许复制的文档：格子里原有的内容也不许复制、剪切出去 */}
      <div
        ref={list}
        onCopy={(event) => guardNativeCopy(editorStore, doc.snapshot.id, event)}
        onCut={(event) => guardNativeCopy(editorStore, doc.snapshot.id, event)}
      >
        {fields.length === 0 ? <p className="mg-empty">{t.fill.noFields}</p> : null}
        {groups.map((group) => (
          <section key={group.page}>
            {multiPage ? (
              <h3 className="mg-fill-page">{format(t.fill.page, { n: group.page + 1 })}</h3>
            ) : null}
            <ol className="mg-fill-list">{group.items.map(item)}</ol>
          </section>
        ))}
      </div>
    </PanelFrame>
  );
}
