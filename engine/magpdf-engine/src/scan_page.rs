//! 认出扫描页（方案 6.1）：图像盖住页面的大部分面积，页面上又没有看得见的文字。
//!
//! 已经带看不见的文字层的（别的软件 OCR 过，或者 MagPDF 写的 OCR 文字层）也算扫描页，单独列出来：
//! 后台自动识别跳过它，直接用已有的文字层；用户要重新识别就手动识别。

use pdfium_sys::{Matrix, ObjectKind, Page, PageObject, Rect, TextRenderMode};

use crate::overlay::is_backdrop;

/// 图像加起来盖住可见区域的这么大比例以上，才算“盖住大部分面积”。分条扫描的页（一页由几张横条图像
/// 拼成）按面积加起来算。
pub(crate) const COVERAGE: f32 = 0.6;
/// Form XObject 嵌套超过这么多层就不再往里看。
const MAX_DEPTH: usize = 8;

/// 一页是不是扫描页。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PageKind {
    /// 普通页面：有看得见的文字，或者图像没有盖住大半页。
    Regular,
    /// 扫描页，没有文字层：要识别了才能搜索、复制。
    Scan,
    /// 扫描页，已经有看不见的文字层。
    ScanWithText,
}

#[derive(Default)]
struct Tally {
    /// 图像落在可见区域里的面积之和
    image_area: f32,
    invisible_text: bool,
}

/// 按页面上的对象判断这一页是不是扫描页。Form XObject 里的对象也算（有的扫描软件把整页图像包在 Form 里，
/// MagPDF 的 OCR 文字层也是一个 Form）。
pub fn classify(page: &Page<'_>) -> PageKind {
    let Some(page_box) = page.bounding_box() else {
        return PageKind::Regular;
    };
    let area = page_box.width() * page_box.height();
    // NaN 也算不合法
    if area.is_nan() || area <= 0.0 {
        return PageKind::Regular;
    }
    let mut tally = Tally::default();
    for z in 0..page.object_count() {
        let Some(object) = page.object(z) else {
            continue;
        };
        // 套打底图是拿来对位置的空白单据，不当扫描页去识别
        if is_backdrop(&object) || visit(&object, None, page_box, &mut tally, 0).is_err() {
            return PageKind::Regular;
        }
    }
    if tally.image_area < COVERAGE * area {
        PageKind::Regular
    } else if tally.invisible_text {
        PageKind::ScanWithText
    } else {
        PageKind::Scan
    }
}

/// 遇到看得见的文字就返回 `Err`：这一页肯定不是扫描页，不用再往下看。
/// `outer` 是外面各层 Form 的矩阵合起来（Form 里的对象，包围盒是 Form 自己的坐标）。
fn visit(
    object: &PageObject<'_>,
    outer: Option<Matrix>,
    page_box: Rect,
    tally: &mut Tally,
    depth: usize,
) -> Result<(), ()> {
    match object.kind() {
        ObjectKind::Text => {
            if !text_is_invisible(object) {
                return Err(());
            }
            tally.invisible_text = true;
        }
        ObjectKind::Image => {
            if let Some(bounds) = object.bounds() {
                let bounds = outer.map_or(bounds, |matrix| transform_rect(matrix, bounds));
                tally.image_area += overlap(bounds, page_box);
            }
        }
        ObjectKind::Form if depth < MAX_DEPTH => {
            let Some(matrix) = object.matrix() else {
                return Ok(());
            };
            let inner = outer.map_or(matrix, |outer| concat(outer, matrix));
            for child in object.form_objects() {
                visit(&child, Some(inner), page_box, tally, depth + 1)?;
            }
        }
        _ => {}
    }
    Ok(())
}

/// `Tr 3`（或 `Tr 7`）的文字，或者填充、描边都完全透明的文字：OCR 软件的文字层就是这两种写法。
pub(crate) fn text_is_invisible(object: &PageObject<'_>) -> bool {
    if object
        .text_render_mode()
        .is_some_and(TextRenderMode::is_invisible)
    {
        return true;
    }
    let fill = object.fill_color();
    let stroke = object.stroke_color();
    (fill.is_some() || stroke.is_some())
        && fill.is_none_or(|c| c.a == 0)
        && stroke.is_none_or(|c| c.a == 0)
}

/// 先做 `inner` 再做 `outer`。
pub(crate) fn concat(outer: Matrix, inner: Matrix) -> Matrix {
    Matrix {
        a: inner.a * outer.a + inner.b * outer.c,
        b: inner.a * outer.b + inner.b * outer.d,
        c: inner.c * outer.a + inner.d * outer.c,
        d: inner.c * outer.b + inner.d * outer.d,
        e: inner.e * outer.a + inner.f * outer.c + outer.e,
        f: inner.e * outer.b + inner.f * outer.d + outer.f,
    }
}

/// `rect` 的四个角经 `matrix` 变过去之后的外接矩形。
pub(crate) fn transform_rect(matrix: Matrix, rect: Rect) -> Rect {
    let corners = [
        matrix.apply(rect.left, rect.bottom),
        matrix.apply(rect.right, rect.bottom),
        matrix.apply(rect.right, rect.top),
        matrix.apply(rect.left, rect.top),
    ];
    let xs = corners.map(|(x, _)| x);
    let ys = corners.map(|(_, y)| y);
    Rect {
        left: xs.into_iter().fold(f32::INFINITY, f32::min),
        right: xs.into_iter().fold(f32::NEG_INFINITY, f32::max),
        bottom: ys.into_iter().fold(f32::INFINITY, f32::min),
        top: ys.into_iter().fold(f32::NEG_INFINITY, f32::max),
    }
}

pub(crate) fn overlap(a: Rect, b: Rect) -> f32 {
    let width = a.right.min(b.right) - a.left.max(b.left);
    let height = a.top.min(b.top) - a.bottom.max(b.bottom);
    if width > 0.0 && height > 0.0 {
        width * height
    } else {
        0.0
    }
}

#[cfg(test)]
mod tests {
    use pdfium_sys::{Document, Library, LoadedFont, Matrix, Page, PageObject, TextRenderMode};

    use super::{PageKind, classify, concat};

    /// 一张 `w×h` pt 的灰色图像，左下角在 `(x, y)`。
    fn add_image(page: &Page<'_>, x: f32, y: f32, w: f32, h: f32) {
        let mut pixels = vec![200_u8; 4 * 4 * 4];
        let mut image = page.image_from_bgra(4, 4, &mut pixels).expect("图像");
        image
            .as_object()
            .set_matrix(Matrix {
                a: w,
                b: 0.0,
                c: 0.0,
                d: h,
                e: x,
                f: y,
            })
            .unwrap();
        let index = page.object_count();
        page.attach(&mut image, index).unwrap();
    }

    fn add_text(doc: &Document<'_>, page: &Page<'_>, text: &str, mode: TextRenderMode) {
        let font = LoadedFont::load_standard(doc, "Helvetica").expect("字体");
        let object =
            PageObject::new_text(page, &font, 12.0, Matrix::translation(20.0, 20.0)).unwrap();
        object.set_text(text).unwrap();
        object.set_text_render_mode(mode).unwrap();
        let index = page.object_count();
        page.insert_object_at(object, index).unwrap();
    }

    fn with_page(f: impl FnOnce(&Document<'_>, &Page<'_>)) {
        let _guard = crate::pdfium_lock::lock();
        let lib = Library::init().expect("PDFium");
        let doc = Document::create(&lib).expect("空文档");
        let page = doc.add_blank_page(0, 200.0, 300.0).expect("空白页");
        f(&doc, &page);
    }

    #[test]
    fn a_page_covered_by_an_image_without_visible_text_is_a_scan() {
        with_page(|doc, page| {
            assert_eq!(classify(page), PageKind::Regular, "空白页");
            add_image(page, 0.0, 0.0, 200.0, 300.0);
            assert_eq!(classify(page), PageKind::Scan);
            add_text(doc, page, "INVOICE", TextRenderMode::Invisible);
            assert_eq!(classify(page), PageKind::ScanWithText);
            add_text(doc, page, "Scanned by", TextRenderMode::Fill);
            assert_eq!(classify(page), PageKind::Regular, "看得见的文字");
        });
    }

    #[test]
    fn a_small_image_is_not_a_scan_but_strips_that_add_up_are() {
        with_page(|_, page| {
            add_image(page, 20.0, 20.0, 100.0, 100.0);
            assert_eq!(classify(page), PageKind::Regular);
            // 两条横条加上前面那张，超过可见区域的 60%
            add_image(page, 0.0, 150.0, 200.0, 75.0);
            assert_eq!(classify(page), PageKind::Regular);
            add_image(page, 0.0, 225.0, 200.0, 75.0);
            assert_eq!(classify(page), PageKind::Scan);
        });
    }

    #[test]
    fn an_image_wrapped_in_a_form_counts_with_the_form_matrix() {
        with_page(|doc, page| {
            // Form 里一张 100×150 的图像，Form 放大一倍：盖满整页
            let mut form = doc
                .create_form(100.0, 150.0, |inner| {
                    add_image(inner, 0.0, 0.0, 100.0, 150.0);
                    Ok(())
                })
                .unwrap();
            form.as_object()
                .set_matrix(Matrix::scale(2.0, 2.0))
                .unwrap();
            page.attach(&mut form, 0).unwrap();
            assert_eq!(classify(page), PageKind::Scan);

            // 同样的 Form 不放大，只盖住四分之一
            let mut small = doc
                .create_form(100.0, 150.0, |inner| {
                    add_image(inner, 0.0, 0.0, 100.0, 150.0);
                    Ok(())
                })
                .unwrap();
            let other = doc.add_blank_page(1, 200.0, 300.0).unwrap();
            other.attach(&mut small, 0).unwrap();
            assert_eq!(classify(&other), PageKind::Regular);
        });
    }

    #[test]
    fn concat_applies_inner_first() {
        let inner = Matrix::scale(2.0, 3.0);
        let outer = Matrix::translation(10.0, 20.0);
        let both = concat(outer, inner);
        assert_eq!(both.apply(1.0, 1.0), (12.0, 23.0));
        let rotate = Matrix {
            a: 0.0,
            b: 1.0,
            c: -1.0,
            d: 0.0,
            e: 0.0,
            f: 0.0,
        };
        assert_eq!(concat(rotate, outer).apply(0.0, 0.0), (-20.0, 10.0));
    }
}
