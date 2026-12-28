//! 组件放下去是什么样、占多大（`comp.preview`）：从组件面板往页面上拖时画在鼠标底下的那张图。
//!
//! 和放置走同一套：[`ComponentSpec::validate`] 以后用 [`ComponentSpec::build`] 生成（和
//! [`crate::edit::Session::place_component`] 一样），包围盒照 `obj.list` 的取法（[`listed_bounds`]）。只在一份临时文档的
//! 空白页上做，做完就扔，碰不到任何打开着的文档。临时页没有转过；放到转过的页上时组件会转正
//! （[`crate::component::upright_turn`]），显示出来的样子和大小不变，所以同一份结果哪一页都适用。

use magpdf_ipc::messages::{
    COMP_PREVIEW_MAX_PIXELS, COMP_PREVIEW_MAX_SCALE, COMP_PREVIEW_MIN_SCALE,
};
use pdfium_sys::{Bitmap, Document, Library, Matrix, Page, Rect, RenderFlags, render_with_matrix};

use crate::component::ComponentSpec;
use crate::edit::{EditError, Result, listed_bounds};

/// 全透明的底色（`0xAARRGGBB`）：这样画出来的位图是没有预乘的 BGRA。
const TRANSPARENT: u32 = 0;

/// 组件放下去的样子。坐标是页面显示出来的方向（y 向下、pt）：组件放在 `at` 时，占的是从 `at + (left, top)` 开始、
/// 宽 `width`、高 `height` 的一块。
#[derive(Debug)]
pub struct ComponentPreview {
    pub left: f32,
    pub top: f32,
    pub width: f32,
    pub height: f32,
    /// 正好盖住这一块的图：BGRA、没有预乘，没画到的地方是透明的。
    pub bitmap: Bitmap,
}

/// 生成 `spec` 描述的组件，画成透明底的图。`scale` 是每 pt 几个像素（[`COMP_PREVIEW_MIN_SCALE`] 到
/// [`COMP_PREVIEW_MAX_SCALE`]），图的长边超过 [`COMP_PREVIEW_MAX_PIXELS`] 时按比例少画一些。参数不合法、生成不出来
/// 时报的错和 [`crate::edit::Session::place_component`] 一样。
pub fn preview_component(
    lib: &Library,
    spec: &ComponentSpec,
    scale: f32,
) -> Result<ComponentPreview> {
    // 不是数（NaN）、无穷大也在范围外
    if !(COMP_PREVIEW_MIN_SCALE..=COMP_PREVIEW_MAX_SCALE).contains(&scale) {
        return Err(EditError::Argument(format!(
            "预览的缩放要在 {COMP_PREVIEW_MIN_SCALE} 到 {COMP_PREVIEW_MAX_SCALE} 之间"
        )));
    }
    spec.validate().map_err(EditError::Component)?;
    let doc = Document::create(lib)?;
    // 页面先随便给个大小，量出包围盒以后改成正好盖住组件
    let page = doc.add_blank_page(0, 100.0, 100.0)?;
    // 锚点放在原点：放在哪一点样子都一样，只差平移
    let mut object = spec.build(&page, 0.0, 0.0)?;
    page.attach(&mut object, 0)?;
    page.generate_content()?;
    let bounds = listed_bounds(&page, 0).ok_or(pdfium_sys::Error::PageObject)?;
    // 页面盖住组件、四周留 1 pt（不会出现宽或高是 0 的页面）
    page.set_media_box(Rect {
        left: bounds.left - 1.0,
        bottom: bounds.bottom - 1.0,
        right: bounds.right + 1.0,
        top: bounds.top + 1.0,
    });
    Ok(ComponentPreview {
        left: bounds.left,
        // 锚点在原点、显示方向 y 向下：上边离锚点是 -top。写成 0 减是为了不出现负零
        top: 0.0 - bounds.top,
        width: bounds.width(),
        height: bounds.height(),
        bitmap: draw(&page, bounds, scale)?,
    })
}

/// 把没转过的页面上 `bounds`（PDF 用户空间）这一块画成正好盖住它的透明底位图。
fn draw(page: &Page<'_>, bounds: Rect, scale: f32) -> Result<Bitmap> {
    let (width, height) = (bounds.width().max(0.0), bounds.height().max(0.0));
    // 长边超过上限时按比例少画；长边是 0 时上限那一项是无穷大，按要的缩放
    let scale = scale.min(COMP_PREVIEW_MAX_PIXELS as f32 / width.max(height));
    let pixels = |side: f32| {
        (side * scale)
            .round()
            .clamp(1.0, COMP_PREVIEW_MAX_PIXELS as f32) as u32
    };
    let (w, h) = (pixels(width), pixels(height));
    // 横竖各按取整后的像素数铺满，图和这一块严丝合缝
    let per_pt = |count: u32, side: f32| {
        if side > 0.0 {
            count as f32 / side
        } else {
            scale
        }
    };
    let (sx, sy) = (per_pt(w, width), per_pt(h, height));
    // 页面显示坐标（左上角原点、y 向下）里这一块的左上角挪到位图的 (0, 0)
    let page_box = page.bounding_box().ok_or(pdfium_sys::Error::PageObject)?;
    let matrix = Matrix {
        a: sx,
        b: 0.0,
        c: 0.0,
        d: sy,
        e: -(bounds.left - page_box.left) * sx,
        f: -(page_box.top - bounds.top) * sy,
    };
    Ok(render_with_matrix(
        page,
        w,
        h,
        matrix,
        RenderFlags::NONE,
        TRANSPARENT,
    )?)
}

#[cfg(test)]
mod tests;
