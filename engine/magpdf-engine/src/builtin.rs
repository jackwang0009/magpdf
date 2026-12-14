//! 内置标签模板（方案 11.7，《货代业务规则》第 2 节）：箱唛、进仓标签、空运货物标签、分拣标签。
//!
//! 模板不是现成的 PDF，是一份定义：JSON 写在 `assets/templates/labels/`，编译时嵌进引擎。新建文档时按定义现做——
//! 建空白页，逐项放组件、画线，走的就是用户一个个放组件的那条路。所以文字里的中文嵌的是这台电脑上的系统字体的
//! 子集，序号、条码、日期都是真的组件，打开之后能改参数，也能按序号批量生成。
//!
//! 定义的格式（位置和页面尺寸的单位是 mm，页面左上角是原点，y 向下）：
//! ```json
//! { "id": "carton-mark", "name": "箱唛（主唛、侧唛）", "category": "标签", "page": [100, 100],
//!   "pages": [ { "items": [
//!     { "type": "text", "at": [6, 8], "params": { "content": "SHIPPING MARK", "size": 7 } },
//!     { "type": "rule", "from": [3.5, 30], "to": [96.5, 30], "width": 0.3 }
//!   ] } ] }
//! ```
//! - `type` 是组件的种类（`text`、`serial`、`code128`、`awb`、`date`……）或者 `rule`。
//! - 组件的 `at` 是它左上角的位置（和界面上拖出来的组件一样），`params` 就是 `comp.place` 的参数
//!   （`content`、`size`（pt）、`color`、`extra`……），没给的用参数定义里的默认值；日期没给内容时是新建那天。
//! - `rule` 是一条横线或竖线，`from`、`to` 是两端（mm），`width` 是线宽（mm）。画成普通的描边路径，不是组件。
//! - 一页最多一个序号组件。每一项都按《组件参数定义》检查过，定义写错了在测试里就会发现。

use std::collections::BTreeMap;

use magpdf_components::params::OwnedValue;
use pdfium_sys::Library;
use serde::Deserialize;

use crate::component::{ComponentKind, ComponentSpec, PT_PER_MM};
use crate::edit::{EditError, Session};

/// 全部定义，按列出的先后（箱唛、进仓、空运、分拣）。前面是文件里写的 `id`，查找时不用先解析。
const DEFINITIONS: [(&str, &str); 4] = [
    (
        "carton-mark",
        include_str!("../../../assets/templates/labels/carton-mark.json"),
    ),
    (
        "warehouse-receipt",
        include_str!("../../../assets/templates/labels/warehouse-receipt.json"),
    ),
    (
        "air-cargo",
        include_str!("../../../assets/templates/labels/air-cargo.json"),
    ),
    (
        "sorting",
        include_str!("../../../assets/templates/labels/sorting.json"),
    ),
];

/// 线宽的上限（mm），再粗就不是分栏线了。
const MAX_RULE_WIDTH_MM: f32 = 3.0;

/// 页数的上限，和新建空白文档一样。
const MAX_PAGES: usize = 500;

/// 内置模板出的错。
#[derive(Debug, thiserror::Error)]
pub enum BuiltinError {
    /// 定义本身有问题。定义是编进程序里的，测试保证不会出现。
    #[error("内置模板“{id}”的定义有误：{reason}")]
    Definition { id: String, reason: String },
    /// 做文档的时候出错：放不上组件、找不到字体……说明可以直接给用户看。
    #[error(transparent)]
    Edit(#[from] EditError),
}

fn invalid(id: &str, reason: impl Into<String>) -> BuiltinError {
    BuiltinError::Definition {
        id: id.to_owned(),
        reason: reason.into(),
    }
}

/// 一个内置模板。
#[derive(Debug, Clone, PartialEq)]
pub struct Template {
    pub id: String,
    pub name: String,
    pub category: String,
    /// 页面大小（宽、高，mm）。每一页一样大。
    pub page_mm: (f32, f32),
    /// 每一页上的东西，按放上去的先后（后放的在上面）。
    pub pages: Vec<Vec<Item>>,
}

/// 页面上的一项。
#[derive(Debug, Clone, PartialEq)]
pub enum Item {
    /// 一个组件，左上角在 `at`（mm）。
    Component {
        kind: ComponentKind,
        params: ItemParams,
        at: (f32, f32),
    },
    /// 一条横线或竖线，两端和线宽的单位都是 mm。
    Rule {
        from: (f32, f32),
        to: (f32, f32),
        width: f32,
    },
}

/// 组件的参数，没给的（`None`）用参数定义里的默认值。
#[derive(Debug, Clone, PartialEq, Default)]
pub struct ItemParams {
    pub content: Option<String>,
    /// 字号、条高等主尺寸，单位 pt。
    pub size: Option<f32>,
    pub ec_level: Option<String>,
    pub color: Option<String>,
    pub border: Option<String>,
    pub date_format: Option<String>,
    /// 这种组件特有的参数，键不带 `extra.`。
    pub extra: BTreeMap<String, OwnedValue>,
}

impl Item {
    /// 组件项的完整参数；`rule` 是 `None`。日期没给内容时取今天，所以每次问都按当天算。
    pub fn spec(&self) -> Option<ComponentSpec> {
        let Self::Component { kind, params, .. } = self else {
            return None;
        };
        Some(ComponentSpec {
            kind: *kind,
            content: params
                .content
                .clone()
                .unwrap_or_else(|| kind.default_content()),
            size: params.size.unwrap_or_else(|| kind.default_size()),
            ec_level: params.ec_level.clone(),
            color: params.color.clone(),
            border: params.border.clone(),
            date_format: params.date_format.clone(),
            checkbox: None,
            extra: params.extra.clone(),
        })
    }
}

impl Template {
    /// 页面大小（pt）。
    pub fn page_size_pt(&self) -> (f32, f32) {
        (self.page_mm.0 * PT_PER_MM, self.page_mm.1 * PT_PER_MM)
    }

    /// 把定义做成文档：每页建一张空白页，再按定义里的先后放组件、画线。放组件走的是用户放组件的同一条路，所以
    /// 返回的会话里留着这些操作的撤销记录；要给用户的文档先存成文件再打开（打开的文档没有历史），只拿来画缩略图
    /// 的直接丢掉。
    ///
    /// 日期组件没写内容时取现在这一天。放不上去的（比如要显示中文却找不到字体）整个失败。
    pub fn create<'lib>(&self, lib: &'lib Library) -> Result<Session<'lib>, BuiltinError> {
        let (width, height) = self.page_size_pt();
        // 定义里的位置是从页面左上角往下量的，PDF 用户空间的原点在左下角
        let to_pdf = |(x, y): (f32, f32)| (x * PT_PER_MM, height - y * PT_PER_MM);
        let mut session = Session::create(lib)?;
        for (page, items) in self.pages.iter().enumerate() {
            session.add_blank_page(width, height)?;
            for item in items {
                match item {
                    Item::Component { at, .. } => {
                        let Some(spec) = item.spec() else { continue };
                        session.place_component(page, &spec, to_pdf(*at))?;
                    }
                    Item::Rule { from, to, width } => {
                        session.place_rule(page, to_pdf(*from), to_pdf(*to), *width * PT_PER_MM)?;
                    }
                }
            }
        }
        Ok(session)
    }
}

/// 全部内置模板，按固定的先后：箱唛、进仓标签、空运货物标签、分拣标签。
pub fn templates() -> Result<Vec<Template>, BuiltinError> {
    DEFINITIONS
        .iter()
        .map(|(id, json)| Template::parse(id, json))
        .collect()
}

/// 按编号找一个内置模板；没有这个编号时是 `Ok(None)`。
pub fn find(id: &str) -> Result<Option<Template>, BuiltinError> {
    DEFINITIONS
        .iter()
        .find(|(known, _)| *known == id)
        .map(|(id, json)| Template::parse(id, json))
        .transpose()
}

impl Template {
    /// 解析一份定义，并把每一项按参数定义检查一遍。`id` 是这份定义应有的编号。
    pub fn parse(id: &str, json: &str) -> Result<Self, BuiltinError> {
        let raw: RawTemplate =
            serde_json::from_str(json).map_err(|e| invalid(id, e.to_string()))?;
        if raw.id != id {
            return Err(invalid(id, format!("文件里写的编号是“{}”，对不上", raw.id)));
        }
        if raw.name.trim().is_empty() || raw.category.trim().is_empty() {
            return Err(invalid(id, "名字和分类都不能空"));
        }
        let [width, height] = raw.page;
        if ![width, height]
            .iter()
            .all(|side| side.is_finite() && *side > 0.0)
        {
            return Err(invalid(id, "页面尺寸要是正数"));
        }
        if raw.pages.is_empty() || raw.pages.len() > MAX_PAGES {
            return Err(invalid(id, format!("页数要在 1 到 {MAX_PAGES} 之间")));
        }
        let mut pages = Vec::with_capacity(raw.pages.len());
        for (page, raw_page) in raw.pages.into_iter().enumerate() {
            let mut items = Vec::with_capacity(raw_page.items.len());
            for (index, raw_item) in raw_page.items.into_iter().enumerate() {
                let place = format!("第 {} 页第 {} 项", page + 1, index + 1);
                let item = parse_item(raw_item, (width, height))
                    .map_err(|reason| invalid(id, format!("{place}：{reason}")))?;
                items.push(item);
            }
            let serials = items
                .iter()
                .filter(|item| {
                    matches!(
                        item,
                        Item::Component { kind, .. } if *kind == ComponentKind::Serial
                    )
                })
                .count();
            if serials > 1 {
                return Err(invalid(
                    id,
                    format!("第 {} 页有 {serials} 个序号组件，一页只能放一个", page + 1),
                ));
            }
            pages.push(items);
        }
        Ok(Self {
            id: raw.id,
            name: raw.name,
            category: raw.category,
            page_mm: (width, height),
            pages,
        })
    }
}

fn parse_item(raw: RawItem, page: (f32, f32)) -> Result<Item, String> {
    let inside = |(x, y): (f32, f32)| {
        x.is_finite() && y.is_finite() && (0.0..=page.0).contains(&x) && (0.0..=page.1).contains(&y)
    };
    if raw.kind == "rule" {
        let (Some(from), Some(to), Some(width)) = (raw.from, raw.to, raw.width) else {
            return Err("线要有 from、to、width".to_owned());
        };
        if raw.at.is_some() || raw.params.is_some() {
            return Err("线没有 at、params".to_owned());
        }
        let (from, to) = ((from[0], from[1]), (to[0], to[1]));
        if !inside(from) || !inside(to) {
            return Err("线的端点在页面外面".to_owned());
        }
        if from.0 != to.0 && from.1 != to.1 {
            return Err("线只能是横线或竖线".to_owned());
        }
        if !(width.is_finite() && width > 0.0 && width <= MAX_RULE_WIDTH_MM) {
            return Err(format!("线宽要在 0 到 {MAX_RULE_WIDTH_MM} mm 之间"));
        }
        return Ok(Item::Rule { from, to, width });
    }
    let kind =
        ComponentKind::parse(&raw.kind).ok_or_else(|| format!("不认识的组件类型“{}”", raw.kind))?;
    if raw.from.is_some() || raw.to.is_some() || raw.width.is_some() {
        return Err("组件没有 from、to、width".to_owned());
    }
    let at = raw.at.ok_or("组件要有 at")?;
    let at = (at[0], at[1]);
    if !inside(at) {
        return Err("组件的位置在页面外面".to_owned());
    }
    let raw_params = raw.params.unwrap_or_default();
    let params = ItemParams {
        content: raw_params.content,
        size: raw_params.size,
        ec_level: raw_params.ec_level,
        color: raw_params.color,
        border: raw_params.border,
        date_format: raw_params.date_format,
        extra: raw_params
            .extra
            .into_iter()
            .map(|(key, value)| {
                let value = match value {
                    RawValue::Bool(flag) => OwnedValue::Bool(flag),
                    RawValue::Number(number) => OwnedValue::Number(number),
                    RawValue::Text(text) => OwnedValue::Str(text),
                };
                (key, value)
            })
            .collect(),
    };
    let item = Item::Component { kind, params, at };
    if let Some(spec) = item.spec() {
        spec.validate()
            .map_err(|problem| format!("{}（{}）", problem.message, problem.key))?;
    }
    Ok(item)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawTemplate {
    id: String,
    name: String,
    category: String,
    page: [f32; 2],
    pages: Vec<RawPage>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawPage {
    items: Vec<RawItem>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawItem {
    #[serde(rename = "type")]
    kind: String,
    at: Option<[f32; 2]>,
    params: Option<RawParams>,
    from: Option<[f32; 2]>,
    to: Option<[f32; 2]>,
    width: Option<f32>,
}

/// 和协议里的 `ComponentParams` 一样的写法（驼峰），只是没有 `checkbox`：内置模板里用不到勾选框。
#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RawParams {
    content: Option<String>,
    size: Option<f32>,
    ec_level: Option<String>,
    color: Option<String>,
    border: Option<String>,
    date_format: Option<String>,
    #[serde(default)]
    extra: BTreeMap<String, RawValue>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum RawValue {
    Bool(bool),
    Number(f64),
    Text(String),
}

#[cfg(test)]
mod tests {
    use magpdf_components::params::{self, AdviceLevel};
    use pdfium_sys::{Document, Library, Page, RenderOptions};

    use super::*;
    use crate::batch::{self, SerialBatch};
    use crate::component::code128_modules;

    /// 编号、名字、页面尺寸（mm）、页数，顺序就是列出来的顺序。
    const EXPECTED: [(&str, &str, (f32, f32), usize); 4] = [
        ("carton-mark", "箱唛（主唛、侧唛）", (100.0, 100.0), 2),
        ("warehouse-receipt", "进仓标签", (100.0, 100.0), 1),
        ("air-cargo", "空运货物标签", (100.0, 150.0), 1),
        ("sorting", "分拣标签", (100.0, 150.0), 1),
    ];

    /// 一个条码占的地方不能有别的东西的最小宽度：Code 128 的静区是 10 个模块，一个模块 1 pt。
    const QUIET_ZONE_MM: f32 = 10.0 / PT_PER_MM;

    /// 离页边至少这么远（mm）。
    const MARGIN_MM: f32 = 3.0;

    /// 量位置时的容差（mm）。
    const EPS: f32 = 0.01;

    /// 每个模板做一次文档，交给 `check`。
    fn for_each_built(mut check: impl FnMut(&Library, &Template, &mut Session<'_>)) {
        let _guard = crate::pdfium_lock::lock();
        let lib = Library::init().expect("PDFium");
        for template in templates().expect("定义能解析") {
            let mut session = template
                .create(&lib)
                .unwrap_or_else(|e| panic!("{}：{e}", template.id));
            check(&lib, &template, &mut session);
        }
    }

    /// 页面上一个对象的位置（mm，页面左上角为原点）。
    #[derive(Debug, Clone)]
    struct Boxed {
        what: String,
        rule: bool,
        left: f32,
        top: f32,
        right: f32,
        bottom: f32,
    }

    impl Boxed {
        fn overlaps(&self, other: &Self) -> bool {
            self.left < other.right - EPS
                && other.left < self.right - EPS
                && self.top < other.bottom - EPS
                && other.top < self.bottom - EPS
        }
    }

    fn boxes(template: &Template, session: &mut Session<'_>, page: usize) -> Vec<Boxed> {
        let height = template.page_mm.1;
        session
            .objects(page)
            .expect("列对象")
            .into_iter()
            .map(|object| {
                let b = object.bounds.expect("对象有包围盒");
                let (what, rule) = match &object.component {
                    Some(spec) => (format!("{} {:?}", spec.kind.name(), spec.content), false),
                    None => (format!("{:?}", object.kind), true),
                };
                Boxed {
                    what,
                    rule,
                    left: b.left / PT_PER_MM,
                    top: height - b.top / PT_PER_MM,
                    right: b.right / PT_PER_MM,
                    bottom: height - b.bottom / PT_PER_MM,
                }
            })
            .collect()
    }

    /// 页面上每个对象的位置，一行一个，调版面时看。
    fn describe(boxes: &[Boxed]) -> String {
        boxes
            .iter()
            .map(|b| {
                format!(
                    "{:6.2} {:6.2} {:6.2} {:6.2}  ({:5.2} x {:5.2})  {}\n",
                    b.left,
                    b.top,
                    b.right,
                    b.bottom,
                    b.right - b.left,
                    b.bottom - b.top,
                    b.what
                )
            })
            .collect()
    }

    /// 版面上不对的地方，一条一句话；没有问题时是空的：
    /// 每一项都放上去了、还认得出是什么；都在页面里、离边至少 3 mm（线也一样）；组件之间、组件和线之间不重叠
    ///（挨着可以）；条码够高（不小于 12 mm），左右各留 10 个模块的静区，静区里没有别的东西。
    fn layout_problems(template: &Template, session: &mut Session<'_>) -> Vec<String> {
        let mut problems = Vec::new();
        let (width, height) = template.page_mm;
        for (page, items) in template.pages.iter().enumerate() {
            let at = |what: &str| format!("{} 第 {} 页 {what}", template.id, page + 1);
            let boxes = boxes(template, session, page);
            if boxes.len() != items.len() {
                problems.push(at(&format!(
                    "定义里有 {} 项，页面上有 {} 个对象",
                    items.len(),
                    boxes.len()
                )));
                continue;
            }
            for (index, (item, b)) in items.iter().zip(&boxes).enumerate() {
                let kind_ok = match item {
                    Item::Rule { .. } => b.rule,
                    Item::Component { kind, .. } => b.what.starts_with(kind.name()),
                };
                if !kind_ok {
                    problems.push(at(&format!("第 {} 项放上去之后是 {}", index + 1, b.what)));
                }
                if b.left < MARGIN_MM - EPS
                    || b.top < MARGIN_MM - EPS
                    || b.right > width - MARGIN_MM + EPS
                    || b.bottom > height - MARGIN_MM + EPS
                {
                    problems.push(at(&format!("{} 离页边不到 3 mm：{b:?}", b.what)));
                }
            }
            for (i, a) in boxes.iter().enumerate() {
                for b in &boxes[i + 1..] {
                    if !(a.rule && b.rule) && a.overlaps(b) {
                        problems.push(at(&format!("{} 和 {} 重叠", a.what, b.what)));
                    }
                }
            }
            for (item, b) in items.iter().zip(&boxes) {
                let Some(spec) = item.spec() else { continue };
                // 条码的位置：Code 128 组件整个就是条；空运单号组件的条在 Form 的下半部分
                let bars = match spec.kind {
                    ComponentKind::Code128 => Some((b.right - b.left, b.bottom - b.top)),
                    ComponentKind::Awb
                        if spec.extra_text("barcode").as_deref() == Some("code128") =>
                    {
                        let digits: String =
                            spec.content.chars().filter(char::is_ascii_digit).collect();
                        let modules: u32 = code128_modules(&digits)
                            .expect("条码内容能编码")
                            .iter()
                            .map(|m| u32::from(*m))
                            .sum();
                        let bar_height = spec.extra_number("barHeight").expect("条高");
                        Some((modules as f32 / PT_PER_MM, bar_height / PT_PER_MM))
                    }
                    _ => None,
                };
                let Some((bars_width, bars_height)) = bars else {
                    continue;
                };
                if bars_height < 12.0 - EPS {
                    problems.push(at(&format!("{} 的条只有 {bars_height:.1} mm 高", b.what)));
                }
                let zone = Boxed {
                    what: format!("{} 的静区", b.what),
                    rule: false,
                    left: b.left - QUIET_ZONE_MM,
                    top: b.bottom - bars_height,
                    right: b.left + bars_width + QUIET_ZONE_MM,
                    bottom: b.bottom,
                };
                for other in boxes.iter().filter(|other| other.what != b.what) {
                    if zone.overlaps(other) {
                        problems.push(at(&format!("{} 里有 {}", zone.what, other.what)));
                    }
                }
            }
        }
        problems
    }

    #[test]
    fn the_four_templates_are_listed_in_a_fixed_order() {
        let listed = templates().expect("定义能解析");
        let got: Vec<_> = listed
            .iter()
            .map(|t| (t.id.as_str(), t.name.as_str(), t.page_mm, t.pages.len()))
            .collect();
        assert_eq!(got, EXPECTED);
        assert!(listed.iter().all(|t| t.category == "标签"));
        assert_eq!(
            find("air-cargo").unwrap().map(|t| t.page_mm),
            Some((100.0, 150.0))
        );
        assert_eq!(find("nope").unwrap(), None);
        assert_eq!(find("").unwrap(), None);
    }

    #[test]
    fn every_component_passes_the_parameter_definitions() {
        for template in templates().expect("定义能解析") {
            for (page, items) in template.pages.iter().enumerate() {
                let serials = items
                    .iter()
                    .filter_map(Item::spec)
                    .filter(|spec| spec.kind == ComponentKind::Serial)
                    .count();
                assert!(
                    serials <= 1,
                    "{} 第 {} 页有 {serials} 个序号",
                    template.id,
                    page + 1
                );
                for item in items {
                    let Some(spec) = item.spec() else { continue };
                    let name = format!("{} {} {:?}", template.id, spec.kind.name(), spec.content);
                    spec.validate()
                        .unwrap_or_else(|p| panic!("{name}：{}", p.message));
                    // 能生成、但值得看一眼的，不该有 Warning（校验位不对之类）；Note（航司是谁）可以有
                    let advice = params::advice(spec.kind.def(), |key| spec.param_value(key));
                    let warnings: Vec<_> = advice
                        .iter()
                        .filter(|a| a.level == AdviceLevel::Warning)
                        .collect();
                    assert!(warnings.is_empty(), "{name}：{warnings:?}");
                    assert!(spec.content.trim() != "", "{name} 没有内容");
                }
            }
        }
    }

    /// 每个模板里该有的条码：几个、什么内容（进仓编号、内部单号是文本和条码两个组件、内容相同；空运主单号
    /// 用空运单号组件带条码）。
    #[test]
    fn the_barcodes_carry_the_text_next_to_them() {
        let barcodes = |id: &str| -> Vec<(ComponentKind, String)> {
            let template = find(id).unwrap().unwrap();
            template
                .pages
                .iter()
                .flatten()
                .filter_map(Item::spec)
                .filter(|spec| {
                    spec.kind == ComponentKind::Code128
                        || (spec.kind == ComponentKind::Awb
                            && spec.extra_text("barcode").as_deref() == Some("code128"))
                })
                .map(|spec| (spec.kind, spec.content))
                .collect()
        };
        assert!(barcodes("carton-mark").is_empty());
        assert_eq!(
            barcodes("warehouse-receipt"),
            [(ComponentKind::Code128, "202608150001".to_owned())]
        );
        assert_eq!(
            barcodes("air-cargo"),
            [(ComponentKind::Awb, "999-1234 5675".to_owned())]
        );
        assert_eq!(
            barcodes("sorting"),
            [(ComponentKind::Code128, "NB2608150001".to_owned())]
        );
        // 文本和条码内容相同
        for (id, number) in [
            ("warehouse-receipt", "202608150001"),
            ("sorting", "NB2608150001"),
        ] {
            let template = find(id).unwrap().unwrap();
            let texts = template
                .pages
                .iter()
                .flatten()
                .filter_map(Item::spec)
                .filter(|spec| spec.kind == ComponentKind::Text && spec.content == number)
                .count();
            assert_eq!(texts, 1, "{id} 要有一个内容是 {number} 的文本");
        }
    }

    #[test]
    fn a_created_document_has_the_defined_pages_and_every_item_is_placed() {
        for_each_built(|_, template, session| {
            assert_eq!(session.page_count(), template.pages.len());
            let (width, height) = template.page_size_pt();
            for page in 0..session.page_count() {
                let opened = session.document().page(page).expect("页");
                assert!((opened.width() - width).abs() < 0.01, "{}", template.id);
                assert!((opened.height() - height).abs() < 0.01, "{}", template.id);
            }
            let problems = layout_problems(template, session);
            assert!(problems.is_empty(), "{problems:#?}");
        });
    }

    /// 内容长一点的真实值（长一点的目的港、订单号、重量，三位数的件数）不能伸出格子、压到别的字段。
    #[test]
    fn realistic_longer_values_still_fit_their_cells() {
        const LONGER: [(&str, &[(&str, &str)]); 4] = [
            (
                "carton-mark",
                &[
                    ("ACME", "ABC CO"),
                    ("LOS ANGELES", "LONG BEACH, CA"),
                    ("PO-2026-0815", "PO-2026-0815-A01"),
                    ("CT-8802-BLK", "CT-8802-BLK-XL"),
                    ("18.50 / 16.80 KGS", "118.50 / 116.80 KGS"),
                ],
            ),
            (
                "warehouse-receipt",
                &[
                    ("202608150001", "JC2608150001"),
                    ("ACME01", "ACME-0001-HK"),
                    ("LOS ANGELES", "SAVANNAH, GA"),
                ],
            ),
            (
                "air-cargo",
                &[
                    ("AIR CHINA CARGO", "EMIRATES SKYCARGO"),
                    ("LAX", "WAW"),
                    ("10", "120"),
                    ("SHA2608150001", "SHA26081500123"),
                    ("5", "120"),
                ],
            ),
            (
                "sorting",
                &[
                    ("ONT8", "ABCD1"),
                    ("ACME01", "ACME0123"),
                    ("NB2608150001", "NB26081500123"),
                ],
            ),
        ];
        let _guard = crate::pdfium_lock::lock();
        let lib = Library::init().expect("PDFium");
        for (id, replacements) in LONGER {
            let mut template = find(id).unwrap().expect("有这个模板");
            let mut replaced = 0;
            for item in template.pages.iter_mut().flatten() {
                let Item::Component { kind, params, .. } = item else {
                    continue;
                };
                if *kind == ComponentKind::Serial {
                    // 总数和当前一张都是三位数：`128/300`
                    for (key, value) in [("total", 300.0), ("preview", 128.0)] {
                        params
                            .extra
                            .insert(key.to_owned(), OwnedValue::Number(value));
                    }
                    replaced += 1;
                }
                if let Some((_, longer)) = replacements
                    .iter()
                    .find(|(from, _)| params.content.as_deref() == Some(*from))
                {
                    params.content = Some((*longer).to_owned());
                    replaced += 1;
                }
            }
            assert!(replaced >= replacements.len(), "{id}：有的要换的内容找不到");
            let mut session = template
                .create(&lib)
                .unwrap_or_else(|e| panic!("{id}：{e}"));
            let problems = layout_problems(&template, &mut session);
            assert!(problems.is_empty(), "{problems:#?}");
        }
    }

    /// 存盘再打开：文档是干净的（没有撤销记录），组件还认得出来、参数不变，能改参数。
    #[test]
    fn a_saved_template_reopens_clean_with_editable_components() {
        for_each_built(|lib, template, session| {
            let saved = session.save_full().expect("存盘");
            let doc = Document::load_bytes(lib, saved.bytes.to_vec(), None).expect("再打开");
            let mut reopened = Session::from_document(lib, doc);
            assert!(
                !reopened.can_undo() && !reopened.can_redo(),
                "{}",
                template.id
            );
            assert_eq!(reopened.page_count(), template.pages.len());

            let mut first_text = None;
            for (page, items) in template.pages.iter().enumerate() {
                let objects = reopened.objects(page).expect("列对象");
                assert_eq!(
                    objects.len(),
                    items.len(),
                    "{} 第 {} 页",
                    template.id,
                    page + 1
                );
                for (item, object) in items.iter().zip(&objects) {
                    let expected = item.spec();
                    let found = object.component.as_ref();
                    assert_eq!(found.map(|s| s.kind), expected.as_ref().map(|s| s.kind));
                    assert_eq!(
                        found.map(|s| &s.content),
                        expected.as_ref().map(|s| &s.content)
                    );
                    assert_eq!(found.map(|s| s.size), expected.as_ref().map(|s| s.size));
                    // 定义里给了的特有参数原样读回来（没给的读回来是默认值）
                    for (key, value) in expected.iter().flat_map(|s| &s.extra) {
                        assert_eq!(
                            found.and_then(|s| s.resolved_extra(key)).as_ref(),
                            Some(value),
                            "{} {key}",
                            template.id
                        );
                    }
                    if first_text.is_none()
                        && let Some(spec) = &object.component
                        && spec.kind == ComponentKind::Text
                    {
                        first_text = Some((object.id, spec.clone()));
                    }
                }
            }
            // 改一个文本组件的内容，不被保真校验挡住
            let (id, mut spec) = first_text.expect("每个模板都有文本");
            spec.content = "CHANGED".to_owned();
            reopened.update_component(id, &spec).expect("改得了参数");
            assert_eq!(reopened.component(id).expect("还是组件").content, "CHANGED");
        });
    }

    /// 页面上的字（一个空格分开），读出来看序号。
    fn page_text(page: &Page<'_>) -> String {
        let chars = page.text().expect("文字");
        let all: String = (0..chars.char_count())
            .filter_map(|index| chars.unicode(index).and_then(char::from_u32))
            .collect();
        all.split_whitespace().collect::<Vec<_>>().join(" ")
    }

    /// 按序号批量生成：每个模板的每一页都重复，序号连续、总数对，条码跟着内容走。
    #[test]
    fn batch_generation_repeats_every_page_with_running_serial_numbers() {
        for_each_built(|lib, template, session| {
            let pages = session.pages().to_vec();
            let source = session.extract_pages(&pages).expect("模板");
            // 130 张：两页一张的箱唛正好跨过一批（每批 250 页）的边界
            let total = 130;
            let report = batch::check(
                session.document(),
                &pages,
                Some(SerialBatch {
                    total,
                    start: 1,
                    step: 1,
                }),
            )
            .expect("检查");
            assert_eq!(
                report.problem_count, 0,
                "{} {:?}",
                template.id, report.problems
            );
            assert_eq!(report.pages, template.pages.len());

            let generated = batch::generate(
                lib,
                source,
                SerialBatch {
                    total,
                    start: 1,
                    step: 1,
                },
                |_, _| true,
            )
            .expect("生成");
            assert_eq!(generated.pages, total as usize * template.pages.len());
            let out = Document::load_bytes(lib, generated.bytes, None).expect("打开结果");
            let serial_text: Vec<String> = template
                .pages
                .iter()
                .flatten()
                .filter_map(Item::spec)
                .filter(|spec| spec.kind == ComponentKind::Serial)
                .map(|spec| spec.content.replace("{N}", &total.to_string()))
                .collect();
            assert_eq!(serial_text.len(), 1, "{} 有且只有一个序号组件", template.id);
            for label in 0..total as usize {
                let n = (label + 1).to_string();
                let shown = serial_text[0].replace("{n}", &n);
                // 序号在第几页：定义里有序号组件的那一页
                let serial_page = template
                    .pages
                    .iter()
                    .position(|items| {
                        items
                            .iter()
                            .filter_map(Item::spec)
                            .any(|s| s.kind == ComponentKind::Serial)
                    })
                    .expect("有序号的页");
                let page = out
                    .page(label * template.pages.len() + serial_page)
                    .expect("页");
                let text = page_text(&page);
                assert!(text.contains(&shown), "{} 第 {n} 张：{text}", template.id);
                // 条码和别的固定内容每一张都在
                let fixed = out.page(label * template.pages.len()).expect("页");
                assert!(fixed.object_count() >= 1);
            }
        });
    }

    fn broken(json: &str) -> String {
        match Template::parse("t", json) {
            Ok(_) => panic!("应该不通过：{json}"),
            Err(error) => error.to_string(),
        }
    }

    #[test]
    fn definition_mistakes_are_reported_with_where_they_are() {
        let page = |items: &str| {
            format!(
                r#"{{"id":"t","name":"测试","category":"标签","page":[100,100],"pages":[{{"items":[{items}]}}]}}"#
            )
        };
        // 好的定义能解析
        let fine = page(
            r#"{"type":"text","at":[5,5],"params":{"content":"A","size":10}},
               {"type":"rule","from":[3,50],"to":[97,50],"width":0.3}"#,
        );
        assert!(Template::parse("t", &fine).is_ok());

        assert!(broken("{").contains("t"));
        assert!(broken(&fine.replace(r#""id":"t""#, r#""id":"x""#)).contains("对不上"));
        assert!(broken(&fine.replace("\"name\":\"测试\",", "")).contains("name"));
        assert!(broken(&fine.replace("\"page\":[100,100]", "\"page\":[0,100]")).contains("正数"));
        assert!(broken(&fine.replace("\"width\"", "\"wide\"")).contains("wide"));
        let one = |item: &str| broken(&page(item));
        assert!(one(r#"{"type":"banana","at":[5,5]}"#).contains("第 1 页第 1 项"));
        assert!(one(r#"{"type":"banana","at":[5,5]}"#).contains("banana"));
        assert!(one(r#"{"type":"text"}"#).contains("at"));
        assert!(one(r#"{"type":"text","at":[500,5]}"#).contains("页面外面"));
        assert!(one(r#"{"type":"text","at":[5,5],"params":{"size":1000}}"#).contains("size"));
        assert!(one(r#"{"type":"text","at":[5,5],"params":{"colour":"red"}}"#).contains("colour"));
        assert!(one(r#"{"type":"text","at":[5,5],"from":[1,1]}"#).contains("from"));
        assert!(
            one(r#"{"type":"rule","from":[3,50],"to":[97,60],"width":0.3}"#).contains("横线或竖线")
        );
        assert!(one(r#"{"type":"rule","from":[3,50],"to":[97,50]}"#).contains("from、to、width"));
        assert!(
            one(r#"{"type":"rule","from":[3,50],"to":[197,50],"width":0.3}"#).contains("页面外面")
        );
        assert!(one(r#"{"type":"rule","from":[3,50],"to":[97,50],"width":0}"#).contains("线宽"));
        assert!(
            one(r#"{"type":"rule","at":[3,50],"from":[3,50],"to":[97,50],"width":1}"#)
                .contains("at")
        );
        assert!(
            one(r#"{"type":"serial","at":[5,5]},{"type":"serial","at":[5,20]}"#)
                .contains("一页只能放一个")
        );
    }

    /// 设了 `MAGPDF_BUILTIN_PNG`（一个目录）时，把每个模板的每一页画成 200 dpi 的 PNG，连同各对象的位置放进去，
    /// 调版面时用。平时什么也不写。
    #[test]
    fn pages_are_rendered_for_looking_at_when_asked() {
        let Some(dir) = std::env::var_os("MAGPDF_BUILTIN_PNG") else {
            return;
        };
        let dir = std::path::PathBuf::from(dir);
        std::fs::create_dir_all(&dir).expect("建目录");
        for_each_built(|_, template, session| {
            for page in 0..template.pages.len() {
                let name = format!("{}-{}", template.id, page + 1);
                let bitmap = session
                    .page(page)
                    .expect("页")
                    .render(RenderOptions::dpi(200.0))
                    .expect("渲染");
                image::RgbaImage::from_raw(bitmap.width(), bitmap.height(), bitmap.to_rgba())
                    .expect("像素")
                    .save(dir.join(format!("{name}.png")))
                    .expect("写 PNG");
                std::fs::write(
                    dir.join(format!("{name}.txt")),
                    describe(&boxes(template, session, page)),
                )
                .expect("写位置");
            }
        });
    }
}
