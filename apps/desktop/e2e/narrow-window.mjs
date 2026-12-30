/**
 * 端到端：小屏幕上界面放得下（《交互设计》5、5.1、5.3、5.7）。
 *
 * 界面字号“标准”“大”各开一次程序（偏好设置 ui.fontSize），按下面 CASES 表里的几种窗口依次调大小，每种都量：
 *   - 选项栏：每种工具（没选中、选中一个、选中几个）和自由变换，不出横向滚动条，最后一个控件离右边色块至少 6 px，
 *     数值框放得下“1234.56”、单位不被切掉
 *   - 右边栏：上下两组的高度比例；下面一组五个标签都看得见、不出“∨3”，“×”只在选中的标签上、名字是中文
 *   - 左边“组件”标签的文字和下面的搜索框对齐；组件名不截断（默认宽、拖到最窄）
 *   - 属性面板没选中对象时写当前页的情况
 *   - 识别面板只有一条滚动条（样张一页四十行字，结果列表放不下），上下两段的控件不跑出面板，查找框的提示字放得下
 *   - 查找条整个在画布里（让出标尺），提示字、计数放得下，三个按钮都看得见
 *   - 拼版对话框整个在窗口里，按钮和结论看得见（放得下和放不下两种）；设置那一列放不下时竖着滚、不横着滚，能滚到底，
 *     示意图不超出它那一列。这一条在最小的窗口（960×600）里也量
 * 不对的地方逐条打印（哪种窗口、哪个工具、超出多少），最后有不对的就失败。
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/narrow-window.mjs
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *
 * 结果打印成一行 JSON，截图存到 tests/out/e2e/narrow-window-*.png（大字号的叫 narrow-window-large-*.png）。
 * 测试窗口不抢焦点，不动真实的鼠标键盘。
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  cleanUp,
  connect,
  isRunning,
  launchApp,
  repo,
  requestWindowClose,
  resizeWindow,
  runMenu,
  sleep,
  tilesSettled,
  waitFor,
} from './harness.mjs';

/**
 * 要量的窗口（外框大小，和 MAGPDF_E2E_WINDOW 一样的意思），按需加行。
 * `share`：右边上面一组占两组高度的比例（工作台矮于 760 px 时 1/2，否则 5/8）。
 */
const CASES = [
  { window: { width: 1280, height: 720 }, share: 1 / 2 },
  { window: { width: 1366, height: 728 }, share: 1 / 2 },
  { window: { width: 1920, height: 1040 }, share: 5 / 8 },
];
/** 主窗口的最小大小（tauri.conf.json 的 minWidth、minHeight） */
const SMALLEST = { width: 960, height: 600 };
/** 选项栏要量的工具；`shape` 是形状工具画哪一种 */
const TOOLS = [
  { tool: 'select' },
  { tool: 'text' },
  { tool: 'shape', shape: 'rect' },
  { tool: 'shape', shape: 'roundRect' },
  { tool: 'shape', shape: 'ellipse' },
  { tool: 'shape', shape: 'line' },
  { tool: 'eyedropper' },
  { tool: 'crop' },
  { tool: 'hand' },
  { tool: 'zoom' },
];
const EXPECT = {
  /** 选项栏最后一个控件离色块至少这么远，px */
  swatchGap: 6,
  /** 数值框至少放得下这么多字 */
  digits: '1234.56',
  /** 右边下面一组的标签 */
  tabs: ['图层', '页面', '历史记录', '导航器', '识别'],
  /** 组件面板拖到最窄的宽度，px */
  narrowComponents: 200,
};

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);
/** 界面字号的两档：量的时候写进设置，真的按那一档开 */
const FONT_SIZES = [
  { fontSize: 'standard', px: '12px', label: '', shotName: 'narrow-window' },
  { fontSize: 'large', px: '14px', label: '大字 ', shotName: 'narrow-window-large' },
];
const shots = join(repo, 'tests/out/e2e');
mkdirSync(shots, { recursive: true });
const work = mkdtempSync(join(tmpdir(), 'magpdf-e2e-narrow-'));
const file = join(work, '装箱单.pdf');
writeFileSync(file, packingList());

const problems = [];
const result = { cases: {} };
try {
  for (const size of FONT_SIZES) await measureAll(size);
} finally {
  rmSync(work, { recursive: true, force: true });
}
console.log(JSON.stringify(result));
assert.equal(problems.length, 0, `小窗口里有 ${problems.length} 处不对：\n${problems.join('\n')}`);

/** 一档字号开一次程序，几种窗口都量一遍。 */
async function measureAll({ fontSize, px, label, shotName }) {
  const scratch = mkdtempSync(join(tmpdir(), 'magpdf-e2e-narrow-run-'));
  const roaming = join(scratch, 'data', 'roaming');
  mkdirSync(roaming, { recursive: true });
  writeFileSync(join(roaming, 'settings.json'), JSON.stringify({ fmt: 1, ui: { fontSize } }));
  let running;
  let browser;
  try {
    running = await launchApp(appBin, [file], { scratch });
    const connection = await connect(running.port);
    browser = connection.browser;
    const { page } = connection;
    page.on('pageerror', (error) => problems.push(`${label}页面里抛了异常：${error.message}`));
    await waitFor('界面起来了', () => page.evaluate(() => Boolean(window.__magpdf?.store)), 30_000);
    await tilesSettled(page, 1);
    assert.equal(
      await page.evaluate(() =>
        getComputedStyle(document.documentElement).getPropertyValue('--mg-font-size').trim(),
      ),
      px,
    );
    const ids = await page.evaluate(() => {
      const state = window.__magpdf.store.getState();
      const doc = state.documents[state.activeDocumentId];
      return {
        doc: doc.snapshot.id,
        paths: doc.snapshot.pages[0].objects.filter((o) => o.type === 'path').map((o) => o.id),
      };
    });
    assert.ok(ids.paths.length >= 2, '样张要有两个图形对象');
    // 先识别一次：识别面板开在右下那一组，几种窗口沿用这次的结果
    await runMenu(page, '文字', '识别当前页文字');
    await waitFor('识别完', () => recognized(page), 90_000, 200);
    await page.locator('.dv-tab', { hasText: /^图层$/ }).click();

    for (const item of CASES) {
      const name = `${item.window.width}x${item.window.height}`;
      const check = (ok, what) => {
        if (!ok) problems.push(`${label}${name}：${what}`);
      };
      await resize(page, running.app.pid, item.window);
      result.cases[`${label}${name}`] = {
        options: await checkOptions(page, ids, `${shotName}-${name}`, check),
        dock: await checkDock(page, item.share, check),
        components: await checkComponents(page, `${shotName}-${name}`, check),
      };
      await checkProperties(page, check);
      result.cases[`${label}${name}`].recognition = await checkRecognition(
        page,
        `${shotName}-${name}`,
        check,
      );
      await page.screenshot({ path: join(shots, `${shotName}-${name}.png`) });
      await checkFind(page, `${shotName}-${name}`, check);
      await checkImpose(page, `${shotName}-${name}`, check);
      // 下一种窗口从“图层”在前面量起
      await page.locator('.dv-tab', { hasText: /^图层$/ }).click();
    }
    // 最小的窗口只量拼版对话框：设置多，这时一定要能滚到底，结论和按钮一直看得见
    await resize(page, running.app.pid, SMALLEST);
    await checkImpose(page, `${shotName}-960x600`, (ok, what) => {
      if (!ok) problems.push(`${label}960x600：${what}`);
    });
    requestWindowClose(running.app.pid);
    await waitFor('窗口退出', () => !isRunning(running.app.pid), 10_000).catch(() => undefined);
  } finally {
    await browser?.close().catch(() => undefined);
    if (running && isRunning(running.app.pid)) running.app.kill();
    await cleanUp(scratch);
  }
}

/** 调窗口大小，等界面跟上。 */
async function resize(page, pid, size) {
  resizeWindow(pid, size);
  await page.waitForFunction(
    (width) => Math.abs(window.innerWidth * window.devicePixelRatio - width) <= 48,
    size.width,
    { timeout: 10_000 },
  );
  await frames(page);
  await sleep(300);
}

/** 等两帧：状态改了以后排版跟上。 */
function frames(page) {
  return page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))),
  );
}

/** 选项栏那一条在页面上的位置，截它用。 */
function barClip(page) {
  return page.evaluate(() => {
    const box = document.querySelector('.mg-topbar').getBoundingClientRect();
    return { x: 0, y: box.top, width: innerWidth, height: box.height };
  });
}

/** 选项栏：各工具 × 选中几个对象，和自由变换。`shot` 是截图名字的开头。返回放不下的那些。 */
async function checkOptions(page, ids, shot, check) {
  const select = (list) =>
    page.evaluate(
      ([doc, list]) => window.__magpdf.store.getState().setSelection(doc, list),
      [ids.doc, list],
    );
  const picks = { 没选中: [], 选中一个: ids.paths.slice(0, 1), 选中两个: ids.paths.slice(0, 2) };
  const worst = {};
  const verify = async (label) => {
    await frames(page);
    const measured = await measureOptions(page, EXPECT.digits);
    check(measured.over <= 0, `选项栏 ${label}：超出 ${measured.over} px`);
    check(
      measured.gap >= EXPECT.swatchGap,
      `选项栏 ${label}：最后一个控件（${measured.last}）离色块 ${measured.gap} px`,
    );
    for (const field of measured.narrow) check(false, `选项栏 ${label}：${field}`);
    worst[label] = measured.gap;
  };
  for (const { tool, shape } of TOOLS) {
    await page.evaluate(
      ([tool, shape]) => {
        const state = window.__magpdf.store.getState();
        if (shape) state.setShapeSettings({ shape });
        state.setTool(tool);
      },
      [tool, shape ?? null],
    );
    const label = shape ? `${tool}(${shape})` : tool;
    for (const [which, list] of Object.entries(picks)) {
      await select(list);
      await verify(`${label} ${which}`);
      if (which === '选中一个') {
        await page.screenshot({
          path: join(shots, `${shot}-bar-${tool}${shape ? `-${shape}` : ''}.png`),
          clip: await barClip(page),
        });
      }
    }
  }
  await page.evaluate(() => window.__magpdf.store.getState().setTool('select'));
  await select(ids.paths.slice(0, 1));
  await page.keyboard.press('Control+t');
  await page.locator('.mg-transform-bar').waitFor();
  await verify('自由变换');
  await page.screenshot({
    path: join(shots, `${shot}-bar-transform.png`),
    clip: await barClip(page),
  });
  await page.keyboard.press('Escape');
  await select([]);
  await frames(page);
  return { 最小间距: Math.min(...Object.values(worst)) };
}

/** 量一次选项栏：超出多少、最后一个控件离色块多远、放不下字的框。 */
function measureOptions(page, digits) {
  return page.evaluate((digits) => {
    const bar = document.querySelector('.mg-options');
    const swatches = document.querySelector('.mg-topbar .mg-swatches').getBoundingClientRect();
    let right = 0;
    let last = '';
    for (const element of bar.querySelectorAll('button, input, select, label, span, div')) {
      const box = element.getBoundingClientRect();
      if (box.width <= 1 || box.height <= 1 || box.right <= right) continue;
      right = box.right;
      const text = element.getAttribute('aria-label') ?? element.textContent ?? '';
      last = `${element.tagName.toLowerCase()} ${text.slice(0, 10)}`;
    }
    const canvas = document.createElement('canvas').getContext('2d');
    const textWidth = (element, text) => {
      const style = getComputedStyle(element);
      canvas.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
      return canvas.measureText(text).width;
    };
    const narrow = [];
    for (const input of bar.querySelectorAll('input')) {
      if (['checkbox', 'radio', 'color', 'range'].includes(input.type)) continue;
      if (input.getBoundingClientRect().width === 0) continue;
      const style = getComputedStyle(input);
      // 能写字的地方：边框、内边距以外（输入框的 clientWidth 在 WebView2 里不带内边距，不能拿它减）
      const room =
        input.getBoundingClientRect().width -
        parseFloat(style.borderLeftWidth) -
        parseFloat(style.borderRightWidth) -
        parseFloat(style.paddingLeft) -
        parseFloat(style.paddingRight);
      const label = input.closest('[title]')?.title ?? input.getAttribute('aria-label') ?? '';
      // 色值框写 #RRGGBB，别的是数值框
      const sample = input.value.startsWith('#') ? '#000000' : digits;
      const need = textWidth(input, sample);
      if (room < need - 0.5) {
        narrow.push(
          `“${label}”框里只有 ${Math.round(room)} px，写 ${sample} 要 ${Math.ceil(need)} px`,
        );
      }
    }
    for (const unit of bar.querySelectorAll('.mg-field-unit')) {
      const box = unit.getBoundingClientRect();
      if (box.width === 0) continue;
      const clipped = unit.scrollWidth - unit.clientWidth > 0.5;
      if (clipped || box.right > bar.getBoundingClientRect().right + 0.5) {
        narrow.push(`单位“${unit.textContent}”被切掉了`);
      }
    }
    return {
      over: bar.scrollWidth - bar.clientWidth,
      gap: Math.floor(swatches.left - right),
      last,
      narrow,
    };
  }, digits);
}

/** 右边栏：上下两组的比例、下面一组的标签。 */
async function checkDock(page, share, check) {
  const dock = await page.evaluate(() => {
    const groups = [...document.querySelectorAll('.dv-groupview')].map((group) => {
      const clip = group.querySelector('.dv-scrollable')?.getBoundingClientRect();
      const tabs = [...group.querySelectorAll('.dv-tab')].map((tab) => {
        const box = tab.getBoundingClientRect();
        const seen = clip
          ? Math.max(0, Math.min(box.right, clip.right) - Math.max(box.left, clip.left))
          : box.width;
        const close = tab.querySelector('.dv-default-tab-action');
        return {
          name: tab.textContent.trim(),
          active: tab.classList.contains('dv-active-tab'),
          visible: seen / (box.width || 1),
          close: close?.checkVisibility() ? close.getAttribute('aria-label') : null,
        };
      });
      const overflow = group.querySelector('.dv-tabs-overflow-dropdown-root')?.textContent ?? '';
      return { height: group.getBoundingClientRect().height, tabs, overflow };
    });
    const having = (title) => groups.find((g) => g.tabs.some((tab) => tab.name === title));
    return { upper: having('属性'), lower: having('图层') };
  });
  const { upper, lower } = dock;
  const total = upper.height + lower.height;
  check(
    Math.abs(upper.height - total * share) <= 2,
    `右边上下两组高 ${upper.height}/${lower.height}，上组应占 ${share}`,
  );
  checkTabs(lower, check);
  return { 上: Math.round(upper.height), 下: Math.round(lower.height) };
}

/** 下面一组的标签：都看得见、不出“∨3”，只有选中的有“×”。 */
function checkTabs(group, check) {
  check(
    JSON.stringify(group.tabs.map((tab) => tab.name)) === JSON.stringify(EXPECT.tabs),
    `右边下面一组的标签是 ${group.tabs.map((tab) => tab.name).join('、')}`,
  );
  check(!group.overflow.trim(), `右边下面一组的标签放不下，出了“${group.overflow.trim()}”`);
  for (const tab of group.tabs) {
    check(tab.visible >= 0.99, `标签“${tab.name}”只露出 ${Math.round(tab.visible * 100)}%`);
    if (tab.active)
      check(tab.close === `关闭${tab.name}面板`, `“${tab.name}”的“×”名字是 ${tab.close}`);
    else check(tab.close === null, `没选中的标签“${tab.name}”还露着“×”`);
  }
}

/** 组件面板：标题和搜索框对齐，默认宽和拖到最窄时组件名都不截断。 */
async function checkComponents(page, shot, check) {
  const measure = () =>
    page.evaluate(() => {
      const panel = document.querySelector('.mg-components-panel');
      const group = panel.closest('.dv-groupview');
      const title = group.querySelector('.dv-default-tab-content');
      const search = panel.querySelector('.mg-panel-search');
      const names = [...panel.querySelectorAll('.mg-comp-name')].filter((n) => n.checkVisibility());
      const cut = names
        .filter((span) => {
          const card = span.closest('.mg-comp-item').getBoundingClientRect();
          const box = span.getBoundingClientRect();
          return (
            span.scrollWidth - span.clientWidth > 0.5 ||
            box.top < card.top - 0.5 ||
            box.bottom > card.bottom + 0.5 ||
            box.left < card.left - 0.5 ||
            box.right > card.right + 0.5
          );
        })
        .map((span) => span.textContent);
      return {
        width: Math.round(group.getBoundingClientRect().width),
        count: names.length,
        cut,
        title: title.getBoundingClientRect().left - group.getBoundingClientRect().left,
        search: search.getBoundingClientRect().left - group.getBoundingClientRect().left,
      };
    });
  const usual = await measure();
  check(usual.count > 10, `组件面板只看到 ${usual.count} 个组件`);
  check(usual.cut.length === 0, `组件面板 ${usual.width} px 宽时截断了：${usual.cut.join('、')}`);
  check(
    Math.abs(usual.title - usual.search) <= 1,
    `“组件”标题在左边 ${usual.title} px，搜索框在 ${usual.search} px`,
  );
  const edge = await page.evaluate(() => {
    const box = document
      .querySelector('.mg-components-panel')
      .closest('.dv-groupview')
      .getBoundingClientRect();
    return { x: box.right, y: box.top + 200 };
  });
  const drag = async (from, to) => {
    await page.mouse.move(from, edge.y);
    await page.mouse.down();
    await page.mouse.move(to, edge.y, { steps: 6 });
    await page.mouse.up();
    await frames(page);
    await sleep(200);
  };
  await drag(edge.x, edge.x - (usual.width - EXPECT.narrowComponents) - 40);
  const narrow = await measure();
  check(
    Math.abs(narrow.width - EXPECT.narrowComponents) <= 1,
    `组件面板拖到最窄是 ${narrow.width} px`,
  );
  check(
    narrow.cut.length === 0,
    `组件面板 ${narrow.width} px 宽时截断了：${narrow.cut.join('、')}`,
  );
  await page.screenshot({ path: join(shots, `${shot}-components.png`) });
  const now = await page.evaluate(
    () =>
      document
        .querySelector('.mg-components-panel')
        .closest('.dv-groupview')
        .getBoundingClientRect().right,
  );
  await drag(now, edge.x);
  return { 默认宽: usual.width, 最窄: narrow.width };
}

/** 属性面板没选中对象时写当前页的情况。 */
async function checkProperties(page, check) {
  const facts = await page.evaluate(() => {
    const section = document.querySelector('.mg-properties-panel .mg-current-page');
    return section
      ? {
          text: section.textContent,
          button: section.querySelector('button')?.textContent ?? null,
        }
      : null;
  });
  check(facts !== null, '属性面板没选中对象时没写当前页');
  if (!facts) return;
  for (const part of ['第 1 页（共 1 页）', '210.00 × 297.00 mm（A4）', '纵向', '对象']) {
    check(facts.text.includes(part), `属性面板当前页里没有“${part}”：${facts.text}`);
  }
  check(facts.button === '页面属性…', `属性面板当前页的按钮是 ${facts.button}`);
}

/** 第 1 页识别完了没有（失败也算完）。 */
function recognized(page) {
  return page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    const first = state.documents[state.activeDocumentId]?.ocr?.[0];
    return first && first.status !== 'running' ? first.status : null;
  });
}

/** 识别面板：查滚动条条数和上下两段；“识别”在前面时下面一组的标签也要放得下。 */
async function checkRecognition(page, shot, check) {
  await page.locator('.dv-tab', { hasText: /^识别$/ }).click();
  await frames(page);
  await sleep(300);
  const measured = await page.evaluate(() => {
    const panel = document.querySelector('.mg-ocr-panel');
    const body = panel.querySelector('.mg-panel-body').getBoundingClientRect();
    const scrolls = [panel, ...panel.querySelectorAll('*')]
      .filter((element) => {
        const style = getComputedStyle(element);
        return (
          /(auto|scroll)/.test(style.overflowY) && element.scrollHeight > element.clientHeight + 1
        );
      })
      .map((element) => element.className);
    // 整个面板一起滚时下面的按钮本来就可能在下面看不见
    const fixed = panel.classList.contains('mg-ocr-scroll-whole')
      ? []
      : ['.mg-ocr-controls', '.mg-ocr-bottom'];
    const outside = fixed.filter((selector) => {
      const box = panel.querySelector(selector).getBoundingClientRect();
      return box.top < body.top - 0.5 || box.bottom > body.bottom + 0.5;
    });
    // 查找框里的提示字整个看得见。框里的清除按钮空着时看不见、照样占地方，按字宽算不出来：把提示字当值填进去量
    const search = panel.querySelector('.mg-panel-search-input');
    search.value = search.placeholder;
    const hintOver = search.scrollWidth - search.clientWidth;
    search.value = '';
    return {
      hintOver,
      lines: panel.querySelectorAll('.mg-ocr-line').length,
      whole: panel.classList.contains('mg-ocr-scroll-whole'),
      height: Math.round(body.height),
      middle: Math.round(panel.querySelector('.mg-ocr-middle').getBoundingClientRect().height),
      scrolls,
      outside,
      wide: panel.querySelector('.mg-panel-body').scrollWidth - body.width,
    };
  });
  check(measured.lines >= 30, `识别面板只列出 ${measured.lines} 行`);
  check(
    measured.scrolls.length === 1,
    `识别面板有 ${measured.scrolls.length} 条滚动条：${measured.scrolls.join('、')}`,
  );
  check(
    measured.whole || measured.middle >= 120,
    `识别面板中间只有 ${measured.middle} px，却没有整个面板一起滚`,
  );
  check(measured.outside.length === 0, `识别面板的 ${measured.outside.join('、')} 跑出了面板`);
  check(measured.wide <= 0.5, `识别面板横向超出 ${measured.wide} px`);
  check(measured.hintOver <= 0, `识别面板查找框的提示字放不下，差 ${measured.hintOver} px`);
  await page.screenshot({ path: join(shots, `${shot}-ocr.png`) });
  // 这组的标签在“识别”选中时也要放得下
  const lower = await page.evaluate(() => {
    const group = document.querySelector('.mg-ocr-panel').closest('.dv-groupview');
    const clip = group.querySelector('.dv-scrollable').getBoundingClientRect();
    return {
      overflow: group.querySelector('.dv-tabs-overflow-dropdown-root')?.textContent ?? '',
      tabs: [...group.querySelectorAll('.dv-tab')].map((tab) => {
        const box = tab.getBoundingClientRect();
        const close = tab.querySelector('.dv-default-tab-action');
        return {
          name: tab.textContent.trim(),
          active: tab.classList.contains('dv-active-tab'),
          visible:
            Math.max(0, Math.min(box.right, clip.right) - Math.max(box.left, clip.left)) /
            box.width,
          close: close?.checkVisibility() ? close.getAttribute('aria-label') : null,
        };
      }),
    };
  });
  checkTabs(lower, check);
  return { 面板高: measured.height, 中间高: measured.middle, 整个滚: measured.whole };
}

/** 查找条：浮在画布右上角，整个在画布里（不盖标尺），提示字、计数、按钮都放得下。 */
async function checkFind(page, shot, check) {
  await runMenu(page, '编辑', '查找…');
  const input = page.locator('.mg-find-input:visible');
  await input.fill('item');
  const count = page.locator('.mg-find-bar:visible .mg-find-count');
  // 四十行，每行一处
  await waitFor('找完', async () => /\/40$/.test(await count.textContent()), 10_000, 100);
  await frames(page);
  const measured = await page.evaluate(() => {
    const bar = [...document.querySelectorAll('.mg-find-bar')].find((n) => n.checkVisibility());
    const box = bar.getBoundingClientRect();
    const area = bar.closest('.mg-canvas-area').getBoundingClientRect();
    const ruler = Number.parseFloat(getComputedStyle(bar).getPropertyValue('--mg-ruler-size'));
    const field = bar.querySelector('input');
    const typed = field.value;
    field.value = field.placeholder;
    const hintOver = field.scrollWidth - field.clientWidth;
    field.value = typed;
    const counter = bar.querySelector('.mg-find-count');
    const hidden = [...bar.querySelectorAll('button')].filter((button) => {
      const rect = button.getBoundingClientRect();
      return rect.width < 8 || rect.right > box.right + 0.5;
    });
    return {
      outside: Math.max(area.left + ruler - box.left, box.right - area.right, area.top - box.top),
      hintOver,
      countOver: counter.scrollWidth - counter.clientWidth,
      hidden: hidden.length,
    };
  });
  check(measured.outside <= 0.5, `查找条超出画布 ${measured.outside} px`);
  check(measured.hintOver <= 0, `查找框的提示字放不下，差 ${measured.hintOver} px`);
  check(measured.countOver <= 0, `查找条的计数放不下，差 ${measured.countOver} px`);
  check(measured.hidden === 0, `查找条有 ${measured.hidden} 个按钮看不全`);
  await page.screenshot({ path: join(shots, `${shot}-find.png`) });
  await input.press('Escape');
}

/**
 * 拼版对话框。缩放到正好放进格子时示意图里画出页面、结论下面多一行缩小的提醒；实际大小时这张 A4 放不进格子，
 * 出的是长长的原因。两种都量，设置那一列还要能滚到底。`shot` 是截图名字的开头。
 */
async function checkImpose(page, shot, check) {
  await runMenu(page, '页面', '拼版…');
  const dialog = page.locator('.mg-impose-dialog');
  await dialog.waitFor({ timeout: 10_000 });
  const choose = async (text) => {
    await dialog.locator('label', { hasText: text }).locator('input').check();
    await frames(page);
  };
  await choose('缩放到正好放进格子');
  checkImposeFrame(await measureImpose(page), check);
  await page.screenshot({ path: join(shots, `${shot}-impose.png`) });

  const bottom = await page.evaluate(() => {
    const settings = document.querySelector('.mg-impose-settings');
    const scrolls = settings.scrollHeight - settings.clientHeight > 1;
    settings.scrollTop = settings.scrollHeight;
    const box = settings.getBoundingClientRect();
    const last = [...settings.querySelectorAll('input')].at(-1).getBoundingClientRect();
    return { scrolls, below: last.bottom - box.bottom };
  });
  check(bottom.below <= 0.5, `拼版对话框滚到底，最后一项还差 ${bottom.below} px 看不见`);
  if (bottom.scrolls) {
    await page.screenshot({ path: join(shots, `${shot}-impose-bottom.png`) });
  }

  await choose('实际大小');
  const problem = await measureImpose(page);
  checkImposeFrame(problem, check);
  check(problem.reason.includes('放不下'), `实际大小时没说放不下：“${problem.reason}”`);
  check(problem.submit.disabled, '放不下时“拼版”没有灰掉');
  check(
    problem.submit.title === problem.reason,
    `灰着的“拼版”停上去说的是“${problem.submit.title}”`,
  );
  await page.screenshot({ path: join(shots, `${shot}-impose-problem.png`) });
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached', timeout: 10_000 });
}

/** 量拼版对话框：超出窗口多少、按钮和结论看不看得全、设置那一列和示意图超出多少。 */
function measureImpose(page) {
  return page.evaluate(() => {
    const frame = document.querySelector('.mg-impose-dialog').getBoundingClientRect();
    const rect = (selector) =>
      document.querySelector(`.mg-impose-dialog ${selector}`).getBoundingClientRect();
    const settings = document.querySelector('.mg-impose-settings');
    const column = rect('.mg-impose-preview');
    const drawing = rect('.mg-impose-preview > svg');
    const result = rect('.mg-impose-result');
    const buttons = [...document.querySelectorAll('.mg-impose-form > footer button')];
    const submit = document.querySelector('.mg-impose-form > footer button.mg-primary');
    return {
      outside: Math.max(
        -frame.top,
        frame.bottom - innerHeight,
        -frame.left,
        frame.right - innerWidth,
      ),
      hidden: buttons.filter((button) => {
        const box = button.getBoundingClientRect();
        return box.height < 8 || box.bottom > frame.bottom + 0.5 || box.right > frame.right + 0.5;
      }).length,
      result: Math.max(result.bottom - frame.bottom, result.right - frame.right),
      wide: settings.scrollWidth - settings.clientWidth,
      drawing: Math.max(drawing.bottom - column.bottom, drawing.right - column.right),
      reason: document.querySelector('.mg-impose-result [role="alert"]')?.textContent ?? '',
      submit: { disabled: submit.disabled, title: submit.title },
    };
  });
}

function checkImposeFrame(measured, check) {
  check(measured.outside <= 0.5, `拼版对话框超出窗口 ${measured.outside} px`);
  check(measured.hidden === 0, `拼版对话框有 ${measured.hidden} 个按钮看不全`);
  check(measured.result <= 0.5, `拼版对话框的结论超出对话框 ${measured.result} px`);
  check(measured.wide <= 0.5, `拼版对话框设置那一列横着超出 ${measured.wide} px`);
  check(measured.drawing <= 0.5, `拼版示意图超出它那一列 ${measured.drawing} px`);
}

/** 一页 A4 装箱单：两个色块（给“选中”用），四十行字（识别出来列表放不下）。 */
function packingList() {
  const lines = Array.from({ length: 40 }, (_, i) => {
    const n = String(i + 1).padStart(2, '0');
    return `BT /F1 12 Tf 0 g 60 ${720 - i * 16} Td (ITEM ${n}  CARTON ${1000 + i}  QTY ${i * 7 + 3}) Tj ET`;
  });
  const content = [
    '0.9 0.3 0.2 rg 60 760 120 40 re f',
    '0.2 0.4 0.9 rg 220 760 120 40 re f',
    ...lines,
  ].join('\n');
  const bodies = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595.28 841.89] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
  ];
  let pdf = '%PDF-1.7\n';
  const offsets = bodies.map((body, i) => {
    const at = pdf.length;
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return at;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${bodies.length + 1}\n0000000000 65535 f \n`;
  for (const at of offsets) pdf += `${String(at).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${bodies.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return pdf;
}
