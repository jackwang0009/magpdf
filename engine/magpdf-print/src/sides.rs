//! 一次打印里一面一面送给打印机的先后：份数、逐份、双面。纯计算，哪个平台都能测。
//!
//! 一“面”是送给打印机的一页（`StartPage` 到 `EndPage`）：一页一张时是文档的一页，每张纸打印多页时是排在
//! 同一面上的几页。

/// 送给打印机的面，按先后：`Some(i)` 是第 `i` 面（从 0 数），`None` 是空白面。`sides` 是一遍一共几面，`copies`
/// 是这里自己重复送几份（驱动管份数时是 1），`duplex` 是打在纸的两面。
///
/// - 单面：逐份是整份整份地重复；不逐份是每一面连着重复。
/// - 双面（一张纸是两面）：逐份时每一份从新的一张纸开始——一份的面数是奇数时，下一份前面补一个空白面；不逐份时
///   按一张纸的（正面，反面）成对重复，最后单出来的一面配一个空白面。
/// - 最后面的空白面不送。
pub fn side_order(sides: usize, copies: usize, collate: bool, duplex: bool) -> Vec<Option<usize>> {
    let copies = copies.max(1);
    let mut order = Vec::new();
    if collate {
        for _ in 0..copies {
            if duplex && order.len() % 2 == 1 {
                order.push(None);
            }
            order.extend((0..sides).map(Some));
        }
    } else if duplex {
        for front in (0..sides).step_by(2) {
            let back = (front + 1 < sides).then_some(front + 1);
            for _ in 0..copies {
                order.push(Some(front));
                order.push(back);
            }
        }
    } else {
        order.extend((0..sides).flat_map(|side| std::iter::repeat_n(Some(side), copies)));
    }
    while order.last() == Some(&None) {
        order.pop();
    }
    order
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 写成好认的字符串：面号从 1 数，空白面是 `-`。
    fn order(sides: usize, copies: usize, collate: bool, duplex: bool) -> String {
        side_order(sides, copies, collate, duplex)
            .into_iter()
            .map(|side| side.map_or_else(|| "-".to_owned(), |side| (side + 1).to_string()))
            .collect()
    }

    #[test]
    fn single_sided_copies_are_whole_sets_or_each_side_repeated() {
        assert_eq!(order(3, 1, true, false), "123");
        assert_eq!(order(3, 1, false, false), "123");
        assert_eq!(order(3, 2, true, false), "123123");
        assert_eq!(order(3, 2, false, false), "112233");
        assert_eq!(order(1, 3, false, false), "111");
        assert_eq!(order(2, 0, true, false), "12", "0 份按 1 份");
        assert_eq!(order(0, 3, true, true), "");
    }

    #[test]
    fn one_duplex_copy_is_sent_as_it_is() {
        for collate in [true, false] {
            assert_eq!(order(1, 1, collate, true), "1");
            assert_eq!(order(2, 1, collate, true), "12");
            assert_eq!(order(5, 1, collate, true), "12345");
        }
    }

    #[test]
    fn each_collated_duplex_copy_starts_on_a_new_sheet() {
        // 面数是奇数：下一份前面补一个空白面；偶数不用补
        assert_eq!(order(3, 2, true, true), "123-123");
        assert_eq!(order(3, 3, true, true), "123-123-123");
        assert_eq!(order(4, 2, true, true), "12341234");
        assert_eq!(order(1, 2, true, true), "1-1");
    }

    #[test]
    fn uncollated_duplex_copies_repeat_the_two_sides_of_a_sheet_together() {
        assert_eq!(order(2, 2, false, true), "1212");
        assert_eq!(order(4, 2, false, true), "12123434");
        // 最后单出来的一面配空白面，最后面的那个不送
        assert_eq!(order(3, 2, false, true), "12123-3");
        assert_eq!(order(1, 3, false, true), "1-1-1");
    }
}
