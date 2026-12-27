/**
 * 视觉规范常量，照抄方案 8.3；改规范时先改方案再改这里。
 * 其他包里的样式只能引用这里的值（直接 import，或通过 theme.ts 生成的 CSS 变量）。
 */

/**
 * 界面颜色 5 档（方案 8.3），由深到浅，偏好设置「常规」里选。四档深色是深底浅字，`light`（白）是浅底深字；
 * 底色、文字都是中性灰，`dark-2` 是默认。
 */
export const themeNames = ['dark-1', 'dark-2', 'dark-3', 'dark-4', 'light'] as const;
export type ThemeName = (typeof themeNames)[number];
export const DEFAULT_THEME: ThemeName = 'dark-2';

/**
 * 默认那一套（`dark-2`）的颜色。画在白纸上的标记（画布里的字段框、组件缩略图）固定用它，不跟着换档；
 * 界面本身的颜色按现在的档取（`themes`）。
 */
export const palette = {
  /** 外壳 */
  shell: '#2b2b2b',
  /** 面板 */
  panel: '#323232',
  /** 输入框 */
  input: '#1e1e1e',
  /** 画布外区域 */
  canvasBackdrop: '#1f1f1f',
  /** 主文字 */
  text: '#d6d6d6',
  /** 次文字 */
  textMuted: '#9a9a9a',
  /** 强调色：选中、焦点、选框 */
  accent: '#3d8ee6',
  /** 拿强调色写字时用（深色里浅的两档换成浅一点的蓝，“白”换成深一点的） */
  accentText: '#3d8ee6',

  // 以下是界面图源文件（docs/images/ui-main.html）里用到、但方案 8.3 的表还没有列出的派生色。
  // V12 报告建议把它们补进 8.3；在那之前这里是唯一出处，CSS 里不得再写字面量。
  /** 区块之间的分隔线（与输入框同色） */
  separator: '#1e1e1e',
  /** 控件边框、面板内的细线 */
  line: '#3e3e3e',
  /** 工具栏内的分隔线 */
  toolbarSeparator: '#474747',
  /** 悬停或按下的图标按钮背景 */
  controlActive: '#454545',
  /** 当前工具的背景 */
  toolActive: '#4a4a4a',
  /** 当前文档标签页的背景 */
  tabActive: '#3a3a3a',
  /** 组件面板网格单元的背景 */
  cellBackground: '#2a2a2a',
  /** 组件面板网格单元的边框 */
  cellBorder: '#3a3a3a',
  /** 标尺刻度 */
  rulerTick: '#686868',
  /** 校验通过 */
  success: '#6cc070',
  /** 参数不合法（组件参数的提示） */
  danger: '#e5534b',
  /** 提醒：黄字、黄边、黄底（深色几档和查找高亮同一个黄；“白”上换深一点的才看得清） */
  warning: '#f2c94c',
  /** 选框控制点的底色 */
  handleFill: '#ffffff',
  /** 色块外面的一圈：深色几档是白的，“白”上白圈看不见，换灰的 */
  swatchRing: '#ffffff',
  /** 写浅色字时编辑框换上的深底：深色几档和输入框一样，“白”上换成深色 */
  inkBackdrop: '#1e1e1e',
  /** 输入框里的占位提示。默认档沿用浏览器的灰（默认的样子不改），别的深色档浏览器的灰太暗，换成次文字色 */
  placeholder: '#757575',
  /** 选中、悬停那一行上的次文字（页面面板的页面尺寸）；底色亮的深色两档换成主文字色 */
  textMutedOnActive: '#9a9a9a',
  /** 对话框、颜色面板里滑块的颜色。“白”上比强调色深一丁点：Chromium 这时才画浅色的滑槽 */
  rangeAccent: '#3d8ee6',
  /** 页面周围的描边（画布上） */
  pageOutline: 'rgba(0, 0, 0, 0.4)',
  /** 查找命中的文字（画布上的高亮、识别面板里的标记） */
  searchHighlight: '#f2c94c',
  /** 画布上的单行编辑框里换字体的字下面的点状下划线（橙） */
  substitution: '#ff8c00',
} as const;

export type PaletteKey = keyof typeof palette;
export type Palette = Readonly<Record<PaletteKey, string>>;

/**
 * 各档的全部颜色。没有写的几项和默认档一样（强调色、控制点、页面描边、查找高亮各档都一样）。文字用的蓝和“不合法”的
 * 红在深色里浅的两档上换浅一点的；“白”上蓝、绿、红、黄都换深的，写在面板上才看得清。
 */
export const themes: Readonly<Record<ThemeName, Palette>> = {
  'dark-1': {
    ...palette,
    shell: '#1c1c1c',
    panel: '#222222',
    input: '#121212',
    canvasBackdrop: '#141414',
    text: '#cccccc',
    textMuted: '#929292',
    separator: '#121212',
    line: '#2e2e2e',
    toolbarSeparator: '#373737',
    controlActive: '#353535',
    toolActive: '#3a3a3a',
    tabActive: '#2a2a2a',
    cellBackground: '#1b1b1b',
    cellBorder: '#2a2a2a',
    rulerTick: '#5a5a5a',
    inkBackdrop: '#121212',
    placeholder: '#929292',
    textMutedOnActive: '#929292',
  },
  'dark-2': palette,
  'dark-3': {
    ...palette,
    shell: '#3a3a3a',
    panel: '#424242',
    input: '#2b2b2b',
    canvasBackdrop: '#2c2c2c',
    text: '#e0e0e0',
    textMuted: '#b4b4b4',
    accentText: '#66a9f0',
    separator: '#2b2b2b',
    line: '#505050',
    toolbarSeparator: '#595959',
    controlActive: '#575757',
    toolActive: '#5c5c5c',
    tabActive: '#4c4c4c',
    cellBackground: '#383838',
    cellBorder: '#4c4c4c',
    rulerTick: '#808080',
    danger: '#f0716a',
    inkBackdrop: '#2b2b2b',
    placeholder: '#b4b4b4',
    textMutedOnActive: '#e0e0e0',
  },
  'dark-4': {
    ...palette,
    shell: '#4a4a4a',
    panel: '#535353',
    input: '#383838',
    canvasBackdrop: '#3a3a3a',
    text: '#f0f0f0',
    textMuted: '#cacaca',
    accentText: '#85bdf7',
    separator: '#383838',
    line: '#626262',
    toolbarSeparator: '#6c6c6c',
    controlActive: '#696969',
    toolActive: '#6e6e6e',
    tabActive: '#5e5e5e',
    cellBackground: '#474747',
    cellBorder: '#5e5e5e',
    rulerTick: '#969696',
    danger: '#ff8a82',
    inkBackdrop: '#383838',
    placeholder: '#cacaca',
    textMutedOnActive: '#f0f0f0',
  },
  light: {
    ...palette,
    shell: '#e4e4e4',
    panel: '#f3f3f3',
    input: '#ffffff',
    canvasBackdrop: '#c9c9c9',
    text: '#1f1f1f',
    textMuted: '#595959',
    accentText: '#1763b6',
    separator: '#cdcdcd',
    line: '#bdbdbd',
    toolbarSeparator: '#c4c4c4',
    controlActive: '#d9d9d9',
    toolActive: '#cfcfcf',
    tabActive: '#ffffff',
    cellBackground: '#ffffff',
    cellBorder: '#d3d3d3',
    rulerTick: '#8a8a8a',
    success: '#1e7b34',
    danger: '#c62828',
    warning: '#8a5a00',
    swatchRing: '#8a8a8a',
    inkBackdrop: '#1f1f1f',
    textMutedOnActive: '#595959',
    rangeAccent: '#3b8ae0',
  },
};

/** 界面字号（方案 8.3，偏好设置「常规」页的“界面字号”）：标准和大。 */
export const fontSizeNames = ['standard', 'large'] as const;

export type FontSizeName = (typeof fontSizeNames)[number];

export const DEFAULT_FONT_SIZE: FontSizeName = 'standard';

/** 密度与布局尺寸，单位 px（方案 8.3）。这一套是“标准”字号的。 */
export const metrics = {
  fontSize: 12,
  /** 状态栏、角标等次要文字 */
  fontSizeSmall: 11,
  rowHeight: 24,
  panelPadding: 8,
  iconSize: 16,
  menuBarHeight: 28,
  optionsBarHeight: 36,
  documentTabsHeight: 28,
  rulerSize: 20,
  statusBarHeight: 22,
  dockPanelWidth: 280,
  collapsedDockWidth: 32,
  componentPanelWidth: 240,
  /** 组件面板可拖动的宽度范围（《交互设计》5.1） */
  componentPanelMinWidth: 200,
  componentPanelMaxWidth: 400,
  componentGridCell: 72,
  /** 选框控制点：8 个白底方形 */
  handleCount: 8,
  /** 控制点边长 */
  handleSize: 7,
  /** 选框线宽 */
  selectionStroke: 1,
} as const;

export type MetricKey = keyof typeof metrics;

/** 一套尺寸。 */
export type Metrics = Readonly<Record<MetricKey, number>>;

/** 各档字号的尺寸。“大”只放大字和放一行字的高度；标尺、图标、控制点、各栏宽度不变。 */
const fontMetrics: Readonly<Record<FontSizeName, Metrics>> = {
  standard: metrics,
  large: {
    ...metrics,
    fontSize: 14,
    fontSizeSmall: 13,
    rowHeight: 28,
    menuBarHeight: 32,
    optionsBarHeight: 40,
    documentTabsHeight: 32,
    statusBarHeight: 26,
  },
};

export function metricsFor(size: FontSizeName): Metrics {
  return fontMetrics[size];
}

/** 界面字体栈：系统 UI 字体 + 微软雅黑。 */
export const fontFamily = 'system-ui, "Segoe UI", "Microsoft YaHei", sans-serif';

/** 等宽字体：条码内容等需要对齐的文字。 */
export const monoFontFamily = 'Consolas, "Segoe UI", monospace';
