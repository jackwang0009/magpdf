//! 扫描页识别。这里消费 PDFium 线程交出的位图，在后台加载模型和推理。

use magpdf_ipc::messages::{
    ErrorCode, OcrLanguage, OcrPageParams, OcrPageResult, OcrResultLine, RpcError,
};
use magpdf_scan::ocr::Lang;
use magpdf_scan::ocr::models::{Manifest, ModelSelection, find_models_dir};
use magpdf_scan::{ImageView, OcrEngine};
use pdfium_sys::Bitmap;

/// 写进 OCR 文字层 `/Engine` 的名字（《文件私有数据格式规范》4.4）。
pub const ENGINE_NAME: &str = "PP-OCRv5_mobile";

/// 识别语言写进 OCR 文字层 `/Lang` 的值：多语言模型记 `ch`，英文专用模型记 `en`。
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

impl Recognizer {
    pub fn recognize(
        &mut self,
        params: OcrPageParams,
        frame: OcrBitmap,
    ) -> Result<OcrPageResult, RpcError> {
        let model = self.model(params.language)?;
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
        Ok(OcrPageResult {
            doc_id: params.doc_id,
            page_id: params.page_id,
            version: u32::try_from(frame.version).unwrap_or(u32::MAX),
            language: params.language,
            lines,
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
            let selection = ModelSelection {
                lang: match language {
                    OcrLanguage::Mixed => Lang::Zh,
                    OcrLanguage::English => Lang::En,
                },
                ..Default::default()
            };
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

fn model_error(error: magpdf_scan::ocr::OcrError) -> RpcError {
    tracing::warn!("无法加载本机 OCR：{error}");
    unavailable("无法加载本机 OCR 模型或 ONNX Runtime")
}

fn recognition_error(error: magpdf_scan::ocr::OcrError) -> RpcError {
    tracing::warn!("OCR 推理失败：{error}");
    ErrorCode::OcrFailed.error()
}
