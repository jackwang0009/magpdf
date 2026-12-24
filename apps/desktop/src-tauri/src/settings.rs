//! 偏好设置（《交互设计》6.8）存在 `%APPDATA%\MagPDF\settings.json`（《文件私有数据格式规范》9.6）。
//!
//! 文件按 JSON 对象读进来原样留着，界面改哪一项就只改那一个键，不认识的键（新版本软件写的）原样保留。
//! 值不合法、缺了，按默认值算，不改文件。先写临时文件再改名，写到一半不会留下坏文件；文件本身坏了（不是
//! JSON 对象）时改名成 `settings.json.bak` 留着，从默认值重新开始。

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use magpdf_ipc::messages::{ErrorCode, PrinterMemory, RpcError};
use magpdf_print::check::MAX_OFFSET_MM;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::shared_templates::MAX_FOLDERS;
use crate::template_docs::path_key;

/// 文件格式的版本。
const FMT: u64 = 1;

/// 界面用的设置（一项一项摊平，键名见各字段）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Settings {
    /// `editor.historyLimit`：每份文档最多记几步撤销，1–500，默认 50
    pub history_limit: u32,
    /// `editor.recoveryIntervalSec`：自动备份的间隔（秒），30–3600，默认 120
    pub recovery_interval_sec: u32,
    /// `editor.nudgeMm`：方向键微移一下的距离（mm），0.01–10，默认 0.1
    pub nudge_mm: f64,
    /// `ocr.autoStart`：打开扫描件时自动识别，默认开
    pub ocr_auto_start: bool,
    /// `ocr.writeOnSave`：保存时写入文字层，默认开
    pub ocr_write_on_save: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            history_limit: 50,
            recovery_interval_sec: 120,
            nudge_mm: 0.1,
            ocr_auto_start: true,
            ocr_write_on_save: true,
        }
    }
}

/// 界面要改的几项；没给的不变。
#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SettingsPatch {
    pub history_limit: Option<u32>,
    pub recovery_interval_sec: Option<u32>,
    pub nudge_mm: Option<f64>,
    pub ocr_auto_start: Option<bool>,
    pub ocr_write_on_save: Option<bool>,
}

impl SettingsPatch {
    /// 这次改动里有没有引擎要知道的（撤销步数、自动备份间隔）。
    pub fn touches_engine(&self) -> bool {
        self.history_limit.is_some() || self.recovery_interval_sec.is_some()
    }
}

#[derive(Debug, thiserror::Error)]
pub(crate) enum SettingsError {
    #[error("{0}")]
    Invalid(String),
    #[error("设置没能保存：{0}")]
    Io(#[from] io::Error),
}

/// 给界面的错误：值不合法是参数不合法，写不进文件是写入失败。
impl From<SettingsError> for RpcError {
    fn from(error: SettingsError) -> Self {
        match error {
            SettingsError::Invalid(message) => ErrorCode::InvalidArgument.error_with(message),
            SettingsError::Io(_) => ErrorCode::WriteFailed.error_with(error.to_string()),
        }
    }
}

/// `printers`：以打印机名为键，记每台打印机的打印偏移和上次的纸张（《文件私有数据格式规范》9.6）。
const PRINTERS: &str = "printers";
/// 纸张名最长多少个字符：再长的不是驱动给的纸张名，读到了当没有。
const MAX_PAPER_NAME_CHARS: usize = 200;

const HISTORY: (&str, &str) = ("editor", "historyLimit");
const RECOVERY: (&str, &str) = ("editor", "recoveryIntervalSec");
const NUDGE: (&str, &str) = ("editor", "nudgeMm");
const AUTO_START: (&str, &str) = ("ocr", "autoStart");
const WRITE_ON_SAVE: (&str, &str) = ("ocr", "writeOnSave");

/// settings.json 和读进来的内容。
#[derive(Debug)]
pub(crate) struct SettingsFile {
    path: PathBuf,
    raw: Mutex<Map<String, Value>>,
}

impl SettingsFile {
    /// 读 `dir` 下的 settings.json；没有就从空的开始（不急着建文件，第一次改设置时才写）。
    pub fn load(dir: &Path) -> Self {
        let path = dir.join("settings.json");
        let raw = match fs::read(&path) {
            Ok(bytes) => match serde_json::from_slice::<Value>(&bytes) {
                Ok(Value::Object(map)) => map,
                _ => {
                    tracing::warn!("settings.json 坏了，留成 settings.json.bak，从默认设置开始");
                    let _ = fs::rename(&path, path.with_extension("json.bak"));
                    Map::new()
                }
            },
            Err(_) => Map::new(),
        };
        Self {
            path,
            raw: Mutex::new(raw),
        }
    }

    /// 现在的设置：文件里缺的、不合法的按默认值。
    pub fn get(&self) -> Settings {
        let raw = self.raw.lock().map(|raw| raw.clone()).unwrap_or_default();
        read(&raw)
    }

    /// 改几项，写回文件，返回改完的设置。值不合法时什么也不改。
    pub fn set(&self, patch: &SettingsPatch) -> Result<Settings, SettingsError> {
        validate(patch)?;
        let mut raw = self
            .raw
            .lock()
            .map_err(|_| SettingsError::Invalid("设置正被别的操作占用".to_owned()))?;
        let mut next = raw.clone();
        let mut put = |(section, key): (&str, &str), value: Value| {
            let entry = next
                .entry(section.to_owned())
                .or_insert_with(|| Value::Object(Map::new()));
            if !entry.is_object() {
                *entry = Value::Object(Map::new());
            }
            if let Value::Object(map) = entry {
                map.insert(key.to_owned(), value);
            }
        };
        if let Some(v) = patch.history_limit {
            put(HISTORY, json!(v));
        }
        if let Some(v) = patch.recovery_interval_sec {
            put(RECOVERY, json!(v));
        }
        if let Some(v) = patch.nudge_mm {
            put(NUDGE, json!(v));
        }
        if let Some(v) = patch.ocr_auto_start {
            put(AUTO_START, json!(v));
        }
        if let Some(v) = patch.ocr_write_on_save {
            put(WRITE_ON_SAVE, json!(v));
        }
        next.entry("fmt".to_owned()).or_insert(json!(FMT));
        write_atomically(&self.path, &next)?;
        *raw = next;
        Ok(read(&raw))
    }

    /// 共享模板文件夹（`templates.extraFolders`，《文件私有数据格式规范》9.6）：不是字符串、空的、重复的当没有，最多
    /// 读 [`MAX_FOLDERS`] 个。
    pub fn template_folders(&self) -> Vec<PathBuf> {
        let Ok(raw) = self.raw.lock() else {
            return Vec::new();
        };
        let mut seen = Vec::new();
        raw.get("templates")
            .and_then(|templates| templates.get("extraFolders"))
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .filter(|folder| !folder.trim().is_empty())
            .map(PathBuf::from)
            .filter(|folder| {
                let key = path_key(folder);
                let new = !seen.contains(&key);
                seen.push(key);
                new
            })
            .take(MAX_FOLDERS)
            .collect()
    }

    /// 记下共享模板文件夹，`templates` 里别的键原样保留；和原来一样时不写文件。
    pub fn set_template_folders(&self, folders: &[PathBuf]) -> Result<(), SettingsError> {
        if self.template_folders() == folders {
            return Ok(());
        }
        let mut raw = self
            .raw
            .lock()
            .map_err(|_| SettingsError::Invalid("设置正被别的操作占用".to_owned()))?;
        let mut next = raw.clone();
        let templates = next
            .entry("templates".to_owned())
            .or_insert_with(|| Value::Object(Map::new()));
        if !templates.is_object() {
            *templates = Value::Object(Map::new());
        }
        if let Value::Object(templates) = templates {
            let list = folders
                .iter()
                .map(|folder| Value::String(folder.to_string_lossy().into_owned()))
                .collect();
            templates.insert("extraFolders".to_owned(), Value::Array(list));
        }
        next.entry("fmt".to_owned()).or_insert(json!(FMT));
        write_atomically(&self.path, &next)?;
        *raw = next;
        Ok(())
    }

    /// 这台打印机上次用的偏移和纸张（`printers[名字]`）。键没有、值不合法（偏移不是两个有限的数、超出 ±100 mm，
    /// 纸张名不是非空的文字）的都当没有。打印机名不分大小写，和 Windows 一样。
    pub fn printer_memory(&self, printer: &str) -> PrinterMemory {
        let Ok(raw) = self.raw.lock() else {
            return PrinterMemory::default();
        };
        let Some(entry) = printer_entry(&raw, printer).and_then(|(_, entry)| entry.as_object())
        else {
            return PrinterMemory::default();
        };
        PrinterMemory {
            offset_mm: entry.get("offsetMm").and_then(read_offset),
            paper: entry
                .get("paper")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|paper| !paper.is_empty() && paper.chars().count() <= MAX_PAPER_NAME_CHARS)
                .map(str::to_owned),
        }
    }

    /// 记下用这台打印机打印时的偏移和纸张。`paper` 是 `None` 时不动原来记的纸张。别的打印机的记录、这台打印机记录里
    /// 不认识的键原样保留；写文件失败时设置不变；和原来一样时不写文件。偏移存到 0.01 mm，免得文件里出现
    /// 0.10000000149 这样的数。
    pub fn remember_printer(
        &self,
        printer: &str,
        offset_mm: [f32; 2],
        paper: Option<&str>,
    ) -> Result<(), SettingsError> {
        let mut raw = self
            .raw
            .lock()
            .map_err(|_| SettingsError::Invalid("设置正被别的操作占用".to_owned()))?;
        let mut next = raw.clone();
        let printers = next
            .entry(PRINTERS.to_owned())
            .or_insert_with(|| Value::Object(Map::new()));
        if !printers.is_object() {
            *printers = Value::Object(Map::new());
        }
        if let Value::Object(printers) = printers {
            // 已经有同名（不分大小写）的记录就改它，不另起一条
            let key = printers
                .keys()
                .find(|key| key.to_lowercase() == printer.to_lowercase())
                .cloned()
                .unwrap_or_else(|| printer.to_owned());
            let entry = printers
                .entry(key)
                .or_insert_with(|| Value::Object(Map::new()));
            if !entry.is_object() {
                *entry = Value::Object(Map::new());
            }
            if let Value::Object(entry) = entry {
                let [x, y] = offset_mm.map(round_to_hundredth);
                entry.insert("offsetMm".to_owned(), json!([x, y]));
                if let Some(paper) = paper {
                    entry.insert("paper".to_owned(), json!(paper));
                }
            }
        }
        next.entry("fmt".to_owned()).or_insert(json!(FMT));
        if next == *raw {
            return Ok(());
        }
        write_atomically(&self.path, &next)?;
        *raw = next;
        Ok(())
    }

    /// 引擎要知道的几项，`session.configure` 的参数。
    pub fn engine_config(&self) -> Value {
        let settings = self.get();
        json!({
            "historyLimit": settings.history_limit,
            "recoveryIntervalSec": settings.recovery_interval_sec,
        })
    }
}

/// `printers` 里这台打印机的记录：（键，值）。
fn printer_entry<'a>(
    raw: &'a Map<String, Value>,
    printer: &str,
) -> Option<(&'a String, &'a Value)> {
    let printers = raw.get(PRINTERS)?.as_object()?;
    let wanted = printer.to_lowercase();
    printers
        .iter()
        .find(|(key, _)| key.as_str() == printer)
        .or_else(|| {
            printers
                .iter()
                .find(|(key, _)| key.to_lowercase() == wanted)
        })
}

/// `offsetMm`：两个有限的数，各在 ±100 mm 之内。
fn read_offset(value: &Value) -> Option<[f32; 2]> {
    let [x, y] = value.as_array()?.as_slice() else {
        return None;
    };
    let read = |value: &Value| {
        value
            .as_f64()
            .filter(|v| v.is_finite() && v.abs() <= f64::from(MAX_OFFSET_MM))
            .map(|v| v as f32)
    };
    Some([read(x)?, read(y)?])
}

/// 四舍五入到 0.01，不留 -0.0。
fn round_to_hundredth(value: f32) -> f64 {
    (f64::from(value) * 100.0).round() / 100.0 + 0.0
}

fn validate(patch: &SettingsPatch) -> Result<(), SettingsError> {
    let invalid = |message: &str| Err(SettingsError::Invalid(message.to_owned()));
    if patch.history_limit.is_some_and(|v| !(1..=500).contains(&v)) {
        return invalid("历史记录步数要在 1 到 500 之间");
    }
    if patch
        .recovery_interval_sec
        .is_some_and(|v| !(30..=3600).contains(&v))
    {
        return invalid("恢复文件间隔要在 30 秒到 60 分钟之间");
    }
    if patch
        .nudge_mm
        .is_some_and(|v| !(v.is_finite() && (0.01..=10.0).contains(&v)))
    {
        return invalid("微移步长要在 0.01 到 10 mm 之间");
    }
    Ok(())
}

fn read(raw: &Map<String, Value>) -> Settings {
    let defaults = Settings::default();
    let value = |(section, key): (&str, &str)| raw.get(section).and_then(|s| s.get(key));
    let int = |at, range: std::ops::RangeInclusive<u32>, default: u32| {
        value(at)
            .and_then(Value::as_u64)
            .and_then(|v| u32::try_from(v).ok())
            .filter(|v| range.contains(v))
            .unwrap_or(default)
    };
    let flag = |at, default: bool| value(at).and_then(Value::as_bool).unwrap_or(default);
    Settings {
        history_limit: int(HISTORY, 1..=500, defaults.history_limit),
        recovery_interval_sec: int(RECOVERY, 30..=3600, defaults.recovery_interval_sec),
        nudge_mm: value(NUDGE)
            .and_then(Value::as_f64)
            .filter(|v| v.is_finite() && (0.01..=10.0).contains(v))
            .unwrap_or(defaults.nudge_mm),
        ocr_auto_start: flag(AUTO_START, defaults.ocr_auto_start),
        ocr_write_on_save: flag(WRITE_ON_SAVE, defaults.ocr_write_on_save),
    }
}

fn write_atomically(path: &Path, raw: &Map<String, Value>) -> io::Result<()> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)?;
    }
    let bytes = serde_json::to_vec_pretty(raw).map_err(io::Error::other)?;
    let temp = path.with_extension(format!("json.{}.tmp", std::process::id()));
    fs::write(&temp, bytes)?;
    fs::rename(&temp, path)
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("magpdf-settings-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn missing_file_means_defaults_and_nothing_is_written_until_a_change() {
        let dir = scratch("missing");
        let file = SettingsFile::load(&dir);
        assert_eq!(file.get(), Settings::default());
        assert!(!dir.join("settings.json").exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn changes_keep_unknown_keys_and_survive_a_reload() {
        let dir = scratch("keep");
        fs::write(
            dir.join("settings.json"),
            r#"{"fmt":1,"ui":{"theme":"dark-2"},"editor":{"historyLimit":80,"future":true},"printers":{"P":{"offsetMm":[1,2]}}}"#,
        )
        .unwrap();
        let file = SettingsFile::load(&dir);
        assert_eq!(file.get().history_limit, 80);
        let patch = SettingsPatch {
            history_limit: Some(20),
            ocr_write_on_save: Some(false),
            nudge_mm: Some(0.5),
            ..SettingsPatch::default()
        };
        let settings = file.set(&patch).unwrap();
        assert_eq!(
            (
                settings.history_limit,
                settings.ocr_write_on_save,
                settings.nudge_mm
            ),
            (20, false, 0.5)
        );
        let saved: Value =
            serde_json::from_slice(&fs::read(dir.join("settings.json")).unwrap()).unwrap();
        assert_eq!(saved["ui"]["theme"], "dark-2", "不认识的键原样保留");
        assert_eq!(saved["editor"]["future"], true);
        assert_eq!(saved["printers"]["P"]["offsetMm"], json!([1, 2]));
        assert_eq!(saved["ocr"]["writeOnSave"], false);
        assert_eq!(SettingsFile::load(&dir).get(), settings);
        assert_eq!(
            file.engine_config(),
            json!({ "historyLimit": 20, "recoveryIntervalSec": 120 })
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn invalid_values_are_refused_or_read_as_defaults() {
        let dir = scratch("invalid");
        fs::write(
            dir.join("settings.json"),
            r#"{"editor":{"historyLimit":0,"recoveryIntervalSec":"x","nudgeMm":99},"ocr":"no"}"#,
        )
        .unwrap();
        let file = SettingsFile::load(&dir);
        assert_eq!(file.get(), Settings::default(), "不合法的按默认值");
        for patch in [
            SettingsPatch {
                history_limit: Some(0),
                ..SettingsPatch::default()
            },
            SettingsPatch {
                recovery_interval_sec: Some(5),
                ..SettingsPatch::default()
            },
            SettingsPatch {
                nudge_mm: Some(f64::NAN),
                ..SettingsPatch::default()
            },
        ] {
            assert!(matches!(file.set(&patch), Err(SettingsError::Invalid(_))));
        }
        // "ocr" 不是对象：改的时候换成对象
        let settings = file
            .set(&SettingsPatch {
                ocr_auto_start: Some(false),
                ..SettingsPatch::default()
            })
            .unwrap();
        assert!(!settings.ocr_auto_start);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn printer_memory_reads_valid_values_and_ignores_bad_ones() {
        let dir = scratch("printer-read");
        fs::write(
            dir.join("settings.json"),
            r#"{"printers":{
                "EPSON LQ-630KII ESC/P2":{"offsetMm":[1.5,-0.8],"paper":"空运单 8.5×11in"},
                "Zebra":{"offsetMm":[500,0],"paper":"  "},
                "Broken":{"offsetMm":[1],"paper":3},
                "Text":"not an object"}}"#,
        )
        .unwrap();
        let file = SettingsFile::load(&dir);
        let epson = file.printer_memory("EPSON LQ-630KII ESC/P2");
        assert_eq!(epson.offset_mm, Some([1.5, -0.8]));
        assert_eq!(epson.paper.as_deref(), Some("空运单 8.5×11in"));
        // 打印机名不分大小写
        assert_eq!(
            file.printer_memory("epson lq-630kii esc/p2").offset_mm,
            Some([1.5, -0.8])
        );
        for bad in ["Zebra", "Broken", "Text", "没有这台"] {
            assert_eq!(file.printer_memory(bad), PrinterMemory::default(), "{bad}");
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn remembering_a_printer_keeps_other_printers_and_unknown_keys() {
        let dir = scratch("printer-write");
        fs::write(
            dir.join("settings.json"),
            r#"{"fmt":1,"ui":{"theme":"dark-2"},"printers":{
                "A":{"offsetMm":[1,2],"paper":"A4","future":"keep"},
                "B":{"offsetMm":[3,4]}}}"#,
        )
        .unwrap();
        let file = SettingsFile::load(&dir);
        file.remember_printer("a", [0.1, -0.25], Some("Letter"))
            .unwrap();
        let saved: Value =
            serde_json::from_slice(&fs::read(dir.join("settings.json")).unwrap()).unwrap();
        assert_eq!(saved["ui"]["theme"], "dark-2");
        assert_eq!(
            saved["printers"]["B"]["offsetMm"],
            json!([3, 4]),
            "别的打印机的记录不动"
        );
        assert_eq!(
            saved["printers"]["A"]["future"], "keep",
            "这台记录里不认识的键不动"
        );
        assert_eq!(saved["printers"]["A"]["offsetMm"], json!([0.1, -0.25]));
        assert_eq!(saved["printers"]["A"]["paper"], "Letter");
        assert!(
            saved["printers"].get("a").is_none(),
            "同名（不分大小写）的改原来那条"
        );
        // 不给纸张：原来的纸张留着
        file.remember_printer("A", [2.0, 3.0], None).unwrap();
        let memory = file.printer_memory("A");
        assert_eq!(memory.offset_mm, Some([2.0, 3.0]));
        assert_eq!(memory.paper.as_deref(), Some("Letter"));
        // 重新读文件，记的还在
        assert_eq!(SettingsFile::load(&dir).printer_memory("A"), memory);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn remembering_a_new_printer_creates_the_file_and_rounds_the_offset() {
        let dir = scratch("printer-new");
        let file = SettingsFile::load(&dir);
        assert!(!dir.join("settings.json").exists());
        file.remember_printer("新打印机", [0.1, -0.001], Some("A4"))
            .unwrap();
        let saved: Value =
            serde_json::from_slice(&fs::read(dir.join("settings.json")).unwrap()).unwrap();
        assert_eq!(saved["fmt"], 1);
        assert_eq!(saved["printers"]["新打印机"]["offsetMm"], json!([0.1, 0.0]));
        let text = fs::read_to_string(dir.join("settings.json")).unwrap();
        assert!(!text.contains("0.10000"), "不留 f32 的尾巴：{text}");
        assert!(!text.contains("-0.0"), "{text}");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn remembering_the_same_values_does_not_rewrite_the_file() {
        let dir = scratch("printer-same");
        let file = SettingsFile::load(&dir);
        file.remember_printer("P", [1.0, 2.0], Some("A4")).unwrap();
        assert!(dir.join("settings.json").exists());
        fs::remove_file(dir.join("settings.json")).unwrap();
        // 和记着的一样：不写，文件不会再出现
        file.remember_printer("P", [1.0, 2.0], Some("A4")).unwrap();
        assert!(!dir.join("settings.json").exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_printers_value_that_is_not_an_object_is_replaced() {
        let dir = scratch("printer-wrong-type");
        fs::write(dir.join("settings.json"), r#"{"printers":["x"]}"#).unwrap();
        let file = SettingsFile::load(&dir);
        file.remember_printer("P", [0.0, 0.0], None).unwrap();
        assert_eq!(file.printer_memory("P").offset_mm, Some([0.0, 0.0]));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_broken_file_is_kept_aside() {
        let dir = scratch("broken");
        fs::write(dir.join("settings.json"), b"{ not json").unwrap();
        let file = SettingsFile::load(&dir);
        assert_eq!(file.get(), Settings::default());
        assert!(dir.join("settings.json.bak").exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn template_folders_are_kept_next_to_other_keys() {
        let dir = scratch("folders");
        fs::write(
            dir.join("settings.json"),
            r#"{"templates":{"other":1,"extraFolders":["D:\\a",3,"","d:/A","E:\\b"]}}"#,
        )
        .unwrap();
        let file = SettingsFile::load(&dir);
        let folders = file.template_folders();
        assert_eq!(folders, [PathBuf::from(r"D:\a"), PathBuf::from(r"E:\b")]);
        file.set_template_folders(&[PathBuf::from(r"F:\c")])
            .unwrap();
        let written: Value =
            serde_json::from_slice(&fs::read(dir.join("settings.json")).unwrap()).unwrap();
        assert_eq!(written["templates"]["extraFolders"], json!([r"F:\c"]));
        assert_eq!(written["templates"]["other"], 1);
        assert_eq!(
            SettingsFile::load(&dir).template_folders(),
            [PathBuf::from(r"F:\c")]
        );
        let many: Vec<PathBuf> = (0..8).map(|i| PathBuf::from(format!(r"G:\{i}"))).collect();
        file.set_template_folders(&many).unwrap();
        assert_eq!(file.template_folders().len(), MAX_FOLDERS);
        let _ = fs::remove_dir_all(&dir);
    }
}
