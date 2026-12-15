//! 骑缝章（《组件参数定义》4.11）：把一枚印章图片按页数切成竖条，每页盖一条；删的时候可以把同一组的
//! 分片连同别的页上的一起删掉。
//!
//! 每一片是一个图片印章对象（[`crate::image_component`]），`/MagImage` 标记里除了名字、`kind`（`seal`）、
//! 不透明度，还有组标识 `GID` 和 `Part`（`i/n`：第 i 个页的那一片，共 n 片）。几页一起盖是一条命令，
//! 撤销一步全拿掉，重做一步全回来。
//!
//! 删的时候要找同一组的别的分片，它们可能在界面从没载入过的页上，所以引擎自己记一份登记
//! （[`SeamRegistry`]）：这次会话里盖的、删分片时碰到的都登记进去，登记不全就把还没扫过的页一页页扫过去，
//! 只看图片对象的标记，不渲染。

use std::collections::{BTreeMap, BTreeSet};
use std::hash::{BuildHasher, Hasher, RandomState};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use pdfium_sys::PageGeometry;

use super::{Atom, Change, ChangeLog, EditError, KEPT_PAGES, ObjectId, Result, Session, page_ids};
use crate::component::ComponentProblem;
use crate::image_component::{SealPicture, SeamEdge, SeamPart, StripRect};

/// 一次最多盖多少页。和协议里的 `SEAM_SEAL_MAX_PAGES` 一样（引擎进程那边有一条测试对着）。
pub const SEAM_MAX_PAGES: usize = 200;
/// 整枚印章的宽能填的范围（mm）。
pub const SEAM_WIDTH_MIN_MM: f64 = 20.0;
pub const SEAM_WIDTH_MAX_MM: f64 = 100.0;
/// 每一片至少多宽（mm），再窄引擎不收。
pub const SEAM_STRIP_MIN_MM: f64 = 0.5;
/// 比大小时留的余地（pt）：界面用 f64 把毫米换成 pt、再转成 f32 发过来，刚好在边界上的数
/// 不能因为这一点误差被拒。
const TOLERANCE: f64 = 0.01;
/// 每毫米多少 pt。
const PT_PER_MM: f64 = 72.0 / 25.4;

fn problem(key: &'static str, message: String) -> ComponentProblem {
    ComponentProblem { key, message }
}

/// 检查整枚印章的宽和印章顶边的位置。不涉及页面和图片，读图片之前就能查。
/// 宽要有限、在 20–100 mm 之间；`top` 要有限、不能是负的。边界上都留 0.01 pt 的余地。
pub fn check_seam_numbers(
    width: f32,
    top: Option<f32>,
) -> std::result::Result<(), ComponentProblem> {
    let (min, max) = (SEAM_WIDTH_MIN_MM * PT_PER_MM, SEAM_WIDTH_MAX_MM * PT_PER_MM);
    let wide = f64::from(width);
    if !width.is_finite() || wide < min - TOLERANCE || wide > max + TOLERANCE {
        return Err(problem(
            "width",
            format!("印章宽度要在 {SEAM_WIDTH_MIN_MM} 到 {SEAM_WIDTH_MAX_MM} mm 之间"),
        ));
    }
    if let Some(top) = top
        && (!top.is_finite() || f64::from(top) < -TOLERANCE)
    {
        return Err(problem(
            "top",
            "印章顶边离页面顶边的距离不能是负数".to_owned(),
        ));
    }
    Ok(())
}

/// 图片够不够切、切出来每一片够不够宽。和页面无关。
fn check_cut(
    picture: &SealPicture,
    count: usize,
    width: f32,
) -> std::result::Result<(), ComponentProblem> {
    if (picture.width() as usize) < count {
        return Err(problem("src", format!("印章图片太小，切不成 {count} 条")));
    }
    // 各条差不多宽，最多差一列：看最窄的一条
    let narrowest = (0..count)
        .map(|i| {
            let (from, to) = picture.strip_columns(count, i);
            to - from
        })
        .min()
        .unwrap_or(0);
    let strip = f64::from(width) * f64::from(narrowest) / f64::from(picture.width());
    if strip < SEAM_STRIP_MIN_MM * PT_PER_MM - TOLERANCE {
        return Err(problem(
            "pages",
            format!("页数太多，每一条不到 {SEAM_STRIP_MIN_MM} mm"),
        ));
    }
    Ok(())
}

/// 新的组标识：16 个十六进制字符。系统随机的种子、时间、进程号和一个只增不减的计数搅在一起，
/// 同一个进程里不会给出两个一样的。
fn new_group_id() -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let mut hasher = RandomState::new().build_hasher();
    hasher.write_u64(COUNTER.fetch_add(1, Ordering::Relaxed));
    hasher.write_u128(
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |elapsed| elapsed.as_nanos()),
    );
    hasher.write_u32(std::process::id());
    format!("{:016x}", hasher.finish())
}

/// 一次盖骑缝章的结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SeamPlaced {
    /// 各页那一片的对象编号，和请求的页一一对应。
    pub ids: Vec<ObjectId>,
    /// 这一次盖的这一组共用的标识。
    pub group: String,
}

/// 整枚印章在每一页上怎么摆。
#[derive(Debug, Clone, Copy)]
struct Layout {
    edge: SeamEdge,
    /// 整枚印章的高（pt）。
    stamp_height: f32,
    /// 印章顶边离页面顶边（pt）；`None` 是每页各自上下居中。
    top: Option<f32>,
}

impl Layout {
    /// 宽 `strip_width` 的一片在显示宽高 `page` 的页上的位置：贴着页面的右边（或左边）。
    fn rect(self, strip_width: f32, page: (f32, f32)) -> StripRect {
        let (page_width, page_height) = page;
        StripRect {
            left: match self.edge {
                SeamEdge::Right => page_width - strip_width,
                SeamEdge::Left => 0.0,
            },
            top: self
                .top
                .unwrap_or((page_height - self.stamp_height) / 2.0)
                .max(0.0),
            width: strip_width,
            height: self.stamp_height,
        }
    }
}

/// 一组骑缝章里引擎知道的分片。
#[derive(Debug)]
struct SeamGroup {
    /// 一共几片（分片的 `Part` 里写的）。
    count: u32,
    /// 已知的分片：对象编号 → 在哪一页（PDFium 的页序号，分片不会换页）。
    members: BTreeMap<ObjectId, usize>,
}

/// 引擎知道的骑缝章分片，删分片时用来找同一组的别的分片。登记只增不减：分片删了（或者所在的页删了）
/// 不用从里面去掉，用的时候看它现在还在不在页上。
#[derive(Debug, Default)]
pub(super) struct SeamRegistry {
    groups: BTreeMap<String, SeamGroup>,
    /// 整页扫过的页（PDFium 的页序号）。这些页上的分片都已经登记了。
    scanned: BTreeSet<usize>,
}

impl SeamRegistry {
    fn add(&mut self, part: &SeamPart, id: ObjectId, page: usize) {
        let group = self
            .groups
            .entry(part.group.clone())
            .or_insert_with(|| SeamGroup {
                count: part.count,
                members: BTreeMap::new(),
            });
        group.count = group.count.max(part.count);
        group.members.insert(id, page);
    }
}

impl Session<'_> {
    /// 盖骑缝章：`picture` 按 `pages` 的个数切成竖条，第 k 个页拿一条，各条拼起来是 `width`（pt）宽的整枚印章。
    /// `edge` 是 `Right` 时第 k 个页拿第 k 条竖条（最左边的一条给第 1 个页），条的右边贴着页面的右边；
    /// 是 `Left` 时第 k 个页拿第 n−1−k 条，条的左边贴着页面的左边。`top` 是印章顶边离页面顶边的距离，
    /// 省略时每一页各自上下居中。位置按页面显示出来的方向算。
    ///
    /// 几页一起盖是一条命令（历史记录里叫“盖骑缝章”）：中途哪一页失败，前面放上去的都撤回，文档和版本号不变。
    /// 参数不对的（页数、宽、位置、图片切不成）在动文档之前就报错，错误里的 `key` 是出问题的参数
    /// （`width`、`top`、`src`、`pages`）。新的分片是本次会话新加的对象，只能叠加内容的页上也能盖。
    /// 页序号要在文档里（调用方查过，这里再查一遍）。
    pub fn place_seam_seal(
        &mut self,
        pages: &[usize],
        picture: &SealPicture,
        edge: SeamEdge,
        width: f32,
        top: Option<f32>,
    ) -> Result<(SeamPlaced, Change)> {
        let count = pages.len();
        if !(2..=SEAM_MAX_PAGES).contains(&count) {
            return Err(EditError::Argument(format!(
                "骑缝章要盖 2 到 {SEAM_MAX_PAGES} 页，现在选了 {count} 页"
            )));
        }
        if pages.iter().collect::<BTreeSet<_>>().len() != count {
            return Err(EditError::Argument("骑缝章的页不能重复".to_owned()));
        }
        if let Some(page) = pages.iter().find(|page| !self.has_page(**page)) {
            return Err(EditError::Argument(format!("第 {} 页不在文档里", page + 1)));
        }
        check_seam_numbers(width, top).map_err(EditError::Component)?;
        check_cut(picture, count, width).map_err(EditError::Component)?;
        let stamp_height =
            f64::from(width) * f64::from(picture.height()) / f64::from(picture.width());
        for &page in pages {
            self.check_seam_fits(page, stamp_height, top)?;
        }

        let mut group = new_group_id();
        while self.seams.groups.contains_key(&group) {
            group = new_group_id();
        }
        let layout = Layout {
            edge,
            stamp_height: stamp_height as f32,
            top,
        };
        let mut atoms: Vec<Atom> = Vec::with_capacity(count);
        let mut ids: Vec<ObjectId> = Vec::with_capacity(count);
        let mut log = ChangeLog::default();
        for (k, &page) in pages.iter().enumerate() {
            // 盖在右边：第 k 个页拿第 k 条竖条；盖在左边：拿倒数第 k 条。`Part` 里的 index 只看页的先后。
            let strip = match edge {
                SeamEdge::Right => k,
                SeamEdge::Left => count - 1 - k,
            };
            let columns = picture.strip_columns(count, strip);
            let strip_width = (f64::from(width) * f64::from(columns.1 - columns.0)
                / f64::from(picture.width())) as f32;
            let part = SeamPart {
                group: group.clone(),
                index: u32::try_from(k + 1).unwrap_or(u32::MAX),
                count: u32::try_from(count).unwrap_or(u32::MAX),
            };
            let (atom, id) =
                match self.seam_strip_atom(page, picture, columns, &part, strip_width, layout) {
                    Ok(made) => made,
                    Err(error) => {
                        self.roll_back(&mut atoms);
                        return Err(error);
                    }
                };
            let at = atoms.len();
            atoms.push(atom);
            if let Err(error) = self.apply(&mut atoms[at], true, &mut log) {
                self.roll_back(&mut atoms);
                return Err(error);
            }
            ids.push(id);
        }
        for ((&page, &id), index) in pages.iter().zip(&ids).zip(1..) {
            let part = SeamPart {
                group: group.clone(),
                index,
                count: u32::try_from(count).unwrap_or(u32::MAX),
            };
            self.seams.add(&part, id, page);
        }
        self.created.extend(ids.iter().copied());
        self.record("盖骑缝章".to_owned(), atoms);
        Ok((SeamPlaced { ids, group }, log.finish(self.version)))
    }

    /// 印章放在这一页上放不放得下（不动文档）。`top` 省略时看印章有没有这一页高，给了数时看底边伸没伸出去。
    fn check_seam_fits(&self, page: usize, stamp_height: f64, top: Option<f32>) -> Result<()> {
        let (_, page_height) = self.doc.page_size(page)?;
        let page_height = f64::from(page_height);
        let shown = self
            .order
            .iter()
            .position(|&shown| shown == page)
            .map_or(page + 1, |at| at + 1);
        let mm = |pt: f64| pt / PT_PER_MM;
        match top {
            None if stamp_height > page_height + TOLERANCE => Err(EditError::Component(problem(
                "width",
                format!(
                    "印章按这个宽度有 {:.1} mm 高，比第 {shown} 页（高 {:.1} mm）还高，请把宽度调小",
                    mm(stamp_height),
                    mm(page_height)
                ),
            ))),
            Some(top) if f64::from(top) + stamp_height > page_height + TOLERANCE => {
                Err(EditError::Component(problem(
                    "top",
                    format!(
                        "印章从离顶边 {:.1} mm 处往下有 {:.1} mm 高，伸出了第 {shown} 页的底边（页高 {:.1} mm）",
                        mm(f64::from(top)),
                        mm(stamp_height),
                        mm(page_height)
                    ),
                )))
            }
            _ => Ok(()),
        }
    }

    /// 做出一页上的那一片，包成“插到页面最上面”的一步（还没有放上去）。
    fn seam_strip_atom(
        &mut self,
        page: usize,
        picture: &SealPicture,
        columns: (u32, u32),
        part: &SeamPart,
        strip_width: f32,
        layout: Layout,
    ) -> Result<(Atom, ObjectId)> {
        self.doc.release_pages(KEPT_PAGES);
        let (count, object) = {
            let page_obj = self.doc.keep_page(page)?;
            let geometry = PageGeometry {
                index: page,
                width: page_obj.width(),
                height: page_obj.height(),
                rotation: page_obj.rotation(),
                bounds: page_obj.bounding_box(),
            };
            let rect = layout.rect(strip_width, (geometry.width, geometry.height));
            (
                page_obj.object_count(),
                picture.build_strip(&page_obj, geometry, columns, rect, part)?,
            )
        };
        let _ = page_ids(&mut self.ids, &mut self.next_id, page, count);
        self.next_id += 1;
        let id = ObjectId(self.next_id);
        let atom = Atom::Insert {
            id,
            slot: (page, count),
            object: Some(object),
        };
        Ok((atom, id))
    }

    /// 把做了的几步倒着撤回去。撤不回去的（那一步其实没做成）不管。
    fn roll_back(&mut self, atoms: &mut [Atom]) {
        let mut scratch = ChangeLog::default();
        for atom in atoms.iter_mut().rev() {
            let _ = self.apply(atom, false, &mut scratch);
        }
    }

    /// 删除对象，`ids` 里是骑缝章分片的，把同一组在整份文档里的其他分片也一起删掉（可能在界面没载入过的页上），
    /// 和 `ids` 里别的对象一起是一条命令，撤销一步全回来。`ids` 里没有分片时和 [`Session::delete`] 一样。
    /// 要删的对象所在的页能不能改，照 `delete` 的规矩，一个也不许漏：有一页不能改整条命令都报错。
    pub fn delete_with_seam_group(&mut self, ids: &[ObjectId]) -> Result<Change> {
        let mut targets: Vec<ObjectId> = Vec::with_capacity(ids.len());
        for id in ids {
            if !targets.contains(id) {
                targets.push(*id);
            }
        }
        if targets.is_empty() {
            return Err(EditError::NoTarget);
        }
        self.doc.release_pages(KEPT_PAGES);
        // 各个对象是不是分片、是哪一组的，一组一共几片
        let mut groups: BTreeMap<String, u32> = BTreeMap::new();
        let mut only_seams = true;
        for &id in &targets {
            match self.seam_part_of(id)? {
                Some(part) => {
                    let count = groups.entry(part.group).or_insert(0);
                    *count = (*count).max(part.count);
                }
                None => only_seams = false,
            }
        }
        if groups.is_empty() {
            return self.delete(&targets);
        }
        for id in self.seam_members(&groups)? {
            if !targets.contains(&id) {
                targets.push(id);
            }
        }
        let label = if only_seams {
            "删除骑缝章（{n} 片）"
        } else {
            "删除 {n} 个对象"
        };
        self.execute(label, &targets, |id| Atom::Delete {
            id,
            slot: None,
            object: None,
        })
    }

    /// 对象是不是骑缝章的一片。是的话顺手登记。对象不在文档里时报错，和 `delete` 一样。
    fn seam_part_of(&mut self, id: ObjectId) -> Result<Option<SeamPart>> {
        let (page, z) = self.locate(id)?;
        let part = {
            let page_obj = self.doc.page(page)?;
            page_obj
                .object(z)
                .and_then(|object| SeamPart::read(&object))
        };
        if let Some(part) = &part {
            self.seams.add(part, id, page);
        }
        Ok(part)
    }

    /// `groups`（组标识 → 一共几片）里各组现在在文档里的全部分片。登记里的不够数就把还没扫过的页扫一遍。
    fn seam_members(&mut self, groups: &BTreeMap<String, u32>) -> Result<Vec<ObjectId>> {
        if !self.seam_groups_complete(groups) {
            self.scan_for_seams(groups)?;
        }
        Ok(groups
            .keys()
            .flat_map(|group| self.seam_alive(group))
            .collect())
    }

    /// 这一组登记过的分片里，现在还在（显示出来的）页上的。
    fn seam_alive(&self, group: &str) -> Vec<ObjectId> {
        let Some(group) = self.seams.groups.get(group) else {
            return Vec::new();
        };
        group
            .members
            .iter()
            .filter(|&(&id, &page)| {
                self.order.contains(&page)
                    && self.ids.get(&page).is_some_and(|ids| ids.contains(&id))
            })
            .map(|(&id, _)| id)
            .collect()
    }

    /// 每一组现在在页上的分片都够数了。
    fn seam_groups_complete(&self, groups: &BTreeMap<String, u32>) -> bool {
        groups
            .iter()
            .all(|(group, &count)| self.seam_alive(group).len() >= count as usize)
    }

    /// 把还没扫过的页一页页扫过去，登记上面的分片，所有要找的组都够数了就停。
    fn scan_for_seams(&mut self, groups: &BTreeMap<String, u32>) -> Result<()> {
        let pending: Vec<usize> = self
            .order
            .iter()
            .copied()
            .filter(|page| !self.seams.scanned.contains(page))
            .collect();
        for page in pending {
            self.scan_page_for_seams(page)?;
            self.seams.scanned.insert(page);
            if self.seam_groups_complete(groups) {
                break;
            }
        }
        Ok(())
    }

    /// 扫一页：只看图片对象的标记。页不一直开着，读完就关；有分片的页才给对象分配编号。
    fn scan_page_for_seams(&mut self, page: usize) -> Result<()> {
        let (count, found) = {
            let page_obj = self.doc.page(page)?;
            let count = page_obj.object_count();
            let found: Vec<(usize, SeamPart)> = (0..count)
                .filter_map(|z| {
                    let object = page_obj.object(z)?;
                    Some((z, SeamPart::read(&object)?))
                })
                .collect();
            (count, found)
        };
        if found.is_empty() {
            return Ok(());
        }
        let ids = page_ids(&mut self.ids, &mut self.next_id, page, count);
        for (z, part) in found {
            if let Some(&id) = ids.get(z) {
                self.seams.add(&part, id, page);
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests;
