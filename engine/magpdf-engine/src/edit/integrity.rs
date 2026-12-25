//! 组件内容的校验值（《私有数据格式》4.5，算法见 [`crate::component_digest`]）：生成时记，读对象列表时查，
//! 我们自己改色时跟着重记。
//!
//! 查过的结果按对象编号记在 `Session::checked` 里，对象换掉、改色、改校验值时忘掉（见 [`Session::apply`]），
//! 页面重新解析时也忘掉（见 [`Session::reload`]），之后要用再查。查和记都要把那一页单独导出一次（和保存出来的
//! 内容一样）。解释不了内容的页不记、不判断；查不了、记不了只打日志，不耽误别的操作。

#[cfg(test)]
mod tests;

use std::collections::{BTreeMap, BTreeSet};

use pdfium_sys::{Document, ObjectKind, PageObject};

use super::{Atom, ChangeLog, ObjectId, ObjectSummary, Result, Session};
use crate::component::MARK;
use crate::component_digest::{Digester, HASH};

/// 查一个组件的结果。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Checked {
    /// 和记的校验值对得上。
    Same,
    /// 对不上：被别的软件改过。
    Changed,
    /// 判断不了：内容解释不了，或者认不出是导出页上的哪一个。
    Unknown,
}

/// 页序号 → 上面要查的对象：(编号, 层级序号)。
type ByPage = BTreeMap<usize, Vec<(ObjectId, usize)>>;

/// 组件对象认得出的样子：对象种类和 `/MagComponent` 里的全部参数（`hash` 也算）。不是组件时是 `None`。
fn tag(object: &PageObject<'_>) -> Option<String> {
    let mark = object.marks().find(|mark| mark.name() == MARK)?;
    let mut params: Vec<(String, String)> = mark
        .keys()
        .into_iter()
        .map(|key| {
            let value = format!("{:?}", mark.value(&key));
            (key, value)
        })
        .collect();
    params.sort_unstable();
    Some(format!("{:?} {params:?}", object.kind()))
}

impl Session<'_> {
    /// 给摘要里的组件填上有没有被别的软件改过。没查过的一起查，这一页只导出一次。太新的组件不查：新版本的校验值
    /// 怎么算这里不知道。
    pub(super) fn find_modified(&mut self, page: usize, summaries: &mut [ObjectSummary]) {
        let unchecked: Vec<(ObjectId, usize)> = summaries
            .iter()
            .filter(|summary| {
                summary.component.is_some()
                    && !summary.too_new
                    && !self.checked.contains_key(&summary.id)
            })
            .map(|summary| (summary.id, summary.z))
            .collect();
        if !unchecked.is_empty()
            && let Err(error) = self.check(page, &unchecked)
        {
            tracing::warn!(page, %error, "组件有没有被改过查不了");
        }
        for summary in summaries {
            summary.modified =
                !summary.too_new && self.checked.get(&summary.id) == Some(&Checked::Changed);
        }
    }

    /// 这个组件有没有被别的软件改过。
    pub(super) fn is_modified(&mut self, id: ObjectId) -> Result<bool> {
        if !self.checked.contains_key(&id) {
            let (page, z) = self.locate(id)?;
            self.check(page, &[(id, z)])?;
        }
        Ok(self.checked.get(&id) == Some(&Checked::Changed))
    }

    /// 查几个组件。没记校验值的不记结果（读一下标记就知道，不费事）。
    fn check(&mut self, page: usize, targets: &[(ObjectId, usize)]) -> Result<()> {
        let stamped: Vec<(ObjectId, usize, String)> = {
            let page_obj = self.doc.keep_page(page)?;
            targets
                .iter()
                .filter_map(|&(id, z)| Some((id, z, page_obj.object(z)?.mark_string(MARK, HASH)?)))
                .collect()
        };
        if stamped.is_empty() {
            return Ok(());
        }
        let zs: Vec<usize> = stamped.iter().map(|&(_, z, _)| z).collect();
        // 导出页上对象的先后通常和开着的页一样，先按层级序号对，对得上就是没改过
        let bytes = self.export_page(page)?;
        let count = self.doc.keep_page(page)?.object_count();
        let mut digests = Digester::new(bytes.clone()).map_or_else(
            || vec![None; zs.len()],
            |digester| digester.page(0, count, &zs),
        );
        // 对不上的按样子认一遍（见 [`Self::matched`]）
        let odd: Vec<usize> = (0..stamped.len())
            .filter(|&i| digests.get(i).and_then(Option::as_ref) != stamped.get(i).map(|s| &s.2))
            .collect();
        if !odd.is_empty() {
            let zs: Vec<usize> = odd.iter().filter_map(|&i| zs.get(i).copied()).collect();
            for (i, digest) in odd.into_iter().zip(self.matched(page, bytes, &zs)?) {
                if let Some(entry) = digests.get_mut(i) {
                    *entry = digest;
                }
            }
        }
        for ((id, _, stamp), digest) in stamped.into_iter().zip(digests) {
            let found = match digest {
                Some(digest) if digest == stamp => Checked::Same,
                Some(_) => Checked::Changed,
                None => Checked::Unknown,
            };
            self.checked.insert(id, found);
        }
        Ok(())
    }

    /// 这一页上层级序号是 `zs` 的几个组件现在的校验值，按导出的页面算（见 [`Self::matched`]）。
    fn digests(&self, page: usize, zs: &[usize]) -> Result<Vec<Option<String>>> {
        let bytes = self.export_page(page)?;
        self.matched(page, bytes, zs)
    }

    /// 按导出的页面 `bytes` 算层级序号是 `zs` 的几个组件的校验值。
    ///
    /// 导出的页按内容流的先后排对象，应该和开着的页一样。万一不一样（原版 PDFium 撤销删除以后就会），不能张冠李戴，
    /// 所以按 [`tag`] 对号。样子一样的几个算出来又不一样、先后也对不上时认不出是哪个，是 `None`。
    fn matched(&self, page: usize, bytes: Vec<u8>, zs: &[usize]) -> Result<Vec<Option<String>>> {
        let exported = Document::load_bytes(self.lib, bytes.clone(), None)?;
        let copy = exported.page(0)?;
        let page_obj = self.doc.keep_page(page)?;
        let count = page_obj.object_count();
        let unknown = || Ok(vec![None; zs.len()]);
        if copy.object_count() != count {
            return unknown();
        }
        let live: Vec<Option<String>> = (0..count)
            .map(|z| page_obj.object(z).and_then(|object| tag(&object)))
            .collect();
        // 样子 → (开着的页上的序号, 导出页上的序号)
        let mut groups: BTreeMap<&str, (Vec<usize>, Vec<usize>)> = zs
            .iter()
            .filter_map(|&z| Some((live.get(z)?.as_deref()?, Default::default())))
            .collect();
        for (z, tag) in live.iter().enumerate() {
            if let Some(tag) = tag
                && let Some((here, _)) = groups.get_mut(tag.as_str())
            {
                here.push(z);
            }
        }
        for index in 0..count {
            if let Some(tag) = copy.object(index).and_then(|object| tag(&object))
                && let Some((_, there)) = groups.get_mut(tag.as_str())
            {
                there.push(index);
            }
        }
        let Some(digester) = Digester::new(bytes) else {
            return unknown();
        };
        let needed: Vec<usize> = groups
            .values()
            .flat_map(|(_, there)| there)
            .copied()
            .collect();
        let computed: BTreeMap<usize, String> = needed
            .iter()
            .copied()
            .zip(digester.page(0, count, &needed))
            .filter_map(|(index, digest)| Some((index, digest?)))
            .collect();
        // 一组里算出来都一样的，不用认是哪个
        let alike: BTreeMap<&str, Option<&String>> = groups
            .iter()
            .filter(|(_, (here, there))| here.len() == there.len())
            .map(|(&tag, (_, there))| {
                let first = there.first().and_then(|index| computed.get(index));
                let same = there.iter().all(|index| computed.get(index) == first);
                (tag, first.filter(|_| same))
            })
            .collect();
        Ok(zs
            .iter()
            .map(|&z| {
                let tag = live.get(z)?.as_deref()?;
                match alike.get(tag).copied()? {
                    Some(digest) => Some(digest.clone()),
                    // 样子一样、内容不一样：先后没乱时按序号认
                    None => {
                        let (here, there) = groups.get(tag)?;
                        (here == there).then(|| computed.get(&z).cloned())?
                    }
                }
            })
            .collect())
    }

    /// 给刚生成的组件记校验值，按页面内容流实际写出来的算。`ids` 里不是组件的不管。
    pub(super) fn stamp(&mut self, ids: &[ObjectId]) {
        for &id in ids {
            self.checked.remove(&id);
        }
        for (page, list) in self.by_page(ids) {
            if let Err(error) = self.stamp_page(page, &list) {
                tracing::warn!(page, %error, "组件的校验值没记下来");
            }
        }
    }

    fn stamp_page(&mut self, page: usize, list: &[(ObjectId, usize)]) -> Result<()> {
        let page_obj = self.doc.keep_page(page)?;
        let components: Vec<(ObjectId, usize)> = list
            .iter()
            .copied()
            .filter(|&(_, z)| {
                page_obj
                    .object(z)
                    .is_some_and(|object| object.has_mark(MARK))
            })
            .collect();
        if components.is_empty() {
            return Ok(());
        }
        let zs: Vec<usize> = components.iter().map(|&(_, z)| z).collect();
        let digests = self.digests(page, &zs)?;
        for ((id, z), digest) in components.into_iter().zip(digests) {
            let Some(object) = page_obj.object(z) else {
                continue;
            };
            // 记不了的把可能带着的旧值去掉：没有比记错好
            match &digest {
                Some(digest) => object.set_mark_string(&self.doc, MARK, HASH, digest)?,
                None => object.remove_mark_param(MARK, HASH)?,
            }
            object.mark_modified()?;
            if digest.is_some() {
                self.checked.insert(id, Checked::Same);
            }
        }
        self.generate(page, &page_obj)
    }

    /// 改颜色之前：这几步里要改颜色（或者换上改好的副本）、内容直接画在页面上（不是内容组）、记着校验值的组件。
    /// 改色会让它们对不上，改完交给 [`Self::restamp`]。第二项是现在对得对得上：对得上的按新内容重记；判断不了的
    /// 去掉校验值（留着的话，以后能判断了会当成别的软件改过）。本来就对不上的不在里面，照旧提示。
    pub(super) fn restampable(&mut self, atoms: &[Atom]) -> Vec<(ObjectId, bool)> {
        let ids: Vec<ObjectId> = atoms
            .iter()
            .filter_map(|atom| match atom {
                Atom::Fill { id, .. } | Atom::Replace { id, .. } => Some(*id),
                _ => None,
            })
            .collect();
        let mut found = Vec::new();
        for (page, list) in self.by_page(&ids) {
            let stamped: Vec<(ObjectId, usize)> = {
                let Ok(page_obj) = self.doc.keep_page(page) else {
                    continue;
                };
                list.into_iter()
                    .filter(|&(_, z)| {
                        page_obj.object(z).is_some_and(|object| {
                            object.kind() != ObjectKind::Form
                                && object.mark_string(MARK, HASH).is_some()
                        })
                    })
                    .collect()
            };
            let unchecked: Vec<(ObjectId, usize)> = stamped
                .iter()
                .copied()
                .filter(|(id, _)| !self.checked.contains_key(id))
                .collect();
            if !unchecked.is_empty()
                && let Err(error) = self.check(page, &unchecked)
            {
                tracing::warn!(page, %error, "改色前查不了组件的校验值");
            }
            found.extend(
                stamped
                    .into_iter()
                    .filter_map(|(id, _)| match self.checked.get(&id) {
                        Some(Checked::Changed) => None,
                        state => Some((id, state == Some(&Checked::Same))),
                    }),
            );
        }
        found
    }

    /// 改完颜色按新内容重记校验值，加到同一步撤销里（撤销时一起换回原来的）。`list` 是 [`Self::restampable`] 给的。
    pub(super) fn restamp(&mut self, list: &[(ObjectId, bool)], atoms: &mut Vec<Atom>) {
        let ids: Vec<ObjectId> = list.iter().map(|&(id, _)| id).collect();
        let trusted: BTreeSet<ObjectId> = list
            .iter()
            .filter_map(|&(id, same)| same.then_some(id))
            .collect();
        for (page, list) in self.by_page(&ids) {
            if let Err(error) = self.restamp_page(page, &list, &trusted, atoms) {
                tracing::warn!(page, %error, "改色后组件的校验值没记下来");
            }
        }
    }

    fn restamp_page(
        &mut self,
        page: usize,
        list: &[(ObjectId, usize)],
        trusted: &BTreeSet<ObjectId>,
        atoms: &mut Vec<Atom>,
    ) -> Result<()> {
        let before: Vec<Option<String>> = {
            let page_obj = self.doc.keep_page(page)?;
            list.iter()
                .map(|&(_, z)| page_obj.object(z)?.mark_string(MARK, HASH))
                .collect()
        };
        let zs: Vec<usize> = list.iter().map(|&(_, z)| z).collect();
        let digests = self.digests(page, &zs)?;
        for ((&(id, _), before), after) in list.iter().zip(before).zip(digests) {
            // 改之前就判断不了的、重算不了的把旧值去掉：留着会被当成别的软件改过
            let after = after.filter(|_| trusted.contains(&id));
            let found = match after {
                Some(_) => Checked::Same,
                None => Checked::Unknown,
            };
            if before != after {
                let mut atom = Atom::Mark {
                    id,
                    key: HASH,
                    before,
                    after,
                };
                self.apply(&mut atom, true, &mut ChangeLog::default())?;
                atoms.push(atom);
            }
            self.checked.insert(id, found);
        }
        Ok(())
    }

    fn by_page(&self, ids: &[ObjectId]) -> ByPage {
        let mut pages = ByPage::new();
        for &id in ids {
            if let Ok((page, z)) = self.locate(id) {
                pages.entry(page).or_default().push((id, z));
            }
        }
        pages
    }
}
