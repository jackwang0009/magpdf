// 本文件由 magpdf-ipc 的测试 export_protocol_constants 生成（cargo test -p magpdf-ipc），不要手工修改。

/** 协议版本：不兼容修改时加 1（《接口协议》第 4 节）。 */
export const PROTOCOL_VERSION = 1 as const;

/** 方法名（《接口协议》第 4、6 节，以及 V06 原型的测量方法）。 */
export const METHOD = {
  SESSION_HELLO: 'session.hello',
  SESSION_PING: 'session.ping',
  SESSION_SHUTDOWN: 'session.shutdown',
  SESSION_CONFIGURE: 'session.configure',
  DOC_OPEN: 'doc.open',
  DOC_CREATE_BLANK: 'doc.createBlank',
  DOC_EXPORT_TEMPLATE: 'doc.exportTemplate',
  DOC_CREATE_BUILTIN: 'doc.createBuiltin',
  TEMPLATE_BUILTINS: 'template.builtins',
  TEMPLATE_INSPECT: 'template.inspect',
  OVERLAY_BASE_PAGE: 'overlay.basePage',
  DOC_CREATE_OVERLAY: 'doc.createOverlay',
  DOC_CLOSE: 'doc.close',
  DOC_UNLOCK: 'doc.unlock',
  DOC_SAVE: 'doc.save',
  DOC_WRITE_COPY: 'doc.writeCopy',
  DOC_SNAPSHOT: 'doc.snapshot',
  OBJ_LIST: 'obj.list',
  OBJ_HIT_TEST: 'obj.hitTest',
  OBJ_GET: 'obj.get',
  OBJ_IMAGE_CROP: 'obj.imageCrop',
  OBJ_IMAGE_SOURCE: 'obj.imageSource',
  OBJ_EXPORT_IMAGE: 'obj.exportImage',
  TEXT_LINE: 'text.line',
  TEXT_CHECK_TEXT: 'text.checkText',
  TEXT_CHECK_NUMBERS: 'text.checkNumbers',
  TEXT_NAMES: 'text.names',
  TEXT_PAGE: 'text.page',
  TEXT_RECTS: 'text.rects',
  ANNOT_LIST: 'annot.list',
  ANNOT_MOVE: 'annot.move',
  ANNOT_DELETE: 'annot.delete',
  EDIT_TRANSFORM: 'edit.transform',
  EDIT_TRANSFORM_EACH: 'edit.transformEach',
  EDIT_SET_TEXT: 'edit.setText',
  EDIT_SET_TEXT_FONT: 'edit.setTextFont',
  EDIT_SET_STYLE: 'edit.setStyle',
  FONT_SYSTEM: 'font.system',
  FONT_DOCUMENT: 'font.document',
  COLOR_DOCUMENT: 'color.document',
  COLOR_OBJECTS: 'color.objects',
  COLOR_PICK: 'color.pick',
  COLOR_SHOW: 'color.show',
  EDIT_Z_ORDER: 'edit.zOrder',
  EDIT_DELETE: 'edit.delete',
  CLIPBOARD_COPY: 'clipboard.copy',
  EDIT_PASTE: 'edit.paste',
  EDIT_DUPLICATE: 'edit.duplicate',
  EDIT_GROUP: 'edit.group',
  EDIT_UNGROUP: 'edit.ungroup',
  EDIT_REGROUP: 'edit.regroup',
  EDIT_SET_META: 'edit.setMeta',
  EDIT_EXPLODE_FORM: 'edit.explodeForm',
  EDIT_CROP_IMAGE: 'edit.cropImage',
  EDIT_SET_CLIP: 'edit.setClip',
  EDIT_REPLACE_IMAGE: 'edit.replaceImage',
  EDIT_INSERT_SHAPE: 'edit.insertShape',
  PAGE_ROTATE: 'page.rotate',
  PAGE_DESKEW: 'page.deskew',
  PAGE_SET_CROP_BOX: 'page.setCropBox',
  PAGE_DELETE: 'page.delete',
  PAGE_INSERT: 'page.insert',
  PAGE_MOVE: 'page.move',
  PAGE_EXTRACT: 'page.extract',
  HISTORY_UNDO: 'history.undo',
  HISTORY_REDO: 'history.redo',
  HISTORY_LIST: 'history.list',
  HISTORY_JUMP: 'history.jump',
  COMP_PLACE: 'comp.place',
  COMP_PREVIEW: 'comp.preview',
  COMP_PLACE_IMAGE: 'comp.placeImage',
  COMP_PLACE_SEAM_SEAL: 'comp.placeSeamSeal',
  COMP_UPDATE: 'comp.update',
  COMP_SET_FIELD: 'comp.setField',
  COMP_SET_TAB_ORDER: 'comp.setTabOrder',
  COMP_DISSOLVE: 'comp.dissolve',
  BARCODE_READ: 'barcode.read',
  FIDELITY_CHECK: 'fidelity.check',
  BATCH_CHECK: 'batch.check',
  BATCH_PREPARE: 'batch.prepare',
  BATCH_CHECK_TABLE: 'batch.checkTable',
  BATCH_PREPARE_TABLE: 'batch.prepareTable',
  SPLIT_DETECT: 'split.detect',
  PRINT_PREVIEW: 'print.preview',
  PRINT_CHECK: 'print.check',
  PRINT_CALIBRATION: 'print.calibration',
  OCR_PAGE: 'ocr.page',
  OCR_APPLY_LAYER: 'ocr.applyLayer',
  OCR_PAGE_KINDS: 'ocr.pageKinds',
  OCR_CLEAR_CACHE: 'ocr.clearCache',
  OCR_APPLY_LAYERS: 'ocr.applyLayers',
  RENDER_TILES: 'render.tiles',
  RENDER_CANCEL: 'render.cancel',
  RENDER_THUMBNAIL: 'render.thumbnail',
  RENDER_REGION: 'render.region',
  TILE_FETCH: 'tile.fetch',
  BENCH_ECHO: 'bench.echo',
  BENCH_ROUNDTRIP: 'bench.roundtrip',
  BENCH_ENGINE: 'bench.engine',
  BENCH_STALL: 'bench.stall',
} as const;

/** 事件名（《接口协议》第 7 节）。 */
export const EVENT = {
  DOC_CHANGED: 'doc.changed',
  DOC_SAVED: 'doc.saved',
  RENDER_TILE_READY: 'render.tileReady',
  FIDELITY_RESULT: 'fidelity.result',
  ENGINE_BUSY: 'engine.busy',
  ENGINE_RESTARTING: 'engine.restarting',
  ENGINE_RESTORED: 'engine.restored',
  ENGINE_FAILED: 'engine.failed',
  JOB_PROGRESS: 'job.progress',
  JOB_DONE: 'job.done',
  JOB_FAILED: 'job.failed',
} as const;

/** 错误码（《接口协议》第 8 节）。 */
export const ERROR_CODE = {
  E_PROTOCOL: 1001,
  E_ENGINE_RESTARTED: 1002,
  E_CANCELLED: 1003,
  E_FILE_NOT_FOUND: 2001,
  E_PASSWORD_REQUIRED: 2002,
  E_PASSWORD_WRONG: 2003,
  E_FILE_DAMAGED: 2004,
  E_UNSUPPORTED: 2005,
  E_PERMISSION_DENIED: 2006,
  E_WRITE_FAILED: 2007,
  E_SIGNED_FULL_SAVE: 2008,
  E_VERSION_CONFLICT: 3001,
  E_OBJECT_NOT_FOUND: 3002,
  E_OBJECT_LOCKED: 3003,
  E_PAGE_OVERLAY_ONLY: 3004,
  E_INVALID_ARGUMENT: 3005,
  E_TILE_GENERATION_STALE: 3006,
  E_TEXT_NOT_EDITABLE: 4001,
  E_FONT_NOT_EMBEDDABLE: 4002,
  E_FONT_UNUSABLE: 4003,
  E_FORM_NOT_EXPLODABLE: 4004,
  E_ANNOT_FIXED: 4005,
  E_COMP_INVALID: 5001,
  E_COMP_TOO_NEW: 5002,
  E_SEAL_PASSWORD: 5003,
  E_TABLE_UNREADABLE: 5004,
  E_TABLE_GONE: 5005,
  E_PRINTER_NOT_FOUND: 6001,
  E_PRINT_FAILED: 6002,
  E_OCR_UNAVAILABLE: 8001,
  E_OCR_BUSY: 8002,
  E_OCR_FAILED: 8003,
  E_INTERNAL: 9001,
} as const;

/** `obj.list` 一次最多返回的条数；对象更多的页面用 `offset` 分几次取（《接口协议》5.3）。 */
export const OBJ_LIST_MAX = 2000 as const;
export const SEAM_SEAL_MAX_PAGES = 200 as const;
export const FIELD_NAME_MAX_CHARS = 40 as const;
export const OBJECT_NAME_MAX_CHARS = 200 as const;
export const TEXT_NAME_MAX_CHARS = 40 as const;
export const TRANSFORM_ITEMS_MAX = 5000 as const;
export const TEXT_RECTS_MAX = 1000 as const;
export const ANNOT_ITEMS_MAX = 2000 as const;
export const ANNOT_TEXT_MAX_CHARS = 40 as const;
export const IMPOSE_MAX_SIDE = 20 as const;
export const IMPOSE_MAX_COPIES = 1000 as const;
export const IMPOSE_MAX_PLACED = 20000 as const;
export const IMPOSE_SHEET_MIN_MM = 20 as const;
export const IMPOSE_SHEET_MAX_MM = 2000 as const;
export const IMPOSE_CELL_MIN_MM = 5 as const;
export const IMPOSE_GAP_MAX_MM = 100 as const;
export const PER_SHEET_CHOICES = [2, 4, 6, 9, 16] as const;
export const PER_SHEET_GAP_MM = 3 as const;
export const IMAGE_CROP_MIN_MM = 1 as const;
export const LINE_WIDTH_MIN_PT = 0.1 as const;
export const LINE_WIDTH_MAX_PT = 50 as const;
export const TAB_ORDER_MAX = 500 as const;
export const EXPORT_MAX_PIXELS = 70000000 as const;
export const CALIBRATION_CROSS_MM = 20 as const;
export const CALIBRATION_MIN_PAPER_MM = 60 as const;
export const FORM_EXPLODE_MAX_OBJECTS = 5000 as const;
/** `render.region` 的分辨率范围（每英寸像素）和像素上限。 */
export const RENDER_REGION_DPI_MIN = 36 as const;
export const RENDER_REGION_DPI_MAX = 1200 as const;
export const RENDER_REGION_MAX_PIXELS = 16000000 as const;
export const FONT_DOCUMENT_MAX_PAGES = 100 as const;
export const MAX_IMAGE_FILE_BYTES = 25165824 as const;
