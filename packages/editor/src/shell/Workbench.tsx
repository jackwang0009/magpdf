import { useCallback, useEffect, useRef, useState } from 'react';
import { DockviewReact } from 'dockview-react';
import type { DockviewApi, DockviewReadyEvent, IDockviewPanelProps } from 'dockview-react';
import 'dockview-react/dist/styles/dockview.css';
import './shell.css';
import { editorStore } from '../store/editorStore';
import type { EditorStore } from '../store/editorStore';
import { TileCanvas } from '../canvas/TileCanvas';
import { DocumentBanner } from './DocumentBanner';
import { DocumentTab, DocumentsWatermark } from './DocumentTab';
import { useEditorHost } from './editorHost';
import { CharacterPanel } from './panels/CharacterPanel';
import { ColorPanel } from './panels/ColorPanel';
import { ComponentsPanel, ComponentStrip } from './panels/ComponentsPanel';
import { FillPanel } from './panels/FillPanel';
import { FontsPanel } from './panels/FontsPanel';
import { InfoPanel } from './panels/InfoPanel';
import { LayersPanel } from './panels/LayersPanel';
import { NavigatorPanel } from './panels/NavigatorPanel';
import { PagesPanel } from './panels/PagesPanel';
import { ParagraphPanel } from './panels/ParagraphPanel';
import { CollapsedStrip, HistoryPanel } from './panels/PlaceholderPanels';
import { useShellCommands } from './shellContext';
import { PropertiesPanel } from './panels/PropertiesPanel';
import { RecognitionPanel } from './panels/RecognitionPanel';
import {
  applyWorkspace,
  captureWorkspace,
  COMPONENTS_PANEL,
  DOC_PANEL_PREFIX,
  MAGPDF_THEME,
  resizeWorkspace,
  setPanelsHidden,
  sizeComponentsPanel,
  tidyEmptyGroups,
} from './workbenchState';
import { PANEL_IDS, RIGHT_BOTTOM_GROUP_ID, RIGHT_TOP_GROUP_ID } from '../workspace/workspaceTypes';
import type { PanelId, WorkspaceLayout } from '../workspace/workspaceTypes';
import { rightDockTopShare } from '../workspace/workspaces';

export interface WorkbenchProps {
  readonly store: EditorStore;
  readonly workspace: WorkspaceLayout;
  readonly onLayoutChange?: (layout: WorkspaceLayout) => void;
  readonly onReady?: (api: DockviewApi) => void;
}

/**
 * 文档面板：顶上是这份文档的提示条（有要说的才出现），下面是瓦片画布。宿主打开的文档，瓦片找宿主要、
 * 修改交给宿主；其余的（模拟文档）用模拟来源，修改直接落在 store 上。
 */
function CanvasPanel(props: IDockviewPanelProps<{ documentId: string }>) {
  const host = useEditorHost();
  const documentId = props.params.documentId;
  const provider = host?.tileProvider(documentId);
  const editor = host?.documentEditor(documentId);
  return (
    <div className="mg-doc-panel">
      <DocumentBanner documentId={documentId} />
      <TileCanvas
        documentId={documentId}
        store={editorStore}
        {...(provider ? { provider } : {})}
        {...(editor ? { editor } : {})}
      />
    </div>
  );
}

const COMPONENTS: Record<string, React.FunctionComponent<IDockviewPanelProps>> = {
  canvas: CanvasPanel as React.FunctionComponent<IDockviewPanelProps>,
  components: ComponentsPanel,
  fill: FillPanel,
  properties: PropertiesPanel,
  character: CharacterPanel,
  paragraph: ParagraphPanel,
  layers: LayersPanel,
  pages: PagesPanel,
  history: HistoryPanel,
  navigator: NavigatorPanel,
  swatches: ColorPanel,
  info: InfoPanel,
  recognition: RecognitionPanel,
  fonts: FontsPanel,
  strip: LeftStrip,
  'right-strip': RightStrip,
};

/** 组件图标条单独作为一个面板（`ComponentStrip` 在组件面板里也直接用，带点了哪个分类的回调） */
function LeftStrip() {
  return <ComponentStrip />;
}

/** 右侧图标条：点图标把面板浮到右侧（命令由 EditorShell 提供） */
function RightStrip() {
  const commands = useShellCommands();
  return <CollapsedStrip onOpen={(id) => commands.openPanel(id)} />;
}

const TAB_COMPONENTS = { 'doc-tab': DocumentTab };

/** “窗口”菜单打勾用：现在停靠着哪些工具面板。 */
function publishPanels(api: DockviewApi, store: EditorStore): void {
  store.getState().setOpenPanels(PANEL_IDS.filter((id) => api.getPanel(id) !== undefined));
}

/**
 * 工作台：dockview 外壳 + 文档面板同步。
 * 关闭标签时先同步 store；文档增删由 store 订阅驱动 dockview。
 */
export function Workbench({ store, workspace, onLayoutChange, onReady }: WorkbenchProps) {
  const apiRef = useRef<DockviewApi | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const [ready, setReady] = useState(false);
  const [panelSink] = useState(() => ({
    open: (_id: PanelId) => undefined,
  }));
  const workspaceRef = useRef(workspace);
  workspaceRef.current = workspace;
  // Dockview 可能先缩放面板，再通知工作台容器尺寸变化。这里记住缩放前的分隔比例。
  const rightDock = useRef<{ height: number; topShare: number | undefined }>({
    height: 0,
    topShare: undefined,
  });
  /** 正在重排布局。这期间文档面板被拿掉只是为了重建，不是用户关了文档。 */
  const rebuilding = useRef(false);

  const syncDocuments = useCallback(
    (api: DockviewApi) => {
      const state = store.getState();
      const wanted = new Set(state.documentOrder.map((id) => DOC_PANEL_PREFIX + id));
      for (const panel of [...api.panels]) {
        if (panel.id.startsWith(DOC_PANEL_PREFIX) && !wanted.has(panel.id)) api.removePanel(panel);
      }
      for (const id of state.documentOrder) {
        const doc = state.documents[id];
        if (!doc) continue;
        const panelId = DOC_PANEL_PREFIX + id;
        if (api.getPanel(panelId)) continue;
        api.addPanel({
          id: panelId,
          component: 'canvas',
          tabComponent: 'doc-tab',
          title: doc.snapshot.name,
          params: { documentId: id },
          position: { referenceGroup: 'documents', index: state.documentOrder.indexOf(id) },
        });
      }
      if (state.activeDocumentId)
        api.getPanel(DOC_PANEL_PREFIX + state.activeDocumentId)?.api.setActive();
    },
    [store],
  );

  const layoutAll = useCallback(
    (api: DockviewApi) => {
      const container = containerRef.current;
      const width = container?.clientWidth ?? 1440;
      const height = container?.clientHeight ?? 900;
      // 重排时文档面板先全部拿掉，再按 store 里的文档重新建。拿掉面板会触发下面的 onDidRemovePanel，
      // 那是给“用户关了标签页”用的；不拦住的话，切换一次工作区，打开的文档就全被关掉了。
      rebuilding.current = true;
      try {
        const topShare = applyWorkspace(api, workspaceRef.current, width, height);
        rightDock.current = { height: api.height, topShare };
        for (const panel of [...api.panels]) {
          if (panel.id.startsWith(DOC_PANEL_PREFIX)) api.removePanel(panel);
        }
      } finally {
        rebuilding.current = false;
      }
      syncDocuments(api);
      publishPanels(api, store);
    },
    [store, syncDocuments],
  );

  const handleReady = useCallback(
    (event: DockviewReadyEvent) => {
      const api = event.api;
      apiRef.current = api;
      layoutAll(api);
      void panelSink;
      setReady(true);
      onReady?.(api);
      api.onDidActivePanelChange((e) => {
        const id = e.panel?.id;
        if (id?.startsWith(DOC_PANEL_PREFIX))
          store.getState().activateDocument(id.slice(DOC_PANEL_PREFIX.length));
      });
      api.onDidAddPanel(() => {
        if (!rebuilding.current) publishPanels(api, store);
      });
      api.onDidRemovePanel((panel) => {
        if (rebuilding.current) return;
        publishPanels(api, store);
        // 组件面板关掉了就记成藏起来：“窗口 > 组件”、图标条、新建套打要展开它时放回左边
        if (panel.id === COMPONENTS_PANEL) store.getState().setComponentPanelMode('hidden');
        if (!panel.id.startsWith(DOC_PANEL_PREFIX)) return;
        const documentId = panel.id.slice(DOC_PANEL_PREFIX.length);
        if (store.getState().documents[documentId]) store.getState().closeDocument(documentId);
      });
    },
    [layoutAll, onReady, store, panelSink],
  );

  // 将组件面板状态和文档选区同步到停靠布局。
  useEffect(() => {
    if (!apiRef.current) return undefined;
    let scheduled = false;
    const unsubscribe = store.subscribe((state, prev) => {
      const api = apiRef.current;
      if (api && state.panelsHidden !== prev.panelsHidden) setPanelsHidden(api, state.panelsHidden);
      if (api && state.componentPanelMode !== prev.componentPanelMode) {
        // 收着全部面板时要改组件面板（比如新建套打后展开它）：先放出来
        if (state.panelsHidden) store.getState().togglePanelsHidden();
        sizeComponentsPanel(
          api,
          state.componentPanelMode,
          workspaceRef.current.sideWidths.components,
        );
      }
      if (
        state.documentOrder === prev.documentOrder &&
        state.activeDocumentId === prev.activeDocumentId
      )
        return;
      if (scheduled) return;
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        const api = apiRef.current;
        if (!api) return;
        syncDocuments(api);
        const active = store.getState().activeDocumentId;
        if (active) api.getPanel(DOC_PANEL_PREFIX + active)?.api.setActive();
      });
    });
    return unsubscribe;
  }, [ready, store, syncDocuments]);

  // 切换工作区：整体重排
  useEffect(() => {
    const api = apiRef.current;
    if (!api || !ready) return;
    layoutAll(api);
  }, [ready, workspace, layoutAll]);

  // 容器尺寸变化 → api.layout（关掉自动布局，文档区吸收变化）
  useEffect(() => {
    const container = containerRef.current;
    if (!container || typeof ResizeObserver === 'undefined') return undefined;
    let frame = 0;
    const observer = new ResizeObserver(() => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        const api = apiRef.current;
        if (!api) return;
        resizeWorkspace(
          api,
          container.clientWidth,
          container.clientHeight,
          rightDock.current.topShare,
        );
        rightDock.current.height = api.height;
      });
    });
    observer.observe(container);
    return () => {
      observer.disconnect();
      if (frame) cancelAnimationFrame(frame);
    };
  }, []);

  // 布局变化（拖分隔条、拖面板）后保存工作区
  const save = useCallback(() => {
    const api = apiRef.current;
    const state = store.getState();
    // 全部面板收着时不记：记下来的是收着的样子
    if (!api || state.panelsHidden) return;
    onLayoutChange?.(
      captureWorkspace(
        api,
        workspaceRef.current.id,
        state.componentPanelMode,
        state.collapsedPanels,
      ),
    );
  }, [store, onLayoutChange]);

  useEffect(() => {
    const api = apiRef.current;
    if (!api || !ready) return undefined;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const sub = api.onDidLayoutChange(({ reasons }) => {
      // 收起全部面板引起的变化不记（取布局还会让收起的组闪一下）
      if (store.getState().panelsHidden) return;
      // 面板关光了、拖走了的组：两侧的藏起来，另开的拆掉
      tidyEmptyGroups(api);
      // 右侧藏着一组时看不出上下的比例，留着原来记的
      const rightHidden = [RIGHT_TOP_GROUP_ID, RIGHT_BOTTOM_GROUP_ID].some(
        (id) => api.getGroup(id)?.api.isVisible === false,
      );
      if (
        !rightHidden &&
        api.height === rightDock.current.height &&
        (reasons.has('geometry') || reasons.has('structure'))
      ) {
        rightDock.current.topShare = rightDockTopShare(api.toJSON());
      }
      if (timer) clearTimeout(timer);
      timer = setTimeout(save, 500);
    });
    return () => {
      sub.dispose();
      if (timer) clearTimeout(timer);
    };
  }, [ready, save, store]);

  return (
    <div className="mg-workbench" ref={containerRef}>
      <DockviewReact
        className="mg-dockview"
        components={COMPONENTS}
        tabComponents={TAB_COMPONENTS}
        watermarkComponent={DocumentsWatermark}
        onReady={handleReady}
        theme={MAGPDF_THEME}
        disableAutoResizing
        proportionalLayout={false}
        closeEmptyGroups={false}
        singleTabMode="fullwidth"
      />
    </div>
  );
}
