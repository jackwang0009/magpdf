//! PDFium 专用线程（方案 3.3）。
//!
//! PDFium 不是线程安全的，所有调用都在一个专用线程上串行执行；通信线程只把任务投递进来，PDFium 忙时
//! 仍能应答 `session.ping`。线程持有 PDFium 的 [`Library`] 与已打开的文档，并负责分配 docId。
//! 每份文档是一个编辑会话（[`Session`]）：对象编号、撤销栈和文档版本号都在里面。
//!
//! 任务队列空下来的时候，线程给显示过的页面做保真校验（方案 2.3“提前进行”），一次一页，
//! 做完一页就回头看有没有新任务。结论经 [`Notice`] 告诉通信线程。

use base64::{Engine as _, engine::general_purpose::STANDARD};
use std::collections::hash_map::RandomState;
use std::collections::{BTreeMap, BTreeSet, HashSet, VecDeque};
use std::hash::BuildHasher;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use crate::ocr::OcrBitmap;
use crate::region;
use anyhow::{Context, Result};
use magpdf_engine::batch::{
    self, BatchError, BatchReport, SerialBatch, TableCheck, TemplateColumns,
};
use magpdf_engine::builtin::{self, BuiltinError};
use magpdf_engine::calibration::{self, CalibrationError, CalibrationPage};
use magpdf_engine::component::{CheckboxOptions, ComponentKind, ComponentSpec, OwnedValue};
use magpdf_engine::component_preview::{ComponentPreview, preview_component};
use magpdf_engine::edit::{
    Change, Clipboard, Dissolved, EditError, FontRequest, History, HitMode, ImageCropView,
    LineText, ObjectId, ObjectStyle, ObjectSummary, ObjectText, OriginalData, Paint, PathStyle,
    SeamPlaced, Session, ShapeSpec, TextCheck, TextFontOutcome, TextOutcome, TextScope, ZOrder,
};
use magpdf_engine::fonts::{FontCache, PageFont};
use magpdf_engine::image_component::{ImageAsset, ImageKind, SealPicture, SeamEdge};
use magpdf_engine::number_check;
use magpdf_engine::ocr_layer::OcrLayer;
use magpdf_engine::overlay::{self, Base, BaseCut, BasePreview, OverlayError};
use magpdf_engine::permissions;
use magpdf_engine::prepare;
use magpdf_engine::print_forms;
use magpdf_engine::save::{SaveError, write_replacing};
use magpdf_engine::scan_page::PageKind;
use magpdf_engine::split::{self, Detected};
use magpdf_ipc::messages::{
    AnnotSummary, BarcodeReadParams, BatchTableOptions, BlendMode, BuiltinTemplate, CheckboxParams,
    Color, CompPreview, ComponentParamValue, ComponentParams, DocInfo, DocPermissions,
    ExportFormat, ImageSource, MAX_BLANK_PAGES, MAX_BLANK_SIDE_PT, ObjectColors, OverlayBasePage,
    PerSheet, PickedColor, PlacedPage, PrintAnnotations, PrintCheck, PrintLayoutCalibrationParams,
    PrintLayoutCheckParams, PrintLayoutPreviewParams, PrintPreview, SaveMode,
    TemplateInspectParams, TemplatePreview, TextCheckNumbersParams, TextRange, TransformLabel,
    UsedColor, WrongNumber,
};
use magpdf_print::barcode::{Capture, CheckError, Inspection, capture, check_page};
use magpdf_print::layout::{Layout, LayoutError, LayoutInput, layout};
use magpdf_print::nup::{nup_place, nup_sheet};
use magpdf_print::render::{
    PreviewPlan, RenderStyle, blank_preview, content_outside_printable, draw_on_preview,
    frame_preview, render_preview,
};
use magpdf_table::Table;
use pdfium_sys::{
    Annotation, Bitmap, Document, HiddenObjects, LayerFilter, Library, Matrix, Page, PageGeometry,
    PageSurface, PixelRect, RenderFlags, draw_over, render_rect, render_rect_filtered,
};
use tokio::sync::{mpsc, oneshot};

use crate::form_layers::{self, FormLayers};

/// 条码检查、回读失败时给界面的错误。
fn check_error(error: CheckError) -> EngineError {
    match error {
        CheckError::Layout(error) => layout_error(error),
        CheckError::Device => EngineError::InvalidArgument("纸张尺寸或打印机分辨率不合法"),
        CheckError::Failed(message) => EngineError::Render(message),
    }
}

fn patch_checkbox(
    current: Option<CheckboxOptions>,
    change: Option<CheckboxParams>,
) -> Option<CheckboxOptions> {
    let Some(change) = change else { return current };
    let current = current.unwrap_or_default();
    Some(CheckboxOptions {
        state: change.state.unwrap_or(current.state),
        label_side: change.label_side.unwrap_or(current.label_side),
        line_width: change.line_width.unwrap_or(current.line_width),
        font_size: change.font_size.unwrap_or(current.font_size),
    })
}

/// 组件特有参数（`extra`）的修改合进现在的值：给了的几项换掉，其余不动。
fn patch_extra(
    mut current: BTreeMap<String, OwnedValue>,
    change: Option<BTreeMap<String, ComponentParamValue>>,
) -> BTreeMap<String, OwnedValue> {
    for (key, value) in change.into_iter().flatten() {
        let value = match value {
            ComponentParamValue::Bool(flag) => OwnedValue::Bool(flag),
            ComponentParamValue::Number(number) => OwnedValue::Number(number),
            ComponentParamValue::Text(text) => OwnedValue::Str(text),
        };
        current.insert(key, value);
    }
    current
}

/// 要新生成一个组件（`comp.place`、`comp.preview`）时的参数：没给的用这种组件的默认值。
fn new_component(kind: ComponentKind, params: ComponentParams) -> ComponentSpec {
    ComponentSpec {
        kind,
        content: params.content.unwrap_or_else(|| kind.default_content()),
        size: params.size.unwrap_or_else(|| kind.default_size()),
        ec_level: params.ec_level,
        color: params.color,
        border: params.border,
        date_format: params.date_format,
        checkbox: patch_checkbox(None, params.checkbox),
        extra: patch_extra(BTreeMap::new(), params.extra),
    }
}

/// PDFium 线程处理的错误。
#[derive(Debug, thiserror::Error)]
pub enum EngineError {
    #[error("{0}")]
    InvalidArgument(&'static str),
    #[error("文档 {doc_id} 不存在")]
    NoDocument { doc_id: u32 },
    #[error("页面 {page_id} 不存在（文档 {doc_id}）")]
    NoPage { doc_id: u32, page_id: u32 },
    /// `doc.unlock`：密码不对，或者是打开密码不是权限密码。
    #[error("不是这份文档的权限密码")]
    NotOwner,
    /// 别的文件（插页的源文件、套打的底图）作者不许复制内容，里面是称呼它的话（见 [`protected_file`]）。
    #[error("作者不允许复制{0}的内容")]
    Protected(String),
    /// 打开失败。`with_password` 记下请求里有没有带密码，用来区分“需要密码”和“密码错误”。
    #[error("打开文档失败：{error}")]
    Open {
        error: pdfium_sys::Error,
        with_password: bool,
    },
    #[error("渲染失败：{0}")]
    Render(String),
    #[error("文档现在是第 {current} 版，请求基于第 {base} 版")]
    VersionConflict { current: u64, base: u64 },
    #[error(transparent)]
    Edit(#[from] EditError),
    #[error(transparent)]
    Save(#[from] SaveError),
    #[error(transparent)]
    Batch(#[from] BatchError),
    /// `batch.prepareTable` 时现在生成不了，里面是第一处问题。
    #[error("{0}")]
    NotReady(String),
    #[error(transparent)]
    Builtin(#[from] BuiltinError),
    #[error(transparent)]
    Overlay(#[from] OverlayError),
    #[error(transparent)]
    Calibration(#[from] CalibrationError),
}

/// 一条修改文档的操作。
#[derive(Debug)]
pub enum EditOp {
    Transform {
        ids: Vec<ObjectId>,
        matrix: Matrix,
    },
    /// 几组对象各乘各的矩阵，算一步撤销（见 `Session::transform_each`）。
    TransformEach {
        items: Vec<(Vec<ObjectId>, Matrix)>,
        label: TransformLabel,
    },
    /// 只换填充的颜色，不动不透明度（见 `Session::set_fill_paint`）。
    Fill {
        ids: Vec<ObjectId>,
        paint: Paint,
    },
    /// 不透明度：路径 0–1，图片印章、签名 0.3–1（见 `Session::set_opacity`）。
    Opacity {
        ids: Vec<ObjectId>,
        opacity: f32,
    },
    /// 改路径的描边、线宽、线型，去掉填充或描边（见 `Session::set_path_style`）。
    PathStyle {
        ids: Vec<ObjectId>,
        style: PathStyle,
    },
    /// 改混合模式（见 `Session::set_blend_mode`）。
    Blend {
        ids: Vec<ObjectId>,
        mode: BlendMode,
    },
    /// 画一个形状（见 `Session::insert_shape`）。
    InsertShape {
        page_id: u32,
        spec: ShapeSpec,
    },
    Delete {
        ids: Vec<ObjectId>,
        /// `ids` 里有骑缝章分片的，把同一组在整份文档里的其他分片也一起删掉（见 `Session::delete_with_seam_group`）。
        with_seam_group: bool,
    },
    /// 挪批注、表单域（见 `Session::move_annots`），`delta` 是 PDF 用户空间的位移。
    MoveAnnots {
        page_id: u32,
        ids: Vec<u32>,
        delta: (f32, f32),
    },
    /// 删批注、表单域（见 `Session::delete_annots`）。
    DeleteAnnots {
        page_id: u32,
        ids: Vec<u32>,
    },
    /// 拆开内容组（Form XObject）：里面的对象变成页面上单独的对象（见 `Session::explode_form`）。
    ExplodeForm {
        id: ObjectId,
    },
    /// 解散组件：去掉组件身份，拆成普通对象（见 `Session::dissolve`）。
    Dissolve {
        ids: Vec<ObjectId>,
    },
    /// 把剪贴板里的对象粘到一页上（见 `Session::paste`）。
    Paste {
        page_id: u32,
        token: String,
        at: Option<(f32, f32)>,
    },
    /// 把几个对象原样再来一份，挪一点（见 `Session::duplicate`）。
    Duplicate {
        ids: Vec<ObjectId>,
        offset: (f32, f32),
    },
    /// 裁剪图片，`rect` 是 `None` 时恢复整张图（见 `Session::crop_image`）。
    CropImage {
        id: ObjectId,
        rect: Option<[f32; 4]>,
    },
    /// 用形状剪切对象，`shape` 是 `None` 时去掉剪切（见 `Session::set_clip`）。
    SetClip {
        ids: Vec<ObjectId>,
        shape: Option<ObjectId>,
    },
    /// 换掉一张图片（见 `Session::replace_image`）。
    ReplaceImage {
        id: ObjectId,
        image: ImageAsset,
    },
    /// 置入组件，左上角放在 `at`。没给的参数用默认值。
    PlaceComponent {
        page_id: u32,
        kind: ComponentKind,
        params: ComponentParams,
        at: (f32, f32),
    },
    PlaceImage {
        page_id: u32,
        kind: ImageKind,
        image: ImageAsset,
        at: (f32, f32),
    },
    /// 盖骑缝章：印章按页数切成竖条，每页一条（见 `Session::place_seam_seal`）。
    PlaceSeamSeal {
        page_ids: Vec<u32>,
        picture: SealPicture,
        edge: SeamEdge,
        width: f32,
        top: Option<f32>,
    },
    /// 写这一页的 OCR 文字层（已经有了就换掉）。
    OcrLayer {
        page_id: u32,
        layer: OcrLayer,
    },
    /// 几页的 OCR 文字层一起写，一步修改。
    OcrLayers {
        layers: Vec<(u32, OcrLayer)>,
    },
    /// 改组件参数。没给的参数沿用现在的值；`at` 给了的话同时把锚点挪过去。
    UpdateComponent {
        id: ObjectId,
        params: ComponentParams,
        at: Option<(f32, f32)>,
    },
    /// 给字段起名字（套打，见 `Session::set_field`），空的是去掉名字。
    SetField {
        id: ObjectId,
        name: String,
    },
    /// 设置一页上字段的填写顺序（见 `Session::set_tab_order`）。
    SetTabOrder {
        page_id: u32,
        ids: Vec<ObjectId>,
    },
    /// 把一页上的几个对象编成一组（见 `Session::group`）。
    Group {
        ids: Vec<ObjectId>,
    },
    /// 去掉对象最外层的编组（见 `Session::ungroup`）。
    Ungroup {
        ids: Vec<ObjectId>,
    },
    /// 图层面板拖进、拖出编组，同时挪层级（见 `Session::regroup`）。
    Regroup {
        ids: Vec<ObjectId>,
        from: Option<String>,
        into: Option<String>,
        index: usize,
    },
    /// 改对象自己的名字、锁定（见 `Session::set_meta`）。
    SetMeta {
        ids: Vec<ObjectId>,
        name: Option<String>,
        locked: Option<bool>,
        no_print: Option<bool>,
    },
    /// 改一个编组的名字、锁定（见 `Session::set_group_meta`）。
    SetGroupMeta {
        page_id: u32,
        group: String,
        name: Option<String>,
        locked: Option<bool>,
    },
    Undo,
    Redo,
    /// 撤销或重做到只有前 `applied` 步生效（历史记录面板）。
    Jump {
        applied: usize,
    },
    /// 调整层级。
    Reorder {
        ids: Vec<ObjectId>,
        op: ZOrder,
    },
    /// 旋转这几页，`quarter_turns` 个 90°，正的顺时针。
    RotatePages {
        page_ids: Vec<u32>,
        quarter_turns: i32,
    },
    /// 纠偏这几页：(页面编号, 要转的度数，正的顺时针)（见 `Session::deskew_pages`）。
    Deskew {
        pages: Vec<(u32, f32)>,
    },
    /// 裁剪这几页（`rect` 为 `None` 时取消裁剪，见 `Session::crop_pages`）。
    CropPages {
        page_ids: Vec<u32>,
        rect: Option<pdfium_sys::Rect>,
    },
    /// 删掉这几页。
    DeletePages {
        page_ids: Vec<u32>,
    },
    /// 在第 `at` 页插入一页空白页（见 `Session::insert_blank_page`）。
    InsertBlankPage {
        at: usize,
        width: f32,
        height: f32,
    },
    /// 把别的 PDF 里的页插在第 `at` 页（见 `Session::insert_document_pages`）。`pages` 省略时是全部。
    InsertFilePages {
        at: usize,
        path: PathBuf,
        pages: Option<Vec<usize>>,
    },
    /// 把这几页挪到第 `to` 位（见 `Session::move_pages`）。
    MovePages {
        page_ids: Vec<u32>,
        to: usize,
    },
}

/// 这几页都在文档里的话，换成 PDFium 的页序号；有一页不在就报那一页。
fn live_pages(
    session: &Session<'_>,
    doc_id: u32,
    page_ids: &[u32],
) -> std::result::Result<Vec<usize>, EngineError> {
    page_ids
        .iter()
        .map(|&page_id| {
            if session.has_page(page_id as usize) {
                Ok(page_id as usize)
            } else {
                Err(EngineError::NoPage { doc_id, page_id })
            }
        })
        .collect()
}

/// 分层渲染里的一层（拖动预览，方案 3.2）。
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum Layer {
    /// 底图：去掉这些对象，其余照常画在白底上。
    Without(Vec<ObjectId>),
    /// 对象层：只画这些对象，别处全透明。
    Only(Vec<ObjectId>),
}

/// 整页瓦片的底色：不透明的白。
const PAPER: u32 = 0xFFFF_FFFF;
/// 对象层的底色：全透明。
const CLEAR: u32 = 0x0000_0000;

/// 一页的保真校验状态（方案 2.3）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PageFidelity {
    /// 还没有校验。
    Pending,
    /// 可以修改原有对象。
    Ok,
    /// 只能叠加内容；带着原因。
    OverlayOnly(&'static str),
}

impl PageFidelity {
    fn of(known: Option<Option<&'static str>>) -> Self {
        match known {
            None => Self::Pending,
            Some(None) => Self::Ok,
            Some(Some(reason)) => Self::OverlayOnly(reason),
        }
    }
}

/// PDFium 线程主动告诉通信线程的事，通信线程转成事件发给主进程（自动备份是记进恢复文件）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Notice {
    /// 一页的保真校验有了结论。状态不会是 `Pending`。
    Fidelity {
        doc_id: u32,
        page_id: u32,
        fidelity: PageFidelity,
    },
    /// 把一份有没保存的修改的文档完整写成了自动备份（方案 9.3）。`version` 是备份的那一版。
    Snapshot {
        doc_id: u32,
        file: PathBuf,
        version: u64,
    },
}

/// 自动备份（方案 9.3）：有没保存的修改的文档，空闲时每隔 `interval` 完整写一份到 `dir` 下，
/// 文件名是 `<prefix>-<引擎进程号>-doc<docId>.pdf`。带上进程号：引擎重启后文档编号是新分配的，
/// 不能覆盖上一个引擎留下、还没恢复的备份。
#[derive(Debug, Clone)]
pub struct SnapshotConfig {
    pub dir: PathBuf,
    pub prefix: String,
    pub interval: Duration,
}

impl SnapshotConfig {
    fn file(&self, doc_id: u32) -> PathBuf {
        self.dir.join(format!(
            "{}-{}-doc{doc_id}.pdf",
            self.prefix,
            std::process::id()
        ))
    }
}

/// `doc.snapshot` 里一页的信息。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PageShape {
    /// 页面编号：PDFium 的页序号，删页、重排之后不变（见 `Session::pages`）。
    pub page_id: usize,
    /// 现在显示在第几页。
    pub index: usize,
    /// 显示尺寸（pt），已经按页面旋转换好宽高。
    pub width: f32,
    pub height: f32,
    /// 现在知道的保真校验状态；查它不会触发校验。
    pub fidelity: PageFidelity,
    /// 要加载页面才拿得到的部分；列全部页面时不取。
    pub detail: Option<PageDetail>,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PageDetail {
    /// 页面旋转，90° 的倍数：0–3。
    pub rotation: i32,
    /// 可见区域（PDF 用户空间）。
    pub visible: Option<pdfium_sys::Rect>,
}

type Reply<T> = oneshot::Sender<std::result::Result<T, EngineError>>;

/// 修改命令的结果。
#[derive(Debug)]
pub struct Edited {
    pub change: Change,
    /// 页面本身变了（`change.pages_changed`）时，变了之后的全部页面，和不带 `pageIds` 的 `doc.snapshot` 一样。
    /// 和修改在 PDFium 线程上一起取，中间不会插进别的命令。取不出来时是 `None`。
    pub pages: Option<Vec<PageShape>>,
    /// 盖骑缝章：各页那一片的对象编号和这一组的标识。别的命令是 `None`。
    pub seam: Option<SeamPlaced>,
    /// 拆开内容组：拆出来的各个对象的编号，从下到上。别的命令是 `None`。
    pub exploded: Option<Vec<ObjectId>>,
    /// 解散组件的结果。别的命令是 `None`。
    pub dissolved: Option<Dissolved>,
    /// 粘贴、复制对象：新对象的编号，从下到上。别的命令是 `None`。
    pub pasted: Option<Vec<ObjectId>>,
    /// 编组：新组的 `/ID`。别的命令是 `None`。
    pub group: Option<String>,
}

/// `clipboard.copy` 的结果。
#[derive(Debug)]
pub struct Copied {
    /// 这一次复制的记号，`edit.paste` 带回来
    pub token: String,
    pub count: usize,
    /// 外框（看得见的部分），原页面的 PDF 用户空间
    pub bounds: pdfium_sys::Rect,
}

/// 剪贴板里的内容和它的记号。
type Held = Option<(String, Arc<Clipboard>)>;

/// 剪贴板的记号对不上：引擎重启过、被别的复制顶掉了。
const NO_CLIPBOARD: &str = "剪贴板里的内容已经没有了，请重新复制";

/// 一条修改做完之后，变化（[`Change`]）之外还要带回去的东西。
#[derive(Debug, Default)]
struct EditExtras {
    seam: Option<SeamPlaced>,
    exploded: Option<Vec<ObjectId>>,
    dissolved: Option<Dissolved>,
    pasted: Option<Vec<ObjectId>>,
    group: Option<String>,
}

/// 看哪一份当模板是什么样（[`Job::InspectTemplate`]）。
pub enum TemplateSubject {
    /// 磁盘上一份 PDF 的内容。
    File(Vec<u8>),
    /// 开着的文档。
    Document(u32),
}

/// 对 PDFium 线程的请求。
pub enum Job {
    /// 打开文档。`snapshot` 有值时读的是那份自动备份，文档的路径仍记作 `path`（保存时存回 `path`）。
    Open {
        path: String,
        password: Option<String>,
        snapshot: Option<String>,
        draft: bool,
        reply: Reply<DocInfo>,
    },
    CreateBlank {
        path: String,
        width: f32,
        height: f32,
        pages: u32,
        reply: Reply<()>,
    },
    ExportTemplate {
        doc_id: u32,
        path: String,
        reply: Reply<TemplatePreview>,
    },
    /// 看一份 PDF 当模板是什么样（`template.inspect`）。
    InspectTemplate {
        subject: TemplateSubject,
        reply: Reply<TemplatePreview>,
    },
    /// 读要当套打底图的文件的一页，画出预览图（[`Base::preview`]）。
    OverlayBasePage {
        path: String,
        page: u32,
        max_side: u32,
        reply: Reply<BasePreview>,
    },
    /// 用底图做一份套打文档写到 `path`（[`overlay::create`]）。
    CreateOverlay {
        path: String,
        source: String,
        cut: BaseCut,
        reply: Reply<()>,
    },
    /// 组件放下去是什么样、占多大（`comp.preview`）：只在临时文档里生成、画成图，和打开着的文档没有关系。
    ComponentPreview {
        kind: ComponentKind,
        params: ComponentParams,
        scale: f32,
        reply: Reply<ComponentPreview>,
    },
    /// 列出内置模板（做缩略图要现做文档，第一次之后用缓存的）。
    BuiltinTemplates {
        reply: Reply<Vec<BuiltinTemplate>>,
    },
    /// 把内置模板 `id` 做成 PDF，写到 `path`。
    CreateBuiltin {
        path: String,
        id: String,
        reply: Reply<()>,
    },
    OcrBitmap {
        doc_id: u32,
        page_id: u32,
        reply: Reply<OcrBitmap>,
    },
    PageKinds {
        doc_id: u32,
        page_ids: Vec<u32>,
        reply: Reply<Vec<PageKind>>,
    },
    /// 这几页页面内容用到的字体（`font.document`），按 `page_ids` 的顺序。
    FontDocument {
        doc_id: u32,
        page_ids: Vec<u32>,
        reply: Reply<FontScan>,
    },
    Thumbnail {
        doc_id: u32,
        page_id: u32,
        width: u32,
        height: u32,
        reply: Reply<Thumbnail>,
    },
    /// 把页面上的一块（`rect`，PDF 用户空间）按 `dpi` 画成位图（`render.region`）。和缩略图一样空闲时才画，
    /// 参数不合法、页不在的马上回错误。回的是位图，PNG 编码在线程外面做。
    Region {
        doc_id: u32,
        page_id: u32,
        rect: [f32; 4],
        dpi: u32,
        reply: Reply<DrawnRegion>,
    },
    /// 渲染一块瓦片，返回 512×512 BGRA 和渲染时的文档版本号。`layer` 有值时只画页面的那一层。
    RenderTile {
        doc_id: u32,
        page_id: u32,
        scale: f32,
        x: u32,
        y: u32,
        layer: Option<Layer>,
        reply: Reply<(Bitmap, u64)>,
    },
    /// 整页像素尺寸，供恢复后界面重建视图。
    PageSurface {
        doc_id: u32,
        page_id: u32,
        scale: f32,
        reply: Reply<(u32, u32)>,
    },
    ListDocs {
        reply: oneshot::Sender<Vec<DocInfo>>,
    },
    /// 这份文档现在许可做什么（见 [`crate::permissions`]）。
    Permissions {
        doc_id: u32,
        reply: Reply<DocPermissions>,
    },
    /// `doc.unlock`（见 [`PdfiumState::unlock`]）。
    Unlock {
        doc_id: u32,
        owner_password: String,
        reply: Reply<DocInfo>,
    },
    /// 关闭文档；应答是否找到了这份文档。
    CloseDoc {
        doc_id: u32,
        reply: oneshot::Sender<bool>,
    },
    /// 文档版本号和页面信息。`page_ids` 为空时列出全部页面的显示尺寸，不加载页面，大文档也很快；
    /// 给了页就只列这几页，加载页面取旋转和可见区域。
    Snapshot {
        doc_id: u32,
        page_ids: Option<Vec<u32>>,
        reply: Reply<(u64, Vec<PageShape>)>,
    },
    /// 一页上的全部对象，按层级从下到上。
    Objects {
        doc_id: u32,
        page_id: u32,
        reply: Reply<Vec<ObjectSummary>>,
    },
    /// 一页上顶层文字对象的名字（`text.names`），连同读的时候的版本号。只读。
    TextNames {
        doc_id: u32,
        page_id: u32,
        reply: Reply<(u64, Vec<(ObjectId, String)>)>,
    },
    /// 一页上读得出来的字（`text.page`），连同读的时候的版本号。只读。
    PageText {
        doc_id: u32,
        page_id: u32,
        reply: Reply<(u64, String)>,
    },
    /// 一页上屏幕上看得见的批注和表单域（`annot.list`），连同读的时候的版本号。
    AnnotList {
        doc_id: u32,
        page_id: u32,
        reply: Reply<(u64, Vec<AnnotSummary>)>,
    },
    /// 一页上几段字画在哪（`text.rects`，段按 `text.page` 的字数），连同版本号。只读。
    TextRects {
        doc_id: u32,
        page_id: u32,
        ranges: Vec<TextRange>,
        reply: Reply<(u64, Vec<Vec<pdfium_sys::Rect>>)>,
    },
    HitTest {
        doc_id: u32,
        page_id: u32,
        x: f32,
        y: f32,
        mode: HitMode,
        reply: Reply<Vec<ObjectSummary>>,
    },
    /// 把几个对象复制到剪贴板（见 `Session::copy`）。失败时原来复制的内容还在。
    Copy {
        doc_id: u32,
        ids: Vec<ObjectId>,
        reply: Reply<Copied>,
    },
    /// 修改命令、撤销或重做。`base_version` 有值时先核对文档版本。
    Edit {
        doc_id: u32,
        base_version: Option<u64>,
        op: EditOp,
        reply: Reply<Edited>,
    },
    /// 马上校验这几页（不等空闲）。每一页的结论都发一条 [`Notice::Fidelity`]，已经校验过的页也发。
    CheckFidelity {
        doc_id: u32,
        page_ids: Vec<u32>,
        reply: Reply<()>,
    },
    /// 对象现在的颜色。
    Style {
        doc_id: u32,
        id: ObjectId,
        reply: Reply<ObjectStyle>,
    },
    /// 一页上路径、文字用到的颜色（`color.document` 一页问一次，页与页之间别的任务插得进来），只读。
    PageColors {
        doc_id: u32,
        page_id: u32,
        reply: Reply<Vec<UsedColor>>,
    },
    /// 几个对象的填充色、描边色（`color.objects`），只读。
    ObjectColors {
        doc_id: u32,
        ids: Vec<ObjectId>,
        reply: Reply<Vec<ObjectColors>>,
    },
    /// 吸管（`color.pick`），只读。`hidden` 是界面上隐藏着的对象，当它们不在。
    PickColor {
        doc_id: u32,
        page_id: u32,
        point: (f32, f32),
        scale: f32,
        hidden: Vec<ObjectId>,
        reply: Reply<PickedColor>,
    },
    /// 一个颜色画出来看到的样子（`color.show`），只读。
    ShowColor {
        doc_id: u32,
        color: Color,
        reply: Reply<[u8; 3]>,
    },
    /// 撤销栈的样子（历史记录面板）。
    History {
        doc_id: u32,
        reply: Reply<History>,
    },
    /// 文字对象现在的文字。
    TextInfo {
        doc_id: u32,
        id: ObjectId,
        reply: Reply<ObjectText>,
    },
    /// 文字对象所在的一行（按整行改字用），只读。
    TextLine {
        doc_id: u32,
        id: ObjectId,
        reply: Reply<LineText>,
    },
    /// 改字前问一声会换哪些字的字体（`text.checkText`），不改文档。
    CheckText {
        doc_id: u32,
        id: ObjectId,
        text: String,
        scope: TextScope,
        reply: Reply<TextCheck>,
    },
    /// 裁剪对话框要的整张图和现在露出的部分，只读。
    ImageCrop {
        doc_id: u32,
        id: ObjectId,
        reply: Reply<ImageCropView>,
    },
    /// 导出原图会写成什么（`obj.imageSource`），只读。
    ImageSource {
        doc_id: u32,
        id: ObjectId,
        reply: Reply<ImageSource>,
    },
    /// 导出原图要写的内容（`obj.exportImage`），只读；写文件不在这个线程上。`path` 不能是正开着的文档。
    OriginalImage {
        doc_id: u32,
        id: ObjectId,
        format: ExportFormat,
        path: String,
        reply: Reply<(ImageSource, OriginalData)>,
    },
    /// 改字。`base_version` 先核对文档版本。
    SetText {
        doc_id: u32,
        base_version: u64,
        id: ObjectId,
        text: String,
        scope: TextScope,
        reply: Reply<(Change, TextOutcome)>,
    },
    /// 改文字对象的字体、字号。`base_version` 先核对文档版本。
    SetTextFont {
        doc_id: u32,
        base_version: u64,
        id: ObjectId,
        font: Option<FontRequest>,
        size: Option<f32>,
        reply: Reply<(Change, TextFontOutcome)>,
    },
    /// 完整重写保存到 `path`（`None` 时存回打开的文件）。成功后文档的路径换成存到的地方。
    Save {
        doc_id: u32,
        path: Option<String>,
        mode: Option<SaveMode>,
        reply: Reply<SaveOutcome>,
    },
    /// 按序号批量生成前的检查（`batch.check`）。
    BatchCheck {
        doc_id: u32,
        batch: Option<SerialBatch>,
        reply: Reply<BatchReport>,
    },
    /// 再检查一遍，通过了就把文档现在的样子写到 `path`（`batch.prepare`），回模板的页数。
    BatchPrepare {
        doc_id: u32,
        path: String,
        batch: SerialBatch,
        reply: Reply<u32>,
    },
    /// 模板里写的列名（按表格批量生成读表格时照它找表头）。
    BatchTableColumns {
        doc_id: u32,
        reply: Reply<TemplateColumns>,
    },
    /// 按表格批量生成前的检查（`batch.checkTable`）：表格已经在别的线程读好。
    BatchCheckTable {
        doc_id: u32,
        table: Arc<Table>,
        options: BatchTableOptions,
        reply: Reply<TableCheck>,
    },
    /// 再检查一遍，通过了就把文档现在的样子写到 `path`、要生成的行写到 `data`（`batch.prepareTable`），回模板的
    /// 页数和张数。
    BatchPrepareTable {
        doc_id: u32,
        table: Arc<Table>,
        options: BatchTableOptions,
        path: String,
        data: String,
        reply: Reply<(u32, u32)>,
    },
    /// 按页面上的空白带推断拆分的网格（`split.detect`）。
    SplitDetect {
        doc_id: u32,
        page_id: u32,
        reply: Reply<Option<Detected>>,
    },
    /// 打印预览（`print.preview`）：把这一页按排版画在白纸上，回 PNG 和排版的结果。不是修改。
    PrintPreview {
        params: PrintLayoutPreviewParams,
        reply: Reply<PrintPreview>,
    },
    /// 打印前的条码检查（`print.check`）：这一页上有哪些条码，按打印设置排在纸上之后有没有问题。不是修改。
    PrintCheck {
        params: PrintLayoutCheckParams,
        reply: Reply<PrintCheck>,
    },
    /// 读一个对象上的条码（`barcode.read`）要画的那一块，返回画的时候文档的版本和画好的图。
    BarcodeRead {
        params: BarcodeReadParams,
        reply: Reply<(u64, Capture)>,
    },
    /// 找一页上校验位不对的编号（`text.checkNumbers`），同上。
    CheckNumbers {
        params: TextCheckNumbersParams,
        reply: Reply<(u64, Vec<WrongNumber>)>,
    },
    /// 打印校准页（`print.calibration`）：按纸张大小做一页，写到 `params.path`。和打开的文档无关。
    PrintCalibration {
        params: PrintLayoutCalibrationParams,
        reply: Reply<()>,
    },
    /// 把这几页另存成新文件，回写出的字节数，和隐藏对象在每一页里的序号。
    ExtractPages {
        doc_id: u32,
        page_ids: Vec<u32>,
        path: String,
        hidden: Vec<ObjectId>,
        reply: Reply<Extracted>,
    },
    /// 把文档现在的内容完整重写到别的文件（优化保存），不改会话。回写出的字节数。
    WriteCopy {
        doc_id: u32,
        path: String,
        reply: Reply<u64>,
    },
    /// 改设置（`session.configure`）：撤销步数上限（开着的文档和以后打开的）、自动备份的间隔。没给的不变。
    Configure {
        history_limit: Option<usize>,
        snapshot_interval: Option<Duration>,
    },
    /// 只在测试里用：线程停在这里，直到收到放行（`release` 那头发了消息或者丢了）。这时投递的任务都排在通道里，
    /// 放行之后线程先把它们一口气收下，才去做空闲时的活，测试靠它把任务的处理顺序固定下来。
    /// 线程停稳之后从 `entered` 通知测试。
    #[cfg(test)]
    Gate {
        entered: std::sync::mpsc::Sender<()>,
        release: std::sync::mpsc::Receiver<()>,
    },
    Shutdown,
}

/// 保存的结果。
#[derive(Debug, Clone)]
pub struct SaveOutcome {
    /// 保存之前文档的路径（另存为时和 `path` 不同）。
    pub previous_path: String,
    pub path: String,
    pub title: String,
    /// 存的是第几版。
    pub version: u64,
    pub bytes: u64,
    pub dropped: usize,
    /// 增量保存时追加的对象个数；完整重写时是 `None`。
    pub appended: Option<usize>,
}

/// PDFium 线程的句柄。
#[derive(Debug, Clone)]
pub struct EngineHandle {
    tx: std::sync::mpsc::Sender<Job>,
}

impl EngineHandle {
    /// 启动专用线程并等 PDFium 初始化完成。另一个返回值是线程主动发出来的通知（[`Notice`]）。
    /// 起 PDFium 线程。`snapshots` 为 `None` 时不做自动备份。
    pub fn spawn(
        snapshots: Option<SnapshotConfig>,
    ) -> Result<(Self, mpsc::UnboundedReceiver<Notice>)> {
        // 用标准库的通道：空闲时要能等到下一次自动备份的时刻（recv_timeout）
        let (tx, rx) = std::sync::mpsc::channel::<Job>();
        let (notices, notices_rx) = mpsc::unbounded_channel::<Notice>();
        let (ready_tx, ready_rx) = std::sync::mpsc::channel::<Result<()>>();
        std::thread::Builder::new()
            .name("pdfium".to_owned())
            .spawn(move || {
                let lib = match Library::init() {
                    Ok(lib) => {
                        let _ = ready_tx.send(Ok(()));
                        lib
                    }
                    Err(e) => {
                        let _ = ready_tx.send(Err(anyhow::anyhow!("初始化 PDFium 失败：{e}")));
                        return;
                    }
                };
                // Library 与本线程同寿命。把它泄漏成 'static 借用，文档句柄才能和它放进同一个状态里；
                // 进程退出时由系统回收，不再调用 FPDF_DestroyLibrary。
                let lib: &'static Library = Box::leak(Box::new(lib));
                let mut state = PdfiumState {
                    docs: Vec::new(),
                    next_doc_id: 1,
                    lib,
                    notices,
                    background: VecDeque::new(),
                    queued: HashSet::new(),
                    kinds: VecDeque::new(),
                    fonts: VecDeque::new(),
                    regions: VecDeque::new(),
                    thumbnails: VecDeque::new(),
                    checks: VecDeque::new(),
                    snapshots,
                    history_limit: None,
                    builtins: None,
                    clipboard: None,
                    copies: 0,
                    forms: FormLayers::default(),
                };
                // 专用线程里同步取任务；通信线程不依赖这条线程的响应速度来处理心跳。
                loop {
                    let job = match rx.try_recv() {
                        Ok(job) => job,
                        Err(std::sync::mpsc::TryRecvError::Disconnected) => break,
                        Err(std::sync::mpsc::TryRecvError::Empty) => {
                            // 队列空了：做一项后台工作，做完马上回头看有没有新任务。
                            // `render.region` 是用户点出来的，排在缩略图前面。
                            if state.region_step()
                                || state.thumbnail_step()
                                || state.kinds_step()
                                || state.fonts_step()
                                || state.check_step()
                                || state.background_step()
                            {
                                continue;
                            }
                            // 没事可做：先放掉好久没用的表单域层，等新任务；有自动备份要做、有层要过期的话最多等到那个时刻
                            state.forms.expire(Instant::now());
                            let due = [state.next_snapshot_due(), state.forms.next_expiry()];
                            let next = match due.into_iter().flatten().min() {
                                Some(due) => {
                                    let wait = due.saturating_duration_since(Instant::now());
                                    match rx.recv_timeout(wait) {
                                        Ok(job) => Some(job),
                                        Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                                            continue;
                                        }
                                        Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                                            None
                                        }
                                    }
                                }
                                None => rx.recv().ok(),
                            };
                            match next {
                                Some(job) => job,
                                None => break,
                            }
                        }
                    };
                    if matches!(job, Job::Shutdown) {
                        break;
                    }
                    state.handle(job);
                }
            })
            .context("启动 PDFium 线程失败")?;
        ready_rx.recv().context("PDFium 线程没有启动")??;
        Ok((Self { tx }, notices_rx))
    }

    /// 改设置（见 [`Job::Configure`]）。线程按顺序处理，之后的命令都按新设置来。
    pub fn configure(
        &self,
        history_limit: Option<usize>,
        snapshot_interval: Option<Duration>,
    ) -> std::result::Result<(), EngineError> {
        self.send(Job::Configure {
            history_limit,
            snapshot_interval,
        })
    }

    fn send(&self, job: Job) -> std::result::Result<(), EngineError> {
        self.tx.send(job).map_err(|_| Self::closed())
    }

    fn closed() -> EngineError {
        EngineError::Render("PDFium 线程已退出".into())
    }

    /// 投递一个带应答的任务，等 PDFium 线程做完。
    async fn ask<T>(
        &self,
        job: impl FnOnce(Reply<T>) -> Job,
    ) -> std::result::Result<T, EngineError> {
        let (reply, rx) = oneshot::channel();
        self.send(job(reply))?;
        rx.await.map_err(|_| Self::closed())?
    }

    pub async fn render_tile(
        &self,
        doc_id: u32,
        page_id: u32,
        scale: f32,
        tile: (u32, u32),
        layer: Option<Layer>,
    ) -> std::result::Result<(Bitmap, u64), EngineError> {
        self.ask(|reply| Job::RenderTile {
            doc_id,
            page_id,
            scale,
            x: tile.0,
            y: tile.1,
            layer,
            reply,
        })
        .await
    }

    /// 打开文档；`snapshot` 有值时读那份自动备份，路径仍记作 `path`。
    pub async fn open(
        &self,
        path: String,
        password: Option<String>,
        snapshot: Option<String>,
        draft: bool,
    ) -> std::result::Result<DocInfo, EngineError> {
        self.ask(|reply| Job::Open {
            path,
            password,
            snapshot,
            draft,
            reply,
        })
        .await
    }

    /// 同步等待打开完成（引擎启动时做恢复，通信线程还没起来）。
    ///
    /// 可能在 tokio 运行时里被调用（`server::run` → `Engine::start`），因此不能直接
    /// `blocking_recv`；有运行时时用 `block_in_place` 包一层。
    pub fn open_blocking(
        &self,
        path: &str,
        snapshot: Option<&str>,
        draft: bool,
    ) -> std::result::Result<DocInfo, EngineError> {
        let (reply, rx) = oneshot::channel();
        self.send(Job::Open {
            path: path.to_owned(),
            password: None,
            snapshot: snapshot.map(str::to_owned),
            draft,
            reply,
        })?;
        let recv = if tokio::runtime::Handle::try_current().is_ok() {
            tokio::task::block_in_place(|| rx.blocking_recv())
        } else {
            rx.blocking_recv()
        };
        recv.map_err(|_| Self::closed())?
    }

    pub async fn page_surface(
        &self,
        doc_id: u32,
        page_id: u32,
        scale: f32,
    ) -> std::result::Result<(u32, u32), EngineError> {
        self.ask(|reply| Job::PageSurface {
            doc_id,
            page_id,
            scale,
            reply,
        })
        .await
    }

    pub async fn list_docs(&self) -> Vec<DocInfo> {
        let (reply, rx) = oneshot::channel();
        if self.send(Job::ListDocs { reply }).is_err() {
            return Vec::new();
        }
        rx.await.unwrap_or_default()
    }

    /// 这份文档现在许可做什么：用权限密码解开过的什么都许可。
    pub async fn permissions(
        &self,
        doc_id: u32,
    ) -> std::result::Result<DocPermissions, EngineError> {
        self.ask(|reply| Job::Permissions { doc_id, reply }).await
    }

    /// 用权限密码解开作者的限制（[`PdfiumState::unlock`]），返回这份文档现在的样子。
    pub async fn unlock(
        &self,
        doc_id: u32,
        owner_password: String,
    ) -> std::result::Result<DocInfo, EngineError> {
        self.ask(|reply| Job::Unlock {
            doc_id,
            owner_password,
            reply,
        })
        .await
    }

    /// 关闭文档。返回 `false` 表示没有这份文档。
    pub async fn close_doc(&self, doc_id: u32) -> bool {
        let (reply, rx) = oneshot::channel();
        if self.send(Job::CloseDoc { doc_id, reply }).is_err() {
            return false;
        }
        rx.await.unwrap_or(false)
    }

    pub async fn snapshot(
        &self,
        doc_id: u32,
        page_ids: Option<Vec<u32>>,
    ) -> std::result::Result<(u64, Vec<PageShape>), EngineError> {
        self.ask(|reply| Job::Snapshot {
            doc_id,
            page_ids,
            reply,
        })
        .await
    }

    pub async fn objects(
        &self,
        doc_id: u32,
        page_id: u32,
    ) -> std::result::Result<Vec<ObjectSummary>, EngineError> {
        self.ask(|reply| Job::Objects {
            doc_id,
            page_id,
            reply,
        })
        .await
    }

    /// 一页上顶层文字对象的名字：`(版本号, [(对象编号, 名字)])`，按层级从下到上。
    pub async fn text_names(
        &self,
        doc_id: u32,
        page_id: u32,
    ) -> std::result::Result<(u64, Vec<(ObjectId, String)>), EngineError> {
        self.ask(|reply| Job::TextNames {
            doc_id,
            page_id,
            reply,
        })
        .await
    }

    /// 一页上读得出来的字：`(版本号, 字)`。
    pub async fn page_text(
        &self,
        doc_id: u32,
        page_id: u32,
    ) -> std::result::Result<(u64, String), EngineError> {
        self.ask(|reply| Job::PageText {
            doc_id,
            page_id,
            reply,
        })
        .await
    }

    /// 一页上屏幕上看得见的批注和表单域：`(版本号, 列表)`。
    pub async fn annot_list(
        &self,
        doc_id: u32,
        page_id: u32,
    ) -> std::result::Result<(u64, Vec<AnnotSummary>), EngineError> {
        self.ask(|reply| Job::AnnotList {
            doc_id,
            page_id,
            reply,
        })
        .await
    }

    /// 一页上几段字画在哪：`(版本号, 每段的框)`。
    pub async fn text_rects(
        &self,
        doc_id: u32,
        page_id: u32,
        ranges: Vec<TextRange>,
    ) -> std::result::Result<(u64, Vec<Vec<pdfium_sys::Rect>>), EngineError> {
        self.ask(|reply| Job::TextRects {
            doc_id,
            page_id,
            ranges,
            reply,
        })
        .await
    }

    pub async fn hit_test(
        &self,
        doc_id: u32,
        page_id: u32,
        point: (f32, f32),
        mode: HitMode,
    ) -> std::result::Result<Vec<ObjectSummary>, EngineError> {
        self.ask(|reply| Job::HitTest {
            doc_id,
            page_id,
            x: point.0,
            y: point.1,
            mode,
            reply,
        })
        .await
    }

    /// 把几个对象复制到剪贴板。
    pub async fn copy(
        &self,
        doc_id: u32,
        ids: Vec<ObjectId>,
    ) -> std::result::Result<Copied, EngineError> {
        self.ask(|reply| Job::Copy { doc_id, ids, reply }).await
    }

    pub async fn edit(
        &self,
        doc_id: u32,
        base_version: Option<u64>,
        op: EditOp,
    ) -> std::result::Result<Edited, EngineError> {
        self.ask(|reply| Job::Edit {
            doc_id,
            base_version,
            op,
            reply,
        })
        .await
    }

    pub async fn style(
        &self,
        doc_id: u32,
        id: ObjectId,
    ) -> std::result::Result<ObjectStyle, EngineError> {
        self.ask(|reply| Job::Style { doc_id, id, reply }).await
    }

    /// 一页上用到的颜色。
    pub async fn page_colors(
        &self,
        doc_id: u32,
        page_id: u32,
    ) -> std::result::Result<Vec<UsedColor>, EngineError> {
        self.ask(|reply| Job::PageColors {
            doc_id,
            page_id,
            reply,
        })
        .await
    }

    /// 几个对象的颜色，和 `ids` 一一对应。
    pub async fn object_colors(
        &self,
        doc_id: u32,
        ids: Vec<ObjectId>,
    ) -> std::result::Result<Vec<ObjectColors>, EngineError> {
        self.ask(|reply| Job::ObjectColors { doc_id, ids, reply })
            .await
    }

    /// 页面上一个点的颜色。
    pub async fn pick_color(
        &self,
        doc_id: u32,
        page_id: u32,
        point: (f32, f32),
        scale: f32,
        hidden: Vec<ObjectId>,
    ) -> std::result::Result<PickedColor, EngineError> {
        self.ask(|reply| Job::PickColor {
            doc_id,
            page_id,
            point,
            scale,
            hidden,
            reply,
        })
        .await
    }

    /// 一个颜色画出来看到的 RGB。
    pub async fn show_color(
        &self,
        doc_id: u32,
        color: Color,
    ) -> std::result::Result<[u8; 3], EngineError> {
        self.ask(|reply| Job::ShowColor {
            doc_id,
            color,
            reply,
        })
        .await
    }

    pub async fn history(&self, doc_id: u32) -> std::result::Result<History, EngineError> {
        self.ask(|reply| Job::History { doc_id, reply }).await
    }

    pub async fn text_info(
        &self,
        doc_id: u32,
        id: ObjectId,
    ) -> std::result::Result<ObjectText, EngineError> {
        self.ask(|reply| Job::TextInfo { doc_id, id, reply }).await
    }

    /// 图片对象整张图的样子和现在露出的部分（`obj.imageCrop`）。
    pub async fn image_crop(
        &self,
        doc_id: u32,
        id: ObjectId,
    ) -> std::result::Result<ImageCropView, EngineError> {
        self.ask(|reply| Job::ImageCrop { doc_id, id, reply }).await
    }

    /// 导出原图会写成什么（`obj.imageSource`）。
    pub async fn image_source(
        &self,
        doc_id: u32,
        id: ObjectId,
    ) -> std::result::Result<ImageSource, EngineError> {
        self.ask(|reply| Job::ImageSource { doc_id, id, reply })
            .await
    }

    /// 导出原图要写的内容（`obj.exportImage`），写到哪儿由调用方做。
    pub async fn original_image(
        &self,
        doc_id: u32,
        id: ObjectId,
        format: ExportFormat,
        path: String,
    ) -> std::result::Result<(ImageSource, OriginalData), EngineError> {
        self.ask(|reply| Job::OriginalImage {
            doc_id,
            id,
            format,
            path,
            reply,
        })
        .await
    }

    /// 改字前问一声（见 `Session::check_text`）。
    pub async fn check_text(
        &self,
        doc_id: u32,
        id: ObjectId,
        text: String,
        scope: TextScope,
    ) -> std::result::Result<TextCheck, EngineError> {
        self.ask(|reply| Job::CheckText {
            doc_id,
            id,
            text,
            scope,
            reply,
        })
        .await
    }

    /// 文字对象所在的一行。
    pub async fn text_line(
        &self,
        doc_id: u32,
        id: ObjectId,
    ) -> std::result::Result<LineText, EngineError> {
        self.ask(|reply| Job::TextLine { doc_id, id, reply }).await
    }

    pub async fn set_text(
        &self,
        doc_id: u32,
        base_version: u64,
        id: ObjectId,
        text: String,
        scope: TextScope,
    ) -> std::result::Result<(Change, TextOutcome), EngineError> {
        self.ask(|reply| Job::SetText {
            doc_id,
            base_version,
            id,
            text,
            scope,
            reply,
        })
        .await
    }

    /// 改文字对象的字体、字号（`font`、`size` 至少给一样）。
    pub async fn set_text_font(
        &self,
        doc_id: u32,
        base_version: u64,
        id: ObjectId,
        font: Option<FontRequest>,
        size: Option<f32>,
    ) -> std::result::Result<(Change, TextFontOutcome), EngineError> {
        self.ask(|reply| Job::SetTextFont {
            doc_id,
            base_version,
            id,
            font,
            size,
            reply,
        })
        .await
    }

    /// 保存，`path` 为 `None` 时存回打开的文件。`mode` 的规矩见 `PdfiumState::save`。
    pub async fn save(
        &self,
        doc_id: u32,
        path: Option<String>,
        mode: Option<SaveMode>,
    ) -> std::result::Result<SaveOutcome, EngineError> {
        self.ask(|reply| Job::Save {
            doc_id,
            path,
            mode,
            reply,
        })
        .await
    }

    /// 把这几页（按给的先后）另存成新文件 `path`（见 `Session::extract_pages`），返回写出的字节数和 `hidden`（界面上
    /// 隐藏着的对象）在写出来的每一页里的序号。
    pub async fn extract_pages(
        &self,
        doc_id: u32,
        page_ids: Vec<u32>,
        path: String,
        hidden: Vec<ObjectId>,
    ) -> std::result::Result<Extracted, EngineError> {
        self.ask(|reply| Job::ExtractPages {
            doc_id,
            page_ids,
            path,
            hidden,
            reply,
        })
        .await
    }

    /// 把文档现在的内容完整重写到 `path`（见 `Session::write_copy`），返回写出的字节数。
    pub async fn write_copy(
        &self,
        doc_id: u32,
        path: String,
    ) -> std::result::Result<u64, EngineError> {
        self.ask(|reply| Job::WriteCopy {
            doc_id,
            path,
            reply,
        })
        .await
    }

    /// 按序号批量生成前的检查（见 [`batch::check`]）。
    pub async fn batch_check(
        &self,
        doc_id: u32,
        batch: Option<SerialBatch>,
    ) -> std::result::Result<BatchReport, EngineError> {
        self.ask(|reply| Job::BatchCheck {
            doc_id,
            batch,
            reply,
        })
        .await
    }

    /// 再检查一遍，有一张不通过就报错；通过了把文档现在的样子（连同没保存的修改）写到 `path`，给任务进程读。
    pub async fn batch_prepare(
        &self,
        doc_id: u32,
        path: String,
        batch: SerialBatch,
    ) -> std::result::Result<u32, EngineError> {
        self.ask(|reply| Job::BatchPrepare {
            doc_id,
            path,
            batch,
            reply,
        })
        .await
    }

    pub async fn batch_table_columns(
        &self,
        doc_id: u32,
    ) -> std::result::Result<TemplateColumns, EngineError> {
        self.ask(|reply| Job::BatchTableColumns { doc_id, reply })
            .await
    }

    pub async fn batch_check_table(
        &self,
        doc_id: u32,
        table: Arc<Table>,
        options: BatchTableOptions,
    ) -> std::result::Result<TableCheck, EngineError> {
        self.ask(|reply| Job::BatchCheckTable {
            doc_id,
            table,
            options,
            reply,
        })
        .await
    }

    pub async fn batch_prepare_table(
        &self,
        doc_id: u32,
        table: Arc<Table>,
        options: BatchTableOptions,
        path: String,
        data: String,
    ) -> std::result::Result<(u32, u32), EngineError> {
        self.ask(|reply| Job::BatchPrepareTable {
            doc_id,
            table,
            options,
            path,
            data,
            reply,
        })
        .await
    }

    /// 按这一页上的空白带推断拆分的网格（见 [`split::detect`]），没认出来是 `None`。
    pub async fn split_detect(
        &self,
        doc_id: u32,
        page_id: u32,
    ) -> std::result::Result<Option<Detected>, EngineError> {
        self.ask(|reply| Job::SplitDetect {
            doc_id,
            page_id,
            reply,
        })
        .await
    }

    /// 打印预览：把这一页按打印设置画在一张白纸上（见 [`PdfiumState::print_preview`]）。
    pub async fn print_preview(
        &self,
        params: PrintLayoutPreviewParams,
    ) -> std::result::Result<PrintPreview, EngineError> {
        self.ask(|reply| Job::PrintPreview { params, reply }).await
    }

    /// 打印前的条码检查：这一页上的条码，按打印设置排在纸上之后有没有问题（见 [`PdfiumState::print_check`]）。
    pub async fn print_check(
        &self,
        params: PrintLayoutCheckParams,
    ) -> std::result::Result<PrintCheck, EngineError> {
        self.ask(|reply| Job::PrintCheck { params, reply }).await
    }

    /// 读一个对象上的条码：PDFium 线程上只画图，读码、核对放到别的线程上。返回画的时候文档的版本和结果。
    pub async fn barcode_read(
        &self,
        params: BarcodeReadParams,
    ) -> std::result::Result<(u64, Inspection), EngineError> {
        let (version, capture) = self.ask(|reply| Job::BarcodeRead { params, reply }).await?;
        let inspection = tokio::task::spawn_blocking(move || capture.read())
            .await
            .map_err(|error| EngineError::Render(error.to_string()))?
            .map_err(check_error)?;
        Ok((version, inspection))
    }

    /// 一页上校验位不对的编号。和缩略图一样等 PDFium 线程空闲时才查。
    pub async fn check_numbers(
        &self,
        params: TextCheckNumbersParams,
    ) -> std::result::Result<(u64, Vec<WrongNumber>), EngineError> {
        self.ask(|reply| Job::CheckNumbers { params, reply }).await
    }

    /// 按纸张做一页打印校准页，写到 `params.path`（见 [`magpdf_engine::calibration`]）。
    pub async fn print_calibration(
        &self,
        params: PrintLayoutCalibrationParams,
    ) -> std::result::Result<(), EngineError> {
        self.ask(|reply| Job::PrintCalibration { params, reply })
            .await
    }

    /// 在 `path` 写一份新的空白 PDF：`pages` 页，每页 `width`×`height`（pt）。
    pub async fn create_blank(
        &self,
        path: String,
        width: f32,
        height: f32,
        pages: u32,
    ) -> std::result::Result<(), EngineError> {
        self.ask(|reply| Job::CreateBlank {
            path,
            width,
            height,
            pages,
            reply,
        })
        .await
    }

    pub async fn export_template(
        &self,
        doc_id: u32,
        path: String,
    ) -> std::result::Result<TemplatePreview, EngineError> {
        self.ask(|reply| Job::ExportTemplate {
            doc_id,
            path,
            reply,
        })
        .await
    }

    /// 看一份 PDF 当模板是什么样：磁盘上的文件，或者开着的文档现在的样子，只能给一个。文件可能在慢的网络盘上，在别的
    /// 线程上读好再交给 PDFium 线程：开着的文档这时照样能画、能改。
    pub async fn inspect_template(
        &self,
        params: TemplateInspectParams,
    ) -> std::result::Result<TemplatePreview, EngineError> {
        let subject = match (params.path, params.doc_id) {
            (Some(path), None) => {
                let read = tokio::task::spawn_blocking(move || std::fs::read(path))
                    .await
                    .map_err(|error| EngineError::Render(error.to_string()))?;
                TemplateSubject::File(read.map_err(|error| EngineError::Open {
                    error: error.into(),
                    with_password: false,
                })?)
            }
            (None, Some(doc_id)) => TemplateSubject::Document(doc_id),
            _ => {
                return Err(EngineError::InvalidArgument(
                    "path、docId 要给一个，也只能给一个",
                ));
            }
        };
        self.ask(|reply| Job::InspectTemplate { subject, reply })
            .await
    }

    /// 要当套打底图的文件的第 `page` 页：尺寸和长边 `max_side` 像素的预览图。编码不占 PDFium 线程。
    pub async fn overlay_base_page(
        &self,
        path: String,
        page: u32,
        max_side: u32,
    ) -> std::result::Result<OverlayBasePage, EngineError> {
        let preview = self
            .ask(|reply| Job::OverlayBasePage {
                path,
                page,
                max_side,
                reply,
            })
            .await?;
        let BasePreview {
            page_count,
            page,
            page_width,
            page_height,
            size_guessed,
            bitmap,
        } = preview;
        let (width, height) = (bitmap.width(), bitmap.height());
        let encoded = tokio::task::spawn_blocking(move || encode_png(&bitmap))
            .await
            .ok()
            .flatten();
        let png = encoded.ok_or_else(|| EngineError::Render("底图预览没有编成 PNG".to_owned()))?;
        region::check_fits_in_frame(png.len())?;
        Ok(OverlayBasePage {
            page_count: u32::try_from(page_count).unwrap_or(u32::MAX),
            page: u32::try_from(page).unwrap_or(u32::MAX),
            page_width,
            page_height,
            size_guessed,
            width,
            height,
            png,
        })
    }

    /// 用 `source` 当底图做一份套打文档写到 `path`。
    pub async fn create_overlay(
        &self,
        path: String,
        source: String,
        cut: BaseCut,
    ) -> std::result::Result<(), EngineError> {
        self.ask(|reply| Job::CreateOverlay {
            path,
            source,
            cut,
            reply,
        })
        .await
    }

    /// `comp.preview`：照 `comp.place` 的规矩生成一个组件，画成透明底的图。编 PNG 不占 PDFium 线程。
    pub async fn component_preview(
        &self,
        kind: ComponentKind,
        params: ComponentParams,
        scale: f32,
    ) -> std::result::Result<CompPreview, EngineError> {
        let preview = self
            .ask(|reply| Job::ComponentPreview {
                kind,
                params,
                scale,
                reply,
            })
            .await?;
        let ComponentPreview {
            left,
            top,
            width,
            height,
            bitmap,
        } = preview;
        let encoded = tokio::task::spawn_blocking(move || encode_png(&bitmap))
            .await
            .ok()
            .flatten();
        let png = encoded.ok_or_else(|| EngineError::Render("组件预览没有编成 PNG".to_owned()))?;
        Ok(CompPreview {
            left,
            top,
            width,
            height,
            png,
        })
    }

    /// 全部内置模板，按固定的先后。
    pub async fn builtin_templates(
        &self,
    ) -> std::result::Result<Vec<BuiltinTemplate>, EngineError> {
        self.ask(|reply| Job::BuiltinTemplates { reply }).await
    }

    /// 把内置模板 `id` 做成 PDF 写到 `path`。没有这个模板时报参数不合法。
    pub async fn create_builtin(
        &self,
        path: String,
        id: String,
    ) -> std::result::Result<(), EngineError> {
        self.ask(|reply| Job::CreateBuiltin { path, id, reply })
            .await
    }

    pub async fn ocr_bitmap(
        &self,
        doc_id: u32,
        page_id: u32,
    ) -> std::result::Result<OcrBitmap, EngineError> {
        self.ask(|reply| Job::OcrBitmap {
            doc_id,
            page_id,
            reply,
        })
        .await
    }

    /// 这几页是不是扫描页（方案 6.1），按 `page_ids` 的顺序。有一页不存在就整个报错。
    /// 这是后台工作：PDFium 线程空闲时才做，一次判断一页，中间来了新任务（渲染、取对象）先做新任务，
    /// 打开大文档时不会拖慢首屏。
    pub async fn page_kinds(
        &self,
        doc_id: u32,
        page_ids: Vec<u32>,
    ) -> std::result::Result<Vec<PageKind>, EngineError> {
        self.ask(|reply| Job::PageKinds {
            doc_id,
            page_ids,
            reply,
        })
        .await
    }

    /// 这几页页面内容用到的字体（《接口协议》6.10 `font.document`），按 `page_ids` 的顺序；有一页不存在就整个
    /// 报错。每页的结果按页缓存（页面内容变了才重新查）：缓存里都有的马上回答，有没查过的页等 PDFium 线程空闲
    /// 时一页一页查，中间来了新任务（渲染、取对象）先做新任务，和 [`Self::page_kinds`] 一样。
    /// 返回的字体还没有和这台电脑上的字体对过（[`magpdf_engine::fonts::Classifier`]）。
    pub async fn document_fonts(
        &self,
        doc_id: u32,
        page_ids: Vec<u32>,
    ) -> std::result::Result<FontScan, EngineError> {
        self.ask(|reply| Job::FontDocument {
            doc_id,
            page_ids,
            reply,
        })
        .await
    }

    /// 页面面板的缩略图：放进 `width` × `height` 像素的框里。和 [`Self::page_kinds`] 一样等 PDFium 线程
    /// 空闲时才画，不耽误瓦片；排在页面判断、后台保真校验前面。
    pub async fn thumbnail(
        &self,
        doc_id: u32,
        page_id: u32,
        width: u32,
        height: u32,
    ) -> std::result::Result<Thumbnail, EngineError> {
        self.ask(|reply| Job::Thumbnail {
            doc_id,
            page_id,
            width,
            height,
            reply,
        })
        .await
    }

    /// 页面上的一块画成 PNG（《接口协议》12.3 `render.region`，提取印章用）：`rect` 是 PDF 用户空间里要的那一块，
    /// `dpi` 是分辨率。和 [`Self::thumbnail`] 一样等 PDFium 线程空闲时才画，排在瓦片后面、缩略图前面；是页面
    /// 现在的样子，没保存的修改也画上，不改文档。
    ///
    /// 一块最大 1600 万像素，PNG 编码要几百毫秒到一两秒，放在 PDFium 线程外面做：线程画好位图就去做别的，
    /// 瓦片不用等编码。
    pub async fn region(
        &self,
        doc_id: u32,
        page_id: u32,
        rect: [f32; 4],
        dpi: u32,
    ) -> std::result::Result<RegionImage, EngineError> {
        let drawn = self
            .ask(|reply| Job::Region {
                doc_id,
                page_id,
                rect,
                dpi,
                reply,
            })
            .await?;
        let DrawnRegion { rect, bitmap } = drawn;
        let (width, height) = (bitmap.width(), bitmap.height());
        let encoded = tokio::task::spawn_blocking(move || encode_png(&bitmap))
            .await
            .ok()
            .flatten();
        let png = encoded.ok_or_else(|| EngineError::Render("这一块没有编成 PNG".to_owned()))?;
        region::check_fits_in_frame(png.len())?;
        Ok(RegionImage {
            rect,
            width,
            height,
            png,
        })
    }

    /// 马上校验这几页的保真度。结论不在返回值里，而是每页一条 [`Notice::Fidelity`]。
    pub async fn check_fidelity(
        &self,
        doc_id: u32,
        page_ids: Vec<u32>,
    ) -> std::result::Result<(), EngineError> {
        self.ask(|reply| Job::CheckFidelity {
            doc_id,
            page_ids,
            reply,
        })
        .await
    }

    pub fn shutdown(&self) {
        let _ = self.send(Job::Shutdown);
    }
}

struct PdfiumState {
    docs: Vec<OpenDoc>,
    next_doc_id: u32,
    lib: &'static Library,
    notices: mpsc::UnboundedSender<Notice>,
    /// 等着在空闲时做保真校验的页：（docId，页序号），按页面第一次显示的先后。
    background: VecDeque<(u32, usize)>,
    /// 进过 `background` 的页。每页只排一次：校验出错（没有结论）的页不会每渲染一块瓦片就再排一次。
    queued: HashSet<(u32, usize)>,
    /// 等着在空闲时判断的 `ocr.pageKinds`，按到达的先后。排在保真校验前面：界面等着它开始自动识别。
    kinds: VecDeque<PendingKinds>,
    /// 缓存里还没有全部结果的 `font.document`，按到达的先后。缓存里都有的当场回答，不排队。
    fonts: VecDeque<PendingFonts>,
    /// 排着的 `render.region`，空闲时一块一块画；排在缩略图前面。
    regions: VecDeque<PendingRegion>,
    /// 排着的缩略图，空闲时一张一张画。
    thumbnails: VecDeque<PendingThumbnail>,
    /// 排着的 `text.checkNumbers`（界面在后台一页一页地问），空闲时一页一页查。
    checks: VecDeque<PendingCheck>,
    /// 自动备份；`None` 时不做。
    snapshots: Option<SnapshotConfig>,
    /// 撤销步数上限（`session.configure`）；`None` 时用编辑会话的默认值。
    history_limit: Option<usize>,
    /// 内置模板的列表（带缩略图），第一次问的时候做好，之后用它。
    builtins: Option<Vec<BuiltinTemplate>>,
    /// 剪贴板：整个程序一个，各份文档共用；引擎重启就没了。
    clipboard: Held,
    /// 复制过几次，做记号用。
    copies: u64,
    /// 屏幕上画表单域用的层。
    forms: FormLayers,
}

/// 排着队的 `ocr.pageKinds`：`kinds` 是已经判断完的前几页。
struct PendingKinds {
    doc_id: u32,
    page_ids: Vec<u32>,
    kinds: Vec<PageKind>,
    reply: Reply<Vec<PageKind>>,
}

/// 排着队的 `font.document`：缓存里没有的页空闲时一页一页查（[`PdfiumState::fonts_step`]）。
struct PendingFonts {
    doc_id: u32,
    page_ids: Vec<u32>,
    reply: Reply<FontScan>,
}

/// `font.document` 在 PDFium 线程上查到的结果：文档当时的版本号，加上每页（按请求的先后）用到的字体。
/// 字体还没有和这台电脑上的字体对过，那一步放在线程外面做（见 [`magpdf_engine::fonts::Classifier`]）。
#[derive(Debug, Clone)]
pub struct FontScan {
    pub version: u64,
    pub pages: Vec<(u32, Vec<PageFont>)>,
}

/// 排着队的 `text.checkNumbers`。
struct PendingCheck {
    params: TextCheckNumbersParams,
    reply: Reply<(u64, Vec<WrongNumber>)>,
}

struct PendingThumbnail {
    doc_id: u32,
    page_id: u32,
    width: u32,
    height: u32,
    reply: Reply<Thumbnail>,
}

/// 一页的缩略图。
#[derive(Debug, Clone)]
pub struct Thumbnail {
    pub width: u32,
    pub height: u32,
    /// PNG，Base64。
    pub png: String,
}

/// 排着队的 `render.region`。
struct PendingRegion {
    doc_id: u32,
    page_id: u32,
    rect: [f32; 4],
    dpi: u32,
    reply: Reply<DrawnRegion>,
}

/// `page.extract` 做完带回去的东西。
#[derive(Debug)]
pub struct Extracted {
    /// 写出的字节数。
    pub bytes: u64,
    /// 隐藏对象在写出来的每一页里的序号，见 `PageExtractResult::hidden`。
    pub hidden: Vec<Vec<u32>>,
}

/// 隐藏对象 `hidden` 在这几页（PDFium 的页序号）各页里的层级序号，和 `pages` 一一对应；哪一页上都没有时是空的。
/// 页面导进新文件时内容流原样复制，在那份文件里序号不变。
fn hidden_per_page(session: &Session<'_>, pages: &[usize], hidden: &[ObjectId]) -> Vec<Vec<u32>> {
    let hidden: BTreeSet<ObjectId> = hidden.iter().copied().collect();
    let per_page: Vec<Vec<u32>> = pages
        .iter()
        .map(|&page| {
            session
                .present_z_indices(page, &hidden)
                .into_iter()
                // 一页的对象数放不进 u32 是不可能的；真到了这一步，打印任务会因为序号超出范围报错
                .map(|z| u32::try_from(z).unwrap_or(u32::MAX))
                .collect()
        })
        .collect();
    if per_page.iter().all(Vec::is_empty) {
        Vec::new()
    } else {
        per_page
    }
}

/// 画好的一块页面（`render.region`）：位图还没有编成 PNG。
#[derive(Debug)]
pub struct DrawnRegion {
    /// 实际画的那一块 `[left, bottom, right, top]`（PDF 用户空间），裁到了页面的可见区域里。
    pub rect: [f32; 4],
    /// 白底不透明的 BGRA，宽高是显示方向上的像素数。
    pub bitmap: Bitmap,
}

/// 一块页面的图（`render.region` 的结果）。
#[derive(Debug, Clone)]
pub struct RegionImage {
    /// 实际画的那一块，写法同 [`DrawnRegion::rect`]。
    pub rect: [f32; 4],
    pub width: u32,
    pub height: u32,
    /// PNG，Base64。
    pub png: String,
}

impl PdfiumState {
    fn handle(&mut self, job: Job) {
        match job {
            Job::Open {
                path,
                password,
                snapshot,
                draft,
                reply,
            } => {
                let _ =
                    reply.send(self.open(path, password.as_deref(), snapshot.as_deref(), draft));
            }
            Job::CreateBlank {
                path,
                width,
                height,
                pages,
                reply,
            } => {
                let _ = reply.send(self.create_blank(&path, width, height, pages));
            }
            Job::ExportTemplate {
                doc_id,
                path,
                reply,
            } => {
                let _ = reply.send(self.export_template(doc_id, &path));
            }
            Job::InspectTemplate { subject, reply } => {
                let _ = reply.send(self.inspect_template(subject));
            }
            Job::OverlayBasePage {
                path,
                page,
                max_side,
                reply,
            } => {
                let _ = reply.send(self.overlay_base_page(&path, page, max_side));
            }
            Job::CreateOverlay {
                path,
                source,
                cut,
                reply,
            } => {
                let _ = reply.send(self.create_overlay(&path, &source, &cut));
            }
            Job::ComponentPreview {
                kind,
                params,
                scale,
                reply,
            } => {
                let spec = new_component(kind, params);
                let _ = reply
                    .send(preview_component(self.lib, &spec, scale).map_err(EngineError::from));
            }
            Job::BuiltinTemplates { reply } => {
                let _ = reply.send(self.builtin_templates());
            }
            Job::CreateBuiltin { path, id, reply } => {
                let _ = reply.send(self.create_builtin(&path, &id));
            }
            Job::OcrBitmap {
                doc_id,
                page_id,
                reply,
            } => {
                let _ = reply.send(self.ocr_bitmap(doc_id, page_id));
            }
            Job::PageKinds {
                doc_id,
                page_ids,
                reply,
            } => {
                self.queue_page_kinds(doc_id, page_ids, reply);
            }
            Job::FontDocument {
                doc_id,
                page_ids,
                reply,
            } => {
                self.queue_font_scan(PendingFonts {
                    doc_id,
                    page_ids,
                    reply,
                });
            }
            Job::Thumbnail {
                doc_id,
                page_id,
                width,
                height,
                reply,
            } => {
                self.queue_thumbnail(PendingThumbnail {
                    doc_id,
                    page_id,
                    width,
                    height,
                    reply,
                });
            }
            Job::Region {
                doc_id,
                page_id,
                rect,
                dpi,
                reply,
            } => {
                self.queue_region(PendingRegion {
                    doc_id,
                    page_id,
                    rect,
                    dpi,
                    reply,
                });
            }
            Job::RenderTile {
                doc_id,
                page_id,
                scale,
                x,
                y,
                layer,
                reply,
            } => {
                let rendered = self.render_tile(doc_id, page_id, scale, (x, y), layer.as_ref());
                if rendered.is_ok() {
                    // 这一页显示出来了：等队列空了，提前把它的保真校验做掉（方案 2.3）。
                    self.queue_background_check(doc_id, page_id as usize);
                }
                let _ = reply.send(rendered);
            }
            Job::PageSurface {
                doc_id,
                page_id,
                scale,
                reply,
            } => {
                let _ = reply.send(self.page_surface(doc_id, page_id, scale));
            }
            Job::ListDocs { reply } => {
                let _ = reply.send(self.docs.iter().map(info).collect());
            }
            Job::Permissions { doc_id, reply } => {
                let _ = reply.send(self.find(doc_id).map(|d| d.permissions));
            }
            Job::Unlock {
                doc_id,
                owner_password,
                reply,
            } => {
                let _ = reply.send(self.unlock(doc_id, &owner_password));
            }
            Job::CloseDoc { doc_id, reply } => {
                let before = self.docs.len();
                self.docs.retain(|d| d.doc_id != doc_id);
                self.background.retain(|(doc, _)| *doc != doc_id);
                self.queued.retain(|(doc, _)| *doc != doc_id);
                self.forms.forget_doc(doc_id);
                let _ = reply.send(self.docs.len() != before);
            }
            Job::Snapshot {
                doc_id,
                page_ids,
                reply,
            } => {
                let _ = reply.send(self.snapshot(doc_id, page_ids.as_deref()));
            }
            Job::Objects {
                doc_id,
                page_id,
                reply,
            } => {
                let _ = reply.send(
                    self.page_of(doc_id, page_id)
                        .and_then(|(d, page)| Ok(d.session.objects(page)?)),
                );
            }
            Job::TextNames {
                doc_id,
                page_id,
                reply,
            } => {
                let _ = reply.send(self.page_of(doc_id, page_id).and_then(|(d, page)| {
                    let names = d.session.text_names(page)?;
                    Ok((d.session.version(), names))
                }));
            }
            Job::PageText {
                doc_id,
                page_id,
                reply,
            } => {
                let _ = reply.send(self.page_of(doc_id, page_id).and_then(|(d, page)| {
                    let text = d.session.page_text(page)?;
                    Ok((d.session.version(), text))
                }));
            }
            Job::AnnotList {
                doc_id,
                page_id,
                reply,
            } => {
                let _ = reply.send(self.page_of(doc_id, page_id).and_then(|(d, page)| {
                    let annots = d.session.annots(page)?;
                    Ok((d.session.version(), annots))
                }));
            }
            Job::TextRects {
                doc_id,
                page_id,
                ranges,
                reply,
            } => {
                let _ = reply.send(self.page_of(doc_id, page_id).and_then(|(d, page)| {
                    let rects = d.session.text_rects(page, &ranges)?;
                    Ok((d.session.version(), rects))
                }));
            }
            Job::HitTest {
                doc_id,
                page_id,
                x,
                y,
                mode,
                reply,
            } => {
                let _ = reply.send(
                    self.page_of(doc_id, page_id)
                        .and_then(|(d, page)| Ok(d.session.hit_test(page, x, y, mode)?)),
                );
            }
            Job::Copy { doc_id, ids, reply } => {
                let _ = reply.send(self.copy(doc_id, &ids));
            }
            Job::Edit {
                doc_id,
                base_version,
                op,
                reply,
            } => {
                // 修改已经做了，页面列表取不出来也不算命令失败：不带列表，界面自己再问
                let outcome = self.edit(doc_id, base_version, op).map(|(change, extras)| {
                    self.forget_fonts(doc_id, &change);
                    let pages = change
                        .pages_changed
                        .then(|| self.snapshot(doc_id, None).ok().map(|(_, pages)| pages))
                        .flatten();
                    Edited {
                        change,
                        pages,
                        seam: extras.seam,
                        exploded: extras.exploded,
                        dissolved: extras.dissolved,
                        pasted: extras.pasted,
                        group: extras.group,
                    }
                });
                // 修改命令会先校验它碰到的页；刚得出的结论（不管命令成没成）也要让界面知道。
                self.report_new_verdicts(doc_id);
                // 从这一刻起有没保存的修改：过一个备份间隔就写自动备份
                if outcome.is_ok()
                    && let Ok(d) = self.find_mut(doc_id)
                    && d.unsaved()
                    && d.dirty_since.is_none()
                {
                    d.dirty_since = Some(Instant::now());
                }
                let _ = reply.send(outcome);
            }
            Job::CheckFidelity {
                doc_id,
                page_ids,
                reply,
            } => {
                let _ = reply.send(self.check_fidelity(doc_id, &page_ids));
            }
            Job::Save {
                doc_id,
                path,
                mode,
                reply,
            } => {
                let _ = reply.send(self.save(doc_id, path, mode));
            }
            Job::ExtractPages {
                doc_id,
                page_ids,
                path,
                hidden,
                reply,
            } => {
                let _ = reply.send(self.extract_pages(doc_id, &page_ids, &path, &hidden));
            }
            Job::WriteCopy {
                doc_id,
                path,
                reply,
            } => {
                let _ = reply.send(self.write_copy(doc_id, &path));
            }
            Job::BatchCheck {
                doc_id,
                batch,
                reply,
            } => {
                let _ = reply.send(self.find(doc_id).and_then(|d| {
                    Ok(batch::check(
                        d.session.document(),
                        d.session.pages(),
                        batch,
                    )?)
                }));
            }
            Job::BatchPrepare {
                doc_id,
                path,
                batch,
                reply,
            } => {
                let _ = reply.send(self.batch_prepare(doc_id, &path, batch));
            }
            Job::BatchTableColumns { doc_id, reply } => {
                let _ = reply.send(self.batch_table_columns(doc_id));
            }
            Job::BatchCheckTable {
                doc_id,
                table,
                options,
                reply,
            } => {
                let _ = reply.send(self.batch_check_table(doc_id, &table, &options));
            }
            Job::BatchPrepareTable {
                doc_id,
                table,
                options,
                path,
                data,
                reply,
            } => {
                let _ =
                    reply.send(self.batch_prepare_table(doc_id, &table, &options, &path, &data));
            }
            Job::SplitDetect {
                doc_id,
                page_id,
                reply,
            } => {
                let _ = reply.send(self.page_of(doc_id, page_id).and_then(|(d, index)| {
                    let page = d
                        .session
                        .page(index)
                        .map_err(|error| EngineError::Render(error.to_string()))?;
                    split::detect(&page).map_err(|error| EngineError::Render(error.to_string()))
                }));
            }
            Job::PrintPreview { params, reply } => {
                let _ = reply.send(self.print_preview(&params));
            }
            Job::PrintCheck { params, reply } => {
                let _ = reply.send(self.print_check(&params));
            }
            Job::BarcodeRead { params, reply } => {
                let _ = reply.send(self.barcode_read(&params));
            }
            Job::CheckNumbers { params, reply } => {
                self.queue_check(PendingCheck { params, reply });
            }
            Job::PrintCalibration { params, reply } => {
                let _ = reply.send(self.print_calibration(&params));
            }
            Job::Style { doc_id, id, reply } => {
                let _ = reply.send(self.find_mut(doc_id).and_then(|d| Ok(d.session.style(id)?)));
            }
            Job::PageColors {
                doc_id,
                page_id,
                reply,
            } => {
                let _ = reply.send(
                    self.page_of(doc_id, page_id)
                        .and_then(|(d, page)| Ok(d.session.page_colors(page)?)),
                );
            }
            Job::ObjectColors { doc_id, ids, reply } => {
                let _ = reply.send(
                    self.find_mut(doc_id)
                        .and_then(|d| Ok(d.session.object_colors(&ids)?)),
                );
            }
            Job::PickColor {
                doc_id,
                page_id,
                point,
                scale,
                hidden,
                reply,
            } => {
                let _ = reply.send(self.pick_color(doc_id, page_id, point, scale, hidden));
            }
            Job::ShowColor {
                doc_id,
                color,
                reply,
            } => {
                let _ = reply.send(
                    self.find_mut(doc_id)
                        .and_then(|d| Ok(d.session.show_color(&color)?)),
                );
            }
            Job::History { doc_id, reply } => {
                let _ = reply.send(self.find_mut(doc_id).map(|d| d.session.history()));
            }
            Job::TextInfo { doc_id, id, reply } => {
                let _ = reply.send(
                    self.find_mut(doc_id)
                        .and_then(|d| Ok(d.session.text_info(id)?)),
                );
            }
            Job::TextLine { doc_id, id, reply } => {
                let _ = reply.send(
                    self.find_mut(doc_id)
                        .and_then(|d| Ok(d.session.text_line(id)?)),
                );
            }
            Job::CheckText {
                doc_id,
                id,
                text,
                scope,
                reply,
            } => {
                let outcome = self
                    .find_mut(doc_id)
                    .and_then(|d| Ok(d.session.check_text(id, &text, scope)?));
                // 保真校验可能刚做出结论
                self.report_new_verdicts(doc_id);
                let _ = reply.send(outcome);
            }
            Job::ImageCrop { doc_id, id, reply } => {
                let _ = reply.send(
                    self.find_mut(doc_id)
                        .and_then(|d| Ok(d.session.image_crop(id)?)),
                );
            }
            Job::ImageSource { doc_id, id, reply } => {
                let _ = reply.send(
                    self.find_mut(doc_id)
                        .and_then(|d| Ok(d.session.image_source(id)?)),
                );
            }
            Job::OriginalImage {
                doc_id,
                id,
                format,
                path,
                reply,
            } => {
                let _ = reply.send(self.original_image(doc_id, id, format, &path));
            }
            Job::SetText {
                doc_id,
                base_version,
                id,
                text,
                scope,
                reply,
            } => {
                let outcome = self.find_mut(doc_id).and_then(|d| {
                    let version = d.session.version();
                    if base_version != version {
                        return Err(EngineError::VersionConflict {
                            current: version,
                            base: base_version,
                        });
                    }
                    Ok(d.session.set_text_scoped(id, &text, scope)?)
                });
                if let Ok((change, _)) = &outcome {
                    self.forget_fonts(doc_id, change);
                }
                self.report_new_verdicts(doc_id);
                if outcome.is_ok()
                    && let Ok(d) = self.find_mut(doc_id)
                    && d.unsaved()
                    && d.dirty_since.is_none()
                {
                    d.dirty_since = Some(Instant::now());
                }
                let _ = reply.send(outcome);
            }
            Job::SetTextFont {
                doc_id,
                base_version,
                id,
                font,
                size,
                reply,
            } => {
                let outcome = self.find_mut(doc_id).and_then(|d| {
                    let version = d.session.version();
                    if base_version != version {
                        return Err(EngineError::VersionConflict {
                            current: version,
                            base: base_version,
                        });
                    }
                    Ok(d.session.set_text_font(id, font.as_ref(), size)?)
                });
                if let Ok((change, _)) = &outcome {
                    self.forget_fonts(doc_id, change);
                }
                self.report_new_verdicts(doc_id);
                if outcome.is_ok()
                    && let Ok(d) = self.find_mut(doc_id)
                    && d.unsaved()
                    && d.dirty_since.is_none()
                {
                    d.dirty_since = Some(Instant::now());
                }
                let _ = reply.send(outcome);
            }
            Job::Configure {
                history_limit,
                snapshot_interval,
            } => {
                if let Some(limit) = history_limit {
                    self.history_limit = Some(limit);
                    for doc in &mut self.docs {
                        doc.session.set_history_limit(limit);
                    }
                }
                if let (Some(interval), Some(config)) = (snapshot_interval, &mut self.snapshots) {
                    config.interval = interval;
                }
            }
            #[cfg(test)]
            Job::Gate { entered, release } => {
                let _ = entered.send(());
                // 测试出了岔子也不能把线程永远卡住
                let _ = release.recv_timeout(Duration::from_secs(120));
            }
            Job::Shutdown => {}
        }
    }

    /// 没有别的任务时做一项后台工作：给一个显示过、还没有结论的页面做保真校验。
    /// 返回这一趟有没有做事；没有事可做时返回 `false`，线程去等下一个任务。
    fn background_step(&mut self) -> bool {
        while let Some((doc_id, page)) = self.background.pop_front() {
            // 文档已经关了，或者修改命令已经先校验过这一页
            let Ok(d) = self.find_mut(doc_id) else {
                continue;
            };
            if d.session.known_fidelity(page).is_some() {
                continue;
            }
            if let Err(e) = d.session.check_fidelity(page) {
                tracing::warn!("后台保真校验没有做成：{e}");
            }
            self.report_new_verdicts(doc_id);
            return true;
        }
        self.snapshot_step()
    }

    /// 最早一份该写自动备份的时刻：有没保存的修改、备份的不是现在这一版的文档，从变脏（或者上次备份）起
    /// 过一个间隔。没有要备份的文档时为 `None`。
    fn next_snapshot_due(&self) -> Option<Instant> {
        let interval = self.snapshots.as_ref()?.interval;
        self.docs
            .iter()
            .filter(|d| d.unsaved() && d.snapshot_version != Some(d.session.version()))
            .filter_map(|d| {
                let since = d.dirty_since?;
                let from = d.last_snapshot.map_or(since, |last| last.max(since));
                Some(from + interval)
            })
            .min()
    }

    /// 到时候了的话写一份自动备份（一次一份）。写不成（已签名、磁盘满）记日志，下个间隔再试。
    fn snapshot_step(&mut self) -> bool {
        let Some(config) = self.snapshots.clone() else {
            return false;
        };
        let now = Instant::now();
        let Some(index) = self.docs.iter().position(|d| {
            d.unsaved()
                && d.snapshot_version != Some(d.session.version())
                && d.dirty_since.is_some_and(|since| {
                    d.last_snapshot.map_or(since, |last| last.max(since)) + config.interval <= now
                })
        }) else {
            return false;
        };
        let d = &mut self.docs[index];
        d.last_snapshot = Some(now);
        let file = config.file(d.doc_id);
        let written = d
            .session
            .save_full()
            .map_err(|e| e.to_string())
            .and_then(|saved| {
                std::fs::create_dir_all(&config.dir).map_err(|e| e.to_string())?;
                write_replacing(&file, &saved.bytes).map_err(|e| e.to_string())
            });
        match written {
            Ok(()) => {
                let version = d.session.version();
                d.snapshot_version = Some(version);
                let _ = self.notices.send(Notice::Snapshot {
                    doc_id: d.doc_id,
                    file,
                    version,
                });
            }
            // 日志里不写路径和文档内容（《工程规范》4）
            Err(error) => tracing::warn!("自动备份没有写成：{error}"),
        }
        true
    }

    /// 页面显示过了（渲染过瓦片）：还没有校验结论的话，排到后台去校验。
    fn queue_background_check(&mut self, doc_id: u32, page: usize) {
        let pending = self
            .find(doc_id)
            .is_ok_and(|d| d.session.known_fidelity(page).is_none());
        if pending && self.queued.insert((doc_id, page)) {
            self.background.push_back((doc_id, page));
        }
    }

    /// 把一份文档里刚得出的校验结论发出去。
    fn report_new_verdicts(&mut self, doc_id: u32) {
        let Ok(d) = self.find_mut(doc_id) else {
            return;
        };
        for (page, verdict) in d.session.take_new_verdicts() {
            let _ = self.notices.send(Notice::Fidelity {
                doc_id,
                page_id: u32::try_from(page).unwrap_or(u32::MAX),
                fidelity: PageFidelity::of(Some(verdict)),
            });
        }
    }

    fn check_fidelity(
        &mut self,
        doc_id: u32,
        page_ids: &[u32],
    ) -> std::result::Result<(), EngineError> {
        // 先确认页都在，再动手：页号不对的请求一页也不校验、一条结论也不发。
        for &page_id in page_ids {
            self.page_of(doc_id, page_id)?;
        }
        for &page_id in page_ids {
            let (d, page) = self.page_of(doc_id, page_id)?;
            let verdict = d.session.check_fidelity(page)?;
            // 这一页的结论在下面直接发，不再走“刚得出的结论”那一路，免得发两遍
            d.session.take_new_verdicts();
            let _ = self.notices.send(Notice::Fidelity {
                doc_id,
                page_id,
                fidelity: PageFidelity::of(Some(verdict)),
            });
        }
        Ok(())
    }

    fn open(
        &mut self,
        path: String,
        password: Option<&str>,
        snapshot: Option<&str>,
        draft: bool,
    ) -> std::result::Result<DocInfo, EngineError> {
        let source = snapshot.unwrap_or(&path);
        let mut session = open_session(self.lib, source, password)?;
        let doc_id = self.next_doc_id;
        self.next_doc_id += 1;
        let title = title_of(&path);
        if let Some(limit) = self.history_limit {
            session.set_history_limit(limit);
        }
        session.remember_password(password);
        // 用权限密码打开的，这里就什么都许可了
        let permissions = permissions::of(session.document());
        let from_snapshot = snapshot.is_some();
        // 从模板新建、新建空白的文档（没保存过的草稿）不算 PDF/A；从自动备份恢复的照备份里写的
        let pdfa = if draft && !from_snapshot {
            None
        } else {
            session.pdfa().map(str::to_owned)
        };
        let entry = OpenDoc {
            doc_id,
            path,
            title,
            draft,
            pdfa,
            // 从自动备份打开的：和磁盘上的文件不一样，算没保存；备份里就是现在这一版，不用马上再备份
            saved_version: (!from_snapshot && !draft).then_some(session.version()),
            dirty_since: (from_snapshot || draft).then(Instant::now),
            snapshot_version: from_snapshot.then_some(session.version()),
            last_snapshot: None,
            fonts: FontCache::default(),
            permissions,
            session,
        };
        let info = info(&entry);
        self.docs.push(entry);
        Ok(info)
    }

    /// `doc.unlock`（《接口协议》12.1）：拿这份文档打开时的原始字节带这个密码另开一份核对，开出来什么都许可才算数，
    /// 核对完就关掉。只记下“解开了”：这份文档（修改、撤销记录、版本、对象编号、存盘用的密钥）一样不动。
    /// 本来就没有限制的直接返回。
    fn unlock(
        &mut self,
        doc_id: u32,
        owner_password: &str,
    ) -> std::result::Result<DocInfo, EngineError> {
        let lib = self.lib;
        let d = self.find_mut(doc_id)?;
        if d.permissions != DocPermissions::ALL {
            // C 字符串里不能有 NUL，这样的密码一定不对
            if owner_password.contains('\0') {
                return Err(EngineError::NotOwner);
            }
            let copy = match d.session.document().reopen(lib, Some(owner_password)) {
                Some(copy) => copy.map_err(|error| EngineError::Open {
                    error,
                    with_password: true,
                })?,
                // 没有原始字节的新建文档不会有限制，到不了这里
                None => return Err(EngineError::NotOwner),
            };
            // 打开密码也开得出来，但开出来的还是有限制的
            if permissions::of(&copy) != DocPermissions::ALL {
                return Err(EngineError::NotOwner);
            }
            d.permissions = DocPermissions::ALL;
        }
        Ok(info(d))
    }

    fn create_blank(
        &self,
        path: &str,
        width: f32,
        height: f32,
        pages: u32,
    ) -> std::result::Result<(), EngineError> {
        if ![width, height]
            .iter()
            .all(|size| (1.0..=MAX_BLANK_SIDE_PT).contains(size))
        {
            return Err(EngineError::InvalidArgument("页面尺寸不合法"));
        }
        if !(1..=MAX_BLANK_PAGES).contains(&pages) {
            return Err(EngineError::InvalidArgument("页数要在 1 到 500 之间"));
        }
        let mut session = Session::create(self.lib)?;
        for _ in 0..pages {
            session.add_blank_page(width, height)?;
        }
        let saved = session.save_full()?;
        write_replacing(std::path::Path::new(path), &saved.bytes).map_err(SaveError::Io)?;
        Ok(())
    }

    /// 内置模板的列表：每个现做一份文档，取第一页画缩略图。做一次之后记下来（内容是编进引擎的，不会变）。
    /// 哪个模板做不出来（比如没有能显示中文的字体）也照样列出来，只是没有缩略图：新建的时候再报原因。
    fn builtin_templates(&mut self) -> std::result::Result<Vec<BuiltinTemplate>, EngineError> {
        if let Some(listed) = &self.builtins {
            return Ok(listed.clone());
        }
        let mut listed = Vec::new();
        for template in builtin::templates()? {
            let thumbnail = match template.create(self.lib) {
                Ok(session) => template_thumbnail(self.lib, &session),
                Err(error) => {
                    tracing::warn!("内置模板 {} 做不出来：{error}", template.id);
                    None
                }
            };
            let (page_width, page_height) = template.page_size_pt();
            listed.push(BuiltinTemplate {
                id: template.id.clone(),
                name: template.name.clone(),
                category: template.category.clone(),
                preview: TemplatePreview {
                    page_count: u32::try_from(template.pages.len()).unwrap_or(u32::MAX),
                    page_width,
                    page_height,
                    thumbnail,
                    overlay: false,
                },
            });
        }
        self.builtins = Some(listed.clone());
        Ok(listed)
    }

    fn create_builtin(&self, path: &str, id: &str) -> std::result::Result<(), EngineError> {
        let template =
            builtin::find(id)?.ok_or(EngineError::InvalidArgument("没有这个内置模板"))?;
        let saved = template.create(self.lib)?.save_full()?;
        write_replacing(std::path::Path::new(path), &saved.bytes).map_err(SaveError::Io)?;
        Ok(())
    }

    fn export_template(
        &self,
        doc_id: u32,
        path: &str,
    ) -> std::result::Result<TemplatePreview, EngineError> {
        let document = self.find(doc_id)?;
        let saved = document.session.save_full()?;
        let preview = template_preview(
            self.lib,
            &document.session,
            overlay::has_backdrop(&saved.bytes),
        );
        write_replacing(std::path::Path::new(path), &saved.bytes).map_err(SaveError::Io)?;
        Ok(preview)
    }

    /// `template.inspect`：磁盘上一份 PDF 的内容，或者开着的文档现在的样子（没存的也算）。磁盘上的文件和 `doc.open` 走
    /// 同样的准备，看到的和真打开的一样；不记进开着的文档，什么也不改。
    fn inspect_template(
        &self,
        subject: TemplateSubject,
    ) -> std::result::Result<TemplatePreview, EngineError> {
        match subject {
            TemplateSubject::File(bytes) => {
                let doc = prepare::open_bytes(self.lib, bytes, None).map_err(|error| {
                    EngineError::Open {
                        error,
                        with_password: false,
                    }
                })?;
                let session = Session::from_document(self.lib, doc);
                let overlay = opened_with_backdrop(&session);
                Ok(template_preview(self.lib, &session, overlay))
            }
            TemplateSubject::Document(doc_id) => {
                let session = &self.find(doc_id)?.session;
                // 有没有套打底图按现在存盘会写出去的字节看。签了名的不能完整重写，看打开时读进来的那份
                let overlay = match session.save_full() {
                    Ok(saved) => overlay::has_backdrop(&saved.bytes),
                    Err(SaveError::Signed) => opened_with_backdrop(session),
                    Err(error) => return Err(error.into()),
                };
                Ok(template_preview(self.lib, session, overlay))
            }
        }
    }

    fn overlay_base_page(
        &self,
        path: &str,
        page: u32,
        max_side: u32,
    ) -> std::result::Result<BasePreview, EngineError> {
        let bytes = overlay::read_base_file(std::path::Path::new(path))?;
        let base = Base::open(self.lib, bytes)?;
        Ok(base.preview(page as usize, max_side)?)
    }

    fn create_overlay(
        &self,
        path: &str,
        source: &str,
        cut: &BaseCut,
    ) -> std::result::Result<(), EngineError> {
        let bytes = overlay::read_base_file(std::path::Path::new(source))?;
        let base = Base::open(self.lib, bytes)?;
        let made = overlay::create(self.lib, &base, cut).map_err(|error| match error {
            OverlayError::Protected => protected_file(std::path::Path::new(source), "底图文件"),
            error => error.into(),
        })?;
        write_replacing(std::path::Path::new(path), &made).map_err(SaveError::Io)?;
        Ok(())
    }

    /// 存盘（方案 9.1、9.2）。`mode` 省略时：已签名的文档增量保存（完整重写会让签名失效），别的完整重写。
    /// 要增量保存却写不了（加了密的、新建的文档……）时，没签名的退回完整重写，签了名的不存。
    fn save(
        &mut self,
        doc_id: u32,
        path: Option<String>,
        mode: Option<SaveMode>,
    ) -> std::result::Result<SaveOutcome, EngineError> {
        let d = self.find_mut(doc_id)?;
        if d.draft
            && path
                .as_deref()
                .is_none_or(|target| target.eq_ignore_ascii_case(&d.path))
        {
            return Err(EngineError::InvalidArgument("请为新建文档选择保存位置"));
        }
        let target = path.unwrap_or_else(|| d.path.clone());
        let signed = d.session.document().signature_count() > 0;
        let incremental = mode.map_or(signed, |mode| mode == SaveMode::Incremental);
        let saved = if incremental {
            match d.session.save_incremental() {
                Ok(saved) => saved,
                Err(error @ (SaveError::NotIncremental(_) | SaveError::SelfCheck)) => {
                    if signed {
                        tracing::warn!("已签名的文档没能增量保存：{error}");
                        return Err(SaveError::Signed.into());
                    }
                    tracing::info!("退回完整重写：{error}");
                    d.session.save_full()?
                }
                Err(error) => return Err(error.into()),
            }
        } else {
            d.session.save_full()?
        };
        write_replacing(std::path::Path::new(&target), &saved.bytes).map_err(SaveError::Io)?;
        d.session.mark_saved(&saved);
        let previous_path = std::mem::replace(&mut d.path, target);
        d.title = title_of(&d.path);
        d.draft = false;
        // 存好了：没有没保存的修改，自动备份作废（文件由通信线程删）
        d.saved_version = Some(d.session.version());
        d.dirty_since = None;
        d.snapshot_version = None;
        Ok(SaveOutcome {
            previous_path,
            path: d.path.clone(),
            title: d.title.clone(),
            version: d.session.version(),
            bytes: saved.bytes.len() as u64,
            dropped: saved.dropped,
            appended: saved.appended,
        })
    }

    fn find(&self, doc_id: u32) -> std::result::Result<&OpenDoc, EngineError> {
        self.docs
            .iter()
            .find(|d| d.doc_id == doc_id)
            .ok_or(EngineError::NoDocument { doc_id })
    }

    fn find_mut(&mut self, doc_id: u32) -> std::result::Result<&mut OpenDoc, EngineError> {
        self.docs
            .iter_mut()
            .find(|d| d.doc_id == doc_id)
            .ok_or(EngineError::NoDocument { doc_id })
    }

    fn snapshot(
        &self,
        doc_id: u32,
        page_ids: Option<&[u32]>,
    ) -> std::result::Result<(u64, Vec<PageShape>), EngineError> {
        let d = self.find(doc_id)?;
        let doc = d.session.document();
        let failed = |e: pdfium_sys::Error| EngineError::Render(e.to_string());
        let fidelity = |page: usize| PageFidelity::of(d.session.known_fidelity(page));
        let order = d.session.pages();
        let pages = match page_ids {
            None => order
                .iter()
                .enumerate()
                .map(|(index, &page)| {
                    // 类型写错、又补不了的页 PDFium 打不开（见 `magpdf_engine::prepare`）：给个 A4，别让整份文档打不开
                    let (width, height) = doc.page_size(page).unwrap_or((595.0, 842.0));
                    Ok(PageShape {
                        page_id: page,
                        index,
                        width,
                        height,
                        fidelity: fidelity(page),
                        detail: None,
                    })
                })
                .collect::<std::result::Result<Vec<_>, EngineError>>()?,
            Some(ids) => ids
                .iter()
                .map(|&page_id| {
                    let page = page_id as usize;
                    let Some(index) = order.iter().position(|&p| p == page) else {
                        return Err(EngineError::NoPage { doc_id, page_id });
                    };
                    let (width, height, detail) = match doc.page_geometry(page) {
                        Ok(geometry) => (
                            geometry.width,
                            geometry.height,
                            Some(PageDetail {
                                rotation: geometry.rotation,
                                visible: geometry.bounds,
                            }),
                        ),
                        // 打不开的坏页同上
                        Err(_) if doc.page_size(page).is_err() => (595.0, 842.0, None),
                        Err(error) => return Err(failed(error)),
                    };
                    Ok(PageShape {
                        page_id: page,
                        index,
                        width,
                        height,
                        fidelity: fidelity(page),
                        detail,
                    })
                })
                .collect::<std::result::Result<Vec<_>, EngineError>>()?,
        };
        Ok((d.session.version(), pages))
    }

    /// 找到文档并确认这一页在文档里（删掉的页不在）。`pageId` 是 PDFium 的页序号（见 `Session::pages`）。
    fn page_of(
        &mut self,
        doc_id: u32,
        page_id: u32,
    ) -> std::result::Result<(&mut OpenDoc, usize), EngineError> {
        page_in(&mut self.docs, doc_id, page_id)
    }

    /// `color.pick`：表单域画在页面上面，吸到的颜色也一样。
    fn pick_color(
        &mut self,
        doc_id: u32,
        page_id: u32,
        point: (f32, f32),
        scale: f32,
        hidden: Vec<ObjectId>,
    ) -> std::result::Result<PickedColor, EngineError> {
        let (d, page) = page_in(&mut self.docs, doc_id, page_id)?;
        let forms = self
            .forms
            .of_page(self.lib, doc_id, &mut d.session, page)
            .and_then(|doc| doc.keep_page(0).ok());
        let hidden = hidden.into_iter().collect();
        Ok(d.session
            .pick_color_with_forms(page, point, scale, &hidden, forms.as_ref())?)
    }

    /// 把几个对象复制到剪贴板；复制不了时剪贴板不动。
    fn copy(&mut self, doc_id: u32, ids: &[ObjectId]) -> std::result::Result<Copied, EngineError> {
        let clipboard = self.find_mut(doc_id)?.session.copy(ids)?;
        self.copies += 1;
        // 起点随机：引擎重启以后，界面手里的旧记号不会碰巧对上
        let token = format!(
            "{:016x}-{}",
            RandomState::new().hash_one(self.copies),
            self.copies
        );
        let copied = Copied {
            token: token.clone(),
            count: clipboard.count(),
            bounds: clipboard.bounds(),
        };
        self.clipboard = Some((token, Arc::new(clipboard)));
        Ok(copied)
    }

    /// 做一条修改。盖骑缝章时除了变化，还给各页那一片的编号和这一组的标识；拆开内容组、粘贴、复制对象时还给新对象
    /// 的编号。
    fn edit(
        &mut self,
        doc_id: u32,
        base_version: Option<u64>,
        op: EditOp,
    ) -> std::result::Result<(Change, EditExtras), EngineError> {
        let clipboard = self.clipboard.clone();
        let session = &mut self.find_mut(doc_id)?.session;
        if let Some(base) = base_version
            && base != session.version()
        {
            return Err(EngineError::VersionConflict {
                current: session.version(),
                base,
            });
        }
        let mut extras = EditExtras::default();
        let change = match op {
            EditOp::Transform { ids, matrix } => session.transform(&ids, matrix)?,
            EditOp::TransformEach { items, label } => session.transform_each(&items, label)?,
            EditOp::Fill { ids, paint } => session.set_fill_paint(&ids, paint)?,
            EditOp::Opacity { ids, opacity } => session.set_opacity(&ids, opacity)?,
            EditOp::PathStyle { ids, style } => session.set_path_style(&ids, style)?,
            EditOp::Blend { ids, mode } => session.set_blend_mode(&ids, mode)?,
            EditOp::InsertShape { page_id, spec } => {
                if !session.has_page(page_id as usize) {
                    return Err(EngineError::NoPage { doc_id, page_id });
                }
                session.insert_shape(page_id as usize, &spec)?.1
            }
            EditOp::MoveAnnots {
                page_id,
                ids,
                delta,
            } => {
                if !session.has_page(page_id as usize) {
                    return Err(EngineError::NoPage { doc_id, page_id });
                }
                session.move_annots(page_id as usize, &ids, delta)?
            }
            EditOp::DeleteAnnots { page_id, ids } => {
                if !session.has_page(page_id as usize) {
                    return Err(EngineError::NoPage { doc_id, page_id });
                }
                session.delete_annots(page_id as usize, &ids)?
            }
            EditOp::Delete {
                ids,
                with_seam_group,
            } => {
                if with_seam_group {
                    session.delete_with_seam_group(&ids)?
                } else {
                    session.delete(&ids)?
                }
            }
            EditOp::ExplodeForm { id } => {
                let (ids, change) = session.explode_form(id)?;
                extras.exploded = Some(ids);
                change
            }
            EditOp::Dissolve { ids } => {
                let (dissolved, change) = session.dissolve(&ids)?;
                extras.dissolved = Some(dissolved);
                change
            }
            EditOp::Paste { page_id, token, at } => {
                if !session.has_page(page_id as usize) {
                    return Err(EngineError::NoPage { doc_id, page_id });
                }
                let Some((_, clip)) = clipboard.filter(|(held, _)| *held == token) else {
                    return Err(EngineError::InvalidArgument(NO_CLIPBOARD));
                };
                let (ids, change) = session.paste(page_id as usize, &clip, at)?;
                extras.pasted = Some(ids);
                change
            }
            EditOp::Duplicate { ids, offset } => {
                let (ids, change) = session.duplicate(&ids, offset)?;
                extras.pasted = Some(ids);
                change
            }
            EditOp::CropImage { id, rect } => session.crop_image(id, rect)?,
            EditOp::SetClip { ids, shape } => session.set_clip(&ids, shape)?,
            EditOp::ReplaceImage { id, image } => session.replace_image(id, image)?,
            EditOp::PlaceComponent {
                page_id,
                kind,
                params,
                at,
            } => {
                if !session.has_page(page_id as usize) {
                    return Err(EngineError::NoPage { doc_id, page_id });
                }
                let spec = new_component(kind, params);
                session.place_component(page_id as usize, &spec, at)?.1
            }
            EditOp::PlaceImage {
                page_id,
                kind,
                image,
                at,
            } => {
                if !session.has_page(page_id as usize) {
                    return Err(EngineError::NoPage { doc_id, page_id });
                }
                session.place_image(page_id as usize, kind, image, at)?.1
            }
            EditOp::PlaceSeamSeal {
                page_ids,
                picture,
                edge,
                width,
                top,
            } => {
                let pages = live_pages(session, doc_id, &page_ids)?;
                let (placed, change) =
                    session.place_seam_seal(&pages, &picture, edge, width, top)?;
                extras.seam = Some(placed);
                change
            }
            EditOp::OcrLayer { page_id, layer } => {
                if !session.has_page(page_id as usize) {
                    return Err(EngineError::NoPage { doc_id, page_id });
                }
                session.set_ocr_layer(page_id as usize, &layer)?.1
            }
            EditOp::OcrLayers { layers } => {
                if let Some(&(page_id, _)) = layers
                    .iter()
                    .find(|(page_id, _)| !session.has_page(*page_id as usize))
                {
                    return Err(EngineError::NoPage { doc_id, page_id });
                }
                let layers: Vec<(usize, &OcrLayer)> = layers
                    .iter()
                    .map(|(page_id, layer)| (*page_id as usize, layer))
                    .collect();
                session.set_ocr_layers(&layers)?
            }
            EditOp::UpdateComponent { id, params, at } => {
                let mut spec = session.component(id)?;
                spec.content = params.content.unwrap_or(spec.content);
                spec.size = params.size.unwrap_or(spec.size);
                spec.ec_level = params.ec_level.or(spec.ec_level);
                spec.color = params.color.or(spec.color);
                spec.border = params.border.or(spec.border);
                spec.date_format = params.date_format.or(spec.date_format);
                spec.checkbox = patch_checkbox(spec.checkbox, params.checkbox);
                spec.extra = patch_extra(spec.extra, params.extra);
                session.update_component_at(id, &spec, at)?
            }
            EditOp::SetField { id, name } => session.set_field(id, &name)?,
            EditOp::SetTabOrder { page_id, ids } => {
                if !session.has_page(page_id as usize) {
                    return Err(EngineError::NoPage { doc_id, page_id });
                }
                session.set_tab_order(page_id as usize, &ids)?
            }
            EditOp::Group { ids } => {
                let (group, change) = session.group(&ids)?;
                extras.group = Some(group);
                change
            }
            EditOp::Ungroup { ids } => session.ungroup(&ids)?,
            EditOp::Regroup {
                ids,
                from,
                into,
                index,
            } => session.regroup(&ids, from.as_deref(), into.as_deref(), index)?,
            EditOp::SetMeta {
                ids,
                name,
                locked,
                no_print,
            } => session.set_meta_with_print(&ids, name.as_deref(), locked, no_print)?,
            EditOp::SetGroupMeta {
                page_id,
                group,
                name,
                locked,
            } => {
                if !session.has_page(page_id as usize) {
                    return Err(EngineError::NoPage { doc_id, page_id });
                }
                session.set_group_meta(page_id as usize, &group, name.as_deref(), locked)?
            }
            EditOp::Undo => session.undo()?,
            EditOp::Redo => session.redo()?,
            EditOp::Jump { applied } => session.jump(applied)?,
            EditOp::Reorder { ids, op } => session.reorder(&ids, op)?,
            EditOp::RotatePages {
                page_ids,
                quarter_turns,
            } => {
                let pages = live_pages(session, doc_id, &page_ids)?;
                session.rotate_pages(&pages, quarter_turns)?
            }
            EditOp::Deskew { pages } => {
                let (page_ids, angles): (Vec<u32>, Vec<f32>) = pages.into_iter().unzip();
                let pages = live_pages(session, doc_id, &page_ids)?;
                session.deskew_pages(&pages.into_iter().zip(angles).collect::<Vec<_>>())?
            }
            EditOp::CropPages { page_ids, rect } => {
                let pages = live_pages(session, doc_id, &page_ids)?;
                session.crop_pages(&pages, rect)?
            }
            EditOp::DeletePages { page_ids } => {
                let pages = live_pages(session, doc_id, &page_ids)?;
                session.delete_pages(&pages)?
            }
            EditOp::InsertBlankPage { at, width, height } => {
                session.insert_blank_page(at, width, height)?
            }
            EditOp::InsertFilePages { at, path, pages } => {
                let bytes = std::fs::read(&path)
                    .map_err(|e| EditError::Source(pdfium_sys::Error::Io(e)))?;
                session
                    .insert_document_pages(at, Arc::new(bytes), pages.as_deref())
                    .map_err(|error| match error {
                        EditError::SourceProtected => protected_file(&path, "要插入的文件"),
                        error => error.into(),
                    })?
            }
            EditOp::MovePages { page_ids, to } => {
                let pages = live_pages(session, doc_id, &page_ids)?;
                session.move_pages(&pages, to)?
            }
        };
        Ok((change, extras))
    }

    fn render_tile(
        &mut self,
        doc_id: u32,
        page_id: u32,
        scale: f32,
        (x, y): (u32, u32),
        layer: Option<&Layer>,
    ) -> std::result::Result<(Bitmap, u64), EngineError> {
        let (d, page) = page_in(&mut self.docs, doc_id, page_id)?;
        let version = d.session.version();
        // 表单域画在页面内容上面；单独画几个对象的层（拖动预览用）里没有它们
        let forms = match layer {
            Some(Layer::Only(_)) => None,
            _ => self.forms.of_page(self.lib, doc_id, &mut d.session, page),
        };
        // 别的批注也画在上面，单独画几个对象的层里同样没有
        let annots = match layer {
            Some(Layer::Only(_)) => false,
            _ => d.session.draws_annotations(page)?,
        };
        let flags = if annots {
            RenderFlags::ANNOT
        } else {
            RenderFlags::NONE
        };
        // 层里的对象换成页内序号。对不上的（不在这一页、已经删掉）整块瓦片不画。
        let filter = match layer {
            None => None,
            Some(Layer::Without(ids)) => Some((false, d.session.z_indices(page, ids)?)),
            Some(Layer::Only(ids)) => Some((true, d.session.z_indices(page, ids)?)),
        };
        let failed = |e: &dyn std::fmt::Display| EngineError::Render(e.to_string());
        // 整页的瓦片画在一直开着的那一份页面上，不用每块瓦片都重新解析内容流（方案第 7 节）。分层渲染要暂时
        // 隐藏对象，会在页面句柄里留下“已修改”的标记（见 `render_rect_filtered` 的说明），所以另开一份
        // 句柄来画，画完关掉，标记随它一起没有。
        let page = match filter {
            None => d.session.page(page).map_err(|e| failed(&e))?,
            Some(_) => d
                .session
                .document()
                .load_page(page)
                .map_err(|e| failed(&e))?,
        };
        let surface = PageSurface::new(&page, scale);
        let rect = PixelRect::tile(x, y);
        let mut bitmap = match &filter {
            None => render_rect(&page, surface, rect, flags, PAPER),
            Some((false, indices)) => render_rect_filtered(
                &page,
                surface,
                rect,
                flags,
                PAPER,
                LayerFilter::Without(indices),
            ),
            Some((true, indices)) => render_rect_filtered(
                &page,
                surface,
                rect,
                flags,
                CLEAR,
                LayerFilter::Only(indices),
            ),
        }
        .map_err(|e| EngineError::Render(e.to_string()))?;
        if let Some(forms) = forms {
            draw_forms(&mut bitmap, forms, surface, (x, y));
        }
        Ok((bitmap, version))
    }

    /// 先确认页都在（不在的马上报错），再排进 `kinds`，空闲时一页一页判断（[`Self::kinds_step`]）。
    fn queue_page_kinds(&mut self, doc_id: u32, page_ids: Vec<u32>, reply: Reply<Vec<PageKind>>) {
        if let Some(error) = page_ids
            .iter()
            .find_map(|&page_id| self.page_of(doc_id, page_id).err())
        {
            let _ = reply.send(Err(error));
            return;
        }
        if page_ids.is_empty() {
            let _ = reply.send(Ok(Vec::new()));
            return;
        }
        self.kinds.push_back(PendingKinds {
            doc_id,
            kinds: Vec::with_capacity(page_ids.len()),
            page_ids,
            reply,
        });
    }

    /// 先确认页都在（不在的马上报错），缓存里都有的当场回答，否则排进 `fonts`，空闲时一页一页查
    /// （[`Self::fonts_step`]）。
    fn queue_font_scan(&mut self, pending: PendingFonts) {
        match self.font_step(&pending, false) {
            Ok(None) => self.fonts.push_back(pending),
            Ok(Some(scan)) => {
                let _ = pending.reply.send(Ok(scan));
            }
            Err(error) => {
                let _ = pending.reply.send(Err(error));
            }
        }
    }

    /// 查排在最前面的那个 `font.document` 的下一页。没有排着的返回 false。
    fn fonts_step(&mut self) -> bool {
        let Some(pending) = self.fonts.pop_front() else {
            return false;
        };
        match self.font_step(&pending, true) {
            Ok(None) => self.fonts.push_front(pending),
            Ok(Some(scan)) => {
                let _ = pending.reply.send(Ok(scan));
            }
            Err(error) => {
                let _ = pending.reply.send(Err(error));
            }
        }
        true
    }

    /// 往前做一步：页都还在才继续（排队期间文档关了、页没了，照样报错）；`scan` 为真时先查一页缓存里没有的；
    /// 每一页都在缓存里了就把结果交出去，没有就是还没做完（`None`）。结果是一口气从缓存里取出来的，所以版本号
    /// 和各页的字体是同一个时刻的：排队期间文档被改了，改到的页缓存作废，会重新查。
    fn font_step(
        &mut self,
        pending: &PendingFonts,
        scan: bool,
    ) -> std::result::Result<Option<FontScan>, EngineError> {
        let doc_id = pending.doc_id;
        let d = self.find_mut(doc_id)?;
        if let Some(&page_id) = pending
            .page_ids
            .iter()
            .find(|&&page_id| !d.session.has_page(page_id as usize))
        {
            return Err(EngineError::NoPage { doc_id, page_id });
        }
        if scan
            && let Some(&page_id) = pending
                .page_ids
                .iter()
                .find(|&&page_id| !d.fonts.contains(page_id as usize))
        {
            d.fonts
                .fonts_of(d.session.document(), page_id as usize)
                .map_err(|error| EngineError::Render(error.to_string()))?;
        }
        let mut pages = Vec::with_capacity(pending.page_ids.len());
        for &page_id in &pending.page_ids {
            let Some(fonts) = d.fonts.cached(page_id as usize) else {
                return Ok(None);
            };
            pages.push((page_id, fonts.to_vec()));
        }
        Ok(Some(FontScan {
            version: d.session.version(),
            pages,
        }))
    }

    /// 一次修改（命令、撤销、重做）动过的页，缓存里的字体作废。
    fn forget_fonts(&mut self, doc_id: u32, change: &Change) {
        if let Ok(d) = self.find_mut(doc_id) {
            d.fonts.invalidate_change(change);
        }
    }

    fn queue_thumbnail(&mut self, pending: PendingThumbnail) {
        if !(1..=1024).contains(&pending.width) || !(1..=1024).contains(&pending.height) {
            let _ = pending.reply.send(Err(EngineError::InvalidArgument(
                "缩略图的宽高要在 1–1024 之间",
            )));
            return;
        }
        if let Err(error) = self.page_of(pending.doc_id, pending.page_id) {
            let _ = pending.reply.send(Err(error));
            return;
        }
        self.thumbnails.push_back(pending);
    }

    /// 画排在最前面的那张缩略图。没有排着的返回 false。
    fn thumbnail_step(&mut self) -> bool {
        let Some(pending) = self.thumbnails.pop_front() else {
            return false;
        };
        let result = page_in(&mut self.docs, pending.doc_id, pending.page_id).and_then(
            |(document, index)| {
                let forms =
                    self.forms
                        .of_page(self.lib, pending.doc_id, &mut document.session, index);
                let page = document
                    .session
                    .page(index)
                    .map_err(|error| EngineError::Render(error.to_string()))?;
                page_png(&page, forms, pending.width, pending.height)
                    .ok_or_else(|| EngineError::Render("缩略图没有画出来".to_owned()))
            },
        );
        let _ = pending.reply.send(result);
        true
    }

    /// 先查不用翻页面就能查的：参数不合法、文档或页不在的马上回错误，不用等空闲；都过了才排进 `regions`。
    /// 文档在排队期间关了、页被删了的，到画的时候（[`Self::region_step`]）照样报错，所以在等的请求一定有应答。
    fn queue_region(&mut self, pending: PendingRegion) {
        if let Err(error) = region::check_args(pending.rect, pending.dpi) {
            let _ = pending.reply.send(Err(error));
            return;
        }
        if let Err(error) = self.page_of(pending.doc_id, pending.page_id) {
            let _ = pending.reply.send(Err(error));
            return;
        }
        self.regions.push_back(pending);
    }

    /// 画排在最前面的那一块。没有排着的返回 false。
    fn region_step(&mut self) -> bool {
        let Some(pending) = self.regions.pop_front() else {
            return false;
        };
        let result = self.draw_region(&pending);
        let _ = pending.reply.send(result);
        true
    }

    /// 画一块页面：画在页面现在的样子上（一直开着的那一份，没保存的修改也在），含批注，白底不透明。
    /// 和瓦片一样只画要的这一块：整页当作画在 `surface` 那么大的像素网格上，位图只有这一块那么大，
    /// 不会先画整页再裁。要画多少像素在分配位图之前就算好、查过了（[`region::plan`]）。
    fn draw_region(
        &mut self,
        pending: &PendingRegion,
    ) -> std::result::Result<DrawnRegion, EngineError> {
        let (document, index) = self.page_of(pending.doc_id, pending.page_id)?;
        let page = document
            .session
            .page(index)
            .map_err(|error| EngineError::Render(error.to_string()))?;
        let geometry = PageGeometry {
            index,
            width: page.width(),
            height: page.height(),
            rotation: page.rotation(),
            bounds: page.bounding_box(),
        };
        let plan = region::plan(&geometry, pending.rect, pending.dpi)?;
        let bitmap = render_rect(&page, plan.surface, plan.pixels, RenderFlags::ANNOT, PAPER)
            .map_err(|error| EngineError::Render(error.to_string()))?;
        Ok(DrawnRegion {
            rect: plan.rect,
            bitmap,
        })
    }

    /// 判断排在最前面的那个请求的下一页。没有排着的请求返回 false。
    fn kinds_step(&mut self) -> bool {
        let Some(mut pending) = self.kinds.pop_front() else {
            return false;
        };
        let page_id = pending.page_ids[pending.kinds.len()];
        // 排队期间文档关了、页没了，照样报错
        let kind = self
            .page_of(pending.doc_id, page_id)
            .and_then(|(document, index)| Ok(document.session.page_kinds(&[index])?[0]));
        match kind {
            Err(error) => {
                let _ = pending.reply.send(Err(error));
            }
            Ok(kind) => {
                pending.kinds.push(kind);
                if pending.kinds.len() == pending.page_ids.len() {
                    let _ = pending.reply.send(Ok(pending.kinds));
                } else {
                    self.kinds.push_front(pending);
                }
            }
        }
        true
    }

    fn ocr_bitmap(
        &mut self,
        doc_id: u32,
        page_id: u32,
    ) -> std::result::Result<OcrBitmap, EngineError> {
        const OCR_SCALE: f32 = 200.0 / 72.0;
        const MAX_SIDE: f32 = 4096.0;
        let (document, index) = self.page_of(doc_id, page_id)?;
        let version = document.session.version();
        let page = document
            .session
            .page(index)
            .map_err(|error| EngineError::Render(error.to_string()))?;
        let (width_pt, height_pt) = (page.width(), page.height());
        if ![width_pt, height_pt]
            .iter()
            .all(|side| side.is_finite() && *side > 0.0)
        {
            return Err(EngineError::InvalidArgument("页面尺寸不合法"));
        }
        let scale = OCR_SCALE.min(MAX_SIDE / width_pt.max(height_pt));
        let width = (width_pt * scale).round().max(1.0) as u32;
        let height = (height_pt * scale).round().max(1.0) as u32;
        let pixels = page
            .render_to_size(width, height, RenderFlags::NONE, PAPER)
            .map_err(|error| EngineError::Render(error.to_string()))?;
        Ok(OcrBitmap {
            pixels,
            width_pt,
            height_pt,
            version,
        })
    }

    fn page_surface(
        &self,
        doc_id: u32,
        page_id: u32,
        scale: f32,
    ) -> std::result::Result<(u32, u32), EngineError> {
        let d = self.find(doc_id)?;
        let doc = d.session.document();
        if !d.session.has_page(page_id as usize) {
            return Err(EngineError::NoPage { doc_id, page_id });
        }
        let page = doc
            .page(page_id as usize)
            .map_err(|e| EngineError::Render(e.to_string()))?;
        let s = PageSurface::new(&page, scale);
        Ok((s.width, s.height))
    }
}

#[derive(Debug)]
struct OpenDoc {
    doc_id: u32,
    path: String,
    title: String,
    draft: bool,
    session: Session<'static>,
    /// 和磁盘上的文件一样的那一版；从自动备份打开、还没保存过时为 `None`。
    saved_version: Option<u64>,
    /// 从什么时候起有没保存的修改。
    dirty_since: Option<Instant>,
    /// 自动备份里是哪一版。
    snapshot_version: Option<u64>,
    /// 上次写（或者试着写）自动备份的时刻。
    last_snapshot: Option<Instant>,
    /// 每页用到的字体（`font.document`），页面内容变了就作废（[`PdfiumState::forget_fonts`]）。
    fonts: FontCache,
    /// 现在许可做什么：打开时照 PDFium 说的，`doc.unlock` 解开后什么都许可。
    permissions: DocPermissions,
    /// 打开时文件声明的 PDF/A 级别（`DocInfo.pdfa`）：打开期间不变，存盘以后也一样。
    pdfa: Option<String>,
}

impl OpenDoc {
    /// 有没有没保存的修改（撤销回保存时的那一版也算没有）。
    fn unsaved(&self) -> bool {
        self.saved_version != Some(self.session.version())
    }
}

/// 纸张一边最长多少 pt（约 7 米）：Windows 的自定义纸张也到不了这么大，再大一定是传错了。
const MAX_PAPER_PT: f32 = 20_000.0;

/// 打印排版的错误换成请求参数不合法（说法给用户看）。
fn layout_error(error: LayoutError) -> EngineError {
    EngineError::InvalidArgument(match error {
        LayoutError::Page => "页面尺寸不合法",
        LayoutError::Paper => "纸张尺寸不合法",
        LayoutError::Printable => "可打印区域不合法",
        LayoutError::Scale => "自定义缩放比例不合法",
        LayoutError::Offset => "打印偏移不合法",
        LayoutError::PagesPerSheet => "每张纸打印的页数只能是 2、4、6、9、16",
        LayoutError::Slot => "要放的页超出了这一张纸的格数",
        LayoutError::PaperTooSmall => "纸太小，一张排不下这么多页",
    })
}

/// 这一页上看的时候当它们不在的对象现在的层级：`hidden`（对象编号，别的页的、对不上的不算）里的，`for_print`
/// 时还有设为不打印的。
fn skipped_objects(
    document: &OpenDoc,
    index: usize,
    hidden: &[u64],
    for_print: bool,
) -> std::result::Result<Vec<usize>, EngineError> {
    let hidden: BTreeSet<ObjectId> = hidden.iter().copied().map(ObjectId).collect();
    let mut skip = document.session.present_z_indices(index, &hidden);
    if for_print {
        skip.extend(document.session.no_print_z_indices(index)?);
        skip.sort_unstable();
        skip.dedup();
    }
    Ok(skip)
}

impl PdfiumState {
    /// 打印预览、条码检查看的那一页：界面上隐藏着的对象（`hidden`，别的页的、对不上的编号不算）当它们不在；
    /// `for_print` 时设为不打印的也当不在。这一页上没有要跳过的就用一直开着的那一份页面；有的话和分层渲染一样另开
    /// 一份句柄（见 [`Self::render_tile`]），让它们不参与渲染，看完随句柄一起丢掉，一直开着的那一份和文档都没有变。
    /// 要打表单域时（见 [`print_forms::needs_copy`]）看的是和打印任务一样做出来的副本。
    fn with_printed_page<T>(
        &mut self,
        doc_id: u32,
        page_id: u32,
        hidden: &[u64],
        for_print: bool,
        annotations: PrintAnnotations,
        look: impl FnOnce(&Page<'_>) -> std::result::Result<T, EngineError>,
    ) -> std::result::Result<T, EngineError> {
        let lib = self.lib;
        let (document, index) = self.page_of(doc_id, page_id)?;
        let skip = skipped_objects(document, index, hidden, for_print)?;
        let failed = |error: pdfium_sys::Error| EngineError::Render(error.to_string());
        let live = document
            .session
            .page(index)
            .map_err(|error| EngineError::Render(error.to_string()))?;
        if print_forms::needs_copy(&live, annotations) {
            drop(live);
            let load = |bytes| {
                Document::load_bytes(lib, bytes, None)
                    .map_err(|error| EngineError::Render(error.to_string()))
            };
            let copy = load(document.session.extract_pages_for_print(&[index])?)?;
            let copy = match print_forms::flatten(&copy, annotations).map_err(failed)? {
                Some(flattened) => load(flattened)?,
                None => copy,
            };
            let page = copy.load_page(0).map_err(failed)?;
            // 只打表单域时页面内容已经去掉了，没有要跳过的
            let skip = if annotations == PrintAnnotations::FormsOnly {
                Vec::new()
            } else {
                skip
            };
            let _hidden =
                HiddenObjects::apply(&page, LayerFilter::Without(&skip)).map_err(failed)?;
            return look(&page);
        }
        if skip.is_empty() {
            return look(&live);
        }
        drop(live);
        let page = document
            .session
            .document()
            .load_page(index)
            .map_err(failed)?;
        let _hidden = HiddenObjects::apply(&page, LayerFilter::Without(&skip)).map_err(failed)?;
        look(&page)
    }

    /// 打印预览（《接口协议》12.3 `print.preview`）：这一页按打印设置排在白纸上，宽 `width` 像素（最多
    /// 2000）、高按纸张的比例；页面伸出纸张的部分不画，灰度、批注、标签模式的不平滑都和真正打印一样。
    /// 排版用 `magpdf-print` 里和任务进程同一个函数，所以这里看到的位置就是打出来的位置。
    /// `clipped` 看渲染出来的像素：有内容落在可打印区域外面才算。`params.hidden` 里的对象当它们不在。
    /// 每张纸打印多页时（`params.per_sheet`）见 [`Self::print_preview_sheet`]。不是修改，文档、撤销记录都不变。
    fn print_preview(
        &mut self,
        params: &PrintLayoutPreviewParams,
    ) -> std::result::Result<PrintPreview, EngineError> {
        if params.width == 0 {
            return Err(EngineError::InvalidArgument("预览的宽度不能是 0"));
        }
        if params.paper.iter().any(|side| *side > MAX_PAPER_PT) {
            return Err(EngineError::InvalidArgument("纸张尺寸不合法"));
        }
        if let Some(per_sheet) = params.per_sheet {
            return self.print_preview_sheet(params, per_sheet);
        }
        let style = RenderStyle::new(params.color, params.annotations, params.label);
        let render_error = |error: magpdf_print::PrintError| EngineError::Render(error.to_string());
        let (placed, bitmap, clipped) = self.with_printed_page(
            params.doc_id,
            params.page_id,
            &params.hidden,
            true,
            params.annotations,
            |page| {
                let placed: Layout = layout(&LayoutInput {
                    page: [page.width(), page.height()],
                    paper: params.paper,
                    printable: params.printable,
                    scale: params.scale,
                    offset_mm: params.offset_mm,
                })
                .map_err(layout_error)?;
                let bitmap = render_preview(
                    page,
                    &PreviewPlan {
                        paper_pt: params.paper,
                        layout: placed,
                        dpi: params.dpi,
                        style,
                        width: params.width,
                    },
                )
                .map_err(render_error)?;
                let clipped = content_outside_printable(page, &placed, params.printable, style)
                    .map_err(render_error)?;
                Ok((placed, bitmap, clipped))
            },
        )?;
        let png =
            encode_png(&bitmap).ok_or_else(|| EngineError::Render("预览图编码失败".to_owned()))?;
        Ok(PrintPreview {
            png,
            paper: params.paper,
            printable: params.printable,
            placement: placed.placement,
            rotated: placed.rotated,
            scale: placed.scale,
            clipped,
            size_mismatch: placed.size_mismatch,
            fit_scale: placed.fit_scale,
            pages: Vec::new(),
        })
    }

    /// 每张纸打印多页时的预览：这一张上的页（`params.sheet_pages`，没给就只有 `page_id`）按先后排进格子，一页一页
    /// 画到同一张白纸上，最后画边框。纸怎么分照整个任务的第一页定，和打印任务、条码检查用的是同一对函数
    /// （[`nup_sheet`]、[`nup_place`]）。返回值里原有的 `placement`、`rotated`、`scale` 是这一张第一页的，
    /// `clipped` 是有没有哪一页被切，`pages` 是每一页落在哪里。
    fn print_preview_sheet(
        &mut self,
        params: &PrintLayoutPreviewParams,
        per_sheet: PerSheet,
    ) -> std::result::Result<PrintPreview, EngineError> {
        if params.label {
            return Err(EngineError::InvalidArgument("标签模式下不能一张纸打多页"));
        }
        let (first_page_id, page_ids) = match &params.sheet_pages {
            Some(sheet) => (sheet.first_page_id, sheet.page_ids.clone()),
            None => (params.page_id, vec![params.page_id]),
        };
        if page_ids.is_empty() || page_ids.len() > per_sheet.pages as usize {
            return Err(EngineError::InvalidArgument("这一张上的页数不对"));
        }
        let style = RenderStyle::new(params.color, params.annotations, params.label);
        let render_error = |error: magpdf_print::PrintError| EngineError::Render(error.to_string());
        let first_page = self.printed_page_size(
            params.doc_id,
            first_page_id,
            &params.hidden,
            params.annotations,
        )?;
        let sheet = nup_sheet(params.paper, params.printable, per_sheet, first_page)
            .map_err(layout_error)?;
        let mut bitmap = blank_preview(params.paper, params.width);
        let mut pages = Vec::with_capacity(page_ids.len());
        for (slot, &page_id) in (0..).zip(&page_ids) {
            let placed = self.with_printed_page(
                params.doc_id,
                page_id,
                &params.hidden,
                true,
                params.annotations,
                |page| {
                    let size = [page.width(), page.height()];
                    let placed = nup_place(&sheet, slot, size, params.printable, params.offset_mm)
                        .map_err(layout_error)?;
                    draw_on_preview(page, &mut bitmap, params.paper, &placed, style)
                        .map_err(render_error)?;
                    let clipped = content_outside_printable(page, &placed, params.printable, style)
                        .map_err(render_error)?;
                    Ok(PlacedPage {
                        placement: placed.placement,
                        rotated: placed.rotated,
                        scale: placed.scale,
                        clipped,
                    })
                },
            )?;
            pages.push(placed);
        }
        if per_sheet.borders {
            for page in &pages {
                frame_preview(&mut bitmap, params.paper, page.placement);
            }
        }
        let png =
            encode_png(&bitmap).ok_or_else(|| EngineError::Render("预览图编码失败".to_owned()))?;
        // 上面查过了：至少有一页
        let first = pages
            .first()
            .copied()
            .ok_or(EngineError::InvalidArgument("这一张上的页数不对"))?;
        Ok(PrintPreview {
            png,
            paper: params.paper,
            printable: params.printable,
            placement: first.placement,
            rotated: sheet.turned,
            scale: first.scale,
            clipped: pages.iter().any(|page| page.clipped),
            size_mismatch: false,
            fit_scale: first.scale,
            pages,
        })
    }

    /// 打印时这一页显示出来的宽、高（pt），看的是和预览、打印同一份页面（见 [`Self::with_printed_page`]）。
    fn printed_page_size(
        &mut self,
        doc_id: u32,
        page_id: u32,
        hidden: &[u64],
        annotations: PrintAnnotations,
    ) -> std::result::Result<[f32; 2], EngineError> {
        self.with_printed_page(doc_id, page_id, hidden, true, annotations, |page| {
            Ok([page.width(), page.height()])
        })
    }

    /// 打印校准页（《接口协议》12.3 `print.calibration`）：按纸张大小做一页，写到 `params.path`（先写临时文件
    /// 再换上去）。和打开的文档无关。
    fn print_calibration(
        &self,
        params: &PrintLayoutCalibrationParams,
    ) -> std::result::Result<(), EngineError> {
        let page = CalibrationPage {
            paper: params.paper,
            printer: &params.printer,
            paper_name: params.paper_name.as_deref(),
            offset_mm: params.offset_mm,
        };
        let bytes = calibration::create(self.lib, &page)?;
        write_replacing(std::path::Path::new(&params.path), &bytes).map_err(SaveError::Io)?;
        Ok(())
    }
}

/// 打印机分辨率（每英寸点数）的下限和上限：和打印机能问出来的、标签打印机到照排机的范围对得上，再离谱的是传错了。
const MIN_CHECK_DPI: u32 = 50;
const MAX_CHECK_DPI: u32 = 2400;

impl PdfiumState {
    /// 打印前的条码检查（《接口协议》12.3 `print.check`）：这一页上有哪些条码（码制、内容、在纸上的位置、
    /// 模块宽度），按打印设置排在纸上之后有没有问题：读不出来（`unreadable`）、被可打印区域切掉（`cut`）、
    /// 模块太窄（`smallModule`）。`sheet` 是 `None` 时没有打印设置，纸张就是页面本身。每张纸打印多页时
    /// （`sheet.per_sheet` 和 `slot` 都有）按这一页放在那一格里的样子查。
    /// 排版用 `magpdf-print` 里和预览、任务进程同一个函数，所以这里看到的位置就是打出来的位置。
    /// `params.hidden` 里的对象当它们不在：藏起来的条码不出现在结果里。另给出这一页要打出来的组件里写着的列名
    /// 占位符（[`batch::page_placeholders`]）：有的话这是按表格批量生成的模板，条码画的是示例。不是修改，文档、撤销
    /// 记录都不变。
    fn print_check(
        &mut self,
        params: &PrintLayoutCheckParams,
    ) -> std::result::Result<PrintCheck, EngineError> {
        if params
            .dpi
            .iter()
            .any(|dpi| !(MIN_CHECK_DPI..=MAX_CHECK_DPI).contains(dpi))
        {
            return Err(EngineError::InvalidArgument("打印机分辨率不合法"));
        }
        if let Some(sheet) = &params.sheet
            && sheet.paper.iter().any(|side| *side > MAX_PAPER_PT)
        {
            return Err(EngineError::InvalidArgument("纸张尺寸不合法"));
        }
        let per_sheet = params.sheet.and_then(|sheet| sheet.per_sheet);
        if per_sheet.is_some() && params.label {
            return Err(EngineError::InvalidArgument("标签模式下不能一张纸打多页"));
        }
        // 每张纸打印多页时纸怎么分照整个任务的第一页定
        let first_page = match per_sheet.and(params.slot) {
            Some(slot) => Some(self.printed_page_size(
                params.doc_id,
                slot.first_page_id,
                &params.hidden,
                params.annotations,
            )?),
            None => None,
        };
        let mut check = self.with_printed_page(
            params.doc_id,
            params.page_id,
            &params.hidden,
            true,
            params.annotations,
            |page| check_page(page, params, first_page).map_err(check_error),
        )?;
        // 只打表单域时页面内容不打：没有可查的条码，也说不上模板
        if params.annotations == PrintAnnotations::FormsOnly {
            check.barcodes.clear();
        } else {
            check.placeholders =
                self.printed_placeholders(params.doc_id, params.page_id, &params.hidden)?;
        }
        Ok(check)
    }

    /// 这一页要打出来的组件里写着的列名占位符（`PrintCheck::placeholders`）：和打印看的一样，`hidden` 里的、设为
    /// 不打印的对象不算。
    fn printed_placeholders(
        &mut self,
        doc_id: u32,
        page_id: u32,
        hidden: &[u64],
    ) -> std::result::Result<Vec<String>, EngineError> {
        let (document, index) = self.page_of(doc_id, page_id)?;
        let skip = skipped_objects(document, index, hidden, true)?;
        let page = document
            .session
            .page(index)
            .map_err(|error| EngineError::Render(error.to_string()))?;
        Ok(batch::page_placeholders(&page, &skip))
    }

    /// `barcode.read`（《接口协议》）：照页面现在的样子画下要读的对象，连盖在上面的东西一起；`hidden` 里的
    /// 对象（要读的这一个除外）当它们不在。不是修改。
    fn barcode_read(
        &mut self,
        params: &BarcodeReadParams,
    ) -> std::result::Result<(u64, Capture), EngineError> {
        let id = ObjectId(params.id);
        let session = &mut self.find_mut(params.doc_id)?.session;
        let (page, subject) = session.barcode_subject(id)?;
        let version = session.version();
        let matrix = session
            .document()
            .page_geometry(page)
            .ok()
            .and_then(|geometry| geometry.display_matrix())
            .ok_or_else(|| EngineError::Render("页面尺寸不合法".to_owned()))?;
        let display = [matrix.a, matrix.b, matrix.c, matrix.d, matrix.e, matrix.f].map(f64::from);
        let hidden: Vec<u64> = params
            .hidden
            .iter()
            .copied()
            .filter(|&other| other != params.id)
            .collect();
        let page_id = u32::try_from(page).unwrap_or(u32::MAX);
        // 看的是屏幕上的样子，不为打印另画表单域，设为不打印的也在
        let capture = self.with_printed_page(
            params.doc_id,
            page_id,
            &hidden,
            false,
            PrintAnnotations::DocOnly,
            |page| capture(page, display, &subject).map_err(check_error),
        )?;
        Ok((version, capture))
    }

    /// 页不在的马上回错误；在的排进 `checks`，空闲时查（[`Self::check_step`]），不挡瓦片和修改。
    fn queue_check(&mut self, pending: PendingCheck) {
        if let Err(error) = self.page_of(pending.params.doc_id, pending.params.page_id) {
            let _ = pending.reply.send(Err(error));
            return;
        }
        self.checks.push_back(pending);
    }

    /// 查排在最前面的那一页。没有排着的返回 false。排队期间文档关了、页删了的照样报错。
    fn check_step(&mut self) -> bool {
        let Some(pending) = self.checks.pop_front() else {
            return false;
        };
        let result = self.check_numbers(&pending.params);
        let _ = pending.reply.send(result);
        true
    }

    /// `text.checkNumbers`（《接口协议》）：一页上校验位不对的箱号、空运单号。不是修改。
    fn check_numbers(
        &mut self,
        params: &TextCheckNumbersParams,
    ) -> std::result::Result<(u64, Vec<WrongNumber>), EngineError> {
        let (document, index) = self.page_of(params.doc_id, params.page_id)?;
        let hidden: BTreeSet<ObjectId> = params.hidden.iter().copied().map(ObjectId).collect();
        let skip = document.session.present_z_indices(index, &hidden);
        let version = document.session.version();
        let numbers = self.with_printed_page(
            params.doc_id,
            params.page_id,
            &params.hidden,
            false,
            PrintAnnotations::DocOnly,
            |page| {
                number_check::check_numbers(page, &skip)
                    .map_err(|error| EngineError::Render(error.to_string()))
            },
        )?;
        Ok((version, numbers))
    }
}

impl PdfiumState {
    /// 提取页面：存到别的文件，不能是正开着的文档（会把它的文件换掉，引擎这边却不知道）。`hidden` 里的对象照样
    /// 写进文件，只在结果里说它们在每一页里排第几（打印时跳过）。缺外观的表单域都照值生成好（见
    /// `Session::extract_pages_for_print`）：打印要，导出图片要，提取出的文件不带表单字典，别的软件也靠它显示。
    fn extract_pages(
        &mut self,
        doc_id: u32,
        page_ids: &[u32],
        path: &str,
        hidden: &[ObjectId],
    ) -> std::result::Result<Extracted, EngineError> {
        let target = std::path::Path::new(path);
        self.refuse_open_document(target)?;
        let d = self.find_mut(doc_id)?;
        let pages = live_pages(&d.session, doc_id, page_ids)?;
        let bytes = d.session.extract_pages_for_print(&pages)?;
        write_replacing(target, &bytes).map_err(SaveError::Io)?;
        Ok(Extracted {
            bytes: bytes.len() as u64,
            hidden: hidden_per_page(&d.session, &pages, hidden),
        })
    }

    /// 优化保存的副本（见 `Session::write_copy`），同样不能是正开着的文档。
    fn write_copy(&mut self, doc_id: u32, path: &str) -> std::result::Result<u64, EngineError> {
        let target = std::path::Path::new(path);
        self.refuse_open_document(target)?;
        Ok(self.find(doc_id)?.session.write_copy(target)?)
    }

    /// 导出原图要写的内容（见 `Session::original_image`），写到的地方同样不能是正开着的文档。
    fn original_image(
        &mut self,
        doc_id: u32,
        id: ObjectId,
        format: ExportFormat,
        path: &str,
    ) -> std::result::Result<(ImageSource, OriginalData), EngineError> {
        self.refuse_open_document(std::path::Path::new(path))?;
        Ok(self.find_mut(doc_id)?.session.original_image(id, format)?)
    }

    /// 写别的文件时不能写到正开着的文档上：会把它的文件换掉，引擎这边却不知道。
    fn refuse_open_document(
        &self,
        target: &std::path::Path,
    ) -> std::result::Result<(), EngineError> {
        if self
            .docs
            .iter()
            .any(|d| std::path::Path::new(&d.path) == target)
        {
            return Err(EngineError::InvalidArgument("不能存到正开着的文档上"));
        }
        Ok(())
    }
}

impl PdfiumState {
    fn batch_prepare(
        &self,
        doc_id: u32,
        path: &str,
        batch: SerialBatch,
    ) -> std::result::Result<u32, EngineError> {
        let d = self.find(doc_id)?;
        let report = batch::check(d.session.document(), d.session.pages(), Some(batch))?;
        if !report.placeholders.is_empty() {
            let names: Vec<String> = report
                .placeholders
                .iter()
                .map(|name| format!("{{{name}}}"))
                .collect();
            return Err(BatchError::Invalid(format!(
                "模板里写了 {}，要按表格生成",
                names.join("、")
            ))
            .into());
        }
        if let Some(problem) = report.problems.first() {
            return Err(BatchError::Invalid(format!(
                "序号 {} 的{}：{}",
                problem.n, problem.component, problem.message
            ))
            .into());
        }
        let bytes = d.session.extract_pages(d.session.pages())?;
        write_replacing(std::path::Path::new(path), &bytes).map_err(SaveError::Io)?;
        Ok(u32::try_from(report.pages).unwrap_or(u32::MAX))
    }

    fn batch_table_columns(
        &self,
        doc_id: u32,
    ) -> std::result::Result<TemplateColumns, EngineError> {
        let d = self.find(doc_id)?;
        Ok(batch::template_columns(
            d.session.document(),
            d.session.pages(),
        )?)
    }

    fn batch_check_table(
        &self,
        doc_id: u32,
        table: &Table,
        options: &BatchTableOptions,
    ) -> std::result::Result<TableCheck, EngineError> {
        let d = self.find(doc_id)?;
        Ok(batch::check_table(
            d.session.document(),
            d.session.pages(),
            table,
            options,
        )?)
    }

    fn batch_prepare_table(
        &self,
        doc_id: u32,
        table: &Table,
        options: &BatchTableOptions,
        path: &str,
        data: &str,
    ) -> std::result::Result<(u32, u32), EngineError> {
        let TableCheck { result, data: rows } = self.batch_check_table(doc_id, table, options)?;
        if !result.ready {
            return Err(EngineError::NotReady(result.problems.first().map_or_else(
                || "现在生成不了".to_owned(),
                // 和对话框里问题清单的一行一个写法
                |problem| match (problem.row, problem.component.as_str()) {
                    (Some(row), "") => format!("第 {row} 行：{}", problem.message),
                    (Some(row), component) => {
                        format!("第 {row} 行 · {component}：{}", problem.message)
                    }
                    (None, "") => problem.message.clone(),
                    (None, component) => format!("{component}：{}", problem.message),
                },
            )));
        }
        let d = self.find(doc_id)?;
        let bytes = d.session.extract_pages(d.session.pages())?;
        write_replacing(std::path::Path::new(path), &bytes).map_err(SaveError::Io)?;
        // 要生成的行里是客户表格的内容：任务做完，主进程删掉这个文件
        let rows = serde_json::to_vec(&rows)
            .map_err(|error| BatchError::Build(format!("要生成的数据写不成：{error}")))?;
        write_replacing(std::path::Path::new(data), &rows).map_err(SaveError::Io)?;
        Ok((result.pages, result.labels))
    }
}

/// 别的文件作者不许复制内容：用它的文件名称呼它（不带目录），拿不到文件名时说 `what`。
fn protected_file(path: &std::path::Path, what: &str) -> EngineError {
    let name = path
        .file_name()
        .map(|name| format!("“{}”", name.to_string_lossy()));
    EngineError::Protected(name.unwrap_or_else(|| what.to_owned()))
}

/// 标签页上显示的文件名。
fn title_of(path: &str) -> String {
    std::path::Path::new(path)
        .file_name()
        .map_or_else(|| path.to_owned(), |n| n.to_string_lossy().into_owned())
}

/// 打开磁盘上的一份文件做成编辑会话：内容组借页面资源、坏页这些都在这里补（见 [`prepare`]）。
fn open_session(
    lib: &'static Library,
    path: &str,
    password: Option<&str>,
) -> std::result::Result<Session<'static>, EngineError> {
    let doc = prepare::open_file(lib, std::path::Path::new(path), password).map_err(|error| {
        EngineError::Open {
            error,
            with_password: password.is_some(),
        }
    })?;
    Ok(Session::from_document(lib, doc))
}

/// 现在第一页的宽、高（pt）；取不到是 0。
fn first_page_size(session: &Session<'_>) -> (f32, f32) {
    match session
        .pages()
        .first()
        .map(|&first| session.document().page(first))
    {
        Some(Ok(page)) => (page.width(), page.height()),
        _ => (0.0, 0.0),
    }
}

fn info(d: &OpenDoc) -> DocInfo {
    let doc = d.session.document();
    let (page_width, page_height) = first_page_size(&d.session);
    DocInfo {
        doc_id: d.doc_id,
        path: d.path.clone(),
        title: d.title.clone(),
        version: u32::try_from(d.session.version()).unwrap_or(u32::MAX),
        page_count: u32::try_from(d.session.page_count()).unwrap_or(0),
        page_width,
        page_height,
        unsaved: d.unsaved(),
        draft: d.draft.then_some(true),
        signed: (doc.signature_count() > 0).then_some(true),
        encrypted: doc.is_encrypted().then_some(true),
        permissions: (d.permissions != DocPermissions::ALL).then_some(d.permissions),
        template: None,
        tagged: d.session.tagged().then_some(true),
        form_fields: d.session.has_form_fields().then_some(true),
        pdfa: d.pdfa.clone(),
    }
}

/// 模板的样子：现在的页数、第一页的尺寸和缩略图，是不是套打。
fn template_preview(lib: &Library, session: &Session<'_>, overlay: bool) -> TemplatePreview {
    let (page_width, page_height) = first_page_size(session);
    TemplatePreview {
        page_count: u32::try_from(session.page_count()).unwrap_or(0),
        page_width,
        page_height,
        thumbnail: template_thumbnail(lib, session),
        overlay,
    }
}

/// 打开时读进来的那份字节里有没有套打底图。
fn opened_with_backdrop(session: &Session<'_>) -> bool {
    session
        .document()
        .shared_bytes()
        .is_some_and(|bytes| overlay::has_backdrop(&bytes))
}

/// 在 `docs` 里找到文档并确认这一页在文档里（[`PdfiumState::page_of`]；另外单开一个，是为了同时能用别的状态）。
fn page_in(
    docs: &mut [OpenDoc],
    doc_id: u32,
    page_id: u32,
) -> std::result::Result<(&mut OpenDoc, usize), EngineError> {
    let d = docs
        .iter_mut()
        .find(|d| d.doc_id == doc_id)
        .ok_or(EngineError::NoDocument { doc_id })?;
    if !d.session.has_page(page_id as usize) {
        return Err(EngineError::NoPage { doc_id, page_id });
    }
    Ok((d, page_id as usize))
}

/// 表单域层叠到画好的页面上（取景和整页渲染一样）。画不上只记一笔：页面照样显示。
fn draw_forms(bitmap: &mut Bitmap, forms: &Document<'_>, surface: PageSurface, origin: (u32, u32)) {
    let drawn = forms
        .keep_page(0)
        .and_then(|page| draw_over(bitmap, &page, surface, origin, RenderFlags::NONE));
    if let Err(error) = drawn {
        tracing::warn!("表单域画不上去：{error}");
    }
}

/// 模板的缩略图：第一页（删过页的话是现在的第一页）。
fn template_thumbnail(lib: &Library, session: &Session<'_>) -> Option<String> {
    let first = *session.pages().first()?;
    let page = session.document().page(first).ok()?;
    // 预览不常看，表单域层现做现用，不记
    let forms = page
        .annotations()
        .iter()
        .any(Annotation::shown_on_screen)
        .then(|| form_layers::build(lib, session, first))
        .flatten();
    page_png(&page, forms.as_ref().map(|(doc, _)| doc), 192, 192).map(|thumbnail| thumbnail.png)
}

/// 把页面画进 `max_width` × `max_height` 像素的框里（保持比例），连同批注，上面叠表单域层 `forms`，编成 PNG。
fn page_png(
    page: &Page<'_>,
    forms: Option<&Document<'_>>,
    max_width: u32,
    max_height: u32,
) -> Option<Thumbnail> {
    let width = page.width();
    let height = page.height();
    if ![width, height]
        .iter()
        .all(|size| size.is_finite() && *size > 0.0)
    {
        return None;
    }
    let (box_width, box_height) = (max_width as f32, max_height as f32);
    let scale = (box_width / width).min(box_height / height);
    let width = (width * scale).round().clamp(1.0, box_width) as u32;
    let height = (height * scale).round().clamp(1.0, box_height) as u32;
    let flags = if page.draws_annotations() {
        RenderFlags::ANNOT
    } else {
        RenderFlags::NONE
    };
    let mut bitmap = page.render_to_size(width, height, flags, PAPER).ok()?;
    if let Some(forms) = forms {
        draw_forms(&mut bitmap, forms, PageSurface { width, height }, (0, 0));
    }
    Some(Thumbnail {
        width,
        height,
        png: encode_png(&bitmap)?,
    })
}

/// 位图编成 PNG（RGBA、8 位），再转 Base64。
fn encode_png(bitmap: &Bitmap) -> Option<String> {
    let mut bytes = Vec::new();
    let mut encoder = png::Encoder::new(&mut bytes, bitmap.width(), bitmap.height());
    encoder.set_color(png::ColorType::Rgba);
    encoder.set_depth(png::BitDepth::Eight);
    {
        let mut writer = encoder.write_header().ok()?;
        writer.write_image_data(&bitmap.to_rgba()).ok()?;
        writer.finish().ok()?;
    }
    Some(STANDARD.encode(bytes))
}

#[cfg(test)]
mod region_tests;

#[cfg(test)]
mod clipboard_tests;
