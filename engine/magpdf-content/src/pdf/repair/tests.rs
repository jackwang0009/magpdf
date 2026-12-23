use std::collections::BTreeSet;

use super::*;
use crate::pdf::pages::walk_pages;
use crate::pdf::reader::tests::build;

const FONT: &str = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";

/// 内容流、内容组：`dict` 是字典里除长度以外的部分。
fn stream(dict: &str, content: &str) -> String {
    format!(
        "<< {dict} /Length {} >>\nstream\n{content}\nendstream",
        content.len()
    )
}

fn form(extra: &str, content: &str) -> String {
    stream(
        &format!("/Type /XObject /Subtype /Form /BBox [0 0 100 100] {extra}"),
        content,
    )
}

/// 一页一页写好的页（对象号从 3 起挨着）加上别的对象（对象号从 20 起）。
fn file(pages: &[&str], others: &[String]) -> Vec<u8> {
    let kids: Vec<String> = (0..pages.len()).map(|i| format!("{} 0 R", i + 3)).collect();
    let tree = format!(
        "<< /Type /Pages /Kids [{}] /Count {} /MediaBox [0 0 100 100] >>",
        kids.join(" "),
        pages.len()
    );
    let mut objects = vec![(1, "<< /Type /Catalog /Pages 2 0 R >>"), (2, tree.as_str())];
    objects.extend(
        pages
            .iter()
            .enumerate()
            .map(|(i, page)| (i as u32 + 3, *page)),
    );
    objects.extend(
        others
            .iter()
            .enumerate()
            .map(|(i, body)| (i as u32 + 20, body.as_str())),
    );
    build(&objects, "")
}

fn load(bytes: Vec<u8>) -> PdfDocument {
    PdfDocument::load(bytes).unwrap()
}

/// 补好的那份重新读进来，原来的字节原样在前面。
fn patched(original: &[u8], fixed: &Repair) -> PdfDocument {
    assert!(fixed.bytes.starts_with(original), "原来的字节没动");
    load(fixed.bytes.clone())
}

fn dict(doc: &PdfDocument, number: u32) -> PdfDict {
    doc.object(number)
        .and_then(|o| o.as_dict().cloned())
        .unwrap()
}

/// `resources` 里 `category` 这一类的项：名字 → 指向的对象号（直接写的值是 0）。
fn entries(doc: &PdfDocument, resources: &PdfDict, category: &[u8]) -> Vec<(String, u32)> {
    let entries = doc
        .resolve(resources.get(category))
        .and_then(|entries| entries.as_dict().cloned())
        .unwrap_or_default();
    let mut listed: Vec<(String, u32)> = entries
        .iter()
        .map(|(name, value)| {
            let number = value.as_ref().map_or(0, |(number, _)| number);
            (String::from_utf8_lossy(name).into_owned(), number)
        })
        .collect();
    listed.sort();
    listed
}

/// 对象号 `number` 的内容组自己的资源里这一类的项。
fn own(doc: &PdfDocument, number: u32, category: &[u8]) -> Vec<(String, u32)> {
    let resources = resources_of(doc, &dict(doc, number)).expect("有自己的资源");
    entries(doc, &resources, category)
}

fn named(list: &[(&str, u32)]) -> Vec<(String, u32)> {
    list.iter()
        .map(|&(name, number)| (name.to_owned(), number))
        .collect()
}

fn set<const N: usize>(numbers: [u32; N]) -> BTreeSet<u32> {
    numbers.into_iter().collect()
}

const PAGE: &str = "<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 21 0 R /F2 21 0 R >> \
                    /XObject << /Fm0 22 0 R >> /ColorSpace << /CS0 /DeviceRGB >> >> /Contents 20 0 R >>";

#[test]
fn a_form_without_resources_is_recognized() {
    let with = |extra: &str| {
        load(file(
            &[PAGE],
            &[
                stream("", "/Fm0 Do"),
                FONT.to_owned(),
                form(extra, "BT /F1 12 Tf (a) Tj ET"),
            ],
        ))
    };
    assert!(may_borrow(&with("")));
    assert!(!may_borrow(&with(
        "/Resources << /Font << /F1 21 0 R >> >>"
    )));
    // 指向字典的引用也算有；指向别的、不在、写成 null 的不算
    let indirect = |extra: &str| {
        load(file(
            &[PAGE],
            &[
                stream("", "/Fm0 Do"),
                FONT.to_owned(),
                form(extra, "BT /F1 12 Tf (a) Tj ET"),
                "<< /Font << /F1 21 0 R >> >>".to_owned(),
                "[1 2]".to_owned(),
            ],
        ))
    };
    assert!(!may_borrow(&indirect("/Resources 23 0 R")));
    assert!(may_borrow(&indirect("/Resources 24 0 R")));
    assert!(may_borrow(&indirect("/Resources 99 0 R")));
    assert!(may_borrow(&indirect("/Resources null")));
    // 里层字典、字符串、注释里的 /Resources 不是内容组自己的
    assert!(may_borrow(&with(
        "/PieceInfo << /App << /Resources << >> >> >> /Name (\\) /Resources <<) % /Resources <<\n"
    )));
    // 名字里的 #xx 写法
    assert!(may_borrow(&load(file(
        &[PAGE],
        &[
            stream("", "/Fm0 Do"),
            FONT.to_owned(),
            stream("/Subtype /Fo#72m /BBox [0 0 1 1]", "q Q"),
        ],
    ))));
    // 内容里提到 /Form 的别的流不算
    assert!(!may_borrow(&load(file(
        &[PAGE],
        &[stream("", "/Form Do"), FONT.to_owned(), "<< >>".to_owned()],
    ))));
}

#[test]
fn a_borrowing_form_gets_its_own_copy_of_what_it_uses() {
    let original = file(
        &[PAGE],
        &[
            stream("", "/Fm0 Do"),
            FONT.to_owned(),
            form("", "BT /F1 12 Tf (a) Tj ET"),
        ],
    );
    let doc = load(original.clone());
    let fixed = repair(&doc, true).unwrap().unwrap();
    assert!(fixed.risky && fixed.unrepaired.is_empty());
    let after = patched(&original, &fixed);
    // 会被删的几类只收用到的名字，别的类整个照抄
    assert_eq!(own(&after, 22, b"Font"), named(&[("F1", 21)]));
    assert_eq!(own(&after, 22, b"XObject"), named(&[]));
    assert_eq!(own(&after, 22, b"ColorSpace"), named(&[("CS0", 0)]));
    assert_eq!(dict(&after, 3), dict(&doc, 3), "页面不动");
    assert!(!may_borrow(&after));
    assert!(repair(&after, false).unwrap().is_none());

    assert_eq!(fixed.record.objects, set([22]));
    assert_eq!(fixed.record.pages().collect::<Vec<_>>(), [0]);
    assert_eq!(fixed.record.needed(&BTreeSet::from([0]), false), set([22]));
    assert_eq!(fixed.record.needed(&BTreeSet::new(), true), set([]));
    assert!(breaks_when_generated(&doc));
    assert!(!breaks_when_generated(&after));
}

/// 只用到不会被删的资源（颜色空间）的内容组也补，但改这样的页本来就没事。
#[test]
fn borrowing_only_color_spaces_is_harmless() {
    let original = file(
        &[PAGE],
        &[
            stream("", "/Fm0 Do"),
            FONT.to_owned(),
            form("", "/CS0 cs 1 0 0 sc 0 0 10 10 re f"),
        ],
    );
    let doc = load(original);
    assert!(may_borrow(&doc));
    assert!(!breaks_when_generated(&doc));
}

#[test]
fn nested_forms_borrow_from_the_nearest_owner() {
    // 页面画 22（借）和 23（有自己的资源）；22 画 24（借页面的），23 画 25（借 23 的）
    let page = "<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 21 0 R /F2 21 0 R >> \
                /XObject << /A 22 0 R /B 23 0 R /C 24 0 R >> >> /Contents 20 0 R >>";
    let original = file(
        &[page],
        &[
            stream("", "/A Do /B Do"),
            FONT.to_owned(),
            form("", "q /C Do Q"),
            form(
                "/Resources << /Font << /F9 21 0 R /F8 21 0 R >> /XObject << /D 25 0 R >> >>",
                "/D Do",
            ),
            form(
                "",
                "BT /F2 12 Tf (a) Tj ET BI /W 1 /H 1 /CS /G /BPC 8 ID x EI",
            ),
            form("", "BT /F9 12 Tf (b) Tj ET"),
        ],
    );
    let doc = load(original.clone());
    let fixed = repair(&doc, true).unwrap().unwrap();
    let after = patched(&original, &fixed);
    assert_eq!(own(&after, 22, b"XObject"), named(&[("C", 24)]));
    assert_eq!(own(&after, 24, b"Font"), named(&[("F2", 21)]));
    assert_eq!(own(&after, 25, b"Font"), named(&[("F9", 21)]));
    assert_eq!(own(&after, 23, b"Font").len(), 2, "自己的资源不动");
    assert_eq!(fixed.record.objects, set([22, 24, 25]));
    assert_eq!(
        fixed.record.needed(&BTreeSet::from([0]), false),
        set([22, 24, 25])
    );
}

/// 几页用同一个内容组、页面资源里同一个名字指的东西不一样：第一页的补在原对象上，后面的复制一份，页面改指过去；
/// 指的一样的页共用第一份。
#[test]
fn shared_forms_are_copied_for_pages_whose_resources_differ() {
    let page = |font: u32| {
        format!(
            "<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 {font} 0 R >> \
             /XObject << /Fm0 23 0 R >> >> /Contents 20 0 R >>"
        )
    };
    let (first, second, third) = (page(21), page(22), page(21));
    let original = file(
        &[&first, &second, &third],
        &[
            stream("", "/Fm0 Do"),
            FONT.to_owned(),
            FONT.replace("Helvetica", "Courier"),
            form("", "BT /F1 12 Tf (a) Tj ET"),
        ],
    );
    let doc = load(original.clone());
    let fixed = repair(&doc, true).unwrap().unwrap();
    assert!(fixed.unrepaired.is_empty());
    let after = patched(&original, &fixed);
    assert_eq!(own(&after, 23, b"Font"), named(&[("F1", 21)]));
    let pages = walk_pages(&after);
    let xobject = |index: usize| {
        let resources = pages[index].as_ref().unwrap().resources.clone().unwrap();
        entries(&after, &resources, b"XObject")[0].1
    };
    assert_eq!((xobject(0), xobject(2)), (23, 23));
    let copy = xobject(1);
    assert!(copy > 23, "第二页指向复制的一份");
    assert_eq!(own(&after, copy, b"Font"), named(&[("F1", 22)]));

    assert_eq!(fixed.record.needed(&BTreeSet::from([0]), false), set([23]));
    assert_eq!(fixed.record.needed(&BTreeSet::from([2]), false), set([23]));
    assert_eq!(
        fixed.record.needed(&BTreeSet::from([1]), false),
        set([4, copy]),
        "页面对象改过指向，一起写"
    );
}

/// 几页共用一份页面资源、各画各的内容组：改一页只写那一页画到的。
#[test]
fn only_the_forms_a_page_draws_are_needed_for_it() {
    let page = |contents: u32| {
        format!("<< /Type /Page /Parent 2 0 R /Resources 22 0 R /Contents {contents} 0 R >>")
    };
    let (first, second) = (page(20), page(21));
    let original = file(
        &[&first, &second],
        &[
            stream("", "/A Do"),
            stream("", "/B Do"),
            "<< /Font << /F1 23 0 R >> /XObject << /A 24 0 R /B 25 0 R >> >>".to_owned(),
            FONT.to_owned(),
            form("", "BT /F1 12 Tf (a) Tj ET"),
            form("", "BT /F1 12 Tf (b) Tj ET"),
        ],
    );
    let doc = load(original.clone());
    let fixed = repair(&doc, true).unwrap().unwrap();
    patched(&original, &fixed);
    assert_eq!(fixed.record.objects, set([24, 25]));
    assert_eq!(fixed.record.needed(&BTreeSet::from([0]), false), set([24]));
    assert_eq!(fixed.record.needed(&BTreeSet::from([1]), false), set([25]));
}

#[test]
fn soft_mask_groups_and_appearances_borrow_from_the_page() {
    let page = "<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 21 0 R /F2 21 0 R >> \
                /ExtGState << /GS0 << /SMask << /S /Luminosity /G 22 0 R >> >> >> >> \
                /Annots [23 0 R] /Contents 20 0 R >>";
    let original = file(
        &[page],
        &[
            stream("", "/GS0 gs 0 0 10 10 re f"),
            FONT.to_owned(),
            form(
                "/Group << /S /Transparency /CS /DeviceGray >>",
                "BT /F1 12 Tf (a) Tj ET",
            ),
            "<< /Type /Annot /Subtype /Stamp /Rect [0 0 10 10] /AP << /N << /On 24 0 R >> >> >>"
                .to_owned(),
            form("", "BT /F2 12 Tf (b) Tj ET"),
        ],
    );
    let doc = load(original.clone());
    let fixed = repair(&doc, true).unwrap().unwrap();
    assert!(fixed.unrepaired.is_empty());
    let after = patched(&original, &fixed);
    assert_eq!(own(&after, 22, b"Font"), named(&[("F1", 21)]));
    assert_eq!(own(&after, 24, b"Font"), named(&[("F2", 21)]));
    assert_eq!(
        fixed.record.needed(&BTreeSet::from([0]), false),
        set([22, 24])
    );
}

/// 一张 1×1 的图。
fn image() -> String {
    stream(
        "/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8",
        "x",
    )
}

/// 内容组自己有资源、某一类读不到时，PDFium 那一类读页面的：只补缺的类里用到的名字。这一类读得到、只是没有这个
/// 名字时不借。
#[test]
fn forms_lacking_a_category_borrow_it_from_the_page() {
    let page = "<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 21 0 R >> \
                /ExtGState << /GS0 << /ca 0.5 >> >> /XObject << /Fm0 22 0 R /Im 23 0 R >> >> \
                /Contents 20 0 R >>";
    let with = |resources: &str| {
        file(
            &[page],
            &[
                stream("", "/Fm0 Do"),
                FONT.to_owned(),
                form(resources, "/GS0 gs BT /F1 12 Tf (a) Tj ET /Im Do"),
                image(),
            ],
        )
    };
    for resources in [
        "/Resources << >>",
        "/Resources << /XObject null /Font 3 /ExtGState /X >>",
        "/Resources << /ProcSet [/PDF] /XObject 99 0 R >>",
    ] {
        let original = with(resources);
        let doc = load(original.clone());
        assert!(may_borrow(&doc), "{resources}");
        assert!(breaks_when_generated(&doc), "{resources}");
        let fixed = repair(&doc, true).unwrap().unwrap();
        assert!(fixed.risky && fixed.unrepaired.is_empty());
        let after = patched(&original, &fixed);
        assert_eq!(
            own(&after, 22, b"XObject"),
            named(&[("Im", 23)]),
            "{resources}"
        );
        assert_eq!(
            own(&after, 22, b"Font"),
            named(&[("F1", 21)]),
            "{resources}"
        );
        assert_eq!(
            own(&after, 22, b"ExtGState"),
            named(&[("GS0", 0)]),
            "{resources}"
        );
        assert_eq!(fixed.record.objects, set([22]));
        assert_eq!(fixed.record.needed(&BTreeSet::from([0]), false), set([22]));
        assert!(!may_borrow(&after) && !breaks_when_generated(&after));
    }
    // 三类都读得到的，有没有这个名字都不借
    for resources in [
        "/Resources << /XObject << >> /Font << >> /ExtGState << >> >>",
        "/Resources << /XObject << /Im9 23 0 R >> /Font << /F9 21 0 R >> /ExtGState << /G9 << >> >> >>",
    ] {
        let doc = load(with(resources));
        assert!(!may_borrow(&doc), "{resources}");
        assert!(repair(&doc, true).unwrap().is_none(), "{resources}");
    }
    // 缺的类页面上有、内容没用到的，或者页面上那个名字就是它自己的，也不借
    let unused = file(
        &[page],
        &[
            stream("", "/Fm0 Do"),
            FONT.to_owned(),
            form("/Resources << >>", "/Fm0 Do 0 0 1 1 re f"),
            image(),
        ],
    );
    assert!(!may_borrow(&load(unused)));
}

/// 缺类时直接读页面的，不经过外层内容组（`FindResourceHolder`）；外层只在内容组整个没写 `/Resources` 时起作用。
#[test]
fn a_nested_form_lacking_a_category_reads_the_page_not_the_outer_form() {
    let page = "<< /Type /Page /Parent 2 0 R /Resources << /XObject << /A 22 0 R /Im 24 0 R >> >> \
                /Contents 20 0 R >>";
    let original = file(
        &[page],
        &[
            stream("", "/A Do"),
            FONT.to_owned(),
            form(
                "/Resources << /XObject << /B 23 0 R /Im 25 0 R >> >>",
                "/B Do",
            ),
            form("/Resources << >>", "/Im Do"),
            image(),
            image(),
        ],
    );
    let doc = load(original.clone());
    let fixed = repair(&doc, true).unwrap().unwrap();
    let after = patched(&original, &fixed);
    assert_eq!(own(&after, 23, b"XObject"), named(&[("Im", 24)]));
    assert_eq!(own(&after, 22, b"XObject"), named(&[("B", 23), ("Im", 25)]));
    assert_eq!(fixed.record.objects, set([23]));
    assert_eq!(fixed.record.needed(&BTreeSet::from([0]), false), set([23]));
}

/// 缺类的内容组和没资源的一样：几页补出来不一样时复制；有的页没有那个名字时，那一页用的那份照旧什么也读不到。
#[test]
fn forms_lacking_a_category_are_copied_for_pages_whose_resources_differ() {
    let page = |image: &str| {
        format!(
            "<< /Type /Page /Parent 2 0 R /Resources << /XObject << /Fm0 22 0 R {image} >> >> \
             /Contents 20 0 R >>"
        )
    };
    for order in [
        ["/Im 23 0 R", "/Im 24 0 R", "", "/Im 23 0 R"],
        ["", "/Im 23 0 R", "/Im 24 0 R", ""],
    ] {
        let pages: Vec<String> = order.iter().map(|image| page(image)).collect();
        let pages: Vec<&str> = pages.iter().map(String::as_str).collect();
        let original = file(
            &pages,
            &[
                stream("", "/Fm0 Do"),
                FONT.to_owned(),
                form("/Resources << >>", "/Im Do"),
                image(),
                image(),
            ],
        );
        let doc = load(original.clone());
        let fixed = repair(&doc, true).unwrap().unwrap();
        assert!(fixed.unrepaired.is_empty());
        let after = patched(&original, &fixed);
        for (index, info) in walk_pages(&after).into_iter().enumerate() {
            let resources = info.unwrap().resources.unwrap();
            let form = entries(&after, &resources, b"XObject")
                .into_iter()
                .find(|(name, _)| name == "Fm0")
                .unwrap()
                .1;
            let want: &[(&str, u32)] = match order[index] {
                "/Im 23 0 R" => &[("Im", 23)],
                "/Im 24 0 R" => &[("Im", 24)],
                _ => &[],
            };
            assert_eq!(
                own(&after, form, b"XObject"),
                named(want),
                "第 {index} 页 {order:?}"
            );
        }
    }
}

/// 压缩过的、名字用 `#xx` 写的内容组照样认得出；页面的名字只出现在字符串里的不算用到。
#[test]
fn compressed_and_escaped_content_is_checked_too() {
    let page = "<< /Type /Page /Parent 2 0 R /Resources << /XObject << /Fm0 22 0 R /Im 23 0 R >> >> \
                /Contents 20 0 R >>";
    for (extra, content, uses) in [
        (
            "/Resources << >> /Filter /ASCIIHexDecode",
            "2F496D20446F>",
            true,
        ),
        ("/Resources << >>", "/I#6d Do", true),
        ("/Resources << >>", "BT (/Im) Tj ET", false),
    ] {
        let original = file(
            &[page],
            &[
                stream("", "/Fm0 Do"),
                FONT.to_owned(),
                form(extra, content),
                image(),
            ],
        );
        let doc = load(original.clone());
        assert_eq!(may_borrow(&doc), uses, "{content}");
        if uses {
            let fixed = repair(&doc, true).unwrap().unwrap();
            let after = patched(&original, &fixed);
            assert_eq!(
                own(&after, 22, b"XObject"),
                named(&[("Im", 23)]),
                "{content}"
            );
        }
    }
}

/// Type3 字体没写资源时，字形按内容组的资源找，内容组里看不出字形用了什么：整类借。写了资源的字形不往外找。
#[test]
fn a_borrowing_form_with_a_bare_type3_font_borrows_everything() {
    let page = "<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 21 0 R /T3 23 0 R >> \
                /XObject << /Fm0 22 0 R /G 24 0 R >> >> /Contents 20 0 R >>";
    let with = |type3: &str| {
        file(
            &[page],
            &[
                stream("", "/Fm0 Do"),
                FONT.to_owned(),
                form("", "BT /T3 12 Tf (a) Tj ET"),
                format!("<< /Type /Font /Subtype /Type3 {type3} >>"),
                image(),
            ],
        )
    };
    let original = with("");
    let fixed = repair(&load(original.clone()), true).unwrap().unwrap();
    let after = patched(&original, &fixed);
    assert_eq!(
        own(&after, 22, b"XObject"),
        named(&[("Fm0", 22), ("G", 24)])
    );
    assert_eq!(own(&after, 22, b"Font"), named(&[("F1", 21), ("T3", 23)]));
    let original = with("/Resources << >>");
    let fixed = repair(&load(original.clone()), true).unwrap().unwrap();
    let after = patched(&original, &fixed);
    assert_eq!(own(&after, 22, b"XObject"), named(&[]));
    assert_eq!(own(&after, 22, b"Font"), named(&[("T3", 23)]));
}

/// 软蒙版组只由借来的图形状态提到、页面内容自己没用到时，改这一页也要把组一起写。
#[test]
fn mask_groups_reached_through_a_form_are_written_with_the_page() {
    for resources in ["", "/Resources << >>"] {
        let page = "<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 21 0 R >> \
                    /ExtGState << /GS0 << /SMask << /S /Luminosity /G 23 0 R >> >> >> \
                    /XObject << /Fm0 22 0 R >> >> /Contents 20 0 R >>";
        let original = file(
            &[page],
            &[
                stream("", "/Fm0 Do"),
                FONT.to_owned(),
                form(resources, "/GS0 gs 0 0 10 10 re f"),
                form(
                    "/Group << /S /Transparency /CS /DeviceGray >>",
                    "BT /F1 12 Tf (a) Tj ET",
                ),
            ],
        );
        let fixed = repair(&load(original), true).unwrap().unwrap();
        assert_eq!(
            fixed.record.needed(&BTreeSet::from([0]), false),
            set([22, 23]),
            "{resources}"
        );
    }
}

/// 页的类型写错的改成 `Page`：有对象号的改它自己，直接写在 `/Kids` 里的改上层节点。页数、顺序不变。
#[test]
fn mistyped_pages_become_pages() {
    let ok = "<< /Type /Page /Parent 2 0 R >>";
    let template = "<< /Type /Template /Parent 2 0 R >>";
    let original = file(&[ok, template], &[]);
    let doc = load(original.clone());
    assert!(!may_borrow(&doc));
    let fixed = repair(&doc, false).unwrap().unwrap();
    assert!(!fixed.risky && fixed.unrepaired.is_empty());
    let after = patched(&original, &fixed);
    assert!(mistyped_pages(&after).is_empty());
    assert!(walk_pages(&after).iter().all(Option::is_some));
    assert_eq!(walk_pages(&after).len(), 2);
    assert_eq!(fixed.record.needed(&BTreeSet::new(), false), set([]));
    assert_eq!(fixed.record.needed(&BTreeSet::from([1]), false), set([4]));
    assert_eq!(fixed.record.needed(&BTreeSet::new(), true), set([4]));

    // 直接写在 /Kids 里
    let original = build(
        &[
            (1, "<< /Type /Catalog /Pages 2 0 R >>"),
            (
                2,
                "<< /Type /Pages /Kids [3 0 R << /Type /Leaf /Parent 2 0 R >>] /Count 2 >>",
            ),
            (3, ok),
        ],
        "",
    );
    let fixed = repair(&load(original.clone()), false).unwrap().unwrap();
    let after = patched(&original, &fixed);
    assert!(mistyped_pages(&after).is_empty());
    assert_eq!(walk_pages(&after).len(), 2);
    assert_eq!(fixed.record.needed(&BTreeSet::from([1]), false), set([2]));
}
