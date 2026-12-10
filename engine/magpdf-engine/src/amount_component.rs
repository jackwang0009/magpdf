//! 大写数量与金额（《组件参数定义》4.15）：英文数量、英文金额或人民币大写，写成一个矢量 Form
//!（[`crate::text_block`]）。给了行宽时，超过的在词之间（中文在字之间）换行。
//!
//! 转换规则在 [`magpdf_components::amount_words`]（《货代业务规则》第 4 节）。

use magpdf_components::amount_words;
use pdfium_sys::{DetachedObject, Page};

use crate::component::{BuildError, ComponentProblem, ComponentSpec};
use crate::text_block::{self, Layout};

/// 按参数写出来的文字。参数已经通过检查。
pub(crate) fn words(spec: &ComponentSpec) -> Result<String, BuildError> {
    amount_words::compose(&spec.content, |key| spec.param_value(key)).ok_or_else(|| {
        BuildError::Parameter(ComponentProblem {
            key: "content",
            message: "数值写不成大写".to_owned(),
        })
    })
}

/// 生成 Form，左上角放在 `(left, top)`。返回 Form 和它的高（改参数时保留左上角用）。
pub(crate) fn build(
    page: &Page<'_>,
    spec: &ComponentSpec,
    left: f32,
    top: f32,
) -> Result<(DetachedObject, f32), BuildError> {
    let layout = Layout {
        lines: vec![words(spec)?],
        barcode: None,
        wrap: spec.extra_number("maxWidth").filter(|width| *width > 0.0),
    };
    text_block::build(page, &layout, spec, left, top)
}
