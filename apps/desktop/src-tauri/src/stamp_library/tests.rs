//! 印章库的测试，一律在临时目录里做。改磁盘的步骤可以停在第几步（[`Fault`]），模拟断电和出错。

#![allow(clippy::unwrap_used)]

use std::sync::{Arc, Mutex, mpsc};
use std::thread;

use image::{Rgb, RgbImage, Rgba, RgbaImage};
use serde_json::{Value, json};

use super::*;

/// 让 [`Disk`] 停在某一步：像断电一样从那一步起什么都改不了，或者只那一步出错、后面照做。
#[derive(Clone, Default)]
pub(super) struct Fault(Arc<Mutex<Plan>>);

#[derive(Default)]
struct Plan {
    /// 还能走几步；`None` 是不捣乱。
    left: Option<usize>,
    power_off: bool,
    /// 出过错了。
    hit: bool,
    /// 刚刚这一步出的错：是写文件的话只留下半个。
    tearing: bool,
}

impl Fault {
    /// 再走 `steps` 步之后出错。
    fn arm(&self, steps: usize, power_off: bool) {
        *self.0.lock().unwrap() = Plan {
            left: Some(steps),
            power_off,
            ..Plan::default()
        };
    }

    /// 不再捣乱；返回刚才有没有出过错。
    fn disarm(&self) -> bool {
        std::mem::take(&mut *self.0.lock().unwrap()).hit
    }

    /// 写到一半出的错：文件里只有前一半。
    pub(super) fn tear(&self, path: &Path, bytes: &[u8]) {
        if std::mem::take(&mut self.0.lock().unwrap().tearing) {
            fs::write(path, &bytes[..bytes.len() / 2]).unwrap();
        }
    }
}

impl Disk {
    /// 改磁盘之前问一次 [`Fault`]。
    pub(super) fn step(&self) -> io::Result<()> {
        let mut plan = self.fault.0.lock().unwrap();
        plan.tearing = false;
        match plan.left {
            Some(0) if plan.power_off || !plan.hit => {
                plan.tearing = !plan.hit;
                plan.hit = true;
                Err(io::Error::other("测试：这一步出错"))
            }
            Some(left) if left > 0 => {
                plan.left = Some(left - 1);
                Ok(())
            }
            _ => Ok(()),
        }
    }
}

/// 派生成本给小的，测试快。
const CHEAP: Cost = Cost {
    memory_kib: 64,
    iterations: 1,
    parallelism: 1,
};

/// 一个临时目录，丢掉时删掉。
struct Scratch(PathBuf);

impl Scratch {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("magpdf-stamp-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }

    /// 这个目录里的印章库。每调一次像另开了一个窗口、一份程序：各拿各的锁。
    fn library(&self) -> StampLibrary {
        StampLibrary {
            cost: CHEAP,
            ..StampLibrary::new(&self.0)
        }
    }

    fn root(&self) -> PathBuf {
        self.0.join("components").join("stamp-images")
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// 一张像素是乱数的 PNG：压缩不了，原图里的一段字节别处碰不巧出现。
fn png(seed: u32) -> Vec<u8> {
    let mut state = seed;
    let image = RgbaImage::from_fn(120, 80, |_, _| {
        state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        Rgba(state.to_be_bytes())
    });
    let mut output = Cursor::new(Vec::new());
    DynamicImage::ImageRgba8(image)
        .write_to(&mut output, ImageFormat::Png)
        .unwrap();
    output.into_inner()
}

fn jpeg() -> Vec<u8> {
    let image = RgbImage::from_fn(60, 150, |x, y| Rgb([(x * 4) as u8, (y % 256) as u8, 40]));
    let mut output = Cursor::new(Vec::new());
    DynamicImage::ImageRgb8(image)
        .write_to(&mut output, ImageFormat::Jpeg)
        .unwrap();
    output.into_inner()
}

fn add(library: &StampLibrary, picture: &[u8]) -> StampEntry {
    library
        .import(StampKind::Seal, "公章.png", &STANDARD.encode(picture))
        .unwrap()
}

fn secret(text: &str) -> Password {
    Password::new(text.to_owned())
}

/// 用这个密码读出来的原图。
fn original(
    library: &StampLibrary,
    entry: &StampEntry,
    password: Option<&str>,
) -> Result<Vec<u8>, LibraryError> {
    let password = password.map(secret);
    let source = library.read(entry.kind, &entry.id, password.as_ref())?;
    Ok(STANDARD.decode(&source.data).unwrap())
}

fn change(
    library: &StampLibrary,
    entry: &StampEntry,
    current: Option<&str>,
    next: Option<&str>,
) -> Result<StampEntry, LibraryError> {
    let (current, next) = (current.map(secret), next.map(secret));
    library.set_password(entry.kind, &entry.id, current.as_ref(), next.as_ref())
}

fn entry_dir(library: &StampLibrary, entry: &StampEntry) -> PathBuf {
    library.entry_dir(entry.kind, &entry.id).unwrap()
}

/// 目录里直接放着的东西的名字，排好序。
fn names(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = fs::read_dir(dir)
        .unwrap()
        .map(|child| child.unwrap().file_name().into_string().unwrap())
        .collect();
    names.sort();
    names
}

fn files_under(dir: &Path) -> Vec<PathBuf> {
    let mut found = Vec::new();
    for child in fs::read_dir(dir).into_iter().flatten().flatten() {
        if child.file_type().unwrap().is_dir() {
            found.extend(files_under(&child.path()));
        } else {
            found.push(child.path());
        }
    }
    found
}

/// 除了锁文件，印章库里一个文件也没有。
fn assert_empty(root: &Path) {
    let left = files_under(root);
    assert!(
        left.iter().all(|path| path.ends_with(LOCK)),
        "还留着 {left:?}"
    );
}

fn contains_part_of(root: &Path, picture: &[u8]) -> bool {
    let part = &picture[picture.len() / 2..][..64];
    files_under(root).iter().any(|path| {
        fs::read(path)
            .unwrap()
            .windows(part.len())
            .any(|window| window == part)
    })
}

/// 看得清的原图哪里都没有：没有 `source.bin`，原图中间的一段字节哪个文件里都找不到。
fn assert_no_readable_copy(root: &Path, picture: &[u8]) {
    let files = files_under(root);
    assert!(
        !files.iter().any(|path| path.ends_with(SOURCE)),
        "{files:?}"
    );
    assert!(!contains_part_of(root, picture), "{files:?}");
}

/// 缩略图长边的像素数。
fn long_side(entry: &StampEntry) -> u32 {
    let bytes = STANDARD.decode(&entry.thumbnail).unwrap();
    let image = image::load_from_memory(&bytes).unwrap();
    image.width().max(image.height())
}

#[test]
fn a_password_can_be_set_changed_and_removed() {
    let scratch = Scratch::new("cycle");
    let library = scratch.library();
    let picture = png(1);
    let entry = add(&library, &picture);
    assert!(!entry.protected);
    assert_eq!(long_side(&entry), 112);
    // 没设密码的不看密码
    assert_eq!(
        original(&library, &entry, Some("随便什么密码")).unwrap(),
        picture
    );
    assert_eq!(
        change(&library, &entry, Some("不看"), None).unwrap(),
        entry,
        "没设密码又不给新的：什么也不做"
    );

    let locked = change(&library, &entry, Some("不看"), Some("第一个密码甲")).unwrap();
    let dir = entry_dir(&library, &entry);
    assert!(locked.protected);
    assert_eq!(long_side(&locked), 16);
    assert_eq!(names(&dir), [ENTRY, SEALED]);
    assert_eq!(library.list().unwrap(), std::slice::from_ref(&locked));
    assert!(matches!(
        original(&library, &entry, None),
        Err(LibraryError::PasswordNeeded)
    ));
    for wrong in ["第一个密码乙", ""] {
        assert!(matches!(
            original(&library, &entry, Some(wrong)),
            Err(LibraryError::PasswordWrong)
        ));
    }
    let source = library
        .read(entry.kind, &entry.id, Some(&secret("第一个密码甲")))
        .unwrap();
    assert_eq!(
        (source.name.as_str(), source.mime.as_str()),
        ("公章.png", "image/png")
    );
    assert_eq!(STANDARD.decode(&source.data).unwrap(), picture);

    // 换和去掉都要先给对现在的密码
    for next in [Some("第二个密码乙"), None] {
        assert!(matches!(
            change(&library, &entry, None, next),
            Err(LibraryError::PasswordNeeded)
        ));
        assert!(matches!(
            change(&library, &entry, Some("猜一个密码吧"), next),
            Err(LibraryError::PasswordWrong)
        ));
    }
    assert_eq!(
        original(&library, &entry, Some("第一个密码甲")).unwrap(),
        picture,
        "没换成"
    );

    let before = fs::read(dir.join(SEALED)).unwrap();
    // 前后的空格照算
    let changed = change(&library, &entry, Some("第一个密码甲"), Some(" 第二个密码 ")).unwrap();
    assert_eq!(changed, locked, "换密码不动条目说明");
    let after = fs::read(dir.join(SEALED)).unwrap();
    assert_ne!(before[17..33], after[17..33], "盐每次都换");
    assert_ne!(before[33..45], after[33..45], "随机数每次都换");
    for old in ["第一个密码甲", "第二个密码"] {
        assert!(matches!(
            original(&library, &entry, Some(old)),
            Err(LibraryError::PasswordWrong)
        ));
    }
    assert_eq!(
        original(&library, &entry, Some(" 第二个密码 ")).unwrap(),
        picture
    );

    let opened = change(&library, &entry, Some(" 第二个密码 "), None).unwrap();
    assert_eq!(opened, entry, "去掉之后和没设过一样，缩略图也清楚了");
    assert_eq!(names(&dir), [ENTRY, SOURCE]);
    assert_eq!(fs::read(dir.join(SOURCE)).unwrap(), picture);
    assert_eq!(original(&library, &entry, None).unwrap(), picture);
}

#[test]
fn a_jpeg_signature_can_be_protected_too() {
    let scratch = Scratch::new("jpeg");
    let library = scratch.library();
    let picture = jpeg();
    let entry = library
        .import(StampKind::Signature, "签名.jpg", &STANDARD.encode(&picture))
        .unwrap();
    let locked = change(&library, &entry, None, Some("abcdef")).unwrap();
    assert_eq!(
        (locked.protected, locked.mime.as_str()),
        (true, "image/jpeg")
    );
    assert_eq!(long_side(&locked), 16);
    assert_eq!(
        original(&library, &entry, Some("abcdef")).unwrap(),
        picture,
        "解出来的就是原来那份字节"
    );
    assert_eq!(
        change(&library, &entry, Some("abcdef"), None).unwrap(),
        entry
    );
}

#[test]
fn no_readable_copy_stays_on_disk_once_a_password_is_set() {
    let scratch = Scratch::new("readable");
    let library = scratch.library();
    let picture = png(2);
    let entry = add(&library, &picture);
    assert!(
        contains_part_of(&scratch.root(), &picture),
        "没设密码时找得到，下面的检查才算数"
    );
    // 同一张图上次导入、移除到一半断了，临时目录还在：设密码时一起删掉
    for left in ["seal/.pending-7-0", "signature/.pending-7-1/removed"] {
        let left = scratch.root().join(left);
        fs::create_dir_all(&left).unwrap();
        fs::write(left.join(SOURCE), &picture).unwrap();
    }

    let locked = change(&library, &entry, None, Some("abcdef")).unwrap();
    assert_no_readable_copy(&scratch.root(), &picture);
    assert_eq!(long_side(&locked), 16);
    assert_ne!(locked.thumbnail, entry.thumbnail);
    assert_ne!(locked.thumbnail, STANDARD.encode(&picture));

    change(&library, &entry, Some("abcdef"), Some("ghijkl")).unwrap();
    assert_no_readable_copy(&scratch.root(), &picture);
}

#[test]
fn new_passwords_are_6_to_64_characters_without_control_characters() {
    let (longest, too_long) = ("汉".repeat(64), "汉".repeat(65));
    for good in ["123456", "一二三四五六", "      ", " abcd ", &longest] {
        assert!(secret(good).acceptable(), "{good:?}");
    }
    for bad in [
        "",
        "12345",
        "一二三四五",
        &too_long,
        "abc\tdef",
        "abcdef\n",
        "abcdef\0",
        "abc\u{7f}def",
        "abc\u{85}def",
    ] {
        assert!(!secret(bad).acceptable(), "{bad:?}");
    }

    // 不合规矩的新密码什么也不改
    let scratch = Scratch::new("rules");
    let library = scratch.library();
    let picture = png(3);
    let entry = add(&library, &picture);
    assert!(matches!(
        change(&library, &entry, None, Some("12345")),
        Err(LibraryError::PasswordRule)
    ));
    assert_eq!(library.list().unwrap(), std::slice::from_ref(&entry));
    change(&library, &entry, None, Some("一二三四五六")).unwrap();
    assert!(matches!(
        change(&library, &entry, Some("一二三四五六"), Some("短")),
        Err(LibraryError::PasswordRule)
    ));
    assert_eq!(
        original(&library, &entry, Some("一二三四五六")).unwrap(),
        picture
    );
}

#[test]
fn errors_reach_the_ui_as_protocol_errors() {
    for (error, code, message) in [
        (LibraryError::PasswordNeeded, 5003, "这枚印章设了密码"),
        (LibraryError::PasswordWrong, 5003, "密码不对"),
        (LibraryError::PasswordRule, 3005, "密码要 6 到 64 个字符"),
        (LibraryError::Missing, 2001, "这条记录已从印章库移除"),
        (LibraryError::InvalidEntry, 2004, "印章库条目已损坏"),
        (
            LibraryError::Io(io::Error::other("磁盘满了")),
            2007,
            "无法读取或写入印章库",
        ),
        (LibraryError::TooLarge, 3005, "单张图片不能超过 24 MiB"),
        (
            LibraryError::InvalidImage,
            3005,
            "请选择能正常打开的 PNG 或 JPEG，像素总数不超过 3200 万",
        ),
    ] {
        let error = RpcError::from(error);
        assert_eq!((error.code, error.message.as_str()), (code, message));
    }
}

#[test]
fn passwords_come_from_command_arguments_and_never_print() {
    let password: Option<Password> = serde_json::from_value(json!("机密的密码串")).unwrap();
    let password = password.unwrap();
    assert!(password.acceptable());
    assert_eq!(format!("{password:?}"), "Password(…)");
    let none: Option<Password> = serde_json::from_value(Value::Null).unwrap();
    assert!(none.is_none());
}

#[test]
fn an_absent_library_lists_nothing_and_creates_nothing() {
    let scratch = Scratch::new("absent");
    let library = scratch.library();
    let id = "0".repeat(64);
    assert!(library.list().unwrap().is_empty());
    assert!(matches!(
        library.read(StampKind::Seal, &id, None),
        Err(LibraryError::Missing)
    ));
    assert!(matches!(
        library.set_password(StampKind::Seal, &id, None, Some(&secret("abcdef"))),
        Err(LibraryError::Missing)
    ));
    library.remove(StampKind::Seal, &id).unwrap();
    assert!(!scratch.0.join("components").exists(), "没有为这些建目录");

    add(&library, &png(4));
    assert!(matches!(
        library.read(StampKind::Seal, &id, None),
        Err(LibraryError::Missing)
    ));
    assert!(matches!(
        library.read(StampKind::Seal, "../x", None),
        Err(LibraryError::InvalidEntry)
    ));
}

#[test]
fn entries_saved_without_the_protected_field_are_unprotected() {
    let scratch = Scratch::new("old");
    let library = scratch.library();
    let picture = png(5);
    let id = sha256(&picture);
    let dir = scratch.root().join("seal").join(&id);
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join(SOURCE), &picture).unwrap();
    let (mime, thumbnail) = make_thumbnail(&picture, THUMBNAIL_SIDE).unwrap();
    let old = json!({
        "id": id, "name": "旧章.png", "kind": "seal", "mime": mime, "thumbnail": thumbnail,
    });
    fs::write(dir.join(ENTRY), serde_json::to_vec(&old).unwrap()).unwrap();

    let listed = library.list().unwrap();
    assert!(!listed[0].protected);
    let sent = serde_json::to_value(&listed[0]).unwrap();
    assert_eq!(sent["protected"], false, "给界面的总带这一项");
    assert_eq!(original(&library, &listed[0], None).unwrap(), picture);
    let locked = change(&library, &listed[0], None, Some("abcdef")).unwrap();
    assert_eq!(serde_json::to_value(&locked).unwrap()["protected"], true);
}

#[test]
fn importing_a_protected_picture_again_returns_it_still_protected() {
    let scratch = Scratch::new("again");
    let library = scratch.library();
    let picture = png(6);
    let entry = add(&library, &picture);
    let locked = change(&library, &entry, None, Some("abcdef")).unwrap();
    assert_eq!(add(&library, &picture), locked);
    assert_eq!(names(&entry_dir(&library, &entry)), [ENTRY, SEALED]);
    assert_no_readable_copy(&scratch.root(), &picture);
}

#[test]
fn removing_a_protected_stamp_leaves_no_file_behind() {
    let scratch = Scratch::new("remove");
    let library = scratch.library();
    let picture = png(7);
    let entry = add(&library, &picture);
    change(&library, &entry, None, Some("abcdef")).unwrap();
    // 上次中断多出来的也一起删
    let dir = entry_dir(&library, &entry);
    fs::write(dir.join(SOURCE), &picture).unwrap();
    fs::write(dir.join(".source.bin.1-2.tmp"), &picture).unwrap();
    library.remove(entry.kind, &entry.id).unwrap();
    assert!(library.list().unwrap().is_empty());
    assert_empty(&scratch.root());
    assert_eq!(names(&scratch.root().join("seal")), Vec::<String>::new());
}

#[test]
fn damaged_or_unreasonable_sealed_files_are_refused() {
    let scratch = Scratch::new("damaged");
    let library = scratch.library();
    let picture = png(8);
    let entry = add(&library, &picture);
    change(&library, &entry, None, Some("abcdef")).unwrap();
    let path = entry_dir(&library, &entry).join(SEALED);
    let good = fs::read(&path).unwrap();
    let with = |at: usize, bytes: &[u8]| {
        let mut bad = good.clone();
        bad[at..at + bytes.len()].copy_from_slice(bytes);
        bad
    };
    let read_with = |bytes: &[u8]| {
        fs::write(&path, bytes).unwrap();
        original(&library, &entry, Some("abcdef"))
    };

    // 文件头说不过去、长度不对：条目坏了，不去算（内存参数是 4 TiB 的真去算会卡死）
    let mut oversized = good.clone();
    oversized.resize(seal::MAX_LEN + 1, 0);
    for (what, bad) in [
        ("魔数", with(0, b"MAGSEAL2")),
        ("内存极大", with(8, &u32::MAX.to_le_bytes())),
        ("内存超过上限", with(8, &(256 * 1024 + 1_u32).to_le_bytes())),
        ("内存低于下限", with(8, &7_u32.to_le_bytes())),
        ("次数超过上限", with(12, &17_u32.to_le_bytes())),
        ("次数是 0", with(12, &0_u32.to_le_bytes())),
        ("并行度超过上限", with(16, &[5])),
        ("并行度是 0", with(16, &[0])),
        ("比最短的还短", good[..seal::HEADER_LEN + 15].to_vec()),
        ("只有半个文件头", good[..20].to_vec()),
        ("空文件", Vec::new()),
        ("超过上限", oversized),
    ] {
        assert!(
            matches!(read_with(&bad), Err(LibraryError::InvalidEntry)),
            "{what}"
        );
    }
    // 认证不过，和密码不对分不出来
    for at in [
        17,
        33,
        seal::HEADER_LEN,
        seal::HEADER_LEN + 100,
        good.len() - 1,
    ] {
        assert!(
            matches!(
                read_with(&with(at, &[good[at] ^ 1])),
                Err(LibraryError::PasswordWrong)
            ),
            "改了第 {at} 个字节"
        );
    }
    assert!(matches!(
        read_with(&good[..good.len() - 1]),
        Err(LibraryError::PasswordWrong)
    ));
    // 解得开，但不是这条记录的图
    let other = seal::seal(&png(9), &secret("abcdef"), CHEAP).unwrap();
    assert!(matches!(read_with(&other), Err(LibraryError::InvalidEntry)));
    fs::remove_file(&path).unwrap();
    assert!(matches!(
        original(&library, &entry, Some("abcdef")),
        Err(LibraryError::InvalidEntry)
    ));
    // 坏了的也删得掉
    library.remove(entry.kind, &entry.id).unwrap();
    assert_empty(&scratch.root());
}

#[test]
fn what_a_cut_off_run_left_is_cleared_when_the_entry_is_opened_again() {
    let scratch = Scratch::new("leftover");
    let library = scratch.library();
    let picture = png(10);
    let entry = add(&library, &picture);
    change(&library, &entry, None, Some("abcdef")).unwrap();
    let dir = entry_dir(&library, &entry);

    // 读取时收拾
    fs::write(dir.join(SOURCE), &picture).unwrap();
    fs::write(dir.join(".source.bin.1-2.tmp"), &picture).unwrap();
    assert_eq!(original(&library, &entry, Some("abcdef")).unwrap(), picture);
    assert_eq!(names(&dir), [ENTRY, SEALED]);
    // 列出时也收拾
    fs::write(dir.join(SOURCE), &picture).unwrap();
    library.list().unwrap();
    assert_eq!(names(&dir), [ENTRY, SEALED]);

    // 密文不完整时原图不删，免得印章丢了
    let sealed = fs::read(dir.join(SEALED)).unwrap();
    fs::write(dir.join(SEALED), &sealed[..sealed.len() - 7]).unwrap();
    fs::write(dir.join(SOURCE), &picture).unwrap();
    library.list().unwrap();
    assert_eq!(names(&dir), [ENTRY, SOURCE, SEALED]);

    // 没设密码的旁边多出来的密文
    let other_picture = png(11);
    let other = add(&library, &other_picture);
    let other_dir = entry_dir(&library, &other);
    fs::write(other_dir.join(SEALED), &sealed).unwrap();
    library.list().unwrap();
    assert_eq!(names(&other_dir), [ENTRY, SOURCE]);
    // 原图坏了时密文不删
    fs::write(other_dir.join(SOURCE), b"broken").unwrap();
    fs::write(other_dir.join(SEALED), &sealed).unwrap();
    library.list().unwrap();
    assert_eq!(names(&other_dir), [ENTRY, SOURCE, SEALED]);
}

#[test]
fn an_interrupted_password_change_keeps_the_stamp_in_one_of_the_two_states() {
    let picture = png(12);
    // 名字、改之前的密码、改之后的密码（`None` 是没设）、至少有几步
    for (name, before, after, at_least) in [
        ("set", None, Some("新的密码一二三"), 6),
        ("change", Some("旧的密码一二三"), Some("新的密码一二三"), 3),
        ("unset", Some("旧的密码一二三"), None, 6),
    ] {
        for power_off in [true, false] {
            let mut steps = 0;
            loop {
                let scratch = Scratch::new(&format!("{name}-{power_off}-{steps}"));
                let library = scratch.library();
                let entry = add(&library, &picture);
                if before.is_some() {
                    change(&library, &entry, None, before).unwrap();
                }
                library.disk.fault.arm(steps, power_off);
                let outcome = change(&library, &entry, before, after);
                if !library.disk.fault.disarm() {
                    outcome.unwrap();
                    break;
                }
                let at = format!(
                    "{name}：第 {steps} 步{}",
                    if power_off { "断电" } else { "出错" }
                );
                let dir = entry_dir(&library, &entry);
                if !power_off {
                    // 出错时自己写的半成品当场删掉，设了密码的旁边没有原图
                    let files = names(&dir);
                    assert!(!files.iter().any(|file| is_temp(file)), "{at}：{files:?}");
                    let protected = read_entry(&dir, entry.kind, &entry.id).unwrap().protected;
                    assert!(
                        !(protected && files.iter().any(|file| file == SOURCE)),
                        "{at}：{files:?}"
                    );
                }

                // 重新打开程序
                let library = scratch.library();
                let listed = library.list().unwrap();
                assert_eq!(listed.len(), 1, "{at}");
                let now = &listed[0];
                let changed = match (before, after) {
                    (Some(_), Some(_)) => original(&library, now, after).is_ok(),
                    _ => now.protected == after.is_some(),
                };
                let password = if changed { after } else { before };
                assert_eq!(now.protected, password.is_some(), "{at}");
                assert_eq!(original(&library, now, password).unwrap(), picture, "{at}");
                if password.is_some() {
                    assert_eq!(names(&dir), [ENTRY, SEALED], "{at}");
                    assert_eq!(long_side(now), 16, "{at}");
                    assert_no_readable_copy(&scratch.root(), &picture);
                } else {
                    assert_eq!(names(&dir), [ENTRY, SOURCE], "{at}");
                    assert_eq!(*now, entry, "{at}");
                }
                if !power_off {
                    // 没断电的：报了错就是没改成，没报错就是改成了
                    assert_eq!(outcome.is_ok(), changed, "{at}");
                }
                steps += 1;
            }
            assert!(steps >= at_least, "{name} 只停过 {steps} 处");
        }
    }
}

#[test]
fn an_interrupted_import_or_removal_leaves_a_whole_entry_or_nothing() {
    let picture = png(13);
    let no_staging = |root: &Path| {
        let kind = root.join("seal");
        !kind.exists() || names(&kind).iter().all(|name| !name.starts_with(PENDING))
    };
    for power_off in [true, false] {
        let mut steps = 0;
        loop {
            let scratch = Scratch::new(&format!("import-{power_off}-{steps}"));
            let library = scratch.library();
            library.disk.fault.arm(steps, power_off);
            let outcome = library.import(StampKind::Seal, "章.png", &STANDARD.encode(&picture));
            if !library.disk.fault.disarm() {
                outcome.unwrap();
                break;
            }
            let at = format!("导入第 {steps} 步，断电：{power_off}");
            if !power_off {
                assert!(no_staging(&scratch.root()), "{at}");
            }
            let library = scratch.library();
            match library.list().unwrap().as_slice() {
                [] => assert_empty(&scratch.root()),
                [entry] => assert_eq!(original(&library, entry, None).unwrap(), picture, "{at}"),
                more => panic!("{at}：{more:?}"),
            }
            assert!(no_staging(&scratch.root()), "{at}");
            steps += 1;
        }
        assert!(steps >= 5, "导入只停过 {steps} 处");

        let mut steps = 0;
        loop {
            let scratch = Scratch::new(&format!("removal-{power_off}-{steps}"));
            let library = scratch.library();
            let entry = add(&library, &picture);
            change(&library, &entry, None, Some("abcdef")).unwrap();
            library.disk.fault.arm(steps, power_off);
            let outcome = library.remove(entry.kind, &entry.id);
            if !library.disk.fault.disarm() {
                outcome.unwrap();
                break;
            }
            let at = format!("移除第 {steps} 步，断电：{power_off}");
            let library = scratch.library();
            match library.list().unwrap().as_slice() {
                [] => assert_empty(&scratch.root()),
                [now] => {
                    assert!(outcome.is_err(), "{at}");
                    assert_eq!(
                        original(&library, now, Some("abcdef")).unwrap(),
                        picture,
                        "{at}"
                    );
                }
                more => panic!("{at}：{more:?}"),
            }
            assert!(no_staging(&scratch.root()), "{at}");
            steps += 1;
        }
        assert!(steps >= 5, "移除只停过 {steps} 处");
    }
}

#[test]
fn several_windows_can_work_on_the_library_at_once() {
    let scratch = Scratch::new("parallel");
    let pictures = [png(14), png(15)];
    let entries: Vec<StampEntry> = pictures
        .iter()
        .map(|picture| add(&scratch.library(), picture))
        .collect();
    let passwords = ["第一个密码甲", "第二个密码乙"];
    let (entries, pictures) = (&entries, &pictures);
    thread::scope(|scope| {
        // 两个线程各管一枚，来回设、换、去掉
        for (entry, picture) in entries.iter().zip(pictures) {
            let library = scratch.library();
            scope.spawn(move || {
                for _ in 0..8 {
                    change(&library, entry, None, Some(passwords[0])).unwrap();
                    change(&library, entry, Some(passwords[0]), Some(passwords[1])).unwrap();
                    assert_eq!(
                        &original(&library, entry, Some(passwords[1])).unwrap(),
                        picture
                    );
                    change(&library, entry, Some(passwords[1]), None).unwrap();
                }
            });
        }
        // 一个不停地列出、重复导入：看到的总是完整的两枚
        let library = scratch.library();
        scope.spawn(move || {
            for i in 0..30 {
                assert_eq!(library.list().unwrap().len(), 2);
                assert_eq!(add(&library, &pictures[i % 2]).id, entries[i % 2].id);
            }
        });
        // 一个不停地读第一枚：读出来的要么是原图，要么是密码方面的错
        let library = scratch.library();
        scope.spawn(move || {
            for i in 0..45 {
                let password = [None, Some(passwords[0]), Some(passwords[1])][i % 3];
                match original(&library, &entries[0], password) {
                    Ok(bytes) => assert_eq!(bytes, pictures[0]),
                    Err(LibraryError::PasswordNeeded | LibraryError::PasswordWrong) => {}
                    Err(other) => panic!("{other}"),
                }
            }
        });
    });
    let library = scratch.library();
    for (entry, picture) in entries.iter().zip(pictures) {
        assert_eq!(&original(&library, entry, None).unwrap(), picture);
        assert_eq!(names(&entry_dir(&library, entry)), [ENTRY, SOURCE]);
    }
}

#[test]
fn every_operation_waits_while_another_window_holds_the_lock() {
    let scratch = Scratch::new("lock");
    let library = scratch.library();
    let picture = png(16);
    let entry = add(&library, &picture);
    let held = library.lock().unwrap();
    let (done, finished) = mpsc::channel();
    thread::scope(|scope| {
        for operation in 0..5 {
            let (library, done) = (scratch.library(), done.clone());
            let (entry, picture) = (&entry, &picture);
            scope.spawn(move || {
                match operation {
                    0 => _ = library.list().unwrap(),
                    1 => _ = original(&library, entry, None).unwrap(),
                    2 => _ = change(&library, entry, None, None).unwrap(),
                    3 => _ = add(&library, picture),
                    _ => library.remove(StampKind::Signature, &entry.id).unwrap(),
                }
                done.send(()).unwrap();
            });
        }
        assert!(
            finished.recv_timeout(Duration::from_millis(500)).is_err(),
            "别人拿着锁时都要等"
        );
        drop(held);
    });
    assert_eq!(finished.try_iter().count(), 5);
}

#[test]
fn new_sealed_files_use_argon2id_with_64_mib_and_3_passes() {
    let scratch = Scratch::new("cost");
    // 不换成小的成本
    let library = StampLibrary::new(&scratch.0);
    let picture = png(17);
    let entry = add(&library, &picture);
    change(&library, &entry, None, Some("默认成本的密码")).unwrap();
    let sealed = fs::read(entry_dir(&library, &entry).join(SEALED)).unwrap();
    assert_eq!(&sealed[..8], b"MAGSEAL1");
    assert_eq!(sealed[8..12], 65_536_u32.to_le_bytes());
    assert_eq!(sealed[12..16], 3_u32.to_le_bytes());
    assert_eq!(sealed[16], 1);
    assert_eq!(sealed.len(), 45 + picture.len() + 16);
    assert_eq!(
        original(&library, &entry, Some("默认成本的密码")).unwrap(),
        picture
    );
}

fn hex(text: &str) -> Vec<u8> {
    (0..text.len())
        .step_by(2)
        .map(|at| u8::from_str_radix(&text[at..at + 2], 16).unwrap())
        .collect()
}

/// 这份文件是按《文件私有数据格式规范》9.3 用别的实现做的（OpenSSL 的 Argon2id、Python cryptography 的
/// AES-256-GCM），内存 96 KiB、2 次、并行 3，密码是“印章 Pass1”。格式变了这里就对不上。
#[test]
fn a_file_made_by_other_implementations_still_opens() {
    let file = hex(
        "4d41475345414c31600000000200000003000102030405060708090a0b0c0d0e\
         0f202122232425262728292a2b10e1f2fc2deed0503dcd212574bc69e88b15c7\
         4a22e728735715ab802fc9337e541ca1884f045fe635c1610141aff70ba942ed\
         8d94a9d3a4b3666ece9f6c23c47bdb96c28a73fe",
    );
    let plain = hex(
        "89504e470d0a1a0a4d616750444620e58db0e7aba0e5af86e7a081e6a0bce5bc\
         8fe6b58be8af95000102030405060708090a0b0c0d0e0f",
    );
    assert_eq!(
        *seal::open(file.clone(), &secret("印章 Pass1")).unwrap(),
        plain
    );
    assert!(matches!(
        seal::open(file, &secret("印章 pass1")),
        Err(LibraryError::PasswordWrong)
    ));
}
