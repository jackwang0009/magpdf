/**
 * 导出为图片（方案 9.1）：界面还没接，直接调主进程命令 `export_images`、`cancel_job`、`export_reveal`，`job.*` 事件
 * 在页面里订阅着。存到哪里用 MAGPDF_EXPORT_OUTPUT 指定，不弹系统对话框。走一遍：
 *   三页全部导出 PNG 到文件夹（200 dpi）→ 名字、张数、像素大小、颜色、分辨率对；再导一次，原来的不动，整批加 (2)
 *   → 12 页 A4 按 600 dpi 导出，写出第一张后取消：`job.failed`（已取消），写完的图是整的，没有临时文件和空文件
 *   → `export_reveal` 一个没有的任务报错 → 单独导一页 JPEG → 只导出一个对象（透明底 PNG）→ 选中的全隐藏着时报错。
 * “打开所在文件夹”成功的那一路不在这里走：会在这台机器上弹资源管理器窗口。
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/export-images.mjs
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *
 * 结果打印成一行 JSON。导出的图写在临时目录里，跑完删掉。测试窗口不抢焦点，不动真实的鼠标键盘。
 */
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  cleanUp,
  connect,
  engineRequest,
  invokeTry,
  launchApp,
  repo,
  sleep,
  tilesSettled,
  waitFor,
} from './harness.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);

/** 按给的每页 `[宽, 高, 内容流]` 拼一份 PDF，交叉引用表按实际字节算。 */
function pdfOf(pages) {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${pages.map((_, i) => `${3 + i * 2} 0 R`).join(' ')}] /Count ${pages.length} >>`,
  ];
  for (const [i, [width, height, content]] of pages.entries()) {
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Contents ${4 + i * 2} 0 R /Resources << >> >>`,
      `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`,
    );
  }
  let out = '%PDF-1.7\n';
  const offsets = objects.map((body, index) => {
    const at = Buffer.byteLength(out);
    out += `${index + 1} 0 obj\n${body}\nendobj\n`;
    return at;
  });
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const at of offsets) out += `${String(at).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return out;
}

/** 三页 200×100 pt，中间一个 100×50 的色块（红、绿、蓝），第 1 页左下角还有一个黑方块。 */
const COLORS = [
  [255, 0, 0],
  [0, 255, 0],
  [0, 0, 255],
];
const threePages = pdfOf(
  COLORS.map((color, i) => [
    200,
    100,
    `${color.map((c) => c / 255).join(' ')} rg 50 25 100 50 re f` +
      (i === 0 ? ' 0 0 0 rg 5 5 10 10 re f' : ''),
  ]),
);
/** 12 页 A4，每页铺一些色条：600 dpi 导出一张要一会儿，来得及中途取消。 */
const bigPages = pdfOf(
  Array.from({ length: 12 }, (_, page) => [
    595,
    842,
    Array.from(
      { length: 40 },
      (_, i) => `${(i % 7) / 7} ${(page % 3) / 3} ${(i % 5) / 5} rg 30 ${20 + i * 20} 535 12 re f`,
    ).join('\n'),
  ]),
);

const scratch = mkdtempSync(join(tmpdir(), 'magpdf-e2e-'));
const three = join(scratch, '三页.pdf');
const big = join(scratch, '大.pdf');
writeFileSync(three, threePages, 'latin1');
writeFileSync(big, bigPages, 'latin1');
const folder = join(scratch, '导出');
const single = join(scratch, '单张');
mkdirSync(folder);
mkdirSync(single);
const summary = {};
let scratch2;

/** 打开的文档里标题是 `title` 的那一份：编号和各页的页编号。 */
async function docOf(page, title) {
  const opened = await invokeTry(page, 'open_documents');
  const info = opened.ok.find((doc) => doc.title === title);
  assert.ok(info, `没有打开 ${title}`);
  const snapshot = await engineRequest(page, 'doc.snapshot', { docId: info.docId });
  return { docId: info.docId, pageIds: snapshot.pages.map((entry) => entry.pageId) };
}

/** 订阅主进程发给界面的任务事件，攒在 `window.__jobs` 里。 */
function watchJobs(page) {
  return page.evaluate(() => {
    window.__jobs = [];
    const tauri = window.__TAURI_INTERNALS__;
    return tauri.invoke('plugin:event|listen', {
      event: 'engine-event',
      target: { kind: 'Any' },
      handler: tauri.transformCallback((event) => {
        if (event.payload.method.startsWith('job.')) window.__jobs.push(event.payload);
      }),
    });
  });
}

function jobEvent(page, jobId, methods) {
  return page.evaluate(
    ([jobId, methods]) =>
      window.__jobs.find((e) => methods.includes(e.method) && e.params.jobId === jobId) ?? null,
    [jobId, methods],
  );
}

/** 等任务结束，返回 `job.done` 或 `job.failed`。 */
function jobEnd(page, jobId) {
  return waitFor('任务结束', () => jobEvent(page, jobId, ['job.done', 'job.failed']), 120_000, 100);
}

async function exportImages(page, params) {
  const result = await invokeTry(page, 'export_images', {
    params: {
      hidden: [],
      only: [],
      format: 'png',
      dpi: 200,
      quality: 90,
      backdrop: true,
      ...params,
    },
  });
  assert.ok(result.ok, `export_images：${JSON.stringify(result.err)}`);
  return result.ok;
}

/** 导出并等它做完。 */
async function exported(page, params) {
  const started = await exportImages(page, params);
  const end = await jobEnd(page, started.jobId);
  assert.equal(end.method, 'job.done', JSON.stringify(end.params));
  assert.equal(end.params.kind, 'exportImages');
  assert.equal(end.params.pages, started.files);
  assert.ok(end.params.document == null, '导出不打开新文档');
  return started;
}

/** PNG 文件头：宽、高、颜色类型、每米点数；最后一块要是 IEND（写完整了）。 */
function pngInfo(path) {
  const bytes = readFileSync(path);
  assert.equal(bytes.subarray(1, 4).toString('latin1'), 'PNG', path);
  assert.equal(bytes.subarray(-8, -4).toString('latin1'), 'IEND', `${path} 没写完`);
  const phys = bytes.indexOf('pHYs', 0, 'latin1');
  return {
    width: bytes.readUInt32BE(16),
    height: bytes.readUInt32BE(20),
    colorType: bytes[25],
    perMeter: bytes.readUInt32BE(phys + 4),
  };
}

/** 用界面的浏览器解开图片，取几个点的 RGBA（点用宽、高的比例给）。 */
function pixels(page, path, points) {
  const base64 = readFileSync(path).toString('base64');
  const type = path.endsWith('.png') ? 'image/png' : 'image/jpeg';
  return page.evaluate(
    async ([base64, type, points]) => {
      const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([bytes], { type }), {
        premultiplyAlpha: 'none',
      });
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const context = canvas.getContext('2d');
      context.drawImage(bitmap, 0, 0);
      return points.map(([fx, fy]) => [
        ...context.getImageData(
          Math.floor((bitmap.width - 1) * fx),
          Math.floor((bitmap.height - 1) * fy),
          1,
          1,
        ).data,
      ]);
    },
    [base64, type, points],
  );
}
const near = (rgba, rgb, t = 8) => rgb.every((v, i) => Math.abs(rgba[i] - v) <= t);

/** 文件夹里的名字，按字符排。 */
const listing = (dir) => readdirSync(dir).sort();

async function intoFolder() {
  const { app, port } = await launchApp(appBin, [three, big], {
    scratch,
    env: { MAGPDF_EXPORT_OUTPUT: folder },
  });
  let browser;
  try {
    let page;
    ({ browser, page } = await connect(port));
    await tilesSettled(page, 1);
    await watchJobs(page);
    const doc = await docOf(page, '三页.pdf');
    const all = { docId: doc.docId, pageIds: doc.pageIds, pageNumbers: [1, 2, 3] };

    const first = await exported(page, all);
    assert.deepEqual([first.files, first.name], [3, '导出']);
    const names = ['三页-1.png', '三页-2.png', '三页-3.png'];
    assert.deepEqual(listing(folder), names);
    for (const [i, name] of names.entries()) {
      // 200×100 pt 在 200 dpi；彩色页存 RGB，pHYs 是 200 dpi
      assert.deepEqual(pngInfo(join(folder, name)), {
        width: 556,
        height: 278,
        colorType: 2,
        perMeter: 7874,
      });
      const [center, corner] = await pixels(page, join(folder, name), [
        [0.5, 0.5],
        [0.98, 0.02],
      ]);
      assert.ok(near(center, COLORS[i]), `${name} 中间是 ${center}`);
      assert.ok(near(corner, [255, 255, 255]), `${name} 角上是 ${corner}`);
    }
    const stamps = () => names.map((name) => statSync(join(folder, name)).mtimeMs);
    const before = stamps();

    const second = await exported(page, all);
    assert.deepEqual(listing(folder), [
      '三页-1 (2).png',
      '三页-1.png',
      '三页-2 (2).png',
      '三页-2.png',
      '三页-3 (2).png',
      '三页-3.png',
    ]);
    assert.deepEqual(stamps(), before, '原来的图没有动');
    assert.equal(second.files, 3);
    summary.exported = listing(folder).length;

    // 取消：写出第一张之后
    for (const name of listing(folder)) assert.ok(statSync(join(folder, name)).size > 0);
    const large = await docOf(page, '大.pdf');
    const started = await exportImages(page, {
      docId: large.docId,
      pageIds: large.pageIds,
      pageNumbers: large.pageIds.map((_, i) => i + 1),
      dpi: 600,
    });
    await waitFor('写出第一张', () => jobEvent(page, started.jobId, ['job.progress']), 60_000, 20);
    await invokeTry(page, 'cancel_job', { jobId: started.jobId });
    const end = await jobEnd(page, started.jobId);
    assert.equal(end.method, 'job.failed', JSON.stringify(end.params));
    assert.equal(end.params.cancelled, true);
    // 清理在发事件之后做，等一下
    await waitFor(
      '没有写了一半的东西',
      () =>
        listing(folder).every(
          (name) =>
            !name.endsWith('.part') &&
            (statSync(join(folder, name), { throwIfNoEntry: false })?.size ?? 1) > 0,
        ),
      10_000,
    );
    const kept = listing(folder).filter((name) => name.startsWith('大-'));
    assert.ok(kept.length >= 1 && kept.length < 12, `写完的留着：${kept}`);
    assert.equal(kept[0], '大-01.png', '页号按最大的补齐');
    for (const name of kept) {
      assert.deepEqual(
        (({ width, height }) => [width, height])(pngInfo(join(folder, name))),
        [4958, 7017],
      );
    }
    summary.keptAfterCancel = kept.length;

    // 做成了的任务之外，“打开所在文件夹”报错
    for (const jobId of [started.jobId, 999]) {
      const revealed = await invokeTry(page, 'export_reveal', { jobId });
      assert.match(revealed.err?.message ?? '', /没有这个任务/, JSON.stringify(revealed));
    }
  } finally {
    await browser?.close().catch(() => undefined);
    app.kill();
    await sleep(500);
  }
}

async function oneImage() {
  scratch2 = mkdtempSync(join(tmpdir(), 'magpdf-e2e-'));
  const { app, port } = await launchApp(appBin, [three], {
    scratch: scratch2,
    // 不带扩展名：按格式补上
    env: { MAGPDF_EXPORT_OUTPUT: join(single, '单张') },
  });
  let browser;
  try {
    let page;
    ({ browser, page } = await connect(port));
    await tilesSettled(page, 1);
    await watchJobs(page);
    const doc = await docOf(page, '三页.pdf');

    const jpeg = await exported(page, {
      docId: doc.docId,
      pageIds: [doc.pageIds[1]],
      pageNumbers: [2],
      format: 'jpeg',
    });
    assert.deepEqual([jpeg.files, jpeg.name], [1, '单张.jpg']);
    const bytes = readFileSync(join(single, '单张.jpg'));
    assert.deepEqual([...bytes.subarray(0, 4)], [0xff, 0xd8, 0xff, 0xe0]);
    assert.equal(bytes[13], 1, 'JFIF 的单位是每英寸');
    assert.equal(bytes.readUInt16BE(14), 200);
    const [green] = await pixels(page, join(single, '单张.jpg'), [[0.5, 0.5]]);
    assert.ok(near(green, COLORS[1], 16), `中间是 ${green}`);

    const objects = await engineRequest(page, 'obj.list', {
      docId: doc.docId,
      pageId: doc.pageIds[0],
    });
    const red = objects.find((object) => object.bbox && Math.abs(object.bbox[0] - 50) < 1);
    assert.ok(red, JSON.stringify(objects));
    const gone = 999_999; // 没有这个编号的对象（比如刚删掉的）
    const missing = await invokeTry(page, 'export_images', {
      params: {
        docId: doc.docId,
        pageIds: [doc.pageIds[0]],
        pageNumbers: [1],
        hidden: [],
        only: [gone],
        format: 'png',
        dpi: 200,
        quality: 90,
        backdrop: true,
      },
    });
    assert.match(missing.err?.message ?? '', /不在这一页上/, JSON.stringify(missing));
    // 选中的里面混着一个已经没有的：导出剩下的
    const only = await exported(page, {
      docId: doc.docId,
      pageIds: [doc.pageIds[0]],
      pageNumbers: [1],
      only: [red.id, gone],
    });
    assert.deepEqual([only.files, only.name], [1, '单张.png']);
    const info = pngInfo(join(single, '单张.png'));
    // 100×50 pt 的色块，四边多留 1 像素
    assert.ok(Math.abs(info.width - 280) <= 1 && Math.abs(info.height - 142) <= 1, info);
    assert.equal(info.colorType, 6, '带透明度');
    const [corner, middle] = await pixels(page, join(single, '单张.png'), [
      [0, 0],
      [0.5, 0.5],
    ]);
    assert.equal(corner[3], 0, `角上是透明的：${corner}`);
    assert.deepEqual(middle, [255, 0, 0, 255]);
    assert.deepEqual(listing(single), ['单张.jpg', '单张.png']);

    const hidden = await invokeTry(page, 'export_images', {
      params: {
        docId: doc.docId,
        pageIds: [doc.pageIds[0]],
        pageNumbers: [1],
        hidden: [red.id],
        only: [red.id],
        format: 'png',
        dpi: 200,
        quality: 90,
        backdrop: true,
      },
    });
    assert.match(hidden.err?.message ?? '', /隐藏/, JSON.stringify(hidden));
    summary.single = listing(single);
  } finally {
    await browser?.close().catch(() => undefined);
    app.kill();
    await sleep(500);
  }
}

await intoFolder();
await oneImage();
console.log(JSON.stringify(summary));
await cleanUp(scratch);
if (scratch2) await cleanUp(scratch2);
