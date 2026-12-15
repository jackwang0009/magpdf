//! 字体来源（方案 5.4）：系统字体与内置开源字体。
//!
//! 1. 系统字体：读 `C:\Windows\Fonts` 下的字体文件，按 OS/2 fsType 判断能否嵌入；
//! 2. 内置开源字体：`assets/fonts/` 里的子集（OFL 1.1，按 OFL 改名），随软件分发；
//! 3. 网络：环境变量 `MAGPDF_FONT_DIR` 指向额外字体目录时一并扫描（CI 与评测用）。
//!
//! 内置子集缺失时只用系统字体，报告里会写明（网络下载的字体不入库，避免无谓的体积）。

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use serde::{Deserialize, Serialize};

use crate::fontfile::{FontFace, fs_type_allows_embedding, read_face_facts};

/// PDF 字体描述符 Flags 的位（PDF 32000-1 表 123）。
pub const FLAG_FIXED_PITCH: u32 = 1;
pub const FLAG_SERIF: u32 = 1 << 1;
pub const FLAG_SYMBOLIC: u32 = 1 << 2;
pub const FLAG_NONSYMBOLIC: u32 = 1 << 5;
pub const FLAG_ITALIC: u32 = 1 << 6;
pub const FLAG_FORCE_BOLD: u32 = 1 << 18;

/// 字体族分类（方案 5.4 列出的中文字体，加上常见的西文类别）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
pub enum Family {
    Song,
    Hei,
    Kai,
    FangSong,
    YaHei,
    Serif,
    Sans,
    Mono,
    Unknown,
}

impl Family {
    /// 从 PDF 的 BaseFont 名（已去子集前缀）推断族。
    pub fn from_name(name: &str) -> Self {
        let n = name.to_ascii_lowercase();
        let has = |keys: &[&str]| keys.iter().any(|k| n.contains(k));
        if has(&[
            "fangsong",
            "fang song",
            "fangsong_gb2312",
            "stfangsong",
            "simfang",
            "仿宋",
        ]) {
            return Self::FangSong;
        }
        if has(&["kai", "zhuque", "stkaiti", "楷"]) {
            return Self::Kai;
        }
        if has(&["yahei", "雅黑"]) {
            return Self::YaHei;
        }
        if has(&[
            "heiti",
            "simhei",
            "stheiti",
            "黑体",
            "sourcehan-",
            "sourcehansans",
        ]) {
            return Self::Hei;
        }
        if has(&[
            "song",
            "simsun",
            "stsong",
            "nsimsun",
            "ming",
            "宋",
            "sourcehanserif",
            "sourcehan-regular",
        ]) {
            return Self::Song;
        }
        if has(&["courier", "mono", "consol", "cascadia"]) {
            return Self::Mono;
        }
        if has(&["times", "serif", "georgia", "book", "cambria", "antiqua"]) {
            return Self::Serif;
        }
        if has(&[
            "arial",
            "helvetica",
            "sans",
            "calibri",
            "segoe",
            "verdana",
            "tahoma",
        ]) {
            return Self::Sans;
        }
        Self::Unknown
    }
}

/// 一个候选字体。
#[derive(Debug, Clone)]
pub struct Candidate {
    pub path: PathBuf,
    pub index: u32,
    pub family: Family,
    /// 字重（400、700 等）。
    pub weight: i32,
    pub italic: bool,
    /// 字体文件里的 PS 名。
    pub name: String,
    /// name 表家族名（如 "Times New Roman"），用于同名匹配。
    pub family_name: String,
    /// 是否内置（`assets/fonts` 或 `MAGPDF_FONT_DIR`）。
    pub builtin: bool,
    /// OS/2 fsType；`None` 表示字体没有 OS/2 表。
    pub fs_type: Option<u16>,
    /// 家族名的简体中文写法（`name` 表 ID 1，语言 0x0804），没有时为 `None`。
    pub family_zh: Option<String>,
    /// 家族名别的语言的写法，不含 `family_name` 和 `family_zh`。
    pub family_others: Vec<String>,
    /// 这个字体文件是粗体、斜体（OS/2 fsSelection、head macStyle 读出来的；两张表都没有时按名字猜）。
    /// 和上面按名字猜的 `weight`、`italic` 不是一回事：字体列表和选粗体、斜体看的是这两个。
    pub bold_face: bool,
    pub italic_face: bool,
    /// cmap 里有常用汉字（的、一、中、国）。
    pub has_hanzi: bool,
    /// cmap 里有拉丁字母，而且不是符号编码。
    pub has_latin: bool,
}

impl Default for Candidate {
    /// 空壳，测试里造假字体用：`Candidate { fs_type: Some(2), ..Candidate::default() }`。
    fn default() -> Self {
        Self {
            path: PathBuf::new(),
            index: 0,
            family: Family::Unknown,
            weight: 400,
            italic: false,
            name: String::new(),
            family_name: String::new(),
            builtin: false,
            fs_type: None,
            family_zh: None,
            family_others: Vec::new(),
            bold_face: false,
            italic_face: false,
            has_hanzi: false,
            has_latin: true,
        }
    }
}

impl Candidate {
    pub fn embeddable(&self) -> bool {
        self.fs_type.map(fs_type_allows_embedding).unwrap_or(true)
    }

    /// 字体列表里不给用户看的：`@` 开头的竖排名，和既没有拉丁字母也没有常用汉字的（Symbol、Wingdings、
    /// Marlett 这类符号字体，画出来是图案不是字）。
    fn hidden(&self) -> bool {
        let vertical = |name: &str| name.starts_with('@');
        vertical(&self.family_name)
            || self.family_zh.as_deref().is_some_and(vertical)
            || !(self.has_latin || self.has_hanzi)
    }

    /// 与目标族的匹配分数：族相同 0，同类（中文/西文）1，不同 2。
    fn family_score(&self, want: Family) -> u8 {
        if self.family == want {
            return 0;
        }
        let cjk = |f: Family| {
            matches!(
                f,
                Family::Song | Family::Hei | Family::Kai | Family::FangSong | Family::YaHei
            )
        };
        if cjk(self.family) == cjk(want) || want == Family::Unknown {
            1
        } else {
            2
        }
    }
}

/// 系统字体面缓存的上限，避免长寿命进程把整目录的大 TTC 一直留在内存里。
const MAX_CACHED_FACES: usize = 32;

#[derive(Debug, Default)]
struct FaceCache {
    entries: BTreeMap<(PathBuf, u32), Arc<FontFace>>,
    order: VecDeque<(PathBuf, u32)>,
}

/// 字体库：候选列表加一个按需加载的缓存。
#[derive(Debug, Default)]
pub struct FontLibrary {
    pub candidates: Vec<Candidate>,
    /// 加载过的字体面（路径, 面索引）→ 字体。内部可变，供 [`Self::shared`] 直接复用。
    cache: Mutex<FaceCache>,
    /// 按族归并好的字体列表（[`Self::families`]），第一次要的时候算，之后不再变。
    families: OnceLock<Vec<SystemFamily>>,
    /// 按 PDF 里的字体名找族用的索引（[`Self::match_pdf_font`]）：族名、别名去掉大小写、空白、`-`、`_` 之后
    /// → 列表里第一个有这个名字的族的下标。第一次要的时候算，之后不再变。
    pdf_names: OnceLock<HashMap<String, usize>>,
}

/// 一个字体族：常规、粗体、斜体、粗斜体几个字体文件合成一项（`font.system` 的一项，也是按名字选字体的依据）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SystemFamily {
    /// 给用户看的族名：字体里有简体中文族名的用中文名（“微软雅黑”），没有的用英文名（“Arial”）。
    pub family: String,
    /// 这个族别的叫法（英文族名、别的语言的族名），不含 `family` 本身。
    pub aliases: Vec<String>,
    /// 许可允许嵌入（OS/2 fsType）。族里几个文件说法不一样时以常规体为准。
    pub embeddable: bool,
    /// 有常用汉字。
    pub cjk: bool,
    /// 各个样式的字体文件在 [`FontLibrary::candidates`] 里的下标：常规、粗体、斜体、粗斜体。
    faces: [Option<usize>; 4],
}

impl SystemFamily {
    /// 有粗体的字体文件（粗斜体不算）。
    pub fn has_bold(&self) -> bool {
        self.faces[1].is_some()
    }

    /// 有斜体的字体文件（粗斜体不算）。
    pub fn has_italic(&self) -> bool {
        self.faces[2].is_some()
    }

    /// 要这个样式的字体文件在候选列表里的下标。不要粗体、斜体时，没有常规体的族用它有的第一个文件；
    /// 要粗体或斜体而没有对应的文件时是 `None`，不拿别的样式凑数（不做假粗体、假斜体）。
    pub fn face_index(&self, bold: bool, italic: bool) -> Option<usize> {
        if bold || italic {
            return self.faces[usize::from(bold) + 2 * usize::from(italic)];
        }
        self.faces.iter().flatten().next().copied()
    }
}

/// 按名字选字体选不了的原因，说法写给用户看。
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum FontProblem {
    #[error("系统里没有“{family}”这款字体")]
    NotFound { family: String },
    /// `style` 是“粗体”“斜体”“粗斜体”。
    #[error("{family} 没有{style}")]
    NoStyle {
        family: String,
        style: &'static str,
        bold: bool,
        italic: bool,
    },
    #[error("“{family}”这款字体的许可不允许嵌入，换一款")]
    NotEmbeddable { family: String },
}

/// 按名字选中的一个字体文件。
#[derive(Debug, Clone, Copy)]
pub struct ResolvedFont<'a> {
    pub candidate: &'a Candidate,
    pub family: &'a SystemFamily,
}

impl FontLibrary {
    /// 用现成的候选字体列表造一个字体库，不扫描任何目录（别的 crate 的测试里用假的字体列表）。
    pub fn from_candidates(candidates: Vec<Candidate>) -> Self {
        Self {
            candidates,
            ..Self::default()
        }
    }

    /// 扫描系统字体目录（Windows 用 `%WINDIR%\Fonts`，其他平台此时返回空表）与内置字体目录。
    pub fn scan_default() -> Self {
        let mut lib = Self::default();
        if let Some(dir) = system_fonts_dir() {
            lib.add_dir(&dir, false);
        }
        for dir in builtin_dirs() {
            lib.add_dir(&dir, true);
        }
        lib
    }

    /// 进程级的默认字体库（第一次调用时扫描）。
    pub fn shared() -> &'static FontLibrary {
        static LIB: OnceLock<FontLibrary> = OnceLock::new();
        LIB.get_or_init(Self::scan_default)
    }

    /// 加入一个目录下的全部字体（`.ttf`/`.otf`/`.ttc`，TTC 只取第 0 面，Windows 的字体集合
    /// 第 0 面就是常规体）。
    pub fn add_dir(&mut self, dir: &Path, builtin: bool) {
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        let mut names: Vec<PathBuf> = entries
            .filter_map(|e| e.ok())
            .map(|e| e.path())
            .filter(|p| {
                matches!(
                    p.extension()
                        .and_then(|e| e.to_str())
                        .map(|e| e.to_ascii_lowercase())
                        .as_deref(),
                    Some("ttf" | "otf" | "ttc")
                )
            })
            .collect();
        names.sort();
        for path in names {
            // 一个文件读一遍：字体集合（TTC）里的每个面都从这份数据里读
            let Ok(data) = std::fs::read(&path) else {
                continue;
            };
            let origin = path
                .file_name()
                .map(|s| s.to_string_lossy().into_owned())
                .unwrap_or_default();
            let stem = path
                .file_stem()
                .map(|s| s.to_string_lossy().into_owned())
                .unwrap_or_default();
            for index in 0..ttc_faces(&path) {
                let Some(facts) = read_face_facts(&data, index, &origin) else {
                    continue;
                };
                let (family, weight, italic) = classify(&stem, &facts.postscript_name);
                self.candidates.push(Candidate {
                    path: path.clone(),
                    index,
                    family,
                    weight,
                    italic,
                    name: facts.postscript_name,
                    family_name: facts.family_name,
                    builtin,
                    fs_type: facts.fs_type,
                    family_zh: facts.family_zh,
                    family_others: facts.family_others,
                    bold_face: facts.bold.unwrap_or(weight >= 600),
                    italic_face: facts.italic.unwrap_or(italic),
                    has_hanzi: facts.has_hanzi,
                    has_latin: facts.has_latin,
                });
            }
        }
    }

    /// 按族、字重、斜体挑最合适的**可嵌入**字体。
    pub fn best_match(&self, family: Family, weight: i32, italic: bool) -> Option<&Candidate> {
        self.candidates
            .iter()
            .filter(|c| c.embeddable())
            .min_by_key(|c| match_key(c, family, weight, italic))
    }

    /// 可以嵌入的字体按和 [`Self::best_match`] 一样的先后排好：族、字重、斜体、内置、常用中文字体、名字。
    pub fn ranked(&self, family: Family, weight: i32, italic: bool) -> Vec<&Candidate> {
        let mut ranked: Vec<_> = self.candidates.iter().filter(|c| c.embeddable()).collect();
        ranked.sort_by_cached_key(|c| match_key(c, family, weight, italic));
        ranked
    }

    /// 名字完全一致的字体（第 2 级的"系统里装有同名字体"）。
    pub fn by_name(&self, name: &str) -> Option<&Candidate> {
        let want = name.to_ascii_lowercase();
        self.candidates
            .iter()
            .find(|c| c.name.to_ascii_lowercase() == want)
    }

    /// 加载字体面（带进程内容量受限缓存）。
    pub fn face(&self, cand: &Candidate) -> crate::error::Result<Arc<FontFace>> {
        let key = (cand.path.clone(), cand.index);
        if let Ok(guard) = self.cache.lock()
            && let Some(f) = guard.entries.get(&key)
        {
            return Ok(Arc::clone(f));
        }
        let face = Arc::new(FontFace::from_path(&cand.path, cand.index)?);
        if let Ok(mut guard) = self.cache.lock() {
            if let Some(existing) = guard.entries.get(&key) {
                return Ok(Arc::clone(existing));
            }
            while guard.entries.len() >= MAX_CACHED_FACES {
                if let Some(oldest) = guard.order.pop_front() {
                    guard.entries.remove(&oldest);
                } else {
                    guard.entries.clear();
                    break;
                }
            }
            guard.order.push_back(key.clone());
            guard.entries.insert(key, Arc::clone(&face));
        }
        Ok(face)
    }

    /// 字体族的列表：常规、粗体、斜体、粗斜体归成一项，没有重复的族，不含 `@` 开头的竖排名和符号字体；
    /// 有汉字的在前，各自按族名排（不分大小写，按码点；汉字名没法按拼音排，就按码点）。第一次要的时候算，
    /// 之后直接用。
    pub fn families(&self) -> &[SystemFamily] {
        self.families
            .get_or_init(|| build_families(&self.candidates))
    }

    /// 按族名找族，族名和别名都行，不分大小写，去掉首尾空白。
    pub fn find_family(&self, name: &str) -> Option<&SystemFamily> {
        let want = name.trim().to_lowercase();
        if want.is_empty() {
            return None;
        }
        let families = self.families();
        families
            .iter()
            .find(|f| f.family.to_lowercase() == want)
            .or_else(|| {
                families
                    .iter()
                    .find(|f| f.aliases.iter().any(|alias| alias.to_lowercase() == want))
            })
    }

    /// PDF 里的字体名对上的系统字体族，和名字里带的粗体、斜体。规矩和界面的 `matchPdfFont`
    /// （`packages/editor/src/document/fontMatch.ts`）一样，改一边要改另一边：
    ///
    /// 1. 去掉首尾空白和子集前缀（`ABCDEF+`，六个大写字母加加号），空了就对不上；
    /// 2. 整个名字对族名或别名，不分大小写，忽略空白、`-`、`_`，名字末尾的 `PSMT`、`MT`、`PS` 可有可无
    ///    （`ArialMT`、`TimesNewRomanPSMT`）；族按列表里的先后，第一个对上的算；
    /// 3. 对不上，把最后一个 `-`、`,` 或空白后面的英文词当样式词（`Bold`、`Italic`、`Oblique`、`Regular`……，
    ///    后面可以再连 `MT`、`PS`、`PSMT`）拆出来，剩下的名字再对（`Arial-BoldMT`、`Arial,Bold`）；
    /// 4. 还对不上，试名字末尾直接连着样式词的（`ArialBold`、`ArialBoldItalicMT`）。
    ///
    /// 第 3、4 步样式词认得、剩下的名字对不上族时就是对不上，不会再换个拆法试。对不上返回 `None`。
    pub fn match_pdf_font(&self, pdf_name: &str) -> Option<PdfFontMatch<'_>> {
        let name = strip_subset_tag(pdf_name);
        if name.is_empty() {
            return None;
        }
        if let Some(family) = self.lookup_pdf_name(name) {
            return Some(PdfFontMatch {
                family,
                bold: false,
                italic: false,
            });
        }
        if let Some((head, word)) = split_style_word(name)
            && let Some((bold, italic)) = style_of(word)
            && let Some(family) = self.lookup_pdf_name(head)
        {
            return Some(PdfFontMatch {
                family,
                bold,
                italic,
            });
        }
        if let Some((head, word)) = split_glued_style(name)
            && let Some((bold, italic)) = style_of(word)
            && let Some(family) = self.lookup_pdf_name(head)
        {
            return Some(PdfFontMatch {
                family,
                bold,
                italic,
            });
        }
        None
    }

    /// 名字（已经去掉样式）对族名或别名：整个名字比，再把末尾的 `PSMT`、`MT`、`PS` 去掉比。
    fn lookup_pdf_name(&self, name: &str) -> Option<&SystemFamily> {
        let index = self.pdf_names.get_or_init(|| {
            let mut index: HashMap<String, usize> = HashMap::new();
            for (position, family) in self.families().iter().enumerate() {
                for own in std::iter::once(&family.family).chain(family.aliases.iter()) {
                    index.entry(squash_name(own)).or_insert(position);
                }
            }
            index
        });
        let squashed = squash_name(name);
        let mut variants = vec![squashed.clone()];
        for suffix in ["psmt", "mt", "ps"] {
            if squashed.len() > suffix.len()
                && let Some(stem) = squashed.strip_suffix(suffix)
            {
                variants.push(stem.to_owned());
            }
        }
        variants
            .iter()
            .find_map(|variant| index.get(variant))
            .and_then(|&position| self.families().get(position))
    }

    /// 按名字、粗体、斜体选一个能嵌入的字体文件。找不到这个族、族里没有要的粗体或斜体、许可不让嵌入都是
    /// 错误，不会悄悄换成别的字体。
    pub fn resolve(
        &self,
        family: &str,
        bold: bool,
        italic: bool,
    ) -> Result<ResolvedFont<'_>, FontProblem> {
        let name = family.trim().to_owned();
        let found = self
            .find_family(&name)
            .ok_or_else(|| FontProblem::NotFound {
                family: name.clone(),
            })?;
        let candidate = found
            .face_index(bold, italic)
            .and_then(|index| self.candidates.get(index))
            .ok_or_else(|| {
                // 粗斜体都要而没有这个文件：族里粗体、斜体只缺一样的，直接说缺的那一样（用户关掉它就行）
                let (style, bold, italic) = match (bold, italic) {
                    (true, true) => match (found.has_bold(), found.has_italic()) {
                        (true, false) => ("斜体", false, true),
                        (false, true) => ("粗体", true, false),
                        _ => ("粗斜体", true, true),
                    },
                    (true, false) => ("粗体", true, false),
                    _ => ("斜体", false, true),
                };
                FontProblem::NoStyle {
                    family: found.family.clone(),
                    style,
                    bold,
                    italic,
                }
            })?;
        if !candidate.embeddable() {
            return Err(FontProblem::NotEmbeddable {
                family: found.family.clone(),
            });
        }
        Ok(ResolvedFont {
            candidate,
            family: found,
        })
    }

    /// 字体族给用户看的名字（`font.system` 里的 `family`）。候选字体不在字体列表里（符号字体这类）时
    /// 用它自己的族名。
    pub fn display_name(&self, candidate: &Candidate) -> String {
        let index = self
            .candidates
            .iter()
            .position(|c| std::ptr::eq(c, candidate));
        index
            .and_then(|index| {
                self.families()
                    .iter()
                    .find(|f| f.faces.contains(&Some(index)))
            })
            .map(|f| f.family.clone())
            .unwrap_or_else(|| display_family(candidate))
    }
}

/// 一个字体文件的族名：有简体中文名用中文名，没有用英文名，连英文名也没有的用 PS 名。
fn display_family(candidate: &Candidate) -> String {
    candidate
        .family_zh
        .clone()
        .filter(|name| !name.is_empty())
        .or_else(|| Some(candidate.family_name.clone()).filter(|name| !name.is_empty()))
        .unwrap_or_else(|| candidate.name.clone())
}

/// PDF 里的字体名对上的系统字体（[`FontLibrary::match_pdf_font`] 的结果）。
#[derive(Debug, Clone, Copy)]
pub struct PdfFontMatch<'a> {
    pub family: &'a SystemFamily,
    /// 名字里带的粗体、斜体（`Arial-BoldMT` 是粗体）；整个名字就对上了的是 `false`。
    pub bold: bool,
    pub italic: bool,
}

/// 和 JS 正则 `\s` 一样的空白：比 [`char::is_whitespace`] 多一个 U+FEFF，少一个 U+0085。
/// 界面（`fontMatch.ts`）用的是 JS 的写法，两边认的空白要一样。
fn is_js_space(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}'
}

/// 去掉首尾空白和子集前缀（`ABCDEF+`，六个大写字母加加号），同界面的 `stripSubsetPrefix`。
/// 第一个返回值说有没有子集前缀；名字只有前缀时（`ABCDEF+`）剩下的是空串。
pub fn split_subset_tag(name: &str) -> (bool, &str) {
    let name = name.trim_matches(is_js_space);
    let bytes = name.as_bytes();
    if bytes.len() >= 7 && bytes[..6].iter().all(u8::is_ascii_uppercase) && bytes[6] == b'+' {
        (true, &name[7..])
    } else {
        (false, name)
    }
}

/// 去掉首尾空白和子集前缀，见 [`split_subset_tag`]。
pub fn strip_subset_tag(name: &str) -> &str {
    split_subset_tag(name).1
}

/// 比对字体名时忽略的东西：大小写、空白、连字符、下划线。
fn squash_name(name: &str) -> String {
    name.to_lowercase()
        .chars()
        .filter(|&c| !is_js_space(c) && c != '-' && c != '_')
        .collect()
}

/// 拆样式词的分隔符：`-`、`,`、空白。
fn is_style_separator(c: char) -> bool {
    c == '-' || c == ',' || is_js_space(c)
}

/// JS 里 `.` 不匹配的换行符。
fn is_js_line_end(c: char) -> bool {
    matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}')
}

/// 名字末尾的“分隔符 + 英文字母词”拆成（前面的部分，字母词），等于 JS 正则 `/^(.+?)[-,\s]+([A-Za-z]+)$/`：
/// 前面的部分至少一个字符、尽量短。拆不出来返回 `None`。
fn split_style_word(name: &str) -> Option<(&str, &str)> {
    let head_and_separators = name.trim_end_matches(|c: char| c.is_ascii_alphabetic());
    let word = &name[head_and_separators.len()..];
    if word.is_empty() {
        return None;
    }
    let head = head_and_separators.trim_end_matches(is_style_separator);
    if head.len() == head_and_separators.len() {
        // 字母词前面没有分隔符
        return None;
    }
    let head = if head.is_empty() {
        // 全是分隔符：`.+?` 先吃第一个字符，剩下的至少还要有一个分隔符
        let first = head_and_separators.chars().next()?;
        if head_and_separators.len() == first.len_utf8() {
            return None;
        }
        &head_and_separators[..first.len_utf8()]
    } else {
        head
    };
    if head.chars().any(is_js_line_end) {
        return None;
    }
    Some((head, word))
}

/// 名字末尾直接连着的样式词拆成（前面的部分，样式词），等于 JS 正则
/// `/^(.+?)(BoldItalic|BoldOblique|Bold|Italic|Oblique)(?:PSMT|MT|PS)?$/i`：前面的部分至少一个字符、
/// 尽量短；样式词后面只能是可有可无的 `PSMT`、`MT`、`PS`，英文字母不分大小写。
fn split_glued_style(name: &str) -> Option<(&str, &str)> {
    const WORDS: [&str; 5] = ["BoldItalic", "BoldOblique", "Bold", "Italic", "Oblique"];
    const SUFFIXES: [&str; 4] = ["", "PSMT", "MT", "PS"];
    for (start, _) in name.char_indices().skip(1) {
        let tail = &name[start..];
        for word in WORDS {
            let Some(found) = tail.get(..word.len()) else {
                continue;
            };
            if found.eq_ignore_ascii_case(word)
                && SUFFIXES
                    .iter()
                    .any(|suffix| tail[word.len()..].eq_ignore_ascii_case(suffix))
            {
                let head = &name[..start];
                if head.chars().any(is_js_line_end) {
                    return None;
                }
                return Some((head, found));
            }
        }
    }
    None
}

/// 样式词（去掉末尾的 `PSMT`、`MT`、`PS` 之后）说的（粗体，斜体）；不是样式词返回 `None`。
fn style_of(word: &str) -> Option<(bool, bool)> {
    let lower = word.to_lowercase();
    let key = ["psmt", "mt", "ps"]
        .iter()
        .find_map(|suffix| lower.strip_suffix(suffix))
        .unwrap_or(&lower);
    match key {
        "" | "regular" | "roman" | "normal" | "book" => Some((false, false)),
        "bold" => Some((true, false)),
        "italic" | "oblique" => Some((false, true)),
        "bolditalic" | "boldoblique" => Some((true, true)),
        _ => None,
    }
}

/// 把字体文件按族归并（[`FontLibrary::families`]）。
fn build_families(candidates: &[Candidate]) -> Vec<SystemFamily> {
    // 先按英文族名（没有就按显示名）归并：同一个族的几个文件英文名总是一样，中文名不一定每个文件都有
    let mut groups: BTreeMap<String, Vec<usize>> = BTreeMap::new();
    for (index, candidate) in candidates.iter().enumerate() {
        if candidate.hidden() {
            continue;
        }
        let key = if candidate.family_name.is_empty() {
            display_family(candidate)
        } else {
            candidate.family_name.clone()
        };
        groups.entry(key.to_lowercase()).or_default().push(index);
    }
    // 归并之后显示名一样的再并一次，保证没有重复的族
    let mut merged: BTreeMap<String, SystemFamily> = BTreeMap::new();
    for indices in groups.into_values() {
        let mut faces = [None; 4];
        for &index in &indices {
            let c = &candidates[index];
            let slot = usize::from(c.bold_face) + 2 * usize::from(c.italic_face);
            faces[slot].get_or_insert(index);
        }
        // 常规体、没有常规体就用有的第一个文件：显示名、许可都看它
        let Some(base) = faces
            .iter()
            .flatten()
            .next()
            .map(|&index| &candidates[index])
        else {
            continue;
        };
        let family = display_family(base);
        let mut aliases: Vec<String> = Vec::new();
        for &index in faces.iter().flatten().chain(indices.iter()) {
            let c = &candidates[index];
            let names = [Some(&c.family_name), c.family_zh.as_ref()]
                .into_iter()
                .flatten()
                .chain(c.family_others.iter());
            for name in names {
                let known = name.is_empty()
                    || name.to_lowercase() == family.to_lowercase()
                    || aliases
                        .iter()
                        .any(|a| a.to_lowercase() == name.to_lowercase());
                if !known {
                    aliases.push(name.clone());
                }
            }
        }
        let item = SystemFamily {
            family,
            aliases,
            embeddable: base.embeddable(),
            cjk: indices.iter().any(|&index| candidates[index].has_hanzi),
            faces,
        };
        match merged.entry(item.family.to_lowercase()) {
            std::collections::btree_map::Entry::Vacant(slot) => {
                slot.insert(item);
            }
            std::collections::btree_map::Entry::Occupied(mut slot) => {
                let have = slot.get_mut();
                for (mine, theirs) in have.faces.iter_mut().zip(item.faces) {
                    if mine.is_none() {
                        *mine = theirs;
                    }
                }
                for alias in item.aliases {
                    if !have.aliases.contains(&alias) {
                        have.aliases.push(alias);
                    }
                }
                have.cjk |= item.cjk;
            }
        }
    }
    let mut families: Vec<SystemFamily> = merged.into_values().collect();
    families.sort_by_cached_key(|f| (!f.cjk, f.family.to_lowercase(), f.family.clone()));
    families
}

/// 系统自带的常见字体优先级（同族同字重时先选这些）。
fn match_key(
    c: &Candidate,
    family: Family,
    weight: i32,
    italic: bool,
) -> (u8, i32, u8, u8, u8, String) {
    (
        c.family_score(family),
        (c.weight - weight).abs(),
        u8::from(c.italic != italic),
        u8::from(!c.builtin),
        family_name_rank(c),
        c.name.clone(),
    )
}

fn family_name_rank(c: &Candidate) -> u8 {
    let ps = c.name.to_ascii_lowercase();
    const PREFERRED: [&str; 6] = [
        "simsun",
        "simhei",
        "simfang",
        "simkai",
        "microsoftyahei",
        "msyh",
    ];
    if PREFERRED.iter().any(|p| ps.starts_with(p)) {
        return 0;
    }
    if c.family == Family::Unknown { 2 } else { 1 }
}

/// 系统字体目录。
pub fn system_fonts_dir() -> Option<PathBuf> {
    let windir = std::env::var_os("WINDIR").unwrap_or_else(|| "C:\\Windows".into());
    let dir = PathBuf::from(windir).join("Fonts");
    dir.is_dir().then_some(dir)
}

/// 配置（字体来源、排版开关）。
#[derive(Debug, Clone, Default)]
pub struct FontConfig {
    /// 额外的字体目录（`MAGPDF_FONT_DIR`），CI 与评测用。
    pub extra_dirs: Vec<PathBuf>,
}

impl FontConfig {
    pub fn from_env() -> Self {
        let mut extra_dirs = Vec::new();
        if let Some(v) = std::env::var_os("MAGPDF_FONT_DIR") {
            extra_dirs.extend(std::env::split_paths(&v).filter(|p| p.is_dir()));
        }
        Self { extra_dirs }
    }
}

fn builtin_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    dirs.push(manifest.join("..").join("..").join("assets").join("fonts"));
    dirs.extend(FontConfig::from_env().extra_dirs);
    dirs
}

/// TTC 的面数；普通字体为 1。只看文件头，不解析整个字体。
fn ttc_faces(path: &Path) -> u32 {
    use std::io::Read;
    let mut f = match std::fs::File::open(path) {
        Ok(f) => f,
        Err(_) => return 1,
    };
    let mut head = [0u8; 12];
    if f.read_exact(&mut head).is_err() {
        return 1;
    }
    if &head[0..4] == b"ttcf" {
        u32::from_be_bytes([head[8], head[9], head[10], head[11]]).clamp(1, 64)
    } else {
        1
    }
}

/// 从文件名与字体名（PostScript 名）判断族、字重与斜体。
fn classify(stem: &str, postscript_name: &str) -> (Family, i32, bool) {
    let n = format!(
        "{} {}",
        stem.to_ascii_lowercase(),
        postscript_name.to_ascii_lowercase()
    );
    let family = Family::from_name(&n);
    let bold = n.contains("bold") || n.ends_with("b") || n.contains("bd");
    let weight = if n.contains("light") || n.contains("l.ttf") {
        300
    } else if bold {
        700
    } else {
        400
    };
    let italic =
        n.contains("italic") || n.contains("oblique") || n.contains("i.ttf") || n.contains("_i");
    (family, weight, italic)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn family_from_base_font_names() {
        assert_eq!(Family::from_name("ABCDEF+SimSun"), Family::Song);
        assert_eq!(Family::from_name("STSong-Light"), Family::Song);
        assert_eq!(Family::from_name("SimHei"), Family::Hei);
        assert_eq!(Family::from_name("SimFang"), Family::FangSong);
        assert_eq!(Family::from_name("STFangsong"), Family::FangSong);
        assert_eq!(Family::from_name("KaiTi"), Family::Kai);
        assert_eq!(Family::from_name("MicrosoftYaHei"), Family::YaHei);
        assert_eq!(Family::from_name("Arial-BoldMT"), Family::Sans);
        assert_eq!(Family::from_name("TimesNewRomanPS-BoldMT"), Family::Serif);
        assert_eq!(Family::from_name("CourierNewPSMT"), Family::Mono);
        assert_eq!(Family::from_name("Weird"), Family::Unknown);
    }

    #[test]
    fn system_library_matches_chinese_families() {
        let lib = FontLibrary::scan_default();
        if lib.candidates.is_empty() {
            return;
        }
        // 中易宋黑仿楷和雅黑是中文 Windows 桌面常见字体；GitHub 的 windows-latest 通常没有，有则验匹配。
        for (family, must_have) in [
            (Family::Song, "simsun"),
            (Family::Hei, "simhei"),
            (Family::FangSong, "simfang"),
            (Family::Kai, "simkai"),
            (Family::YaHei, "msyh"),
        ] {
            let installed = lib.candidates.iter().any(|c| {
                c.path
                    .to_string_lossy()
                    .to_ascii_lowercase()
                    .contains(must_have)
            });
            if !installed {
                continue;
            }
            let m = lib.best_match(family, 400, false).expect("应匹配到字体");
            assert_eq!(m.family, family, "{family:?} 匹配到了 {:?}", m.path);
            assert!(
                m.path
                    .to_string_lossy()
                    .to_ascii_lowercase()
                    .contains(must_have),
                "{family:?} → {}",
                m.path.display()
            );
            assert!(m.embeddable());
        }
        // 本机没有黑体粗体文件（simhei 只有常规体），改用西文 Arial 验证字重匹配。
        // CI 镜像一般有 Arial；若连西文无衬线都没有就跳过。
        let Some(bold) = lib.best_match(Family::Sans, 700, false) else {
            return;
        };
        assert_eq!(bold.weight, 700);
        assert!(
            bold.name.to_ascii_lowercase().contains("bold"),
            "{}",
            bold.name
        );
        assert!(
            lib.best_match(Family::Sans, 400, true)
                .is_some_and(|c| c.italic)
        );
    }

    #[test]
    fn ttc_faces_counts_faces() {
        let path = Path::new(r"C:\Windows\Fonts\simsun.ttc");
        if path.is_file() {
            assert!(ttc_faces(path) >= 1);
        }
        let single = Path::new(r"C:\Windows\Fonts\simhei.ttf");
        if single.is_file() {
            assert_eq!(ttc_faces(single), 1);
        }
    }

    /// 造一个假的字体文件（只填字体列表看的东西，不对应真的文件）。
    fn fake(family: &str, bold: bool, italic: bool) -> Candidate {
        Candidate {
            name: format!(
                "{}-{}{}",
                family.replace(' ', ""),
                if bold { "Bold" } else { "" },
                if italic { "Italic" } else { "" }
            ),
            family_name: family.to_owned(),
            bold_face: bold,
            italic_face: italic,
            ..Candidate::default()
        }
    }

    fn library(candidates: Vec<Candidate>) -> FontLibrary {
        FontLibrary {
            candidates,
            ..FontLibrary::default()
        }
    }

    fn names(lib: &FontLibrary) -> Vec<&str> {
        lib.families().iter().map(|f| f.family.as_str()).collect()
    }

    #[test]
    fn the_style_files_of_one_family_make_one_entry() {
        let lib = library(vec![
            fake("Arial", false, false),
            fake("Arial", true, false),
            fake("Arial", false, true),
            fake("Arial", true, true),
            fake("Courier New", false, false),
        ]);
        assert_eq!(names(&lib), ["Arial", "Courier New"]);
        let arial = &lib.families()[0];
        assert!(arial.has_bold() && arial.has_italic());
        assert_eq!(arial.face_index(false, false), Some(0));
        assert_eq!(arial.face_index(true, false), Some(1));
        assert_eq!(arial.face_index(false, true), Some(2));
        assert_eq!(arial.face_index(true, true), Some(3));
        let courier = &lib.families()[1];
        assert!(!courier.has_bold() && !courier.has_italic());
        assert_eq!(
            courier.face_index(true, false),
            None,
            "没有粗体文件就是没有"
        );
    }

    #[test]
    fn a_family_without_a_regular_file_falls_back_to_the_file_it_has() {
        let lib = library(vec![fake("Only Bold", true, false)]);
        let found = lib.resolve("only bold", false, false).expect("用有的那个");
        assert!(found.candidate.bold_face);
        assert!(lib.resolve("Only Bold", true, false).is_ok());
        assert_eq!(
            lib.resolve("Only Bold", false, true).unwrap_err(),
            FontProblem::NoStyle {
                family: "Only Bold".to_owned(),
                style: "斜体",
                bold: false,
                italic: true,
            }
        );
    }

    #[test]
    fn the_chinese_name_is_the_family_and_the_english_name_an_alias() {
        let lib = library(vec![
            Candidate {
                family_zh: Some("微软雅黑".to_owned()),
                family_others: vec!["微軟正黑體".to_owned()],
                has_hanzi: true,
                ..fake("Microsoft YaHei", false, false)
            },
            Candidate {
                // 粗体文件里没有写中文名：照样归进同一个族
                has_hanzi: true,
                ..fake("Microsoft YaHei", true, false)
            },
        ]);
        let [yahei] = lib.families() else {
            panic!("应该只有一个族：{:?}", names(&lib));
        };
        assert_eq!(yahei.family, "微软雅黑");
        assert_eq!(yahei.aliases, ["Microsoft YaHei", "微軟正黑體"]);
        assert!(yahei.cjk && yahei.has_bold());
        for name in [
            "微软雅黑",
            "  microsoft yahei ",
            "MICROSOFT YAHEI",
            "微軟正黑體",
        ] {
            assert!(lib.find_family(name).is_some(), "{name}");
        }
        assert!(lib.find_family("").is_none());
        assert!(
            lib.find_family("雅黑").is_none(),
            "名字要写全，不做模糊匹配"
        );
    }

    #[test]
    fn families_list_chinese_ones_first_then_sort_by_name() {
        let lib = library(vec![
            fake("Zeta", false, false),
            fake("alpha", false, false),
            Candidate {
                family_zh: Some("宋体".to_owned()),
                has_hanzi: true,
                ..fake("SimSun", false, false)
            },
            fake("Beta", false, false),
            Candidate {
                family_zh: Some("黑体".to_owned()),
                has_hanzi: true,
                ..fake("SimHei", false, false)
            },
        ]);
        // 汉字名按码点排：“宋”(5B8B) 在 “黑”(9ED1) 前面；西文名不分大小写
        assert_eq!(names(&lib), ["宋体", "黑体", "alpha", "Beta", "Zeta"]);
    }

    #[test]
    fn vertical_and_symbol_fonts_are_left_out() {
        let lib = library(vec![
            fake("Arial", false, false),
            fake("@SimSun", false, false),
            Candidate {
                family_zh: Some("@宋体".to_owned()),
                has_hanzi: true,
                ..fake("SimSun", false, false)
            },
            // 既没有拉丁字母也没有常用汉字：Wingdings、Marlett 这类
            Candidate {
                has_latin: false,
                ..fake("Wingdings", false, false)
            },
        ]);
        assert_eq!(names(&lib), ["Arial"]);
        // 列表里没有，按名字也选不到
        assert!(lib.resolve("Wingdings", false, false).is_err());
    }

    #[test]
    fn a_family_never_appears_twice() {
        let lib = library(vec![
            fake("Arial", false, false),
            fake("ARIAL", true, false),
            // 英文名不同、显示名（中文名）一样的两个族合成一个
            Candidate {
                family_zh: Some("方正".to_owned()),
                has_hanzi: true,
                ..fake("Founder A", false, false)
            },
            Candidate {
                family_zh: Some("方正".to_owned()),
                has_hanzi: true,
                ..fake("Founder B", true, false)
            },
        ]);
        let listed = names(&lib);
        let mut unique: Vec<String> = listed.iter().map(|n| n.to_lowercase()).collect();
        unique.sort();
        unique.dedup();
        assert_eq!(unique.len(), listed.len(), "{listed:?}");
        assert_eq!(listed, ["方正", "Arial"]);
        let founder = lib.find_family("方正").unwrap();
        assert!(founder.has_bold());
        assert_eq!(founder.aliases, ["Founder A", "Founder B"]);
    }

    #[test]
    fn a_license_that_forbids_embedding_is_reported_not_worked_around() {
        let restricted = Candidate {
            // fsType 2：受限制的许可，不能嵌入
            fs_type: Some(2),
            ..fake("Locked", false, false)
        };
        let lib = library(vec![
            restricted,
            fake("Open", false, false),
            Candidate {
                fs_type: Some(0),
                ..fake("Open", true, false)
            },
        ]);
        let locked = lib.find_family("Locked").unwrap();
        assert!(!locked.embeddable);
        assert!(lib.find_family("Open").unwrap().embeddable);
        assert_eq!(
            lib.resolve("locked", false, false).unwrap_err(),
            FontProblem::NotEmbeddable {
                family: "Locked".to_owned()
            }
        );
        assert!(lib.resolve("Open", true, false).is_ok());
    }

    #[test]
    fn missing_fonts_and_styles_have_plain_messages() {
        let lib = library(vec![fake("Arial", false, false)]);
        let message = |bold, italic, name| lib.resolve(name, bold, italic).unwrap_err().to_string();
        assert_eq!(
            message(false, false, "方正小标宋"),
            "系统里没有“方正小标宋”这款字体"
        );
        assert_eq!(message(false, true, "arial"), "Arial 没有斜体");
        assert_eq!(message(true, false, "Arial"), "Arial 没有粗体");
        assert_eq!(message(true, true, "Arial"), "Arial 没有粗斜体");
        // 粗斜体都要：族里有粗体没斜体就说没有斜体，有斜体没粗体就说没有粗体；
        // 粗体、斜体各有、只是没有粗斜体的文件，才说没有粗斜体
        let lib = library(vec![
            fake("Bold Only", false, false),
            fake("Bold Only", true, false),
            fake("Italic Only", false, false),
            fake("Italic Only", false, true),
            fake("Split", false, false),
            fake("Split", true, false),
            fake("Split", false, true),
        ]);
        let problem = |name| lib.resolve(name, true, true).unwrap_err();
        assert_eq!(problem("Bold Only").to_string(), "Bold Only 没有斜体");
        assert_eq!(problem("Italic Only").to_string(), "Italic Only 没有粗体");
        assert_eq!(problem("Split").to_string(), "Split 没有粗斜体");
        assert!(matches!(
            problem("Bold Only"),
            FontProblem::NoStyle {
                bold: false,
                italic: true,
                ..
            }
        ));
        assert!(matches!(
            problem("Italic Only"),
            FontProblem::NoStyle {
                bold: true,
                italic: false,
                ..
            }
        ));
        let locked = library(vec![Candidate {
            fs_type: Some(2),
            ..fake("Locked", false, false)
        }]);
        assert!(
            locked
                .resolve("Locked", false, false)
                .unwrap_err()
                .to_string()
                .ends_with("这款字体的许可不允许嵌入，换一款")
        );
    }

    #[test]
    fn the_system_family_list_is_sane_on_this_machine() {
        let lib = FontLibrary::shared();
        let families = lib.families();
        if families.is_empty() {
            return;
        }
        let mut seen = std::collections::BTreeSet::new();
        for family in families {
            assert!(!family.family.starts_with('@'), "{}", family.family);
            assert!(
                seen.insert(family.family.to_lowercase()),
                "重复的族：{}",
                family.family
            );
        }
        // 有汉字的在前，各自按名字排
        let first_plain = families
            .iter()
            .position(|f| !f.cjk)
            .unwrap_or(families.len());
        assert!(families[first_plain..].iter().all(|f| !f.cjk));
        for group in [&families[..first_plain], &families[first_plain..]] {
            assert!(group.windows(2).all(|pair| {
                (pair[0].family.to_lowercase(), &pair[0].family)
                    <= (pair[1].family.to_lowercase(), &pair[1].family)
            }));
        }
        assert!(std::ptr::eq(lib.families(), families), "第二次直接用算好的");
    }

    /// 和界面 `fontMatch.test.ts` 里一样的五个族：微软雅黑（有粗体没有斜体）、宋体、Arial、Times New Roman、
    /// Courier New。
    fn pdf_name_library() -> FontLibrary {
        let zh = |zh: &str, english: &str, others: &[&str]| Candidate {
            name: english.replace(' ', ""),
            family_name: english.to_owned(),
            family_zh: Some(zh.to_owned()),
            family_others: others.iter().map(|name| (*name).to_owned()).collect(),
            has_hanzi: true,
            ..Candidate::default()
        };
        library(vec![
            zh("微软雅黑", "Microsoft YaHei", &["MicrosoftYaHei"]),
            zh("宋体", "SimSun", &["NSimSun"]),
            fake("Arial", false, false),
            fake("Times New Roman", false, false),
            fake("Courier New", false, false),
        ])
    }

    /// PDF 字体名对上的（族名，粗体，斜体）。
    fn matched(lib: &FontLibrary, name: &str) -> Option<(String, bool, bool)> {
        lib.match_pdf_font(name)
            .map(|found| (found.family.family.clone(), found.bold, found.italic))
    }

    fn found(family: &str, bold: bool, italic: bool) -> Option<(String, bool, bool)> {
        Some((family.to_owned(), bold, italic))
    }

    #[test]
    fn the_subset_tag_is_six_capital_letters_and_a_plus() {
        assert_eq!(strip_subset_tag("ABCDEF+ArialMT"), "ArialMT");
        assert_eq!(strip_subset_tag("  ABCDEF+Arial-BoldMT "), "Arial-BoldMT");
        assert_eq!(strip_subset_tag("Arial"), "Arial");
        assert_eq!(strip_subset_tag("abcdef+Arial"), "abcdef+Arial");
        assert_eq!(strip_subset_tag("ABCDE+Arial"), "ABCDE+Arial");
        assert_eq!(strip_subset_tag("ABCDEFG+Arial"), "ABCDEFG+Arial");
        assert_eq!(strip_subset_tag("ABCDEF+"), "");
        assert_eq!(strip_subset_tag(""), "");
        assert_eq!(split_subset_tag("ABCDEF+Arial"), (true, "Arial"));
        assert_eq!(split_subset_tag(" ABCDEF+Arial "), (true, "Arial"));
        assert_eq!(split_subset_tag("ABCDEF+"), (true, ""));
        assert_eq!(split_subset_tag("Arial"), (false, "Arial"));
        assert_eq!(split_subset_tag("ABCDE+Arial"), (false, "ABCDE+Arial"));
    }

    #[test]
    fn a_pdf_name_with_subset_tag_and_mt_matches_the_plain_family() {
        let lib = pdf_name_library();
        assert_eq!(
            matched(&lib, "ABCDEF+ArialMT"),
            found("Arial", false, false)
        );
        assert_eq!(matched(&lib, "Arial"), found("Arial", false, false));
    }

    #[test]
    fn style_suffixes_are_split_off_and_give_bold_and_italic() {
        let lib = pdf_name_library();
        assert_eq!(matched(&lib, "Arial-BoldMT"), found("Arial", true, false));
        assert_eq!(
            matched(&lib, "ABCDEF+Arial,Bold"),
            found("Arial", true, false)
        );
        assert_eq!(matched(&lib, "Arial-ItalicMT"), found("Arial", false, true));
        assert_eq!(
            matched(&lib, "Arial-BoldItalicMT"),
            found("Arial", true, true)
        );
        assert_eq!(
            matched(&lib, "Arial,BoldItalic"),
            found("Arial", true, true)
        );
        assert_eq!(matched(&lib, "Arial-Oblique"), found("Arial", false, true));
        assert_eq!(matched(&lib, "Arial-Regular"), found("Arial", false, false));
    }

    #[test]
    fn spaces_ps_and_mt_in_the_family_name_do_not_matter() {
        let lib = pdf_name_library();
        assert_eq!(
            matched(&lib, "TimesNewRomanPS-ItalicMT"),
            found("Times New Roman", false, true)
        );
        assert_eq!(
            matched(&lib, "TimesNewRomanPSMT"),
            found("Times New Roman", false, false)
        );
        assert_eq!(
            matched(&lib, "TimesNewRomanPS-BoldMT"),
            found("Times New Roman", true, false)
        );
        assert_eq!(
            matched(&lib, "CourierNewPSMT"),
            found("Courier New", false, false)
        );
    }

    #[test]
    fn aliases_and_case_are_accepted() {
        let lib = pdf_name_library();
        assert_eq!(matched(&lib, "SimSun"), found("宋体", false, false));
        assert_eq!(matched(&lib, "simsun"), found("宋体", false, false));
        assert_eq!(matched(&lib, "宋体"), found("宋体", false, false));
        assert_eq!(
            matched(&lib, "MicrosoftYaHei-Bold"),
            found("微软雅黑", true, false)
        );
        assert_eq!(
            matched(&lib, "Microsoft YaHei Bold"),
            found("微软雅黑", true, false)
        );
    }

    #[test]
    fn a_style_word_glued_to_the_name_is_accepted() {
        let lib = pdf_name_library();
        assert_eq!(matched(&lib, "ArialBold"), found("Arial", true, false));
        assert_eq!(
            matched(&lib, "ArialBoldItalicMT"),
            found("Arial", true, true)
        );
        assert_eq!(matched(&lib, "ARIALBOLD"), found("Arial", true, false));
        assert_eq!(matched(&lib, "ArialItalicPS"), found("Arial", false, true));
    }

    #[test]
    fn names_that_do_not_match_a_family_give_none() {
        let lib = pdf_name_library();
        for name in [
            "Helvetica",
            "ABCDEF+Calibri-Bold",
            "Arial-Black",
            "Arial-Narrow",
            "",
            "   ",
            "ABCDEF+",
            "-Bold",
            "Bold",
            "ArialBoldX",
        ] {
            assert_eq!(matched(&lib, name), None, "{name:?}");
        }
        assert!(FontLibrary::default().match_pdf_font("Arial").is_none());
    }

    #[test]
    fn the_first_family_in_the_list_wins_when_two_names_squash_the_same() {
        let lib = library(vec![
            fake("FooBar", false, false),
            fake("Foo Bar", false, false),
        ]);
        // 列表按族名的小写排：“foo bar”在“foobar”前面
        assert_eq!(matched(&lib, "FooBar"), found("Foo Bar", false, false));
        assert_eq!(matched(&lib, "foo_bar"), found("Foo Bar", false, false));
    }

    #[test]
    fn the_style_word_split_follows_the_ui_regular_expression() {
        // /^(.+?)[-,\s]+([A-Za-z]+)$/
        assert_eq!(split_style_word("Arial-Bold"), Some(("Arial", "Bold")));
        assert_eq!(split_style_word("Arial - Bold"), Some(("Arial", "Bold")));
        assert_eq!(split_style_word("Foo-Bar-Bold"), Some(("Foo-Bar", "Bold")));
        assert_eq!(split_style_word("Foo,Bar"), Some(("Foo", "Bar")));
        assert_eq!(split_style_word("ArialBold"), None);
        assert_eq!(split_style_word("Arial-"), None);
        assert_eq!(split_style_word("Arial-Bold9"), None);
        assert_eq!(split_style_word("-Bold"), None);
        assert_eq!(split_style_word("--Bold"), Some(("-", "Bold")));
        assert_eq!(split_style_word("字体-Bold"), Some(("字体", "Bold")));
        assert_eq!(split_style_word("Foo\nBar-Bold"), None);
    }

    #[test]
    fn the_glued_style_split_follows_the_ui_regular_expression() {
        // /^(.+?)(BoldItalic|BoldOblique|Bold|Italic|Oblique)(?:PSMT|MT|PS)?$/i
        assert_eq!(split_glued_style("ArialBold"), Some(("Arial", "Bold")));
        assert_eq!(
            split_glued_style("ArialBoldItalicMT"),
            Some(("Arial", "BoldItalic"))
        );
        assert_eq!(
            split_glued_style("arialboldobliqueps"),
            Some(("arial", "boldoblique"))
        );
        assert_eq!(
            split_glued_style("Arial-BOLDPSMT"),
            Some(("Arial-", "BOLD"))
        );
        assert_eq!(split_glued_style("Bold"), None);
        assert_eq!(split_glued_style("ArialBolder"), None);
        assert_eq!(
            split_glued_style("ArialBoldBold"),
            Some(("ArialBold", "Bold"))
        );
        assert_eq!(split_glued_style("字体Bold"), Some(("字体", "Bold")));
    }

    #[test]
    fn style_words_mean_what_the_ui_table_says() {
        assert_eq!(style_of(""), Some((false, false)));
        assert_eq!(style_of("Regular"), Some((false, false)));
        assert_eq!(style_of("RomanMT"), Some((false, false)));
        assert_eq!(style_of("Book"), Some((false, false)));
        assert_eq!(style_of("MT"), Some((false, false)));
        assert_eq!(style_of("Bold"), Some((true, false)));
        assert_eq!(style_of("BoldPSMT"), Some((true, false)));
        assert_eq!(style_of("Oblique"), Some((false, true)));
        assert_eq!(style_of("BoldOblique"), Some((true, true)));
        assert_eq!(style_of("Black"), None);
        assert_eq!(style_of("Narrow"), None);
    }

    #[test]
    fn shared_library_face_cache_reuses_arc() {
        let lib = FontLibrary::shared();
        let Some(cand) = lib.candidates.first() else {
            return;
        };
        let first = lib.face(cand).expect("第一次加载");
        let second = lib.face(cand).expect("缓存命中");
        assert!(Arc::ptr_eq(&first, &second));
    }
}
