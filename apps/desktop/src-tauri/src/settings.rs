//! 偏好设置（《交互设计》6.8）存在 `%APPDATA%\MagPDF\settings.json`（《文件私有数据格式规范》9.6）。
//!
//! 文件按 JSON 对象读进来原样留着，界面改哪一项就只改那一个键，不认识的键（新版本软件写的）原样保留。
//! 值不合法、缺了，按默认值算，不改文件。先写临时文件再改名，写到一半不会留下坏文件；文件本身坏了（不是
//! JSON 对象）时改名成 `settings.json.bak` 留着，从默认值重新开始。

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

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

    /// 引擎要知道的几项，`session.configure` 的参数。
    pub fn engine_config(&self) -> Value {
        let settings = self.get();
        json!({
            "historyLimit": settings.history_limit,
            "recoveryIntervalSec": settings.recovery_interval_sec,
        })
    }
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
    fn a_broken_file_is_kept_aside() {
        let dir = scratch("broken");
        fs::write(dir.join("settings.json"), b"{ not json").unwrap();
        let file = SettingsFile::load(&dir);
        assert_eq!(file.get(), Settings::default());
        assert!(dir.join("settings.json.bak").exists());
        let _ = fs::remove_dir_all(&dir);
    }
}
