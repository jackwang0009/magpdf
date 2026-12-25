//! 拆开内容组（Form XObject，《接口协议》12.3 `edit.explodeForm`）。
//!
//! PDFium 改不了 Form 里面的对象（原版和修补版一样：修补版的补丁没碰这一块）：子对象在内存里能改能渲染，
//! 但 `FPDFPage_GenerateContent` 只在从 Form 里删过对象时才重写 Form 的内容流（`ProcessForm` 里的
//! `HasDirtyStreams`），改子对象的位置、外观，保存重开后改动全丢，也没有往 Form 里插对象的接口。所以原型
//! 不做“进去改”，而是把内容组拆开：Form 里的对象一个个摘出来，乘上 Form 对象的矩阵（剪切路径一起变换），
//! 插到页面上 Form 原来的层级位置，Form 对象自己从页面上拿掉。之后它们就是普通的页面对象。
//!
//! 拆开之后页面要重新生成内容流，所以哪些内容组拆得开，要看内容流生成器写回去的东西对不对。原版 PDFium 的
//! 生成器写不好灰度、CMYK、专色、渐变、图案、字距、叠印，含这些的内容组会被拒绝；现在默认链接的是修补版
//! （`third_party/pdfium/README.md`），这些都能写对了，仍然拒绝的是：透明组、可选内容图层、外面套着的剪切这类
//! 拆下来就丢的东西，和生成器自己写不出的 Type3 文字（见 [`Hints`]）。判断依据始终是校验的结果，不是这份清单：
//! 换回原版 PDFium（`-Flavor stock`）时，写不好的会在校验里被拒绝，不会拆坏。
//!
//! 做法：
//!
//! - 子对象取自同一页的**第二份解析**（`Document::load_page`，从内容流重新解析的一份），主解析里的 Form
//!   整个摘下来留作备份（撤销时放回原位）。这样备份的 Form 里的子对象仍是完整的。第二份解析只读，用完就关，
//!   不能对它生成内容流（会盖掉主解析生成的）。正着做、反着做都只是换句柄（[`Held`]）。
//! - 同一个 XObject 被引用了几次的，PDFium 给每个引用各解析一份，拆其中一个不影响别的。
//! - 拆开会让画面走样的要拒绝（报 `E_FORM_NOT_EXPLODABLE`）：Form 外面套着剪切、软蒙版、可选内容，透明组
//!   外面有透明度，Form 里用了渐变、图案、灰度、专色、CMYK、字距……这些有的像素看得出来，有的（颜色空间、
//!   叠印）像素看不出来，所以两样都比。
//! - **拒绝之前不碰文档**：先把这一页导到一份副本里（只导这一页），在副本上真拆一遍，存出来、重新读入、
//!   渲染比对，再比操作符级的颜色空间和图形状态；全部过了才在正文上做同样的事。被拒绝时文档、历史记录、
//!   版本号、对象编号和页面内容流都和没做过一样，保存出来的文件也一样大。
//! - 正文做完之后再核对一遍：内容流里对象的先后、位置，再把正文这一页导出、存出来、重新读入、渲染，和拆之前
//!   的画面比。正常不会不过（副本上已经做过同样的事）；万一不过就换回去，和没拆过一样，只是这一页的内容流
//!   重新写过一遍。
//! - **内存里的画面也要核对**：用户在编辑器里看到的是内存里解析出来的这一页，不是存出来重新读入的那一份，
//!   两边可以不一样。例如内联图像的颜色空间是页面资源里的间接对象时，PDFium 解析时只留着名字（`/CS /CSidx`），
//!   渲染时才按所在页面的资源去找；图像摘到页面上之后，页面的资源里没有这个名字，内存里的这一页就画错；
//!   而生成内容流时生成器会在页面资源里另起一个名字写进去，存出来重开是对的。所以拆之前先把正文这一页（主解析，
//!   不是副本）渲染一遍，渲染不出来就拒绝（文档没动）；拆完之后再渲染一遍，阈值同页面保真校验，比拆之前的。
//!   不一样（或者渲染不出来）时，把页面关掉、按刚生成的内容流重新解析一份（[`Document::release_pages`]），
//!   再渲染再比：重新解析之后对了就是上面这种情况，已经补救；还不对，就换回去、拒绝。
//!
//! 操作符级比对的口径同页面保真校验（[`magpdf_content::map::ops`]），但拆之前的那一边要自己算：解释器不进
//! Form，Form 里的内容读出来的颜色空间、图形状态是从默认状态起算的，而真实情况里它们继承自页面上 `Do`
//! 那一刻的状态。办法是把 Form 的内容流读两遍，各在前面加一段不同的颜色设置（CMYK 和 RGB）：两遍读出来
//! 不一样的，就是继承来的，取页面上 `Do` 那一刻的值；一样的，是 Form 自己设的。图形状态参数按“和默认值
//! 一样就当没设过，取继承来的”处理，这样只会多拒绝，不会漏。

use std::time::Instant;

use magpdf_content::PdfDocument;
use magpdf_content::content::Content;
use magpdf_content::content::parser::{Element, StreamParser, name_decode};
use magpdf_content::map::ops::{OpDiff, OpParams, compare_pages};
use magpdf_content::map::{
    Detail, DocResources, MappedObject, ObjKind, PageMap, map_content, map_page,
};
use magpdf_content::pdf::object::{PdfDict, PdfObject, PdfStreamRef};
use magpdf_content::pdf::pages::{PageInfo, walk_pages};
use pdfium_sys::{Bitmap, DetachedObject, Document, ObjectKind, PageObject, Rect, SaveFlags};

use super::grouping::{Meta, has_foreign_layer};
use super::set_clip::stream_of;
use super::{
    Atom, Change, ChangeLog, EditError, KEPT_PAGES, ObjectId, Result, Session, Shape,
    fidelity_render, page_shape, same_paint, same_shape, same_shapes,
};
use crate::compare::{Thresholds, compare};
use crate::component::{ComponentSpec, MARK as COMPONENT_MARK};
use crate::ocr_layer::is_ocr_layer;

/// 一个内容组里最多有多少个对象还让拆开。和协议里的 `FORM_EXPLODE_MAX_OBJECTS` 一样（引擎进程那边的
/// 测试对着）。
pub const FORM_EXPLODE_MAX_OBJECTS: usize = 5000;

/// 拆开后画面会变时的开头一句；能说出原因时在后面加括号。
const LOSSY: &str = "拆开后外观会变，不能拆开这个内容组";
/// 没法确认拆开后画面不变（副本建不出来、两边对不上……）。拿不准就拒绝。
const UNSURE: &str = "没法确认拆开后外观不变，不能拆开这个内容组";

/// 内存里的画面核对（[`Session::memory_still_looks_the_same`]）的哪一次渲染。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum When {
    /// 拆之前。
    Before,
    /// 刚拆完。
    After,
    /// 关掉页面、按新的内容流重新解析之后。
    Reparsed,
}

/// 读 Form 的内容流时前面加的颜色设置：CMYK 和 RGB。两遍读出来一样的是 Form 自己设的，不一样的是继承来的。
const SEED_CMYK: &[u8] = b"0 0 0 0 k 0 0 0 0 K\n";
const SEED_RGB: &[u8] = b"0 0 0 rg 0 0 0 RG\n";

/// [`Atom::Explode`] 手里握着的东西：不在页面上的那一边。
pub(super) enum Held {
    /// 拆开之前（或者撤销之后）：子对象，从下到上，都不在页面上。
    Children(Vec<DetachedObject>),
    /// 拆开之后：原来的 Form 对象，不在页面上。
    Form(DetachedObject),
}

/// 两串形状是同一批、只是先后不同吗。只在已经对不上、要给用户说原因时用，对象太多就不查了。
fn same_set(a: &[Shape], b: &[Shape]) -> bool {
    const LIMIT: usize = 10_000;
    if a.len() != b.len() || a.len() > LIMIT {
        return false;
    }
    let mut taken = vec![false; b.len()];
    a.iter().all(|x| {
        let found = b
            .iter()
            .enumerate()
            .position(|(at, y)| !taken[at] && same_shape(x, y));
        found.is_some_and(|at| {
            taken[at] = true;
            true
        })
    })
}

fn refuse(message: impl Into<String>) -> EditError {
    EditError::FormNotExplodable(message.into())
}

/// 没法确认拆开后外观不变，拒绝。哪一处拿不准记在调试日志里（调用处的行号）。
#[track_caller]
fn unsure() -> EditError {
    let at = std::panic::Location::caller();
    tracing::debug!(line = at.line(), "拆开内容组：没法确认，拒绝");
    refuse(UNSURE)
}

/// 画面会变：开头一句加上能说出的原因。
fn lossy(why: &str) -> EditError {
    if why.is_empty() {
        refuse(LOSSY)
    } else {
        refuse(format!("{LOSSY}（{why}）"))
    }
}

/// 拆开会丢的东西，能说出原因的记在这里，没过校验时拼进给用户看的话里。
///
/// 其中 `gradient`、`spot`、`gray`、`other_space`、`spacing`、`state`（渐变或图案、专色或 CMYK、灰度、别的颜色空间、
/// 字距、叠印这类图形状态）是原版 PDFium 的内容流生成器写不好的东西（方案 2.1）。默认链接的修补版把它们都写对了
/// （V03 修复项 a 到 e），含这些的内容组直接拆得开，用修补版时碰不上这几项，也就走不到“说原因”这一步。它们留着，
/// 是因为换回原版 PDFium（取库脚本的 `-Flavor stock`）时校验照样会没过，仍然要告诉用户是什么原因，以后生成器在
/// 别处写坏了，分类也是现成的。修补版上还会碰到的是 `group`、`layer`、`clip`、`soft_mask`（Form 外面套着的状态，
/// 子对象摘出来就没有了）、`type3`（生成器写不出 Type3 文字）和 `order`。
/// 说法和分类有测试直接对着（`tests/refusals.rs`），不依赖用哪个 PDFium。
#[derive(Default)]
struct Hints {
    group: bool,
    layer: bool,
    clip: bool,
    soft_mask: bool,
    gradient: bool,
    spot: bool,
    gray: bool,
    other_space: bool,
    spacing: bool,
    state: bool,
    /// Form 里有用 Type3 字体的文字：生成器写不出 Type3，整个丢掉；摘到没有 `/Font` 资源的页面上再生成内容流，
    /// PDFium 还会崩溃（见 [`Session::screen_form`]）。
    type3: bool,
    /// 对象一个不少，只是写回内容流之后上下的先后变了。
    order: bool,
}

impl Hints {
    fn text(&self) -> String {
        let mut parts: Vec<&str> = Vec::new();
        for (on, text) in [
            (self.order, "页面内容分成了几段，拆开后上下的先后会乱"),
            (self.group, "用了透明组"),
            (self.layer, "属于可选内容图层"),
            (self.clip, "外面套着剪切"),
            (self.soft_mask, "外面套着软蒙版"),
            (self.gradient, "用了渐变或图案"),
            (self.spot, "用了专色或 CMYK 颜色"),
            (self.gray, "用了灰度颜色"),
            (self.other_space, "用了 RGB 以外的颜色空间"),
            (self.type3, "文字用了 Type3 字体"),
            (self.spacing, "文字用了字距"),
            (self.state, "用了叠印、软蒙版之类的图形状态"),
        ] {
            if on {
                parts.push(text);
            }
        }
        parts.join("、")
    }

    /// 画这个对象用的颜色空间（标签的写法见 `Resources::colorspace_label`）不是 RGB：记下是哪一类。
    fn space(&mut self, label: &str) {
        match label {
            "DeviceRGB" => {}
            "DeviceGray" | "CalGray" => self.gray = true,
            "Pattern" => self.gradient = true,
            other
                if other.starts_with("DeviceCMYK")
                    || other.starts_with("Separation")
                    || other.starts_with("DeviceN") =>
            {
                self.spot = true;
            }
            _ => self.other_space = true,
        }
    }
}

/// 内容流解释器里的对象种类和 PDFium 的是不是同一种。
fn same_kind(mapped: ObjKind, kind: ObjectKind) -> bool {
    matches!(
        (mapped, kind),
        (ObjKind::Text, ObjectKind::Text)
            | (ObjKind::Path, ObjectKind::Path)
            | (ObjKind::Image, ObjectKind::Image)
            | (ObjKind::Shading, ObjectKind::Shading)
            | (ObjKind::Form, ObjectKind::Form)
    )
}

/// 页面资源里叫 `name` 的外部对象，流。
fn xobject_stream(
    pdf: &PdfDocument,
    resources: Option<&PdfDict>,
    name: &[u8],
) -> Option<PdfStreamRef> {
    let holder = pdf.deref(resources?.get(b"XObject")?)?;
    match pdf.deref(holder.as_dict()?.get(name)?)? {
        PdfObject::Stream(stream) => Some(stream),
        _ => None,
    }
}

/// 一个子对象在 Form 里的状态，叠上从页面继承来的：Form 自己设过的用它的，没设过的用页面上 `Do` 那一刻的。
///
/// 颜色空间：两遍（[`SEED_CMYK`]、[`SEED_RGB`]）读出来一样的是 Form 自己设的。
/// 图形状态参数：和默认值一样就当没设过，取继承来的（Form 把参数明着设回默认值时会多拒绝，不会漏）。
fn inherit(cmyk_run: &MappedObject, rgb_run: &MappedObject, outer: &MappedObject) -> MappedObject {
    let mut before = cmyk_run.clone();
    if cmyk_run.fill_space != rgb_run.fill_space {
        before.fill_space = outer.fill_space.clone();
    }
    if cmyk_run.stroke_space != rgb_run.stroke_space {
        before.stroke_space = outer.stroke_space.clone();
    }
    before.params = inherit_params(&cmyk_run.params, &outer.params);
    before
}

fn inherit_params(own: &OpParams, outer: &OpParams) -> OpParams {
    let base = OpParams::default();
    let mut merged = own.clone();
    macro_rules! inherit_field {
        ($($field:ident),+ $(,)?) => {
            $(if own.$field == base.$field {
                merged.$field = outer.$field.clone();
            })+
        };
    }
    inherit_field!(
        fill_alpha,
        stroke_alpha,
        blend,
        smask,
        smask_ctm,
        overprint_stroke,
        overprint_fill,
        overprint_mode,
        knockout,
        flatness,
        intent,
        line_width,
        line_cap,
        line_join,
        miter_limit,
        dash,
        char_spacing,
        word_spacing,
        horizontal_scale,
        leading,
        rise,
        font,
    );
    for (key, value) in &outer.gs_other {
        merged
            .gs_other
            .entry(key.clone())
            .or_insert_with(|| value.clone());
    }
    merged
}

/// 页面上 `Do` 那一刻的透明度、混合有没有改过。
fn has_transparency(params: &OpParams) -> bool {
    let base = OpParams::default();
    params.fill_alpha != base.fill_alpha
        || params.stroke_alpha != base.stroke_alpha
        || params.blend != base.blend
}

/// 拆之前对这个 Form 的分析：在导出的副本上做（见 [`scan_form`]）。
struct FormScan {
    /// 每个子对象拆开之前画它用的状态，已经叠上从页面继承来的。
    before: Vec<MappedObject>,
    hints: Hints,
}

/// 读出导出副本里的第 `z` 个对象（一个 Form）：它的内容流里每个子对象拆开之前画它用的颜色空间和图形状态。
///
/// 读不下去、对不上的都按拿不准处理，拒绝。Form 外面套着的东西（透明组外面的透明度、软蒙版、可选内容）
/// 在这里查：它们是 Form 对象自己的状态，传不到子对象上。
fn scan_form(
    pdf: &PdfDocument,
    info: &PageInfo,
    map: &PageMap,
    z: usize,
    kinds: &[ObjectKind],
) -> Result<FormScan> {
    let outer = map
        .objects
        .get(z)
        .filter(|object| object.kind == ObjKind::Form)
        .ok_or_else(|| unsure())?;
    // 页面内容流里 `/名字 Do` 的名字。
    let operands = map
        .content
        .data
        .get(outer.op_operands..outer.op.end)
        .ok_or_else(|| unsure())?;
    let mut parser = StreamParser::new(operands);
    if parser.next_element() != Element::Name {
        return Err(unsure());
    }
    let name = name_decode(parser.word().get(1..).unwrap_or_default());
    let stream = xobject_stream(pdf, info.resources.as_ref(), &name).ok_or_else(|| unsure())?;

    let mut hints = Hints::default();
    // Form 自己的字典：可选内容、透明组。
    if stream.dict.get(b"OC").is_some() {
        hints.layer = true;
        return Err(lossy(&hints.text()));
    }
    if stream.dict.get(b"Group").is_some() && has_transparency(&outer.params) {
        hints.group = true;
        return Err(lossy(&hints.text()));
    }
    if outer.params.smask != OpParams::default().smask {
        hints.soft_mask = true;
        return Err(lossy(&hints.text()));
    }

    let resources = stream
        .dict
        .get(b"Resources")
        .and_then(|resources| pdf.deref(resources))
        .and_then(|resources| resources.as_dict().cloned())
        .or_else(|| info.resources.clone());
    let (data, complete) = pdf.decode_stream_checked(&stream);
    if !complete {
        return Err(unsure());
    }
    let read = |seed: &[u8]| {
        let mut bytes = seed.to_vec();
        bytes.extend_from_slice(&data);
        map_content(
            Content::from_single(0, bytes),
            &DocResources::new(pdf, resources.clone()),
        )
    };
    let (cmyk_run, rgb_run) = (read(SEED_CMYK), read(SEED_RGB));
    if cmyk_run.blocked.is_some()
        || rgb_run.blocked.is_some()
        || cmyk_run.objects.len() != kinds.len()
        || rgb_run.objects.len() != kinds.len()
        || !cmyk_run
            .objects
            .iter()
            .zip(kinds)
            .all(|(object, kind)| same_kind(object.kind, *kind))
    {
        return Err(unsure());
    }
    let before = cmyk_run
        .objects
        .iter()
        .zip(&rgb_run.objects)
        .map(|(own, rgb)| inherit(own, rgb, outer))
        .collect();
    Ok(FormScan { before, hints })
}

/// 拆之前（Form 里的状态，叠上继承来的）和拆之后（页面内容流里对应的那几个对象）比操作符级的差异。
///
/// 口径同 [`compare_pages`]（页面保真校验用的）。两处按拆开的特点调整：剪切路径、文字的大小方向在拆之前是
/// Form 空间里的，拆之后是页面空间里的，坐标本来就不一样，这两样拿拆之后的当作没变，由渲染比对管。
fn ops_diff(before: &[MappedObject], after: &[MappedObject]) -> Option<OpDiff> {
    let adjusted: Vec<MappedObject> = before
        .iter()
        .zip(after)
        .map(|(own, now)| {
            let mut own = own.clone();
            own.params.clip_paths = now.params.clip_paths.clone();
            own.params.clip_texts = now.params.clip_texts.clone();
            if let (Detail::Text(was), Detail::Text(is)) = (&mut own.detail, &now.detail) {
                was.lin = is.lin;
            }
            own
        })
        .collect();
    let map = |objects: Vec<MappedObject>| PageMap {
        content: Content::default(),
        objects,
        operators: 0,
        blocked: None,
    };
    compare_pages(&map(adjusted), &map(after.to_vec()))
}

/// 校验没过时，从拆之前的状态和比对结果里说出能说的原因（括号里的话）。`after` 是拆之后页面里对应的对象，
/// 可能比 `before` 少（有对象丢了）。
fn explain(
    mut hints: Hints,
    before: &[MappedObject],
    after: &[MappedObject],
    diff: Option<OpDiff>,
) -> String {
    hints.gradient |= before.iter().any(|own| own.kind == ObjKind::Shading);
    for (own, now) in before.iter().zip(after) {
        let (fill_was, stroke_was) = own.painted_spaces();
        let (fill_is, stroke_is) = now.painted_spaces();
        for (was, is) in [(fill_was, fill_is), (stroke_was, stroke_is)] {
            if let Some(label) = was
                && was != is
            {
                hints.space(label);
            }
        }
    }
    // 文字有字距、词距：PDFium 的生成器不写 `Tc`、`Tw`，拆开之后字的位置会变。
    let spaced = before.iter().any(|own| {
        own.kind == ObjKind::Text
            && (own.params.char_spacing != 0.0 || own.params.word_spacing != 0.0)
    });
    match diff {
        Some(diff) => {
            hints.spacing = diff.text > 0 && spaced;
            hints.state = diff.gs > 0 && !hints.spacing;
        }
        // 对象的位置、画面没对上，说不出别的原因时，有字距就是它。
        None => hints.spacing = spaced,
    }
    hints.text()
}

/// 把 Form 里的子对象一个个摘出来，乘上 Form 对象的矩阵，剪切路径一起变换。返回从下到上的子对象（还没插进页面）。
///
/// Form 对象的矩阵是它在页面上的矩阵（`Do` 那一刻的 CTM），子对象的矩阵已经含了 XObject 自己的 `/Matrix`，
/// 所以页面上的位置 = Form 对象的矩阵 ∘ 子对象的矩阵。`transform` 不动剪切路径，要另外变换；Form 的 BBox
/// 剪切路径只挂在越出 BBox 的子对象身上，一样跟着变换。
fn take_children(form: &PageObject<'_>) -> Result<Vec<DetachedObject>> {
    let matrix = form.matrix().ok_or_else(|| unsure())?;
    let mut children = Vec::with_capacity(form.form_object_count());
    while form.form_object_count() > 0 {
        let child = form.form_object(0).ok_or_else(|| unsure())?;
        let detached = form.form_remove_object(child)?;
        let object = detached.as_object();
        object.transform(matrix)?;
        object.transform_clip_path(matrix);
        children.push(detached);
    }
    Ok(children)
}

fn shape_of(object: &PageObject<'_>) -> Shape {
    (object.kind(), object.bounds())
}

/// 子对象原来在 Form 自己的内容里，记着的是第 0 条内容流；Form 在页面内容的第 `stream` 条里时要换过去（见
/// [`Document::reparse_in_stream`]），不然写回去上下的先后就乱了。标记内容重新解析时带不过来，从另解析一份第
/// `page` 页取出的同样几个子对象上接回来。
fn into_stream(
    doc: &Document<'_>,
    page: usize,
    z: usize,
    mut children: Vec<DetachedObject>,
    stream: usize,
) -> Result<Vec<DetachedObject>> {
    if stream == 0 {
        return Ok(children);
    }
    let marked = children
        .iter()
        .any(|child| !child.as_object().mark_names().is_empty());
    let fresh = doc.load_page(page)?;
    let donors = if marked {
        let form = fresh.object(z).ok_or_else(|| unsure())?;
        take_children(&form).map_err(|_| unsure())?
    } else {
        Vec::new()
    };
    let media = fresh.media_box();
    let crop = fresh.bounding_box().unwrap_or(media);
    children = doc
        .reparse_in_stream(children, stream, media, crop, None)
        .map_err(|_| unsure())?;
    for (child, donor) in children.iter().zip(&donors) {
        child
            .as_object()
            .copy_marks_from(&donor.as_object())
            .map_err(|_| unsure())?;
    }
    Ok(children)
}

/// 副本上试拆的结果。
struct Trial {
    /// 拆出来的各个子对象在页面上的种类和包围盒，从下到上。
    shapes: Vec<Shape>,
    /// 拆之前这一页（副本）的渲染。做完正文之后，正文这一页要和它再比一次。
    picture: Bitmap,
    /// Form 在页面内容的第几条流里。
    stream: usize,
}

/// 静态预筛的结果。
pub(super) struct Screened {
    /// 这一页现在每个对象的种类和包围盒（主解析里的）。
    shape: Vec<Shape>,
    /// Form 里每个子对象的种类，从下到上。
    pub(super) kinds: Vec<ObjectKind>,
}

impl Session<'_> {
    /// 拆开内容组：`id` 是页面上的一个 Form 对象。它里面的对象按原来的样子、位置、层级变成页面上单独的对象，
    /// 放在 Form 原来的层级位置，Form 对象自己从页面上拿掉（它的名字、标记不带给子对象；不打印除外，带给每个
    /// 子对象）。返回子对象的新编号，从下到上。一条命令，历史记录里叫“拆开内容组”；撤销时子对象拿走、原来的 Form 放回原位（编号还是原来的）。
    ///
    /// 拆开会让画面走样的、组件、OCR 文字层、空的或太大的内容组，报 [`EditError::FormNotExplodable`]，
    /// 文档什么都没变（见本模块的说明）。对象不在是 [`EditError::NoObject`]，不是 Form 是 [`EditError::Argument`]，
    /// 这一页不能改原有对象是 [`EditError::PageNotEditable`]。
    pub fn explode_form(&mut self, id: ObjectId) -> Result<(Vec<ObjectId>, Change)> {
        self.doc.release_pages(KEPT_PAGES);
        self.ensure_unlocked(id)?;
        self.ensure_not_locked(&[id])?;
        let (page, z) = self.locate(id)?;
        // 和别的修改命令一样：这一页要先过保真校验。拆开要重新生成整页的内容流，所以本次会话新加的 Form
        // 也不例外。
        if let Some(reason) = self.check_fidelity(page)? {
            return Err(EditError::PageNotEditable { page, reason });
        }
        self.doc.release_pages(KEPT_PAGES);
        let screened = self.screen_form(id, page, z, false)?;
        let no_print = {
            let page_obj = self.doc.keep_page(page)?;
            page_obj
                .object(z)
                .is_some_and(|form| Meta::read(&form).no_print)
        };
        let mut log = ChangeLog::default();
        let (new_ids, atom) =
            self.explode_step(id, page, z, &screened, &mut log, |doc, children| {
                if no_print {
                    super::grouping::hide_children(doc, children)?;
                }
                Ok(())
            })?;
        if no_print {
            self.hides_on(page);
        }
        self.record("拆开内容组".to_owned(), vec![atom]);
        Ok((new_ids, log.finish(self.version)))
    }

    /// [`Self::screen_form`] 查过能拆以后的部分：副本上试拆、换上去、核对，不记历史。返回子对象的新编号（从下到上）
    /// 和做过的这一步，记进哪条命令由调用方定（解散组件把几步记在一起）。`dress` 在子对象插进页面之前给它们补标记。
    ///
    /// 核对不过时换回去、报错，这时 `log` 里记下的变化作废。
    pub(super) fn explode_step(
        &mut self,
        id: ObjectId,
        page: usize,
        z: usize,
        screened: &Screened,
        log: &mut ChangeLog,
        dress: impl FnOnce(&Document<'_>, &[DetachedObject]) -> Result<()>,
    ) -> Result<(Vec<ObjectId>, Atom)> {
        // Form 不在第 0 条内容流里、又是原有对象时，这一页要先理顺（换上去时本来也要做），流的序号这之后才定
        if !self.created.contains(&id) && self.form_stream(page, z)? > 0 {
            self.untangle(page)?;
        }
        // 在副本上试拆，全部校验过了才动正文。
        let started = Instant::now();
        let before_bytes = self.export_page(page).map_err(|_| unsure())?;
        let trial = self.try_explode(&before_bytes, z, screened)?;
        tracing::debug!(
            page,
            children = screened.kinds.len(),
            elapsed_ms = started.elapsed().as_millis(),
            "拆开内容组：试拆校验通过"
        );

        // 拆之前正文这一页在内存里的画面：拆完之后内存里的这一页要和它一样（见本模块的说明）。拿不到就拒绝，
        // 这时候文档还一点没动。
        let started = Instant::now();
        let in_memory_before = self
            .picture_in_memory(page, When::Before)
            .ok_or_else(|| unsure())?;
        tracing::debug!(
            page,
            elapsed_ms = started.elapsed().as_millis(),
            "拆开内容组：拆之前内存里的画面已渲染"
        );
        #[cfg(test)]
        tests::MEMORY_MS.with(|ms| ms.set((started.elapsed().as_millis(), 0)));

        // 正文：从第二份解析里取子对象。
        let children = self.take_second_parse(page, z, screened, &trial)?;
        // 内容组里按它自己的资源名字引用的不打印图层，摘到页面上就指不到了：去掉，私有记号照旧
        let mut hidden = false;
        for child in &children {
            hidden |= super::grouping::drop_print_layer(&self.doc, &child.as_object())?;
        }
        if hidden {
            self.hides_on(page);
        }
        {
            // 原来的内容组在编组里：拆出来的对象接着在原来的组里
            let page_obj = self.doc.keep_page(page)?;
            let form = page_obj.object(z).ok_or(EditError::NoObject(id))?;
            for child in &children {
                super::grouping::wrap_in_groups(&form, &child.as_object())?;
            }
        }
        dress(&self.doc, &children)?;
        let count = children.len();
        let before_next_id = self.next_id;
        let new_ids: Vec<ObjectId> = (1..=count as u64)
            .map(|offset| ObjectId(before_next_id + offset))
            .collect();
        self.next_id += count as u64;

        let mut atom = Atom::Explode {
            form: id,
            children: new_ids.clone(),
            held: Held::Children(children),
        };
        if let Err(error) = self.apply(&mut atom, true, log) {
            self.next_id = before_next_id;
            return Err(error);
        }
        // 做完之后核对正文这一页：内容流里写下来的先后和页面上的一样，每个对象的位置和试拆时的一样；
        // 再把这一页导出、存出来、重新读入、渲染，和拆之前的画面比（和试拆时一样的办法，这回比的是正文）。
        // 没过就换回去，文档和没拆过一样（只是这一页的内容流重新写过一遍）。
        // 核对本身出了错（页面打不开）也算没过，一样换回去：这时候不能带着拆了一半的状态返回。
        // 最后一项是内存里的画面和拆之前的比（用的是正文自己的两次渲染，不拿副本的画面比）。
        let matches = self
            .explode_matches(page, z, &screened.shape, &trial.shapes)
            .unwrap_or(false);
        if !matches
            || !self.page_still_looks_the_same(page, &trial.picture)
            || !self.memory_still_looks_the_same(page, &in_memory_before)
        {
            let mut scratch = ChangeLog::default();
            let _ = self.apply(&mut atom, false, &mut scratch);
            self.next_id = before_next_id;
            return Err(unsure());
        }
        Ok((new_ids, atom))
    }

    /// 静态预筛：不用导出、不用渲染就能说出来的拒绝理由。组件不让拆开（`edit.explodeForm`），解散组件时
    /// （`component_ok`）才放行。
    pub(super) fn screen_form(
        &self,
        id: ObjectId,
        page: usize,
        z: usize,
        component_ok: bool,
    ) -> Result<Screened> {
        let page_obj = self.doc.keep_page(page)?;
        let object = page_obj.object(z).ok_or(EditError::NoObject(id))?;
        // 组件先查：Code 128 这样画成路径的组件不是 Form，用户也该听到“这是一个组件”，不是“不是内容组”。
        if !component_ok
            && (ComponentSpec::read(&object).is_some()
                || object.mark_string(COMPONENT_MARK, "type").is_some())
        {
            return Err(refuse("这是一个组件，请在属性面板里改它的参数"));
        }
        if object.kind() != ObjectKind::Form {
            return Err(EditError::Argument("这个对象不是内容组".to_owned()));
        }
        if is_ocr_layer(&object) {
            return Err(refuse("识别出来的文字层不能拆开"));
        }
        let count = object.form_object_count();
        if count == 0 {
            return Err(refuse("这个内容组是空的"));
        }
        if count > FORM_EXPLODE_MAX_OBJECTS {
            return Err(refuse(format!(
                "这个内容组里有 {count} 个对象，太多了，不能拆开"
            )));
        }
        // 外面套着的剪切、可选内容是 Form 对象自己的状态，子对象摘出来之后就没有了。
        // Form 里的子对象自己带着可选内容标记（`/OC /名字 BDC`）的也不拆：标记里的名字指向 Form 自己的
        // `/Properties` 资源，摘出来之后页面的资源里没有这一项，存出来的标记是悬空的，图层的开关管不到这些对象
        // （默认隐藏的图层里的对象还会露出来）。
        //
        // Form 里有 Type3 文字的也在这里拒绝，不留给试拆。Type3 文字生成器写不出，试拆时本来就会因为对象少了
        // 而被拒绝，但试拆得把子对象摘到副本的页面上、再生成内容流：页面的资源里没有 `/Font`（常见：字体只在
        // Form 的资源里），又没有别的文字让生成器建出 `/Font` 的时候，`FPDFPage_GenerateContent` 里
        // `RemoveOrRestoreUnusedResources` 会对着空的 `/Font` 字典调 `GetKeys()`，整个进程崩溃（访问冲突）。
        // 这是 PDFium 上游的代码，补丁没有碰。只有 Type3 文字这样“被记成用了页面的字体、又没写出来”的才会碰上，
        // 页面自己的 Type3 文字字体一定在页面的资源里，不会。
        let hints = Hints {
            clip: object.clip_path_count() > 0,
            layer: has_foreign_layer(&object)
                || object.form_objects().any(|child| has_foreign_layer(&child)),
            type3: object
                .form_objects()
                .any(|child| child.font().is_some_and(|font| font.is_type3())),
            ..Hints::default()
        };
        if hints.clip || hints.layer || hints.type3 {
            return Err(lossy(&hints.text()));
        }
        Ok(Screened {
            shape: page_shape(&page_obj),
            kinds: object.form_objects().map(|child| child.kind()).collect(),
        })
    }

    /// 第 `z` 个对象写在页面内容的第几条流里。
    fn form_stream(&self, page: usize, z: usize) -> Result<usize> {
        let (_, _, map) = self.parse_page(page)?.ok_or_else(|| unsure())?;
        stream_of(&map, z).map_err(|_| unsure())
    }

    /// 在导出的副本上把第 `z` 个对象（Form）真拆一遍，再校验。通过时返回拆出来的各个子对象在页面上的种类和
    /// 包围盒、拆之前的画面（做完正文之后核对用，见 [`Trial`]）；不通过报 [`EditError::FormNotExplodable`]。
    ///
    /// 校验：
    /// 1. 副本重新读入之后和正文是同一页（对象的先后、种类、包围盒一样），Form 里的子对象也一样；
    /// 2. 拆之前的状态（颜色空间、图形状态参数）从副本的内容流里读出来，拆之后的从存出来的字节里读出来，
    ///    逐个子对象比操作符级的差异（[`ops_diff`]）；
    /// 3. 拆之后存出来、重新读入：对象的先后、种类、包围盒是对的；
    /// 4. 渲染和拆之前比，阈值同页面保真校验。
    fn try_explode(&self, before_bytes: &[u8], z: usize, screened: &Screened) -> Result<Trial> {
        let pdf = PdfDocument::load(before_bytes.to_vec()).map_err(|_| unsure())?;
        let info = walk_pages(&pdf)
            .into_iter()
            .next()
            .flatten()
            .ok_or_else(|| unsure())?;
        let map = map_page(&pdf, &info);
        if map.blocked.is_some() || map.objects.len() != screened.shape.len() {
            return Err(unsure());
        }
        let scan = scan_form(&pdf, &info, &map, z, &screened.kinds)?;
        let stream = stream_of(&map, z).map_err(|_| unsure())?;

        let scratch =
            Document::load_bytes(self.lib, before_bytes.to_vec(), None).map_err(|_| unsure())?;
        let page = scratch.keep_page(0).map_err(|_| unsure())?;
        if !same_shapes(&page_shape(&page), &screened.shape) {
            return Err(unsure());
        }
        let picture_before = page.render(fidelity_render(&page)).map_err(|_| unsure())?;
        let form = page.object(z).ok_or_else(|| unsure())?;
        let kinds: Vec<ObjectKind> = form.form_objects().map(|child| child.kind()).collect();
        if form.kind() != ObjectKind::Form || kinds != screened.kinds {
            return Err(unsure());
        }
        let children = take_children(&form).map_err(|_| unsure())?;
        let child_shapes: Vec<Shape> = children
            .iter()
            .map(|child| shape_of(&child.as_object()))
            .collect();
        let mut children = into_stream(&scratch, 0, z, children, stream)?;
        let backup = page.detach_at(z).map_err(|_| unsure())?;
        for (at, child) in children.iter_mut().enumerate() {
            page.attach(child, z + at).map_err(|_| unsure())?;
        }
        page.generate_content().map_err(|_| unsure())?;
        let after_bytes = scratch
            .save_to_vec(SaveFlags::NO_INCREMENTAL)
            .map_err(|_| unsure())?;
        drop(backup);
        drop(page);
        drop(scratch);

        // 存出来的字节：重新读入。
        let pdf_after = PdfDocument::load(after_bytes.clone()).map_err(|_| unsure())?;
        let info_after = walk_pages(&pdf_after)
            .into_iter()
            .next()
            .flatten()
            .ok_or_else(|| unsure())?;
        let map_after = map_page(&pdf_after, &info_after);
        if map_after.blocked.is_some() {
            return Err(unsure());
        }
        let count = child_shapes.len();
        // 存出来的页：对象的个数、种类、先后、位置是预期的那样。对不上就是有对象丢了、变了种类或先后，画面一定会变
        //（渐变这样的对象生成器写不出来，会整个消失）。
        let reopened = Document::load_bytes(self.lib, after_bytes, None).map_err(|_| unsure())?;
        let page_after = reopened.page(0).map_err(|_| unsure())?;
        let expected: Vec<Shape> = screened.shape[..z]
            .iter()
            .chain(&child_shapes)
            .chain(&screened.shape[z + 1..])
            .cloned()
            .collect();
        let reread = page_shape(&page_after);
        let after_range = z..z + count;
        if !same_shapes(&reread, &expected)
            || map_after.objects.len() != reread.len()
            || !map_after
                .objects
                .iter()
                .zip(&reread)
                .all(|(mapped, (kind, _))| same_kind(mapped.kind, *kind))
        {
            let after = map_after.objects.get(after_range).unwrap_or_default();
            let mut hints = scan.hints;
            hints.order = same_set(&reread, &expected);
            return Err(lossy(&explain(hints, &scan.before, after, None)));
        }

        // 操作符级：拆之前 Form 里每个子对象的状态，和拆之后页面内容流里对应的那几个比。
        let after = &map_after.objects[after_range];
        let diff = ops_diff(&scan.before, after).ok_or_else(|| unsure())?;
        if !diff.is_empty() {
            return Err(lossy(&explain(scan.hints, &scan.before, after, Some(diff))));
        }

        // 渲染比对，阈值同页面保真校验。
        let picture_after = page_after
            .render(fidelity_render(&page_after))
            .map_err(|_| unsure())?;
        let thresholds = Thresholds::default();
        if !compare(&picture_before, &picture_after, &thresholds).passes(&thresholds) {
            return Err(lossy(&explain(scan.hints, &scan.before, after, None)));
        }
        Ok(Trial {
            shapes: child_shapes,
            picture: picture_before,
            stream,
        })
    }

    /// 正文这一页现在的样子（刚拆开）：导出、存出来、重新读入、渲染，和拆之前的画面 `before`（试拆时副本的
    /// 渲染）比，阈值同页面保真校验。导不出来、读不回来、画不出来都算没过。
    fn page_still_looks_the_same(&self, page: usize, before: &Bitmap) -> bool {
        #[cfg(test)]
        if tests::FAIL_FINAL_CHECK.get() {
            return false;
        }
        let Ok(picture) = self.render_exported(page) else {
            return false;
        };
        let thresholds = Thresholds::default();
        compare(before, &picture, &thresholds).passes(&thresholds)
    }

    /// 正文这一页在内存里（主解析，用户在编辑器里看到的就是它）现在的渲染，参数同页面保真校验。页面打不开、
    /// 渲染不出来是 `None`。`when` 只用来写日志、给测试的开关分辨是哪一次。
    fn picture_in_memory(&self, page: usize, when: When) -> Option<Bitmap> {
        #[cfg(test)]
        if tests::memory_render_fails(when) {
            return None;
        }
        match self.render_live(page) {
            Ok(picture) => Some(picture),
            Err(error) => {
                tracing::debug!(page, ?when, ?error, "拆开内容组：内存里的这一页渲染不出来");
                None
            }
        }
    }

    /// 内存里的这一页现在的画面和 `before`（拆之前内存里的画面）一样吗，阈值同页面保真校验。
    fn memory_matches(&self, page: usize, before: &Bitmap, when: When) -> bool {
        let Some(picture) = self.picture_in_memory(page, when) else {
            return false;
        };
        #[cfg(test)]
        if tests::memory_picture_differs(when) {
            return false;
        }
        let thresholds = Thresholds::default();
        compare(before, &picture, &thresholds).passes(&thresholds)
    }

    /// 拆完之后，正文这一页在内存里的画面和拆之前的（`before`）一样吗。
    ///
    /// 不一样时（或者渲染不出来）补救一次：把页面关掉，按刚生成的内容流重新解析一份，再比。内存里的这一页是
    /// 拆之前解析出来的，摘到页面上的对象带着解析时的状态（内联图像只留着颜色空间的名字，之类），而生成内容流
    /// 时生成器已经把它们按页面的资源写对了，所以重新解析一份就对。`Document::release_pages` 只有“留最近用
    /// 过的几页”这一种用法，这里留 0 页，别的页也跟着关；关掉的页下次用到时重新加载，没有未生成内容流的
    /// 改动，不丢东西（改完页面马上生成内容流，是所有修改命令都守的规矩）。
    fn memory_still_looks_the_same(&mut self, page: usize, before: &Bitmap) -> bool {
        let started = Instant::now();
        let mut reparsed = false;
        let mut same = self.memory_matches(page, before, When::After);
        if !same {
            #[cfg(test)]
            let allowed = !tests::no_reparse();
            #[cfg(not(test))]
            let allowed = true;
            if allowed {
                #[cfg(test)]
                tests::REPARSES.set(tests::REPARSES.get() + 1);
                tracing::debug!(
                    page,
                    "拆开内容组：内存里的画面和拆之前不一样，关掉这一页按新的内容流重新解析再比"
                );
                self.doc.release_pages(0);
                reparsed = true;
                same = self.memory_matches(page, before, When::Reparsed);
            }
        }
        tracing::debug!(
            page,
            elapsed_ms = started.elapsed().as_millis(),
            reparsed,
            same,
            "拆开内容组：内存里的画面已核对"
        );
        #[cfg(test)]
        tests::MEMORY_MS.with(|ms| ms.set((ms.get().0, started.elapsed().as_millis())));
        same
    }

    /// 正文这一页的第二份解析里的第 `z` 个对象（Form）：核对它和主解析里的是同一个，取出子对象。
    ///
    /// 第二份解析只读，取完子对象就关。主解析和第二份解析对不上（页面上有还没写进内容流的改动、
    /// 内容流里写下来的先后和页面上的不一样）时拒绝：那样第二份里的第 `z` 个对象不一定是要拆的那个。
    fn take_second_parse(
        &self,
        page: usize,
        z: usize,
        screened: &Screened,
        trial: &Trial,
    ) -> Result<Vec<DetachedObject>> {
        let fresh = self.doc.load_page(page)?;
        if !same_shapes(&page_shape(&fresh), &screened.shape) {
            return Err(unsure());
        }
        let form = fresh.object(z).ok_or_else(|| unsure())?;
        let kinds: Vec<ObjectKind> = form.form_objects().map(|child| child.kind()).collect();
        if form.kind() != ObjectKind::Form || kinds != screened.kinds {
            return Err(unsure());
        }
        let children = take_children(&form).map_err(|_| unsure())?;
        let shapes: Vec<Shape> = children
            .iter()
            .map(|child| shape_of(&child.as_object()))
            .collect();
        // 和试拆时摘出来的是同样的东西。
        if !same_shapes(&shapes, &trial.shapes) {
            return Err(unsure());
        }
        into_stream(&self.doc, page, z, children, trial.stream)
    }

    /// 拆开之后核对正文这一页：每个对象的种类和包围盒是 `前面的 + 试拆摘出来的 + 后面的`，内容流里写下来的
    /// 先后和页面上的一样。
    ///
    /// 后一项同 `Session::order_written`：按现在的内容流重新解析一份这一页，逐个对象比（颜色怎么比见
    /// [`super::same_paint`]）。
    fn explode_matches(
        &self,
        page: usize,
        z: usize,
        before: &[Shape],
        children: &[Shape],
    ) -> Result<bool> {
        let kept = self.doc.keep_page(page)?;
        let expected: Vec<Shape> = before[..z]
            .iter()
            .chain(children)
            .chain(&before[z + 1..])
            .cloned()
            .collect();
        if !same_shapes(&page_shape(&kept), &expected) {
            return Ok(false);
        }
        // 另外加载一份才是按内容流重新解析的。
        let fresh = self.doc.load_page(page)?;
        let count = kept.object_count();
        Ok(count == fresh.object_count()
            && (0..count).all(|at| match (kept.object(at), fresh.object(at)) {
                (Some(now), Some(written)) => {
                    same_shape(&shape_of(&now), &shape_of(&written)) && same_paint(&now, &written)
                }
                _ => false,
            }))
    }

    /// 把 `children` 里的对象和 Form 换一换（[`Atom::Explode`] 正着做）：Form 摘下来存进 `held`，子对象插到它的位置。
    /// 返回所在的页。
    fn explode_swap(
        &mut self,
        form: ObjectId,
        children: &[ObjectId],
        held: &mut Held,
        log: &mut ChangeLog,
    ) -> Result<usize> {
        let (page, z) = self.locate(form)?;
        let Held::Children(kids) = &mut *held else {
            return Err(EditError::NoObject(form));
        };
        if kids.is_empty() || kids.len() != children.len() {
            return Err(EditError::NoObject(form));
        }
        let page_obj = self.doc.keep_page(page)?;
        let was = page_obj.object(z).and_then(|o| o.bounds());
        let mut spare = page_obj.detach_at(z)?;
        let mut inserted = 0;
        let mut failure = None;
        for (at, kid) in kids.iter_mut().enumerate() {
            match page_obj.attach(kid, z + at) {
                Ok(()) => inserted += 1,
                Err(error) => {
                    failure = Some(error);
                    break;
                }
            }
        }
        if let Some(error) = failure {
            // 已经插上去的摘回来，Form 放回原位。
            for at in (0..inserted).rev() {
                if let Ok(back) = page_obj.detach_at(z + at) {
                    kids[at] = back;
                }
            }
            let _ = page_obj.attach(&mut spare, z);
            return Err(error.into());
        }
        *held = Held::Form(spare);
        if let Some(ids) = self.ids.get_mut(&page) {
            ids.splice(z..z + 1, children.iter().copied());
        }
        let change = log.page(page);
        change.removed.push(form);
        change.added.extend(children.iter().copied());
        log.painted(page, was);
        Ok(page)
    }

    /// 反着做：子对象摘下来存进 `held`，Form 放回它原来的位置。返回所在的页。
    fn implode_swap(
        &mut self,
        form: ObjectId,
        children: &[ObjectId],
        held: &mut Held,
        log: &mut ChangeLog,
    ) -> Result<usize> {
        let first = *children.first().ok_or(EditError::NoObject(form))?;
        let (page, z) = self.locate(first)?;
        let count = children.len();
        // 子对象应该还一个挨一个排在这里（撤销是后进先出，后面的修改都已经撤掉了）。
        let together = self
            .ids
            .get(&page)
            .is_some_and(|ids| ids.get(z..z + count) == Some(children));
        let Held::Form(spare) = &mut *held else {
            return Err(EditError::NoObject(form));
        };
        if !together {
            return Err(EditError::NoObject(first));
        }
        let page_obj = self.doc.keep_page(page)?;
        let mut painted: Option<Option<Rect>> = None;
        let mut kids: Vec<DetachedObject> = Vec::with_capacity(count);
        for _ in 0..count {
            let bounds = page_obj.object(z).and_then(|o| o.bounds());
            match page_obj.detach_at(z) {
                Ok(kid) => {
                    kids.push(kid);
                    painted = Some(match (painted, bounds) {
                        (None, b) => b,
                        (Some(Some(a)), Some(b)) => Some(super::union(a, b)),
                        _ => None,
                    });
                }
                Err(error) => {
                    for (at, kid) in kids.iter_mut().enumerate() {
                        let _ = page_obj.attach(kid, z + at);
                    }
                    return Err(error.into());
                }
            }
        }
        if let Err(error) = page_obj.attach(spare, z) {
            for (at, kid) in kids.iter_mut().enumerate() {
                let _ = page_obj.attach(kid, z + at);
            }
            return Err(error.into());
        }
        *held = Held::Children(kids);
        if let Some(ids) = self.ids.get_mut(&page) {
            ids.splice(z..z + count, [form]);
        }
        let change = log.page(page);
        change.removed.extend(children.iter().copied());
        change.added.push(form);
        log.painted(page, painted.flatten());
        Ok(page)
    }

    /// [`Atom::Explode`] 的一步：正着做是拆开，反着做是撤销。换完句柄马上重新生成这一页的内容流；
    /// 生成不出来就换回去，免得页面和内容流对不上。
    pub(super) fn apply_explode(
        &mut self,
        form: ObjectId,
        children: &[ObjectId],
        held: &mut Held,
        forward: bool,
        log: &mut ChangeLog,
    ) -> Result<()> {
        let page = if forward {
            self.explode_swap(form, children, held, log)?
        } else {
            self.implode_swap(form, children, held, log)?
        };
        self.colors.touch(page);
        if let Err(error) = self
            .doc
            .keep_page(page)
            .and_then(|kept| kept.generate_content())
        {
            let mut scratch = ChangeLog::default();
            let _ = if forward {
                self.implode_swap(form, children, held, &mut scratch)
            } else {
                self.explode_swap(form, children, held, &mut scratch)
            };
            return Err(error.into());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests;
