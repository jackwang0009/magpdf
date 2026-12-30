//! 批量生成（方案 11.7，《组件参数定义》第 6 节）：模板的每一页重复若干遍，生成一份新文档。按序号的（[`check`]、
//! [`generate`]）在本模块；按表格的（[`check_table`]、[`generate_table`]，[`table`]）用同一套生成。
//!
//! - 按序号时随序号变的组件：序号组件，和内容里写了 `{n}`、`{N}` 的组件（[`ComponentSpec::uses_placeholders`]）。
//!   第 k 张（k 从 0 起）的序号是 起始值 + k × 步长；`{n}` 按这一页序号组件的补零位数写，页面上没有序号组件时
//!   不补零。内容里写了列名（[`ComponentSpec::uses_columns`]）的要按表格生成，按序号的查不过。
//! - 按序号生成前逐张检查（[`check`]）：每一张的每个随序号变的组件都按参数定义检查一遍（[`ComponentSpec::check_drawable`]），
//!   列出序号、第几页哪个组件、哪个参数、原因；顺带给出前几张和最后一张的预览。随序号变的组件里有用更新版本的软件
//!   做的（[`component::too_new`]），一张都不生成：参数读不准，照这一版的规矩画会悄悄印出不对的标签。
//! - 生成（[`generate`]）在任务进程里跑（方案 3.3），读的是编辑进程写出来的当前文档（连同没保存的修改），不占
//!   编辑进程的 PDFium 线程。模板页上随序号变的组件拿掉之后，剩下的固定内容（边框、固定文字、Logo）做成一个
//!   Form XObject，每张都引用它，每一批只存一份（一批最多 [`PAGES_PER_CHUNK`] 页，原因见那个常量）；随序号
//!   变的组件每张按原来的位置重新生成（[`Placement`]），还是组件：序号组件记着这一张的序号，别的组件的内容换成
//!   这一张的文字（花括号写两遍，不再是占位符）。
//! - 套打模板的底图（[`crate::overlay`]）不并进固定内容：单独做成一个 Form（同样每一批只存一份），放在每一张
//!   的最下面，带底图的标记，还是锁定的底图，打印不出来。
//! - 结果是一份新文档，模板不动。

mod table;

use std::collections::BTreeMap;

use magpdf_components::params::{self, MAX_BATCH};
use magpdf_components::template::{self, TemplateError, Vars};
use magpdf_content::PdfDocument;
use magpdf_content::pdf::encode_flate;
use magpdf_content::pdf::layer_carry::{self, LayerCarryError};
use magpdf_content::pdf::noprint::{self, NoPrintError};
use magpdf_content::pdf::object::{PdfObject, PdfStreamRef};
use magpdf_content::pdf::overlay::{MARK, OverlayLayerError, ROLE, register};
use magpdf_content::pdf::pages::{Contents, walk_pages};
use magpdf_content::pdf::writer::IncrementalWriter;
use pdfium_sys::{Document, Library, Matrix, Page, Rect, SaveFlags};

use crate::component::{self, BuildError, ComponentKind, ComponentSpec, OwnedValue, Placement};
use crate::component_digest::{Digester, HASH};
use crate::edit::LayerCopy;
use crate::overlay::is_backdrop;

pub use table::{TableCheck, TemplateColumns, check_table, generate_table, template_columns};

/// 总数、起始值和步长。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SerialBatch {
    pub total: u32,
    pub start: u64,
    pub step: u64,
}

impl SerialBatch {
    /// 第 `k` 张（从 0 起）的序号。
    pub fn number(&self, k: u32) -> u64 {
        self.start + u64::from(k) * self.step
    }

    /// 范围和序号组件的参数一样（《组件参数定义》4.5）。
    fn validate(&self) -> Result<(), BatchError> {
        let limit = |key: &str| {
            params::SERIAL
                .param(key)
                .and_then(|param| param.min.zip(param.max))
                .unwrap_or((0.0, f64::MAX))
        };
        let within = |value: f64, key: &str| {
            let (min, max) = limit(key);
            (min..=max).contains(&value)
        };
        if !within(f64::from(self.total), "extra.total") {
            return Err(BatchError::Invalid(format!("总数要在 1–{MAX_BATCH} 之间")));
        }
        if !within(self.start as f64, "extra.start") {
            return Err(BatchError::Invalid("起始值要在 0–99999999 之间".to_owned()));
        }
        if !within(self.step as f64, "extra.step") {
            return Err(BatchError::Invalid("步长要在 1–9999 之间".to_owned()));
        }
        Ok(())
    }
}

#[derive(Debug, thiserror::Error)]
pub enum BatchError {
    /// 总数、起始值、步长、表格的选项不对，或者有一张检查不通过；说明可以直接给用户看。
    #[error("{0}")]
    Invalid(String),
    #[error(transparent)]
    Pdfium(#[from] pdfium_sys::Error),
    /// 有一张生成不出来（比如找不到字体），说明可以直接给用户看。
    #[error("{0}")]
    Build(String),
    /// 套打底图的图层没能登记进结果（[`register`]），说明是给开发看的。
    #[error("套打图层写不进文件：{0}")]
    Layers(#[from] OverlayLayerError),
    /// 模板的图层设置没能带进结果（[`layer_carry`]）。
    #[error("模板的图层设置带不进结果：{0}")]
    Carry(#[from] LayerCarryError),
    /// 设为不打印的内容没能包进结果的图层（[`noprint`]），说明是给开发看的。
    #[error("不打印的设置写不进文件：{0}")]
    NoPrint(#[from] NoPrintError),
    #[error("已取消")]
    Cancelled,
}

/// 检查结果里最多列几条问题；总条数另给。
pub const MAX_LISTED: usize = 100;

/// 生成前检查的结果。
#[derive(Debug, Clone, PartialEq)]
pub struct BatchReport {
    /// 用的总数、起始值、步长：没给时按模板里第一个序号组件的参数，没有序号组件时都是 1。
    pub batch: SerialBatch,
    /// 模板有几页；每一张是这么多页。
    pub pages: usize,
    /// 随序号变的组件叫什么（预览的列），按页、按层级。
    pub columns: Vec<String>,
    /// 前 3 张和最后一张。
    pub preview: Vec<PreviewRow>,
    /// 检查不通过的，按序号，最多 [`MAX_LISTED`] 条。
    pub problems: Vec<BatchProblem>,
    pub problem_count: usize,
    /// 模板里写的列名占位符（照写法，各说一次）。不是空的时按序号生成不了。
    pub placeholders: Vec<String>,
}

/// 预览的一行：这一张的序号，和每个随序号变的组件写出来的文字。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreviewRow {
    pub n: u64,
    pub values: Vec<String>,
}

/// 有一张的一个组件检查不通过。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BatchProblem {
    pub n: u64,
    /// 模板的第几页（0 起，按显示的先后）。
    pub page: usize,
    pub component: String,
    pub key: &'static str,
    pub message: String,
}

/// 模板里一个随序号变的组件。
struct Variable {
    /// 模板的第几页（0 起，按显示的先后）。
    page: usize,
    /// 在那一页上的层级序号。
    z: usize,
    spec: ComponentSpec,
    /// 用更新版本的软件做的：生成不了。
    too_new: bool,
}

/// 一页模板。
struct TemplatePage {
    /// 这一页的 `{n}` 补几位零（这一页序号组件的参数）。
    pad: u32,
    variables: Vec<Variable>,
}

fn read_page(page: &Page<'_>, index: usize) -> TemplatePage {
    let mut pad = 0;
    let mut variables = Vec::new();
    for (z, object) in page.objects().enumerate() {
        let Some(spec) = ComponentSpec::read(&object) else {
            continue;
        };
        if spec.kind == ComponentKind::Serial {
            pad = spec.extra_number("pad").unwrap_or(0.0).max(0.0) as u32;
        } else if !spec.uses_placeholders() && !spec.uses_columns() {
            continue;
        }
        variables.push(Variable {
            page: index,
            z,
            spec,
            too_new: component::too_new(&object),
        });
    }
    TemplatePage { pad, variables }
}

/// 一张标签换上去的东西。按序号、按表格两种批量各自给出。
struct Label {
    /// `{n}`，序号组件记的预览序号。
    n: u64,
    /// `{N}`，序号组件记的总数。
    total: u64,
    /// 序号组件记的起始值和步长。
    start: u64,
    step: u64,
    /// 这一行各列的字；按序号时没有。
    row: Option<template::Row>,
    /// 表格里的行号（生成不出来时说）；按序号时没有。
    row_number: Option<u32>,
}

impl Label {
    /// 报错时怎么称呼这一张。
    fn name(&self) -> String {
        match self.row_number {
            Some(row) => format!("第 {row} 行（序号 {}）", self.n),
            None => format!("序号 {}", self.n),
        }
    }
}

/// 按模板写法换出这一张的文字。写法不对的当作空的（检查时已经拦下了），只有缺了列要报出来。
fn filled(content: &str, vars: &Vars) -> Result<String, TemplateError> {
    match template::fill(content, vars) {
        Err(error @ TemplateError::Missing(_)) => Err(error),
        other => Ok(other.unwrap_or_default()),
    }
}

/// 这一张上这个组件的参数和写出来的文字。序号组件记下这一张的序号和总数（写了列名的，列名换成这一行的字）；别的
/// 组件的内容换成这一张的文字。
fn label_spec(
    spec: &ComponentSpec,
    label: &Label,
    pad: u32,
) -> Result<(ComponentSpec, String), TemplateError> {
    let mut made = spec.clone();
    if spec.kind == ComponentKind::Serial {
        for (key, value) in [
            ("start", label.start),
            ("step", label.step),
            ("total", label.total),
            ("preview", label.n),
        ] {
            made.extra
                .insert(key.to_owned(), OwnedValue::Number(value as f64));
        }
        if let Some(row) = &label.row
            && made.uses_columns()
        {
            made.content = template::fill_columns(&made.content, row)?;
        }
        let vars = made.serial_vars().unwrap_or_default();
        let text = filled(&made.content, &vars)?;
        return Ok((made, text));
    }
    let vars = Vars {
        columns: label.row.clone(),
        ..Vars::new(label.n, pad, label.total)
    };
    let text = filled(&spec.content, &vars)?;
    made.content = template::escape(&text);
    Ok((made, text))
}

/// 缺列时的说法（[`label_spec`]）：只有任务进程读到的数据不对时才会出现。
fn missing_column(error: TemplateError) -> BatchError {
    match error {
        TemplateError::Missing(name) => {
            BatchError::Invalid(format!("生成用的数据里缺了“{name}”这一列"))
        }
        _ => BatchError::Invalid("内容里的占位符写错了".to_owned()),
    }
}

fn column_name(variable: &Variable, pages: usize) -> String {
    let name = variable.spec.kind.def().name;
    if pages > 1 {
        format!("第 {} 页 {name}", variable.page + 1)
    } else {
        name.to_owned()
    }
}

/// 太新的组件给用户看的说明：带上内容的开头，一页上几个同类组件也认得出是哪个。
fn too_new_message(spec: &ComponentSpec) -> String {
    const SHOWN: usize = 20;
    let mut content: String = spec.content.chars().take(SHOWN).collect();
    if spec.content.chars().count() > SHOWN {
        content.push('…');
    }
    format!("内容是“{content}”的这个组件是用更新版本的 MagPDF 做的，更新软件以后才能批量生成")
}

/// 模板的每一页（按给的先后）。
fn read_template(doc: &Document<'_>, pages: &[usize]) -> Result<Vec<TemplatePage>, BatchError> {
    pages
        .iter()
        .enumerate()
        .map(|(index, &page)| Ok(read_page(&doc.page(page)?, index)))
        .collect()
}

/// 模板里第一个序号组件的参数；没有时总数、起始值、步长都是 1。太新的序号组件参数读不准，不照它定。
fn serial_defaults(template: &[TemplatePage]) -> SerialBatch {
    template
        .iter()
        .flat_map(|page| &page.variables)
        .find(|variable| variable.spec.kind == ComponentKind::Serial && !variable.too_new)
        .map_or(
            SerialBatch {
                total: 1,
                start: 1,
                step: 1,
            },
            |serial| {
                let number =
                    |key: &str| serial.spec.extra_number(key).unwrap_or(1.0).max(0.0) as u64;
                SerialBatch {
                    total: number("total").clamp(1, u64::from(MAX_BATCH)) as u32,
                    start: number("start"),
                    step: number("step").max(1),
                }
            },
        )
}

/// 把一段内容里的列名并进 `names`：归一以后一样的只留第一个。
fn merge_columns(names: &mut Vec<String>, spec: &ComponentSpec) {
    for name in template::columns(&spec.content) {
        let key = template::column_key(&name);
        if !names.iter().any(|seen| template::column_key(seen) == key) {
            names.push(name);
        }
    }
}

/// 这一页的组件里写着的列名占位符（照写法，归一以后一样的只留第一个），按组件在页面上的先后，和 [`check`] 的
/// `placeholders` 一个算法；`skip` 里的层级（不打出来的对象）不算。打印前的条码检查用它认出“这一页是模板”。
pub fn page_placeholders(page: &Page<'_>, skip: &[usize]) -> Vec<String> {
    let mut names = Vec::new();
    for variable in read_page(page, 0).variables {
        if variable.spec.uses_columns() && !skip.contains(&variable.z) {
            merge_columns(&mut names, &variable.spec);
        }
    }
    names
}

/// 内容里写了列名的组件，按序号生成不了时的说法。
fn needs_table(names: &[String]) -> String {
    let names: Vec<String> = names.iter().map(|name| format!("{{{name}}}")).collect();
    format!("模板里写了 {}，要按表格生成", names.join("、"))
}

/// 按序号生成前逐张检查（见本模块开头）。`pages` 是模板的页（PDFium 的页序号，按显示的先后）；`batch` 没给时按
/// 模板里第一个序号组件的参数。只读。
pub fn check(
    doc: &Document<'_>,
    pages: &[usize],
    batch: Option<SerialBatch>,
) -> Result<BatchReport, BatchError> {
    let template = read_template(doc, pages)?;
    let batch = batch.unwrap_or_else(|| serial_defaults(&template));
    batch.validate()?;
    let columns = template
        .iter()
        .flat_map(|page| &page.variables)
        .map(|variable| column_name(variable, pages.len()))
        .collect();
    let mut shown: Vec<u32> = vec![0, 1, 2, batch.total - 1];
    shown.retain(|k| *k < batch.total);
    shown.dedup();
    let mut preview = Vec::new();
    let mut problems = Vec::new();
    let mut problem_count = 0;
    let mut add = |problem: BatchProblem| {
        problem_count += 1;
        if problems.len() < MAX_LISTED {
            problems.push(problem);
        }
    };
    // 太新的组件、要按表格生成的组件每个报一次（不按张数重复），排在最前面
    let mut placeholders: Vec<String> = Vec::new();
    for variable in template.iter().flat_map(|page| &page.variables) {
        let problem = |key, message| BatchProblem {
            n: batch.number(0),
            page: variable.page,
            component: column_name(variable, pages.len()),
            key,
            message,
        };
        if variable.too_new {
            add(problem(
                component::VERSION_MARK,
                too_new_message(&variable.spec),
            ));
        }
        if variable.spec.uses_columns() {
            let names = template::columns(&variable.spec.content);
            add(problem("content", needs_table(&names)));
            merge_columns(&mut placeholders, &variable.spec);
        }
    }
    for k in 0..batch.total {
        let label = Label {
            n: batch.number(k),
            total: u64::from(batch.total),
            start: batch.start,
            step: batch.step,
            row: None,
            row_number: None,
        };
        let mut values = Vec::new();
        for page in &template {
            for variable in &page.variables {
                let (made, text) =
                    label_spec(&variable.spec, &label, page.pad).map_err(missing_column)?;
                if !variable.too_new
                    && !variable.spec.uses_columns()
                    && let Err(problem) = made.check_drawable()
                {
                    add(BatchProblem {
                        n: label.n,
                        page: variable.page,
                        component: column_name(variable, pages.len()),
                        key: problem.key,
                        message: problem.message,
                    });
                }
                values.push(text);
            }
        }
        if shown.contains(&k) {
            preview.push(PreviewRow { n: label.n, values });
        }
    }
    Ok(BatchReport {
        batch,
        pages: pages.len(),
        columns,
        preview,
        problems,
        problem_count,
        placeholders,
    })
}

/// PDFium 的页面矩阵：PDF 用户空间到“左下角是原点”的显示坐标，`/Rotate` 和可见区域的原点都算在里面
///（`CPDF_Page::UpdateDimensions`）。页面做成的 Form XObject 用它做 `/Matrix`，所以重新生成的组件也要按它变换。
fn page_matrix(bounds: Rect, rotation: i32) -> Matrix {
    let Rect {
        left,
        bottom,
        right,
        top,
    } = bounds;
    let (a, b, c, d, e, f) = match rotation.rem_euclid(4) {
        0 => (1.0, 0.0, 0.0, 1.0, -left, -bottom),
        1 => (0.0, -1.0, 1.0, 0.0, -bottom, right),
        2 => (-1.0, 0.0, 0.0, -1.0, right, top),
        _ => (0.0, 1.0, -1.0, 0.0, top, -left),
    };
    Matrix { a, b, c, d, e, f }
}

/// 生成的新文档。
#[derive(Debug)]
pub struct Generated {
    pub bytes: Vec<u8>,
    /// 几页：总数 × 模板的页数。
    pub pages: usize,
}

/// 一批最多做多少页。PDFium 生成一页的内容流（`FPDFPage_GenerateContent`）要花的时间和这份文档里已有的页数成正比
/// （实测每多一页多 3–8 微秒，新页插在文档前面还是后面都一样），所有页都在一份文档里做的话，1000 张两页的标签光
/// 生成内容流就要二十多秒；分成小批、每批在一份小文档里做完再整批导入结果文档，生成内容流的时间降到零头
/// （1000 张两页的箱唛 27 秒降到 4 秒）。代价是固定内容每一批各存一份，而不是整份文件只存一份（文件大 3%–8%）。
const PAGES_PER_CHUNK: usize = 250;

/// 按序号批量生成（见本模块开头）。`source` 是模板（编辑进程写出来的当前文档）。
/// 每生成一张调一次 `progress(做完几张, 总数)`，它返回 `false` 时停下，返回 [`BatchError::Cancelled`]。
/// 每一张生成前不再检查，调用方先用 [`check`] 查过。
pub fn generate(
    lib: &Library,
    source: Vec<u8>,
    batch: SerialBatch,
    progress: impl FnMut(u32, u32) -> bool,
) -> Result<Generated, BatchError> {
    batch.validate()?;
    let labels: Vec<Label> = (0..batch.total)
        .map(|k| Label {
            n: batch.number(k),
            total: u64::from(batch.total),
            start: batch.start,
            step: batch.step,
            row: None,
            row_number: None,
        })
        .collect();
    generate_labels(lib, source, &labels, progress)
}

/// 照 `labels` 一张张生成，两种批量共用（见本模块开头）。没有行的字（按序号）而模板里写了列名时不生成。
fn generate_labels(
    lib: &Library,
    source: Vec<u8>,
    labels: &[Label],
    mut progress: impl FnMut(u32, u32) -> bool,
) -> Result<Generated, BatchError> {
    let total = u32::try_from(labels.len()).unwrap_or(u32::MAX);
    let from_table = labels.iter().any(|label| label.row.is_some());
    // 内容组借页面资源、坏页要先补好（见 [`crate::prepare`]）；底图那一份用补好的同一份字节
    let src = crate::prepare::load(lib, std::sync::Arc::new(source), None)?;
    let source = src.shared_bytes().unwrap_or_default();
    // 做固定内容的 Form、导入页面只复制页面引用得到的对象，模板图层默认开关这些设置要另外带过去：有图层的给每个
    // 组记上号再打开
    let marked = layer_carry::mark(&source)?;
    let (src, source) = match &marked {
        Some(marked) => (
            Document::load_shared(lib, std::sync::Arc::clone(marked), None)?,
            std::sync::Arc::clone(marked),
        ),
        None => (src, source),
    };
    // 模板里有不打印的内容时，结果照样套上图层
    let hides = noprint::mentioned(&source);
    let out = Document::create(lib)?;
    struct Prepared {
        width: f32,
        height: f32,
        matrix: Matrix,
        pad: u32,
        variables: Vec<(ComponentSpec, Placement, LayerCopy)>,
        /// 这一页有套打底图。
        backdrop: bool,
    }
    let mut prepared = Vec::new();
    // 只留套打底图的一份：和 `src` 是同一份模板，有底图的页把别的对象摘掉。没有底图时不开
    let mut backdrops: Option<Document<'_>> = None;
    for index in 0..src.page_count() {
        let page = src.page(index)?;
        let template = read_page(&page, index);
        // 检查时就拦下了（见 [`check`]），这里再守一道：宁可不生成
        if let Some(variable) = template.variables.iter().find(|variable| variable.too_new) {
            return Err(BatchError::Invalid(too_new_message(&variable.spec)));
        }
        if !from_table
            && let Some(variable) = template
                .variables
                .iter()
                .find(|variable| variable.spec.uses_columns())
        {
            let names = template::columns(&variable.spec.content);
            return Err(BatchError::Invalid(needs_table(&names)));
        }
        let mut variables = Vec::new();
        for variable in &template.variables {
            let object = page
                .object(variable.z)
                .ok_or(pdfium_sys::Error::PageObject)?;
            let placement = Placement::of(&page, &object, &variable.spec).map_err(build_error)?;
            // 编组、名字和锁定：新生成的对象照样带着
            let layers = LayerCopy::of(&object);
            variables.push((variable.spec.clone(), placement, layers));
        }
        let backdrop_at: Vec<usize> = (0..page.object_count())
            .filter(|&z| page.object(z).is_some_and(|object| is_backdrop(&object)))
            .collect();
        if !backdrop_at.is_empty() {
            let only = match &backdrops {
                Some(doc) => doc,
                None => backdrops.insert(Document::load_shared(
                    lib,
                    std::sync::Arc::clone(&source),
                    None,
                )?),
            };
            let page = only.page(index)?;
            for z in (0..page.object_count()).rev() {
                if !backdrop_at.contains(&z) {
                    drop(page.detach_at(z)?);
                }
            }
            page.generate_content()?;
        }
        // 随序号变的组件和底图拿掉，剩下的是各张共用的固定内容
        let mut removed: Vec<usize> = template
            .variables
            .iter()
            .map(|variable| variable.z)
            .chain(backdrop_at.iter().copied())
            .collect();
        removed.sort_unstable();
        removed.dedup();
        for &z in removed.iter().rev() {
            drop(page.detach_at(z)?);
        }
        page.generate_content()?;
        let bounds = page.bounding_box().unwrap_or_else(|| page.media_box());
        prepared.push(Prepared {
            width: page.width(),
            height: page.height(),
            matrix: page_matrix(bounds, page.rotation()),
            pad: template.pad,
            variables,
            backdrop: !backdrop_at.is_empty(),
        });
    }
    // 每一批的页数不超过 PAGES_PER_CHUNK，但至少装得下一张的全部页
    let labels_per_chunk = (PAGES_PER_CHUNK / prepared.len().max(1)).max(1);
    let mut done = 0;
    for chunk_labels in labels.chunks(labels_per_chunk) {
        let chunk = Document::create(lib)?;
        // 这一批的固定内容和底图：每个模板页一个 Form XObject，这一批的每一张都引用它
        let fixed = (0..prepared.len())
            .map(|index| chunk.xobject_from_page(&src, index))
            .collect::<Result<Vec<_>, _>>()?;
        let beneath = prepared
            .iter()
            .enumerate()
            .map(|(index, template)| match &backdrops {
                Some(only) if template.backdrop => chunk.xobject_from_page(only, index).map(Some),
                _ => Ok(None),
            })
            .collect::<Result<Vec<_>, _>>()?;
        // 随序号、随行重新生成的组件：(这一批里的页序号, 层级序号)。校验值先记占位值，整批做完换成算出来的
        let mut made = Vec::new();
        for label in chunk_labels {
            for ((template, fixed), beneath) in prepared.iter().zip(&fixed).zip(&beneath) {
                let index = chunk.page_count();
                let page = chunk.add_blank_page(index, template.width, template.height)?;
                if let Some(beneath) = beneath {
                    let mut form = beneath.new_form()?;
                    form.as_object()
                        .add_string_mark(&chunk, MARK, &[("Role", ROLE)])?;
                    page.attach(&mut form, 0)?;
                }
                let mut form = fixed.new_form()?;
                page.attach(&mut form, page.object_count())?;
                for (spec, placement, layers) in &template.variables {
                    let (spec, _) =
                        label_spec(spec, label, template.pad).map_err(missing_column)?;
                    let mut object = placement
                        .rebuild(&page, &spec, Some(&Vars::default()))
                        .map_err(|error| {
                            BatchError::Build(format!("{}：{}", label.name(), build_error(error)))
                        })?;
                    if template.matrix != Matrix::IDENTITY {
                        object.as_object().transform(template.matrix)?;
                    }
                    layers.apply(&chunk, &object.as_object())?;
                    object.as_object().set_mark_string(
                        &chunk,
                        component::MARK,
                        HASH,
                        &placeholder(made.len()),
                    )?;
                    let z = page.object_count();
                    page.attach(&mut object, z)?;
                    made.push((index, z));
                }
                page.generate_content()?;
            }
            done += 1;
            if !progress(done, total) {
                return Err(BatchError::Cancelled);
            }
        }
        let stamped = stamp(lib, &chunk, &made)?;
        // 整批一次导入：这一批共用的字体、固定内容只复制一份
        let pages: Vec<usize> = (0..chunk.page_count()).collect();
        out.import_pages(stamped.as_ref().unwrap_or(&chunk), &pages)?;
    }
    let mut bytes = out.save_to_vec(SaveFlags::NO_INCREMENTAL)?;
    let pages = out.page_count();
    if let Some(marked) = &marked {
        bytes = layer_carry::restore(bytes, marked)?;
    }
    // 导入页面不带文档目录里的图层登记，套打底图、不打印的内容要补上
    let bytes = register(&bytes)?.unwrap_or(bytes);
    let bytes = crate::save::hide_in_new(bytes, pages, hides)?;
    Ok(Generated { bytes, pages })
}

/// 第 `slot` 个组件的占位校验值：和真的一样长（32 个字节），以 `?` 开头，不会和真的混。
fn placeholder(slot: usize) -> String {
    format!("?{slot:031}")
}

/// 给这一批里重新生成的组件记校验值（《私有数据格式》4.5）。`made` 按占位值的序号排：(页序号, 层级序号)。
///
/// 这些组件生成内容流之前记的是占位值。整批存一次，按存出来的内容算，再把内容流里的占位值换成算出来的，返回
/// 换好以后重新打开的这一批；没有要记的（或者写不进去、已经在原来的文档上去掉了占位值）是 `None`。不在原来的
/// 文档上改完让 PDFium 重写：重写一页要花的时间和这一批的页数成正比（见 [`PAGES_PER_CHUNK`]），比生成本身还慢
/// 几倍。
fn stamp<'lib>(
    lib: &'lib Library,
    chunk: &Document<'lib>,
    made: &[(usize, usize)],
) -> Result<Option<Document<'lib>>, BatchError> {
    if made.is_empty() {
        return Ok(None);
    }
    let bytes = chunk.save_to_vec(SaveFlags::NO_INCREMENTAL)?;
    // 页序号 → (占位值的序号, 层级序号)
    let mut pages: BTreeMap<usize, Vec<(usize, usize)>> = BTreeMap::new();
    for (slot, &(page, z)) in made.iter().enumerate() {
        pages.entry(page).or_default().push((slot, z));
    }
    let mut digests = vec![None; made.len()];
    if let Some(digester) = Digester::new(bytes.clone()) {
        for (&index, list) in &pages {
            let count = chunk.page(index)?.object_count();
            let zs: Vec<usize> = list.iter().map(|&(_, z)| z).collect();
            for (&(slot, _), digest) in list.iter().zip(digester.page(index, count, &zs)) {
                if let Some(entry) = digests.get_mut(slot) {
                    *entry = digest;
                }
            }
        }
    }
    if let Some(filled) = fill_hashes(bytes, &digests) {
        return Ok(Some(Document::load_bytes(lib, filled, None)?));
    }
    // 自己存出来的读不了（不应当发生）：去掉占位值，这一批的组件不记校验值
    tracing::warn!("批量生成的组件校验值写不进去");
    for (&index, list) in &pages {
        let page = chunk.page(index)?;
        for &(_, z) in list {
            if let Some(object) = page.object(z) {
                object.remove_mark_param(component::MARK, HASH)?;
                object.mark_modified()?;
            }
        }
        page.generate_content()?;
    }
    Ok(None)
}

/// 把内容流里的占位值（[`placeholder`]）换成 `digests` 里按序号对应的；算不出来的把 `/hash(…)` 整项换成空格。
/// 读不了、占位值没找全时是 `None`。
fn fill_hashes(bytes: Vec<u8>, digests: &[Option<String>]) -> Option<Vec<u8>> {
    const KEY: &[u8] = b"/hash(?";
    let doc = PdfDocument::load(bytes).ok()?;
    let mut writer = IncrementalWriter::new(&doc);
    let mut found = 0;
    for page in walk_pages(&doc).into_iter().flatten() {
        let streams = match page.contents {
            Contents::Single(number) => vec![number],
            Contents::Array(items) => items.into_iter().flatten().collect(),
            Contents::None => Vec::new(),
        };
        for number in streams {
            let PdfObject::Stream(stream) = doc.object(number)? else {
                continue;
            };
            let mut content = doc.decode_stream(&stream);
            let at: Vec<usize> = content
                .windows(KEY.len())
                .enumerate()
                .filter_map(|(at, window)| (window == KEY).then_some(at))
                .collect();
            if at.is_empty() {
                continue;
            }
            for start in at {
                // `/hash(` 后面是 32 个字节的占位值和 `)`
                let value = start + 6..start + 38;
                let slot: usize = std::str::from_utf8(content.get(value.start + 1..value.end)?)
                    .ok()?
                    .parse()
                    .ok()?;
                match digests.get(slot)? {
                    Some(digest) => content.get_mut(value)?.copy_from_slice(digest.as_bytes()),
                    None => content.get_mut(start..value.end + 1)?.fill(b' '),
                }
                found += 1;
            }
            let mut dict = stream.dict.clone();
            dict.remove(b"DecodeParms");
            dict.set(b"Filter", PdfObject::Name(b"FlateDecode".to_vec()));
            let data = encode_flate(&content);
            dict.set(b"Length", PdfObject::Int(i64::try_from(data.len()).ok()?));
            let stream = PdfStreamRef {
                dict,
                data,
                span: (0, 0),
            };
            writer.replace(number, PdfObject::Stream(stream)).ok()?;
        }
    }
    (found == digests.len()).then(|| writer.finish().ok())?
}

fn build_error(error: BuildError) -> BatchError {
    match error {
        BuildError::Pdfium(error) => BatchError::Pdfium(error),
        other => BatchError::Build(other.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use pdfium_sys::{Document, Library, Page, Rect};

    use super::*;
    use crate::component::{ComponentKind, ComponentSpec, OwnedValue};
    use crate::edit::Session;

    fn spec(kind: ComponentKind, content: &str, size: f32) -> ComponentSpec {
        ComponentSpec {
            kind,
            content: content.to_owned(),
            size,
            ec_level: None,
            color: None,
            border: None,
            date_format: None,
            checkbox: None,
            extra: Default::default(),
        }
    }

    fn serial(pad: f64) -> ComponentSpec {
        ComponentSpec {
            extra: [("pad".to_owned(), OwnedValue::Number(pad))].into(),
            ..spec(ComponentKind::Serial, "C/NO. {n}/{N}", 12.0)
        }
    }

    fn page_text(page: &Page<'_>) -> String {
        let chars = page.text().unwrap();
        let all: String = (0..chars.char_count())
            .filter_map(|index| chars.unicode(index).and_then(char::from_u32))
            .collect();
        all.split_whitespace().collect::<Vec<_>>().join(" ")
    }

    fn with_template(f: impl FnOnce(&Library, &mut Session<'_>)) {
        let _guard = crate::pdfium_lock::lock();
        let lib = Library::init().expect("PDFium");
        let mut session = Session::create(&lib).expect("空文档");
        session.add_blank_page(283.0, 200.0).expect("空白页");
        f(&lib, &mut session);
    }

    fn batch(total: u32, start: u64, step: u64) -> SerialBatch {
        SerialBatch { total, start, step }
    }

    /// 模板里默认关着的图层画一个黑方块，图层外面画一个红方块。
    fn layered_template() -> Vec<u8> {
        let content = "/OC /L BDC 0 g 20 20 50 50 re f EMC 1 0 0 rg 100 20 50 50 re f";
        let objects = [
            "<< /Type /Catalog /Pages 2 0 R /OCProperties << /OCGs [5 0 R] /D << /OFF [5 0 R] >> \
             >> >>"
                .to_owned(),
            "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned(),
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 283 200] /Contents 4 0 R /Resources \
             << /Properties << /L 5 0 R >> >> >>"
                .to_owned(),
            format!(
                "<< /Length {} >>\nstream\n{content}\nendstream",
                content.len()
            ),
            "<< /Type /OCG /Name (hidden) >>".to_owned(),
        ];
        let mut out = b"%PDF-1.7\n".to_vec();
        let mut offsets = Vec::new();
        for (index, body) in objects.iter().enumerate() {
            offsets.push(out.len());
            out.extend_from_slice(format!("{} 0 obj\n{body}\nendobj\n", index + 1).as_bytes());
        }
        let xref = out.len();
        out.extend_from_slice(b"xref\n0 6\n0000000000 65535 f \n");
        for offset in offsets {
            out.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes());
        }
        out.extend_from_slice(
            format!("trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n").as_bytes(),
        );
        out
    }

    /// 模板里默认关着的图层，每一张照样关着；分批导入的几份图层并成一个。
    #[test]
    fn layers_hidden_in_the_template_stay_hidden_on_every_label() {
        with_template(|lib, _| {
            let total = u32::try_from(PAGES_PER_CHUNK).unwrap() + 1;
            let made = generate(lib, layered_template(), batch(total, 1, 1), |_, _| true).unwrap();
            let out = Document::load_bytes(lib, made.bytes.clone(), None).unwrap();
            for index in [0, PAGES_PER_CHUNK] {
                let page = out.page(index).unwrap();
                let bitmap = page.render(Default::default()).unwrap();
                assert_eq!(bitmap.pixel(45, 155), [255, 255, 255, 255], "第 {index} 页");
                assert_eq!(bitmap.pixel(125, 155), [0, 0, 255, 255], "第 {index} 页");
            }
            let pdf = PdfDocument::load(made.bytes).unwrap();
            let properties = pdf.root().unwrap().get(b"OCProperties").cloned().unwrap();
            let properties = pdf.resolve(Some(&properties)).unwrap();
            let groups = pdf
                .resolve(properties.as_dict().unwrap().get(b"OCGs"))
                .unwrap();
            assert_eq!(groups.as_array().map(<[_]>::len), Some(1));
        });
    }

    #[test]
    fn check_previews_the_first_and_last_labels_and_lists_problems() {
        with_template(|_, session| {
            session
                .place_component(0, &serial(0.0), (20.0, 180.0))
                .unwrap();
            // 模板本身按 48 个字的上限查（{n} 算 3 个字）；换成序号之后到 1000 就超过 Code 128 的 48 个字
            let long = format!("{}{{n}}", "A".repeat(45));
            session
                .place_component(0, &spec(ComponentKind::Code128, &long, 36.0), (20.0, 120.0))
                .unwrap();
            session
                .place_component(0, &spec(ComponentKind::Text, "FIXED", 10.0), (20.0, 60.0))
                .unwrap();
            let doc = session.document();
            let pages = session.pages().to_vec();

            // 没给时按序号组件的参数（默认总数 1）
            let defaults = check(doc, &pages, None).unwrap();
            assert_eq!(defaults.batch, batch(1, 1, 1));
            assert_eq!(defaults.columns, ["序号", "Code 128"]);
            assert_eq!(defaults.preview.len(), 1);

            let report = check(doc, &pages, Some(batch(1005, 1, 1))).unwrap();
            assert_eq!(report.pages, 1);
            let shown: Vec<u64> = report.preview.iter().map(|row| row.n).collect();
            assert_eq!(shown, [1, 2, 3, 1005]);
            assert_eq!(report.preview[1].values[0], "C/NO. 2/1005");
            assert_eq!(
                report.preview[3].values[1],
                format!("{}1005", "A".repeat(45))
            );
            assert_eq!(report.problem_count, 6);
            assert_eq!(report.problems[0].n, 1000);
            assert_eq!(report.problems[0].component, "Code 128");
            assert_eq!(report.problems[0].key, "content");
            assert_eq!(report.problems[0].message, "内容最多 48 个字");

            let stepped = check(doc, &pages, Some(batch(3, 0, 5))).unwrap();
            let shown: Vec<u64> = stepped.preview.iter().map(|row| row.n).collect();
            assert_eq!(shown, [0, 5, 10]);
            assert_eq!(stepped.problem_count, 0);

            for bad in [batch(0, 1, 1), batch(MAX_BATCH + 1, 1, 1), batch(5, 1, 0)] {
                assert!(matches!(
                    check(doc, &pages, Some(bad)),
                    Err(BatchError::Invalid(_))
                ));
            }
        });
    }

    /// 每一张一页，序号逐张递增，随序号变的组件还是组件；各张共用的固定内容只存一份。
    #[test]
    fn generate_writes_one_page_per_label_and_stores_fixed_content_once() {
        use image::{ExtendedColorType, ImageEncoder, codecs::png::PngEncoder};

        use crate::image_component::{ImageAsset, ImageKind};

        with_template(|lib, session| {
            session
                .place_component(0, &serial(3.0), (20.0, 180.0))
                .unwrap();
            session
                .place_component(
                    0,
                    &spec(ComponentKind::Text, "BOX-{n}", 10.0),
                    (20.0, 140.0),
                )
                .unwrap();
            session
                .place_component(
                    0,
                    &spec(ComponentKind::Text, "FIXED HEADER", 10.0),
                    (20.0, 100.0),
                )
                .unwrap();
            // 一张压不小的图（噪点），要是每张存一份，文件会大很多
            let mut seed = 12345u32;
            let pixels = image::RgbImage::from_fn(160, 160, |_, _| {
                seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12345);
                let [a, b, c, _] = seed.to_le_bytes();
                image::Rgb([a, b, c])
            });
            let mut png = Vec::new();
            PngEncoder::new(&mut png)
                .write_image(&pixels, 160, 160, ExtendedColorType::Rgb8)
                .unwrap();
            let asset = ImageAsset::decode("noise.png", png).unwrap();
            session
                .place_image(0, ImageKind::Image, asset, (150.0, 20.0))
                .unwrap();
            let source = session.extract_pages(session.pages()).unwrap();

            let mut seen = Vec::new();
            let bytes = generate(lib, source.clone(), batch(5, 1, 1), |done, total| {
                seen.push((done, total));
                true
            })
            .unwrap();
            assert_eq!(seen, (1..=5).map(|done| (done, 5)).collect::<Vec<_>>());
            assert_eq!(bytes.pages, 5);
            let bytes = bytes.bytes;
            let out = Document::load_bytes(lib, bytes.clone(), None).unwrap();
            assert_eq!(out.page_count(), 5);
            for k in 0..5 {
                let page = out.page(k).unwrap();
                let text = page_text(&page);
                let n = format!("{:03}", k + 1);
                assert!(text.contains(&format!("C/NO. {n}/5")), "第 {k} 张：{text}");
                assert!(text.contains(&format!("BOX-{n}")), "第 {k} 张：{text}");
                assert!(text.contains("FIXED HEADER"), "第 {k} 张：{text}");
                let specs: Vec<ComponentSpec> = page
                    .objects()
                    .filter_map(|object| ComponentSpec::read(&object))
                    .collect();
                assert_eq!(specs.len(), 2, "固定的文本在共用的内容里");
                assert_eq!(specs[0].kind, ComponentKind::Serial);
                assert_eq!(specs[0].extra_number("preview"), Some((k + 1) as f32));
                assert_eq!(specs[0].extra_number("total"), Some(5.0));
                assert_eq!(specs[1].content, format!("BOX-{n}"));
            }

            let more = generate(lib, source.clone(), batch(50, 1, 1), |_, _| true)
                .unwrap()
                .bytes;
            let per_label = (more.len() - bytes.len()) / 45;
            assert!(
                per_label < 20_000,
                "每多一张多 {per_label} 字节（5 张 {}，50 张 {}）",
                bytes.len(),
                more.len()
            );

            let mut calls = 0;
            let cancelled = generate(lib, source, batch(5, 1, 1), |_, _| {
                calls += 1;
                calls < 2
            });
            assert!(matches!(cancelled, Err(BatchError::Cancelled)));
        });
    }

    /// 标签多到要分成几批做（每批最多 [`PAGES_PER_CHUNK`] 页）：页数、先后、序号都对，批与批交界的地方不错位，
    /// 一张两页的模板也不会把两页拆到两批里；固定内容是每一批存一份，不是每张一份。
    #[test]
    fn generate_in_several_chunks_keeps_every_label_and_page_in_order() {
        with_template(|lib, session| {
            session
                .place_component(0, &serial(0.0), (20.0, 180.0))
                .unwrap();
            session
                .place_component(
                    0,
                    &spec(ComponentKind::Text, "FIXED HEADER", 10.0),
                    (20.0, 100.0),
                )
                .unwrap();
            session.add_blank_page(283.0, 200.0).unwrap();
            session
                .place_component(
                    1,
                    &spec(ComponentKind::Text, "SIDE {n}", 10.0),
                    (20.0, 180.0),
                )
                .unwrap();
            session
                .place_component(
                    1,
                    &spec(ComponentKind::Text, "FIXED SIDE", 10.0),
                    (20.0, 100.0),
                )
                .unwrap();
            let source = session.extract_pages(session.pages()).unwrap();

            let per_chunk = PAGES_PER_CHUNK / 2;
            let total = u32::try_from(2 * per_chunk + 7).unwrap();
            let mut last_done = 0;
            let generated = generate(lib, source, batch(total, 1, 1), |done, of| {
                assert_eq!(of, total);
                assert_eq!(done, last_done + 1, "进度逐张加一");
                last_done = done;
                true
            })
            .unwrap();
            assert_eq!(last_done, total);
            assert_eq!(generated.pages, 2 * total as usize);
            let out = Document::load_bytes(lib, generated.bytes, None).unwrap();
            assert_eq!(out.page_count(), 2 * total as usize);
            let edges = [
                0,
                1,
                per_chunk - 1,
                per_chunk,
                per_chunk + 1,
                2 * per_chunk - 1,
                2 * per_chunk,
                total as usize - 1,
            ];
            for k in edges {
                let n = k + 1;
                let main = page_text(&out.page(2 * k).unwrap());
                assert!(
                    main.contains(&format!("C/NO. {n}/{total}")),
                    "第 {n} 张：{main}"
                );
                assert!(main.contains("FIXED HEADER"), "第 {n} 张：{main}");
                let side = page_text(&out.page(2 * k + 1).unwrap());
                assert!(side.contains(&format!("SIDE {n}")), "第 {n} 张背面：{side}");
                assert!(side.contains("FIXED SIDE"), "第 {n} 张背面：{side}");
            }
        });
    }

    /// 转过、裁过的模板页：每张的页面和原来的页显示得一样，重新生成的组件也在原来的位置。
    #[test]
    fn generate_keeps_positions_on_rotated_and_cropped_pages() {
        with_template(|lib, session| {
            session
                .place_component(0, &serial(0.0), (40.0, 150.0))
                .unwrap();
            session
                .place_component(0, &spec(ComponentKind::Text, "FIXED", 10.0), (120.0, 80.0))
                .unwrap();
            session
                .crop_pages(
                    &[0],
                    Some(Rect {
                        left: 10.0,
                        bottom: 20.0,
                        right: 270.0,
                        top: 190.0,
                    }),
                )
                .unwrap();
            session.rotate_pages(&[0], 1).unwrap();
            let source = session.extract_pages(session.pages()).unwrap();
            let bytes = generate(lib, source.clone(), batch(1, 1, 1), |_, _| true)
                .unwrap()
                .bytes;

            let template = Document::load_bytes(lib, source, None).unwrap();
            let out = Document::load_bytes(lib, bytes, None).unwrap();
            // 每个字在显示坐标里的位置（左上角为原点）
            let boxes = |doc: &Document<'_>| {
                let geometry = doc.page_geometry(0).unwrap();
                let matrix = geometry.display_matrix().unwrap();
                let page = doc.page(0).unwrap();
                let chars = page.text().unwrap();
                let found: Vec<(char, f32, f32)> = (0..chars.char_count())
                    .filter_map(|index| {
                        let c = char::from_u32(chars.unicode(index)?)?;
                        let (x, y) = chars.char_origin(index)?;
                        let (x, y) = (x as f32, y as f32);
                        let shown = (
                            matrix.a * x + matrix.c * y + matrix.e,
                            matrix.b * x + matrix.d * y + matrix.f,
                        );
                        (!c.is_whitespace()).then_some((c, shown.0, shown.1))
                    })
                    .collect();
                ((geometry.width, geometry.height), found)
            };
            let (size, before) = boxes(&template);
            let (out_size, after) = boxes(&out);
            assert!((size.0 - out_size.0).abs() < 0.01 && (size.1 - out_size.1).abs() < 0.01);
            assert_eq!(before.len(), after.len(), "{before:?}\n{after:?}");
            let mut matched = before.clone();
            matched.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.total_cmp(&b.1)));
            let mut got = after.clone();
            got.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.total_cmp(&b.1)));
            for (a, b) in matched.iter().zip(&got) {
                assert_eq!(a.0, b.0);
                assert!(
                    (a.1 - b.1).abs() < 0.5 && (a.2 - b.2).abs() < 0.5,
                    "{a:?} → {b:?}"
                );
            }
        });
    }
}
