//! 对象分在几条内容流里时的先后：删除再撤销、挪层级以后，存出来的和开着的页要一样。
//!
//! PDFium 把对象写回它记着的那条流，流空了就删掉、后面的往前挪。摘下来的对象记着的序号这时会过时，2026-12-25 之前
//! 照着它放回去，先后就乱了，或者以后再改时多留一份；现在放回时先核对（分支上的补丁，见 `third_party/pdfium/README.md`）。

use super::*;

/// 从左下角错开叠着放的方块，一个个加上去，各在一条内容流里。返回从下到上的编号。
fn squares(session: &mut Session<'_>, colors: &[[u8; 3]]) -> Vec<ObjectId> {
    colors
        .iter()
        .enumerate()
        .map(|(index, &color)| {
            let left = 20.0 + 20.0 * index as f32;
            let spec = ShapeSpec {
                fill: Some(Paint::Rgb(color)),
                ..blue((left, 140.0 - left), (left + 50.0, 190.0 - left))
            };
            session.insert_shape(0, &spec).unwrap().0
        })
        .collect()
}

/// 从文件打开的空白页（新建的文档不能增量保存，[`seen`] 比不了）。
fn blank(lib: &Library) -> Session<'_> {
    open(lib, file(&[""]))
}

/// 存出来重开以后第一页有几个对象。
fn saved_count(lib: &Library, session: &Session<'_>) -> usize {
    let bytes = session.save_full().unwrap().bytes;
    let doc = Document::load_shared(lib, bytes, None).unwrap();
    doc.load_page(0).unwrap().object_count()
}

/// 四个叠着的方块，一起删掉靠下的两个再撤销：第二个不许跑到第三个上面。
#[test]
fn undoing_the_delete_of_several_objects_restores_their_order() {
    const YELLOW: [u8; 3] = [255, 255, 0];
    with_lib(|lib| {
        let mut session = blank(lib);
        let all = squares(&mut session, &[RED, GREEN, BLUE, YELLOW]);
        let before = seen(lib, &session);
        assert_eq!(at(&before, 75, 85), BLUE, "第二、三个叠着的地方");
        for picked in [vec![all[0], all[1]], vec![all[0], all[2]], all.clone()] {
            session.delete(&picked).unwrap();
            seen(lib, &session);
            session.undo().unwrap();
            assert_same(&seen(lib, &session), &before, "撤销一起删的");
            assert!(session.order_written(0).unwrap());
            assert_eq!(ids(&mut session), all);
        }
        // 先删靠上的，再删靠下的，都撤销
        session.delete(&all[1..2]).unwrap();
        session.delete(&all[..1]).unwrap();
        session.undo().unwrap();
        session.undo().unwrap();
        assert_same(&seen(lib, &session), &before, "撤销先后删的");
        assert!(session.order_written(0).unwrap());
    });
}

/// 删掉第一个和第三个，撤销，再挪第三个：原来的位置上不许多留一份。
#[test]
fn an_object_put_back_by_undo_is_not_drawn_twice_after_the_next_change() {
    with_lib(|lib| {
        let mut session = blank(lib);
        let all = squares(&mut session, &[RED, GREEN, BLUE]);
        session.delete(&[all[0], all[2]]).unwrap();
        session.undo().unwrap();
        session.transform(&all[2..], right(60.0)).unwrap();
        let now = seen(lib, &session);
        assert_eq!(saved_count(lib, &session), 3);
        assert_eq!(at(&now, 85, 105), WHITE, "第三个原来的地方");
        assert_eq!(at(&now, 145, 105), BLUE, "挪过去的地方");
    });
}

/// 前一条流空了删掉，后面的流里留着的缩放还是原来那个：删第一个再改第三个，撤销以后第三个也不变大变小。
#[test]
fn removing_a_stream_keeps_the_scale_a_later_one_leaves_behind() {
    with_lib(|lib| {
        let mut session = open(
            lib,
            file(&[
                "1 0 0 rg 10 10 30 30 re f",
                "2 0 0 2 0 0 cm 0 1 0 rg 25 25 15 15 re f",
                "0 0 1 rg 50 50 15 15 re f",
            ]),
        );
        let all = ids(&mut session);
        let before = seen(lib, &session);
        assert_eq!(at(&before, 115, 115), BLUE);
        session.delete(&all[..1]).unwrap();
        session.transform(&all[2..], right(40.0)).unwrap();
        let moved = seen(lib, &session);
        assert_eq!(at(&moved, 155, 115), BLUE);
        assert_eq!(at(&moved, 105, 115), WHITE);
        session.undo().unwrap();
        session.undo().unwrap();
        assert_same(&seen(lib, &session), &before, "都撤销");
    });
}

/// 挪层级可以越过别的内容流里的对象：原有的内容和后加的东西之间、后加的几个之间都行。
#[test]
fn reordering_works_across_content_streams() {
    with_lib(|lib| {
        let mut session = open(lib, file(&["1 0 0 rg 30 30 60 60 re f"]));
        let original = ids(&mut session)[0];
        let added = squares(&mut session, &[GREEN, BLUE]);
        let before = seen(lib, &session);
        // 三个都叠着的一点
        let spot = |session: &Session<'_>| at(&seen(lib, session), 60, 68);
        assert_eq!(spot(&session), BLUE);

        session.reorder(&[original], ZOrder::Front).unwrap();
        assert_eq!(ids(&mut session), [added[0], added[1], original]);
        assert_eq!(spot(&session), RED);
        session.reorder(&added[..1], ZOrder::Front).unwrap();
        assert_eq!(spot(&session), GREEN);
        session.reorder(&[added[1]], ZOrder::Index(1)).unwrap();
        session
            .reorder(&[added[0], original], ZOrder::Back)
            .unwrap();
        assert_eq!(ids(&mut session), [original, added[0], added[1]]);
        assert_same(&seen(lib, &session), &before, "挪回原来的顺序");
        while session.undo().is_ok() {
            seen(lib, &session);
        }
        assert_eq!(ids(&mut session), [original]);
        while session.redo().is_ok() {
            seen(lib, &session);
        }
        assert_same(&seen(lib, &session), &before, "全重做");
    });
}

/// 固定种子的伪随机数（xorshift），每次跑都一样。
struct Dice(u32);

impl Dice {
    fn roll(&mut self, sides: usize) -> usize {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 17;
        self.0 ^= self.0 << 5;
        self.0 as usize % sides
    }

    /// 随便挑几个，至少一个。
    fn pick(&mut self, all: &[ObjectId]) -> Vec<ObjectId> {
        let mut picked: Vec<ObjectId> = all.iter().copied().filter(|_| self.roll(3) == 0).collect();
        if picked.is_empty() {
            picked.push(all[self.roll(all.len())]);
        }
        picked
    }
}

/// 画、删、挪、调层级、撤销、重做随便混着做，每一步存出来的都和开着的页一样：先后、个数、画面。
#[test]
fn any_mix_of_edits_saves_what_is_on_screen() {
    let pages: [&[&str]; 3] = [
        &["1 0 0 rg 10 10 60 60 re f 0 1 0 rg 40 40 60 60 re f"],
        &[
            "1 0 0 rg 10 10 60 60 re f",
            "0 1 0 rg 40 40 60 60 re f 0 0 1 rg 70 70 60 60 re f",
            "0.5 g 100 40 60 60 re f",
        ],
        // 中间一条留下没还原的缩放
        &[
            "1 0 0 rg 10 10 60 60 re f",
            "2 0 0 2 0 0 cm 0 1 0 rg 20 20 30 30 re f",
            "0 0 1 rg 35 35 30 30 re f",
            "0.5 g 50 20 30 30 re f",
        ],
    ];
    with_lib(|lib| {
        for (which, streams) in pages.into_iter().enumerate() {
            let mut dice = Dice(0x9E37_79B9 + which as u32);
            let mut session = open(lib, file(streams));
            for step in 0..150 {
                let all = ids(&mut session);
                let what = match dice.roll(10) {
                    0 | 1 if all.len() < 12 => {
                        let (x, y) = (dice.roll(14) as f32 * 10.0, dice.roll(14) as f32 * 10.0);
                        let [r, g, b] = [0; 3].map(|_: u8| (dice.roll(5) * 60) as u8);
                        let spec = ShapeSpec {
                            fill: Some(Paint::Rgb([r, g, b])),
                            ..blue((x, y), (x + 50.0, y + 50.0))
                        };
                        session.insert_shape(0, &spec).unwrap();
                        "画"
                    }
                    2 | 3 if !all.is_empty() => {
                        session.delete(&dice.pick(&all)).unwrap();
                        "删"
                    }
                    4 if !all.is_empty() => {
                        let by = dice.roll(5) as f32 * 10.0 - 20.0;
                        session.transform(&dice.pick(&all), right(by)).unwrap();
                        "挪"
                    }
                    5 | 6 if !all.is_empty() => {
                        let op = match dice.roll(5) {
                            0 => ZOrder::Front,
                            1 => ZOrder::Back,
                            2 => ZOrder::Forward,
                            3 => ZOrder::Backward,
                            _ => ZOrder::Index(dice.roll(all.len())),
                        };
                        session.reorder(&dice.pick(&all), op).unwrap();
                        "调层级"
                    }
                    7 => {
                        let _ = session.redo();
                        "重做"
                    }
                    _ => {
                        let _ = session.undo();
                        "撤销"
                    }
                };
                let what = format!("第 {which} 份第 {step} 步（{what}）");
                assert!(session.order_written(0).unwrap(), "{what}：先后不对");
                assert_eq!(
                    saved_count(lib, &session),
                    ids(&mut session).len(),
                    "{what}：个数不对"
                );
                seen(lib, &session);
            }
        }
    });
}
