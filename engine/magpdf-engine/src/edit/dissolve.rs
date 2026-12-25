//! 解散组件（《接口协议》6.5 `comp.dissolve`，用户手册 9.7）。
//!
//! 组件身上记参数的 `/MagComponent` 标记（套打的字段名、填写顺序也记在里面）去掉以后就是普通对象。内容是 Form 的
//! 组件还要拆开，办法同 `edit.explodeForm`（[`super::form_explode`]，有同样的画面核对），拆出来的几个编成一组，
//! 组件自己的名称、锁定记到组上；只有一个时不编组。拆开会走样的只去掉标记，留成内容组。画成路径的（Code 128）、
//! 单个文字对象（日期）只去掉标记。几个组件、几页记成一步撤销。
//!
//! 文字章拆不开、总是留成内容组：它整个按正片叠底画（叠在文字上，底下的字还看得见），PDFium 画这样的 Form 是先单独
//! 画好再叠上去，里面字形对齐的像素和拆开以后直接画在页面上差出大半个像素，画面核对过不去。

use std::collections::BTreeSet;

use pdfium_sys::ObjectKind;

use super::grouping::{self, Meta, new_group_id, page_metas};
use super::{Atom, Change, ChangeLog, EditError, KEPT_PAGES, ObjectId, Result, Session};
use crate::component::MARK as COMPONENT_MARK;

/// 解散的结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Dissolved {
    /// 解散了几个组件。
    pub dissolved: u32,
    /// 其中拆不开、只去掉标记留成内容组的几个。
    pub kept_whole: u32,
    /// 解散出来的对象（留成内容组的、只去掉标记的是原来的编号），从下到上，几页的按页的先后。
    pub ids: Vec<ObjectId>,
}

impl ChangeLog {
    /// 把另一份记录并进来：有一步要核对过了才算数时先记在另一份上。
    fn absorb(&mut self, other: ChangeLog) {
        for (page, change) in other.pages {
            let into = self.page(page);
            into.added.extend(change.added);
            into.removed.extend(change.removed);
            into.modified.extend(change.modified);
        }
        for (page, area) in other.areas {
            self.painted(page, area);
        }
        self.pages_changed |= other.pages_changed;
    }
}

impl Session<'_> {
    /// 解散 `ids` 里的组件，别的对象不动。一个组件都没有时是 [`EditError::Argument`]；组件锁着、所在的页不能改原有
    /// 内容时整条命令不做。中途有一个做不成（不是拆不开那种）时撤回做过的，文档和版本号都不变。
    pub fn dissolve(&mut self, ids: &[ObjectId]) -> Result<(Dissolved, Change)> {
        self.doc.release_pages(KEPT_PAGES);
        let components = self.components_among(ids)?;
        if components.is_empty() {
            return Err(EditError::Argument("选中的对象里没有组件".to_owned()));
        }
        for &id in &components {
            self.ensure_unlocked(id)?;
        }
        self.ensure_not_locked(&components)?;
        let pages = components
            .iter()
            .map(|&id| Ok(self.locate(id)?.0))
            .collect::<Result<BTreeSet<usize>>>()?;
        for page in pages {
            if let Some(reason) = self.check_fidelity(page)? {
                return Err(EditError::PageNotEditable { page, reason });
            }
        }

        let before_next_id = self.next_id;
        let mut atoms = Vec::new();
        let mut log = ChangeLog::default();
        match self.dissolve_each(&components, &mut atoms, &mut log) {
            Ok(done) => {
                let label = match done.dissolved {
                    1 => "解散组件".to_owned(),
                    count => format!("解散 {count} 个组件"),
                };
                self.record(label, atoms);
                Ok((done, log.finish(self.version)))
            }
            Err(error) => {
                if let Err(undo) = self.run(&mut atoms, false, &mut ChangeLog::default()) {
                    tracing::error!(error = %undo, "解散组件做到一半撤不回去");
                }
                self.next_id = before_next_id;
                Err(error)
            }
        }
    }

    /// `ids` 里带组件标记的对象（去掉重复的），按页的先后、从下到上。对象不在是 [`EditError::NoObject`]。
    fn components_among(&self, ids: &[ObjectId]) -> Result<Vec<ObjectId>> {
        let mut found = Vec::new();
        for &id in ids.iter().collect::<BTreeSet<_>>() {
            let (page, z) = self.locate(id)?;
            let page_obj = self.doc.keep_page(page)?;
            let object = page_obj.object(z).ok_or(EditError::NoObject(id))?;
            if object.mark_string(COMPONENT_MARK, "type").is_some() {
                let shown = self.order.iter().position(|&at| at == page);
                found.push((shown, z, id));
            }
        }
        found.sort_unstable();
        Ok(found.into_iter().map(|(_, _, id)| id).collect())
    }

    /// 一个一个解散，做过的步子记进 `atoms`、变化记进 `log`。
    fn dissolve_each(
        &mut self,
        components: &[ObjectId],
        atoms: &mut Vec<Atom>,
        log: &mut ChangeLog,
    ) -> Result<Dissolved> {
        let mut ids = Vec::new();
        let mut kept_whole = 0;
        for &id in components {
            let (page, z) = self.locate(id)?;
            let (is_form, meta) = {
                let page_obj = self.doc.keep_page(page)?;
                let object = page_obj.object(z).ok_or(EditError::NoObject(id))?;
                (object.kind() == ObjectKind::Form, Meta::read(&object))
            };
            if is_form {
                match self.dissolve_form(id, page, z, &meta, log) {
                    Ok((children, atom)) => {
                        atoms.push(atom);
                        ids.extend(children);
                        continue;
                    }
                    Err(EditError::FormNotExplodable(reason)) => {
                        tracing::debug!(%reason, "解散组件：拆不开，只去掉组件标记");
                        kept_whole += 1;
                    }
                    Err(error) => return Err(error),
                }
            }
            self.strip_component(id, atoms, log)?;
            ids.push(id);
        }
        Ok(Dissolved {
            dissolved: u32::try_from(components.len()).unwrap_or(u32::MAX),
            kept_whole,
            ids,
        })
    }

    /// 拆开内容是 Form 的组件。拆不开时是 [`EditError::FormNotExplodable`]，页面没动。
    fn dissolve_form(
        &mut self,
        id: ObjectId,
        page: usize,
        z: usize,
        meta: &Meta,
        log: &mut ChangeLog,
    ) -> Result<(Vec<ObjectId>, Atom)> {
        self.doc.release_pages(KEPT_PAGES);
        let screened = self.screen_form(id, page, z, true)?;
        let group = if screened.kinds.len() > 1 {
            Some(new_group_id(&page_metas(&self.doc.keep_page(page)?)))
        } else {
            None
        };
        let mut local = ChangeLog::default();
        let done = self.explode_step(id, page, z, &screened, &mut local, |doc, children| {
            grouping::dress_dissolved(
                doc,
                children,
                group.as_deref(),
                meta.name.as_deref(),
                meta.locked,
                meta.no_print,
            )
        })?;
        log.absorb(local);
        if meta.no_print {
            self.hides_on(page);
        }
        Ok(done)
    }
}

#[cfg(test)]
mod tests;
