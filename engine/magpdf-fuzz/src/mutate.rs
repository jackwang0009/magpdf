//! 没有 libFuzzer（稳定版工具链）时用的变异：随机数固定种子，按字节翻转、插入 PDF 记号、删段、
//! 复制段、和另一份种子拼接。没有覆盖率引导，找得到的是浅一些的问题；深的交给 libFuzzer（`fuzz/`）。

/// SplitMix64：够用、可复现。
#[derive(Debug, Clone)]
pub struct Rng(u64);

impl Rng {
    pub fn new(seed: u64) -> Self {
        Self(seed)
    }

    pub fn next_u64(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    /// `[0, n)`；`n` 为 0 时是 0。
    pub fn below(&mut self, n: usize) -> usize {
        if n == 0 {
            0
        } else {
            (self.next_u64() % n as u64) as usize
        }
    }
}

/// 插进去的记号：PDF 文件结构、内容流操作符、边界数值。
const TOKENS: &[&[u8]] = &[
    b" obj ",
    b" endobj ",
    b"stream\n",
    b"\nendstream",
    b"xref\n0 1\n0000000000 65535 f \n",
    b"trailer",
    b"startxref\n",
    b"%%EOF",
    b"<<",
    b">>",
    b"[",
    b"]",
    b"(",
    b")",
    b"<",
    b">",
    b"/",
    b" R ",
    b" 1 0 R ",
    b"/Length ",
    b"/Filter /FlateDecode ",
    b"/DecodeParms << /Predictor 12 /Columns 5 >> ",
    b"/Type /ObjStm /N 1 /First 4 ",
    b"/Type /XRef /W [1 2 1] ",
    b"/Prev ",
    b"/Pages ",
    b"/Kids [",
    b"/Contents ",
    b"/Resources ",
    b" q ",
    b" Q ",
    b" 1 0 0 1 5 5 cm ",
    b" BT ",
    b" ET ",
    b" (a) Tj ",
    b" [(a) -5 (b)] TJ ",
    b" /F1 12 Tf ",
    b" 0 0 10 10 re ",
    b" f ",
    b" S ",
    b" W n ",
    b" /Im0 Do ",
    b" /Fm0 Do ",
    b" BI /W 1 /H 1 /BPC 8 /CS /G ID x EI ",
    b" /Sh0 sh ",
    b" /GS0 gs ",
    b" 1 0 0 rg ",
    b" /CS0 cs ",
    b" /P0 scn ",
    b" -1 ",
    b" 0 ",
    b" 4294967296 ",
    b" 1e308 ",
    b" -.5 ",
    b" 99999999999999999999 ",
    b"\\",
    b"%",
    b"\r\n",
    b"\0",
];

/// 变一份输入。`other` 是另一份种子，拼接时用；结果不超过 `max_len` 字节。
pub fn mutate(rng: &mut Rng, input: &[u8], other: &[u8], max_len: usize) -> Vec<u8> {
    let mut out = input.to_vec();
    let rounds = 1 + rng.below(4);
    for _ in 0..rounds {
        let len = out.len();
        match rng.below(8) {
            0 if len > 0 => {
                let at = rng.below(len);
                out[at] ^= 1 << rng.below(8);
            }
            1 if len > 0 => {
                let at = rng.below(len);
                out[at] = rng.next_u64() as u8;
            }
            2 => {
                let token = TOKENS[rng.below(TOKENS.len())];
                let at = rng.below(len + 1);
                out.splice(at..at, token.iter().copied());
            }
            3 if len > 0 => {
                let at = rng.below(len);
                let n = 1 + rng.below(16.min(len - at));
                out.drain(at..at + n);
            }
            4 if len > 0 => {
                let at = rng.below(len);
                let n = 1 + rng.below(64.min(len - at));
                let piece = out[at..at + n].to_vec();
                let to = rng.below(len + 1);
                out.splice(to..to, piece);
            }
            5 if !other.is_empty() => {
                // 前一半留自己的，后一半换成另一份的
                let cut = rng.below(len + 1);
                let from = rng.below(other.len());
                out.truncate(cut);
                out.extend_from_slice(&other[from..]);
            }
            6 if len > 0 => {
                // 把一串数字换成边界值
                let at = rng.below(len);
                if let Some(start) = (at..len).find(|&i| out[i].is_ascii_digit()) {
                    let end = (start..len)
                        .find(|&i| !out[i].is_ascii_digit())
                        .unwrap_or(len);
                    let numbers: &[&[u8]] = &[
                        b"0",
                        b"-1",
                        b"4294967295",
                        b"2147483648",
                        b"999999999",
                        b"65536",
                    ];
                    out.splice(
                        start..end,
                        numbers[rng.below(numbers.len())].iter().copied(),
                    );
                }
            }
            _ => {
                let at = rng.below(len + 1);
                let n = 1 + rng.below(8);
                let bytes: Vec<u8> = (0..n).map(|_| rng.next_u64() as u8).collect();
                out.splice(at..at, bytes);
            }
        }
    }
    out.truncate(max_len);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_same_seed_gives_the_same_mutations() {
        let run = |seed| {
            let mut rng = Rng::new(seed);
            (0..50)
                .map(|_| mutate(&mut rng, b"0 0 10 10 re f", b"BT (a) Tj ET", 64))
                .collect::<Vec<_>>()
        };
        assert_eq!(run(7), run(7));
        assert_ne!(run(7), run(8));
        assert!(run(7).iter().all(|input| input.len() <= 64));
    }
}
