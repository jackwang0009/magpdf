//! 测试用的加密 PDF：照 ISO 32000-1 7.6（RC4 40/128 位、AES-128）和 ISO 32000-2 7.6.4（AES-256）的算法生成。
//! 算得对不对由 PDFium 说了算：内容流解错了，页面上就没有那几个对象。
//!
//! 每份一页 200 × 200 pt：一个蓝色矩形、一张 4 × 4 的图片、一行文字。图片和内容流都加密。[`Encrypted::annots`] 时
//! 页上另有两个带蓝色外观（同样加密）的方框批注，在 [30 120 70 160]、[150 20 190 60]。

use aes::cipher::{BlockCipherEncrypt, KeyInit};
use aes::{Aes128, Aes256, Block};
use sha2::{Digest, Sha256, Sha384, Sha512};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Handler {
    /// V1 R2：40 位 RC4，没有第 9–12 位的权限。
    Rc4_40,
    /// V2 R3：128 位 RC4。
    Rc4_128,
    /// V4 R4：128 位 AES（`/AESV2`）。
    Aes128,
    /// V5 R6：256 位 AES（`/AESV3`）。
    Aes256,
}

pub const ALL_HANDLERS: [Handler; 4] = [
    Handler::Rc4_40,
    Handler::Rc4_128,
    Handler::Aes128,
    Handler::Aes256,
];

#[derive(Debug, Clone, Copy)]
pub struct Encrypted<'a> {
    pub handler: Handler,
    /// 打开密码。
    pub user: &'a str,
    /// 权限密码。`None`：没设，按规范 O 用打开密码算（AES-256 按空串算）；`Some("")`：照空串算。
    pub owner: Option<&'a str>,
    /// `/P`，有符号 32 位；-4 是全许可。
    pub permissions: i32,
    /// trailer 里不写 `/ID`，密钥按空的 ID 算（有的生成器写出过这样的文件）。
    pub no_id: bool,
    /// 页上加两个方框批注。
    pub annots: bool,
}

impl<'a> Encrypted<'a> {
    pub fn new(handler: Handler, user: &'a str, owner: &'a str, permissions: i32) -> Self {
        Self {
            handler,
            user,
            owner: Some(owner),
            permissions,
            no_id: false,
            annots: false,
        }
    }

    /// 整份文件。
    pub fn build(&self) -> Vec<u8> {
        let fixed: [u8; 16] = *b"magpdf-test-id!!";
        let id: &[u8] = if self.no_id { &[] } else { &fixed };
        let (key, dict) = self.security(id);
        let content = b"q 0.2 0.4 0.8 rg 20 20 60 40 re f Q \
            q 50 0 0 50 100 100 cm /Im Do Q \
            BT /F1 14 Tf 20 170 Td (Locked) Tj ET";
        let image: Vec<u8> = (0..16u8)
            .flat_map(|i| [i * 16, 255 - i * 16, 128])
            .collect();
        let mut objects: Vec<(String, Option<&[u8]>)> = vec![
            ("<< /Type /Catalog /Pages 2 0 R >>".to_owned(), None),
            ("<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned(), None),
            (
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R \
                 /Resources << /XObject << /Im 5 0 R >> /Font << /F1 6 0 R >> >> >>"
                    .to_owned(),
                None,
            ),
            (String::new(), Some(content.as_slice())),
            (
                "/Type /XObject /Subtype /Image /Width 4 /Height 4 /ColorSpace /DeviceRGB \
                 /BitsPerComponent 8"
                    .to_owned(),
                Some(image.as_slice()),
            ),
            (
                "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_owned(),
                None,
            ),
        ];
        if self.annots {
            objects[2].0 = objects[2]
                .0
                .replace("/Contents 4 0 R", "/Contents 4 0 R /Annots [7 0 R 8 0 R]");
            for rect in ["30 120 70 160", "150 20 190 60"] {
                let annot = format!(
                    "<< /Type /Annot /Subtype /Square /Rect [{rect}] /AP << /N 9 0 R >> >>"
                );
                objects.push((annot, None));
            }
            objects.push((
                "/Type /XObject /Subtype /Form /BBox [0 0 40 40]".to_owned(),
                Some(b"0 0 1 rg 0 0 40 40 re f".as_slice()),
            ));
        }

        let mut pdf = b"%PDF-1.7\n%\xe2\xe3\xcf\xd3\n".to_vec();
        let mut offsets = Vec::new();
        for (index, (body, stream)) in objects.iter().enumerate() {
            let number = u32::try_from(index).unwrap() + 1;
            offsets.push(pdf.len());
            pdf.extend_from_slice(format!("{number} 0 obj\n").as_bytes());
            match stream {
                Some(data) => {
                    let data = self.encrypt_stream(&key, number, data);
                    let length = data.len();
                    pdf.extend_from_slice(
                        format!("<< {body} /Length {length} >>\nstream\n").as_bytes(),
                    );
                    pdf.extend_from_slice(&data);
                    pdf.extend_from_slice(b"\nendstream");
                }
                None => pdf.extend_from_slice(body.as_bytes()),
            }
            pdf.extend_from_slice(b"\nendobj\n");
        }
        let encrypt = objects.len() + 1;
        offsets.push(pdf.len());
        pdf.extend_from_slice(format!("{encrypt} 0 obj\n{dict}\nendobj\n").as_bytes());
        let xref = pdf.len();
        let size = offsets.len() + 1;
        pdf.extend_from_slice(format!("xref\n0 {size}\n0000000000 65535 f \n").as_bytes());
        for offset in offsets {
            pdf.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes());
        }
        let id_entry = if self.no_id {
            String::new()
        } else {
            format!("/ID [<{0}> <{0}>] ", hex(id))
        };
        pdf.extend_from_slice(
            format!(
                "trailer\n<< /Size {size} /Root 1 0 R /Encrypt {encrypt} 0 R {id_entry}\
                 >>\nstartxref\n{xref}\n%%EOF\n"
            )
            .as_bytes(),
        );
        pdf
    }

    /// 文件密钥和加密字典。
    fn security(&self, id: &[u8]) -> (Vec<u8>, String) {
        if self.handler == Handler::Aes256 {
            return self.security_r6();
        }
        let (revision, version, length) = match self.handler {
            Handler::Rc4_40 => (2, 1, 5),
            Handler::Rc4_128 => (3, 2, 16),
            _ => (4, 4, 16),
        };
        // 算法 3：O
        let owner = self.owner.unwrap_or(self.user);
        let mut digest = md5(&pad(owner.as_bytes()));
        if revision >= 3 {
            for _ in 0..50 {
                digest = md5(&digest);
            }
        }
        let owner_key = &digest[..length];
        let mut o = rc4(owner_key, &pad(self.user.as_bytes()));
        if revision >= 3 {
            for round in 1..=19u8 {
                o = rc4(&xor(owner_key, round), &o);
            }
        }
        // 算法 2：文件密钥
        let mut input = pad(self.user.as_bytes()).to_vec();
        input.extend_from_slice(&o);
        input.extend_from_slice(&self.permissions.to_le_bytes());
        input.extend_from_slice(id);
        let mut digest = md5(&input);
        if revision >= 3 {
            for _ in 0..50 {
                digest = md5(&digest[..length]);
            }
        }
        let key = digest[..length].to_vec();
        // 算法 4、5：U
        let u = if revision == 2 {
            rc4(&key, &PADDING)
        } else {
            let mut input = PADDING.to_vec();
            input.extend_from_slice(id);
            let mut u = rc4(&key, &md5(&input));
            for round in 1..=19u8 {
                u = rc4(&xor(&key, round), &u);
            }
            u.extend_from_slice(&[0; 16]);
            u
        };
        let filters = if revision == 4 {
            " /CF << /StdCF << /CFM /AESV2 /Length 16 /AuthEvent /DocOpen >> >> /StmF /StdCF \
             /StrF /StdCF"
        } else {
            ""
        };
        let dict = format!(
            "<< /Filter /Standard /V {version} /R {revision} /Length {bits} /P {p} /O <{o}> \
             /U <{u}>{filters} >>",
            bits = length * 8,
            p = self.permissions,
            o = hex(&o),
            u = hex(&u),
        );
        (key, dict)
    }

    /// AES-256（R6）：算法 2.B、8、9、10。文件密钥和盐用固定值，测试可以重现。
    fn security_r6(&self) -> (Vec<u8>, String) {
        let key: Vec<u8> = (0..32u8)
            .map(|i| i.wrapping_mul(7).wrapping_add(3))
            .collect();
        let user = self.user.as_bytes();
        let owner = self.owner.unwrap_or("").as_bytes();
        let (uvs, uks) = (*b"uvsalt01", *b"uksalt01");
        let (ovs, oks) = (*b"ovsalt01", *b"oksalt01");

        let mut u = hash_2b(user, &uvs, &[]).to_vec();
        u.extend_from_slice(&uvs);
        u.extend_from_slice(&uks);
        let ue = cbc256(&hash_2b(user, &uks, &[]), &[0; 16], &key);
        let mut o = hash_2b(owner, &ovs, &u).to_vec();
        o.extend_from_slice(&ovs);
        o.extend_from_slice(&oks);
        let oe = cbc256(&hash_2b(owner, &oks, &u), &[0; 16], &key);
        let mut perms = self.permissions.to_le_bytes().to_vec();
        perms.extend_from_slice(&[0xff, 0xff, 0xff, 0xff, b'T', b'a', b'd', b'b', 1, 2, 3, 4]);
        let mut block = Block::default();
        block.copy_from_slice(&perms);
        Aes256::new_from_slice(&key)
            .unwrap()
            .encrypt_block(&mut block);

        let dict = format!(
            "<< /Filter /Standard /V 5 /R 6 /Length 256 /CF << /StdCF << /CFM /AESV3 /Length 32 \
             >> >> /StmF /StdCF /StrF /StdCF /P {p} /O <{o}> /U <{u}> /OE <{oe}> /UE <{ue}> \
             /Perms <{perms}> >>",
            p = self.permissions,
            o = hex(&o),
            u = hex(&u),
            oe = hex(&oe),
            ue = hex(&ue),
            perms = hex(&block),
        );
        (key, dict)
    }

    /// 第 `number` 号对象的流数据。
    fn encrypt_stream(&self, key: &[u8], number: u32, data: &[u8]) -> Vec<u8> {
        let iv = [number as u8 ^ 0x5a; 16];
        if self.handler == Handler::Aes256 {
            let mut out = iv.to_vec();
            out.extend(cbc256(key, &iv, &pkcs7(data)));
            return out;
        }
        // 算法 1：对象密钥
        let mut input = key.to_vec();
        input.extend_from_slice(&number.to_le_bytes()[..3]);
        input.extend_from_slice(&[0, 0]);
        if self.handler == Handler::Aes128 {
            input.extend_from_slice(b"sAlT");
        }
        let object_key = md5(&input)[..(key.len() + 5).min(16)].to_vec();
        if self.handler == Handler::Aes128 {
            let mut out = iv.to_vec();
            let cipher = Aes128::new_from_slice(&object_key).unwrap();
            out.extend(cbc(&iv, &pkcs7(data), |block| cipher.encrypt_block(block)));
            out
        } else {
            rc4(&object_key, data)
        }
    }
}

const PADDING: [u8; 32] = [
    0x28, 0xbf, 0x4e, 0x5e, 0x4e, 0x75, 0x8a, 0x41, 0x64, 0x00, 0x4e, 0x56, 0xff, 0xfa, 0x01, 0x08,
    0x2e, 0x2e, 0x00, 0xb6, 0xd0, 0x68, 0x3e, 0x80, 0x2f, 0x0c, 0xa9, 0xfe, 0x64, 0x53, 0x69, 0x7a,
];

/// 密码补足（或截到）32 字节。
fn pad(password: &[u8]) -> [u8; 32] {
    let mut out = [0; 32];
    for (slot, byte) in out.iter_mut().zip(password.iter().chain(PADDING.iter())) {
        *slot = *byte;
    }
    out
}

fn xor(key: &[u8], value: u8) -> Vec<u8> {
    key.iter().map(|byte| byte ^ value).collect()
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn rc4(key: &[u8], data: &[u8]) -> Vec<u8> {
    let mut s: Vec<u8> = (0..=255).collect();
    let mut j = 0u8;
    for i in 0..256 {
        j = j.wrapping_add(s[i]).wrapping_add(key[i % key.len()]);
        s.swap(i, usize::from(j));
    }
    let (mut i, mut j) = (0u8, 0u8);
    data.iter()
        .map(|byte| {
            i = i.wrapping_add(1);
            j = j.wrapping_add(s[usize::from(i)]);
            s.swap(usize::from(i), usize::from(j));
            byte ^ s[usize::from(s[usize::from(i)].wrapping_add(s[usize::from(j)]))]
        })
        .collect()
}

/// RFC 1321。
fn md5(data: &[u8]) -> [u8; 16] {
    const SHIFTS: [[u32; 4]; 4] = [
        [7, 12, 17, 22],
        [5, 9, 14, 20],
        [4, 11, 16, 23],
        [6, 10, 15, 21],
    ];
    let mut state: [u32; 4] = [0x6745_2301, 0xefcd_ab89, 0x98ba_dcfe, 0x1032_5476];
    let mut message = data.to_vec();
    message.push(0x80);
    while message.len() % 64 != 56 {
        message.push(0);
    }
    message.extend_from_slice(&(data.len() as u64 * 8).to_le_bytes());
    for chunk in message.as_chunks::<64>().0 {
        let words: Vec<u32> = chunk
            .as_chunks::<4>()
            .0
            .iter()
            .map(|word| u32::from_le_bytes(*word))
            .collect();
        let [mut a, mut b, mut c, mut d] = state;
        for i in 0..64u32 {
            let round = i / 16;
            let (f, g) = match round {
                0 => ((b & c) | (!b & d), i),
                1 => ((d & b) | (!d & c), (5 * i + 1) % 16),
                2 => (b ^ c ^ d, (3 * i + 5) % 16),
                _ => (c ^ (b | !d), (7 * i) % 16),
            };
            let constant = (f64::from(i + 1).sin().abs() * 4_294_967_296.0) as u32;
            let sum = a
                .wrapping_add(f)
                .wrapping_add(constant)
                .wrapping_add(words[g as usize]);
            a = d;
            d = c;
            c = b;
            b = b.wrapping_add(sum.rotate_left(SHIFTS[round as usize][i as usize % 4]));
        }
        for (slot, value) in state.iter_mut().zip([a, b, c, d]) {
            *slot = slot.wrapping_add(value);
        }
    }
    let mut out = [0; 16];
    for (chunk, value) in out.as_chunks_mut::<4>().0.iter_mut().zip(state) {
        *chunk = value.to_le_bytes();
    }
    out
}

/// PKCS#7 补齐到 16 字节的整数倍。
fn pkcs7(data: &[u8]) -> Vec<u8> {
    let add = 16 - data.len() % 16;
    let mut out = data.to_vec();
    out.extend(std::iter::repeat_n(add as u8, add));
    out
}

/// CBC 模式（不补齐，`data` 的长度是 16 的整数倍）。
fn cbc(iv: &[u8; 16], data: &[u8], encrypt: impl Fn(&mut Block)) -> Vec<u8> {
    let mut previous = *iv;
    let mut out = Vec::with_capacity(data.len());
    for chunk in data.as_chunks::<16>().0 {
        let mut block = Block::default();
        for (slot, (a, b)) in block.iter_mut().zip(chunk.iter().zip(previous)) {
            *slot = a ^ b;
        }
        encrypt(&mut block);
        previous.copy_from_slice(&block);
        out.extend_from_slice(&block);
    }
    out
}

fn cbc256(key: &[u8], iv: &[u8; 16], data: &[u8]) -> Vec<u8> {
    let cipher = Aes256::new_from_slice(key).unwrap();
    cbc(iv, data, |block| cipher.encrypt_block(block))
}

/// ISO 32000-2 算法 2.B（R6 的密码散列）。
fn hash_2b(password: &[u8], salt: &[u8], user: &[u8]) -> [u8; 32] {
    let mut k = Sha256::digest([password, salt, user].concat()).to_vec();
    let mut round = 0u32;
    loop {
        let once = [password, &k, user].concat();
        let repeated = once.repeat(64);
        let cipher = Aes128::new_from_slice(&k[..16]).unwrap();
        let iv: [u8; 16] = k[16..32].try_into().unwrap();
        let e = cbc(&iv, &repeated, |block| cipher.encrypt_block(block));
        k = match e[..16].iter().map(|&b| u32::from(b)).sum::<u32>() % 3 {
            0 => Sha256::digest(&e).to_vec(),
            1 => Sha384::digest(&e).to_vec(),
            _ => Sha512::digest(&e).to_vec(),
        };
        round += 1;
        if round >= 64 && u32::from(*e.last().unwrap()) <= round - 32 {
            break;
        }
    }
    k[..32].try_into().unwrap()
}
