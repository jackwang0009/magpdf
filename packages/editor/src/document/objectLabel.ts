import { TEXT_NAME_MAX_CHARS } from '@magpdf/protocol';
import type { GroupInfo } from '@magpdf/protocol';
import { format, t } from '../i18n';
import type { PageObject } from './types';

/**
 * 模拟文档里一段文字当名字，和引擎的 `text.names` 一样：第一行，首尾空白去掉、中间连着的收成一个，最多
 * `TEXT_NAME_MAX_CHARS` 个字（码点）。
 */
export function firstLineName(text: string): string {
  const [line = ''] = text.trim().split(/[\r\n]/);
  return Array.from(line.trim().replace(/\s+/g, ' '))
    .slice(0, TEXT_NAME_MAX_CHARS)
    .join('')
    .trimEnd();
}

/**
 * 对象原来的名字：用户起过名字的用起的名字；骑缝章的分片写“骑缝章 2/5”（第几条/一共几条），别的就是对象的名字（印章
 * 图片的文件名，各条都一样，分不出是哪一条）。
 */
export function objectLabel(object: Pick<PageObject, 'name' | 'image' | 'customName'>): string {
  if (object.customName) return object.customName;
  const seam = object.image?.seam;
  return seam ? format(t.seam.partName, { index: seam.index, count: seam.count }) : object.name;
}

/**
 * 对象在图层面板、画布右键菜单、属性面板标题里的名字，按这个先后：用户起的、字段名、文字内容（`text`，读到了的话，
 * 见 `shell/textNames`）、原来的名字。
 */
export function layerLabel(
  object: Pick<PageObject, 'name' | 'image' | 'component' | 'customName'>,
  text?: string,
): string {
  return object.customName || (object.component?.field?.name ?? (text || objectLabel(object)));
}

/** 图层面板里一个编组的名字：没起过名字叫“编组”。 */
export function groupLabel(group: Pick<GroupInfo, 'name'>): string {
  return group.name || t.layers.group;
}

/** 这个对象是不是骑缝章的一条分片。 */
export function isSeamPart(object: Pick<PageObject, 'image'>): boolean {
  return object.image?.seam !== undefined;
}
