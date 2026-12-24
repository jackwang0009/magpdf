/**
 * 浏览器自带的快捷键和右键菜单都关掉了（`webview_keys.rs`、`browserMenu.ts`）：
 *   新建一份空白文档，给程序窗口发一个普通的键 B → 页面收得到（说明键真的进了页面）
 *   → 发 F5 → 页面收到这个键，但没有刷新（关掉以前整个界面会重新加载）
 *   → 焦点放进输入框、打开着对话框再各发一次 F5，还是没有刷新
 *   → 在工具栏、面板上点右键，浏览器的菜单被拦下；输入框里没有拦
 *
 * 调试接口发的按键不经过浏览器自己的快捷键，测不出来，所以这里用 PowerShell 直接给被测窗口发窗口消息。只发给自己
 * 启动的那个进程的窗口，不动真实的键盘，不抢前台。
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/browser-keys.mjs
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { cleanUp, connect, isRunning, launchApp, repo, sleep, waitFor } from './harness.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);

const VK_B = 0x42;
const VK_F5 = 0x74;

/** 给进程 `pid` 的 WebView2 窗口发一次按下、抬起。先让窗口把内部的焦点交给 WebView2，不然键到不了页面。 */
function sendKey(pid, key) {
  const script = `
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class Keys {
  delegate bool Each(IntPtr window, IntPtr data);
  [DllImport("user32.dll")] static extern bool EnumWindows(Each each, IntPtr data);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr window, Each each, IntPtr data);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr window, StringBuilder name, int size);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr window, uint message, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern IntPtr SendMessageTimeout(IntPtr window, uint message, IntPtr w, IntPtr l, uint flags, uint ms, out IntPtr result);
  public static int Send(uint target, int key) {
    int sent = 0;
    EnumWindows((window, _) => {
      uint pid;
      GetWindowThreadProcessId(window, out pid);
      if (pid != target) return true;
      IntPtr result;
      SendMessageTimeout(window, 0x0007, IntPtr.Zero, IntPtr.Zero, 2, 2000, out result); // WM_SETFOCUS
      System.Threading.Thread.Sleep(200);
      EnumChildWindows(window, (child, __) => {
        var name = new StringBuilder(200);
        GetClassName(child, name, 200);
        if (name.ToString() != "Chrome_WidgetWin_1") return true;
        PostMessage(child, 0x0100, (IntPtr)key, (IntPtr)0x00000001); // WM_KEYDOWN
        PostMessage(child, 0x0101, (IntPtr)key, unchecked((IntPtr)(int)0xC0000001)); // WM_KEYUP
        sent++;
        return true;
      }, IntPtr.Zero);
      return true;
    }, IntPtr.Zero);
    return sent;
  }
}
'@
[Keys]::Send(${pid}, ${key})`;
  const sent = execFileSync(
    'powershell',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    { encoding: 'utf8' },
  );
  assert.equal(Number(sent.trim()), 1, `找到一个 WebView2 窗口：${sent}`);
}

const { app, port, scratch } = await launchApp(appBin, []);
let browser;
try {
  let page;
  ({ browser, page } = await connect(port));
  await waitFor('界面起来了', () => page.evaluate(() => Boolean(window.__magpdf?.store)), 30_000);
  await page.keyboard.press('Control+n');
  const dialog = page.locator('dialog.mg-new-dialog');
  await dialog.waitFor({ timeout: 10_000 });
  await page.keyboard.press('Enter');
  await dialog.waitFor({ state: 'detached', timeout: 15_000 });

  // 页面一刷新，这个记录就没了
  await page.evaluate(() => {
    window.__keys = [];
    window.addEventListener('keydown', (event) => window.__keys.push(event.key), true);
  });
  const keys = () => page.evaluate(() => window.__keys ?? null).catch(() => null);
  /** 发一次 F5：页面收到了这个键，过两秒还是原来那个页面。 */
  const f5DoesNothing = async (where) => {
    const before = (await keys()).length;
    sendKey(app.pid, VK_F5);
    // 刷新了的话记录没了（null），不用再等
    const arrived = async () => ((await keys())?.length ?? Infinity) > before;
    await waitFor(`${where}：页面收到 F5`, arrived, 5_000);
    await sleep(2_000);
    const now = await keys();
    assert.ok(now, `${where}按 F5，界面被刷新了`);
    assert.equal(now.at(-1), 'F5');
  };

  sendKey(app.pid, VK_B);
  await waitFor('普通的键进得了页面', async () => (await keys()).includes('b'), 5_000);

  await f5DoesNothing('画布上');
  await page.locator('.mg-components-panel .mg-panel-search-input').focus();
  await f5DoesNothing('搜索框里');
  await page.keyboard.press('Escape');
  await page.locator('.mg-status').click();
  await page.keyboard.press('Control+n');
  await dialog.waitFor({ timeout: 10_000 });
  await f5DoesNothing('开着对话框时');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached', timeout: 5_000 });

  // 右键：派发事件看有没有被拦，不真的点（没拦住的话会弹出系统菜单，盖在用电脑的人的屏幕上）
  const menus = await page.evaluate(() => {
    const shows = (selector) =>
      document
        .querySelector(selector)
        .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    return {
      menuBar: shows('.mg-menubar'),
      status: shows('.mg-status'),
      panel: shows('.mg-components-panel .mg-comp-item'),
      search: shows('.mg-components-panel .mg-panel-search-input'),
    };
  });
  assert.deepEqual(menus, { menuBar: false, status: false, panel: false, search: true });

  console.log(JSON.stringify({ keys: await keys(), menus }));
  console.log('浏览器自带的快捷键和右键菜单：通过');
} finally {
  await browser?.close().catch(() => undefined);
  if (isRunning(app.pid)) app.kill();
  await sleep(500);
  await cleanUp(scratch);
}
