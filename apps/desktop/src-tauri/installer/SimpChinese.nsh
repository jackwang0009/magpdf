; MagPDF 安装程序里 MagPDF 自己的几句话（简体中文）。
; 来源：Tauri CLI 2.12.4 自带的 SimpChinese.nsh 里有几句读不通顺（“版本为 旧的 的 …”“安静安装”），这里重写；
; 只保留 installer.nsi 实际用到的那些，另外加了 MagPDF 自己新增的几句。NSIS 自带的界面文字（下一步、安装、卸载……）
; 来自 NSIS 自己的简体中文语言文件，不在这里。
; 本文件不要带 BOM：Tauri 打包时把它复制到 target/release/nsis/x64/ 并自己在前面加一个 BOM，再带一个就成了两个，NSIS 会报“Invalid command”。
; （同目录的 installer-hooks.nsh 相反：它是原地被 !include 的，必须自己带 UTF-8 BOM，否则中文按 ANSI 读成乱码。）
; 文字里的 $\n 是换行，$0、$1、$R0 是运行时才填的值（见 installer.nsi 里用到它们的地方），不要改。

LangString appRunning ${LANG_SIMPCHINESE} "${PRODUCTNAME} 正在运行。$\n$\n请先在 ${PRODUCTNAME} 里保存好文档并退出程序，再点“重试”。为了不丢掉没保存的修改，这里不会强行结束它。"
LangString appRunningSilent ${LANG_SIMPCHINESE} "${PRODUCTNAME} 正在运行，已停止。请先退出 ${PRODUCTNAME} 再重试（静默模式不会强行结束它，以免丢掉没保存的修改）。"
LangString newerVersionInstalled ${LANG_SIMPCHINESE} "已安装的 ${PRODUCTNAME} 是 $R0 版，比这个安装包的 ${VERSION} 版新。$\n$\n换成旧版本之后，新版本保存的设置和模板，旧版本不一定认得。$\n$\n仍要安装旧版本吗？"
LangString silentDowngrades ${LANG_SIMPCHINESE} "已安装的 ${PRODUCTNAME} 版本比这个安装包新，静默安装不会降级。请先卸载新版本，或者不加 /S 用界面安装。$\n"
LangString removingOldVersion ${LANG_SIMPCHINESE} "正在清理旧版本……"
LangString oldUninstallFailed ${LANG_SIMPCHINESE} "旧版本的卸载程序没有正常结束（返回 $0），改为直接覆盖安装；旧版本多出来的文件可能会留下。"
LangString instDirIsDataDir ${LANG_SIMPCHINESE} "不能把 ${PRODUCTNAME} 装进它的数据文件夹（$LOCALAPPDATA\${DATADIRNAME} 或 $APPDATA\${DATADIRNAME}，包括它们里面）：那里放着你的设置、模板和恢复文件。$\n请换一个文件夹。"
LangString createDesktop ${LANG_SIMPCHINESE} "创建桌面快捷方式"
LangString deleteAppData ${LANG_SIMPCHINESE} "同时删除我的模板和设置"
LangString deleteAppDataConfirm ${LANG_SIMPCHINESE} "这会永久删除下面两个文件夹和里面的全部内容：$\n$\n$APPDATA\${DATADIRNAME}（设置、模板、印章库）$\n$LOCALAPPDATA\${DATADIRNAME}（没保存文档的恢复文件、缓存）$\n$\n删除后找不回来。确定要删除吗？"
LangString pdfProgIdName ${LANG_SIMPCHINESE} "PDF 文档（${PRODUCTNAME}）"
LangString installingWebview2 ${LANG_SIMPCHINESE} "正在安装 WebView2 运行时……"
LangString webview2Downloading ${LANG_SIMPCHINESE} "正在下载 WebView2 运行时的安装程序（需要联网）……"
LangString webview2DownloadSuccess ${LANG_SIMPCHINESE} "WebView2 安装程序下载完成"
LangString webview2DownloadError ${LANG_SIMPCHINESE} "下载 WebView2 安装程序失败：$0"
LangString webview2InstallSuccess ${LANG_SIMPCHINESE} "WebView2 运行时安装完成"
LangString webview2InstallError ${LANG_SIMPCHINESE} "安装 WebView2 运行时失败，安装程序返回 $1"
LangString webview2AbortError ${LANG_SIMPCHINESE} "WebView2 运行时没有装上，没有它 ${PRODUCTNAME} 无法运行。请检查网络后重新运行安装程序。"
