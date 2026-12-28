/**
 * 拖着、点了卡片等着放的东西长什么样（《交互设计》4.1）：生成的组件向宿主要（`comp.preview`），解成能画的图；
 * 没有宿主的模拟文档只知道大小，画空框；图片、印章、签名就是选的那张图。
 */
import { MAX_IMAGE_FILE_BYTES } from '@magpdf/protocol';
import type { CompPreview } from '@magpdf/protocol';
import { componentDefaults, mockComponentObject } from '../document/components';
import type { PlaceableComponent } from '../document/components';
import type { CarryBox } from '../document/carryPlacement';
import { imageHeaderOf } from '../document/imageSize';
import type { ImageHeader } from '../document/imageSize';
import type { EditorHost } from '../shell/editorHost';

/** 生成的组件的预览：占的框（相对放下的那一点）和图；`image` 是 null 时画空框（模拟文档）。 */
export interface PreviewGraphic extends CarryBox {
  readonly image: CanvasImageSource | null;
}

/** 选好的图片文件：文件头（按引擎的规矩算放下多大）和解好的图（解不出来时画空框）。 */
export interface ImageGraphic {
  readonly header: ImageHeader;
  readonly image: CanvasImageSource | null;
}

export interface ComponentPreviews {
  /** 这种组件按默认参数生成的样子；要不到是 null（下次再要）。 */
  load(kind: PlaceableComponent): Promise<PreviewGraphic | null>;
}

/** 引擎给的 PNG 解成能画的图。 */
function decodePng(png: string): Promise<ImageBitmap> {
  const bytes = Uint8Array.from(atob(png), (char) => char.charCodeAt(0));
  return createImageBitmap(new Blob([bytes], { type: 'image/png' }));
}

/** 向 `request` 要预览的那一种：同一份应答只解一次图。 */
export function enginePreviews(
  request: (kind: PlaceableComponent) => Promise<CompPreview>,
): ComponentPreviews {
  const decoded = new WeakMap<CompPreview, Promise<PreviewGraphic>>();
  return {
    async load(kind) {
      try {
        const preview = await request(kind);
        let graphic = decoded.get(preview);
        if (!graphic) {
          const { left, top, width, height, png } = preview;
          graphic = decodePng(png).then((image) => ({ left, top, width, height, image }));
          decoded.set(preview, graphic);
          graphic.catch(() => decoded.delete(preview));
        }
        return await graphic;
      } catch (error) {
        console.warn('没能要到组件预览', kind, error);
        return null;
      }
    },
  };
}

/** 模拟文档：按模拟对象的大小画空框。 */
export const mockPreviews: ComponentPreviews = {
  load(kind) {
    const { bbox } = mockComponentObject('preview', kind, componentDefaults(kind), { x: 0, y: 0 });
    const { x: left, y: top, width, height } = bbox;
    return Promise.resolve({ left, top, width, height, image: null });
  },
};

const byHost = new WeakMap<EditorHost, ComponentPreviews>();

/** 这个宿主的预览（每个宿主一份，画布、组件面板用同一份）；没有宿主、宿主给不了时按模拟文档画空框。 */
export function componentPreviewsOf(host: EditorHost | null | undefined): ComponentPreviews {
  if (!host?.componentPreview) return mockPreviews;
  let previews = byHost.get(host);
  if (!previews) {
    previews = enginePreviews((kind) => host.componentPreview!(kind));
    byHost.set(host, previews);
  }
  return previews;
}

function readBytes(file: File): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(file);
  });
}

/** 选好的图片：太大、不是 PNG 或 JPEG、读不出来时是 null（放的时候引擎会说原因）。 */
export async function loadImageGraphic(file: File): Promise<ImageGraphic | null> {
  if (file.size > MAX_IMAGE_FILE_BYTES) return null;
  try {
    const header = imageHeaderOf(await readBytes(file));
    if (!header) return null;
    // 默认按 EXIF 方向转正，和引擎一样
    const image =
      typeof createImageBitmap === 'function'
        ? await createImageBitmap(file).catch(() => null)
        : null;
    return { header, image };
  } catch (error) {
    console.warn('读不出选的图片', error);
    return null;
  }
}
