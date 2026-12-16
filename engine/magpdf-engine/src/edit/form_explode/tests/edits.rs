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

/// 剪切路径：拆出来的对象带着剪切（Form 的 BBox 裁剪、Form 里的剪切）；之后移动它，剪切跟不跟着走，
/// 和直接写在页面内容流里的带剪切的对象一样（`transform` 不动剪切路径）。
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
            // 红色出现在哪几行（2 倍分辨率，从上往下数）：剪切留在原处的话，红块往上挪了 15 之后只有原来剪切
            // 范围 y 20–40 里的部分看得见（第 120–160 行）；剪切跟着走的话是 y 25–55（第 90–150 行）。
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
            // 现在页面对象的行为（`transform` 不动剪切路径）：剪切留在原处。
            assert_eq!(
                (red_rows.first(), red_rows.last()),
                (Some(&120), Some(&159)),
                "{label}：剪切留在原处"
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
