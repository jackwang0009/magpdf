#!/usr/bin/env node
// 生成安装包里的用户手册 user-manual.html（帮助 >「用户手册」打开的那个文件）。
//
//   node scripts/generate-manual.mjs [--in <手册.md>] [--out <文件.html>]
//
// 默认读 docs/用户手册.md，写到 target/installer/user-manual.html（不入库）。图片按手册所在文件夹找，内嵌进页面。

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { imageReader, manualToHtml } from './manual-html.mjs';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const USAGE = `用法：node scripts/generate-manual.mjs [--in <手册.md>] [--out <文件.html>]
  --in <文件>   手册，默认 docs/用户手册.md
  --out <文件>  输出位置，默认 target/installer/user-manual.html`;

function options() {
  try {
    return parseArgs({ options: { in: { type: 'string' }, out: { type: 'string' } } }).values;
  } catch (error) {
    console.error(`generate-manual：${error.message}\n${USAGE}`);
    process.exit(2);
  }
}

const values = options();
const input = resolve(values.in ?? join(repo, 'docs', '用户手册.md'));
const output = resolve(values.out ?? join(repo, 'target', 'installer', 'user-manual.html'));

try {
  const html = manualToHtml(readFileSync(input, 'utf8'), {
    readImage: imageReader(dirname(input)),
  });
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, html);
  console.log(`用户手册：${output}（${Math.round(Buffer.byteLength(html) / 1024)} KB）`);
} catch (error) {
  console.error(`generate-manual：${error.message}`);
  process.exit(1);
}
