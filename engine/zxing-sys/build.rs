//! 把 `third_party/zxing-cpp/core/src` 编成静态库，连同 C 接口（`ZXingC.cpp`）一起链接。
//!
//! 只要识别：`ZXING_READERS` 开，写条码的（`ZXING_WRITERS`、`libzint`）全关，各码制和 UTF-8/ECI 转换全开，
//! 不依赖 CMake。源文件清单照 `core/CMakeLists.txt`（v3.2.2）在这组选项下的结果抄：`COMMON_FILES`、各码制的
//! 文件、`libzueci` 三处。升级子模块时要对一遍清单，再看 `Version.h.in` 有没有新的开关（脚本遇到不认识的开关会直接报错）。
//! `Version.h` 由本脚本按 `core/Version.h.in` 生成到 `OUT_DIR`，版本号取自 `core/CMakeLists.txt`。

use std::env;
use std::fs;
use std::path::{Path, PathBuf};

/// `core/src` 下要编的 C++ 源文件。
const SOURCES: &[&str] = &[
    // COMMON_FILES，加上 ZXING_C_API 的 ZXingC.cpp
    "Barcode.cpp",
    "BarcodeFormat.cpp",
    "BitMatrix.cpp",
    "BitMatrixIO.cpp",
    "CharacterSet.cpp",
    "CreateBarcode.cpp",
    "Content.cpp",
    "ECI.cpp",
    "Error.cpp",
    "GTIN.cpp",
    "JSON.cpp",
    "ReadBarcode.cpp",
    "ReedSolomon.cpp",
    "Utf.cpp",
    "WriteBarcode.cpp",
    "ZXingCpp.cpp",
    "ZXingC.cpp",
    // COMMON_FILES 里 ZXING_READERS 才有的
    "BitArray.cpp",
    "HRI.cpp",
    "BinaryBitmap.cpp",
    "BitSource.cpp",
    "ConcentricFinder.cpp",
    "GlobalHistogramBinarizer.cpp",
    "GridSampler.cpp",
    "LocalGrid.cpp",
    "HybridBinarizer.cpp",
    "MultiFormatReader.cpp",
    "PerspectiveTransform.cpp",
    "ResultPoint.cpp",
    "TextDecoder.cpp",
    "WhiteRectDetector.cpp",
    // AZTEC_FILES
    "aztec/AZDecoder.cpp",
    "aztec/AZDetector.cpp",
    "aztec/AZReader.cpp",
    // DATAMATRIX_FILES
    "datamatrix/DMBitLayout.cpp",
    "datamatrix/DMVersion.cpp",
    "datamatrix/DMDataBlock.cpp",
    "datamatrix/DMDecoder.cpp",
    "datamatrix/DMDetector.cpp",
    "datamatrix/DMReader.cpp",
    // MAXICODE_FILES
    "maxicode/MCBitMatrixParser.cpp",
    "maxicode/MCDecoder.cpp",
    "maxicode/MCReader.cpp",
    // ONED_FILES
    "oned/ODUPCEANCommon.cpp",
    "oned/ODCodabarReader.cpp",
    "oned/ODCode39Reader.cpp",
    "oned/ODCode93Reader.cpp",
    "oned/ODCode128Reader.cpp",
    "oned/ODDataBarCommon.cpp",
    "oned/ODDataBarReader.cpp",
    "oned/ODDataBarExpandedBitDecoder.cpp",
    "oned/ODDataBarExpandedReader.cpp",
    "oned/ODDataBarLimitedReader.cpp",
    "oned/ODDXFilmEdgeReader.cpp",
    "oned/ODITFReader.cpp",
    "oned/ODTelepenReader.cpp",
    "oned/ODMultiUPCEANReader.cpp",
    "oned/ODReader.cpp",
    // PDF417_FILES
    "pdf417/ZXBigInteger.cpp",
    "pdf417/PDF417.cpp",
    "pdf417/PDFBarcodeValue.cpp",
    "pdf417/PDFBoundingBox.cpp",
    "pdf417/PDFCodewordDecoder.cpp",
    "pdf417/PDFDecoder.cpp",
    "pdf417/PDFDetectionResult.cpp",
    "pdf417/PDFDetectionResultColumn.cpp",
    "pdf417/PDFDetector.cpp",
    "pdf417/PDFReader.cpp",
    "pdf417/PDFScanningDecoder.cpp",
    "pdf417/MicroPDFReader.cpp",
    // QRCODE_FILES
    "qrcode/QRCodecMode.cpp",
    "qrcode/QRErrorCorrectionLevel.cpp",
    "qrcode/QRVersion.cpp",
    "qrcode/QRBitMatrixParser.cpp",
    "qrcode/QRDataBlock.cpp",
    "qrcode/QRDecoder.cpp",
    "qrcode/QRDetector.cpp",
    "qrcode/QRFormatInformation.cpp",
    "qrcode/QRReader.cpp",
];

/// `Version.h.in` 里的开关：只读、不写，不用 Zint 写条码，其余码制和 Unicode 转换全开。
/// 模板里出现这里没有的名字时脚本报错，免得升级子模块后悄悄少了一个开关。
const SWITCHES: &[(&str, bool)] = &[
    ("ZXING_READERS", true),
    ("ZXING_WRITERS", false),
    ("ZXING_ENABLE_1D", true),
    ("ZXING_ENABLE_AZTEC", true),
    ("ZXING_ENABLE_DATAMATRIX", true),
    ("ZXING_ENABLE_MAXICODE", true),
    ("ZXING_ENABLE_PDF417", true),
    ("ZXING_ENABLE_QRCODE", true),
    ("ZXING_ENABLE_UNICODE", true),
    ("ZXING_EXPERIMENTAL_API", false),
    ("ZXING_USE_ZINT", false),
];

fn main() {
    let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let core = manifest
        .join("..")
        .join("..")
        .join("third_party")
        .join("zxing-cpp")
        .join("core");
    let src = core.join("src");
    assert!(
        src.join("ZXingC.h").exists(),
        "没有 ZXing-C++ 的源码（{}）：先运行 git submodule update --init third_party/zxing-cpp",
        src.display()
    );
    let out = PathBuf::from(env::var("OUT_DIR").unwrap_or_else(|_| panic!("cargo 没有给 OUT_DIR")));
    write_version_header(&core, &out);

    let msvc = env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc");

    let mut build = cc::Build::new();
    build
        .cpp(true)
        .std("c++20")
        .include(&src)
        .include(&out)
        .define("ZXING_INTERNAL", None)
        .define("ZXING_C_API", None)
        // 和 ZXing 自己的发布构建一样关掉 assert：调试构建里 assert 失败会直接结束引擎进程
        .define("NDEBUG", None)
        // 调试构建里不优化的 ZXing 要慢一个数量级（模板多、逐像素的循环多），整页扫描的测试跑不动，
        // 所以不跟着 cargo 的优化级别走
        .opt_level(2)
        // 第三方代码，不看它的警告
        .warnings(false);
    if msvc {
        build
            .define("_SCL_SECURE_NO_WARNINGS", None)
            .define("_CRT_SECURE_NO_WARNINGS", None)
            .define("_CRT_NONSTDC_NO_WARNINGS", None)
            .define("NOMINMAX", None)
            .flag("/utf-8");
    }
    for source in SOURCES {
        build.file(src.join(source));
    }
    build.compile("zxing");

    // Unicode 转换用的 libzueci 是 C 代码。读码用不到“转成 ECI”的那一半，CMakeLists 里在只读时也是这样关的
    let mut zueci = cc::Build::new();
    zueci
        .include(src.join("libzueci"))
        .define("ZUECI_EMBED_NO_TO_ECI", None)
        .define("NDEBUG", None)
        .opt_level(2)
        .warnings(false)
        .file(src.join("libzueci").join("zueci.c"));
    if msvc {
        zueci.define("_CRT_SECURE_NO_WARNINGS", None);
    }
    zueci.compile("zxing_zueci");

    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed={}", core.join("src").display());
    println!(
        "cargo:rerun-if-changed={}",
        core.join("CMakeLists.txt").display()
    );
    println!(
        "cargo:rerun-if-changed={}",
        core.join("Version.h.in").display()
    );
}

/// 按 `Version.h.in` 生成 `Version.h`：`#cmakedefine` 按 [`SWITCHES`] 开关，`@变量@` 换成版本号。
fn write_version_header(core: &Path, out: &Path) {
    let read = |name: &str| {
        let path = core.join(name);
        fs::read_to_string(&path)
            .unwrap_or_else(|error| panic!("读不到 {}：{error}", path.display()))
    };
    let cmake = read("CMakeLists.txt");
    let version = quoted_after(&cmake, "project (ZXing VERSION ")
        .unwrap_or_else(|| panic!("CMakeLists.txt 里找不到 project (ZXing VERSION \"…\")"));
    let suffix = quoted_after(&cmake, "set (ZXING_VERSION_SUFFIX ")
        .unwrap_or_else(|| panic!("CMakeLists.txt 里找不到 set (ZXING_VERSION_SUFFIX \"…\")"));
    let mut numbers = version.split('.');
    let mut number = |name: &str| {
        numbers
            .next()
            .unwrap_or_else(|| panic!("版本号 {version} 里缺 {name}"))
            .to_owned()
    };
    let variables = [
        ("PROJECT_VERSION_MAJOR", number("主版本")),
        ("PROJECT_VERSION_MINOR", number("次版本")),
        ("PROJECT_VERSION_PATCH", number("补丁版本")),
        ("ZXING_VERSION_SUFFIX", suffix),
    ];

    let template = read("Version.h.in");
    let switch = |name: &str| {
        SWITCHES
            .iter()
            .find(|(known, _)| *known == name)
            .map(|(_, on)| *on)
            .unwrap_or_else(|| {
                panic!(
                    "Version.h.in 里有 build.rs 不认识的开关 {name}：升级 ZXing 后要对一遍 SWITCHES"
                )
            })
    };
    let mut header = String::new();
    for line in template.lines() {
        if let Some(name) = line.strip_prefix("#cmakedefine01 ") {
            let name = name.trim();
            header.push_str(&format!("#define {name} {}\n", u8::from(switch(name))));
        } else if let Some(name) = line.strip_prefix("#cmakedefine ") {
            let name = name.trim();
            if switch(name) {
                header.push_str(&format!("#define {name}\n"));
            } else {
                header.push_str(&format!("/* #undef {name} */\n"));
            }
        } else {
            let mut line = line.to_owned();
            for (name, value) in &variables {
                line = line.replace(&format!("@{name}@"), value);
            }
            assert!(
                !line.contains('@'),
                "Version.h.in 里有 build.rs 不认识的变量：{line}"
            );
            header.push_str(&line);
            header.push('\n');
        }
    }
    let target = out.join("Version.h");
    fs::write(&target, header)
        .unwrap_or_else(|error| panic!("写不了 {}：{error}", target.display()));
}

/// 在 `text` 里找以 `prefix` 开头的一行，取它后面紧跟着的双引号里的内容。
fn quoted_after(text: &str, prefix: &str) -> Option<String> {
    text.lines().find_map(|line| {
        let rest = line.trim().strip_prefix(prefix)?.strip_prefix('"')?;
        Some(rest.split('"').next()?.to_owned())
    })
}
