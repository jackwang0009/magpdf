//! 回读一个对象上的条码（《接口协议》`barcode.read`）：照 [`super::readback::plan`] 画出页面的那一块（连盖在
//! 上面的东西一起），用 ZXing-C++ 读，逐项核对。要开 `check` 特性（引擎进程用）。
//!
//! 画一次，取两张单通道图：按亮度的（手机、影像式扫描枪看到的），只取红色通道的（红光激光扫描枪看到的：红色
//! 的条在它眼里和白纸一样）。
//!
//! 红光下读不读得出不能直接拿 ZXing 读红色通道判断：它很能读对比度差的图，浅红的条照样读得出来，扫描枪读不出。
//! 扫描枪按 ISO/IEC 15416 要条的反射率不超过空的一半，所以先按“低于纸的一半才算黑”把图变成黑白再读。深浅的问题
//! 不算颜色的问题：按亮度同样变成黑白也读不出（灰色的条），而红色通道原样读得出的，不报。

use magpdf_ipc::messages::{BarcodeProblem, BarcodeReadProblem, BarcodeSymbology, ReadBarcode};
use pdfium_sys::{Matrix, Page, RenderFlags, render_with_matrix};
use zxing_sys::{Barcode, Format, LumaImage, ReadOptions, read_barcodes};

use super::CheckError;
use super::measure::{Luma, Quad, measure};
use super::pairing::small_module;
use super::readback::{
    Component, Plan, Subject, inside, light_level, matches, plan, quiet_is_clean, shown_text,
};
use super::scan::{luma_of, quad_of, read_options, row_step_of, shape_of, symbology_of};

const MM_PER_PT: f64 = 25.4 / 72.0;

/// 回读的结果：读到的条码，对象是条码组件时另给核对出的问题（空的就是全过）。
#[derive(Debug, Clone, PartialEq)]
pub struct Inspection {
    pub barcodes: Vec<ReadBarcode>,
    pub checks: Option<Vec<BarcodeReadProblem>>,
}

/// 画出来的两张图。
struct Shot {
    width: u32,
    height: u32,
    luma: Vec<u8>,
    red: Vec<u8>,
}

impl Shot {
    fn view<'a>(&self, data: &'a [u8]) -> Luma<'a> {
        Luma {
            data,
            width: self.width as usize,
            height: self.height as usize,
        }
    }

    fn luma(&self) -> Luma<'_> {
        self.view(&self.luma)
    }

    /// 读 `image`（这次画出来的一张图）里的条码，只要中心落在 `area` 里的。`formats` 空的是所有码制。
    fn read(
        &self,
        image: &[u8],
        formats: &[Format],
        area: &Quad,
    ) -> Result<Vec<Barcode>, CheckError> {
        let view = LumaImage::new(image, self.width, self.height).map_err(failed)?;
        let options = ReadOptions {
            formats: formats.to_vec(),
            ..read_options()
        };
        let mut found = read_barcodes(&view, &options).map_err(failed)?;
        found.retain(|barcode| barcode.valid && inside(area, center(&quad_of(barcode)), 0.0));
        for barcode in &mut found {
            let symbology = symbology_of(barcode.format);
            barcode.text = shown_text(symbology, std::mem::take(&mut barcode.text));
        }
        Ok(found)
    }
}

fn failed(error: impl std::fmt::Display) -> CheckError {
    CheckError::Failed(error.to_string())
}

impl std::fmt::Debug for Shot {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // 像素有几百万个，只说多大
        write!(f, "Shot({}×{})", self.width, self.height)
    }
}

/// 画好、还没读的图。画要用 PDFium，得在它的线程上；读码、核对不用，可以放到别的线程上，不占着 PDFium（整页
/// 大小的图，读码比画图慢得多）。
#[derive(Debug)]
pub struct Capture {
    /// 压扁了、没有大小的对象画不出来。
    shot: Option<(Shot, Plan)>,
    component: Option<Component>,
}

/// 照 `subject` 把页面的那一块画下来。`display` 是页面 PDF 用户空间换到显示坐标的矩阵。只读，不改页面。
pub fn capture(
    page: &Page<'_>,
    display: [f64; 6],
    subject: &Subject,
) -> Result<Capture, CheckError> {
    let shot = match plan(subject, display) {
        Some(plan) => Some((render(page, &plan)?, plan)),
        None => None,
    };
    Ok(Capture {
        shot,
        component: subject.component.clone(),
    })
}

impl Capture {
    /// 读码、逐项核对。
    pub fn read(self) -> Result<Inspection, CheckError> {
        let Some((shot, plan)) = self.shot else {
            // 没有东西可读
            return Ok(Inspection {
                barcodes: Vec::new(),
                checks: self.component.map(|_| vec![BarcodeReadProblem::Unreadable]),
            });
        };
        match &self.component {
            Some(component) => check(&shot, &plan, component),
            None => read_object(&shot, &plan),
        }
    }
}

/// 回读 `subject`：[`capture`] 以后接着 [`Capture::read`]。
pub fn inspect(
    page: &Page<'_>,
    display: [f64; 6],
    subject: &Subject,
) -> Result<Inspection, CheckError> {
    capture(page, display, subject)?.read()
}

fn render(page: &Page<'_>, plan: &Plan) -> Result<Shot, CheckError> {
    let [a, b, c, d, e, f] = plan.matrix.map(|v| v as f32);
    let [width, height] = plan.size;
    let bitmap = render_with_matrix(
        page,
        width,
        height,
        Matrix { a, b, c, d, e, f },
        RenderFlags::ANNOT,
        0xFFFF_FFFF,
    )
    .map_err(failed)?;
    let size = width as usize * height as usize;
    let mut luma = Vec::with_capacity(size);
    let mut red = Vec::with_capacity(size);
    for y in 0..height {
        for pixel in bitmap.row(y).as_chunks::<4>().0 {
            luma.push(luma_of(pixel[0], pixel[1], pixel[2]));
            red.push(pixel[2]);
        }
    }
    Ok(Shot {
        width,
        height,
        luma,
        red,
    })
}

fn center(quad: &Quad) -> [f64; 2] {
    std::array::from_fn(|axis| quad.iter().map(|p| p[axis]).sum::<f64>() / 4.0)
}

/// 同一个码：内容一样、中心在另一个的范围里。
fn same(found: &Barcode, other: &Barcode) -> bool {
    found.text == other.text && inside(&quad_of(other), center(&quad_of(found)), -4.0)
}

/// 红光扫描枪读不读得出（见本模块说明）。三张图要用到时才读。
struct RedScanner<'a> {
    shot: &'a Shot,
    formats: Vec<Format>,
    area: Quad,
    /// 红色通道按一半变成黑白以后读到的。
    red: Option<Vec<Barcode>>,
    /// 按亮度变成黑白以后读到的。
    bright: Option<Vec<Barcode>>,
    /// 红色通道原样读到的。
    plain: Option<Vec<Barcode>>,
}

impl<'a> RedScanner<'a> {
    fn new(shot: &'a Shot, formats: Vec<Format>, area: Quad) -> Self {
        Self {
            shot,
            formats,
            area,
            red: None,
            bright: None,
            plain: None,
        }
    }

    fn reads(&mut self, barcode: &Barcode) -> Result<bool, CheckError> {
        let (shot, formats, area) = (self.shot, &self.formats, &self.area);
        let halved = |data: &[u8]| -> Result<Vec<Barcode>, CheckError> {
            let light = u16::from(light_level(shot.view(data), area));
            let black_and_white: Vec<u8> = data
                .iter()
                .map(|&value| if u16::from(value) * 2 < light { 0 } else { 255 })
                .collect();
            shot.read(&black_and_white, formats, area)
        };
        let has = |list: &[Barcode]| list.iter().any(|other| same(barcode, other));
        if self.red.is_none() {
            self.red = Some(halved(&shot.red)?);
        }
        if self.red.as_deref().is_some_and(has) {
            return Ok(true);
        }
        if self.bright.is_none() {
            self.bright = Some(halved(&shot.luma)?);
        }
        // 按亮度同样变成黑白读得出：是颜色的问题
        if self.bright.as_deref().is_some_and(has) {
            return Ok(false);
        }
        if self.plain.is_none() {
            self.plain = Some(shot.read(&shot.red, formats, area)?);
        }
        Ok(self.plain.as_deref().is_some_and(has))
    }
}

/// 这种码制让 ZXing 按哪几种去找。Code 39 按标准的读（全 ASCII 的读法会把 `$`、`/`、`+`、`%` 和后一个字母拼成
/// 别的字符）。
fn formats_of(symbology: BarcodeSymbology) -> &'static [Format] {
    match symbology {
        BarcodeSymbology::Code128 => &[Format::CODE128],
        BarcodeSymbology::Code39 => &[Format::CODE39_STD],
        BarcodeSymbology::Ean13 => &[Format::EAN13],
        BarcodeSymbology::UpcA => &[Format::UPCA],
        BarcodeSymbology::Itf => &[Format::ITF],
        BarcodeSymbology::QrCode => &[Format::QR_CODE],
        BarcodeSymbology::DataMatrix => &[Format::DATA_MATRIX],
        BarcodeSymbology::Pdf417 => &[Format::PDF417],
        _ => &[],
    }
}

/// 条码组件：读符号那一块，和参数应该编进去的内容比，再查模块宽度、静区、红光下能不能读。
fn check(shot: &Shot, plan: &Plan, component: &Component) -> Result<Inspection, CheckError> {
    let expected = &component.expected;
    let fits = |barcode: &Barcode| matches(expected, symbology_of(barcode.format), &barcode.text);
    let formats = formats_of(expected.symbology);
    let mut found = shot.read(&shot.luma, formats, &plan.symbol)?;
    if !found.iter().any(fits) && !formats.is_empty() {
        // 按应有的码制读不到对得上的：不限码制再读一遍，读成了别的码制也要说出来
        for barcode in shot.read(&shot.luma, &[], &plan.symbol)? {
            if !found
                .iter()
                .any(|other| other.format == barcode.format && other.text == barcode.text)
            {
                found.push(barcode);
            }
        }
    }
    let mut checks = Vec::new();
    if found.is_empty() {
        checks.push(BarcodeReadProblem::Unreadable);
    } else if !found.iter().any(fits) {
        checks.push(BarcodeReadProblem::Mismatch);
    }
    if let Some(problem) = small(expected.symbology, component.module_mm) {
        checks.push(problem);
    }
    if !quiet_is_clean(shot.luma(), &plan.symbol, &plan.quiet) {
        checks.push(BarcodeReadProblem::QuietZone);
    }
    // 对得上的那个在红光下读得出就算过；没有对得上的，看读出来的任何一个
    let matching = found.iter().any(fits);
    let mut readable = found.is_empty();
    let mut scanner = RedScanner::new(
        shot,
        found.iter().map(|barcode| barcode.format).collect(),
        plan.symbol,
    );
    for barcode in found.iter().filter(|barcode| !matching || fits(barcode)) {
        if scanner.reads(barcode)? {
            readable = true;
            break;
        }
    }
    if !readable {
        checks.push(BarcodeReadProblem::Color);
    }
    Ok(Inspection {
        barcodes: found
            .into_iter()
            .map(|barcode| ReadBarcode {
                symbology: symbology_of(barcode.format),
                text: barcode.text,
                problems: Vec::new(),
            })
            .collect(),
        checks: Some(checks),
    })
}

/// 模块太细时的问题，规则和 `print.check` 的同一个函数。
fn small(symbology: BarcodeSymbology, module_mm: f32) -> Option<BarcodeReadProblem> {
    match small_module(symbology, module_mm)? {
        BarcodeProblem::SmallModule {
            module_mm,
            recommended_mm,
        } => Some(BarcodeReadProblem::SmallModule {
            module_mm,
            recommended_mm,
        }),
        _ => None,
    }
}

/// 读到的一个条码，连同排顺序用的位置（显示坐标）和高度。
struct Placed {
    x: f64,
    y: f64,
    height: f64,
    read: ReadBarcode,
}

/// 别的对象（图片、内容组、路径）：读到几个返回几个，每个带自己的问题。从上到下、从左到右。
fn read_object(shot: &Shot, plan: &Plan) -> Result<Inspection, CheckError> {
    let found = shot.read(&shot.luma, &[], &plan.symbol)?;
    let mut scanner = RedScanner::new(
        shot,
        found.iter().map(|barcode| barcode.format).collect(),
        plan.symbol,
    );
    let row_step = row_step_of(shot.width, shot.height);
    let mut placed = Vec::with_capacity(found.len());
    for barcode in found {
        let quad = quad_of(&barcode);
        let measured = measure(shot.luma(), &quad, shape_of(barcode.format), row_step);
        let symbology = symbology_of(barcode.format);
        let mut problems = Vec::new();
        let module_mm = measured
            .module_px
            .map(|px| (px / plan.scale * MM_PER_PT) as f32)
            .filter(|mm| mm.is_finite() && *mm > 0.0);
        if let Some(problem) = module_mm.and_then(|mm| small(symbology, mm)) {
            problems.push(problem);
        }
        if !scanner.reads(&barcode)? {
            problems.push(BarcodeReadProblem::Color);
        }
        let [x, y] = plan.to_display(center(&quad));
        let [_, top, _, bottom] = measured.bounds;
        placed.push(Placed {
            x,
            y,
            height: (bottom - top) / plan.scale,
            read: ReadBarcode {
                symbology,
                text: barcode.text,
                problems,
            },
        });
    }
    Ok(Inspection {
        barcodes: in_reading_order(placed),
        checks: None,
    })
}

/// 从上到下分行（上下差不到半个码高的算一行），行内从左到右。
fn in_reading_order(mut placed: Vec<Placed>) -> Vec<ReadBarcode> {
    placed.sort_by(|a, b| a.y.total_cmp(&b.y));
    let mut rows: Vec<Vec<Placed>> = Vec::new();
    for item in placed {
        match rows.last_mut() {
            Some(row)
                if row
                    .first()
                    .is_some_and(|first| item.y - first.y < first.height / 2.0) =>
            {
                row.push(item);
            }
            _ => rows.push(vec![item]),
        }
    }
    rows.into_iter()
        .flat_map(|mut row| {
            row.sort_by(|a, b| a.x.total_cmp(&b.x));
            row.into_iter().map(|placed| placed.read)
        })
        .collect()
}
