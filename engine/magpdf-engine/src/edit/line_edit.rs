//! 按整行改原有文字（方案 5.1、5.2）：`text.line` 读点到的文字所在的一行，`edit.setText` 带 `scope: "line"` 按整行改；
//! `text.checkText` 照同一套规矩先问一声会换哪些字的字体。
//!
//! 算法在 [`magpdf_text::line`]（新旧两串比对、哪些对象不动、哪些平移、哪些重新生成），PDFium 的那一半在
//! [`magpdf_text::line_edit`]（每个字用什么字体写、生成新的文字对象）。这里只管撤销记录、对象编号和层级：
//! 一次改字是一步“改字”，里面是几种原子，撤销之后文件里的对象、层级、编号都回到原样。
//!
//! 原子的先后：换掉原对象（重新生成的第一段，编号不变）→ 平移没碰到的对象 → 插入新对象（层级紧跟在它跟着的那个对象
//! 上面）→ 删掉一个字都不剩的对象。撤销反着来。
//!
//! 一行字靠右、居中时，改了字以后照原来对齐。靠哪边按栏位框认（[`magpdf_text::line::align_in`]），没有框时按同一栏别的行认
//! （[`magpdf_text::line::align_by_peers`]）。栏位框是对象的剪切，PDFium 读不到的从打开时的内容里找（[`Session::column_boxes`]）。

use std::collections::BTreeMap;
use std::sync::Arc;

use magpdf_content::PdfDocument;
use magpdf_content::map::ops::ClipPath;
use magpdf_content::map::{ObjKind, map_page};
use magpdf_content::pdf::pages::walk_pages;
use magpdf_text::line::{Fate, Placed, Segment, Target};
use magpdf_text::line_edit::{Embed, LineView, Rewritten, read_view, rewrite_line_into};
use magpdf_text::subset::strip_subset_prefix;
use pdfium_sys::{DetachedObject, Document, Matrix, Page, PageObject, Rect, SaveFlags};

use super::text_clips::{ClipLayouts, EDIT_BREAKS_CLIP, EDIT_CLIPPED};
use super::{
    Atom, ComponentSpec, EditError, KEPT_PAGES, ObjectId, Result, Session, TextOutcome,
    text_problem, union,
};
use crate::ocr_layer::is_ocr_layer;

/// 改字的范围（《接口协议》`edit.setText` 的 `scope`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum TextScope {
    /// 只改点到的这一个对象，老行为的范围（字体还是会参考这一行里别的对象的）。
    #[default]
    Object,
    /// 改整行：点到的对象所在的那一行里能一起改的对象。
    Line,
}

/// 一行里的一个文字对象在整行文字里占的区间。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LineSegment {
    pub id: ObjectId,
    /// 在 [`LineText::text`] 里的起止位置，按字符（Unicode 码点）数；两个对象之间补出来的空格不属于任何一段。
    pub start: usize,
    pub end: usize,
    /// 这个对象的字体名（去掉子集前缀）
    pub font: String,
}

/// 点到的文字对象所在的一行（《接口协议》`text.line`）。
#[derive(Debug, Clone, PartialEq)]
pub struct LineText {
    /// 这一行里一起改的对象，按阅读顺序
    pub ids: Vec<ObjectId>,
    /// 整行的字：两个对象之间看上去有空格、文件里没有空格字符的地方补一个空格
    pub text: String,
    /// 整行的包围盒（PDF 用户空间），口径同 `obj.list` 里的 `bbox`
    pub bounds: Option<Rect>,
    pub segments: Vec<LineSegment>,
    /// 点的那个对象本身不能改时的原因
    pub blocked: Option<String>,
}

/// `edit.setText` 事先问一声的结果（《接口协议》`text.checkText`）。
#[derive(Debug, Default)]
pub struct TextCheck {
    /// 会换字体写的字，同改完以后的 [`TextOutcome::substituted`]。
    pub substituted: Vec<char>,
    /// 第一个换了字体的字用的字体（给用户看的名字）。
    pub substitute_font: Option<String>,
    /// `edit.setText` 会拒绝的原因。
    pub blocked: Option<EditError>,
}

/// 草稿页的边长（点）：建文字对象要一页，放在哪一页、多大都一样。
const DRAFT_SIDE: f32 = 100.0;

/// 两个文字矩阵的各项差在这个数以内算一样（`e`、`f` 按点）。
const SAME_MATRIX: f32 = 0.01;

/// 打开时一个文字对象的文字矩阵和它的栏位框（剪切露出的范围）。
pub(super) type Column = (Matrix, Rect);

/// 改字动手之前的那一部分（`edit.setText`、`text.checkText` 共用）：查过了、排好版、新对象生成好了还没放进页面
/// （丢掉时销毁），文档一点没动。
struct Planned {
    page: usize,
    /// 这一行里各对象的编号，和排版计划里的成员一一对应。
    members: Vec<ObjectId>,
    /// 新对象另放在 `objects` 里（这里的已经空了）。
    rewritten: Rewritten,
    /// 和 `rewritten.plan.segments` 一一对应。
    objects: Vec<DetachedObject>,
    /// 改完以后谁被哪些文字剪着。
    layouts: ClipLayouts,
}

impl Planned {
    /// 新写的一段接着哪个原对象的剪切和标记内容：它换掉的、跟着的那一个。
    fn source(&self, segment: &Segment) -> ObjectId {
        match segment.target {
            Target::Replace(member) | Target::Above(member) => self.members[member],
        }
    }

    /// 原地换掉、平移、删掉的对象：有一个锁着就不能改。
    fn touched(&self) -> Vec<ObjectId> {
        let replaced =
            self.rewritten
                .plan
                .segments
                .iter()
                .filter_map(|segment| match segment.target {
                    Target::Replace(member) => Some(member),
                    Target::Above(_) => None,
                });
        let shifted = self.rewritten.shifts.iter().map(|shift| shift.member);
        replaced
            .chain(shifted)
            .chain(self.deleted())
            .map(|member| self.members[member])
            .collect()
    }

    /// 一个字都不剩、要删掉的成员。
    fn deleted(&self) -> impl Iterator<Item = usize> + '_ {
        self.rewritten
            .plan
            .fates
            .iter()
            .enumerate()
            .filter(|(_, fate)| **fate == Fate::Delete)
            .map(|(member, _)| member)
    }
}

/// 不能跟着一起改的对象（引擎知道的）：文本组件、OCR 文字层。`z` 是页内层级。
fn unusable_in<'a>(page: &'a Page<'_>) -> impl Fn(usize) -> Option<String> + 'a {
    move |z| {
        let Some(object) = page.object(z) else {
            return Some("读不到这个对象".to_owned());
        };
        if ComponentSpec::read(&object).is_some() {
            return Some("这是文本组件，改它的参数".to_owned());
        }
        if is_ocr_layer(&object) {
            return Some("这是 OCR 文字层，改不了".to_owned());
        }
        None
    }
}

/// 剪切露出的范围的外接矩形（页面坐标）：各条剪切路径外框的交集，曲线按控制点算。没有剪切、有空的剪切时是 `None`。
fn clip_area(paths: &[ClipPath]) -> Option<Rect> {
    // 左、下、右、上
    let mut area: Option<[f64; 4]> = None;
    for path in paths {
        let points = path
            .ops
            .iter()
            .flat_map(|(name, values)| match (*name, values.as_slice()) {
                ("re", &[x, y, w, h]) => vec![(x, y), (x + w, y + h)],
                _ => values
                    .as_chunks::<2>()
                    .0
                    .iter()
                    .map(|&[x, y]| (x, y))
                    .collect(),
            });
        let outline = points.map(|(x, y)| [x, y, x, y]).reduce(|a, b| {
            [
                a[0].min(b[0]),
                a[1].min(b[1]),
                a[2].max(b[2]),
                a[3].max(b[3]),
            ]
        })?;
        area = Some(area.map_or(outline, |a| {
            [
                a[0].max(outline[0]),
                a[1].max(outline[1]),
                a[2].min(outline[2]),
                a[3].min(outline[3]),
            ]
        }));
    }
    area.map(|[left, bottom, right, top]| Rect {
        left: left as f32,
        bottom: bottom as f32,
        right: right as f32,
        top: top as f32,
    })
}

/// 现在的一个对象（文字矩阵 `matrix`、包围盒 `bounds`）在打开时的哪个栏位框里：打开时同一个原点上的对象的框；改过字、
/// 原点挪了的，在同一条基线（矩阵只差沿基线的平移）的框里，取框住基线、和它横向重叠的最矮的那个，一样高取重叠最多的。
fn column_of(columns: &[Column], matrix: Matrix, bounds: Rect) -> Option<Rect> {
    let same = |a: f32, b: f32| (a - b).abs() <= SAME_MATRIX;
    let row = columns.iter().filter(|(m, _)| {
        same(m.a, matrix.a)
            && same(m.b, matrix.b)
            && same(m.c, matrix.c)
            && same(m.d, matrix.d)
            && same(m.f, matrix.f)
    });
    if let Some((_, area)) = row.clone().find(|(m, _)| same(m.e, matrix.e)) {
        return Some(*area);
    }
    let overlap = |a: &Rect| a.right.min(bounds.right) - a.left.max(bounds.left);
    row.map(|(_, area)| *area)
        .filter(|a| a.bottom <= matrix.f && matrix.f <= a.top && overlap(a) > 0.0)
        .min_by(|a, b| {
            (a.top - a.bottom)
                .total_cmp(&(b.top - b.bottom))
                .then_with(|| overlap(b).total_cmp(&overlap(a)))
        })
}

fn font_name(object: &PageObject<'_>) -> String {
    object
        .font()
        .map(|font| strip_subset_prefix(&font.base_name()).to_owned())
        .unwrap_or_default()
}

impl Session<'_> {
    /// 点到的文字对象所在的一行（《接口协议》`text.line`），只读。文本组件不算。
    pub fn text_line(&mut self, id: ObjectId) -> Result<LineText> {
        self.doc.release_pages(KEPT_PAGES);
        let (page, z) = self.locate(id)?;
        let (view, fonts, bounds) = {
            let page_obj = self.doc.keep_page(page)?;
            let object = page_obj.object(z).ok_or(EditError::NoObject(id))?;
            if !object.is_text() || ComponentSpec::read(&object).is_some() {
                return Err(EditError::NotText(id));
            }
            // 只读字，对齐认成什么用不着：不找栏位框
            let view = read_view(&page_obj, z, false, &unusable_in(&page_obj), &|_| {
                Vec::new()
            })
            .map_err(|error| EditError::Text(text_problem(&error)))?;
            let mut fonts = Vec::with_capacity(view.members.len());
            let mut bounds: Option<Rect> = None;
            for &member in &view.members {
                let object = page_obj.object(member).ok_or(EditError::NoObject(id))?;
                fonts.push(font_name(&object));
                if let Some(b) = object.bounds() {
                    bounds = Some(bounds.map_or(b, |a| union(a, b)));
                }
            }
            (view, fonts, bounds)
        };
        let members = self.member_ids(page, &view, id)?;
        let segments = view
            .read
            .objects
            .iter()
            .zip(&members)
            .zip(fonts)
            .map(|((object, id), font)| LineSegment {
                id: *id,
                start: object.chars.start,
                end: object.chars.end,
                font,
            })
            .collect();
        Ok(LineText {
            ids: members,
            text: view.read.text(),
            bounds,
            segments,
            blocked: view.read.blocked.clone(),
        })
    }

    /// 认对齐要的栏位框（[`read_view`] 问的，见 [`magpdf_text::line::align_in`]）：PDFium 解析时把包得住对象的单个矩形
    /// 剪切去掉了（`CPDF_ContentParser::CheckClip`），对象上读不到；改过字、重写了内容流以后文件里也没有了。打开时的
    /// 内容里还在，从那里找，按同一条基线对上现在的对象。`objects` 是页内层级，回答和它一一对应。
    fn column_boxes(
        &self,
        page: usize,
        page_obj: &Page<'_>,
        objects: &[usize],
    ) -> Vec<Option<Rect>> {
        // 打开时的内容不会变：一页只找一遍，免得每次读一行、每次停手检查都把原文件重新解释一遍
        let columns = self
            .columns
            .borrow_mut()
            .entry(page)
            .or_insert_with(|| self.opened_columns(page).map(Arc::from))
            .clone();
        let Some(columns) = columns else {
            return vec![None; objects.len()];
        };
        objects
            .iter()
            .map(|&z| {
                let object = page_obj.object(z)?;
                column_of(&columns, object.matrix()?, object.bounds()?)
            })
            .collect()
    }

    /// 打开时（从别的文件插进来的页是插入时）这一页上带剪切的文字对象。不是那些文件里的页（插的空白页）、内容流解释
    /// 不下来时是 `None`。
    fn opened_columns(&self, page: usize) -> Option<Vec<Column>> {
        let (opened, at) = match self.imported.get(&page) {
            Some(&(from, at)) => {
                let bytes = self.imports.get(from)?.bytes.clone()?;
                (Document::load_shared(self.lib, bytes, None).ok()?, at)
            }
            None if page < self.original.pages => {
                let opened = self.doc.reopen(self.lib, self.password.as_deref())?.ok()?;
                (opened, page)
            }
            None => return None,
        };
        // 单独导出这一页来解释（加密的文件导出来是解开的）
        let single = Document::create(self.lib).ok()?;
        single.import_page(&opened, at).ok()?;
        let pdf = PdfDocument::load(single.save_to_vec(SaveFlags::NO_INCREMENTAL).ok()?).ok()?;
        let info = walk_pages(&pdf).into_iter().next().flatten()?;
        let map = map_page(&pdf, &info);
        // 一个带剪切的文字对象都没有（多数文档这样）：不用再让 PDFium 把这一页解析一遍
        let clipped = map
            .objects
            .iter()
            .any(|o| o.kind == ObjKind::Text && !o.params.clip_paths.is_empty());
        if map.blocked.is_some() || !clipped {
            return None;
        }
        let parsed = opened.page(at).ok()?;
        if map.objects.len() != parsed.object_count() {
            return None;
        }
        let columns = map
            .objects
            .iter()
            .enumerate()
            .filter_map(|(z, mapped)| {
                let object = parsed.object(z).filter(PageObject::is_text)?;
                Some((object.matrix()?, clip_area(&mapped.params.clip_paths)?))
            })
            .collect();
        Some(columns)
    }

    /// 一行里各对象的编号（和 `view.read.objects` 一一对应）。
    fn member_ids(&self, page: usize, view: &LineView, id: ObjectId) -> Result<Vec<ObjectId>> {
        let on_page = self.ids.get(&page).ok_or(EditError::NoObject(id))?;
        view.members
            .iter()
            .map(|&z| on_page.get(z).copied().ok_or(EditError::NoObject(id)))
            .collect()
    }

    /// 把文字对象的文字换成 `text`（方案 5.2 三级回退，细到每个字）：`scope` 是 [`TextScope::Line`] 时按整行改，
    /// 没碰到的对象只沿基线平移（靠左的栏位里前面的一个都不动），碰到的对象重新生成，缺字的那几个字换字体。
    /// 一步“改字”：撤销之后文件里的对象、层级、编号都回到原样。原有的对象要过保真校验（同移动、删除）。
    pub fn set_text_scoped(
        &mut self,
        id: ObjectId,
        text: &str,
        scope: TextScope,
    ) -> Result<(super::Change, TextOutcome)> {
        let mut planned = self.plan_text(id, text, scope, None)?;
        let page = planned.page;
        let touched = planned.touched();
        let sources: Vec<ObjectId> = planned
            .rewritten
            .plan
            .segments
            .iter()
            .map(|segment| planned.source(segment))
            .collect();
        let objects = std::mem::take(&mut planned.objects);
        let Planned {
            members,
            rewritten,
            layouts,
            ..
        } = planned;
        let Rewritten {
            plan,
            shifts,
            tier,
            font_replaced,
            font,
            substitute_font,
            ..
        } = rewritten;

        // 编号：重新生成的第一段留原编号，别的段是新对象
        let mut atoms: Vec<Atom> = Vec::new();
        let mut segment_ids: Vec<ObjectId> = Vec::with_capacity(objects.len());
        let mut inserts: Vec<(ObjectId, ObjectId, DetachedObject)> = Vec::new();
        for ((segment, object), source) in plan.segments.iter().zip(objects).zip(sources) {
            // 新写的段带着它换掉的、跟着的那个对象的剪切和标记内容
            let (_, at) = self.locate(source)?;
            let detached = self.inherit(source, page, at, object)?;
            match segment.target {
                Target::Replace(member) => {
                    segment_ids.push(members[member]);
                    atoms.push(Atom::Replace {
                        id: members[member],
                        spare: Some(detached),
                    });
                }
                Target::Above(member) => {
                    self.next_id += 1;
                    let new_id = ObjectId(self.next_id);
                    segment_ids.push(new_id);
                    inserts.push((new_id, members[member], detached));
                }
            }
        }
        for shifted in &shifts {
            atoms.push(Atom::SetMatrix {
                id: members[shifted.member],
                before: shifted.before,
                after: shifted.after,
            });
        }
        // 新对象的层级：一个一个插，模拟一遍编号表，每个都落在它跟着的对象上面（同一个对象上面的几个按从左到右叠）
        let mut simulated = self.ids.get(&page).cloned().unwrap_or_default();
        let mut stacked: BTreeMap<ObjectId, usize> = BTreeMap::new();
        let mut new_ids: Vec<ObjectId> = Vec::new();
        for (new_id, anchor, detached) in inserts {
            let at = simulated
                .iter()
                .position(|known| *known == anchor)
                .ok_or(EditError::NoObject(anchor))?;
            let above = stacked.entry(anchor).or_insert(0);
            let slot = at + 1 + *above;
            *above += 1;
            simulated.insert(slot, new_id);
            new_ids.push(new_id);
            atoms.push(Atom::Insert {
                id: new_id,
                slot: (page, slot),
                object: Some(detached),
            });
        }
        for (member, fate) in plan.fates.iter().enumerate() {
            if *fate == Fate::Delete {
                atoms.push(Atom::Delete {
                    id: members[member],
                    slot: None,
                    object: None,
                });
            }
        }

        // 同一行里别的对象也跟着改、挪、删：它们锁着一样不行
        self.ensure_not_locked(&touched)?;

        let change = self.commit_verified("改字", atoms, |session| {
            session.ensure_layouts(&layouts, EDIT_BREAKS_CLIP)
        })?;
        self.created.extend(new_ids);

        let ids = plan
            .order
            .iter()
            .filter_map(|placed| match placed {
                Placed::Object(member) => members.get(*member).copied(),
                Placed::Segment(segment) => segment_ids.get(*segment).copied(),
            })
            .collect();
        let outcome = TextOutcome {
            tier: tier.as_u8(),
            font_replaced,
            font,
            ids,
            substituted: plan.substituted.clone(),
            substitute_font,
        };
        Ok((change, outcome))
    }

    /// 改字前问一声（《接口协议》`text.checkText`）：照 [`Self::set_text_scoped`] 的规矩算会换哪些字的字体、会不会被
    /// 拒绝。文档一点不改：换字体要嵌的字体嵌进一份用完就扔的草稿里，生成的新对象随即销毁。对象不存在、不是能改字
    /// 的文字对象照样报错；改字会拒绝的别的情形放在 [`TextCheck::blocked`] 里。空文字返回空结果。
    ///
    /// 猜不到的只有一样：改完以后文字剪切变了（真改了才知道），那时改字照旧拒绝、说明原因。
    pub fn check_text(&mut self, id: ObjectId, text: &str, scope: TextScope) -> Result<TextCheck> {
        self.doc.release_pages(KEPT_PAGES);
        let (page, z) = self.locate(id)?;
        {
            let page_obj = self.doc.keep_page(page)?;
            let object = page_obj.object(z).ok_or(EditError::NoObject(id))?;
            if !object.is_text() || ComponentSpec::read(&object).is_some() {
                return Err(EditError::NotText(id));
            }
        }
        if text.is_empty() {
            return Ok(TextCheck::default());
        }
        // 草稿比排版结果活得长：生成的对象用着草稿里的字体
        let draft = self.doc.create_scratch()?;
        let draft_page = draft.add_blank_page(0, DRAFT_SIDE, DRAFT_SIDE)?;
        let embed = Embed {
            doc: &draft,
            page: &draft_page,
        };
        let checked = self
            .plan_text(id, text, scope, Some(embed))
            .and_then(|planned| self.check_planned(planned));
        match checked {
            Err(
                error @ (EditError::Text(_)
                | EditError::Argument(_)
                | EditError::Locked
                | EditError::UserLocked
                | EditError::PageNotEditable { .. }),
            ) => Ok(TextCheck {
                blocked: Some(error),
                ..TextCheck::default()
            }),
            other => other,
        }
    }

    /// [`Self::set_text_scoped`] 排好版以后还会拒绝的两样：新对象带不过剪切（[`Self::inherit`]）、跟着要改的对象
    /// 锁着。
    fn check_planned(&mut self, planned: Planned) -> Result<TextCheck> {
        for segment in &planned.rewritten.plan.segments {
            let source = planned.source(segment);
            let (_, at) = self.locate(source)?;
            self.ensure_inheritable(source, planned.page, at)?;
        }
        self.ensure_not_locked(&planned.touched())?;
        Ok(TextCheck {
            substituted: planned.rewritten.plan.substituted.clone(),
            substitute_font: planned.rewritten.substitute_font.clone(),
            blocked: None,
        })
    }

    /// 改字动手之前：查能不能改、读出这一行、排版、生成新对象（还没放进页面）、查文字剪切。`draft` 给了时换字体要
    /// 嵌的字体嵌进它，不给时嵌进正在改的文档。
    fn plan_text(
        &mut self,
        id: ObjectId,
        text: &str,
        scope: TextScope,
        draft: Option<Embed<'_>>,
    ) -> Result<Planned> {
        if text.is_empty() {
            return Err(EditError::Text("文字不能是空的".to_owned()));
        }
        if text.chars().any(char::is_control) {
            return Err(EditError::Text(
                "一次只能改一行字，不能有换行这类控制字符".to_owned(),
            ));
        }
        self.doc.release_pages(KEPT_PAGES);
        self.ensure_unlocked(id)?;
        self.ensure_not_locked(&[id])?;
        let (page, z) = self.locate(id)?;
        // 先过保真校验再读：重新生成内容流会让对象变样的页，原有的文字一概不改
        if !self.created.contains(&id)
            && let Some(reason) = self.check_fidelity(page)?
        {
            return Err(EditError::PageNotEditable { page, reason });
        }
        let view = {
            let page_obj = self.doc.keep_page(page)?;
            let object = page_obj.object(z).ok_or(EditError::NoObject(id))?;
            if !object.is_text() || ComponentSpec::read(&object).is_some() {
                return Err(EditError::NotText(id));
            }
            read_view(
                &page_obj,
                z,
                scope == TextScope::Object,
                &unusable_in(&page_obj),
                &|objects| self.column_boxes(page, &page_obj, objects),
            )
            .map_err(|error| EditError::Text(text_problem(&error)))?
        };
        if let Some(reason) = &view.read.blocked {
            return Err(EditError::Text(reason.clone()));
        }
        let members = self.member_ids(page, &view, id)?;
        // 点的是本次会话新加的对象，可是同一行里还有原有的对象一起改：它们要过校验
        if members.iter().any(|member| !self.created.contains(member))
            && let Some(reason) = self.check_fidelity(page)?
        {
            return Err(EditError::PageNotEditable { page, reason });
        }
        let mut rewritten = {
            let page_obj = self.doc.keep_page(page)?;
            let embed = draft.unwrap_or(Embed {
                doc: &self.doc,
                page: &page_obj,
            });
            rewrite_line_into(&self.doc, &page_obj, &view, text, embed).map_err(|error| {
                // 从右往左的字读回来一定是倒的，和字体的编码没有关系：照实说
                let message = if matches!(error, magpdf_text::EditError::Unreadable)
                    && magpdf_text::line::has_rtl(text)
                {
                    "这一版写不了从右往左的文字（阿拉伯文、希伯来文等），这段文字没有改".to_owned()
                } else {
                    text_problem(&error)
                };
                EditError::Text(message)
            })?
        };
        // 新对象马上接管：后面哪一步不成都会销毁
        let objects: Vec<DetachedObject> = std::mem::take(&mut rewritten.objects)
            .into_iter()
            .map(DetachedObject::adopt)
            .collect();
        let mut planned = Planned {
            page,
            members,
            rewritten,
            objects,
            layouts: ClipLayouts::new(),
        };

        // 换掉（或者照着抄）、删掉、挪开的成员里有文字剪切的话，动手之前拒绝
        let replaced: Vec<ObjectId> = planned
            .rewritten
            .plan
            .segments
            .iter()
            .map(|segment| planned.source(segment))
            .collect();
        let removed: Vec<ObjectId> = planned
            .deleted()
            .map(|member| planned.members[member])
            .collect();
        let shifted: Vec<ObjectId> = planned
            .rewritten
            .shifts
            .iter()
            .map(|shift| planned.members[shift.member])
            .collect();
        planned.layouts =
            self.ensure_rewrite_keeps_clips(&replaced, &removed, &shifted, EDIT_CLIPPED)?;
        Ok(planned)
    }
}
