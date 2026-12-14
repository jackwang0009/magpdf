import type { SystemFont } from '@magpdf/protocol';

/**
 * 模拟文档（浏览器里看界面、没有宿主）的系统字体：字体下拉要有东西可选。桌面版的列表来自引擎（`font.system`）。
 * 顺序和引擎一样：有汉字的在前。
 */
export const MOCK_FONTS: readonly SystemFont[] = [
  {
    family: '微软雅黑',
    aliases: ['Microsoft YaHei'],
    embeddable: true,
    cjk: true,
    bold: true,
    italic: false,
  },
  { family: '黑体', aliases: ['SimHei'], embeddable: true, cjk: true, bold: false, italic: false },
  { family: '宋体', aliases: ['SimSun'], embeddable: true, cjk: true, bold: false, italic: false },
  { family: '楷体', aliases: ['KaiTi'], embeddable: true, cjk: true, bold: false, italic: false },
  { family: 'Arial', aliases: [], embeddable: true, cjk: false, bold: true, italic: true },
  {
    family: 'Times New Roman',
    aliases: [],
    embeddable: true,
    cjk: false,
    bold: true,
    italic: true,
  },
  { family: 'Courier New', aliases: [], embeddable: true, cjk: false, bold: true, italic: true },
];
