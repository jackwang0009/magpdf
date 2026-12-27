//! 偏好设置（《交互设计》6.8）存在 `%APPDATA%\MagPDF\settings.json`（《文件私有数据格式规范》9.6）。
//!
//! 文件按 JSON 对象读进来原样留着，界面改哪一项就只改那一个键，不认识的键（新版本软件写的）原样保留。
//! 快捷键是整份换的，读的时候没给界面的条目照样留着。值不合法、缺了，按默认值算，不改文件。改完和原来一样就不写；
//! 写的时候先写临时文件再改名，写到一半不会留下坏文件；文件本身坏了（不是 JSON 对象）时改名成
//! `settings.json.bak` 留着，从默认值重新开始。

use std::collections::BTreeMap;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

use magpdf_ipc::messages::{ErrorCode, PrinterMemory, RpcError};
use magpdf_print::check::MAX_OFFSET_MM;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::shared_templates::MAX_FOLDERS;
use crate::template_docs::path_key;

/// 文件格式的版本。
const FMT: u64 = 1;

/// 界面颜色的几档（`ui.theme`）：深色四档和白的一档。
const THEMES: [&str; 5] = ["dark-1", "dark-2", "dark-3", "dark-4", "light"];
/// 没设过界面颜色时是这一档。
const DEFAULT_THEME: &str = "dark-2";

/// 界面字号（`ui.fontSize`）：标准和大。
const FONT_SIZES: [&str; 2] = ["standard", "large"];
/// 没设过界面字号时是标准。
const DEFAULT_FONT_SIZE: &str = "standard";

/// 长度的单位（`ui.unit`）：毫米、点、像素（1/96 英寸）。
const UNITS: [&str; 3] = ["mm", "pt", "px"];
/// 没设过单位时是毫米。
const DEFAULT_UNIT: &str = "mm";

/// 用户改过的快捷键（`shortcuts`）：命令编号到组合键。主进程不懂命令，只管样子。
pub(crate) type Shortcuts = BTreeMap<String, Vec<String>>;
/// 快捷键最多记多少条命令。导入导出的文件（[`crate::shortcuts_file`]）也是这些限制。
const MAX_SHORTCUTS: usize = 200;
/// 命令编号最长多少个字符（只能是字母、数字、`.`、`-`）。
const MAX_COMMAND_CHARS: usize = 64;
/// 一条命令最多几个组合键。
const MAX_COMBOS: usize = 4;
/// 一个组合键最长多少个字符。
const MAX_COMBO_CHARS: usize = 32;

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
    /// `ui.theme`：界面颜色，`dark-1` 到 `dark-4`、`light`，默认 `dark-2`
    pub theme: String,
    /// `ui.fontSize`：界面字号，`standard`（默认）、`large`
    pub font_size: String,
    /// `ui.unit`：界面上长度按什么单位显示和输入，`mm`（默认）、`pt`、`px`。存进文件的长度一律还是 pt
    pub unit: String,
    /// `ui.startPage`：没有打开文档时显示启动页，默认开
    pub start_page: bool,
    /// 顶层的 `shortcuts`：用户改过的快捷键，默认没有
    pub shortcuts: Shortcuts,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            history_limit: 50,
            recovery_interval_sec: 120,
            nudge_mm: 0.1,
            ocr_auto_start: true,
            ocr_write_on_save: true,
            theme: DEFAULT_THEME.to_owned(),
            font_size: DEFAULT_FONT_SIZE.to_owned(),
            unit: DEFAULT_UNIT.to_owned(),
            start_page: true,
            shortcuts: Shortcuts::new(),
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
    pub theme: Option<String>,
    pub font_size: Option<String>,
    pub unit: Option<String>,
    pub start_page: Option<bool>,
    /// 完整的一份：这一份里没有的条目删掉（见 [`put_shortcuts`]）
    pub shortcuts: Option<Shortcuts>,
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

/// 记着的一台打印机（命令 `printer_memories`、`printer_forget` 返回值里的一项）：`{printer, offsetMm, paper}`。
#[derive(Debug, Clone, PartialEq, Serialize)]
pub(crate) struct PrinterRecord {
    pub printer: String,
    #[serde(flatten)]
    pub memory: PrinterMemory,
}

/// `shortcuts` 在文件的顶层。
const SHORTCUTS: &str = "shortcuts";

const THEME: (&str, &str) = ("ui", "theme");
const FONT_SIZE: (&str, &str) = ("ui", "fontSize");
const UNIT: (&str, &str) = ("ui", "unit");
const START_PAGE: (&str, &str) = ("ui", "startPage");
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

    fn lock(&self) -> Result<MutexGuard<'_, Map<String, Value>>, SettingsError> {
        self.raw
            .lock()
            .map_err(|_| SettingsError::Invalid("设置正被别的操作占用".to_owned()))
    }

    /// 改一处、写回去：在内容的副本上改（没有 `fmt` 时补上），和原来一样就不写；写不成时内存里的设置也不变。
    fn update(&self, change: impl FnOnce(&mut Map<String, Value>)) -> Result<(), SettingsError> {
        let mut raw = self.lock()?;
        let mut next = raw.clone();
        change(&mut next);
        next.entry("fmt".to_owned()).or_insert(json!(FMT));
        if next != *raw {
            write_atomically(&self.path, &next)?;
            *raw = next;
        }
        Ok(())
    }

    /// 改几项，写回文件，返回改完的设置。值不合法时什么也不改。
    pub fn set(&self, patch: &SettingsPatch) -> Result<Settings, SettingsError> {
        validate(patch)?;
        self.update(|next| {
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
            if let Some(v) = &patch.theme {
                put(THEME, json!(v));
            }
            if let Some(v) = &patch.font_size {
                put(FONT_SIZE, json!(v));
            }
            if let Some(v) = &patch.unit {
                put(UNIT, json!(v));
            }
            if let Some(v) = patch.start_page {
                put(START_PAGE, json!(v));
            }
            if let Some(shortcuts) = &patch.shortcuts {
                put_shortcuts(next, shortcuts);
            }
        })?;
        Ok(self.get())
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
        self.update(|next| {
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
        })
    }

    /// 这台打印机上次用的偏移和纸张（`printers[名字]`）。键没有、值不合法（偏移不是两个有限的数、超出 ±100 mm，
    /// 纸张名不是非空的文字）的都当没有。打印机名不分大小写，和 Windows 一样。
    pub fn printer_memory(&self, printer: &str) -> PrinterMemory {
        let Ok(raw) = self.raw.lock() else {
            return PrinterMemory::default();
        };
        printer_entry(&raw, printer)
            .map_or_else(PrinterMemory::default, |(_, entry)| read_memory(entry))
    }

    /// 记着打印偏移或纸张的打印机，按名字排（不分大小写）。两样都读不出来的不给。
    pub fn printer_memories(&self) -> Vec<PrinterRecord> {
        let Ok(raw) = self.raw.lock() else {
            return Vec::new();
        };
        let mut records: Vec<PrinterRecord> = raw
            .get(PRINTERS)
            .and_then(Value::as_object)
            .into_iter()
            .flatten()
            .map(|(printer, entry)| PrinterRecord {
                printer: printer.clone(),
                memory: read_memory(entry),
            })
            .filter(|record| record.memory != PrinterMemory::default())
            .collect();
        records.sort_by_cached_key(|record| record.printer.to_lowercase());
        records
    }

    /// 删掉这台打印机的记录（名字不分大小写），返回剩下的（同 [`Self::printer_memories`]）。没有这一台也算成功，不写
    /// 文件；别的打印机的记录原样；写不成时设置不变。
    pub fn forget_printer(&self, printer: &str) -> Result<Vec<PrinterRecord>, SettingsError> {
        let known = printer_entry(&*self.lock()?, printer).is_some();
        if known {
            let wanted = printer.to_lowercase();
            self.update(|next| {
                if let Some(Value::Object(printers)) = next.get_mut(PRINTERS) {
                    printers.retain(|name, _| name.to_lowercase() != wanted);
                }
            })?;
        }
        Ok(self.printer_memories())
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
        self.update(|next| {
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
        })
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

/// 一台打印机的记录里的偏移和纸张。键没有、值不合法（偏移不是两个有限的数、超出 ±100 mm，纸张名不是非空的文字）的
/// 都当没有。
fn read_memory(entry: &Value) -> PrinterMemory {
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
    if patch
        .theme
        .as_deref()
        .is_some_and(|theme| !THEMES.contains(&theme))
    {
        return invalid("界面颜色只能是 dark-1、dark-2、dark-3、dark-4、light 里的一个");
    }
    if patch
        .font_size
        .as_deref()
        .is_some_and(|size| !FONT_SIZES.contains(&size))
    {
        return invalid("界面字号只能是 standard、large 里的一个");
    }
    if patch
        .unit
        .as_deref()
        .is_some_and(|unit| !UNITS.contains(&unit))
    {
        return invalid("单位只能是 mm、pt、px 里的一个");
    }
    if let Some(shortcuts) = &patch.shortcuts {
        check_shortcuts(shortcuts).map_err(|message| SettingsError::Invalid(message.to_owned()))?;
    }
    Ok(())
}

/// 整份快捷键的样子和条数对不对；不对时说哪里不对。
pub(crate) fn check_shortcuts(shortcuts: &Shortcuts) -> Result<(), &'static str> {
    if shortcuts.len() > MAX_SHORTCUTS {
        return Err("快捷键最多记 200 条命令");
    }
    for (command, combos) in shortcuts {
        if !valid_command(command) {
            return Err("快捷键里的命令编号不对");
        }
        if combos.len() > MAX_COMBOS {
            return Err("一条命令最多记 4 个快捷键");
        }
        if !combos.iter().all(|combo| valid_combo(combo)) {
            return Err("快捷键要是 1 到 32 个字符，不能有控制字符");
        }
    }
    Ok(())
}

/// 命令编号的样子：1 到 64 个字母、数字、`.`、`-`。
fn valid_command(command: &str) -> bool {
    (1..=MAX_COMMAND_CHARS).contains(&command.len())
        && command
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'.' || byte == b'-')
}

/// 组合键的样子：1 到 32 个字符，没有控制字符。
fn valid_combo(combo: &str) -> bool {
    !combo.is_empty()
        && combo.chars().count() <= MAX_COMBO_CHARS
        && !combo.chars().any(char::is_control)
}

/// 一条命令的组合键：最多 4 个样子对的字符串；空数组是这条命令没有快捷键。有一项不对就整条不算。
fn read_combos(value: &Value) -> Option<Vec<String>> {
    let combos = value.as_array()?;
    if combos.len() > MAX_COMBOS {
        return None;
    }
    combos
        .iter()
        .map(|combo| {
            combo
                .as_str()
                .filter(|combo| valid_combo(combo))
                .map(str::to_owned)
        })
        .collect()
}

/// `shortcuts` 里样子对的条目，最多 [`MAX_SHORTCUTS`] 条：不合样子的和超出条数的不给界面。
fn read_shortcuts(raw: &Map<String, Value>) -> Shortcuts {
    raw.get(SHORTCUTS)
        .and_then(Value::as_object)
        .into_iter()
        .flatten()
        .filter(|(command, _)| valid_command(command))
        .filter_map(|(command, combos)| Some((command.clone(), read_combos(combos)?)))
        .take(MAX_SHORTCUTS)
        .collect()
}

/// 把界面给的整份快捷键写进 `shortcuts`。读的时候给了界面的那些条目换成这一份（这一份里没有的就删掉），没给界面的
/// （不合样子的、超出条数的）原样留着。本来没有 `shortcuts`、给的又是空的就不添。
fn put_shortcuts(raw: &mut Map<String, Value>, shortcuts: &Shortcuts) {
    let shown = read_shortcuts(raw);
    let mut next = raw
        .get(SHORTCUTS)
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    next.retain(|command, _| !shown.contains_key(command));
    next.extend(
        shortcuts
            .iter()
            .map(|(command, combos)| (command.clone(), json!(combos))),
    );
    if !next.is_empty() || raw.contains_key(SHORTCUTS) {
        raw.insert(SHORTCUTS.to_owned(), Value::Object(next));
    }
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
        theme: value(THEME)
            .and_then(Value::as_str)
            .filter(|theme| THEMES.contains(theme))
            .map_or(defaults.theme, str::to_owned),
        font_size: value(FONT_SIZE)
            .and_then(Value::as_str)
            .filter(|size| FONT_SIZES.contains(size))
            .map_or(defaults.font_size, str::to_owned),
        unit: value(UNIT)
            .and_then(Value::as_str)
            .filter(|unit| UNITS.contains(unit))
            .map_or(defaults.unit, str::to_owned),
        start_page: flag(START_PAGE, defaults.start_page),
        shortcuts: read_shortcuts(raw),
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

    fn saved_json(dir: &Path) -> Value {
        serde_json::from_slice(&fs::read(dir.join("settings.json")).unwrap()).unwrap()
    }

    fn shortcuts(entries: &[(&str, &[&str])]) -> Shortcuts {
        entries
            .iter()
            .map(|(command, combos)| {
                let combos = combos.iter().map(|combo| (*combo).to_owned()).collect();
                ((*command).to_owned(), combos)
            })
            .collect()
    }

    fn theme_patch(theme: &str) -> SettingsPatch {
        SettingsPatch {
            theme: Some(theme.to_owned()),
            ..SettingsPatch::default()
        }
    }

    fn font_size_patch(size: &str) -> SettingsPatch {
        SettingsPatch {
            font_size: Some(size.to_owned()),
            ..SettingsPatch::default()
        }
    }

    fn shortcut_patch(shortcuts: Shortcuts) -> SettingsPatch {
        SettingsPatch {
            shortcuts: Some(shortcuts),
            ..SettingsPatch::default()
        }
    }

    /// 文件里的 `shortcuts`：四条样子对的（其中一条的编号、组合键正好到上限），别的各有一处不对。
    fn mixed_shortcuts() -> Value {
        json!({
            "edit.undo": ["Ctrl+Z", "F4"],
            "object.group": [],
            "future.command-2": ["Ctrl+Alt+G"],
            ("a".repeat(64)): ["界".repeat(32)],
            "bad key": ["Ctrl+B"],
            "中文": ["Ctrl+B"],
            "": ["Ctrl+B"],
            ("a".repeat(65)): ["Ctrl+B"],
            "edit.redo": "Ctrl+Y",
            "edit.delete": ["1", "2", "3", "4", "5"],
            "view.zoomIn": [""],
            "view.zoomOut": ["a\nb"],
            "view.fitPage": ["1".repeat(33)],
            "view.actualSize": [1],
        })
    }

    #[test]
    fn theme_comes_from_ui_and_an_unknown_value_reads_as_dark_2() {
        let dir = scratch("theme-read");
        for (text, theme) in [
            ("{}", "dark-2"),
            (r#"{"ui":{"theme":"dark-4"}}"#, "dark-4"),
            (r#"{"ui":{"theme":"light"}}"#, "light"),
            (r#"{"ui":{"theme":"white"}}"#, "dark-2"),
            (r#"{"ui":{"theme":3}}"#, "dark-2"),
            (r#"{"ui":"dark-1"}"#, "dark-2"),
        ] {
            fs::write(dir.join("settings.json"), text).unwrap();
            assert_eq!(SettingsFile::load(&dir).get().theme, theme, "{text}");
        }
        let json = serde_json::to_value(Settings::default()).unwrap();
        assert_eq!(
            (&json["theme"], &json["shortcuts"]),
            (&json!("dark-2"), &json!({}))
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn theme_is_saved_next_to_other_ui_keys_and_other_values_are_refused() {
        let dir = scratch("theme-write");
        let original = r#"{"fmt":1,"ui":{"theme":"dark-2","workspace":"货代单证","unit":"mm"}}"#;
        fs::write(dir.join("settings.json"), original).unwrap();
        let file = SettingsFile::load(&dir);
        for bad in ["white", "", "Dark-1", "Light", "dark-5"] {
            assert!(
                matches!(file.set(&theme_patch(bad)), Err(SettingsError::Invalid(_))),
                "{bad}"
            );
        }
        assert_eq!(
            fs::read_to_string(dir.join("settings.json")).unwrap(),
            original
        );
        assert_eq!(file.set(&theme_patch("light")).unwrap().theme, "light");
        assert_eq!(saved_json(&dir)["ui"]["theme"], "light");
        assert_eq!(file.set(&theme_patch("dark-1")).unwrap().theme, "dark-1");
        assert_eq!(
            saved_json(&dir)["ui"],
            json!({ "theme": "dark-1", "workspace": "货代单证", "unit": "mm" })
        );
        assert_eq!(SettingsFile::load(&dir).get().theme, "dark-1");
        // 界面颜色、快捷键和引擎无关
        assert!(!theme_patch("dark-1").touches_engine());
        assert!(!shortcut_patch(Shortcuts::new()).touches_engine());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn font_size_comes_from_ui_and_an_unknown_value_reads_as_standard() {
        let dir = scratch("font-size-read");
        for (text, size) in [
            ("{}", "standard"),
            (r#"{"ui":{"fontSize":"large"}}"#, "large"),
            (r#"{"ui":{"fontSize":"standard"}}"#, "standard"),
            (r#"{"ui":{"fontSize":"Large"}}"#, "standard"),
            (r#"{"ui":{"fontSize":14}}"#, "standard"),
            (r#"{"ui":"large"}"#, "standard"),
        ] {
            fs::write(dir.join("settings.json"), text).unwrap();
            assert_eq!(SettingsFile::load(&dir).get().font_size, size, "{text}");
        }
        let json = serde_json::to_value(Settings::default()).unwrap();
        assert_eq!(&json["fontSize"], &json!("standard"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn font_size_is_saved_next_to_other_ui_keys_and_other_values_are_refused() {
        let dir = scratch("font-size-write");
        let original = r#"{"fmt":1,"ui":{"theme":"light","unit":"pt"}}"#;
        fs::write(dir.join("settings.json"), original).unwrap();
        let file = SettingsFile::load(&dir);
        for bad in ["", "Large", "medium", "14"] {
            assert!(
                matches!(
                    file.set(&font_size_patch(bad)),
                    Err(SettingsError::Invalid(_))
                ),
                "{bad}"
            );
        }
        assert_eq!(
            fs::read_to_string(dir.join("settings.json")).unwrap(),
            original
        );
        let patch: SettingsPatch = serde_json::from_value(json!({ "fontSize": "large" })).unwrap();
        assert_eq!(file.set(&patch).unwrap().font_size, "large");
        assert_eq!(
            saved_json(&dir)["ui"],
            json!({ "theme": "light", "fontSize": "large", "unit": "pt" })
        );
        assert_eq!(SettingsFile::load(&dir).get().font_size, "large");
        assert_eq!(
            file.set(&font_size_patch("standard")).unwrap().font_size,
            "standard"
        );
        assert!(!font_size_patch("large").touches_engine());
        assert!(serde_json::from_value::<SettingsPatch>(json!({ "fontSize": 14 })).is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn unit_and_start_page_come_from_ui_and_bad_values_read_as_defaults() {
        let dir = scratch("unit-read");
        for (text, unit, start_page) in [
            ("{}", "mm", true),
            (r#"{"ui":{"unit":"pt","startPage":false}}"#, "pt", false),
            (r#"{"ui":{"unit":"px","startPage":true}}"#, "px", true),
            (r#"{"ui":{"unit":"cm","startPage":0}}"#, "mm", true),
            (r#"{"ui":{"unit":"PT","startPage":"false"}}"#, "mm", true),
            (r#"{"ui":"pt"}"#, "mm", true),
        ] {
            fs::write(dir.join("settings.json"), text).unwrap();
            let settings = SettingsFile::load(&dir).get();
            assert_eq!(
                (settings.unit.as_str(), settings.start_page),
                (unit, start_page),
                "{text}"
            );
        }
        let json = serde_json::to_value(Settings::default()).unwrap();
        assert_eq!(
            (&json["unit"], &json["startPage"]),
            (&json!("mm"), &json!(true))
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn unit_and_start_page_are_saved_under_ui_and_other_units_are_refused() {
        let dir = scratch("unit-write");
        let original = r#"{"fmt":1,"ui":{"theme":"dark-3","workspace":"货代单证"}}"#;
        fs::write(dir.join("settings.json"), original).unwrap();
        let file = SettingsFile::load(&dir);
        for bad in ["cm", "", "MM", "in"] {
            let patch = SettingsPatch {
                unit: Some(bad.to_owned()),
                start_page: Some(false),
                ..SettingsPatch::default()
            };
            assert!(
                matches!(file.set(&patch), Err(SettingsError::Invalid(_))),
                "{bad}"
            );
        }
        assert_eq!(
            fs::read_to_string(dir.join("settings.json")).unwrap(),
            original,
            "不合法的整个不写"
        );
        let patch: SettingsPatch =
            serde_json::from_value(json!({ "unit": "px", "startPage": false })).unwrap();
        assert!(!patch.touches_engine());
        let settings = file.set(&patch).unwrap();
        assert_eq!((settings.unit.as_str(), settings.start_page), ("px", false));
        assert_eq!(
            saved_json(&dir)["ui"],
            json!({ "theme": "dark-3", "workspace": "货代单证", "unit": "px", "startPage": false })
        );
        assert_eq!(SettingsFile::load(&dir).get(), settings);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn only_well_shaped_shortcuts_are_shown_and_the_rest_stay_in_the_file() {
        let dir = scratch("shortcuts-read");
        assert!(SettingsFile::load(&dir).get().shortcuts.is_empty());
        let text = json!({ "shortcuts": mixed_shortcuts() }).to_string();
        fs::write(dir.join("settings.json"), text).unwrap();
        let file = SettingsFile::load(&dir);
        let mut shown = shortcuts(&[
            ("edit.undo", &["Ctrl+Z", "F4"]),
            ("object.group", &[]),
            ("future.command-2", &["Ctrl+Alt+G"]),
        ]);
        shown.insert("a".repeat(64), vec!["界".repeat(32)]);
        assert_eq!(file.get().shortcuts, shown);
        // 改别的设置，不合样子的条目一条不动
        file.set(&theme_patch("dark-3")).unwrap();
        assert_eq!(saved_json(&dir)["shortcuts"], mixed_shortcuts());
        // `shortcuts` 不是对象时当没有
        fs::write(dir.join("settings.json"), r#"{"shortcuts":["Ctrl+Z"]}"#).unwrap();
        assert!(SettingsFile::load(&dir).get().shortcuts.is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_shortcut_patch_is_the_whole_set_but_keeps_what_was_not_shown() {
        let dir = scratch("shortcuts-write");
        let printers = json!({ "P": { "offsetMm": [1.0, 2.0] } });
        let original = json!({ "shortcuts": mixed_shortcuts(), "printers": printers });
        fs::write(dir.join("settings.json"), original.to_string()).unwrap();
        let file = SettingsFile::load(&dir);
        // edit.redo 原来写错了值，给了就换掉；object.group 和 64 个字符的那条这次没给
        let given = shortcuts(&[
            ("edit.undo", &["Ctrl+Y"]),
            ("edit.redo", &["Ctrl+Shift+Z"]),
            ("future.command-2", &["Ctrl+Alt+G"]),
        ]);
        let settings = file.set(&shortcut_patch(given.clone())).unwrap();
        assert_eq!(settings.shortcuts, given);
        let mut expected = mixed_shortcuts().as_object().unwrap().clone();
        expected.insert("edit.undo".to_owned(), json!(["Ctrl+Y"]));
        expected.insert("edit.redo".to_owned(), json!(["Ctrl+Shift+Z"]));
        expected.remove("object.group");
        expected.remove(&"a".repeat(64));
        assert_eq!(
            saved_json(&dir)["shortcuts"],
            Value::Object(expected.clone())
        );
        assert_eq!(saved_json(&dir)["printers"], printers);
        assert_eq!(SettingsFile::load(&dir).get().shortcuts, given);
        // 全部恢复默认：给过界面的都删掉，不合样子的还在
        let settings = file.set(&shortcut_patch(Shortcuts::new())).unwrap();
        assert!(settings.shortcuts.is_empty());
        for command in given.keys() {
            expected.remove(command);
        }
        assert_eq!(saved_json(&dir)["shortcuts"], Value::Object(expected));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_badly_shaped_shortcut_patch_is_refused_as_a_whole() {
        let dir = scratch("shortcuts-bad");
        let file = SettingsFile::load(&dir);
        let long_command = "a".repeat(65);
        let long_combo = "1".repeat(33);
        let too_many: Shortcuts = (0..201).map(|i| (format!("c{i:03}"), Vec::new())).collect();
        for bad in [
            shortcuts(&[("bad key", &["Ctrl+B"])]),
            shortcuts(&[("", &["Ctrl+B"])]),
            shortcuts(&[(&long_command, &["Ctrl+B"])]),
            shortcuts(&[("edit.undo", &["1", "2", "3", "4", "5"])]),
            shortcuts(&[("edit.undo", &[""])]),
            shortcuts(&[("edit.undo", &[&long_combo])]),
            shortcuts(&[("edit.undo", &["a\u{7}"])]),
            // 一条对、一条不对：对的那条也不写
            shortcuts(&[("edit.undo", &["Ctrl+Y"]), ("view.zoomIn", &["\n"])]),
            too_many,
        ] {
            let patch = SettingsPatch {
                history_limit: Some(9),
                ..shortcut_patch(bad)
            };
            let result = file.set(&patch);
            assert!(
                matches!(result, Err(SettingsError::Invalid(_))),
                "{result:?}"
            );
        }
        assert_eq!(file.get(), Settings::default(), "一起给的别的项也不改");
        assert!(!dir.join("settings.json").exists());
        // 类型不对的，读参数时就拒绝
        for bad in [
            json!({ "shortcuts": { "edit.undo": "Ctrl+Z" } }),
            json!({ "shortcuts": { "edit.undo": [1] } }),
            json!({ "shortcuts": ["Ctrl+Z"] }),
            json!({ "theme": 2 }),
        ] {
            assert!(
                serde_json::from_value::<SettingsPatch>(bad.clone()).is_err(),
                "{bad}"
            );
        }
        // 正好到上限：200 条、编号 64 个字符、组合键 32 个字符、一条 4 个
        let mut full: Shortcuts = (0..199).map(|i| (format!("c{i:03}"), Vec::new())).collect();
        let combos = vec!["界".repeat(32), "F1".into(), "F2".into(), "F3".into()];
        full.insert("a".repeat(64), combos);
        assert_eq!(full.len(), 200);
        let settings = file.set(&shortcut_patch(full.clone())).unwrap();
        assert_eq!(settings.shortcuts, full);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn only_200_shortcuts_are_shown_and_the_others_stay() {
        let dir = scratch("shortcuts-many");
        let entries: Map<String, Value> = (0..201)
            .map(|i| (format!("c{i:03}"), json!(["F1"])))
            .collect();
        let text = json!({ "shortcuts": entries }).to_string();
        fs::write(dir.join("settings.json"), text).unwrap();
        let file = SettingsFile::load(&dir);
        let shown = file.get().shortcuts;
        assert_eq!(shown.len(), 200);
        assert!(!shown.contains_key("c200"));
        file.set(&shortcut_patch(shown)).unwrap();
        assert_eq!(saved_json(&dir)["shortcuts"]["c200"], json!(["F1"]));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn saving_the_same_values_does_not_rewrite_the_file() {
        let dir = scratch("same");
        let file = SettingsFile::load(&dir);
        let patch = SettingsPatch {
            shortcuts: Some(shortcuts(&[("edit.undo", &["Ctrl+Y"])])),
            ..theme_patch("dark-3")
        };
        file.set(&patch).unwrap();
        fs::remove_file(dir.join("settings.json")).unwrap();
        file.set(&patch).unwrap();
        assert!(!dir.join("settings.json").exists(), "和原来一样不写");
        // 本来没有快捷键，给一份空的不算改；删没记过的打印机也不算
        let compact = r#"{"fmt":1,"printers":{"P":{"offsetMm":[1,2]}}}"#;
        fs::write(dir.join("settings.json"), compact).unwrap();
        let file = SettingsFile::load(&dir);
        file.set(&shortcut_patch(Shortcuts::new())).unwrap();
        file.forget_printer("没有这台").unwrap();
        assert_eq!(
            fs::read_to_string(dir.join("settings.json")).unwrap(),
            compact
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn settings_are_unchanged_when_the_file_cannot_be_written() {
        let dir = scratch("unwritable");
        let path = dir.join("settings.json");
        let text = r#"{"ui":{"theme":"dark-3"},"printers":{"P":{"offsetMm":[1,2]}}}"#;
        fs::write(&path, text).unwrap();
        let file = SettingsFile::load(&dir);
        // 换成同名的文件夹：临时文件改名换不上去
        fs::remove_file(&path).unwrap();
        fs::create_dir(&path).unwrap();
        let patch = SettingsPatch {
            shortcuts: Some(shortcuts(&[("edit.undo", &["F2"])])),
            ..theme_patch("dark-1")
        };
        assert!(matches!(file.set(&patch), Err(SettingsError::Io(_))));
        assert!(matches!(
            file.forget_printer("P"),
            Err(SettingsError::Io(_))
        ));
        assert_eq!(file.get().theme, "dark-3");
        assert!(file.get().shortcuts.is_empty());
        assert_eq!(file.printer_memories().len(), 1);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn printers_are_listed_by_name_with_the_values_that_can_be_read() {
        let dir = scratch("printer-list");
        fs::write(
            dir.join("settings.json"),
            r#"{"printers":{
                "zebra":{"offsetMm":[0.5,-1]},
                "Brother":{"paper":"A4","future":true},
                "apple":{"offsetMm":[1,2],"paper":" Letter "},
                "标签机":{"offsetMm":[500,0],"paper":"4×6 英寸"},
                "Empty":{},
                "Broken":{"offsetMm":[1],"paper":3},
                "Text":"x"}}"#,
        )
        .unwrap();
        let list = SettingsFile::load(&dir).printer_memories();
        assert_eq!(
            serde_json::to_value(&list).unwrap(),
            json!([
                { "printer": "apple", "offsetMm": [1.0, 2.0], "paper": "Letter" },
                { "printer": "Brother", "offsetMm": null, "paper": "A4" },
                { "printer": "zebra", "offsetMm": [0.5, -1.0], "paper": null },
                { "printer": "标签机", "offsetMm": null, "paper": "4×6 英寸" },
            ])
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn forgetting_a_printer_ignores_case_and_keeps_the_others() {
        let dir = scratch("printer-forget");
        let file = SettingsFile::load(&dir);
        assert!(file.forget_printer("P").unwrap().is_empty());
        assert!(!dir.join("settings.json").exists());
        fs::write(
            dir.join("settings.json"),
            r#"{"fmt":1,"ui":{"theme":"dark-4"},"printers":{
                "EPSON LQ-630KII":{"offsetMm":[1,2],"paper":"A4"},
                "epson lq-630kii":{"offsetMm":[3,4]},
                "Zebra":{"offsetMm":[5,6],"future":"keep"},
                "Empty":{}}}"#,
        )
        .unwrap();
        let file = SettingsFile::load(&dir);
        let left = file.forget_printer("Epson LQ-630kii").unwrap();
        let names: Vec<&str> = left.iter().map(|record| record.printer.as_str()).collect();
        assert_eq!(names, ["Zebra"]);
        let saved = saved_json(&dir);
        assert_eq!(
            saved["printers"],
            json!({ "Zebra": { "offsetMm": [5, 6], "future": "keep" }, "Empty": {} })
        );
        assert_eq!(saved["ui"]["theme"], "dark-4");
        assert_eq!(file.forget_printer("EPSON LQ-630KII").unwrap(), left);
        let _ = fs::remove_dir_all(&dir);
    }
}
