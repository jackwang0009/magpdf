import type { IconName } from '@magpdf/ui';
import type { PageAnnot } from '../../document/annots';
import type { PageObject } from '../../document/types';

export const objectTypeIcons: Record<PageObject['type'], IconName> = {
  text: 'text',
  path: 'shape',
  image: 'scan',
  shading: 'palette',
  form: 'group',
  component: 'components',
  other: 'more',
};

/** 批注、表单域在图层面板、右键菜单里的图标。 */
export function annotIcon(annot: Pick<PageAnnot, 'kind'>): IconName {
  return annot.kind === 'widget' ? 'formField' : 'annotation';
}
