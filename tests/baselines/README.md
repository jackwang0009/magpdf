# 比对基线

## 往返测试的基线：`roundtrip/<语料集>.json`

每晚的往返测试（`scripts/nightly-roundtrip.ps1`）跑完之后和这里的基线比，判断有没有退步。基线记的是主干上**认可的现状**：
在仓库默认的配置下（默认链接的是修补版 PDFium，2026-12-15 起），每个文件、每一页现在是什么判定。它不是目标值——修补版的生成器还写不好的页
（Type3 文字等），在基线里就是“有差异”。

| 文件 | 语料 | 来源 |
|---|---|---|
| `roundtrip/synthetic.json` | `tests/corpus/synthetic/`，61 份自制样本 | `synthetic` |
| `roundtrip/public-pdfium.json` | PDFium 的 `testing/resources`（`chromium/8138`，346 个 PDF，不入库，`scripts/fetch-public-corpus.ps1` 取） | `public/pdfium/resources`、`pixel`、`javascript`、`xfa` |
| `roundtrip/corpus.json`（还没有） | 真实样本的测试文件库 | 第一级目录名（`office-word`、`design`……） |

### 存什么

只存判定和几个数，不存图、不存耗时、不存归因线索：

- 每个文件：相对路径、来源、状态（`ok`、`load_failed`、`save_failed`、`reopen_failed`、`crashed`、`timed_out`）。
- 每一页（一页一行）：页码；像素判定 `pixel`（`pass` 无差异、`diff` 有差异、`error` 原件这一页就加载不了）；
  页上的对象数 `objects`（0 就是无对象页）；差异像素数 `diff_pixels` 和最大连通区域 `largest_region`（是 0 就不写）；
  操作符级五类差异的处数 `ops`（`{}` 是比过、没有差异；没有这一项是没比成）。
- `meta`：生成时间、当时的提交、命令行工具和 PDFium 的版本、`pdfium.dll` 的 SHA-256、机器名、判定阈值和渲染倍率、
  语料指纹（`tests/corpus/tools/corpus_fingerprint.py`）。和基线比的时候，这几项对不上会在报告页面上提示。
  `commit` 是跑测试时工作树的提交；命令行工具用 `-Cli` 另外给的时候，它是哪一份看 `cli_sha256`（只留底，比较时不看）。
  流水线上机器名记的是镜像（`github-actions/<镜像>`），不是每次都变的主机名。

文件按来源和路径排序、一页一行，`git diff` 能直接看出是哪几页变了。

结构校验（`tests/corpus/tools/struct_check.py`，报告页面第 5 节）的结果不存：那一项现在只统计，不参加下面的退步判定
（判定怎么写还没有定，`docs/p0/V14-每晚往返与分类报告.md` 第 6 节末尾的补记）。

### 退步怎么判

规则来自《测试计划》第 7 节；比例都按“扣除无对象页”算（《P0 技术验证计划》V02）。实现在 `tests/corpus/tools/roundtrip_model.py`。

| 情况 | 结果 | 入口脚本的退出码 |
|---|---|---|
| 任一来源的无差异比例比基线低 0.5 个百分点以上；“像素和操作符都无差异”的比例同样算一次 | 到了报警线 | 2 |
| 出现基线里没有的崩溃或超时（崩溃文件的页不算比对页，比例看不出来，所以单算） | 到了报警线 | 2 |
| 有新变坏的页（基线里无差异，这次是有差异、页错误，或者文件崩溃了没有比对到），但各来源的比例没掉过线 | 有退步，没到报警线 | 3 |
| 像素仍无差异、操作符级从没有差异变成有 | 有退步，没到报警线 | 3 |
| 基线里的文件这次没跑到；文件从正常变成打不开或保存失败；基线里有操作符级结果而这次没有；校准轮有差异 | 有退步，没到报警线 | 3 |
| 有新变好的页；有基线里没有的新文件；PDFium、机器、语料指纹和基线不一样 | 只提示 | 0 |
| 没有基线 | 不判定，只出报告 | 0（加 `-RequireBaseline` 时是 1） |

`-FailOn alarm` 时退出码 3 改成 0，`-FailOn never` 时 2、3 都改成 0。

和基线比的比例，两边都只拿**基线里有、这次也有的文件**算：

- 语料加了文件（真实样本是陆续收进来的）：新文件不算进比例，不会因为它们通过得少就报警，也盖不住老文件的退步。
  新文件在报告里照常列出，更新基线之后才受保护。
- 基线里的文件这次没跑到：那些文件两边都不算，比例不会因此变好看；这件事本身算“有退步，没到报警线”。
- 文件还在、里面可比对的页变了（崩溃修好之后多出来几页，其中有的有差异）：比例照常变，可能报警——这时该做的是在修复的
  那个 PR 里更新基线。

所以报告第 1 节里一个来源的比例（算全部文件）和第 2 节里“这次”的比例，在语料变了的时候可以不一样。

### 什么时候更新

1. **改动让结果变了**：修了生成器、换了默认链接的 PDFium、升级 PDFium、改了判定阈值或渲染倍率。在同一个 PR 里更新基线，
   PR 描述里写清哪些页变好、哪些页变坏、为什么接受。
2. **语料变了**：加了样本、删了样本、重新生成了自制样本。和语料的改动放在一起更新。
3. **每晚报了退步时不要为了变绿去更新**。先定位；确认是预期中的变化（比如一处修复让另几页的差异像素数变了）再按第 1 条更新。

### 怎么更新

```powershell
pwsh scripts/nightly-roundtrip.ps1 -PublicPdfium <PDFium 的 testing\resources> -UpdateBaseline
git diff --stat tests/baselines/roundtrip
git add tests/baselines/roundtrip/synthetic.json tests/baselines/roundtrip/public-pdfium.json
```

`-UpdateBaseline` 照常出报告页面（和旧基线比），然后用这次的结果覆盖基线，退出码 0。不加这个开关时，这次的结果也会按基线的格式
写在输出目录的 `baseline-candidate/` 里；流水线的产物里也有这个目录，可以直接拿来换。

### 怎么审

- 看 `git diff`。`"pixel": "pass"` 变成 `"diff"` 或 `"error"` 的每一行、`"status"` 从 `ok` 变成别的每一行、`"ops"` 从 `{}` 变成有数的每一行，
  都要在 PR 里有说法。反过来的是变好，确认是这次改动带来的。只有 `diff_pixels`、`largest_region` 变了的行，是原来就有差异的页差异大小变了。
- 看更新那一次的报告页面第 2 节（它是和旧基线比的），或者把 `summary.md` 贴进 PR。
- 看 `meta`：`pdfium_dll_sha256`、`machine`、`corpus` 有没有变。换了机器或者换了 PDFium 库生成的基线，和原来的不是一回事。
- `/tests/` 的评审人见 `CODEOWNERS`（测试与工程组）。

### 和机器有关的地方

没有嵌入的字体换成什么字体，各台机器不一样（V14 自制样本报告 4.4 第 9 条），所以基线要在跑每晚测试的那种环境里生成。
最初入库的两份基线是在开发机上用 `main` @ `c193e81` 的命令行工具、配原版预编译库生成的。2026-11-17 流水线第一次在 GitHub 上跑
（镜像 `win25-vs2026`），产物里的 `baseline-candidate/` 和这两份除了 `meta` 逐项相同，所以没有换。以后 GitHub 换了镜像、结果变了，
再用产物里的候选基线换（见 `docs/p0/V14-每晚往返与分类报告.md` 第 9 节末尾的补记）。
2026-11-19 自制样本加了 S-0061（`color-devicergb.pdf`），`synthetic.json` 在开发机上按第 2 条重新生成：只多了这一份文件的一行，
原有 60 份的每一页都没有变，`meta` 里的提交记的是 `2c70ce6`（工作树里还有没提交的样本改动）。

2026-12-15 默认链接的 PDFium 从原版换成修补版（`mag/main` @ `6537e3b998`，《P0 复盘材料》C2），两份往返基线按第 1 条重新生成
（当时用的是修补版在本机构建的 `dist/bin/pdfium.dll`，SHA-256 `cdb05f26…`）。和原版的基线比：

| 语料 | 页数 | 无差异（原版基线 → 修补版） | 变好 | 变坏 | 没变 | 文件状态变化 |
|---|---|---|---|---|---|---|
| 自制样本 `synthetic.json` | 70 | 39 → 68 | 64 | 0 | 6 | 0 |
| PDFium 公开测试集 `public-pdfium.json` | 388 | 373 → 385 | 173 | 1 | 221 | 0 |

剩下有差异的页都是 Type3 文字（自制样本 2 页，公开测试集的 `bug_1591`、`bug_583`、`bug_642`）：修补版不再留下未闭合的 `q`、`BT`，
但仍然不写出这个对象。唯一变坏的一行是 `pixel/bug_440028542.pdf` 第 1 页：操作符级的差异从 1 处变成 2 处，像素从差 1 个变成无差异。
原版的生成器把这页的渐变整个丢掉（算一处缺失），修补版把它写回了，但保存时渐变流里一个极大的数被写成了 39 位的整数，
操作符比对看成一处缺失、一处多出（V03 报告 11.4 第 4 条，保存这一步的问题，不是生成器的）。公开测试集的崩溃、打不开、页错误和以前一样
（崩溃 1 份、`bad_page_type.pdf`；页错误 7 页）。

默认链接的就是 `mag/main` 的修补版。要同时盯原版，另配一份命令行工具和原版的 DLL：`pwsh scripts/fetch-pdfium-prebuilt.ps1 -Flavor stock`
装到 `third_party/pdfium-prebuilt-stock/`，把 `magpdf-cli.exe` 和那个 `pdfium.dll` 放在同一个目录里跑（做法见
`engine/magpdf-content/tools/run-experiments.ps1`），两种各用一个目录：`-BaselineDir tests/baselines/roundtrip-<名字>`。

### 验证退步检测还管用

```powershell
python tests/corpus/tools/tamper_baseline.py tests/baselines/roundtrip/synthetic.json tests/out/tampered/synthetic.json --regress 3
Copy-Item tests/baselines/roundtrip/public-pdfium.json tests/out/tampered/
pwsh scripts/nightly-roundtrip.ps1 -PublicPdfium <目录> -BaselineDir tests/out/tampered -OutDir tests/out/nightly-tampered
# 期望：退出码 2，报告页面顶部是红色的“有退步，到了报警线”，第 2 节列出被改的那 3 页
```

## 保真校验的基线：`fidelity/<语料集>.json`

每晚的测试第 5 步跑 `magpdf-cli fidelity --isolate`（方案 2.3 的保真校验，和编辑时用的同一个），记下每一页能不能修改原有对象、
不能的原因（引擎给的固定说法）。`tests/corpus/tools/fidelity_report.py` 拿它和这里的基线比：

| 情况 | 结果 | 退出码 |
|---|---|---|
| 原来能改的页现在只能叠加内容；文件从正常变成出错、崩溃、超时；基线里的文件或页这次没有 | 有退步 | 3 |
| 原来只能叠加的页现在能改；不能改的原因变了；新文件、新页；PDFium、机器和基线不一样 | 只提示 | 0 |

和往返测试的退出码合成一个（1 > 2 > 3 > 0），摘要接在 `summary.md` 后面。`-FailOn alarm`、`never` 时 3 改成 0。
格式：每个文件的相对路径、状态（`ok`、`error`、`crashed`、`timed_out`）、出错的说明；每页一行，页码从 1 开始。
更新、审法和往返测试的一样（`-UpdateBaseline` 会把两种基线一起换掉）；`git diff` 里 `"editable": true` 变成 `false` 的每一行都要有说法。

最初入库的两份是 2026-11-19 在开发机上用 `17cc424` 的命令行工具配原版预编译库生成的：自制样本 61 份 70 页，能改 6 页；
PDFium 公开测试集 346 份 388 页，能改 183 页，31 份文件不是 `ok`（打不开的、有一页加载不了的，另有 `bad_page_type.pdf` 让 PDFium 自己崩溃）。
2026-11-23 保真校验加上剪切比对，`public-pdfium.json` 按第 1 条换了：`bug_650.pdf`、`latin_extended.pdf` 第 1 页从能改变成
“重新生成内容流后对象的剪切变了”，现在能改 181 页（V06 报告 12.2）；自制样本没有变。
2026-12-15 默认链接的 PDFium 换成修补版，两份重新生成（和往返基线同一次）：自制样本 70 页，能改 68 页（62 页变成能改，没有页变得不能改），
剩下的 2 页是 Type3 文字（“重新生成内容流后对象的个数变了”）；公开测试集 388 页，能改 339 页（158 页变成能改，没有页变得不能改），
剩下 49 页不能改：这一页与别的页共用同一个页对象 22、这一页的内容流与别处共用 12、内容流没能完整解码 7、剪切变了 4、对象的个数变了 4，
都是补丁还没有解决或不归生成器管的几类（共用的页对象和内容流、内容流解不开、剪切变了、对象个数变了）；`about_blank.pdf`、
`annotation_fileattachment.pdf` 第 1 页不能改的原因从“图形状态参数变了”变成“剪切变了”（图形状态参数补上之后，下一项没修的差异露了出来）。
31 份文件不是 `ok`（出错 30、崩溃 1），和以前一样。

2026-12-21 修补版发了 Release（`magpdf-pdfium` 的 `v159.0.8138.0-mag.2`，见 `third_party/pdfium/README.md` 第 3 节）。GitHub 上构建的
`pdfium.dll`（SHA-256 `28b9152a…`）和本机构建的不是同一份字节：源码和补丁一样，编译机器、MSVC 和 gn 的版本不一样。用取库脚本下载的 DLL 重跑了
四份基线，每一页的结论都和入库的一样，只有 `meta` 变了；基线换成这次生成的，`pdfium_dll_sha256` 就和流水线上取的是同一个构建。

2026-12-24 打开 `/BrotliDecode` 之后，公开测试集的 4 份 Brotli 样本从“这一页的内容流没能完整解码”变成能改（两种基线都只改了这 4 份）。

2026-12-30 剪切改成按页面空间比（原来按流里的操作数比：原文件先 `cm` 再设剪切的，重写之后剪切挪到 `cm` 前面，同一块被当成
变了；起因是一份 Crystal Reports 导出的报关单两页都不让改）。公开测试集 `about_blank.pdf`、`annotation_fileattachment.pdf`、
`latin_extended.pdf` 第 1 页从“剪切变了”变成能改，现在 390 页能改 351 页；`bug_650.pdf` 仍然是“剪切变了”。自制样本没有变，
没有页变得不能改。`public-pdfium.json` 只改了这 3 页，`meta` 没动。

同一天 `public-pdfium.json` 又按第 1 条换了一次，往返的两份和自制样本这一份逐页没有变，没有换。变的是 7 份文件，没有页变得不能改：

- `bad_page_type.pdf` 从崩溃变成 2 页都能改：第二页的 `/Type` 写错了，PDFium 的生成器碰到就中止，现在打开时先在内存里改对。
  往返测试直接用 PDFium，不经过这一步，所以往返基线里它还是崩溃。
- `linearized.pdf` 的 3 页从“没能完整解码”变成能改：三条内容流都是压缩过的空流，解出来就是 0 字节，原来误当成没解开。
- `bug_216.pdf`、`bug_544880.pdf`、`document_aactions.pdf`、`named_dests_old_style.pdf`、`unsupported_feature.pdf` 只是出错的说明变了，
  去掉了末尾的 `Other(0)`：PDFium 只在打开文档时设错误码，加载页面失败时读到的是别的系统调用剩下的数，每次可能不一样。

现在公开测试集 390 页，能改 348 页，剩下 42 页不能改：与别的页共用同一个页对象 22、内容流与别处共用 12、剪切变了 4、对象的个数变了 4。
30 份文件不是 `ok`，都是出错，没有崩溃的了。

2026-12-25 修补版换成 `v159.0.8138.0-mag.3`（多了 0013、0014 两个补丁，都是几条内容流之间先后和变换矩阵的修复，见 `third_party/pdfium/README.md`），
用取库脚本下载的 DLL（SHA-256 `7337c9e9…`）重跑了四份基线：每一页的结论都和入库的一样，只有 `meta` 变了，四份都换成这次生成的。

## 其他

方案第 12 节把这个目录定为“像素比对基线”。目前只有往返测试用它；编辑测试、第二渲染器比对接进每晚流水线时，各自在这里建子目录。
