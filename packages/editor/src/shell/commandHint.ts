/**
 * 菜单项停上去说的话：菜单栏和画布、图层面板、页面面板的右键菜单都用它（《交互设计》10“灰着的命令”）。
 */
import { t } from '../i18n';
import type { CommandId } from '../tools/shortcuts';

/**
 * 第一行是用处（名字看得懂的命令没有），第二行是灰着的原因（或者能点时要补的一句，如导出原图“裁掉的部分也在里面”）。
 * 两样都没有时是 undefined，不出提示框。
 */
export function commandTitle(
  command: CommandId | undefined,
  reason: string | null | undefined,
): string | undefined {
  const lines = [command === undefined ? undefined : t.commandHints[command], reason].filter(
    Boolean,
  );
  return lines.length > 0 ? lines.join('\n') : undefined;
}
