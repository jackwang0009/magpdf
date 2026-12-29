/**
 * 端到端测试里现造表格：一个很小的 xlsx（一个工作表，字写在单元格里，不用共用字符串和样式），和 GBK 编码的 csv。
 * zip 只用“存储”（不压缩）。
 */
import assert from 'node:assert/strict';
import { crc32 } from 'node:zlib';

const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const PACKAGE = 'http://schemas.openxmlformats.org/package/2006';
const OFFICE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

function escape(text) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** 第几列的字母：0 → A。表格最多用到 Z。 */
function letter(index) {
  assert.ok(index < 26);
  return String.fromCharCode(65 + index);
}

/** `parts` 是 `[路径, 内容]`，按顺序写进一个不压缩的 zip。 */
function storedZip(parts) {
  const files = [];
  const directory = [];
  let offset = 0;
  for (const [name, content] of parts) {
    const data = Buffer.from(content, 'utf8');
    const path = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    // 本地文件头 30 字节：版本 2.0、不加标志、存储、时间日期 1980-01-01
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x21, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(path.length, 26);
    // 中央目录项 46 字节
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(path.length, 28);
    central.writeUInt32LE(offset, 42);
    files.push(local, path, data);
    directory.push(central, path);
    offset += local.length + path.length + data.length;
  }
  const size = directory.reduce((sum, part) => sum + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(parts.length, 8);
  end.writeUInt16LE(parts.length, 10);
  end.writeUInt32LE(size, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...files, ...directory, end]);
}

/** 一个工作表的 xlsx。`rows` 从第 1 行起，每一格是字或者数（数按数值写），空串那一格不写。 */
export function xlsx(sheet, rows) {
  const cells = rows.map((row, at) => {
    const found = row.map((value, column) => {
      const ref = `${letter(column)}${at + 1}`;
      if (value === '') return '';
      if (typeof value === 'number') return `<c r="${ref}"><v>${value}</v></c>`;
      return `<c r="${ref}" t="inlineStr"><is><t>${escape(value)}</t></is></c>`;
    });
    return `<row r="${at + 1}">${found.join('')}</row>`;
  });
  return storedZip([
    [
      '[Content_Types].xml',
      `${XML}<Types xmlns="${PACKAGE}/content-types">` +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
        '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
        '</Types>',
    ],
    [
      '_rels/.rels',
      `${XML}<Relationships xmlns="${PACKAGE}/relationships">` +
        `<Relationship Id="rId1" Type="${OFFICE}/officeDocument" Target="xl/workbook.xml"/>` +
        '</Relationships>',
    ],
    [
      'xl/workbook.xml',
      `${XML}<workbook xmlns="${MAIN}" xmlns:r="${OFFICE}">` +
        `<sheets><sheet name="${escape(sheet)}" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    ],
    [
      'xl/_rels/workbook.xml.rels',
      `${XML}<Relationships xmlns="${PACKAGE}/relationships">` +
        `<Relationship Id="rId1" Type="${OFFICE}/worksheet" Target="worksheets/sheet1.xml"/>` +
        '</Relationships>',
    ],
    [
      'xl/worksheets/sheet1.xml',
      `${XML}<worksheet xmlns="${MAIN}"><sheetData>${cells.join('')}</sheetData></worksheet>`,
    ],
  ]);
}

/** GBK 能写的字 → 两个字节。Node 只带 GBK 的解码，反过来查一遍。 */
let gbkTable = null;

function gbkBytes(char) {
  if (!gbkTable) {
    const decoder = new TextDecoder('gbk');
    gbkTable = new Map();
    for (let lead = 0x81; lead <= 0xfe; lead++) {
      for (let trail = 0x40; trail <= 0xfe; trail++) {
        const found = decoder.decode(Uint8Array.of(lead, trail));
        if ([...found].length === 1 && found !== '\ufffd' && !gbkTable.has(found)) {
          gbkTable.set(found, [lead, trail]);
        }
      }
    }
  }
  const bytes = gbkTable.get(char);
  assert.ok(bytes, `GBK 里没有 ${char}`);
  return bytes;
}

/** GBK 编码、逗号分隔的 csv（中文 Windows 的 Excel 另存 csv 就是这样）。格子里不能有逗号、引号、换行。 */
export function gbkCsv(rows) {
  const text = rows.map((row) => `${row.join(',')}\r\n`).join('');
  return Buffer.from(
    [...text].flatMap((char) =>
      char.codePointAt(0) < 0x80 ? [char.charCodeAt(0)] : gbkBytes(char),
    ),
  );
}
