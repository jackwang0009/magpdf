import { format, t } from '../i18n';
import type { PageObject } from './types';

/**
 * 对象在图层面板、属性面板里显示的名字：骑缝章的分片写“骑缝章 2/5”（第几条/一共几条），别的就是对象的名字
 * （印章图片的文件名，各条都一样，分不出是哪一条）。
 */
export function objectLabel(object: Pick<PageObject, 'name' | 'image'>): string {
  const seam = object.image?.seam;
  return seam ? format(t.seam.partName, { index: seam.index, count: seam.count }) : object.name;
}

/** 图层面板、画布右键菜单里一行的名字：起了名字的字段用名字。 */
export function layerLabel(object: Pick<PageObject, 'name' | 'image' | 'component'>): string {
  return object.component?.field?.name ?? objectLabel(object);
}

/** 这个对象是不是骑缝章的一条分片。 */
export function isSeamPart(object: Pick<PageObject, 'image'>): boolean {
  return object.image?.seam !== undefined;
}
