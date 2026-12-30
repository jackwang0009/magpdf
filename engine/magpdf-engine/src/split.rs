//! 按网格拆分页面（方案 11.7，《货代业务规则》2.5）：平台导出的一页多张标签，按行列拆成每张一页。
//!
//! - 格子：页面（转过、裁过之后显示的样子）去掉四边的页边距，剩下的按列数、行数等分（[`Grid::cells`]）。
//!   拆出来的页按原来的页序，每页从上到下、从左到右。
//! - 输出页：不选标签尺寸时和格子一样大；选了的话页面就是标签尺寸，格子等比缩放到正好放得下，居中。
//! - 原内容不重新生成（方案 11.7）：每一页做成一个 Form XObject（`FPDF_NewXObjectFromPage`），这一页拆出来的
//!   几张都引用它，只存一份。先拆成和格子一样大的页（Form 用矩阵挪到这一格，格子外面的落在页外）；选了标签尺寸
//!   时再把每页做成一个小 Form 等比缩放到标签上（[`fit_to_labels`]），小 Form 的 `/BBox` 就是格子，旁边几张标签
//!   露不出来。不用页面级的剪切路径：它在内容流里单独一段，PDFium 重新生成内容流时会在对象上再写一遍，保真校验
//!   通不过。旁边的标签还在共用的 Form 里，搜索文字时搜得到。
//! - 自动检测（[`detect`]）：把页面渲染成小图，找上下左右贯穿的空白带。列数取“等分线都落在空白带里”的最大
//!   列数（最多 6），行数一样；四边的页边距按内容的范围，再让出半条空白带，每格四周留的白一样多。没找到
//!   空白带（只有一格）时不算数。
//! - 拆分在任务进程里跑（方案 3.3），读的是编辑进程写出来的这几页（`page.extract`），结果是一份新文档。

use magpdf_content::pdf::layer_carry::{self, LayerCarryError};
use magpdf_content::pdf::noprint::NoPrintError;
use magpdf_content::pdf::overlay::{OverlayLayerError, register};
use pdfium_sys::{Document, Library, Matrix, Page, RenderOptions, SaveFlags};

/// 行数、列数最多几个。
pub const MAX_CELLS: u32 = 10;
/// 一次最多拆出多少页。
pub const MAX_PAGES: usize = 10_000;
/// 自动检测最多认几列（几行）。
const MAX_DETECT: u32 = 6;

const PT_PER_MM: f32 = 72.0 / 25.4;
/// 格子、标签最小的边长。
const MIN_SIDE: f32 = 5.0 * PT_PER_MM;
/// 标签最大的边长。
const MAX_LABEL: f32 = 1000.0 * PT_PER_MM;

/// 页边距（pt），按页面显示的方向。
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct Margins {
    pub top: f32,
    pub right: f32,
    pub bottom: f32,
    pub left: f32,
}

/// 怎么拆：列数、行数、页边距，输出的标签尺寸（宽、高，pt；`None` 时和格子一样大）。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Grid {
    pub cols: u32,
    pub rows: u32,
    pub margins: Margins,
    pub label: Option<(f32, f32)>,
}

/// 一格，在页面的显示坐标里（左上角为原点，y 向下，pt）。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Cell {
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
}

#[derive(Debug, thiserror::Error)]
pub enum SplitError {
    /// 参数不对，说明可以直接给用户看。
    #[error("{0}")]
    Invalid(String),
    #[error(transparent)]
    Pdfium(#[from] pdfium_sys::Error),
    /// 套打底图的图层没能登记进结果（[`register`]），说明是给开发看的。
    #[error("套打图层写不进文件：{0}")]
    Layers(#[from] OverlayLayerError),
    /// 原文档的图层设置没能带进结果（[`layer_carry`]）。
    #[error("原文件的图层设置带不进结果：{0}")]
    Carry(#[from] LayerCarryError),
    /// 设为不打印的内容没能包进结果的图层（[`magpdf_content::pdf::noprint`]），说明是给开发看的。
    #[error("不打印的设置写不进文件：{0}")]
    NoPrint(#[from] NoPrintError),
    #[error("已取消")]
    Cancelled,
}

/// 拆出来的新文档。
#[derive(Debug)]
pub struct Split {
    pub bytes: Vec<u8>,
    pub pages: usize,
}

impl Grid {
    /// 行列、页边距、标签尺寸在范围里。格子够不够大要看页面（[`Grid::cells`]）。
    pub fn validate(&self) -> Result<(), SplitError> {
        let invalid = |message: &str| Err(SplitError::Invalid(message.to_owned()));
        if !(1..=MAX_CELLS).contains(&self.cols) || !(1..=MAX_CELLS).contains(&self.rows) {
            return invalid(&format!("列数、行数要在 1–{MAX_CELLS} 之间"));
        }
        let Margins {
            top,
            right,
            bottom,
            left,
        } = self.margins;
        if ![top, right, bottom, left]
            .iter()
            .all(|value| value.is_finite() && *value >= 0.0)
        {
            return invalid("页边距不能是负数");
        }
        if let Some((width, height)) = self.label
            && ![width, height]
                .iter()
                .all(|side| side.is_finite() && (MIN_SIDE..=MAX_LABEL).contains(side))
        {
            return invalid("标签的宽、高要在 5–1000 mm 之间");
        }
        Ok(())
    }

    /// 宽 `width`、高 `height` 的页面上的格子，从上到下、从左到右。页边距太大、格子比 5 mm 还小时报错。
    pub fn cells(&self, width: f32, height: f32) -> Result<Vec<Cell>, SplitError> {
        self.validate()?;
        let Margins {
            top,
            right,
            bottom,
            left,
        } = self.margins;
        let inner_width = width - left - right;
        let inner_height = height - top - bottom;
        let cell_width = inner_width / self.cols as f32;
        let cell_height = inner_height / self.rows as f32;
        if !(cell_width >= MIN_SIDE && cell_height >= MIN_SIDE) {
            return Err(SplitError::Invalid(
                "去掉页边距后格子太小（每格至少 5 mm），请减少行列或页边距".to_owned(),
            ));
        }
        Ok((0..self.rows)
            .flat_map(|row| {
                (0..self.cols).map(move |col| Cell {
                    x: left + col as f32 * cell_width,
                    y: top + row as f32 * cell_height,
                    width: cell_width,
                    height: cell_height,
                })
            })
            .collect())
    }
}

/// 把 `source`（一份 PDF）的每一页按 `grid` 拆开，生成一份新文档。每做完一页调一次 `progress(做完几页, 共几页)`，
/// 它返回 `false` 时停下（取消）。
pub fn split(
    lib: &Library,
    source: Vec<u8>,
    grid: Grid,
    mut progress: impl FnMut(usize, usize) -> bool,
) -> Result<Split, SplitError> {
    grid.validate()?;
    let mut src = crate::prepare::load(lib, std::sync::Arc::new(source), None)?;
    // 做小页、拼页只复制页面引用得到的对象，原文档图层默认开关这些设置要另外带过去：有图层的给每个组记上号再打开
    let marked = match src.shared_bytes() {
        Some(bytes) => layer_carry::mark(&bytes)?,
        None => None,
    };
    if let Some(marked) = &marked {
        src = Document::load_shared(lib, std::sync::Arc::clone(marked), None)?;
    }
    let mut plans = Vec::with_capacity(src.page_count());
    for index in 0..src.page_count() {
        let page = src.page(index)?;
        let cells = grid
            .cells(page.width(), page.height())
            .map_err(|error| match error {
                SplitError::Invalid(message) if src.page_count() > 1 => {
                    SplitError::Invalid(format!("第 {} 页：{message}", index + 1))
                }
                other => other,
            })?;
        plans.push((page.height(), cells));
    }
    let total: usize = plans.iter().map(|(_, cells)| cells.len()).sum();
    if total == 0 {
        return Err(SplitError::Invalid("没有要拆的页".to_owned()));
    }
    if total > MAX_PAGES {
        return Err(SplitError::Invalid(format!(
            "一次最多拆出 {MAX_PAGES} 页，这样要拆出 {total} 页"
        )));
    }

    // 和格子一样大的页
    let cells_doc = Document::create(lib)?;
    let mut done = 0;
    for (index, (page_height, cells)) in plans.iter().enumerate() {
        let whole = cells_doc.xobject_from_page(&src, index)?;
        for cell in cells {
            let page = cells_doc.add_blank_page(cells_doc.page_count(), cell.width, cell.height)?;
            // Form 里是整页（左下角为原点，y 向上）：格子的左下角是 (x, 页高 - y - 格高)
            let mut form = whole.new_form()?;
            form.as_object().set_matrix(Matrix {
                a: 1.0,
                b: 0.0,
                c: 0.0,
                d: 1.0,
                e: -cell.x,
                f: -(page_height - cell.y - cell.height),
            })?;
            page.attach(&mut form, 0)?;
            page.generate_content()?;
            // 选了标签尺寸时，进度按放到标签上的页算
            if grid.label.is_none() {
                done += 1;
                if !progress(done, total) {
                    return Err(SplitError::Cancelled);
                }
            }
        }
    }
    let out = match grid.label {
        None => cells_doc,
        Some((width, height)) => {
            fit_to_labels(lib, &cells_doc, width, height, |done| progress(done, total))?
        }
    };
    let mut bytes = out.save_to_vec(SaveFlags::NO_INCREMENTAL)?;
    let pages = out.page_count();
    if let Some(marked) = &marked {
        bytes = layer_carry::restore(bytes, marked)?;
    }
    // 拼页、导入页面不带文档目录里的图层登记，套打底图、不打印的内容要补上
    let bytes = register(&bytes)?.unwrap_or(bytes);
    let bytes = crate::save::hide_in_new(bytes, pages, false)?;
    Ok(Split { bytes, pages })
}

/// `cells` 的每一页做成一个小 Form（`/BBox` 是这一页），等比缩放到放得下、居中放在 `width` × `height` 的标签上，
/// 每张一页，得到一份新文档。每放好一页调一次 `progress(放好了几页)`，返回 `false` 时停下。
///
/// 用 PDFium 的拼页（[`Document::n_up`]）做小 Form：拼页一次做完，几页共用的那个整页的 Form 只复制一份。PDFium
/// 每页拼一张时原样复制页面，所以两张拼一页（每张占半边，缩放、居中和单独一页时一样），再把每个小 Form 挪到
/// 自己的标签页上，最后只把标签页一次导入结果，拼页留在中间文档里。
fn fit_to_labels<'lib>(
    lib: &'lib Library,
    cells: &Document<'_>,
    width: f32,
    height: f32,
    mut progress: impl FnMut(usize) -> bool,
) -> Result<Document<'lib>, SplitError> {
    let pairs = cells.n_up(width * 2.0, height, 2, 1)?;
    let sheets = pairs.page_count();
    let mut done = 0;
    for sheet in 0..sheets {
        let page = pairs.page(sheet)?;
        for _ in 0..page.object_count() {
            let mut form = page.detach_at(0)?;
            // 右半边的那张挪回来
            if form
                .as_object()
                .matrix()
                .is_some_and(|m| m.e >= width / 2.0)
            {
                form.as_object().transform(Matrix {
                    a: 1.0,
                    b: 0.0,
                    c: 0.0,
                    d: 1.0,
                    e: -width,
                    f: 0.0,
                })?;
            }
            let label = pairs.add_blank_page(pairs.page_count(), width, height)?;
            label.attach(&mut form, 0)?;
            label.generate_content()?;
            done += 1;
            if !progress(done) {
                return Err(SplitError::Cancelled);
            }
        }
    }
    let out = Document::create(lib)?;
    out.import_pages(&pairs, &(sheets..pairs.page_count()).collect::<Vec<_>>())?;
    Ok(out)
}

/// 自动检测出来的网格。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Detected {
    pub cols: u32,
    pub rows: u32,
    pub margins: Margins,
}

/// 渲染时长边多少像素。
const DETECT_SIDE: f32 = 800.0;
/// 比这个亮度（0–255）暗的像素算有内容。浅灰的底色也算。
const INK: u32 = 240;
/// 空白带至少多宽。
const MIN_GAP: f32 = 1.5 * PT_PER_MM;

/// 按页面上贯穿的空白带推断网格（见本模块开头）。没找到空白带时是 `None`，界面退回手动设置。
pub fn detect(page: &Page<'_>) -> Result<Option<Detected>, pdfium_sys::Error> {
    let (width, height) = (page.width(), page.height());
    if !(width > 0.0 && height > 0.0) {
        return Ok(None);
    }
    let scale = (DETECT_SIDE / width.max(height)).min(4.0);
    let bitmap = page.render(RenderOptions {
        scale,
        ..RenderOptions::default()
    })?;
    let mut columns = vec![0_u32; bitmap.width() as usize];
    let mut rows = vec![0_u32; bitmap.height() as usize];
    for y in 0..bitmap.height() {
        for (x, pixel) in bitmap.row(y).as_chunks::<4>().0.iter().enumerate() {
            let [b, g, r, _] = *pixel;
            let luma = (u32::from(r) * 77 + u32::from(g) * 150 + u32::from(b) * 29) / 256;
            if luma < INK {
                columns[x] += 1;
                rows[y as usize] += 1;
            }
        }
    }
    let (Some(across), Some(down)) = (axis(&columns, scale), axis(&rows, scale)) else {
        return Ok(None);
    };
    if across.count == 1 && down.count == 1 {
        return Ok(None);
    }
    Ok(Some(Detected {
        cols: across.count,
        rows: down.count,
        margins: Margins {
            top: down.before,
            right: across.after,
            bottom: down.after,
            left: across.before,
        },
    }))
}

/// 一个方向上的结果：分成几份，前后的页边距（pt）。
#[derive(Debug, Clone, Copy, PartialEq)]
struct Axis {
    count: u32,
    before: f32,
    after: f32,
}

/// `profile[i]` 是第 i 列（行）有内容的像素数，`scale` 是每 pt 几个像素。
fn axis(profile: &[u32], scale: f32) -> Option<Axis> {
    let first = profile.iter().position(|&ink| ink > 0)?;
    let last = profile.iter().rposition(|&ink| ink > 0)?;
    let min_gap = (MIN_GAP * scale).ceil().max(1.0) as usize;
    // 内容范围里的空白带 [起, 止)（像素）
    let mut gaps = Vec::new();
    let mut start = None;
    for (index, &ink) in profile.iter().enumerate().take(last + 1).skip(first) {
        match (ink == 0, start) {
            (true, None) => start = Some(index),
            (false, Some(from)) => {
                if index - from >= min_gap {
                    gaps.push((from, index));
                }
                start = None;
            }
            _ => {}
        }
    }
    let begin = first as f32;
    let span = (last + 1 - first) as f32;
    let gap_at = |position: f32| {
        gaps.iter()
            .copied()
            .find(|&(from, to)| from as f32 <= position && position <= to as f32)
    };
    let mut count = 1;
    let mut gap_width = 0.0;
    for n in 2..=MAX_DETECT {
        let found: Option<Vec<(usize, usize)>> = (1..n)
            .map(|k| gap_at(begin + span * k as f32 / n as f32))
            .collect();
        if let Some(found) = found {
            count = n;
            gap_width = found
                .iter()
                .map(|(from, to)| (to - from) as f32)
                .sum::<f32>()
                / found.len() as f32;
        }
    }
    let half = gap_width / 2.0;
    let before = (begin - half).max(0.0) / scale;
    let after = ((profile.len() - last - 1) as f32 - half).max(0.0) / scale;
    Some(Axis {
        count,
        before,
        after,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pdfium_lock;

    /// 单页 PDF；页面字典里另加 `page`（`/MediaBox`、`/Rotate`、`/CropBox`）。
    fn pdf(page: &str, content: &str) -> Vec<u8> {
        let objects = [
            "<< /Type /Catalog /Pages 2 0 R >>".to_owned(),
            "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned(),
            format!("<< /Type /Page /Parent 2 0 R {page} /Contents 4 0 R /Resources << >> >>"),
            format!(
                "<< /Length {} >>\nstream\n{content}\nendstream",
                content.len()
            ),
        ];
        let mut out = b"%PDF-1.7\n".to_vec();
        let mut offsets = Vec::new();
        for (index, body) in objects.iter().enumerate() {
            offsets.push(out.len());
            out.extend_from_slice(format!("{} 0 obj\n{body}\nendobj\n", index + 1).as_bytes());
        }
        let xref = out.len();
        out.extend_from_slice(b"xref\n0 5\n0000000000 65535 f \n");
        for offset in offsets {
            out.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes());
        }
        out.extend_from_slice(
            format!("trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n").as_bytes(),
        );
        out
    }

    const RED: [u8; 4] = [0, 0, 255, 255];
    const GREEN: [u8; 4] = [0, 255, 0, 255];
    const BLUE: [u8; 4] = [255, 0, 0, 255];
    const BLACK: [u8; 4] = [0, 0, 0, 255];
    const WHITE: [u8; 4] = [255, 255, 255, 255];

    /// 拆完重新打开，每页的宽高和渲染出来的位图（每 pt 一个像素）。
    fn split_pages(
        lib: &Library,
        source: Vec<u8>,
        grid: Grid,
    ) -> Vec<(f32, f32, pdfium_sys::Bitmap)> {
        let result = split(lib, source, grid, |_, _| true).expect("拆分");
        let doc = Document::load_bytes(lib, result.bytes, None).expect("打开结果");
        assert_eq!(doc.page_count(), result.pages);
        (0..doc.page_count())
            .map(|index| {
                let page = doc.page(index).unwrap();
                let bitmap = page.render(RenderOptions::default()).unwrap();
                (page.width(), page.height(), bitmap)
            })
            .collect()
    }

    #[test]
    fn each_label_gets_a_page_and_its_neighbours_are_clipped_away() {
        let _guard = pdfium_lock::lock();
        let lib = Library::init().expect("PDFium");
        // 200×300 的页，四边空 10，2×2 格（每格 90×140）。红色伸进右边那一格 5 pt
        let source = pdf(
            "/MediaBox [0 0 200 300]",
            "1 0 0 rg 15 165 90 120 re f 0 1 0 rg 110 165 75 120 re f \
             0 0 1 rg 15 15 75 120 re f 0 0 0 rg 110 15 75 120 re f",
        );
        let margins = Margins {
            top: 10.0,
            right: 10.0,
            bottom: 10.0,
            left: 10.0,
        };
        // 标签 140×140：格子不缩放，左右各空 25 pt，相邻标签本来会露在这里
        let grid = Grid {
            cols: 2,
            rows: 2,
            margins,
            label: Some((140.0, 140.0)),
        };
        let pages = split_pages(&lib, source, grid);
        assert_eq!(pages.len(), 4);
        for (width, height, _) in &pages {
            assert_eq!((*width, *height), (140.0, 140.0));
        }
        let at = |page: usize, x: u32, y: u32| pages[page].2.pixel(x, y);
        // 左上：红色到格子右边为止，再往右（原页 x=103 处还是红的）裁掉了
        assert_eq!(at(0, 70, 70), RED);
        assert_eq!(at(0, 110, 70), RED);
        assert_eq!(at(0, 118, 70), WHITE);
        assert_eq!(at(0, 10, 70), WHITE);
        // 右上：伸进来的那一截红色在格子里，留着；格子左边露出来的左上那张裁掉了
        assert_eq!(at(1, 27, 70), RED);
        assert_eq!(at(1, 60, 70), GREEN);
        assert_eq!(at(1, 10, 70), WHITE);
        assert_eq!(at(1, 130, 70), WHITE);
        // 下面一行
        assert_eq!(at(2, 70, 70), BLUE);
        assert_eq!(at(3, 70, 70), BLACK);
        assert_eq!(at(2, 130, 70), WHITE);

        // 不选标签尺寸：每页和格子一样大
        let pages = split_pages(
            &lib,
            pdf("/MediaBox [0 0 200 300]", "1 0 0 rg 15 165 90 120 re f"),
            Grid {
                label: None,
                ..grid
            },
        );
        assert_eq!((pages[0].0, pages[0].1), (90.0, 140.0));
        assert_eq!(pages[0].2.pixel(45, 70), RED);
    }

    #[test]
    fn cells_follow_the_page_as_it_is_shown() {
        let _guard = pdfium_lock::lock();
        let lib = Library::init().expect("PDFium");
        // 横放的页顺时针转 90°、裁到下半截：显示出来是 100×300 的竖页，原页左半边在上
        let source = pdf(
            "/MediaBox [0 0 300 200] /CropBox [0 0 300 100] /Rotate 90",
            "1 0 0 rg 0 0 150 200 re f 0 0 1 rg 150 0 150 200 re f",
        );
        let grid = Grid {
            cols: 1,
            rows: 2,
            margins: Margins::default(),
            label: None,
        };
        let pages = split_pages(&lib, source, grid);
        assert_eq!(pages.len(), 2);
        for (width, height, bitmap) in &pages {
            assert_eq!((*width, *height), (100.0, 150.0));
            assert_eq!((bitmap.width(), bitmap.height()), (100, 150));
        }
        for (x, y) in [(2, 2), (97, 2), (50, 75), (2, 147), (97, 147)] {
            assert_eq!(pages[0].2.pixel(x, y), RED, "第 1 页 ({x}, {y})");
            assert_eq!(pages[1].2.pixel(x, y), BLUE, "第 2 页 ({x}, {y})");
        }
    }

    #[test]
    fn splitting_reports_progress_and_can_be_cancelled() {
        let _guard = pdfium_lock::lock();
        let lib = Library::init().expect("PDFium");
        let source = pdf("/MediaBox [0 0 200 300]", "0 0 0 rg 20 20 160 260 re f");
        let grid = Grid {
            cols: 2,
            rows: 3,
            margins: Margins::default(),
            label: None,
        };
        let mut seen = Vec::new();
        let result = split(&lib, source.clone(), grid, |done, total| {
            seen.push((done, total));
            true
        })
        .unwrap();
        assert_eq!(result.pages, 6);
        assert_eq!(seen, (1..=6).map(|done| (done, 6)).collect::<Vec<_>>());
        let cancelled = split(&lib, source.clone(), grid, |done, _| done < 2);
        assert!(matches!(cancelled, Err(SplitError::Cancelled)));
        // 页面拆不开时说清楚：200 pt 宽去掉 150 pt 页边距，10 列每格 5 pt
        let tiny = Grid {
            cols: 10,
            margins: Margins {
                left: 100.0,
                right: 50.0,
                ..Margins::default()
            },
            ..grid
        };
        match split(&lib, source, tiny, |_, _| true) {
            Err(SplitError::Invalid(message)) => assert!(message.contains("太小"), "{message}"),
            other => panic!("{:?}", other.map(|result| result.pages)),
        }
    }

    /// 拆出来的页打开之后可以修改：保真校验通过（没有单独一段的剪切，PDFium 重新生成内容流后和原来一样）。
    #[test]
    fn split_pages_pass_the_fidelity_check() {
        let _guard = pdfium_lock::lock();
        let lib = Library::init().expect("PDFium");
        let dir = std::env::temp_dir().join(format!("magpdf-split-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        for label in [None, Some((140.0, 140.0))] {
            let source = pdf(
                "/MediaBox [0 0 200 300]",
                "1 0 0 rg 15 165 90 120 re f 0 1 0 rg 110 165 75 120 re f",
            );
            let grid = Grid {
                cols: 2,
                rows: 2,
                margins: Margins::default(),
                label,
            };
            let result = split(&lib, source, grid, |_, _| true).unwrap();
            let path = dir.join("split.pdf");
            std::fs::write(&path, &result.bytes).unwrap();
            let mut session = crate::edit::Session::open(&lib, &path, None).unwrap();
            let verdicts: Vec<_> = (0..result.pages)
                .map(|page| session.check_fidelity(page).unwrap())
                .collect();
            assert_eq!(verdicts, vec![None; 4], "标签 {label:?}");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 一页的内容只存一份：拆成 6 张的文件不到不拆（1×1）的 2 倍。
    #[test]
    fn the_page_content_is_stored_once() {
        let _guard = pdfium_lock::lock();
        let lib = Library::init().expect("PDFium");
        let mut content = String::from("0 0 0 rg");
        for k in 0..3000 {
            content.push_str(&format!(" {} {} 1 1 re f", k % 190 + 5, k / 190 * 18 + 5));
        }
        let source = pdf("/MediaBox [0 0 200 300]", &content);
        for label in [None, Some((100.0, 100.0))] {
            let size = |cols, rows| {
                let grid = Grid {
                    cols,
                    rows,
                    margins: Margins::default(),
                    label,
                };
                split(&lib, source.clone(), grid, |_, _| true)
                    .unwrap()
                    .bytes
                    .len()
            };
            let (one, six) = (size(1, 1), size(2, 3));
            // 每页自己的页面字典、内容流（和小 Form）要几百字节；内容存 6 份的话是 6 倍左右
            assert!(
                six < one * 2,
                "标签 {label:?}：1 张 {one} 字节，6 张 {six} 字节"
            );
        }
    }

    /// 一页 200×300：左上格里默认关着的图层画一个黑方块、图层外面画一个红方块。
    fn layered() -> Vec<u8> {
        let content = "/OC /L BDC 0 g 20 200 50 50 re f EMC 1 0 0 rg 20 160 30 30 re f";
        let objects = [
            "<< /Type /Catalog /Pages 2 0 R /OCProperties << /OCGs [5 0 R] /D << /OFF [5 0 R] >> \
             >> >>"
                .to_owned(),
            "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned(),
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 300] /Contents 4 0 R /Resources \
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

    #[test]
    fn layers_hidden_in_the_source_stay_hidden_on_the_labels() {
        let _guard = pdfium_lock::lock();
        let lib = Library::init().expect("PDFium");
        // 不选标签尺寸时格子就是页；选了的经过拼页
        for label in [None, Some((100.0, 150.0))] {
            let grid = Grid {
                cols: 2,
                rows: 2,
                margins: Margins::default(),
                label,
            };
            let pages = split_pages(&lib, layered(), grid);
            assert_eq!(pages[0].2.pixel(45, 75), WHITE, "标签 {label:?}");
            assert_eq!(pages[0].2.pixel(35, 125), RED, "标签 {label:?}");
        }
    }

    #[test]
    fn detect_reads_the_grid_from_the_white_gaps() {
        let _guard = pdfium_lock::lock();
        let lib = Library::init().expect("PDFium");
        // 2 列 3 行，标签 85×85，横向空 10、竖向空 12.5，四边空 10
        let mut content = String::from("0 0 0 rg");
        for x in [10.0, 105.0] {
            for y in [205.0, 107.5, 10.0] {
                content.push_str(&format!(" {x} {y} 85 85 re f"));
            }
        }
        // 左边一列的标签里有一条从上到下的白缝，不在等分线上
        content.push_str(" 1 1 1 rg 30 0 6 300 re f");
        let doc =
            Document::load_bytes(&lib, pdf("/MediaBox [0 0 200 300]", &content), None).unwrap();
        let found = detect(&doc.page(0).unwrap()).unwrap().expect("认出网格");
        assert_eq!((found.cols, found.rows), (2, 3));
        let close = |actual: f32, expected: f32| (actual - expected).abs() <= 1.0;
        // 页边距让出半条空白带
        assert!(close(found.margins.left, 5.0), "{found:?}");
        assert!(close(found.margins.right, 5.0), "{found:?}");
        assert!(close(found.margins.top, 3.75), "{found:?}");
        assert!(close(found.margins.bottom, 3.75), "{found:?}");
        let cells = Grid {
            cols: found.cols,
            rows: found.rows,
            margins: found.margins,
            label: None,
        }
        .cells(200.0, 300.0)
        .unwrap();
        assert!(
            close(cells[0].width, 95.0) && close(cells[0].height, 97.5),
            "{cells:?}"
        );

        // 一整块、空白页：认不出来
        let solid = Document::load_bytes(
            &lib,
            pdf("/MediaBox [0 0 200 300]", "0 0 0 rg 20 20 160 260 re f"),
            None,
        )
        .unwrap();
        assert_eq!(detect(&solid.page(0).unwrap()).unwrap(), None);
        let blank = Document::load_bytes(&lib, pdf("/MediaBox [0 0 200 300]", ""), None).unwrap();
        assert_eq!(detect(&blank.page(0).unwrap()).unwrap(), None);
    }

    fn grid(cols: u32, rows: u32, margins: Margins, label: Option<(f32, f32)>) -> Grid {
        Grid {
            cols,
            rows,
            margins,
            label,
        }
    }

    #[test]
    fn cells_divide_the_page_inside_the_margins_row_by_row() {
        let margins = Margins {
            top: 10.0,
            right: 20.0,
            bottom: 30.0,
            left: 40.0,
        };
        let cells = grid(2, 3, margins, None).cells(240.0, 340.0).unwrap();
        assert_eq!(cells.len(), 6);
        assert_eq!(
            cells[0],
            Cell {
                x: 40.0,
                y: 10.0,
                width: 90.0,
                height: 100.0
            }
        );
        assert_eq!((cells[1].x, cells[1].y), (130.0, 10.0));
        assert_eq!((cells[2].x, cells[2].y), (40.0, 110.0));
        assert_eq!((cells[5].x, cells[5].y), (130.0, 210.0));
    }

    #[test]
    fn bad_grids_are_explained() {
        let message = |grid: Grid| match grid.cells(595.0, 842.0) {
            Err(SplitError::Invalid(message)) => message,
            other => panic!("{other:?}"),
        };
        assert!(message(grid(0, 2, Margins::default(), None)).contains("1–10"));
        assert!(message(grid(11, 1, Margins::default(), None)).contains("1–10"));
        let negative = Margins {
            left: -1.0,
            ..Margins::default()
        };
        assert!(message(grid(1, 1, negative, None)).contains("负数"));
        let wide = Margins {
            left: 300.0,
            right: 290.0,
            ..Margins::default()
        };
        assert!(message(grid(1, 1, wide, None)).contains("太小"));
        assert!(message(grid(1, 1, Margins::default(), Some((1.0, 100.0)))).contains("5–1000"));
    }

    #[test]
    fn gaps_that_every_boundary_falls_into_decide_the_count() {
        // 每 pt 1 像素：10 空、两张 40 宽的标签中间空 10、再空 10
        let mut profile = vec![0_u32; 10];
        profile.extend([5; 40]);
        profile.extend([0; 10]);
        profile.extend([5; 40]);
        profile.extend([0; 10]);
        let found = axis(&profile, 1.0).unwrap();
        assert_eq!(found.count, 2);
        // 页边距让出半条空白带：每格 50，左右对称
        assert_eq!((found.before, found.after), (5.0, 5.0));

        // 标签里面有一条不在等分线上的空白：不算
        let mut inner = vec![0_u32; 10];
        inner.extend([5; 10]);
        inner.extend([0; 5]);
        inner.extend([5; 25]);
        inner.extend([0; 10]);
        inner.extend([5; 40]);
        inner.extend([0; 10]);
        assert_eq!(axis(&inner, 1.0).unwrap().count, 2);

        // 没有空白带
        let solid = [0, 0, 3, 3, 3, 0];
        assert_eq!(
            axis(&solid, 1.0).unwrap(),
            Axis {
                count: 1,
                before: 2.0,
                after: 1.0
            }
        );
        assert_eq!(axis(&[0, 0, 0], 1.0), None);
    }
}
