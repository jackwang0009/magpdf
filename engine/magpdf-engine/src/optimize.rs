//! 优化保存（方案 9.1）：在完整重写出来的一份上做无损优化（[`magpdf_content::rewrite::optimize`]），再用 PDFium
//! 自己比一遍，画面有一点不同就不用。任务进程和 `magpdf-cli optimize` 都走这里。
//!
//! - 优化出来不比原样小：用原样那一份。
//! - 自检：优化出来的重新打开，页数、每页尺寸和原样一样，每一页按 72 dpi（带批注）画出来逐像素一样。不过就用
//!   原样那一份，并说明（[`OptimizedCopy::fallback`]）。

use std::sync::Arc;

use magpdf_content::PdfDocument;
use magpdf_content::rewrite::{OptimizeError, OptimizeStats, OptimizedDocument, optimize};
use pdfium_sys::{
    Bitmap, Document, Library, Page, PageSurface, PixelRect, RenderFlags, render_rect,
};

/// 自检时一条最多画多少像素：A0 一页按 72 dpi 是 800 万像素，分两条画。
const STRIP_PIXELS: u32 = 4_000_000;

const WHITE: u32 = 0xFFFF_FFFF;

/// 优化好、要写出去的一份。
#[derive(Debug)]
pub struct OptimizedCopy {
    /// 要写出去的字节：优化过的，或者原样的那一份。
    pub bytes: Arc<Vec<u8>>,
    pub pages: u32,
    /// 自检没通过，用的是没优化的版本。
    pub fallback: bool,
    /// 优化出来的大小：不比原样小、没用上时也给。
    pub optimized: usize,
    pub stats: OptimizeStats,
}

#[derive(Debug, thiserror::Error)]
pub enum OptimizeCopyError {
    #[error("已签名的文档不能优化保存：重写会让签名失效")]
    Signed,
    #[error("要优化的文件打不开：{0}")]
    Pdfium(#[from] pdfium_sys::Error),
    #[error("要优化的文件读不了：{0}")]
    Read(#[from] magpdf_content::Error),
    #[error("优化没做成：{0}")]
    Optimize(#[from] OptimizeError),
}

/// 在 `full`（完整重写出来的字节）上做无损优化并自检，见本模块开头。`progress(比完几页, 一共几页)`。
pub fn optimize_copy(
    lib: &Library,
    full: Arc<Vec<u8>>,
    progress: impl FnMut(u32, u32),
) -> Result<OptimizedCopy, OptimizeCopyError> {
    optimize_with(lib, full, optimize, progress)
}

/// 同 [`optimize_copy`]，优化那一步是 `run`（测试时换成会改画面的）。
fn optimize_with(
    lib: &Library,
    full: Arc<Vec<u8>>,
    run: impl FnOnce(&PdfDocument) -> Result<OptimizedDocument, OptimizeError>,
    mut progress: impl FnMut(u32, u32),
) -> Result<OptimizedCopy, OptimizeCopyError> {
    let original = Document::load_shared(lib, Arc::clone(&full), None)?;
    if original.signature_count() > 0 {
        return Err(OptimizeCopyError::Signed);
    }
    let pages = u32::try_from(original.page_count()).unwrap_or(u32::MAX);
    let OptimizedDocument { bytes, stats } = run(&PdfDocument::load_shared(Arc::clone(&full))?)?;
    let mut copy = OptimizedCopy {
        bytes: full,
        pages,
        fallback: false,
        optimized: bytes.len(),
        stats,
    };
    if bytes.len() >= copy.bytes.len() {
        progress(pages, pages);
        return Ok(copy);
    }
    let bytes = Arc::new(bytes);
    let same = Document::load_shared(lib, Arc::clone(&bytes), None)
        .is_ok_and(|after| looks_the_same(&original, &after, |done| progress(done, pages)));
    if same {
        copy.bytes = bytes;
    } else {
        tracing::warn!("优化的结果和原样画出来不一样，用没优化的版本");
        copy.fallback = true;
    }
    Ok(copy)
}

/// 页数、每页尺寸一样，每一页画出来逐像素一样。`progress(比完几页)`。
fn looks_the_same(a: &Document<'_>, b: &Document<'_>, mut progress: impl FnMut(u32)) -> bool {
    a.page_count() == b.page_count()
        && (0..a.page_count()).all(|index| {
            let same = same_page(a, b, index);
            if same {
                progress(u32::try_from(index + 1).unwrap_or(u32::MAX));
            }
            same
        })
}

/// 第 `index` 页尺寸一样，按 72 dpi 带批注画出来逐像素一样。大页分条画，内存不跟着页面大小涨。画不出来算不一样。
fn same_page(a: &Document<'_>, b: &Document<'_>, index: usize) -> bool {
    let (Ok(size), Ok(other)) = (a.page_size(index), b.page_size(index)) else {
        return false;
    };
    if size != other {
        return false;
    }
    let (Ok(x), Ok(y)) = (a.load_page(index), b.load_page(index)) else {
        return false;
    };
    let surface = PageSurface::of_size(size.0, size.1, 1.0);
    let rows = (STRIP_PIXELS / surface.width).max(1);
    (0..surface.height).step_by(rows as usize).all(|top| {
        let rect = PixelRect {
            x: 0,
            y: top,
            width: surface.width,
            height: rows.min(surface.height - top),
        };
        let draw = |page: &Page<'_>| render_rect(page, surface, rect, RenderFlags::ANNOT, WHITE);
        matches!((draw(&x), draw(&y)), (Ok(a), Ok(b)) if same_pixels(&a, &b))
    })
}

fn same_pixels(a: &Bitmap, b: &Bitmap) -> bool {
    a.width() == b.width()
        && a.height() == b.height()
        && (0..a.height()).all(|y| a.row(y) == b.row(y))
}

#[cfg(test)]
mod tests {
    use pdfium_sys::RenderOptions;

    use super::*;
    use crate::component::{ComponentKind, ComponentSpec};
    use crate::edit::Session;
    use crate::overlay::{self, Base, BaseCut};

    /// 按对象（从 1 号起，1 号是目录）拼一份经典交叉引用表的 PDF。
    fn pdf(objects: &[Vec<u8>]) -> Vec<u8> {
        let mut out = b"%PDF-1.7\n".to_vec();
        let mut offsets = Vec::new();
        for (index, body) in objects.iter().enumerate() {
            offsets.push(out.len());
            out.extend_from_slice(format!("{} 0 obj\n", index + 1).as_bytes());
            out.extend_from_slice(body);
            out.extend_from_slice(b"\nendobj\n");
        }
        let xref = out.len();
        let size = objects.len() + 1;
        out.extend_from_slice(format!("xref\n0 {size}\n0000000000 65535 f \n").as_bytes());
        for offset in offsets {
            out.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes());
        }
        out.extend_from_slice(
            format!("trailer\n<< /Size {size} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n")
                .as_bytes(),
        );
        out
    }

    fn stream(dict: &str, data: &[u8]) -> Vec<u8> {
        let mut out = format!("<< {dict} /Length {} >>\nstream\n", data.len()).into_bytes();
        out.extend_from_slice(data);
        out.extend_from_slice(b"\nendstream");
        out
    }

    /// 一页上摆三张一样的图（没压缩的彩色渐变），下面一行字母形状的路径。
    fn three_images() -> Vec<u8> {
        let pixels: Vec<u8> = (0..128u32 * 128)
            .flat_map(|i| [(i % 251) as u8, (i / 128) as u8, (i % 13 * 19) as u8])
            .collect();
        let image = stream(
            "/Type /XObject /Subtype /Image /Width 128 /Height 128 /ColorSpace /DeviceRGB \
             /BitsPerComponent 8",
            &pixels,
        );
        let content = b"q 90 0 0 90 10 100 cm /A Do Q q 90 0 0 90 105 100 cm /B Do Q \
                        q 90 0 0 90 200 100 cm /C Do Q 20 20 m 280 40 l 150 80 l h f";
        pdf(&[
            b"<< /Type /Catalog /Pages 2 0 R >>".to_vec(),
            b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_vec(),
            b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R \
              /Resources << /XObject << /A 5 0 R /B 6 0 R /C 7 0 R >> >> >>"
                .to_vec(),
            stream("", content),
            image.clone(),
            image.clone(),
            image,
        ])
    }

    /// 和界面上一样：打开、完整重写一遍。
    fn full(lib: &Library, raw: Vec<u8>) -> Arc<Vec<u8>> {
        let doc = Document::load_bytes(lib, raw, None).unwrap();
        Session::from_document(lib, doc).save_full().unwrap().bytes
    }

    fn render(lib: &Library, bytes: &Arc<Vec<u8>>, flags: RenderFlags) -> Vec<Bitmap> {
        let doc = Document::load_shared(lib, Arc::clone(bytes), None).unwrap();
        (0..doc.page_count())
            .map(|i| {
                doc.load_page(i)
                    .unwrap()
                    .render(RenderOptions::default().with_flags(flags))
                    .unwrap()
            })
            .collect()
    }

    fn assert_same_pictures(lib: &Library, a: &Arc<Vec<u8>>, b: &Arc<Vec<u8>>) {
        for flags in [
            RenderFlags::ANNOT,
            RenderFlags::ANNOT.union(RenderFlags::PRINTING),
        ] {
            let (a, b) = (render(lib, a, flags), render(lib, b, flags));
            assert_eq!(a.len(), b.len());
            assert!(a.iter().zip(&b).all(|(a, b)| same_pixels(a, b)));
        }
    }

    #[test]
    fn repeated_images_are_kept_once_and_the_pages_look_the_same() {
        let _guard = crate::pdfium_lock::lock();
        let lib = Library::init().expect("PDFium");
        let full = full(&lib, three_images());
        let mut seen = Vec::new();
        let copy = optimize_copy(&lib, Arc::clone(&full), |done, total| {
            seen.push((done, total))
        })
        .unwrap();
        assert!(!copy.fallback);
        assert_eq!(copy.pages, 1);
        assert_eq!(seen, [(1, 1)]);
        assert_eq!(copy.stats.merged, 2);
        assert!(copy.bytes.len() < full.len() / 2, "{}", copy.bytes.len());
        assert_eq!(copy.optimized, copy.bytes.len());
        assert_same_pictures(&lib, &full, &copy.bytes);
    }

    /// 自检通不过（优化结果画出来不一样，这里换成一张空白页）就用原样的那一份。
    #[test]
    fn a_result_that_draws_differently_is_not_used() {
        let _guard = crate::pdfium_lock::lock();
        let lib = Library::init().expect("PDFium");
        let full = full(&lib, three_images());
        let blank = {
            let mut session = Session::create(&lib).unwrap();
            session.add_blank_page(300.0, 200.0).unwrap();
            session.save_full().unwrap().bytes.to_vec()
        };
        assert!(blank.len() < full.len());
        let copy = optimize_with(
            &lib,
            Arc::clone(&full),
            |doc| {
                let mut result = optimize(doc)?;
                result.bytes = blank.clone();
                Ok(result)
            },
            |_, _| {},
        )
        .unwrap();
        assert!(copy.fallback);
        assert_eq!(copy.bytes, full);
        assert_eq!(copy.optimized, blank.len());
    }

    #[test]
    fn a_result_that_is_not_smaller_is_not_used() {
        let _guard = crate::pdfium_lock::lock();
        let lib = Library::init().expect("PDFium");
        let full = full(&lib, three_images());
        let larger = vec![b' '; full.len()];
        let copy = optimize_with(
            &lib,
            Arc::clone(&full),
            |doc| {
                let mut result = optimize(doc)?;
                result.bytes = larger.clone();
                Ok(result)
            },
            |_, _| {},
        )
        .unwrap();
        assert!(!copy.fallback, "没用上是因为不小，不是自检没过");
        assert_eq!(copy.bytes, full);
    }

    #[test]
    fn signed_documents_are_refused() {
        let _guard = crate::pdfium_lock::lock();
        let lib = Library::init().expect("PDFium");
        let signed = pdf(&[
            b"<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [4 0 R] /SigFlags 3 >> >>"
                .to_vec(),
            b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_vec(),
            b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Annots [4 0 R] >>".to_vec(),
            b"<< /FT /Sig /T (Signature1) /Type /Annot /Subtype /Widget /Rect [0 0 0 0] /P 3 0 R \
              /V 5 0 R >>"
                .to_vec(),
            b"<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /adbe.pkcs7.detached \
              /ByteRange [0 0 0 0] /Contents <00> >>"
                .to_vec(),
        ]);
        assert!(matches!(
            optimize_copy(&lib, Arc::new(signed), |_, _| {}),
            Err(OptimizeCopyError::Signed)
        ));
    }

    /// 组件的参数、套打底图的“只显示不打印”图层优化之后都还在。
    #[test]
    fn components_and_the_backdrop_layer_survive() {
        let _guard = crate::pdfium_lock::lock();
        let lib = Library::init().expect("PDFium");
        let base = Base::open(&lib, three_images()).unwrap();
        let preview = base.preview(0, 100).unwrap();
        let cut = BaseCut {
            page: 0,
            crop: [0.0, 0.0, preview.page_width, preview.page_height],
            scale: 1.0,
        };
        let made = overlay::create(&lib, &base, &cut).unwrap();
        let spec = ComponentSpec {
            kind: ComponentKind::Code128,
            content: "KEEP-ME-123".to_owned(),
            size: 30.0,
            ec_level: None,
            color: None,
            border: None,
            date_format: None,
            checkbox: None,
            extra: Default::default(),
        };
        let mut session =
            Session::from_document(&lib, Document::load_bytes(&lib, made, None).unwrap());
        session.place_component(0, &spec, (20.0, 60.0)).unwrap();
        let full = session.save_full().unwrap().bytes;

        let copy = optimize_copy(&lib, Arc::clone(&full), |_, _| {}).unwrap();
        assert!(!copy.fallback);
        assert!(copy.bytes.len() < full.len());
        // 屏幕上、打印时（底图不出）都和优化前一样
        assert_same_pictures(&lib, &full, &copy.bytes);
        let reopened = Document::load_shared(&lib, Arc::clone(&copy.bytes), None).unwrap();
        let mut again = Session::from_document(&lib, reopened);
        let components: Vec<_> = again
            .objects(0)
            .unwrap()
            .into_iter()
            .filter_map(|object| object.component)
            .collect();
        assert_eq!(components, [spec]);
        let screen = render(&lib, &copy.bytes, RenderFlags::ANNOT);
        let print = render(
            &lib,
            &copy.bytes,
            RenderFlags::ANNOT.union(RenderFlags::PRINTING),
        );
        assert!(!same_pixels(&screen[0], &print[0]), "底图仍然只显示不打印");
    }
}
