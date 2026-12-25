//! 屏幕上画表单域用的缓存（《接口协议》12.3）。PDFium 渲染页面时不画表单域，[`Session::screen_forms`] 做出只有表单域的
//! 一页，按页记在这里，画完页面叠上去（瓦片、缩略图、吸色）。
//!
//! 有要画的页只记最近用过的几页（[`MAX_LAYERS`]、[`MAX_BYTES`]），[`IDLE`] 没用就放掉；没有要画的页只记一个记号，
//! 只看一次。文档关了一起丢（[`PageCache::forget_doc`]）。

use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant};

use magpdf_engine::edit::{EditError, Session};
use pdfium_sys::{Annotation, Document, Library, PageGeometry};

/// 最多记几页的表单域层。
const MAX_LAYERS: usize = 32;
/// 这些层的文件加起来最多多大：和界面的瓦片缓存（96 MB）一个量级。
const MAX_BYTES: usize = 64 * 1024 * 1024;
/// 多久没用就放掉。
const IDLE: Duration = Duration::from_secs(5 * 60);

/// 页面表单域层的缓存。
pub type FormLayers = PageCache<Document<'static>>;

/// 按（文档，PDFium 的页序号）记着的东西。`T` 是一层的内容。
pub struct PageCache<T> {
    layers: HashMap<(u32, usize), Kept<T>>,
    /// 看过、没有要画的表单域（或者做不出来）的页。表单域只会跟着页面一起进来，页序号在会话里不复用，记一次就够。
    none: HashSet<(u32, usize)>,
}

struct Kept<T> {
    /// 做这一层时页面的样子：旋转、裁剪变了要重做。
    geometry: PageGeometry,
    value: T,
    bytes: usize,
    used: Instant,
}

impl<T> Default for PageCache<T> {
    fn default() -> Self {
        Self {
            layers: HashMap::new(),
            none: HashSet::new(),
        }
    }
}

impl<T> PageCache<T> {
    /// 记着的、和现在的页面对得上的那一层。
    fn get(&mut self, key: (u32, usize), geometry: PageGeometry, now: Instant) -> Option<&mut T> {
        let kept = self.layers.get_mut(&key)?;
        if kept.geometry != geometry {
            return None;
        }
        kept.used = now;
        Some(&mut kept.value)
    }

    /// 记下一层，超出上限时丢最久没用的（这一层留着）。
    fn put(
        &mut self,
        key: (u32, usize),
        geometry: PageGeometry,
        (value, bytes): (T, usize),
        now: Instant,
    ) {
        self.layers.insert(
            key,
            Kept {
                geometry,
                value,
                bytes,
                used: now,
            },
        );
        while self.layers.len() > MAX_LAYERS
            || self.layers.values().map(|kept| kept.bytes).sum::<usize>() > MAX_BYTES
        {
            let oldest = self
                .layers
                .iter()
                .filter(|&(&other, _)| other != key)
                .min_by_key(|(_, kept)| kept.used)
                .map(|(&other, _)| other);
            let Some(oldest) = oldest else {
                return;
            };
            self.layers.remove(&oldest);
        }
    }

    /// 文档关了，它的记录一起丢。
    pub fn forget_doc(&mut self, doc_id: u32) {
        self.layers.retain(|&(doc, _), _| doc != doc_id);
        self.none.retain(|&(doc, _)| doc != doc_id);
    }

    /// 放掉好久没用的层。
    pub fn expire(&mut self, now: Instant) {
        self.layers
            .retain(|_, kept| now.saturating_duration_since(kept.used) < IDLE);
    }

    /// 最早什么时候有层要过期。
    pub fn next_expiry(&self) -> Option<Instant> {
        self.layers.values().map(|kept| kept.used + IDLE).min()
    }
}

impl FormLayers {
    /// 这一页要叠的表单域层（只有一页的文件）；没有要画的表单域时是 `None`。第一次问时做好记着。
    pub fn of_page(
        &mut self,
        lib: &'static Library,
        doc_id: u32,
        session: &mut Session<'static>,
        page: usize,
    ) -> Option<&Document<'static>> {
        let key = (doc_id, page);
        if self.none.contains(&key) {
            return None;
        }
        // 页打不开的不记：渲染那边照样报错
        let live = session.page(page).ok()?;
        let geometry = PageGeometry {
            index: page,
            width: live.width(),
            height: live.height(),
            rotation: live.rotation(),
            bounds: live.bounding_box(),
        };
        let now = Instant::now();
        if self.get(key, geometry, now).is_none() {
            let shown = live.annotations().iter().any(Annotation::shown_on_screen);
            drop(live);
            match shown.then(|| build(lib, session, page)).flatten() {
                Some(layer) => self.put(key, geometry, layer, now),
                None => {
                    self.layers.remove(&key);
                    self.none.insert(key);
                    return None;
                }
            }
        }
        self.layers.get(&key).map(|kept| &kept.value)
    }
}

/// 做一页的表单域层，回文档和它的文件大小。做不出来时记一笔日志、当没有：页面照样显示。
pub fn build<'lib>(
    lib: &'lib Library,
    session: &Session<'_>,
    page: usize,
) -> Option<(Document<'lib>, usize)> {
    let loaded = session.screen_forms(page).and_then(|bytes| {
        let Some(bytes) = bytes else {
            return Ok(None);
        };
        let len = bytes.len();
        let doc = Document::load_bytes(lib, bytes, None).map_err(EditError::Source)?;
        Ok(Some((doc, len)))
    });
    loaded.unwrap_or_else(|error| {
        tracing::warn!("第 {} 页的表单域画不出来：{error}", page + 1);
        None
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn geometry(width: f32) -> PageGeometry {
        PageGeometry {
            index: 0,
            width,
            height: 100.0,
            rotation: 0,
            bounds: None,
        }
    }

    #[test]
    fn layers_beyond_the_count_or_size_limits_drop_the_least_recently_used() {
        let start = Instant::now();
        let mut cache: PageCache<usize> = PageCache::default();
        for page in 0..MAX_LAYERS {
            let at = start + Duration::from_secs(page as u64);
            cache.put((1, page), geometry(100.0), (page, 10), at);
        }
        // 第 0 页刚用过，下一个进来时丢第 1 页
        let later = start + Duration::from_secs(1000);
        assert_eq!(cache.get((1, 0), geometry(100.0), later), Some(&mut 0));
        cache.put((1, 100), geometry(100.0), (100, 10), later);
        assert_eq!(cache.layers.len(), MAX_LAYERS);
        assert!(cache.layers.contains_key(&(1, 0)));
        assert!(!cache.layers.contains_key(&(1, 1)));

        // 一层就超过总大小时，别的都丢掉，它自己留着
        cache.put((2, 0), geometry(100.0), (0, MAX_BYTES + 1), later);
        assert_eq!(cache.layers.len(), 1);
        assert!(cache.layers.contains_key(&(2, 0)));
    }

    #[test]
    fn layers_are_rebuilt_after_the_page_changes_and_dropped_when_idle_or_closed() {
        let start = Instant::now();
        let mut cache: PageCache<usize> = PageCache::default();
        cache.put((1, 0), geometry(100.0), (7, 10), start);
        cache.put(
            (2, 0),
            geometry(100.0),
            (8, 10),
            start + Duration::from_secs(60),
        );
        cache.none.insert((1, 1));
        assert_eq!(cache.get((1, 0), geometry(120.0), start), None);
        assert_eq!(cache.next_expiry(), Some(start + IDLE));
        cache.expire(start + IDLE);
        assert_eq!(cache.layers.len(), 1);
        cache.forget_doc(2);
        cache.forget_doc(1);
        assert!(cache.layers.is_empty() && cache.none.is_empty());
        assert_eq!(cache.next_expiry(), None);
    }
}
