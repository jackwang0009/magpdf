/**
 * 多行原位编辑框（文字工具新建文字、改“文本”组件）的 DOM 部分：一个盖在页面上的 `<textarea>`，
 * 按内容长大、不出滚动条；平常不换行，有框的文本和框一样宽、自动换行。再配一个看不见的同字体的量具，量字宽、
 * 换行后的高和第一行的基线。放在哪里、什么时候提交是控制器的事（`canvasController.ts`）。
 */

/** 编辑框的字体：英文走 Arial（和引擎里的 Helvetica 字宽一样），中文落到后面的黑体、雅黑。 */
export const TEXT_BOX_FONT =
  'Arial, Helvetica, "Liberation Sans", SimHei, "Microsoft YaHei", sans-serif';

/** 框的边框和左右内边距（px）：文字从框左缘往里 `TEXT_BOX_INSET` 的地方起笔。 */
export const TEXT_BOX_BORDER = 1;
const PADDING = 3;
export const TEXT_BOX_INSET = TEXT_BOX_BORDER + PADDING;
/** 最长一行的右边给光标留的富余（px） */
const CARET_ROOM = 2;
/** 框里什么也没写时，字的那块地方至少有这么宽（字号的倍数） */
const MIN_CONTENT_EM = 2;
/** 零宽空格：空行放一个，量的时候空行也占一行 */
const ZERO_WIDTH_SPACE = '​';

/**
 * 引擎生成的“文本”组件，框顶在第一行基线之上多少个字号：全是 ASCII 的行用 Helvetica，框顶取大写字母的高
 * （`text_component.rs` 的 `MIN_ASCENT`，0.72）；有中文的行用黑体，字形顶比它高，Windows 自带的黑体里常用汉字
 * 的字形顶在 0.77–0.83 之间，取 0.82（量过 `simhei.ttf`）。新建文字要靠它把框的左上角放到让第一行基线对上
 * 编辑框的地方，中文行的这个数是估的，最多差 0.05 个字号。
 */
export const ENGINE_ASCENT_LATIN = 0.72;
export const ENGINE_ASCENT_CJK = 0.82;

/** 这段内容生成的“文本”组件，框顶在第一行基线之上多少个字号。第一行是空白的按 ASCII 算（引擎也一样）。 */
export function engineAscentEm(content: string): number {
  const first = content.replace(/\r\n?/g, '\n').split('\n')[0]!;
  const hasWide = [...first].some((ch) => ch.charCodeAt(0) > 0x7f);
  return hasWide && first.trim() !== '' ? ENGINE_ASCENT_CJK : ENGINE_ASCENT_LATIN;
}

/** Arial 的上升、下降（占字号的比例，hhea：1854、434，每 em 2048）。 */
const ARIAL_ASCENT = 1854 / 2048;
const ARIAL_DESCENT = 434 / 2048;

/**
 * 第一行基线离行框顶多远（CSS px），用 Arial 的度量按 Chromium 的算法估：上升、下降各取整，行高减掉两者之和的
 * 一半（向下取整）加在上面。在 Edge（WebView2）里按 8 到 64 px 的 12 个字号量过，一个不差。
 * 没有版面的环境（单元测试的 jsdom）用它；真的浏览器里直接量。
 */
export function estimateBaselineOffset(fontPx: number, linePx: number): number {
  const ascent = Math.round(ARIAL_ASCENT * fontPx);
  const descent = Math.round(ARIAL_DESCENT * fontPx);
  return Math.floor((linePx - (ascent + descent)) / 2) + ascent;
}

/** 没有版面时估一行字有多宽：ASCII 字符 0.55 em，别的 1 em。 */
function estimateWidth(line: string, fontPx: number): number {
  let em = 0;
  for (const ch of line) em += ch.charCodeAt(0) < 0x80 ? 0.55 : 1;
  return em * fontPx;
}

export interface TextBoxFormat {
  /** 字号（CSS px） */
  readonly fontPx: number;
  /** 行高（CSS px） */
  readonly linePx: number;
  readonly align: 'left' | 'center' | 'right';
  /** 选的字体的族名；不给或者是空的（“自动”）用 {@link TEXT_BOX_FONT} */
  readonly family?: string;
  readonly bold?: boolean;
  readonly italic?: boolean;
  /** 文字的颜色，`#rrggbb`；不给用界面的文字颜色 */
  readonly color?: string;
}

/** 编辑框里 `font-family` 怎么写：选了字体的话它排第一，后面是现在的后备字体（那款字体没有的字落到后备上）。 */
export function boxFontFamily(family: string | undefined): string {
  return family ? `${JSON.stringify(family)}, ${TEXT_BOX_FONT}` : TEXT_BOX_FONT;
}

/** 这个颜色算深色：深色的字放在界面深色的输入框底上看不清，编辑框换成白底（和页面一样）。 */
export function isDarkColor(color: string): boolean {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(color);
  if (!match) return false;
  const channel = (index: number) => parseInt(match[index]!, 16);
  return (0.2126 * channel(1) + 0.7152 * channel(2) + 0.0722 * channel(3)) / 255 < 0.5;
}

export class TextBoxField {
  readonly element: HTMLTextAreaElement;
  private readonly probe: HTMLDivElement;
  private format: TextBoxFormat = { fontPx: 16, linePx: 19.2, align: 'left' };
  /** 量过的基线偏移，按字体、字号和行高记着；每次移动编辑框都量一遍太费事 */
  private readonly baselines = new Map<string, number>();
  /** 有框的文本：文字区固定这么宽（CSS px），自动换行；null 是不换行、按内容定宽 */
  private readonly wrapped: boolean;

  constructor(container: HTMLElement, label: string, value: string, wrapped = false) {
    this.wrapped = wrapped;
    this.element = document.createElement('textarea');
    this.element.className = `mg-canvas-text-edit mg-canvas-text-box${wrapped ? ' mg-canvas-text-wrap' : ''}`;
    this.element.setAttribute('aria-label', label);
    this.element.setAttribute('wrap', wrapped ? 'soft' : 'off');
    this.element.spellcheck = false;
    this.element.rows = 1;
    this.element.value = value;
    this.element.style.fontFamily = TEXT_BOX_FONT;
    this.probe = document.createElement('div');
    this.probe.className = 'mg-canvas-text-probe';
    this.probe.setAttribute('aria-hidden', 'true');
    this.probe.style.fontFamily = TEXT_BOX_FONT;
    container.append(this.element, this.probe);
  }

  /** 框里现在的文字，换行统一成 `\n`。 */
  get value(): string {
    return this.element.value.replace(/\r\n?/g, '\n');
  }

  /** 字体、粗体斜体、字号、行高、对齐、颜色。换了之后要再 `fit`。 */
  setFormat(format: TextBoxFormat): void {
    this.format = format;
    const family = boxFontFamily(format.family);
    for (const target of [this.element, this.probe]) {
      target.style.fontFamily = family;
      target.style.fontWeight = format.bold ? 'bold' : 'normal';
      target.style.fontStyle = format.italic ? 'italic' : 'normal';
      target.style.fontSize = `${format.fontPx}px`;
      target.style.lineHeight = `${format.linePx}px`;
    }
    this.element.style.textAlign = format.align;
    this.element.style.color = format.color ?? '';
    this.element.classList.toggle(
      'mg-canvas-text-paper',
      format.color !== undefined && isDarkColor(format.color),
    );
  }

  /** 第一行的基线离框里文字区顶（边框之内）多少 CSS px。 */
  get baselineOffset(): number {
    const { fontPx, linePx, family, bold, italic } = this.format;
    const key = `${fontPx}|${linePx}|${family ?? ''}|${bold ? 'b' : ''}${italic ? 'i' : ''}`;
    const known = this.baselines.get(key);
    if (known !== undefined) return known;
    this.probe.textContent = 'H';
    const marker = document.createElement('span');
    marker.style.cssText = 'display:inline-block;width:0;height:0';
    this.probe.append(marker);
    const line = this.probe.getBoundingClientRect();
    const measured = marker.getBoundingClientRect().bottom - line.top;
    this.probe.replaceChildren();
    // 行高对得上才说明真的排过版（jsdom 里量出来都是 0，别的测试把 getBoundingClientRect 整个换了的话是别的值）
    const laidOut = Math.abs(line.height - linePx) <= 1 && measured > 0 && measured <= linePx * 2;
    const offset = laidOut ? measured : estimateBaselineOffset(fontPx, linePx);
    if (this.baselines.size > 64) this.baselines.clear();
    this.baselines.set(key, offset);
    return offset;
  }

  /**
   * 有框的文本：文字区正好和框一样宽（`width`，CSS px），换行由浏览器做；高是换行后的高，至少盖住框
   * （`minHeight`，限高的框、原来的字）。
   */
  fitWrapped(width: number, minHeight: number): void {
    const style = this.element.style;
    style.width = `${width + 2 * TEXT_BOX_INSET}px`;
    style.height = `${Math.max(this.wrappedHeight(width), minHeight) + 2 * TEXT_BOX_BORDER}px`;
    this.element.scrollTop = 0;
    this.element.scrollLeft = 0;
  }

  /**
   * 按内容调框的大小：高是行数乘行高，宽是最长一行的宽（空的时候也留一点），最宽到 `maxWidth`。
   * `cover` 是文字区（边框和内边距之内）至少要有多大：改已有的组件时原来的字还画在下面，框缩得比它小，
   * 内容删短以后原来的字就会从框边上露出来。
   * 内边距靠左留 3 px，靠右多留一点给光标；这样居中、靠右对齐时，字在最长一行的宽度里对齐，和引擎生成的一样。
   */
  fit(maxWidth: number, cover?: { readonly width: number; readonly height: number }): void {
    const { fontPx, linePx } = this.format;
    const lines = this.value.split('\n');
    const content = Math.max(this.widest(lines), fontPx * MIN_CONTENT_EM, cover?.width ?? 0);
    const chrome = 2 * TEXT_BOX_BORDER + 2 * PADDING + CARET_ROOM;
    const width = Math.max(chrome + fontPx, Math.min(content + chrome, maxWidth));
    const style = this.element.style;
    style.paddingRight = `${PADDING + CARET_ROOM}px`;
    style.width = `${width}px`;
    style.height = `${Math.max(lines.length * linePx, cover?.height ?? 0) + 2 * TEXT_BOX_BORDER}px`;
    // 框撑大之前浏览器为了让光标露出来，可能已经把里面的字滚走了；撑大之后滚回去
    this.element.scrollTop = 0;
    if (content + chrome <= maxWidth) this.element.scrollLeft = 0;
  }

  moveTo(left: number, top: number): void {
    this.element.style.left = `${left}px`;
    this.element.style.top = `${top}px`;
  }

  /** 聚焦。`atEnd` 为真时光标放在最后（刚打开时）；否则光标留在原来的地方。 */
  focus(atEnd = true): void {
    this.element.focus({ preventScroll: true });
    if (!atEnd) return;
    const end = this.element.value.length;
    this.element.setSelectionRange(end, end);
  }

  destroy(): void {
    this.element.remove();
    this.probe.remove();
  }

  /** 按 `width` 换行之后有多高（CSS px）。 */
  private wrappedHeight(width: number): number {
    const { linePx, fontPx } = this.format;
    const lines = this.value.split('\n');
    const probe = this.probe.style;
    probe.width = `${width}px`;
    this.probe.classList.add('mg-canvas-text-wrap');
    this.probe.textContent = lines
      .map((line) => (line === '' ? ZERO_WIDTH_SPACE : line))
      .join('\n');
    const height = this.probe.getBoundingClientRect().height;
    probe.width = '';
    this.probe.classList.remove('mg-canvas-text-wrap');
    this.probe.textContent = '';
    // 量得出才用（jsdom 里量出来是 0）
    if (height >= linePx - 1) return height;
    return lines.reduce(
      (sum, line) => sum + Math.max(1, Math.ceil(estimateWidth(line, fontPx) / width)) * linePx,
      0,
    );
  }

  /** 最长一行的宽（CSS px）。 */
  private widest(lines: readonly string[]): number {
    const { fontPx, linePx } = this.format;
    this.probe.textContent = lines
      .map((line) => (line === '' ? ZERO_WIDTH_SPACE : line))
      .join('\n');
    const box = this.probe.getBoundingClientRect();
    // 行数乘行高对得上才说明真的排过版
    if (Math.abs(box.height - lines.length * linePx) <= 1 && box.width > 0) return box.width;
    return lines.reduce((widest, line) => Math.max(widest, estimateWidth(line, fontPx)), 0);
  }
}
