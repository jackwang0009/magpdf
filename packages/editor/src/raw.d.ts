// 测试里按原文读源文件（Vite 的 `?raw`），查菜单里写的命令
declare module '*?raw' {
  const content: string;
  export default content;
}
