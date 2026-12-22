import { useEffect, useState } from 'react';

/** dockview 给面板的 `api` 里用到的两样：面板现在看不看得见（标签页被别的标签盖住时看不见），以及它变了的通知 */
export interface PanelVisibility {
  readonly isVisible: boolean;
  readonly onDidVisibilityChange: (listener: (event: { readonly isVisible: boolean }) => void) => {
    dispose(): void;
  };
}

/** 面板现在看得见吗。没有 `api`（不在 dockview 里）时一直算看得见 */
export function usePanelVisible(api: PanelVisibility | undefined): boolean {
  const [visible, setVisible] = useState(api?.isVisible ?? true);
  useEffect(() => {
    if (!api) return undefined;
    setVisible(api.isVisible);
    const subscription = api.onDidVisibilityChange((event) => setVisible(event.isVisible));
    return () => subscription.dispose();
  }, [api]);
  return api ? visible : true;
}
