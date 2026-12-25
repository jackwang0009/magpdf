# third_party/pdfium：MagPDF 的 PDFium 分支与构建脚本

PDFium 分支本身在 `magpdf-pdfium` 仓库（分支 `mag/main`），挂在这个目录下的子模块 `src/` 上；**克隆主仓库时默认不取它**，
`src/` 是个空目录。这里放构建它所需的脚本、参数、补丁与流水线文件。
`pdfium-sys` 默认链接 `third_party/pdfium-prebuilt/`，里面是这个分支的预编译产物（2026-12-15 起默认就是修补版，不再是 pdfium-binaries 原版）：
`scripts/fetch-pdfium-prebuilt.ps1` 默认从 `magpdf-pdfium` 的 Release（`v159.0.8138.0-mag.3`，2026-12-25 发布）取；
引擎组用这里的脚本构建出产物之后，用 `pwsh scripts/fetch-pdfium-prebuilt.ps1 -From <out>/dist` 装进去（或者把 `PDFIUM_PREBUILT_DIR`
指向 `<out>/dist`，不用装），Rust 侧零改动（V01 报告：`docs/p0/V01-原生构建与预编译库.md`）。pdfium-binaries 的原版用 `-Flavor stock`
装到 `third_party/pdfium-prebuilt-stock/`，只给两种 PDFium 对比的实验用。

```
third_party/pdfium/
├── src/                   子模块：magpdf-pdfium 的 mag/main（默认不取；要用时 git -c core.autocrlf=false submodule update --init third_party/pdfium/src）
├── sync.ps1               同步：depot_tools、.gclient、PDFium、DEPS；整理 upstream / mag/main 分支（用子模块时不动分支）
├── build.ps1              gn gen + ninja，产出与 pdfium-binaries 布局一致的 dist/
├── apply-patches.ps1      把 patches/<子仓库>/ 下的补丁打到 DEPS 子仓库（幂等）
├── upstream-branch.txt    当前跟踪的上游稳定分支（chromium/8138）
├── args/release.gn        Release 构建参数模板（带 PDB）
├── args/debug.gn          Debug 构建参数模板
├── patches/pdfium/        mag/main 相对 upstream 的提交（git format-patch），和子模块里的是同一批，留到首个 tag 发布为止
├── patches/build/         对 DEPS 子仓库 build/（Chromium 构建系统）的本地补丁
└── ci/build-pdfium.yml    magpdf-pdfium 仓库的 GitHub Actions 流水线（那边 .github/workflows/ 里的是同一份）
```

## 1. 分支约定（《工程规范》§6）

| 分支 | 内容 | 规则 |
|---|---|---|
| `upstream` | 严格等于上游 `origin/chromium/NNNN`（`upstream-branch.txt`，现为 `chromium/8138`，即 PDFium 159.0.8138.0） | 只读镜像，不在上面提交 |
| `mag/main` | `upstream` + 我们的提交 | 每个修复/扩展一个独立提交，前缀 `[upstream-candidate]` / `[mag-ext]` / `[mag-local]`；上游 clang-format 风格 |

`chromium/8138`～`chromium/8141` 四个上游分支头指向同一个提交（`5f092b5299`），`build.ps1` 推导版本号时优先采用 `upstream-branch.txt` 里钉住的分支号。

当前 `upstream..mag/main` 有 18 个提交（`mag/main` @ `c78e58a079`）：改 PDFium 的 16 个，导出成 `patches/pdfium/` 下的 14 个补丁
（颜色空间那一项在分支上是三个提交，导出时并成了 0004 一个补丁），另外 2 个只动流水线文件（`636cfe4701`、`d063decaf0`，在 0012 和 0013 之间），
没有导出。补丁按顺序打完得到的树，和 `mag/main` 只差 `.github/workflows/build-pdfium.yml`：

```
0001  9503125169  [mag-local] build: 以共享库形式构建 pdfium.dll
0002  0868e1776e  [upstream-candidate] Write Tc and Tw when generating content streams
0003  8f29c14dac  [upstream-candidate] Do not leave open q/BT blocks for Type3 text
0004  9b56281ffd  [upstream-candidate] Track the color space and raw components of colors
      e2baa2a628  [upstream-candidate] Expose the base color space and fix the stroke color space name
      1f9ba1c187  [upstream-candidate] Write colors in their own color space
0005  8477545cb9  [upstream-candidate] Preserve text clip modes (Tr 4-7) across content rewrite
0006  9c541c2ca4  [upstream-candidate] Update embedder test expectations for device colors
0007  d4f688cbf8  [upstream-candidate] Write inline images back as inline images
0008  24e188eec7  [upstream-candidate] Write shading objects back
0009  7003f65f86  [upstream-candidate] Write the graphics state parameter dictionaries back
0010  0b8cb812a0  [upstream-candidate] Keep the rendering intent set by the ri operator
0011  b29afa5e97  [upstream-candidate] Do not leak graphics state inside a text clip group
0012  6537e3b998  [upstream-candidate] Write a text with the font resource it was parsed with
0013  3dba322599  [upstream-candidate] Keep the order of objects that are put back on a page
0014  c78e58a079  [upstream-candidate] Update the CTMs when content streams are deleted
```

0002–0012 是 P0 的 V03 三轮对内容流生成器的修复，每个都带单元测试；做法、测量和各自能不能提交上游，见
`docs/p0/V03-修复内容流生成器（第一轮）.md`（第三轮在第 11 节）。都还没有提交上游（要先签 Google 的企业贡献者许可协议）。

0013、0014 是 2026-12-25 加的，修页面有几条内容流时的两处错误（开着的页看着对，存出来的不对）：

- 0013：摘下来的对象记着原来那条流的序号，流空了被删掉以后序号就过时了。几个对象一起删掉再撤销，先后会乱；再改其中一个，原来的位置上还会多画一份；
  跨内容流调层级写不下来。现在插回时核对：序号在上下两个对象的流之间、那条流也还在，就留着；不然归到上面那个对象的流，它已经在最上面就在最后新开一条。
- 0014：删掉空流以后，后面每条流末尾的变换矩阵没有跟着改序号。前面有一条流留下没还原的缩放时，再改后面的对象，大小位置会错。

引擎这边的回归测试在 `engine/magpdf-engine/src/edit/streams/tests/order.rs`（换回 `mag.2` 的 DLL，五个都不过）。

在 `c78e58a079` 上，`pdfium_unittests` 1175 个用例里有 3 个本机环境造成的失败，`pdfium_embeddertests` 904 个里有 1 个，都不是这些补丁带来的
（清单在 `known-test-failures.txt`）。
主仓库默认链接的是修补版预编译库（2026-12-15 定的，《P0 复盘材料》C2）：Release 发布之前，按第 3 节构建，再用
`pwsh scripts/fetch-pdfium-prebuilt.ps1 -From <out>/dist` 装进 `third_party/pdfium-prebuilt/`，或者把 `PDFIUM_PREBUILT_DIR` 指向产物目录。

0001 新增 gn 参数 `pdf_is_shared_lib`（`pdfium.gni`），为真时 `pdfium` 目标用 `shared_library` 而不是 `component`，
并通过 `pdfium_public_config` 定义 `FPDF_SHARED_LIBRARY`，让 `public/fpdfview.h` 里的 `FPDF_EXPORT` 在非 component 构建下
也展开成 `dllexport` / `dllimport`。只改了 3 个文件、28 行，上游逻辑在默认值下完全不变。导出表与 pdfium-binaries 完全一致（471 个符号）。

### 远程仓库建好之后

`magpdf-pdfium` 仓库 2026-11-17 建好了：<https://github.com/jackwang0009/magpdf-pdfium>（公开，默认分支 `mag/main`）。
下面四步做了第 1、3、4 步；`patches/pdfium/*.patch` 还留着，和子模块指的是同一批提交：

1. （已做）推送 `upstream`（`5f092b5299`）与 `mag/main`（`6537e3b998`）。当时是直接推到仓库地址，本地检出没有加远程；
   以后要常推，再 `git remote add magpdf <url>`。本地工作树里没提交的 Type3 改动没有推。
2. 之后同步用 `sync.ps1 -MagRemote <url>`；`patches/pdfium/` 退役（保留到首个 tag 发布为止，作为可追溯记录）。
3. （已做）把 `ci/build-pdfium.yml` 原样放进该仓库的 `.github/workflows/`（`mag/main` 上的 `[mag-local]` 提交 `636cfe4701`，
   用 GitHub 接口加的，本地检出里没有这个提交）。两边要保持一致。第一次运行无缓存 11 分 43 秒（V01 报告 4.5）。
4. （已做）在主仓库挂成子模块 `third_party/pdfium/src`，记的是远程 `mag/main` 的 `c78e58a079`（`mag.3`；原来是 `636cfe4701`）。子模块只含 PDFium 本体，
   DEPS 子仓库依然由 gclient 管理，所以 `.gclient` 放在子模块的父目录，也就是这个目录（已经在主仓库的 `.gitignore` 里）。
   - 克隆主仓库默认不取子模块，CI 也不取，都不受影响。要从子模块构建：
     `git -c core.autocrlf=false submodule update --init third_party/pdfium/src`（`.gitmodules` 里写了浅克隆，只取那一个提交；带 `-c core.autocrlf=false` 防止全局开着 `core.autocrlf` 的机器把测试 PDF 检出成 CRLF）。
   - 取下来之后，`sync.ps1`、`build.ps1` 不给目录时用的就是它（先后顺序见第 3 节）。`sync.ps1` 在子模块上不整理分支，
     停在哪个提交由主仓库记着，只拉 DEPS、打补丁。
   - 要在子模块里改 PDFium（提交、变基），先 `git -C third_party/pdfium/src fetch --unshallow` 把历史取全；
     改完推到 `magpdf-pdfium`，再在主仓库提交子模块的新位置。
   - 开发机上原来的检出 `D:\pdfium-src\pdfium` 照常能用：子模块没取下来时，脚本的默认目录还是它。

## 2. 环境要求（Windows x64）

| 项 | 要求 | 说明 |
|---|---|---|
| **git `core.autocrlf`** | **必须为 `false`** | PDFium 没有把 `testing/resources/*.pdf` 标成 binary，autocrlf 会把约 270 个测试 PDF 改成 CRLF（本机 346 个里有 276 个），`pdfium_unittests` 和往返基线因此不可比。克隆前 `git config --global core.autocrlf false`；已坏掉的检出用 `git -C pdfium -c core.autocrlf=false checkout -- testing/resources` 恢复。取样一律用 `git cat-file blob` 或 `git archive` 取原始字节（《工程规范》第 1 节、V01 报告 5、V02 报告 4.2） |
| Visual Studio 2022 Build Tools | MSVC v143（已验证 14.44.35207）、Windows 11 SDK（已验证 10.0.26100） | 不需要完整 VS，也不需要 SDK 的 "Debugging Tools"（见 `patches/build/`） |
| depot_tools | `D:\depot_tools`（`sync.ps1` 没有就克隆） | 只用 `gclient`；gn / ninja / clang / python 都由 DEPS 带来，不用系统里的 |
| 磁盘 | 源码 + 依赖约 3.4 GB（全历史检出，含 .git 460 MB；已排除用不到的 rust-toolchain 2.8 GB），`out/Release` 约 330–370 MB | |
| 网络 | 首次同步要能访问 `*.googlesource.com`、`chrome-infra-packages.appspot.com`、`storage.googleapis.com` | `sync.ps1 -Proxy http://127.0.0.1:7897` 或先设 `HTTPS_PROXY`；构建本身离线即可 |
| 主仓库 `.gitattributes` | 需要 `*.patch text eol=lf` | 否则 `patches/` 下的补丁在 Windows 上被检出成 CRLF，`git apply` 失败；`apply-patches.ps1` 会先规范成 LF 兜底（《工程规范》第 1 节） |

必须的环境变量由脚本自行设置：`DEPOT_TOOLS_WIN_TOOLCHAIN=0`（不拉 Google 内部工具链包）、`GYP_MSVS_OVERRIDE_PATH` / `vs2022_install`
（Build Tools 目录）、`WINDOWSSDKDIR`、`WINDOWS_SDK_VERSION`（见第 5 节）。脚本不依赖 vcvars，可在任意 PowerShell 里运行。

## 3. 构建步骤

```powershell
# 1. 同步（首次约 10–20 分钟视网络而定；之后增量很快）
pwsh third_party/pdfium/sync.ps1 -Proxy http://127.0.0.1:7897 -NoHistory -Jobs 8
#    结果：D:\pdfium-src\.gclient，D:\pdfium-src\pdfium 在 mag/main

# 2. 构建 Release（pdfium.dll + pdfium_test + pdfium_unittests），整理 dist/
pwsh third_party/pdfium/build.ps1 -Source D:\pdfium-src\pdfium -Jobs 12
#    结果：D:\pdfium-src\pdfium\out\Release\dist

# 3. 让 Rust 工作区用它
$env:PDFIUM_PREBUILT_DIR = 'D:\pdfium-src\pdfium\out\Release\dist'
cargo test --workspace
```

从子模块构建是同样三步，目录不用给：

```powershell
git -c core.autocrlf=false submodule update --init third_party/pdfium/src   # 只做一次
git -C third_party/pdfium/src config core.autocrlf false
pwsh third_party/pdfium/sync.ps1 -Proxy http://127.0.0.1:7897 -NoHistory -Jobs 8   # 结果：third_party\pdfium\.gclient，DEPS 在 third_party\pdfium\src 里
pwsh third_party/pdfium/build.ps1 -Jobs 12                                  # 结果：third_party\pdfium\src\out\Release\dist
```

两个脚本不给目录时按这个顺序找：环境变量（`sync.ps1` 是 `PDFIUM_ROOT`，`build.ps1` 是 `PDFIUM_SRC`）；
子模块（`sync.ps1` 看它取下来没有，`build.ps1` 看它同步过没有）；都没有就是 `D:\pdfium-src`。

`build.ps1` 常用参数：`-Config Debug`、`-Out <目录>`、`-Targets pdfium`（只编库）、`-Clean`（先 `gn clean`）、
`-ExtraArgs 'symbol_level = 2'`、`-Version 159.0.8138.0`（离线或分支号推不出来时手工指定）、`-NoDist`。
多个人或多个 agent 共用一台机器时请用 `-Jobs` 限制并行度。

`dist/` 布局与 pdfium-binaries 完全相同（`include/` 逐字节一致，另多出 `bin/pdfium.dll.pdb` 与 `BUILD-INFO.txt`）：

```
dist/bin/pdfium.dll  bin/pdfium.dll.pdb  lib/pdfium.dll.lib  include/*.h  include/cpp/*.h
dist/VERSION  args.gn  LICENSE  licenses/*  PDFiumConfig.cmake  BUILD-INFO.txt
```

`VERSION` 的格式沿用 pdfium-binaries：`MAJOR`=Chromium 里程碑（在线查 `chromium/src` 的 `refs/branch-heads/NNNN/chrome/VERSION`，
离线时用脚本内置对照表，查不到就写 0 并警告）、`BUILD`=分支号、`MINOR`/`PATCH`=0。
`licenses/` 按 ninja 依赖图收集实际链进 `pdfium.dll` 的第三方组件许可（pdfium-binaries 是写死的列表，
它多了没链进去的 libpng、simdutf，少了实际链进去的 brotli、libc++、libyuv）。

发布给其他组的预编译包命名为 `pdfium-win-x64-<MAJOR.MINOR.BUILD.PATCH>.zip`，在 `magpdf-pdfium` 仓库打 `v*` 标签发 Release；
`scripts/fetch-pdfium-prebuilt.ps1` 的 `-Flavor mag|stock` 在分支预编译库（默认）与原版之间切换（《工程规范》第 7 节、V01 报告 8.5）：
`mag` 从 `https://github.com/jackwang0009/magpdf-pdfium/releases/download/<标签>/pdfium-win-x64-<版本>.zip` 取（标签现在写的是
`v159.0.8138.0-mag.3`），装到 `third_party/pdfium-prebuilt/`；`stock` 取 pdfium-binaries 的 `chromium/8138`，装到
`third_party/pdfium-prebuilt-stock/`；`-From <dist 目录或 zip>` 装本地构建，不下载、不查校验和，打印 DLL 的 SHA-256。
装好的目录里有 `SOURCE.txt`（风味、来源、DLL 的 SHA-256），脚本靠它判断装没装好（两种的 `VERSION` 一样，分不出来）。

2026-12-21 打标签 `v159.0.8138.0-mag.2` 发了第一个 Release（流水线在 GitHub 上从源码构建，附件 `pdfium-win-x64-159.0.8138.0.zip`），zip 的 SHA-256 填进了脚本的 `$MagSha256`。（2026-12-18 先打的 `v159.0.8138.0-mag.1` 构建和测试都过了，但流水线的令牌只读，建不了 Release；流水线加上 `permissions: contents: write` 之后在新提交上打了 `mag.2`，PDFium 代码没有变，`mag.1` 下面没有 Release。）2026-12-25 打 `v159.0.8138.0-mag.3` 发了第二个，多了 0013、0014 两个补丁。以后发新版照这几步做：

1. 在 `magpdf-pdfium` 打标签发 Release，确认附件名是 `pdfium-win-x64-159.0.8138.0.zip`（标签和脚本里的 `$MagTag` 要一致）。
2. 对下载下来的 zip 算 SHA-256（`Get-FileHash <zip> -Algorithm SHA256`），填进脚本的 `$MagSha256`；标签变了同时改 `$MagTag`。
3. 在干净的检出里真跑一遍 `pwsh scripts/fetch-pdfium-prebuilt.ps1`（Windows PowerShell 5.1 和 pwsh 7 各一次），再跑一遍确认第二次跳过。
4. 用下载的 DLL 重跑 `cargo test --workspace` 和每晚往返测试（和 `tests/baselines/` 比，没有退步），确认流水线上的 PDFium 和基线是同一个构建（`pdfium_dll_sha256`）。
5. 文档里写着标签、版本的地方跟着改（`README.md`、`third_party/README.md`、本文、《工程规范》第 7 节、`tests/baselines/README.md`）。

## 4. 耗时与体积（Ryzen 7 9800X3D 16 线程 / NVMe，`-Jobs 12`，另有 5 个 agent 在同时编译）

| 项 | 数值 |
|---|---|
| gn gen | 2.7–2.9 s（684 targets） |
| 全新构建 pdfium + pdfium_test + pdfium_unittests | 1494 步，**1 分 41–45 秒** 墙上时间，累计 CPU 约 20 分钟 |
| `build.ps1 -Clean` 端到端（含 dist 整理） | 2 分 11 秒 |
| 增量：改一个 .cpp 重链 pdfium.dll | 1.8 s；无改动 0.08 s |
| pdfium_unittests | 1158 个用例 1.5 s（本机 4 个环境相关失败，见 V01 报告） |
| pdfium.dll / .pdb / .lib | 7.46 MB / 32.80 MB（symbol_level=1）/ 0.11 MB；dist 合计 40.9 MB |
| out/Release | 约 330–370 MB |
| Debug（只建 pdfium 目标） | 1251 步，1 分 09 秒；pdfium.dll 23.8 MB、PDB 114 MB |

## 5. 常见错误

| 现象 | 原因 | 处理 |
|---|---|---|
| `gn gen`：`No supported Visual Studio can be found` | `build/vs_toolchain.py` 只认 `vs2022_install` 环境变量，不认 `GYP_MSVS_VERSION` | `build.ps1` 自动设置；手工构建请 `$env:vs2022_install = 'D:\BuildTools'` |
| `gn gen`：`...\Windows Kits\10\Include\10.0.28000.0 ... does not exist` | Chromium `build/` 把 SDK 版本写死为 10.0.28000.0（Win11 预览 SDK） | `patches/build/0001-...patch` 改为可用 `WINDOWS_SDK_VERSION` 覆盖，脚本默认取本机最新 SDK |
| `gn gen`：找不到 `dbghelp.dll` / "Debugging Tools for Windows" | Chromium 要复制 SDK Debuggers 里的 dbghelp.dll，Build Tools 默认不装这个 SDK 组件 | 同一补丁：未安装时跳过（PDFium 不用它） |
| 编译 `fileapi.h`：`FILE_INFO_BY_HANDLE_CLASS` 未定义 | `NTDDI_VERSION=NTDDI_WIN11_BR` 只在 SDK 28000+ 存在 | 同一补丁：改为 `NTDDI_WIN11_GE`（26100 SDK） |
| ninja 报 siso / reclient / `use_remoteexec` 相关错误 | PDFium `.gn` 默认 `use_siso = true` | `args/*.gn` 已设 `use_siso = false`、`use_remoteexec = false`，不要用 autoninja |
| `gclient sync`：`cipd ensure` 失败、`Failed to fetch ... gn` | 代理只建立了 CONNECT 隧道但 TLS 握手失败 | 换可用代理后重跑 `sync.ps1`；git 依赖和 CIPD/hooks 是分开的，前者成功后 gn/clang 若已存在仍可构建 |
| `testing/resources/*.pdf` 被 PDFium 自己的测试判为损坏 | 全局 `core.autocrlf=true` 把没有 `.gitattributes` 保护、被判为文本的 PDF 改成 CRLF（本机 347 个里有 292 个） | 克隆前 `git config --global core.autocrlf false`，或 `git -C pdfium -c core.autocrlf=false checkout -- testing/resources`；取样请用 `git cat-file blob` |
| `pdfium_unittests` 的 `WideString.ToDefANSI/FromDefANSI` 失败 | 系统代码页 936（GBK）而非 1252 | 环境相关，CI（en-US）不会出现 |
| `apply-patches: ... 既不能应用也不是已应用状态` | DEPS 滚动后 `build/` 变了 | 手工在 `build/` 里改好，`git -C build diff > patches/build/0001-*.patch` 更新补丁 |

## 6. 同步上游（每季度，《工程规范》§6）

1. 改 `upstream-branch.txt` 为新的 `chromium/NNNN`；`sync.ps1` 会把 `upstream` 指过去。
2. `git -C D:\pdfium-src\pdfium rebase upstream mag/main`，逐个解决冲突，保持每个提交独立。
3. `gclient sync` 后检查 `patches/build/` 是否还能应用（`apply-patches.ps1 -Check`）。
4. `build.ps1 -Clean`，跑 `pdfium_unittests`、`cargo test --workspace`（指向新 dist）、V02 全量往返测试一周无退步，再更新主仓库子模块与 `scripts/fetch-pdfium-prebuilt.ps1` 的版本（标签、zip 名、SHA-256，原版的下载地址和 SHA-256 也要跟着升）。
5. 重新导出 `patches/pdfium/`（`git format-patch upstream..mag/main -o third_party/pdfium/patches/pdfium/`，先清空旧文件）——远程仓库建立后此步省略。
