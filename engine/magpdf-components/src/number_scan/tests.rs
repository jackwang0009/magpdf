//! 认编号的规则一条一组正反例。校验位：`CSQU305438` 是 3；`1234567` 除以 7 余 5，`8765432` 余 4。

use super::*;

/// 这一行里报出来的：`(原文, 正确写法)`。
fn found(line: &str) -> Vec<(String, String)> {
    in_row(line, "", line)
}

fn in_row(line: &str, before: &str, row: &str) -> Vec<(String, String)> {
    wrong_numbers(line, before, row)
        .into_iter()
        .map(|f| (f.text, f.corrected))
        .collect()
}

fn pair(text: &str, corrected: &str) -> Vec<(String, String)> {
    vec![(text.to_owned(), corrected.to_owned())]
}

fn nothing() -> Vec<(String, String)> {
    Vec::new()
}

#[test]
fn a_container_number_with_a_wrong_check_digit_keeps_its_separators() {
    for (line, corrected) in [
        ("CSQU3054380", "CSQU3054383"),
        ("CSQU 305438 0", "CSQU 305438 3"),
        ("CSQU-305438-0", "CSQU-305438-3"),
        ("CSQU305438-0", "CSQU305438-3"),
        ("CSQU\u{2013}3054380", "CSQU\u{2013}3054383"),
        ("CSQU\u{a0}3054380", "CSQU\u{a0}3054383"),
    ] {
        assert_eq!(found(line), pair(line, corrected), "{line}");
    }
    assert_eq!(
        wrong_numbers("CNTR NO.:CSQU3054380", "", "")[0].range,
        9..20
    );
    assert_eq!(
        wrong_numbers("CSQU3054380", "", "")[0].kind,
        Kind::Container
    );
}

#[test]
fn a_right_check_digit_is_not_reported() {
    for line in [
        "CSQU3054383",
        "CSQU 305438 3",
        "999-12345675",
        "160-87654324",
    ] {
        assert_eq!(found(&format!("AWB {line}")), nothing(), "{line}");
    }
}

#[test]
fn a_container_number_needs_four_capitals_and_the_category_letter() {
    for line in [
        "csqu3054380",
        "CSQA3054380",
        "CSQ3054380",
        "CSQU305438",
        "CSQU  3054380",
        "CSQU_3054380",
    ] {
        assert_eq!(found(line), nothing(), "{line}");
    }
    for line in ["MSKU1234560", "TCLJ1234561", "TCLZ1234560"] {
        assert_eq!(found(line).len(), 1, "{line}");
    }
}

#[test]
fn only_whole_numbers_count() {
    for line in [
        "ACSQU3054380",
        "1CSQU3054380",
        "CSQU30543801",
        "CSQU3054380A",
        "CSQU3054380-1",
        "CSQU3054380-A",
        "CSQU3054380.5",
        "12-CSQU3054380",
    ] {
        assert_eq!(found(line), nothing(), "{line}");
    }
    for line in [
        "箱号CSQU3054380，",
        "(CSQU3054380)",
        "CSQU3054380/45G1",
        "REF-CSQU3054380",
        "NO.CSQU3054380.",
        "CSQU3054380, SEAL",
    ] {
        assert_eq!(found(line).len(), 1, "{line}");
    }
}

#[test]
fn several_numbers_on_one_line_are_all_reported() {
    let line = "CSQU3054380 CSQU3054383 MSKU1234560";
    let texts: Vec<String> = found(line).into_iter().map(|(text, _)| text).collect();
    assert_eq!(texts, ["CSQU3054380", "MSKU1234560"]);
}

#[test]
fn after_awb_every_way_of_writing_it_counts() {
    for (line, text, corrected) in [
        ("AWB NO.: 999-12345670", "999-12345670", "999-12345675"),
        ("MAWB 999-1234 5670", "999-1234 5670", "999-1234 5675"),
        ("hawb:99912345670", "99912345670", "99912345675"),
        ("MAWB NO.999 12345670", "999 12345670", "999 12345675"),
        ("Air Waybill 99912345670", "99912345670", "99912345675"),
        ("AIR WAY BILL NO 99912345670", "99912345670", "99912345675"),
        ("空运单号：99912345670", "99912345670", "99912345675"),
        ("主运单 123-12345670", "123-12345670", "123-12345675"),
        ("AWB 160-87654320", "160-87654320", "160-87654324"),
        ("AWB 020-12345670", "020-12345670", "020-12345675"),
    ] {
        assert_eq!(found(line), pair(text, corrected), "{line}");
        assert_eq!(wrong_numbers(line, "", line)[0].kind, Kind::Awb);
    }
}

#[test]
fn without_awb_only_the_dashed_ways_with_a_known_airline_count() {
    assert_eq!(found("999-12345670"), pair("999-12345670", "999-12345675"));
    assert_eq!(
        found("999-1234 5670"),
        pair("999-1234 5670", "999-1234 5675")
    );
    for line in [
        // 不带横线
        "99912345670",
        "999 12345670",
        "999 1234 5670",
        // 航司代码不认得
        "123-12345670",
        // 像手机号的开头
        "160-87654320",
        "138-1234 5670",
        // 像国内座机的区号（020 是广州，也是汉莎）
        "020-12345670",
        "020-1234 5670",
        // 前面不是 AWB
        "DRAWBACK 99912345670",
        "99912345670 AWB",
    ] {
        assert_eq!(found(line), nothing(), "{line}");
    }
}

#[test]
fn a_line_with_a_phone_word_is_not_checked_without_awb() {
    for line in [
        "TEL: 999-12345670",
        "Tel.999-12345670",
        "PHONE 999-12345670",
        "TELEPHONE 999-12345670",
        "MOB 999-12345670",
        "MOBILE: 999-12345670",
        "FAX:999-12345670",
        "电话：999-12345670",
        "手机 999-12345670",
        "传真 999-12345670",
        "999-12345670 (TEL)",
    ] {
        assert_eq!(found(line), nothing(), "{line}");
    }
    for line in ["HOTEL 999-12345670", "TELEX RELEASE 999-12345670"] {
        assert_eq!(found(line).len(), 1, "{line}");
    }
    // 写明是运单号的照查
    assert_eq!(found("TEL 021 AWB 999-12345670").len(), 1);
    // 电话词只看号码之外的写法，箱号不受影响
    assert_eq!(found("TEL CSQU3054380").len(), 1);
}

#[test]
fn a_number_that_is_part_of_a_longer_one_is_not_an_awb() {
    for line in [
        "AWB +999-12345670",
        "AWB 1999-12345670",
        "AWB 86-999-12345670",
        "AWB 999-12345670-01",
        "AWB 999123456701",
        "AWB 99912345670.50",
        "AWB999-12345670",
    ] {
        assert_eq!(found(line), nothing(), "{line}");
    }
}

#[test]
fn the_label_in_an_earlier_cell_of_the_same_row_counts() {
    assert_eq!(
        in_row("99912345670", "MAWB NO.", "MAWB NO. 99912345670"),
        pair("99912345670", "99912345675")
    );
    assert_eq!(in_row("999-12345670", "", "999-12345670 TEL"), nothing());
}
