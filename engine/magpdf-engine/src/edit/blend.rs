//! 混合模式（`obj.get` 的 `style.blendMode`、`edit.setStyle` 的 `blendMode`，方案 1.2 “外观编辑”）。
//!
//! PDFium 只能写（`FPDFPageObj_SetBlendMode`），读要按内容流解释：取对象画的时候图形状态里的 `/BM`
//! （数组取第一个认得的，不认得的当正常）。改混合模式换上从页面另一份解析里取出来改好的副本，撤销换回原来
//! 那个对象，它原来的图形状态一项不少。
//!
//! 只有路径、文字、图像、内容组能改；组件、印章、签名、套打底图不改也不给。

use std::cmp::Reverse;
use std::collections::{BTreeMap, HashSet};
use std::ffi::CStr;

use magpdf_content::map::PageMap;
use magpdf_ipc::messages::BlendMode;
use pdfium_sys::{ObjectKind, PageObject};

use super::grouping::Meta;
use super::text_clips::EDIT_BREAKS_CLIP;
use super::{Atom, Change, EditError, ObjectId, Result, Session, page_shape, same_shapes};
use crate::image_component::{ImageInfo, ImageKind};

const NOT_BLENDABLE: &str = "组件、印章、签名不能改混合模式";
const NO_BLEND: &str = "这种对象不能改混合模式";
const UNCHANGEABLE: &str = "这一页重新解析后对不上，改混合模式可能走样，不能改";

/// 全部 16 种。
const MODES: [BlendMode; 16] = [
    BlendMode::Normal,
    BlendMode::Multiply,
    BlendMode::Screen,
    BlendMode::Overlay,
    BlendMode::Darken,
    BlendMode::Lighten,
    BlendMode::ColorDodge,
    BlendMode::ColorBurn,
    BlendMode::HardLight,
    BlendMode::SoftLight,
    BlendMode::Difference,
    BlendMode::Exclusion,
    BlendMode::Hue,
    BlendMode::Saturation,
    BlendMode::Color,
    BlendMode::Luminosity,
];

/// 混合模式在 PDF 里的名字（ISO 32000-1 表 136、137）。
fn pdf_name(mode: BlendMode) -> &'static CStr {
    match mode {
        BlendMode::Normal => c"Normal",
        BlendMode::Multiply => c"Multiply",
        BlendMode::Screen => c"Screen",
        BlendMode::Overlay => c"Overlay",
        BlendMode::Darken => c"Darken",
        BlendMode::Lighten => c"Lighten",
        BlendMode::ColorDodge => c"ColorDodge",
        BlendMode::ColorBurn => c"ColorBurn",
        BlendMode::HardLight => c"HardLight",
        BlendMode::SoftLight => c"SoftLight",
        BlendMode::Difference => c"Difference",
        BlendMode::Exclusion => c"Exclusion",
        BlendMode::Hue => c"Hue",
        BlendMode::Saturation => c"Saturation",
        BlendMode::Color => c"Color",
        BlendMode::Luminosity => c"Luminosity",
    }
}

/// 内容流里的名字是哪种混合模式；`Compatible` 和不认得的当正常。
fn from_name(name: &[u8]) -> BlendMode {
    MODES
        .into_iter()
        .find(|&mode| pdf_name(mode).to_bytes() == name)
        .unwrap_or_default()
}

/// 每个页面对象画的时候的混合模式。下标是层级。
pub(super) fn content_blends(map: &PageMap) -> Vec<BlendMode> {
    map.objects
        .iter()
        .map(|object| from_name(&object.params.blend))
        .collect()
}

/// 这个对象能改混合模式吗；不能时是给用户看的原因。
pub(super) fn blendable(object: &PageObject<'_>) -> std::result::Result<(), &'static str> {
    let meta = Meta::read(object);
    let stamp =
        meta.image && ImageInfo::read(object).is_some_and(|info| info.kind != ImageKind::Image);
    if meta.component || stamp || meta.is_backdrop() {
        return Err(NOT_BLENDABLE);
    }
    match object.kind() {
        ObjectKind::Path | ObjectKind::Text | ObjectKind::Image | ObjectKind::Form => Ok(()),
        ObjectKind::Shading | ObjectKind::Unknown => Err(NO_BLEND),
    }
}

impl Session<'_> {
    /// 改混合模式，记成一步“混合模式”撤销。本来就是这种的对象不动；全都不用动时什么也不做、版本号不变。
    /// 有一个对象不能改时整条不做。
    pub fn set_blend_mode(&mut self, ids: &[ObjectId], mode: BlendMode) -> Result<Change> {
        let targets = self.targets(ids)?;
        let mut pages: BTreeMap<usize, Vec<(usize, ObjectId)>> = BTreeMap::new();
        for &id in &targets {
            let (page, z) = self.locate(id)?;
            let page_obj = self.doc.keep_page(page)?;
            let object = page_obj.object(z).ok_or(EditError::NoObject(id))?;
            blendable(&object).map_err(|reason| EditError::Argument(reason.to_owned()))?;
            pages.entry(page).or_default().push((z, id));
        }
        // 剪切跟着换上去的副本走不了的话撤回，见 [`super::text_clips`]
        let layouts = self
            .text_clips(targets.iter().copied())?
            .layouts_without(&HashSet::new());
        let mut atoms = Vec::new();
        for (page, mut list) in pages {
            if let Some(reading) = self.reading(page)? {
                list.retain(|&(z, _)| reading.blends.get(z) != Some(&mode));
            }
            if list.is_empty() {
                continue;
            }
            // 从上往下摘：摘掉一个，它下面的序号不变
            list.sort_unstable_by_key(|&(z, _)| Reverse(z));
            let live = page_shape(&self.doc.keep_page(page)?);
            let fresh = self.doc.load_page(page)?;
            if !same_shapes(&page_shape(&fresh), &live) {
                return Err(EditError::Argument(UNCHANGEABLE.to_owned()));
            }
            for (z, id) in list {
                let copy = fresh.detach_at(z)?;
                copy.as_object().set_blend_mode(pdf_name(mode));
                atoms.push(Atom::Replace {
                    id,
                    spare: Some(copy),
                });
            }
        }
        if atoms.is_empty() {
            return Ok(Change {
                version: self.version,
                pages: Vec::new(),
                pages_changed: false,
            });
        }
        self.commit_verified("混合模式", atoms, |session| {
            session.ensure_layouts(&layouts, EDIT_BREAKS_CLIP)
        })
    }
}

#[cfg(test)]
mod tests;
