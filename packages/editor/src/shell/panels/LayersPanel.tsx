import { OBJECT_NAME_MAX_CHARS } from '@magpdf/protocol';
import { Icon, IconButton } from '@magpdf/ui';
import type { IconName } from '@magpdf/ui';
import { memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { DragEvent, KeyboardEvent, MouseEvent, ReactNode } from 'react';
import { canvasRegistry } from '../../canvas/canvasController';
import { format, t } from '../../i18n';
import { clipWithShape, planClip, planRelease, releaseClip } from '../../store/clipEdit';
import { copyBlocked, copyObjects, cutBlocked, cutObjects } from '../../store/clipboard';
import { activeDocument, editorStore, findObject, useEditorStore } from '../../store/editorStore';
import { requestDelete } from '../../store/deleteRequest';
import {
  exportOriginalBlocked,
  exportOriginalNote,
  originalsAvailable,
} from '../../store/exportOriginal';
import { exportableSelection, openExportImages } from '../../store/exportSelection';
import { dissolveComponents, dissolveOffer } from '../../store/dissolve';
import { regenerateComponent, regenerateOffer } from '../../store/regenerate';
import { canExplodeForm, explodeForm } from '../../store/formExplode';
import {
  groupBlocked,
  groupLockState,
  groupSelection,
  lockState,
  objectLockState,
  rename,
  renameBlocked,
  selectionTargets,
  setLocked,
  ungroupBlocked,
  ungroupSelection,
} from '../../store/grouping';
import { canEditImage, isImageObject } from '../../store/imageEdit';
import { addBlockedByPage, documentRestriction, isFrozenByPage } from '../../store/pageAccess';
import type { MetaTarget } from '../../document/documentEditor';
import { expandToUnits, groupCarried } from '../../document/groups';
import { groupLabel, layerLabel } from '../../document/objectLabel';
import { overflowText } from '../../document/textBox';
import type { ObjectType, PageObject } from '../../document/types';
import { barcodeMarks } from '../barcodeCheck';
import { useEditorHost } from '../editorHost';
import { ShellContext } from '../shellContext';
import { writeSystemClipboard } from '../systemClipboard';
import type { CommandId } from '../../tools/shortcuts';
import { ContextMenu, ContextMenuItem } from './ContextMenu';
import {
  indexTree,
  layerTree,
  nodeDepth,
  nodeIds,
  parentKey,
  revealTarget,
  treeRows,
} from './layerTree';
import type { GroupNode, LayerNode } from './layerTree';
import { objectTypeIcons } from './objectTypeIcons';
import { PanelFrame, PanelSearch } from './PanelFrame';

/** 拖动图层时 dataTransfer 里的类型：只认自己拖出来的，别的东西拖进来不理。 */
const LAYER_DRAG_TYPE = 'application/x-magpdf-layers';

/** 拖到哪一行的上面（下面）。 */
interface DropTarget {
  readonly key: string;
  readonly above: boolean;
}

/** 拖着的对象，和拖起来的那一行在哪一组里（只能放在同一组的行旁边）。 */
interface DragPayload {
  readonly ids: ReadonlySet<string>;
  readonly parent: string;
}

interface LayerMenu {
  readonly documentId: string;
  readonly key: string;
  readonly x: number;
  readonly y: number;
  readonly opener: HTMLButtonElement | null;
}

/** 正在改名的那一行。 */
interface Renaming {
  readonly documentId: string;
  readonly key: string;
}

/**
 * 一行上能做的事。每一项都是固定的函数：要用的最新状态（选区、这一页的对象、拖着的是什么）在做事的那一刻再取，
 * 不从渲染时的变量里拿。这样列表重画时交给每一行的东西没变，没变的行才能跳过重画。行用行标识指（见 `layerTree`）。
 */
interface RowActions {
  /** 把这一行的对象隐藏（`true`）或显示出来 */
  readonly setHidden: (key: string, hidden: boolean) => void;
  readonly setLocked: (key: string, locked: boolean) => void;
  /** 点这一行：`extend` 为真（按着 Shift）时在原来的选区上加上或去掉它，否则只选它（编组按单位选） */
  readonly select: (key: string, extend: boolean) => void;
  readonly toggle: (key: string, open: boolean) => void;
  readonly startRename: (key: string) => void;
  /** 改名框交回来：`value` 是 null 时不改；`refocus` 时焦点回到这一行 */
  readonly finishRename: (key: string, value: string | null, refocus: boolean) => void;
  readonly openMenu: (event: MouseEvent<HTMLLIElement>, key: string) => void;
  readonly dragStart: (event: DragEvent, key: string) => void;
  readonly dragEnd: () => void;
  readonly dragOver: (event: DragEvent<HTMLLIElement>, key: string) => void;
  readonly drop: (event: DragEvent<HTMLLIElement>, key: string) => void;
}

/** 两种行都有的。 */
interface RowProps {
  readonly rowKey: string;
  readonly label: string;
  /** 在第几层组里面 */
  readonly depth: number;
  readonly selected: boolean;
  readonly hidden: boolean;
  /** 锁着：文件里锁的，或者只在这次打开锁的 */
  readonly locked: boolean;
  /** 锁开关点不了的原因；能点是空串 */
  readonly lockBlocked: string;
  /** 锁定只在这次打开有效（存不进文件） */
  readonly sessionOnly: boolean;
  readonly draggable: boolean;
  /** 拖着的东西要放在这一行的上面（下面）时的提示线的类名，没有就是空串 */
  readonly marker: string;
  readonly editing: boolean;
  readonly actions: RowActions;
}

interface ObjectRowProps extends RowProps {
  readonly type: ObjectType;
  /** 这一页有编组时名字前留出折叠箭头的位置，和组行对齐 */
  readonly spacer: boolean;
  /** 套打底图：后面带“不打印”的小标签 */
  readonly backdrop: boolean;
  /** 框里的字放不下时说的话（名字标红），没有就是空串 */
  readonly problem: string;
  /** 回读查出问题时的说明（《交互设计》4.3），没查过、查过没问题是空串 */
  readonly checkNote: string;
  /** 问题里有读不出来、读出来不一样的：红圆点；别的是黄色三角 */
  readonly checkError: boolean;
  /** 组件的内容被别的软件改过：没有回读记号时行末尾画灰色感叹号 */
  readonly modified: boolean;
}

interface GroupRowProps extends RowProps {
  /** 组里几个对象 */
  readonly count: number;
  readonly expanded: boolean;
}

/** 一行最前面的两个开关：显示、锁定。 */
function Switches({ rowKey, label, hidden, locked, lockBlocked, sessionOnly, actions }: RowProps) {
  const lockWords = `${locked ? t.layers.unlock : t.layers.lockLayer}`;
  return (
    <>
      <button
        type="button"
        className={`mg-layer-toggle${hidden ? ' mg-off' : ''}`}
        aria-pressed={!hidden}
        aria-label={`${hidden ? t.layers.show : t.layers.hide} ${label}`}
        title={`${hidden ? t.layers.show : t.layers.hide}（${t.layers.sessionOnly}）`}
        onClick={() => actions.setHidden(rowKey, !hidden)}
      >
        <Icon name={hidden ? 'eyeOff' : 'eye'} size={13} />
      </button>
      <button
        type="button"
        className={`mg-layer-toggle${locked ? ' mg-locked' : ' mg-off'}`}
        aria-pressed={locked}
        aria-label={`${lockWords} ${label}`}
        title={lockBlocked || (sessionOnly ? `${lockWords}（${t.layers.sessionOnly}）` : lockWords)}
        disabled={lockBlocked !== ''}
        onClick={() => actions.setLocked(rowKey, !locked)}
      >
        <Icon name={locked ? 'lock' : 'unlock'} size={13} />
      </button>
    </>
  );
}

/**
 * 改名的输入框：回车或失焦提交，Esc 放弃。打开时全选。
 */
function RenameInput({
  initial,
  onDone,
}: {
  readonly initial: string;
  readonly onDone: (value: string | null, refocus: boolean) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  /** 回车、Esc 以后输入框撤掉时还会失焦一次，只交一次 */
  const done = useRef(false);
  const finish = (value: string | null, refocus: boolean) => {
    if (done.current) return;
    done.current = true;
    onDone(value, refocus);
  };
  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, []);
  return (
    <input
      ref={input}
      type="text"
      className="mg-layer-rename"
      aria-label={t.layers.nameField}
      defaultValue={initial}
      maxLength={OBJECT_NAME_MAX_CHARS}
      onBlur={(event) => finish(event.currentTarget.value, false)}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === 'Enter') {
          event.preventDefault();
          finish(event.currentTarget.value, true);
        } else if (event.key === 'Escape') {
          event.preventDefault();
          finish(null, true);
        }
      }}
    />
  );
}

/** 名字那一块：能选中时是按钮，锁着、藏着时是灰的文字（照样能双击改名），改名时是输入框。 */
function RowMain({
  row,
  icon,
  children,
}: {
  readonly row: RowProps;
  readonly icon: IconName;
  readonly children: ReactNode;
}) {
  const { rowKey, label, selected, hidden, locked, draggable, editing, actions } = row;
  const picture = <Icon name={icon} size={15} className="mg-layer-type" />;
  if (editing) {
    return (
      <div className="mg-layer">
        {picture}
        <RenameInput
          initial={label}
          onDone={(value, refocus) => actions.finishRename(rowKey, value, refocus)}
        />
      </div>
    );
  }
  if (locked || hidden) {
    return (
      <span
        className={`mg-layer ${hidden ? 'mg-layer-hidden' : 'mg-layer-locked'}`}
        title={hidden ? t.layers.hidden : t.layers.locked}
        tabIndex={-1}
        onDoubleClick={() => actions.startRename(rowKey)}
      >
        {picture}
        {children}
      </span>
    );
  }
  return (
    <button
      type="button"
      className={`mg-layer${selected ? ' mg-on' : ''}`}
      aria-pressed={selected}
      {...(draggable
        ? {
            draggable: true,
            onDragStart: (event: DragEvent) => actions.dragStart(event, rowKey),
            onDragEnd: actions.dragEnd,
          }
        : {})}
      onClick={(event) => actions.select(rowKey, event.shiftKey)}
      onDoubleClick={() => actions.startRename(rowKey)}
    >
      {picture}
      {children}
    </button>
  );
}

/** 行的外层：选中、拖动提示线、缩进、右键菜单、放下。 */
function RowItem({
  row,
  expanded,
  children,
}: {
  readonly row: RowProps;
  readonly expanded?: boolean;
  readonly children: ReactNode;
}) {
  const { rowKey, depth, selected, marker, actions } = row;
  return (
    <li
      className={`mg-layer-row${selected ? ' mg-on' : ''}${marker ? ` ${marker}` : ''}`}
      role="treeitem"
      aria-level={depth + 1}
      aria-selected={selected}
      aria-expanded={expanded}
      data-row={rowKey}
      style={depth > 0 ? { paddingInlineStart: `${depth * 14}px` } : undefined}
      onContextMenu={(event) => actions.openMenu(event, rowKey)}
      onDragOver={(event) => actions.dragOver(event, rowKey)}
      onDrop={(event) => actions.drop(event, rowKey)}
    >
      {children}
    </li>
  );
}

/**
 * 图层面板的一行对象：显示、锁定两个开关，后面是对象。属性都是字符串、数、布尔值和固定的函数，`memo` 按值比较：
 * 选区、隐藏、锁定、提示线变了，只有受影响的几行重画；对象列表整个换了新的（引擎每改一次重新列一遍）而一行的内容
 * 没变，这一行就不重画。一页五千个对象时，整个列表重画一遍要 40 ms 以上，每次选区变化、每次修改都要付一遍。
 */
const ObjectRow = memo(function ObjectRow(props: ObjectRowProps) {
  const { type, label, spacer, hidden, backdrop, problem, checkNote, checkError, modified } = props;
  const modifiedNote = modified ? t.layers.modified : '';
  // 名字占满了整行，悬停看到的是它的提示：字段放不下、条码有问题、组件被改过、藏着的在这里写明
  const notes = [problem, checkNote, modifiedNote, hidden ? t.layers.hidden : null]
    .filter(Boolean)
    .join('；');
  // 行末尾只画一个记号：回读查出的问题优先，组件又被改过时悬停两句都写
  const mark = checkNote ? (
    <CheckMark error={checkError} note={[checkNote, modifiedNote].filter(Boolean).join('；')} />
  ) : modified ? (
    <Icon name="exclamation" size={12} title={modifiedNote} className="mg-layer-mark mg-modified" />
  ) : null;
  return (
    <RowItem row={props}>
      <Switches {...props} />
      {spacer ? <span className="mg-layer-fold" aria-hidden="true" /> : null}
      <RowMain row={props} icon={objectTypeIcons[type]}>
        <span
          className={`mg-layer-name${problem ? ' mg-bad' : ''}`}
          title={notes ? `${label}（${notes}）` : label}
        >
          {label}
        </span>
        {backdrop ? <span className="mg-layer-badge">{t.overlay.noPrint}</span> : null}
        {mark}
      </RowMain>
    </RowItem>
  );
});

/** 行末尾的回读标记：读屏软件读 `note`。 */
function CheckMark({ error, note }: { readonly error: boolean; readonly note: string }) {
  return error ? (
    <span className="mg-layer-mark mg-bad" role="img" aria-label={note} title={note} />
  ) : (
    <Icon name="warning" size={12} title={note} className="mg-layer-mark mg-warn" />
  );
}

/** 一个编组的行：开关对整组；折叠箭头、组名、里面几个对象。 */
const GroupRow = memo(function GroupRow(props: GroupRowProps) {
  const { rowKey, label, count, expanded, hidden, actions } = props;
  return (
    <RowItem row={props} expanded={expanded}>
      <Switches {...props} />
      <button
        type="button"
        className="mg-layer-fold"
        aria-label={`${expanded ? t.layers.collapse : t.layers.expand} ${label}`}
        onClick={() => actions.toggle(rowKey, !expanded)}
      >
        <Icon name={expanded ? 'caret' : 'caretRight'} size={12} />
      </button>
      <RowMain row={props} icon="layers">
        <span className="mg-layer-name" title={hidden ? `${label}（${t.layers.hidden}）` : label}>
          {label}
        </span>
        <span className="mg-layer-count">{format(t.layers.objectCount, { n: count })}</span>
      </RowMain>
    </RowItem>
  );
});

/** 一行在这份文档里指的目标：一个对象，或者一组。 */
function metaTarget(node: LayerNode, page: number): MetaTarget {
  return node.kind === 'object' ? { ids: [node.object.id] } : { group: { page, id: node.info.id } };
}

function rowLabel(node: LayerNode): string {
  return node.kind === 'object' ? layerLabel(node.object) : groupLabel(node.info);
}

/** 展开状态按文档和组记。 */
function openKey(documentId: string | undefined, group: string): string {
  return `${documentId}:${group}`;
}

function sameIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, i) => id === b[i]);
}

/**
 * 图层面板：按页列出对象（顶层在上），点选与画布选区同步；编组收成一行，可以展开。按名字或种类筛选；拖动一行（或
 * 选中的几行）放到同一层别的行的上面或下面，调整层级。只能叠加内容的页、筛选的时候不能拖。每一行前面是“显示”“锁定”
 * 两个开关：隐藏只在本次会话有效（方案 4.3），锁定尽量存进文件（见 `store/grouping`）。双击名字改名。
 *
 * 一页的对象可以有几千个，所以做了三件事：每一行是 `memo` 过的 [`ObjectRow`]、[`GroupRow`]，列表重画时没变的行不
 * 重画；收起的组里的行不生成；样式表里让屏外的行不排版、不绘制（`shell.css` 里的 `.mg-layers > li`）。
 */
export function LayersPanel() {
  const doc = useEditorStore(activeDocument);
  const setSelection = useEditorStore((s) => s.setSelection);
  const setHidden = useEditorStore((s) => s.setHidden);
  const setGroupScope = useEditorStore((s) => s.setGroupScope);
  const host = useEditorHost();
  const [filter, setFilter] = useState('');
  /** 拖着的对象；没在拖时为 null。行上没有东西要跟着它变，所以不放进 state，免得一开始拖就重画整个列表 */
  const dragging = useRef<DragPayload | null>(null);
  const [drop, setDrop] = useState<DropTarget | null>(null);
  const [menu, setMenu] = useState<LayerMenu | null>(null);
  /** 展开着的组（默认都收着） */
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  const [renaming, setRenaming] = useState<Renaming | null>(null);
  /** 画布上选中组里的对象时要滚到的那一行 */
  const [reveal, setReveal] = useState<{ readonly key: string } | null>(null);
  /** 改完名焦点要回到的那一行 */
  const [refocus, setRefocus] = useState<{ readonly key: string } | null>(null);
  const list = useRef<HTMLUListElement>(null);
  /** 焦点是鼠标点到行上的：方向键照旧微移选中的对象。用键盘走进来的才在树里走。 */
  const clicked = useRef(false);
  /** 面板里自己改的选区：不用跟着滚 */
  const fromPanel = useRef<readonly string[] | null>(null);
  const documentId = doc?.snapshot.id;
  const page = doc?.snapshot.pages[doc.currentPage];
  const pageNumber = page?.index;
  const editor = documentId ? host?.documentEditor(documentId) : undefined;
  const engine = Boolean(editor?.setMeta);
  const query = filter.trim().toLowerCase();
  const objects = page?.objects;
  const tree = useMemo(() => layerTree(objects ?? []), [objects]);
  const nodes = useMemo(() => indexTree(tree), [tree]);
  const rows = useMemo(() => {
    const matches = (node: LayerNode) =>
      node.kind === 'group'
        ? groupLabel(node.info).toLowerCase().includes(query)
        : layerLabel(node.object).toLowerCase().includes(query) ||
          t.objectTypes[node.object.type].includes(query);
    return treeRows(
      tree,
      (group: GroupNode) => open.has(openKey(documentId, group.info.id)),
      query ? matches : null,
    );
  }, [tree, open, documentId, query]);
  const sessionLocks = doc?.locked;
  const permissions = doc?.permissions;
  /** 查过回读、有问题的对象（只标查过的）。和下面的 `facts` 分开算：结果一回来不用把每一行重算一遍 */
  const checkMarks = useMemo(() => barcodeMarks(doc), [doc]);
  /**
   * 每一行里跟选区、隐藏无关的部分，和 `rows` 一一对应。一页五千个对象时逐行的名字、锁定要算好几毫秒，选区变一次
   * 不该重算。
   */
  const facts = useMemo(() => {
    if (!page) return [];
    const session = new Set(sessionLocks);
    return rows.map(({ node }) => {
      if (node.kind === 'object') {
        const { object } = node;
        return {
          label: layerLabel(object),
          lock: objectLockState({ permissions }, { page, object }, session, engine),
          problem: object.component?.box?.overflow ? overflowText(object) : '',
          stuck: false,
        };
      }
      const members = node.members.map((object) => ({ page, object }));
      return {
        label: groupLabel(node.info),
        lock: groupLockState({ permissions }, members, node.info.id, session, engine),
        problem: '',
        // 组里有锁定的就不能拖着整组换层次
        stuck: node.members.some((object) => object.locked || session.has(object.id)),
      };
    });
  }, [rows, page, sessionLocks, engine, permissions]);
  /** 做事的时候要查的树 */
  const latestNodes = useRef(nodes);
  useLayoutEffect(() => {
    latestNodes.current = nodes;
  });
  // 作者用权限密码不许修改时：拖不动，几项菜单灰着、悬停写原因（删除、剪切、复制、粘贴、导出点了弹密码框）
  const modifyBlocked = documentRestriction(doc, 'modify');
  const draggable = Boolean(page && !page.overlayOnly && !query && modifyBlocked === null);
  const selection = new Set(doc?.selection ?? []);
  const hidden = new Set(doc?.hidden ?? []);
  const locked = new Set(doc?.locked ?? []);
  const spacer = tree.some((node) => node.kind === 'group');
  const isLocked = (object: PageObject) => Boolean(object.locked) || locked.has(object.id);
  /** 没锁定、没单独隐藏（整组删时组里藏着的跟着删）；只能添加内容的页上只有新加的能删 */
  const canDeleteIds = (ids: readonly string[]) => {
    const carried = groupCarried(doc?.snapshot.pages ?? [], ids, hidden);
    return (
      ids.length > 0 &&
      ids.every((id) => {
        const found = doc ? findObject(doc, id) : undefined;
        if (!found || (hidden.has(id) && !carried(id)) || isLocked(found.object)) return false;
        return !isFrozenByPage(doc?.snapshot.pages[found.page], found.object);
      })
    );
  };

  /** 列表里列出的对象，从上到下（收起的组里的也算） */
  const listed = useMemo(
    () =>
      [...(objects ?? [])]
        .reverse()
        .filter(
          (object) =>
            !query ||
            layerLabel(object).toLowerCase().includes(query) ||
            t.objectTypes[object.type].includes(query) ||
            (object.groups?.some((group) => groupLabel(group).toLowerCase().includes(query)) ??
              false),
        ),
    [objects, query],
  );
  // 工具栏的删除：列出来的选中对象，带上整个单位里选中的
  const selectedListed = listed.filter((object) => selection.has(object.id));
  const toDelete =
    doc && selectedListed.length > 0
      ? expandToUnits(
          doc.snapshot.pages,
          selectedListed.map((object) => object.id),
          doc.groupScope,
        ).filter((id) => selection.has(id))
      : [];
  const canDeleteSelection = canDeleteIds(toDelete);

  const menuNode = menu && menu.documentId === documentId ? nodes.get(menu.key) : undefined;
  const shownMenu = menuNode ? menu : null;
  // 右键菜单对着谁（和画布上一样）：点的这行选中着时是选中的全部，否则（选不中的行）只有它自己
  const target = !menuNode
    ? []
    : nodeIds(menuNode).every((id) => selection.has(id))
      ? (doc?.selection ?? [])
      : nodeIds(menuNode);
  const menuObject = menuNode?.kind === 'object' ? menuNode.object : undefined;
  const canDelete = canDeleteIds(target);
  const cutReason = menuNode ? cutBlocked(doc, target, editor) : null;
  const copyReason = menuNode ? copyBlocked(doc, target, editor) : null;
  // 粘贴粘到当前页：那一页连添加都不行时灰着
  const pasteReason = menuNode && doc ? addBlockedByPage(doc, doc.currentPage) : null;
  const canExplode = target.length === 1 && canExplodeForm(doc, target[0]!, editor);
  // 解散组件：对着的里面有组件才有这一项
  const dissolve = menuNode ? dissolveOffer(doc, target, editor) : null;
  // 按参数重新生成：正好对着一个被别的软件改过的组件时才有
  const regenerate = menuNode ? regenerateOffer(doc, target) : null;
  // 只对着一张图时多三项：裁剪图片、替换图片、导出原图（套打底图没有）。交给外壳做，选文件框和裁剪对话框在那儿
  const commands = useContext(ShellContext);
  const menuImage =
    menuObject && target.length === 1 && isImageObject(menuObject) ? menuObject : null;
  const canEditMenuImage =
    menuImage !== null && commands !== null && canEditImage(doc, menuImage.id, editor);
  // 导出原图是只读的：锁定的、藏起来的图照样能导出
  const originalBlocked = menuImage
    ? exportOriginalBlocked(doc, [menuImage.id], originalsAvailable(host, editor))
    : null;
  // 套打底图选不中，单独导出它只能从这里
  const exportable =
    menuNode && editor && host?.exportImages ? exportableSelection(doc, target) : null;
  const menuClip = menuNode ? planClip(doc, target, editor) : null;
  const menuRelease = menuNode ? planRelease(doc, target, editor) : null;

  useEffect(() => {
    setMenu(null);
    setRenaming(null);
  }, [documentId, pageNumber]);

  // 画布上（不是面板里）选中了组里的对象：展开到它那一行，滚到看得见
  const latestPage = useRef(page);
  useLayoutEffect(() => {
    latestPage.current = page;
  });
  const selected = doc?.selection;
  useEffect(() => {
    const own = fromPanel.current;
    fromPanel.current = null;
    const current = latestPage.current;
    if (!current || !selected?.length || (own && sameIds(own, selected))) return;
    const found = revealTarget(current.objects, selected);
    if (!found) return;
    setOpen((now) => {
      const keys = found.open.map((group) => openKey(documentId, group));
      return keys.every((key) => now.has(key)) ? now : new Set([...now, ...keys]);
    });
    setReveal({ key: found.key });
  }, [documentId, pageNumber, selected]);
  useLayoutEffect(() => {
    if (!reveal) return;
    const item = list.current?.querySelector<HTMLElement>(`li[data-row="${reveal.key}"]`);
    item?.scrollIntoView?.({ block: 'nearest' });
  }, [reveal]);
  useLayoutEffect(() => {
    if (!refocus) return;
    list.current
      ?.querySelector<HTMLElement>(`li[data-row="${refocus.key}"] .mg-layer`)
      ?.focus({ preventScroll: true });
  }, [refocus]);

  /** 交给每一行的那些固定的函数；只有文档、宿主换了才会变，选区、对象列表变了不会变 */
  const rowActions = useMemo<RowActions>(() => {
    /** 做事的这一刻文档的样子和它当前的一页 */
    const latest = () => {
      const now = documentId ? editorStore.getState().documents[documentId] : undefined;
      return { now, page: now?.snapshot.pages[now.currentPage] };
    };
    const node = (key: string) => latestNodes.current.get(key);
    const isSelected = (ids: readonly string[]) => {
      const current = new Set(latest().now?.selection);
      return ids.every((id) => current.has(id));
    };
    const finishDrag = () => {
      dragging.current = null;
      setDrop(null);
    };
    const choose = (ids: readonly string[]) => {
      if (!documentId) return;
      fromPanel.current = ids;
      setSelection(documentId, ids);
    };
    /** 点这一行（`key` 是组时先退出它和它外面的层） */
    const select = (key: string, extend: boolean) => {
      const item = node(key);
      const { now, page } = latest();
      if (!documentId || !item || !now || !page) return;
      const scope = now.groupScope;
      if (
        item.kind === 'group' &&
        scope?.page === page.index &&
        item.path.every((id, depth) => scope.ids[depth] === id)
      ) {
        setGroupScope(
          documentId,
          item.path.length > 1 ? { page: scope.page, ids: item.path.slice(0, -1) } : null,
        );
      }
      const ids = nodeIds(item);
      const unit = expandToUnits(now.snapshot.pages, ids, latest().now?.groupScope);
      if (!extend) return choose(unit);
      const members = new Set(unit);
      choose(
        isSelected(ids)
          ? now.selection.filter((id) => !members.has(id))
          : [...new Set([...now.selection, ...unit])],
      );
    };
    /** 套打底图垫在最下面：别的图层放不到它下面 */
    const belowBackdrop = (id: string, above: boolean) =>
      !above && latest().page?.objects.find((object) => object.id === id)?.backdrop === true;
    /** 放在一行旁边时实际挨着的对象：组是上半边挨最上面的成员、下半边挨最下面的。 */
    const anchor = (item: LayerNode, above: boolean) =>
      item.kind === 'object'
        ? item.object.id
        : item.members[above ? 0 : item.members.length - 1]!.id;
    const dropOn = (moving: ReadonlySet<string>, item: LayerNode, above: boolean) => {
      const { page } = latest();
      const id = anchor(item, above);
      if (!documentId || !page || moving.has(id) || belowBackdrop(id, above)) return;
      // 没被拖的对象从下往上数，目标在第几个；放在它上面就是它后面那个位置
      const others = page.objects.filter((object) => !moving.has(object.id));
      const at = others.findIndex((object) => object.id === id);
      if (at < 0) return;
      const index = above ? at + 1 : at;
      const ids = page.objects.filter((object) => moving.has(object.id)).map((o) => o.id);
      const editor = host?.documentEditor(documentId);
      if (editor) editor.reorder(ids, { index });
      else editorStore.getState().reorderObjects(documentId, ids, { index });
    };
    const above = (event: DragEvent<HTMLLIElement>) => {
      const rect = event.currentTarget.getBoundingClientRect();
      return event.clientY < rect.top + rect.height / 2;
    };
    /** 这一行能不能放下拖着的东西：同一层、不是拖着的、不在底图下面 */
    const accepts = (key: string, over: boolean) => {
      const moving = dragging.current;
      const item = node(key);
      if (!moving || !item || parentKey(item) !== moving.parent) return false;
      if (nodeIds(item).some((id) => moving.ids.has(id))) return false;
      return !belowBackdrop(anchor(item, over), over);
    };
    return {
      setHidden: (key, hide) => {
        const item = node(key);
        if (documentId && item) setHidden(documentId, nodeIds(item), hide);
      },
      setLocked: (key, lock) => {
        const item = node(key);
        const { page } = latest();
        if (!documentId || !item || !page) return;
        const to = [metaTarget(item, page.index)];
        setLocked(editorStore, documentId, to, lock, host?.documentEditor(documentId));
      },
      select,
      toggle: (key, expand) => {
        const item = node(key);
        if (item?.kind !== 'group') return;
        const id = openKey(documentId, item.info.id);
        setOpen((now) => {
          const next = new Set(now);
          if (expand) next.add(id);
          else next.delete(id);
          return next;
        });
      },
      startRename: (key) => {
        const item = node(key);
        const { now, page } = latest();
        if (!documentId || !item || !now || !page) return;
        const reason = renameBlocked(
          now,
          metaTarget(item, page.index),
          host?.documentEditor(documentId),
        );
        if (reason !== null) {
          editorStore.getState().setStatusMessage(reason, 'warning');
          return;
        }
        setRenaming({ documentId, key });
      },
      finishRename: (key, value, keepFocus) => {
        setRenaming(null);
        if (keepFocus) setRefocus({ key });
        const item = node(key);
        const { page } = latest();
        // 名字没动过：不把默认名当成起的名字记下来
        if (value === null || !documentId || !item || !page || value === rowLabel(item)) return;
        const to = metaTarget(item, page.index);
        rename(editorStore, documentId, to, value, host?.documentEditor(documentId));
      },
      openMenu: (event, key) => {
        const item = node(key);
        if (!documentId || !item) return;
        event.preventDefault();
        const opener = event.currentTarget.querySelector<HTMLButtonElement>('button.mg-layer');
        // 点在选中的行上不动选区，菜单对选中的全部起作用；点在别的行上改选它（锁着、藏着的行选不中）
        if (opener && !isSelected(nodeIds(item))) select(key, false);
        const row = event.currentTarget.getBoundingClientRect();
        const keyboard = event.clientX === 0 && event.clientY === 0;
        setMenu({
          documentId,
          key,
          x: keyboard ? row.left : event.clientX,
          y: keyboard ? row.bottom : event.clientY,
          opener,
        });
      },
      dragStart: (event, key) => {
        const item = node(key);
        const { now, page } = latest();
        if (!documentId || !item || !now || !page) return;
        const parent = parentKey(item);
        const own = nodeIds(item);
        const current = new Set(now.selection);
        const lockedNow = new Set(now.locked ?? []);
        const picked = own.every((id) => current.has(id));
        // 拖的是选中的那一行：同一层里选中的一起拖（在组里面时要进到这一组里才带上别的）
        const together =
          picked && (parent === '' || parent === `group:${now.groupScope?.ids.join('/') ?? ''}`);
        const ids = new Set(own);
        if (together) {
          for (const other of latestNodes.current.values()) {
            if (parentKey(other) !== parent) continue;
            const members = nodeIds(other);
            if (members.every((id) => current.has(id))) for (const id of members) ids.add(id);
          }
        } else if (!picked && parent === '') {
          choose([...own]);
        }
        const stuck = page.objects.some(
          (object) => ids.has(object.id) && (object.locked || lockedNow.has(object.id)),
        );
        if (stuck) {
          event.preventDefault();
          return;
        }
        event.dataTransfer?.setData(LAYER_DRAG_TYPE, [...ids].join(' '));
        if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
        dragging.current = { ids, parent };
      },
      dragEnd: finishDrag,
      dragOver: (event, key) => {
        if (!dragging.current) return;
        const over = above(event);
        if (!accepts(key, over)) {
          setDrop(null);
          return;
        }
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
        setDrop((now) => (now?.key === key && now.above === over ? now : { key, above: over }));
      },
      drop: (event, key) => {
        const moving = dragging.current;
        const item = node(key);
        if (!moving || !item) return;
        event.preventDefault();
        const over = above(event);
        if (accepts(key, over)) dropOn(moving.ids, item, over);
        finishDrag();
      },
    };
  }, [documentId, host, setSelection, setHidden, setGroupScope]);

  const deleteLayers = (ids: readonly string[]) => {
    setMenu(null);
    if (!documentId) return;
    // 选中的里有骑缝章的分片时先问用户，别的照常删
    requestDelete(editorStore, documentId, ids, host?.documentEditor(documentId));
  };

  const explodeLayer = (id: string) => {
    setMenu(null);
    if (!documentId) return;
    // 正在编辑的文字先交掉，和别的修改一样
    canvasRegistry.get(documentId)?.commitTextEdit();
    explodeForm(editorStore, documentId, id, editor);
  };

  const editImage = (id: string, command: CommandId) => {
    setMenu(null);
    if (!documentId) return;
    // 菜单开着时选区可能变过：照点的那一行
    setSelection(documentId, [id]);
    commands?.run(command);
  };

  const exportLayers = () => {
    setMenu(null);
    if (!documentId || !exportable) return;
    const { page, ids } = exportable;
    openExportImages(editorStore, { documentId, kind: 'objects', page, ids });
  };

  /** 对菜单对着的对象做一件事。 */
  const onTarget = (action: (documentId: string) => void) => {
    setMenu(null);
    if (!documentId) return;
    // 正在编辑的文字先交掉，和别的修改一样
    canvasRegistry.get(documentId)?.commitTextEdit();
    action(documentId);
  };

  /** 菜单里编组、取消编组、锁定、改名几项 */
  const groupItems = () => {
    if (!doc || !page || !menuNode) return null;
    const group = groupBlocked(doc, target, editor);
    const ungroup = ungroupBlocked(doc, target, editor);
    const own = metaTarget(menuNode, page.index);
    const lock = lockState(doc, own, editor);
    const renameReason = renameBlocked(doc, own, editor);
    const picked = nodeIds(menuNode).every((id) => selection.has(id));
    // 锁定时对选中的全部（整组的锁组），解锁只对点的这一行
    const locks = !lock.locked && picked ? selectionTargets(doc, target) : [own];
    return (
      <>
        <ContextMenuItem
          label={t.menuItems.group}
          disabled={group !== null}
          title={group ?? undefined}
          onSelect={() => onTarget((id) => groupSelection(editorStore, id, target, editor))}
        />
        <ContextMenuItem
          label={t.menuItems.ungroup}
          disabled={ungroup !== null}
          title={ungroup ?? undefined}
          onSelect={() => onTarget((id) => ungroupSelection(editorStore, id, target, editor))}
        />
        <ContextMenuItem
          label={lock.locked ? t.layers.unlock : t.layers.lockLayer}
          disabled={lock.blocked !== undefined}
          title={lock.blocked ?? (lock.sessionOnly ? t.layers.sessionOnly : undefined)}
          onSelect={() => onTarget((id) => setLocked(editorStore, id, locks, !lock.locked, editor))}
        />
        <ContextMenuItem
          label={t.layers.rename}
          disabled={renameReason !== null}
          title={renameReason ?? undefined}
          onSelect={() => {
            setMenu(null);
            rowActions.startRename(menuNode.key);
          }}
        />
      </>
    );
  };

  /**
   * 用键盘走到行上时：上下键在行之间走，左右键收起、展开编组或回到组行，F2 改名。鼠标点过的行不接方向键，树里没有
   * 事可做的左右键也不接，这两样照旧微移选中的对象。
   */
  const onTreeKeyDown = (event: KeyboardEvent<HTMLUListElement>) => {
    const from = event.target;
    if (!(from instanceof HTMLElement) || from instanceof HTMLInputElement) return;
    if (event.ctrlKey || event.altKey || event.metaKey) return;
    if (event.key === 'Tab') {
      clicked.current = false;
      return;
    }
    const items = Array.from(event.currentTarget.children);
    const at = items.indexOf(from.closest('li')!);
    const row = rows[at];
    if (!row) return;
    if (event.key === 'F2') {
      event.preventDefault();
      rowActions.startRename(row.node.key);
      return;
    }
    if (event.shiftKey || clicked.current) return;
    let next = at;
    switch (event.key) {
      case 'ArrowDown':
        next = Math.min(rows.length - 1, at + 1);
        break;
      case 'ArrowUp':
        next = Math.max(0, at - 1);
        break;
      case 'Home':
        next = 0;
        break;
      case 'End':
        next = rows.length - 1;
        break;
      case 'ArrowRight':
        if (row.node.kind !== 'group') return;
        if (!row.expanded) rowActions.toggle(row.node.key, true);
        else next = Math.min(rows.length - 1, at + 1);
        break;
      case 'ArrowLeft':
        if (row.node.kind === 'group' && row.expanded) {
          rowActions.toggle(row.node.key, false);
          break;
        }
        if (nodeDepth(row.node) === 0) return;
        for (let i = at - 1; i >= 0; i--) {
          if (nodeDepth(rows[i]!.node) < nodeDepth(row.node)) {
            next = i;
            break;
          }
        }
        break;
      default:
        return;
    }
    // 方向键在树里走，不再当微移
    event.preventDefault();
    event.stopPropagation();
    if (next !== at) items[next]?.querySelector<HTMLElement>('.mg-layer')?.focus();
  };

  const marker = (key: string) =>
    drop?.key === key ? (drop.above ? 'mg-drop-above' : 'mg-drop-below') : '';
  const editing = (key: string) => renaming?.documentId === documentId && renaming?.key === key;

  return (
    <PanelFrame
      className="mg-layers-panel"
      toolbar={
        <>
          <PanelSearch
            placeholder={t.layers.filterPlaceholder}
            value={filter}
            onChange={setFilter}
          />
          <IconButton
            icon="trash"
            label={t.layers.deleteSelection}
            small
            disabled={!canDeleteSelection}
            onClick={() => {
              if (canDeleteSelection) deleteLayers(toDelete);
            }}
          />
        </>
      }
    >
      {doc && page ? (
        <>
          <div className="mg-layer-page">
            <span>{format(t.layers.pageRow, { n: page.index + 1 })}</span>
            <span className="mg-layer-count">
              {format(t.layers.objectCount, { n: listed.length })}
            </span>
          </div>
          <ul
            ref={list}
            className="mg-layers"
            role="tree"
            aria-label={t.panels.layers}
            aria-multiselectable="true"
            onKeyDown={onTreeKeyDown}
            onPointerDown={() => {
              clicked.current = true;
            }}
            onBlur={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget)) clicked.current = false;
            }}
          >
            {rows.map(({ node, expanded }, at) => {
              const fact = facts[at]!;
              const { lock } = fact;
              const common = {
                rowKey: node.key,
                depth: nodeDepth(node),
                draggable,
                marker: marker(node.key),
                editing: editing(node.key),
                actions: rowActions,
              };
              if (node.kind === 'object') {
                const { object } = node;
                return (
                  <ObjectRow
                    key={node.key}
                    {...common}
                    type={object.type}
                    label={fact.label}
                    selected={selection.has(object.id)}
                    hidden={hidden.has(object.id)}
                    locked={lock.locked}
                    lockBlocked={lock.blocked ?? ''}
                    sessionOnly={lock.sessionOnly}
                    spacer={spacer}
                    backdrop={object.backdrop === true}
                    problem={fact.problem}
                    checkNote={checkMarks.get(object.id)?.note ?? ''}
                    checkError={checkMarks.get(object.id)?.error ?? false}
                    modified={object.component?.modified === true}
                  />
                );
              }
              return (
                <GroupRow
                  key={node.key}
                  {...common}
                  label={fact.label}
                  selected={node.members.every((object) => selection.has(object.id))}
                  hidden={node.members.every((object) => hidden.has(object.id))}
                  locked={lock.locked}
                  lockBlocked={lock.blocked ?? ''}
                  sessionOnly={lock.sessionOnly}
                  draggable={draggable && !fact.stuck}
                  count={node.members.length}
                  expanded={expanded}
                />
              );
            })}
          </ul>
          {query && rows.length === 0 ? <p className="mg-empty">{t.layers.noMatch}</p> : null}
        </>
      ) : (
        <p className="mg-empty">{t.documents.none}</p>
      )}
      {shownMenu && menuNode ? (
        <ContextMenu
          x={shownMenu.x}
          y={shownMenu.y}
          label={rowLabel(menuNode)}
          opener={shownMenu.opener}
          className="mg-layer-context-menu"
          onClose={() => setMenu(null)}
        >
          <ContextMenuItem
            label={t.menuItems.cut}
            disabled={cutReason !== null}
            title={cutReason || undefined}
            onSelect={() =>
              onTarget((id) => cutObjects(editorStore, id, target, editor, writeSystemClipboard))
            }
          />
          <ContextMenuItem
            label={t.menuItems.copy}
            disabled={copyReason !== null}
            title={copyReason || undefined}
            onSelect={() =>
              onTarget((id) => copyObjects(editorStore, id, target, editor, writeSystemClipboard))
            }
          />
          <ContextMenuItem
            label={t.menuItems.paste}
            disabled={!commands || !editor?.pasteObjects || pasteReason !== null}
            title={pasteReason ?? undefined}
            onSelect={() => {
              setMenu(null);
              commands?.run('edit.paste');
            }}
          />
          <ContextMenuItem
            icon="trash"
            label={t.menuItems.delete}
            disabled={!canDelete}
            onSelect={() => deleteLayers(target)}
          />
          {groupItems()}
          <ContextMenuItem
            label={t.menuItems.explodeForm}
            disabled={!canExplode}
            title={modifyBlocked ?? undefined}
            onSelect={() => explodeLayer(target[0]!)}
          />
          {regenerate === null ? null : (
            <ContextMenuItem
              label={t.menuItems.regenerateComponent}
              disabled={regenerate !== ''}
              title={regenerate || undefined}
              onSelect={() =>
                onTarget((id) => regenerateComponent(editorStore, id, target[0]!, editor))
              }
            />
          )}
          {dissolve === null ? null : (
            <ContextMenuItem
              label={t.menuItems.dissolve}
              disabled={dissolve !== ''}
              title={dissolve || undefined}
              onSelect={() => onTarget((id) => dissolveComponents(editorStore, id, target, editor))}
            />
          )}
          {menuImage ? (
            <>
              <ContextMenuItem
                label={t.menuItems.cropImage}
                disabled={!canEditMenuImage}
                title={modifyBlocked ?? undefined}
                onSelect={() => editImage(menuImage.id, 'object.cropImage')}
              />
              <ContextMenuItem
                label={t.menuItems.replaceImage}
                disabled={!canEditMenuImage}
                title={modifyBlocked ?? undefined}
                onSelect={() => editImage(menuImage.id, 'object.replaceImage')}
              />
              <ContextMenuItem
                label={t.menuItems.exportOriginal}
                disabled={originalBlocked !== null || commands === null}
                title={originalBlocked ?? exportOriginalNote(menuImage)}
                onSelect={() => editImage(menuImage.id, 'object.exportOriginal')}
              />
            </>
          ) : null}
          <ContextMenuItem
            label={t.menuItems.exportImages}
            disabled={!exportable}
            onSelect={exportLayers}
          />
          <ContextMenuItem
            label={t.menuItems.clipWithShape}
            disabled={!menuClip?.ok}
            title={menuClip && !menuClip.ok ? menuClip.reason : undefined}
            onSelect={() => onTarget((id) => clipWithShape(editorStore, id, target, editor))}
          />
          <ContextMenuItem
            label={t.menuItems.releaseClip}
            disabled={!menuRelease?.ok}
            title={menuRelease && !menuRelease.ok ? menuRelease.reason : undefined}
            onSelect={() => onTarget((id) => releaseClip(editorStore, id, target, editor))}
          />
        </ContextMenu>
      ) : null}
    </PanelFrame>
  );
}
