// 启动时、主题变量写上之前的那一小会儿，先用上次那一档的底色、文字色和字号（src/startupStyle.ts 记的），浅色界面不先
// 闪一下深色（方案 8.3）。要在画第一帧之前跑完，所以单独一个脚本放在页面头上（安全策略不许写在页面里）。
(() => {
  try {
    const saved = JSON.parse(window.localStorage.getItem('magpdf.startupStyle') ?? 'null');
    for (const [name, value] of Object.entries(saved ?? {})) {
      document.documentElement.style.setProperty(name, String(value));
    }
  } catch {
    // 记的读不出来就照样式表里的默认
  }
})();
