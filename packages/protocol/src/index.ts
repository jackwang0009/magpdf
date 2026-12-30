/**
 * 界面与引擎之间的协议类型。
 *
 * 消息、事件和错误码在 Rust 侧定义（`engine/magpdf-ipc`），运行 `cargo test -p magpdf-ipc` 时生成到
 * `src/generated/`；组件参数定义在 `engine/magpdf-components`，`cargo test -p magpdf-components` 时生成到同一个目录（方案 3.1：`packages/protocol`，带协议版本号）。这里再导出生成的内容，
 * 手写部分只保留生成器给不出的基础类型和判断函数。
 */
import { PROTOCOL_VERSION } from './generated/constants';

export {
  ANNOT_ITEMS_MAX,
  ANNOT_TEXT_MAX_CHARS,
  CALIBRATION_CROSS_MM,
  CALIBRATION_MIN_PAPER_MM,
  ERROR_CODE,
  EVENT,
  EXPORT_MAX_PIXELS,
  FIELD_NAME_MAX_CHARS,
  OBJECT_NAME_MAX_CHARS,
  FONT_DOCUMENT_MAX_PAGES,
  FORM_EXPLODE_MAX_OBJECTS,
  IMAGE_CROP_MIN_MM,
  IMPOSE_CELL_MIN_MM,
  IMPOSE_GAP_MAX_MM,
  IMPOSE_MAX_COPIES,
  IMPOSE_MAX_PLACED,
  IMPOSE_MAX_SIDE,
  IMPOSE_SHEET_MAX_MM,
  IMPOSE_SHEET_MIN_MM,
  LINE_WIDTH_MAX_PT,
  LINE_WIDTH_MIN_PT,
  MAX_IMAGE_FILE_BYTES,
  METHOD,
  OBJ_LIST_MAX,
  PER_SHEET_CHOICES,
  PER_SHEET_GAP_MM,
  PROTOCOL_VERSION,
  RENDER_REGION_DPI_MAX,
  RENDER_REGION_DPI_MIN,
  RENDER_REGION_MAX_PIXELS,
  SEAM_SEAL_MAX_PAGES,
  TRANSFORM_ITEMS_MAX,
  TAB_ORDER_MAX,
  TEXT_NAME_MAX_CHARS,
  TEXT_RECTS_MAX,
} from './generated/constants';
export type * from './messages';
// 组件参数定义（《组件参数定义》），由 `cargo test -p magpdf-components` 生成
export {
  AMOUNT_TABLES,
  COMPONENT_DEFS,
  FREIGHT_TABLES,
  PARAM_MESSAGES,
} from './generated/componentDefs';
export type {
  AdviceLevel,
  Choice,
  ComponentDef,
  NumberFormat,
  ParamDef,
  ParamType,
  VisibleWhen,
} from './generated/componentDefs';

/** 文档版本号：每条命令携带，引擎按版本顺序推送变更事件（方案 3.1 快照同步）。 */
export type DocumentVersion = number & { readonly __brand: 'DocumentVersion' };

export function asDocumentVersion(n: number): DocumentVersion {
  if (!Number.isInteger(n) || n < 0) {
    throw new RangeError(`文档版本号必须是非负整数，收到 ${n}`);
  }
  return n as DocumentVersion;
}

/** 判断引擎上报的协议版本能否与本界面协作（方案 3.1：主进程启动引擎时检查版本一致）。 */
export function isCompatibleProtocol(engineVersion: number): boolean {
  return engineVersion === PROTOCOL_VERSION;
}
