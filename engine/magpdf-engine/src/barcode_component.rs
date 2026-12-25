//! 交给 Zint 编码的几种条码（《组件参数定义》4.6、4.7）：GS1-128、Code 39、EAN-13、UPC-A、ITF-14、
//! Data Matrix、PDF417。编码在 [`magpdf_components::barcode`]。
//!
//! 生成一个矢量 Form：底下一块白色（整个符号连静区），条（二维码是模块）合成一个填充路径，可读文字用标准字体
//! Helvetica（不嵌入），位置按 Zint 给的，宽度按 Helvetica 量过再对齐。模块尺寸按打印机分辨率取整到整数个点。
//!
//! 原型的限制：可读文字不是 OCR-B（《组件参数定义》第 7 节 C1 还没定）；静区固定是码制要求的最小值；条是黑色，
//! 没有颜色参数；生成时不回读（选中时由 `barcode.read` 回读），生成结果另用 `tests/prototypes/components/` 里的脚本
//! 核对。

use magpdf_components::barcode::{self, Align, Drawing, Symbology};
use pdfium_sys::{DetachedObject, Matrix, Page, PageObject, Rgba};

use crate::component::{
    BuildError, ComponentProblem, ComponentSpec, MODULE, code128_bars, rect_subpath,
};
use crate::text_block::make_line;

const BLACK: Rgba = Rgba {
    r: 0,
    g: 0,
    b: 0,
    a: 255,
};
const WHITE: Rgba = Rgba {
    r: 255,
    g: 255,
    b: 255,
    a: 255,
};

/// 按参数编码 `content`（占位符已经换好）。编不出来时说明报在内容上。
pub(crate) fn draw(
    spec: &ComponentSpec,
    symbology: Symbology,
    content: &str,
) -> Result<Drawing, ComponentProblem> {
    barcode::draw_component(symbology, content, |key| spec.param_value(key)).map_err(|error| {
        ComponentProblem {
            key: "content",
            message: error.0,
        }
    })
}

/// 生成 Form，左上角放在 `(left, top)`。返回 Form 和它的高（改参数时保留左上角用）。
pub(crate) fn build(
    page: &Page<'_>,
    spec: &ComponentSpec,
    symbology: Symbology,
    content: &str,
    left: f32,
    top: f32,
) -> Result<(DetachedObject, f32), BuildError> {
    let drawing = draw(spec, symbology, content).map_err(BuildError::Parameter)?;
    let (form, (_, height)) = page
        .document()
        .create_measured_form(|block| paint(block, &drawing))?;
    form.as_object()
        .set_matrix(Matrix::translation(left, top - height))?;
    Ok((form, height))
}

/// Code 128 下面带可读文字时（组件参数 `showText`）的字号、基线在条底下面多远：和 GS1-128 在同样的模块宽时
/// 一样（Zint 给的，测试核对）。
const CODE128_TEXT_SIZE: f32 = 7.0 * MODULE;
const CODE128_BASELINE: f32 = 6.672_203 * MODULE;
/// 条下面留给字的高度：基线下面再留 0.25 个字号，装得下 Helvetica 的下伸部。
const CODE128_BELOW: f32 = CODE128_BASELINE + CODE128_TEXT_SIZE * 0.25;

/// 带可读文字的 Code 128：条和不带字时一样，下面居中一行内容（Helvetica），合成一个 Form。左上角是条的左上角。
/// 不垫白底、不留静区，和不带字时一样。
pub(crate) fn build_code128(
    page: &Page<'_>,
    modules: &[u8],
    content: &str,
    bar_height: f32,
    left: f32,
    top: f32,
) -> Result<DetachedObject, BuildError> {
    let width = modules.iter().map(|&w| f32::from(w)).sum::<f32>() * MODULE;
    let height = bar_height + CODE128_BELOW;
    let (form, _) = page.document().create_measured_form(|block| {
        let mut bars = code128_bars(modules, 0.0, CODE128_BELOW, height)?;
        block.attach(&mut bars, block.object_count())?;
        // 一个字符在条上占 11 个模块（数字对是两个数字占 11 个），比 7 号字宽，字不会比条宽
        let mut text = make_line(block, content, CODE128_TEXT_SIZE)?;
        let bounds = text
            .as_object()
            .bounds()
            .ok_or(pdfium_sys::Error::PageObject)?;
        text.as_object().set_matrix(Matrix::translation(
            (width - bounds.width()) / 2.0 - bounds.left,
            height - bar_height - CODE128_BASELINE,
        ))?;
        text.as_object().set_fill_color(BLACK)?;
        block.attach(&mut text, block.object_count())?;
        Ok::<_, BuildError>((width, height))
    })?;
    form.as_object()
        .set_matrix(Matrix::translation(left, top - height))?;
    Ok(form)
}

/// 在临时页上画：Zint 的坐标 y 向下，这里翻成 PDF 的 y 向上。
fn paint(page: &Page<'_>, drawing: &Drawing) -> Result<(f32, f32), BuildError> {
    let (width, height) = (drawing.width.max(1.0), drawing.height.max(1.0));
    let mut background =
        DetachedObject::adopt(PageObject::new_path(0.0, 0.0).ok_or(pdfium_sys::Error::PageObject)?);
    rect_subpath(&background.as_object(), 0.0, 0.0, width, height)?;
    background.as_object().set_path_fill(true, false)?;
    background.as_object().set_fill_color(WHITE)?;
    page.attach(&mut background, page.object_count())?;

    let mut bars =
        DetachedObject::adopt(PageObject::new_path(0.0, 0.0).ok_or(pdfium_sys::Error::PageObject)?);
    let path = bars.as_object();
    for bar in &drawing.bars {
        let bottom = height - bar.y - bar.height;
        rect_subpath(&path, bar.x, bottom, bar.x + bar.width, bottom + bar.height)?;
    }
    path.set_path_fill(true, false)?;
    path.set_fill_color(BLACK)?;
    page.attach(&mut bars, page.object_count())?;

    for label in &drawing.labels {
        let mut text = make_line(page, &label.text, label.size)?;
        let bounds = text
            .as_object()
            .bounds()
            .ok_or(pdfium_sys::Error::PageObject)?;
        let start = match label.align {
            Align::Centre => label.x - bounds.width() / 2.0,
            Align::Left => label.x,
            Align::Right => label.x - bounds.width(),
        };
        text.as_object().set_matrix(Matrix::translation(
            start - bounds.left,
            height - label.baseline,
        ))?;
        text.as_object().set_fill_color(BLACK)?;
        page.attach(&mut text, page.object_count())?;
    }
    Ok((width, height))
}

#[cfg(test)]
mod tests {
    use magpdf_components::barcode::{Settings, Symbology, draw};

    use super::{CODE128_BASELINE, CODE128_TEXT_SIZE, MODULE};

    /// Code 128 的可读文字和 GS1-128 在同样的模块宽时一样：字号、基线离条底多远。
    #[test]
    fn code128_text_is_laid_out_like_gs1_128() {
        let height = 36.0;
        let drawing = draw(Symbology::Gs1128, &Settings::new("(10)A", MODULE, height)).unwrap();
        let label = &drawing.labels[0];
        assert!((label.size - CODE128_TEXT_SIZE).abs() < 1e-3, "{label:?}");
        assert!(
            (label.baseline - height - CODE128_BASELINE).abs() < 1e-3,
            "{label:?}"
        );
    }
}
