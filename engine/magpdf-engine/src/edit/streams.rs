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
//!   末尾留着没画完的路径（后面没接填、描、`n`，可能还带着 `W`）时，`q`、`Q` 拦不住：加上去的第一条路径和它并在
//!   一起，没画出来的那部分跟着画出来。这样的页先另起一条流用 `n` 结束掉（[`Session::end_path`]）。

use pdfium_sys::{ObjectKind, PageObject};

use super::{Atom, EditError, Original, Result, Session};

/// 原来的内容外面最多套几层 `q … Q`：一层关掉一个没关上的 `q`。
const MAX_WRAPS: usize = 32;

/// 试探用的方块有几个点（四个角，再加回到起点的一点）。生成器把它写成 `re`，解析出来也是这几个。
const PROBE_POINTS: usize = 5;

/// 原来的内容末尾对接在后面的东西有什么影响（见 [`Session::probe`]）。
struct Tail {
    /// 加上去的东西会被剪掉。
    clips: bool,
    /// 留着没画完的路径：加上去的路径会和它并在一起。
    open_path: bool,
}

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

    /// 原来的内容末尾留着没画完的路径时先结束它，留着没关上的剪切时在它外面套 `q … Q`。
    pub(super) fn fence(&mut self, page: usize) -> Result<()> {
        // 试探本身就要生成内容流
        self.writable(page)?;
        if self.fenced.contains(&page) {
            return Ok(());
        }
        let mut wraps = 0;
        let mut ended = false;
        while wraps < MAX_WRAPS {
            let tail = self.probe(page)?;
            if tail.open_path && !ended {
                // 试探方块并着那条路径时剪切也看不准：结束掉再试
                self.end_path(page)?;
                ended = true;
                continue;
            }
            if !tail.clips {
                break;
            }
            self.doc.keep_page(page)?.wrap_content()?;
            self.reload(page);
            wraps += 1;
        }
        self.fenced.insert(page);
        Ok(())
    }

    /// 加在这一页最上面的东西，存盘重开以后是什么样：放一个和页面一样大的方块，按内容流重新解析看一下，再拿走。
    fn probe(&self, page: usize) -> Result<Tail> {
        let page_obj = self.doc.keep_page(page)?;
        let area = page_obj
            .bounding_box()
            .unwrap_or_else(|| page_obj.media_box());
        let square = PageObject::new_path(area.left, area.bottom)
            .ok_or(EditError::Pdfium(pdfium_sys::Error::PageObject))?;
        square.line_to(area.right, area.bottom)?;
        square.line_to(area.right, area.top)?;
        square.line_to(area.left, area.top)?;
        square.line_to(area.left, area.bottom)?;
        square.close_path()?;
        square.set_path_fill(true, false)?;
        let count = page_obj.object_count();
        page_obj.insert_object_at(square, count)?;
        let tail = page_obj
            .generate_content()
            .and_then(|()| self.doc.load_page(page))
            .map(|fresh| {
                // 个数对不上的不归这里管
                let square = (fresh.object_count() == count + 1)
                    .then(|| fresh.object(count))
                    .flatten()
                    .filter(|object| object.kind() == ObjectKind::Path);
                Tail {
                    clips: square
                        .as_ref()
                        .is_some_and(|object| object.clip_path_count() > 0),
                    open_path: square
                        .and_then(|object| object.path_segments())
                        .is_some_and(|segments| segments.len() > PROBE_POINTS),
                }
            });
        page_obj.detach_at(count)?;
        page_obj.generate_content()?;
        Ok(tail?)
    }

    /// 另起一条流画一段不填不描的路径，把原来内容末尾没画完的路径（连它带着的 `W`）结束掉。单独生成一次：和加上去
    /// 的东西写在同一条流里的话，撤销时那条流删掉，它也跟着没了。撤销不退回它：它什么也不画。
    fn end_path(&mut self, page: usize) -> Result<()> {
        {
            let page_obj = self.doc.keep_page(page)?;
            let path = PageObject::new_path(0.0, 0.0)
                .ok_or(EditError::Pdfium(pdfium_sys::Error::PageObject))?;
            path.line_to(1.0, 1.0)?;
            let count = page_obj.object_count();
            page_obj.insert_object_at(path, count)?;
            page_obj.generate_content()?;
        }
        // 按内容流解析不出这一段（不填不描的路径不出对象）：关掉，下次重新解析
        self.reload(page);
        Ok(())
    }

    /// 内容流在一直开着的那一份外面改过，或者它内存里的状态走了样（标记“改过”是乘一个单位矩阵，渐变对象的包围盒会
    /// 跟着变）：关掉，下次用到时按内容流重新解析。改动都要已经写进内容流。
    pub(super) fn reload(&mut self, page: usize) {
        self.colors.touch(page);
        self.doc.release_page(page);
        // 重新解析以后编号按层级位置认对象，记着的“有没有被改过”下次重查
        for id in self.ids.get(&page).into_iter().flatten() {
            self.checked.remove(id);
        }
    }
}

#[cfg(test)]
mod tests;
