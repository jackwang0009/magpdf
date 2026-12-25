//! 标准安全处理器（ISO 32000-1 7.6、ISO 32000-2 7.6.4），只为写文件时在加密文件上改几条流、加几个对象
//!（[`super::noprint`]）：从口令推出文件密钥，按对象解开、加上流和字符串。读写层别处仍然不解密。
//!
//! 认 V1、V2（RC4）、V4（RC4 或 AES-128）、V5（AES-256，修订 5、6）。AES 的初始向量按内容算出来，同样的明文写出
//! 同样的密文。

use aes::cipher::{BlockCipherDecrypt, BlockCipherEncrypt, KeyInit};
use aes::{Aes128, Aes256, Block};
use sha2::{Digest, Sha256, Sha384, Sha512};

use super::object::{PdfDict, PdfObject};
use super::reader::PdfDocument;

/// 算法 2 里补口令用的 32 个字节。
const PADDING: [u8; 32] = [
    0x28, 0xbf, 0x4e, 0x5e, 0x4e, 0x75, 0x8a, 0x41, 0x64, 0x00, 0x4e, 0x56, 0xff, 0xfa, 0x01, 0x08,
    0x2e, 0x2e, 0x00, 0xb6, 0xd0, 0x68, 0x3e, 0x80, 0x2f, 0x0c, 0xa9, 0xfe, 0x64, 0x53, 0x69, 0x7a,
];

/// 一类内容（流，或者字符串）怎么加密。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Method {
    Identity,
    Rc4,
    /// AES-CBC，密钥长度跟着密钥走（128 或 256 位）。
    Aes,
}

/// 一份加密文件的文件密钥和加密办法。
#[derive(Debug, Clone)]
pub struct Crypt {
    key: Vec<u8>,
    /// `/V`：5 起对象直接用文件密钥。
    version: i64,
    streams: Method,
    strings: Method,
}

/// 加密字典里推密钥要的几项。
struct Settings {
    version: i64,
    revision: i64,
    /// 文件密钥几个字节。
    length: usize,
    permissions: i32,
    encrypt_metadata: bool,
    owner: Vec<u8>,
    user: Vec<u8>,
    owner_key: Vec<u8>,
    user_key: Vec<u8>,
    id: Vec<u8>,
}

impl Crypt {
    /// 用打开这份文件的口令（打开密码或权限密码都行，没有设打开密码时给空串）推出文件密钥。处理器不认得、
    /// 口令对不上时是 `None`。
    pub fn open(doc: &PdfDocument, password: &str) -> Option<Self> {
        let dict = doc
            .resolve(doc.encrypt.as_ref())
            .and_then(|dict| dict.as_dict().cloned())?;
        let name = |key: &[u8]| {
            doc.resolve(dict.get(key))
                .and_then(|v| v.as_name().map(<[u8]>::to_vec))
        };
        if name(b"Filter").as_deref() != Some(b"Standard") {
            return None;
        }
        let int = |key: &[u8]| doc.resolve(dict.get(key)).and_then(|v| v.as_int());
        let string = |key: &[u8]| {
            doc.resolve(dict.get(key))
                .and_then(|v| v.as_str().map(<[u8]>::to_vec))
                .unwrap_or_default()
        };
        let version = int(b"V").unwrap_or(0);
        let revision = int(b"R").unwrap_or(0);
        let bits = int(b"Length").unwrap_or(40);
        let length = match version {
            1 => 5,
            2 => usize::try_from(bits / 8).ok()?.clamp(5, 16),
            4 => 16,
            5 => 32,
            _ => return None,
        };
        let (streams, strings) = if version >= 4 {
            (
                filter_method(doc, &dict, b"StmF")?,
                filter_method(doc, &dict, b"StrF")?,
            )
        } else {
            (Method::Rc4, Method::Rc4)
        };
        let settings = Settings {
            version,
            revision,
            length,
            // 有的生成器写成无符号数，按 32 位取
            permissions: int(b"P").unwrap_or(0) as i32,
            encrypt_metadata: doc.resolve(dict.get(b"EncryptMetadata"))
                != Some(PdfObject::Bool(false)),
            owner: string(b"O"),
            user: string(b"U"),
            owner_key: string(b"OE"),
            user_key: string(b"UE"),
            id: first_id(doc),
        };
        let key = passwords(password, version)
            .into_iter()
            .find_map(|password| file_key(&settings, &password))?;
        Some(Self {
            key,
            version,
            streams,
            strings,
        })
    }

    /// 解开第 `number` 号对象的流数据。
    pub fn decrypt_stream(&self, number: u32, generation: u16, data: &[u8]) -> Vec<u8> {
        match self.streams {
            Method::Identity => data.to_vec(),
            Method::Rc4 => rc4(&self.object_key(number, generation, false), data),
            Method::Aes => decrypt_aes(&self.object_key(number, generation, true), data),
        }
    }

    /// 给第 `number` 号对象的流数据加密。
    pub fn encrypt_stream(&self, number: u32, generation: u16, data: &[u8]) -> Vec<u8> {
        self.encrypt(self.streams, number, generation, data)
    }

    /// 给写在第 `number` 号对象里的字符串加密。
    pub fn encrypt_string(&self, number: u32, generation: u16, data: &[u8]) -> Vec<u8> {
        self.encrypt(self.strings, number, generation, data)
    }

    fn encrypt(&self, method: Method, number: u32, generation: u16, data: &[u8]) -> Vec<u8> {
        match method {
            Method::Identity => data.to_vec(),
            Method::Rc4 => rc4(&self.object_key(number, generation, false), data),
            Method::Aes => {
                let key = self.object_key(number, generation, true);
                let seed = Sha256::new()
                    .chain_update(&key)
                    .chain_update(number.to_le_bytes())
                    .chain_update(data)
                    .finalize();
                let mut iv = [0; 16];
                iv.copy_from_slice(&seed[..16]);
                let mut out = iv.to_vec();
                out.extend(cbc_encrypt(&key, &iv, &pkcs7(data)));
                out
            }
        }
    }

    /// 算法 1：对象密钥。
    fn object_key(&self, number: u32, generation: u16, aes: bool) -> Vec<u8> {
        if self.version >= 5 {
            return self.key.clone();
        }
        let mut input = self.key.clone();
        input.extend_from_slice(&number.to_le_bytes()[..3]);
        input.extend_from_slice(&generation.to_le_bytes());
        if aes {
            input.extend_from_slice(b"sAlT");
        }
        md5(&input)[..(self.key.len() + 5).min(16)].to_vec()
    }
}

/// `/StmF`、`/StrF` 指的加密过滤器用什么办法；没写的是 `Identity`。不认得的是 `None`。
fn filter_method(doc: &PdfDocument, dict: &PdfDict, key: &[u8]) -> Option<Method> {
    let name = doc
        .resolve(dict.get(key))
        .and_then(|v| v.as_name().map(<[u8]>::to_vec))
        .unwrap_or_else(|| b"Identity".to_vec());
    if name == b"Identity" {
        return Some(Method::Identity);
    }
    let filters = doc.resolve(dict.get(b"CF"))?.as_dict().cloned()?;
    let filter = doc.resolve(filters.get(&name))?.as_dict().cloned()?;
    match doc
        .resolve(filter.get(b"CFM"))
        .and_then(|v| v.as_name().map(<[u8]>::to_vec))
    {
        None => Some(Method::Identity),
        Some(method) => match method.as_slice() {
            b"None" => Some(Method::Identity),
            b"V2" => Some(Method::Rc4),
            b"AESV2" | b"AESV3" => Some(Method::Aes),
            _ => None,
        },
    }
}

/// trailer 里 `/ID` 的第一项。
fn first_id(doc: &PdfDocument) -> Vec<u8> {
    doc.resolve(doc.trailer_dict().get(b"ID"))
        .and_then(|id| {
            let first = id.as_array()?.first()?.clone();
            doc.resolve(Some(&first))?.as_str().map(<[u8]>::to_vec)
        })
        .unwrap_or_default()
}

/// 要试的口令写法：UTF-8；旧的处理器另试 Latin-1（和 PDFium 一样，非 ASCII 的口令两种写法都有人用）。
fn passwords(password: &str, version: i64) -> Vec<Vec<u8>> {
    let mut list = vec![password.as_bytes().to_vec()];
    if version < 5 && !password.is_ascii() && password.chars().all(|c| u32::from(c) <= 0xFF) {
        list.push(password.chars().map(|c| u32::from(c) as u8).collect());
    }
    list
}

fn file_key(settings: &Settings, password: &[u8]) -> Option<Vec<u8>> {
    if settings.version >= 5 {
        return file_key_v5(settings, password);
    }
    user_key(settings, password).or_else(|| {
        // 算法 7：当权限密码，从 O 里解出打开密码
        let mut digest = md5(&pad(password));
        if settings.revision >= 3 {
            for _ in 0..50 {
                digest = md5(&digest);
            }
        }
        let owner_key = &digest[..settings.length];
        let mut user = settings.owner.clone();
        if settings.revision >= 3 {
            for round in (0..20u8).rev() {
                user = rc4(&xor(owner_key, round), &user);
            }
        } else {
            user = rc4(owner_key, &user);
        }
        user_key(settings, &user)
    })
}

/// 算法 2 推出文件密钥，再照算法 4、5 和 `/U` 对（算法 6）：对得上才算数。
fn user_key(settings: &Settings, password: &[u8]) -> Option<Vec<u8>> {
    let mut input = pad(password).to_vec();
    input.extend_from_slice(settings.owner.get(..32)?);
    input.extend_from_slice(&settings.permissions.to_le_bytes());
    input.extend_from_slice(&settings.id);
    if settings.revision >= 4 && !settings.encrypt_metadata {
        input.extend_from_slice(&[0xff; 4]);
    }
    let mut digest = md5(&input);
    if settings.revision >= 3 {
        for _ in 0..50 {
            digest = md5(&digest[..settings.length]);
        }
    }
    let key = digest[..settings.length].to_vec();
    let matches = if settings.revision == 2 {
        rc4(&key, &PADDING) == settings.user
    } else {
        let mut input = PADDING.to_vec();
        input.extend_from_slice(&settings.id);
        let mut check = rc4(&key, &md5(&input));
        for round in 1..20u8 {
            check = rc4(&xor(&key, round), &check);
        }
        settings.user.get(..16) == Some(&check[..])
    };
    matches.then_some(key)
}

/// ISO 32000-2 算法 2.A：AES-256 的文件密钥。
fn file_key_v5(settings: &Settings, password: &[u8]) -> Option<Vec<u8>> {
    let password = &password[..password.len().min(127)];
    let user = settings.user.get(..48)?;
    let owner = settings.owner.get(..48)?;
    let hash = |salt: &[u8], user: &[u8]| {
        if settings.revision >= 6 {
            hash_2b(password, salt, user)
        } else {
            Sha256::digest([password, salt, user].concat()).into()
        }
    };
    let (wrapped, key) = if hash(&user[32..40], &[])[..] == user[..32] {
        (&settings.user_key, hash(&user[40..48], &[]))
    } else if hash(&owner[32..40], user)[..] == owner[..32] {
        (&settings.owner_key, hash(&owner[40..48], user))
    } else {
        return None;
    };
    (wrapped.len() >= 32).then(|| cbc_decrypt(&key, &[0; 16], &wrapped[..32]))
}

/// ISO 32000-2 算法 2.B（修订 6 的口令散列）。
fn hash_2b(password: &[u8], salt: &[u8], user: &[u8]) -> [u8; 32] {
    let mut k = Sha256::digest([password, salt, user].concat()).to_vec();
    let mut round = 0u32;
    loop {
        let repeated = [password, &k, user].concat().repeat(64);
        let mut iv = [0; 16];
        iv.copy_from_slice(&k[16..32]);
        let e = cbc_encrypt(&k[..16], &iv, &repeated);
        k = match e[..16].iter().map(|&b| u32::from(b)).sum::<u32>() % 3 {
            0 => Sha256::digest(&e).to_vec(),
            1 => Sha384::digest(&e).to_vec(),
            _ => Sha512::digest(&e).to_vec(),
        };
        round += 1;
        if round >= 64 && u32::from(e.last().copied().unwrap_or(0)) + 32 <= round {
            break;
        }
    }
    let mut out = [0; 32];
    out.copy_from_slice(&k[..32]);
    out
}

/// 口令补足（或截到）32 字节。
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

fn rc4(key: &[u8], data: &[u8]) -> Vec<u8> {
    let mut s: [u8; 256] = [0; 256];
    for (i, slot) in (0u8..=255).zip(s.iter_mut()) {
        *slot = i;
    }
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
        let mut words = [0u32; 16];
        for (word, bytes) in words.iter_mut().zip(chunk.as_chunks::<4>().0) {
            *word = u32::from_le_bytes(*bytes);
        }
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

/// 16 或 32 字节密钥的 AES 分组加密。
enum Cipher {
    Aes128(Box<Aes128>),
    Aes256(Box<Aes256>),
}

impl Cipher {
    fn new(key: &[u8]) -> Option<Self> {
        match key.len() {
            16 => Aes128::new_from_slice(key)
                .ok()
                .map(|c| Self::Aes128(Box::new(c))),
            32 => Aes256::new_from_slice(key)
                .ok()
                .map(|c| Self::Aes256(Box::new(c))),
            _ => None,
        }
    }

    fn encrypt(&self, block: &mut Block) {
        match self {
            Self::Aes128(cipher) => cipher.encrypt_block(block),
            Self::Aes256(cipher) => cipher.encrypt_block(block),
        }
    }

    fn decrypt(&self, block: &mut Block) {
        match self {
            Self::Aes128(cipher) => cipher.decrypt_block(block),
            Self::Aes256(cipher) => cipher.decrypt_block(block),
        }
    }
}

/// CBC 加密，不补齐（`data` 的长度是 16 的整数倍）。
fn cbc_encrypt(key: &[u8], iv: &[u8; 16], data: &[u8]) -> Vec<u8> {
    let Some(cipher) = Cipher::new(key) else {
        return Vec::new();
    };
    let mut previous = *iv;
    let mut out = Vec::with_capacity(data.len());
    for chunk in data.as_chunks::<16>().0 {
        let mut block = Block::default();
        for (slot, (a, b)) in block.iter_mut().zip(chunk.iter().zip(previous)) {
            *slot = a ^ b;
        }
        cipher.encrypt(&mut block);
        previous.copy_from_slice(&block);
        out.extend_from_slice(&block);
    }
    out
}

/// CBC 解密，不去补齐。
fn cbc_decrypt(key: &[u8], iv: &[u8; 16], data: &[u8]) -> Vec<u8> {
    let Some(cipher) = Cipher::new(key) else {
        return Vec::new();
    };
    let mut previous = *iv;
    let mut out = Vec::with_capacity(data.len());
    for chunk in data.as_chunks::<16>().0 {
        let mut block = Block::default();
        block.copy_from_slice(chunk);
        cipher.decrypt(&mut block);
        for (byte, mask) in block.iter_mut().zip(previous) {
            *byte ^= mask;
        }
        previous.copy_from_slice(chunk);
        out.extend_from_slice(&block);
    }
    out
}

/// 加密流：前 16 个字节是初始向量，末尾是 PKCS#7 补齐。
fn decrypt_aes(key: &[u8], data: &[u8]) -> Vec<u8> {
    let Some((head, body)) = data.split_at_checked(16) else {
        return Vec::new();
    };
    let mut iv = [0; 16];
    iv.copy_from_slice(head);
    let mut out = cbc_decrypt(key, &iv, body);
    if let Some(&add) = out.last() {
        let add = usize::from(add);
        if (1..=16).contains(&add) && add <= out.len() {
            out.truncate(out.len() - add);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hex(bytes: &[u8]) -> String {
        bytes.iter().map(|byte| format!("{byte:02x}")).collect()
    }

    #[test]
    fn md5_and_rc4_match_the_published_vectors() {
        assert_eq!(hex(&md5(b"")), "d41d8cd98f00b204e9800998ecf8427e");
        assert_eq!(hex(&md5(b"abc")), "900150983cd24fb0d6963f7d28e17f72");
        assert_eq!(hex(&md5(&[b'a'; 200])), "887f30b43b2867f4a9accceee7d16e6c");
        assert_eq!(hex(&rc4(b"Key", b"Plaintext")), "bbf316e8d940af0ad3");
    }

    #[test]
    fn aes_round_trips_with_the_padding_it_adds() {
        let key = [7; 32];
        for length in [0, 1, 15, 16, 17, 100] {
            let plain: Vec<u8> = (0..length).map(|i| i as u8).collect();
            let crypt = Crypt {
                key: key.to_vec(),
                version: 5,
                streams: Method::Aes,
                strings: Method::Aes,
            };
            let sealed = crypt.encrypt_stream(3, 0, &plain);
            assert_eq!(sealed.len() % 16, 0);
            assert!(sealed.len() > plain.len() + 16 - 1);
            assert_eq!(crypt.decrypt_stream(3, 0, &sealed), plain);
            assert_eq!(crypt.encrypt_stream(3, 0, &plain), sealed, "写出同样的密文");
        }
    }
}
