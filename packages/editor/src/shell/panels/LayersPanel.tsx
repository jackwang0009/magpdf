import { OBJECT_NAME_MAX_CHARS } from '@magpdf/protocol';
import { Icon, IconButton } from '@magpdf/ui';
import type { IconName } from '@magpdf/ui';
import { memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { DragEvent, KeyboardEvent, MouseEvent, ReactNode } from 'react';
import { canvasRegistry } from '../../canvas/canvasController';
import { annotLabel, annotsTopDown } from '../../document/annots';
import { format, t } from '../../i18n';
import {
  annotDeleteBlocked,
  pageAnnots,
  pickAnnot,
  requestAnnotDelete,
  selectedAnnots,
} from '../../store/annots';
import { clipWithShape, planClip, planRelease, releaseClip } from '../../store/clipEdit';
import { copyBlocked, copyObjects, cutBlocked, cutObjects } from '../../store/clipboard';
import { activeDocument, editorStore, useEditorStore } from '../../store/editorStore';
import { deleteBlocked, requestDelete } from '../../store/deleteRequest';
import {
  exportOriginalBlocked,
  exportOriginalNote,
  originalsAvailable,
} from '../../store/exportOriginal';
import {
  exportableSelection,
  exportSelectionBlocked,
  openExportImages,
} from '../../store/exportSelection';
import { dissolveComponents, dissolveOffer } from '../../store/dissolve';
import { regenerateComponent, regenerateOffer } from '../../store/regenerate';
import { explodeBlocked, explodeForm } from '../../store/formExplode';
import {
  combinedLockState,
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
import { editImageBlocked, isImageObject } from '../../store/imageEdit';
import { noPrintOffer, toggleNoPrint } from '../../store/noPrint';
import { barcodeMarks, objectMark } from '../../store/objectMarks';
import type { MarkKind } from '../../store/objectMarks';
import { addBlockedByPage, documentRestriction } from '../../store/pageAccess';
import { orSelectFirst, unsupportedUnless } from '../../store/unavailable';
import type { MetaTarget } from '../../document/documentEditor';
import { expandToUnits } from '../../document/groups';
import { groupLabel, layerLabel } from '../../document/objectLabel';
import { overflowText } from '../../document/textBox';
import type { ObjectType, PageObject } from '../../document/types';
import { commandTitle } from '../commandHint';
import { useEditorHost } from '../editorHost';
import { ShellContext } from '../shellContext';
import { useTextNames } from '../textNames';
import type { TextNameOf } from '../textNames';
import { ANNOT_GROUP_KEY, ANNOT_ROW_PREFIX, AnnotRows, annotRowKey } from './AnnotRows';
import { writeSystemClipboard } from '../systemClipboard';
import type { CommandId } from '../../tools/shortcuts';
import { keyHint } from '../../tools/userShortcuts';
import { ContextMenu, ContextMenuItem, ContextSubmenu } from './ContextMenu';
import {
  firstLine,
  indexTree,
  layerTree,
  nodeDepth,
  nodeIds,
  openByDefault,
  openId,
  parentKey,
  revealTarget,
  treeRows,
} from './layerTree';
import type { BundleNode, ContainerNode, LayerNode } from './layerTree';
import { dropPlan, dropPosition } from './layerDrop';
import type { DragPayload, DropPlan, DropPosition } from './layerDrop';
import { objectTypeIcons } from './objectTypeIcons';
import { PanelFrame, PanelSearch } from './PanelFrame';
import { usePanelVisible } from './usePanelVisible';
import type { PanelVisibility } from './usePanelVisible';

/** 拖动图层时 dataTransfer 里的类型：只认自己拖出来的，别的东西拖进来不理。 */
const LAYER_DRAG_TYPE = 'application/x-magpdf-layers';

/** 拖到哪一行的哪个位置。 */
interface DropTarget {
  readonly key: string;
  readonly at: DropPosition;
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
  /** 自动收起来的行（图层、段落）：拖不动，悬停说为什么；别的行是空串 */
  readonly autoNote: string;
  /** 拖着的东西要放在这一行的上面、下面、里面时的提示线的类名，没有就是空串 */
  readonly marker: string;
  readonly editing: boolean;
  readonly actions: RowActions;
}

interface ObjectRowProps extends RowProps {
  readonly type: ObjectType;
  /** 这一页有编组时名字前留出折叠箭头的位置，和组行对齐 */
  readonly spacer: boolean;
  /** 打印时不输出（套打底图、设为不打印的）：后面带“不打印”的小标签 */
  readonly noPrint: boolean;
  /** 框里的字放不下时说的话（名字标红），没有就是空串 */
  readonly problem: string;
  /** 行末尾画哪个记号（《交互设计》4.3），不用画是空串；说明见 `markNote` */
  readonly markKind: MarkKind | '';
  /** 要提醒的几样事的说明（悬停和读屏），没有是空串 */
  readonly markNote: string;
}

interface ContainerRowProps extends RowProps {
  /** 组里、图层里、段落里几个对象 */
  readonly count: number;
  readonly expanded: boolean;
  readonly icon: IconName;
  /** 里面的对象全是打印时不输出的 */
  readonly noPrint: boolean;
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
 * 改名的输入框：回车或失焦提交，Esc 放弃；没改过名字的也当放弃（打开以后行上的名字可能换了，比如文字内容刚读到）。
 * 打开时全选。
 */
function RenameInput({
  initial,
  onDone,
}: {
  readonly initial: string;
  readonly onDone: (value: string | null, refocus: boolean) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  /** 打开时的名字 */
  const opened = useRef(initial);
  /** 回车、Esc 以后输入框撤掉时还会失焦一次，只交一次 */
  const done = useRef(false);
  const finish = (value: string | null, refocus: boolean) => {
    if (done.current) return;
    done.current = true;
    onDone(value === opened.current ? null : value, refocus);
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
  const { rowKey, label, selected, hidden, locked, draggable, autoNote, editing, actions } = row;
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
      title={autoNote || undefined}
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
  const { type, label, spacer, hidden, noPrint, problem, markKind, markNote } = props;
  // 名字占满了整行，悬停看到的是它的提示：字段放不下、条码有问题、组件太新或被改过、藏着的在这里写明
  const notes = [markNote, hidden ? t.layers.hidden : null].filter(Boolean).join('；');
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
        {noPrint ? <span className="mg-layer-badge">{t.overlay.noPrint}</span> : null}
        {markKind !== '' ? <RowMark kind={markKind} note={markNote} /> : null}
      </RowMain>
    </RowItem>
  );
});

/**
 * 行末尾的记号（只画最重的一个），读屏软件读 `note`。太新的组件画小锁，用提醒色，和行前面“锁定”开关的锁分得开。
 */
function RowMark({ kind, note }: { readonly kind: MarkKind; readonly note: string }) {
  switch (kind) {
    case 'error':
      return <span className="mg-layer-mark mg-bad" role="img" aria-label={note} title={note} />;
    case 'warning':
      return <Icon name="warning" size={12} title={note} className="mg-layer-mark mg-warn" />;
    case 'tooNew':
      return <Icon name="lock" size={12} title={note} className="mg-layer-mark mg-too-new" />;
    case 'modified':
      return (
        <Icon name="exclamation" size={12} title={note} className="mg-layer-mark mg-modified" />
      );
  }
}

/**
 * 能展开的行（编组、图层、段落）：开关对里面全部；折叠箭头、名字、里面几个对象。
 */
const ContainerRow = memo(function ContainerRow(props: ContainerRowProps) {
  const { rowKey, label, count, expanded, hidden, noPrint, autoNote, icon, actions } = props;
  const notes = [hidden ? t.layers.hidden : null, autoNote || null].filter(Boolean).join('；');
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
      <RowMain row={props} icon={icon}>
        <span className="mg-layer-name" title={notes ? `${label}（${notes}）` : label}>
          {label}
        </span>
        {noPrint ? <span className="mg-layer-badge">{t.overlay.noPrint}</span> : null}
        <span className="mg-layer-count">{format(t.layers.objectCount, { n: count })}</span>
      </RowMain>
    </RowItem>
  );
});

/** 打印时不输出的对象：套打底图，设为不打印的。名字后面带小标签，筛选“不打印”找得到。 */
function printsNot(object: PageObject): boolean {
  return object.backdrop === true || object.noPrint === true;
}

/** 一行在这份文档里指的目标：一个对象、一组，或者自动收起来的那几个对象。 */
function metaTarget(node: LayerNode, page: number): MetaTarget {
  if (node.kind === 'object') return { ids: [node.object.id] };
  if (node.kind === 'group') return { group: { page, id: node.info.id } };
  return { ids: nodeIds(node) };
}

/** 行上的名字。段落行的名字是第一行的字（`textOf` 读到的），读不到时写“文字段落”。 */
function rowLabel(node: LayerNode, textOf: TextNameOf): string {
  switch (node.kind) {
    case 'object':
      return layerLabel(node.object, textOf(node.object));
    case 'group':
      return groupLabel(node.info);
    case 'layer':
      return node.layer;
    case 'paragraph':
      return textOf(firstLine(node)) || t.layers.paragraph;
  }
}

/**
 * 筛选对不对得上一个对象：行上的名字、文字内容（起了别的名字的按内容也找得到）、种类，“不打印”（`noPrint` 为真时）。
 */
function objectMatches(
  object: PageObject,
  query: string,
  textOf: TextNameOf | null,
  noPrint: boolean,
): boolean {
  const text = textOf?.(object);
  return (
    layerLabel(object, text).toLowerCase().includes(query) ||
    (text?.toLowerCase().includes(query) ?? false) ||
    t.objectTypes[object.type].includes(query) ||
    (noPrint && printsNot(object))
  );
}

/** 自动收起来的行的图标：图层、几行字。 */
const bundleIcons: Readonly<Record<BundleNode['kind'], IconName>> = {
  layer: 'pdfLayer',
  paragraph: 'textAlignLeft',
};

/** 展开状态按文档和行记。 */
function openKey(documentId: string | undefined, row: string): string {
  return `${documentId}:${row}`;
}

function sameIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, i) => id === b[i]);
}

/**
 * 图层面板：按页列出对象（顶层在上），点选与画布选区同步；编组收成一行，可以展开；不在编组里的对象，同一个 PDF 图层的、
 * 排成一段的文字也各收成一行（见 `layerTree`）。文字行的名字是它的文字内容（见 `shell/textNames`）。按名字、文字
 * 内容、种类、图层名或“不打印”筛选；拖动一行（或选中的几行）放到同一层别的行的上面或下面，调整层级。只能叠加内容的页、筛选的时候不能拖。每一行前面是“显示”“锁定”
 * 两个开关：隐藏只在本次会话有效（方案 4.3），锁定尽量存进文件（见 `store/grouping`）。双击名字改名。当前页有批注、
 * 表单域时最上面多一组“批注和表单域”（见 `AnnotRows`）。
 *
 * 一页的对象可以有几千个，所以做了三件事：每一行是 `memo` 过的 [`ObjectRow`]、[`ContainerRow`]，列表重画时没变的行
 * 不重画；收起的行里面的不生成；样式表里让屏外的行不排版、不绘制（`shell.css` 里的 `.mg-layers > li`）。
 */
export function LayersPanel({ api }: { readonly api?: PanelVisibility }) {
  const visible = usePanelVisible(api);
  const doc = useEditorStore(activeDocument);
  const setSelection = useEditorStore((s) => s.setSelection);
  const setHidden = useEditorStore((s) => s.setHidden);
  const setGroupScope = useEditorStore((s) => s.setGroupScope);
  const shortcuts = useEditorStore((s) => s.shortcutMap);
  /** 现在的快捷键，写在右键菜单项的右边 */
  const keyOf = (id: CommandId) => keyHint(shortcuts, id, '{key}') || undefined;
  const host = useEditorHost();
  const [filter, setFilter] = useState('');
  /** 拖着的对象；没在拖时为 null。行上没有东西要跟着它变，所以不放进 state，免得一开始拖就重画整个列表 */
  const dragging = useRef<DragPayload | null>(null);
  const [drop, setDrop] = useState<DropTarget | null>(null);
  const [menu, setMenu] = useState<LayerMenu | null>(null);
  /** 点过展开、收起的行（没点过的按默认：图层行展开，编组、段落收着） */
  const [open, setOpen] = useState<ReadonlyMap<string, boolean>>(() => new Map());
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
  const textOf = useTextNames(doc, page, editor, visible);
  // 筛选时名字读到了要重算列出哪些行；不筛选时只重画名字变了的行
  const searchNames = query ? textOf : null;
  const isOpen = useMemo(
    () => (node: ContainerNode) =>
      open.get(openKey(documentId, openId(node))) ?? openByDefault(node),
    [open, documentId],
  );
  // 筛选的字是“不打印”这个小标签里的一段
  const wantsNoPrint = query !== '' && t.overlay.noPrint.includes(query);
  const rows = useMemo(() => {
    if (!searchNames) return treeRows(tree, isOpen, null);
    return treeRows(tree, isOpen, (node) =>
      node.kind === 'object'
        ? objectMatches(node.object, query, searchNames, wantsNoPrint)
        : rowLabel(node, searchNames).toLowerCase().includes(query) ||
          (wantsNoPrint && node.members.every(printsNot)),
    );
  }, [tree, isOpen, query, searchNames, wantsNoPrint]);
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
          label: layerLabel(object, textOf(object)),
          lock: objectLockState({ permissions }, { page, object }, session, engine),
          problem: object.component?.box?.overflow ? overflowText(object) : '',
          stuck: false,
        };
      }
      const members = node.members.map((object) => ({ page, object }));
      if (node.kind !== 'group') {
        return {
          label: node.layer,
          lock: combinedLockState(
            members.map((each) => objectLockState({ permissions }, each, session, engine)),
          ),
          problem: '',
          stuck: true,
        };
      }
      return {
        label: groupLabel(node.info),
        lock: groupLockState({ permissions }, members, node.info.id, session, engine),
        problem: '',
        // 组里有锁定的就不能拖着整组换层次
        stuck: node.members.some((object) => object.locked || session.has(object.id)),
      };
    });
  }, [rows, page, sessionLocks, engine, permissions, textOf]);
  /** 做事的时候要查的树 */
  const latestNodes = useRef(nodes);
  const latestTree = useRef(tree);
  const latestText = useRef(textOf);
  useLayoutEffect(() => {
    latestNodes.current = nodes;
    latestTree.current = tree;
    latestText.current = textOf;
  });
  // 作者用权限密码不许修改时拖不动（删除、剪切、复制、粘贴、导出点了弹密码框，别的菜单项灰着、写原因）
  const draggable = Boolean(
    page && !page.overlayOnly && !query && documentRestriction(doc, 'modify') === null,
  );
  const selection = new Set(doc?.selection ?? []);
  // 批注和表单域：当前页的，从上到下；筛选时按行上的名字找
  const annots = pageNumber === undefined ? undefined : pageAnnots(doc, pageNumber);
  const annotRows = useMemo(
    () =>
      annotsTopDown(annots ?? []).filter(
        (annot) => !query || annotLabel(annot).toLowerCase().includes(query),
      ),
    [annots, query],
  );
  const annotsOpen = open.get(openKey(documentId, ANNOT_GROUP_KEY)) ?? true;
  /** 列表最前面批注那一组占几行 */
  const annotItems = annotRows.length === 0 ? 0 : 1 + (annotsOpen ? annotRows.length : 0);
  const picked = selectedAnnots(doc);
  const chosenHere = picked && picked.page === pageNumber ? picked.annots : null;
  const chosenIds = new Set((chosenHere ?? []).map((annot) => annot.id));
  /** 工具栏的删除删的批注：这一页上选中、列出来的 */
  const annotsToDelete = annotRows.filter((annot) => chosenIds.has(annot.id));
  const spacer = tree.some((node) => node.kind !== 'object');
  const hidden = new Set(doc?.hidden ?? []);
  /** 列表里列出的对象，从上到下（收起的行里的也算） */
  const listed = useMemo(() => {
    // 名字对得上的段落行里的对象也算
    const inParagraph = new Set<string>();
    if (searchNames) {
      for (const node of nodes.values()) {
        if (node.kind !== 'paragraph') continue;
        if (!rowLabel(node, searchNames).toLowerCase().includes(query)) continue;
        for (const id of nodeIds(node)) inParagraph.add(id);
      }
    }
    return [...(objects ?? [])]
      .reverse()
      .filter(
        (object) =>
          !query ||
          inParagraph.has(object.id) ||
          objectMatches(object, query, searchNames, wantsNoPrint) ||
          (object.groups?.some((group) => groupLabel(group).toLowerCase().includes(query)) ??
            (object.layer?.toLowerCase().includes(query) || false)),
      );
  }, [objects, nodes, query, searchNames, wantsNoPrint]);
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
  /** 和编辑菜单、画布右键菜单的“删除”同一套条件（见 `store/deleteRequest`、`store/annots`） */
  const deleteSelectionReason = !doc
    ? t.unavailable.noDocument
    : annotsToDelete.length > 0
      ? annotDeleteBlocked(doc)
      : orSelectFirst(deleteBlocked(doc, toDelete));

  const menuNode = menu && menu.documentId === documentId ? nodes.get(menu.key) : undefined;
  const shownMenu = menuNode ? menu : null;
  // 批注行上的右键菜单只有“删除”
  const annotMenu =
    menu && menu.documentId === documentId && menu.key.startsWith(ANNOT_ROW_PREFIX) ? menu : null;
  // 右键菜单对着谁（和画布上一样）：点的这行选中着时是选中的全部，否则（选不中的行）只有它自己
  const target = !menuNode
    ? []
    : nodeIds(menuNode).every((id) => selection.has(id))
      ? (doc?.selection ?? [])
      : nodeIds(menuNode);
  // 只对着一个对象时菜单里才有图片那几项：对象行，或者只收着一个对象的图层行
  const menuObject =
    menuNode?.kind === 'object'
      ? menuNode.object
      : menuNode && menuNode.kind !== 'group' && menuNode.members.length === 1
        ? menuNode.members[0]
        : undefined;
  // 右键菜单里几项灰着的原因（见 store 里各个 `*Blocked`），null 是能做
  const commands = useContext(ShellContext);
  const deleteReason = menuNode ? orSelectFirst(deleteBlocked(doc, target)) : null;
  const cutReason = menuNode ? orSelectFirst(cutBlocked(doc, target, editor)) : null;
  const copyReason = menuNode ? orSelectFirst(copyBlocked(doc, target, editor)) : null;
  // 粘贴粘到当前页：那一页连添加都不行时灰着
  const pasteReason =
    menuNode && doc
      ? (addBlockedByPage(doc, doc.currentPage) ??
        unsupportedUnless(Boolean(commands && editor?.pasteObjects)))
      : null;
  const explodeReason = menuNode ? explodeBlocked(doc, target, editor) : null;
  // 解散组件：对着的里面有组件才有这一项
  const dissolve = menuNode ? dissolveOffer(doc, target, editor) : null;
  // 按参数重新生成：正好对着一个被别的软件改过的组件时才有
  const regenerate = menuNode ? regenerateOffer(doc, target) : null;
  // 只对着一张图时多三项：裁剪图片、替换图片、导出原图（套打底图没有）。交给外壳做，选文件框和裁剪对话框在那儿
  const menuImage =
    menuObject && target.length === 1 && isImageObject(menuObject) ? menuObject : null;
  const editImageReason = menuImage
    ? (editImageBlocked(doc, [menuImage.id], editor) ?? unsupportedUnless(commands !== null))
    : null;
  // 导出原图是只读的：锁定的、藏起来的图照样能导出
  const originalReason = menuImage
    ? (exportOriginalBlocked(doc, [menuImage.id], originalsAvailable(host, editor)) ??
      unsupportedUnless(commands !== null))
    : null;
  // 套打底图选不中，单独导出它只能从这里
  const exportable =
    menuNode && editor && host?.exportImages ? exportableSelection(doc, target) : null;
  const exportReason = menuNode
    ? (unsupportedUnless(Boolean(editor && host?.exportImages)) ??
      exportSelectionBlocked(doc, target))
    : null;
  const menuClip = menuNode ? planClip(doc, target, editor) : null;
  const menuRelease = menuNode ? planRelease(doc, target, editor) : null;

  useEffect(() => {
    setMenu(null);
    setRenaming(null);
  }, [documentId, pageNumber]);

  // 画布上（不是面板里）选中了收起来的行里的对象：展开到它那一行，滚到看得见
  const latestPage = useRef(page);
  useLayoutEffect(() => {
    latestPage.current = page;
  });
  const selected = doc?.selection;
  // 画布上选中批注：那一组展开，滚到看得见
  const revealAnnot = chosenHere?.[0]?.id;
  useEffect(() => {
    if (revealAnnot === undefined) return;
    const group = openKey(documentId, ANNOT_GROUP_KEY);
    setOpen((now) => (now.get(group) === false ? new Map(now).set(group, true) : now));
    setReveal({ key: annotRowKey(revealAnnot) });
  }, [documentId, pageNumber, revealAnnot]);
  useEffect(() => {
    const own = fromPanel.current;
    fromPanel.current = null;
    const current = latestPage.current;
    if (!current || !selected?.length || (own && sameIds(own, selected))) return;
    const found = revealTarget(current.objects, latestTree.current, selected);
    if (!found) return;
    setOpen((now) => {
      const keys = found.open.map((row) => openKey(documentId, row));
      // 图层行默认就展开着：没记过的也要记成展开（收起过的要打开）
      if (keys.every((key) => now.get(key) === true)) return now;
      return new Map([...now, ...keys.map((key) => [key, true] as const)]);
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
    /** 引擎能不能拖进、拖出编组：老引擎不能，只给同一层里拖；模拟文档由 store 做 */
    const canRegroup = () => {
      const editor = documentId ? host?.documentEditor(documentId) : undefined;
      if (!editor) return true;
      return editor.regroup !== undefined && (editor.canRegroup?.() ?? true);
    };
    /** 拖到这一行的这个位置会做什么；做不了是 null */
    const planFor = (event: DragEvent<HTMLLIElement>, key: string) => {
      const moving = dragging.current;
      const item = node(key);
      const { now, page } = latest();
      if (!moving || !item || !now || !page) return null;
      const rect = event.currentTarget.getBoundingClientRect();
      const regroup = canRegroup();
      const at = dropPosition(item, (event.clientY - rect.top) / rect.height, regroup);
      const plan = dropPlan(moving, item, at, {
        objects: page.objects,
        regroup,
        sessionLocked: now.locked,
      });
      return plan ? { at, plan, moving } : null;
    };
    const dropOn = (moving: ReadonlySet<string>, plan: DropPlan) => {
      const { page } = latest();
      if (!documentId || !page) return;
      const ids = page.objects.filter((object) => moving.has(object.id)).map((o) => o.id);
      const editor = host?.documentEditor(documentId);
      if (plan.kind === 'order') {
        const { index } = plan;
        if (editor) editor.reorder(ids, { index });
        else editorStore.getState().reorderObjects(documentId, ids, { index });
        return;
      }
      const { from, into, index } = plan;
      const move = { ids, from, into, index };
      if (editor) {
        editor.regroup?.(move, {
          failed: (message) => editorStore.getState().setStatusMessage(message, 'warning'),
        });
      } else {
        editorStore.getState().regroupObjects(documentId, move);
      }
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
        if (!item || item.kind === 'object') return;
        const id = openKey(documentId, openId(item));
        setOpen((now) => new Map(now).set(id, expand));
      },
      startRename: (key) => {
        const item = node(key);
        const { now, page } = latest();
        if (!documentId || !item || !now || !page) return;
        if (item.kind === 'layer' || item.kind === 'paragraph') {
          editorStore.getState().setStatusMessage(t.layers.autoRow, 'warning');
          return;
        }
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
        if (value === null || !documentId || !item || !page) return;
        if (value === rowLabel(item, latestText.current)) return;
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
        /** 拖着的组行的路径 */
        const groups = item.kind === 'group' ? [item.path] : [];
        if (together) {
          for (const other of latestNodes.current.values()) {
            if (parentKey(other) !== parent) continue;
            const members = nodeIds(other);
            if (!members.every((id) => current.has(id))) continue;
            for (const id of members) ids.add(id);
            if (other.kind === 'group' && other !== item) groups.push(other.path);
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
        const level = item.kind === 'group' ? item.path.slice(0, -1) : item.path;
        dragging.current = { ids, level, groups };
      },
      dragEnd: finishDrag,
      dragOver: (event, key) => {
        if (!dragging.current) return;
        const found = planFor(event, key);
        if (!found) {
          // 不拦默认行为：光标是“不能放”
          setDrop(null);
          return;
        }
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
        const { at } = found;
        setDrop((now) => (now?.key === key && now.at === at ? now : { key, at }));
      },
      drop: (event, key) => {
        if (!dragging.current) return;
        event.preventDefault();
        const found = planFor(event, key);
        if (found) dropOn(found.moving.ids, found.plan);
        finishDrag();
      },
    };
  }, [documentId, host, setSelection, setHidden, setGroupScope]);

  /** 删这一页上的这几个批注（和编辑菜单的“删除”同一个入口） */
  const deleteAnnots = (ids: readonly number[]) => {
    setMenu(null);
    if (!documentId || pageNumber === undefined) return;
    const target = { page: pageNumber, ids };
    requestAnnotDelete(editorStore, documentId, target, host?.documentEditor(documentId));
  };

  const openAnnotMenu = (event: MouseEvent<HTMLLIElement>, id: number) => {
    if (!documentId || pageNumber === undefined) return;
    event.preventDefault();
    // 点在没选中的行上改选它
    if (!chosenIds.has(id)) pickAnnot(editorStore, documentId, pageNumber, id, false);
    const opener = event.currentTarget.querySelector<HTMLButtonElement>('button.mg-layer');
    const row = event.currentTarget.getBoundingClientRect();
    const keyboard = event.clientX === 0 && event.clientY === 0;
    setMenu({
      documentId,
      key: annotRowKey(id),
      x: keyboard ? row.left : event.clientX,
      y: keyboard ? row.bottom : event.clientY,
      opener,
    });
  };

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

  /** 菜单里锁定、设为不打印、改名几项 */
  const metaItems = () => {
    if (!doc || !page || !menuNode) return null;
    const own = metaTarget(menuNode, page.index);
    const lock = lockState(doc, own, editor);
    const renameReason = renameBlocked(doc, own, editor);
    const print = noPrintOffer(doc, target, editor);
    const picked = nodeIds(menuNode).every((id) => selection.has(id));
    // 锁定时对选中的全部（整组的锁组），解锁只对点的这一行
    const locks = !lock.locked && picked ? selectionTargets(doc, target) : [own];
    // 图层行、段落行不是编组，改不了名
    const auto = menuNode.kind === 'layer' || menuNode.kind === 'paragraph';
    return (
      <>
        <ContextMenuItem
          label={lock.locked ? t.layers.unlock : t.layers.lockLayer}
          disabled={lock.blocked !== undefined}
          title={commandTitle(
            undefined,
            lock.blocked ?? (lock.sessionOnly ? t.layers.sessionOnly : null),
          )}
          onSelect={() => onTarget((id) => setLocked(editorStore, id, locks, !lock.locked, editor))}
        />
        <ContextMenuItem
          label={print.restore ? t.menuItems.restorePrint : t.menuItems.setNoPrint}
          shortcut={keyOf('object.togglePrint')}
          disabled={print.blocked !== null}
          title={commandTitle('object.togglePrint', print.blocked)}
          onSelect={() => onTarget((id) => toggleNoPrint(editorStore, id, target, editor))}
        />
        <ContextMenuItem
          label={t.layers.rename}
          disabled={auto || renameReason !== null}
          title={commandTitle(undefined, auto ? t.layers.autoRow : renameReason)}
          onSelect={() => {
            setMenu(null);
            rowActions.startRename(menuNode.key);
          }}
        />
      </>
    );
  };

  /** 菜单里编组、取消编组、拆开内容组和组件的几项 */
  const structureItems = () => {
    if (!doc || !menuNode) return null;
    const group = groupBlocked(doc, target, editor);
    const ungroup = ungroupBlocked(doc, target, editor);
    return (
      <>
        <ContextMenuItem
          label={t.menuItems.group}
          shortcut={keyOf('object.group')}
          disabled={group !== null}
          title={commandTitle('object.group', group)}
          onSelect={() => onTarget((id) => groupSelection(editorStore, id, target, editor))}
        />
        <ContextMenuItem
          label={t.menuItems.ungroup}
          shortcut={keyOf('object.ungroup')}
          disabled={ungroup !== null}
          title={commandTitle('object.ungroup', ungroup)}
          onSelect={() => onTarget((id) => ungroupSelection(editorStore, id, target, editor))}
        />
        <ContextMenuItem
          label={t.menuItems.explodeForm}
          shortcut={keyOf('object.explodeForm')}
          disabled={explodeReason !== null}
          title={commandTitle('object.explodeForm', explodeReason)}
          onSelect={() => explodeLayer(target[0]!)}
        />
        {regenerate === null ? null : (
          <ContextMenuItem
            label={t.menuItems.regenerateComponent}
            disabled={regenerate !== ''}
            title={commandTitle(undefined, regenerate)}
            onSelect={() =>
              onTarget((id) => regenerateComponent(editorStore, id, target[0]!, editor))
            }
          />
        )}
        {dissolve === null ? null : (
          <ContextMenuItem
            label={t.menuItems.dissolve}
            shortcut={keyOf('object.dissolve')}
            disabled={dissolve !== ''}
            title={commandTitle('object.dissolve', dissolve)}
            onSelect={() => onTarget((id) => dissolveComponents(editorStore, id, target, editor))}
          />
        )}
      </>
    );
  };

  const toggleAnnots = (expand: boolean) => {
    setOpen((now) => new Map(now).set(openKey(documentId, ANNOT_GROUP_KEY), expand));
  };

  /**
   * 用键盘走到行上时：上下键在行之间走，左右键收起、展开或回到上一层的行，F2 改名。鼠标点过的行不接方向键，树里没有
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
    // 最前面是批注那一组（组一行，展开时每个批注一行），后面才是对象的行
    const annot = at >= 0 && at < annotItems;
    const row = annot ? undefined : rows[at - annotItems];
    if (!annot && !row) return;
    if (event.key === 'F2') {
      if (!row) return;
      event.preventDefault();
      rowActions.startRename(row.node.key);
      return;
    }
    if (event.shiftKey || clicked.current) return;
    const last = annotItems + rows.length - 1;
    let next = at;
    switch (event.key) {
      case 'ArrowDown':
        next = Math.min(last, at + 1);
        break;
      case 'ArrowUp':
        next = Math.max(0, at - 1);
        break;
      case 'Home':
        next = 0;
        break;
      case 'End':
        next = last;
        break;
      case 'ArrowRight':
        if (!row) {
          if (at !== 0) return;
          if (!annotsOpen) toggleAnnots(true);
          else next = Math.min(last, at + 1);
          break;
        }
        if (row.node.kind === 'object') return;
        if (!row.expanded) rowActions.toggle(row.node.key, true);
        else next = Math.min(last, at + 1);
        break;
      case 'ArrowLeft':
        if (!row) {
          if (at !== 0) next = 0;
          else if (annotsOpen) toggleAnnots(false);
          else return;
          break;
        }
        if (row.node.kind !== 'object' && row.expanded) {
          rowActions.toggle(row.node.key, false);
          break;
        }
        if (nodeDepth(row.node) === 0) return;
        for (let i = at - annotItems - 1; i >= 0; i--) {
          if (nodeDepth(rows[i]!.node) < nodeDepth(row.node)) {
            next = i + annotItems;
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

  const marker = (key: string) => (drop?.key === key ? `mg-drop-${drop.at}` : '');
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
            disabled={deleteSelectionReason !== null}
            reason={deleteSelectionReason}
            onClick={() => {
              if (deleteSelectionReason !== null) return;
              if (annotsToDelete.length > 0) deleteAnnots(annotsToDelete.map((annot) => annot.id));
              else deleteLayers(toDelete);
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
            {annotRows.length > 0 && documentId && pageNumber !== undefined ? (
              <AnnotRows
                annots={annotRows}
                open={annotsOpen}
                chosen={chosenIds}
                onToggle={toggleAnnots}
                onPick={(id, extend) => pickAnnot(editorStore, documentId, pageNumber, id, extend)}
                onMenu={openAnnotMenu}
              />
            ) : null}
            {rows.map(({ node, expanded }, at) => {
              const fact = facts[at]!;
              const { lock } = fact;
              const common = {
                rowKey: node.key,
                depth: nodeDepth(node),
                draggable,
                autoNote: '',
                marker: marker(node.key),
                editing: editing(node.key),
                actions: rowActions,
              };
              if (node.kind === 'object') {
                const { object } = node;
                const found = objectMark(object, checkMarks.get(object.id));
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
                    spacer={spacer || annotItems > 0}
                    noPrint={printsNot(object)}
                    problem={fact.problem}
                    markKind={found?.kind ?? ''}
                    markNote={found?.note ?? ''}
                  />
                );
              }
              const auto = node.kind !== 'group';
              return (
                <ContainerRow
                  key={node.key}
                  {...common}
                  label={node.kind === 'paragraph' ? rowLabel(node, textOf) : fact.label}
                  selected={node.members.every((object) => selection.has(object.id))}
                  hidden={node.members.every((object) => hidden.has(object.id))}
                  locked={lock.locked}
                  lockBlocked={lock.blocked ?? ''}
                  sessionOnly={lock.sessionOnly}
                  draggable={draggable && !fact.stuck}
                  autoNote={auto ? t.layers.autoRow : ''}
                  count={node.members.length}
                  expanded={expanded}
                  icon={node.kind === 'group' ? 'layers' : bundleIcons[node.kind]}
                  noPrint={node.members.every(printsNot)}
                />
              );
            })}
          </ul>
          {query && rows.length === 0 && annotRows.length === 0 ? (
            <p className="mg-empty">{t.layers.noMatch}</p>
          ) : null}
        </>
      ) : (
        <p className="mg-empty">{t.documents.none}</p>
      )}
      {annotMenu ? (
        <ContextMenu
          x={annotMenu.x}
          y={annotMenu.y}
          label={t.annots.group}
          opener={annotMenu.opener}
          className="mg-layer-context-menu"
          onClose={() => setMenu(null)}
        >
          <ContextMenuItem
            icon="trash"
            label={t.menuItems.delete}
            shortcut={keyOf('edit.delete')}
            disabled={annotDeleteBlocked(doc) !== null}
            title={commandTitle('edit.delete', annotDeleteBlocked(doc))}
            onSelect={() => deleteAnnots(annotsToDelete.map((annot) => annot.id))}
          />
        </ContextMenu>
      ) : null}
      {shownMenu && menuNode ? (
        <ContextMenu
          x={shownMenu.x}
          y={shownMenu.y}
          label={rowLabel(menuNode, textOf)}
          opener={shownMenu.opener}
          className="mg-layer-context-menu"
          onClose={() => setMenu(null)}
        >
          <ContextMenuItem
            label={t.menuItems.cut}
            shortcut={keyOf('edit.cut')}
            disabled={cutReason !== null}
            title={commandTitle('edit.cut', cutReason)}
            onSelect={() =>
              onTarget((id) => cutObjects(editorStore, id, target, editor, writeSystemClipboard))
            }
          />
          <ContextMenuItem
            label={t.menuItems.copy}
            shortcut={keyOf('edit.copy')}
            disabled={copyReason !== null}
            title={commandTitle('edit.copy', copyReason)}
            onSelect={() =>
              onTarget((id) => copyObjects(editorStore, id, target, editor, writeSystemClipboard))
            }
          />
          <ContextMenuItem
            label={t.menuItems.paste}
            shortcut={keyOf('edit.paste')}
            disabled={pasteReason !== null}
            title={commandTitle('edit.paste', pasteReason)}
            onSelect={() => {
              setMenu(null);
              commands?.run('edit.paste');
            }}
          />
          <ContextMenuItem
            icon="trash"
            label={t.menuItems.delete}
            shortcut={keyOf('edit.delete')}
            disabled={deleteReason !== null}
            title={commandTitle('edit.delete', deleteReason)}
            onSelect={() => deleteLayers(target)}
          />
          <div className="mg-menu-sep" role="separator" />
          {metaItems()}
          <div className="mg-menu-sep" role="separator" />
          {structureItems()}
          <div className="mg-menu-sep" role="separator" />
          <ContextSubmenu label={t.menuItems.clipMenu}>
            <ContextMenuItem
              label={t.menuItems.clipWithShape}
              shortcut={keyOf('object.clipWithShape')}
              disabled={!menuClip?.ok}
              title={commandTitle(
                'object.clipWithShape',
                menuClip && !menuClip.ok ? menuClip.reason : null,
              )}
              onSelect={() => onTarget((id) => clipWithShape(editorStore, id, target, editor))}
            />
            <ContextMenuItem
              label={t.menuItems.releaseClip}
              shortcut={keyOf('object.releaseClip')}
              disabled={!menuRelease?.ok}
              title={commandTitle(
                'object.releaseClip',
                menuRelease && !menuRelease.ok ? menuRelease.reason : null,
              )}
              onSelect={() => onTarget((id) => releaseClip(editorStore, id, target, editor))}
            />
          </ContextSubmenu>
          <div className="mg-menu-sep" role="separator" />
          {menuImage ? (
            <>
              <ContextMenuItem
                label={t.menuItems.cropImage}
                shortcut={keyOf('object.cropImage')}
                disabled={editImageReason !== null}
                title={commandTitle('object.cropImage', editImageReason)}
                onSelect={() => editImage(menuImage.id, 'object.cropImage')}
              />
              <ContextMenuItem
                label={t.menuItems.replaceImage}
                shortcut={keyOf('object.replaceImage')}
                disabled={editImageReason !== null}
                title={commandTitle('object.replaceImage', editImageReason)}
                onSelect={() => editImage(menuImage.id, 'object.replaceImage')}
              />
              <ContextMenuItem
                label={t.menuItems.exportOriginal}
                shortcut={keyOf('object.exportOriginal')}
                disabled={originalReason !== null}
                title={commandTitle(
                  'object.exportOriginal',
                  originalReason ?? exportOriginalNote(menuImage),
                )}
                onSelect={() => editImage(menuImage.id, 'object.exportOriginal')}
              />
            </>
          ) : null}
          <ContextMenuItem
            label={t.menuItems.exportImages}
            shortcut={keyOf('object.exportImages')}
            disabled={exportReason !== null}
            title={commandTitle('object.exportImages', exportReason)}
            onSelect={exportLayers}
          />
        </ContextMenu>
      ) : null}
    </PanelFrame>
  );
}
