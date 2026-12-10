//! 存盘时去掉删掉的页留下的引用（方案 4.2）。删页只改引擎记的页序，PDFium 的文档里页面还在，书签、链接、命名目标、
//! 表单域还指着它；页树按页序重写之后这些引用指向不在页树里的页，阅读器点了没反应，完整重写时这些页（连同内容）
//! 也因为还有引用而留在文件里。[`crate::save::apply_page_order`] 重写页树时顺带做：
//!
//! - **命名目标**：根对象的 `/Dests` 和名字树 `/Names /Dests` 里指向删掉的页的条目去掉（名字树的叶子重算 `/Limits`）；
//! - **书签**：指向删掉的页的书签去掉；下面还有书签的留着，只去掉它自己的目标。同一层的重新串起来，`/Count` 重算；
//! - **链接**：留下的页上指向删掉的页的链接注释从 `/Annots` 里去掉；
//! - **表单域**：在删掉的页上的控件从域树里去掉，控件都去掉了的域也去掉，`/CO`（计算顺序）跟着改；
//! - **打开时的动作**：根对象的 `/OpenAction` 指向删掉的页时去掉。
//!
//! “指向删掉的页”是目标数组的第一项是删掉的页，或者是 `/S /GoTo` 动作的 `/D` 是这样的目标，或者是指向上面去掉了的
//! 命名目标的名字。结构树（`/StructTreeRoot` 的 `/Pg`）、文章线程（`/Threads`）里的引用原样留着。
//!
//! 改动都记在 [`Overrides`] 里，最后由调用方写进增量更新；文件里没有指向删掉的页的引用时什么也不改。

use std::collections::{BTreeMap, BTreeSet};

use magpdf_content::PdfDocument;
use magpdf_content::pdf::object::{PdfDict, PdfObject};

/// 嵌套、链表走多深就不走了（坏文件里的环）。
const MAX_DEPTH: usize = 64;

/// 改过的对象：对象号 → 新的值。读对象时先看这里，再看文件。
pub(crate) struct Overrides<'a> {
    doc: &'a PdfDocument,
    changed: BTreeMap<u32, PdfObject>,
}

impl<'a> Overrides<'a> {
    pub(crate) fn new(doc: &'a PdfDocument) -> Self {
        Self {
            doc,
            changed: BTreeMap::new(),
        }
    }

    pub(crate) fn set(&mut self, number: u32, value: PdfObject) {
        self.changed.insert(number, value);
    }

    /// 这个对象现在的值（改过的话是改过之后的）。
    pub(crate) fn object(&self, number: u32) -> Option<PdfObject> {
        self.changed
            .get(&number)
            .cloned()
            .or_else(|| self.doc.object(number))
    }

    fn dict(&self, number: u32) -> Option<PdfDict> {
        self.object(number)?.as_dict().cloned()
    }

    fn reference(&self, number: u32) -> PdfObject {
        PdfObject::Ref(number, self.doc.generation(number))
    }

    /// 解开引用（引用指向引用时接着解）。
    fn resolve(&self, value: &PdfObject) -> Option<PdfObject> {
        let mut current = value.clone();
        for _ in 0..MAX_DEPTH {
            match current {
                PdfObject::Ref(number, _) => current = self.object(number)?,
                other => return Some(other),
            }
        }
        None
    }

    /// 把 `holder` 里 `key` 的值换成 `value`：原来是引用的话改被引用的对象，`holder` 不变；原来是直接的值就改
    /// `holder`。返回 `holder` 改了没有。
    fn replace_in(&mut self, holder: &mut PdfDict, key: &[u8], value: PdfObject) -> bool {
        match holder.get(key) {
            Some(PdfObject::Ref(number, _)) => {
                let number = *number;
                self.set(number, value);
                false
            }
            _ => {
                holder.set(key, value);
                true
            }
        }
    }

    pub(crate) fn into_changed(self) -> BTreeMap<u32, PdfObject> {
        self.changed
    }
}

/// 去掉删掉的页留下的引用（见本模块开头）。`catalog` 是根对象的对象号；`kept` 是留下的页、`gone` 是删掉的页的
/// 对象号。留下的页的页面字典、页树的根已经按页序改好放在 `edits` 里。
pub(crate) fn prune(edits: &mut Overrides<'_>, catalog: u32, kept: &[u32], gone: &BTreeSet<u32>) {
    if gone.is_empty() {
        return;
    }
    let Some(mut root) = edits.dict(catalog) else {
        return;
    };
    let mut pruner = Pruner {
        edits,
        gone,
        dead: BTreeSet::new(),
    };
    let mut changed = pruner.named_destinations(&mut root);
    pruner.outlines(&root);
    for &page in kept {
        pruner.links(page);
    }
    changed |= pruner.fields(&mut root, kept);
    changed |= pruner.open_action(&mut root);
    if changed {
        pruner.edits.set(catalog, PdfObject::Dict(root));
    }
}

struct Pruner<'e, 'a> {
    edits: &'e mut Overrides<'a>,
    gone: &'e BTreeSet<u32>,
    /// 去掉了的命名目标的名字。
    dead: BTreeSet<Vec<u8>>,
}

impl Pruner<'_, '_> {
    /// 这个目标是不是指向删掉的页：目标数组、带 `/D` 的字典，或者去掉了的命名目标的名字。
    fn dest_gone(&self, dest: &PdfObject) -> bool {
        self.dest_gone_at(dest, 0)
    }

    fn dest_gone_at(&self, dest: &PdfObject, depth: usize) -> bool {
        if depth > 2 {
            return false;
        }
        match self.edits.resolve(dest) {
            Some(PdfObject::Name(name) | PdfObject::Str(name)) => self.dead.contains(&name),
            Some(PdfObject::Array(items)) => {
                matches!(items.first(), Some(PdfObject::Ref(number, _)) if self.gone.contains(number))
            }
            Some(PdfObject::Dict(dict)) => dict
                .get(b"D")
                .is_some_and(|inner| self.dest_gone_at(inner, depth + 1)),
            _ => false,
        }
    }

    /// 这个动作是不是跳到删掉的页的 `/GoTo`。
    fn action_gone(&self, action: &PdfObject) -> bool {
        let Some(PdfObject::Dict(dict)) = self.edits.resolve(action) else {
            return false;
        };
        dict.get(b"S").and_then(PdfObject::as_name) == Some(b"GoTo".as_slice())
            && dict.get(b"D").is_some_and(|dest| self.dest_gone(dest))
    }

    /// 书签、链接注释的目标（`/Dest` 或者 `/A`）指向删掉的页。
    fn targets_gone(&self, dict: &PdfDict) -> bool {
        dict.get(b"Dest").is_some_and(|dest| self.dest_gone(dest))
            || dict
                .get(b"A")
                .is_some_and(|action| self.action_gone(action))
    }

    /// 命名目标：`/Dests` 字典和名字树里指向删掉的页的条目去掉，名字记进 `dead`。返回根对象改了没有。
    fn named_destinations(&mut self, root: &mut PdfDict) -> bool {
        let mut changed = false;
        if let Some(PdfObject::Dict(dests)) = root.get(b"Dests").and_then(|d| self.edits.resolve(d))
        {
            let mut left = PdfDict::new();
            for (name, dest) in dests.iter() {
                if self.dest_gone(dest) {
                    self.dead.insert(name.to_vec());
                } else {
                    left.set(name, dest.clone());
                }
            }
            if left.len() != dests.len() {
                changed |= self.edits.replace_in(root, b"Dests", PdfObject::Dict(left));
            }
        }
        if let Some(PdfObject::Dict(mut names)) =
            root.get(b"Names").and_then(|n| self.edits.resolve(n))
            && let Some(tree) = names.get(b"Dests").cloned()
        {
            let mut visited = BTreeSet::new();
            if let Some(new_root) = self.name_tree(&tree, 0, &mut visited) {
                names.set(b"Dests", new_root);
                changed |= self
                    .edits
                    .replace_in(root, b"Names", PdfObject::Dict(names));
            }
        }
        changed
    }

    /// 名字树的一个节点。节点是引用时改动记进 `edits`，返回 `None`；是直接的字典、又改了时返回新的值。
    fn name_tree(
        &mut self,
        node: &PdfObject,
        depth: usize,
        visited: &mut BTreeSet<u32>,
    ) -> Option<PdfObject> {
        if depth > MAX_DEPTH {
            return None;
        }
        let (number, mut dict) = match node {
            PdfObject::Ref(number, _) => {
                if !visited.insert(*number) {
                    return None;
                }
                (Some(*number), self.edits.dict(*number)?)
            }
            PdfObject::Dict(dict) => (None, dict.clone()),
            _ => return None,
        };
        let mut changed = false;
        if let Some(PdfObject::Array(pairs)) =
            dict.get(b"Names").and_then(|n| self.edits.resolve(n))
        {
            let mut left = Vec::with_capacity(pairs.len());
            for pair in pairs.chunks(2) {
                let [key, value] = pair else {
                    continue;
                };
                if self.dest_gone(value) {
                    if let Some(name) = key.as_str().or_else(|| key.as_name()) {
                        self.dead.insert(name.to_vec());
                    }
                } else {
                    left.extend_from_slice(pair);
                }
            }
            if left.len() != pairs.len() {
                match (
                    left.first(),
                    left.len().checked_sub(2).and_then(|i| left.get(i)),
                ) {
                    (Some(first), Some(last)) => dict.set(
                        b"Limits",
                        PdfObject::Array(vec![first.clone(), last.clone()]),
                    ),
                    _ => dict.remove(b"Limits"),
                }
                let _ = self
                    .edits
                    .replace_in(&mut dict, b"Names", PdfObject::Array(left));
                // 叶子的 /Limits 改了，字典本身也要写
                changed = true;
            }
        }
        if let Some(PdfObject::Array(kids)) = dict.get(b"Kids").and_then(|k| self.edits.resolve(k))
        {
            let mut new_kids = kids.clone();
            let mut kids_changed = false;
            for kid in &mut new_kids {
                if let Some(replaced) = self.name_tree(kid, depth + 1, visited) {
                    *kid = replaced;
                    kids_changed = true;
                }
            }
            if kids_changed {
                changed |= self
                    .edits
                    .replace_in(&mut dict, b"Kids", PdfObject::Array(new_kids));
            }
        }
        if !changed {
            return None;
        }
        match number {
            Some(number) => {
                self.edits.set(number, PdfObject::Dict(dict));
                None
            }
            None => Some(PdfObject::Dict(dict)),
        }
    }

    /// 书签：有指向删掉的页的才动，整棵树重新串一遍。
    fn outlines(&mut self, root: &PdfDict) {
        let Some(PdfObject::Ref(number, _)) = root.get(b"Outlines") else {
            return;
        };
        let number = *number;
        let Some(mut outline) = self.edits.dict(number) else {
            return;
        };
        if !self.any_outline_gone(&outline) {
            return;
        }
        let mut visited = BTreeSet::from([number]);
        let visible = self.outline_children(number, &mut outline, &mut visited, 0);
        if visible > 0 {
            outline.set(b"Count", PdfObject::Int(visible));
        } else {
            outline.remove(b"Count");
        }
        self.edits.set(number, PdfObject::Dict(outline));
    }

    /// 一个节点下面依次的孩子（`/First`、`/Next` 串起来的）。
    fn children(&self, dict: &PdfDict, visited: &mut BTreeSet<u32>) -> Vec<u32> {
        let mut out = Vec::new();
        let mut next = dict.get(b"First").and_then(PdfObject::as_ref);
        while let Some((number, _)) = next {
            if !visited.insert(number) || out.len() > 1_000_000 {
                break;
            }
            out.push(number);
            next = self
                .edits
                .dict(number)
                .and_then(|child| child.get(b"Next").and_then(PdfObject::as_ref));
        }
        out
    }

    fn any_outline_gone(&self, root: &PdfDict) -> bool {
        let mut visited = BTreeSet::new();
        let mut stack = self.children(root, &mut visited);
        while let Some(number) = stack.pop() {
            let Some(item) = self.edits.dict(number) else {
                continue;
            };
            if self.targets_gone(&item) {
                return true;
            }
            stack.extend(self.children(&item, &mut visited));
        }
        false
    }

    /// 收拾 `number`（字典是 `dict`）下面的书签：指向删掉的页、下面又没有书签的拿掉；下面还有书签的留着，去掉它
    /// 自己的目标。留下的重新串起来、算好 `/Count`，改好的孩子记进 `edits`，`dict` 的 `/First`、`/Last` 跟着改。
    /// 返回这个节点展开时下面看得见的条数。
    fn outline_children(
        &mut self,
        number: u32,
        dict: &mut PdfDict,
        visited: &mut BTreeSet<u32>,
        depth: usize,
    ) -> i64 {
        let children = if depth > MAX_DEPTH {
            Vec::new()
        } else {
            self.children(dict, visited)
        };
        let mut kept: Vec<(u32, PdfDict)> = Vec::with_capacity(children.len());
        let mut visible = 0;
        for child in children {
            let Some(mut item) = self.edits.dict(child) else {
                continue;
            };
            let below = self.outline_children(child, &mut item, visited, depth + 1);
            let has_children = item.get(b"First").is_some();
            if self.targets_gone(&item) {
                if !has_children {
                    continue;
                }
                item.remove(b"Dest");
                item.remove(b"A");
            }
            // ISO 32000-1 表 153：展开的是正数（看得见的条数），收起的是负数
            let open = item
                .get(b"Count")
                .and_then(PdfObject::as_int)
                .is_some_and(|count| count > 0);
            if has_children {
                item.set(b"Count", PdfObject::Int(if open { below } else { -below }));
            } else {
                item.remove(b"Count");
            }
            visible += 1 + if open && has_children { below } else { 0 };
            kept.push((child, item));
        }
        let refs: Vec<PdfObject> = kept
            .iter()
            .map(|(child, _)| self.edits.reference(*child))
            .collect();
        let parent = self.edits.reference(number);
        for (i, (child, mut item)) in kept.into_iter().enumerate() {
            item.set(b"Parent", parent.clone());
            match i.checked_sub(1).and_then(|p| refs.get(p)) {
                Some(prev) => item.set(b"Prev", prev.clone()),
                None => item.remove(b"Prev"),
            }
            match refs.get(i + 1) {
                Some(next) => item.set(b"Next", next.clone()),
                None => item.remove(b"Next"),
            }
            self.edits.set(child, PdfObject::Dict(item));
        }
        match (refs.first(), refs.last()) {
            (Some(first), Some(last)) => {
                dict.set(b"First", first.clone());
                dict.set(b"Last", last.clone());
            }
            _ => {
                dict.remove(b"First");
                dict.remove(b"Last");
            }
        }
        visible
    }

    /// 留下的一页上指向删掉的页的链接注释去掉。
    fn links(&mut self, page: u32) {
        let Some(mut dict) = self.edits.dict(page) else {
            return;
        };
        let Some(PdfObject::Array(annots)) =
            dict.get(b"Annots").and_then(|a| self.edits.resolve(a))
        else {
            return;
        };
        let left: Vec<PdfObject> = annots
            .iter()
            .filter(|annot| !self.link_gone(annot))
            .cloned()
            .collect();
        if left.len() != annots.len()
            && self
                .edits
                .replace_in(&mut dict, b"Annots", PdfObject::Array(left))
        {
            self.edits.set(page, PdfObject::Dict(dict));
        }
    }

    fn link_gone(&self, annot: &PdfObject) -> bool {
        let Some(PdfObject::Dict(dict)) = self.edits.resolve(annot) else {
            return false;
        };
        dict.get(b"Subtype").and_then(PdfObject::as_name) == Some(b"Link".as_slice())
            && self.targets_gone(&dict)
    }

    /// 一页的 `/Annots` 里的引用。
    fn annots_of(&self, page: u32) -> Vec<u32> {
        let Some(dict) = self.edits.dict(page) else {
            return Vec::new();
        };
        match dict.get(b"Annots").and_then(|a| self.edits.resolve(a)) {
            Some(PdfObject::Array(items)) => items
                .iter()
                .filter_map(|item| item.as_ref().map(|(number, _)| number))
                .collect(),
            _ => Vec::new(),
        }
    }

    /// 表单域：在删掉的页上的控件从域树里去掉（见 [`Self::keep_field`]），`/CO` 跟着改。返回根对象改了没有。
    fn fields(&mut self, root: &mut PdfDict, kept: &[u32]) -> bool {
        let Some(PdfObject::Dict(mut form)) =
            root.get(b"AcroForm").and_then(|f| self.edits.resolve(f))
        else {
            return false;
        };
        let Some(PdfObject::Array(fields)) =
            form.get(b"Fields").and_then(|f| self.edits.resolve(f))
        else {
            return false;
        };
        let on_kept: BTreeSet<u32> = kept.iter().flat_map(|&page| self.annots_of(page)).collect();
        let on_gone: BTreeSet<u32> = self
            .gone
            .iter()
            .flat_map(|&page| self.annots_of(page))
            .filter(|number| !on_kept.contains(number))
            .collect();
        let mut fields_pass = FieldPass {
            on_kept,
            on_gone,
            removed: BTreeSet::new(),
            visited: BTreeSet::new(),
        };
        let left: Vec<PdfObject> = fields
            .iter()
            .filter(|field| self.keep_field(field, &mut fields_pass, 0))
            .cloned()
            .collect();
        if fields_pass.removed.is_empty() {
            return false;
        }
        let mut form_changed = false;
        if left.len() != fields.len() {
            form_changed |= self
                .edits
                .replace_in(&mut form, b"Fields", PdfObject::Array(left));
        }
        if let Some(PdfObject::Array(order)) = form.get(b"CO").and_then(|c| self.edits.resolve(c)) {
            let left: Vec<PdfObject> = order
                .iter()
                .filter(|field| {
                    field
                        .as_ref()
                        .is_none_or(|(number, _)| !fields_pass.removed.contains(&number))
                })
                .cloned()
                .collect();
            if left.len() != order.len() {
                form_changed |= self
                    .edits
                    .replace_in(&mut form, b"CO", PdfObject::Array(left));
            }
        }
        form_changed
            && self
                .edits
                .replace_in(root, b"AcroForm", PdfObject::Dict(form))
    }

    /// 这个域（或控件）留不留：在删掉的页上的控件不留（在删掉的页的 `/Annots` 里、不在留下的页的里；不在任何一页
    /// 的 `/Annots` 里的看 `/P`）；有 `/Kids` 的，孩子都不留了它也不留，留下一部分时改 `/Kids`。
    fn keep_field(&mut self, field: &PdfObject, pass: &mut FieldPass, depth: usize) -> bool {
        let PdfObject::Ref(number, _) = field else {
            return true;
        };
        let number = *number;
        if depth > MAX_DEPTH || !pass.visited.insert(number) {
            return true;
        }
        if pass.on_gone.contains(&number) {
            pass.removed.insert(number);
            return false;
        }
        let Some(mut dict) = self.edits.dict(number) else {
            return true;
        };
        let widget =
            dict.get(b"Subtype").and_then(PdfObject::as_name) == Some(b"Widget".as_slice());
        let on_gone_page = dict
            .get(b"P")
            .and_then(PdfObject::as_ref)
            .is_some_and(|(page, _)| self.gone.contains(&page));
        if widget && on_gone_page && !pass.on_kept.contains(&number) {
            pass.removed.insert(number);
            return false;
        }
        let Some(PdfObject::Array(kids)) = dict.get(b"Kids").and_then(|k| self.edits.resolve(k))
        else {
            return true;
        };
        let left: Vec<PdfObject> = kids
            .iter()
            .filter(|kid| self.keep_field(kid, pass, depth + 1))
            .cloned()
            .collect();
        if left.len() == kids.len() {
            return true;
        }
        if left.is_empty() {
            pass.removed.insert(number);
            return false;
        }
        if self
            .edits
            .replace_in(&mut dict, b"Kids", PdfObject::Array(left))
        {
            self.edits.set(number, PdfObject::Dict(dict));
        }
        true
    }

    /// 打开时的动作跳到删掉的页的话去掉。返回根对象改了没有。
    fn open_action(&mut self, root: &mut PdfDict) -> bool {
        let Some(action) = root.get(b"OpenAction") else {
            return false;
        };
        let gone = match self.edits.resolve(action) {
            Some(PdfObject::Array(_)) => self.dest_gone(action),
            Some(PdfObject::Dict(_)) => self.action_gone(action),
            _ => false,
        };
        if gone {
            root.remove(b"OpenAction");
        }
        gone
    }
}

/// 收拾域树时的记录。
struct FieldPass {
    /// 留下的页上的注释
    on_kept: BTreeSet<u32>,
    /// 只在删掉的页上的注释
    on_gone: BTreeSet<u32>,
    /// 去掉了的域和控件
    removed: BTreeSet<u32>,
    visited: BTreeSet<u32>,
}
