import { t } from '../../i18n';
import type { ComponentId } from './ComponentPreview';

/**
 * 组件名字的拼音首字母，搜索用（《交互设计》5.1：按名称或拼音首字母）。名字是英文的组件靠名字和编号搜，
 * 这里留空。文字章里有电放章等预设，也能用 `dfz` 找到文字章。新加组件时要补一项，不然编译不过。
 */
const PINYIN_INITIALS = {
  text: ['wb'],
  date: ['rq'],
  serial: ['xh'],
  checkbox: ['gxk'],
  image: ['tp'],
  line: ['xt'],
  rect: ['jx'],
  code128: [],
  qr: ['qrm'],
  gs1128: [],
  code39: [],
  ean13: [],
  upca: [],
  itf14: [],
  datamatrix: [],
  pdf417: [],
  seal: ['yz'],
  signature: ['qm'],
  textstamp: ['wzz', 'dfz'],
  seamseal: ['qfz'],
  container: ['xh'],
  blno: ['tdh'],
  awb: ['ydh'],
  amountwords: ['dxslyje'],
} satisfies Record<ComponentId, readonly string[]>;

/** 去掉空格、统一小写：“Code 128”和“code128”都能搜到。 */
function squash(text: string): string {
  return text.toLowerCase().replace(/\s+/g, '');
}

/** 组件对得上搜索框里写的字吗：名字、编号或拼音首字母里含有它，不分大小写、不看空格。什么也没写就对得上。 */
export function componentMatches(id: ComponentId, query: string): boolean {
  const wanted = squash(query);
  if (wanted === '') return true;
  return (
    squash(t.components.items[id]).includes(wanted) ||
    id.includes(wanted) ||
    PINYIN_INITIALS[id].some((initials) => initials.includes(wanted))
  );
}
