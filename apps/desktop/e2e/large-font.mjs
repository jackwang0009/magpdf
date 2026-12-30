/**
 * 端到端：界面字号“大”逐屏看一遍（方案 8.3）。走哪些画面见 screens.mjs。
 *
 * 每一屏在页面里量一遍，下面几样记下来：
 *   - 看得见的字被裁掉：左右超出裁剪的框（不是有意用省略号截短的）、上下超出裁剪的框、超出装它的按钮和输入框，
 *     输入框、下拉框里的值放不下；
 *   - 短的字（标签、按钮）折成了两行；
 *   - 两处字、两个控件叠在一起；
 *   - 对话框比窗口大、按钮看不见；选项栏、面板出横向滚动条。
 *
 * 每种窗口大小先按“标准”字号走一遍当对照：标准下就有的（有意截短的长名字之类）单独列出，“大”字号下新出现的算失败。
 * “大”字号按 dark-2、light 各走一遍。窗口用 1366×728 和 1920×1040。
 *
 * 最后开一个三十页的文档，页面面板滚到中间，换字号（大、标准、大、标准）：露在最上面的还是原来那一页。
 *
 * 会弹系统对话框、会打印的命令在页面里截住，当作点了取消；系统剪贴板换成页面里的假的。
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/large-font.mjs
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *
 * 结果写到 tests/out/e2e/large-font.json，截图存到 tests/out/e2e/large-font-<宽x高>-<字号>-<档>-*.png。
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  cleanUp,
  connect,
  isRunning,
  launchApp,
  repo,
  resizeWindow,
  runMenu,
  sleep,
  tilesSettled,
  vectorPdf,
  waitFor,
} from './harness.mjs';
import { openSample, walkScreens } from './screens.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);
const shots = join(repo, 'tests/out/e2e');
mkdirSync(shots, { recursive: true });

const SIZES = [
  { width: 1366, height: 728 },
  { width: 1920, height: 1040 },
];
/** 每种窗口大小走三遍（同时跑）：标准的当对照，大字号按两档颜色各一遍。 */
const RUNS = [
  { fontSize: 'standard', theme: 'dark-2' },
  { fontSize: 'large', theme: 'dark-2' },
  { fontSize: 'large', theme: 'light' },
];
const LIMITS = {
  /** 这么多个字以内的算标签、按钮上的字，不许折行 */
  shortText: 16,
  /** 本来就是省略号截短的地方：文件名、对象名、字体名这些用户的东西，长了就截 */
  content: [
    '.mg-layer-name',
    '.mg-props-name',
    '.mg-canvas-menu-objects',
    '.mg-recent-menu',
    '.mg-font-name',
    '.mg-font-option',
    '.mg-doc-tab-title',
    '.mg-start-name',
    '.mg-start-folder-head',
    '.mg-start-folder-tail',
    '.mg-template-card-name',
    '.mg-template-card-details',
    '.mg-stamp-library-name',
    '.mg-preferences-folder-name',
    '.mg-preferences-folder-path',
    '.mg-ocr-line-label',
    '.mg-fonts-name',
    '.mg-colors-spot-name',
    '.mg-seam-stamp-name',
    '.mg-seam-file-name',
    '.mg-extract-file-name',
    '.mg-overlay-file-name',
  ].join(', '),
  /** 本来就让它折成两行的：组件网格里的名字 */
  wraps: ".mg-comp-items[data-view='grid'] .mg-comp-name",
  /** 各自一层的弹出东西：盖在下面的东西上不算叠在一起 */
  layers: [
    '.mg-menu-popup',
    '.mg-context-menu',
    '.mg-canvas-menu',
    '.mg-font-popup',
    '.mg-comp-card',
    '[role=alertdialog]',
    'dialog',
  ].join(', '),
};

/**
 * 页面里跑：量现在这一屏。返回 `{ count, issues }`：量了几处字，和每一处不对的 `{ kind, text, where, detail }`。
 */
function measure(limits) {
  const issues = [];
  const add = (kind, element, text, detail = '') => {
    // 位置用最近几层的类名认：同一处在两种字号下认得出是同一处
    const classes = [];
    for (let n = element; n && classes.length < 3; n = n.parentElement) {
      const name = n.getAttribute?.('class');
      if (name) classes.push(name.split(' ')[0]);
    }
    issues.push({ kind, text: text.trim().slice(0, 40), where: classes.join(' < '), detail });
  };
  const px = (value) => Math.round(value * 10) / 10;
  const view = { width: innerWidth, height: innerHeight };
  const visible = (element) =>
    element.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
    !element.closest('.mg-visually-hidden, [aria-hidden="true"].mg-canvas-text-probe');
  /** 这个元素在这一点上是不是最上面的（被对话框、菜单盖住的不量）。 */
  const onTop = (element, rect) => {
    if (getComputedStyle(element).pointerEvents === 'none') return true;
    const x = rect.left + Math.min(rect.width / 2, 4);
    const y = rect.top + rect.height / 2;
    if (x < 0 || y < 0 || x >= view.width || y >= view.height) return false;
    const top = document.elementFromPoint(x, y);
    return top !== null && (top === element || element.contains(top) || top.contains(element));
  };
  /** 裁剪用的框：边框以内 */
  const inner = (element) => {
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return {
      left: rect.left + parseFloat(style.borderLeftWidth),
      right: rect.right - parseFloat(style.borderRightWidth),
      top: rect.top + parseFloat(style.borderTopWidth),
      bottom: rect.bottom - parseFloat(style.borderBottomWidth),
    };
  };
  /** 往外一层层找裁掉这块字的框。遇到能滚的框，这个方向上就不再往外看（滚一下就看得见） */
  const clipped = (element, rect) => {
    let checkX = true;
    let checkY = true;
    for (let n = element; n && n !== document.body && (checkX || checkY); n = n.parentElement) {
      const style = getComputedStyle(n);
      const x = style.overflowX;
      const y = style.overflowY;
      if (x === 'visible' && y === 'visible') continue;
      // 右边栏的标签放不下时收进下拉里，和滚动框一样
      if (n.matches('.dv-tabs-container, .dv-scrollable')) checkX = false;
      const box = inner(n);
      if (checkX && x !== 'visible') {
        const over = Math.max(box.left - rect.left, rect.right - box.right);
        if (over > 1) {
          return { kind: style.textOverflow === 'ellipsis' ? 'ellipsis' : 'clip-x', by: px(over) };
        }
        if (x === 'auto' || x === 'scroll') checkX = false;
      }
      if (checkY && y !== 'visible') {
        if (y === 'auto' || y === 'scroll') checkY = false;
        else {
          const over = Math.max(box.top - rect.top, rect.bottom - box.bottom);
          if (over > 1.5) return { kind: 'clip-y', by: px(over) };
        }
      }
    }
    return null;
  };
  /** 这一块实际看得见的部分：被外面的框裁掉、滚出去的不算。全看不见返回 null */
  const shownPart = (element, rect) => {
    let { left, right, top, bottom } = rect;
    for (let n = element; n && n !== document.body; n = n.parentElement) {
      const style = getComputedStyle(n);
      if (style.overflowX === 'visible' && style.overflowY === 'visible') continue;
      const box = inner(n);
      left = Math.max(left, box.left);
      right = Math.min(right, box.right);
      top = Math.max(top, box.top);
      bottom = Math.min(bottom, box.bottom);
    }
    return right - left > 0 && bottom - top > 0 ? { left, right, top, bottom } : null;
  };
  const layer = (element) => element.closest(limits.layers);

  const texts = [];
  let count = 0;
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node.textContent.trim();
    const element = node.parentElement;
    if (!text || !element || element.closest('svg, script, style, option')) continue;
    if (!visible(element)) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    const rects = [...range.getClientRects()].filter((r) => r.width > 0.5 && r.height > 1);
    if (rects.length === 0 || !onTop(element, rects[0])) continue;
    count++;
    const clip = rects.map((rect) => clipped(element, rect)).find(Boolean);
    if (clip && !(clip.kind === 'ellipsis' && element.closest(limits.content))) {
      add(clip.kind, element, text, `超出 ${clip.by}px`);
    }
    // 装它的控件（按钮、页签、菜单项、输入框样子的框）：字要在框里面
    const control = element.closest('button, [role=tab], [role=menuitem], .mg-input, .mg-field');
    if (control && !clip) {
      const box = control.getBoundingClientRect();
      const over = Math.max(
        ...rects.map((r) =>
          Math.max(box.left - r.left, r.right - box.right, box.top - r.top, r.bottom - box.bottom),
        ),
      );
      if (over > 1.5) add('out-of-control', element, text, `超出 ${px(over)}px`);
    }
    // 折成几行：各段的上沿差出半行以上算另起一行
    const lines = [];
    for (const rect of rects) {
      if (!lines.some((top) => Math.abs(top - rect.top) < rect.height / 2)) lines.push(rect.top);
    }
    if (lines.length > 1 && text.length <= limits.shortText && !element.closest(limits.wraps)) {
      add('wrapped', element, text, `${lines.length} 行`);
    }
    const parts = rects.map((rect) => shownPart(element, rect)).filter(Boolean);
    texts.push({ element, text, rects: parts, layer: layer(element) });
  }

  // 输入框、下拉框里的值放不下
  const measureText = new OffscreenCanvas(1, 1).getContext('2d');
  const fields =
    'input:not([type=checkbox], [type=radio], [type=range], [type=file], [type=color]), textarea, select';
  for (const field of document.querySelectorAll(fields)) {
    const rect = field.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2 || !visible(field) || !onTop(field, rect)) continue;
    const value = field instanceof HTMLSelectElement ? field.selectedOptions[0]?.text : field.value;
    const shown = value || field.placeholder || '';
    if (!shown) continue;
    count++;
    const style = getComputedStyle(field);
    // 长的一段话（名字、内容）本来就在框里挪着看，数和短的值要整个看得见
    const short = shown.length <= limits.shortText || /^[-+\d\s.,:×#%]+$/.test(shown);
    if (field instanceof HTMLSelectElement) {
      measureText.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
      const room =
        field.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - 16;
      const need = measureText.measureText(shown).width;
      if (need > room + 1) add('select-clipped', field, shown, `差 ${px(need - room)}px`);
    } else if (field instanceof HTMLInputElement && short) {
      const over = field.scrollWidth - field.clientWidth;
      if (over > 1) add('input-clipped', field, shown, `差 ${over}px`);
    }
    // 空着的框里的提示字放不放得下。查找框的清除按钮空着时看不见、照样占地方，按字宽算不出来：把提示字当值填进去量
    if (field instanceof HTMLInputElement && !field.value && field.placeholder) {
      field.value = field.placeholder;
      const over = field.scrollWidth - field.clientWidth;
      field.value = '';
      if (over > 1) add('placeholder-clipped', field, shown, `差 ${over}px`);
    }
    // 字比框高
    const tall = parseFloat(style.fontSize) * 1.2;
    if (field instanceof HTMLInputElement && field.clientHeight + 0.5 < tall) {
      add('field-short', field, shown, `高 ${field.clientHeight}px`);
    }
  }

  // 两处字叠在一起
  const overlap = (a, b) => {
    const width = Math.min(a.right, b.right) - Math.max(a.left, b.left);
    const height = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
    return width > 1.5 && height > 2.5 ? [px(width), px(height)] : null;
  };
  for (let i = 0; i < texts.length; i++) {
    for (let j = i + 1; j < texts.length; j++) {
      const a = texts[i];
      const b = texts[j];
      if (a.layer !== b.layer || a.element === b.element) continue;
      if (a.element.contains(b.element) || b.element.contains(a.element)) continue;
      const hit = a.rects.flatMap((r) => b.rects.map((s) => overlap(r, s))).find(Boolean);
      if (hit) add('overlap', a.element, a.text, `和“${b.text.slice(0, 20)}”叠 ${hit.join('×')}px`);
    }
  }
  // 两个控件叠在一起
  const controls = [...document.querySelectorAll('button, input, select, textarea')]
    .filter((c) => visible(c))
    .map((c) => ({ c, r: shownPart(c.parentElement, c.getBoundingClientRect()), layer: layer(c) }))
    .filter(
      ({ c, r }) =>
        r && r.right - r.left > 2 && r.bottom - r.top > 2 && onTop(c, c.getBoundingClientRect()),
    );
  for (let i = 0; i < controls.length; i++) {
    for (let j = i + 1; j < controls.length; j++) {
      const a = controls[i];
      const b = controls[j];
      if (a.layer !== b.layer || a.c.contains(b.c) || b.c.contains(a.c)) continue;
      const hit = overlap(a.r, b.r);
      if (!hit) continue;
      const name = (c) => c.getAttribute('aria-label') ?? c.textContent.trim().slice(0, 20);
      add('controls-overlap', a.c, name(a.c), `和“${name(b.c)}”叠 ${hit.join('×')}px`);
    }
  }

  // 对话框：整个在窗口里，底下的按钮看得见
  for (const dialog of document.querySelectorAll(
    'dialog[open], [role=alertdialog], [role=dialog]',
  )) {
    if (!visible(dialog)) continue;
    const rect = dialog.getBoundingClientRect();
    const title = dialog.querySelector('h2, .mg-dialog-title')?.textContent ?? '';
    const out = Math.max(-rect.top, rect.bottom - view.height, -rect.left, rect.right - view.width);
    if (out > 0.5) add('dialog-outside', dialog, title, `超出 ${px(out)}px`);
    for (const button of dialog.querySelectorAll('.mg-dialog-actions button, button.mg-primary')) {
      const r = button.getBoundingClientRect();
      if (r.width === 0 || !visible(button)) continue;
      if (!onTop(button, r))
        add('button-hidden', button, button.textContent, '对话框底下的按钮看不见');
    }
  }
  // 选项栏、面板的横向滚动条
  for (const element of document.querySelectorAll('.mg-options, .mg-panel-body, .mg-dialog')) {
    if (!visible(element)) continue;
    const wider = element.scrollWidth - element.clientWidth;
    const scrolls = /auto|scroll/.test(getComputedStyle(element).overflowX);
    if (wider > 0.5 && scrolls) add('scroll-x', element, element.className, `宽出 ${wider}px`);
  }
  return { count, issues };
}

/** 页面面板露在最上面的是第几页、那一行多高、滚过了这一行的百分之几。 */
function topPageRow(page) {
  return page.evaluate(() => {
    const scroller = document.querySelector('.mg-pages');
    const top = scroller.getBoundingClientRect().top;
    const row = [...scroller.querySelectorAll('.mg-page-row')]
      .sort((a, b) => a.dataset.page - b.dataset.page)
      .find((found) => found.getBoundingClientRect().bottom > top + 1);
    const rect = row.getBoundingClientRect();
    return {
      page: Number(row.dataset.page) + 1,
      height: rect.height,
      past: Math.round(((top - rect.top) / rect.height) * 100),
    };
  });
}

/** 换字号时页面面板停在原来那一页上：虚拟列表的行高跟着字号变，滚动位置要跟着换算。 */
async function checkPagesKeepPlace() {
  const result = { id: '页面面板换字号', size: null, fontSize: null, screens: [], issues: [] };
  result.problems = [];
  results.push(result);
  const scratch = mkdtempSync(join(tmpdir(), 'magpdf-e2e-large-pages-'));
  const file = join(scratch, '三十页.pdf');
  const sheets = Array.from({ length: 30 }, (_, i) => `0 g 40 700 ${20 + i * 10} 20 re f`);
  writeFileSync(file, vectorPdf({ width: 210, height: 297 }, sheets));
  let running;
  let browser;
  try {
    running = await launchApp(appBin, [file], { scratch });
    const connection = await connect(running.port);
    browser = connection.browser;
    const { page } = connection;
    page.on('pageerror', (error) => result.problems.push(`异常：${error.message}`));
    await waitFor('界面起来了', () => page.evaluate(() => Boolean(window.__magpdf?.store)), 30_000);
    resizeWindow(running.app.pid, SIZES[0]);
    await sleep(1500);
    await tilesSettled(page, 1);
    await page.locator('.dv-tab', { hasText: /^页面$/ }).click();
    await page.locator('.mg-page-row').first().waitFor();
    await sleep(300);
    // 第 12 页露在最上面，往下滚过一点
    await page.evaluate(() => {
      const scroller = document.querySelector('.mg-pages');
      scroller.scrollTop = 11 * 168 + 40;
    });
    await sleep(500);
    const before = await topPageRow(page);
    assert.deepEqual([before.page, before.height], [12, 168]);
    for (const [step, preview, height] of [
      ['大', 'large', 172],
      ['标准', null, 168],
      ['再换大', 'large', 172],
      ['再换回', null, 168],
    ]) {
      await page.evaluate(
        (size) => window.__magpdf.store.getState().previewFontSize(size),
        preview,
      );
      await sleep(1000);
      const now = await topPageRow(page);
      console.log(
        `页面面板 换成${step}：最上面第 ${now.page} 页（滚过 ${now.past}%），行高 ${now.height}`,
      );
      if (
        now.page !== before.page ||
        now.height !== height ||
        Math.abs(now.past - before.past) > 3
      ) {
        result.problems.push(
          `换成${step}字号后页面面板最上面是第 ${now.page} 页（滚过 ${now.past}%、行高 ${now.height}），` +
            `原来是第 ${before.page} 页（滚过 ${before.past}%）`,
        );
      }
    }
  } catch (error) {
    result.problems.push(`中断：${error.stack ?? error}`);
  } finally {
    await browser?.close().catch(() => undefined);
    if (running && isRunning(running.app.pid)) running.app.kill();
    await cleanUp(scratch);
  }
}

/**
 * 这里多看几处：字体下拉（虚拟列表的行高跟着字号）、打印对话框展开“高级”和套打校准、每张纸打多页时的打印对话框、
 * 查找条、拼版对话框。
 */
async function moreScreens(page, { visit, state }) {
  await visit(
    '字体下拉',
    async () => {
      await state(() => window.__magpdf.store.getState().setTool('text'));
      await page.locator('.mg-options .mg-font-trigger').click();
      await page.locator('.mg-font-popup .mg-font-option').first().waitFor({ timeout: 15_000 });
    },
    async () => {
      await page.keyboard.press('Escape');
      await state(() => window.__magpdf.store.getState().setTool('select'));
    },
  );
  await visit('打印-高级', async () => {
    await runMenu(page, '文件', '打印…');
    await page.locator('.mg-print-advanced-toggle').click();
    await sleep(1000);
  });
  // 选了每张纸 4 页：缩放那一行换成“顺序”和边框。默认打印机是标签打印机的话没有“每张纸”，换成打到 PDF 的
  await visit('打印-多页', async () => {
    await runMenu(page, '文件', '打印…');
    const dialog = page.locator('.mg-print-dialog');
    await dialog.locator('select').first().selectOption('Microsoft Print to PDF');
    await dialog.getByLabel('每张纸', { exact: true }).selectOption('4');
    await sleep(1000);
  });
  // 查找条：输入以后有计数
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
  // 拼版缩放到格子：示意图里有页面，结论下面有缩小的提醒
  await visit('拼版-缩放', async () => {
    await runMenu(page, '页面', '拼版…');
    const fit = page.locator('.mg-impose-dialog label', { hasText: '缩放到正好放进格子' });
    await fit.locator('input').check();
  });
}

const results = [];

/** 一种窗口大小、一种字号和颜色走一遍全部画面。 */
async function walkThrough(size, { fontSize, theme }) {
  const id = `${size.width}x${size.height}-${fontSize}-${theme}`;
  const result = { id, size, fontSize, theme, screens: [], issues: [], problems: [] };
  results.push(result);
  const scratch = mkdtempSync(join(tmpdir(), 'magpdf-e2e-large-font-'));
  let running;
  let browser;
  try {
    let page;
    ({ running, browser, page } = await openSample(appBin, scratch, { theme, fontSize }));
    page.on('pageerror', (error) => result.problems.push(`异常：${error.message}`));
    resizeWindow(running.app.pid, size);
    await sleep(1500);
    assert.equal(
      await page.evaluate(() =>
        getComputedStyle(document.documentElement).getPropertyValue('--mg-font-size').trim(),
      ),
      fontSize === 'large' ? '14px' : '12px',
    );
    const view = async (name, hover = false) => {
      if (!hover) await page.mouse.move(2, 2);
      await sleep(250);
      const found = await page.evaluate(measure, LIMITS);
      result.screens.push({ name, count: found.count });
      for (const issue of found.issues) result.issues.push({ screen: name, ...issue });
      const number = String(result.screens.length).padStart(2, '0');
      const file = `large-font-${id}-${number}-${name.replace(/[\\/:*?"<>|]/g, '')}.png`;
      await page.screenshot({ path: join(shots, file) });
    };
    await walkScreens(page, {
      view,
      problem: (message) => result.problems.push(message),
      extra: (tools) => moreScreens(page, tools),
    });
  } catch (error) {
    result.problems.push(`中断：${error.stack ?? error}`);
  } finally {
    await browser?.close().catch(() => undefined);
    if (running && isRunning(running.app.pid)) running.app.kill();
    await cleanUp(scratch);
  }
}

// 上一次留下的截图先删掉。用 unlinkSync：这台机器的 Node 24.11 在 Windows 上 rmSync 删单个中文名的文件会直接崩掉
for (const name of readdirSync(shots)) {
  if (/^large-font-.*\.png$/.test(name)) unlinkSync(join(shots, name));
}
// 三遍各开各的程序，同时跑
for (const size of SIZES) await Promise.all(RUNS.map((run) => walkThrough(size, run)));
await checkPagesKeepPlace();

/** 同一种窗口大小、同一屏、同一处、同一样毛病：标准字号下就有的。 */
const key = (issue) => `${issue.screen}｜${issue.kind}｜${issue.where}｜${issue.text}`;
let failed = 0;
for (const result of results) {
  if (!result.size) {
    for (const problem of result.problems) console.log(`  ! ${problem}`);
    failed += result.problems.length;
    continue;
  }
  const base = results.find(
    (other) =>
      other.fontSize === 'standard' &&
      other.size.width === result.size.width &&
      other.size.height === result.size.height,
  );
  const before = new Set(base.issues.map(key));
  const isNew = (issue) => result.fontSize !== 'standard' && !before.has(key(issue));
  result.new = result.issues.filter(isNew);
  const count = result.screens.reduce((sum, screen) => sum + screen.count, 0);
  console.log(
    `${result.id}：${result.screens.length} 屏、${count} 处字，记下 ${result.issues.length} 处` +
      (result.fontSize === 'standard'
        ? '（对照）'
        : `，其中大字号新出现的 ${result.new.length} 处`),
  );
  for (const issue of result.new) {
    console.log(
      `  ✗ ${issue.screen}｜${issue.kind}｜${issue.text}｜${issue.where}｜${issue.detail}`,
    );
  }
  for (const problem of result.problems) console.log(`  ! ${problem}`);
  failed += result.new.length + result.problems.length;
}
writeFileSync(join(shots, 'large-font.json'), JSON.stringify(results, null, 2));
assert.equal(
  failed,
  0,
  '大字号下有字被裁掉、折行、叠在一起，有画面没打开，或者换字号后列表没停在原处',
);
console.log('界面字号“大”：通过');
