# third_party

C/C++ 依赖，按《工程规范》第 1、6 节组织。

| 目录 | 内容 | 状态 |
|---|---|---|
| `pdfium-prebuilt/` | 默认链接的 PDFium：我们自己的修补版（`magpdf-pdfium` 的 `mag/main`，上游 `chromium/8138` 加 14 个补丁），由 `scripts/fetch-pdfium-prebuilt.ps1` 从 `magpdf-pdfium` 的 Release（`v159.0.8138.0-mag.3`）拉取，装本地构建用 `-From <构建出的 dist>`，不入库；目录里的 `SOURCE.txt` 记着风味、来源和 DLL 的 SHA-256 | 默认链接；往返、保真基线（V02、V14）和引擎测试都用它 |
| `pdfium-prebuilt-stock/` | pdfium-binaries 发布的原版 PDFium（`chromium/8138`），`pwsh scripts/fetch-pdfium-prebuilt.ps1 -Flavor stock` 拉取，不入库 | 只给原版和修补版对比的实验用（`engine/magpdf-content/tools/run-experiments.ps1`），不参与构建 |
| `pdfium/` | 自家 PDFium 分支 `magpdf-pdfium` 的构建脚本、参数、补丁与 CI 草案（见其 README）；分支暂以 `patches/pdfium/` 重放，远程仓库建立后改挂子模块 | V01 已建立脚本与 `mag/main`（`[mag-local]` 共享库构建）；远程仓库 2026-11-17 已建（`jackwang0009/magpdf-pdfium`），流水线已跑通，子模块待接 |
| `zint/` | 条码生成库 Zint，子模块，锁定发布标签 `2.16.0`；`engine/zint-sys` 用 cc 编译 `backend/` 的源码（不带 PNG 输出），只用矢量输出 | P2 已接：GS1-128、Code 39、EAN-13、UPC-A、ITF-14、Data Matrix、PDF417 |
| `zxing-cpp/` | 条码识别库 ZXing-C++，子模块，锁定发布标签 `v3.2.2`；`engine/zxing-sys` 用 cc 编译 `core/src` 里读码的源码（不带生成条码的部分和 libzint），只用 C API（`ZXingC.h`），`Version.h` 在构建时按 `core/Version.h.in` 生成；只链接进引擎进程，主进程不链接 | P2 已接：打印前的条码检查 |

`pdfium-sys` 默认链接 `pdfium-prebuilt/`（修补版）；要改用别处的构建（本地构建的分支产物、`pdfium-prebuilt-stock/` 里的原版），设置环境变量
`PDFIUM_PREBUILT_DIR` 指向包含 `bin/pdfium.dll`、`lib/pdfium.dll.lib`、`include/` 与 `VERSION` 的目录。
