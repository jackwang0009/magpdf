/**
 * 端到端：把界面上能点的都点一遍，看每一个有没有反应、有没有报错。
 *
 *   node apps/desktop/e2e/ui-sweep.mjs                              跑下面 SUITE 那一套
 *   node apps/desktop/e2e/ui-sweep.mjs <部分> [只看名字里带这几个字的]
 *
 * 部分：menu:<状态>、buttons:<状态>、fields:<状态>、context:<状态>、dialogs、preferences（偏好设置的每一页）、
 * styles（对话框的样子）。状态见 STATES。fields 是选项栏、状态栏、各面板里的输入框和下拉框：数字加一、文字后面
 * 加一个字、下拉框换一项，再按回车。点了没反应（本来就选着的除外）、报错、中心点被别的东西盖住的都算毛病；menu、
 * context、buttons 里灰着的没说为什么做不了也算。
 * styles 把开得出来的对话框（启动时问恢复、打不开的提示、菜单里的、偏好设置、印章库、骑缝章、套打、密码框……）
 * 挨个打开看：按钮是约定的描边小按钮、每个对话框恰好一个主按钮、灰着的按钮停上去说了为什么点不了、按 Tab 走到的
 * 控件框是强调色（《交互设计》6、10）。
 *
 * 会弹系统对话框、会真的打印、会打开别的程序的命令在页面里截住，当作用户点了取消，只记下“发过这条命令”。系统剪贴板
 * 也换成页面里的一个假的。
 * 结果写到 target/sweep/<部分>.json（大字号的写到 target/sweep/large/）。
 *
 *   MAGPDF_SWEEP_SIZE    窗口多大，如 960x600（最小的窗口）；默认不改
 *   MAGPDF_SWEEP_FONT    large：界面字号按“大”开（偏好设置 ui.fontSize）；默认是标准
 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  cleanUp,
  connect,
  engineDoc,
  engineRequest,
  fakeClipboard,
  interceptCommands,
  launchApp,
  openOverlayDialog,
  OUTSIDE_COMMANDS,
  pageToScreen,
  repo,
  runMenu,
  samplePdf,
  saveAsTemplate,
  sleep,
  tilesSettled,
  waitFor,
} from './harness.mjs';
import { buildPdf, streamObject } from './pdf-builder.mjs';
import { xlsx } from './xlsx-builder.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);
/** 不带参数时跑这一套，四个一起跑，有一个没过就算没过。 */
const SUITE = [
  'dialogs',
  'preferences',
  'buttons:comp',
  'buttons:path',
  'menu:comp',
  'menu:none',
  'fields:comp',
  'fields:path',
  'context:comp',
  'buttons:annot',
  'menu:annot',
  'context:annot',
  'menu:empty',
  'styles',
];
if (process.argv.length < 3) process.exit((await runSuite(SUITE, 4)) ? 0 : 1);

const fontSize = process.env.MAGPDF_SWEEP_FONT ?? '';
if (fontSize !== '' && fontSize !== 'large') throw new Error('MAGPDF_SWEEP_FONT 只能是 large');

const [part, only] = process.argv.slice(2);
const [mode, stateName = 'none'] = part.split(':');
const out = join(repo, 'target/sweep', fontSize);
mkdirSync(out, { recursive: true });
const work = mkdtempSync(join(tmpdir(), 'magpdf-e2e-sweep-'));
/** 批量生成“按表格”选的表格（由 MAGPDF_TABLE_FILE 指定，不弹系统对话框），在 work 里现造。 */
const tableFile = join(work, '装箱单.xlsx');

/** 每一部分起一个自己，同时跑 `width` 个；都过了返回 true。 */
async function runSuite(parts, width) {
  const waiting = [...parts];
  let passed = true;
  const worker = async () => {
    for (let name = waiting.shift(); name; name = waiting.shift()) {
      const child = spawn(process.execPath, [fileURLToPath(import.meta.url), name], {
        stdio: ['ignore', 'pipe', 'inherit'],
      });
      let text = '';
      child.stdout.setEncoding('utf8').on('data', (chunk) => (text += chunk));
      const [code] = await once(child, 'close');
      if (code !== 0) passed = false;
      process.stdout.write(text);
    }
  };
  await Promise.all(Array.from({ length: width }, worker));
  return passed;
}

/**
 * 看对话框样子用：先开一次样本、等它记进恢复文件后强制结束；再用同一份数据目录打开样本，启动时会问要不要恢复。
 * 套打选底图用的也是样本。
 */
async function launchAfterCrash() {
  const env = { MAGPDF_OVERLAY_BASE: file, MAGPDF_TABLE_FILE: tableFile };
  const first = await launchApp(appBin, [file], { env, ...preparedData() });
  const session = join(first.scratch, 'data', 'local', 'recovery', `session-${first.app.pid}.json`);
  await waitFor(
    '恢复文件里记下开着的文档',
    () => existsSync(session) && JSON.parse(readFileSync(session, 'utf8')).docs?.length > 0,
    30_000,
    200,
  );
  first.app.kill();
  await waitFor(
    '先起的那一次退出',
    () => first.app.exitCode !== null || first.app.signalCode !== null,
    10_000,
  );
  return launchApp(appBin, [file], { scratch: first.scratch, env });
}

/** 按大字号跑时先在临时目录里写好设置，交给 {@link launchApp}；标准字号什么也不用给。 */
function preparedData() {
  if (!fontSize) return {};
  const scratch = mkdtempSync(join(tmpdir(), 'magpdf-e2e-sweep-data-'));
  const roaming = join(scratch, 'data', 'roaming');
  mkdirSync(roaming, { recursive: true });
  writeFileSync(join(roaming, 'settings.json'), JSON.stringify({ fmt: 1, ui: { fontSize } }));
  return { scratch };
}

/**
 * 批注状态打开的文档：第 1 页一个红块、一个图章、一个便签、一个文本框域，第 2 页一行字（里面有三个 a：查找条输入 a
 * 以后上一处、下一处才有地方去）。
 */
function annotSample() {
  const annot = (subtype, rect, more) =>
    `<< /Type /Annot /Subtype /${subtype} /Rect [${rect}] /F 4 /P 3 0 R ${more} >>`;
  return buildPdf([
    '<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [9 0 R] /DR << /Font << /Helv 6 0 R >> >> ' +
      '/DA (/Helv 0 Tf 0 g) >> >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 5 0 R ' +
      '/Annots [7 0 R 8 0 R 9 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 11 0 R ' +
      '/Resources << /Font << /F1 6 0 R >> >> >>',
    streamObject('', '0.9 0.3 0.2 rg 60 700 120 60 re f'),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    annot('Stamp', '300 700 420 740', '/AP << /N 10 0 R >>'),
    annot('Text', '300 640 320 660', '/Contents (note)'),
    annot('Widget', '60 600 220 630', '/FT /Tx /T (PONumber) /DA (/Helv 14 Tf 0 g)'),
    streamObject('/Type /XObject /Subtype /Form /BBox [0 0 120 40]', '0 0 1 rg 0 0 120 40 re f'),
    streamObject('', 'BT /F1 14 Tf 60 700 Td (SECOND PAGE AGAIN) Tj ET'),
  ]);
}

/** 各种状态下选中什么：按页面坐标（左上角为原点，pt）点。null 是没开文档。 */
const STATES = {
  empty: null,
  none: [],
  path: [[120, 112]],
  two: [
    [120, 112],
    [280, 112],
  ],
  text: [[120, 198]],
  image: [[140, 342]],
  form: [[380, 392]],
  // 批注和表单域：另一份样本（见 annotSample），点图章
  annot: [[360, 122]],
  comp: 'text',
  barcode: 'code128',
  number: 'container',
  group: 'group',
};
/** 菜单里能打开的对话框：[菜单栏, 菜单项, 打开以后再点的那一页, 再做的事]。 */
const DIALOGS = [
  ['文件', '新建…'],
  ['文件', '存储为模板…'],
  ['文件', '管理模板…'],
  ['文件', '批量生成…'],
  ['文件', '批量生成…', '按表格'],
  // 选好表格和件数列：重新读取、两种编号的单选框、“跳过有问题的行”都出来
  ['文件', '批量生成…', '按表格', pickTable],
  ['文件', '导出为图片…'],
  ['文件', '打印…'],
  ['页面', '按网格拆分…'],
  ['页面', '拼版…'],
  ['帮助', '导出诊断包…'],
  ['帮助', '关于 MagPDF'],
];
const PREFERENCES = ['常规', '编辑', '识别', '模板', '打印', '快捷键'].map((tab) => [
  '编辑',
  '偏好设置…',
  tab,
]);
if (!(stateName in STATES)) throw new Error(`没有“${stateName}”这种状态`);

/** 批量生成“按表格”那一页选了表格以后的样子：件数列里有一个写错的，问题和“跳过”才出来。 */
async function pickTable() {
  const dialog = page.locator('dialog[open]');
  // 这份文档选过的话对话框记着，不用再选
  if ((await dialog.locator('.mg-batch-file-name').count()) === 0) {
    await dialog.getByRole('button', { name: '选择表格…' }).click();
  }
  await dialog.locator('.mg-batch-total').waitFor({ timeout: 10_000 });
  await dialog.locator('label', { hasText: '件数' }).locator('select').selectOption('B');
  await dialog.locator('.mg-batch-skip').waitFor({ timeout: 10_000 });
}

const file = join(work, '提单.pdf');
writeFileSync(file, stateName === 'annot' ? annotSample() : samplePdf());
writeFileSync(
  tableFile,
  xlsx('装箱单', [
    ['PO号', '件数'],
    ['PO-1', '2'],
    ['PO-2', '两箱'],
  ]),
);
const running =
  mode === 'styles'
    ? await launchAfterCrash()
    : await launchApp(appBin, STATES[stateName] === null ? [] : [file], {
        ...preparedData(),
        env: { MAGPDF_TABLE_FILE: tableFile },
      });
const { browser, page } = await connect(running.port);
const size = /^(\d+)x(\d+)$/.exec(process.env.MAGPDF_SWEEP_SIZE ?? '');
if (size) await page.setViewportSize({ width: Number(size[1]), height: Number(size[2]) });
const problems = [];
page.on('pageerror', (error) => problems.push(`异常：${error.message}`));
page.on('console', (message) => {
  if (message.type() === 'error') problems.push(`console.error：${message.text().slice(0, 300)}`);
});

const rows = [];
let covered = null;
let already = false;
let failed = null;
try {
  await waitFor('界面起来了', () => page.evaluate(() => Boolean(window.__magpdf?.store)), 30_000);
  if (mode === 'styles') await checkRecoveryDialog();
  if (STATES[stateName] !== null) await tilesSettled(page, 1);
  // 新建套打模板要过选底图这一步、按表格批量生成要选表格（文件由 MAGPDF_OVERLAY_BASE、MAGPDF_TABLE_FILE 指定，
  // 不弹系统对话框）
  const inside = {
    styles: ['overlay_pick_base', 'batch_table_pick'],
    dialogs: ['batch_table_pick'],
  }[mode];
  await interceptCommands(
    page,
    OUTSIDE_COMMANDS.filter((name) => !inside?.includes(name)),
  );
  await fakeClipboard(page);
  await page.evaluate(() => {
    const calls = window.__calls;
    const QUIET =
      /^(engine:(render|session|stats|fidelity|ocr\.pageKinds|obj\.|doc\.snapshot|page\.|text\.check|barcode\.read|font\.document|color\.)|fetch_tile|plugin:event)/;
    window.__calls_from = (at) => calls.slice(at).filter((name) => !QUIET.test(name));
    window.__snap = () => {
      const s = window.__magpdf.store.getState();
      const doc = s.activeDocumentId ? s.documents[s.activeDocumentId] : null;
      const pick = (keys) => Object.fromEntries(keys.map((key) => [key, s[key]]));
      const all = {
        ...pick([
          'documentOrder',
          'activeDocumentId',
          'activeTool',
          'toolOptions',
          'shapeSettings',
          'paintRole',
          'textSize',
          'textFont',
          'textBold',
          'textItalic',
          'textColor',
          'textAlign',
          'textLineHeight',
          'showRulers',
          'viewAids',
          'guidesLocked',
          'guideDialog',
          'showFrameStats',
          'workspace',
          'componentPanelMode',
          'componentView',
          'componentGroupsOpen',
          'panelsHidden',
          'collapsedPanels',
          'placing',
          'statusMessage',
          'runningJob',
          'canvasMenu',
          'alignTo',
          'lockRatio',
          'clipboard',
          'exportTarget',
          'imageCropTarget',
          'ocrLanguage',
          'settings',
          'ocrFindRequest',
          'pageInfoRequest',
          'fillViewOpen',
          'permissionRequest',
        ]),
        transform: s.transform ? (s.transform.past?.length ?? 0) + 1 : 0,
        doc: doc && {
          version: doc.snapshot.version,
          at: doc.historyAt,
          history: doc.history,
          selection: doc.selection,
          annots: doc.annotSelection ?? null,
          scope: doc.groupScope ?? null,
          view: doc.view,
          page: doc.currentPage,
          pages: doc.snapshot.pages.length,
          pageSelection: doc.pageSelection ?? null,
          hidden: doc.hidden ? [...doc.hidden] : null,
          locked: doc.locked ? [...doc.locked] : null,
          tabOrder: doc.tabOrder ?? null,
          guides: doc.guides ? doc.guides.size : 0,
        },
        dialogs: [...document.querySelectorAll('dialog[open], [role=dialog]')].map(
          (d) => `${d.className}|${d.querySelector('h1,h2,h3')?.textContent ?? ''}`,
        ),
        popups: [...document.querySelectorAll('[role=menu], [role=listbox]')].length,
        editing: Boolean(
          document.querySelector('.mg-canvas textarea, .mg-canvas [contenteditable]'),
        ),
        focus: `${document.activeElement?.tagName}.${document.activeElement?.className}`,
        // 面板、对话框里看得见的字和各控件的状态
        dom: [...document.querySelectorAll('.dv-dockview, dialog[open]')]
          .map((root) => root.innerText)
          .join('\n'),
        controls: [
          ...document.querySelectorAll(
            'button, input, select, textarea, [aria-expanded], [aria-selected], [aria-checked], [aria-current], details',
          ),
        ].map((n) =>
          [
            n.getAttribute('aria-pressed'),
            n.getAttribute('aria-expanded'),
            n.getAttribute('aria-selected'),
            n.getAttribute('aria-checked'),
            n.getAttribute('aria-current'),
            n.disabled,
            n.checked,
            n.type === 'password' ? '' : n.value,
            n.open,
          ].join(),
        ),
        scroll: [...document.querySelectorAll('.dv-dockview *, dialog[open] *')]
          .filter((n) => n.scrollTop > 0)
          .map((n) => n.scrollTop),
      };
      return Object.fromEntries(
        Object.entries(all).map(([key, value]) => [key, JSON.stringify(value) ?? 'undefined']),
      );
    };
  });

  await prepare();
  const baseline = await page.evaluate(() => {
    const s = window.__magpdf.store.getState();
    const doc = s.activeDocumentId ? s.documents[s.activeDocumentId] : null;
    const keep = [
      'toolOptions',
      'shapeSettings',
      'viewAids',
      'guidesLocked',
      'alignTo',
      'lockRatio',
    ];
    keep.push(
      'showRulers',
      'componentPanelMode',
      'panelsHidden',
      'collapsedPanels',
      'componentView',
    );
    keep.push('componentGroupsOpen');
    window.__keep = Object.fromEntries(keep.map((key) => [key, s[key]]));
    return (
      doc && {
        selection: doc.selection,
        annots: doc.annotSelection ?? null,
        at: doc.historyAt ?? doc.history.length - 1,
        view: doc.view,
      }
    );
  });

  if (mode === 'menu') await sweepMenus();
  else if (mode === 'context') await sweepContext();
  else if (mode === 'buttons') await sweepButtons();
  else if (mode === 'fields') await sweepFields();
  else if (mode === 'dialogs') await sweepDialogs(DIALOGS);
  else if (mode === 'preferences') await sweepDialogs(PREFERENCES);
  else if (mode === 'styles') await sweepStyles();
  else throw new Error(`没有“${mode}”这一部分`);

  // ---- 各部分 ----

  async function prepare() {
    const wanted = STATES[stateName];
    if (wanted === null) return;
    if (typeof wanted === 'string') {
      const doc = await engineDoc(page);
      const place = (type, content, at, extra = {}) =>
        page.evaluate(
          async ([method, params]) =>
            window.__TAURI_INTERNALS__.invoke('engine_request', { method, params }),
          [
            'comp.place',
            {
              docId: doc.docId,
              baseVersion: doc.version++,
              pageId: doc.pageIds[0],
              type,
              params: { content, ...extra },
              at,
            },
          ],
        );
      if (wanted === 'group') {
        const list = await engineRequest(page, 'obj.list', {
          docId: doc.docId,
          pageId: doc.pageIds[0],
        });
        const paths = (list.objects ?? list).filter((o) => o.kind === 'path').map((o) => o.id);
        await engineRequest(page, 'edit.group', {
          docId: doc.docId,
          baseVersion: doc.version,
          ids: paths.slice(0, 2),
        });
      } else if (wanted === 'text') await place('text', 'HELLO 你好', [300, 300], { size: 18 });
      else if (wanted === 'container')
        await place('container', 'CSQU3054383', [300, 300], { size: 12 });
      else await place(wanted, 'ABC-12345', [300, 300], { size: 36 });
      await sleep(800);
      await tilesSettled(page, 1);
      const id = await waitFor(
        '界面上有了新对象',
        () =>
          page.evaluate((wanted) => {
            const s = window.__magpdf.store.getState();
            const objects = s.documents[s.activeDocumentId].snapshot.pages[0].objects;
            const found =
              wanted === 'group'
                ? objects.filter((o) => o.group ?? o.groups?.length)
                : objects.filter((o) => o.component);
            return found.length ? found.map((o) => o.id) : null;
          }, wanted),
        10_000,
      );
      await page.evaluate((ids) => {
        const s = window.__magpdf.store.getState();
        s.setSelection(s.activeDocumentId, ids);
      }, id);
      await sleep(300);
      return;
    }
    // 批注清单和对象列表分开取：没取到就点不中
    if (stateName === 'annot') {
      await waitFor(
        '批注清单取到了',
        () =>
          page.evaluate(() => {
            const s = window.__magpdf.store.getState();
            return Boolean(s.documents[s.activeDocumentId].annotPages?.size);
          }),
        10_000,
      );
    }
    let first = true;
    for (const [x, y] of wanted) {
      const at = await pageToScreen(page, x, y);
      if (!first) await page.keyboard.down('Shift');
      await page.mouse.click(at.x, at.y);
      if (!first) await page.keyboard.up('Shift');
      first = false;
      await sleep(200);
    }
    const count = await page.evaluate(() => {
      const s = window.__magpdf.store.getState();
      const doc = s.documents[s.activeDocumentId];
      return doc.selection.length + (doc.annotSelection?.ids.length ?? 0);
    });
    if (count !== wanted.length) throw new Error(`选中了 ${count} 个，要 ${wanted.length} 个`);
  }

  /** 回到开始的样子：关掉对话框、退出变换、撤销做过的修改、恢复选区和各开关。 */
  async function reset() {
    for (let i = 0; i < 4; i++) {
      const open = await page.evaluate(() => {
        const s = window.__magpdf.store.getState();
        return (
          document.querySelectorAll('dialog[open]').length +
          (s.transform ? 1 : 0) +
          (s.canvasMenu ? 1 : 0) +
          document.querySelectorAll('.mg-menubar [role=menu], .mg-context-menu').length
        );
      });
      if (!open) break;
      await page.keyboard.press('Escape');
      await sleep(80);
    }
    const stuck = await page.evaluate(() => {
      const dialog =
        document.querySelector('[role=alertdialog]') ?? document.querySelector('dialog[open]');
      if (!dialog) return null;
      const name = dialog.className;
      const button = [...dialog.querySelectorAll('button')].find((b) =>
        /^(取消|关闭|不保存|完成|知道了)$/.test(b.textContent.trim()),
      );
      button?.click();
      return button ? null : name;
    });
    if (stuck) problems.push(`Esc 关不掉、也没有“取消”：${stuck}`);
    if (!baseline) return;
    for (let i = 0; i < 12; i++) {
      const off = await page.evaluate((at) => {
        const s = window.__magpdf.store.getState();
        const doc = s.documents[s.activeDocumentId];
        return doc ? (doc.historyAt ?? doc.history.length - 1) - at : 0;
      }, baseline.at);
      if (off === 0) break;
      await page.evaluate(() => document.activeElement?.blur?.());
      await page.keyboard.press(off > 0 ? 'Control+z' : 'Control+Shift+z');
      await sleep(150);
    }
    await page.evaluate((baseline) => {
      const s = window.__magpdf.store.getState();
      const id = s.activeDocumentId;
      const keep = window.__keep;
      if (s.showRulers !== keep.showRulers) s.toggleRulers();
      if (s.panelsHidden !== keep.panelsHidden) s.togglePanelsHidden();
      s.setTool('select');
      s.setToolOptions(keep.toolOptions);
      s.setShapeSettings(keep.shapeSettings);
      s.setViewAids(keep.viewAids);
      s.setGuidesLocked(keep.guidesLocked);
      s.setAlignTo(keep.alignTo);
      s.setLockRatio(keep.lockRatio);
      s.setPlacing(null);
      s.setStatusMessage(null);
      s.setComponentPanelMode(keep.componentPanelMode);
      s.setComponentView(keep.componentView);
      s.setCollapsedPanels(keep.collapsedPanels);
      for (const category of Object.keys(s.componentGroupsOpen)) {
        s.setComponentGroupOpen(
          category,
          keep.componentGroupsOpen[category] ?? category !== 'marks',
        );
      }
      if (id) s.clearHiddenAndLocked(id);
      // 查找条开着的话收起：不然下一项“查找下一处”只是挪了焦点
      if (id) s.closeFind(id);
      if (id) {
        s.setSelection(id, []);
        s.setView(id, baseline.view);
        s.setTabOrderMode(id, false);
      }
    }, baseline);
    await sleep(60);
    // 先都不选再选回来：各面板里填了一半的东西也清掉
    await page.evaluate(
      ([selection, annots]) => {
        const s = window.__magpdf.store.getState();
        if (!s.activeDocumentId) return;
        s.setSelection(s.activeDocumentId, selection);
        // 批注的选择另外恢复（选对象会清掉它）
        if (annots) s.setAnnotSelection(s.activeDocumentId, annots);
      },
      [baseline.selection, baseline.annots],
    );
    await sleep(60);
  }

  /** 做一下 `act`，记下界面变了哪些、发了哪些命令。 */
  async function probe(where, label, act, extra = {}) {
    if (only && !`${where} ${label}`.includes(only)) return null;
    const errorsAt = problems.length;
    const before = await page.evaluate(() => ({
      snap: window.__snap(),
      calls: window.__calls.length,
    }));
    let clicked = null;
    covered = null;
    already = false;
    try {
      await act();
    } catch (error) {
      clicked = String(error.message).split('\n')[0];
    }
    let changed = [];
    let calls = [];
    const read = async () => {
      const after = await page.evaluate(
        (at) => ({ snap: window.__snap(), calls: window.__calls_from(at) }),
        before.calls,
      );
      changed = Object.keys(after.snap).filter((key) => after.snap[key] !== before.snap[key]);
      calls = after.calls;
      return after;
    };
    await read();
    const until = Date.now() + 1200;
    while (Date.now() < until && !changed.some((key) => key !== 'focus') && calls.length === 0) {
      await sleep(60);
      await read();
    }
    await sleep(250);
    const after = await read();
    const row = {
      where,
      label,
      ...extra,
      changed: changed.filter((key) => key !== 'controls' && key !== 'scroll'),
      calls: [...new Set(calls)],
      status:
        after.snap.statusMessage === before.snap.statusMessage
          ? null
          : JSON.parse(after.snap.statusMessage)?.text,
      dialogs: JSON.parse(after.snap.dialogs),
      notices: await page.evaluate(() =>
        [...document.querySelectorAll('[role=alertdialog]')].map((n) =>
          n.textContent.slice(0, 160),
        ),
      ),
      dead: changed.filter((key) => key !== 'focus').length === 0 && calls.length === 0,
      ...(clicked ? { clicked } : {}),
      ...(covered ? { covered } : {}),
      ...(already ? { already } : {}),
      ...(problems.length > errorsAt ? { errors: problems.slice(errorsAt) } : {}),
    };
    rows.push(row);
    return row;
  }

  /** 菜单栏：每一栏、每一项（带子菜单）。 */
  async function sweepMenus() {
    const bar = page.locator('.mg-menubar');
    const titles = await bar.locator('.mg-menu').allTextContents();
    for (const title of titles) {
      const openMenu = async () => {
        await bar.locator('.mg-menu', { hasText: title }).first().click();
        await bar.locator('.mg-menu-popup').first().waitFor({ timeout: 2000 });
      };
      await openMenu();
      // “最近打开的文档”展开“文件”时才读，读到之前只灰着、不写原因
      await sleep(200);
      const items = await bar.evaluate((root) =>
        [
          ...root.querySelectorAll(
            '.mg-menu-popup > .mg-menu-item, .mg-menu-popup > .mg-submenu-wrap > .mg-menu-item',
          ),
        ].map((b) => ({
          label: b.querySelector('.mg-menu-label').textContent,
          sub: b.getAttribute('aria-haspopup') === 'menu',
          disabled: b.disabled,
          title: b.title,
        })),
      );
      await page.keyboard.press('Escape');
      const lost = await page.evaluate((baseline) => {
        const s = window.__magpdf.store.getState();
        const doc = s.documents[s.activeDocumentId];
        if (!baseline || !doc) return false;
        const objects = baseline.selection.length > 0 && !doc.selection.length;
        return objects || Boolean(baseline.annots && !doc.annotSelection);
      }, baseline);
      if (lost) problems.push(`菜单 ${title}：按 Esc 收菜单，选中的东西也没了`);
      await reset();
      for (const item of items) {
        const where = `菜单 ${title}`;
        if (item.disabled) {
          rows.push({ where, label: item.label, disabled: true, title: item.title });
          continue;
        }
        if (item.label === '退出' || item.label === '关闭') continue;
        const pick = (label) =>
          bar.locator('.mg-menu-item', {
            has: page.locator('.mg-menu-label', {
              hasText: new RegExp(`^${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`),
            }),
          });
        if (item.sub) {
          await openMenu();
          await pick(item.label).hover();
          await sleep(80);
          const children = await bar.evaluate((root) =>
            [...root.querySelectorAll('.mg-submenu .mg-menu-item')].map((b) => ({
              label: b.querySelector('.mg-menu-label').textContent,
              disabled: b.disabled,
              title: b.title,
              on: b.getAttribute('aria-checked') === 'true',
            })),
          );
          await page.keyboard.press('Escape');
          await sleep(50);
          await page.evaluate(() => document.body.click());
          await reset();
          for (const child of children) {
            const at = `${where} > ${item.label}`;
            if (child.disabled) {
              rows.push({ where: at, label: child.label, disabled: true, title: child.title });
              continue;
            }
            await probe(at, child.label, async () => {
              already = child.on;
              await openMenu();
              await pick(item.label).hover();
              await bar
                .locator('.mg-submenu .mg-menu-item', { hasText: child.label })
                .first()
                .click({ timeout: 2000 });
            });
            await reset();
          }
          continue;
        }
        await probe(where, item.label, async () => {
          await openMenu();
          await pick(item.label).first().click({ timeout: 2000 });
        });
        await reset();
      }
    }
  }

  /** 右键菜单：画布上选中的东西、图层面板的行、页面缩略图。 */
  async function sweepContext() {
    const wanted = STATES[stateName];
    const canvasPoint = async () => {
      const box = await page.evaluate(() => {
        const s = window.__magpdf.store.getState();
        const doc = s.documents[s.activeDocumentId];
        const found = doc.snapshot.pages[0].objects.find((o) => o.id === doc.selection[0]);
        const chosen = doc.annotSelection;
        const annot =
          chosen && doc.annotPages?.get(chosen.page)?.annots.find((a) => a.id === chosen.ids[0]);
        const r = annot?.bbox ?? found?.bounds ?? found?.rect;
        return r ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : { x: 500, y: 780 };
      });
      return pageToScreen(page, box.x, box.y);
    };
    const openers = {
      画布右键: async () => {
        const at = await canvasPoint();
        await page.mouse.click(at.x, at.y, { button: 'right' });
      },
      页面右键: async () => {
        await showPanel('pages');
        await page.locator('.mg-page-row').first().click({ button: 'right', timeout: 2000 });
      },
      ...(wanted?.length
        ? {
            图层右键: async () => {
              await showPanel('layers');
              await page
                .locator('.mg-layers-panel .mg-sel, .mg-layers-panel [aria-selected=true]')
                .first()
                .click({ button: 'right', timeout: 2000 });
            },
          }
        : {}),
    };
    const MENU_ITEMS = '[role=menu] [role^=menuitem]';
    const SUB_ITEMS = '.mg-submenu-flyout [role^=menuitem]';
    const listItems = (selector) =>
      page.evaluate(
        (selector) =>
          [...document.querySelectorAll(selector)].map((b, i) => ({
            i,
            label: b.querySelector('.mg-menu-label')?.textContent ?? b.textContent,
            sub: b.getAttribute('aria-haspopup') === 'menu',
            disabled: b.disabled || b.getAttribute('aria-disabled') === 'true',
            title: b.title,
            // “这里的对象”里已经选中的那一项（开关那一类打着勾的不算：点了要变）
            on:
              b.getAttribute('aria-checked') === 'true' &&
              Boolean(b.closest('.mg-canvas-menu-objects')),
          })),
        selector,
      );
    for (const [where, open] of Object.entries(openers)) {
      await open();
      await sleep(200);
      const items = await listItems(MENU_ITEMS);
      if (!items.length) problems.push(`${where}：没有出菜单`);
      await reset();
      /** 开菜单，再点第 `i` 项 */
      const click = async (i) => {
        await open();
        await sleep(150);
        await page.locator(MENU_ITEMS).nth(i).click({ timeout: 2000 });
      };
      for (const item of items) {
        if (item.disabled) {
          rows.push({ where, label: item.label, disabled: true, title: item.title });
          continue;
        }
        if (!item.sub) {
          await probe(where, item.label, async () => {
            // 本来就选着的那一个：再点一次没变化是对的
            already = item.on;
            await click(item.i);
          });
          await reset();
          continue;
        }
        // 下一级：点开父项，里面的每一项都点一遍
        await click(item.i);
        const children = await listItems(SUB_ITEMS);
        const at = `${where} > ${item.label}`;
        if (!children.length) problems.push(`${at}：没有展开下一级`);
        await reset();
        for (const child of children) {
          if (child.disabled) {
            rows.push({ where: at, label: child.label, disabled: true, title: child.title });
            continue;
          }
          await probe(at, child.label, async () => {
            await click(item.i);
            await page.locator(SUB_ITEMS).nth(child.i).click({ timeout: 2000 });
          });
          await reset();
        }
      }
    }
  }

  async function showPanel(id) {
    await page.evaluate(
      (id) => {
        const tab = [...document.querySelectorAll('.dv-tab')].find((n) =>
          n.textContent.includes(id),
        );
        tab?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
        tab?.click();
      },
      { pages: '页面', layers: '图层', properties: '属性' }[id] ?? id,
    );
    await sleep(120);
  }

  /** 工具栏、选项栏、各面板、状态栏里的每个按钮。每个工具、每个面板标签各看一遍。 */
  async function sweepButtons() {
    const list = (root) =>
      page.evaluate((root) => {
        const seen = new Map();
        return [
          ...document.querySelectorAll(
            `${root} button, ${root} summary, ${root} input[type=checkbox], ${root} input[type=radio]`,
          ),
        ]
          .filter((b) => b.offsetParent !== null && !b.closest('.mg-menubar'))
          .map((b) => {
            const label = (
              b.getAttribute('aria-label') ||
              b.textContent ||
              b.title ||
              b.closest('label')?.textContent ||
              b.className
            ).trim();
            const n = seen.get(label) ?? 0;
            seen.set(label, n + 1);
            return { label, n, disabled: b.disabled, title: b.title };
          });
      }, root);
    const click = (root, item) =>
      page
        .evaluate(
          ([root, item]) => {
            const same = [
              ...document.querySelectorAll(
                `${root} button, ${root} summary, ${root} input[type=checkbox], ${root} input[type=radio]`,
              ),
            ].filter(
              (b) =>
                b.offsetParent !== null &&
                !b.closest('.mg-menubar') &&
                (
                  b.getAttribute('aria-label') ||
                  b.textContent ||
                  b.title ||
                  b.closest('label')?.textContent ||
                  b.className
                ).trim() === item.label,
            );
            const b = same[item.n];
            if (!b) throw new Error('按钮不在了');
            b.scrollIntoView({ block: 'nearest' });
            const r = b.getBoundingClientRect();
            const at = { x: r.x + r.width / 2, y: r.y + r.height / 2 };
            const top = document.elementFromPoint(at.x, at.y);
            // 中心点上是别的东西：用户也点不到
            const over =
              top && !b.contains(top) && !top.contains(b) && !b.closest('label')?.contains(top);
            // 本来就选着的那一个：再点一次没变化是对的
            const on =
              ['aria-pressed', 'aria-checked', 'aria-selected'].some(
                (name) => b.getAttribute(name) === 'true',
              ) ||
              (b.type === 'radio' && b.checked) ||
              Boolean(b.closest('[aria-selected=true]'));
            return { ...at, on, over: over ? `${top.tagName}.${top.className}` : null };
          },
          [root, item],
        )
        .then((at) => {
          if (at.over) covered = at.over;
          already = at.on;
          return page.mouse.click(at.x, at.y);
        });
    const sweep = async (where, root, before) => {
      for (const item of await list(root)) {
        if (item.disabled) {
          rows.push({ where, label: item.label, disabled: true, title: item.title });
          continue;
        }
        if (/^关闭/.test(item.label) && where.startsWith('标签')) continue;
        await probe(where, item.label + (item.n ? `#${item.n + 1}` : ''), async () => {
          await click(root, item);
        });
        await reset();
        await before?.();
      }
    };
    await sweep('工具栏', '.mg-toolbar');
    await sweep('色块', '.mg-swatches');
    for (const tool of ['select', 'text', 'shape', 'eyedropper', 'crop', 'hand', 'zoom']) {
      const pick = () =>
        page.evaluate((tool) => window.__magpdf.store.getState().setTool(tool), tool);
      await pick();
      await sleep(100);
      await sweep(`选项栏 ${tool}`, '.mg-options', pick);
    }
    await sweep('状态栏', '.mg-status');
    // 查找条（画布右上角）：没输入字时上一处、下一处灰着；输入以后三个按钮各点一遍
    if (STATES[stateName] !== null) {
      const openFind = async () => {
        await runMenu(page, '编辑', '查找…');
        await page.locator('.mg-find-input:visible').waitFor({ timeout: 2000 });
      };
      await openFind();
      await sweep('查找条（没输入字）', '.mg-find-bar', openFind);
      const searching = async () => {
        await openFind();
        await page.locator('.mg-find-input:visible').fill('a');
        await sleep(400);
      };
      await searching();
      await sweep('查找条', '.mg-find-bar', searching);
      await page.evaluate(() => {
        const s = window.__magpdf.store.getState();
        s.closeFind(s.activeDocumentId);
      });
    }
    await eachPanel((name, mark) => sweep(`面板 ${name}`, '[data-sweep]', mark));
  }

  /** 挨个翻到每个面板，把它的内容标成 `[data-sweep]`，再做 `act(面板名, 重新标一遍)`。 */
  async function eachPanel(act) {
    // 平时收着的几个（信息、字体、颜色、识别）也打开，摆在右边那一组里
    for (const name of ['打开信息面板', '打开字体面板', '打开颜色面板']) {
      await page
        .getByRole('button', { name, exact: true })
        .click({ timeout: 2000 })
        .catch(() => undefined);
      await sleep(150);
    }
    await runMenu(page, '文字', '查找识别出的文字…');
    await sleep(300);
    await page.evaluate(() => {
      window.__keep.collapsedPanels = window.__magpdf.store.getState().collapsedPanels;
    });
    const tabs = await page.evaluate(() =>
      [...document.querySelectorAll('.dv-tab')].map((n) => n.textContent.trim()),
    );
    for (const tab of tabs) {
      if (tab.endsWith('.pdf')) continue;
      const mark = async () => {
        await showPanel(tab);
        await page.evaluate((tab) => {
          for (const n of document.querySelectorAll('[data-sweep]'))
            n.removeAttribute('data-sweep');
          const node = [...document.querySelectorAll('.dv-tab')].find(
            (n) => n.textContent.trim() === tab,
          );
          node
            ?.closest('.dv-groupview')
            ?.querySelector('.dv-content-container')
            ?.setAttribute('data-sweep', '1');
        }, tab);
      };
      await mark();
      await act(tab, mark);
    }
  }

  /** 选项栏、状态栏、各面板里的输入框和下拉框，每个改一次。 */
  async function sweepFields() {
    const FIELDS =
      'input:not([type=checkbox], [type=radio], [type=file], [type=hidden]), select, textarea';
    const sweep = async (where, root, before) => {
      const list = await page.evaluate(
        ([root, query]) =>
          [...document.querySelectorAll(root)]
            .flatMap((node) => [...node.querySelectorAll(query)])
            .filter((n) => n.offsetParent !== null)
            .map((n, i) => ({
              i,
              tag: n.tagName,
              type: n.type,
              value: n.value,
              disabled: n.disabled || n.readOnly,
              title: n.title || n.closest('[title]')?.title || '',
              label: (
                n.getAttribute('aria-label') ||
                n.labels?.[0]?.textContent ||
                n.title ||
                n.placeholder ||
                n.className
              ).trim(),
            })),
        [root, FIELDS],
      );
      // 下拉框放最后：换了模式，别的格子就换一批
      list.sort((a, b) => Number(a.tag === 'SELECT') - Number(b.tag === 'SELECT'));
      list.forEach((item, i) => {
        item.nth = list
          .slice(0, i)
          .filter((other) => other.label === item.label && other.type === item.type).length;
      });
      for (const item of list) {
        if (item.disabled) {
          rows.push({ where, label: item.label, disabled: true, title: item.title });
          continue;
        }
        // 按名字找：改了一项以后别的项可能多出来、少掉，序号就变了
        const handle = await page.evaluateHandle(
          ([root, query, item]) => {
            const name = (n) =>
              (
                n.getAttribute('aria-label') ||
                n.labels?.[0]?.textContent ||
                n.title ||
                n.placeholder ||
                n.className
              ).trim();
            return (
              [...document.querySelectorAll(root)]
                .flatMap((node) => [...node.querySelectorAll(query)])
                .filter(
                  (n) => n.offsetParent !== null && name(n) === item.label && n.type === item.type,
                )[item.nth] ?? null
            );
          },
          [root, FIELDS, item],
        );
        const field = handle.asElement();
        if (!field) {
          rows.push({ where, label: item.label, dead: true, clicked: '控件不在了' });
          continue;
        }
        const now = await field.evaluate((n) => n.value);
        let typed = null;
        await probe(where, item.label, async () => {
          if (item.tag === 'SELECT') {
            typed = await field.evaluate(
              (n) => [...n.options].find((o) => !o.disabled && o.value !== n.value)?.value ?? null,
            );
            if (typed === null) throw new Error('下拉框只有一项');
            await field.selectOption(typed);
            return;
          }
          if (item.type === 'range') {
            await field.focus();
            await page.keyboard.press('ArrowRight');
            return;
          }
          const number = /^-?[\d.]+/.exec(now);
          if (/^(填充|描边|颜色)$/.test(item.label)) typed = '#112233';
          else if (item.label === '旋转') typed = '30';
          else if (item.label === '不透明度') typed = '60';
          else if (/^[A-Z]{4}\d{7}$/.test(now)) typed = 'MSKU6011672';
          else if (number) typed = now.replace(number[0], String(Number(number[0]) + 1));
          else typed = `${now}${stateName === 'barcode' ? '7' : '甲'}`;
          await field.fill(typed);
          // 多行的框里回车是换行：离开这个框才算改完
          if (item.tag === 'TEXTAREA') await field.evaluate((n) => n.blur());
          else await field.press('Enter');
        });
        const row = rows.at(-1);
        if (row?.label === item.label) {
          row.from = now;
          row.typed = typed;
          row.to = await field.evaluate((n) => (n.isConnected ? n.value : null)).catch(() => null);
        }
        await reset();
        await before?.();
      }
    };
    for (const tool of ['select', 'text', 'shape', 'eyedropper', 'crop', 'hand', 'zoom']) {
      const pick = () =>
        page.evaluate((tool) => window.__magpdf.store.getState().setTool(tool), tool);
      await pick();
      await sleep(100);
      await sweep(`选项栏 ${tool}`, '.mg-options', pick);
    }
    await sweep('状态栏', '.mg-status');
    if (STATES[stateName] !== null) {
      const openFind = async () => {
        await runMenu(page, '编辑', '查找…');
        await page.locator('.mg-find-input:visible').waitFor({ timeout: 2000 });
      };
      await openFind();
      await sweep('查找条', '.mg-find-bar', openFind);
      await reset();
    }
    await eachPanel((name, mark) => sweep(`面板 ${name}`, '[data-sweep]', mark));
  }

  /** 启动时的框：上次被强制结束后问要不要恢复。看完点“都不要”。 */
  async function checkRecoveryDialog() {
    const button = page.locator('[role=alertdialog]').getByRole('button', { name: '都不要' });
    await button.waitFor({ timeout: 30_000 });
    await checkStyles('崩溃恢复');
    await button.click();
  }

  /** 看样子用的对话框：名字和打开办法。打开以后按 Esc 关得掉。 */
  async function sweepStyles() {
    const state = (act, arg) => page.evaluate(act, arg);
    let template = false;
    const manage = async (action) => {
      if (!template) {
        await saveAsTemplate(page, '看样子');
        template = true;
      }
      await runMenu(page, '文件', '管理模板…');
      const dialog = page.locator('dialog.mg-library-dialog');
      await dialog.locator('label.mg-new-group', { hasText: '我的模板' }).click();
      await dialog.locator('.mg-template-card', { hasText: '看样子' }).click();
      await dialog.getByRole('button', { name: action, exact: true }).click();
    };
    const library = async () => {
      await showPanel('组件');
      await page.locator('.mg-stamp-library-button').click();
      const dialog = page.locator('dialog.mg-stamp-library');
      await dialog.locator('.mg-stamp-library-body[aria-busy=false]').waitFor({ timeout: 10_000 });
      return dialog;
    };
    const withStamp = async () => {
      const dialog = await library();
      const items = dialog.locator('.mg-stamp-library-item');
      if ((await items.count()) === 0) {
        const picture = await page.screenshot({ clip: { x: 0, y: 0, width: 48, height: 48 } });
        await dialog
          .locator('input[type=file]')
          .setInputFiles({ name: '章.png', mimeType: 'image/png', buffer: picture });
        await items.first().waitFor({ timeout: 10_000 });
      }
      await items.first().click();
      return dialog;
    };
    /** 让下一次“打开”失败，看提示框。 */
    const failToOpen = async () => {
      await state(() => {
        const real = window.fetch;
        window.fetch = function (input, init) {
          const url = typeof input === 'string' ? input : (input?.url ?? String(input));
          if (!url.endsWith('/open_document_dialog')) return real.call(this, input, init);
          window.fetch = real;
          return Promise.resolve(
            new Response(JSON.stringify({ code: 2004, message: '文件损坏，自动修复也失败' }), {
              headers: { 'Content-Type': 'application/json', 'Tauri-Response': 'error' },
            }),
          );
        };
      });
      await runMenu(page, '文件', '打开…');
    };
    const openers = [
      ['打不开的提示', failToOpen],
      ...DIALOGS.map((entry) => [dialogName(entry), () => openFromMenu(entry)]),
      ...PREFERENCES.map(([bar, label, tab]) => [
        `偏好设置 ${tab}`,
        async () => {
          await runMenu(page, bar, label);
          await page.locator('dialog[open]').getByRole('tab', { name: tab }).click();
        },
      ]),
      [
        '裁剪图片',
        async () => {
          const at = await pageToScreen(page, ...STATES.image[0]);
          await page.mouse.click(at.x, at.y);
          await sleep(300);
          await runMenu(page, '对象', '裁剪图片…');
        },
      ],
      [
        '参考线位置',
        () =>
          state(() => {
            const s = window.__magpdf.store.getState();
            const id = s.activeDocumentId;
            const sheet = s.documents[id].snapshot.pages[0];
            const pageKey = sheet.key ?? sheet.index;
            const guideId = s.addGuide(id, pageKey, 'x', 100);
            s.setGuideDialog({ documentId: id, pageKey, guideId });
          }),
      ],
      [
        '删除骑缝章',
        () =>
          state(() => {
            const s = window.__magpdf.store.getState();
            s.setSeamDeleteQuestion({ documentId: s.activeDocumentId, ids: [], parts: 2 });
          }),
      ],
      [
        '权限密码',
        () =>
          state(() => {
            const s = window.__magpdf.store.getState();
            s.requestPermission({ documentId: s.activeDocumentId, need: 'modify' });
          }),
      ],
      [
        '关闭前保存',
        async () => {
          await runMenu(page, '页面', '插入空白页');
          await sleep(800);
          await runMenu(page, '文件', '关闭');
        },
      ],
      [
        '隐藏内容保存',
        async () => {
          await state(() => {
            const s = window.__magpdf.store.getState();
            const id = s.activeDocumentId;
            s.setHidden(id, [s.documents[id].snapshot.pages[0].objects[0].id], true);
          });
          await page.keyboard.press('Control+s');
        },
      ],
      ['新建套打模板', () => openOverlayDialog(page)],
      ['印章库', library],
      [
        '提取印章',
        async () => {
          await (await library()).getByRole('button', { name: '提取印章…' }).click();
        },
      ],
      [
        '印章密码',
        async () => {
          await (await withStamp()).getByRole('button', { name: '密码…' }).click();
        },
      ],
      [
        '移除印章',
        async () => {
          await (await withStamp()).getByRole('button', { name: '移除…' }).click();
        },
      ],
      [
        '骑缝章',
        async () => {
          await showPanel('组件');
          await page.locator('.mg-comp-item', { hasText: '骑缝章' }).click();
        },
      ],
      ['模板改名', () => manage('名称和分类…')],
      ['删除模板', () => manage('删除…')],
    ];
    for (const [where, open] of openers) {
      if (only && !where.includes(only)) continue;
      try {
        await open();
        await sleep(700);
        await checkStyles(where);
      } catch (error) {
        rows.push({ where, label: '打开', clicked: String(error.message).split('\n')[0] });
      }
      // “关闭前保存”这些框要点“取消”：reset 里认的按钮有“不保存”，会把文档关掉
      await page
        .locator('[role=alertdialog]')
        .getByRole('button', { name: '取消', exact: true })
        .click({ timeout: 500 })
        .catch(() => undefined);
      await reset();
    }
  }

  /** 最上面那个开着的对话框：按钮的样子、主按钮几个、按 Tab 走到的控件框的颜色。 */
  async function checkStyles(where) {
    await page.mouse.move(1, 1);
    // 按钮的字号、高度跟着界面字号走
    const size =
      fontSize === 'large' ? { font: '14px', row: '28px' } : { font: '12px', row: '24px' };
    const found = await page.evaluate((size) => {
      const dialog = [
        ...document.querySelectorAll('dialog[open], .mg-dialog-backdrop > .mg-dialog'),
      ].at(-1);
      if (!dialog) return null;
      const probe = document.createElement('span');
      dialog.append(probe);
      const color = (value) => {
        probe.style.color = value;
        return getComputedStyle(probe).color;
      };
      const want = {
        line: color('var(--mg-line)'),
        text: color('var(--mg-text)'),
        accent: color('var(--mg-accent)'),
        onAccent: color('var(--mg-handle-fill)'),
      };
      probe.remove();
      const base = getComputedStyle(dialog);
      const shown = (n) => n.checkVisibility({ visibilityProperty: true });
      const wrong = [];
      let count = 0;
      for (const button of dialog.querySelectorAll('button')) {
        const standard =
          button.matches(':not([class]), .mg-primary, .mg-dialog-button') ||
          button.closest('.mg-dialog-actions, .mg-print-confirm');
        if (!standard || !shown(button)) continue;
        count++;
        const s = getComputedStyle(button);
        const primary = button.matches('.mg-primary') && !button.disabled;
        // 按下去的状态（选中的拆分预设）边框是强调色
        const pressed = button.matches('[aria-pressed=true]');
        const expected = {
          borderTopWidth: '1px',
          borderTopStyle: 'solid',
          borderTopLeftRadius: '3px',
          fontFamily: base.fontFamily,
          fontSize: size.font,
          fontWeight: '400',
          height: size.row,
          backgroundColor: primary ? want.accent : 'rgba(0, 0, 0, 0)',
          borderTopColor: primary || pressed ? want.accent : want.line,
          color: primary ? want.onAccent : want.text,
        };
        const off = Object.entries(expected)
          .filter(([key, value]) => s[key] !== value)
          .map(([key]) => `${key}=${s[key]}`);
        // 翻页的 ‹ ›、拆分的预设格子是紧凑的小按钮
        const compact = button.closest(
          '.mg-print-pager, .mg-extract-pager, .mg-overlay-pager, .mg-split-presets',
        );
        const { width } = button.getBoundingClientRect();
        if (!compact && width < 80) off.push(`width=${width}`);
        const name = button.textContent.trim() || button.getAttribute('aria-label');
        if (off.length) wrong.push(`${name}：${off.join(' ')}`);
      }
      // 灰着的按钮停上去要说为什么点不了（《交互设计》10“灰着的命令”）
      for (const button of dialog.querySelectorAll('button:disabled')) {
        if (!shown(button)) continue;
        const label = button.getAttribute('aria-label');
        const name = button.textContent.trim() || label || button.className;
        const title = button.title.trim();
        if (!title || title === name || title === label) wrong.push(`${name}：灰着没写原因`);
      }
      const primaries = [...dialog.querySelectorAll('.mg-primary')]
        .filter(shown)
        .map((b) => b.textContent.trim());
      if (primaries.length !== 1) wrong.push(`主按钮 ${primaries.length} 个：${primaries}`);
      return { count, wrong };
    }, size);
    if (!found) {
      rows.push({ where, label: '样子', clicked: '对话框没出来' });
      return;
    }
    const wrong = [...found.wrong, ...(await focusRings())];
    rows.push({
      where,
      label: '样子',
      buttons: found.count,
      ...(wrong.length ? { errors: wrong } : {}),
    });
  }

  /** 在最上面那个对话框里按 Tab 走一圈，返回焦点框不对的控件。打字的框看边框颜色，别的看 2 px 的框。 */
  async function focusRings() {
    const wrong = [];
    for (let i = 0; i < 40; i++) {
      await page.keyboard.press('Tab');
      const at = await page.evaluate(() => {
        const dialog = [
          ...document.querySelectorAll('dialog[open], .mg-dialog-backdrop > .mg-dialog'),
        ].at(-1);
        const n = document.activeElement;
        // 盖在页面上的框（不是 <dialog>）Tab 会走到外面去
        if (!dialog || !n || n === dialog || !dialog.contains(n)) return null;
        if (n.dataset.swept) return { seen: true };
        n.dataset.swept = '1';
        const probe = document.createElement('span');
        dialog.append(probe);
        probe.style.color = 'var(--mg-accent)';
        const accent = getComputedStyle(probe).color;
        probe.remove();
        const typing = n.matches(
          'textarea, input:not([type=checkbox], [type=radio], [type=range], [type=file])',
        );
        // 新建里左边的分组：圆点看不见，框画在整行上
        const s = getComputedStyle(n.matches('.mg-new-group input') ? n.closest('label') : n);
        const ok = typing
          ? s.borderTopColor === accent || n.getAttribute('aria-invalid') === 'true'
          : s.outlineStyle === 'solid' && s.outlineWidth === '2px' && s.outlineColor === accent;
        const name = (n.getAttribute('aria-label') || n.textContent || n.className).trim();
        return {
          wrong: ok
            ? null
            : `焦点 ${n.tagName} ${name.slice(0, 30)}：outline ${s.outlineStyle} ${s.outlineWidth} ${s.outlineColor}，border ${s.borderTopColor}`,
        };
      });
      if (at?.seen) break;
      if (at?.wrong) wrong.push(at.wrong);
    }
    return wrong;
  }

  function dialogName([, label, tab, then]) {
    return [label, tab, then && '选了表格'].filter(Boolean).join(' ');
  }

  /** 从菜单打开对话框，点到第三项那一页，再做第四项的事。 */
  async function openFromMenu([menu, label, tab, then]) {
    await runMenu(page, menu, label);
    await sleep(500);
    if (tab) await page.locator('dialog[open]').getByRole('tab', { name: tab }).click();
    await then?.();
  }

  /** 每个对话框里的每个按钮、勾选框。openers 的各项见 {@link DIALOGS}。 */
  async function sweepDialogs(openers) {
    for (const entry of openers) {
      const where = `对话框 ${dialogName(entry)}`;
      const open = () => openFromMenu(entry);
      // 有的对话框记着上次的设置（拼版等记在 localStorage）：每一项都从同样的设置开始。否则点过的会影响后面的，
      // 比如拼版选过“每页铺满一张纸”，顺序那两个单选框下次打开就不出了
      const remembered = await page.evaluate(() => Object.entries(localStorage));
      const restore = () =>
        page.evaluate((entries) => {
          localStorage.clear();
          for (const [key, value] of entries) localStorage.setItem(key, value);
        }, remembered);
      try {
        await open();
      } catch (error) {
        rows.push({
          where,
          label: '打开',
          clicked: String(error.message).split('\n')[0],
        });
        await reset();
        continue;
      }
      const query =
        'dialog[open] button, dialog[open] summary, dialog[open] input[type=checkbox], dialog[open] input[type=radio]';
      const items = await page.evaluate(
        (query) =>
          [...document.querySelectorAll(query)]
            .filter((b) => b.offsetParent !== null)
            .map((b, i) => ({
              i,
              label: (
                b.getAttribute('aria-label') ||
                b.textContent ||
                b.closest('label')?.textContent ||
                b.title ||
                b.className
              )
                .trim()
                .slice(0, 40),
              disabled: b.disabled,
              title: b.title,
            })),
        query,
      );
      if (!items.length) rows.push({ where, label: '打开', dead: true });
      await reset();
      // 快捷键那一页一条命令一行，几百个按钮都一样：看前面的
      for (const item of items.slice(0, 40)) {
        if (item.disabled) {
          rows.push({
            where,
            label: item.label,
            disabled: true,
            title: item.title,
          });
          continue;
        }
        await restore();
        await open();
        await probe(where, item.label, async () => {
          const at = await page.evaluate(
            ([query, i]) => {
              const b = [...document.querySelectorAll(query)].filter(
                (n) => n.offsetParent !== null,
              )[i];
              if (!b) throw new Error('按钮不在了');
              b.scrollIntoView({ block: 'nearest' });
              const r = b.getBoundingClientRect();
              const on =
                ['aria-pressed', 'aria-checked', 'aria-selected'].some(
                  (name) => b.getAttribute(name) === 'true',
                ) ||
                (b.type === 'radio' && b.checked);
              return { x: r.x + r.width / 2, y: r.y + r.height / 2, on };
            },
            [query, item.i],
          );
          already = at.on;
          await page.mouse.click(at.x, at.y);
        });
        await reset();
      }
    }
  }
} catch (error) {
  failed = error;
} finally {
  writeFileSync(
    join(out, `${part.replace(':', '-')}.json`),
    JSON.stringify({ part, rows, problems, failed: failed && String(failed.stack) }, null, 1),
  );
  await browser.close().catch(() => undefined);
  running.app.kill();
  await sleep(500);
  await cleanUp(running.scratch);
  await cleanUp(work);
}
/** 再点一次没变化是对的，又不在按下、选中状态里的。 */
const SAME = [
  // 打开时就是适合页面
  '适合页面',
];
/** 灰着的菜单项、按钮要说为什么（《交互设计》10“灰着的命令”）；历史记录里现在这一步本来就点不了，不算 */
const unexplained = (row) =>
  row.disabled &&
  (mode === 'menu' || mode === 'context'
    ? !row.title
    : mode === 'buttons' &&
      row.where !== '面板 历史记录' &&
      (!row.title || row.title === row.label));
const bad = rows.filter(
  (row) =>
    row.errors ||
    row.clicked ||
    row.covered ||
    unexplained(row) ||
    (row.dead && !row.already && !SAME.includes(row.label)),
);
for (const row of bad) {
  const why = row.errors?.join('；') ?? row.clicked ?? (row.covered && `被 ${row.covered} 盖住`);
  console.log(
    `  ${row.where} | ${row.label}：${why ?? (unexplained(row) ? '灰着没写原因' : '点了没反应')}`,
  );
}
for (const problem of problems) console.log(`  ${problem}`);
console.log(
  `${part}：${rows.length} 项，${bad.length + problems.length} 个毛病${failed ? `，中断：${failed.stack}` : ''}`,
);
process.exit(failed || bad.length || problems.length ? 1 : 0);
