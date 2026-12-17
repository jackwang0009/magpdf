//! 位置的各种写法：`1 Tf` 加矩阵缩放、斜体、旋转 90/180/270 度、页面 `/Rotate`、标准字体（Times、Courier、Helvetica）、
//! 简单编码的 TrueType。每一种都是三个词一行（一个词一个对象）：改中间一个词，后面的对象沿**它们自己的基线方向**平移，
//! 矩阵里别的数不变。

use super::support::*;
use crate::edit::{ObjectId, Session};
use pdfium_sys::Matrix;

/// 一种写法：字号乘缩放是 10（Courier 每个字 6 pt），文字沿 `dir` 走，`shear` 是斜体的剪切。
#[derive(Clone, Copy)]
struct Style {
    /// 内容流里的 `Tf` 字号
    tf: f32,
    /// 文字矩阵的缩放（页面上的字号 = `tf` × `scale`）
    scale: f32,
    dir: (f32, f32),
    shear: f32,
}

impl Style {
    const PLAIN: Self = Self {
        tf: 10.0,
        scale: 1.0,
        dir: (1.0, 0.0),
        shear: 0.0,
    };

    fn facing(dir: (f32, f32)) -> Self {
        Self { dir, ..Self::PLAIN }
    }

    /// 文字矩阵，基线起点 `(x, y)`。
    fn tm(&self, x: f32, y: f32) -> String {
        let (dx, dy) = self.dir;
        let s = self.scale;
        // 横排时 c = 剪切；竖排时按“先剪切再旋转”：c = -dy·s + shear·dx·s
        let c = -dy * s + self.shear * dx * s;
        let d = dx * s + self.shear * dy * s;
        format!("{} {} {} {} {x} {y}", dx * s, dy * s, c, d)
    }

    /// 几个词沿 `dir` 排开，词之间隔一个字宽（6）：起点 `origin`。
    fn stream(&self, origin: (f32, f32), words: &[&str]) -> String {
        let mut out = String::new();
        let mut offset = 0.0;
        for word in words {
            let x = origin.0 + self.dir.0 * offset;
            let y = origin.1 + self.dir.1 * offset;
            out.push_str(&format!(
                "BT /F1 {} Tf {} Tm ({word}) Tj ET ",
                self.tf,
                self.tm(x, y)
            ));
            offset += 6.0 * (word.len() as f32 + 1.0);
        }
        out
    }
}

/// 一种排法：字的写法、起点、页面的 `/Rotate`。
struct Variant {
    label: &'static str,
    style: Style,
    origin: (f32, f32),
    rotate: i32,
}

impl Variant {
    fn pdf(&self, words: &[&str]) -> Vec<u8> {
        raw_pdf(
            300.0,
            300.0,
            self.rotate,
            &self.style.stream(self.origin, words),
            &[COURIER],
        )
    }

    fn dir(&self) -> (f32, f32) {
        self.style.dir
    }
}

#[track_caller]
fn close(actual: f32, expected: f32, what: &str) {
    assert!(
        (actual - expected).abs() < 0.02,
        "{what}：{actual} 不是 {expected}"
    );
}

#[track_caller]
fn same_shape(a: Matrix, b: Matrix, what: &str) {
    close(a.a, b.a, &format!("{what} a"));
    close(a.b, b.b, &format!("{what} b"));
    close(a.c, b.c, &format!("{what} c"));
    close(a.d, b.d, &format!("{what} d"));
}

fn three(session: &mut Session<'_>) -> [ObjectId; 3] {
    let ids = text_ids(session);
    assert_eq!(ids.len(), 3, "{ids:?}");
    [ids[0], ids[1], ids[2]]
}

/// 改中间的词、变长 4 个字：前面的对象不动，改的这个起点不动，后面的对象沿基线方向平移 4 × 6；撤销之后一切如旧。
#[track_caller]
fn middle_word_edit(v: &Variant) {
    let (label, dir) = (v.label, v.dir());
    let oracle = v.pdf(&["Hello", "Wonderful", "Foo"]);
    with_pdf(v.pdf(&["Hello", "World", "Foo"]), |lib, session| {
        let [a, b, c] = three(session);
        assert_eq!(line(session, b).text, "Hello World Foo", "{label}");
        assert_eq!(line(session, b).ids, [a, b, c], "{label}");
        settle(session);
        let snapshot = Snapshot::take(session);
        let (ma, mb, mc) = (
            matrix_of(session, a),
            matrix_of(session, b),
            matrix_of(session, c),
        );
        let outcome = edit_line(session, b, "Hello Wonderful Foo");
        assert_eq!(outcome.ids, [a, b, c], "{label}");
        assert_eq!((outcome.tier, outcome.font_replaced), (1, false), "{label}");
        assert_eq!(
            object_texts(session),
            [
                (a, "Hello".to_owned()),
                (b, "Wonderful".to_owned()),
                (c, "Foo".to_owned())
            ],
            "{label}"
        );
        assert_eq!(matrix_of(session, a), ma, "{label}：前面的对象没动");
        let nb = matrix_of(session, b);
        close(nb.e, mb.e, &format!("{label} 改的对象起点 e"));
        close(nb.f, mb.f, &format!("{label} 改的对象起点 f"));
        same_shape(nb, mb, &format!("{label} 改的对象"));
        let nc = matrix_of(session, c);
        close(nc.e, mc.e + 24.0 * dir.0, &format!("{label} 后面的对象 e"));
        close(nc.f, mc.f + 24.0 * dir.1, &format!("{label} 后面的对象 f"));
        same_shape(nc, mc, &format!("{label} 后面的对象"));
        assert_eq!(line(session, a).text, "Hello Wonderful Foo", "{label}");
        assert_saved_line_like(
            lib,
            session,
            "Hello Wonderful Foo",
            &["Wonderful"],
            Some(&oracle),
        );
        session.undo().unwrap();
        snapshot.assert_same(session, &format!("{label}：撤销之后"), false);
    });
}

/// 在行首打两个字加空格：第一个对象重新生成（起点不动），后面的都右移 3 个字宽。
#[track_caller]
fn start_edit(v: &Variant) {
    let (label, dir) = (v.label, v.dir());
    with_pdf(v.pdf(&["Hello", "World", "Foo"]), |_, session| {
        let [a, b, c] = three(session);
        let (ma, mb, mc) = (
            matrix_of(session, a),
            matrix_of(session, b),
            matrix_of(session, c),
        );
        let outcome = edit_line(session, a, "Oh Hello World Foo");
        assert_eq!(outcome.ids, [a, b, c], "{label}");
        assert_eq!(session.text_info(a).unwrap().text, "Oh Hello", "{label}");
        let na = matrix_of(session, a);
        close(na.e, ma.e, &format!("{label} 第一个对象起点 e"));
        close(na.f, ma.f, &format!("{label} 第一个对象起点 f"));
        let (nb, nc) = (matrix_of(session, b), matrix_of(session, c));
        close(nb.e, mb.e + 18.0 * dir.0, &format!("{label} 第二个对象 e"));
        close(nb.f, mb.f + 18.0 * dir.1, &format!("{label} 第二个对象 f"));
        close(nc.e, mc.e + 18.0 * dir.0, &format!("{label} 第三个对象 e"));
        close(nc.f, mc.f + 18.0 * dir.1, &format!("{label} 第三个对象 f"));
        assert_eq!(line(session, a).text, "Oh Hello World Foo", "{label}");
    });
}

fn variants() -> Vec<Variant> {
    let scaled = Style {
        tf: 1.0,
        scale: 10.0,
        ..Style::PLAIN
    };
    let italic = Style {
        shear: 0.3,
        ..Style::PLAIN
    };
    let v = |label, style, origin, rotate| Variant {
        label,
        style,
        origin,
        rotate,
    };
    vec![
        v("横排", Style::PLAIN, (20.0, 150.0), 0),
        v("1 Tf 加矩阵缩放", scaled, (20.0, 150.0), 0),
        v("斜体（矩阵剪切）", italic, (20.0, 150.0), 0),
        v("90 度（向上）", Style::facing((0.0, 1.0)), (150.0, 20.0), 0),
        v(
            "180 度（向左）",
            Style::facing((-1.0, 0.0)),
            (250.0, 150.0),
            0,
        ),
        v(
            "270 度（向下）",
            Style::facing((0.0, -1.0)),
            (150.0, 250.0),
            0,
        ),
        v("页面 /Rotate 90", Style::PLAIN, (20.0, 150.0), 90),
        v("页面 /Rotate 180", Style::PLAIN, (20.0, 150.0), 180),
        v(
            "页面 /Rotate 270，文字转 90 度",
            Style::facing((0.0, 1.0)),
            (150.0, 20.0),
            270,
        ),
    ]
}

#[test]
fn editing_the_middle_word_in_every_geometry() {
    for v in variants() {
        middle_word_edit(&v);
    }
}

#[test]
fn typing_at_the_start_in_every_geometry() {
    for v in variants() {
        start_edit(&v);
    }
}
