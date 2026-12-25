// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TextCheck } from '../document/documentEditor';
import { substitutedSentence } from '../document/textStyle';
import { CHECK_DELAY, TextCheckHint } from './textCheckHint';

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = '';
});

/** 一个开着的单行编辑框和它的提示；每次问引擎的回调记下来，测试里决定什么时候回话。 */
function open(original = 'ABC') {
  const host = document.createElement('div');
  const input = document.createElement('input');
  input.value = original;
  Object.assign(input.style, {
    left: '10px',
    top: '20px',
    width: '80px',
    height: '18px',
    fontSize: '14px',
  });
  host.append(input);
  document.body.append(host);
  const asked: { text: string; answer: (result: TextCheck | null) => void }[] = [];
  const hint = new TextCheckHint(host, input, original, (text) => {
    return new Promise((resolve) => asked.push({ text, answer: resolve }));
  });
  hint.place({ width: 400, height: 300 });
  const type = (value: string) => {
    input.value = value;
    input.dispatchEvent(new Event('input'));
  };
  const note = () => host.querySelector<HTMLElement>('.mg-canvas-text-hint');
  const mirror = () => host.querySelector<HTMLElement>('.mg-canvas-text-mirror');
  const underlined = () =>
    [...(mirror()?.querySelectorAll('.mg-canvas-text-missing') ?? [])].map((el) => el.textContent);
  return { host, input, hint, asked, type, note, mirror, underlined };
}

/** 停手，让回话落地。 */
const pause = () => vi.advanceTimersByTimeAsync(CHECK_DELAY);

const substituted = (chars: string): TextCheck => ({ substituted: chars, font: '黑体' });

describe('单行编辑框的字体提示', () => {
  it('停手 200 ms 才问一次；提示行是 status，那句话和状态栏的一样，缺的字下面画线', async () => {
    const { asked, type, note, underlined, mirror, input } = open();
    expect(note()!.getAttribute('role')).toBe('status');
    expect(mirror()!.nextElementSibling).toBe(input);
    type('AB柒');
    await vi.advanceTimersByTimeAsync(CHECK_DELAY - 1);
    expect(asked).toEqual([]);
    type('AB柒柒');
    await pause();
    expect(asked.map((a) => a.text)).toEqual(['AB柒柒']);
    asked[0]!.answer(substituted('柒'));
    await pause();
    expect(note()!.textContent).toBe(substitutedSentence('柒', '黑体'));
    expect(note()!.textContent).toBe('字体已替换：原字体缺少“柒”字，这个字用了黑体');
    expect(underlined()).toEqual(['柒柒']);
    expect(mirror()!.textContent).toBe('AB柒柒');
    // 接着打字：线跟着现在的字，提示等下一次的回话
    type('柒AB');
    expect(underlined()).toEqual(['柒']);
    expect(note()!.textContent).toContain('柒');
  });

  it('只认最后一次问的；改回原样、清空就收掉、不问', async () => {
    const { asked, type, note } = open();
    type('AB甲');
    await pause();
    type('AB乙');
    await pause();
    asked[1]!.answer(substituted('乙'));
    await pause();
    asked[0]!.answer(substituted('甲'));
    await pause();
    expect(note()!.textContent).toContain('“乙”');
    type('ABC');
    expect(note()!.textContent).toBe('');
    await pause();
    type('');
    await pause();
    expect(asked).toHaveLength(2);
  });

  it('框关了以后回来的结果不显示，提示和那一层一起拿掉', async () => {
    const { asked, type, hint, host, note } = open();
    type('AB甲');
    await pause();
    const line = note()!;
    hint.destroy();
    asked[0]!.answer(substituted('甲'));
    await pause();
    expect(line.textContent).toBe('');
    expect(host.querySelector('.mg-canvas-text-hint, .mg-canvas-text-mirror')).toBeNull();
  });

  it('改不了时写原因、是警告样式，不画线', async () => {
    const { asked, type, note, underlined } = open();
    type('AB甲');
    await pause();
    asked[0]!.answer({ substituted: '', font: '', blocked: '这段文字从右往左排，改不了' });
    await pause();
    expect(note()!.textContent).toBe('这段文字从右往左排，改不了');
    expect(note()!.classList.contains('is-blocked')).toBe(true);
    expect(underlined()).toEqual([]);
  });

  it('输入法选字时不问，选完再问；老引擎（null）什么都不出', async () => {
    const { asked, input, type, note } = open();
    input.dispatchEvent(new Event('compositionstart'));
    type('ABqi');
    await pause();
    expect(asked).toEqual([]);
    input.value = 'AB柒';
    input.dispatchEvent(new Event('compositionend'));
    await pause();
    expect(asked.map((a) => a.text)).toEqual(['AB柒']);
    asked[0]!.answer(null);
    await pause();
    expect(note()!.textContent).toBe('');
  });

  it('跟着编辑框走：同样的位置和字号；下面放不下时提示放到上面', async () => {
    const { asked, type, note, mirror, input, hint } = open();
    expect(mirror()!.style.left).toBe('10px');
    expect(mirror()!.style.top).toBe('20px');
    expect(mirror()!.style.fontSize).toBe('14px');
    expect(note()!.style.top).toBe('42px');
    Object.defineProperty(note()!, 'offsetHeight', { value: 20 });
    input.style.top = '270px';
    hint.place({ width: 400, height: 300 });
    expect(note()!.style.top).toBe('246px');
    type('AB甲');
    await pause();
    asked[0]!.answer(substituted('甲'));
    await pause();
    expect(mirror()!.style.top).toBe('270px');
  });
});
