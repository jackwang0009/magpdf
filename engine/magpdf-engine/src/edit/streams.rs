//! 页面内容流之间互相牵连的状态。
//!
//! 一页的 `/Contents` 可以是几条流，读的时候首尾相接当一条：前一条里设的颜色、字体、剪切，没关上的 `q`、`BT`，写了
//! 一半的操作数，后一条接着用。PDFium 只重写改到的那一条，写出来的自成一段（`q … Q`，用到的状态全写上）。两种情况
//! 会出错，内存里的页面都看不出来，存盘重开（或者这一页重新加载）才露馅：
//!
//! - **改原有的对象**：它那一条重写以后，后面几条接不上原来的状态，里面没碰过的对象就变色、挪位，甚至丢掉。保真校验
//!   （[`Session::check_fidelity`]）比的是整页每一条都重写的结果，所以第一次改这种页上原有的对象之前，先照校验时那样
//!   把整页重写一遍（[`Session::untangle`]）：各条互不依赖了，以后只重写其中一条也对。
//! - **往页面上加东西**：新的流接在最后面，原来的内容末尾留着没关上的剪切时，加上去的东西被剪掉。第一次往一页上加
//!   东西之前先试一下，会被剪就在原来的内容前后各加一条 `q`、`Q`（[`Session::fence`]），原来的流一个字节也不动。

use pdfium_sys::{ObjectKind, PageObject};

use super::{Atom, EditError, Original, Result, Session};

/// 原来的内容外面最多套几层 `q … Q`：一层关掉一个没关上的 `q`。
const MAX_WRAPS: usize = 32;

impl Original<'_> {
    /// 文件里第 `page` 页的内容是不是分成了几条流。没有原始字节可读（新建的文档、加密的文件）时当作是。
    fn has_split_content(&self, page: usize) -> bool {
        match &self.stream_guard {
            Some(Some(guard)) => guard
                .pages
                .get(page)
                .and_then(Option::as_ref)
                .is_none_or(|info| info.contents.stream_numbers().len() > 1),
            _ => true,
        }
    }
}

impl Session<'_> {
    /// 做 `atom` 这一步之前，把这一页的内容流理顺（见本模块的说明）。一页只做一次；撤销不退回去，画面和原来一样。
    pub(super) fn prepare_streams(&mut self, atom: &Atom, forward: bool) -> Result<()> {
        let page = match atom {
            Atom::Insert { slot, .. } if forward => return self.fence(slot.0),
            // 挪层级会把对象插进别的对象的流里，不管挪的是不是原有的
            Atom::Reorder { page, .. } => *page,
            _ => match atom.changed_objects(forward).first() {
                Some(id) if !self.created.contains(id) => self.locate(*id)?.0,
                _ => return Ok(()),
            },
        };
        self.untangle(page)
    }

    /// 内容分成几条流的页整页重写一遍。
    pub(super) fn untangle(&mut self, page: usize) -> Result<()> {
        // 过不了校验的页不许改原有对象，整页重写会写坏
        if self.untangled.contains(&page) || self.check_fidelity(page)?.is_some() {
            return Ok(());
        }
        let split = match self.imported.get(&page) {
            Some(&(source, at)) => self.imports[source].has_split_content(at),
            None => self.original.has_split_content(page),
        };
        if split {
            // 套 `q … Q` 会让流的序号往后挪，摘下来等着撤销的对象记着老的序号：要赶在改这一页之前
            self.fence(page)?;
            let count = {
                let page_obj = self.doc.keep_page(page)?;
                page_obj
                    .objects()
                    .try_for_each(|object| object.mark_modified())?;
                page_obj.generate_content()?;
                page_obj.object_count()
            };
            if self.doc.load_page(page)?.object_count() != count {
                return Err(EditError::Pdfium(pdfium_sys::Error::PageObject));
            }
            self.reload(page);
        }
        self.untangled.insert(page);
        Ok(())
    }

    /// 原来的内容末尾留着没关上的剪切时，在它外面套 `q … Q`。
    pub(super) fn fence(&mut self, page: usize) -> Result<()> {
        // 试探本身就要生成内容流
        self.writable(page)?;
        if self.fenced.contains(&page) {
            return Ok(());
        }
        for _ in 0..MAX_WRAPS {
            if self.end_is_clear(page)? {
                break;
            }
            self.doc.keep_page(page)?.wrap_content()?;
            self.reload(page);
        }
        self.fenced.insert(page);
        Ok(())
    }

    /// 加在这一页最上面的东西，存盘重开以后会不会被原来的内容剪掉：放一个和页面一样大的方块试一下，再拿走。
    fn end_is_clear(&self, page: usize) -> Result<bool> {
        let page_obj = self.doc.keep_page(page)?;
        let area = page_obj
            .bounding_box()
            .unwrap_or_else(|| page_obj.media_box());
        let probe = PageObject::new_path(area.left, area.bottom)
            .ok_or(EditError::Pdfium(pdfium_sys::Error::PageObject))?;
        probe.line_to(area.right, area.bottom)?;
        probe.line_to(area.right, area.top)?;
        probe.line_to(area.left, area.top)?;
        probe.close_path()?;
        probe.set_path_fill(true, false)?;
        let count = page_obj.object_count();
        page_obj.insert_object_at(probe, count)?;
        let clear = page_obj
            .generate_content()
            .and_then(|()| self.doc.load_page(page))
            .map(|fresh| {
                // 个数对不上的不归这里管
                fresh.object_count() != count + 1
                    || fresh.object(count).is_some_and(|object| {
                        object.kind() != ObjectKind::Path || object.clip_path_count() == 0
                    })
            });
        page_obj.detach_at(count)?;
        page_obj.generate_content()?;
        Ok(clear?)
    }

    /// 内容流在一直开着的那一份外面改过，或者它内存里的状态走了样（标记“改过”是乘一个单位矩阵，渐变对象的包围盒会
    /// 跟着变）：关掉，下次用到时按内容流重新解析。改动都要已经写进内容流。
    pub(super) fn reload(&mut self, page: usize) {
        self.colors.touch(page);
        self.doc.release_page(page);
    }
}

#[cfg(test)]
mod tests;
