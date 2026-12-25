//! 用更新版本的软件做的组件（《文件私有数据格式规范》第 8 节）：版本号的读法，能做和不能做的操作，保存重开、复制
//! 粘贴、撤销重做带着走，序号变了不跟着换，批量生成报出来，不查校验值、条码回读不和参数比对。
//!
//! 这一版每种组件支持的版本都是 1，生成时不写版本号。“新版本的文件”照这样造：正常置入、保存，再给组件标记补上版本号
//! 写一份出来（[`newer`]）。

use magpdf_ipc::messages::{Color, ColorSpace, TransformLabel};
use pdfium_sys::{Document, Library, Matrix, Page, Rgba, SaveFlags};

use crate::batch::{self, BatchError, SerialBatch};
use crate::component::{ComponentKind, ComponentSpec, MARK, OwnedValue, VERSION_MARK};
use crate::edit::{EditError, ObjectId, Paint, Session, ZOrder};

fn with_lib(f: impl FnOnce(&Library)) {
    let _guard = crate::pdfium_lock::lock();
    let lib = Library::init().expect("PDFium");
    f(&lib);
}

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

/// 序号组件，`{n}` 补 `pad` 位。
fn serial(pad: f64) -> ComponentSpec {
    ComponentSpec {
        extra: [("pad".to_owned(), OwnedValue::Number(pad))].into(),
        ..spec(ComponentKind::Serial, "C/NO. {n}")
    }
}

/// 版本号写成什么。
#[derive(Debug, Clone, Copy)]
enum Version {
    Text(&'static str),
    Number(f32),
}

/// 一页 400×600，按 `specs` 的先后置入，从上往下每个隔 60 点。
fn placed<'lib>(lib: &'lib Library, specs: &[ComponentSpec]) -> Session<'lib> {
    let mut session = Session::create(lib).expect("空文档");
    session.add_blank_page(400.0, 600.0).expect("空白页");
    let mut y = 560.0;
    for spec in specs {
        session.place_component(0, spec, (40.0, y)).expect("置入");
        y -= 60.0;
    }
    session
}

/// 存出来，给第 0 页这几个层级上的组件记上版本号，当作更新版本的软件存的。
fn newer(lib: &Library, session: &Session<'_>, versions: &[(usize, Version)]) -> Vec<u8> {
    let bytes = session.save_full().expect("保存").bytes.to_vec();
    let doc = Document::load_bytes(lib, bytes, None).expect("打开");
    {
        let page = doc.load_page(0).expect("第一页");
        for &(z, version) in versions {
            let object = page.object(z).expect("对象");
            let mark = object
                .marks()
                .find(|mark| mark.name() == MARK)
                .expect("组件标记");
            match version {
                Version::Text(text) => object.set_mark_text(&doc, mark, VERSION_MARK, text),
                Version::Number(number) => object.set_mark_number(&doc, mark, VERSION_MARK, number),
            }
            .expect("写版本号");
            object.mark_modified().expect("置脏");
        }
        page.generate_content().expect("生成内容流");
    }
    doc.save_to_vec(SaveFlags::NO_INCREMENTAL).expect("写出")
}

fn open(lib: &Library, bytes: Vec<u8>) -> Session<'_> {
    Session::from_document(lib, Document::load_bytes(lib, bytes, None).expect("打开"))
}

fn ids(session: &mut Session<'_>, page: usize) -> Vec<ObjectId> {
    let objects = session.objects(page).expect("列对象");
    objects.iter().map(|object| object.id).collect()
}

fn flags(session: &mut Session<'_>, page: usize) -> Vec<bool> {
    let objects = session.objects(page).expect("列对象");
    objects.iter().map(|object| object.too_new).collect()
}

fn shift(dx: f32, dy: f32) -> Matrix {
    Matrix {
        e: dx,
        f: dy,
        ..Matrix::IDENTITY
    }
}

fn page_text(page: &Page<'_>) -> String {
    let chars = page.text().expect("读文字");
    let all: String = (0..chars.char_count())
        .filter_map(|index| chars.unicode(index).and_then(char::from_u32))
        .collect();
    all.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn session_text(session: &Session<'_>, page: usize) -> String {
    page_text(&session.document().load_page(page).expect("页"))
}

/// 第 `page` 页各对象身上组件标记里记的版本号。
fn written(session: &Session<'_>, page: usize) -> Vec<Option<String>> {
    let page = session.document().load_page(page).expect("页");
    page.objects()
        .map(|object| object.mark_string(MARK, VERSION_MARK))
        .collect()
}

#[track_caller]
fn assert_too_new<T: std::fmt::Debug>(result: Result<T, EditError>, what: &str) {
    assert!(
        matches!(result, Err(EditError::ComponentTooNew)),
        "{what}：{result:?}"
    );
}

#[test]
fn only_a_version_above_the_supported_one_makes_a_component_too_new() {
    let cases = [
        (Version::Text("2"), true),
        (Version::Text("10"), true),
        (Version::Text("99999999999999999999"), true),
        (Version::Number(2.0), true),
        (Version::Text("1"), false),
        (Version::Text("0"), false),
        (Version::Text(""), false),
        (Version::Text("abc"), false),
        (Version::Text("2.5"), false),
        (Version::Text("-3"), false),
        (Version::Text("+2"), false),
        (Version::Text(" 2"), false),
        (Version::Number(1.0), false),
        (Version::Number(2.5), false),
        (Version::Number(-2.0), false),
    ];
    with_lib(|lib| {
        let specs: Vec<ComponentSpec> = cases
            .iter()
            .enumerate()
            .map(|(i, _)| spec(ComponentKind::Text, &format!("T{i}")))
            .collect();
        let mut session = Session::create(lib).expect("空文档");
        session.add_blank_page(400.0, 600.0).expect("空白页");
        for (i, spec) in specs.iter().enumerate() {
            let at = (20.0, 580.0 - 30.0 * i as f32);
            session.place_component(0, spec, at).expect("置入");
        }
        // 生成时不写版本号，写出来的和原来一个字节不差（另有逐字节的测试守着）
        assert_eq!(written(&session, 0), vec![None; cases.len()]);
        assert_eq!(flags(&mut session, 0), vec![false; cases.len()]);

        let versions: Vec<(usize, Version)> =
            cases.iter().enumerate().map(|(z, c)| (z, c.0)).collect();
        let mut again = open(lib, newer(lib, &session, &versions));
        let expected: Vec<bool> = cases.iter().map(|c| c.1).collect();
        let got = flags(&mut again, 0);
        for (i, (got, expected)) in got.iter().zip(&expected).enumerate() {
            assert_eq!(got, expected, "{:?}", cases[i].0);
        }
    });
}

/// 四种组件（文本、条码、日期、勾选框），都是新版本的。
fn four_newer(lib: &Library) -> Vec<u8> {
    let session = placed(
        lib,
        &[
            spec(ComponentKind::Text, "新版本的文本"),
            spec(ComponentKind::Code128, "ABC-123"),
            spec(ComponentKind::Date, "2026-12-25"),
            spec(ComponentKind::Checkbox, "勾选框"),
        ],
    );
    let two = Version::Text("2");
    newer(lib, &session, &[(0, two), (1, two), (2, two), (3, two)])
}

#[test]
fn a_newer_component_refuses_everything_that_would_redraw_it() {
    with_lib(|lib| {
        let mut session = open(lib, four_newer(lib));
        let all = ids(&mut session, 0);
        assert_eq!(flags(&mut session, 0), [true; 4]);
        let version = session.version();
        for &id in &all {
            let current = session.component(id).expect("组件参数照样读得出");
            // 原样、改内容、挪位置；连参数不合法都先说版本太新
            assert_too_new(session.update_component(id, &current), "原样");
            let changed = ComponentSpec {
                content: "改过".to_owned(),
                ..current.clone()
            };
            assert_too_new(session.update_component(id, &changed), "改内容");
            assert_too_new(
                session.update_component_at(id, &current, Some((100.0, 100.0))),
                "改参数同时挪位置",
            );
            let invalid = ComponentSpec {
                size: -1.0,
                ..current
            };
            assert_too_new(session.update_component(id, &invalid), "参数不合法");
            assert_too_new(session.set_fill_rgb(&[id], 10, 20, 30), "改填充色");
            let color = Rgba {
                r: 1,
                g: 2,
                b: 3,
                a: 255,
            };
            assert_too_new(session.set_fill(&[id], color), "改色");
            let gray = Paint::Other(Color {
                space: ColorSpace::Gray,
                components: vec![0.5],
                id: None,
            });
            assert_too_new(session.set_fill_paint(&[id], gray), "改灰度");
        }
        // 多选里有一个太新的，整条不做
        assert_too_new(session.set_fill_rgb(&all, 10, 20, 30), "一起改色");
        assert_eq!(session.version(), version);
        assert!(!session.can_undo());
    });
}

#[test]
fn a_newer_component_can_still_be_moved_copied_grouped_named_and_dissolved() {
    with_lib(|lib| {
        let mut session = open(lib, four_newer(lib));
        let all = ids(&mut session, 0);
        let still = |session: &mut Session<'_>, what: &str| {
            assert_eq!(flags(session, 0), [true; 4], "{what}");
            assert!(
                written(session, 0)
                    .iter()
                    .all(|v| v.as_deref() == Some("2")),
                "{what}"
            );
        };

        session.transform(&all, shift(5.0, -3.0)).expect("移动");
        still(&mut session, "移动");
        let scale = Matrix {
            a: 1.2,
            d: 1.2,
            ..Matrix::IDENTITY
        };
        session.transform(&all[..1], scale).expect("缩放");
        let turn = Matrix {
            a: 0.0,
            b: 1.0,
            c: -1.0,
            d: 0.0,
            e: 300.0,
            f: 0.0,
        };
        session.transform(&all[1..2], turn).expect("旋转");
        let each = [
            (vec![all[2]], shift(1.0, 1.0)),
            (vec![all[3]], shift(-1.0, 0.0)),
        ];
        session
            .transform_each(&each, TransformLabel::Align)
            .expect("对齐");
        still(&mut session, "缩放、旋转、对齐");
        session.reorder(&all[..1], ZOrder::Front).expect("调层级");
        session.reorder(&all[..1], ZOrder::Back).expect("调层级");
        session.set_meta(&all, None, Some(true)).expect("锁定");
        session.set_meta(&all, None, Some(false)).expect("解锁");
        session
            .set_meta(&all[..1], Some("名字"), None)
            .expect("改名");
        session
            .set_meta_with_print(&all, None, None, Some(true))
            .expect("设为不打印");
        session
            .set_meta_with_print(&all, None, None, Some(false))
            .expect("恢复打印");
        session.group(&all[..2]).expect("编组");
        session.ungroup(&all[..1]).expect("取消编组");
        session.set_field(all[1], "箱号").expect("字段名");
        session.set_tab_order(0, &all).expect("填写顺序");
        still(&mut session, "层级、锁定、名字、打印、编组、字段");

        let (copies, _) = session.duplicate(&all, (20.0, -20.0)).expect("原样复制");
        assert_eq!(flags(&mut session, 0), [true; 8]);
        session.delete(&copies).expect("删除");
        let clip = session.copy(&all).expect("复制");
        session.add_blank_page(400.0, 600.0).expect("第二页");
        session.paste(1, &clip, None).expect("粘贴到第二页");
        assert_eq!(flags(&mut session, 1), [true; 4]);
        let mut other = placed(lib, &[]);
        other.paste(0, &clip, None).expect("粘贴到别的文档");
        assert_eq!(flags(&mut other, 0), [true; 4]);
        assert_eq!(written(&other, 0), vec![Some("2".to_owned()); 4]);

        // 撤销、重做带着走
        while session.can_undo() {
            session.undo().expect("撤销");
        }
        still(&mut session, "全部撤销");
        for _ in 0..3 {
            session.redo().expect("重做");
        }
        still(&mut session, "重做几步");

        // 存盘重开（完整、增量）还是太新，挪过、编过组的也一样
        let full = session.save_full().expect("保存").bytes.to_vec();
        let appended = session.save_incremental().expect("增量保存").bytes.to_vec();
        for bytes in [full, appended] {
            let mut again = open(lib, bytes);
            assert_eq!(flags(&mut again, 0), [true; 4]);
            assert_eq!(written(&again, 0), vec![Some("2".to_owned()); 4]);
        }

        // 解散：变成普通对象，就没有版本一说了
        let (done, _) = session.dissolve(&all).expect("解散");
        assert_eq!(done.dissolved, 4);
        assert!(flags(&mut session, 0).iter().all(|too_new| !too_new));
        session.undo().expect("撤销解散");
        still(&mut session, "撤销解散");
    });
}

#[test]
fn a_newer_component_does_not_follow_the_serial() {
    with_lib(|lib| {
        let session = placed(
            lib,
            &[
                serial(0.0),
                spec(ComponentKind::Text, "NEW-{n}"),
                spec(ComponentKind::Text, "OLD-{n}"),
                spec(ComponentKind::Code128, "NEW-BAR-{n}"),
            ],
        );
        let two = Version::Text("2");
        let mut session = open(lib, newer(lib, &session, &[(1, two), (3, two)]));
        let all = ids(&mut session, 0);
        assert_eq!(flags(&mut session, 0), [false, true, false, true]);
        let bounds = |session: &mut Session<'_>| {
            let objects = session.objects(0).expect("列对象");
            [objects[1].bounds, objects[3].bounds]
        };
        let before = bounds(&mut session);
        assert!(session_text(&session, 0).contains("OLD-1"));

        // 改序号的补零位数：认得的那个跟着换，太新的两个不动
        session
            .update_component(all[0], &serial(3.0))
            .expect("改序号");
        let text = session_text(&session, 0);
        assert!(text.contains("OLD-001"), "{text}");
        assert!(
            text.contains("NEW-1") && !text.contains("NEW-001"),
            "{text}"
        );
        assert_eq!(bounds(&mut session), before);
        assert_eq!(flags(&mut session, 0), [false, true, false, true]);
        session.undo().expect("撤销");

        // 把序号粘到另一页：那一页认得的跟着换，太新的不动
        let target = placed(
            lib,
            &[
                spec(ComponentKind::Text, "NEW-{n}"),
                spec(ComponentKind::Text, "OLD-{n}"),
            ],
        );
        let mut target = open(lib, newer(lib, &target, &[(0, two)]));
        session
            .update_component(all[0], &serial(4.0))
            .expect("改序号");
        let clip = session.copy(&all[..1]).expect("复制序号");
        target.paste(0, &clip, None).expect("粘贴");
        let text = session_text(&target, 0);
        assert!(text.contains("OLD-0001"), "{text}");
        assert!(
            text.contains("NEW-1") && !text.contains("NEW-0001"),
            "{text}"
        );
    });
}

#[test]
fn batches_report_newer_components_and_refuse_to_generate() {
    with_lib(|lib| {
        let session = placed(
            lib,
            &[
                serial(3.0),
                spec(ComponentKind::Text, "BOX-{n}"),
                spec(ComponentKind::Text, "固定内容"),
            ],
        );
        let batch = SerialBatch {
            total: 5,
            start: 1,
            step: 1,
        };
        // 不随序号变的太新组件照旧原样带过去
        let fixed = newer(lib, &session, &[(2, Version::Text("2"))]);
        let again = open(lib, fixed);
        let report = batch::check(again.document(), again.pages(), Some(batch)).expect("检查");
        assert_eq!(report.problem_count, 0, "{:?}", report.problems);
        let source = again.extract_pages(again.pages()).expect("取出");
        let generated = batch::generate(lib, source, batch, |_, _| true).expect("生成");
        let out = Document::load_bytes(lib, generated.bytes, None).expect("打开");
        for k in 0..5 {
            let text = page_text(&out.page(k).expect("页"));
            assert!(text.contains(&format!("BOX-{:03}", k + 1)), "{text}");
            assert!(text.contains("固定内容"), "{text}");
        }

        // 随序号变的太新了：检查时报出来（每个只报一次），不许生成
        for (z, named) in [(1, "BOX-{n}"), (0, "C/NO. {n}")] {
            let again = open(lib, newer(lib, &session, &[(z, Version::Text("2"))]));
            let report = batch::check(again.document(), again.pages(), Some(batch)).expect("检查");
            assert_eq!(report.problem_count, 1, "{:?}", report.problems);
            let problem = &report.problems[0];
            assert_eq!((problem.n, problem.page, problem.key), (1, 0, VERSION_MARK));
            assert!(
                problem.message.contains("更新版本") && problem.message.contains(named),
                "{}",
                problem.message
            );
            let source = again.extract_pages(again.pages()).expect("取出");
            let refused = batch::generate(lib, source, batch, |_, _| true);
            assert!(
                matches!(&refused, Err(BatchError::Invalid(message)) if message.contains(named)),
                "{refused:?}"
            );
        }

        // 序号组件太新时不照它的参数定总数
        let again = open(lib, newer(lib, &session, &[(0, Version::Text("2"))]));
        let report = batch::check(again.document(), again.pages(), None).expect("检查");
        assert_eq!(
            (report.batch.total, report.batch.start, report.batch.step),
            (1, 1, 1)
        );
        assert_eq!(report.problem_count, 1, "{:?}", report.problems);
    });
}

#[test]
fn newer_components_are_not_checked_for_changes_or_compared_by_readback() {
    with_lib(|lib| {
        let session = placed(
            lib,
            &[
                spec(ComponentKind::Code128, "OLD-1"),
                spec(ComponentKind::Code128, "NEW-2"),
            ],
        );
        // 别的软件改过颜色：两个都和记下的校验值对不上
        let bytes = newer(lib, &session, &[(1, Version::Text("2"))]);
        let doc = Document::load_bytes(lib, bytes, None).expect("打开");
        {
            let page = doc.load_page(0).expect("页");
            for z in 0..2 {
                let object = page.object(z).expect("对象");
                let red = Rgba {
                    r: 200,
                    g: 0,
                    b: 0,
                    a: 255,
                };
                object.set_fill_color(red).expect("改色");
            }
            page.generate_content().expect("生成内容流");
        }
        let bytes = doc.save_to_vec(SaveFlags::NO_INCREMENTAL).expect("写出");
        let mut session = open(lib, bytes);
        let objects = session.objects(0).expect("列对象");
        assert_eq!([objects[0].too_new, objects[1].too_new], [false, true]);
        assert_eq!([objects[0].modified, objects[1].modified], [true, false]);
        let (_, known) = session.barcode_subject(objects[0].id).expect("回读");
        assert!(known.component.is_some());
        let (_, newer) = session.barcode_subject(objects[1].id).expect("回读");
        assert!(newer.component.is_none());
    });
}
