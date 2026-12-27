import { editorStore } from '@magpdf/editor';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import { App } from './App';
import { blockBrowserMenu } from './browserMenu';
import { createEngineHost } from './engineHost';
import { keepStartupStyle } from './startupStyle';
import { preloadSettings } from './startupSettings';
import { installUiErrorLog } from './uiErrors';
import './styles.css';

// 界面脚本出错时往日志里记一行：只有错误类型名和位置，不记消息（方案 13.4）。要在别的初始化之前接上
if (isTauri()) {
  installUiErrorLog((report) => {
    void invoke('log_ui_error', { ...report }).catch(() => undefined);
  });
}

blockBrowserMenu(window);

const container = document.getElementById('root');
if (!container) {
  throw new Error('缺少 #root 容器');
}
// 在桌面外壳里接上引擎；在浏览器里是 null，界面用模拟文档
const host = createEngineHost();
// 先读到设置再画第一帧，界面颜色不闪一下（方案 8.3）
void preloadSettings(host?.settings, (settings) =>
  editorStore.getState().setSettings(settings),
).then(() => {
  // 记下现在这一档的颜色、字号，下次启动时在读到设置之前先用（public/theme-boot.js）
  keepStartupStyle(editorStore);
  // 外壳带 WebGL 画布和 dockview 拖放，StrictMode 下的双挂载会让画布控制器创建两次；
  // 开发模式仍保留 StrictMode，便于发现副作用问题，控制器在卸载时完整释放。
  createRoot(container).render(<StrictMode>{host ? <App host={host} /> : <App />}</StrictMode>);
});
