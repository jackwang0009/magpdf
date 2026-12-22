//! 设了密码的印章文件 `source.magseal`（《文件私有数据格式规范》9.3），明文是原始的 PNG、JPEG 字节：
//!
//! | 偏移 | 长度 | 内容 |
//! |---|---|---|
//! | 0 | 8 | 魔数 `MAGSEAL1` |
//! | 8 | 4 | Argon2id 内存参数，KiB，小端 |
//! | 12 | 4 | Argon2id 迭代次数，小端 |
//! | 16 | 1 | Argon2id 并行度 |
//! | 17 | 16 | 盐 |
//! | 33 | 12 | AES-256-GCM 随机数 |
//! | 45 | 到文件尾 | 密文，末尾 16 字节是认证标签 |
//!
//! 密钥用 Argon2id（版本 0x13）从密码的 UTF-8 字节派生，没有附加认证数据。文件里读来的东西一律不可信：长度、
//! 魔数、参数不对的当条目坏了，不去算。

use std::fmt;

use aes_gcm::Aes256Gcm;
use aes_gcm::aead::{AeadInOut, KeyInit};
use argon2::{Algorithm, Argon2, Block, Params, Version};
use magpdf_ipc::messages::MAX_IMAGE_FILE_BYTES;
use serde::{Deserialize, Deserializer};
use zeroize::Zeroizing;

use super::LibraryError;

const MAGIC: &[u8; 8] = b"MAGSEAL1";
const SALT_LEN: usize = 16;
const NONCE_LEN: usize = 12;
const KEY_LEN: usize = 32;
const TAG_LEN: usize = 16;
/// 密文之前的部分。
pub(super) const HEADER_LEN: usize = MAGIC.len() + 4 + 4 + 1 + SALT_LEN + NONCE_LEN;
/// 最长的合法文件：最大的原图加密之后。
pub(super) const MAX_LEN: usize = HEADER_LEN + MAX_IMAGE_FILE_BYTES + TAG_LEN;

/// 装着 `plain_len` 字节原图的文件有多长。
pub(super) const fn sealed_len(plain_len: u64) -> u64 {
    (HEADER_LEN + TAG_LEN) as u64 + plain_len
}

/// Argon2id 的成本参数。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Cost {
    pub(super) memory_kib: u32,
    pub(super) iterations: u32,
    pub(super) parallelism: u8,
}

impl Cost {
    /// 写新文件用的：64 MiB、3 次、并行度 1。
    pub(super) const DEFAULT: Self = Self {
        memory_kib: 64 * 1024,
        iterations: 3,
        parallelism: 1,
    };
    // 读文件时认的上限
    const MAX_MEMORY_KIB: u32 = 256 * 1024;
    const MAX_ITERATIONS: u32 = 16;
    const MAX_PARALLELISM: u8 = 4;

    /// 超过上限的、低于 Argon2 下限的（次数或并行度是 0，内存不到并行度的 8 倍）都不收。
    fn params(self) -> Option<Params> {
        if self.memory_kib > Self::MAX_MEMORY_KIB
            || self.iterations > Self::MAX_ITERATIONS
            || self.parallelism > Self::MAX_PARALLELISM
        {
            return None;
        }
        Params::new(
            self.memory_kib,
            self.iterations,
            u32::from(self.parallelism),
            Some(KEY_LEN),
        )
        .ok()
    }
}

/// 界面传来的密码。用完清零，`Debug` 打不出内容。
pub(crate) struct Password(Zeroizing<String>);

impl Password {
    pub(super) fn new(text: String) -> Self {
        Self(Zeroizing::new(text))
    }

    /// 新密码的规矩：6 到 64 个字符（按字符数算，一个汉字算一个），不能有控制字符；前后的空格照算，不裁。
    pub(super) fn acceptable(&self) -> bool {
        (6..=64).contains(&self.0.chars().count()) && !self.0.chars().any(char::is_control)
    }
}

impl<'de> Deserialize<'de> for Password {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        String::deserialize(deserializer).map(Self::new)
    }
}

impl fmt::Debug for Password {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("Password(…)")
    }
}

/// 文件头里读出来的东西。
struct Header {
    params: Params,
    salt: [u8; SALT_LEN],
    nonce: [u8; NONCE_LEN],
}

impl Header {
    /// 魔数和参数说得过去才认。不看密文长度。
    fn parse(bytes: &[u8]) -> Option<Self> {
        let (magic, rest) = bytes.split_first_chunk::<8>()?;
        if magic != MAGIC {
            return None;
        }
        let (memory, rest) = rest.split_first_chunk::<4>()?;
        let (iterations, rest) = rest.split_first_chunk::<4>()?;
        let (&parallelism, rest) = rest.split_first()?;
        let (salt, rest) = rest.split_first_chunk::<SALT_LEN>()?;
        let (nonce, _) = rest.split_first_chunk::<NONCE_LEN>()?;
        let cost = Cost {
            memory_kib: u32::from_le_bytes(*memory),
            iterations: u32::from_le_bytes(*iterations),
            parallelism,
        };
        Some(Self {
            params: cost.params()?,
            salt: *salt,
            nonce: *nonce,
        })
    }
}

/// 文件开头的 [`HEADER_LEN`] 字节是不是一个认得的文件头。
pub(super) fn header_ok(bytes: &[u8]) -> bool {
    Header::parse(bytes).is_some()
}

/// 用密码把原图加密成一个 `.magseal` 文件。每次都用新的随机盐和随机数。
pub(super) fn seal(plain: &[u8], password: &Password, cost: Cost) -> Result<Vec<u8>, LibraryError> {
    let params = cost.params().ok_or(LibraryError::InvalidEntry)?;
    let mut salt = [0; SALT_LEN];
    let mut nonce = [0; NONCE_LEN];
    getrandom::fill(&mut salt)
        .and_then(|()| getrandom::fill(&mut nonce))
        .map_err(|_| LibraryError::Random)?;
    let cipher = cipher(password, &salt, params)?;
    // 明文原地加密；认证标签的位置先留好，中途不会另外搬出一份明文
    let mut body = Zeroizing::new(Vec::with_capacity(plain.len() + TAG_LEN));
    body.extend_from_slice(plain);
    cipher
        .encrypt_in_place(&nonce.into(), b"", &mut *body)
        .map_err(|_| LibraryError::TooLarge)?;
    let mut file = Vec::with_capacity(HEADER_LEN + body.len());
    file.extend_from_slice(MAGIC);
    file.extend_from_slice(&cost.memory_kib.to_le_bytes());
    file.extend_from_slice(&cost.iterations.to_le_bytes());
    file.push(cost.parallelism);
    file.extend_from_slice(&salt);
    file.extend_from_slice(&nonce);
    file.extend_from_slice(&body);
    Ok(file)
}

/// 解开一个 `.magseal` 文件的内容。长度、文件头不对是条目坏了；认证不过就是密码不对。
pub(super) fn open(
    mut file: Vec<u8>,
    password: &Password,
) -> Result<Zeroizing<Vec<u8>>, LibraryError> {
    if !(HEADER_LEN + TAG_LEN..=MAX_LEN).contains(&file.len()) {
        return Err(LibraryError::InvalidEntry);
    }
    let header = Header::parse(&file).ok_or(LibraryError::InvalidEntry)?;
    let cipher = cipher(password, &header.salt, header.params)?;
    file.drain(..HEADER_LEN);
    let mut plain = Zeroizing::new(file);
    cipher
        .decrypt_in_place(&header.nonce.into(), b"", &mut *plain)
        .map_err(|_| LibraryError::PasswordWrong)?;
    Ok(plain)
}

/// 用 Argon2id 从密码派生密钥，建好 AES-256-GCM。派生用的内存和密钥用完清零（轮密钥在丢掉时清零）。
fn cipher(password: &Password, salt: &[u8], params: Params) -> Result<Aes256Gcm, LibraryError> {
    let argon2 = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);
    let blocks = argon2.params().block_count();
    // 自己分配，好清零；分不出来时报错，不让进程退出
    let mut memory = Zeroizing::new(Vec::new());
    memory
        .try_reserve_exact(blocks)
        .map_err(|_| LibraryError::OutOfMemory)?;
    memory.resize(blocks, Block::new());
    let mut key = Zeroizing::new([0; KEY_LEN]);
    argon2
        .hash_password_into_with_memory(
            password.0.as_bytes(),
            salt,
            key.as_mut_slice(),
            memory.as_mut_slice(),
        )
        .map_err(|_| LibraryError::InvalidEntry)?;
    Aes256Gcm::new_from_slice(key.as_slice()).map_err(|_| LibraryError::InvalidEntry)
}
