//! 本机的印章和签名图像。每个条目是一个独立目录（《文件私有数据格式规范》9.2、9.3）：`entry.json` 记名称、类别和
//! 缩略图，原始的 PNG、JPEG 在 `source.bin` 里；设了密码的没有 `source.bin`，原图加密在 `source.magseal` 里
//! （[`seal`]），缩略图换成很小的一张。
//!
//! 两条规矩：任何一步中断（断电、出错）都不能丢用户的印章；设了密码以后磁盘上不能留下看得清的印章。做法：
//! - 新条目在临时目录里写好了整个改名过去；改已有条目时，每个文件先写临时名、落盘，再改名换上。
//! - 设没设密码只看 `entry.json`：设密码时密文写好、比过了才换它，最后删原图；去掉密码时原图写好了才换它，最后删
//!   密文。停在中间哪一步，多出来的那个文件都在下次打开条目时收拾掉（[`StampLibrary::tidy`]）。
//! - 列出、读取在内的所有操作都先拿根目录下的锁文件，两个窗口、两份程序不会同时动印章库。

mod seal;
#[cfg(test)]
mod tests;

use std::fs::{self, File};
use std::io::{self, Cursor, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use base64::{Engine as _, engine::general_purpose::STANDARD};
use image::{DynamicImage, ImageDecoder, ImageFormat, ImageReader, Limits};
use magpdf_ipc::messages::{ErrorCode, MAX_IMAGE_FILE_BYTES, RpcError};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::State;
use zeroize::{Zeroize, Zeroizing};

use self::seal::{Cost, Password};

const ENTRY: &str = "entry.json";
const SOURCE: &str = "source.bin";
const SEALED: &str = "source.magseal";
/// 印章库根目录下的锁文件。
const LOCK: &str = ".lock";
/// 导入、移除时临时目录名的开头。
const PENDING: &str = ".pending-";
/// 移除时条目目录先挪进临时目录，叫这个名字。
const REMOVED: &str = "removed";
/// 写到一半、还没改名换上的文件的后缀。
const TEMP_SUFFIX: &str = ".tmp";
const MAX_ENTRY_BYTES: u64 = 256 * 1024;
/// 缩略图长边的像素数。
const THUMBNAIL_SIDE: u32 = 112;
/// 设了密码的印章的缩略图长边：只看得出颜色和大概的形状。
const SEALED_THUMBNAIL_SIDE: u32 = 16;
static NEXT_TEMP: AtomicU64 = AtomicU64::new(0);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum StampKind {
    Seal,
    Signature,
}

impl StampKind {
    fn directory(self) -> &'static str {
        match self {
            Self::Seal => "seal",
            Self::Signature => "signature",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StampEntry {
    id: String,
    name: String,
    kind: StampKind,
    mime: String,
    thumbnail: String,
    /// 设了密码。以前存的条目没有这一项，当没设。
    #[serde(default)]
    protected: bool,
}

#[derive(Serialize)]
pub(crate) struct StampSource {
    name: String,
    mime: String,
    data: String,
}

impl Drop for StampSource {
    /// 交给界面之后清掉这一份：设了密码的印章解出来的就是它。
    fn drop(&mut self) {
        self.data.zeroize();
    }
}

#[derive(Debug, thiserror::Error)]
enum LibraryError {
    #[error("无法读取或写入印章库")]
    Io(#[from] io::Error),
    #[error("印章库条目已损坏")]
    InvalidEntry,
    #[error("这条记录已从印章库移除")]
    Missing,
    #[error("单张图片不能超过 24 MiB")]
    TooLarge,
    #[error("请选择能正常打开的 PNG 或 JPEG，像素总数不超过 3200 万")]
    InvalidImage,
    #[error("这枚印章设了密码")]
    PasswordNeeded,
    #[error("密码不对")]
    PasswordWrong,
    #[error("密码要 6 到 64 个字符")]
    PasswordRule,
    #[error("内存不够，处理不了这枚印章")]
    OutOfMemory,
    #[error("系统没有给出随机数，密码没有设上")]
    Random,
}

/// 给界面的错误（《接口协议》第 8 节）。`message` 直接给用户看；密码不进错误文字，也不进日志。
impl From<LibraryError> for RpcError {
    fn from(error: LibraryError) -> Self {
        let code = match &error {
            LibraryError::Io(source) => {
                tracing::warn!("印章库读写失败：{source}");
                ErrorCode::WriteFailed
            }
            LibraryError::InvalidEntry => ErrorCode::FileDamaged,
            LibraryError::Missing => ErrorCode::FileNotFound,
            LibraryError::TooLarge | LibraryError::InvalidImage | LibraryError::PasswordRule => {
                ErrorCode::InvalidArgument
            }
            LibraryError::PasswordNeeded | LibraryError::PasswordWrong => ErrorCode::SealPassword,
            LibraryError::OutOfMemory | LibraryError::Random => ErrorCode::Internal,
        };
        RpcError::new(code, error.to_string())
    }
}

#[derive(Clone)]
pub(crate) struct StampLibrary {
    root: PathBuf,
    /// 设密码时派生密钥的成本。测试给小的。
    cost: Cost,
    disk: Disk,
}

impl StampLibrary {
    pub(crate) fn new(roaming: &Path) -> Self {
        Self {
            root: roaming.join("components").join("stamp-images"),
            cost: Cost::DEFAULT,
            disk: Disk::default(),
        }
    }

    fn list(&self) -> Result<Vec<StampEntry>, LibraryError> {
        // 目录还没有时返回空，不为了列一下就建目录
        let Some(_lock) = self.lock().optional()? else {
            return Ok(Vec::new());
        };
        self.sweep();
        let mut entries = Vec::new();
        for kind in [StampKind::Seal, StampKind::Signature] {
            let directory = self.root.join(kind.directory());
            let children = match fs::read_dir(directory) {
                Ok(iter) => iter,
                Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
                Err(error) => return Err(error.into()),
            };
            for child in children {
                let child = child?;
                let id = child.file_name();
                if child.file_type()?.is_dir()
                    && let Some(id) = id.to_str()
                    && valid_id(id)
                {
                    match self.open_entry(&child.path(), kind, id) {
                        Ok(entry) => entries.push(entry),
                        Err(LibraryError::Missing) => continue,
                        Err(error) => return Err(error),
                    }
                }
            }
        }
        entries.sort_unstable_by(|a, b| a.name.cmp(&b.name).then_with(|| a.id.cmp(&b.id)));
        Ok(entries)
    }

    fn import(&self, kind: StampKind, name: &str, data: &str) -> Result<StampEntry, LibraryError> {
        if data.len() > MAX_IMAGE_FILE_BYTES.div_ceil(3) * 4 {
            return Err(LibraryError::TooLarge);
        }
        let bytes = Zeroizing::new(
            STANDARD
                .decode(data)
                .map_err(|_| LibraryError::InvalidImage)?,
        );
        if bytes.len() > MAX_IMAGE_FILE_BYTES {
            return Err(LibraryError::TooLarge);
        }
        let id = sha256(&bytes);
        let directory = self.root.join(kind.directory());
        let target = directory.join(&id);
        self.disk.create_dir_all(&self.root)?;
        let _lock = self.lock()?;
        match self.open_entry(&target, kind, &id) {
            // 库里已经有这张图：返回原来那条，设了密码的还是设了密码的
            Ok(entry) => return Ok(entry),
            Err(LibraryError::Missing) => {}
            Err(error) => return Err(error),
        }
        let (mime, thumbnail) = make_thumbnail(&bytes, THUMBNAIL_SIDE)?;
        let name: String = name
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or_default()
            .chars()
            .filter(|c| !c.is_control())
            .take(180)
            .collect();
        let entry = StampEntry {
            id,
            name: if name.trim().is_empty() {
                "未命名图片".to_owned()
            } else {
                name
            },
            kind,
            mime: mime.to_owned(),
            thumbnail,
            protected: false,
        };
        let staging = StagingDir::new(&self.disk, &directory)?;
        self.disk.write_new(&staging.path.join(SOURCE), &bytes)?;
        self.disk
            .write_new(&staging.path.join(ENTRY), &encode(&entry)?)?;
        match self.disk.rename(&staging.path, &target) {
            Ok(()) => Ok(entry),
            Err(error) => match read_entry(&target, kind, &entry.id) {
                Ok(existing) => Ok(existing), // 同一文件被另一窗口同时导入。
                Err(LibraryError::Missing) => Err(error.into()),
                Err(entry_error) => Err(entry_error),
            },
        }
    }

    /// `password` 只有设了密码的条目要；没设密码的不看。
    fn read(
        &self,
        kind: StampKind,
        id: &str,
        password: Option<&Password>,
    ) -> Result<StampSource, LibraryError> {
        let target = self.entry_dir(kind, id)?;
        let _lock = self.lock().optional()?.ok_or(LibraryError::Missing)?;
        let entry = self.open_entry(&target, kind, id)?;
        let bytes = if entry.protected {
            unseal(&target, id, password.ok_or(LibraryError::PasswordNeeded)?)?
        } else {
            read_source(&target, id)?
        };
        Ok(StampSource {
            name: entry.name,
            mime: entry.mime,
            data: STANDARD.encode(bytes.as_slice()),
        })
    }

    /// `next` 有值是设成它，没有是去掉密码。已经设了密码的，`current` 要给对；没设的不看。
    fn set_password(
        &self,
        kind: StampKind,
        id: &str,
        current: Option<&Password>,
        next: Option<&Password>,
    ) -> Result<StampEntry, LibraryError> {
        let target = self.entry_dir(kind, id)?;
        let _lock = self.lock().optional()?.ok_or(LibraryError::Missing)?;
        let entry = self.open_entry(&target, kind, id)?;
        if next.is_some_and(|next| !next.acceptable()) {
            return Err(LibraryError::PasswordRule);
        }
        if !entry.protected {
            return match next {
                Some(next) => self.protect(&target, entry, next),
                None => Ok(entry),
            };
        }
        // 换、去掉都要先用现在的密码解开
        let plain = unseal(&target, id, current.ok_or(LibraryError::PasswordNeeded)?)?;
        match next {
            Some(next) => {
                // 条目说明不用改：换上新的密文就是换好了
                self.write_sealed(&target, &plain, next)?;
                Ok(entry)
            }
            None => self.unprotect(&target, entry, &plain),
        }
    }

    /// 给没设密码的条目设上：密文写好、读回来比过，才换条目说明，最后删原图。
    fn protect(
        &self,
        dir: &Path,
        before: StampEntry,
        password: &Password,
    ) -> Result<StampEntry, LibraryError> {
        // 导入断了留下的临时目录里也可能是这张图
        self.sweep();
        let plain = read_source(dir, &before.id)?;
        let (_, thumbnail) = make_thumbnail(&plain, SEALED_THUMBNAIL_SIDE)?;
        let entry = StampEntry {
            thumbnail,
            protected: true,
            ..before.clone()
        };
        let written = self
            .write_sealed(dir, &plain, password)
            .and_then(|()| self.write_entry(dir, &entry));
        if let Err(error) = written {
            self.settle(dir, &before);
            return Err(error);
        }
        if let Err(error) = self.disk.remove_file(&dir.join(SOURCE)) {
            // 原图删不掉：把条目改回没设密码的样子，免得说是设了密码，旁边却躺着看得清的原图
            let _ = self.write_entry(dir, &before);
            self.settle(dir, &before);
            return Err(error.into());
        }
        Ok(entry)
    }

    /// 去掉密码：先写回原图、读回来比过，再换条目说明（缩略图换回清楚的），最后删密文。
    fn unprotect(
        &self,
        dir: &Path,
        before: StampEntry,
        plain: &[u8],
    ) -> Result<StampEntry, LibraryError> {
        let (_, thumbnail) = make_thumbnail(plain, THUMBNAIL_SIDE)?;
        let entry = StampEntry {
            thumbnail,
            protected: false,
            ..before.clone()
        };
        let written = self
            .replace(dir, SOURCE, plain, |temp| {
                if *Zeroizing::new(self.disk.read_back(temp)?) == plain {
                    Ok(())
                } else {
                    Err(io::Error::other("写回的原图和解出来的对不上").into())
                }
            })
            .and_then(|()| self.write_entry(dir, &entry));
        if let Err(error) = written {
            self.settle(dir, &before);
            return Err(error);
        }
        // 密文删不掉也不算错：条目已经改好了，下次打开时再删
        let _ = self.disk.remove_file(&dir.join(SEALED));
        Ok(entry)
    }

    /// 把原图加密写成 `source.magseal`：写进临时文件，读回来用同一个密码解开、和原图逐字节比过，再换上去。换密码时
    /// 旧密文一直好好的，直到换上新的。
    fn write_sealed(
        &self,
        dir: &Path,
        plain: &[u8],
        password: &Password,
    ) -> Result<(), LibraryError> {
        let file = seal::seal(plain, password, self.cost)?;
        self.replace(dir, SEALED, &file, |temp| {
            match seal::open(self.disk.read_back(temp)?, password) {
                Ok(back) if back.as_slice() == plain => Ok(()),
                Err(error @ LibraryError::OutOfMemory) => Err(error),
                _ => Err(io::Error::other("写下的密文读回来和原图对不上").into()),
            }
        })
    }

    fn write_entry(&self, dir: &Path, entry: &StampEntry) -> Result<(), LibraryError> {
        self.replace(dir, ENTRY, &encode(entry)?, |_| Ok(()))
    }

    /// 写临时文件、落盘，`check` 过了再改名换上去：`dir` 里的 `name` 要么还是原来的内容，要么是 `bytes`。没换上去
    /// 就删掉临时文件。
    fn replace(
        &self,
        dir: &Path,
        name: &str,
        bytes: &[u8],
        check: impl FnOnce(&Path) -> Result<(), LibraryError>,
    ) -> Result<(), LibraryError> {
        let n = NEXT_TEMP.fetch_add(1, Ordering::Relaxed);
        let temp = dir.join(format!(".{name}.{}-{n}{TEMP_SUFFIX}", std::process::id()));
        let replaced = self
            .disk
            .write_new(&temp, bytes)
            .map_err(LibraryError::from)
            .and_then(|()| check(&temp))
            .and_then(|()| {
                self.disk
                    .rename(&temp, &dir.join(name))
                    .map_err(LibraryError::from)
            });
        if replaced.is_err() {
            let _ = self.disk.remove_file(&temp);
        }
        replaced
    }

    fn remove(&self, kind: StampKind, id: &str) -> Result<(), LibraryError> {
        let target = self.entry_dir(kind, id)?;
        let Some(_lock) = self.lock().optional()? else {
            return Ok(());
        };
        let Some(info) = fs::symlink_metadata(&target).optional()? else {
            return Ok(());
        };
        if !info.is_dir() || info.file_type().is_symlink() {
            return Err(LibraryError::InvalidEntry);
        }
        // 先从库中摘下整条记录，再删除里面的文件，列表不会看到部分删除的条目。删到一半断了，下次列出时接着删。
        let parent = self.root.join(kind.directory());
        let staging = StagingDir::new(&self.disk, &parent)?;
        let removed = staging.path.join(REMOVED);
        if self.disk.rename(&target, &removed).optional()?.is_some() {
            self.disk.clear(&removed)?;
        }
        Ok(())
    }

    fn entry_dir(&self, kind: StampKind, id: &str) -> Result<PathBuf, LibraryError> {
        if !valid_id(id) {
            return Err(LibraryError::InvalidEntry);
        }
        Ok(self.root.join(kind.directory()).join(id))
    }

    /// 拿印章库的锁（跨进程的），返回的文件关掉时放开。根目录还没有时是 `NotFound`。
    fn lock(&self) -> io::Result<File> {
        let file = File::options()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(self.root.join(LOCK))?;
        file.lock()?;
        Ok(file)
    }

    /// 读一个条目的说明，顺手收拾上次中断留下的东西。调用的人拿着锁。
    fn open_entry(
        &self,
        dir: &Path,
        kind: StampKind,
        id: &str,
    ) -> Result<StampEntry, LibraryError> {
        let entry = read_entry(dir, kind, id)?;
        self.tidy(dir, &entry);
        Ok(entry)
    }

    /// 删掉导入、移除做到一半断了留下的临时目录（里面可能有原图）。调用的人拿着锁，不会是别人正在用的。
    fn sweep(&self) {
        for kind in [StampKind::Seal, StampKind::Signature] {
            let directory = self.root.join(kind.directory());
            for child in fs::read_dir(directory).into_iter().flatten().flatten() {
                let pending = child
                    .file_name()
                    .to_str()
                    .is_some_and(|name| name.starts_with(PENDING));
                if pending
                    && child.file_type().is_ok_and(|found| found.is_dir())
                    && self.disk.clear(&child.path()).is_err()
                {
                    tracing::warn!("印章库里上次留下的临时目录没删掉，下次再删");
                }
            }
        }
    }

    /// 出错之后收拾自己写的半成品：按磁盘上现在的条目说明收拾，说明换没换成都对。
    fn settle(&self, dir: &Path, before: &StampEntry) {
        if let Ok(now) = read_entry(dir, before.kind, &before.id) {
            self.tidy(dir, &now);
        }
    }

    /// 收拾一个条目里多出来的东西（拿着锁）：写到一半的临时文件；设了密码的旁边没删掉的原图；没设密码的旁边没删掉
    /// 的密文。删不掉不算错，下次打开时再删。
    fn tidy(&self, dir: &Path, entry: &StampEntry) {
        for child in fs::read_dir(dir).into_iter().flatten().flatten() {
            if child.file_name().to_str().is_some_and(is_temp) {
                let _ = self.disk.remove_file(&child.path());
            }
        }
        let source = dir.join(SOURCE);
        let sealed = dir.join(SEALED);
        let leftover = if entry.protected {
            // 密文看着是完整的才删原图：坏了的话原图留着，免得印章丢了
            sealed_is_complete(&sealed, &source).then_some(source)
        } else {
            // 原图好好的，密文就是没换上、没删掉的
            (sealed.exists() && read_source(dir, &entry.id).is_ok()).then_some(sealed)
        };
        if let Some(leftover) = leftover
            && self.disk.remove_file(&leftover).is_err()
        {
            tracing::warn!("印章库里上次留下的文件没删掉，下次再删");
        }
    }
}

fn valid_id(id: &str) -> bool {
    id.len() == 64
        && id
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}

fn sha256(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn is_temp(name: &str) -> bool {
    name.starts_with('.') && name.ends_with(TEMP_SUFFIX)
}

fn encode(entry: &StampEntry) -> Result<Vec<u8>, LibraryError> {
    serde_json::to_vec(entry).map_err(|_| LibraryError::InvalidEntry)
}

fn read_entry(path: &Path, kind: StampKind, id: &str) -> Result<StampEntry, LibraryError> {
    let info = fs::symlink_metadata(path)
        .optional()?
        .ok_or(LibraryError::Missing)?;
    if !info.is_dir() || info.file_type().is_symlink() {
        return Err(LibraryError::InvalidEntry);
    }
    let mut entry = Vec::new();
    File::open(path.join(ENTRY))
        .optional()?
        .ok_or(LibraryError::Missing)?
        .take(MAX_ENTRY_BYTES + 1)
        .read_to_end(&mut entry)?;
    if entry.len() as u64 > MAX_ENTRY_BYTES {
        return Err(LibraryError::InvalidEntry);
    }
    let entry: StampEntry =
        serde_json::from_slice(&entry).map_err(|_| LibraryError::InvalidEntry)?;
    if entry.id != id
        || entry.kind != kind
        || !matches!(entry.mime.as_str(), "image/png" | "image/jpeg")
    {
        return Err(LibraryError::InvalidEntry);
    }
    Ok(entry)
}

/// 读一个条目里的文件。没有、超过 `max` 字节都算条目坏了。按大小留好地方，读原图时不会中途另外搬出一份。
fn read_file(path: &Path, max: usize) -> Result<Vec<u8>, LibraryError> {
    let file = File::open(path)
        .optional()?
        .ok_or(LibraryError::InvalidEntry)?;
    let size = usize::try_from(file.metadata()?.len()).unwrap_or(usize::MAX);
    if size > max {
        return Err(LibraryError::InvalidEntry);
    }
    let mut bytes = Vec::with_capacity(size + 1);
    file.take(max as u64 + 1).read_to_end(&mut bytes)?;
    if bytes.len() > max {
        return Err(LibraryError::InvalidEntry);
    }
    Ok(bytes)
}

/// 没设密码的条目的原图，和条目编号（原图的 SHA-256）核对过。
fn read_source(dir: &Path, id: &str) -> Result<Zeroizing<Vec<u8>>, LibraryError> {
    let bytes = Zeroizing::new(read_file(&dir.join(SOURCE), MAX_IMAGE_FILE_BYTES)?);
    if sha256(&bytes) != id {
        return Err(LibraryError::InvalidEntry);
    }
    Ok(bytes)
}

/// 解开设了密码的条目的原图，同样核对过。
fn unseal(dir: &Path, id: &str, password: &Password) -> Result<Zeroizing<Vec<u8>>, LibraryError> {
    let bytes = seal::open(read_file(&dir.join(SEALED), seal::MAX_LEN)?, password)?;
    if sha256(&bytes) != id {
        return Err(LibraryError::InvalidEntry);
    }
    Ok(bytes)
}

/// 密文文件看着是完整的：文件头认得，长度正好装得下旁边这份原图。
fn sealed_is_complete(sealed: &Path, source: &Path) -> bool {
    let (Ok(source), Ok(mut sealed)) = (fs::metadata(source), File::open(sealed)) else {
        return false;
    };
    let mut header = [0; seal::HEADER_LEN];
    sealed
        .metadata()
        .is_ok_and(|info| info.len() == seal::sealed_len(source.len()))
        && sealed.read_exact(&mut header).is_ok()
        && seal::header_ok(&header)
}

/// PNG、JPEG 的类型，和长边 `side` 像素的 PNG 缩略图（Base64，按拍摄方向转正）。
fn make_thumbnail(bytes: &[u8], side: u32) -> Result<(&'static str, String), LibraryError> {
    let invalid = |_| LibraryError::InvalidImage;
    let format = image::guess_format(bytes).map_err(invalid)?;
    let mime = match format {
        ImageFormat::Png => "image/png",
        ImageFormat::Jpeg => "image/jpeg",
        _ => return Err(LibraryError::InvalidImage),
    };
    let mut reader = ImageReader::with_format(Cursor::new(bytes), format);
    let mut limits = Limits::default();
    limits.max_image_width = Some(32_768);
    limits.max_image_height = Some(32_768);
    reader.limits(limits);
    let mut decoder = reader.into_decoder().map_err(invalid)?;
    let (width, height) = decoder.dimensions();
    if width == 0 || height == 0 || u64::from(width) * u64::from(height) > 32_000_000 {
        return Err(LibraryError::InvalidImage);
    }
    let orientation = decoder.orientation().map_err(invalid)?;
    let mut thumbnail = DynamicImage::from_decoder(decoder)
        .map_err(invalid)?
        .thumbnail(side, side);
    thumbnail.apply_orientation(orientation);
    let mut output = Cursor::new(Vec::new());
    thumbnail
        .write_to(&mut output, ImageFormat::Png)
        .map_err(invalid)?;
    Ok((mime, STANDARD.encode(output.into_inner())))
}

/// 改磁盘的几种操作都从这里走：新文件写完就落盘；删除、改名偶尔被杀毒软件拦一下，稍等再试。测试里可以让它停在
/// 第几步，模拟断电和出错。
#[derive(Clone, Default)]
struct Disk {
    #[cfg(test)]
    fault: tests::Fault,
}

impl Disk {
    /// 测试时换成 `tests` 里的那一个。
    #[cfg(not(test))]
    fn step(&self) -> io::Result<()> {
        Ok(())
    }

    /// 写一个新文件并落盘。
    fn write_new(&self, path: &Path, bytes: &[u8]) -> io::Result<()> {
        let step = self.step();
        #[cfg(test)]
        if step.is_err() {
            self.fault.tear(path, bytes);
        }
        step?;
        let mut file = File::create_new(path)?;
        file.write_all(bytes)?;
        file.sync_all()
    }

    /// 读回自己刚写的文件。
    fn read_back(&self, path: &Path) -> io::Result<Vec<u8>> {
        self.step()?;
        fs::read(path)
    }

    fn create_dir(&self, path: &Path) -> io::Result<()> {
        self.step()?;
        fs::create_dir(path)
    }

    fn create_dir_all(&self, path: &Path) -> io::Result<()> {
        self.step()?;
        fs::create_dir_all(path)
    }

    fn rename(&self, from: &Path, to: &Path) -> io::Result<()> {
        self.step()?;
        retry(|| fs::rename(from, to))
    }

    fn remove_file(&self, path: &Path) -> io::Result<()> {
        self.step()?;
        retry(|| fs::remove_file(path))
    }

    fn remove_dir(&self, path: &Path) -> io::Result<()> {
        self.step()?;
        retry(|| fs::remove_dir(path))
    }

    /// 删掉一个条目目录，或者装着它的临时目录：只删我们写过的文件，再删目录；认不出的文件不动。
    fn clear(&self, dir: &Path) -> io::Result<()> {
        let children = match fs::read_dir(dir) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
            children => children?,
        };
        for child in children {
            let child = child?;
            let name = child.file_name();
            if child.file_type()?.is_dir() {
                if name == REMOVED {
                    self.clear(&child.path())?;
                }
            } else if name
                .to_str()
                .is_some_and(|name| [ENTRY, SOURCE, SEALED].contains(&name) || is_temp(name))
            {
                self.remove_file(&child.path()).optional()?;
            }
        }
        self.remove_dir(dir).optional()?;
        Ok(())
    }
}

/// 刚写好的文件常被杀毒软件、索引器扫着，这时删除、改名会失败，过一会儿再试就行。
fn retry(mut operation: impl FnMut() -> io::Result<()>) -> io::Result<()> {
    for _ in 0..4 {
        match operation() {
            Err(error) if error.kind() != io::ErrorKind::NotFound => {
                std::thread::sleep(Duration::from_millis(50));
            }
            result => return result,
        }
    }
    operation()
}

/// 导入时先在这里写好条目、移除时先把条目挪进来的临时目录，丢掉时连里面的一起删。
struct StagingDir<'a> {
    disk: &'a Disk,
    path: PathBuf,
}

impl<'a> StagingDir<'a> {
    fn new(disk: &'a Disk, parent: &Path) -> io::Result<Self> {
        disk.create_dir_all(parent)?;
        loop {
            let n = NEXT_TEMP.fetch_add(1, Ordering::Relaxed);
            let path = parent.join(format!("{PENDING}{}-{n}", std::process::id()));
            match disk.create_dir(&path) {
                Ok(()) => return Ok(Self { disk, path }),
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(error) => return Err(error),
            }
        }
    }
}

impl Drop for StagingDir<'_> {
    fn drop(&mut self) {
        let _ = self.disk.clear(&self.path);
    }
}

trait OptionalResult<T> {
    fn optional(self) -> io::Result<Option<T>>;
}

impl<T> OptionalResult<T> for io::Result<T> {
    fn optional(self) -> io::Result<Option<T>> {
        match self {
            Ok(value) => Ok(Some(value)),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error),
        }
    }
}

async fn on_disk<T: Send + 'static>(
    task: impl FnOnce() -> Result<T, LibraryError> + Send + 'static,
) -> Result<T, RpcError> {
    tauri::async_runtime::spawn_blocking(task)
        .await
        .map_err(|_| RpcError::new(ErrorCode::Internal, "无法访问印章库"))?
        .map_err(RpcError::from)
}

#[tauri::command]
pub(crate) async fn stamp_library_list(
    library: State<'_, StampLibrary>,
) -> Result<Vec<StampEntry>, RpcError> {
    let library = library.inner().clone();
    on_disk(move || library.list()).await
}

#[tauri::command]
pub(crate) async fn stamp_library_import(
    library: State<'_, StampLibrary>,
    kind: StampKind,
    name: String,
    data: String,
) -> Result<StampEntry, RpcError> {
    let library = library.inner().clone();
    on_disk(move || library.import(kind, &name, &data)).await
}

#[tauri::command]
pub(crate) async fn stamp_library_read(
    library: State<'_, StampLibrary>,
    kind: StampKind,
    id: String,
    password: Option<Password>,
) -> Result<StampSource, RpcError> {
    let library = library.inner().clone();
    on_disk(move || library.read(kind, &id, password.as_ref())).await
}

#[tauri::command]
pub(crate) async fn stamp_library_set_password(
    library: State<'_, StampLibrary>,
    kind: StampKind,
    id: String,
    current: Option<Password>,
    next: Option<Password>,
) -> Result<StampEntry, RpcError> {
    let library = library.inner().clone();
    on_disk(move || library.set_password(kind, &id, current.as_ref(), next.as_ref())).await
}

#[tauri::command]
pub(crate) async fn stamp_library_remove(
    library: State<'_, StampLibrary>,
    kind: StampKind,
    id: String,
) -> Result<(), RpcError> {
    let library = library.inner().clone();
    on_disk(move || library.remove(kind, &id)).await
}
