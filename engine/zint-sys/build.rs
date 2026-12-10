//! 把 `third_party/zint/backend` 编成静态库，连同 `src/shim.c` 一起链接。
//!
//! 只用 Zint 的条码库（BSD-3），不碰它 GPL 许可的图形界面和命令行（《开源许可与合规清单》）。不带 PNG 输出，
//! 不接 GS1 Syntax Engine（GS1 数据用 Zint 自带的检查）。源文件清单照 `backend/CMakeLists.txt`。

use std::env;
use std::path::PathBuf;

const SOURCES: &[&str] = &[
    // zint_COMMON_SRCS
    "common.c",
    "eci.c",
    "filemem.c",
    "general_field.c",
    "gs1.c",
    "large.c",
    "library.c",
    "reedsol.c",
    // zint_ONEDIM_SRCS
    "2of5.c",
    "2of5inter.c",
    "2of5inter_based.c",
    "bc412.c",
    "channel.c",
    "codabar.c",
    "code.c",
    "code11.c",
    "code128.c",
    "code128_based.c",
    "dxfilmedge.c",
    "medical.c",
    "plessey.c",
    "rss.c",
    "telepen.c",
    "upcean.c",
    // zint_POSTAL_SRCS
    "auspost.c",
    "imail.c",
    "mailmark.c",
    "postal.c",
    // zint_TWODIM_SRCS
    "aztec.c",
    "codablock.c",
    "code1.c",
    "code16k.c",
    "code49.c",
    "composite.c",
    "dmatrix.c",
    "dotcode.c",
    "gridmtx.c",
    "hanxin.c",
    "maxicode.c",
    "pdf417.c",
    "qr.c",
    "ultra.c",
    // zint_OUTPUT_SRCS（不含 png.c）
    "bmp.c",
    "emf.c",
    "gif.c",
    "output.c",
    "pcx.c",
    "ps.c",
    "raster.c",
    "svg.c",
    "tif.c",
    "vector.c",
];

fn main() {
    let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let backend = manifest
        .join("..")
        .join("..")
        .join("third_party")
        .join("zint")
        .join("backend");
    assert!(
        backend.join("zint.h").exists(),
        "没有 Zint 的源码（{}）：先运行 git submodule update --init third_party/zint",
        backend.display()
    );

    let mut build = cc::Build::new();
    build
        .include(&backend)
        .define("ZINT_NO_PNG", None)
        // 和 Zint 自己的发布构建一样关掉 assert：调试构建里 assert 失败会直接结束引擎进程
        .define("NDEBUG", None)
        // 第三方代码，不看它的警告
        .warnings(false);
    if env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc") {
        build.define("_CRT_SECURE_NO_WARNINGS", None);
    }
    for source in SOURCES {
        build.file(backend.join(source));
    }
    build.file(manifest.join("src").join("shim.c"));
    build.compile("zint");

    println!("cargo:rerun-if-changed=src/shim.c");
    println!("cargo:rerun-if-changed={}", backend.display());
}
