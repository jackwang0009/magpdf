import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_STAMP_EXTRACT_OPTIONS, extractStamp, flattenIllumination } from './stampExtract';
import type { PixelImage, StampExtractOptions, StampExtraction, StampInk } from './stampExtract';
import { buildScene, gaussian, measureScene, seeded, unfold } from './stampExtractFixtures';
import type { Scene, SceneOptions } from './stampExtractFixtures';

// 1600×1600 的那条要先画一张大图，慢一点
vi.setConfig({ testTimeout: 60_000 });

function lazy<T>(make: () => T): () => T {
  let value: T | undefined;
  return () => (value ??= make());
}

function extract(scene: Scene, patch: Partial<StampExtractOptions> = {}): StampExtraction | null {
  return extractStamp(scene.photo, { ...DEFAULT_STAMP_EXTRACT_OPTIONS, ...patch });
}

/** 提取结果里有几种不同的颜色（只看 RGB）。 */
function distinctColors(result: StampExtraction): number {
  const seen = new Set<number>();
  for (let i = 0; i < result.data.length; i += 4) {
    seen.add((result.data[i]! << 16) | (result.data[i + 1]! << 8) | result.data[i + 2]!);
  }
  return seen.size;
}

/** 有不透明度的像素的紧包围盒（在提取结果自己的坐标里）。 */
function tightBounds(result: StampExtraction): {
  left: number;
  top: number;
  right: number;
  bottom: number;
} {
  const { width, height, data } = result;
  let left = width;
  let top = height;
  let right = -1;
  let bottom = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (data[(y * width + x) * 4 + 3] === 0) continue;
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
    }
  }
  return { left, top, right, bottom };
}

/** 断言没有找到印迹（失败时只打印大小，不把整个像素数组打出来）。 */
function expectNone(result: StampExtraction | null): void {
  expect(result && `${result.width}×${result.height}，颜色 ${result.ink}`).toBeNull();
}

function alphaSum(result: StampExtraction | null): number {
  if (!result) return 0;
  let sum = 0;
  for (let i = 3; i < result.data.length; i += 4) sum += result.data[i]!;
  return sum;
}

interface Case {
  readonly name: string;
  readonly scene: SceneOptions;
  /** “自动”应该认出来的颜色 */
  readonly ink: StampInk;
  /** 细笔画（签名）：边占了大半，强度门槛会让半浓的边缘变淡，盖在白纸上和原来的差比粗笔画的章大 */
  readonly thin?: true;
  /** 噪点、模糊：保留原色会把噪点留下，边缘也更毛 */
  readonly rough?: true;
}

const CASES: readonly Case[] = [
  {
    name: '白纸上的红章',
    scene: { ink: 'red', paper: 'white', satellites: true },
    ink: 'red',
  },
  {
    name: '灰黄纸、左暗右亮',
    scene: { ink: 'red', paper: 'dusk', satellites: true },
    ink: 'red',
  },
  {
    name: '白纸上压着黑字',
    scene: { ink: 'red', paper: 'white', blackText: true },
    ink: 'red',
  },
  {
    name: '灰黄纸上压着黑字',
    scene: { ink: 'red', paper: 'dusk', blackText: true },
    ink: 'red',
  },
  {
    name: '有噪点和灰尘的纸',
    scene: { ink: 'red', paper: 'dusk', noise: 8, blackText: true },
    ink: 'red',
    rough: true,
  },
  {
    name: '淡章（四成浓度）',
    scene: { ink: 'red', paper: 'white', density: 0.4 },
    ink: 'red',
  },
  {
    name: '蓝章',
    scene: { ink: 'blue', paper: 'white' },
    ink: 'blue',
  },
  {
    name: '灰黄纸上的蓝章压着黑字',
    scene: { ink: 'blue', paper: 'dusk', blackText: true },
    ink: 'blue',
  },
  {
    name: '黑色签名',
    scene: { ink: 'black', paper: 'white', shape: 'signature' },
    ink: 'black',
    thin: true,
  },
  {
    name: '灰黄纸上有灰尘的签名',
    scene: { ink: 'black', paper: 'dusk', shape: 'signature', noise: 4 },
    ink: 'black',
    thin: true,
  },
  {
    name: '红章旁边有蓝字',
    scene: { ink: 'red', paper: 'white', blueText: true, width: 640 },
    ink: 'red',
  },
  {
    name: '整块实心的章（块里全是印迹）',
    scene: { ink: 'red', paper: 'dusk', shape: 'solid' },
    ink: 'red',
  },
  {
    name: '镜头模糊',
    scene: { ink: 'red', paper: 'dusk', blackText: true, blur: 1.5, noise: 3 },
    ink: 'red',
    rough: true,
  },
  {
    name: '纸上有柔和的阴影',
    scene: { ink: 'red', paper: 'white', blackText: true, shadow: 'soft' },
    ink: 'red',
  },
  {
    name: '纸上有锐利的阴影边',
    scene: { ink: 'red', paper: 'white', blackText: true, shadow: 'hard' },
    ink: 'red',
  },
  {
    name: '签名压在锐利的阴影边上',
    scene: { ink: 'black', paper: 'white', shape: 'signature', shadow: 'hard' },
    ink: 'black',
    thin: true,
  },
];

describe('提取印章：和真值比', () => {
  for (const c of CASES) {
    describe(c.name, () => {
      const run = lazy(() => {
        const scene = buildScene(c.scene);
        const solid = extract(scene);
        const original = extract(scene, { colorMode: 'original' });
        return { scene, solid, original };
      });

      it('自动认出颜色，该有的留下 98% 以上，不该有的不到 0.5%', () => {
        const { scene, solid } = run();
        expect(solid).not.toBeNull();
        expect(solid!.ink).toBe(c.ink);
        const m = measureScene(scene, solid);
        expect(m.kept).toBeGreaterThanOrEqual(0.98);
        expect(m.leftover).toBeLessThanOrEqual(0.005);
        expect(m.satelliteKept).toBeGreaterThanOrEqual(0.98);
      });

      it('黑字、蓝字不留痕迹', () => {
        const { scene, solid } = run();
        const m = measureScene(scene, solid);
        expect(m.textTrace).toBeLessThanOrEqual(0.005);
        expect(m.blueTrace).toBeLessThanOrEqual(0.005);
      });

      it('统一颜色：只有一种颜色，是章的颜色，盖在白纸上和原来差不多', () => {
        const { scene, solid } = run();
        expect(distinctColors(solid!)).toBe(1);
        const m = measureScene(scene, solid);
        expect(m.colorError).toBeLessThanOrEqual(6);
        expect(m.error).toBeLessThanOrEqual(c.thin ? 18 : 6);
        // 边缘不发白也不发黑：边上的像素平均亮度和原来差得不多
        expect(Math.abs(m.edgeBias)).toBeLessThanOrEqual(c.rough ? 25 : 10);
      });

      it('保留原色：盖在白纸上和原来差不多', () => {
        const { scene, original } = run();
        expect(original).not.toBeNull();
        const m = measureScene(scene, original);
        expect(m.kept).toBeGreaterThanOrEqual(0.98);
        expect(m.colorError).toBeLessThanOrEqual(10);
        expect(m.error).toBeLessThanOrEqual(c.thin ? 12 : c.rough ? 14 : 6);
        expect(Math.abs(m.edgeBias)).toBeLessThanOrEqual(c.rough ? 30 : 20);
      });
    });
  }
});

describe('提取印章：各个环节', () => {
  it('压在黑字下面的章留下缺口，不补', () => {
    const scene = buildScene({ ink: 'red', paper: 'white', blackText: true });
    const full = unfold(extract(scene), scene.width, scene.height);
    let covered = 0;
    let dropped = 0;
    for (let p = 0; p < scene.width * scene.height; p++) {
      if (scene.stamp[p]! < 0.95 || scene.blackText[p]! < 0.95) continue;
      covered++;
      if (full[p * 4 + 3]! <= 25) dropped++;
    }
    expect(covered).toBeGreaterThan(500);
    expect(dropped / covered).toBeGreaterThanOrEqual(0.95);
  });

  it('选了不是这个颜色的，找不到就返回 null', () => {
    const seal = buildScene({ ink: 'red', paper: 'white' });
    expectNone(extract(seal, { ink: 'blue' }));
    expectNone(extract(seal, { ink: 'black' }));
    const signature = buildScene({ ink: 'black', paper: 'white', shape: 'signature' });
    expectNone(extract(signature, { ink: 'red' }));
    expectNone(extract(signature, { ink: 'blue' }));
    const blue = buildScene({ ink: 'blue', paper: 'white' });
    expectNone(extract(blue, { ink: 'red' }));
    expectNone(extract(blue, { ink: 'black' }));
  });

  it('红章旁边有蓝字：选红只要章，选蓝只要字', () => {
    const scene = buildScene({ ink: 'red', paper: 'white', blueText: true, width: 640 });
    const red = extract(scene, { ink: 'red' })!;
    const blue = extract(scene, { ink: 'blue' })!;
    // 章占左边 460 像素宽，蓝字在它的右边
    expect(red.bounds.x + red.bounds.width).toBeLessThan(470);
    expect(blue.bounds.x).toBeGreaterThanOrEqual(440);
    expect(blue.ink).toBe('blue');
  });

  it('空白的纸、噪点很大的空白纸都找不到印迹', () => {
    const blank = (noise: number): PixelImage => {
      const width = 200;
      const height = 160;
      const data = new Uint8ClampedArray(width * height * 4);
      const random = seeded(3);
      for (let p = 0; p < width * height; p++) {
        for (let c = 0; c < 3; c++) data[p * 4 + c] = 235 + (random() - 0.5) * 2 * noise;
        data[p * 4 + 3] = 255;
      }
      return { data, width, height };
    };
    for (const ink of ['auto', 'red', 'blue', 'black'] as const) {
      expectNone(extractStamp(blank(0), { ...DEFAULT_STAMP_EXTRACT_OPTIONS, ink }));
      expectNone(extractStamp(blank(14), { ...DEFAULT_STAMP_EXTRACT_OPTIONS, ink }));
    }
  });

  it('一个像素、几个像素的小图不出错', () => {
    const white1 = new Uint8ClampedArray([255, 255, 255, 255]);
    expectNone(extractStamp({ data: white1, width: 1, height: 1 }));
    const tiny = new Uint8ClampedArray(5 * 3 * 4).fill(255);
    expectNone(extractStamp({ data: tiny, width: 5, height: 3 }));
    // 全是红的小图：整张都是印迹，不会出错，范围不超出图
    const red = new Uint8ClampedArray(6 * 6 * 4);
    for (let p = 0; p < 36; p++) red.set([210, 20, 25, 255], p * 4);
    const result = extractStamp(
      { data: red, width: 6, height: 6 },
      { ...DEFAULT_STAMP_EXTRACT_OPTIONS, ink: 'red' },
    );
    if (result) {
      expect(result.bounds.x + result.bounds.width).toBeLessThanOrEqual(6);
      expect(result.bounds.y + result.bounds.height).toBeLessThanOrEqual(6);
    }
  });

  it('宽高和像素数组对不上时报错', () => {
    const sixteen = new Uint8ClampedArray(16);
    expect(() => flattenIllumination({ data: sixteen, width: 0, height: 4 })).toThrow(RangeError);
    expect(() => flattenIllumination({ data: sixteen, width: 3, height: 3 })).toThrow(RangeError);
  });

  it('不改动输入的像素', () => {
    const scene = buildScene({ ink: 'red', paper: 'dusk', blackText: true, noise: 4 });
    const before = scene.photo.data.slice();
    extract(scene);
    extract(scene, { colorMode: 'original', ink: 'black' });
    expect(scene.photo.data).toEqual(before);
  });

  it('半透明的像素按盖在白纸上算', () => {
    const scene = buildScene({ ink: 'red', paper: 'white' });
    const clear = scene.photo.data.slice();
    let transparent = 0;
    for (let i = 0; i < clear.length; i += 4) {
      if (clear[i] === 255 && clear[i + 1] === 255 && clear[i + 2] === 255) {
        clear[i + 3] = 0;
        transparent++;
      }
    }
    expect(transparent).toBeGreaterThan(10000);
    const a = extract(scene)!;
    const b = extractStamp({ data: clear, width: scene.width, height: scene.height })!;
    expect(b.bounds).toEqual(a.bounds);
    expect(b.data).toEqual(a.data);
  });

  it('重用抹平光照的结果，和现算的一样；同一张图可以换着选项反复提', () => {
    const scene = buildScene({ ink: 'red', paper: 'dusk', blackText: true });
    const flat = flattenIllumination(scene.photo);
    for (const options of [
      DEFAULT_STAMP_EXTRACT_OPTIONS,
      { ...DEFAULT_STAMP_EXTRACT_OPTIONS, strength: 90, colorMode: 'original' as const },
      { ...DEFAULT_STAMP_EXTRACT_OPTIONS, ink: 'blue' as const, despeckle: false },
      { ...DEFAULT_STAMP_EXTRACT_OPTIONS, strength: 10 },
    ]) {
      const again = extractStamp(scene.photo, options, flat);
      const fresh = extractStamp(scene.photo, options);
      expect(again?.bounds).toEqual(fresh?.bounds);
      expect(again?.data).toEqual(fresh?.data);
    }
  });

  it('强度越大留得越多，两头都还认得出章', () => {
    const scene = buildScene({
      ink: 'red',
      paper: 'dusk',
      blackText: true,
      noise: 4,
      satellites: true,
    });
    const flat = flattenIllumination(scene.photo);
    const sums = [0, 25, 50, 75, 100].map((strength) =>
      alphaSum(extractStamp(scene.photo, { ...DEFAULT_STAMP_EXTRACT_OPTIONS, strength }, flat)),
    );
    for (let k = 1; k < sums.length; k++) expect(sums[k]!).toBeGreaterThan(sums[k - 1]!);
    for (const strength of [0, 100]) {
      const m = measureScene(
        scene,
        extractStamp(scene.photo, { ...DEFAULT_STAMP_EXTRACT_OPTIONS, strength }, flat),
      );
      expect(m.kept).toBeGreaterThanOrEqual(0.98);
      expect(m.leftover).toBeLessThanOrEqual(0.005);
    }
  });

  it('强度大时浅的印迹也留下', () => {
    // 淡章（两成半浓度）：默认就能分出来，强度调到最小时只剩一半左右
    const scene = buildScene({ ink: 'red', paper: 'white', density: 0.25, noise: 2 });
    const flat = flattenIllumination(scene.photo);
    const lowest = extractStamp(
      scene.photo,
      { ...DEFAULT_STAMP_EXTRACT_OPTIONS, strength: 0 },
      flat,
    );
    const normal = extractStamp(scene.photo, DEFAULT_STAMP_EXTRACT_OPTIONS, flat);
    const highest = extractStamp(
      scene.photo,
      { ...DEFAULT_STAMP_EXTRACT_OPTIONS, strength: 100 },
      flat,
    );
    expect(normal).not.toBeNull();
    expect(alphaSum(highest)).toBeGreaterThanOrEqual(alphaSum(normal));
    expect(alphaSum(normal)).toBeGreaterThan(alphaSum(lowest));
    const m = measureScene(scene, normal);
    expect(m.kept).toBeGreaterThanOrEqual(0.98);
    expect(m.leftover).toBeLessThanOrEqual(0.005);
  });

  it('去杂点：灰尘去掉，离主体远的小星、小字留下', () => {
    const scene = buildScene({ ink: 'red', paper: 'white', noise: 6, satellites: true });
    const on = measureScene(scene, extract(scene));
    const off = measureScene(scene, extract(scene, { despeckle: false }));
    expect(on.satelliteKept).toBeGreaterThanOrEqual(0.98);
    expect(off.satelliteKept).toBeGreaterThanOrEqual(0.98);
    expect(on.leftover).toBeLessThan(off.leftover);
    expect(on.leftover).toBeLessThanOrEqual(0.005);
  });

  it('裁边：四周留短边的 2%（至少 2 个像素），章靠着图边时不超出', () => {
    const scene = buildScene({ ink: 'red', paper: 'white', width: 600, height: 500 });
    const result = extract(scene)!;
    const tight = tightBounds(result);
    const inkWidth = tight.right - tight.left + 1;
    const inkHeight = tight.bottom - tight.top + 1;
    const margin = Math.max(2, Math.round(Math.min(inkWidth, inkHeight) * 0.02));
    expect(tight.left).toBe(margin);
    expect(tight.top).toBe(margin);
    expect(result.width - 1 - tight.right).toBe(margin);
    expect(result.height - 1 - tight.bottom).toBe(margin);
    // 数据大小和范围一致
    expect(result.data.length).toBe(result.width * result.height * 4);
    expect(result.bounds.width).toBe(result.width);
    expect(result.bounds.height).toBe(result.height);

    // 印迹一直铺到图边：范围不超出图
    const data = new Uint8ClampedArray(300 * 300 * 4);
    for (let p = 0; p < 300 * 300; p++) data.set([255, 255, 255, 255], p * 4);
    for (let y = 100; y < 300; y++) {
      for (let x = 120; x < 300; x++) data.set([210, 25, 30, 255], (y * 300 + x) * 4);
    }
    const edge = extractStamp({ data, width: 300, height: 300 }, DEFAULT_STAMP_EXTRACT_OPTIONS)!;
    // 印迹 180×200，短边的 2% 取整是 4，右边、下边已经到头，不再往外留
    expect(edge.bounds).toEqual({ x: 116, y: 96, width: 184, height: 204 });
    expect(edge.width).toBe(184);
    expect(edge.height).toBe(204);
  });

  it('保留原色：半透明的边上颜色不发白也不发黑', () => {
    const scene = buildScene({ ink: 'red', paper: 'dusk', blackText: true });
    const solid = extract(scene)!;
    const original = extract(scene, { colorMode: 'original' })!;
    const luma = (r: number, g: number, b: number) => 0.299 * r + 0.587 * g + 0.114 * b;
    const base = luma(solid.data[0]!, solid.data[1]!, solid.data[2]!);
    let sum = 0;
    let count = 0;
    for (let i = 0; i < original.data.length; i += 4) {
      const a = original.data[i + 3]!;
      if (a === 0 || a === 255) continue;
      sum += luma(original.data[i]!, original.data[i + 1]!, original.data[i + 2]!) - base;
      count++;
    }
    expect(count).toBeGreaterThan(500);
    expect(Math.abs(sum / count)).toBeLessThanOrEqual(20);
    expect(distinctColors(original)).toBeGreaterThan(50);
  });

  it('干净的白纸扫描件，抹平光照之后一点没变', () => {
    const scene = buildScene({ ink: 'red', paper: 'white', blackText: true });
    const flat = flattenIllumination(scene.photo);
    let worst = 0;
    for (let i = 0; i < scene.photo.data.length; i++) {
      worst = Math.max(worst, Math.abs(flat.rgb[i]! - scene.photo.data[i]!));
    }
    expect(worst).toBeLessThanOrEqual(1);
    expect(flat.noise).toBeLessThanOrEqual(2);
  });

  it('灰黄纸、左暗右亮：抹平之后纸是白的', () => {
    const scene = buildScene({ ink: 'red', paper: 'dusk' });
    const flat = flattenIllumination(scene.photo);
    let paper = 0;
    let white = 0;
    for (let p = 0; p < scene.width * scene.height; p++) {
      if (scene.stamp[p]! > 0.02) continue;
      paper++;
      if (flat.rgb[p * 4]! >= 245 && flat.rgb[p * 4 + 1]! >= 245 && flat.rgb[p * 4 + 2]! >= 245)
        white++;
    }
    expect(white / paper).toBeGreaterThanOrEqual(0.99);
  });

  it('噪点大小估得出来', () => {
    // 纸是 220 的灰，不到 255，噪点不会被截平；抹平之后纸变成 255，噪点跟着放大 255/220 倍
    const width = 200;
    const height = 160;
    const data = new Uint8ClampedArray(width * height * 4);
    const random = seeded(11);
    for (let p = 0; p < width * height; p++) {
      for (let c = 0; c < 3; c++) data[p * 4 + c] = 220 + 6 * gaussian(random);
      data[p * 4 + 3] = 255;
    }
    const flat = flattenIllumination({ data, width, height });
    const expected = 6 * (255 / 220);
    expect(flat.noise).toBeGreaterThan(expected * 0.85);
    expect(flat.noise).toBeLessThan(expected * 1.15);
    // 干净的图是 0
    const clean = new Uint8ClampedArray(width * height * 4).fill(240);
    expect(flattenIllumination({ data: clean, width, height }).noise).toBe(0);
  });

  it('强度超出 0–100 或不是数字也能用', () => {
    const scene = buildScene({ ink: 'red', paper: 'white', width: 240, height: 240 });
    for (const strength of [-50, 1000, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(extract(scene, { strength })).not.toBeNull();
    }
  });

  it('1600×1600 的耗时（只打印，不当断言）', () => {
    const scene = buildScene({
      width: 1600,
      height: 1600,
      ink: 'red',
      paper: 'dusk',
      blackText: true,
      noise: 4,
    });
    // 第一次含 JIT 预热，再量几次
    const rounds: string[] = [];
    let flat = flattenIllumination(scene.photo);
    for (let round = 0; round < 3; round++) {
      const t0 = performance.now();
      flat = flattenIllumination(scene.photo);
      const t1 = performance.now();
      const result = extractStamp(scene.photo, DEFAULT_STAMP_EXTRACT_OPTIONS, flat);
      const t2 = performance.now();
      extractStamp(scene.photo, { ...DEFAULT_STAMP_EXTRACT_OPTIONS, strength: 70 }, flat);
      const t3 = performance.now();
      expect(result).not.toBeNull();
      rounds.push(
        `抹平光照 ${(t1 - t0).toFixed(0)} ms，第一次提取 ${(t2 - t1).toFixed(0)} ms，` +
          `拖滑块重算 ${(t3 - t2).toFixed(0)} ms，合计 ${(t2 - t0).toFixed(0)} ms`,
      );
    }
    console.log(`提取印章 1600×1600：\n  ${rounds.join('\n  ')}`);
    const m = measureScene(scene, extractStamp(scene.photo, DEFAULT_STAMP_EXTRACT_OPTIONS, flat));
    expect(m.kept).toBeGreaterThanOrEqual(0.98);
    expect(m.leftover).toBeLessThanOrEqual(0.005);
  });
});
