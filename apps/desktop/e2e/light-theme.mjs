/**
 * 端到端：“白”这一档浅色界面逐屏看一遍（方案 8.3）。
 *
 *   主界面（选中对象、参考线、网格）→ 左右两边每个面板 → 每个菜单和右键菜单 → 二十来个对话框（打印预览、拆分预览、
 *   模板库、印章库……）→ 原位编辑（换字体的下划线和提示、浅色字配深底）→ 组件悬停大图、状态栏提醒、拖文件进来的提示
 *   → 关掉文档后的启动页。
 *
 * 每一屏把看得见的文字挨个量对比度（文字色和它底下实际的底色）：主文字、次文字不低于 4.5:1；按颜色写的字（强调色、
 * 红、绿、黄）和强调色底上的白字按方案 8.3 的 3:1；灰着的不算。不够的记下来，最后一起报。默认档（dark-2）和深色里
 * 最浅的一档（dark-4）照样走一遍（默认档也截图，看默认的样子有没有变）。默认档有两处原来就不到 4.5:1、没改默认样子的
 * （见 KNOWN），单独列出来。
 *
 * 会弹系统对话框、会打印的命令在页面里截住，当作点了取消；系统剪贴板换成页面里的假的。
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/light-theme.mjs
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *
 * 结果写到 tests/out/e2e/light-theme.json，截图存到 tests/out/e2e/light-theme-<档>-*.png。
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  cleanUp,
  connect,
  dragTextBox,
  fakeClipboard,
  interceptCommands,
  isRunning,
  launchApp,
  openOverlayDialog,
  OUTSIDE_COMMANDS,
  pageToScreen,
  repo,
  runMenu,
  samplePdf,
  sleep,
  tilesSettled,
  waitFor,
} from './harness.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);
const shots = join(repo, 'tests/out/e2e');
mkdirSync(shots, { recursive: true });

/** 样本第 1 页上的几个对象（页面坐标，pt，左上角为原点）。 */
const PATH = [120, 112];
const TEXT = [120, 198];
const IMAGE = [140, 342];

/**
 * 默认档原来就有、这次没改的两处（默认的样子不许变）：输入框的占位提示是浏览器的灰（3.1:1），页面面板选中那一行的
 * 页面尺寸是次文字色（4.04:1）。
 */
const KNOWN = [
  (item) => item.placeholder && item.ratio >= 3,
  (item) => item.where === 'mg-page-size' && item.ratio >= 4,
];

/**
 * 页面里跑：量现在看得见的文字。返回量了几处、不够的、按 3:1 过的（不到 4.5 的），和底下是图案、量不了的。
 */
function measure() {
  const paint = new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true });
  const seen = new Map();
  const rgba = (css) => {
    if (!seen.has(css)) {
      paint.clearRect(0, 0, 1, 1);
      paint.fillStyle = css;
      paint.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = paint.getImageData(0, 0, 1, 1).data;
      seen.set(css, { r, g, b, a: a / 255 });
    }
    return seen.get(css);
  };
  const over = (top, bottom) => ({
    r: top.r * top.a + bottom.r * (1 - top.a),
    g: top.g * top.a + bottom.g * (1 - top.a),
    b: top.b * top.a + bottom.b * (1 - top.a),
    a: 1,
  });
  const luminance = ({ r, g, b }) => {
    const [x, y, z] = [r, g, b].map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * x + 0.7152 * y + 0.0722 * z;
  };
  const contrast = (a, b) => {
    const [low, high] = [luminance(a), luminance(b)].sort((x, y) => x - y);
    return (high + 0.05) / (low + 0.05);
  };
  const same = (a, b) =>
    Math.abs(a.r - b.r) <= 1 && Math.abs(a.g - b.g) <= 1 && Math.abs(a.b - b.b) <= 1;
  const hex = ({ r, g, b }) =>
    '#' + [r, g, b].map((v) => Math.round(v).toString(16).padStart(2, '0')).join('');

  const root = document.documentElement;
  const theme = (name) => rgba(getComputedStyle(root).getPropertyValue(name).trim());
  const colored = ['--mg-accent-text', '--mg-accent', '--mg-danger', '--mg-success', '--mg-warning']
    .map(theme)
    .filter((c) => c.a > 0);
  const accent = theme('--mg-accent');
  const onAccent = theme('--mg-handle-fill');

  /** 这个元素底下实际看到的颜色；底下有图案（棋盘格、渐变）时返回 null。 */
  const background = (element) => {
    const layers = [];
    // 问过引擎的单行编辑框是透明的，底色画在它前面那一层上
    const start = element.matches('.mg-canvas-text-checked')
      ? element.previousElementSibling
      : element;
    for (let n = start; n instanceof Element; n = n.parentElement) {
      const style = getComputedStyle(n);
      if (style.backgroundImage !== 'none') return null;
      const color = rgba(style.backgroundColor);
      if (color.a > 0) layers.push(color);
      if (color.a >= 1) break;
    }
    let result = rgba(getComputedStyle(root).backgroundColor);
    if (result.a < 1) result = over(result, { r: 255, g: 255, b: 255, a: 1 });
    for (const layer of layers.reverse()) result = over(layer, result);
    return result;
  };
  const opacity = (element) => {
    let value = 1;
    for (let n = element; n instanceof Element; n = n.parentElement) {
      value *= Number(getComputedStyle(n).opacity);
    }
    return value;
  };
  const disabled = (element) =>
    element.closest(':disabled, [aria-disabled="true"], [data-disabled="true"]') !== null ||
    element.closest('label')?.querySelector(':disabled') != null;
  /** 这一点最上面是不是它自己（或者装着它的）：被对话框、菜单盖住的不量。 */
  const onTop = (element, x, y) => {
    if (getComputedStyle(element).pointerEvents === 'none') return true;
    const top = document.elementFromPoint(x, y);
    return top !== null && (top === element || element.contains(top) || top.contains(element));
  };

  let count = 0;
  const failures = [];
  const lower = [];
  const pictures = [];
  const judge = (element, text, color, rect, placeholder = false) => {
    const x = rect.left + Math.min(rect.width / 2, 4);
    const y = rect.top + rect.height / 2;
    if (x < 0 || y < 0 || x > innerWidth || y > innerHeight) return;
    if (!element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return;
    if (disabled(element) || !onTop(element, x, y)) return;
    const back = background(element);
    const where = element.closest('[class]')?.getAttribute('class') ?? element.tagName;
    if (back === null) {
      pictures.push(`${text.slice(0, 20)}（${where}）`);
      return;
    }
    const ink = rgba(color);
    // 换字体下划线那一层的字本来就是透明的，只画下划线
    if (ink.a === 0 && element.closest('[aria-hidden="true"]')) return;
    const shown = over({ ...ink, a: ink.a * opacity(element) }, back);
    const ratio = contrast(shown, back);
    count++;
    if (ratio >= 4.5) return;
    const spec = colored.some((c) => same(ink, c)) || (same(back, accent) && same(ink, onAccent));
    const item = {
      text: text.slice(0, 40),
      placeholder,
      where,
      color: hex(shown),
      background: hex(back),
      ratio: Math.round(ratio * 100) / 100,
    };
    if (spec && ratio >= 3) lower.push(item);
    else failures.push(item);
  };

  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node.textContent.trim();
    const element = node.parentElement;
    // 图里的字（组件缩略图、图标）不算：看截图
    if (!text || !element || element.closest('svg, script, style, option')) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    const rect = [...range.getClientRects()].find((r) => r.width > 1 && r.height > 1);
    if (rect) judge(element, text, getComputedStyle(element).color, rect);
  }
  // 输入框、下拉框里的字和占位文字
  const fields =
    'input:not([type=checkbox], [type=radio], [type=range], [type=file], [type=color]), textarea, select';
  for (const field of document.querySelectorAll(fields)) {
    const rect = field.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) continue;
    const value = field instanceof HTMLSelectElement ? field.selectedOptions[0]?.text : field.value;
    if (value) judge(field, value, getComputedStyle(field).color, rect);
    else if (field.placeholder) {
      const color = getComputedStyle(field, '::placeholder').color;
      judge(field, field.placeholder, color, rect, true);
    }
  }
  return { count, failures, lower, pictures };
}

const results = {};
let failed = 0;

/** 一档颜色走一遍全部画面。 */
async function walkThrough(id) {
  const scratch = mkdtempSync(join(tmpdir(), 'magpdf-e2e-light-theme-'));
  const roaming = join(scratch, 'data', 'roaming');
  mkdirSync(roaming, { recursive: true });
  writeFileSync(join(roaming, 'settings.json'), JSON.stringify({ fmt: 1, ui: { theme: id } }));
  const file = join(scratch, '提单.pdf');
  writeFileSync(file, samplePdf());
  const running = await launchApp(appBin, [file], {
    scratch,
    env: { MAGPDF_OVERLAY_BASE: file },
  });
  const result = { screens: [], failures: [], known: [], lower: [], pictures: [], problems: [] };
  results[id] = result;
  let browser;
  try {
    let page;
    ({ browser, page } = await connect(running.port));
    page.on('pageerror', (error) => result.problems.push(`异常：${error.message}`));
    await waitFor('界面起来了', () => page.evaluate(() => Boolean(window.__magpdf?.store)), 30_000);
    await tilesSettled(page, 1);
    await interceptCommands(
      page,
      OUTSIDE_COMMANDS.filter((name) => name !== 'overlay_pick_base'),
    );
    await fakeClipboard(page);
    assert.equal(
      await page.evaluate(() =>
        getComputedStyle(document.documentElement).getPropertyValue('--mg-color-scheme').trim(),
      ),
      id === 'light' ? 'light' : 'dark',
    );
    // 打包时样式改写坏过一次：色块的边圈整条失效
    const ring = await page.evaluate(
      () => getComputedStyle(document.querySelector('.mg-swatch')).borderTopStyle,
    );
    if (ring !== 'solid') result.problems.push('工具栏的两个色块没有边圈');
    await screens(page, result, id);
  } catch (error) {
    result.problems.push(`中断：${error.stack ?? error}`);
  } finally {
    await browser?.close().catch(() => undefined);
    if (isRunning(running.app.pid)) running.app.kill();
    await cleanUp(scratch);
  }
  failed += result.failures.length + result.problems.length;
}

/** 量现在这一屏；“白”和默认档顺手截图。`hover` 时指针停在原处（移开悬停大图就收了）。 */
async function look(page, result, id, name, hover = false) {
  if (!hover) await page.mouse.move(2, 2);
  await sleep(150);
  const found = await page.evaluate(measure);
  result.screens.push({ name, count: found.count });
  const add = (list, items) => {
    for (const item of items) {
      const known = list.find(
        (other) =>
          other.text === item.text &&
          other.color === item.color &&
          other.background === item.background,
      );
      if (!known) list.push({ screen: name, ...item });
    }
  };
  const known = (item) => id === 'dark-2' && KNOWN.some((matches) => matches(item));
  add(
    result.failures,
    found.failures.filter((item) => !known(item)),
  );
  add(result.known, found.failures.filter(known));
  add(result.lower, found.lower);
  for (const picture of found.pictures) {
    if (!result.pictures.includes(picture)) result.pictures.push(picture);
  }
  if (id !== 'dark-4') {
    const number = String(result.screens.length).padStart(2, '0');
    const file = `light-theme-${id}-${number}-${name.replace(/[\\/:*?"<>|]/g, '')}.png`;
    await page.screenshot({ path: join(shots, file) });
  }
}

async function screens(page, result, id) {
  const state = (act, arg) => page.evaluate(act, arg);
  const view = (name, hover) => look(page, result, id, name, hover);
  /** 打开看一眼再关上；打不开记一条问题，接着走后面的。 */
  const visit = async (name, open, close, hover) => {
    try {
      await open();
      await sleep(600);
      await view(name, hover);
    } catch (error) {
      result.problems.push(`${name}打不开：${error.message.split('\n')[0]}`);
    }
    await (close ?? dismiss)();
  };
  /** 关掉开着的菜单、对话框。 */
  const dismiss = async () => {
    for (let i = 0; i < 4; i++) {
      const open = await state(
        () =>
          document.querySelectorAll(
            'dialog[open], [role=alertdialog], .mg-menubar [role=menu], .mg-context-menu, .mg-canvas-menu',
          ).length,
      );
      if (!open) return;
      await page.keyboard.press('Escape');
      await sleep(150);
    }
    await state(() => {
      const dialog =
        document.querySelector('[role=alertdialog]') ?? document.querySelector('dialog[open]');
      [...(dialog?.querySelectorAll('button') ?? [])]
        .find((b) => /^(取消|关闭|完成|知道了)$/.test(b.textContent.trim()))
        ?.click();
    });
    await sleep(150);
  };
  const click = async (point, button = 'left') => {
    const at = await pageToScreen(page, ...point);
    await page.mouse.click(at.x, at.y, { button });
    await sleep(300);
  };
  const showTab = async (name) => {
    await state((name) => {
      const tab = [...document.querySelectorAll('.dv-tab')].find(
        (n) => n.textContent.trim() === name,
      );
      tab?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
      tab?.click();
    }, name);
    await sleep(300);
  };

  // ---------- 主界面 ----------
  await state(() => {
    const s = window.__magpdf.store.getState();
    const documentId = s.activeDocumentId;
    const sheet = s.documents[documentId].snapshot.pages[0];
    s.setViewAids({ showGrid: true });
    s.addGuide(documentId, sheet.key ?? sheet.index, 'x', 500);
    s.addGuide(documentId, sheet.key ?? sheet.index, 'y', 500);
  });
  await click(TEXT);
  await view('主界面');
  await click(PATH);
  await view('选中图形');
  await state(() => window.__magpdf.store.getState().setViewAids({ showGrid: false }));

  // ---------- 面板 ----------
  for (const name of ['打开信息面板', '打开字体面板', '打开颜色面板']) {
    await page
      .getByRole('button', { name, exact: true })
      .click({ timeout: 2000 })
      .catch(() => undefined);
    await sleep(200);
  }
  await runMenu(page, '文字', '查找识别出的文字…').catch(() => undefined);
  await click(TEXT);
  const tabs = await state(() =>
    [...document.querySelectorAll('.dv-tab')]
      .map((n) => n.textContent.trim())
      .filter((n) => n && !n.endsWith('.pdf')),
  );
  for (const name of tabs) {
    await showTab(name);
    await view(`面板-${name}`);
  }

  // ---------- 菜单和右键菜单 ----------
  for (const name of ['文件', '编辑', '对象', '文字', '页面', '视图', '窗口', '帮助']) {
    await visit(`菜单-${name}`, () =>
      page.locator('.mg-menubar .mg-menu', { hasText: name }).first().click(),
    );
  }
  await visit('右键菜单-画布', () => click(TEXT, 'right'));
  await visit('右键菜单-子菜单', async () => {
    await click(TEXT, 'right');
    await page.locator('.mg-canvas-menu [aria-haspopup]').first().click({ timeout: 3000 });
  });
  await showTab('图层');
  await visit('右键菜单-图层', () =>
    page.locator('.mg-layers-panel .mg-layer').first().click({ button: 'right', timeout: 3000 }),
  );

  // ---------- 对话框 ----------
  for (const [bar, label] of [
    ['文件', '新建…'],
    ['文件', '存储为模板…'],
    ['文件', '管理模板…'],
    ['文件', '批量生成…'],
    ['文件', '导出为图片…'],
    ['页面', '按网格拆分…'],
    ['帮助', '导出诊断包…'],
    ['帮助', '关于 MagPDF'],
  ]) {
    await visit(label.replace('…', ''), () => runMenu(page, bar, label));
  }
  await visit('打印预览', async () => {
    await runMenu(page, '文件', '打印…');
    await sleep(2000);
  });
  for (const tab of ['常规', '编辑', '识别', '打印', '快捷键']) {
    await visit(`偏好设置-${tab}`, async () => {
      await runMenu(page, '编辑', '偏好设置…');
      await page.locator('dialog[open]').getByRole('tab', { name: tab, exact: true }).click();
    });
  }
  await visit('裁剪图片', async () => {
    await click(IMAGE);
    await runMenu(page, '对象', '裁剪图片…');
  });
  await visit('参考线位置', () =>
    state(() => {
      const s = window.__magpdf.store.getState();
      const documentId = s.activeDocumentId;
      const sheet = s.documents[documentId].snapshot.pages[0];
      const pageKey = sheet.key ?? sheet.index;
      const guideId = s.addGuide(documentId, pageKey, 'x', 100);
      s.setGuideDialog({ documentId, pageKey, guideId });
    }),
  );
  await visit('删除骑缝章', () =>
    state(() => {
      const s = window.__magpdf.store.getState();
      s.setSeamDeleteQuestion({ documentId: s.activeDocumentId, ids: [], parts: 2 });
    }),
  );
  await visit('权限密码', () =>
    state(() => {
      const s = window.__magpdf.store.getState();
      s.requestPermission({ documentId: s.activeDocumentId, need: 'modify' });
    }),
  );
  await visit('隐藏内容保存', async () => {
    await state(() => {
      const s = window.__magpdf.store.getState();
      const id = s.activeDocumentId;
      s.setHidden(id, [s.documents[id].snapshot.pages[0].objects[0].id], true);
    });
    await page.keyboard.press('Control+s');
  });
  await state(() => {
    const s = window.__magpdf.store.getState();
    const id = s.activeDocumentId;
    s.setHidden(id, [s.documents[id].snapshot.pages[0].objects[0].id], false);
  });
  await visit('新建套打模板', async () => {
    await openOverlayDialog(page);
    await sleep(1000);
  });
  const library = async () => {
    await showTab('组件');
    await page.locator('.mg-stamp-library-button').click();
    await page.locator('dialog.mg-stamp-library .mg-stamp-library-body[aria-busy=false]').waitFor();
  };
  await visit('印章库', library);
  await visit('提取印章', async () => {
    await library();
    await page
      .locator('dialog.mg-stamp-library')
      .getByRole('button', { name: '提取印章…' })
      .click();
  });
  // ---------- 原位编辑 ----------
  await state(() => window.__magpdf.store.getState().setTool('select'));
  await visit(
    '原位编辑',
    async () => {
      const at = await pageToScreen(page, ...TEXT);
      await page.mouse.dblclick(at.x, at.y);
      const input = page.locator('input.mg-canvas-text-edit');
      await input.waitFor({ timeout: 5000 });
      await input.press('End');
      await page.keyboard.type(' 中文');
      await page.locator('.mg-canvas-text-hint:not(:empty)').waitFor({ timeout: 10_000 });
    },
    () => page.keyboard.press('Escape'),
  );
  await visit(
    '原位编辑-浅色字',
    async () => {
      await state(() => {
        const s = window.__magpdf.store.getState();
        s.setTool('text');
        s.setTextStyle({ color: '#ffffff' });
      });
      await dragTextBox(page, { x: 35, y: 195, width: 60, height: 10 });
      await page.keyboard.type('深底上的白字');
    },
    async () => {
      await page.keyboard.press('Escape');
      await sleep(200);
      await state(() => {
        const s = window.__magpdf.store.getState();
        s.setTextStyle({ color: '#000000' });
        s.setTool('select');
      });
    },
  );

  // ---------- 悬停大图、状态栏、拖文件进来 ----------
  await showTab('组件');
  await visit(
    '组件悬停大图',
    async () => {
      await page.locator('.mg-comp-item').first().hover();
      await page.locator('.mg-comp-card').waitFor({ timeout: 5000 });
    },
    () => page.mouse.move(2, 2),
    true,
  );
  await state(() =>
    window.__magpdf.store.getState().setStatusMessage('这是一条提醒（看颜色用）', 'warning'),
  );
  await view('状态栏提醒');
  await visit(
    '拖文件进来',
    () =>
      state(() => {
        const data = new DataTransfer();
        data.items.add(new File(['%PDF-'], '单据.pdf', { type: 'application/pdf' }));
        const init = { bubbles: true, cancelable: true, dataTransfer: data };
        document.body.dispatchEvent(new DragEvent('dragenter', init));
        document.body.dispatchEvent(new DragEvent('dragover', init));
      }),
    () =>
      state(() => {
        document.body.dispatchEvent(new DragEvent('dragleave', { bubbles: true }));
      }),
  );

  // ---------- 关闭前保存、启动页 ----------
  await runMenu(page, '页面', '插入空白页');
  await sleep(800);
  await visit(
    '关闭前保存',
    () => runMenu(page, '文件', '关闭'),
    () =>
      page
        .locator('[role=alertdialog]')
        .getByRole('button', { name: '不保存', exact: true })
        .click({ timeout: 5000 }),
  );
  await page.locator('.mg-start').waitFor({ timeout: 10_000 });
  await view('启动页');
}

// 上一次留下的截图先删掉，免得和这一次的混在一起。用 unlinkSync：这台机器的 Node 24.11 在 Windows 上
// rmSync 删单个中文名的文件会直接崩掉
for (const name of readdirSync(shots)) {
  if (/^light-theme-.*\.png$/.test(name)) unlinkSync(join(shots, name));
}
for (const id of ['light', 'dark-2', 'dark-4']) await walkThrough(id);

writeFileSync(join(shots, 'light-theme.json'), JSON.stringify(results, null, 2));
for (const [id, result] of Object.entries(results)) {
  const count = result.screens.reduce((sum, screen) => sum + screen.count, 0);
  console.log(
    `${id}：${result.screens.length} 屏、${count} 处文字，不够 ${result.failures.length} 处，` +
      `默认档原来就有的 ${result.known.length} 处，按 3:1 过的 ${result.lower.length} 处，` +
      `图案上量不了的 ${result.pictures.length} 处`,
  );
  for (const item of result.failures) {
    console.log(
      `  ✗ ${item.screen}｜${item.text}｜${item.where}｜${item.color} 在 ${item.background}｜${item.ratio}`,
    );
  }
  for (const problem of result.problems) console.log(`  ! ${problem}`);
}
assert.equal(failed, 0, '有文字看不清，或者有画面没打开');
console.log('浅色界面：通过');
