//! 拆开之后：撤销重做，拆出来的对象照常被别的命令处理，页面上有没存盘的改动时再拆。

use pdfium_sys::{Matrix, Page};

use super::*;
use crate::component::{ComponentKind, ComponentSpec};
use crate::edit::{HitMode, ZOrder};

fn page_text(page: &Page<'_>) -> String {
    let chars = page.text().unwrap();
    (0..chars.char_count())
        .filter_map(|i| chars.unicode(i).and_then(char::from_u32))
        .filter(|c| !c.is_whitespace())
        .collect()
}

fn text_spec(content: &str, size: f32) -> ComponentSpec {
    ComponentSpec {
        kind: ComponentKind::Text,
        content: content.to_owned(),
        size,
        ec_level: None,
        color: None,
        border: None,
        date_format: None,
        checkbox: None,
        extra: Default::default(),
    }
}

/// 撤销回到原来的 Form（编号、对象、画面、存出来的 Form 流都和原来一样），重做又拆开，来回三次。
#[test]
fn undo_brings_the_same_form_back_and_redo_explodes_again() {
    with_pdf(layered().pdf(), |lib, session, original| {
        let objects = session.objects(0).unwrap();
        let picture = render(session, 0);
        let streams = xobject_streams(original, 0);
        assert_eq!(streams.len(), 1);
        let form = forms(session, 0)[0];

        let (ids, _) = session.explode_form(form).unwrap();
        let exploded = session.objects(0).unwrap();
        for round in 1..=3 {
            let change = session.undo().unwrap();
            assert_eq!(change.pages[0].removed, ids, "第 {round} 次撤销");
            assert_eq!(change.pages[0].added, vec![form], "第 {round} 次撤销");
            assert_eq!(
                session.objects(0).unwrap(),
                objects,
                "第 {round} 次撤销：对象"
            );
            assert_same_picture(&picture, &render(session, 0), "撤销之后的内存");
            let saved = check_saved(lib, session, 0, &picture, "撤销之后");
            assert_eq!(
                xobject_streams(&saved, 0),
                streams,
                "撤销之后存出来的 Form 流"
            );
            assert!(!session.can_undo() && session.can_redo());

            let change = session.redo().unwrap();
            assert_eq!(change.pages[0].removed, vec![form], "第 {round} 次重做");
            assert_eq!(change.pages[0].added, ids, "第 {round} 次重做");
            assert_eq!(
                session.objects(0).unwrap(),
                exploded,
                "第 {round} 次重做：对象"
            );
            assert_same_picture(&picture, &render(session, 0), "重做之后的内存");
            check_saved(lib, session, 0, &picture, "重做之后");
            assert!(session.can_undo() && !session.can_redo());
        }
        assert_eq!(session.history().entries.len(), 1);
    });
}

/// 拆开、改一个子对象的颜色、删一个子对象，然后全部撤销、全部重做。
#[test]
fn edit_the_children_then_undo_everything_and_redo_everything() {
    with_pdf(layered().pdf(), |lib, session, original| {
        let objects = session.objects(0).unwrap();
        let picture = render(session, 0);
        let streams = xobject_streams(original, 0);
        let form = forms(session, 0)[0];

        let (ids, _) = session.explode_form(form).unwrap();
        let recolored = {
            session.set_fill_rgb(&[ids[0]], 0, 0, 255).unwrap();
            render(session, 0)
        };
        assert!(differs(&picture, &recolored), "红块变蓝了");
        session.delete(&[ids[1]]).unwrap();
        let finished = session.objects(0).unwrap();
        let finished_picture = render(session, 0);
        assert!(differs(&recolored, &finished_picture), "蓝块删掉了");
        assert_eq!(finished.len(), objects.len() + ids.len() - 2);
        check_saved(lib, session, 0, &finished_picture, "改完之后");

        for _ in 0..3 {
            session.undo().unwrap();
            session.undo().unwrap();
            session.undo().unwrap();
            assert!(!session.can_undo());
            assert_eq!(session.objects(0).unwrap(), objects);
            assert_same_picture(&picture, &render(session, 0), "全部撤销之后");
            let saved = check_saved(lib, session, 0, &picture, "全部撤销之后");
            assert_eq!(xobject_streams(&saved, 0), streams);

            session.redo().unwrap();
            session.redo().unwrap();
            session.redo().unwrap();
            assert!(!session.can_redo());
            assert_eq!(session.objects(0).unwrap(), finished);
            assert_same_picture(&finished_picture, &render(session, 0), "全部重做之后");
            check_saved(lib, session, 0, &finished_picture, "全部重做之后");
        }
    });
}

/// 图形状态直接写在页面、Form 的资源字典里（cairo 导出的文件都这样）：拆开、改、删，来回撤销重做、存盘都不出错。
/// 这样的字典跟着对象搬到别处时，PDFium 会给它另分对象号，再放回原来的资源字典里就会崩。
#[test]
fn graphics_states_written_in_the_resources_survive_undo_and_redo() {
    let sample = Sample::new(
        "1 0 0 rg 0 0 70 40 re f /GS1 gs 0 0 1 rg 30 10 70 40 re f \
         /GS2 gs 0 0.6 0 rg 10 20 50 40 re f",
    )
    .form_resources("/ExtGState << /GS1 << /ca 0.5 /CA 0.5 >> /GS2 << /BM /Multiply >> >>")
    .page_resources("/ExtGState << /GS1 << /ca 0.3 /CA 0.3 >> /GS9 << /BM /Screen >> >>")
    .content(&format!(
        "{RGB} q 1 0 0 1 20 10 cm /Fm1 Do Q q /GS1 gs 0 0 0 rg 150 10 30 30 re f Q \
         q /GS9 gs 0.5 g 150 50 30 30 re f Q"
    ));
    with_pdf(sample.pdf(), |lib, session, _| {
        let objects = session.objects(0).unwrap();
        let picture = render(session, 0);
        let form = forms(session, 0)[0];
        let (ids, _) = session.explode_form(form).unwrap();
        session.set_fill_rgb(&[ids[1]], 255, 0, 255).unwrap();
        session.delete(&[ids[2], objects[1].id]).unwrap();
        let finished = session.objects(0).unwrap();
        let finished_picture = render(session, 0);
        check_saved(lib, session, 0, &finished_picture, "改完之后");
        for _ in 0..3 {
            while session.can_undo() {
                session.undo().unwrap();
            }
            assert_eq!(session.objects(0).unwrap(), objects);
            assert_same_picture(&picture, &render(session, 0), "全部撤销之后");
            check_saved(lib, session, 0, &picture, "全部撤销之后");
            while session.can_redo() {
                session.redo().unwrap();
            }
            assert_eq!(session.objects(0).unwrap(), finished);
            assert_same_picture(&finished_picture, &render(session, 0), "全部重做之后");
            check_saved(lib, session, 0, &finished_picture, "全部重做之后");
        }
    });
}

/// 拆出来的对象和别的页面对象一样：移动、改色、删除、调层级、列在图层面板里、点得中。
#[test]
fn exploded_children_take_the_usual_commands() {
    with_pdf(layered().pdf(), |lib, session, _| {
        let ids = explode_and_check(lib, session, 0, "拆开");
        let listed = session.objects(0).unwrap();
        assert_eq!(listed.len(), 5);
        // 点在蓝块上（页面坐标 (90, 35)），得到拆出来的蓝块；点在最上面的黑块上得到黑块。
        let hits = session.hit_test(0, 90.0, 35.0, HitMode::Top).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, ids[1]);
        let all = session.hit_test(0, 50.0, 25.0, HitMode::All).unwrap();
        assert_eq!(all.len(), 3, "灰块、红块、黑块都在这一点上");
        assert_eq!(all[0].id, listed[4].id, "最上面的是黑块");
        assert_eq!(all[1].id, ids[0]);

        // 移动
        let moved_from = render(session, 0);
        session
            .transform(&[ids[1]], Matrix::translation(-30.0, 10.0))
            .unwrap();
        let moved = render(session, 0);
        assert!(differs(&moved_from, &moved));
        let bounds = session.objects(0).unwrap()[2].bounds.unwrap();
        assert!((bounds.left - 40.0).abs() < 0.5 && (bounds.bottom - 30.0).abs() < 0.5);
        check_saved(lib, session, 0, &moved, "移动之后");

        // 改色
        session.set_fill_rgb(&[ids[0]], 10, 200, 30).unwrap();
        let recolored = render(session, 0);
        assert!(differs(&moved, &recolored));
        check_saved(lib, session, 0, &recolored, "改色之后");

        // 调层级：绿块放到最上面、红块放到最下面
        session.reorder(&[ids[2]], ZOrder::Front).unwrap();
        session.reorder(&[ids[0]], ZOrder::Back).unwrap();
        let order: Vec<ObjectId> = session.objects(0).unwrap().iter().map(|o| o.id).collect();
        assert_eq!(order[0], ids[0]);
        assert_eq!(order[4], ids[2]);
        let reordered = render(session, 0);
        check_saved(lib, session, 0, &reordered, "调层级之后");

        // 删除
        session.delete(&[ids[1]]).unwrap();
        let deleted = render(session, 0);
        assert!(differs(&reordered, &deleted));
        assert_eq!(session.objects(0).unwrap().len(), 4);
        check_saved(lib, session, 0, &deleted, "删除之后");

        // 一路撤销到拆开之前：Form 回来了
        while session.can_undo() {
            session.undo().unwrap();
        }
        assert_eq!(forms(session, 0).len(), 1);
    });
}

/// 拆出来的文字对象能改字，存出来重开之后字是新的。
#[test]
fn exploded_text_can_be_retyped_and_saved() {
    let content =
        "BT /F1 14 Tf 10 40 Td (Hello) Tj ET 0.8 0 0 rg BT /F1 10 Tf 10 20 Td (second) Tj ET";
    let sample = Sample::new(content).form_resources(HELVETICA);
    with_pdf(sample.pdf(), |lib, session, _| {
        let ids = explode_and_check(lib, session, 0, "文字");
        session.set_text(ids[0], "Changed").unwrap();
        let after = render(session, 0);
        let full = check_saved(lib, session, 0, &after, "改字之后");
        let reopened = Document::load_bytes(lib, full, None).unwrap();
        let page = reopened.page(0).unwrap();
        let text = page_text(&page);
        assert!(
            text.contains("Changed") && text.contains("second"),
            "{text}"
        );
        assert!(!text.contains("Hello"), "{text}");
    });
}

/// 同一个 XObject 画了三次（第 0 页两次、第 1 页一次）：拆其中一处，别的两处不变，存出来重开也不变。
#[test]
fn a_shared_xobject_is_exploded_only_where_asked() {
    with_pdf(two_pages(false), |lib, session, _| {
        let before0 = render(session, 0);
        let before1 = render(session, 1);
        let layout1 = layout(session, 1);
        let before_objects = session.objects(0).unwrap();
        assert_eq!(forms(session, 0).len(), 2);

        let ids = explode_and_check(lib, session, 0, "共用的 XObject");
        assert_eq!(ids.len(), 3);
        let objects = session.objects(0).unwrap();
        assert_eq!(
            kinds(&objects),
            vec![
                ObjectKind::Path,
                ObjectKind::Path,
                ObjectKind::Path,
                ObjectKind::Form
            ]
        );
        // 第二处没动
        assert_eq!(objects[3].id, before_objects[1].id);
        assert_eq!(objects[3].bounds, before_objects[1].bounds);
        // 第 1 页没动
        assert_eq!(layout(session, 1), layout1);
        assert_same_picture(&before1, &render(session, 1), "第 1 页");
        assert_same_picture(&before0, &render(session, 0), "第 0 页");

        let full = session.save_full().unwrap();
        let incremental = session.save_incremental().unwrap();
        for (label, bytes) in [("完整重写", &full.bytes), ("增量保存", &incremental.bytes)]
        {
            assert_same_picture(&before0, &render_saved(lib, bytes, 0), label);
            assert_same_picture(&before1, &render_saved(lib, bytes, 1), label);
            assert_eq!(
                xobject_streams(bytes, 1).len(),
                1,
                "{label}：第 1 页还有那个 Form"
            );
            assert_eq!(
                xobject_streams(bytes, 0).len(),
                1,
                "{label}：第 0 页剩下的那一处还是 Form"
            );
        }

        // 撤销、重做之后另外两处一样没动
        session.undo().unwrap();
        assert_same_picture(&before0, &render(session, 0), "撤销之后的第 0 页");
        assert_same_picture(&before1, &render(session, 1), "撤销之后的第 1 页");
        session.redo().unwrap();
        assert_same_picture(&before0, &render(session, 0), "重做之后的第 0 页");
        assert_same_picture(&before1, &render(session, 1), "重做之后的第 1 页");
    });
}

/// 两处里先拆第二处，再拆第一处：互不影响。
#[test]
fn both_references_on_a_page_can_be_exploded_one_after_the_other() {
    with_pdf(two_pages(false), |lib, session, _| {
        let before0 = render(session, 0);
        let before1 = render(session, 1);
        explode_nth(lib, session, 0, 1, "先拆第二处");
        let again = explode_nth(lib, session, 0, 0, "再拆第一处");
        assert_eq!(again.len(), 3);
        assert_eq!(forms(session, 0).len(), 0);
        assert_eq!(session.objects(0).unwrap().len(), 6);
        assert_same_picture(&before0, &render(session, 0), "第 0 页");
        assert_same_picture(&before1, &render(session, 1), "第 1 页");
        check_saved(lib, session, 1, &before1, "第 1 页");
    });
}

/// 拆开之前先做的一件事。
type Step = fn(&mut Session<'_>);

/// 页面上已经有没存盘的改动：移动过别的对象、放过组件、删过对象、改了又撤销。
#[test]
fn unsaved_edits_on_the_page_do_not_confuse_the_two_parses() {
    let steps: [(&str, Step); 5] = [
        ("先移动了下面的灰块", |session| {
            let objects = session.objects(0).unwrap();
            session
                .transform(&[objects[0].id], Matrix::translation(0.0, 20.0))
                .unwrap();
        }),
        ("先移动了上面的黑块", |session| {
            let objects = session.objects(0).unwrap();
            session
                .transform(&[objects[2].id], Matrix::translation(-10.0, -5.0))
                .unwrap();
        }),
        ("先放了一个组件", |session| {
            session
                .place_component(0, &text_spec("ABC", 12.0), (20.0, 90.0))
                .unwrap();
        }),
        ("先删了下面的灰块", |session| {
            let objects = session.objects(0).unwrap();
            session.delete(&[objects[0].id]).unwrap();
        }),
        ("先移动又撤销", |session| {
            let objects = session.objects(0).unwrap();
            session
                .transform(&[objects[0].id], Matrix::translation(0.0, 20.0))
                .unwrap();
            session.undo().unwrap();
        }),
    ];
    for (label, step) in steps {
        with_pdf(layered().pdf(), |lib, session, _| {
            step(session);
            let before = session.objects(0).unwrap();
            let form = forms(session, 0)[0];
            let ids = explode_and_check(lib, session, 0, label);
            let after = session.objects(0).unwrap();
            assert_eq!(after.len(), before.len() + ids.len() - 1, "{label}");
            // 拆开之前改过的东西没被带回去
            let undone = {
                session.undo().unwrap();
                session.objects(0).unwrap()
            };
            assert_eq!(undone, before, "{label}：撤销拆开");
            assert!(forms(session, 0).contains(&form), "{label}");
        });
    }
}

/// 正文做完之后的最后一道核对没过（正常不会，试拆时已经做过同样的事）：换回去，文档和没拆过一样。只有这一页的
/// 内容流重新写过，所以保存出来的文件不一定逐字节一样；版本号、历史记录、对象和编号、画面、保存重开之后的画面
/// 都一样。之后照常能拆，新编号接着原来的往下排。
#[test]
fn a_failed_final_check_puts_everything_back() {
    with_pdf(layered().pdf(), |lib, session, _| {
        let form = forms(session, 0)[0];
        let objects = session.objects(0).unwrap();
        let picture = render(session, 0);
        let (version, history, next_id) = (session.version(), session.history(), session.next_id);

        FAIL_FINAL_CHECK.set(true);
        let error = session.explode_form(form).unwrap_err();
        FAIL_FINAL_CHECK.set(false);
        assert!(
            matches!(&error, EditError::FormNotExplodable(message) if message.starts_with("没法确认")),
            "{error:?}"
        );
        assert_eq!(session.version(), version, "版本号");
        assert_eq!(session.history(), history, "历史记录");
        assert_eq!(session.next_id, next_id, "编号");
        assert_eq!(session.objects(0).unwrap(), objects, "对象");
        assert_same_picture(&picture, &render(session, 0), "换回去之后");
        check_saved(lib, session, 0, &picture, "换回去之后保存重开");

        let ids = explode_and_check(lib, session, 0, "换回去之后再拆");
        assert_eq!(ids.first(), Some(&ObjectId(next_id + 1)));
    });
}

/// 内存里的画面核对没过、拆不成：开着 `check` 拆，被拒绝，换回去之后文档和没拆过一样（和最后一道核对没过一样：
/// 只有这一页的内容流重新写过）。内存里的画面、保存重开之后的画面都和拆之前的一样；`reparses` 是这一次拆关掉页面
/// 重新解析了几次。之后（开关关掉）照常能拆，新编号接着原来的往下排，这一次关掉页面重新解析了 `reexplode_reparses` 次。
#[track_caller]
fn assert_refused_and_put_back(
    pdf: Vec<u8>,
    check: MemoryCheck,
    reparses: u32,
    reexplode_reparses: u32,
    what: &str,
) {
    with_pdf(pdf, |lib, session, _| {
        let form = forms(session, 0)[0];
        let objects = session.objects(0).unwrap();
        let picture = render(session, 0);
        assert!(ink(&picture) > 0, "{what}：拆之前页面上就没有东西");
        let (version, history, next_id) = (session.version(), session.history(), session.next_id);

        let count = REPARSES.get();
        let error = with_memory_check(check, || session.explode_form(form)).unwrap_err();
        assert!(
            matches!(&error, EditError::FormNotExplodable(message) if message.starts_with("没法确认")),
            "{what}：{error:?}"
        );
        assert_eq!(REPARSES.get() - count, reparses, "{what}：重新解析的次数");
        assert_eq!(session.version(), version, "{what}：版本号");
        assert_eq!(session.history(), history, "{what}：历史记录");
        assert_eq!(session.next_id, next_id, "{what}：编号");
        assert_eq!(session.objects(0).unwrap(), objects, "{what}：对象");
        assert_same_picture(
            &picture,
            &render(session, 0),
            &format!("{what}：换回去之后"),
        );
        check_saved(
            lib,
            session,
            0,
            &picture,
            &format!("{what}：换回去之后保存重开"),
        );

        let count = REPARSES.get();
        let ids = explode_and_check(lib, session, 0, &format!("{what}：换回去之后再拆"));
        assert_eq!(ids.first(), Some(&ObjectId(next_id + 1)), "{what}");
        assert_eq!(
            REPARSES.get() - count,
            reexplode_reparses,
            "{what}：再拆时重新解析的次数"
        );
    });
}

/// 拆之前，内存里的这一页渲染不出来：拒绝，而且文档一点没动（连保存出来的文件都逐字节一样），也没有关页面
/// 重新解析。
#[test]
fn a_page_that_cannot_be_drawn_before_the_explode_is_refused_untouched() {
    with_pdf(layered().pdf(), |_, session, _| {
        let form = forms(session, 0)[0];
        let snapshot = Snapshot::take(session, 0);
        let count = REPARSES.get();
        let error =
            with_memory_check(MemoryCheck::BeforeFails, || session.explode_form(form)).unwrap_err();
        assert!(
            matches!(&error, EditError::FormNotExplodable(message) if message.starts_with("没法确认")),
            "{error:?}"
        );
        assert_eq!(REPARSES.get(), count);
        snapshot.assert_unchanged(session, 0, "拆之前画不出来被拒绝之后");
    });
}

/// 拆完之后，内存里的这一页渲染不出来，关掉页面重新解析之后还是渲染不出来：换回去。
#[test]
fn a_page_that_cannot_be_drawn_after_the_explode_is_put_back() {
    assert_refused_and_put_back(
        layered().pdf(),
        MemoryCheck::AfterFails,
        1,
        0,
        "拆之后画不出来",
    );
}

/// 拆完之后，内存里的画面和拆之前的不一样，关掉页面重新解析之后还是不一样：换回去。
#[test]
fn a_picture_that_still_differs_in_memory_after_the_explode_is_put_back() {
    assert_refused_and_put_back(
        layered().pdf(),
        MemoryCheck::AfterDiffers,
        1,
        0,
        "拆之后内存里的画面不一样",
    );
}

/// 内存里的画面没有任何毛病时，核对不会关页面：拆别的样本都不重新解析（上面几条之外所有测试的前提；
/// 这里挑几个有代表性的单独写出来）。
#[test]
fn an_ordinary_explode_does_not_reparse_the_page() {
    for (label, sample) in [
        ("色块", Sample::new(BLOCKS)),
        ("上下各有对象", layered()),
        ("多条内容流", three_streams()),
    ] {
        with_pdf(sample.pdf(), |lib, session, _| {
            let count = REPARSES.get();
            let before = render(session, 0);
            let form = forms(session, 0)[0];
            // 多条内容流的拆不拆得开不是这里要查的；拆开了就一次也不该重新解析
            if session.explode_form(form).is_ok() {
                assert_same_picture(&before, &render(session, 0), label);
                check_saved(lib, session, 0, &before, label);
            }
            assert_eq!(REPARSES.get(), count, "{label}");
        });
    }
}

/// Form 里一个内联图像，用的是 Form 自己资源里的命名颜色空间，而且是间接对象（`/CS /CSidx`，6 号对象是
/// Indexed）；页面的资源里没有这个名字。PDFium 解析内联图像时对间接对象的颜色空间只留着名字，渲染时才按图像
/// 所在的页面或 Form 的资源去找：图像摘到页面上之后，内存里的这一页找不到 `/CSidx`，整块画错；生成内容流时
/// 生成器会在页面资源里另起一个名字（`/FXC1` 之类）写进内容流，所以存出来重开是对的。
fn inline_image_with_a_named_space() -> Vec<u8> {
    Sample::new("q 60 0 0 40 10 10 cm BI /W 4 /H 4 /CS /CSidx /BPC 1 /F /AHx ID\nA050A050 >\nEI Q")
        .form_resources("/ColorSpace << /CSidx 6 0 R >>")
        .extra(vec![b"[/Indexed /DeviceRGB 1 <FF8800 0044AA>]".to_vec()])
        .pdf()
}

/// 内联图像的例子：拆开之后内存里的这一页本来画错了（图像按页面的资源找不到颜色空间），核对发现之后把页面关掉、
/// 按刚生成的内容流重新解析，内存里的画面就对了；存出来重开、撤销、重做之后画面也都对。
#[test]
fn an_inline_image_with_a_named_color_space_looks_right_in_memory_after_the_explode() {
    with_pdf(inline_image_with_a_named_space(), |lib, session, _| {
        let picture = render(session, 0);
        assert!(ink(&picture) > 0);
        let count = REPARSES.get();
        let ids = explode_and_check(lib, session, 0, "命名颜色空间的内联图像");
        assert_eq!(ids.len(), 1);
        assert_eq!(kinds(&session.objects(0).unwrap()), vec![ObjectKind::Image]);
        assert_eq!(
            REPARSES.get() - count,
            1,
            "这个例子里内存里的这一页要关掉重新解析一次才对"
        );

        // 撤销、重做：画面一直是对的（关过页面也不影响撤销重做用到的对象）。
        session.undo().unwrap();
        assert_same_picture(&picture, &render(session, 0), "撤销");
        session.redo().unwrap();
        assert_same_picture(&picture, &render(session, 0), "重做");
        check_saved(lib, session, 0, &picture, "重做之后保存重开");
    });
}

/// 内联图像的例子，关掉页面重新解析之后撤销、重做，来回几轮，每一步内存里的画面都对。
///
/// 重做把撤销时摘下来的对象再插回页面。摘下来的是撤销那一刻页面上现有的对象（核对之后重新解析出来的那一份，
/// 颜色空间已经写在页面的资源里），不是拆开时从第二份解析里取的那些（它们带着页面上找不到的颜色空间名字，
/// 随着旧的页面关掉了），所以重做不会让内联图像又画错。中间再把页面关掉（`release_pages`）、下次用到时重新加载，
/// 画面一样对：撤销之后关一次，重做之后关一次，存出来重开也对。
#[test]
fn undo_and_redo_of_an_exploded_inline_image_keep_the_picture_right_in_memory() {
    with_pdf(inline_image_with_a_named_space(), |lib, session, _| {
        let picture = render(session, 0);
        explode_and_check(lib, session, 0, "命名颜色空间的内联图像");
        for round in 0..3 {
            session.undo().unwrap();
            assert_same_picture(&picture, &render(session, 0), &format!("第 {round} 轮撤销"));
            assert_eq!(
                forms(session, 0).len(),
                1,
                "第 {round} 轮撤销之后 Form 回来了"
            );
            if round >= 1 {
                session.doc.release_pages(0);
                assert_same_picture(
                    &picture,
                    &render(session, 0),
                    &format!("第 {round} 轮撤销之后关掉页面"),
                );
            }
            session.redo().unwrap();
            assert_same_picture(&picture, &render(session, 0), &format!("第 {round} 轮重做"));
            assert_eq!(
                kinds(&session.objects(0).unwrap()),
                vec![ObjectKind::Image],
                "第 {round} 轮重做之后只有拆出来的图像"
            );
            if round >= 1 {
                session.doc.release_pages(0);
                assert_same_picture(
                    &picture,
                    &render(session, 0),
                    &format!("第 {round} 轮重做之后关掉页面"),
                );
            }
        }
        check_saved(lib, session, 0, &picture, "来回三轮之后保存重开");
    });
}

/// 同一个例子，没有“关掉页面重新解析”这个补救：内存里的这一页真的画错了，核对要把它拦下来，拒绝，换回去。
/// （证明核对不是摆设：补救失灵时，错的画面不会被留下。）
#[test]
fn a_really_wrong_picture_in_memory_is_caught_when_the_page_cannot_be_reparsed() {
    assert_refused_and_put_back(
        inline_image_with_a_named_space(),
        MemoryCheck::NoReparse,
        0,
        1,
        "命名颜色空间的内联图像，不重新解析",
    );
}

/// Form 已经拆掉了，再拆同一个编号：对象不存在，什么都没变。
#[test]
fn exploding_the_same_form_again_says_it_is_gone() {
    with_pdf(layered().pdf(), |_, session, _| {
        let form = forms(session, 0)[0];
        session.explode_form(form).unwrap();
        let snapshot = Snapshot::take(session, 0);
        let error = session.explode_form(form).unwrap_err();
        assert!(
            matches!(error, EditError::NoObject(id) if id == form),
            "{error:?}"
        );
        snapshot.assert_unchanged(session, 0, "再拆一次");
    });
}

/// 剪切路径：拆出来的对象带着剪切（Form 的 BBox 裁剪、Form 里的剪切）；之后移动它，剪切跟着走，和直接写在页面
/// 内容流里的带剪切的对象一样。
#[test]
fn the_clip_of_an_exploded_object_behaves_like_the_clip_of_a_page_object() {
    let in_form = |bbox: &str, form: &str| {
        Sample::new(form)
            .bbox(bbox)
            .content(&format!("{RGB} q 1 0 0 1 0 0 cm /Fm1 Do Q"))
    };
    // 三种写法，画面一样：页面内容流里的剪切、Form 里的剪切、Form 的 BBox 裁剪。红块都被 (20,10)-(60,40) 剪切。
    let direct = Sample::new("").content(&format!(
        "{RGB} q 20 10 40 30 re W n 1 0 0 rg 10 5 80 50 re f Q"
    ));
    let inner = in_form(
        "[0 0 200 100]",
        "q 20 10 40 30 re W n 1 0 0 rg 10 5 80 50 re f Q",
    );
    let boxed = in_form("[20 10 60 40]", "1 0 0 rg 10 5 80 50 re f");

    let mut pictures = Vec::new();
    for (label, sample, explode) in [
        ("页面内容流里的剪切", &direct, false),
        ("Form 里的剪切", &inner, true),
        ("Form 的 BBox 裁剪", &boxed, true),
    ] {
        with_pdf(sample.pdf(), |lib, session, _| {
            let first = if explode {
                explode_and_check(lib, session, 0, label)[0]
            } else {
                session.objects(0).unwrap()[0].id
            };
            let before = render(session, 0);
            assert!(ink(&before) > 0);
            session
                .transform(&[first], Matrix::translation(0.0, 15.0))
                .unwrap();
            let moved = render(session, 0);
            // 红色出现在哪几行（2 倍分辨率，从上往下数）：剪切跟着红块往上挪了 15，露出来的是 y 25–55（第 90–150
            // 行）；剪切留在原处的话只看得见原来剪切范围里的 y 20–40（第 120–160 行）。
            let red_rows: Vec<u32> = (0..moved.height())
                .filter(|&y| {
                    (0..moved.width()).any(|x| {
                        let [b, g, r, _] = moved.pixel(x, y);
                        r > 200 && g < 60 && b < 60
                    })
                })
                .collect();
            eprintln!(
                "剪切 [{label}]：移动之后红色在第 {:?}–{:?} 行",
                red_rows.first(),
                red_rows.last()
            );
            assert_eq!(
                (red_rows.first(), red_rows.last()),
                (Some(&90), Some(&149)),
                "{label}：剪切跟着走"
            );
            check_saved(lib, session, 0, &moved, label);
            pictures.push((label, before, moved));
        });
    }
    // 三种来源移动之后的画面一样：拆出来的对象和页面上原有的对象行为一致。
    let (_, _, reference) = &pictures[0];
    for (label, before, moved) in &pictures[1..] {
        assert_same_picture(&pictures[0].1, before, &format!("{label}：移动之前"));
        assert_same_picture(reference, moved, &format!("{label}：移动之后"));
    }
}

/// 拆开之后第 0 页被挤出“一直开着”的那几页（看了别的页），撤销、重做时页面要重新解析：还是对的。
#[test]
fn undo_and_redo_work_after_the_page_was_closed_and_opened_again() {
    with_pdf(many_pages(12), |lib, session, _| {
        let before = render(session, 0);
        let form = forms(session, 0)[0];
        let (ids, _) = session.explode_form(form).unwrap();
        let exploded = session.objects(0).unwrap();
        let look_elsewhere = |session: &mut Session<'_>| {
            for page in 1..12 {
                session.objects(page).unwrap();
            }
            assert!(
                !session.document().kept_pages().contains(&0),
                "第 0 页已经关了"
            );
        };

        look_elsewhere(session);
        session.undo().unwrap();
        assert_eq!(forms(session, 0), vec![form]);
        assert_same_picture(&before, &render(session, 0), "撤销之后");

        look_elsewhere(session);
        session.redo().unwrap();
        assert_eq!(session.objects(0).unwrap(), exploded);
        assert_same_picture(&before, &render(session, 0), "重做之后");

        // 页面重新解析之后，拆出来的对象照常改、照常撤销。
        look_elsewhere(session);
        session.set_fill_rgb(&[ids[1]], 1, 2, 3).unwrap();
        look_elsewhere(session);
        session.undo().unwrap();
        session.undo().unwrap();
        assert_same_picture(&before, &render(session, 0), "全部撤销之后");
        check_saved(lib, session, 0, &before, "全部撤销之后");
    });
}

/// 撤销步数上限到了，拆开那一步被挤出历史：它手里握着的 Form 一起丢掉，文档照常用。
#[test]
fn a_trimmed_history_lets_go_of_the_held_form() {
    with_pdf(layered().pdf(), |lib, session, _| {
        session.set_history_limit(1);
        let picture = render(session, 0);
        let form = forms(session, 0)[0];
        let (ids, _) = session.explode_form(form).unwrap();
        session
            .transform(&[ids[0]], Matrix::translation(0.0, 5.0))
            .unwrap();
        assert_eq!(session.history().entries.len(), 1);
        session.undo().unwrap();
        assert!(!session.can_undo());
        assert_same_picture(&picture, &render(session, 0), "撤销移动之后");
        assert_eq!(forms(session, 0).len(), 0, "拆开那一步已经撤销不了");
        check_saved(lib, session, 0, &picture, "撤销移动之后");
    });
}

/// 在历史记录面板里跳来跳去（一次跳几步）。
#[test]
fn jumping_through_the_history_explodes_and_restores() {
    with_pdf(layered().pdf(), |lib, session, _| {
        let objects = session.objects(0).unwrap();
        let picture = render(session, 0);
        let form = forms(session, 0)[0];
        let (ids, _) = session.explode_form(form).unwrap();
        session.set_fill_rgb(&[ids[2]], 9, 9, 9).unwrap();
        let finished = session.objects(0).unwrap();
        let finished_picture = render(session, 0);

        session.jump(0).unwrap();
        assert_eq!(session.objects(0).unwrap(), objects);
        assert_same_picture(&picture, &render(session, 0), "跳到最前");
        session.jump(2).unwrap();
        assert_eq!(session.objects(0).unwrap(), finished);
        assert_same_picture(&finished_picture, &render(session, 0), "跳到最后");
        session.jump(1).unwrap();
        assert_eq!(
            kinds(&session.objects(0).unwrap()),
            vec![ObjectKind::Path; 5]
        );
        assert_same_picture(&picture, &render(session, 0), "只拆开");
        check_saved(lib, session, 0, &picture, "只拆开");
    });
}

/// 页面对象在内存里动过、还没写进内容流（正常的命令做完都会写，这是做不到的假设）：第二份解析对不上主解析，
/// 拒绝，文档照旧。
#[test]
fn a_change_not_yet_written_to_the_content_makes_the_explode_refuse() {
    with_pdf(layered().pdf(), |_, session, _| {
        {
            let page = session.page(0).unwrap();
            page.object(0)
                .unwrap()
                .transform(Matrix::translation(0.0, 30.0))
                .unwrap();
        }
        let form = forms(session, 0)[0];
        let snapshot = Snapshot::take(session, 0);
        let error = session.explode_form(form).unwrap_err();
        assert!(
            matches!(&error, EditError::FormNotExplodable(message) if message.starts_with("没法确认")),
            "{error:?}"
        );
        snapshot.assert_unchanged(session, 0, "没写进内容流的改动");
    });
}
