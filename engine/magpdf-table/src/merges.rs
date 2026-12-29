//! 合并的格子：问“这一格是不是被合并进去了”。
//!
//! 合并区可以有很多、跨很多行，读格子时每一格都要问一次，所以按行建一棵线段树：每个结点记着整个盖住它那段
//! 行的合并区（按起始列排），一次查询只走根到叶的一条路。正常文件里合并区互不重叠，同一个结点上的列段也不
//! 重叠，取起始列不超过这一列的最后一个就够了；重叠是乱写的文件，查到哪个算哪个。

use std::collections::HashMap;

/// 一个合并区（从 0 数，两头都算在内）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Rect {
    pub r0: u32,
    pub c0: u32,
    pub r1: u32,
    pub c1: u32,
}

impl Rect {
    /// 两个角随便给。
    pub fn new(a: (u32, u32), b: (u32, u32)) -> Self {
        Self {
            r0: a.0.min(b.0),
            c0: a.1.min(b.1),
            r1: a.0.max(b.0),
            c1: a.1.max(b.1),
        }
    }

    /// 左上角。
    pub fn anchor(&self) -> (u32, u32) {
        (self.r0, self.c0)
    }

    pub fn is_single_cell(&self) -> bool {
        self.r0 == self.r1 && self.c0 == self.c1
    }
}

/// 线段树的叶子数：够放下 Excel 的 1048576 行。
const LEAVES: u32 = 1 << 21;

#[derive(Debug, Default)]
pub(crate) struct Merges {
    pub rects: Vec<Rect>,
    /// 结点编号 → (起始列, 合并区的序号)，按起始列排。
    nodes: HashMap<u32, Vec<(u32, u32)>>,
}

impl Merges {
    /// 只有一格的不算合并。
    pub fn new(mut rects: Vec<Rect>) -> Self {
        rects.retain(|rect| !rect.is_single_cell() && rect.r0 < LEAVES);
        let mut nodes: HashMap<u32, Vec<(u32, u32)>> = HashMap::new();
        for (index, rect) in rects.iter().enumerate() {
            let entry = (rect.c0, index as u32);
            let mut low = rect.r0 + LEAVES;
            let mut high = rect.r1.min(LEAVES - 1) + LEAVES + 1;
            while low < high {
                if low & 1 == 1 {
                    nodes.entry(low).or_default().push(entry);
                    low += 1;
                }
                if high & 1 == 1 {
                    high -= 1;
                    nodes.entry(high).or_default().push(entry);
                }
                low >>= 1;
                high >>= 1;
            }
        }
        for list in nodes.values_mut() {
            list.sort_unstable();
        }
        Self { rects, nodes }
    }

    /// 这一格是不是被合并进去了（在某个合并区里，又不是它的左上角）。
    pub fn covers(&self, row: u32, col: u32) -> bool {
        if self.nodes.is_empty() || row >= LEAVES {
            return false;
        }
        let mut node = row + LEAVES;
        while node > 0 {
            if let Some(list) = self.nodes.get(&node) {
                let after = list.partition_point(|&(c0, _)| c0 <= col);
                if let Some(&(_, index)) = after.checked_sub(1).and_then(|at| list.get(at))
                    && let Some(rect) = self.rects.get(index as usize)
                    && col <= rect.c1
                    && rect.anchor() != (row, col)
                {
                    return true;
                }
            }
            node >>= 1;
        }
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn covered_cells_are_every_cell_of_a_merge_but_its_top_left() {
        let merges = Merges::new(vec![
            Rect::new((0, 0), (0, 2)),
            Rect::new((5, 1), (1, 1)),
            Rect::new((2, 3), (1_048_575, 4)),
            Rect::new((7, 7), (7, 7)),
        ]);
        assert!(!merges.covers(0, 0));
        assert!(merges.covers(0, 1) && merges.covers(0, 2));
        assert!(!merges.covers(0, 3));
        assert!(!merges.covers(1, 1));
        for row in 2..=5 {
            assert!(merges.covers(row, 1), "{row}");
        }
        assert!(!merges.covers(6, 1));
        assert!(!merges.covers(2, 3));
        assert!(merges.covers(2, 4) && merges.covers(900_000, 3));
        assert!(!merges.covers(900_000, 5));
        // 一格的“合并”不算
        assert!(!merges.covers(7, 7));
        assert_eq!(merges.rects.len(), 3);
    }

    #[test]
    fn many_small_merges_are_found_by_row_and_column() {
        let rects = (0..5_000u32)
            .flat_map(|row| {
                (0..4u32)
                    .map(move |block| Rect::new((row * 2, block * 3), (row * 2 + 1, block * 3 + 1)))
            })
            .collect();
        let merges = Merges::new(rects);
        for row in (0..10_000).step_by(997) {
            for col in 0..12 {
                let expected = col % 3 != 2 && !(row % 2 == 0 && col % 3 == 0);
                assert_eq!(merges.covers(row, col), expected, "{row} {col}");
            }
        }
    }
}
