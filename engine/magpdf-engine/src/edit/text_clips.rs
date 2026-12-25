//! 用文字做的剪切（`Tr` 4–7）：对象被哪些文字剪着，什么样的改动会让剪切丢掉。
//!
//! PDFium 写内容流时，拿对象剪切里的文字副本按数值去和页面上的文字对象对：对得上，这几行字和被剪的对象才写在同一个
//! `q … Q` 里；对不上整个剪切丢掉，被剪的对象铺出字外。所以：
//!
//! - 对象和剪它的文字全都用同一个矩阵一起变换时，剪切跟着走（剪切里的路径一起走）；否则剪切留在原地、对象在里面挪。
//! - 渐变一变换，PDFium 一定连它的剪切一起挪，剪切留不住的拒绝。
//! - 剪别人的文字变换、删除而被它剪的对象没有一起同样地动，改字、改字体、改字号，或者改被剪着的文字，剪切会丢：
//!   拒绝。调层级可能把它们拆开，删掉对象可能让两行剪切文字挨到一起：做完对一遍，丢了撤回。
//! - 剪切跟着走的对象和剪它的文字，换成按内容流另解析一份、变换好的副本，撤销换回原来那个：在内存里原地乘逆矩阵撤销
//!   的话，两边的数值差几个末位就对不上了。
//!
//! 页面上没有当剪切用的文字时（绝大多数页）什么都不解析。内容流解释不了的页看不出谁剪着谁：变换照猜的办法（下面有
//! 当剪切用的文字、动得和它不一样的对象留住剪切，渐变拒绝），别的命令不拦。

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use magpdf_content::map::{Detail, ObjKind, PageMap};
use magpdf_ipc::messages::TransformLabel;
use pdfium_sys::{DetachedObject, Matrix, ObjectKind, TextRenderMode};

use super::{EditError, KEPT_PAGES, ObjectId, Result, Session, page_ids};

const MOVE_CLIP_TEXT: &str = "这行文字用来剪切别的对象，和被它剪的一起选中再移动";
const DELETE_CLIP_TEXT: &str = "这行文字用来剪切别的对象，和被它剪的一起选中再删除";
const EDIT_CLIP_TEXT: &str = "这行文字用来剪切别的对象，改了会丢掉剪切，没有改";
/// 删掉、改掉对象以后别的对象的文字剪切会丢（改完对出来的）。
pub(super) const DELETE_BREAKS_CLIP: &str = "这样删除会丢掉别的对象的文字剪切，没有删";
pub(super) const EDIT_BREAKS_CLIP: &str = "改了会丢掉别的对象的文字剪切，没有改";
/// 改字、改字体、改字号换掉的是被文字剪着的那段文字。
pub(super) const EDIT_CLIPPED: &str = "这段文字是用别的文字剪出来的，改了会丢掉剪切，没有改";
/// 改组件参数重新生成的组件是被文字剪着的。
pub(super) const REBUILD_CLIPPED: &str = "这个组件是用文字剪出来的，改了会丢掉剪切，没有改";
/// 单独变换渐变字的渐变。
const GRADIENT_CUT: &str = "这块渐变是用文字剪出来的，和那行文字一起选中再移动";
/// 对齐、分布把文字剪切和剪它的文字各挪各的（这时本来就一起选着，上面两句不对）。
const ARRANGED_APART: &str = "用文字剪切的对象和剪它的文字不能分开对齐、分布，没有改";
/// 页面解释不下去，看不出渐变是不是用文字剪的。
const GRADIENT_UNREADABLE: &str =
    "这一页的内容流解释不了，看不出这块渐变是不是用文字剪出来的，没有改";
const UNCHANGEABLE: &str = "这一页重新解析后对不上，移动可能走样，没有改";

/// 一个被文字剪着的对象。
struct Clipped {
    id: ObjectId,
    shading: bool,
    /// 剪它的各组文字（一个 `BT … ET` 里的是一组），按对象编号记，认不出是哪个对象的是 `None`。
    groups: Vec<Vec<Option<ObjectId>>>,
}

impl Clipped {
    /// 剪它的文字对象。
    fn texts(&self) -> impl Iterator<Item = ObjectId> + '_ {
        self.groups.iter().flatten().filter_map(|text| *text)
    }

    /// 它和剪它的文字是不是全都在 `moves` 里、用同一个矩阵。
    fn follows(&self, moves: &HashMap<ObjectId, Matrix>) -> bool {
        moves.get(&self.id).is_some_and(|matrix| {
            self.groups
                .iter()
                .flatten()
                .all(|text| text.and_then(|id| moves.get(&id)) == Some(matrix))
        })
    }
}

/// 一页上有当剪切用的文字时的情况。
enum PageClips {
    /// 内容流解释不了，看不出谁剪着谁。
    Unreadable,
    /// 被文字剪着的对象，从下到上。
    Known(Vec<Clipped>),
}

/// 一条命令涉及的各页上文字剪切的情况。页面上没有当剪切用的文字的页不在里面。
pub(super) struct TextClips {
    pages: BTreeMap<usize, PageClips>,
}

impl TextClips {
    fn known(&self) -> impl Iterator<Item = &Clipped> {
        self.pages
            .values()
            .filter_map(|page| match page {
                PageClips::Known(list) => Some(list),
                PageClips::Unreadable => None,
            })
            .flatten()
    }

    /// 对象是不是被文字剪着（解释不了的页当不是）。
    pub(super) fn is_clipped(&self, id: ObjectId) -> bool {
        self.known().any(|clipped| clipped.id == id)
    }

    /// 解释得了的各页上 `gone` 以外的对象被哪些文字剪着；一个也没有的页不在里面。
    pub(super) fn layouts_without(&self, gone: &HashSet<ObjectId>) -> ClipLayouts {
        self.pages
            .iter()
            .filter_map(|(&page, found)| {
                let PageClips::Known(list) = found else {
                    return None;
                };
                let layout = layout_of(list, gone);
                (!layout.is_empty()).then_some((page, layout))
            })
            .collect()
    }
}

/// 一页上每个被文字剪着的对象由哪几组文字剪着，组里、组之间都排好序，前后可以直接比。
pub(super) type ClipLayout = BTreeMap<ObjectId, Vec<Vec<Option<ObjectId>>>>;

/// 几页各自的 [`ClipLayout`]。
pub(super) type ClipLayouts = BTreeMap<usize, ClipLayout>;

/// `gone` 以外的对象的 [`ClipLayout`]。
fn layout_of(list: &[Clipped], gone: &HashSet<ObjectId>) -> ClipLayout {
    list.iter()
        .filter(|clipped| !gone.contains(&clipped.id))
        .map(|clipped| {
            let mut groups = clipped.groups.clone();
            groups.iter_mut().for_each(|group| group.sort_unstable());
            groups.sort_unstable();
            (clipped.id, groups)
        })
        .collect()
}

/// `moves` 里真的改了位置、样子的那些（单位矩阵的不算）。
fn changing(moves: &[(ObjectId, Matrix)]) -> HashMap<ObjectId, Matrix> {
    moves
        .iter()
        .copied()
        .filter(|&(_, matrix)| matrix != Matrix::IDENTITY)
        .collect()
}

fn refuse(message: &str) -> EditError {
    EditError::Argument(message.to_owned())
}

/// 页面上被文字剪着的对象，`ids` 是按层级排的对象编号。
fn clipped_objects(map: &PageMap, ids: &[ObjectId]) -> Vec<Clipped> {
    // Type3 字体的字不进剪切（PDFium 照填充画它）
    let type3 = |at: Option<usize>| {
        at.and_then(|at| map.objects.get(at))
            .is_some_and(|object| matches!(&object.detail, Detail::Text(text) if text.type3))
    };
    map.objects
        .iter()
        .zip(ids)
        .filter_map(|(object, &id)| {
            let groups: Vec<Vec<Option<ObjectId>>> = object
                .params
                .clip_texts
                .iter()
                .map(|group| {
                    group
                        .iter()
                        .filter(|text| !type3(text.object))
                        .map(|text| text.object.and_then(|at| ids.get(at).copied()))
                        .collect::<Vec<_>>()
                })
                .filter(|group| !group.is_empty())
                .collect();
            (!groups.is_empty()).then(|| Clipped {
                id,
                shading: object.kind == ObjKind::Shading,
                groups,
            })
        })
        .collect()
}

impl Session<'_> {
    /// 第 `page` 页上文字剪切的情况；页面上没有当剪切用的文字时是 `None`，不解析内容流。
    fn page_clips(&mut self, page: usize) -> Result<Option<PageClips>> {
        let has_clip_text = self.doc.keep_page(page)?.objects().any(|object| {
            object
                .text_render_mode()
                .is_some_and(TextRenderMode::is_clip)
        });
        if !has_clip_text {
            return Ok(None);
        }
        let Some((_, _, map)) = self.parse_page(page)? else {
            return Ok(Some(PageClips::Unreadable));
        };
        let ids = page_ids(&mut self.ids, &mut self.next_id, page, map.objects.len());
        Ok(Some(PageClips::Known(clipped_objects(&map, ids))))
    }

    /// `ids` 所在各页上文字剪切的情况。
    pub(super) fn text_clips(
        &mut self,
        ids: impl IntoIterator<Item = ObjectId>,
    ) -> Result<TextClips> {
        let mut pages = BTreeSet::new();
        for id in ids {
            pages.insert(self.locate(id)?.0);
        }
        let mut clips = TextClips {
            pages: BTreeMap::new(),
        };
        for page in pages {
            if let Some(found) = self.page_clips(page)? {
                clips.pages.insert(page, found);
            }
        }
        Ok(clips)
    }

    /// `ids` 就地改（裁剪、换图这类）时剪切跟不了的那些。
    pub(super) fn clip_stays(&mut self, ids: &[ObjectId]) -> Result<BTreeSet<ObjectId>> {
        let moves: Vec<(ObjectId, Matrix)> = ids.iter().map(|&id| (id, Matrix::IDENTITY)).collect();
        self.clip_stays_each(&moves)
    }

    /// `moves` 里剪切路径不能跟着变换的对象：被文字剪着，而剪它的文字没有全都和它用同一个矩阵一起变换。
    pub(super) fn clip_stays_each(
        &mut self,
        moves: &[(ObjectId, Matrix)],
    ) -> Result<BTreeSet<ObjectId>> {
        self.doc.release_pages(KEPT_PAGES);
        let clips = self.text_clips(moves.iter().map(|&(id, _)| id))?;
        self.stays_in(&clips, moves)
    }

    /// 同 [`Self::clip_stays_each`]，各页的情况已经读好。
    pub(super) fn stays_in(
        &mut self,
        clips: &TextClips,
        moves: &[(ObjectId, Matrix)],
    ) -> Result<BTreeSet<ObjectId>> {
        let moving: HashMap<ObjectId, Matrix> = moves.iter().copied().collect();
        let mut stays = BTreeSet::new();
        for (&page, found) in &clips.pages {
            match found {
                PageClips::Known(list) => stays.extend(
                    list.iter()
                        .filter(|clipped| {
                            moving.contains_key(&clipped.id) && !clipped.follows(&moving)
                        })
                        .map(|clipped| clipped.id),
                ),
                PageClips::Unreadable => stays.extend(self.guessed_stays(page, &moving)?),
            }
        }
        Ok(stays)
    }

    /// 解释不了的页：读不出对象的剪切里有没有文字，下面有当剪切用的文字、而且那行文字动得和它不一样的，一律留住。
    fn guessed_stays(
        &mut self,
        page: usize,
        moving: &HashMap<ObjectId, Matrix>,
    ) -> Result<BTreeSet<ObjectId>> {
        let page_obj = self.doc.keep_page(page)?;
        let count = page_obj.object_count();
        let ids = page_ids(&mut self.ids, &mut self.next_id, page, count);
        let mut stays = BTreeSet::new();
        // 下面的剪切文字是怎么动的（`None` 是没动）；只要知道有没有和上面的对象不一样的，记两种就够了
        let mut below: Vec<Option<Matrix>> = Vec::with_capacity(2);
        for (object, id) in page_obj.objects().zip(ids) {
            let own = moving.get(id).copied();
            if own.is_some() && below.iter().any(|&other| other != own) {
                stays.insert(*id);
            }
            if below.len() < 2
                && !below.contains(&own)
                && object
                    .text_render_mode()
                    .is_some_and(TextRenderMode::is_clip)
            {
                below.push(own);
            }
        }
        Ok(stays)
    }

    /// 变换之前查：渐变的剪切留不住的拒绝；剪别人的文字动了、被它剪的对象没有一起同样地动，剪切会丢，也拒绝。
    /// `label` 是这次变换做什么用的，只影响拒绝时的说法。
    pub(super) fn ensure_moves_keep_clips(
        &mut self,
        clips: &TextClips,
        moves: &[(ObjectId, Matrix)],
        stays: &BTreeSet<ObjectId>,
        label: TransformLabel,
    ) -> Result<()> {
        let changed = changing(moves);
        let arranging = matches!(label, TransformLabel::Align | TransformLabel::Distribute);
        let apart = |message| refuse(if arranging { ARRANGED_APART } else { message });
        // 渐变先查，说得更具体
        if clips.known().any(|clipped| {
            clipped.shading && changed.contains_key(&clipped.id) && !clipped.follows(&changed)
        }) {
            return Err(apart(GRADIENT_CUT));
        }
        for &id in stays.iter().filter(|id| changed.contains_key(id)) {
            let (page, z) = self.locate(id)?;
            if !matches!(clips.pages.get(&page), Some(PageClips::Unreadable)) {
                continue;
            }
            let page_obj = self.doc.keep_page(page)?;
            let object = page_obj.object(z).ok_or(EditError::NoObject(id))?;
            if object.kind() == ObjectKind::Shading {
                return Err(refuse(GRADIENT_UNREADABLE));
            }
        }
        if clips.known().any(|clipped| {
            !clipped.follows(&changed) && clipped.texts().any(|text| changed.contains_key(&text))
        }) {
            return Err(apart(MOVE_CLIP_TEXT));
        }
        Ok(())
    }

    /// `moves` 里剪切跟着走的对象和剪它们的文字：从按内容流另解析的一份页面上摘下来、按各自的矩阵变换好，拿来换掉
    /// 原来的。撤销换回原来那个，数值一位不差。
    pub(super) fn moved_copies(
        &mut self,
        clips: &TextClips,
        moves: &[(ObjectId, Matrix)],
    ) -> Result<HashMap<ObjectId, DetachedObject>> {
        let changed = changing(moves);
        let mut copies = HashMap::new();
        for (&page, found) in &clips.pages {
            let PageClips::Known(list) = found else {
                continue;
            };
            let together: BTreeSet<ObjectId> = list
                .iter()
                .filter(|clipped| clipped.follows(&changed))
                .flat_map(|clipped| clipped.texts().chain([clipped.id]))
                .collect();
            if together.is_empty() {
                continue;
            }
            // 原有内容分成几条流的页要先理顺（本来改的时候也要做），副本记着的流序号才对得上
            if !together.iter().all(|id| self.created.contains(id)) {
                self.untangle(page)?;
            }
            let mut targets = together
                .iter()
                .map(|&id| Ok((self.locate(id)?.1, id)))
                .collect::<Result<Vec<_>>>()?;
            targets.sort_unstable();
            let places: Vec<usize> = targets.iter().map(|&(z, _)| z).collect();
            let fresh = self
                .reparsed_objects(page, &places)?
                .ok_or_else(|| refuse(UNCHANGEABLE))?;
            for (&(_, id), copy) in targets.iter().zip(fresh) {
                let Some(&matrix) = changed.get(&id) else {
                    continue;
                };
                let object = copy.as_object();
                object.transform(matrix)?;
                object.transform_clip_path(matrix);
                copies.insert(id, copy);
            }
        }
        Ok(copies)
    }

    /// 删除之前查：删掉剪别人的文字、留下被它剪的对象，剪切会丢。返回删完以后各页上应该是谁被哪些文字剪着，删完用
    /// [`Self::ensure_layouts`] 对一遍：删掉对象以后两行剪切文字可能挨到一起，PDFium 把它们写成一组，只被外层那行
    /// 剪着的对象就丢了剪切。
    pub(super) fn ensure_deletion_keeps_clips(&mut self, ids: &[ObjectId]) -> Result<ClipLayouts> {
        let clips = self.text_clips(ids.iter().copied())?;
        let gone: HashSet<ObjectId> = ids.iter().copied().collect();
        if clips.known().any(|clipped| {
            !gone.contains(&clipped.id) && clipped.texts().any(|text| gone.contains(&text))
        }) {
            return Err(refuse(DELETE_CLIP_TEXT));
        }
        Ok(clips.layouts_without(&gone))
    }

    /// 改字、改字体、重新生成之前查：`replaced` 换成新对象（新对象带不过文字剪切），`removed` 删掉，`shifted` 挪开
    /// （剪切不跟着走）。换掉被文字剪着的对象时报 `clipped_message`。返回值同
    /// [`Self::ensure_deletion_keeps_clips`]。
    pub(super) fn ensure_rewrite_keeps_clips(
        &mut self,
        replaced: &[ObjectId],
        removed: &[ObjectId],
        shifted: &[ObjectId],
        clipped_message: &str,
    ) -> Result<ClipLayouts> {
        let touched: HashSet<ObjectId> = replaced
            .iter()
            .chain(removed)
            .chain(shifted)
            .copied()
            .collect();
        let clips = self.text_clips(touched.iter().copied())?;
        if clips.known().any(|clipped| replaced.contains(&clipped.id)) {
            return Err(refuse(clipped_message));
        }
        if clips.known().any(|clipped| {
            !removed.contains(&clipped.id) && clipped.texts().any(|text| touched.contains(&text))
        }) {
            return Err(refuse(EDIT_CLIP_TEXT));
        }
        Ok(clips.layouts_without(&removed.iter().copied().collect()))
    }

    /// 改完以后 `expected` 里各页上谁被哪些文字剪着要和它一样，不一样报 `message`。
    pub(super) fn ensure_layouts(&mut self, expected: &ClipLayouts, message: &str) -> Result<()> {
        for (&page, layout) in expected {
            if self.clip_layout(page)?.as_ref() != Some(layout) {
                return Err(refuse(message));
            }
        }
        Ok(())
    }

    /// 第 `page` 页上谁被哪些文字剪着；页面解释不下去时是 `None`。
    pub(super) fn clip_layout(&mut self, page: usize) -> Result<Option<ClipLayout>> {
        Ok(match self.page_clips(page)? {
            None => Some(BTreeMap::new()),
            Some(PageClips::Unreadable) => None,
            Some(PageClips::Known(list)) => Some(layout_of(&list, &HashSet::new())),
        })
    }
}

#[cfg(test)]
mod tests;
