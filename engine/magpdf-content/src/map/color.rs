//! 填充色、描边色：照 PDFium 的 `CPDF_Color`、`CPDF_ColorState`（`cpdf_color.cpp`、`cpdf_colorstate.cpp`、
//! `cpdf_colorspace.cpp`，BSD-3-Clause，版权声明见本 crate 的 `PDFIUM-NOTICE.md`）记下每个对象画的时候
//! 用的颜色空间和分量。
//!
//! PDFium 和规范不一样、这里照搬的几条：
//! - `cs`/`CS` 之后分量是颜色空间的初始值：设备、CalGray、CalRGB、ICCBased、Indexed 全是 0（DeviceCMYK 也是
//!   0 0 0 0），Lab 是 0 夹到各分量的范围里，Separation、DeviceN 全是 1；
//! - `sc`/`SC` 只取最后 4 个数；`scn`/`SCN` 最后一个不是名字时全取。个数比颜色空间的分量少时整个不算数，
//!   多了取前面的那几个；
//! - `scn` 最后一个是名字时换成图案（找不到这个图案时整个不算数）；图案空间里的 `sc` 不算数。
//!
//! 资源名不记：记的是资源字典里那一项本身（引用没有解开），同一个定义换了资源名也认得出来。

use std::sync::Arc;

use crate::pdf::object::PdfObject;

/// 颜色空间。
#[derive(Debug, Clone, PartialEq)]
pub enum PaintSpace {
    Gray,
    Rgb,
    Cmyk,
    /// 资源里定义的颜色空间（ICCBased、Separation、DeviceN、Lab、CalGray、CalRGB、Indexed）。
    Defined(Arc<PdfObject>),
    /// 图案空间。`space` 是资源里写的图案空间（`[/Pattern 底色空间]`），`pattern` 是 `scn` 选的图案那一项。
    /// 直接写 `/Pattern cs` 时没有前者，还没选图案时没有后者。
    Pattern {
        space: Option<Arc<PdfObject>>,
        pattern: Option<Arc<PdfObject>>,
    },
    /// 不知道是什么（只有测试用的假资源会出现）。
    Unknown,
}

/// 一种颜色：颜色空间和分量。
#[derive(Debug, Clone, PartialEq)]
pub struct PaintColor {
    pub space: PaintSpace,
    /// 个数和颜色空间的分量数一样；图案空间里是 `scn` 给的底色分量。
    pub components: Vec<f32>,
}

impl Default for PaintColor {
    /// 内容流开始时的颜色：DeviceGray 的黑色。
    fn default() -> Self {
        Self::gray(0.0)
    }
}

impl PaintColor {
    pub fn gray(gray: f32) -> Self {
        Self {
            space: PaintSpace::Gray,
            components: vec![gray],
        }
    }

    pub fn rgb(r: f32, g: f32, b: f32) -> Self {
        Self {
            space: PaintSpace::Rgb,
            components: vec![r, g, b],
        }
    }

    pub fn cmyk(c: f32, m: f32, y: f32, k: f32) -> Self {
        Self {
            space: PaintSpace::Cmyk,
            components: vec![c, m, y, k],
        }
    }

    /// `/Pattern cs` 之后。
    pub(crate) fn pattern() -> Self {
        Self {
            space: PaintSpace::Pattern {
                space: None,
                pattern: None,
            },
            components: Vec::new(),
        }
    }

    pub(crate) fn unknown() -> Self {
        Self {
            space: PaintSpace::Unknown,
            components: Vec::new(),
        }
    }

    pub fn is_pattern(&self) -> bool {
        matches!(self.space, PaintSpace::Pattern { .. })
    }

    /// `sc`/`SC`、最后一个操作数不是名字的 `scn`/`SCN` 之后的颜色。`None` 表示整个操作符不算数：图案
    /// 空间里，或者给的数比分量少。
    pub(super) fn with_values(&self, values: &[f32]) -> Option<Self> {
        if self.is_pattern() {
            return None;
        }
        let count = self.components.len();
        (values.len() >= count).then(|| Self {
            space: self.space.clone(),
            components: values[..count].to_vec(),
        })
    }

    /// `scn`/`SCN` 选了图案 `pattern` 之后的颜色：已经在图案空间里的沿用那个图案空间。
    pub(super) fn with_pattern(&self, pattern: Option<PdfObject>, values: Vec<f32>) -> Self {
        let space = match &self.space {
            PaintSpace::Pattern { space, .. } => space.clone(),
            _ => None,
        };
        Self {
            space: PaintSpace::Pattern {
                space,
                pattern: pattern.map(Arc::new),
            },
            components: values,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::content::Content;
    use crate::map::{DocResources, MappedObject, SpaceKind, map_content, resources};
    use crate::pdf::object::PdfDict;
    use crate::pdf::reader::PdfDocument;
    use crate::pdf::reader::tests::{CATALOG, PAGE, PAGES, build};

    /// 对象 9 是 `/ColorSpace` 资源，对象 8 是 `/Pattern` 资源。
    fn document() -> PdfDocument {
        let spaces = "<< /Spot [/Separation /PANTONE#20185 /DeviceCMYK 11 0 R] \
             /Duo 12 0 R /Icc [/ICCBased 10 0 R] /Lab [/Lab << /WhitePoint [1 1 1] /Range [10 20 -5 5] >>] \
             /Pal [/Indexed /DeviceRGB 1 <000000FFFFFF>] /Gray [/CalGray << /WhitePoint [1 1 1] >>] \
             /Under [/Pattern /DeviceRGB] /DefaultCMYK [/ICCBased 10 0 R] >>";
        let bytes = build(
            &[
                (1, CATALOG),
                (2, PAGES),
                (3, PAGE),
                (8, "<< /P0 13 0 R >>"),
                (9, spaces),
                (
                    10,
                    "<< /N 4 /Range [0 1 0 2 1 0 0 1] /Length 1 >>\nstream\nx\nendstream",
                ),
                (
                    11,
                    "<< /FunctionType 2 /Domain [0 1] /C0 [0 0 0 0] /C1 [0 1 1 0] /N 1 >>",
                ),
                (12, "[/DeviceN [/Cyan /Spot] /DeviceCMYK 11 0 R]"),
                (13, "<< /PatternType 2 /Shading << >> >>"),
            ],
            "",
        );
        PdfDocument::load(bytes).expect("测试文档应当读得进来")
    }

    fn objects(doc: &PdfDocument, content: &str) -> Vec<MappedObject> {
        let resources = PdfDict::from_entries([
            (b"ColorSpace".to_vec(), PdfObject::Ref(9, 0)),
            (b"Pattern".to_vec(), PdfObject::Ref(8, 0)),
        ]);
        map_content(
            Content::from_single(4, content.as_bytes().to_vec()),
            &DocResources::new(doc, Some(resources)),
        )
        .objects
    }

    fn defined(entry: PdfObject, components: &[f32]) -> PaintColor {
        PaintColor {
            space: PaintSpace::Defined(Arc::new(entry)),
            components: components.to_vec(),
        }
    }

    fn array(items: impl IntoIterator<Item = PdfObject>) -> PdfObject {
        PdfObject::Array(items.into_iter().collect())
    }

    fn name(n: &str) -> PdfObject {
        PdfObject::Name(n.as_bytes().to_vec())
    }

    fn spot() -> PdfObject {
        array([
            name("Separation"),
            name("PANTONE 185"),
            name("DeviceCMYK"),
            PdfObject::Ref(11, 0),
        ])
    }

    #[test]
    fn device_operators_and_defaults_are_followed_per_side() {
        let doc = document();
        let objects = objects(
            &doc,
            "0 0 1 1 re B \
             0.5 g 1 0 0 RG 0 0 1 1 re B \
             0.1 0.2 0.3 0.4 k 0.2 0.3 rg 0 0 1 1 re B \
             0 0 0 1 K q 1 G Q 0 0 1 1 re B",
        );
        let colors: Vec<(PaintColor, PaintColor)> = objects
            .iter()
            .map(|o| ((*o.fill_color).clone(), (*o.stroke_color).clone()))
            .collect();
        assert_eq!(
            colors,
            [
                (PaintColor::gray(0.0), PaintColor::gray(0.0)),
                (PaintColor::gray(0.5), PaintColor::rgb(1.0, 0.0, 0.0)),
                // 个数不对的 rg 不算数
                (
                    PaintColor::cmyk(0.1, 0.2, 0.3, 0.4),
                    PaintColor::rgb(1.0, 0.0, 0.0)
                ),
                (
                    PaintColor::cmyk(0.1, 0.2, 0.3, 0.4),
                    PaintColor::cmyk(0.0, 0.0, 0.0, 1.0)
                ),
            ]
        );
    }

    #[test]
    fn resource_spaces_start_at_their_default_and_take_the_values_given() {
        let doc = document();
        let objects = objects(
            &doc,
            "/Spot cs /Spot CS 0 0 1 1 re B \
             0.25 scn 0.5 SCN 0 0 1 1 re B \
             /Duo cs 0 0 1 1 re f 0.1 sc 0 0 1 1 re f 9 8 0.2 0.3 sc 0 0 1 1 re f \
             /Lab CS 0 0 1 1 re S /Pal CS 1 SC 0 0 1 1 re S /Gray cs 0 0 1 1 re f \
             /Nope cs 0 0 1 1 re f",
        );
        let duo = PdfObject::Ref(12, 0);
        assert_eq!(*objects[0].fill_color, defined(spot(), &[1.0]));
        assert_eq!(*objects[0].stroke_color, defined(spot(), &[1.0]));
        assert_eq!(*objects[1].fill_color, defined(spot(), &[0.25]));
        assert_eq!(*objects[1].stroke_color, defined(spot(), &[0.5]));
        assert_eq!(*objects[2].fill_color, defined(duo.clone(), &[1.0, 1.0]));
        // 数不够：整个不算数
        assert_eq!(*objects[3].fill_color, defined(duo.clone(), &[1.0, 1.0]));
        // 取最后 4 个，多出来的不用
        assert_eq!(*objects[4].fill_color, defined(duo, &[9.0, 8.0]));
        // a 的范围 10 到 20 不含 0，夹到 10；b 的 -5 到 5 含 0
        assert_eq!(objects[5].stroke_color.components, [0.0, 10.0, 0.0]);
        assert_eq!(objects[6].stroke_color.components, [1.0]);
        assert_eq!(objects[7].fill_color.components, [0.0]);
        // 找不到的颜色空间：整个 cs 不算数
        assert_eq!(objects[8].fill_color, objects[7].fill_color);
    }

    #[test]
    fn default_spaces_replace_the_device_space_only_for_cs() {
        let doc = document();
        let objects = objects(&doc, "/DeviceCMYK cs 0 0 1 1 re f 0 0 0 1 k 0 0 1 1 re f");
        assert_eq!(
            *objects[0].fill_color,
            defined(array([name("ICCBased"), PdfObject::Ref(10, 0)]), &[0.0; 4])
        );
        assert_eq!(*objects[1].fill_color, PaintColor::cmyk(0.0, 0.0, 0.0, 1.0));
    }

    #[test]
    fn patterns_keep_their_space_and_the_chosen_pattern() {
        let doc = document();
        let objects = objects(
            &doc,
            "/Pattern cs 0 0 1 1 re f /P0 scn 0 0 1 1 re f 0.5 sc 0 0 1 1 re f /Nope scn 0 0 1 1 re f \
             /Under cs 1 0 0 /P0 scn 0 0 1 1 re f",
        );
        assert_eq!(*objects[0].fill_color, PaintColor::pattern());
        let chosen = PaintColor {
            space: PaintSpace::Pattern {
                space: None,
                pattern: Some(Arc::new(PdfObject::Ref(13, 0))),
            },
            components: Vec::new(),
        };
        assert_eq!(*objects[1].fill_color, chosen);
        assert_eq!(*objects[2].fill_color, chosen);
        assert_eq!(*objects[3].fill_color, chosen);
        let under = array([name("Pattern"), name("DeviceRGB")]);
        assert_eq!(
            *objects[4].fill_color,
            PaintColor {
                space: PaintSpace::Pattern {
                    space: Some(Arc::new(under)),
                    pattern: Some(Arc::new(PdfObject::Ref(13, 0))),
                },
                components: vec![1.0, 0.0, 0.0],
            }
        );
    }

    #[test]
    fn space_info_names_the_colorants_and_ranges() {
        let doc = document();
        let spaces = doc.object(9).unwrap();
        let info = |key: &str| {
            let entry = spaces.as_dict().unwrap().get(key.as_bytes()).unwrap();
            resources::space_info(&doc, &doc.deref(entry).unwrap()).unwrap()
        };
        let spot = info("Spot");
        assert_eq!(spot.kind, SpaceKind::Separation);
        assert_eq!(spot.colorants, [b"PANTONE 185".to_vec()]);
        assert_eq!(spot.ranges, [(0.0, 1.0)]);
        let duo = info("Duo");
        assert_eq!(duo.kind, SpaceKind::DeviceN);
        assert_eq!(duo.colorants, [b"Cyan".to_vec(), b"Spot".to_vec()]);
        assert_eq!(info("Icc").kind, SpaceKind::Icc);
        assert_eq!(info("Icc").ranges[1], (0.0, 2.0));
        // 上下限写反的当没写
        assert_eq!(info("Icc").ranges[2], (0.0, 1.0));
        assert_eq!(
            info("Lab").ranges,
            [(0.0, 100.0), (10.0, 20.0), (-5.0, 5.0)]
        );
        assert_eq!(info("Pal").kind, SpaceKind::Indexed);
        assert_eq!(info("Pal").ranges, [(0.0, 1.0)]);
        assert_eq!(info("Gray").kind, SpaceKind::Calibrated);
        assert_eq!(
            resources::space_info(&doc, &PdfObject::Name(b"DeviceRGB".to_vec())),
            None
        );
    }

    #[test]
    fn values_replace_components_only_when_there_are_enough() {
        let cmyk = PaintColor::cmyk(0.0, 0.0, 0.0, 0.0);
        assert_eq!(cmyk.with_values(&[0.1, 0.2, 0.3]), None);
        assert_eq!(
            cmyk.with_values(&[0.1, 0.2, 0.3, 0.4, 0.5]),
            Some(PaintColor::cmyk(0.1, 0.2, 0.3, 0.4))
        );
        assert_eq!(PaintColor::pattern().with_values(&[0.5]), None);
    }

    #[test]
    fn a_pattern_keeps_the_pattern_space_it_was_chosen_in() {
        let space = Arc::new(PdfObject::Ref(7, 0));
        let current = PaintColor {
            space: PaintSpace::Pattern {
                space: Some(Arc::clone(&space)),
                pattern: None,
            },
            components: Vec::new(),
        };
        let chosen = current.with_pattern(Some(PdfObject::Ref(8, 0)), vec![1.0, 0.0, 0.0]);
        assert_eq!(
            chosen.space,
            PaintSpace::Pattern {
                space: Some(space),
                pattern: Some(Arc::new(PdfObject::Ref(8, 0))),
            }
        );
        // 不在图案空间里时换成不带底色的图案空间
        let chosen = PaintColor::gray(0.5).with_pattern(None, Vec::new());
        assert_eq!(chosen, PaintColor::pattern());
    }
}
