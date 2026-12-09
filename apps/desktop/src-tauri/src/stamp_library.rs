//! 本机的印章和签名图像。每个条目是一次原子提交的独立目录。

use std::fs::{self, File};
use std::io::{self, Cursor, Read};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use base64::{Engine as _, engine::general_purpose::STANDARD};
use image::{DynamicImage, ImageDecoder, ImageFormat, ImageReader, Limits};
use magpdf_ipc::messages::MAX_IMAGE_FILE_BYTES;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::State;

const ENTRY: &str = "entry.json";
const SOURCE: &str = "source.bin";
const MAX_ENTRY_BYTES: u64 = 256 * 1024;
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

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StampEntry {
    id: String,
    name: String,
    kind: StampKind,
    mime: String,
    thumbnail: String,
}

#[derive(Serialize)]
pub(crate) struct StampSource {
    name: String,
    mime: String,
    data: String,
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
}

#[derive(Clone)]
pub(crate) struct StampLibrary {
    root: PathBuf,
}

impl StampLibrary {
    pub(crate) fn new(roaming: &Path) -> Self {
        Self {
            root: roaming.join("components").join("stamp-images"),
        }
    }

    fn list(&self) -> Result<Vec<StampEntry>, LibraryError> {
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
                    match read_entry(&child.path(), kind, id) {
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
        let bytes = STANDARD
            .decode(data)
            .map_err(|_| LibraryError::InvalidImage)?;
        if bytes.len() > MAX_IMAGE_FILE_BYTES {
            return Err(LibraryError::TooLarge);
        }
        let id = format!("{:x}", Sha256::digest(&bytes));
        let directory = self.root.join(kind.directory());
        let target = directory.join(&id);
        match read_entry(&target, kind, &id) {
            Ok(entry) => return Ok(entry),
            Err(LibraryError::Missing) => {}
            Err(error) => return Err(error),
        }
        let (mime, thumbnail) = make_thumbnail(&bytes)?;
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
        };
        let temp = StagingDir::new(&directory)?;
        fs::write(temp.0.join(SOURCE), bytes)?;
        let description = serde_json::to_vec(&entry).map_err(|_| LibraryError::InvalidEntry)?;
        fs::write(temp.0.join(ENTRY), description)?;
        match fs::rename(&temp.0, &target) {
            Ok(()) => Ok(entry),
            Err(error) => match read_entry(&target, kind, &entry.id) {
                Ok(existing) => Ok(existing), // 同一文件被另一窗口同时导入。
                Err(LibraryError::Missing) => Err(error.into()),
                Err(entry_error) => Err(entry_error),
            },
        }
    }

    fn read(&self, kind: StampKind, id: &str) -> Result<StampSource, LibraryError> {
        let target = self.entry_dir(kind, id)?;
        let entry = read_entry(&target, kind, id)?;
        let mut bytes = Vec::new();
        File::open(target.join(SOURCE))?
            .take(MAX_IMAGE_FILE_BYTES as u64 + 1)
            .read_to_end(&mut bytes)?;
        if bytes.len() > MAX_IMAGE_FILE_BYTES || format!("{:x}", Sha256::digest(&bytes)) != id {
            return Err(LibraryError::InvalidEntry);
        }
        Ok(StampSource {
            name: entry.name,
            mime: entry.mime,
            data: STANDARD.encode(&bytes),
        })
    }

    fn remove(&self, kind: StampKind, id: &str) -> Result<(), LibraryError> {
        let target = self.entry_dir(kind, id)?;
        let Some(info) = fs::symlink_metadata(&target).optional()? else {
            return Ok(());
        };
        if !info.is_dir() || info.file_type().is_symlink() {
            return Err(LibraryError::InvalidEntry);
        }
        // 先从库中摘下整条记录，再删除里面两个固定的文件，列表不会看到部分删除的条目。
        let parent = self.root.join(kind.directory());
        let staging = StagingDir::new(&parent)?;
        let removed = StagingDir(staging.0.join("removed"));
        if fs::rename(target, &removed.0).optional()?.is_some() {
            removed.clear()?;
        }
        Ok(())
    }

    fn entry_dir(&self, kind: StampKind, id: &str) -> Result<PathBuf, LibraryError> {
        if !valid_id(id) {
            return Err(LibraryError::InvalidEntry);
        }
        Ok(self.root.join(kind.directory()).join(id))
    }
}

fn valid_id(id: &str) -> bool {
    id.len() == 64
        && id
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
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

fn make_thumbnail(bytes: &[u8]) -> Result<(&'static str, String), LibraryError> {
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
        .thumbnail(112, 112);
    thumbnail.apply_orientation(orientation);
    let mut output = Cursor::new(Vec::new());
    thumbnail
        .write_to(&mut output, ImageFormat::Png)
        .map_err(invalid)?;
    Ok((mime, STANDARD.encode(output.into_inner())))
}

struct StagingDir(PathBuf);

impl StagingDir {
    fn new(parent: &Path) -> io::Result<Self> {
        fs::create_dir_all(parent)?;
        loop {
            let n = NEXT_TEMP.fetch_add(1, Ordering::Relaxed);
            let path = parent.join(format!(".pending-{}-{n}", std::process::id()));
            match fs::create_dir(&path) {
                Ok(()) => return Ok(Self(path)),
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(error) => return Err(error),
            }
        }
    }

    fn clear(&self) -> io::Result<()> {
        fs::remove_file(self.0.join(ENTRY)).optional()?;
        fs::remove_file(self.0.join(SOURCE)).optional()?;
        fs::remove_dir(&self.0).optional()?;
        Ok(())
    }
}

impl Drop for StagingDir {
    fn drop(&mut self) {
        let _ = self.clear();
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
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(task)
        .await
        .map_err(|_| "无法访问印章库".to_owned())?
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub(crate) async fn stamp_library_list(
    library: State<'_, StampLibrary>,
) -> Result<Vec<StampEntry>, String> {
    let library = library.inner().clone();
    on_disk(move || library.list()).await
}

#[tauri::command]
pub(crate) async fn stamp_library_import(
    library: State<'_, StampLibrary>,
    kind: StampKind,
    name: String,
    data: String,
) -> Result<StampEntry, String> {
    let library = library.inner().clone();
    on_disk(move || library.import(kind, &name, &data)).await
}

#[tauri::command]
pub(crate) async fn stamp_library_read(
    library: State<'_, StampLibrary>,
    kind: StampKind,
    id: String,
) -> Result<StampSource, String> {
    let library = library.inner().clone();
    on_disk(move || library.read(kind, &id)).await
}

#[tauri::command]
pub(crate) async fn stamp_library_remove(
    library: State<'_, StampLibrary>,
    kind: StampKind,
    id: String,
) -> Result<(), String> {
    let library = library.inner().clone();
    on_disk(move || library.remove(kind, &id)).await
}
