//! 解散组件（《接口协议》6.5 `comp.dissolve`，用户手册 9.7）：每种组件解散前后画面逐像素一样；撤销、重做、存盘重开；
//! 拆不开的只去掉标记；几页一起是一步；锁定、只能叠加内容的页拦下；做到一半失败整条撤回。

use magpdf_ipc::messages::{LineDash, ShapeKind};
use pdfium_sys::{Bitmap, Document, Library, ObjectKind, Rect, RenderOptions};

use super::Dissolved;
use crate::component::{CheckboxOptions, ComponentKind, ComponentSpec, OwnedValue};
use crate::edit::{EditError, ObjectId, ObjectSummary, Paint, Session, ShapeSpec};

// ---- 小工具 ----

fn with_lib(f: impl FnOnce(&Library)) {
    let _guard = crate::pdfium_lock::lock();
    let lib = Library::init().unwrap();
    f(&lib);
}

fn blank(lib: &Library) -> Session<'_> {
    let mut session = Session::create(lib).unwrap();
    session.add_blank_page(595.0, 842.0).unwrap();
    session
}

fn open(lib: &Library, bytes: Vec<u8>) -> Session<'_> {
    Session::from_document(lib, Document::load_bytes(lib, bytes, None).unwrap())
}

fn objects(session: &mut Session<'_>, page: usize) -> Vec<ObjectSummary> {
    session.objects(page).unwrap()
}

fn ids(session: &mut Session<'_>, page: usize) -> Vec<ObjectId> {
    objects(session, page).iter().map(|o| o.id).collect()
}

fn shown(session: &Session<'_>, page: usize) -> Bitmap {
    let page = session.document().load_page(page).unwrap();
    page.render(RenderOptions::dpi(200.0)).unwrap()
}

/// 两张渲染逐像素一样；不一样时说出有几个像素不同。
#[track_caller]
fn assert_same_pixels(after: &Bitmap, before: &Bitmap, what: &str) {
    assert_eq!(
        (after.width(), after.height()),
        (before.width(), before.height()),
        "{what}"
    );
    let differing = after
        .bgra()
        .chunks(4)
        .zip(before.bgra().chunks(4))
        .filter(|(a, b)| a != b)
        .count();
    assert_eq!(differing, 0, "{what}：有 {differing} 个像素不一样");
}

/// 只有组件原来外框 `frame` 边上的那一圈像素可以不一样：露出框外、又离框边不到 2 个像素（200 dpi、页高 842 pt）。
#[track_caller]
fn assert_only_edges_differ(after: &Bitmap, before: &Bitmap, frame: Rect, what: &str) {
    assert_eq!(
        (after.width(), after.height()),
        (before.width(), before.height()),
        "{what}"
    );
    let scale = 200.0 / 72.0;
    let (left, right) = (frame.left * scale, frame.right * scale);
    let (top, bottom) = ((842.0 - frame.top) * scale, (842.0 - frame.bottom) * scale);
    let width = after.width() as usize;
    let pixels = after.bgra().chunks(4).zip(before.bgra().chunks(4));
    for (index, (a, b)) in pixels.enumerate() {
        if a != b {
            let (x, y) = ((index % width) as f32, (index / width) as f32);
            // 这个像素最远伸到框外多少；整个在框里的是负数
            let outside = (left - x)
                .max(x + 1.0 - right)
                .max(top - y)
                .max(y + 1.0 - bottom);
            assert!(
                outside > 0.0 && outside < 2.0,
                "{what}：像素 ({x}, {y}) 不一样，它不在框边上（{outside}），框是 {frame:?}"
            );
        }
    }
}

fn page_text(session: &Session<'_>, page: usize) -> String {
    let page = session.document().load_page(page).unwrap();
    let text = page.text().unwrap();
    (0..text.char_count())
        .filter_map(|i| text.unicode(i).and_then(char::from_u32))
        .filter(|c| !c.is_whitespace())
        .collect()
}

fn kinds_of_objects(session: &Session<'_>, page: usize) -> Vec<ObjectKind> {
    let page = session.document().load_page(page).unwrap();
    page.objects().map(|object| object.kind()).collect()
}

fn components(session: &mut Session<'_>, page: usize) -> usize {
    objects(session, page)
        .iter()
        .filter(|o| o.component.is_some())
        .count()
}

fn last_label(session: &Session<'_>) -> String {
    let history = session.history();
    history.entries[history.applied - 1].label.clone()
}

fn spec(kind: ComponentKind) -> ComponentSpec {
    let base = ComponentSpec {
        kind,
        content: kind.default_content(),
        size: kind.default_size(),
        ec_level: None,
        color: None,
        border: None,
        date_format: None,
        checkbox: None,
        extra: Default::default(),
    };
    let extra = |key: &str, value: &str| {
        [(key.to_owned(), OwnedValue::Str(value.to_owned()))]
            .into_iter()
            .collect()
    };
    match kind {
        ComponentKind::Date => ComponentSpec {
            date_format: Some("YYYY-MM-DD".to_owned()),
            content: "2026-05-06".to_owned(),
            ..base
        },
        ComponentKind::Checkbox => ComponentSpec {
            color: Some("#000000".to_owned()),
            checkbox: Some(CheckboxOptions {
                state: "check".to_owned(),
                ..CheckboxOptions::default()
            }),
            content: "已核对".to_owned(),
            ..base
        },
        ComponentKind::Qr => ComponentSpec {
            ec_level: Some("M".to_owned()),
            content: "https://example.com/提单".to_owned(),
            ..base
        },
        ComponentKind::TextStamp => ComponentSpec {
            color: Some("#c62828".to_owned()),
            border: Some("double".to_owned()),
            content: "电放 TELEX RELEASE".to_owned(),
            ..base
        },
        ComponentKind::Serial => ComponentSpec {
            content: "C/NO. {n}/{N}".to_owned(),
            ..base
        },
        ComponentKind::Text => ComponentSpec {
            content: "第一行 Line 1\n第二行 AV To".to_owned(),
            ..base
        },
        // 货代组件带上条码，Form 里有路径也有字
        ComponentKind::Container => ComponentSpec {
            extra: extra("barcode", "code128"),
            ..base
        },
        ComponentKind::BlNo => ComponentSpec {
            extra: extra("barcode", "qr"),
            ..base
        },
        _ => base,
    }
}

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

/// 外框贴着字排的组件：框有多大由字体决定。
fn hugs_its_text(kind: ComponentKind) -> bool {
    matches!(
        kind,
        ComponentKind::Text
            | ComponentKind::Checkbox
            | ComponentKind::Container
            | ComponentKind::BlNo
            | ComponentKind::Awb
            | ComponentKind::AmountWords
            | ComponentKind::Serial
    )
}

fn rectangle(x: f32, y: f32) -> ShapeSpec {
    ShapeSpec {
        kind: ShapeKind::Rect,
        from: (x, y),
        to: (x + 30.0, y + 20.0),
        radius: 0.0,
        fill: Some(Paint::Rgb([200, 120, 0])),
        stroke: None,
        line_width: 1.0,
        dash: LineDash::Solid,
        opacity: 1.0,
    }
}

fn dissolve(session: &mut Session<'_>, ids: &[ObjectId]) -> Dissolved {
    session.dissolve(ids).unwrap().0
}

// ---- 每种组件 ----

#[test]
fn every_kind_of_component_dissolves_into_the_same_picture_and_comes_back_with_undo() {
    with_lib(|lib| {
        for kind in KINDS {
            let what = format!("{kind:?}");
            let mut session = blank(lib);
            // 垫一个别的对象，看层级和别的对象不受影响
            session.insert_shape(0, &rectangle(20.0, 20.0)).unwrap();
            let wanted = spec(kind);
            let (id, _) = session.place_component(0, &wanted, (60.0, 600.0)).unwrap();
            session.set_meta(&[id], Some("甲组件"), None).unwrap();
            // 读回来的参数带着默认值
            let wanted = session.component(id).unwrap();
            let original = ids(&mut session, 0);
            let before = shown(&session, 0);
            let text = page_text(&session, 0);
            let kinds_before = kinds_of_objects(&session, 0);
            let version = session.version();
            // 组件原来占的框（垫底的方块上面那一个）
            let frame = {
                let page = session.document().load_page(0).unwrap();
                page.object(1).and_then(|object| object.bounds()).unwrap()
            };

            let (done, change) = session.dissolve(&[id]).unwrap();
            // 文字章整个按正片叠底画，拆开后字形对齐的像素会差出大半个像素（见解散模块的说明），留成内容组
            let kept = u32::from(kind == ComponentKind::TextStamp);
            assert_eq!((done.dissolved, done.kept_whole), (1, kept), "{what}");
            if kept == 1 {
                assert_eq!(done.ids, [id], "{what}");
                assert_eq!(kinds_of_objects(&session, 0)[1], ObjectKind::Form, "{what}");
            }
            assert_eq!(change.version, version + 1, "{what}");
            assert_eq!(last_label(&session), "解散组件", "{what}");
            assert_eq!(components(&mut session, 0), 0, "{what}");
            let after = objects(&mut session, 0);
            let made: Vec<_> = after.iter().filter(|o| done.ids.contains(&o.id)).collect();
            assert_eq!(made.len(), done.ids.len(), "{what}");
            assert_eq!(after.len(), 1 + done.ids.len(), "{what}");
            // 从下到上，接在垫底的方块上面
            assert_eq!(
                done.ids,
                after[1..].iter().map(|o| o.id).collect::<Vec<_>>(),
                "{what}"
            );
            if made.len() > 1 {
                let group = made[0].groups.first().expect("编成一组").clone();
                assert_eq!(group.name.as_deref(), Some("甲组件"), "{what}");
                assert!(
                    made.iter().all(|o| o.groups == [group.clone()]),
                    "{what}：{made:?}"
                );
            } else {
                assert!(made[0].groups.is_empty(), "{what}");
                assert_eq!(made[0].name.as_deref(), Some("甲组件"), "{what}");
            }
            // 逐像素一样。外框贴着字排的几种例外：画字时边上的一列、底下的一行像素可能超出了框，做成组件时被裁掉了；
            // 拆出来以后没有这层框，这几十个像素就露出来。字的位置一点没动。超不超出看字体：本机的黑体只有空运单号、
            // 序号这样，没有黑体的机器换成微软雅黑，文本也这样
            let same = |after: &Bitmap, what: &str| {
                if hugs_its_text(kind) {
                    assert_only_edges_differ(after, &before, frame, what);
                } else {
                    assert_same_pixels(after, &before, what);
                }
            };
            same(&shown(&session, 0), &what);
            assert_eq!(page_text(&session, 0), text, "{what}");

            session.undo().unwrap();
            assert_eq!(ids(&mut session, 0), original, "{what}：撤销后编号照旧");
            assert_eq!(session.component(id).unwrap(), wanted, "{what}");
            assert_eq!(kinds_of_objects(&session, 0), kinds_before, "{what}");
            assert_same_pixels(&shown(&session, 0), &before, &what);
            session.redo().unwrap();
            assert_eq!(&ids(&mut session, 0)[1..], &done.ids[..], "{what}");
            same(&shown(&session, 0), &what);

            let saved = session.save_full().unwrap();
            let mut again = open(lib, saved.bytes.to_vec());
            assert_eq!(components(&mut again, 0), 0, "{what}：重开以后");
            assert_eq!(objects(&mut again, 0).len(), 1 + done.ids.len(), "{what}");
            same(&shown(&again, 0), &what);
            println!("{what}: {} 个对象", done.ids.len());
        }
    });
}

// ---- 几个、几页 ----

#[test]
fn components_on_several_pages_are_dissolved_in_one_step_and_other_objects_stay() {
    with_lib(|lib| {
        let mut session = blank(lib);
        session.add_blank_page(595.0, 842.0).unwrap();
        let (shape, _) = session.insert_shape(0, &rectangle(20.0, 20.0)).unwrap();
        let (tick, _) = session
            .place_component(0, &spec(ComponentKind::Checkbox), (60.0, 600.0))
            .unwrap();
        let (date, _) = session
            .place_component(0, &spec(ComponentKind::Date), (60.0, 400.0))
            .unwrap();
        let (bars, _) = session
            .place_component(1, &spec(ComponentKind::Ean13), (60.0, 600.0))
            .unwrap();
        let (note, _) = session
            .place_component(0, &spec(ComponentKind::Text), (60.0, 200.0))
            .unwrap();
        session.set_field(note, "shipper").unwrap();
        session.set_tab_order(0, &[date, note]).unwrap();
        let before = [shown(&session, 0), shown(&session, 1)];
        let original = [ids(&mut session, 0), ids(&mut session, 1)];
        let entries = session.history().entries.len();

        // 故意打乱先后、混着别的对象、重复给
        let done = dissolve(&mut session, &[bars, date, shape, tick, note, date]);
        assert_eq!((done.dissolved, done.kept_whole), (4, 0));
        assert_eq!(session.history().entries.len(), entries + 1);
        assert_eq!(last_label(&session), "解散 4 个组件");
        assert!(done.ids.contains(&date), "只去掉标记的编号不变：{done:?}");
        assert!(!done.ids.contains(&shape));
        // 第 0 页的在前（从下到上），第 1 页的在后
        let page0 = ids(&mut session, 0);
        let page1 = ids(&mut session, 1);
        let order: Vec<ObjectId> = page0
            .iter()
            .chain(&page1)
            .filter(|id| done.ids.contains(id))
            .copied()
            .collect();
        assert_eq!(order, done.ids);
        assert!(
            objects(&mut session, 0)
                .iter()
                .all(|o| o.field.is_none() && o.component.is_none()),
            "字段名、填写顺序一起去掉"
        );
        assert_eq!(page0[0], shape);
        for (page, before) in before.iter().enumerate() {
            assert_same_pixels(&shown(&session, page), before, "解散以后");
        }

        session.undo().unwrap();
        assert_eq!([ids(&mut session, 0), ids(&mut session, 1)], original);
        let listed = objects(&mut session, 0);
        let field = listed
            .iter()
            .find(|o| o.id == note)
            .and_then(|o| o.field.clone())
            .unwrap();
        assert_eq!(field.name.as_deref(), Some("shipper"));
        for (page, before) in before.iter().enumerate() {
            assert_same_pixels(&shown(&session, page), before, "撤销以后");
        }
    });
}

#[test]
fn a_component_inside_a_group_stays_in_it_and_gets_a_group_of_its_own() {
    with_lib(|lib| {
        let mut session = blank(lib);
        let (shape, _) = session.insert_shape(0, &rectangle(20.0, 20.0)).unwrap();
        let (tick, _) = session
            .place_component(0, &spec(ComponentKind::Checkbox), (60.0, 600.0))
            .unwrap();
        session.set_meta(&[tick], Some("章"), None).unwrap();
        let (outer, _) = session.group(&[shape, tick]).unwrap();
        let before = shown(&session, 0);

        let done = dissolve(&mut session, &[tick]);
        let listed = objects(&mut session, 0);
        let chains: Vec<Vec<String>> = listed
            .iter()
            .map(|o| o.groups.iter().map(|g| g.id.clone()).collect())
            .collect();
        assert_eq!(chains[0], std::slice::from_ref(&outer));
        let inner = chains[1][1].clone();
        assert!(done.ids.len() > 1);
        assert!(
            chains[1..]
                .iter()
                .all(|chain| chain == &[outer.clone(), inner.clone()]),
            "{chains:?}"
        );
        assert_eq!(listed[1].groups[1].name.as_deref(), Some("章"));
        assert_same_pixels(&shown(&session, 0), &before, "组里的组件");
    });
}

// ---- 拆不开的 ----

/// 一份一页的文件：页面上一个内容组（蓝方块和一行字），带着组件标记；`wrap` 是套在外面的内容流片段。
fn marked_form(wrap: (&str, &str)) -> Vec<u8> {
    let form = "0 0 1 rg 0 0 40 20 re f BT /F1 10 Tf 0 0 0 rg 2 6 Td (CNTR) Tj ET";
    let content = format!(
        "{} /MagComponent << /type (text) /content (CNTR) /size (12) /formHeight (20) >> BDC \
         q 1 0 0 1 50 100 cm /Fm0 Do Q EMC {}",
        wrap.0, wrap.1
    );
    let stream = |dict: &str, data: &str| {
        format!(
            "<< {dict} /Length {} >>\nstream\n{data}\nendstream",
            data.len()
        )
    };
    let objects = [
        "<< /Type /Catalog /Pages 2 0 R /OCProperties << /OCGs [6 0 R] /D << /ON [6 0 R] >> >> >>"
            .to_owned(),
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned(),
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R /Resources << \
         /XObject << /Fm0 5 0 R >> /Properties << /MC0 6 0 R >> >> >>"
            .to_owned(),
        stream("", &content),
        stream(
            "/Type /XObject /Subtype /Form /BBox [0 0 40 20] \
             /Resources << /Font << /F1 7 0 R >> >>",
            form,
        ),
        "<< /Type /OCG /Name (Layer1) >>".to_owned(),
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_owned(),
    ];
    let mut out = b"%PDF-1.7\n".to_vec();
    let mut offsets = Vec::new();
    for (index, object) in objects.iter().enumerate() {
        offsets.push(out.len());
        out.extend(format!("{} 0 obj\n{object}\nendobj\n", index + 1).into_bytes());
    }
    let xref = out.len();
    out.extend(format!("xref\n0 {}\n0000000000 65535 f \n", objects.len() + 1).into_bytes());
    for offset in offsets {
        out.extend(format!("{offset:010} 00000 n \n").into_bytes());
    }
    out.extend(
        format!(
            "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n",
            objects.len() + 1
        )
        .into_bytes(),
    );
    out
}

#[test]
fn components_that_cannot_be_exploded_stay_a_content_group_without_the_mark() {
    with_lib(|lib| {
        for (what, wrap) in [
            ("外面套着剪切", ("q 0 0 75 200 re W n", "Q")),
            ("属于可选内容图层", ("/OC /MC0 BDC", "EMC")),
        ] {
            let mut session = open(lib, marked_form(wrap));
            assert_eq!(components(&mut session, 0), 1, "{what}");
            let original = ids(&mut session, 0);
            let before = shown(&session, 0);
            let done = dissolve(&mut session, &original);
            assert_eq!((done.dissolved, done.kept_whole), (1, 1), "{what}");
            assert_eq!(done.ids, original, "{what}");
            assert_eq!(components(&mut session, 0), 0, "{what}");
            assert_eq!(kinds_of_objects(&session, 0), [ObjectKind::Form], "{what}");
            assert_same_pixels(&shown(&session, 0), &before, what);
            let saved = session.save_full().unwrap();
            let mut again = open(lib, saved.bytes.to_vec());
            assert_eq!(components(&mut again, 0), 0, "{what}：重开以后");
            assert_same_pixels(&shown(&again, 0), &before, what);
            session.undo().unwrap();
            assert_eq!(components(&mut session, 0), 1, "{what}");
            assert_same_pixels(&shown(&session, 0), &before, what);
        }
        // 不套东西的照常拆开
        let mut session = open(lib, marked_form(("", "")));
        let original = ids(&mut session, 0);
        let done = dissolve(&mut session, &original);
        assert_eq!((done.dissolved, done.kept_whole, done.ids.len()), (1, 0, 2));
    });
}

// ---- 拦下的 ----

#[test]
fn requests_that_cannot_be_done_are_refused_and_change_nothing() {
    with_lib(|lib| {
        let mut session = blank(lib);
        let (shape, _) = session.insert_shape(0, &rectangle(20.0, 20.0)).unwrap();
        let (stamp, _) = session
            .place_component(0, &spec(ComponentKind::TextStamp), (60.0, 600.0))
            .unwrap();
        let version = session.version();
        let entries = session.history().entries.len();
        match session.dissolve(&[shape]) {
            Err(EditError::Argument(message)) => assert_eq!(message, "选中的对象里没有组件"),
            other => panic!("{other:?}"),
        }
        assert!(matches!(session.dissolve(&[]), Err(EditError::Argument(_))));
        assert!(matches!(
            session.dissolve(&[ObjectId(999)]),
            Err(EditError::NoObject(ObjectId(999)))
        ));
        assert_eq!(session.version(), version);
        assert_eq!(session.history().entries.len(), entries);

        session.set_meta(&[stamp], None, Some(true)).unwrap();
        let version = session.version();
        assert!(matches!(
            session.dissolve(&[stamp]),
            Err(EditError::UserLocked)
        ));
        // 锁着的不是组件的话不拦
        session.set_meta(&[stamp], None, Some(false)).unwrap();
        session.set_meta(&[shape], None, Some(true)).unwrap();
        assert!(session.version() > version);
        assert_eq!(dissolve(&mut session, &[shape, stamp]).dissolved, 1);
    });
}

/// 两页共用一条内容流的文件：原有内容改不了，只能往上加。
fn shared_stream() -> Vec<u8> {
    let page = "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 5 0 R >>".to_owned();
    let content = "q 1 0 0 rg 10 150 30 30 re f Q";
    let objects = [
        "<< /Type /Catalog /Pages 2 0 R >>".to_owned(),
        "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>".to_owned(),
        page.clone(),
        page,
        format!(
            "<< /Length {} >>\nstream\n{content}\nendstream",
            content.len()
        ),
    ];
    let mut out = b"%PDF-1.7\n".to_vec();
    let mut offsets = Vec::new();
    for (index, object) in objects.iter().enumerate() {
        offsets.push(out.len());
        out.extend(format!("{} 0 obj\n{object}\nendobj\n", index + 1).into_bytes());
    }
    let xref = out.len();
    out.extend(format!("xref\n0 {}\n0000000000 65535 f \n", objects.len() + 1).into_bytes());
    for offset in offsets {
        out.extend(format!("{offset:010} 00000 n \n").into_bytes());
    }
    out.extend(
        format!(
            "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n",
            objects.len() + 1
        )
        .into_bytes(),
    );
    out
}

#[test]
fn components_on_pages_that_only_take_new_content_cannot_be_dissolved() {
    with_lib(|lib| {
        let mut session = open(lib, shared_stream());
        let (date, _) = session
            .place_component(0, &spec(ComponentKind::Date), (20.0, 100.0))
            .unwrap();
        let version = session.version();
        assert!(matches!(
            session.dissolve(&[date]),
            Err(EditError::PageNotEditable { page: 0, .. })
        ));
        assert_eq!(session.version(), version);
        assert_eq!(components(&mut session, 0), 1);
    });
}

#[test]
fn a_failure_half_way_puts_everything_back() {
    with_lib(|lib| {
        let mut session = blank(lib);
        let (stamp, _) = session
            .place_component(0, &spec(ComponentKind::TextStamp), (60.0, 600.0))
            .unwrap();
        let (date, _) = session
            .place_component(0, &spec(ComponentKind::Date), (60.0, 400.0))
            .unwrap();
        let original = ids(&mut session, 0);
        let before = shown(&session, 0);
        let version = session.version();
        // 章拆开了，日期换标记的时候内容流生成失败：章也要拼回去
        super::super::tests::FAIL_SETTLE.set(true);
        assert!(session.dissolve(&[stamp, date]).is_err());
        assert_eq!(session.version(), version);
        assert_eq!(ids(&mut session, 0), original);
        assert_eq!(components(&mut session, 0), 2);
        assert_same_pixels(&shown(&session, 0), &before, "撤回以后");
        // 撤回以后照常能做，编号接着分配
        assert_eq!(dissolve(&mut session, &[stamp, date]).dissolved, 2);
        assert_same_pixels(&shown(&session, 0), &before, "解散以后");
    });
}
