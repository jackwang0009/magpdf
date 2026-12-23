//! 变换对象（《接口协议》6.5 `edit.transform`、`edit.transformEach`）：两条命令共用的检查和要做的几步，以及几组
//! 对象各乘各的矩阵的那一条。
//!
//! 哪些对象能怎么变：移动、旋转、缩放都行（画的图形缩放时按点重新生成，见 [`super::shape`]）；条码翻了、斜了扫不
//! 出来，翻转、斜切拒绝。别的对象翻转、斜切都行：文字类组件改参数重新生成时沿用对象原来的矩阵
//! （[`crate::component`]），翻过、斜过的样子留得住。用文字剪出来的渐变（“渐变字”）要和剪它的文字一起变换。

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use magpdf_ipc::messages::{TRANSFORM_ITEMS_MAX, TransformLabel};
use pdfium_sys::{Matrix, ObjectKind};

use super::{Atom, Change, EditError, KEPT_PAGES, ObjectId, Result, Session, page_ids};
use crate::component::ComponentKind;

/// 两条轴夹角的余弦超过这么多算斜了（约 0.06°）：浮点误差和写进内容流时的舍入都远小于它，人做的斜切远大于它。
const SKEW_SLACK: f32 = 1e-3;

/// 单独变换渐变字的渐变，剪切会丢、渐变铺出字外。
const GRADIENT_CUT: &str = "这块渐变是用文字剪出来的，和那行文字一起选中再移动";
/// 页面解释不下去，看不出渐变是不是用文字剪的。
const GRADIENT_UNREADABLE: &str =
    "这一页的内容流解释不了，看不出这块渐变是不是用文字剪出来的，没有改";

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
        let label = match label {
            TransformLabel::Transform => move_label(moves.iter().map(|&(_, matrix)| matrix)),
            TransformLabel::Align => "对齐 {n} 个对象",
            TransformLabel::Distribute => "分布 {n} 个对象",
            TransformLabel::Flip => "翻转 {n} 个对象",
        };
        let stays = self.clip_stays_each(&moves)?;
        // 查锁定、底图、页能不能改；前面查过没有重复，回来的就是这些
        let ids: Vec<ObjectId> = moves.iter().map(|&(id, _)| id).collect();
        self.targets(&ids)?;
        let atoms = self.transform_atoms(&moves, &stays)?;
        self.commit(label, atoms)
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

    /// 把每个对象按它的矩阵变换要做的几步：缩放画的图形按点重新生成一条换上去，别的对象乘矩阵；`stays` 里的对象
    /// 剪切路径不跟着走。条码翻转、斜切和单独变换渐变字的渐变在这里拒绝。调用方先查过对象（[`Session::targets`]）。
    pub(super) fn transform_atoms(
        &mut self,
        moves: &[(ObjectId, Matrix)],
        stays: &BTreeSet<ObjectId>,
    ) -> Result<Vec<Atom>> {
        self.ensure_undistorted(moves)?;
        self.ensure_gradient_texts_follow(moves, stays)?;
        let mut shapes = self.rebuilt_shapes(moves)?;
        moves
            .iter()
            .map(|&(id, matrix)| {
                Ok(match shapes.remove(&id) {
                    Some(rebuilt) => Atom::Reshape {
                        id,
                        spare: Some(rebuilt),
                    },
                    None => Atom::Transform {
                        id,
                        forward: matrix,
                        inverse: matrix.inverse().ok_or(EditError::SingularMatrix)?,
                        before: None,
                        clip: !stays.contains(&id),
                    },
                })
            })
            .collect()
    }

    /// PDFium 变换渐变时一定连它的剪切一起挪（别的对象的剪切能留在原地）。剪它的文字没有全都用同一个矩阵一起挪时，
    /// 写内容流时剪切里的文字和页面上的对不上，剪切整个丢掉、渐变铺出字外：动手之前拒绝。只有 `stays` 里的渐变才解析
    /// 页面，别的变换不受影响。里面画着渐变的内容组不在此列：变换内容组不动它的剪切。
    fn ensure_gradient_texts_follow(
        &mut self,
        moves: &[(ObjectId, Matrix)],
        stays: &BTreeSet<ObjectId>,
    ) -> Result<()> {
        let mut pages: BTreeMap<usize, Vec<(usize, Matrix)>> = BTreeMap::new();
        for &(id, matrix) in moves {
            if matrix == Matrix::IDENTITY || !stays.contains(&id) {
                continue;
            }
            let (page, z) = self.locate(id)?;
            let page_obj = self.doc.keep_page(page)?;
            let object = page_obj.object(z).ok_or(EditError::NoObject(id))?;
            if object.kind() == ObjectKind::Shading {
                pages.entry(page).or_default().push((z, matrix));
            }
        }
        if pages.is_empty() {
            return Ok(());
        }
        let moving: HashMap<ObjectId, Matrix> = moves.iter().copied().collect();
        for (page, gradients) in pages {
            let unreadable = || EditError::Argument(GRADIENT_UNREADABLE.to_owned());
            let (_, _, map) = self.parse_page(page)?.ok_or_else(unreadable)?;
            let ids = page_ids(&mut self.ids, &mut self.next_id, page, map.objects.len());
            for (z, matrix) in gradients {
                let object = map.objects.get(z).ok_or_else(unreadable)?;
                let follows = object.params.clip_texts.iter().flatten().all(|text| {
                    let id = text.object.and_then(|at| ids.get(at));
                    id.and_then(|id| moving.get(id)) == Some(&matrix)
                });
                if !follows {
                    return Err(EditError::Argument(GRADIENT_CUT.to_owned()));
                }
            }
        }
        Ok(())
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
mod tests;
