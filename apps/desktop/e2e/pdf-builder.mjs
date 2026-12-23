/**
 * 端到端脚本共用：拼小 PDF，可以加密（标准安全处理器：RC4-128 修订 3、AES-256 修订 6）。
 */
import { createCipheriv, createHash, randomBytes } from 'node:crypto';

/** 不限制任何权限的 `/P`。 */
export const ALL_PERMISSIONS = -4;
const PADDING = Buffer.from(
  '28BF4E5E4E758A4164004E56FFFA01082E2E00B6D0683E802F0CA9FE6453697A',
  'hex',
);

function digest(algorithm, ...parts) {
  const hash = createHash(algorithm);
  for (const part of parts) hash.update(part);
  return hash.digest();
}

const md5 = (...parts) => digest('md5', ...parts);
const xor = (key, value) => Buffer.from(Array.from(key, (byte) => byte ^ value));

function le32(number) {
  const bytes = Buffer.alloc(4);
  bytes.writeInt32LE(number);
  return bytes;
}

function rc4(key, data) {
  const s = Array.from({ length: 256 }, (_, i) => i);
  for (let i = 0, j = 0; i < 256; i++) {
    j = (j + s[i] + key[i % key.length]) & 255;
    [s[i], s[j]] = [s[j], s[i]];
  }
  const out = Buffer.alloc(data.length);
  for (let n = 0, i = 0, j = 0; n < data.length; n++) {
    i = (i + 1) & 255;
    j = (j + s[i]) & 255;
    [s[i], s[j]] = [s[j], s[i]];
    out[n] = data[n] ^ s[(s[i] + s[j]) & 255];
  }
  return out;
}

function aesCbc(key, iv, data, padding) {
  const cipher = createCipheriv(`aes-${key.length * 8}-cbc`, key, iv);
  cipher.setAutoPadding(padding);
  return Buffer.concat([cipher.update(data), cipher.final()]);
}

/** RC4-128（修订 3）：ISO 32000-1 算法 2、3、5。 */
function rc4Keys(user, owner, id, permissions) {
  const pad = (password) => Buffer.concat([password, PADDING]).subarray(0, 32);
  const repeat = (hashed) => {
    for (let i = 0; i < 50; i++) hashed = md5(hashed);
    return hashed;
  };
  const rounds = (key, data) => {
    for (let i = 0; i < 20; i++) data = rc4(xor(key, i), data);
    return data;
  };
  const o = rounds(repeat(md5(pad(owner))), pad(user));
  const key = repeat(md5(pad(user), o, le32(permissions), id));
  const u = Buffer.concat([rounds(key, md5(PADDING, id)), Buffer.alloc(16)]);
  return { key, o, u };
}

/** AES-256（修订 6）的口令散列：ISO 32000-2 算法 2.B。 */
function hardenedHash(password, salt, extra) {
  let k = digest('sha256', password, salt, extra);
  for (let round = 1; ; round++) {
    const block = Buffer.concat([password, k, extra]);
    const e = aesCbc(
      k.subarray(0, 16),
      k.subarray(16, 32),
      Buffer.concat(Array(64).fill(block)),
      false,
    );
    const sum = e.subarray(0, 16).reduce((total, byte) => total + byte, 0);
    k = digest(['sha256', 'sha384', 'sha512'][sum % 3], e);
    if (round >= 64 && e[e.length - 1] <= round - 32) return k.subarray(0, 32);
  }
}

function aes256Keys(user, owner, permissions) {
  const key = randomBytes(32);
  const zero = Buffer.alloc(16);
  const none = Buffer.alloc(0);
  const [uv, uk, ov, ok] = [randomBytes(8), randomBytes(8), randomBytes(8), randomBytes(8)];
  const u = Buffer.concat([hardenedHash(user, uv, none), uv, uk]);
  const ue = aesCbc(hardenedHash(user, uk, none), zero, key, false);
  const o = Buffer.concat([hardenedHash(owner, ov, u), ov, ok]);
  const oe = aesCbc(hardenedHash(owner, ok, u), zero, key, false);
  const block = Buffer.concat([
    le32(permissions),
    Buffer.from([255, 255, 255, 255]),
    Buffer.from('Tadb'),
    randomBytes(4),
  ]);
  const ecb = createCipheriv('aes-256-ecb', key, null);
  ecb.setAutoPadding(false);
  const perms = Buffer.concat([ecb.update(block), ecb.final()]);
  return { key, u, ue, o, oe, perms };
}

/** 一个带数据的对象：`dict` 是字典里除 `/Length` 以外的，`data` 是数据（字符串按 latin1）。 */
export const streamObject = (dict, data) => ({ dict, data: Buffer.from(data, 'latin1') });

/**
 * 按对象（从 1 号起，1 号是目录）拼一份经典交叉引用表的 PDF。对象是字符串，或者 {@link streamObject} 给的；字符串里
 * 不要有 PDF 字符串（加密时只加密流里的数据）。
 *
 * 给了 `encryption` 就加密：`handler` 是 `rc4-128` 或 `aes-256`；`user`、`owner` 是打开密码、所有者密码的字节
 * （打开密码不给就是空的，打开时不问；AES-256 按规范只用前 127 个字节）；`permissions` 是 `/P`，默认不限制。
 */
export function buildPdf(objects, encryption) {
  const hex = (bytes) => `<${bytes.toString('hex')}>`;
  const id = randomBytes(16);
  let dictionary = null;
  /** 第 `number` 号对象里的数据加密 */
  let encrypt = (_number, data) => data;
  if (encryption) {
    const {
      handler,
      user = Buffer.alloc(0),
      owner = Buffer.from('owner-secret'),
      permissions = ALL_PERMISSIONS,
    } = encryption;
    if (handler === 'rc4-128') {
      const { key, o, u } = rc4Keys(user, owner, id, permissions);
      dictionary = `<< /Filter /Standard /V 2 /R 3 /Length 128 /P ${permissions} /O ${hex(o)} /U ${hex(u)} >>`;
      encrypt = (number, data) => {
        // 对象号低字节在前 3 个字节，代号（都是 0）2 个字节
        const salt = Buffer.from([number & 255, (number >> 8) & 255, (number >> 16) & 255, 0, 0]);
        return rc4(md5(key, salt), data);
      };
    } else if (handler === 'aes-256') {
      const { key, u, ue, o, oe, perms } = aes256Keys(
        user.subarray(0, 127),
        owner.subarray(0, 127),
        permissions,
      );
      dictionary =
        '<< /Filter /Standard /V 5 /R 6 /Length 256 /CF << /StdCF << /CFM /AESV3 /Length 32 >> >> ' +
        `/StmF /StdCF /StrF /StdCF /P ${permissions} /U ${hex(u)} /O ${hex(o)} /UE ${hex(ue)} ` +
        `/OE ${hex(oe)} /Perms ${hex(perms)} >>`;
      encrypt = (_number, data) => {
        const iv = randomBytes(16);
        return Buffer.concat([iv, aesCbc(key, iv, data, true)]);
      };
    } else {
      throw new Error(`不认识的加密方式：${handler}`);
    }
  }
  const bodies = objects.map((object, index) => {
    if (typeof object === 'string') return Buffer.from(object, 'latin1');
    const data = encrypt(index + 1, object.data);
    return Buffer.concat([
      Buffer.from(`<< ${object.dict} /Length ${data.length} >>\nstream\n`, 'latin1'),
      data,
      Buffer.from('\nendstream'),
    ]);
  });
  if (dictionary) bodies.push(Buffer.from(dictionary));

  const parts = [Buffer.from('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
  let offset = parts[0].length;
  const offsets = bodies.map((body, index) => {
    const object = Buffer.concat([
      Buffer.from(`${index + 1} 0 obj\n`),
      body,
      Buffer.from('\nendobj\n'),
    ]);
    parts.push(object);
    const start = offset;
    offset += object.length;
    return start;
  });
  const encrypted = dictionary ? ` /Encrypt ${bodies.length} 0 R /ID [${hex(id)} ${hex(id)}]` : '';
  parts.push(
    Buffer.from(
      `xref\n0 ${bodies.length + 1}\n0000000000 65535 f \n` +
        offsets.map((start) => `${String(start).padStart(10, '0')} 00000 n \n`).join('') +
        `trailer\n<< /Size ${bodies.length + 1} /Root 1 0 R${encrypted} >>\n` +
        `startxref\n${offset}\n%%EOF\n`,
    ),
  );
  return Buffer.concat(parts);
}
