//! 序号（《组件参数定义》4.5）：按格式写出 `C/NO. 1/120` 这样的一行字，是一个矢量 Form（[`crate::text_block`]）。
//!
//! 编辑时按预览序号和总数显示；批量生成时第 k 张的序号是起始值 + k × 步长（[`crate::batch`]）。一页最多一个
//! 序号组件，它的补零位数、预览序号和总数也决定这一页别的组件里 `{n}`、`{N}` 显示成什么（[`page_vars`]）。

use magpdf_components::template::{self, Vars};
use pdfium_sys::{DetachedObject, Page, PageObject};

use crate::component::{BuildError, ComponentKind, ComponentProblem, ComponentSpec, MARK};
use crate::text_block::{self, Layout};

impl ComponentSpec {
    /// 序号组件按自己的参数显示时，占位符换成什么：预览序号（按补零位数写）和总数。别的组件是 `None`。
    pub fn serial_vars(&self) -> Option<Vars> {
        (self.kind == ComponentKind::Serial).then(|| {
            let number = |key: &str| self.extra_number(key).unwrap_or(1.0).max(0.0);
            Vars::new(
                number("preview") as u64,
                number("pad") as u32,
                number("total") as u64,
            )
        })
    }
}

/// 页面上的序号组件，没有时是 `None`。
pub(crate) fn find_serial(page: &Page<'_>) -> Option<(usize, ComponentSpec)> {
    page.objects().enumerate().find_map(|(z, object)| {
        is_serial(&object)
            .then(|| ComponentSpec::read(&object))
            .flatten()
            .map(|spec| (z, spec))
    })
}

pub(crate) fn is_serial(object: &PageObject<'_>) -> bool {
    object
        .mark_string(MARK, "type")
        .is_some_and(|kind| kind == ComponentKind::Serial.name())
}

/// 这一页上 `{n}`、`{N}` 编辑时显示成什么：按页面上的序号组件；没有序号组件时 n = 1、N = 1。
pub(crate) fn page_vars(page: &Page<'_>) -> Vars {
    find_serial(page)
        .and_then(|(_, spec)| spec.serial_vars())
        .unwrap_or_default()
}

/// 生成 Form，左上角放在 `(left, top)`。返回 Form 和它的高（改参数时保留左上角用）。
pub(crate) fn build(
    page: &Page<'_>,
    spec: &ComponentSpec,
    left: f32,
    top: f32,
) -> Result<(DetachedObject, f32), BuildError> {
    let vars = spec.serial_vars().unwrap_or_default();
    let line = template::fill(&spec.content, &vars).map_err(|_| {
        BuildError::Parameter(ComponentProblem {
            key: "content",
            message: "序号的格式写错了".to_owned(),
        })
    })?;
    let layout = Layout {
        lines: vec![line],
        barcode: None,
        wrap: None,
    };
    text_block::build(page, &layout, spec, left, top)
}
