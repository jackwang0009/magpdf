//! 组件内容的校验值（《私有数据格式》4.5）：一个误报都不能有，别的软件改过的认得出。

use std::sync::Arc;

use magpdf_content::PdfDocument;
use magpdf_content::pdf::object::{PdfObject, PdfStreamRef};
use magpdf_content::pdf::pages::{Contents, walk_pages};
use magpdf_content::pdf::writer::IncrementalWriter;
use magpdf_content::rewrite::optimize;
use magpdf_text::fontmatch::FontLibrary;
use pdfium_sys::{Document, Library, Matrix, PageObject, SaveFlags};

use crate::batch::{self, SerialBatch};
use crate::checkbox::CheckboxOptions;
use crate::component::{ComponentKind, ComponentSpec, MARK, OwnedValue};
use crate::component_digest::HASH;
use crate::edit::integrity::Checked;
use crate::edit::{ObjectId, Session, ZOrder};

// ---- 组件样本 ----

/// 全部种类。加了种类这里要跟着加（见 [`the_samples_cover_every_kind`]）。
const KINDS: [ComponentKind; 18] = [
    ComponentKind::Text,
    ComponentKind::Date,
    ComponentKind::Checkbox,
    ComponentKind::Code128,
    ComponentKind::Qr,
    ComponentKind::TextStamp,
    ComponentKind::Container,
    ComponentKind::BlNo,
    ComponentKind::Awb,
    ComponentKind::AmountWords,
    ComponentKind::Serial,
    ComponentKind::Gs1128,
    ComponentKind::Code39,
    ComponentKind::Ean13,
    ComponentKind::UpcA,
    ComponentKind::Itf14,
    ComponentKind::DataMatrix,
    ComponentKind::Pdf417,
];

fn spec(kind: ComponentKind, content: &str) -> ComponentSpec {
    ComponentSpec {
        kind,
        content: content.to_owned(),
        size: kind.default_size(),
        ec_level: None,
        color: None,
        border: None,
        date_format: None,
        checkbox: None,
        extra: Default::default(),
    }
}

fn plain(kind: ComponentKind) -> ComponentSpec {
    spec(kind, &kind.default_content())
}

fn with(mut spec: ComponentSpec, key: &str, value: OwnedValue) -> ComponentSpec {
    spec.extra.insert(key.to_owned(), value);
    spec
}

fn number(value: f64) -> OwnedValue {
    OwnedValue::Number(value)
}

fn string(value: &str) -> OwnedValue {
    OwnedValue::Str(value.to_owned())
}

/// 每种组件的默认参数，再加几组带中文、粗体、有框、字距、缩进、颜色的。序号组件一页只能放一个，另外放。
fn samples() -> Vec<ComponentSpec> {
    let mut found: Vec<ComponentSpec> = KINDS
        .into_iter()
        .filter(|&kind| kind != ComponentKind::Serial)
        .map(plain)
        .collect();
    let text = |content: &str| spec(ComponentKind::Text, content);
    found.push(text("提单号 MSKU1234565\n收货人：上海市浦东新区"));
    found.push(ComponentSpec {
        color: Some("#c00000".to_owned()),
        ..text("红字 RED\n第二行")
    });
    found.push(with(
        text("MSKU 1234565\nAWB 999-12345675"),
        "tracking",
        number(200.0),
    ));
    let lib = FontLibrary::shared();
    if lib.find_family("Arial").is_some() {
        let bold = with(text("Bold Italic AV To"), "font", string("Arial"));
        let bold = with(bold, "bold", OwnedValue::Bool(true));
        found.push(with(bold, "italic", OwnedValue::Bool(true)));
    }
    if lib.find_family("微软雅黑").is_some() {
        let chinese = with(text("中文粗体：净重 12.5 KG"), "font", string("微软雅黑"));
        let chinese = with(chinese, "bold", OwnedValue::Bool(true));
        found.push(with(chinese.clone(), "tracking", number(-60.0)));
        found.push(chinese);
    }
    if lib.find_family("宋体").is_some() {
        let chinese = with(text("中文宋体：毛重 13 KG"), "font", string("宋体"));
        found.push(with(chinese, "tracking", number(120.0)));
    }
    let boxed = with(
        text("自动换行 wrap this long line of text inside the box"),
        "boxWidth",
        number(90.0),
    );
    found.push(with(boxed.clone(), "indent", number(20.0)));
    found.push(with(
        with(boxed, "boxHeight", number(24.0)),
        "overflow",
        string("shrink"),
    ));
    found.push(with(
        with(text("缩进\nAAAA"), "indent", number(36.0)),
        "align",
        string("center"),
    ));
    for format in ["YYYY年M月D日", "DD MMM YYYY"] {
        found.push(ComponentSpec {
            date_format: Some(format.to_owned()),
            ..plain(ComponentKind::Date)
        });
    }
    for (state, label_side) in [("check", "left"), ("cross", "right")] {
        found.push(ComponentSpec {
            checkbox: Some(CheckboxOptions {
                state: state.to_owned(),
                label_side: label_side.to_owned(),
                line_width: 1.5,
                font_size: 14.0,
            }),
            ..spec(ComponentKind::Checkbox, "已检查 Checked")
        });
    }
    found.push(spec(ComponentKind::Code128, "MSKU1234565-0001"));
    found.push(ComponentSpec {
        ec_level: Some("H".to_owned()),
        ..spec(ComponentKind::Qr, "https://example.com/查询?no=1234567")
    });
    found.push(ComponentSpec {
        color: Some("#1040c0".to_owned()),
        ..spec(ComponentKind::TextStamp, "仅供参考")
    });
    let container = with(
        plain(ComponentKind::Container),
        "sealNo",
        string("ML1234567"),
    );
    found.push(with(
        with(container.clone(), "barcode", string("code128")),
        "layout",
        string("stacked"),
    ));
    found.push(with(container, "layout", string("inline")));
    found.push(with(
        plain(ComponentKind::BlNo),
        "barcode",
        string("code128"),
    ));
    found.push(with(
        plain(ComponentKind::Awb),
        "barcode",
        string("code128"),
    ));
    for mode in ["amountCny", "amountEn"] {
        found.push(with(
            spec(ComponentKind::AmountWords, "1234567.89"),
            "mode",
            string(mode),
        ));
    }
    found.push(with(
        plain(ComponentKind::Code39),
        "showText",
        OwnedValue::Bool(false),
    ));
    found.push(with(
        plain(ComponentKind::Ean13),
        "printerDpi",
        string("none"),
    ));
    found
}

#[test]
fn the_samples_cover_every_kind() {
    let names: Vec<&str> = magpdf_components::params::COMPONENTS
        .iter()
        .map(|def| def.kind)
        .collect();
    let covered: Vec<&str> = KINDS.iter().map(|kind| kind.name()).collect();
    assert_eq!(names, covered);
}

// ---- 公用的小工具 ----

fn with_library(f: impl FnOnce(&Library)) {
    let _guard = crate::pdfium_lock::lock();
    f(&Library::init().expect("PDFium"));
}

fn open(lib: &Library, bytes: Arc<Vec<u8>>) -> Session<'_> {
    Session::from_document(
        lib,
        Document::load_shared(lib, bytes, None).expect("打得开"),
    )
}

fn saved(session: &Session<'_>) -> Arc<Vec<u8>> {
    session.save_full().expect("能存").bytes
}

/// 样本摆在几页上：三列；第二页转了 90°；每页一个序号组件（排在引用 `{n}` 的组件后面，放上去时它们跟着重新
/// 生成）。返回放上去的组件。
fn place_samples(session: &mut Session<'_>) -> Vec<ObjectId> {
    let specs = samples();
    let (first, second) = specs.split_at(specs.len() / 2);
    let mut placed = Vec::new();
    for (page, specs) in [first, second].into_iter().enumerate() {
        session.add_blank_page(1200.0, 1600.0).expect("空白页");
        if page == 1 {
            session.rotate_pages(&[1], 1).expect("转页");
        }
        let numbered = [
            spec(ComponentKind::Text, "第 {n}/{N} 箱"),
            spec(ComponentKind::Code39, "BOX {n}"),
            spec(ComponentKind::Serial, "C/NO. {n}/{N}"),
        ];
        for (index, spec) in specs.iter().chain(&numbered).enumerate() {
            let at = (
                40.0 + (index % 3) as f32 * 390.0,
                1540.0 - (index / 3) as f32 * 120.0,
            );
            let id = session
                .place_component(page, spec, at)
                .unwrap_or_else(|error| panic!("{:?}：{error}", spec.kind))
                .0;
            placed.push(id);
        }
    }
    placed
}

/// 每个组件记的校验值和现在算出来的一样，也没报改过。返回组件个数。
#[track_caller]
fn assert_unmodified(session: &mut Session<'_>, what: &str) -> usize {
    let mut total = 0;
    for page in 0..session.doc.page_count() {
        let components: Vec<(usize, ComponentKind, bool)> = session
            .objects(page)
            .expect("列对象")
            .into_iter()
            .filter_map(|object| {
                let kind = object.component?.kind;
                Some((object.z, kind, object.modified))
            })
            .collect();
        let stored: Vec<Option<String>> = {
            let page_obj = session.doc.keep_page(page).expect("页面");
            components
                .iter()
                .map(|&(z, ..)| page_obj.object(z)?.mark_string(MARK, HASH))
                .collect()
        };
        let zs: Vec<usize> = components.iter().map(|&(z, ..)| z).collect();
        let computed = session.digests(page, &zs).expect("导出");
        for ((&(z, kind, modified), stored), computed) in
            components.iter().zip(stored).zip(computed)
        {
            assert!(
                stored.is_some(),
                "{what}：第 {page} 页 {z} {kind:?} 没记校验值"
            );
            assert_eq!(stored, computed, "{what}：第 {page} 页 {z} {kind:?}");
            assert!(!modified, "{what}：第 {page} 页 {z} {kind:?} 报了改过");
        }
        total += components.len();
    }
    total
}

/// 绕 `(x, y)` 转 `degrees` 度、放大 `factor` 倍。
fn turn(x: f32, y: f32, degrees: f32, factor: f32) -> Matrix {
    let (sin, cos) = degrees.to_radians().sin_cos();
    let (a, b) = (cos * factor, sin * factor);
    Matrix {
        a,
        b,
        c: -b,
        d: a,
        e: x - (a * x - b * y),
        f: y - (b * x + a * y),
    }
}

/// 每个组件各自绕自己的中心转一个角度、放大一点。
fn turn_all(session: &mut Session<'_>, ids: &[ObjectId]) {
    for (index, &id) in ids.iter().enumerate() {
        let (page, z) = session.locate(id).expect("还在");
        let bounds = session
            .doc
            .keep_page(page)
            .expect("页面")
            .object(z)
            .and_then(|object| object.bounds())
            .expect("包围盒");
        let x = (bounds.left + bounds.right) / 2.0;
        let y = (bounds.bottom + bounds.top) / 2.0;
        let degrees = [33.0, 90.0, 0.0, -7.5][index % 4];
        session
            .transform(&[id], turn(x, y, degrees, 1.0 + (index % 3) as f32 * 0.37))
            .unwrap_or_else(|error| panic!("第 {index} 个转不了：{error}"));
    }
}

fn ids_of(session: &mut Session<'_>, page: usize, kind: ComponentKind) -> Vec<ObjectId> {
    session
        .objects(page)
        .expect("列对象")
        .into_iter()
        .filter(|object| object.component.as_ref().is_some_and(|c| c.kind == kind))
        .map(|object| object.id)
        .collect()
}

fn modified(session: &mut Session<'_>, id: ObjectId) -> bool {
    let (page, _) = session.locate(id).expect("还在");
    session
        .objects(page)
        .expect("列对象")
        .into_iter()
        .find(|object| object.id == id)
        .expect("对象")
        .modified
}

// ---- 一个误报都不能有 ----

#[test]
fn components_are_not_reported_after_saving_optimizing_copying_or_undoing() {
    with_library(|lib| {
        let mut session = Session::create(lib).expect("空文档");
        let placed = place_samples(&mut session);
        let all = placed.len();
        assert_eq!(assert_unmodified(&mut session, "刚放上去"), all);
        turn_all(&mut session, &placed);
        assert_eq!(assert_unmodified(&mut session, "转过、放大过"), all);

        // 存盘重开、存两遍、增量保存
        let first = saved(&session);
        let mut reopened = open(lib, Arc::clone(&first));
        assert_eq!(assert_unmodified(&mut reopened, "存盘重开"), all);
        // 重开以后挪、改参数、撤销重做
        let text = ids_of(&mut reopened, 0, ComponentKind::Text);
        reopened
            .transform(&text[..1], Matrix::translation(3.0, -2.0))
            .expect("挪");
        let mut changed = reopened.component(text[1]).expect("组件");
        changed.content.push('!');
        reopened
            .update_component(text[1], &changed)
            .expect("改参数");
        for _ in 0..2 {
            reopened.undo().expect("撤销");
        }
        assert_eq!(assert_unmodified(&mut reopened, "重开以后撤销"), all);
        for _ in 0..2 {
            reopened.redo().expect("重做");
        }
        assert_eq!(assert_unmodified(&mut reopened, "重开以后重做"), all);
        let second = saved(&reopened);
        let mut twice = open(lib, second);
        assert_eq!(assert_unmodified(&mut twice, "存两遍"), all);
        let one = ids_of(&mut twice, 0, ComponentKind::Checkbox)[0];
        twice
            .transform(&[one], Matrix::translation(5.0, 5.0))
            .unwrap();
        let appended = twice.save_incremental().expect("增量保存").bytes;
        let mut incremental = open(lib, appended);
        assert_eq!(assert_unmodified(&mut incremental, "增量保存"), all);

        // 优化保存
        let optimized = optimize(&PdfDocument::load_shared(Arc::clone(&first)).unwrap())
            .expect("优化")
            .bytes;
        let mut packed = open(lib, Arc::new(optimized));
        assert_eq!(assert_unmodified(&mut packed, "优化保存"), all);

        // 复制粘贴到另一份文档（一页转过），和在同一份里再来一份
        let mut other = Session::create(lib).expect("空文档");
        other.add_blank_page(1200.0, 1600.0).expect("空白页");
        other.add_blank_page(1600.0, 1200.0).expect("空白页");
        other.rotate_pages(&[1], -1).expect("转页");
        let mut pasted = 0;
        for page in 0..2 {
            let ids: Vec<ObjectId> = reopened
                .objects(page)
                .unwrap()
                .into_iter()
                .filter(|object| object.component.is_some())
                .map(|object| object.id)
                .collect();
            let clip = reopened.copy(&ids).expect("复制");
            pasted += other.paste(1 - page, &clip, None).expect("粘贴").0.len();
        }
        assert_eq!(pasted, all);
        assert_eq!(assert_unmodified(&mut other, "粘到另一份"), all);
        let mut other = open(lib, saved(&other));
        assert_eq!(assert_unmodified(&mut other, "粘到另一份再存盘"), all);
        let serial = ids_of(&mut reopened, 0, ComponentKind::Serial);
        let text = ids_of(&mut reopened, 0, ComponentKind::Text);
        reopened.duplicate(&text, (15.0, -15.0)).expect("再来一份");
        // 序号组件粘到有 {n} 的页上，那几个跟着重新生成
        let clip = reopened.copy(&serial).expect("复制序号");
        let mut numbered = Session::create(lib).expect("空文档");
        numbered.add_blank_page(600.0, 600.0).expect("空白页");
        numbered
            .place_component(0, &spec(ComponentKind::Text, "箱 {n}"), (50.0, 500.0))
            .unwrap();
        numbered
            .paste(0, &clip, Some((300.0, 100.0)))
            .expect("粘贴");
        assert_eq!(assert_unmodified(&mut numbered, "粘序号"), 2);
        assert_unmodified(&mut reopened, "同一份里再来一份");
        let mut duplicated = open(lib, saved(&reopened));
        assert_unmodified(&mut duplicated, "再来一份以后存盘");
    });
}

#[test]
fn components_are_not_reported_after_our_own_edits_and_undo_redo() {
    with_library(|lib| {
        let mut session = Session::create(lib).expect("空文档");
        session.set_history_limit(1000);
        let placed = place_samples(&mut session);
        let all = placed.len();
        turn_all(&mut session, &placed);
        // 改参数：字大一点、内容变一下
        for &id in &placed {
            let mut spec = session.component(id).expect("组件");
            match spec.kind {
                ComponentKind::Text | ComponentKind::Date | ComponentKind::TextStamp => {
                    spec.size += 1.5;
                }
                ComponentKind::Code128 | ComponentKind::Qr => spec.content.push('7'),
                _ => continue,
            }
            session.update_component(id, &spec).expect("改参数");
        }
        // 我们自己改色：直接画在页面上的（日期、Code 128）跟着重记。内容组组件改填充色看不出变化（里面自己
        // 定了颜色），界面上也不给改。
        for page in 0..2 {
            let mut colored = ids_of(&mut session, page, ComponentKind::Date);
            colored.extend(ids_of(&mut session, page, ComponentKind::Code128));
            session
                .set_fill_rgb(&colored, 200, 30, 30)
                .expect("改填充色");
        }
        session.delete(&placed[..3]).expect("删掉");
        assert_eq!(assert_unmodified(&mut session, "改过以后"), all - 3);
        let mut reopened = open(lib, saved(&session));
        assert_eq!(assert_unmodified(&mut reopened, "改过以后存盘"), all - 3);

        let mut undone = 0;
        while session.can_undo() {
            session.undo().expect("撤销");
            undone += 1;
            if undone % 7 == 0 {
                assert_unmodified(&mut session, "撤销中");
            }
        }
        assert_eq!(assert_unmodified(&mut session, "全撤销"), 0);
        for step in 0..undone {
            session.redo().expect("重做");
            if step % 7 == 0 {
                assert_unmodified(&mut session, "重做中");
            }
        }
        assert_eq!(assert_unmodified(&mut session, "全重做"), all - 3);
        // 撤几步改色、删除以后存盘
        for _ in 0..6 {
            session.undo().expect("撤销");
        }
        let mut reopened = open(lib, saved(&session));
        assert_eq!(assert_unmodified(&mut reopened, "撤几步以后存盘"), all);
    });
}

/// 别的软件（这里直接用 PDFium）在同一页上加东西、挪组件，页面内容流整个重写：组件自己没改，不报。
#[test]
fn a_foreign_rewrite_of_the_page_is_not_reported() {
    with_library(|lib| {
        let mut session = Session::create(lib).expect("空文档");
        let placed = place_samples(&mut session);
        let bytes = saved(&session);
        let doc = Document::load_shared(lib, bytes, None).expect("打开");
        for index in 0..doc.page_count() {
            let page = doc.page(index).expect("页面");
            for z in 0..page.object_count() {
                page.object(z)
                    .expect("对象")
                    .transform(Matrix::translation(0.5, -0.25))
                    .expect("挪");
            }
            let line = PageObject::new_path(10.0, 10.0).expect("路径");
            line.line_to(100.0, 40.0).expect("线");
            line.set_path_fill(false, true).expect("描边");
            page.insert_object_at(line, page.object_count())
                .expect("插入");
            page.generate_content().expect("重写");
        }
        let rewritten = Arc::new(doc.save_to_vec(SaveFlags::NO_INCREMENTAL).expect("存"));
        drop(doc);
        let mut reopened = open(lib, rewritten);
        assert_eq!(
            assert_unmodified(&mut reopened, "别的软件重写"),
            placed.len()
        );
    });
}

/// 撤销删除以后（删掉时空了的内容流被丢掉）导出页上对象的先后和开着的页一样，组件不张冠李戴。
#[test]
fn components_are_not_mixed_up_after_undoing_a_delete() {
    with_library(|lib| {
        let mut session = Session::create(lib).expect("空文档");
        session.add_blank_page(900.0, 400.0).expect("空白页");
        let ids: Vec<ObjectId> = ["AAA", "BBB", "CCC", "DDD"]
            .iter()
            .enumerate()
            .map(|(index, content)| {
                let kind = if index % 2 == 0 {
                    ComponentKind::Text
                } else {
                    ComponentKind::Date
                };
                let spec = if kind == ComponentKind::Text {
                    spec(kind, content)
                } else {
                    ComponentSpec {
                        size: 10.0 + index as f32,
                        ..plain(kind)
                    }
                };
                session
                    .place_component(0, &spec, (50.0 + 200.0 * index as f32, 300.0))
                    .expect("置入")
                    .0
            })
            .collect();
        session.delete(&ids[..2]).expect("删");
        session.undo().expect("撤销");
        let live: Vec<String> = {
            let page = session.doc.keep_page(0).unwrap();
            (0..page.object_count())
                .filter_map(|z| page.object(z)?.mark_string(MARK, "type"))
                .collect()
        };
        let exported = open(lib, Arc::new(session.export_page(0).unwrap()));
        let there: Vec<String> = {
            let page = exported.doc.keep_page(0).unwrap();
            (0..page.object_count())
                .filter_map(|z| page.object(z)?.mark_string(MARK, "type"))
                .collect()
        };
        assert_eq!(live, there);
        assert_eq!(assert_unmodified(&mut session, "撤销删除以后"), 4);
        // 万一先后不一样，按样子对号：拿挪层级以前导出的页来认
        let zs = [0, 1, 2, 3];
        let earlier = session.export_page(0).expect("导出");
        let mut found = session.digests(0, &zs).expect("校验值");
        assert!(found.iter().all(Option::is_some), "{found:?}");
        session.reorder(&ids[..1], ZOrder::Front).expect("置顶");
        found.rotate_left(1);
        assert_eq!(session.matched(0, earlier, &zs).expect("对号"), found);
        session.undo().expect("撤销");
        // 再生成、改色也认得对
        let text = ids[2];
        let mut changed = session.component(text).expect("组件");
        changed.content = "EEE".to_owned();
        session.update_component(text, &changed).expect("改参数");
        session
            .set_fill_rgb(&[ids[1]], 200, 0, 0)
            .expect("改填充色");
        assert_eq!(assert_unmodified(&mut session, "撤销删除以后再改"), 4);
        let mut reopened = open(lib, saved(&session));
        assert_eq!(assert_unmodified(&mut reopened, "撤销删除以后存盘"), 4);
    });
}

// ---- 快不快 ----

/// 一页 500 个组件第一次列对象多花多少。用发布版量：
/// `cargo test --release -p magpdf-engine --lib integrity::tests::checking -- --ignored --nocapture`
#[test]
#[ignore = "量耗时用"]
fn checking_five_hundred_components_is_quick() {
    with_library(|lib| {
        let mut session = Session::create(lib).expect("空文档");
        session.add_blank_page(3000.0, 4000.0).expect("空白页");
        // 一个个放的话每次都重写整页，要很久；成批放好，最后一次记上校验值
        let ids = session
            .batch(|session| {
                let mut ids = Vec::new();
                for index in 0..500 {
                    let spec = match index % 4 {
                        0 => spec(ComponentKind::Text, &format!("箱号 MSKU{index:07}")),
                        1 => spec(ComponentKind::Code128, &format!("BOX-{index:05}")),
                        2 => plain(ComponentKind::Date),
                        _ => spec(ComponentKind::Qr, &format!("Q{index}")),
                    };
                    let at = (
                        20.0 + (index % 10) as f32 * 295.0,
                        3980.0 - (index / 10) as f32 * 78.0,
                    );
                    ids.push(session.place_component(0, &spec, at)?.0);
                }
                Ok(ids)
            })
            .expect("置入");
        session.stamp(&ids);
        assert_eq!(assert_unmodified(&mut session, "一页 500 个"), 500);
        let bytes = saved(&session);
        let started = std::time::Instant::now();
        session
            .place_component(0, &spec(ComponentKind::Text, "再放一个"), (100.0, 40.0))
            .expect("置入");
        println!("放第 501 个：{:?}", started.elapsed());

        // 去掉校验值的同一份，作基准
        let doc = Document::load_shared(lib, Arc::clone(&bytes), None).expect("打开");
        {
            let page = doc.page(0).expect("页面");
            for z in 0..page.object_count() {
                let object = page.object(z).expect("对象");
                object.remove_mark_param(MARK, HASH).expect("去掉");
                object.mark_modified().expect("置脏");
            }
            page.generate_content().expect("重写");
        }
        let plain_bytes = Arc::new(doc.save_to_vec(SaveFlags::NO_INCREMENTAL).expect("存"));
        drop(doc);
        for round in 0..3 {
            let mut without = open(lib, Arc::clone(&plain_bytes));
            let started = std::time::Instant::now();
            without.objects(0).expect("列对象");
            let base = started.elapsed();
            let mut with = open(lib, Arc::clone(&bytes));
            let started = std::time::Instant::now();
            let objects = with.objects(0).expect("列对象");
            let first = started.elapsed();
            let started = std::time::Instant::now();
            with.objects(0).expect("列对象");
            let second = started.elapsed();
            assert_eq!(objects.len(), 500);
            assert!(objects.iter().all(|object| !object.modified));
            println!("第 {round} 轮：不查 {base:?}，第一次查 {first:?}，第二次 {second:?}");
        }
    });
}

// ---- 别的软件改过认得出 ----

/// 把第一页上唯一的内容组的内容改成 `change` 改过的（增量追加在后面）。
fn rewrite_form(bytes: &[u8], change: impl Fn(&str) -> String) -> Vec<u8> {
    let doc = PdfDocument::load(bytes.to_vec()).expect("能解析");
    let page = walk_pages(&doc)
        .into_iter()
        .next()
        .flatten()
        .expect("第一页");
    let resources = page.resources.expect("资源");
    let xobjects = doc.resolve(resources.get(b"XObject")).expect("XObject");
    let numbers: Vec<u32> = xobjects
        .as_dict()
        .expect("字典")
        .iter()
        .filter_map(|(_, value)| value.as_ref().map(|(number, _)| number))
        .collect();
    assert_eq!(numbers.len(), 1, "只有一个内容组");
    rewrite_stream(&doc, numbers[0], change)
}

/// 把第一页里带着 `marker` 的那条内容流改成 `change` 改过的。
fn rewrite_page(bytes: &[u8], marker: &str, change: impl Fn(&str) -> String) -> Vec<u8> {
    let doc = PdfDocument::load(bytes.to_vec()).expect("能解析");
    let page = walk_pages(&doc)
        .into_iter()
        .next()
        .flatten()
        .expect("第一页");
    let numbers: Vec<u32> = match page.contents {
        Contents::Single(number) => vec![number],
        Contents::Array(items) => items.into_iter().flatten().collect(),
        Contents::None => Vec::new(),
    };
    let number = numbers
        .into_iter()
        .find(|&number| stream_text(&doc, number).contains(marker))
        .expect("画组件的内容流");
    rewrite_stream(&doc, number, change)
}

fn stream_text(doc: &PdfDocument, number: u32) -> String {
    let Some(PdfObject::Stream(stream)) = doc.object(number) else {
        panic!("不是流");
    };
    String::from_utf8_lossy(&doc.decode_stream(&stream)).into_owned()
}

fn rewrite_stream(doc: &PdfDocument, number: u32, change: impl Fn(&str) -> String) -> Vec<u8> {
    let Some(PdfObject::Stream(stream)) = doc.object(number) else {
        panic!("不是流");
    };
    let content = String::from_utf8(doc.decode_stream(&stream)).expect("文本");
    let changed = change(&content);
    assert_ne!(changed, content, "没改到：{content}");
    let mut dict = stream.dict.clone();
    dict.remove(b"Filter");
    dict.remove(b"DecodeParms");
    dict.set(b"Length", PdfObject::Int(changed.len() as i64));
    let mut writer = IncrementalWriter::new(doc);
    writer
        .replace(
            number,
            PdfObject::Stream(PdfStreamRef {
                dict,
                data: changed.into_bytes(),
                span: (0, 0),
            }),
        )
        .expect("换掉");
    writer.finish().expect("写出")
}

/// 第一个文字串的第一个十六进制数字换一个。
fn change_text(content: &str) -> String {
    let at = content.find("[<").expect("有字") + 2;
    let digit = &content[at..=at];
    let other = if digit == "4" { "5" } else { "4" };
    format!("{}{other}{}", &content[..at], &content[at + 1..])
}

/// 第一个对象自己的填充色改成红的（开头那行默认状态会被它盖掉，改那一行看不出来）。
fn recolor(content: &str) -> String {
    content.replacen("q 0 0 0 rg", "q 1 0 0 rg", 1)
}

/// 挪第一个画出来的东西。
fn nudge(content: &str) -> String {
    content
        .replacen("q\n", "q\n1 0 0 1 3 0 cm\n", 1)
        .replacen("q ", "q 1 0 0 1 3 0 cm ", 1)
}

/// 删掉第一个画出来的东西（第一对 `q … Q`）。
fn delete_first(content: &str) -> String {
    let start = content.find('q').expect("有东西");
    let end = start + content[start..].find('Q').expect("成对") + 1;
    format!("{}{}", &content[..start], &content[end..])
}

/// 路径的第一个点往上挪 1。
fn move_point(content: &str) -> String {
    let mut words: Vec<String> = content.split_whitespace().map(str::to_owned).collect();
    let at = words
        .iter()
        .position(|word| word == "m")
        .unwrap_or_else(|| panic!("有路径：{content}"));
    let y: f32 = words[at - 1].parse().expect("数");
    words[at - 1] = (y + 1.0).to_string();
    words.join(" ")
}

#[test]
fn changes_made_by_other_software_are_reported() {
    type Change = fn(&str) -> String;
    let form_cases: [(ComponentSpec, &str, Change); 11] = [
        (
            spec(ComponentKind::Text, "MSKU1234565"),
            "改字",
            change_text,
        ),
        (
            spec(ComponentKind::Text, "提单号 上海"),
            "改字",
            change_text,
        ),
        (
            spec(ComponentKind::Text, "A\nB"),
            "删一个对象",
            delete_first,
        ),
        (spec(ComponentKind::Text, "MSKU1234565"), "改颜色", recolor),
        (plain(ComponentKind::Checkbox), "挪一条路径", nudge),
        (plain(ComponentKind::Qr), "改颜色", recolor),
        (plain(ComponentKind::Gs1128), "挪一条路径", nudge),
        (plain(ComponentKind::Ean13), "改字", change_text),
        (plain(ComponentKind::Code39), "删一个对象", delete_first),
        (plain(ComponentKind::Serial), "改字", change_text),
        (plain(ComponentKind::AmountWords), "改字", change_text),
    ];
    let page_cases: [(ComponentSpec, &str, Change); 4] = [
        (plain(ComponentKind::Date), "改字", change_text),
        (plain(ComponentKind::Date), "改颜色", recolor),
        (plain(ComponentKind::Code128), "改颜色", recolor),
        (plain(ComponentKind::Code128), "挪路径上的点", move_point),
    ];
    with_library(|lib| {
        let cases = form_cases
            .into_iter()
            .map(|case| (case, false))
            .chain(page_cases.into_iter().map(|case| (case, true)));
        for ((spec, what, change), on_page) in cases {
            let what = format!("{:?} {what}", spec.kind);
            let mut session = Session::create(lib).expect("空文档");
            session.add_blank_page(600.0, 400.0).expect("空白页");
            session
                .place_component(0, &spec, (100.0, 300.0))
                .expect("置入");
            let bytes = saved(&session);
            let changed = if on_page {
                rewrite_page(&bytes, "MagComponent", change)
            } else {
                rewrite_form(&bytes, change)
            };
            let mut reopened = open(lib, Arc::new(changed));
            let objects = reopened.objects(0).expect("列对象");
            let component = objects
                .iter()
                .find(|object| object.component.is_some())
                .unwrap_or_else(|| panic!("{what}：组件认不出了"));
            assert!(component.modified, "{what}");
        }
    });
}

/// 改过的组件，参数不变 `comp.update` 也照样重新生成；改色不能把它“洗白”。
#[test]
fn updating_a_modified_component_regenerates_it() {
    with_library(|lib| {
        let mut session = Session::create(lib).expect("空文档");
        session.add_blank_page(600.0, 400.0).expect("空白页");
        session
            .place_component(0, &spec(ComponentKind::Text, "MSKU1234565"), (100.0, 300.0))
            .expect("置入");
        session
            .place_component(0, &plain(ComponentKind::Code128), (100.0, 200.0))
            .expect("置入");
        let bytes = saved(&session);
        let changed = rewrite_form(&bytes, change_text);
        let changed = rewrite_page(&changed, "type(code128)", move_point);
        let mut session = open(lib, Arc::new(changed));
        let components: Vec<(ObjectId, bool)> = session
            .objects(0)
            .unwrap()
            .into_iter()
            .map(|object| (object.id, object.modified))
            .collect();
        assert_eq!(components.len(), 2);
        assert!(components.iter().all(|c| c.1), "{components:?}");
        let (id, code) = (components[0].0, components[1].0);

        session.set_fill_rgb(&[code], 0, 0, 200).expect("改色");
        assert!(modified(&mut session, code), "改色不能洗白");
        let mut saved_again = open(lib, saved(&session));
        assert!(saved_again.objects(0).unwrap().iter().all(|o| o.modified));

        let version = session.version();
        let spec_now = session.component(id).expect("组件");
        session.update_component(id, &spec_now).expect("重新生成");
        assert_eq!(session.version(), version + 1);
        assert_eq!(
            session.history().entries.last().map(|e| e.label.as_str()),
            Some("重新生成文本")
        );
        assert!(!modified(&mut session, id));
        // 现在没改过了，同样的参数什么也不做
        session.update_component(id, &spec_now).expect("什么也不做");
        assert_eq!(session.version(), version + 1);
        session.undo().expect("撤销");
        assert!(modified(&mut session, id), "撤销回到改过的那一份");
        session.redo().expect("重做");
        assert!(!modified(&mut session, id));
        let mut reopened = open(lib, saved(&session));
        let states: Vec<bool> = reopened
            .objects(0)
            .unwrap()
            .into_iter()
            .map(|object| object.modified)
            .collect();
        assert_eq!(states, [false, true]);
    });
}

/// 改色前判断不了的组件（这里直接把查过的结果改成判断不了）：改完去掉校验值，以后不会当成别的软件改过。
#[test]
fn recoloring_a_component_that_cannot_be_judged_drops_its_hash() {
    with_library(|lib| {
        let mut session = Session::create(lib).expect("空文档");
        session.add_blank_page(600.0, 400.0).expect("空白页");
        let (id, _) = session
            .place_component(0, &plain(ComponentKind::Date), (100.0, 200.0))
            .expect("置入");
        let stamp = |session: &mut Session<'_>| {
            let (page, z) = session.locate(id).expect("对象在");
            session
                .doc
                .keep_page(page)
                .expect("页面")
                .object(z)
                .expect("对象")
                .mark_string(MARK, HASH)
        };
        let before = stamp(&mut session);
        assert!(before.is_some());
        session.checked.insert(id, Checked::Unknown);
        session.set_fill_rgb(&[id], 200, 0, 0).expect("改色");
        assert_eq!(stamp(&mut session), None);
        assert!(!modified(&mut session, id));
        session.undo().expect("撤销");
        assert_eq!(stamp(&mut session), before);
        assert!(!modified(&mut session, id));
    });
}

/// 旧文件里没记校验值的组件不判断；同样的参数 `comp.update` 照旧什么也不做。
#[test]
fn components_without_a_hash_are_not_judged() {
    with_library(|lib| {
        let mut session = Session::create(lib).expect("空文档");
        session.add_blank_page(600.0, 400.0).expect("空白页");
        session
            .place_component(0, &spec(ComponentKind::Text, "旧的"), (100.0, 300.0))
            .expect("置入");
        let doc = Document::load_shared(lib, saved(&session), None).expect("打开");
        {
            let page = doc.page(0).expect("页面");
            let object = page.object(0).expect("组件");
            object.remove_mark_param(MARK, HASH).expect("去掉");
            object.mark_modified().expect("置脏");
            page.generate_content().expect("重写");
        }
        let bytes = doc.save_to_vec(SaveFlags::NO_INCREMENTAL).expect("存");
        drop(doc);
        let bytes = rewrite_form(&bytes, change_text);
        let mut session = open(lib, Arc::new(bytes));
        let object = session.objects(0).unwrap().remove(0);
        assert!(object.component.is_some());
        assert!(!object.modified);
        let version = session.version();
        let spec = session.component(object.id).expect("组件");
        session.update_component(object.id, &spec).unwrap();
        assert_eq!(session.version(), version);
    });
}

// ---- 加密、批量生成 ----

/// 加了密（标准安全处理器 40 位 RC4，两个口令都是空的）的一页空白文件。O、U 按空口令、这个 /ID 算好。
fn encrypted_blank() -> Vec<u8> {
    let objects = [
        "<< /Type /Catalog /Pages 2 0 R >>",
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 1200 1600] >>",
        "<< /Filter /Standard /V 1 /R 2 /P -4 \
         /O <2055C756C72E1AD702608E8196ACAD447AD32D17CFF583235F6DD15FED7DAB67> \
         /U <B6271BB74F4FD4BF931172DCDE8682912EDC27B84AD0DC7CB83DC19FB91734D5> >>",
    ];
    let mut bytes = b"%PDF-1.7\n".to_vec();
    let mut offsets = Vec::new();
    for (index, object) in objects.iter().enumerate() {
        offsets.push(bytes.len());
        bytes.extend_from_slice(format!("{} 0 obj\n{object}\nendobj\n", index + 1).as_bytes());
    }
    let xref = bytes.len();
    bytes.extend_from_slice(b"xref\n0 5\n0000000000 65535 f \n");
    for offset in offsets {
        bytes.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes());
    }
    bytes.extend_from_slice(
        format!(
            "trailer\n<< /Size 5 /Root 1 0 R /Encrypt 4 0 R \
             /ID [<000102030405060708090A0B0C0D0E0F> <000102030405060708090A0B0C0D0E0F>] >>\n\
             startxref\n{xref}\n%%EOF\n"
        )
        .as_bytes(),
    );
    bytes
}

#[test]
fn components_in_encrypted_files_are_not_reported() {
    with_library(|lib| {
        let mut session = open(lib, Arc::new(encrypted_blank()));
        let mut specs = samples();
        specs.push(spec(ComponentKind::Serial, "C/NO. {n}/{N}"));
        let mut placed = Vec::new();
        for (index, spec) in specs.iter().enumerate() {
            let at = (
                40.0 + (index % 3) as f32 * 390.0,
                1540.0 - (index / 3) as f32 * 100.0,
            );
            placed.push(session.place_component(0, spec, at).expect("置入").0);
        }
        turn_all(&mut session, &placed);
        assert_eq!(assert_unmodified(&mut session, "加密文档"), specs.len());
        let bytes = saved(&session);
        let text = String::from_utf8_lossy(&bytes);
        assert!(text.contains("/Encrypt"), "存出来还是加密的");
        let mut reopened = open(lib, bytes);
        assert_eq!(
            assert_unmodified(&mut reopened, "加密保存重开"),
            specs.len()
        );
        let mut again = open(lib, saved(&reopened));
        assert_eq!(assert_unmodified(&mut again, "加密存两遍"), specs.len());
    });
}

#[test]
fn batch_generated_components_are_stamped() {
    with_library(|lib| {
        let mut template = Session::create(lib).expect("空文档");
        template.add_blank_page(600.0, 800.0).expect("空白页");
        let specs = [
            spec(ComponentKind::Serial, "C/NO. {n}/{N}"),
            spec(ComponentKind::Text, "箱号 {n} 上海"),
            spec(ComponentKind::Code128, "BOX-{n}"),
            spec(ComponentKind::Qr, "Q{n}"),
            spec(ComponentKind::Code39, "C39-{n}"),
            spec(ComponentKind::Date, ""),
        ];
        for (index, spec) in specs.iter().enumerate() {
            let spec = if spec.kind == ComponentKind::Date {
                plain(ComponentKind::Date)
            } else {
                spec.clone()
            };
            template
                .place_component(0, &spec, (50.0, 740.0 - index as f32 * 110.0))
                .expect("置入");
        }
        let generated = batch::generate(
            lib,
            saved(&template).as_ref().clone(),
            SerialBatch {
                total: 4,
                start: 1,
                step: 1,
            },
            |_, _| true,
        )
        .expect("批量生成");
        let mut made = open(lib, Arc::new(generated.bytes));
        // 日期不随序号变，并进了固定内容
        assert_eq!(assert_unmodified(&mut made, "批量生成"), 4 * 5);
    });
}
