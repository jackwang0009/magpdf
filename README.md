# MagPDF

面向货代单证的对象级 PDF 编辑器。技术方案与配套文档见 [`docs/`](docs/)，入口是 [`docs/方案.md`](docs/方案.md)。
当前阶段：P0 技术验证（[`docs/P0技术验证计划.md`](docs/P0技术验证计划.md)）。

## 目录

按方案第 12 节组织：

```
apps/desktop/          Tauri 2 主进程（Rust，src-tauri）+ 界面入口（React 19 + Vite）+ 界面端到端测试（e2e）
packages/ui            通用界面控件
packages/editor        画布、工具状态机、选择与变换、快捷键、工作区
packages/protocol      界面与引擎之间的命令和数据类型（由 Rust 生成，cargo test -p magpdf-ipc 时更新）
engine/pdfium-sys      PDFium 与 MAG_* 扩展的 Rust 绑定（unsafe 只允许出现在这里，以及 magpdf-ipc 和主进程里调用 Windows 接口的模块）
engine/magpdf-engine   引擎服务：命令与撤销、保真校验、命中测试、渲染调度、保存与恢复
engine/magpdf-engine-proc  引擎进程 magpdf-engine：管道通信、PDFium 专用线程、共享内存瓦片
engine/magpdf-ipc      主进程与引擎之间的帧格式、消息和共享内存
engine/magpdf-content  自研内容流读写层原型（P0 的 V17）
engine/magpdf-text     文字块识别、排版、字体匹配、子集化
engine/magpdf-components  组件、条码、校验位、批量生成、打印
engine/magpdf-scan     OCR、版面分析、样式估计、背景修补
engine/magpdf-cli      命令行：往返测试、保真校验、批量比对（CI 用）
third_party/           PDFium 分支、Zint、ZXing-C++（子模块）与预编译库
tests/corpus           测试文件库（按来源分类）和比对工具；tests/baselines 比对基线（往返测试存每页的判定和数值，不存图）
tests/perf             GPU 加速评估的测量脚本（P0 的 V10）；tests/prototypes 只在开发机上跑的算法原型（P0 的 V11 背景修补）
scripts/               取 PDFium 预编译库、取公开测试集、每晚往返测试的入口
models/  assets/       模型清单与下载脚本；内置素材与模板
```

## 开发环境（Windows x64）

| 工具 | 版本 | 说明 |
|---|---|---|
| Visual Studio Build Tools 2022 | C++ 桌面工作负载、Windows 11 SDK、Clang | Rust msvc 目标与 PDFium 都需要 |
| Rust | `rust-toolchain.toml` 固定版本 | `rustup` 安装 |
| Node.js / pnpm | Node ≥ 22，pnpm 见 `package.json` 的 `packageManager` | |
| PDFium 预编译库 | `scripts/fetch-pdfium-prebuilt.ps1` | 默认是我们自己的修补版（`magpdf-pdfium` 的 `mag/main`）；只有引擎组需要从源码构建 PDFium（方案 12） |

```powershell
# 拉取 PDFium 预编译库（修补版，magpdf-pdfium 的 Release）到 third_party/pdfium-prebuilt；
# 引擎组装自己构建的 dist 目录（或同样布局的 zip）用 -From，做法见 third_party/pdfium/README.md
pwsh scripts/fetch-pdfium-prebuilt.ps1
pwsh scripts/fetch-pdfium-prebuilt.ps1 -From <构建出的 dist 目录>
pwsh scripts/fetch-pdfium-prebuilt.ps1 -Flavor stock   # pdfium-binaries 的原版，装到 third_party/pdfium-prebuilt-stock，只给对比实验用
cargo test --workspace                   # 引擎
cargo run -p magpdf-cli -- info 某文件.pdf
cargo run -p magpdf-cli -- fidelity 某文件.pdf   # 逐页报告能不能修改原有对象；不能的页只能叠加内容（方案 2.3）
pnpm install && pnpm test && pnpm dev    # 界面，浏览器打开 http://localhost:1420（没有引擎，显示的是模拟文档）
```

桌面程序（界面接着真实的引擎）：

```powershell
pnpm dev                                    # 界面的开发服务器，留着别关
cargo build -p magpdf-engine-proc           # 另开一个终端。引擎要和主进程在同一个目录（target\debug）
cargo run -p magpdf-desktop -- 某文件.pdf   # 不给文件就用「文件 → 打开」

# 发布版（界面打进可执行文件）和界面端到端冒烟测试
pnpm --filter @magpdf/desktop build
cargo build --release -p magpdf-engine-proc
cargo build --release -p magpdf-desktop --features tauri/custom-protocol
pnpm --filter @magpdf/desktop e2e

# 性能测量用的页面（5000 个对象的 A4 页和图纸、300 页的报表、300 dpi 整页“扫描件”等）生成到 tests/out/perf。
# 在它们上面量拖动的帧间隔：见 docs/p0/V04-分层渲染与拖动预览原型.md 第 3.1 节
python -m pip install -r tests/requirements-test.txt
python tests/corpus/perf/generate.py
# 引擎一侧各步各花多久（加载页面、渲染瓦片、列对象、保真校验、挪一个对象），要用发布版
cargo run --release -p magpdf-cli -- perf tests/out/perf/drawing-5000-objects.pdf
# 界面一侧：首屏、平移缩放、悬停点选、修改到重画完（发布版程序），环境变量见 apps/desktop/e2e/perf.mjs 开头；
# 结果怎么读见 docs/p0/V05-渲染与编辑性能.md
pnpm --filter @magpdf/desktop perf
```

Windows 安装包（NSIS，装给当前用户，不要管理员权限；Windows PowerShell 5.1 就能跑）。要先有 `third_party/pdfium-prebuilt`（修补版，
`SOURCE.txt` 里是 `flavor=mag`）和 `models/` 里的默认识别模型（`models/fetch-models.ps1`）：

```powershell
# 检查前提 → 编界面、引擎、桌面程序 → 生成 THIRD-PARTY-NOTICES.txt 和 user-manual.html → 把要装的文件摆进 target\installer\staging\ → 打 NSIS 包。
# 输出 target\installer\MagPDF-<版本>-setup.exe，最后打印大小、SHA-256 和每个装进去的文件的大小。约 2–3 分钟；
# 第一次要联网，Tauri 会把 NSIS 下载到 %LOCALAPPDATA%\tauri\NSIS。没有签名时会警告（SmartScreen 会拦未签名的安装包）。
powershell -ExecutionPolicy Bypass -File scripts\build-installer.ps1
# 只检查许可、不写文件（依赖许可必须在 deny.toml 的白名单里）：
node scripts/generate-notices.mjs --check
```

流程、签名和没做的部分见 [`docs/发布手册.md`](docs/发布手册.md)；第三方许可声明怎么生成见 [`docs/开源许可与合规清单.md`](docs/开源许可与合规清单.md)。
`apps/desktop/e2e/installer.mjs` 会真的装、用、覆盖装、卸载一遍，**只能在干净的虚拟机或测试账户里跑**（开头有说明，不带 `--really-install` 什么都不做）。

代码检查：`cargo fmt --all --check`、`cargo clippy --workspace --all-targets -- -D warnings`、`cargo deny check`、
`pnpm lint`、`pnpm format:check`、`pnpm typecheck`。CI 对 PR 跑同样的检查（`.github/workflows/ci.yml`）。

## 规范

分支、提交、评审、编码规范、依赖白名单、完成的定义见 [`docs/工程规范.md`](docs/工程规范.md)。
修改协议、文件格式、组件参数时，先改对应文档并评审，再改代码。
