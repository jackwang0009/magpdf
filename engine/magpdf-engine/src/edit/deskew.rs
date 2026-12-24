//! 纠偏（《接口协议》6.2 `page.deskew`）：把扫描页上的扫描图和看不见的文字绕可见页面的中心转回来。
//!
//! 转的只是扫描件本身：直接放在页面上的图、装着图的内容组、看不见的文字（`Tr 3`、`Tr 7`、全透明）和识别文字层。
//! 后来放上去的组件、图片、形状，看得见的字，套打底图都不动；本次会话新加的图（粘贴进来的）也算后来放上去的。
//! 要转的图盖住页面六成以上（和认扫描页同一个数）才纠。是对整页做的，所以锁定的对象也转。页面大小不变，不改图的
//! 像素。几页一起是一步撤销，有一页做不了就一页也不转。

use magpdf_ipc::messages::TransformLabel;
use pdfium_sys::{Matrix, ObjectKind, Page, PageObject, Rect};

use super::{Atom, Change, EditError, KEPT_PAGES, ObjectId, Result, SHAPE_MARK, Session, page_ids};
use crate::component::MARK as COMPONENT_MARK;
use crate::image_component::MARK as IMAGE_MARK;
use crate::ocr_layer::is_ocr_layer;
use crate::overlay::is_backdrop;
use crate::scan_page::{COVERAGE, concat, overlap, text_is_invisible, transform_rect};

/// 一次最多纠这么多度（和识别给出的 `skew` 上限一样）。
const MAX_ANGLE: f32 = 15.0;
/// Form 嵌套超过这么多层就不再往里看（和认扫描页一样）。
const MAX_DEPTH: usize = 8;

impl Session<'_> {
    /// 纠偏这几页：`(PDFium 页序号, 角度)`，角度是要转多少度，正的顺时针（照页面显示出来的样子），-15 到 15、
    /// 不能是 0；页面要在文档里（调用方查过）。合起来是一步撤销，历史记录里叫“纠偏”。
    pub fn deskew_pages(&mut self, pages: &[(usize, f32)]) -> Result<Change> {
        check_pages(pages)?;
        self.doc.release_pages(KEPT_PAGES);
        let mut atoms = Vec::new();
        for &(page, angle) in pages {
            atoms.extend(self.deskew_atoms(page, angle)?);
        }
        self.commit("纠偏", atoms)
    }

    /// 纠偏一页要做的几步。
    fn deskew_atoms(&mut self, page: usize, angle: f32) -> Result<Vec<Atom>> {
        // 说明里写第几页按显示出来的先后算
        let shown = self
            .order
            .iter()
            .position(|&p| p == page)
            .ok_or_else(|| EditError::Argument(format!("页面 {page} 不存在")))?;
        let number = shown + 1;
        let (center, targets) = {
            let page_obj = self.doc.keep_page(page)?;
            let count = page_obj.object_count();
            let ids = page_ids(&mut self.ids, &mut self.next_id, page, count);
            let Some((page_box, targets)) =
                scan_objects(&page_obj, ids, |id| self.created.contains(&id))
            else {
                return Err(EditError::Argument(format!(
                    "第 {number} 页不是扫描页，不能纠偏"
                )));
            };
            let center = (
                (page_box.left + page_box.right) / 2.0,
                (page_box.bottom + page_box.top) / 2.0,
            );
            (center, targets)
        };
        if let Some(reason) = self.check_fidelity(page)? {
            // 这个错误里的页序号只用来写说明，给显示出来的第几页
            return Err(EditError::PageNotEditable {
                page: shown,
                reason,
            });
        }
        let matrix = rotation_about(center, angle);
        let moves: Vec<(ObjectId, Matrix)> = targets.iter().map(|&id| (id, matrix)).collect();
        let clips = self.text_clips(targets.iter().copied())?;
        let stays = self.stays_in(&clips, &moves)?;
        self.transform_atoms(&moves, &stays, &clips, TransformLabel::Transform)
            .map_err(|error| match error {
                EditError::Argument(reason) => {
                    EditError::Argument(format!("第 {number} 页：{reason}"))
                }
                other => other,
            })
    }
}

/// 角度、页数这些不用打开页面就能查的。
fn check_pages(pages: &[(usize, f32)]) -> Result<()> {
    let refuse = |reason: &str| Err(EditError::Argument(reason.to_owned()));
    if pages.is_empty() {
        return refuse("pages 不能是空的");
    }
    for (i, &(page, angle)) in pages.iter().enumerate() {
        // NaN 过不了这个比较
        if !(angle.abs() <= MAX_ANGLE && angle != 0.0) {
            return refuse("angle 要在 -15 到 15 度之间，不能是 0");
        }
        if pages[..i].iter().any(|&(other, _)| other == page) {
            return refuse("同一页不能写两次");
        }
    }
    Ok(())
}

/// 绕 `center` 顺时针转 `degrees` 度。页面的 `/Rotate` 只是整个画面再转几个 90°，不改顺时针、逆时针。
fn rotation_about((x, y): (f32, f32), degrees: f32) -> Matrix {
    // PDF 用户空间 y 向上，顺时针是负角
    let (sin, cos) = degrees.to_radians().sin_cos();
    let (a, b, c, d) = (cos, -sin, sin, cos);
    Matrix {
        a,
        b,
        c,
        d,
        e: x - (a * x + c * y),
        f: y - (b * x + d * y),
    }
}

/// 一个对象纠偏时算什么。
#[derive(Debug, Clone, Copy, PartialEq)]
enum Part {
    /// 扫描图（直接放的图、装着图的内容组），带它落在可见区域里的面积。
    Picture(f32),
    /// 看不见的文字（含识别文字层）。
    HiddenText,
    /// 不动。
    Other,
}

/// 可见区域和要转的对象；扫描图盖不到六成（不是扫描页）是 `None`。`added` 是本次会话新加的对象。
fn scan_objects(
    page: &Page<'_>,
    ids: &[ObjectId],
    added: impl Fn(ObjectId) -> bool,
) -> Option<(Rect, Vec<ObjectId>)> {
    let page_box = page.bounding_box()?;
    let area = page_box.width() * page_box.height();
    let mut covered = 0.0;
    let mut targets = Vec::new();
    for (object, &id) in page.objects().zip(ids) {
        match part_of(&object, page_box) {
            Part::Picture(image) if !added(id) => {
                covered += image;
                targets.push(id);
            }
            Part::HiddenText => targets.push(id),
            _ => {}
        }
    }
    // NaN 也算不是
    (area > 0.0 && covered >= COVERAGE * area).then_some((page_box, targets))
}

fn part_of(object: &PageObject<'_>, page_box: Rect) -> Part {
    if is_ocr_layer(object) {
        return Part::HiddenText;
    }
    let placed = [COMPONENT_MARK, IMAGE_MARK, SHAPE_MARK]
        .iter()
        .any(|mark| object.has_mark(mark));
    if placed || is_backdrop(object) {
        return Part::Other;
    }
    match object.kind() {
        ObjectKind::Image => Part::Picture(
            object
                .bounds()
                .map_or(0.0, |bounds| overlap(bounds, page_box)),
        ),
        ObjectKind::Text if text_is_invisible(object) => Part::HiddenText,
        ObjectKind::Form => {
            let mut inside = Inside::default();
            inside.look(object, None, page_box, 0);
            if inside.pictures {
                Part::Picture(inside.area)
            } else if inside.hidden_text && !inside.visible {
                Part::HiddenText
            } else {
                Part::Other
            }
        }
        _ => Part::Other,
    }
}

/// 一个内容组里有什么。
#[derive(Default)]
struct Inside {
    pictures: bool,
    /// 图落在可见区域里的面积之和。
    area: f32,
    hidden_text: bool,
    /// 看得见的文字、路径这些。
    visible: bool,
}

impl Inside {
    /// `outer` 是外面各层 Form 的矩阵合起来（Form 里的对象，包围盒是 Form 自己的坐标）。
    fn look(
        &mut self,
        object: &PageObject<'_>,
        outer: Option<Matrix>,
        page_box: Rect,
        depth: usize,
    ) {
        match object.kind() {
            ObjectKind::Image => {
                self.pictures = true;
                if let Some(bounds) = object.bounds() {
                    let bounds = outer.map_or(bounds, |matrix| transform_rect(matrix, bounds));
                    self.area += overlap(bounds, page_box);
                }
            }
            ObjectKind::Text if text_is_invisible(object) => self.hidden_text = true,
            ObjectKind::Form if depth < MAX_DEPTH => {
                let Some(matrix) = object.matrix() else {
                    return;
                };
                let inner = outer.map_or(matrix, |outer| concat(outer, matrix));
                for child in object.form_objects() {
                    self.look(&child, Some(inner), page_box, depth + 1);
                }
            }
            _ => self.visible = true,
        }
    }
}

#[cfg(test)]
mod tests;
