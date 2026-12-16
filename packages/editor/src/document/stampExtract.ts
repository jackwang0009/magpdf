/**
 * 提取印章（方案 11.6）：从照片、扫描图或页面截图里把印章（或签名）的印迹分出来，去掉纸张背景和压在下面的文字，
 * 得到透明背景的像素。纯函数：输入输出都是 RGBA 像素数组，只用类型化数组，不碰 DOM，循环里不分配对象。
 * 拖滑块时要马上重算，所以分成两步，重算时第一步的结果可以重用：
 *
 * 1. {@link flattenIllumination} 抹平光照：图分成小块，每块每个通道取偏亮的分位数当纸的颜色，双线性插值成整张的
 *    背景，像素除以背景，纸就成了白的。小块里全是印迹（没有纸）的，颜色和别的块对不上，用邻块的补。
 * 2. {@link extractStamp} 按颜色算每个像素有多少印迹，按强度滑块定门槛，去杂点，上色，裁边。
 *
 * 印迹的算法是按“印泥盖在白纸上是正片叠底”来的：红印泥红通道高、绿蓝低，黑字三个通道都低，所以“红比绿、蓝高多少”
 * 能把红印迹分出来，黑字和灰底算出来接近 0（压在黑字上的红也跟着去掉，留下字的缺口，不补）。
 */

/** RGBA 像素，每个通道 0–255，行从上到下。 */
export interface PixelImage {
  readonly data: Uint8ClampedArray;
  readonly width: number;
  readonly height: number;
}

/** 分离哪一种颜色的印迹。 */
export type StampInk = 'red' | 'blue' | 'black';
export type StampInkChoice = 'auto' | StampInk;
/** `solid`：统一颜色（这枚章浓的印迹的中位颜色，深浅由不透明度表示）；`original`：保留原色（除掉纸的影响之后的颜色）。 */
export type StampColorMode = 'solid' | 'original';

export interface StampExtractOptions {
  /** 印迹的颜色；`auto` 时在框里数红、蓝有色像素，多的那个，都很少就是黑 */
  readonly ink: StampInkChoice;
  /** 强度 0–100：越大留得越多（浅的印迹也留） */
  readonly strength: number;
  /** 去杂点：太小的连通域去掉 */
  readonly despeckle: boolean;
  readonly colorMode: StampColorMode;
}

export const DEFAULT_STAMP_EXTRACT_OPTIONS: StampExtractOptions = {
  ink: 'auto',
  strength: 50,
  despeckle: true,
  colorMode: 'solid',
};

export interface StampBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** 提取的结果：透明背景、裁过边的像素，和裁出来的范围（在输入图里的位置）。 */
export interface StampExtraction extends PixelImage {
  readonly data: Uint8ClampedArray<ArrayBuffer>;
  readonly bounds: StampBounds;
  /** 实际分离的颜色：选“自动”时是认出来的那一种 */
  readonly ink: StampInk;
}

/** 某一种颜色的印迹强度图，用到才算。 */
interface InkMap {
  /** 每个像素的强度 0–255 */
  readonly measure: Uint8Array<ArrayBuffer>;
  /** 强度的直方图 */
  readonly histogram: Uint32Array<ArrayBuffer>;
  /** 强度够高、一眼看得出是这种颜色的像素数（自动选颜色用） */
  readonly strong: number;
  /** 这枚章最浓的印迹的强度（高分位数，0–255 的单位）：按它归一 */
  readonly ref: number;
  /** 噪点的上沿（0–255 的单位）：强度低于它的一律不算印迹 */
  readonly floor: number;
}

/** 抹平光照之后的图，和后面各步重算时可以重用的东西。 */
export interface FlatImage {
  readonly width: number;
  readonly height: number;
  /** 纸被抹成白色之后的像素（RGBA，A 恒为 255） */
  readonly rgb: Uint8ClampedArray<ArrayBuffer>;
  /** 估出来的噪点（相邻像素之差的中位数换算成每个通道的标准差，0–255 的单位） */
  readonly noise: number;
  /** 各颜色的印迹强度图，用到才算 */
  readonly maps: Map<StampInk, InkMap>;
}

// ---------- 抹平光照 ----------

/** 图的短边分成这么多块（块的边长再限制在 16–96 像素）。 */
const BLOCKS_ACROSS = 16;
const BLOCK_MIN = 16;
const BLOCK_MAX = 96;
/** 每块取这个分位数当纸的颜色：块里有一成半以上是纸就取得到纸，又不被少数偏亮的噪点带偏。 */
const PAPER_QUANTILE = 0.85;
/**
 * 判断一块是不是纸：它的红绿比、蓝绿比和全图纸的差不能超过这个比例（取对数）。
 * 取得太宽，淡红的印迹（浓度两成、红绿比只差 16%）和盖满印迹的块会被当成纸，章就被“抹平”掉了。
 */
const PAPER_CHROMA_TOLERANCE = 0.1;
/** 判断一块是不是纸：亮度不能比附近（3 块以内）最亮的纸块暗这么多（深色的大块印迹、黑块）。 */
const PAPER_LUMA_RATIO = 0.6;
const PAPER_LUMA_RADIUS = 3;

interface PaperGrid {
  readonly cols: number;
  readonly rows: number;
  /** 每块中心的横、纵坐标（像素，从 0 数） */
  readonly cx: Float32Array<ArrayBuffer>;
  readonly cy: Float32Array<ArrayBuffer>;
  /** 每块三个通道的增益（把纸的颜色除成 255 要乘的数），按 (行 × cols + 列) × 3 + 通道排 */
  readonly gain: Float32Array<ArrayBuffer>;
}

function blockSize(width: number, height: number): number {
  const size = Math.round(Math.min(width, height) / BLOCKS_ACROSS);
  return Math.max(BLOCK_MIN, Math.min(BLOCK_MAX, size));
}

/** 每块每个通道偏亮的分位数，当作那一块纸的颜色（还没有判断这一块里有没有纸）。 */
function paperCandidates(data: Uint8ClampedArray, width: number, height: number) {
  const size = blockSize(width, height);
  const cols = Math.ceil(width / size);
  const rows = Math.ceil(height / size);
  // 块大的时候隔一个像素取一个，够准了，少算三分之二
  const step = size >= 32 ? 2 : 1;
  const candidates = new Float32Array(cols * rows * 3);
  const cx = new Float32Array(cols);
  const cy = new Float32Array(rows);
  const histogram = new Uint32Array(768);
  for (let by = 0; by < rows; by++) {
    const y0 = by * size;
    const y1 = Math.min(height, y0 + size);
    cy[by] = (y0 + y1 - 1) / 2;
    for (let bx = 0; bx < cols; bx++) {
      const x0 = bx * size;
      const x1 = Math.min(width, x0 + size);
      if (by === 0) cx[bx] = (x0 + x1 - 1) / 2;
      histogram.fill(0);
      let samples = 0;
      for (let y = y0; y < y1; y += step) {
        let i = (y * width + x0) * 4;
        for (let x = x0; x < x1; x += step) {
          histogram[data[i]!]!++;
          histogram[256 + data[i + 1]!]!++;
          histogram[512 + data[i + 2]!]!++;
          i += 4 * step;
          samples++;
        }
      }
      const target = samples * PAPER_QUANTILE;
      for (let channel = 0; channel < 3; channel++) {
        let cumulative = 0;
        let value = 0;
        for (; value < 255; value++) {
          cumulative += histogram[channel * 256 + value]!;
          if (cumulative >= target) break;
        }
        candidates[(by * cols + bx) * 3 + channel] = value;
      }
    }
  }
  return { cols, rows, cx, cy, candidates };
}

function median(values: number[]): number {
  values.sort((a, b) => a - b);
  return values[values.length >> 1] ?? 1;
}

/**
 * 哪些块里有纸。印迹盖满的块（大块的星、实心的字）取到的“纸”其实是印泥的颜色，除过之后印迹就没了，要认出来用邻块补：
 * 红蓝印泥的块，颜色的比例（红比绿、蓝比绿）和纸对不上；黑的块和纸一个比例，只能看比附近的纸块暗得多不多。
 * 对不上的块太多（超过一半）时说明判断不了，全当纸。
 */
function paperBlocks(
  candidates: Float32Array,
  cols: number,
  rows: number,
): Uint8Array<ArrayBuffer> {
  const count = cols * rows;
  const paper = new Uint8Array(count).fill(1);
  if (count < 4) return paper;
  const luma = new Float32Array(count);
  const redOverGreen = new Float32Array(count);
  const blueOverGreen = new Float32Array(count);
  for (let b = 0; b < count; b++) {
    const r = candidates[b * 3]!;
    const g = Math.max(1, candidates[b * 3 + 1]!);
    const bl = candidates[b * 3 + 2]!;
    luma[b] = 0.299 * r + 0.587 * g + 0.114 * bl;
    redOverGreen[b] = r / g;
    blueOverGreen[b] = bl / g;
  }
  // 纸的颜色比例：取最亮的三成块的中位数（印迹总比纸暗）
  const order = Array.from(luma.keys()).sort((a, b) => luma[b]! - luma[a]!);
  const brightest = order.slice(0, Math.max(1, Math.ceil(count * 0.3)));
  const redRef = median(brightest.map((b) => redOverGreen[b]!));
  const blueRef = median(brightest.map((b) => blueOverGreen[b]!));
  const similar = new Uint8Array(count);
  for (let b = 0; b < count; b++) {
    const redOff = Math.abs(Math.log(Math.max(1e-3, redOverGreen[b]!) / redRef));
    const blueOff = Math.abs(Math.log(Math.max(1e-3, blueOverGreen[b]!) / blueRef));
    similar[b] = redOff <= PAPER_CHROMA_TOLERANCE && blueOff <= PAPER_CHROMA_TOLERANCE ? 1 : 0;
  }
  let invalid = 0;
  for (let by = 0; by < rows; by++) {
    for (let bx = 0; bx < cols; bx++) {
      const b = by * cols + bx;
      if (!similar[b]) {
        paper[b] = 0;
        invalid++;
        continue;
      }
      let nearest = 0;
      for (
        let y = Math.max(0, by - PAPER_LUMA_RADIUS);
        y <= by + PAPER_LUMA_RADIUS && y < rows;
        y++
      ) {
        for (
          let x = Math.max(0, bx - PAPER_LUMA_RADIUS);
          x <= bx + PAPER_LUMA_RADIUS && x < cols;
          x++
        ) {
          const other = y * cols + x;
          if (similar[other] && luma[other]! > nearest) nearest = luma[other]!;
        }
      }
      if (luma[b]! < nearest * PAPER_LUMA_RATIO) {
        paper[b] = 0;
        invalid++;
      }
    }
  }
  return invalid * 2 > count ? new Uint8Array(count).fill(1) : paper;
}

/** 没有纸的块用邻块补：从有纸的块往外，一圈一圈取已知的邻块（8 邻）的平均。 */
function fillBlocks(
  candidates: Float32Array,
  paper: Uint8Array,
  cols: number,
  rows: number,
): Float32Array<ArrayBuffer> {
  const values = Float32Array.from(candidates);
  const known = Uint8Array.from(paper);
  const added: number[] = [];
  for (;;) {
    added.length = 0;
    for (let by = 0; by < rows; by++) {
      for (let bx = 0; bx < cols; bx++) {
        const b = by * cols + bx;
        if (known[b]) continue;
        let r = 0;
        let g = 0;
        let bl = 0;
        let n = 0;
        for (let y = Math.max(0, by - 1); y <= by + 1 && y < rows; y++) {
          for (let x = Math.max(0, bx - 1); x <= bx + 1 && x < cols; x++) {
            const other = y * cols + x;
            if (!known[other]) continue;
            r += values[other * 3]!;
            g += values[other * 3 + 1]!;
            bl += values[other * 3 + 2]!;
            n++;
          }
        }
        if (n === 0) continue;
        values[b * 3] = r / n;
        values[b * 3 + 1] = g / n;
        values[b * 3 + 2] = bl / n;
        added.push(b);
      }
    }
    if (added.length === 0) return values;
    // 这一圈补完才算已知，下一圈再用它们
    for (const b of added) known[b] = 1;
  }
}

/** 各块的纸色 → 各块的增益（把纸色除成 255 要乘的数）。 */
function estimatePaper(data: Uint8ClampedArray, width: number, height: number): PaperGrid {
  const { cols, rows, cx, cy, candidates } = paperCandidates(data, width, height);
  const paper = paperBlocks(candidates, cols, rows);
  const colors = fillBlocks(candidates, paper, cols, rows);
  const gain = new Float32Array(colors.length);
  for (let i = 0; i < colors.length; i++) gain[i] = 255 / Math.max(8, colors[i]!);
  return { cols, rows, cx, cy, gain };
}

/** 像素乘上各处的增益：块中心之间双线性插值，最外一圈块中心的外面用边上的增益。 */
function applyGain(
  src: Uint8ClampedArray,
  width: number,
  height: number,
  grid: PaperGrid,
): Uint8ClampedArray<ArrayBuffer> {
  const { cols, rows, cx, cy, gain } = grid;
  const out = new Uint8ClampedArray(width * height * 4);
  const rowR = new Float32Array(cols);
  const rowG = new Float32Array(cols);
  const rowB = new Float32Array(cols);
  const firstEnd = Math.min(width, Math.ceil(cx[0]!));
  for (let y = 0; y < height; y++) {
    let j = 0;
    while (j + 1 < rows && cy[j + 1]! <= y) j++;
    const j1 = Math.min(j + 1, rows - 1);
    const fy = j1 === j ? 0 : Math.max(0, Math.min(1, (y - cy[j]!) / (cy[j1]! - cy[j]!)));
    for (let k = 0; k < cols; k++) {
      const upper = (j * cols + k) * 3;
      const lower = (j1 * cols + k) * 3;
      rowR[k] = gain[upper]! + (gain[lower]! - gain[upper]!) * fy;
      rowG[k] = gain[upper + 1]! + (gain[lower + 1]! - gain[upper + 1]!) * fy;
      rowB[k] = gain[upper + 2]! + (gain[lower + 2]! - gain[upper + 2]!) * fy;
    }
    let i = y * width * 4;
    let x = 0;
    let gr = rowR[0]!;
    let gg = rowG[0]!;
    let gb = rowB[0]!;
    // 第一个块中心的左边：用第一块的增益
    for (; x < firstEnd; x++, i += 4) {
      out[i] = src[i]! * gr;
      out[i + 1] = src[i + 1]! * gg;
      out[i + 2] = src[i + 2]! * gb;
      out[i + 3] = 255;
    }
    // 相邻两个块中心之间：线性变化
    for (let k = 0; k + 1 < cols; k++) {
      const end = Math.min(width, Math.ceil(cx[k + 1]!));
      if (end <= x) continue;
      const span = cx[k + 1]! - cx[k]!;
      const sr = (rowR[k + 1]! - rowR[k]!) / span;
      const sg = (rowG[k + 1]! - rowG[k]!) / span;
      const sb = (rowB[k + 1]! - rowB[k]!) / span;
      const offset = x - cx[k]!;
      gr = rowR[k]! + sr * offset;
      gg = rowG[k]! + sg * offset;
      gb = rowB[k]! + sb * offset;
      for (; x < end; x++, i += 4) {
        out[i] = src[i]! * gr;
        out[i + 1] = src[i + 1]! * gg;
        out[i + 2] = src[i + 2]! * gb;
        out[i + 3] = 255;
        gr += sr;
        gg += sg;
        gb += sb;
      }
    }
    // 最后一个块中心的右边
    gr = rowR[cols - 1]!;
    gg = rowG[cols - 1]!;
    gb = rowB[cols - 1]!;
    for (; x < width; x++, i += 4) {
      out[i] = src[i]! * gr;
      out[i + 1] = src[i + 1]! * gg;
      out[i + 2] = src[i + 2]! * gb;
      out[i + 3] = 255;
    }
  }
  return out;
}

/** 有半透明的像素时，先按白纸合成（透明的地方当白纸）；都不透明就原样用。 */
function opaquePixels(image: PixelImage): Uint8ClampedArray {
  const { data, width, height } = image;
  const count = width * height;
  let clear = true;
  for (let i = 3; i < count * 4; i += 4) {
    if (data[i] !== 255) {
      clear = false;
      break;
    }
  }
  if (clear) return data;
  const out = new Uint8ClampedArray(count * 4);
  for (let i = 0; i < count * 4; i += 4) {
    const a = data[i + 3]!;
    const rest = 255 * (255 - a);
    out[i] = (data[i]! * a + rest) / 255;
    out[i + 1] = (data[i + 1]! * a + rest) / 255;
    out[i + 2] = (data[i + 2]! * a + rest) / 255;
    out[i + 3] = 255;
  }
  return out;
}

/**
 * 噪点有多大：相邻像素之差的绝对值的中位数（平的地方占多数，印迹的边只是少数，不影响中位数），换算成每个通道的标准差。
 * 干净的图是 0。最多按 16 算，免得满是纹理的图把门槛抬得什么都没有。
 */
function estimateNoise(rgb: Uint8ClampedArray, width: number, height: number): number {
  const histogram = new Uint32Array(256);
  let total = 0;
  const rowStep = Math.max(1, Math.floor(height / 256));
  for (let y = 0; y < height; y += rowStep) {
    let i = y * width * 4;
    for (let x = 0; x + 1 < width; x++, i += 4) {
      for (let c = 0; c < 3; c++) {
        const d = rgb[i + c]! - rgb[i + 4 + c]!;
        histogram[d < 0 ? -d : d]!++;
      }
      total += 3;
    }
  }
  let cumulative = 0;
  let median = 0;
  for (; median < 255; median++) {
    cumulative += histogram[median]!;
    if (cumulative * 2 >= total) break;
  }
  // 两个同分布的噪点相减，绝对值的中位数是标准差的 0.954 倍（0.6745 × √2）
  return Math.min(16, median / 0.954);
}

/**
 * 第一步：抹平光照。纸被除成白色，噪点大小记下来。同一张图换颜色、强度、去杂点、颜色处理重算时可以重用返回的结果。
 * 图里有半透明的像素时当作盖在白纸上。
 */
export function flattenIllumination(image: PixelImage): FlatImage {
  const { width, height } = image;
  if (!(width >= 1 && height >= 1) || image.data.length < width * height * 4) {
    throw new RangeError('像素数组和宽高对不上');
  }
  const source = opaquePixels(image);
  const grid = estimatePaper(source, width, height);
  const rgb = applyGain(source, width, height, grid);
  return { width, height, rgb, noise: estimateNoise(rgb, width, height), maps: new Map() };
}

// ---------- 每个像素有多少印迹 ----------

/**
 * 强度不低于这个（0–255）的像素算“一眼看得出是这种颜色”，同时要高过噪点的上沿一截；浓度两成的红章（约 37）也在内。
 * 自动选颜色只数成片的（8 个邻居里至少 5 个也是）：零星的杂色点不算。
 */
const STRONG_INK_MIN = 28;
const STRONG_NEIGHBORS = 5;
/** 算最浓的印迹时，强度要超过这个（0–255）才算印迹；也不能低于噪点的上沿。 */
const INK_FLOOR_MIN = 20;
/** 最浓印迹的强度至少按这么多归一（0–255）：框里没有这种颜色时，不把噪点放大成印迹。 */
const INK_REF_MIN = 64;
/** 最浓的印迹取印迹像素里的这个分位数。 */
const INK_REF_QUANTILE = 0.9;
/** 噪点的上沿是噪点标准差的这么多倍：红蓝是两个通道相减，黑只看亮度，所以小一点。 */
const NOISE_CEILING: Readonly<Record<StampInk, number>> = { red: 5, blue: 5, black: 3.5 };
/** 噪点的上沿至少是这么多（0–255）：压缩出来的杂色。 */
const NOISE_CEILING_MIN = 10;

/**
 * 黑色：暗的程度减去彩色程度（最大通道减最小通道）的这么多倍。红章、蓝章自己的颜色在亮度上也是暗的，
 * 但它们的彩色程度比暗的程度还高（红章边上渐变的一圈也一样），减下来是 0；黑墨水的彩色程度很低，几乎不受影响。
 */
const BLACK_CHROMA_PENALTY = 1.25;

/**
 * 每个像素的印迹强度（0–255，纸是白的之后）：
 * - 红：红比绿、蓝高多少（取两个差里小的那个）；黑字、灰底、蓝字都接近 0。
 * - 蓝：蓝比红高多少，绿比蓝高的部分扣掉（蓝黑、天蓝都认，绿色不认）。
 * - 黑：暗的程度（255 减亮度），减去彩色程度的 1.25 倍（红章、蓝章压在签名上，章自己的颜色不算）。
 */
function computeMeasure(
  rgb: Uint8ClampedArray,
  count: number,
  ink: StampInk,
): Uint8Array<ArrayBuffer> {
  const measure = new Uint8Array(count);
  if (ink === 'red') {
    for (let p = 0, i = 0; p < count; p++, i += 4) {
      const r = rgb[i]!;
      const d1 = r - rgb[i + 1]!;
      const d2 = r - rgb[i + 2]!;
      const m = d1 < d2 ? d1 : d2;
      measure[p] = m > 0 ? m : 0;
    }
  } else if (ink === 'blue') {
    for (let p = 0, i = 0; p < count; p++, i += 4) {
      const b = rgb[i + 2]!;
      const greener = rgb[i + 1]! - b;
      const m = b - rgb[i]! - (greener > 0 ? greener : 0);
      measure[p] = m > 0 ? m : 0;
    }
  } else {
    for (let p = 0, i = 0; p < count; p++, i += 4) {
      const r = rgb[i]!;
      const g = rgb[i + 1]!;
      const b = rgb[i + 2]!;
      const dark = 255 - ((77 * r + 150 * g + 29 * b) >> 8);
      const hi = r > g ? (r > b ? r : b) : g > b ? g : b;
      const lo = r < g ? (r < b ? r : b) : g < b ? g : b;
      const m = dark - BLACK_CHROMA_PENALTY * (hi - lo);
      measure[p] = m > 0 ? m : 0;
    }
  }
  return measure;
}

/** 印迹像素（强度在 `from` 以上）里取高分位数，当作这枚章最浓的印迹；印迹太少就按下限算。 */
function densestInk(histogram: Uint32Array, total: number, from: number): number {
  let count = 0;
  for (let v = from; v < 256; v++) count += histogram[v]!;
  if (count < Math.max(24, total * 1.5e-4)) return INK_REF_MIN;
  const target = count * INK_REF_QUANTILE;
  let cumulative = 0;
  for (let v = from; v < 256; v++) {
    cumulative += histogram[v]!;
    if (cumulative >= target) return Math.max(INK_REF_MIN, v);
  }
  return 255;
}

/** 成片的强印迹像素数：强度不低于 `threshold`，8 个邻居里至少 `STRONG_NEIGHBORS` 个也不低于。 */
function countStrong(
  measure: Uint8Array,
  width: number,
  height: number,
  threshold: number,
): number {
  let strong = 0;
  for (let y = 1; y + 1 < height; y++) {
    for (let x = 1, p = y * width + 1; x + 1 < width; x++, p++) {
      if (measure[p]! < threshold) continue;
      const up = p - width;
      const down = p + width;
      const around =
        (measure[up - 1]! >= threshold ? 1 : 0) +
        (measure[up]! >= threshold ? 1 : 0) +
        (measure[up + 1]! >= threshold ? 1 : 0) +
        (measure[p - 1]! >= threshold ? 1 : 0) +
        (measure[p + 1]! >= threshold ? 1 : 0) +
        (measure[down - 1]! >= threshold ? 1 : 0) +
        (measure[down]! >= threshold ? 1 : 0) +
        (measure[down + 1]! >= threshold ? 1 : 0);
      if (around >= STRONG_NEIGHBORS) strong++;
    }
  }
  return strong;
}

function inkMap(flat: FlatImage, ink: StampInk): InkMap {
  const known = flat.maps.get(ink);
  if (known) return known;
  const { width, height } = flat;
  const count = width * height;
  const measure = computeMeasure(flat.rgb, count, ink);
  const histogram = new Uint32Array(256);
  for (let p = 0; p < count; p++) histogram[measure[p]!]!++;
  const floor = Math.max(NOISE_CEILING_MIN, NOISE_CEILING[ink] * flat.noise);
  const strong = countStrong(measure, width, height, Math.max(STRONG_INK_MIN, 1.25 * floor));
  const ref = densestInk(histogram, count, Math.max(INK_FLOOR_MIN, Math.ceil(floor)));
  const map: InkMap = { measure, histogram, strong, ref, floor };
  flat.maps.set(ink, map);
  return map;
}

/** 自动：红、蓝里成片的强印迹像素多的那个；都很少（不到图的千分之一）就是黑。 */
function detectInk(flat: FlatImage): StampInk {
  const red = inkMap(flat, 'red').strong;
  const blue = inkMap(flat, 'blue').strong;
  const enough = Math.max(40, Math.round(flat.width * flat.height * 1e-3));
  if (red < enough && blue < enough) return 'black';
  return blue > red ? 'blue' : 'red';
}

// ---------- 强度、去杂点、颜色、裁边 ----------

/**
 * 强度 → 门槛。强度 0–100 把“印迹强度 / 最浓印迹的强度”的过渡区间从 0.5–1 挪到 0.02–0.45：低于门槛的算没有，
 * 门槛到满之间平滑过渡（smoothstep），不留硬边。默认的 50 在 0.23–0.73，正好让半浓的边缘有一半不透明。
 * 门槛不低于噪点的上沿；过渡区间至少这么宽（相对最浓的印迹）。
 */
const RAMP_MIN_WIDTH = 0.15;

function alphaTable(map: InkMap, strength: number): Uint8Array<ArrayBuffer> {
  const f = strength / 100;
  const center = 0.75 - 0.55 * f;
  const lo = Math.max(0.02, center - 0.25);
  const hi = Math.max(lo + 0.2, center + 0.25);
  const from = Math.max(lo * map.ref, map.floor);
  const to = Math.max(hi * map.ref, from + RAMP_MIN_WIDTH * map.ref);
  const table = new Uint8Array(256);
  for (let v = 0; v < 256; v++) {
    if (v <= from) continue;
    const t = Math.min(1, (v - from) / (to - from));
    const a = Math.round(255 * t * t * (3 - 2 * t));
    // 浓度只有百分之一的边缘不留：留着只会把裁边撑大
    table[v] = a < 3 ? 0 : a;
  }
  return table;
}

/** 去杂点时，连通域小于图的面积的这么多分之一就去掉（至少 6 个像素）：按面积算，缩放前后去掉的是同样的东西。 */
const SPECK_AREA_DIVISOR = 20000;
const SPECK_AREA_MIN = 6;

/**
 * 去掉面积小于 `minArea` 个像素的连通域（8 邻，有不透明度就算在内，边上渐变的一圈跟着主体一起去）。
 * 离主体远的字、星本来就比杂点大，不受影响。广度优先搜索，队列最多放下所有非零像素。
 */
function removeSpecks(alpha: Uint8Array, width: number, height: number, minArea: number): void {
  const count = width * height;
  let live = 0;
  for (let p = 0; p < count; p++) if (alpha[p] !== 0) live++;
  if (live === 0) return;
  const seen = new Uint8Array(count);
  const queue = new Int32Array(live);
  for (let start = 0; start < count; start++) {
    if (alpha[start] === 0 || seen[start]) continue;
    let head = 0;
    let tail = 0;
    queue[tail++] = start;
    seen[start] = 1;
    while (head < tail) {
      const p = queue[head++]!;
      const x = p % width;
      const y = (p - x) / width;
      const left = x > 0;
      const right = x + 1 < width;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= height) continue;
        const row = ny * width;
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          if ((dx < 0 && !left) || (dx > 0 && !right)) continue;
          const q = row + x + dx;
          if (alpha[q] === 0 || seen[q]) continue;
          seen[q] = 1;
          queue[tail++] = q;
        }
      }
    }
    if (tail < minArea) for (let k = 0; k < tail; k++) alpha[queue[k]!] = 0;
  }
}

/** 有不透明度的像素的范围；一个也没有时为 null。 */
function inkBounds(alpha: Uint8Array, width: number, height: number): StampBounds | null {
  let top = -1;
  let bottom = -1;
  let left = width;
  let right = -1;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    let first = -1;
    let last = -1;
    for (let x = 0; x < width; x++) {
      if (alpha[row + x] !== 0) {
        first = x;
        break;
      }
    }
    if (first < 0) continue;
    for (let x = width - 1; x >= first; x--) {
      if (alpha[row + x] !== 0) {
        last = x;
        break;
      }
    }
    if (top < 0) top = y;
    bottom = y;
    if (first < left) left = first;
    if (last > right) right = last;
  }
  if (top < 0) return null;
  return { x: left, y: top, width: right - left + 1, height: bottom - top + 1 };
}

/** 四周留的边：范围短边的 2%，至少 2 个像素；不超出原图。 */
function withMargin(bounds: StampBounds, width: number, height: number): StampBounds {
  const margin = Math.max(2, Math.round(Math.min(bounds.width, bounds.height) * 0.02));
  const x0 = Math.max(0, bounds.x - margin);
  const y0 = Math.max(0, bounds.y - margin);
  const x1 = Math.min(width, bounds.x + bounds.width + margin);
  const y1 = Math.min(height, bounds.y + bounds.height + margin);
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

/** 统一颜色取不透明度最高的这么多比例（印迹像素里）的像素；其中不透明度达到 250 的不管占多少都算。 */
const SOLID_DENSE_SHARE = 0.4;

/**
 * 统一颜色：印迹最浓的那些像素，三个通道各取中位数。“最浓”是不透明度最高的四成印迹像素，
 * 不透明度到 250 以上的全算（实心的章大半都是）；印迹本来就很淡、没有几个满不透明的像素时，
 * 取四成也能让颜色跟着章走，而不是被几粒不透明度高的灰尘带偏。
 */
function solidColor(
  rgb: Uint8ClampedArray,
  alpha: Uint8Array,
  bounds: StampBounds,
  width: number,
): [number, number, number] {
  const alphas = new Uint32Array(256);
  let live = 0;
  for (let y = bounds.y; y < bounds.y + bounds.height; y++) {
    let p = y * width + bounds.x;
    for (let x = 0; x < bounds.width; x++, p++) {
      if (alpha[p] !== 0) {
        alphas[alpha[p]!]!++;
        live++;
      }
    }
  }
  if (live === 0) return [0, 0, 0];
  // 从最浓往淡数，数够四成的那个不透明度就是门槛（最高 250）
  let cut = 255;
  for (let counted = 0; cut > 1; cut--) {
    counted += alphas[cut]!;
    if (counted >= live * SOLID_DENSE_SHARE) break;
  }
  cut = Math.min(cut, 250);
  const histogram = new Uint32Array(768);
  let total = 0;
  for (let y = bounds.y; y < bounds.y + bounds.height; y++) {
    let p = y * width + bounds.x;
    for (let x = 0; x < bounds.width; x++, p++) {
      if (alpha[p]! < cut) continue;
      const i = p * 4;
      histogram[rgb[i]!]!++;
      histogram[256 + rgb[i + 1]!]!++;
      histogram[512 + rgb[i + 2]!]!++;
      total++;
    }
  }
  const color: [number, number, number] = [0, 0, 0];
  for (let channel = 0; channel < 3; channel++) {
    let cumulative = 0;
    let value = 0;
    for (; value < 255; value++) {
      cumulative += histogram[channel * 256 + value]!;
      if (cumulative * 2 >= total) break;
    }
    color[channel] = value;
  }
  return color;
}

/** 保留原色时颜色最多比统一颜色暗到这个比例：压在黑字边上的像素算出来的颜色会过暗，不让它变成一圈黑边。 */
const ORIGINAL_DARKEST = 0.6;
/** 保留原色时，不透明度低于这个（0–255）的像素的颜色逐渐过渡到统一颜色：不透明度太低时算出来的颜色不可靠。 */
const ORIGINAL_TRUSTED_ALPHA = 64;

function clampOptions(options: StampExtractOptions): StampExtractOptions {
  const strength = Number.isFinite(options.strength) ? options.strength : 50;
  return { ...options, strength: Math.max(0, Math.min(100, strength)) };
}

/**
 * 第二步：把印迹分出来。`image` 是输入（照片、扫描图或页面截图的 RGBA），`flat` 是它的 {@link flattenIllumination}
 * （不给就现算；同一张图反复调用时自己算一次传进来，拖滑块时就省掉这一步）。
 * 返回透明背景、裁掉空白的像素；框里一点印迹也没有时返回 null。
 *
 * 颜色：`solid` 时所有像素用这枚章浓的印迹的中位颜色，深浅由不透明度表示，边缘不发白不发黑；`original` 时每个像素
 * 用除掉纸的影响、再除掉不透明度（盖在白纸上还原成原来的样子）之后的颜色。两种盖在白纸上都和原来看着一样。
 */
export function extractStamp(
  image: PixelImage,
  options: StampExtractOptions = DEFAULT_STAMP_EXTRACT_OPTIONS,
  flat: FlatImage = flattenIllumination(image),
): StampExtraction | null {
  const { width, height } = flat;
  const { strength, despeckle, colorMode } = clampOptions(options);
  const ink = options.ink === 'auto' ? detectInk(flat) : options.ink;
  const map = inkMap(flat, ink);
  const count = width * height;

  const table = alphaTable(map, strength);
  const alpha = new Uint8Array(count);
  const measure = map.measure;
  for (let p = 0; p < count; p++) alpha[p] = table[measure[p]!]!;
  if (despeckle) {
    removeSpecks(
      alpha,
      width,
      height,
      Math.max(SPECK_AREA_MIN, Math.round(count / SPECK_AREA_DIVISOR)),
    );
  }

  const found = inkBounds(alpha, width, height);
  if (!found) return null;
  const bounds = withMargin(found, width, height);
  const rgb = flat.rgb;
  const [sr, sg, sb] = solidColor(rgb, alpha, found, width);

  const out = new Uint8ClampedArray(bounds.width * bounds.height * 4);
  let o = 0;
  for (let y = bounds.y; y < bounds.y + bounds.height; y++) {
    let p = y * width + bounds.x;
    for (let x = 0; x < bounds.width; x++, p++, o += 4) {
      const a = alpha[p]!;
      out[o + 3] = a;
      if (colorMode === 'solid' || a === 0) {
        out[o] = sr;
        out[o + 1] = sg;
        out[o + 2] = sb;
        continue;
      }
      // 盖在白纸上要还原成像素原来的样子：白 − (白 − 原来) / 不透明度
      const i = p * 4;
      const scale = 255 / a;
      const trust = a >= ORIGINAL_TRUSTED_ALPHA ? 1 : a / ORIGINAL_TRUSTED_ALPHA;
      for (let c = 0; c < 3; c++) {
        const solid = c === 0 ? sr : c === 1 ? sg : sb;
        const own = 255 - (255 - rgb[i + c]!) * scale;
        const value = Math.max(solid * ORIGINAL_DARKEST, Math.min(255, own));
        out[o + c] = solid + (value - solid) * trust;
      }
    }
  }
  return { data: out, width: bounds.width, height: bounds.height, bounds, ink };
}
