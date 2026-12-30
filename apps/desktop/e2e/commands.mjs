/**
 * 端到端：菜单里的命令和它们的快捷键，每条真的做一次，拿引擎里的结果核对做得对不对（不只看有没有反应）。
 *
 *   node apps/desktop/e2e/commands.mjs
 *
 * - 对象：四个层级命令、三个旋转、两个翻转（和按像素转出来的画面比）、六个对齐 × 对齐到选区和页面、两个分布、编组、
 *   取消编组、创建副本、剪切路径；
 * - 编辑：删除（Delete、Backspace）、全选、取消选择、剪切、复制、粘贴、原位粘贴、撤销、重做、方向键微移、查找、查找下一处和
 *   上一处；
 * - 页面：三个旋转、插入空白页、删除页面、取消裁剪、拼版（菜单开出对话框、Esc 关掉、不改文档；拼出来对不对在 impose.mjs）；
 * - 视图：放大、缩小、适合页面、实际大小、标尺、网格、参考线的显示、锁定、清除、四个吸附；
 * - 文字、窗口：字符、段落、查找识别出的文字、字体、填写、组件、两个工作区；
 * - 全部工具的快捷键；
 * - 批注和表单域（另开一份文档）：删除（菜单、Delete、Backspace）、撤销、重做、方向键微移、取消选择、全选，对象的命令
 *   按快捷键时只说一声、不改文档。
 *
 * 做完一条就撤销，看是不是回到原样。菜单里有、别的脚本已经核对过结果的（保存、打印、导出、模板、裁剪和替换图片、
 * 拆开内容组、纠偏、提取和插入页面……）这里不重复。会弹系统对话框的命令在页面里截住，系统剪贴板换成假的。
 *
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 */
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  canvasIdle,
  cleanUp,
  connect,
  engineDoc,
  engineRequest,
  fakeClipboard,
  interceptCommands,
  launchApp,
  menuItem,
  pageToScreen,
  parkMouse,
  repo,
  runMenu,
  samplePdf,
  sleep,
  tilesSettled,
  viewPageAt,
  waitFor,
} from './harness.mjs';
import { buildPdf, streamObject } from './pdf-builder.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);
const work = mkdtempSync(join(tmpdir(), 'magpdf-commands-'));
const file = join(work, '命令.pdf');
writeFileSync(file, samplePdf());

/** 第 1 页上的对象，照画的先后。 */
const [RED, BLUE, LINE1, LINE2, IMAGE, FORM] = [0, 1, 2, 3, 4, 5];
const PAGE = { width: 595, height: 842 };

const running = await launchApp(appBin, [file]);
const { browser, page } = await connect(running.port);
const errors = [];
page.on('pageerror', (error) => errors.push(error.message));
page.on('console', (message) => {
  if (message.type() === 'error') errors.push(message.text().slice(0, 300));
});
const done = [];
try {
  await waitFor('界面起来了', () => page.evaluate(() => Boolean(window.__magpdf?.store)), 30_000);
  await tilesSettled(page, 1);
  await interceptCommands(page);
  await fakeClipboard(page);
  const doc = await engineDoc(page);
  const pageId = doc.pageIds[0];

  // ---- 读引擎、读界面 ----

  /** 引擎里第 1 页的对象，从下往上；`box` 是页面坐标（左上角为原点）。 */
  const objects = async () => {
    const list = await engineRequest(page, 'obj.list', { docId: doc.docId, pageId });
    return [...list]
      .sort((a, b) => a.z - b.z)
      .map((o) => ({
        id: o.id,
        kind: o.kind,
        groups: o.groups ?? [],
        clipped: Boolean(o.clipped),
        box: o.bbox && {
          x: o.bbox[0],
          y: PAGE.height - o.bbox[3],
          width: o.bbox[2] - o.bbox[0],
          height: o.bbox[3] - o.bbox[1],
        },
      }));
  };
  const snapshot = () => engineRequest(page, 'doc.snapshot', { docId: doc.docId });
  const version = async () => (await snapshot()).version;
  /** 界面状态里的一项：`read` 是一个表达式，`s` 是整个状态，`doc` 是活动文档。 */
  const ui = (read) =>
    page.evaluate(`(() => {
      const s = window.__magpdf.store.getState();
      const doc = s.documents[s.activeDocumentId];
      return ${read};
    })()`);
  const original = await objects();
  assert.deepEqual(
    original.map((o) => o.kind),
    ['path', 'path', 'text', 'text', 'image', 'form'],
  );
  const ids = original.map((o) => o.id);
  const order = async () => (await objects()).map((o) => ids.indexOf(o.id));
  const boxes = async () => {
    const list = await objects();
    return ids.map((id) => list.find((o) => o.id === id)?.box);
  };
  const near = (a, b, slack = 0.6) => Math.abs(a - b) <= slack;

  const select = async (...which) => {
    await page.evaluate(
      (list) => {
        const state = window.__magpdf.store.getState();
        document.activeElement?.blur?.();
        state.setSelection(state.activeDocumentId, list);
      },
      which.map((index) => `p0-${ids[index]}`),
    );
    await waitFor('选中了', async () => (await ui('doc.selection.length')) === which.length, 3000);
  };
  const by = {
    menu: (path) => runMenu(page, ...path),
    key: (combo) => page.keyboard.press(combo),
  };
  /** 做一条会改文档的命令，等引擎和界面都到新的一版。 */
  const edit = async (what, act) => {
    const before = await version();
    await act();
    await waitFor(`${what}：文档改了`, async () => (await version()) > before, 8000);
    const now = await version();
    await waitFor(
      `${what}：界面跟上了`,
      async () => (await ui('doc.snapshot.version')) === now,
      8000,
    );
  };
  const undo = (what) => edit(`撤销${what}`, () => page.keyboard.press('Control+z'));
  const step = async (what, body) => {
    try {
      await body();
      done.push(what);
    } catch (error) {
      error.message = `${what}：${error.message}`;
      throw error;
    }
  };
  /** 每条命令按菜单和快捷键各做一次：`check` 核对，撤销以后对象的先后、位置要和做之前一样。 */
  const command = async (path, key, prepare, check) => {
    const name = path.at(-1);
    for (const [way, arg] of [['menu', path], ...(key ? [['key', key]] : [])]) {
      await step(`${name}（${way === 'menu' ? '菜单' : key}）`, async () => {
        await prepare();
        const before = await objects();
        await edit(name, () => by[way](arg));
        await check(before);
        await undo(name);
        assert.deepEqual(await objects(), before, '撤销以后和原来一样');
      });
    }
  };

  // ---- 层级 ----

  await command(
    ['对象', '上移一层'],
    'Control+]',
    () => select(BLUE),
    async () => {
      assert.deepEqual(await order(), [RED, LINE1, BLUE, LINE2, IMAGE, FORM]);
    },
  );
  await command(
    ['对象', '下移一层'],
    'Control+[',
    () => select(IMAGE),
    async () => {
      assert.deepEqual(await order(), [RED, BLUE, LINE1, IMAGE, LINE2, FORM]);
    },
  );
  await command(
    ['对象', '置顶'],
    'Control+Shift+]',
    () => select(RED),
    async () => {
      assert.deepEqual(await order(), [BLUE, LINE1, LINE2, IMAGE, FORM, RED]);
    },
  );
  await command(
    ['对象', '置底'],
    'Control+Shift+[',
    () => select(FORM),
    async () => {
      assert.deepEqual(await order(), [FORM, RED, BLUE, LINE1, LINE2, IMAGE]);
    },
  );

  // ---- 旋转、翻转：和把原来的画面按像素转出来的比 ----

  await viewPageAt(page, 1.5, { x: 330, y: 380 });
  const formBox = original[FORM].box;
  const centre = { x: formBox.x + formBox.width / 2, y: formBox.y + formBox.height / 2 };
  /** 内容组正中一块正方形的画面（不带选框）。 */
  const square = async () => {
    await page.evaluate(() => {
      const state = window.__magpdf.store.getState();
      state.setSelection(state.activeDocumentId, []);
    });
    await parkMouse(page);
    await canvasIdle(page);
    await sleep(80);
    const at = await pageToScreen(page, centre.x, centre.y);
    const half = Math.round(56 * at.scale);
    const png = await page.screenshot({
      clip: {
        x: Math.round(at.x) - half,
        y: Math.round(at.y) - half,
        width: half * 2,
        height: half * 2,
      },
    });
    return png.toString('base64');
  };
  /** 原来的画面按 `turn` 转、翻以后，和现在的画面差得明显的像素占多少。 */
  const apart = (before, after, turn) =>
    page.evaluate(
      async ([before, after, turn]) => {
        const read = async (text, turn) => {
          const bytes = Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
          const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
          const size = bitmap.width;
          const context = new OffscreenCanvas(size, size).getContext('2d');
          context.translate(size / 2, size / 2);
          if (turn.flip === 'x') context.scale(-1, 1);
          if (turn.flip === 'y') context.scale(1, -1);
          context.rotate(((turn.angle ?? 0) * Math.PI) / 180);
          context.drawImage(bitmap, -size / 2, -size / 2);
          return context.getImageData(0, 0, size, size).data;
        };
        const [a, b] = [await read(before, turn), await read(after, {})];
        let count = 0;
        for (let i = 0; i < a.length; i += 4) {
          const d =
            Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
          if (d > 200) count++;
        }
        return count / (a.length / 4);
      },
      [before, after, turn],
    );
  const plain = await square();
  for (const [label, turn, swapped] of [
    ['顺时针旋转 90°', { angle: 90 }, true],
    ['逆时针旋转 90°', { angle: -90 }, true],
    ['旋转 180°', { angle: 180 }, false],
    ['水平翻转', { flip: 'x' }, false],
    ['垂直翻转', { flip: 'y' }, false],
  ]) {
    await command(
      ['对象', '变换', label],
      null,
      () => select(FORM),
      async () => {
        const box = (await boxes())[FORM];
        const [width, height] = swapped
          ? [formBox.height, formBox.width]
          : [formBox.width, formBox.height];
        assert.ok(near(box.width, width) && near(box.height, height), JSON.stringify(box));
        assert.ok(near(box.x + box.width / 2, centre.x) && near(box.y + box.height / 2, centre.y));
        const now = await square();
        const right = await apart(plain, now, turn);
        const wrong = await apart(plain, now, {});
        assert.ok(
          right < 0.02 && wrong > right * 4,
          `画面：该一样的差 ${right}，和没转的差 ${wrong}`,
        );
      },
    );
  }

  // ---- 对齐、分布 ----

  const three = [RED, IMAGE, FORM];
  const edges = {
    左对齐: (r) => r.x,
    水平居中: (r) => r.x + r.width / 2,
    右对齐: (r) => r.x + r.width,
    顶对齐: (r) => r.y,
    垂直居中: (r) => r.y + r.height / 2,
    底对齐: (r) => r.y + r.height,
  };
  const outer = (list) => {
    const x = Math.min(...list.map((r) => r.x));
    const y = Math.min(...list.map((r) => r.y));
    return {
      x,
      y,
      width: Math.max(...list.map((r) => r.x + r.width)) - x,
      height: Math.max(...list.map((r) => r.y + r.height)) - y,
    };
  };
  for (const [to, chosen, target] of [
    ['对齐到选区', three, outer(three.map((index) => original[index].box))],
    ['对齐到页面', [IMAGE], { x: 0, y: 0, ...PAGE }],
  ]) {
    await runMenu(page, '对象', '对齐', to);
    for (const [label, edge] of Object.entries(edges)) {
      const horizontal = ['左对齐', '水平居中', '右对齐'].includes(label);
      await command(
        ['对象', '对齐', label],
        null,
        () => select(...chosen),
        async () => {
          const now = await boxes();
          for (const index of chosen) {
            const [box, was] = [now[index], original[index].box];
            assert.ok(near(edge(box), edge(target)), `${to}：${JSON.stringify(box)}`);
            assert.ok(
              horizontal ? near(box.y, was.y) : near(box.x, was.x),
              `${to}：另一个方向没动：${JSON.stringify(box)}`,
            );
          }
        },
      );
    }
  }
  await runMenu(page, '对象', '对齐', '对齐到选区');
  for (const [label, start, size] of [
    ['水平分布', 'x', 'width'],
    ['垂直分布', 'y', 'height'],
  ]) {
    await command(
      ['对象', '对齐', label],
      null,
      () => select(...three),
      async () => {
        const now = await boxes();
        const row = three.map((index) => now[index]).sort((a, b) => a[start] - b[start]);
        const gaps = [0, 1].map((i) => row[i + 1][start] - row[i][start] - row[i][size]);
        assert.ok(near(gaps[0], gaps[1]), `${label}：间隙 ${gaps}`);
        const [a, b] = [outer(row), outer(three.map((index) => original[index].box))];
        assert.ok(near(a[start], b[start]) && near(a[size], b[size]), `${label}：两头没动`);
      },
    );
  }

  // ---- 编组、创建副本、剪切路径 ----

  await command(
    ['对象', '编组'],
    'Control+g',
    () => select(RED, BLUE),
    async () => {
      const list = await objects();
      const groups = [RED, BLUE].map((index) => list.find((o) => o.id === ids[index]).groups);
      assert.equal(groups[0].length, 1);
      assert.deepEqual(groups[0], groups[1]);
    },
  );
  await select(RED, BLUE);
  await edit('编组', () => page.keyboard.press('Control+g'));
  await command(
    ['对象', '取消编组'],
    'Control+Shift+G',
    () => select(RED, BLUE),
    async () => {
      assert.ok((await objects()).every((o) => o.groups.length === 0));
    },
  );
  await undo('编组');
  await command(
    ['对象', '创建副本'],
    'Control+j',
    () => select(RED),
    async (before) => {
      const list = await objects();
      assert.equal(list.length, before.length + 1);
      const [copy, was] = [list.at(-1), original[RED]];
      assert.equal(copy.kind, 'path');
      assert.ok(near(copy.box.width, was.box.width) && near(copy.box.height, was.box.height));
      assert.ok(
        !near(copy.box.x, was.box.x) || !near(copy.box.y, was.box.y),
        '挪开了一点，看得出来',
      );
      assert.deepEqual(await ui('doc.selection'), [`p0-${copy.id}`], '选中的是新的那个');
    },
  );
  // 蓝矩形挪到图片上面盖住一半，用它剪图片
  await select(BLUE);
  await edit('置顶', () => page.keyboard.press('Control+Shift+]'));
  await edit('挪到图片上', async () =>
    engineRequest(page, 'edit.transform', {
      docId: doc.docId,
      baseVersion: await version(),
      ids: [ids[BLUE]],
      matrix: [1, 0, 0, 1, -120, -200],
      clipFollows: false,
    }),
  );
  await command(
    ['对象', '用最上面的形状剪切'],
    'Control+7',
    () => select(IMAGE, BLUE),
    async () => {
      const list = await objects();
      assert.ok(list.find((o) => o.id === ids[IMAGE]).clipped);
      assert.ok(!list.some((o) => o.id === ids[BLUE]), '剪切用的形状没有了');
    },
  );
  await select(IMAGE, BLUE);
  await edit('剪切', () => page.keyboard.press('Control+7'));
  await command(
    ['对象', '去掉剪切'],
    'Control+Alt+7',
    () => select(IMAGE),
    async () => {
      assert.ok(!(await objects()).find((o) => o.id === ids[IMAGE]).clipped);
    },
  );
  await undo('剪切');
  await undo('挪动');
  await undo('置顶');
  assert.deepEqual(await objects(), original);

  // ---- 编辑 ----

  for (const key of ['Delete', 'Backspace']) {
    await command(
      ['编辑', '删除'],
      key,
      () => select(LINE1, IMAGE),
      async () => {
        assert.deepEqual(await order(), [RED, BLUE, LINE2, FORM]);
      },
    );
  }
  for (const [way, arg] of [
    ['menu', ['编辑', '全选']],
    ['key', 'Control+a'],
  ]) {
    await step(`全选、取消选择（${way}）`, async () => {
      await select();
      await by[way](arg);
      await waitFor('全选', async () => (await ui('doc.selection.length')) === ids.length, 3000);
      await by[way](way === 'menu' ? ['编辑', '取消选择'] : 'Escape');
      await waitFor('都不选', async () => (await ui('doc.selection.length')) === 0, 3000);
    });
  }
  const paste = (label, same) =>
    command(
      ['编辑', label],
      null,
      () => Promise.resolve(),
      async (before) => {
        const list = await objects();
        assert.equal(list.length, before.length + 1);
        const [copy, was] = [list.at(-1).box, original[FORM].box];
        assert.ok(near(copy.width, was.width) && near(copy.height, was.height));
        const still = near(copy.x, was.x) && near(copy.y, was.y);
        assert.equal(still, same, `${label}：${JSON.stringify(copy)}`);
      },
    );
  await step('复制、粘贴、原位粘贴', async () => {
    await viewPageAt(page, 1, { x: 200, y: 200 });
    await select(FORM);
    await runMenu(page, '编辑', '复制');
    await waitFor(
      '说复制好了',
      async () => (await ui('s.statusMessage?.text')) === '已复制 1 个对象',
      4000,
    );
    await paste('粘贴', false);
    await paste('原位粘贴', true);
  });
  await command(
    ['编辑', '剪切'],
    null,
    () => select(FORM),
    async () => {
      assert.deepEqual(await order(), [RED, BLUE, LINE1, LINE2, IMAGE]);
    },
  );
  await step('撤销、重做（菜单）', async () => {
    await select(RED);
    await edit('删除', () => page.keyboard.press('Delete'));
    await edit('撤销', () => runMenu(page, '编辑', '撤销'));
    assert.deepEqual(await objects(), original);
    await edit('重做', () => runMenu(page, '编辑', '重做'));
    assert.deepEqual(await order(), [BLUE, LINE1, LINE2, IMAGE, FORM]);
    await undo('删除');
  });
  const nudge = await ui('s.toolOptions.nudgeStep');
  for (const [key, dx, dy] of [
    ['ArrowLeft', -1, 0],
    ['ArrowRight', 1, 0],
    ['ArrowUp', 0, -1],
    ['ArrowDown', 0, 1],
  ]) {
    for (const [combo, times] of [
      [key, 1],
      [`Shift+${key}`, 10],
    ]) {
      await step(`微移（${combo}）`, async () => {
        await select(IMAGE);
        const was = original[IMAGE].box;
        await edit(combo, () => page.keyboard.press(combo));
        const box = (await boxes())[IMAGE];
        assert.ok(
          near(box.x - was.x, dx * nudge * times, 0.02) &&
            near(box.y - was.y, dy * nudge * times, 0.02),
          `挪了 ${box.x - was.x}, ${box.y - was.y}，一步 ${nudge}`,
        );
        await undo('微移');
      });
    }
  }

  // ---- 查找（《交互设计》6.17） ----

  const inFindBox = () =>
    page.evaluate(() => document.activeElement?.classList.contains('mg-find-input') ?? false);
  const found = (text) =>
    waitFor(
      `查找计数是“${text}”`,
      async () =>
        (await page.locator('.mg-find-bar:visible .mg-find-count').textContent()) === text,
      8000,
    );
  for (const [way, arg] of [
    ['menu', ['编辑', '查找…']],
    ['key', 'Control+f'],
  ]) {
    await step(`查找…（${way}）`, async () => {
      await by[way](arg);
      await waitFor('光标在查找框里', inFindBox, 4000);
      await page.keyboard.press('Escape');
      await waitFor(
        '查找条收起',
        async () => (await page.locator('.mg-find-bar').count()) === 0,
        4000,
      );
    });
  }
  await step('查找下一处、上一处（菜单和快捷键）', async () => {
    await page.keyboard.press('Control+f');
    // 第 1 页的 SHIPPER、SHANGHAI
    await page.locator('.mg-find-input:visible').fill('sh');
    await found('1/2');
    await runMenu(page, '编辑', '查找下一处');
    await found('2/2');
    await runMenu(page, '编辑', '查找上一处');
    await found('1/2');
    await page.keyboard.press('F3');
    await found('2/2');
    await page.keyboard.press('Shift+F3');
    await found('1/2');
    await page.locator('.mg-find-input:visible').press('Escape');
  });

  // ---- 页面 ----

  const pageAt = async (index) =>
    (
      await engineRequest(page, 'doc.snapshot', { docId: doc.docId, pageIds: doc.pageIds })
    ).pages.find((entry) => entry.pageId === doc.pageIds[index]);
  for (const [label, rotate] of [
    ['顺时针旋转 90°', 90],
    ['逆时针旋转 90°', 270],
    ['旋转 180°', 180],
  ]) {
    await step(`页面${label}`, async () => {
      await select();
      await edit(label, () => runMenu(page, '页面', label));
      const info = await pageAt(0);
      assert.equal(info.rotate, rotate);
      assert.equal((await pageAt(1)).rotate, 0, '别的页没转');
      const wide = rotate !== 180;
      assert.ok(near(info.width, wide ? PAGE.height : PAGE.width));
      await undo(label);
      assert.equal((await pageAt(0)).rotate, 0);
    });
  }
  const pageOrder = async () => (await snapshot()).pages.map((entry) => entry.pageId);
  await step('插入空白页', async () => {
    await edit('插入空白页', () => runMenu(page, '页面', '插入空白页'));
    const now = await pageOrder();
    assert.equal(now.length, 3);
    assert.deepEqual([now[0], now[2]], doc.pageIds, '插在当前页后面');
    await undo('插入空白页');
    assert.deepEqual(await pageOrder(), doc.pageIds);
  });
  await step('删除页面', async () => {
    await viewPageAt(page, 0.8, { x: 300, y: 400 });
    await waitFor('当前页是第 1 页', async () => (await ui('doc.currentPage')) === 0, 3000);
    await edit('删除页面', () => runMenu(page, '页面', '删除页面'));
    assert.deepEqual(await pageOrder(), [doc.pageIds[1]]);
    await undo('删除页面');
    assert.deepEqual(await pageOrder(), doc.pageIds);
  });
  await step('取消裁剪', async () => {
    await edit('裁剪', async () =>
      engineRequest(page, 'page.setCropBox', {
        docId: doc.docId,
        baseVersion: await version(),
        pageIds: [pageId],
        rect: [50, 50, 400, 700],
      }),
    );
    assert.ok(near((await pageAt(0)).width, 350));
    await viewPageAt(page, 0.8, { x: 150, y: 300 });
    await waitFor('当前页是第 1 页', async () => (await ui('doc.currentPage')) === 0, 3000);
    await edit('取消裁剪', () => runMenu(page, '页面', '取消裁剪'));
    assert.ok(near((await pageAt(0)).width, PAGE.width));
    await undo('取消裁剪');
    await undo('裁剪');
  });
  await step('拼版（菜单）', async () => {
    const before = await version();
    await runMenu(page, '页面', '拼版…');
    const dialog = page.locator('.mg-impose-dialog');
    await dialog.waitFor({ timeout: 10_000 });
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached', timeout: 10_000 });
    assert.equal(await version(), before, '只开关对话框，不改文档');
  });

  // ---- 视图 ----

  const zoom = () => ui('doc.view.zoom');
  for (const [way, zoomIn, zoomOut, actual, fit] of [
    ['menu', ['视图', '放大'], ['视图', '缩小'], ['视图', '实际大小'], ['视图', '适合页面']],
    ['key', 'Control+=', 'Control+-', 'Control+1', 'Control+0'],
  ]) {
    await step(`缩放（${way}）`, async () => {
      await by[way](actual);
      await waitFor('100%', async () => near(await zoom(), 1, 0.001), 3000);
      await by[way](zoomIn);
      await waitFor('放大了', async () => (await zoom()) > 1.05, 3000);
      await by[way](zoomOut);
      await waitFor('缩回来了', async () => near(await zoom(), 1, 0.01), 3000);
      await by[way](zoomOut);
      await waitFor('比 100% 小', async () => (await zoom()) < 0.95, 3000);
      await by[way](fit);
      await waitFor(
        '整页都看得见',
        () =>
          page.evaluate(() => {
            const controller = window.__magpdf.controller();
            const rect = controller.pageLayout.pageRect(0);
            const box = controller.container.querySelector('.mg-canvas-gl').getBoundingClientRect();
            const scale = (controller.view.zoom * 96) / 72;
            const [w, h] = [rect.width * scale, rect.height * scale];
            const top = (rect.y - controller.view.y) * scale;
            const left = (rect.x - controller.view.x) * scale;
            const fits = w <= box.width + 1 && h <= box.height + 1;
            const fills = w > box.width * 0.8 || h > box.height * 0.8;
            return fits && fills && top >= -1 && left >= -1 && top + h <= box.height + 1;
          }),
        3000,
      );
    });
  }
  const toggles = [
    ['标尺', 'Control+r', 's.showRulers'],
    ['网格', "Control+'", 's.viewAids.showGrid'],
    ['参考线', 'Control+;', 's.viewAids.showGuides'],
    ['锁定参考线', 'Control+Alt+;', 's.guidesLocked'],
  ];
  const aids = await ui('JSON.stringify(s.viewAids)');
  for (const [label, key, read] of toggles) {
    for (const [way, arg] of [
      ['menu', ['视图', label]],
      ['key', key],
    ]) {
      await step(`${label}（${way === 'menu' ? '菜单' : key}）`, async () => {
        const was = await ui(read);
        assert.equal(typeof was, 'boolean', `${read} 是 ${was}；${aids}`);
        await by[way](arg);
        await waitFor('换过来了', async () => (await ui(read)) === !was, 3000);
        await by[way](arg);
        await waitFor('换回去了', async () => (await ui(read)) === was, 3000);
      });
    }
  }
  await step('清除参考线', async () => {
    await page.evaluate(() => {
      const state = window.__magpdf.store.getState();
      const doc = state.documents[state.activeDocumentId];
      const key = doc.snapshot.pages[0].key ?? 0;
      state.addGuide(state.activeDocumentId, key, 'x', 100);
    });
    assert.equal(await ui('doc.guides?.size ?? 0'), 1);
    await runMenu(page, '视图', '清除参考线');
    await waitFor('没有参考线了', async () => (await ui('doc.guides?.size ?? 0')) === 0, 3000);
  });
  for (const label of ['对象', '页面', '参考线', '网格']) {
    await step(`吸附到${label}`, async () => {
      const was = await ui('JSON.stringify(s.viewAids)');
      await runMenu(page, '视图', '吸附到', label);
      await waitFor('换过来了', async () => (await ui('JSON.stringify(s.viewAids)')) !== was, 3000);
      await runMenu(page, '视图', '吸附到', label);
      await waitFor('换回去了', async () => (await ui('JSON.stringify(s.viewAids)')) === was, 3000);
    });
  }

  // ---- 文字、窗口 ----

  const showing = (title) =>
    page.evaluate((title) => {
      const tab = [...document.querySelectorAll('.dv-tab.dv-active-tab')].find((node) =>
        node.textContent.includes(title),
      );
      return Boolean(tab && tab.getBoundingClientRect().width > 0);
    }, title);
  for (const [menu, label, title] of [
    ['文字', '字符…', '字符'],
    ['文字', '段落…', '段落'],
    ['窗口', '字体', '字体'],
    ['窗口', '填写', '填写'],
  ]) {
    await step(`${menu} > ${label}`, async () => {
      await select(LINE1);
      await runMenu(page, menu, label);
      await waitFor(`“${title}”面板在前面`, () => showing(title), 4000);
    });
  }
  // 默认没有键（Ctrl+F 是上面的整篇查找）
  await step('查找识别出的文字（菜单）', async () => {
    await runMenu(page, '窗口', '字体');
    await runMenu(page, '文字', '查找识别出的文字…');
    await waitFor(
      '光标在识别面板的查找框里',
      () =>
        page.evaluate(() => {
          const node = document.activeElement;
          return (
            node?.tagName === 'INPUT' &&
            Boolean(node.closest('.mg-ocr, .mg-recognition, .dv-groupview'))
          );
        }),
      5000,
    );
  });
  /** 画面上现在看得见哪几块：组件面板、右边的面板、文档区的宽度。只看状态不算数。 */
  const visible = () =>
    page.evaluate(() => {
      const shown = (query) =>
        [...document.querySelectorAll(query)]
          .filter((node) => node.checkVisibility())
          .map((node) => node.getBoundingClientRect())
          .filter((rect) => rect.width > 100 && rect.height > 0);
      const [canvas] = shown('.mg-canvas-gl');
      return {
        components: shown('.mg-comp-group').length > 0,
        right: shown('.mg-panel-body').some((rect) => rect.left >= canvas.right - 1),
        canvas: canvas.width,
      };
    });
  const all = await visible();
  assert.ok(all.components && all.right, JSON.stringify(all));
  await step('窗口 > 组件', async () => {
    await runMenu(page, '窗口', '组件');
    await waitFor(
      '只有组件面板藏起来了，画布变宽',
      async () => {
        const now = await visible();
        return !now.components && now.right && now.canvas > all.canvas + 100;
      },
      4000,
    );
    await runMenu(page, '窗口', '组件');
    await waitFor(
      '组件面板回来了',
      async () => {
        const now = await visible();
        return now.components && now.right && near(now.canvas, all.canvas, 2);
      },
      4000,
    );
  });
  await step('两个工作区、重置布局', async () => {
    const workspace = () => ui('typeof s.workspace === "string" ? s.workspace : s.workspace?.id');
    await runMenu(page, '窗口', '基础');
    await waitFor('换到基础', async () => (await workspace()) === 'basic', 4000);
    await runMenu(page, '窗口', '货代单证');
    await waitFor('换回货代单证', async () => (await workspace()) === 'freight', 4000);
    await runMenu(page, '窗口', '重置工作区布局');
    await waitFor('组件面板在', () => page.locator('.mg-comp-group').first().isVisible(), 4000);
  });
  for (const [way, hide, show] of [
    ['key', 'Tab', 'Tab'],
    ['menu', ['窗口', '收起全部面板'], ['窗口', '显示全部面板']],
  ]) {
    await step(`收起、显示全部面板（${way}）`, async () => {
      await page.evaluate(() => document.activeElement?.blur?.());
      await by[way](hide);
      await waitFor(
        '只剩文档区',
        async () => {
          const now = await visible();
          return !now.components && !now.right && now.canvas > all.canvas + 300;
        },
        4000,
      );
      await page.evaluate(() => document.activeElement?.blur?.());
      await by[way](show);
      await waitFor(
        '面板都回来了，和原来一样宽',
        async () => {
          const now = await visible();
          return now.components && now.right && near(now.canvas, all.canvas, 2);
        },
        4000,
      );
    });
  }

  /** 停靠区里看得见的标签：名字、在不在最前面、所在那一组的左边和宽度。 */
  const dockTabs = () =>
    page.evaluate(() =>
      [...document.querySelectorAll('.dv-tab')]
        .filter((node) => node.checkVisibility())
        .map((node) => {
          const group = node.closest('.dv-groupview').getBoundingClientRect();
          return {
            name: node.textContent.trim(),
            front: node.classList.contains('dv-active-tab'),
            left: Math.round(group.left),
            width: Math.round(group.width),
          };
        }),
    );
  const dockTab = async (name) => (await dockTabs()).find((tab) => tab.name === name);
  /** 点标签上的“×”。标签可能滚到了看不见的地方，所以直接发事件。 */
  const closeTab = (name) =>
    page.evaluate((name) => {
      const tab = [...document.querySelectorAll('.dv-tab')].find(
        (node) => node.textContent.trim() === name,
      );
      const close = tab.querySelector('.dv-default-tab-action');
      close.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
      close.click();
    }, name);
  /** “窗口”菜单里这一项打没打勾。 */
  const ticked = async (name) => {
    await page.locator('.mg-menubar .mg-menu', { hasText: '窗口' }).click();
    const item = menuItem(page.locator('.mg-menubar'), name);
    const checked = await item.getAttribute('aria-checked');
    await page.keyboard.press('Escape');
    return checked === 'true';
  };
  for (const name of [
    ...['组件', '属性', '填写', '图层', '页面', '历史记录', '导航器'],
    ...['字符', '段落', '颜色', '信息', '字体', '识别'],
  ]) {
    await step(`面板“${name}”：关掉再从窗口菜单打开`, async () => {
      if (!(await dockTab(name))?.front) await runMenu(page, '窗口', name);
      const before = await waitFor(
        '在最前面',
        async () => {
          const tab = await dockTab(name);
          return tab?.front ? tab : null;
        },
        4000,
      );
      assert.ok(await ticked(name), '开着的打勾');
      await closeTab(name);
      await waitFor('标签没了', async () => !(await dockTab(name)), 4000);
      assert.ok(!(await ticked(name)), '关掉的不打勾');
      await runMenu(page, '窗口', name);
      const after = await waitFor(
        '又打开了，在最前面',
        async () => {
          const tab = await dockTab(name);
          return tab?.front ? tab : null;
        },
        4000,
      );
      assert.deepEqual(
        [after.left, after.width],
        [before.left, before.width],
        '回到原来那一列，一样宽',
      );
    });
  }
  await step('右边的面板全关掉，还能打开', async () => {
    const [{ left }] = (await dockTabs()).filter((tab) => tab.name === '属性');
    for (const tab of (await dockTabs()).filter((tab) => tab.left >= left))
      await closeTab(tab.name);
    await waitFor('右边没有面板了', async () => !(await visible()).right, 4000);
    await runMenu(page, '窗口', '图层');
    await waitFor('图层回来了', async () => (await dockTab('图层'))?.front, 4000);
    const { left: back, width } = await dockTab('图层');
    assert.ok(back > 900 && width >= 200, `在右边：左 ${back}，宽 ${width}`);
    await runMenu(page, '窗口', '重置工作区布局');
    await waitFor('重置以后都在', async () => near((await visible()).canvas, all.canvas, 2), 4000);
  });

  // ---- 工具的快捷键：工具栏上写的键都管用 ----

  // 悬停两行：第一行是名字和键（读屏念的就是它），第二行是做什么用
  const tools = await page.evaluate(() =>
    [...document.querySelectorAll('.mg-toolbar button[aria-label], .mg-toolbar button[title]')]
      .map((node) => {
        const lines = node.title.split('\n');
        const text = node.getAttribute('aria-label');
        return { text, lines, key: /（([A-Z])）/.exec(text)?.[1], disabled: node.disabled };
      })
      .filter((tool) => tool.key && !tool.disabled),
  );
  assert.ok(tools.length >= 6, `工具栏上有键的工具：${JSON.stringify(tools)}`);
  for (const { text, lines } of tools) {
    assert.ok(lines.length === 2 && lines[0] === text && lines[1], `悬停提示：${lines}`);
  }
  for (const { text, key } of tools) {
    await step(`工具 ${text}`, async () => {
      await page.evaluate(() => document.activeElement?.blur?.());
      await page.keyboard.press(key === 'V' ? 'h' : 'v');
      await page.keyboard.press(key.toLowerCase());
      await waitFor(
        '工具栏上按下的是它',
        () =>
          page.evaluate(
            (text) =>
              [...document.querySelectorAll('.mg-toolbar button')].some(
                (node) =>
                  node.getAttribute('aria-label') === text &&
                  (node.getAttribute('aria-pressed') === 'true' ||
                    node.getAttribute('aria-checked') === 'true' ||
                    node.classList.contains('mg-on')),
              ),
            text,
          ),
        3000,
      );
    });
  }

  // ---- 批注和表单域 ----

  await annotCommands(step);

  assert.deepEqual(errors, [], '页面里没有报错');
  assert.deepEqual(await objects(), original, '全做完以后文档和原来一样');
  console.log(JSON.stringify({ ok: true, commands: done.length }));
} catch (error) {
  console.error(JSON.stringify({ ok: false, done: done.length, last: done.at(-1), errors }));
  throw error;
} finally {
  await browser.close().catch(() => undefined);
  running.app.kill();
  await sleep(500);
  await cleanUp(running.scratch);
  await cleanUp(work);
}

/** 批注和表单域用的文档：一页上一个红块、一个图章、一个便签、一个文本框域。 */
function annotSample() {
  const annot = (subtype, rect, more) =>
    `<< /Type /Annot /Subtype /${subtype} /Rect [${rect}] /F 4 /P 3 0 R ${more} >>`;
  return buildPdf([
    '<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [8 0 R] /DR << /Font << /Helv 5 0 R >> >> ' +
      '/DA (/Helv 0 Tf 0 g) >> >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R ' +
      '/Annots [6 0 R 7 0 R 8 0 R] >>',
    streamObject('', '0.9 0.3 0.2 rg 60 700 120 60 re f'),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    annot('Stamp', '300 700 420 740', '/AP << /N 9 0 R >>'),
    annot('Text', '300 640 320 660', '/Contents (note)'),
    annot('Widget', '60 600 220 630', '/FT /Tx /T (PONumber) /DA (/Helv 14 Tf 0 g)'),
    streamObject('/Type /XObject /Subtype /Form /BBox [0 0 120 40]', '0 0 1 rg 0 0 120 40 re f'),
  ]);
}

/**
 * 批注和表单域（《交互设计》2.8）：编辑菜单和快捷键里能用的那几条做一遍，对象的命令按快捷键时说一声、不改文档。
 * 另起一个程序打开另一份文档；`step` 记下做过的每一条。
 */
async function annotCommands(step) {
  const annotFile = join(work, '批注.pdf');
  writeFileSync(annotFile, annotSample());
  const second = await launchApp(appBin, [annotFile]);
  const { browser: annotBrowser, page: view } = await connect(second.port);
  view.on('pageerror', (error) => errors.push(error.message));
  view.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text().slice(0, 300));
  });
  try {
    await waitFor('界面起来了', () => view.evaluate(() => Boolean(window.__magpdf?.store)), 30_000);
    await tilesSettled(view, 1);
    await interceptCommands(view);
    await fakeClipboard(view);
    const doc = await engineDoc(view);
    const pageId = doc.pageIds[0];
    const list = async () =>
      (await engineRequest(view, 'annot.list', { docId: doc.docId, pageId })).annots;
    const version = async () =>
      (await engineRequest(view, 'doc.snapshot', { docId: doc.docId })).version;
    const ui = (read) =>
      view.evaluate(`(() => {
        const s = window.__magpdf.store.getState();
        const doc = s.documents[s.activeDocumentId];
        return ${read};
      })()`);
    await waitFor('批注清单取到了', () => ui('Boolean(doc.annotPages?.size)'), 10_000);
    const original = await list();
    const stamp = original.find((annot) => annot.kind === 'stamp');
    const without = async () => !(await list()).some((annot) => annot.id === stamp.id);
    const chosen = () => ui('doc.annotSelection?.ids ?? []');
    /** 选中图章（和在画布上点它一样） */
    const choose = () =>
      view.evaluate((id) => {
        const s = window.__magpdf.store.getState();
        const doc = s.documents[s.activeDocumentId];
        document.activeElement?.blur?.();
        s.setAnnotSelection(s.activeDocumentId, { page: doc.snapshot.pages[0].key, ids: [id] });
      }, stamp.id);
    const edit = async (what, act) => {
      const before = await version();
      await act();
      await waitFor(`${what}：文档改了`, async () => (await version()) > before, 8000);
      const now = await version();
      await waitFor(
        `${what}：界面跟上了`,
        async () => (await ui('doc.snapshot.version')) === now,
        8000,
      );
    };
    const undo = (what) => edit(`撤销${what}`, () => view.keyboard.press('Control+z'));

    for (const [way, act] of [
      ['菜单', () => runMenu(view, '编辑', '删除')],
      ['Delete', () => view.keyboard.press('Delete')],
      ['Backspace', () => view.keyboard.press('Backspace')],
    ]) {
      await step(`删除批注（${way}）`, async () => {
        await choose();
        await edit('删除批注', act);
        assert.ok(await without(), '图章没了');
        await undo('删除批注');
        assert.deepEqual(await list(), original);
        assert.deepEqual(await chosen(), [stamp.id], '撤销以后还选中');
      });
    }
    await step('撤销、重做删除批注（菜单）', async () => {
      await choose();
      await edit('删除批注', () => view.keyboard.press('Delete'));
      await edit('撤销', () => runMenu(view, '编辑', '撤销'));
      assert.deepEqual(await list(), original);
      await edit('重做', () => runMenu(view, '编辑', '重做'));
      assert.ok(await without(), '重做以后又删掉');
      await undo('删除批注');
    });

    const nudge = await ui('s.toolOptions.nudgeStep');
    const near = (a, b) => Math.abs(a - b) <= 0.02;
    // 引擎里的框是 PDF 用户空间：往上是 y 变大
    for (const [key, dx, dy] of [
      ['ArrowLeft', -1, 0],
      ['ArrowRight', 1, 0],
      ['ArrowUp', 0, 1],
      ['ArrowDown', 0, -1],
    ]) {
      for (const [combo, times] of [
        [key, 1],
        [`Shift+${key}`, 10],
      ]) {
        await step(`微移批注（${combo}）`, async () => {
          await choose();
          await edit(combo, () => view.keyboard.press(combo));
          const [left, bottom] = (await list()).find((annot) => annot.id === stamp.id).rect;
          const moved = [left - stamp.rect[0], bottom - stamp.rect[1]];
          assert.ok(
            near(moved[0], dx * nudge * times) && near(moved[1], dy * nudge * times),
            `挪了 ${moved}，一步 ${nudge}`,
          );
          await undo('微移');
        });
      }
    }

    await step('选着批注时：取消选择、全选', async () => {
      for (const act of [
        () => view.keyboard.press('Escape'),
        () => runMenu(view, '编辑', '取消选择'),
      ]) {
        await choose();
        await act();
        await waitFor('都不选', async () => (await chosen()).length === 0, 3000);
      }
      await choose();
      await view.keyboard.press('Control+a');
      await waitFor(
        '全选的是对象，批注不选了',
        async () => (await ui('doc.selection.length')) === 1 && (await chosen()).length === 0,
        3000,
      );
    });

    await step('选着批注时对象的命令按快捷键：说一声、不改', async () => {
      await choose();
      const before = await version();
      for (const combo of ['Control+g', 'Control+]', 'Control+j']) {
        await view.evaluate(() => window.__magpdf.store.getState().setStatusMessage(null));
        await view.keyboard.press(combo);
        await waitFor(
          `${combo} 说了原因`,
          async () =>
            (await ui('s.statusMessage?.text')) === '选中的是批注或表单域，只能移动、删除',
          4000,
        );
      }
      assert.equal(await version(), before, '文档没改');
    });
    assert.deepEqual(await list(), original, '做完以后批注和原来一样');
  } finally {
    await annotBrowser.close().catch(() => undefined);
    second.app.kill();
    await sleep(500);
    await cleanUp(second.scratch);
  }
}
