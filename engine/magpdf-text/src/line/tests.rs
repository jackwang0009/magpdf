use super::*;
use crate::layout::{LayoutParams, analyze};
use crate::testutil::{TextOpts, Typesetter, advance, text_width};

const SIZE: f32 = 10.0;

fn read_with(page: &PageText, handle: usize, object_only: bool) -> LineRead {
    let layout = analyze(page, &LayoutParams::default());
    read_line(page, &layout, handle, object_only, &|_| None)
}

fn read(page: &PageText, handle: usize) -> LineRead {
    read_with(page, handle, false)
}

/// 一行里几个对象挨着排：`gaps[i]` 是第 i 个对象和下一个之间的空隙（字号 10，空隙 2.8 就是一个空格宽）。
/// 对象的编号从 1 起。
fn row(parts: &[(&str, f32)]) -> PageText {
    let mut ts = Typesetter::new(400.0, 100.0);
    let font = ts.font("Arial");
    let mut x = 10.0;
    for (text, gap) in parts {
        ts.text(x, 50.0, SIZE, font, text);
        x += text_width(text, SIZE) + gap;
    }
    ts.finish()
}

#[test]
fn objects_with_a_space_wide_gap_read_as_one_line_with_a_space() {
    let page = row(&[("Hello", 2.8), ("world", 0.0)]);
    let line = read(&page, 1);
    assert_eq!(line.text(), "Hello world");
    assert_eq!(line.objects.len(), 2);
    assert_eq!(line.segments(), vec![0..5, 6..11]);
    assert_eq!(line.chars[5].owner, None);
    assert!(
        (line.chars[5].start - 35.0).abs() < 1e-3,
        "{:?}",
        line.chars[5]
    );
    assert!(
        (line.chars[5].end - 37.8).abs() < 1e-3,
        "{:?}",
        line.chars[5]
    );
    assert_eq!(line.clicked, 0);
    assert_eq!(read(&page, 2).clicked, 1);
    assert_eq!(read(&page, 2).text(), "Hello world", "点哪个都读到整行");
}

#[test]
fn objects_that_touch_read_without_a_space() {
    let page = row(&[("中文", 0.0), ("ABC", 0.0), ("123", 0.0)]);
    let line = read(&page, 2);
    assert_eq!(line.text(), "中文ABC123");
    assert_eq!(line.objects.len(), 3);
    assert!(line.chars.iter().all(|c| c.owner.is_some()));
}

#[test]
fn a_word_per_object_is_one_line() {
    let page = row(&[("one", 2.8), ("two", 2.8), ("three", 2.8), ("four", 0.0)]);
    let line = read(&page, 3);
    assert_eq!(line.text(), "one two three four");
    assert_eq!(line.objects.len(), 4);
    assert_eq!(line.clicked, 2);
}

#[test]
fn table_cells_far_apart_are_not_one_line() {
    let page = row(&[("Name", 30.0), ("Qty", 0.0)]);
    let line = read(&page, 1);
    assert_eq!(line.text(), "Name");
    assert_eq!(line.objects.len(), 1);
}

#[test]
fn an_object_that_cannot_be_edited_cuts_the_range() {
    let mut ts = Typesetter::new(400.0, 100.0);
    let font = ts.font("Arial");
    ts.text(10.0, 50.0, SIZE, font, "AAA");
    ts.text(25.0, 50.0, SIZE, font, "BBB");
    ts.text(40.0, 50.0, SIZE, font, "CCC");
    ts.text(55.0, 50.0, SIZE, font, "DDD");
    let page = ts.finish();
    let layout = analyze(&page, &LayoutParams::default());
    let unusable = |handle: usize| (handle == 3).then(|| "Type3".to_owned());
    let left = read_line(&page, &layout, 1, false, &unusable);
    assert_eq!(
        left.text(),
        "AAABBB",
        "遇到不能改的对象，范围缩到它左边连着的"
    );
    assert_eq!(left.donors, vec![4], "不在范围里的能改的对象留给选字体用");
    let right = read_line(&page, &layout, 4, false, &unusable);
    assert_eq!(right.text(), "DDD");
    let itself = read_line(&page, &layout, 3, false, &unusable);
    assert_eq!(itself.blocked.as_deref(), Some("Type3"));
    assert_eq!(itself.objects.len(), 1);
}

#[test]
fn glyphs_without_unicode_block_only_their_own_object() {
    let mut ts = Typesetter::new(400.0, 100.0);
    let font = ts.font("Arial");
    ts.text(10.0, 50.0, SIZE, font, "AAA");
    ts.text_opts(
        25.0,
        50.0,
        SIZE,
        font,
        "BBB",
        TextOpts {
            unicode_map_error: true,
            ..TextOpts::default()
        },
    );
    ts.text(40.0, 50.0, SIZE, font, "CCC");
    let page = ts.finish();
    assert_eq!(read(&page, 1).text(), "AAA");
    assert_eq!(read(&page, 3).text(), "CCC");
    let blocked = read(&page, 2);
    assert!(
        blocked
            .blocked
            .as_deref()
            .is_some_and(|r| r.contains("Unicode"))
    );
}

#[test]
fn invisible_text_is_not_mixed_with_visible_text() {
    let mut ts = Typesetter::new(400.0, 100.0);
    let font = ts.font("Arial");
    ts.text(10.0, 50.0, SIZE, font, "Hello");
    ts.text_opts(
        10.0,
        50.0,
        SIZE,
        font,
        "Hello",
        TextOpts {
            invisible: true,
            ..TextOpts::default()
        },
    );
    let page = ts.finish();
    let visible = read(&page, 1);
    assert_eq!(visible.text(), "Hello");
    assert_eq!(visible.objects.len(), 1);
    let hidden = read(&page, 2);
    assert_eq!(hidden.text(), "Hello");
    assert_eq!(hidden.objects[0].handle, 2);
}

#[test]
fn overlapping_objects_are_not_edited_together() {
    let mut ts = Typesetter::new(400.0, 100.0);
    let font = ts.font("Arial");
    ts.text(10.0, 50.0, SIZE, font, "OVERPRINT");
    // 压在第一个对象中间的另一个对象（叠印加粗之类）
    ts.text(20.0, 50.0, SIZE, font, "xx");
    ts.text(60.0, 50.0, SIZE, font, "tail");
    let page = ts.finish();
    assert!(read(&page, 1).blocked.is_some());
    assert!(read(&page, 2).blocked.is_some());
    // 只改点到的这一个对象（属性面板的文字框）时，压在一起不碍事
    assert!(read_with(&page, 1, true).blocked.is_none());
    assert!(read_with(&page, 2, true).blocked.is_none());
}

#[test]
fn object_scope_reads_only_the_clicked_object_but_remembers_the_others() {
    let page = row(&[("Hello", 2.8), ("world", 0.0)]);
    let line = read_with(&page, 1, true);
    assert_eq!(line.text(), "Hello");
    assert_eq!(line.donors, vec![2]);
}

#[test]
fn spaces_pdfium_generated_inside_an_object_are_read_as_gaps() {
    let mut ts = Typesetter::new(400.0, 100.0);
    ts.generated_spaces = true;
    let font = ts.font("Arial");
    ts.text(10.0, 50.0, SIZE, font, "one two");
    let page = ts.finish();
    let line = read(&page, 1);
    assert_eq!(line.text(), "one two");
    assert_eq!(line.objects.len(), 1);
    assert_eq!(line.objects[0].chars, 0..7);
    assert_eq!(line.chars[3].owner, None);
    assert!(
        (line.chars[3].start - 25.0).abs() < 1e-3,
        "{:?}",
        line.chars[3]
    );
    assert!(
        (line.chars[3].end - 27.8).abs() < 1e-3,
        "{:?}",
        line.chars[3]
    );
    let solo = read_with(&page, 1, true);
    assert_eq!(
        solo.text(),
        "onetwo",
        "只改一个对象时和 object_text 一样，不含 PDFium 排版插的空格"
    );
}

#[test]
fn editing_after_a_generated_gap_splits_the_object_at_the_gap() {
    let mut ts = Typesetter::new(400.0, 100.0);
    ts.generated_spaces = true;
    let font = ts.font("Arial");
    ts.text(10.0, 50.0, SIZE, font, "one two");
    let page = ts.finish();
    let line = read(&page, 1);
    let mut writers = Fake::new(&[0]);
    let plan = plan(&line, &chars("one three"), &mut writers).unwrap();
    assert_eq!(plan.fates, vec![Fate::Regenerate]);
    assert_eq!(
        texts(&plan),
        vec!["one", "three"],
        "原来没有空格字符的地方不写空格，分成两段各在原位"
    );
    assert_eq!(plan.segments[0].target, Target::Replace(0));
    assert_eq!(plan.segments[1].target, Target::Above(0));
    assert!((plan.segments[1].starts[0] - 27.8).abs() < 1e-3);
}

#[test]
fn rotated_lines_read_along_their_own_direction() {
    for angle in [90.0_f32, 180.0, 270.0] {
        let mut ts = Typesetter::new(400.0, 400.0);
        let font = ts.font("Arial");
        let opts = TextOpts {
            angle_deg: angle,
            ..TextOpts::default()
        };
        // 每个对象沿着自己的方向排
        let (sin, cos) = angle.to_radians().sin_cos();
        let origin = (200.0, 200.0);
        ts.text_opts(origin.0, origin.1, SIZE, font, "Hello", opts);
        let off = text_width("Hello", SIZE) + 2.8;
        ts.text_opts(
            origin.0 + off * cos,
            origin.1 + off * sin,
            SIZE,
            font,
            "world",
            opts,
        );
        let page = ts.finish();
        let line = read(&page, 1);
        assert_eq!(line.text(), "Hello world", "{angle}°");
        assert_eq!(line.objects.len(), 2, "{angle}°");
        assert!(
            (line.chars[0].end - line.chars[0].start - 5.0).abs() < 1e-2,
            "{angle}°：{:?}",
            line.chars[0]
        );
    }
}

#[test]
fn diffs_keep_the_common_head_and_tail() {
    let d = |a: &str, b: &str| {
        let (a, b): (Vec<char>, Vec<char>) = (a.chars().collect(), b.chars().collect());
        let d = diff_chars(&a, &b);
        (d.prefix, d.old_end, d.new_end)
    };
    assert_eq!(d("abc", "abc"), (3, 3, 3));
    assert_eq!(d("abc", "abXc"), (2, 2, 3), "纯插入");
    assert_eq!(d("abXc", "abc"), (2, 3, 2), "纯删除");
    assert_eq!(d("abcdef", "abXYZf"), (2, 5, 5), "替换");
    assert_eq!(d("aaa", "aaaa"), (3, 3, 4), "头和尾不重叠：插在后面");
    assert_eq!(d("abab", "ab"), (2, 4, 2));
    assert_eq!(d("你好 world", "你好 there"), (3, 8, 8));
    assert_eq!(d("", "x"), (0, 0, 1));
    assert_eq!(d("x", ""), (0, 1, 0));
}

/// 假的写字办法：0 号只写 ASCII，1 号只写非 ASCII（和空格），2 号什么都写（系统字体）。对象各有自己的原办法。
struct Fake {
    own: Vec<WriterId>,
    sizes: Vec<f32>,
    prepared: Vec<(usize, char)>,
    missing: Vec<char>,
}

impl Fake {
    fn new(own: &[WriterId]) -> Self {
        Self {
            own: own.to_vec(),
            sizes: vec![SIZE; own.len()],
            prepared: Vec::new(),
            missing: Vec::new(),
        }
    }
}

impl Writers for Fake {
    fn prepare(&mut self, requests: &[(usize, char)]) -> Result<(), Vec<char>> {
        self.prepared = requests.to_vec();
        let missing: Vec<char> = requests
            .iter()
            .map(|r| r.1)
            .filter(|c| self.missing.contains(c))
            .collect();
        if missing.is_empty() {
            Ok(())
        } else {
            Err(missing)
        }
    }

    fn writer_of(&self, style: usize, ch: char) -> WriterId {
        let own = self.own[style];
        if self.can_write(own, ch) {
            own
        } else if ch.is_ascii() {
            0
        } else {
            1
        }
    }

    fn can_write(&self, writer: WriterId, ch: char) -> bool {
        match writer {
            0 => ch.is_ascii(),
            1 => !ch.is_ascii() || ch == ' ',
            _ => true,
        }
    }

    fn advance(&self, style: usize, _writer: WriterId, ch: char) -> f32 {
        advance(ch, self.sizes[style])
    }

    fn is_substitute(&self, style: usize, writer: WriterId) -> bool {
        writer != self.own[style]
    }

    fn tier(&self, style: usize, writer: WriterId) -> u8 {
        if writer == self.own[style] { 1 } else { 3 }
    }
}

fn chars(s: &str) -> Vec<char> {
    s.chars().collect()
}

fn texts(plan: &Plan) -> Vec<String> {
    plan.segments
        .iter()
        .map(|s| s.text.iter().collect())
        .collect()
}

#[test]
fn replacing_a_whole_object_keeps_the_ones_before_and_regenerates_it() {
    let page = row(&[("Hello", 2.8), ("world", 0.0)]);
    let line = read(&page, 1);
    let mut writers = Fake::new(&[0, 0]);
    let plan = plan(&line, &chars("Hello there"), &mut writers).unwrap();
    assert_eq!(plan.fates, vec![Fate::Keep, Fate::Regenerate]);
    assert_eq!(texts(&plan), vec!["there"]);
    assert_eq!(plan.segments[0].target, Target::Replace(1));
    assert!((plan.segments[0].starts[0] - 37.8).abs() < 1e-3);
    assert!(plan.delta.abs() < 1e-3, "一样宽：{}", plan.delta);
    assert_eq!(plan.order, vec![Placed::Object(0), Placed::Segment(0)]);
    assert!(plan.substituted.is_empty());
    assert_eq!(plan.tier, 1);
}

#[test]
fn a_change_inside_one_object_regenerates_it_as_one_segment() {
    let page = row(&[("abcdef", 0.0)]);
    let line = read(&page, 1);
    let mut writers = Fake::new(&[0]);
    let plan = plan(&line, &chars("abXYZf"), &mut writers).unwrap();
    assert_eq!(plan.fates, vec![Fate::Regenerate]);
    assert_eq!(texts(&plan), vec!["abXYZf"]);
    assert_eq!(plan.segments[0].target, Target::Replace(0));
    let starts = &plan.segments[0].starts;
    assert_eq!(starts.len(), 6);
    for (i, start) in starts.iter().enumerate() {
        assert!((start - (10.0 + 5.0 * i as f32)).abs() < 1e-3, "{starts:?}");
    }
    assert_eq!(plan.changed, (2..5, 2..5));
}

#[test]
fn a_same_width_change_does_not_shift_the_rest_even_with_rounding_noise() {
    let page = row(&[("abc", 0.0), ("def", 0.0)]);
    let mut line = read(&page, 1);
    // 坐标在一千多的地方 f32 一格是 1.2e-4：新旧一样宽时算出来的平移会有这么一两格的误差
    for c in &mut line.chars {
        c.start += 1500.0;
        c.end += 1500.0;
    }
    line.chars[2].end += 1.2e-4;
    let mut writers = Fake::new(&[0, 0]);
    let plan = plan(&line, &chars("abXdef"), &mut writers).unwrap();
    assert_eq!(plan.fates, vec![Fate::Regenerate, Fate::Shift]);
    assert_eq!(plan.delta, 0.0, "浮点误差不是平移");
    // 真的变宽了就还是平移
    let plan = super::plan(&line, &chars("abXYdef"), &mut writers).unwrap();
    assert!((plan.delta - 5.0).abs() < 1e-3, "{}", plan.delta);
}

#[test]
fn objects_after_the_change_move_by_the_width_difference() {
    let page = row(&[("abc", 0.0), ("defgh", 0.0), ("ij", 0.0)]);
    let line = read(&page, 2);
    let mut writers = Fake::new(&[0, 0, 0]);
    // 把 "defgh" 换成 "d"：右边的 "ij" 左移 4 个字宽
    let plan = plan(&line, &chars("abcdij"), &mut writers).unwrap();
    assert_eq!(plan.fates, vec![Fate::Keep, Fate::Regenerate, Fate::Shift]);
    assert!((plan.delta + 20.0).abs() < 1e-3, "{}", plan.delta);
    assert_eq!(texts(&plan), vec!["d"]);
    // 往右长：换成更长的
    let plan = super::plan(&line, &chars("abcdefghXYZij"), &mut writers).unwrap();
    assert_eq!(plan.fates, vec![Fate::Keep, Fate::Regenerate, Fate::Shift]);
    assert!((plan.delta - 15.0).abs() < 1e-3, "{}", plan.delta);
    assert_eq!(texts(&plan), vec!["defghXYZ"]);
    assert_eq!(
        plan.order,
        vec![Placed::Object(0), Placed::Segment(0), Placed::Object(2)]
    );
}

#[test]
fn a_replacement_across_objects_deletes_the_emptied_one() {
    let page = row(&[("AAA", 0.0), ("BBB", 0.0), ("CCC", 0.0)]);
    let line = read(&page, 1);
    let mut writers = Fake::new(&[0, 0, 0]);
    let plan = plan(&line, &chars("AAXCCC"), &mut writers).unwrap();
    assert_eq!(
        plan.fates,
        vec![Fate::Regenerate, Fate::Delete, Fate::Shift]
    );
    assert_eq!(
        texts(&plan),
        vec!["AAX"],
        "新字跟着被替换掉的第一个字的对象"
    );
    assert_eq!(plan.segments[0].target, Target::Replace(0));
    assert!((plan.delta + 15.0).abs() < 1e-3, "{}", plan.delta);
    assert_eq!(plan.order, vec![Placed::Segment(0), Placed::Object(2)]);
}

#[test]
fn an_insertion_right_after_an_object_joins_that_object() {
    let page = row(&[("Hello", 0.0), ("world", 0.0)]);
    let line = read(&page, 1);
    let mut writers = Fake::new(&[0, 0]);
    let plan = plan(&line, &chars("Hello!world"), &mut writers).unwrap();
    assert_eq!(plan.fates, vec![Fate::Regenerate, Fate::Shift]);
    assert_eq!(
        texts(&plan),
        vec!["Hello!"],
        "纯插入跟着前一个字，连成一个对象"
    );
    assert_eq!(plan.segments[0].style, 0);
    assert_eq!(plan.segments[0].target, Target::Replace(0));
    assert!(
        (plan.segments[0].starts[5] - 35.0).abs() < 1e-3,
        "{:?}",
        plan.segments[0].starts
    );
    assert!((plan.delta - 5.0).abs() < 1e-3);
    assert_eq!(plan.order, vec![Placed::Segment(0), Placed::Object(1)]);
}

#[test]
fn an_insertion_after_the_space_between_objects_is_a_new_object() {
    let page = row(&[("Hello", 2.8), ("world", 0.0)]);
    let line = read(&page, 1);
    let mut writers = Fake::new(&[0, 0]);
    let plan = plan(&line, &chars("Hello big world"), &mut writers).unwrap();
    assert_eq!(
        plan.fates,
        vec![Fate::Keep, Fate::Shift],
        "中间隔着补出来的空格，前一个对象不动"
    );
    assert_eq!(texts(&plan), vec!["big "]);
    assert_eq!(plan.segments[0].style, 0, "跟着前面离得最近的有主人的字");
    assert_eq!(plan.segments[0].target, Target::Above(0));
    assert!((plan.segments[0].starts[0] - 37.8).abs() < 1e-3);
    assert!((plan.delta - 17.8).abs() < 1e-3, "{}", plan.delta);
    assert_eq!(
        plan.order,
        vec![Placed::Object(0), Placed::Segment(0), Placed::Object(1)]
    );
}

#[test]
fn an_insertion_at_the_start_follows_the_next_character() {
    let page = row(&[("Hello", 0.0)]);
    let line = read(&page, 1);
    let mut writers = Fake::new(&[0]);
    let plan = plan(&line, &chars(">Hello"), &mut writers).unwrap();
    assert_eq!(plan.fates, vec![Fate::Regenerate]);
    assert_eq!(texts(&plan), vec![">Hello"]);
    assert_eq!(plan.segments[0].style, 0);
    assert_eq!(plan.segments[0].target, Target::Replace(0));
    let starts = &plan.segments[0].starts;
    assert!((starts[0] - 10.0).abs() < 1e-3, "{starts:?}");
    assert!(
        (starts[1] - 15.0).abs() < 1e-3,
        "原来的第一个字平移了一个新字的宽：{starts:?}"
    );
    assert_eq!(plan.order, vec![Placed::Segment(0)]);
}

#[test]
fn appending_at_the_end_follows_the_last_character() {
    let page = row(&[("Hello", 2.8), ("world", 0.0)]);
    let line = read(&page, 1);
    let mut writers = Fake::new(&[0, 0]);
    let plan = plan(&line, &chars("Hello world!"), &mut writers).unwrap();
    assert_eq!(plan.fates, vec![Fate::Keep, Fate::Regenerate]);
    assert_eq!(texts(&plan), vec!["world!"]);
    assert_eq!(plan.segments[0].style, 1);
    assert_eq!(plan.segments[0].target, Target::Replace(1));
    let starts = &plan.segments[0].starts;
    assert!(
        (starts[0] - 37.8).abs() < 1e-3,
        "没变的字留在原来的位置：{starts:?}"
    );
    assert!((starts[5] - 62.8).abs() < 1e-3, "{starts:?}");
    assert!((plan.delta - 5.0).abs() < 1e-3);
}

#[test]
fn a_new_character_next_to_an_object_that_is_not_its_leader_leaves_it_alone() {
    // 替换从“world”的第一个字开始：新字跟着“world”，前面的“Hello”挨着也不动
    let page = row(&[("Hello", 0.0), ("world", 0.0)]);
    let line = read(&page, 1);
    let mut writers = Fake::new(&[0, 0]);
    let plan = plan(&line, &chars("HelloWorld"), &mut writers).unwrap();
    assert_eq!(plan.fates, vec![Fate::Keep, Fate::Regenerate]);
    assert_eq!(texts(&plan), vec!["World"]);
    assert_eq!(plan.segments[0].target, Target::Replace(1));
}

#[test]
fn a_missing_character_is_cut_out_into_its_own_segment() {
    let page = row(&[("Hello", 0.0)]);
    let line = read(&page, 1);
    let mut writers = Fake::new(&[0]);
    let plan = plan(&line, &chars("Hel中lo"), &mut writers).unwrap();
    assert_eq!(plan.fates, vec![Fate::Regenerate]);
    assert_eq!(texts(&plan), vec!["Hel", "中", "lo"]);
    assert_eq!(plan.segments[0].target, Target::Replace(0));
    assert_eq!(plan.segments[1].target, Target::Above(0));
    assert_eq!(plan.segments[2].target, Target::Above(0));
    assert_eq!(
        plan.segments.iter().map(|s| s.writer).collect::<Vec<_>>(),
        vec![0, 1, 0]
    );
    assert!((plan.delta - 10.0).abs() < 1e-3, "{}", plan.delta);
    assert!((plan.segments[1].starts[0] - 25.0).abs() < 1e-3);
    assert!(
        (plan.segments[2].starts[0] - 35.0).abs() < 1e-3,
        "{:?}",
        plan.segments[2].starts
    );
    assert_eq!(plan.substituted, vec!['中']);
    assert_eq!(plan.first_substitute, Some((0, 1)));
    assert_eq!(plan.tier, 3);
    assert_eq!(plan.main_writer, Some((0, 1)));
    assert_eq!(
        plan.order,
        vec![Placed::Segment(0), Placed::Segment(1), Placed::Segment(2)]
    );
}

#[test]
fn spaces_do_not_make_a_segment_of_their_own() {
    // 中文对象里写进英文：英文用 0 号办法，中间的空格 0 号写得出，跟着后面的英文
    let page = row(&[("你好", 0.0)]);
    let line = read(&page, 1);
    let mut writers = Fake::new(&[1]);
    let plan = plan(&line, &chars("你好 world"), &mut writers).unwrap();
    assert_eq!(
        texts(&plan),
        vec![" world"],
        "空格跟着后面的新字，免得为它把前面没动的对象重新生成"
    );
    assert_eq!(plan.fates, vec![Fate::Keep]);
    // 英文对象里写进中文再接一个空格和英文：空格跟着后面的英文
    let page = row(&[("Hi", 0.0)]);
    let line = read(&page, 1);
    let mut writers = Fake::new(&[0]);
    let plan = super::plan(&line, &chars("Hi你好 there"), &mut writers).unwrap();
    assert_eq!(
        texts(&plan),
        vec!["你好", " there"],
        "“Hi”连不上新字，不重新生成"
    );
    assert_eq!(plan.fates, vec![Fate::Keep]);
}

#[test]
fn a_character_the_object_cannot_write_leaves_the_object_untouched() {
    // 英文对象后面接中文：中文只能另用一款字体写，和英文连不成一段，英文对象就不用重新生成
    let page = row(&[("Hello", 0.0)]);
    let line = read(&page, 1);
    let mut writers = Fake::new(&[0]);
    let plan = plan(&line, &chars("Hello中"), &mut writers).unwrap();
    assert_eq!(plan.fates, vec![Fate::Keep]);
    assert_eq!(texts(&plan), vec!["中"]);
    assert_eq!(plan.segments[0].target, Target::Above(0));
    assert!(
        (plan.segments[0].starts[0] - 35.0).abs() < 1e-3,
        "{:?}",
        plan.segments[0].starts
    );
    assert_eq!(plan.order, vec![Placed::Object(0), Placed::Segment(0)]);
    assert_eq!(plan.substituted, vec!['中']);
    // 前面也一样：行首插进中文，英文对象只平移
    let plan = super::plan(&line, &chars("中Hello"), &mut writers).unwrap();
    assert_eq!(plan.fates, vec![Fate::Shift]);
    assert_eq!(texts(&plan), vec!["中"]);
    assert_eq!(plan.segments[0].target, Target::Above(0));
    assert!((plan.delta - 10.0).abs() < 1e-3, "{}", plan.delta);
    assert_eq!(plan.order, vec![Placed::Segment(0), Placed::Object(0)]);
    // 空格跟着新字，不拖着英文对象一起重新生成
    let plan = super::plan(&line, &chars("Hello 中文"), &mut writers).unwrap();
    assert_eq!(plan.fates, vec![Fate::Keep]);
    assert_eq!(texts(&plan), vec![" 中文"]);
    // 能写的新字（英文）接在后面就和它连成一段
    let plan = super::plan(&line, &chars("Hello world"), &mut writers).unwrap();
    assert_eq!(plan.fates, vec![Fate::Regenerate]);
    assert_eq!(texts(&plan), vec!["Hello world"]);
    // 只插一个空格：空格是这个对象里真的字
    let plan = super::plan(&line, &chars("Hello "), &mut writers).unwrap();
    assert_eq!(plan.fates, vec![Fate::Regenerate]);
    assert_eq!(texts(&plan), vec!["Hello "]);
}

#[test]
fn the_object_gaps_stay_where_they_were() {
    // 两个对象之间的空格是补出来的，没变就还在原来的位置：右边的对象只平移，空隙不变
    let page = row(&[("one", 2.8), ("two", 2.8), ("three", 0.0)]);
    let line = read(&page, 1);
    let mut writers = Fake::new(&[0, 0, 0]);
    let plan = plan(&line, &chars("ones two three"), &mut writers).unwrap();
    assert_eq!(plan.fates, vec![Fate::Regenerate, Fate::Shift, Fate::Shift]);
    assert_eq!(texts(&plan), vec!["ones"]);
    assert!((plan.delta - 5.0).abs() < 1e-3, "{}", plan.delta);
}

#[test]
fn deleting_the_space_between_objects_pulls_the_right_one_over() {
    let page = row(&[("Hello", 2.8), ("world", 0.0)]);
    let line = read(&page, 1);
    let mut writers = Fake::new(&[0, 0]);
    let plan = plan(&line, &chars("Helloworld"), &mut writers).unwrap();
    assert_eq!(plan.fates, vec![Fate::Keep, Fate::Shift]);
    assert!(plan.segments.is_empty());
    assert!((plan.delta + 2.8).abs() < 1e-3, "{}", plan.delta);
}

#[test]
fn the_same_text_regenerates_the_clicked_object_only() {
    let page = row(&[("Hello", 2.8), ("world", 0.0)]);
    let line = read(&page, 2);
    let mut writers = Fake::new(&[0, 0]);
    let plan = plan(&line, &chars("Hello world"), &mut writers).unwrap();
    assert_eq!(plan.fates, vec![Fate::Keep, Fate::Regenerate]);
    assert_eq!(texts(&plan), vec!["world"]);
    assert!(plan.delta.abs() < 1e-3);
}

#[test]
fn characters_nobody_can_write_are_reported() {
    let page = row(&[("Hello", 0.0)]);
    let line = read(&page, 1);
    let mut writers = Fake::new(&[0]);
    writers.missing = vec!['𠮷'];
    assert_eq!(
        plan(&line, &chars("Hel𠮷lo"), &mut writers).unwrap_err(),
        vec!['𠮷']
    );
}

#[test]
fn only_touched_objects_are_asked_about_their_kept_characters() {
    let page = row(&[("aaa", 0.0), ("bbb", 0.0), ("ccc", 0.0)]);
    let line = read(&page, 2);
    let mut writers = Fake::new(&[0, 0, 0]);
    plan(&line, &chars("aaabXbccc"), &mut writers).unwrap();
    let styles: BTreeSet<usize> = writers.prepared.iter().map(|r| r.0).collect();
    assert_eq!(styles, BTreeSet::from([1]), "{:?}", writers.prepared);
    assert_eq!(writers.prepared.len(), 3, "b、X、b：{:?}", writers.prepared);
}

#[test]
fn right_to_left_text_is_not_edited_as_a_line() {
    // 中间的对象是希伯来文：点它，整行改不了；点两边的，范围缩到它们自己
    let page = row(&[("abc", 0.0), ("שלום", 0.0), ("def", 0.0)]);
    let middle = read(&page, 2);
    assert!(
        middle
            .blocked
            .as_deref()
            .is_some_and(|r| r.contains("从右往左")),
        "{:?}",
        middle.blocked
    );
    let left = read(&page, 1);
    assert_eq!(left.blocked, None);
    assert_eq!(left.text(), "abc", "范围缩到希伯来文的左边");
    let right = read(&page, 3);
    assert_eq!(right.blocked, None);
    assert_eq!(right.text(), "def");
    assert!(!left.rewrite_whole && !middle.rewrite_whole);
}

#[test]
fn right_to_left_object_is_rewritten_whole_when_it_is_edited_alone() {
    // 只改这一个对象：原来整个对象重写的办法，一个字也不留（不按字拆）
    let page = row(&[("abc", 0.0), ("שלום", 0.0)]);
    let one = read_with(&page, 2, true);
    assert_eq!(one.blocked, None);
    assert!(one.rewrite_whole);
    assert!(!read_with(&page, 1, true).rewrite_whole);
    let mut writers = Fake::new(&[0]);
    let plan = plan(&one, &chars("שלום!"), &mut writers).unwrap();
    assert_eq!(plan.fates, vec![Fate::Regenerate]);
    let written: String = plan.segments.iter().flat_map(|s| s.text.iter()).collect();
    assert_eq!(written, "שלום!");
}

/// 按 `align` 把读出来的一行改成 `new`。
fn planned(line: &LineRead, align: Align, new: &str) -> Plan {
    let mut line = line.clone();
    line.align = align;
    let mut writers = Fake::new(&vec![0; line.objects.len()]);
    plan(&line, &chars(new), &mut writers).unwrap()
}

/// 重新生成的各段的字的起点，从左到右连起来。
fn all_starts(plan: &Plan) -> Vec<f32> {
    plan.segments
        .iter()
        .flat_map(|s| s.starts.iter().copied())
        .collect()
}

#[track_caller]
fn assert_close(actual: f32, expected: f32, what: &str) {
    assert!(
        (actual - expected).abs() < 1e-3,
        "{what}：{actual} 不是 {expected}"
    );
}

/// 三种对齐下的起点、`lead`、`delta`、`order`。靠左时 `lead` 是 0，和原来一样。
#[test]
fn width_changes_are_split_by_alignment() {
    // 一个对象，从 10 到 40，每个字宽 5
    let page = row(&[("abcdef", 0.0)]);
    let line = read(&page, 1);
    assert_eq!(line.align, Align::Start, "read_line 只填默认值");
    // （新字，靠左时各个字的起点，新旧宽度差）：同宽、变长、纯删除、纯插入、整行换掉
    let cases: [(&str, &[f32], f32); 5] = [
        ("abXdef", &[10.0, 15.0, 20.0, 25.0, 30.0, 35.0], 0.0),
        ("abXYdef", &[10.0, 15.0, 20.0, 25.0, 30.0, 35.0, 40.0], 5.0),
        ("abef", &[10.0, 15.0, 20.0, 25.0], -10.0),
        ("abcXdef", &[10.0, 15.0, 20.0, 25.0, 30.0, 35.0, 40.0], 5.0),
        ("xy", &[10.0, 15.0], -20.0),
    ];
    for (new, at_start, change) in cases {
        for (align, share) in [(Align::Start, 0.0), (Align::Center, 0.5), (Align::End, 1.0)] {
            let what = format!("{new} {align:?}");
            let plan = planned(&line, align, new);
            let lead = -share * change;
            assert_close(plan.lead, lead, &what);
            assert_close(plan.delta, change + lead, &what);
            let starts = all_starts(&plan);
            assert_eq!(starts.len(), at_start.len(), "{what}：{starts:?}");
            for (got, want) in starts.iter().zip(at_start) {
                assert_close(*got, want + lead, &what);
            }
            assert_eq!(plan.order, vec![Placed::Segment(0)], "{what}");
        }
    }
    // 靠右时右端不动，居中时中间不动
    let plan = planned(&line, Align::End, "xy");
    assert_close(*all_starts(&plan).last().unwrap() + 5.0, 40.0, "右端");
    let plan = planned(&line, Align::Center, "xy");
    let starts = all_starts(&plan);
    assert_close((starts[0] + starts[1] + 5.0) / 2.0, 25.0, "中间");
}

/// 一行里几个对象：前面没碰到的平移 `lead`，后面的平移 `delta`，顺序按平移后的位置排。
#[test]
fn objects_on_both_sides_move_according_to_alignment() {
    let page = row(&[("ab", 0.0), ("cd", 0.0), ("ef", 0.0)]);
    let line = read(&page, 2);
    // 中间的对象里插进 XYZ，宽出 15
    for (align, lead, delta) in [
        (Align::Start, 0.0, 15.0),
        (Align::Center, -7.5, 7.5),
        (Align::End, -15.0, 0.0),
    ] {
        let what = format!("{align:?}");
        let plan = planned(&line, align, "abcXYZdef");
        assert_eq!(
            plan.fates,
            vec![Fate::Keep, Fate::Regenerate, Fate::Shift],
            "{what}"
        );
        assert_close(plan.lead, lead, &what);
        assert_close(plan.delta, delta, &what);
        assert_close(plan.segments[0].starts[0], 20.0 + lead, &what);
        assert_eq!(
            plan.order,
            vec![Placed::Object(0), Placed::Segment(0), Placed::Object(2)],
            "{what}"
        );
    }
}

/// 栏位框：可见的字（从 `left` 到 `right`）两边各空出 `before`、`after`。
fn column(left: f32, right: f32, before: f32, after: f32) -> Option<ColumnBox> {
    Some(ColumnBox {
        left: left - before,
        right: right + after,
        height: 12.0,
    })
}

#[test]
fn alignment_is_judged_by_the_room_left_in_the_column_box() {
    // 字号 10，前面两个补位的空格宽 5.6，看得见的 “419.42” 从 55.6 到 88.1
    let page = row(&[("  419.42", 0.0)]);
    let mut line = read(&page, 1);
    for c in &mut line.chars {
        c.start += 40.0;
        c.end += 40.0;
    }
    let (left, right) = (55.6, 88.1);
    for (before, after, expected) in [
        (40.0, 0.4, Align::End),
        // 左边空得不多，可还是比右边多出不少
        (3.0, 0.4, Align::End),
        (0.2, 30.0, Align::Start),
        // 靠左的长文字放不下、右边被剪掉一点
        (0.2, -3.0, Align::Start),
        // 超出框太多
        (20.0, -6.0, Align::Start),
        (-6.0, 0.4, Align::Start),
        (20.0, 20.5, Align::Center),
        (20.0, 22.0, Align::Start),
        // 两边空得太少
        (4.0, 4.0, Align::Start),
        (2.4, 2.4, Align::Start),
        (30.0, 3.0, Align::Start),
    ] {
        let found = align_in(&line, &[column(left, right, before, after)]);
        assert_eq!(found, expected, "左 {before} 右 {after}");
    }
}

#[test]
fn alignment_needs_one_single_line_box_for_every_object() {
    let page = row(&[("abc", 0.0), ("def", 0.0)]);
    let line = read(&page, 1);
    let shared = column(10.0, 40.0, 30.0, 0.4);
    assert_eq!(align_in(&line, &[shared, shared]), Align::End);
    let narrower = column(10.0, 40.0, 30.0, 0.5);
    assert_eq!(align_in(&line, &[shared, narrower]), Align::Start, "两个框");
    assert_eq!(align_in(&line, &[shared, None]), Align::Start, "缺框");
    assert_eq!(align_in(&line, &[shared]), Align::Start, "个数对不上");
    // 整页、整块的剪切不是栏位框
    let tall = shared.map(|b| ColumnBox { height: 31.0, ..b });
    assert_eq!(align_in(&line, &[tall, tall]), Align::Start);
    // 斜的、竖的、整个重写的不认
    let mut vertical = line.clone();
    vertical.dir = (0.0, 1.0);
    assert_eq!(align_in(&vertical, &[shared, shared]), Align::Start);
    let mut whole = line.clone();
    whole.rewrite_whole = true;
    assert_eq!(align_in(&whole, &[shared, shared]), Align::Start);
    // 一个看得见的字都没有
    let mut blank = line.clone();
    for c in &mut blank.chars {
        c.ch = ' ';
    }
    assert_eq!(align_in(&blank, &[shared, shared]), Align::Start);
}

// ---- 没有栏位框时按别的行认对齐 ----

/// 一行字怎么放：左端、右端或中点在哪。
enum At {
    Left(f32),
    Right(f32),
    Center(f32),
}

/// 按行铺字的页面：（怎么放，基线 y，字号，文字），对象编号照先后从 1 起。
fn page_of(rows: &[(At, f32, f32, &str)]) -> PageText {
    let mut ts = Typesetter::new(600.0, 800.0);
    let font = ts.font("Arial");
    for (at, y, size, text) in rows {
        match *at {
            At::Left(x) => ts.text(x, *y, *size, font, text),
            At::Right(x) => ts.text_right(x, *y, *size, font, text),
            At::Center(x) => ts.text_centered(x, *y, *size, font, text),
        };
    }
    ts.finish()
}

fn peers_say(page: &PageText, handle: usize) -> Align {
    let layout = analyze(page, &LayoutParams::default());
    align_by_peers(
        page,
        &layout,
        &read_line(page, &layout, handle, false, &|_| None),
    )
}

#[test]
fn peers_that_share_only_the_right_end_make_a_line_right_aligned() {
    use At::{Left, Right};
    // 两行的一栏：右端一样、左端不同
    let page = page_of(&[
        (Right(300.0), 700.0, SIZE, "419.42"),
        (Right(300.0), 682.0, SIZE, "3,264.20"),
    ]);
    assert_eq!(peers_say(&page, 1), Align::End);
    assert_eq!(peers_say(&page, 2), Align::End);
    // 只有左端一样：靠左
    let page = page_of(&[
        (Left(200.0), 700.0, SIZE, "419.42"),
        (Left(200.0), 682.0, SIZE, "3,264.20"),
    ]);
    assert_eq!(peers_say(&page, 1), Align::Start);
    // 两端都一样（一样宽）：不记票；只剩它一个同伴就认不出来
    let page = page_of(&[
        (Right(300.0), 700.0, SIZE, "111.11"),
        (Right(300.0), 682.0, SIZE, "222.22"),
    ]);
    assert_eq!(peers_say(&page, 1), Align::Start);
    // 一样宽的那一行不抵票
    let page = page_of(&[
        (Right(300.0), 700.0, SIZE, "111.11"),
        (Right(300.0), 682.0, SIZE, "222.22"),
        (Right(300.0), 664.0, SIZE, "3.00"),
    ]);
    assert_eq!(peers_say(&page, 1), Align::End);
}

#[test]
fn end_votes_must_outnumber_start_votes() {
    use At::{Left, Right};
    // “100.00” 从 267.5 到 300
    let target = (Right(300.0), 700.0, SIZE, "100.00");
    let right = (Right(300.0), 682.0, SIZE, "7.00");
    let left = (Left(267.5), 664.0, SIZE, "1,000,000.00");
    let page = page_of(&[target, right, left]);
    assert_eq!(peers_say(&page, 1), Align::Start, "一票对一票");
    let page = page_of(&[
        (Right(300.0), 700.0, SIZE, "100.00"),
        (Right(300.0), 682.0, SIZE, "7.00"),
        (Left(267.5), 664.0, SIZE, "1,000,000.00"),
        (Right(300.0), 646.0, SIZE, "12,345.00"),
    ]);
    assert_eq!(peers_say(&page, 1), Align::End, "两票对一票");
    // 左端、右端差 0.15 pt 算一样，差 0.3 pt 不算（10 号字的容差是 0.2 pt）
    for (off, expected) in [(0.15, Align::End), (0.3, Align::Start)] {
        let page = page_of(&[
            (Right(300.0), 700.0, SIZE, "100.00"),
            (Right(300.0 + off), 682.0, SIZE, "7.00"),
        ]);
        assert_eq!(peers_say(&page, 1), expected, "差 {off}");
    }
}

#[test]
fn centered_takes_two_peers_with_the_same_middle_and_nothing_else() {
    use At::{Center, Left};
    let page = page_of(&[
        (Center(300.0), 700.0, SIZE, "12.00"),
        (Center(300.0), 682.0, SIZE, "1,234.00"),
        (Center(300.0), 664.0, SIZE, "5.00"),
    ]);
    // “12.00” 和另外两行中点一样、两端都不一样
    assert_eq!(peers_say(&page, 1), Align::Center);
    let page = page_of(&[
        (Center(300.0), 700.0, SIZE, "12.00"),
        (Center(300.0), 682.0, SIZE, "1,234.00"),
    ]);
    assert_eq!(peers_say(&page, 1), Align::Start, "只有一票");
    // “12.00” 从 286.5 开始：有一行左端一样就不认居中
    let page = page_of(&[
        (Center(300.0), 700.0, SIZE, "12.00"),
        (Center(300.0), 682.0, SIZE, "1,234.00"),
        (Center(300.0), 664.0, SIZE, "5.00"),
        (Left(286.5), 646.0, SIZE, "abc"),
    ]);
    assert_eq!(peers_say(&page, 1), Align::Start);
}

#[test]
fn only_level_visible_lines_of_the_same_size_on_other_rows_nearby_count() {
    use At::Right;
    let target = |peer_y: f32, peer_size: f32, opts: TextOpts| {
        let mut ts = Typesetter::new(600.0, 800.0);
        let font = ts.font("Arial");
        ts.text_right(300.0, 400.0, SIZE, font, "419.42");
        let width = text_width("3,264.20", peer_size);
        ts.text_opts(300.0 - width, peer_y, peer_size, font, "3,264.20", opts);
        let page = ts.finish();
        peers_say(&page, 1)
    };
    let plain = TextOpts::default();
    assert_eq!(target(418.0, SIZE, plain), Align::End, "上一行");
    assert_eq!(target(418.0, 10.05, plain), Align::End, "字号差 0.5%");
    assert_eq!(target(418.0, 10.2, plain), Align::Start, "字号差 2%");
    // 同一排（差 0.4 个字号）的不算，差 0.6 个字号算另一排
    assert_eq!(target(404.0, SIZE, plain), Align::Start, "同一排");
    assert_eq!(target(406.0, SIZE, plain), Align::End, "另一排");
    // 同伴最远 20 个字号
    assert_eq!(target(590.0, SIZE, plain), Align::End, "19 个字号");
    assert_eq!(target(610.0, SIZE, plain), Align::Start, "21 个字号");
    // 斜的（半度：排版分析还当水平的一行）、看不见的不算
    let tilted = TextOpts {
        angle_deg: 0.5,
        ..plain
    };
    assert_eq!(target(418.0, SIZE, tilted), Align::Start, "斜的");
    let hidden = TextOpts {
        invisible: true,
        ..plain
    };
    assert_eq!(target(418.0, SIZE, hidden), Align::Start, "看不见的");
    // 对照：不带上面任何一样
    let page = page_of(&[
        (Right(300.0), 400.0, SIZE, "419.42"),
        (Right(300.0), 418.0, SIZE, "3,264.20"),
    ]);
    assert_eq!(peers_say(&page, 1), Align::End);
}

/// 两端对齐、首行缩进的段落：别的行右端都顶到栏边，和首行“只有右端一样”。长的行不当靠右的依据。
#[test]
fn an_indented_first_line_of_justified_text_stays_left_aligned() {
    // 每行 20 个两位数：比栏宽短一点，拉开的词距很小
    let body = ["12"; 20].join(" ");
    let body = body.as_str();
    let mut ts = Typesetter::new(600.0, 800.0);
    let font = ts.font("Arial");
    ts.text_justified(120.0, 400.0, 700.0, SIZE, font, body);
    for row in 1..4 {
        ts.text_justified(100.0, 400.0, 700.0 - 16.0 * row as f32, SIZE, font, body);
    }
    let page = ts.finish();
    for handle in 1..=4 {
        assert_eq!(peers_say(&page, handle), Align::Start, "第 {handle} 行");
    }
    // 只改一行末尾那一小段（属性面板里改一个对象）：整行的同伴太长，一样不认
    let mut ts = Typesetter::new(600.0, 800.0);
    let font = ts.font("Arial");
    ts.text(
        100.0,
        700.0,
        SIZE,
        font,
        "abcdefghij abcdefghij abcdefghij ",
    );
    let lead = text_width("abcdefghij abcdefghij abcdefghij ", SIZE);
    ts.text(100.0 + lead, 700.0, SIZE, font, "12345");
    let end = 100.0 + lead + text_width("12345", SIZE);
    let shorter = ["12"; 12].join(" ");
    ts.text_justified(100.0, end, 684.0, SIZE, font, &shorter);
    let page = ts.finish();
    let layout = analyze(&page, &LayoutParams::default());
    let read = read_line(&page, &layout, 2, true, &|_| None);
    assert_eq!(read.text(), "12345");
    assert_eq!(align_by_peers(&page, &layout, &read), Align::Start);
}

/// 靠右只认数值：这一段或者右端对得上的行里要有数字（纯文字的行右端碰巧一样的不算）。
#[test]
fn right_alignment_needs_a_number_somewhere() {
    use At::Right;
    let page = page_of(&[
        (Right(300.0), 700.0, SIZE, "甲方代表"),
        (Right(300.0), 682.0, SIZE, "乙方"),
    ]);
    assert_eq!(peers_say(&page, 1), Align::Start);
    // 表头靠右、下面是数值
    let page = page_of(&[
        (Right(300.0), 700.0, SIZE, "金额"),
        (Right(300.0), 682.0, SIZE, "419.42"),
    ]);
    assert_eq!(peers_say(&page, 1), Align::End);
    assert_eq!(peers_say(&page, 2), Align::End);
}

#[test]
fn an_object_with_no_box_at_all_is_left_to_its_peers() {
    let page = row(&[("abc", 0.0), ("def", 0.0)]);
    let line = read(&page, 1);
    let shared = column(10.0, 40.0, 30.0, 0.4);
    let tall = shared.map(|b| ColumnBox { height: 31.0, ..b });
    assert!(has_no_column(&line, &[None, None]));
    assert!(has_no_column(&line, &[tall, None]), "整页的剪切不是栏位框");
    assert!(!has_no_column(&line, &[shared, None]), "有的有框");
    assert!(!has_no_column(&line, &[shared, shared]));
}
