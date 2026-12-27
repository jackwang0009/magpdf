import { useEffect, useState } from 'react';
import { Icon } from '@magpdf/ui';
import type { IDockviewPanelHeaderProps } from 'dockview-react';
import { format, t } from '../i18n';

/**
 * 工具面板的标签：名字和“×”。只有选中的标签露出“×”，没选中的也不给它留位置（样式在 shell.css），窄栏里五个标签
 * 排得下。结构和类名照 dockview 的默认标签（它的样式表、端到端脚本认这些类名），不同的是“×”是真正的按钮：键盘点得
 * 到，无障碍名字是中文的。文档标签不用它（见 DocumentTab）。
 */
export function PanelTab(props: IDockviewPanelHeaderProps) {
  const [title, setTitle] = useState(() => props.api.title ?? '');
  useEffect(() => {
    setTitle(props.api.title ?? '');
    const subscription = props.api.onDidTitleChange((event) => setTitle(event.title));
    return () => subscription.dispose();
  }, [props.api]);
  const closeLabel = format(t.panelActions.closePanel, { name: title });
  return (
    <div className="dv-default-tab mg-panel-tab">
      <div className="dv-default-tab-content">{title}</div>
      <button
        type="button"
        className="dv-default-tab-action"
        title={closeLabel}
        aria-label={closeLabel}
        // 按在“×”上不换标签、不开始拖动
        onPointerDown={(event) => event.preventDefault()}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          props.api.close();
        }}
      >
        <Icon name="close" size={11} />
      </button>
    </div>
  );
}
