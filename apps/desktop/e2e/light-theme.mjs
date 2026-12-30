/**
 * 端到端：“白”这一档浅色界面逐屏看一遍（方案 8.3）。走哪些画面见 screens.mjs。
 *
 * 每一屏把看得见的文字挨个量对比度（文字色和它底下实际的底色）：主文字、次文字不低于 4.5:1；按颜色写的字（强调色、
 * 红、绿、黄）和强调色底上的白字按方案 8.3 的 3:1；灰着的不算。不够的记下来，最后一起报。默认档（dark-2）和深色里
 * 最浅的一档（dark-4）照样走一遍（默认档也截图，看默认的样子有没有变）。默认档有两处原来就不到 4.5:1、没改默认样子的
 * （见 KNOWN），单独列出来。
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
import { cleanUp, isRunning, repo, runMenu, sleep } from './harness.mjs';
import { openSample, walkScreens } from './screens.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);
const shots = join(repo, 'tests/out/e2e');
mkdirSync(shots, { recursive: true });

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
  const result = { screens: [], failures: [], known: [], lower: [], pictures: [], problems: [] };
  results[id] = result;
  let running;
  let browser;
  try {
    let page;
    ({ running, browser, page } = await openSample(appBin, scratch, { theme: id }));
    page.on('pageerror', (error) => result.problems.push(`异常：${error.message}`));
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
    await walkScreens(page, {
      view: (name, hover) => look(page, result, id, name, hover),
      problem: (message) => result.problems.push(message),
      extra: async (tools) => {
        await findScreen(page, tools);
        await imposeScreen(page, tools);
      },
    });
  } catch (error) {
    result.problems.push(`中断：${error.stack ?? error}`);
  } finally {
    await browser?.close().catch(() => undefined);
    if (running && isRunning(running.app.pid)) running.app.kill();
    await cleanUp(scratch);
  }
  failed += result.failures.length + result.problems.length;
}

/** 比 screens.mjs 多看的一屏：查找条，输入以后有计数。 */
async function findScreen(page, { visit, state }) {
  await visit(
    '查找条',
    async () => {
      await runMenu(page, '编辑', '查找…');
      await page.locator('.mg-find-input:visible').fill('sh');
    },
    () =>
      state(() => {
        const s = window.__magpdf.store.getState();
        s.closeFind(s.activeDocumentId);
      }),
  );
}

/** 比 screens.mjs 多看的一屏：拼版对话框缩放到格子（示意图里有页面，结论下面有缩小的提醒）。 */
async function imposeScreen(page, { visit }) {
  await visit('拼版-缩放', async () => {
    await runMenu(page, '页面', '拼版…');
    const fit = page.locator('.mg-impose-dialog label', { hasText: '缩放到正好放进格子' });
    await fit.locator('input').check();
  });
}

/** 量现在这一屏；“白”和默认档顺手截图。`hover` 时指针停在原处（移开悬停大图、子菜单就收了）。 */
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
