//! OCR 文字层（方案 6.2 第 4 步，《文件私有数据格式规范》4.4）：把识别出的每一行写成看不见的文字
//! （`Tr 3`），叠在扫描图上，原图不动。保存之后用其他阅读器打开也能搜索、选中、复制。
//!
//! 一页的文字层是一个 Form XObject，包在 `/MagPDF << /Role (OCRText) /Engine … /Lang … >>` 标记内容里：
//! 规范要求每页一个序列，PDFium 现成的接口给多个对象共用一个标记项要扩展接口（规范 4.3 的
//! `MAG_PageObjs_AddSharedMark`），一个 Form 就是一个对象，不用扩展。Form 里每行一个文字对象，全页共用
//! 一份子集字体（[`magpdf_text::compose::shared_font_for_lines`]）。
//!
//! 每行按识别框摆：基线和识别框的底边平行，字号取框高的 0.8，基线抬高框高的 0.2，再横向拉伸到和框一样宽。
//! 阅读器按字形框画选中和搜索高亮，这样高亮大致盖住图上的那行字。框是歪的（页面没扫正）时文字跟着歪。

use magpdf_text::compose::{ComposeError, shared_font_for_lines};
use magpdf_text::fontmatch::Family;
use pdfium_sys::{DetachedObject, Matrix, Page, PageGeometry, PageObject, Rgba, TextRenderMode};

/// 标记内容的名字和 `/Role` 的值（规范 4.4）。
pub const MARK: &str = "MagPDF";
pub const ROLE: &str = "OCRText";

/// 字号占识别框高的比例，基线抬高框高的比例。识别框比字本身略高（检测模型把框往外扩了一圈），
/// 中文字体的字形大约占基线下 0.12 em 到基线上 0.88 em，这样字形框的中线落在识别框的中线上。
const SIZE_OF_HEIGHT: f32 = 0.8;
const BASELINE_OF_HEIGHT: f32 = 0.2;
/// 比这还小（pt）的识别框不写：画不出能用的字。
const MIN_SIDE: f32 = 0.5;

/// 要写进一页的识别结果。
#[derive(Debug, Clone, PartialEq)]
pub struct OcrLayer {
    /// 识别引擎，写进 `/Engine`，如 `PP-OCRv5_mobile`。
    pub engine: String,
    /// 识别语言，写进 `/Lang`，如 `ch`、`en`。
    pub lang: String,
    pub lines: Vec<OcrLayerLine>,
}

/// 一行识别结果。
#[derive(Debug, Clone, PartialEq)]
pub struct OcrLayerLine {
    pub text: String,
    /// 显示坐标（可见页面左上角为原点，y 向下，pt）的四个角：左上、右上、右下、左下。
    pub quad: [(f32, f32); 4],
}

impl OcrLayerLine {
    fn usable(&self) -> bool {
        !self.text.trim().is_empty()
            && self
                .quad
                .iter()
                .all(|(x, y)| x.is_finite() && y.is_finite())
    }
}

impl OcrLayer {
    /// 有没有能写的行（文字不全是空白、坐标都是有限数）。
    pub fn has_text(&self) -> bool {
        self.lines.iter().any(OcrLayerLine::usable)
    }
}

/// 写文字层失败。
#[derive(Debug, thiserror::Error)]
pub enum LayerError {
    #[error(transparent)]
    Pdfium(#[from] pdfium_sys::Error),
    /// 说明可以直接给用户看。
    #[error("{0}")]
    Invalid(String),
}

/// 对象是不是 MagPDF 写的 OCR 文字层。
pub fn is_ocr_layer(object: &PageObject<'_>) -> bool {
    object.mark_string(MARK, "Role").as_deref() == Some(ROLE)
}

/// 生成一页的文字层（还没插进页面）。
pub(crate) fn build(
    page: &Page<'_>,
    geometry: PageGeometry,
    layer: &OcrLayer,
) -> Result<DetachedObject, LayerError> {
    let lines: Vec<&OcrLayerLine> = layer.lines.iter().filter(|l| l.usable()).collect();
    if lines.is_empty() {
        return Err(LayerError::Invalid("这一页没有识别出文字".to_owned()));
    }
    let bounds = geometry
        .bounds
        .ok_or_else(|| LayerError::Invalid("这一页没有可见区域".to_owned()))?;
    let to_user = geometry
        .display_matrix()
        .and_then(Matrix::inverse)
        .ok_or_else(|| LayerError::Invalid("这一页没有可见区域".to_owned()))?;
    // Form 的局部坐标是页面用户空间平移到可见区域的左下角。
    let local = |(x, y): (f32, f32)| {
        let (u, v) = to_user.apply(x, y);
        (u - bounds.left, v - bounds.bottom)
    };
    let width = bounds.right - bounds.left;
    let height = bounds.top - bounds.bottom;
    let (form, _) =
        page.document()
            .create_measured_form(|form_page| -> Result<(f32, f32), LayerError> {
                let texts: Vec<&str> = lines.iter().map(|l| l.text.trim()).collect();
                // 黑体中西文都有，看不见的字用哪份字体无所谓，统一用它，只要覆盖得了。
                let shared = shared_font_for_lines(form_page.document(), &texts, Family::Hei)
                    .map_err(|error| {
                        LayerError::Invalid(match error {
                            ComposeError::NoFont { .. } => error.to_string(),
                            ComposeError::Failed(reason) => {
                                format!("识别出的文字写不进字体：{reason}")
                            }
                        })
                    })?;
                for (line, composed) in lines.iter().zip(&shared.lines) {
                    if composed.charcodes.is_empty() || composed.em_width <= 0.0 {
                        continue;
                    }
                    let [top_left, top_right, bottom_right, bottom_left] = line.quad.map(local);
                    let mid = |a: (f32, f32), b: (f32, f32)| ((a.0 + b.0) * 0.5, (a.1 + b.1) * 0.5);
                    let (left, right) = (mid(top_left, bottom_left), mid(top_right, bottom_right));
                    let (top, bottom) = (mid(top_left, top_right), mid(bottom_left, bottom_right));
                    let along = (right.0 - left.0, right.1 - left.1);
                    let up = (top.0 - bottom.0, top.1 - bottom.1);
                    let (w, h) = (along.0.hypot(along.1), up.0.hypot(up.1));
                    if w < MIN_SIDE || h < MIN_SIDE {
                        continue;
                    }
                    let size = h * SIZE_OF_HEIGHT;
                    let stretch = w / (composed.em_width * size);
                    let matrix = Matrix {
                        a: along.0 / w * stretch,
                        b: along.1 / w * stretch,
                        c: up.0 / h,
                        d: up.1 / h,
                        e: bottom_left.0 + up.0 * BASELINE_OF_HEIGHT,
                        f: bottom_left.1 + up.1 * BASELINE_OF_HEIGHT,
                    };
                    let object = PageObject::new_text(form_page, &shared.font, size, matrix)?;
                    let mut object = DetachedObject::adopt(object);
                    let live = object.as_object();
                    if !live.set_charcodes(&composed.charcodes) {
                        return Err(LayerError::Pdfium(pdfium_sys::Error::PageObject));
                    }
                    live.set_text_render_mode(TextRenderMode::Invisible)?;
                    live.set_fill_color(Rgba {
                        r: 0,
                        g: 0,
                        b: 0,
                        a: 255,
                    })?;
                    form_page.attach(&mut object, form_page.object_count())?;
                }
                Ok((width, height))
            })?;
    let object = form.as_object();
    object.set_matrix(Matrix::translation(bounds.left, bounds.bottom))?;
    object.add_string_mark(
        page.document(),
        MARK,
        &[
            ("Role", ROLE),
            ("Engine", layer.engine.as_str()),
            ("Lang", layer.lang.as_str()),
        ],
    )?;
    Ok(form)
}
