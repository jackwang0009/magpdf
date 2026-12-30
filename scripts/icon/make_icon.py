"""生成应用图标 apps/desktop/src-tauri/icons/icon.ico。

    python scripts/icon/make_icon.py                 重新生成 icon.ico
    python scripts/icon/make_icon.py --preview x.png 另存一张对照图（浅色、深色背景上各种大小）

要装 Pillow 和 numpy（pip install -r scripts/icon/requirements.txt）。

图标的样子：后面两张彩色的纸（橙、绿）扇形展开，前面一张蓝紫渐变的页，带折角、两行字和白色条码——
“一批标签”。图在 1024×1024 的格子里按坐标画，先画成 2048 像素再缩到各个大小；24 像素以下用简化的画法
（纸大一点、条码只剩四根、没有字和影子），不然缩小以后糊成一片。

换图标以后要重新编主程序（build.rs 盯着 icon.ico），安装包也要重打。
"""

import argparse
import io
import math
import struct
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

REPO = Path(__file__).resolve().parents[2]
ICO = REPO / 'apps' / 'desktop' / 'src-tauri' / 'icons' / 'icon.ico'

MASTER = 2048
K = MASTER / 1024.0
#: icon.ico 里带的大小（和 Windows 在 100%–250% 缩放下取的大小对得上）
SIZES = [16, 20, 24, 32, 40, 48, 64, 128, 256]
#: 不超过这个大小的用简化的画法
SMALL_UP_TO = 24


def rgba(color, alpha=255):
    if not isinstance(color, str):
        return color
    h = color.lstrip('#')
    return (int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16), alpha)


def rotate(points, degrees, centre):
    a = math.radians(degrees)
    ca, sa = math.cos(a), math.sin(a)
    cx, cy = centre
    return [((x - cx) * ca - (y - cy) * sa + cx, (x - cx) * sa + (y - cy) * ca + cy) for x, y in points]


def round_poly(points, radii, steps=14):
    """把多边形的每个角按给的半径磨圆（二次曲线）。"""
    n = len(points)
    if isinstance(radii, (int, float)):
        radii = [radii] * n
    out = []
    for i in range(n):
        p0, p1, p2 = points[i - 1], points[i], points[(i + 1) % n]
        d1, d2 = math.dist(p0, p1), math.dist(p1, p2)
        r = min(radii[i], d1 / 2, d2 / 2)
        if r <= 0:
            out.append(p1)
            continue
        a = (p1[0] + (p0[0] - p1[0]) * r / d1, p1[1] + (p0[1] - p1[1]) * r / d1)
        b = (p1[0] + (p2[0] - p1[0]) * r / d2, p1[1] + (p2[1] - p1[1]) * r / d2)
        for s in range(steps + 1):
            t = s / steps
            out.append(
                (
                    (1 - t) ** 2 * a[0] + 2 * (1 - t) * t * p1[0] + t * t * b[0],
                    (1 - t) ** 2 * a[1] + 2 * (1 - t) * t * p1[1] + t * t * b[1],
                )
            )
    return out


def rect(x0, y0, x1, y1):
    return [(x0, y0), (x1, y0), (x1, y1), (x0, y1)]


def mask_of(points):
    mask = Image.new('L', (MASTER, MASTER), 0)
    ImageDraw.Draw(mask).polygon([(x * K, y * K) for x, y in points], fill=255)
    return mask


def gradient(p0, p1, stops):
    """从 p0 到 p1 的线性渐变。stops 是 [(位置 0–1, 颜色)]。"""
    ys, xs = np.mgrid[0:MASTER, 0:MASTER].astype(np.float32)
    x0, y0, x1, y1 = p0[0] * K, p0[1] * K, p1[0] * K, p1[1] * K
    dx, dy = x1 - x0, y1 - y0
    t = np.clip(((xs - x0) * dx + (ys - y0) * dy) / (dx * dx + dy * dy), 0, 1)
    at = [position for position, _ in stops]
    colours = [np.array(rgba(colour), dtype=np.float32) for _, colour in stops]
    out = np.zeros((MASTER, MASTER, 4), dtype=np.float32)
    for channel in range(4):
        out[..., channel] = np.interp(t, at, [c[channel] for c in colours])
    return Image.fromarray(out.astype(np.uint8), 'RGBA')


def fill(image, shape, paint, alpha=1.0):
    """把 shape（点的列表或者现成的蒙版）用 paint（颜色或者渐变图）涂到 image 上。"""
    mask = shape if isinstance(shape, Image.Image) else mask_of(shape)
    layer = paint.copy() if isinstance(paint, Image.Image) else Image.new('RGBA', (MASTER, MASTER), rgba(paint))
    a = np.asarray(layer.getchannel('A'), dtype=np.float32) * (np.asarray(mask, dtype=np.float32) / 255.0) * alpha
    layer.putalpha(Image.fromarray(a.astype(np.uint8), 'L'))
    image.alpha_composite(layer)


def shadow(image, shape, dx=0, dy=14, blur=26, alpha=0.35, colour='#000000', clip=None):
    mask = shape if isinstance(shape, Image.Image) else mask_of(shape)
    cast = Image.new('L', (MASTER, MASTER), 0)
    cast.paste(mask, (round(dx * K), round(dy * K)))
    cast = cast.filter(ImageFilter.GaussianBlur(blur * K))
    if clip is not None:
        both = np.asarray(cast, dtype=np.float32) * np.asarray(clip, dtype=np.float32) / 255
        cast = Image.fromarray(both.astype(np.uint8), 'L')
    fill(image, cast, colour, alpha)


def bar(x0, y0, x1, y1, radius):
    return round_poly(rect(x0, y0, x1, y1), radius, steps=8)


def barcode(image, x0, y0, x1, y1, pattern, paint, radius):
    """pattern 是条、空、条……的宽度（比例），铺满 x0–x1。"""
    unit = (x1 - x0) / sum(pattern)
    x = x0
    for i, width in enumerate(pattern):
        if i % 2 == 0:
            fill(image, bar(x, y0, x + width * unit, y1, radius), paint)
        x += width * unit


def draw(small):
    image = Image.new('RGBA', (MASTER, MASTER), (0, 0, 0, 0))
    width, height = (540, 700) if small else (500, 660)
    cx, top = 512, (120 if small else 150)
    x0, x1, y0, y1 = cx - width / 2, cx + width / 2, top, top + height
    radius = 92 if small else 76
    sheet = round_poly(rect(x0, y0, x1, y1), radius)
    # 后面两张：绕着下方的一点左右各转开
    # 小图上转得少一点：整个图更接近方形，缩到 16 像素时纸还够高
    pivot = (cx, y1 + (120 if small else 250))
    angle = 13 if small else 17
    behind = (
        (rotate(sheet, -angle, pivot), -200, '#FFC532', '#FF8A1F'),
        (rotate(sheet, angle, pivot), 200, '#2EE6A8', '#0BA5A0'),
    )
    for points, shift, light, dark in behind:
        if not small:
            shadow(image, points, dy=14, blur=20, alpha=0.25, colour='#0F172A')
        fill(image, points, gradient((x0 + shift, y0), (x1 + shift, y1), [(0, light), (1, dark)]))
    # 前面一张：右上角折进来
    cut = 200 if small else 170
    fy0, fy1 = y0 + 40, y1 + 40
    front = round_poly(
        [(x0, fy0), (x1 - cut, fy0), (x1, fy0 + cut), (x1, fy1), (x0, fy1)],
        [radius, 26, 26, radius, radius],
    )
    front_mask = mask_of(front)
    shadow(image, front_mask, dy=16, blur=26, alpha=0.38, colour='#0F172A')
    fill(image, front_mask, gradient((x0, y0), (x1, fy1), [(0, '#3FA2FF'), (0.55, '#5865F9'), (1, '#8B4DF5')]))
    # 左上来的一点亮光
    glow = gradient((x0, y0), (x0 + 260, y0 + 520), [(0, (255, 255, 255, 56)), (1, (255, 255, 255, 0))])
    fill(image, front_mask, glow)
    fold = round_poly([(x1 - cut, fy0), (x1, fy0 + cut), (x1 - cut, fy0 + cut)], [10, 10, 46 if small else 36])
    shadow(image, fold, dx=-8, dy=12, blur=14, alpha=0.30, colour='#1E1B4B', clip=front_mask)
    fill(image, fold, gradient((x1 - cut, fy0), (x1, fy0 + cut), [(0, '#FFFFFF'), (1, '#D6E2FF')]))
    white = '#FFFFFF'
    if small:
        barcode(image, x0 + 70, y0 + 330, x1 - 70, y1 - 40, [3, 2.2, 2, 2.2, 4, 2.2, 3], white, 10)
    else:
        fill(image, bar(x0 + 64, y0 + 250, x0 + 250, y0 + 296, 23), white, 0.96)
        fill(image, bar(x0 + 64, y0 + 330, x0 + 340, y0 + 376, 23), white, 0.68)
        pattern = [3, 2, 1.5, 2, 4, 2, 1.5, 2.5, 3, 2, 1.5, 2, 4, 2, 2.5]
        barcode(image, x0 + 64, y0 + 440, x1 - 64, y1 - 30, pattern, white, 6)
    return fit(image)


def fit(image, margin=0.035):
    """整个图放大到撑满画布（四周留 margin），居中。"""
    ys, xs = np.nonzero(np.asarray(image.getchannel('A')) > 40)
    x0, x1, y0, y1 = xs.min(), xs.max() + 1, ys.min(), ys.max() + 1
    room = MASTER * (1 - 2 * margin)
    k = min(room / (x1 - x0), room / (y1 - y0))
    scaled = image.resize((round(MASTER * k), round(MASTER * k)), Image.LANCZOS)
    cx, cy = (x0 + x1) / 2 * k, (y0 + y1) / 2 * k
    wide = Image.new('RGBA', (MASTER * 2, MASTER * 2), (0, 0, 0, 0))
    wide.paste(scaled, (round(MASTER - cx), round(MASTER - cy)))
    return wide.crop((MASTER // 2, MASTER // 2, MASTER // 2 + MASTER, MASTER // 2 + MASTER))


def render_all(sizes):
    masters = {small: draw(small) for small in {size <= SMALL_UP_TO for size in sizes}}
    return {size: masters[size <= SMALL_UP_TO].resize((size, size), Image.LANCZOS) for size in sizes}


def write_ico(images, path):
    """每个大小一张 PNG 装进 .ico（Windows Vista 以后都认）。"""
    blobs = []
    for size in sorted(images):
        data = io.BytesIO()
        images[size].save(data, 'PNG', optimize=True)
        blobs.append((size, data.getvalue()))
    out = struct.pack('<HHH', 0, 1, len(blobs))
    offset = 6 + 16 * len(blobs)
    for size, blob in blobs:
        out += struct.pack('<BBBBHHII', size % 256, size % 256, 0, 0, 1, 32, len(blob), offset)
        offset += len(blob)
    path.write_bytes(out + b''.join(blob for _, blob in blobs))


def write_preview(path):
    pad, big, smalls = 28, 256, [64, 48, 32, 24, 20, 16]
    images = render_all([big, *smalls])
    width = pad * 3 + big + sum(size + 18 for size in smalls) + 250
    out = Image.new('RGB', (width * 2, big + pad * 2), (255, 255, 255))
    for column, background in enumerate([(243, 243, 243), (32, 32, 32)]):
        ox = column * width
        ImageDraw.Draw(out).rectangle([ox, 0, ox + width, out.height], fill=background)
        out.paste(images[big], (ox + pad, pad), images[big])
        x = ox + pad * 2 + big
        for size in smalls:
            out.paste(images[size], (x, pad + big - size), images[size])
            x += size + 18
        # 16、32 像素的放大了看每个像素
        for size, times, y in ((16, 6, pad), (32, 4, pad + 110)):
            zoomed = images[size].resize((size * times, size * times), Image.NEAREST)
            out.paste(zoomed, (x + 10, y), zoomed)
    out.save(path)


def main():
    parser = argparse.ArgumentParser(description='生成 MagPDF 的应用图标')
    parser.add_argument('--preview', metavar='PNG', help='另存一张对照图')
    args = parser.parse_args()
    write_ico(render_all(SIZES), ICO)
    print(f'{ICO.relative_to(REPO).as_posix()}: {ICO.stat().st_size} bytes, sizes {SIZES}')
    if args.preview:
        write_preview(Path(args.preview))


if __name__ == '__main__':
    main()
