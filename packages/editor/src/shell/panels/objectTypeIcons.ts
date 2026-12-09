import type { IconName } from '@magpdf/ui';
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
