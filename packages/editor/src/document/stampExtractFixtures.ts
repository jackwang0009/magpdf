/**
 * 提取印章的测试图（只给测试和手工看效果用，不在包的出口里）：用固定的伪随机数画出印章（环、星、几条模拟字的横杠）
 * 或者签名，按正片叠底盖在各种纸上，同时给出“每个像素有没有章”的真值。
 * 这个文件不引用别的文件里的值（只引用类型），所以可以直接用 node 跑，在图片里看结果。
 */
import type { PixelImage, StampExtraction } from './stampExtract';

/** 伪随机数（mulberry32）：同一个种子给同一串数，测试图每次都一样。 */
export function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 标准正态分布的随机数（Box-Muller）。 */
export function gaussian(random: () => number): number {
  const u = Math.max(1e-12, random());
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * random());
}

/** 到某个形状的有向距离（像素）：里面是负的。 */
type Sdf = (x: number, y: number) => number;

function ring(cx: number, cy: number, radius: number, thickness: number): Sdf {
  return (x, y) => Math.abs(Math.hypot(x - cx, y - cy) - radius) - thickness / 2;
}

function disc(cx: number, cy: number, radius: number): Sdf {
  return (x, y) => Math.hypot(x - cx, y - cy) - radius;
}

function box(cx: number, cy: number, halfWidth: number, halfHeight: number): Sdf {
  return (x, y) => {
    const dx = Math.abs(x - cx) - halfWidth;
    const dy = Math.abs(y - cy) - halfHeight;
    return Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0);
  };
}

function polygon(points: readonly (readonly [number, number])[]): Sdf {
  return (x, y) => {
    let nearest = Infinity;
    let inside = false;
    for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
      const [ax, ay] = points[j]!;
      const [bx, by] = points[i]!;
      const ex = bx - ax;
      const ey = by - ay;
      const t = Math.max(0, Math.min(1, ((x - ax) * ex + (y - ay) * ey) / (ex * ex + ey * ey)));
      nearest = Math.min(nearest, Math.hypot(x - ax - t * ex, y - ay - t * ey));
      if (ay > y !== by > y && x < ax + ((y - ay) / (by - ay)) * ex) inside = !inside;
    }
    return inside ? -nearest : nearest;
  };
}

function star(cx: number, cy: number, outer: number, inner: number): Sdf {
  const points: [number, number][] = [];
  for (let k = 0; k < 10; k++) {
    const angle = -Math.PI / 2 + (k * Math.PI) / 5;
    const radius = k % 2 === 0 ? outer : inner;
    points.push([cx + radius * Math.cos(angle), cy + radius * Math.sin(angle)]);
  }
  return polygon(points);
}

/** 画一个方块（只扫它附近的像素）。 */
function paintBox(
  coverage: Float32Array,
  width: number,
  height: number,
  cx: number,
  cy: number,
  halfWidth: number,
  halfHeight: number,
): void {
  paint(coverage, width, height, box(cx, cy, halfWidth, halfHeight), {
    x0: cx - halfWidth - 1,
    y0: cy - halfHeight - 1,
    x1: cx + halfWidth + 1,
    y1: cy + halfHeight + 1,
  });
}

/** 画出形状：每个像素取覆盖的比例（到边界一个像素之内渐变），和已经有的取大。 */
function paint(
  coverage: Float32Array,
  width: number,
  height: number,
  shape: Sdf,
  area?: { x0: number; y0: number; x1: number; y1: number },
): void {
  const x0 = Math.max(0, Math.floor(area?.x0 ?? 0));
  const y0 = Math.max(0, Math.floor(area?.y0 ?? 0));
  const x1 = Math.min(width, Math.ceil(area?.x1 ?? width));
  const y1 = Math.min(height, Math.ceil(area?.y1 ?? height));
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const c = Math.max(0, Math.min(1, 0.5 - shape(x + 0.5, y + 0.5)));
      const i = y * width + x;
      if (c > coverage[i]!) coverage[i] = c;
    }
  }
}

/** 一枚圆章：环、中间的星、下面几条模拟字的横杠（每条分成一个个字）。`blob` 时中间是一个大实心圆（整块都是印迹）。 */
function paintSeal(
  coverage: Float32Array,
  width: number,
  height: number,
  cx: number,
  cy: number,
  radius: number,
  blob: boolean,
): void {
  const thickness = 0.09 * radius;
  paint(coverage, width, height, ring(cx, cy, radius - thickness / 2, thickness));
  if (blob) {
    paint(coverage, width, height, disc(cx, cy - 0.18 * radius, 0.3 * radius));
  } else {
    paint(coverage, width, height, star(cx, cy - 0.16 * radius, 0.46 * radius, 0.19 * radius));
  }
  const rows: readonly (readonly [number, number, number])[] = [
    [0.4, 1.0, 7],
    [0.58, 0.82, 6],
    [0.75, 0.5, 4],
  ];
  for (const [offset, span, cells] of rows) {
    const cell = (span * radius) / cells;
    for (let k = 0; k < cells; k++) {
      const x = cx + (k - (cells - 1) / 2) * cell;
      paintBox(coverage, width, height, x, cy + offset * radius, cell * 0.38, 0.055 * radius);
    }
  }
}

/** 离主体远的小星和小字（画在图的两个角上，主体的环在它们里面）：去杂点时不能被当成杂点去掉。 */
function paintSatellites(
  coverage: Float32Array,
  width: number,
  height: number,
  unit: number,
): void {
  paint(coverage, width, height, star(0.075 * width, 0.93 * height, 14 * unit, 5.6 * unit));
  paint(coverage, width, height, star(0.925 * width, 0.07 * height, 11 * unit, 4.4 * unit));
  paintBox(coverage, width, height, 0.07 * width, 0.07 * height, 4.5 * unit, 4.5 * unit);
  paintBox(coverage, width, height, 0.93 * width, 0.93 * height, 4 * unit, 5 * unit);
}

/** 一段签名：几圈曲线加一条下划线，笔画有粗细变化。 */
function paintSignature(coverage: Float32Array, width: number, height: number): void {
  const points: { x: number; y: number; half: number }[] = [];
  const steps = 700;
  for (let k = 0; k <= steps; k++) {
    const t = k / steps;
    points.push({
      x: width * (0.1 + 0.8 * t + 0.045 * Math.sin(2 * Math.PI * 9 * t)),
      y:
        height *
        (0.45 +
          0.17 * Math.sin(2 * Math.PI * 3 * t + 0.6) * (1 - 0.4 * t) +
          0.1 * Math.sin(2 * Math.PI * 13 * t) * t),
      half: width * 0.0045 * (1 + 0.45 * Math.sin(2 * Math.PI * 5 * t)),
    });
  }
  for (let k = 0; k <= 80; k++) {
    const t = k / 80;
    points.push({
      x: width * (0.14 + 0.72 * t),
      y: height * (0.78 - 0.05 * t + 0.015 * Math.sin(Math.PI * t)),
      half: width * 0.003,
    });
  }
  for (let k = 0; k + 1 < points.length; k++) {
    const a = points[k]!;
    const b = points[k + 1]!;
    // 下划线和签名是两段，中间不连
    if (k === steps) continue;
    const pad = Math.max(a.half, b.half) + 1;
    const ex = b.x - a.x;
    const ey = b.y - a.y;
    const length2 = ex * ex + ey * ey;
    const half = (a.half + b.half) / 2;
    paint(
      coverage,
      width,
      height,
      (x, y) => {
        const t =
          length2 === 0 ? 0 : Math.max(0, Math.min(1, ((x - a.x) * ex + (y - a.y) * ey) / length2));
        return Math.hypot(x - a.x - t * ex, y - a.y - t * ey) - half;
      },
      {
        x0: Math.min(a.x, b.x) - pad,
        y0: Math.min(a.y, b.y) - pad,
        x1: Math.max(a.x, b.x) + pad,
        y1: Math.max(a.y, b.y) + pad,
      },
    );
  }
}

/** 一块模拟的文字：一行行的字，每个字是两三笔，行尾之前排满。 */
function paintText(
  coverage: Float32Array,
  width: number,
  height: number,
  area: { x0: number; y0: number; x1: number; y1: number },
  lineGap: number,
  charSize: number,
  random: () => number,
): void {
  for (let y = area.y0; y + charSize <= area.y1; y += lineGap) {
    let x = area.x0 + random() * charSize;
    while (x + charSize <= area.x1) {
      const strokes = 2 + Math.floor(random() * 2);
      for (let s = 0; s < strokes; s++) {
        const horizontal = random() < 0.4;
        const bx = x + random() * charSize * 0.5 + charSize * 0.25;
        const by = y + random() * charSize * 0.5 + charSize * 0.25;
        if (horizontal) paintBox(coverage, width, height, bx, by, charSize * 0.38, charSize * 0.07);
        else paintBox(coverage, width, height, bx, by, charSize * 0.07, charSize * 0.4);
      }
      x += charSize * (random() < 0.15 ? 1.6 : 1.1);
    }
  }
}

export type PaperKind = 'white' | 'dusk';
export type InkKind = 'red' | 'blue' | 'black';

/** 各种印泥、墨水的颜色（盖在白纸上看到的颜色，0–1）。 */
export const INK_COLORS: Readonly<Record<InkKind, readonly [number, number, number]>> = {
  red: [0.82, 0.1, 0.12],
  blue: [0.16, 0.3, 0.78],
  black: [0.08, 0.08, 0.1],
};

export interface SceneOptions {
  readonly width?: number;
  readonly height?: number;
  /** 画什么：圆章、整块实心的圆章（中间一个大实心圆）、签名 */
  readonly shape?: 'seal' | 'solid' | 'signature';
  readonly ink: InkKind;
  readonly paper: PaperKind;
  /** 印泥的浓度 0–1，默认 1 */
  readonly density?: number;
  /** 纸上有黑字（压在章下面的、章外面的都有） */
  readonly blackText?: boolean;
  /** 章的右边有蓝字 */
  readonly blueText?: boolean;
  /** 图的四个角上有离章很远的小星、小字（章和它们同色同浓） */
  readonly satellites?: boolean;
  /** 每个通道的噪点标准差（0–255 的单位），有的话还撒一些杂点 */
  readonly noise?: number;
  /** 镜头模糊：高斯模糊的标准差（像素），默认不模糊 */
  readonly blur?: number;
  /** 纸上有一块阴影：`soft` 渐变得很宽，`hard` 边很锐；亮的一边不动，暗的一边暗四成 */
  readonly shadow?: 'soft' | 'hard';
  readonly seed?: number;
}

export interface Scene {
  readonly photo: PixelImage;
  readonly width: number;
  readonly height: number;
  /** 章盖住每个像素的比例（0–1，边缘渐变），含离得远的小星、小字 */
  readonly stamp: Float32Array;
  /** 其中离得远的小星、小字盖住每个像素的比例 */
  readonly satellite: Float32Array;
  /** 黑字、蓝字盖住每个像素的比例 */
  readonly blackText: Float32Array;
  readonly blueText: Float32Array;
  /** 同一枚章盖在没有噪点的白纸上、没有别的字的样子（不透明的 RGBA） */
  readonly ideal: Uint8ClampedArray;
  readonly inkColor: readonly [number, number, number];
  /** 离章多少个像素以内算“边”（有模糊时更宽），打分时不要求有也不要求没有 */
  readonly edgeBand: number;
}

/** 纸的颜色：白的，或者灰黄的、从左到右越来越暗。 */
function paperColor(kind: PaperKind, x: number, width: number): [number, number, number] {
  if (kind === 'white') return [255, 255, 255];
  const brightness = 1 - 0.42 * (x / Math.max(1, width - 1));
  return [236 * brightness, 217 * brightness, 180 * brightness];
}

/** 阴影的深浅（0–1）：沿对角线从亮到暗，`soft` 的过渡带宽（占对角线的比例）是 `hard` 的十几倍。 */
function shadowAt(kind: 'soft' | 'hard', t: number): number {
  const from = kind === 'soft' ? 0.35 : 0.5;
  const width = kind === 'soft' ? 0.3 : 0.015;
  const k = Math.max(0, Math.min(1, (t - from) / width));
  return k * k * (3 - 2 * k);
}

/** 三通道交错的浮点图做高斯模糊（可分离，边上取边缘的值）。 */
function blurPlane(plane: Float32Array, width: number, height: number, sigma: number): void {
  const radius = Math.ceil(3 * sigma);
  const kernel = new Float32Array(2 * radius + 1);
  let total = 0;
  for (let k = -radius; k <= radius; k++) {
    kernel[k + radius] = Math.exp(-(k * k) / (2 * sigma * sigma));
    total += kernel[k + radius]!;
  }
  for (let k = 0; k < kernel.length; k++) kernel[k]! /= total;
  const temp = new Float32Array(plane.length);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      for (let c = 0; c < 3; c++) {
        let sum = 0;
        for (let k = -radius; k <= radius; k++) {
          const xx = Math.max(0, Math.min(width - 1, x + k));
          sum += kernel[k + radius]! * plane[(y * width + xx) * 3 + c]!;
        }
        temp[(y * width + x) * 3 + c] = sum;
      }
    }
  }
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      for (let c = 0; c < 3; c++) {
        let sum = 0;
        for (let k = -radius; k <= radius; k++) {
          const yy = Math.max(0, Math.min(height - 1, y + k));
          sum += kernel[k + radius]! * temp[(yy * width + x) * 3 + c]!;
        }
        plane[(y * width + x) * 3 + c] = sum;
      }
    }
  }
}

/** 灰尘、小污点：几十个半径 1–2.5 像素的小圆点，深浅、颜色各不相同（有的偏红）。 */
function paintDust(plane: Float32Array, width: number, height: number, random: () => number): void {
  for (let n = 0; n < 60; n++) {
    const cx = random() * width;
    const cy = random() * height;
    const radius = 1 + random() * 1.5;
    const tint: [number, number, number] =
      n % 4 === 0 ? [150, 40, 40] : n % 4 === 1 ? [90, 70, 50] : [70, 70, 70];
    const y1 = Math.min(height, Math.ceil(cy + radius + 1));
    const x1 = Math.min(width, Math.ceil(cx + radius + 1));
    for (let y = Math.max(0, Math.floor(cy - radius - 1)); y < y1; y++) {
      for (let x = Math.max(0, Math.floor(cx - radius - 1)); x < x1; x++) {
        const a =
          0.85 * Math.max(0, Math.min(1, 0.5 - (Math.hypot(x + 0.5 - cx, y + 0.5 - cy) - radius)));
        if (a === 0) continue;
        for (let c = 0; c < 3; c++) {
          const i = (y * width + x) * 3 + c;
          plane[i] = plane[i]! * (1 - a) + tint[c]! * a;
        }
      }
    }
  }
}

/** 画一张照片：纸、黑字、章（正片叠底）、阴影、模糊、噪点。 */
export function buildScene(options: SceneOptions): Scene {
  const width = options.width ?? 480;
  const height = options.height ?? 480;
  const random = seeded(options.seed ?? 7);
  const count = width * height;
  const stamp = new Float32Array(count);
  const blackText = new Float32Array(count);
  const blueText = new Float32Array(count);
  const shape = options.shape ?? 'seal';
  // 章占左边的正方形（旁边有蓝字时右边留给蓝字），比章大一点
  const side = options.blueText ? Math.min(height, width * 0.72) : Math.min(width, height);
  // 字的大小随图的大小走（480 像素的图上一个字 22 像素）
  const unit = Math.min(width, height) / 480;
  const satellite = new Float32Array(count);
  if (shape === 'signature') paintSignature(stamp, width, height);
  else paintSeal(stamp, width, height, side / 2, height / 2, side * 0.45, shape === 'solid');
  if (options.satellites) {
    paintSatellites(satellite, width, height, unit);
    for (let p = 0; p < count; p++) if (satellite[p]! > stamp[p]!) stamp[p] = satellite[p]!;
  }
  if (options.blackText) {
    const area = { x0: 6 * unit, y0: 14 * unit, x1: width - 6 * unit, y1: height - 10 * unit };
    paintText(blackText, width, height, area, 36 * unit, 22 * unit, random);
  }
  if (options.blueText) {
    const area = {
      x0: side + 10 * unit,
      y0: height * 0.25,
      x1: width - 8 * unit,
      y1: height * 0.75,
    };
    paintText(blueText, width, height, area, 34 * unit, 22 * unit, random);
  }

  const density = options.density ?? 1;
  const ink = INK_COLORS[options.ink];
  const textInk = 0.1;
  const blue = INK_COLORS.blue;
  const ideal = new Uint8ClampedArray(count * 4);
  // 先算没有噪点的样子（浮点），再模糊，再加噪点和灰尘
  const plane = new Float32Array(count * 3);
  const shadow = options.shadow;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = y * width + x;
      const paper = paperColor(options.paper, x, width);
      const s = stamp[p]! * density;
      const k = blackText[p]!;
      const b = blueText[p]!;
      const lit = shadow ? 1 - 0.4 * shadowAt(shadow, (x + y) / (width + height)) : 1;
      for (let c = 0; c < 3; c++) {
        const factor = (1 - s * (1 - ink[c]!)) * (1 - k * (1 - textInk)) * (1 - b * (1 - blue[c]!));
        plane[p * 3 + c] = paper[c]! * factor * lit;
        ideal[p * 4 + c] = 255 * (1 - s * (1 - ink[c]!));
      }
      ideal[p * 4 + 3] = 255;
    }
  }
  const blur = options.blur ?? 0;
  if (blur > 0) blurPlane(plane, width, height, blur);
  const noise = options.noise ?? 0;
  if (noise > 0) {
    for (let i = 0; i < plane.length; i++) plane[i]! += noise * gaussian(random);
    paintDust(plane, width, height, random);
  }
  const photo = new Uint8ClampedArray(count * 4);
  for (let p = 0; p < count; p++) {
    photo[p * 4] = plane[p * 3]!;
    photo[p * 4 + 1] = plane[p * 3 + 1]!;
    photo[p * 4 + 2] = plane[p * 3 + 2]!;
    photo[p * 4 + 3] = 255;
  }
  return {
    photo: { data: photo, width, height },
    width,
    height,
    stamp,
    satellite,
    blackText,
    blueText,
    ideal,
    edgeBand: 2 + Math.ceil(2 * blur),
    // 盖得满满的像素在白纸上看起来的颜色（淡的章比印泥的颜色浅）
    inkColor: [
      255 * (1 - density * (1 - ink[0])),
      255 * (1 - density * (1 - ink[1])),
      255 * (1 - density * (1 - ink[2])),
    ],
  };
}

export interface SceneMeasure {
  /** 该有章的地方（章盖得满满的、没有黑字压着）里，留下的（不透明度 ≥ 0.5）比例 */
  readonly kept: number;
  /** 不该有章的地方（离章 2 个像素以外）里，出现了（不透明度 > 0.1）的比例 */
  readonly leftover: number;
  /** 离得远的小星、小字（盖得满满的、没有字压着的像素）里，留下的（不透明度 ≥ 0.5）比例；没有时是 1 */
  readonly satelliteKept: number;
  /** 黑字（章外面的）里，留下痕迹（不透明度 > 0.1）的比例；没有黑字时是 0 */
  readonly textTrace: number;
  /** 蓝字里，留下痕迹的比例；没有蓝字时是 0 */
  readonly blueTrace: number;
  /** 盖在白纸上和 `ideal` 的平均绝对差（0–255），只算章盖住的像素（含渐变的边） */
  readonly error: number;
  /** 渐变的边上，盖在白纸上比 `ideal` 亮（正）或暗（负）多少（亮度，0–255 的平均）：发白、发黑的偏差 */
  readonly edgeBias: number;
  /** 不透明度 ≥ 0.98 的像素的颜色，每个通道的平均值和章的颜色相差多少（最大的一个通道） */
  readonly colorError: number;
  /** 提取出来的像素的不透明度铺回原图大小之后，有不透明度的像素数 */
  readonly inked: number;
}

/** 把提取结果的不透明度和颜色铺回原图的大小（范围外是透明的）。 */
export function unfold(
  result: StampExtraction | null,
  width: number,
  height: number,
): Uint8ClampedArray {
  const full = new Uint8ClampedArray(width * height * 4);
  if (!result) return full;
  const { bounds } = result;
  for (let y = 0; y < bounds.height; y++) {
    for (let x = 0; x < bounds.width; x++) {
      const from = (y * bounds.width + x) * 4;
      const to = ((bounds.y + y) * width + bounds.x + x) * 4;
      for (let c = 0; c < 4; c++) full[to + c] = result.data[from + c]!;
    }
  }
  return full;
}

/** 把 `mask`（非零的像素）向四周扩 `radius` 个像素（方形）。横竖各扫一遍，比逐个像素往外铺快得多。 */
function grow(mask: Uint8Array, width: number, height: number, radius: number): Uint8Array {
  const across = new Uint8Array(width * height);
  const out = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!mask[y * width + x]) continue;
      for (let dx = Math.max(0, x - radius); dx <= Math.min(width - 1, x + radius); dx++) {
        across[y * width + dx] = 1;
      }
    }
  }
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!across[y * width + x]) continue;
      for (let dy = Math.max(0, y - radius); dy <= Math.min(height - 1, y + radius); dy++) {
        out[dy * width + x] = 1;
      }
    }
  }
  return out;
}

/** 按章的几何覆盖和黑字、蓝字的位置，给提取结果打分（见 {@link SceneMeasure}）。 */
export function measureScene(scene: Scene, result: StampExtraction | null): SceneMeasure {
  const { width, height, stamp, satellite, blackText, blueText, ideal, edgeBand } = scene;
  const count = width * height;
  const full = unfold(result, width, height);
  // 离章几个像素以内的算“边”，不要求有也不要求没有；黑字（含边）盖住的地方不比外观
  const stampMask = new Uint8Array(count);
  const textMask = new Uint8Array(count);
  for (let p = 0; p < count; p++) {
    stampMask[p] = stamp[p]! > 0.02 ? 1 : 0;
    textMask[p] = blackText[p]! > 0.02 || blueText[p]! > 0.02 ? 1 : 0;
  }
  const near = grow(stampMask, width, height, edgeBand);
  const nearText = grow(textMask, width, height, edgeBand);
  let should = 0;
  let shouldKept = 0;
  let satellitePixels = 0;
  let satelliteKept = 0;
  let shouldNot = 0;
  let shownWrongly = 0;
  let textPixels = 0;
  let textTraces = 0;
  let bluePixels = 0;
  let blueTraces = 0;
  let errorSum = 0;
  let errorCount = 0;
  let edgeSum = 0;
  let edgeCount = 0;
  const colorSum = [0, 0, 0];
  let colorCount = 0;
  let inked = 0;
  for (let p = 0; p < count; p++) {
    const alpha = full[p * 4 + 3]!;
    if (alpha > 0) inked++;
    if (stamp[p]! >= 0.05 && !nearText[p]) {
      // 盖在白纸上，和 `ideal` 比
      let sum = 0;
      let composedLuma = 0;
      let idealLuma = 0;
      const weights = [0.299, 0.587, 0.114];
      for (let c = 0; c < 3; c++) {
        const composed = (full[p * 4 + c]! * alpha + 255 * (255 - alpha)) / 255;
        sum += Math.abs(composed - ideal[p * 4 + c]!);
        composedLuma += weights[c]! * composed;
        idealLuma += weights[c]! * ideal[p * 4 + c]!;
      }
      errorSum += sum / 3;
      errorCount++;
      if (stamp[p]! < 0.95) {
        edgeSum += composedLuma - idealLuma;
        edgeCount++;
      }
    }
    if (alpha >= 250) {
      for (let c = 0; c < 3; c++) colorSum[c]! += full[p * 4 + c]!;
      colorCount++;
    }
    if (stamp[p]! >= 0.95 && blackText[p]! < 0.02 && blueText[p]! < 0.02) {
      should++;
      if (alpha >= 128) shouldKept++;
      if (satellite[p]! >= 0.95) {
        satellitePixels++;
        if (alpha >= 128) satelliteKept++;
      }
    } else if (!near[p]) {
      shouldNot++;
      if (alpha > 25) shownWrongly++;
    }
    if (!near[p] && blackText[p]! >= 0.5) {
      textPixels++;
      if (alpha > 25) textTraces++;
    }
    if (!near[p] && blueText[p]! >= 0.5) {
      bluePixels++;
      if (alpha > 25) blueTraces++;
    }
  }
  const ink = scene.inkColor;
  return {
    kept: should === 0 ? 1 : shouldKept / should,
    satelliteKept: satellitePixels === 0 ? 1 : satelliteKept / satellitePixels,
    leftover: shouldNot === 0 ? 0 : shownWrongly / shouldNot,
    textTrace: textPixels === 0 ? 0 : textTraces / textPixels,
    blueTrace: bluePixels === 0 ? 0 : blueTraces / bluePixels,
    error: errorCount === 0 ? 0 : errorSum / errorCount,
    edgeBias: edgeCount === 0 ? 0 : edgeSum / edgeCount,
    colorError:
      colorCount === 0
        ? 255
        : Math.max(...colorSum.map((sum, c) => Math.abs(sum / colorCount - ink[c]!))),
    inked,
  };
}

const u16 = (value: number): number[] => [(value >> 8) & 0xff, value & 0xff];
const u32 = (value: number): number[] => [...u16(value >>> 16), ...u16(value)];
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const PNG_IHDR = [0x49, 0x48, 0x44, 0x52];
/** JPEG：开头的 SOI，接着一段长度 4 的 APP0。 */
const JPEG_START = [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00];
/** JPEG：SOF0 段的开头（长度 11、8 位精度），后面是高、宽。 */
const JPEG_SOF0 = [0xff, 0xc0, 0x00, 0x0b, 0x08];
const JPEG_COMPONENTS = [0x01, 0x01, 0x11, 0x00];

/** 只有文件头的 PNG（够读出宽高）：测文件头检查、大小限制用，解码是解不了的。 */
export function pngHeader(width: number, height: number): Uint8Array<ArrayBuffer> {
  return Uint8Array.from([
    ...PNG_SIGNATURE,
    ...u32(13),
    ...PNG_IHDR,
    ...u32(width),
    ...u32(height),
  ]);
}

/** 只有文件头的 JPEG（先高后宽）。 */
export function jpegHeader(width: number, height: number): Uint8Array<ArrayBuffer> {
  return Uint8Array.from([
    ...JPEG_START,
    ...JPEG_SOF0,
    ...u16(height),
    ...u16(width),
    ...JPEG_COMPONENTS,
  ]);
}
