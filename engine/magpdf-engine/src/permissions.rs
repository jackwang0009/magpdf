//! 作者给的权限（方案 9.4，PDF 32000-1 表 22，《接口协议》12.1）。只认 PDFium 说的（`FPDF_GetDocPermissions`），不自己解
//! 加密字典：用权限密码打开的，PDFium 给全部权限。

use magpdf_ipc::messages::{DocPermissions, PrintPermission};
use pdfium_sys::{Document, Security};

/// `/P` 里的第 `n` 位（位号从 1 数，表 22）。
const fn bit(n: u32) -> u32 {
    1 << (n - 1)
}

const PRINT: u32 = bit(3);
const MODIFY: u32 = bit(4);
const COPY: u32 = bit(5);
const ASSEMBLE: u32 = bit(11);
const PRINT_HIGH: u32 = bit(12);

/// 这份文档许不许做各种事。没加密的全都许可。
pub fn of(document: &Document<'_>) -> DocPermissions {
    document
        .security()
        .map_or(DocPermissions::ALL, from_security)
}

fn from_security(security: Security) -> DocPermissions {
    let has = |mask| security.permissions & mask != 0;
    // 修订 2 没有第 9–12 位：页面看第 4 位，能打印就是高质量
    let revision3 = security.revision >= 3;
    DocPermissions {
        modify: has(MODIFY),
        assemble: has(MODIFY) || (revision3 && has(ASSEMBLE)),
        copy: has(COPY),
        print: if !has(PRINT) {
            PrintPermission::None
        } else if revision3 && !has(PRINT_HIGH) {
            PrintPermission::Low
        } else {
            PrintPermission::Full
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 全部许可的 `/P`（-4）去掉这几位。
    fn without(bits: &[u32]) -> u32 {
        bits.iter()
            .fold(0xFFFF_FFFC, |permissions, &n| permissions & !bit(n))
    }

    fn read(revision: i32, permissions: u32) -> DocPermissions {
        from_security(Security {
            revision,
            permissions,
        })
    }

    const ALL: DocPermissions = DocPermissions::ALL;

    #[test]
    fn each_permission_bit_takes_away_exactly_what_it_stands_for() {
        let cases: [(&[u32], DocPermissions); 12] = [
            (&[], ALL),
            (
                &[3],
                DocPermissions {
                    print: PrintPermission::None,
                    ..ALL
                },
            ),
            (
                &[4],
                DocPermissions {
                    modify: false,
                    ..ALL
                },
            ),
            (&[5], DocPermissions { copy: false, ..ALL }),
            // 批注、填表单、辅助功能提取：还没做，不影响
            (&[6], ALL),
            (&[9], ALL),
            (&[10], ALL),
            // 第 4 位还在，页面照样能动
            (&[11], ALL),
            (
                &[12],
                DocPermissions {
                    print: PrintPermission::Low,
                    ..ALL
                },
            ),
            (
                &[4, 11],
                DocPermissions {
                    modify: false,
                    assemble: false,
                    ..ALL
                },
            ),
            (
                &[3, 12],
                DocPermissions {
                    print: PrintPermission::None,
                    ..ALL
                },
            ),
            (
                &[3, 4, 5, 11, 12],
                DocPermissions {
                    modify: false,
                    assemble: false,
                    copy: false,
                    print: PrintPermission::None,
                },
            ),
        ];
        for revision in [3, 4, 5, 6] {
            for (bits, expected) in &cases {
                assert_eq!(
                    read(revision, without(bits)),
                    *expected,
                    "R{revision} 去掉第 {bits:?} 位"
                );
            }
        }
    }

    #[test]
    fn revision_2_has_no_bits_9_to_12() {
        assert_eq!(read(2, without(&[9, 10, 11, 12])), ALL);
        assert_eq!(
            read(2, without(&[4])),
            DocPermissions {
                modify: false,
                assemble: false,
                ..ALL
            },
            "页面看第 4 位"
        );
        assert_eq!(
            read(2, without(&[3, 5])),
            DocPermissions {
                copy: false,
                print: PrintPermission::None,
                ..ALL
            }
        );
    }
}
