//! 变换对象（《接口协议》6.5 `edit.transform`、`edit.transformEach`）：两条命令共用的检查和要做的几步，以及几组
//! 对象各乘各的矩阵的那一条。
//!
//! 哪些对象能怎么变：移动、旋转、缩放都行（画的图形缩放时按点重新生成，见 [`super::shape`]）；条码翻了、斜了扫不
//! 出来，翻转、斜切拒绝。别的对象翻转、斜切都行：文字类组件改参数重新生成时沿用对象原来的矩阵
//! （[`crate::component`]），翻过、斜过的样子留得住。页面上有用文字做的剪切时见 [`super::text_clips`]。

use std::collections::{BTreeSet, HashSet};

use magpdf_ipc::messages::{TRANSFORM_ITEMS_MAX, TransformLabel};
use pdfium_sys::Matrix;

use super::text_clips::TextClips;
use super::{Atom, Change, EditError, KEPT_PAGES, ObjectId, Result, Session};
use crate::component::ComponentKind;

/// 两条轴夹角的余弦超过这么多算斜了（约 0.06°）：浮点误差和写进内容流时的舍入都远小于它，人做的斜切远大于它。
const SKEW_SLACK: f32 = 1e-3;

/// 矩阵的六个数都是有限的，并且能求逆。
pub(super) fn check_matrix(matrix: Matrix) -> Result<()> {
    let finite = [matrix.a, matrix.b, matrix.c, matrix.d, matrix.e, matrix.f]
        .iter()
        .all(|value| value.is_finite());
    if !finite {
        return Err(EditError::Argument(
            "变换矩阵里有无穷大或者不是数的值".to_owned(),
        ));
    }
    matrix
        .inverse()
        .map(|_| ())
        .ok_or(EditError::SingularMatrix)
}

/// 历史记录里的叫法：几个矩阵都只挪不变形的叫“移动”，别的叫“变换”。`{n}` 换成对象个数。
pub(super) fn move_label(matrices: impl IntoIterator<Item = Matrix>) -> &'static str {
    let moved_only = matrices
        .into_iter()
        .all(|m| (m.a, m.b, m.c, m.d) == (1.0, 0.0, 0.0, 1.0));
    if moved_only {
        "移动 {n} 个对象"
    } else {
        "变换 {n} 个对象"
    }
}

fn determinant(m: Matrix) -> f32 {
    m.a * m.d - m.b * m.c
}

/// 两条轴 `(a, b)`、`(c, d)` 夹角的余弦，0 是垂直。
fn skew_of(a: f32, b: f32, c: f32, d: f32) -> f32 {
    let lengths = a.hypot(b) * c.hypot(d);
    if lengths > 0.0 {
        (a * c + b * d).abs() / lengths
    } else {
        0.0
    }
}

/// 矩阵是 `own` 的对象的横边既不是横的也不是竖的：按页面方向单向拉长就斜了。
pub(super) fn tilted(own: Matrix) -> bool {
    let (x, y) = (own.a.abs(), own.b.abs());
    x.min(y) > SKEW_SLACK * x.max(y)
}

/// 不翻面、不改变角度的矩阵：平移、旋转、等比缩放和它们的组合。
fn keeps_angles(m: Matrix) -> bool {
    let (x, y) = (m.a.hypot(m.b), m.c.hypot(m.d));
    determinant(m) > 0.0
        && (x - y).abs() <= SKEW_SLACK * x.max(y)
        && skew_of(m.a, m.b, m.c, m.d) <= SKEW_SLACK
}

/// 矩阵是 `own` 的对象再乘 `matrix`，会从正的翻成反的。已经反着的（别处做出来的）翻回来不算。
fn flips(own: Matrix, matrix: Matrix) -> bool {
    determinant(matrix) < 0.0 && determinant(own) > 0.0
}

/// 矩阵是 `own` 的对象再乘 `matrix`，两条轴会比原来斜。
fn skews(own: Matrix, matrix: Matrix) -> bool {
    let turned = |x: f32, y: f32| (matrix.a * x + matrix.c * y, matrix.b * x + matrix.d * y);
    let ((a, b), (c, d)) = (turned(own.a, own.b), turned(own.c, own.d));
    skew_of(a, b, c, d) > skew_of(own.a, own.b, own.c, own.d) + SKEW_SLACK
}

impl Session<'_> {
    /// 几组对象各乘各的矩阵（`edit.transformEach`）：每一项的做法和 [`Session::transform`] 一样，各项可以在不同的页
    /// 上，合起来是一步撤销。要么全做，要么全不做。单位矩阵的项跳过，全是单位矩阵时什么也不做（版本号不变、不记
    /// 历史）。`label` 决定历史记录里的叫法。
    pub fn transform_each(
        &mut self,
        items: &[(Vec<ObjectId>, Matrix)],
        label: TransformLabel,
    ) -> Result<Change> {
        let moves = self.check_items(items)?;
        if moves.is_empty() {
            return Ok(self.unchanged());
        }
        let name = match label {
            TransformLabel::Transform => move_label(moves.iter().map(|&(_, matrix)| matrix)),
            TransformLabel::Align => "对齐 {n} 个对象",
            TransformLabel::Distribute => "分布 {n} 个对象",
            TransformLabel::Flip => "翻转 {n} 个对象",
        };
        let ids: Vec<ObjectId> = moves.iter().map(|&(id, _)| id).collect();
        let clips = self.text_clips(ids.iter().copied())?;
        let stays = self.stays_in(&clips, &moves)?;
        // 查锁定、底图、页能不能改；前面查过没有重复，回来的就是这些
        self.targets(&ids)?;
        let atoms = self.transform_atoms(&moves, &stays, &clips, label)?;
        self.commit(name, atoms)
    }

    /// 查 `edit.transformEach` 的各项：1 到 [`TRANSFORM_ITEMS_MAX`] 项，每项有对象、矩阵可用，一个对象只出现一次，
    /// 对象都在。返回要变的对象和各自的矩阵（单位矩阵的项不在里面）。
    fn check_items(
        &mut self,
        items: &[(Vec<ObjectId>, Matrix)],
    ) -> Result<Vec<(ObjectId, Matrix)>> {
        if items.is_empty() {
            return Err(EditError::NoTarget);
        }
        if items.len() > TRANSFORM_ITEMS_MAX as usize {
            return Err(EditError::Argument(format!(
                "一次最多变换 {TRANSFORM_ITEMS_MAX} 项"
            )));
        }
        let mut seen = HashSet::new();
        let mut moves = Vec::new();
        for (ids, matrix) in items {
            if ids.is_empty() {
                return Err(EditError::NoTarget);
            }
            check_matrix(*matrix)?;
            if !ids.iter().all(|&id| seen.insert(id)) {
                return Err(EditError::Argument("同一个对象列了两次".to_owned()));
            }
            if *matrix != Matrix::IDENTITY {
                moves.extend(ids.iter().map(|&id| (id, *matrix)));
            }
        }
        // 单位矩阵的项不改什么，里面的对象也得在
        self.doc.release_pages(KEPT_PAGES);
        for (ids, _) in items {
            for &id in ids {
                self.locate(id)?;
            }
        }
        Ok(moves)
    }

    /// 把每个对象按它的矩阵变换要做的几步：缩放画的图形按点重新生成一条换上去；剪切跟着走的文字剪切对象和剪它们
    /// 的文字换成变换好的副本；别的对象乘矩阵，`stays` 里的对象剪切路径不跟着走。条码翻转、斜切和会丢文字剪切的
    /// 变换在这里拒绝。调用方先查过对象（[`Session::targets`]），`clips` 是这些对象所在页上文字剪切的情况，`label`
    /// 是这次变换做什么用的。
    pub(super) fn transform_atoms(
        &mut self,
        moves: &[(ObjectId, Matrix)],
        stays: &BTreeSet<ObjectId>,
        clips: &TextClips,
        label: TransformLabel,
    ) -> Result<Vec<Atom>> {
        self.ensure_undistorted(moves)?;
        self.ensure_moves_keep_clips(clips, moves, stays, label)?;
        let mut shapes = self.rebuilt_shapes(moves)?;
        let mut copies = self.moved_copies(clips, moves)?;
        moves
            .iter()
            .map(|&(id, matrix)| {
                // 副本带着文字剪切，先用它
                Ok(if let Some(copy) = copies.remove(&id) {
                    Atom::Replace {
                        id,
                        spare: Some(copy),
                    }
                } else if let Some(rebuilt) = shapes.remove(&id) {
                    Atom::Reshape {
                        id,
                        spare: Some(rebuilt),
                    }
                } else {
                    Atom::Transform {
                        id,
                        forward: matrix,
                        inverse: matrix.inverse().ok_or(EditError::SingularMatrix)?,
                        before: None,
                        clip: !stays.contains(&id),
                    }
                })
            })
            .collect()
    }

    /// 条码（含二维码）翻了、斜了扫不出来：会让它翻过去、斜掉的变换拒绝。看的是条码变换完的样子，不是矩阵本身：
    /// 转过 30° 的条码沿它自己的方向拉长，矩阵里有斜的分量，变完还是正的；按页面方向单向拉长一个转过的条码，矩阵
    /// 没有斜切，条码却斜了。
    fn ensure_undistorted(&mut self, moves: &[(ObjectId, Matrix)]) -> Result<()> {
        for &(id, matrix) in moves {
            // 挪、转、等比缩放不会翻也不会斜，不用看对象
            if keeps_angles(matrix) {
                continue;
            }
            let (page, z) = self.locate(id)?;
            let page_obj = self.doc.keep_page(page)?;
            let object = page_obj.object(z).ok_or(EditError::NoObject(id))?;
            if !ComponentKind::of(&object).is_some_and(ComponentKind::is_barcode) {
                continue;
            }
            let own = object.matrix().unwrap_or(Matrix::IDENTITY);
            if flips(own, matrix) {
                return Err(EditError::Argument(
                    "条码翻转以后扫不出来，不能翻转".to_owned(),
                ));
            }
            if skews(own, matrix) {
                return Err(EditError::Argument(
                    "条码斜切以后扫不出来，不能斜切".to_owned(),
                ));
            }
        }
        Ok(())
    }
}

#[cfg(test)]
pub(super) mod tests;
