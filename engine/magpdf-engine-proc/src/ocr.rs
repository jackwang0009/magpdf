//! 扫描页识别。这里消费 PDFium 线程交出的位图，在后台加载模型和推理。

use magpdf_ipc::messages::{
    ErrorCode, OcrLanguage, OcrPageParams, OcrPageResult, OcrResultLine, RpcError,
};
use magpdf_scan::ocr::models::{Manifest, ModelSelection, find_models_dir};
use magpdf_scan::ocr::{LINE_RECHECK_VERSION, Lang, OcrError, RecheckSummary};
use magpdf_scan::{ImageView, OcrEngine};
use pdfium_sys::Bitmap;

use crate::ocr_cache::{self, Entry, OcrCache};

/// 写进 OCR 文字层 `/Engine` 的名字（《文件私有数据格式规范》4.4）。
pub const ENGINE_NAME: &str = "PP-OCRv5_mobile";

/// 英文识别模型的文件不在本机时，身份里写在 SHA-256 的位置上的字。
const ENGLISH_MISSING: &str = "missing";

/// 识别语言写进 OCR 文字层 `/Lang` 的值：多语言模型（含「混合」按行复核用的英文模型）记 `ch`，英文专用模型记 `en`。
pub fn layer_language(language: OcrLanguage) -> &'static str {
    match language {
        OcrLanguage::Mixed => "ch",
        OcrLanguage::English => "en",
    }
}

/// 取位图时的页面显示尺寸和文档版本。
pub struct OcrBitmap {
    pub pixels: Bitmap,
    pub width_pt: f32,
    pub height_pt: f32,
    pub version: u64,
}

#[derive(Default)]
pub struct Recognizer {
    model: Option<(OcrLanguage, OcrEngine)>,
}

/// 一页认出来的东西（坐标是页面 pt）。
struct Read {
    lines: Vec<OcrResultLine>,
    turn: Option<u16>,
    skew: Option<f32>,
    recheck: RecheckSummary,
}

/// 模型的身份：这种语言用到的检测、识别、方向分类模型的 id 和 SHA-256（清单里写的）。识别缓存按它区分。
///
/// 「混合」还要按行复核（`Lang::Auto`，见 `magpdf_scan::ocr::line_lang`）：身份末尾再带上英文识别模型的
/// id 和 SHA-256，以及按行复核的版本号（挑行、采用的规则改了版本号就加一）。英文模型的文件不在本机时，
/// SHA-256 的位置记成 `missing`：这时识别出来的是纯多语言的结果，装上英文模型之后不能拿它冒充有复核的结果。
pub fn identity(language: OcrLanguage) -> Result<String, RpcError> {
    let dir = find_models_dir().ok_or_else(|| unavailable("未找到本机 OCR 模型目录"))?;
    let manifest = Manifest::load_dir(&dir).map_err(model_error)?;
    identity_of(&manifest, &selection(language)).map_err(model_error)
}

/// 这一页的识别结果能不能存进缓存，`models` 是 [`identity`] 给的身份。
///
/// 英文模型的文件在，却没能加载或者推理出错时，挑出来的行没有复核成，结果只有多语言的读法，身份里写的却是
/// 有复核的。存下来的话，英文模型好了以后这一页还一直用着没复核的结果，所以不存。文件本来就缺的，身份里
/// 已经写明了，照常存。
fn worth_caching(models: &str, recheck: &RecheckSummary) -> bool {
    recheck.read == recheck.picked || models.ends_with(&format!("@{ENGLISH_MISSING}"))
}

fn identity_of(manifest: &Manifest, selection: &ModelSelection) -> Result<String, OcrError> {
    let (det, rec, cls) = manifest.select(selection)?;
    let mut out = format!("{}@{};{}@{}", det.id, det.sha256, rec.id, rec.sha256);
    if let Some(cls) = cls {
        out.push_str(&format!(";{}@{}", cls.id, cls.sha256));
    }
    if let Some(english) = manifest.select_recheck(selection) {
        let sha256 = if manifest.recheck_missing_files(selection).is_empty() {
            english.sha256.as_str()
        } else {
            ENGLISH_MISSING
        };
        out.push_str(&format!(
            ";line-recheck-v{LINE_RECHECK_VERSION}:{}@{sha256}",
            english.id
        ));
    }
    Ok(out)
}

fn selection(language: OcrLanguage) -> ModelSelection {
    ModelSelection {
        lang: match language {
            // 多语言模型读整页，再按行让英文模型复核（英文模型缺了就只有多语言的结果）
            OcrLanguage::Mixed => Lang::Auto,
            OcrLanguage::English => Lang::En,
        },
        ..Default::default()
    }
}

impl Recognizer {
    /// 识别一页。给了缓存时先查缓存（见 [`crate::ocr_cache`]），查到了不加载模型、不推理；识别出来的结果存进
    /// 缓存（存不成只记日志）。
    pub fn recognize(
        &mut self,
        params: OcrPageParams,
        frame: OcrBitmap,
        cache: Option<&OcrCache>,
    ) -> Result<OcrPageResult, RpcError> {
        let pixels = &frame.pixels;
        let keyed = cache.and_then(|cache| {
            let models = identity(params.language).ok()?;
            let key = ocr_cache::key(
                &models,
                params.language,
                pixels.width(),
                pixels.height(),
                pixels.stride(),
                pixels.bgra(),
            );
            Some((cache, models, key))
        });
        let result = |lines, turn, skew, cached| OcrPageResult {
            doc_id: params.doc_id,
            page_id: params.page_id,
            version: u32::try_from(frame.version).unwrap_or(u32::MAX),
            language: params.language,
            lines,
            cached,
            turn,
            skew,
        };
        if let Some((cache, models, key)) = &keyed
            && let Some(entry) = cache.get(key, models, params.language)
        {
            let lines = entry.lines_for(frame.width_pt, frame.height_pt);
            return Ok(result(lines, entry.turn, entry.skew, true));
        }
        let Read {
            lines,
            turn,
            skew,
            recheck,
        } = self.run(params.language, &frame)?;
        if let Some((cache, models, key)) = &keyed
            && worth_caching(models, &recheck)
        {
            let entry = Entry::new(
                models,
                params.language,
                frame.width_pt,
                frame.height_pt,
                lines.clone(),
            )
            .oriented(turn, skew);
            if let Err(error) = cache.put(key, &entry) {
                tracing::warn!("识别结果没能写进缓存：{error}");
            }
        }
        Ok(result(lines, turn, skew, false))
    }

    fn run(&mut self, language: OcrLanguage, frame: &OcrBitmap) -> Result<Read, RpcError> {
        let model = self.model(language)?;
        let pixels = &frame.pixels;
        let input = ImageView::bgra(
            pixels.width(),
            pixels.height(),
            pixels.stride(),
            pixels.bgra(),
        )
        .map_err(recognition_error)?;
        let result = model.recognize(&input).map_err(recognition_error)?;
        let sx = frame.width_pt / result.width as f32;
        let sy = frame.height_pt / result.height as f32;
        let lines = result
            .lines
            .into_iter()
            .map(|line| OcrResultLine {
                text: line.text,
                quad: line.quad.map(|p| {
                    [
                        (p.x * sx).clamp(0.0, frame.width_pt),
                        (p.y * sy).clamp(0.0, frame.height_pt),
                    ]
                }),
                confidence: line.confidence,
                low_confidence: line.low_confidence,
            })
            .collect();
        // 位图横竖按同一个比例画的，角度不用换算
        Ok(Read {
            lines,
            turn: result.turn,
            skew: result.skew,
            recheck: result.recheck,
        })
    }

    fn model(&mut self, language: OcrLanguage) -> Result<&mut OcrEngine, RpcError> {
        if self
            .model
            .as_ref()
            .is_none_or(|(active, _)| *active != language)
        {
            let dir = find_models_dir().ok_or_else(|| unavailable("未找到本机 OCR 模型目录"))?;
            let manifest = Manifest::load_dir(&dir).map_err(model_error)?;
            let selection = selection(language);
            if !manifest
                .missing_files(&selection)
                .map_err(model_error)?
                .is_empty()
            {
                return Err(unavailable("本机 OCR 模型文件不完整"));
            }
            let mut config = manifest.engine_config(&selection).map_err(model_error)?;
            config.intra_threads =
                std::thread::available_parallelism().map_or(1, |threads| threads.get().min(4));
            self.model = Some((language, OcrEngine::new(config).map_err(model_error)?));
        }
        self.model
            .as_mut()
            .map(|(_, engine)| engine)
            .ok_or_else(|| unavailable("OCR 模型初始化失败"))
    }
}

fn unavailable(message: &str) -> RpcError {
    RpcError::new(ErrorCode::OcrUnavailable, message.to_owned())
}

fn model_error(error: OcrError) -> RpcError {
    tracing::warn!("无法加载本机 OCR：{error}");
    unavailable("无法加载本机 OCR 模型或 ONNX Runtime")
}

fn recognition_error(error: OcrError) -> RpcError {
    tracing::warn!("OCR 推理失败：{error}");
    ErrorCode::OcrFailed.error()
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use std::path::{Path, PathBuf};

    use super::*;

    /// 清单：检测、多语言识别（支持中英日）、英文专用识别、方向分类各一个。
    const MANIFEST: &str = r#"{
        "fmt": 1,
        "runtime": { "id": "ort", "version": "1", "license": "MIT", "url": "u", "sha256": "00", "size": 1 },
        "models": [
            { "id": "det", "kind": "det", "file": "ocr/det.onnx", "url": "u", "sha256": "d1", "size": 1,
              "license": "Apache-2.0", "sets": ["default"] },
            { "id": "rec_zh", "kind": "rec", "file": "ocr/rec_zh.onnx", "url": "u", "sha256": "r1", "size": 1,
              "license": "Apache-2.0", "sets": ["default"], "langs": ["zh", "en", "ja"], "dict": "ocr/zh.txt" },
            { "id": "rec_en", "kind": "rec", "file": "ocr/rec_en.onnx", "url": "u", "sha256": "e1", "size": 1,
              "license": "Apache-2.0", "sets": ["default"], "langs": ["en"], "dict": "ocr/en.txt" },
            { "id": "cls", "kind": "cls", "file": "ocr/cls.onnx", "url": "u", "sha256": "c1", "size": 1,
              "license": "Apache-2.0", "sets": ["default"] }
        ]
    }"#;

    /// 一个只有清单和空模型文件的 models 目录；`missing` 里的文件不建。
    fn models_dir(name: &str, missing: &[&str]) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("magpdf-ocr-identity-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("ocr")).unwrap();
        std::fs::write(dir.join("manifest.json"), MANIFEST).unwrap();
        for file in [
            "ocr/det.onnx",
            "ocr/rec_zh.onnx",
            "ocr/zh.txt",
            "ocr/rec_en.onnx",
            "ocr/en.txt",
            "ocr/cls.onnx",
        ] {
            if !missing.contains(&file) {
                std::fs::write(dir.join(file), b"").unwrap();
            }
        }
        dir
    }

    fn identity_in(dir: &Path, language: OcrLanguage) -> String {
        let manifest = Manifest::load_dir(dir).unwrap();
        identity_of(&manifest, &selection(language)).unwrap()
    }

    #[test]
    fn mixed_uses_auto_and_english_uses_the_english_model() {
        assert_eq!(selection(OcrLanguage::Mixed).lang, Lang::Auto);
        assert_eq!(selection(OcrLanguage::English).lang, Lang::En);
        assert!(!selection(OcrLanguage::Mixed).no_line_recheck);
    }

    #[test]
    fn mixed_identity_names_the_english_model_and_the_recheck_version() {
        let dir = models_dir("full", &[]);
        assert_eq!(
            identity_in(&dir, OcrLanguage::Mixed),
            format!("det@d1;rec_zh@r1;cls@c1;line-recheck-v{LINE_RECHECK_VERSION}:rec_en@e1")
        );
        assert_eq!(
            identity_in(&dir, OcrLanguage::English),
            "det@d1;rec_en@e1;cls@c1",
            "英文专用不做按行复核，身份没有复核那一段"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn results_without_the_promised_recheck_are_not_cached() {
        let summary = |picked, read| RecheckSummary {
            picked,
            read,
            ..Default::default()
        };
        let full = "det@d1;rec_zh@r1;line-recheck-v1:rec_en@e1";
        let missing = "det@d1;rec_zh@r1;line-recheck-v1:rec_en@missing";
        assert!(worth_caching(full, &summary(12, 12)), "挑的行都复核了");
        assert!(worth_caching(full, &summary(0, 0)), "没有要复核的行");
        assert!(
            !worth_caching(full, &summary(12, 0)),
            "文件在、模型却用不了：身份对不上结果，不存"
        );
        assert!(
            worth_caching(missing, &summary(12, 0)),
            "文件缺着，身份里已经写明"
        );
        assert!(
            worth_caching("det@d1;rec_en@e1", &summary(0, 0)),
            "英文专用"
        );
    }

    #[test]
    fn identity_changes_when_the_english_model_files_are_missing() {
        let full = models_dir("with-english", &[]);
        let no_model = models_dir("no-english-model", &["ocr/rec_en.onnx"]);
        let no_dict = models_dir("no-english-dict", &["ocr/en.txt"]);
        let with = identity_in(&full, OcrLanguage::Mixed);
        let without = identity_in(&no_model, OcrLanguage::Mixed);
        assert_ne!(with, without, "英文模型文件缺了，身份要不同");
        assert!(without.ends_with(":rec_en@missing"), "{without}");
        assert_eq!(
            without,
            identity_in(&no_dict, OcrLanguage::Mixed),
            "字典缺了也一样"
        );
        for dir in [full, no_model, no_dict] {
            let _ = std::fs::remove_dir_all(dir);
        }
    }
}
