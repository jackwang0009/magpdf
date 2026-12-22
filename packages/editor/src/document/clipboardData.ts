/**
 * 系统剪贴板里的内容（《交互设计》2.2、7）：自己复制时放什么、粘贴时认什么。剪贴板是别的程序也能写的，里面的东西
 * 不可信：记号先核对形状、长度再用，图片只认 PNG、JPEG，大小和内容由置入图片那一套检查。
 */

/** 自己复制的东西带的类型：一段 JSON，`{token, title}`（引擎剪贴板的记号、复制时的文档名）。 */
export const CLIPBOARD_TYPE = 'application/x-magpdf-objects';

/** 记号、整段记号文字的长度上限：再长就不认 */
const TOKEN_MAX = 200;
const MARKER_MAX = 4096;
/** 在 HTML 里找记号时最多看这么多字 */
const HTML_SCAN_MAX = 1 << 16;

/** 复制时放进系统剪贴板的东西。 */
export interface ClipboardPayload {
  readonly token: string;
  /** 复制时的文档名 */
  readonly title: string;
  /** 对象里的字；空串是没有，不放纯文字 */
  readonly text: string;
}

/** 从系统剪贴板读到的、认得的东西。 */
export interface ClipboardContent {
  /** 自己复制时放的记号；不是本软件放的内容是 null */
  readonly token: string | null;
  /** PNG、JPEG 图片 */
  readonly images: readonly File[];
}

/** `copy`、`paste` 事件里的数据，这里只用这几样（测试里好造）。 */
export interface ClipboardDataLike {
  getData(type: string): string;
  setData(type: string, data: string): void;
  readonly files?: ArrayLike<File>;
}

/** 异步剪贴板里的一项（`navigator.clipboard.read()`）。 */
export interface ClipboardItemLike {
  readonly types: readonly string[];
  getType(type: string): Promise<Blob>;
}

function isImageType(type: string): boolean {
  return type === 'image/png' || type === 'image/jpeg';
}

/**
 * 记号另放一份在 `text/html` 里：菜单里的“粘贴”用 `navigator.clipboard.read()` 读系统剪贴板，读不到自定义类型。
 * 有字的话一起放进去，粘到别的软件里看到的还是这些字。
 */
export function markerHtml({ token, text }: ClipboardPayload): string {
  const shown = text
    .split('\n')
    .map((line) =>
      line.replace(/[&<>]/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : '&gt;')),
    )
    .join('<br>');
  return `<div data-magpdf-token="${encodeURIComponent(token)}">${shown}</div>`;
}

/** 写进 `copy` 事件的数据（或者别的能 `setData` 的地方）。 */
export function writeClipboardData(
  data: Pick<ClipboardDataLike, 'setData'>,
  payload: ClipboardPayload,
): void {
  const marker = JSON.stringify({ token: payload.token, title: payload.title });
  data.setData(CLIPBOARD_TYPE, marker);
  data.setData('text/html', markerHtml(payload));
  if (payload.text) data.setData('text/plain', payload.text);
}

/** `application/x-magpdf-objects` 里的记号；形状不对时是 null。 */
export function tokenFromMarker(marker: string): string | null {
  if (!marker || marker.length > MARKER_MAX) return null;
  let value: unknown;
  try {
    value = JSON.parse(marker);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const { token, title } = value as { readonly token?: unknown; readonly title?: unknown };
  return typeof token === 'string' && isToken(token) && typeof title === 'string' ? token : null;
}

/** `text/html` 里的记号（见 {@link markerHtml}）；没有、写得不对时是 null。 */
export function tokenFromHtml(html: string): string | null {
  const match = /\bdata-magpdf-token="([A-Za-z0-9\-_.!~*'()%]{1,600})"/.exec(
    html.slice(0, HTML_SCAN_MAX),
  );
  if (!match) return null;
  try {
    const token = decodeURIComponent(match[1]!);
    return isToken(token) ? token : null;
  } catch {
    return null;
  }
}

function isToken(token: string): boolean {
  return token.length > 0 && token.length <= TOKEN_MAX;
}

/** 从 `paste` 事件的数据里读认得的东西。 */
export function readClipboardData(data: ClipboardDataLike): ClipboardContent {
  return {
    token:
      tokenFromMarker(data.getData(CLIPBOARD_TYPE)) ?? tokenFromHtml(data.getData('text/html')),
    images: Array.from(data.files ?? []).filter((file) => isImageType(file.type)),
  };
}

/** 从异步剪贴板读认得的东西。图片只有 PNG（浏览器读出来时统一转的）和 JPEG。 */
export async function readClipboardItems(
  items: readonly ClipboardItemLike[],
): Promise<ClipboardContent> {
  let token: string | null = null;
  const images: File[] = [];
  for (const item of items) {
    if (token === null && item.types.includes('text/html')) {
      token = tokenFromHtml(await (await item.getType('text/html')).text());
    }
    const type = item.types.find(isImageType);
    if (type) {
      const name = type === 'image/png' ? '图片.png' : '图片.jpg';
      images.push(new File([await item.getType(type)], name, { type }));
    }
  }
  return { token, images };
}
