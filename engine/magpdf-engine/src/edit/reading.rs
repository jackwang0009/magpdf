//! 按内容流解释出来、PDFium 问不出来的几样：对象所在的图层名（[`super::layers`]）、画的时候的混合模式
//! （[`super::blend`]）。要把这一页单独导出来解一遍，结果记到这一页下次改动为止。

use std::sync::Arc;

use magpdf_ipc::messages::BlendMode;

use super::blend::content_blends;
use super::layers::content_layers;
use super::{Result, Session};

/// 解过内容流的页记几页。
const CACHE_PAGES: usize = 4;

/// 一页上解出来的。下标是层级。
#[derive(Debug)]
pub(super) struct Reading {
    pub(super) layers: Vec<Option<String>>,
    pub(super) blends: Vec<BlendMode>,
}

/// 最近解过的几页：（页, 那时改过几次, 结果）。解不下去的页结果是 `None`。
#[derive(Debug, Default)]
pub(super) struct ReadingCache(Vec<(usize, u64, Option<Arc<Reading>>)>);

impl Session<'_> {
    /// 这一页解内容流的结果；解释不下去、对象个数和 PDFium 的对不上时是 `None`。
    pub(super) fn reading(&self, page: usize) -> Result<Option<Arc<Reading>>> {
        let revision = self.colors.revision(page);
        {
            let mut cache = self.readings.borrow_mut();
            if let Some(at) = cache
                .0
                .iter()
                .position(|&(p, r, _)| p == page && r == revision)
            {
                let entry = cache.0.remove(at);
                let reading = entry.2.clone();
                cache.0.push(entry);
                return Ok(reading);
            }
        }
        let reading = self.parse_page(page)?.map(|(pdf, info, map)| {
            Arc::new(Reading {
                layers: content_layers(&pdf, &info, &map),
                blends: content_blends(&map),
            })
        });
        let mut cache = self.readings.borrow_mut();
        cache.0.retain(|&(p, ..)| p != page);
        cache.0.push((page, revision, reading.clone()));
        let excess = cache.0.len().saturating_sub(CACHE_PAGES);
        cache.0.drain(..excess);
        Ok(reading)
    }
}
