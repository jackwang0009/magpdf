/**
 * 端到端脚本共用的一套画面（浅色界面、大字号都逐屏看它）：
 *
 *   主界面（选中对象、参考线、网格）→ 左右两边每个面板 → 每个菜单和右键菜单 → 二十来个对话框（打印预览、拆分预览、
 *   模板库、印章库……）→ 原位编辑（换字体的下划线和提示、浅色字配深底）→ 组件悬停大图、状态栏提醒、拖文件进来的提示
 *   → 关掉文档后的启动页。
 *
 * `openSample` 打开软件和样本，`walkScreens` 一屏一屏走过去，每一屏调一次调用方给的 `view`。会弹系统对话框、会打印的
 * 命令在页面里截住，当作点了取消；系统剪贴板换成页面里的假的。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  connect,
  dragTextBox,
  fakeClipboard,
  interceptCommands,
  launchApp,
  openOverlayDialog,
  OUTSIDE_COMMANDS,
  pageToScreen,
  runMenu,
  samplePdf,
  sleep,
  tilesSettled,
  waitFor,
} from './harness.mjs';
import { xlsx } from './xlsx-builder.mjs';

/** 样本第 1 页上的几个对象（页面坐标，pt，左上角为原点）。 */
const PATH = [120, 112];
const TEXT = [120, 198];
const IMAGE = [140, 342];

/**
 * 在 `scratch` 里写好设置（`ui` 那一节）和样本“提单.pdf”，打开软件，等页面画出来。交回 `{ running, browser, page }`；
 * 收尾由调用方做。
 */
export async function openSample(appBin, scratch, ui) {
  const roaming = join(scratch, 'data', 'roaming');
  mkdirSync(roaming, { recursive: true });
  writeFileSync(join(roaming, 'settings.json'), JSON.stringify({ fmt: 1, ui }));
  const file = join(scratch, '提单.pdf');
  writeFileSync(file, samplePdf());
  // 批量生成“按表格”选的表格：有一个件数写错，问题和“跳过”那几行都能看到
  const table = join(scratch, '装箱单.xlsx');
  writeFileSync(
    table,
    xlsx('装箱单', [
      ['PO号', '件数', '目的港'],
      ['PO-1', '2', '汉堡'],
      ['PO-2', '两箱', ''],
    ]),
  );
  const running = await launchApp(appBin, [file], {
    scratch,
    env: { MAGPDF_OVERLAY_BASE: file, MAGPDF_TABLE_FILE: table },
  });
  try {
    const { browser, page } = await connect(running.port);
    await waitFor('界面起来了', () => page.evaluate(() => Boolean(window.__magpdf?.store)), 30_000);
    await tilesSettled(page, 1);
    // 这两个命令不弹对话框（文件由上面的环境变量指定），照发
    await interceptCommands(
      page,
      OUTSIDE_COMMANDS.filter((name) => !['overlay_pick_base', 'batch_table_pick'].includes(name)),
    );
    await fakeClipboard(page);
    return { running, browser, page };
  } catch (error) {
    running.app.kill();
    throw error;
  }
}

/**
 * 一屏一屏走过去。`view(name, hover)` 在每一屏调一次（`hover` 时指针要停在原处，移开悬停大图、子菜单就收了）；打不开的画面
 * 交给 `problem(说明)`，接着走后面的。`extra` 是某个脚本自己多看的几屏，关掉文档以前调它，给它开、关画面用的几样。
 */
export async function walkScreens(page, { view, problem, extra }) {
  const state = (act, arg) => page.evaluate(act, arg);
  /** 打开看一眼再关上；打不开记一条问题，接着走后面的。 */
  const visit = async (name, open, close, hover) => {
    try {
      await open();
      await sleep(600);
      await view(name, hover);
    } catch (error) {
      problem(`${name}打不开：${error.message.split('\n')[0]}`);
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
  // 指针要停在父项上：移开了子菜单就收起来
  await visit(
    '右键菜单-子菜单',
    async () => {
      await click(TEXT, 'right');
      await page.locator('.mg-canvas-menu [aria-haspopup]').first().click({ timeout: 3000 });
    },
    undefined,
    true,
  );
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
    // 样本是 A4 的页，照默认的实际大小放不下，看到的是报问题的样子
    ['页面', '拼版…'],
    ['帮助', '导出诊断包…'],
    ['帮助', '关于 MagPDF'],
  ]) {
    await visit(label.replace('…', ''), () => runMenu(page, bar, label));
  }
  await visit('批量生成-按表格', async () => {
    await runMenu(page, '文件', '批量生成…');
    const dialog = page.locator('dialog[open]');
    await dialog.getByRole('tab', { name: '按表格' }).click();
    await dialog.getByRole('button', { name: '选择表格…' }).click();
    await dialog.locator('.mg-batch-total').waitFor({ timeout: 10_000 });
    await dialog.locator('label', { hasText: '件数' }).locator('select').selectOption('B');
    await dialog.locator('.mg-batch-skip').waitFor({ timeout: 10_000 });
  });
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
      const item = page.locator('.mg-comp-item').first();
      // 面板滚过的话先滚回来、等滚完再停上去：滚动事件晚到会把正要出的大图收掉
      await item.scrollIntoViewIfNeeded();
      await sleep(300);
      await item.hover();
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

  await extra?.({ visit, click, showTab, state, TEXT, IMAGE, PATH });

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
