; ===========================================================================================================
; MagPDF 安装程序的 NSIS 脚本模板（tauri.conf.json 的 bundle.windows.nsis.template 指到这里）。
;
; 来源：Tauri CLI 2.12.4（@tauri-apps/cli 2.12.4）内置的官方 NSIS 模板 installer.nsi。
; 下面几处按 MagPDF 的需要改了。以后升级 Tauri CLI，要把新版官方模板和这份对一遍，官方新加的修复挑着并进来：
;   1. 默认安装目录改成 %LOCALAPPDATA%\Programs\MagPDF（官方是 %LOCALAPPDATA%\MagPDF，正好是我们的数据目录）；
;      以前装过就沿用上次的位置；目录不能是数据目录或在数据目录里（.onVerifyInstDir 和 -PreChecks 段）。
;   2. 程序开着时只提示、不强行结束：官方的 CheckIfAppIsRunning（utils.nsh）会直接结束进程，没保存的修改就丢了。
;      换成宏 MagPdfRequireAppClosed（用 Restart Manager 查主程序、引擎、pdfium.dll），安装和卸载都用。
;   3. 升级（覆盖安装）：先静默运行注册表里登记的旧卸载程序（/S /UPDATE），把旧版本多出来的文件清掉，再装新的
;      （RemovePreviousInstall）。官方模板的静默升级只覆盖、不清旧文件；官方的“装前先卸载”选择页（PageReinstall）删了。
;   4. 卸载：只删自己装的文件，RMDir 不带 /r、不带 /REBOOTOK；用户数据默认保留，勾了“同时删除我的模板和设置”才删
;      %APPDATA%\MagPDF 和 %LOCALAPPDATA%\MagPDF（会再问一次）；静默卸载（/S）和升级时内部用的 /UPDATE 运行永远不删。
;      删数据的目录名用 DATADIRNAME，不用 BUNDLEID（identifier 以后改了不能跟着删错地方）。
;   5. 降级：已装版本比安装包新时，界面里问一句（默认“否”），静默安装拒绝（CheckDowngrade）。
;   6. 卸载时总是删 HKCU\Software\MagPDF\MagPDF（官方只在删数据时才删，不勾就留着一条残余）；上一级 Software\MagPDF 和
;      .pdf 相关的键，里面什么都没有才删，不用 DeleteRegKey /ifempty（它只看子键、不看值，会误删只有默认值的键）。
;   7. 开始菜单快捷方式直接放在“程序”下面（去掉官方的开始菜单文件夹页）；桌面快捷方式只在结束页勾了才建，默认不勾，
;      静默和被动安装不建（官方是默认勾上，静默安装也建）。
;   8. 删掉用不上的官方功能：MSI/WiX 迁移、perMachine 和 both 安装模式（installMode 不是 currentUser 就报错）、
;      深链接、fileAssociations（会改 .pdf 的默认程序，不用；“打开方式”登记在 installer-hooks.nsh）、外部程序（sidecar）、
;      HKCU Run 值清理、安装程序自己的 /UPDATE 参数（卸载程序的 /UPDATE 保留，升级时内部用）。
;   9. 文字走自己的语言文件 SimpChinese.nsh（官方自带的简体中文有读不通的地方）。
; 其余（WebView2 在线引导安装、快捷方式的 AppUserModelId、结束页“运行”、/P /NS /R /ARGS 参数……）保持官方的写法。
;
; 文件编码：本文件不要带 BOM，Tauri 写出 installer.nsi 时自己加。含中文的 installer-hooks.nsh 要带 BOM（原地被 !include），
; SimpChinese.nsh 不能带（Tauri 复制它的时候加）。
; ===========================================================================================================

Unicode true
ManifestDPIAware true
; Add in `dpiAwareness` `PerMonitorV2` to manifest for Windows 10 1607+ (note this should not affect lower versions since they should be able to ignore this and pick up `dpiAware` `true` set by `ManifestDPIAware true`)
; Currently undocumented on NSIS's website but is in the Docs folder of source tree, see
; https://github.com/kichik/nsis/blob/5fc0b87b819a9eec006df4967d08e522ddd651c9/Docs/src/attributes.but#L286-L300
; https://github.com/tauri-apps/tauri/pull/10106
ManifestDPIAwareness PerMonitorV2

!if "{{compression}}" == "none"
  SetCompress off
!else
  ; Set the compression algorithm. We default to LZMA.
  SetCompressor /SOLID "{{compression}}"
!endif

; Keep above !include to stay ahead of any plugin command
; see https://github.com/tauri-apps/tauri/pull/15422#discussion_r3289239624
{{#if signed_plugins_path}}
!addplugindir "{{signed_plugins_path}}"
{{/if}}

!include MUI2.nsh
!include FileFunc.nsh
!include x64.nsh
!include WordFunc.nsh
!include "utils.nsh"
!include "Win\COM.nsh"
!include "Win\Propkey.nsh"
!include "Win\RestartManager.nsh"

{{#if installer_hooks}}
!include "{{installer_hooks}}"
{{/if}}

!define WEBVIEW2APPGUID "{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"

!define MANUFACTURER "{{manufacturer}}"
!define PRODUCTNAME "{{product_name}}"
!define VERSION "{{version}}"
!define VERSIONWITHBUILD "{{version_with_build}}"
!define HOMEPAGE "{{homepage}}"
!define INSTALLMODE "{{install_mode}}"
!define LICENSE "{{license}}"
!define INSTALLERICON "{{installer_icon}}"
!define SIDEBARIMAGE "{{sidebar_image}}"
!define HEADERIMAGE "{{header_image}}"
!define UNINSTALLERICON "{{uninstaller_icon}}"
!define UNINSTALLERHEADERIMAGE "{{uninstaller_header_image}}"
!define MAINBINARYNAME "{{main_binary_name}}"
!define MAINBINARYSRCPATH "{{main_binary_path}}"
!define BUNDLEID "{{bundle_id}}"
!define COPYRIGHT "{{copyright}}"
!define OUTFILE "{{out_file}}"
!define ARCH "{{arch}}"
!define ADDITIONALPLUGINSPATH "{{additional_plugins_path}}"
!define ALLOWDOWNGRADES "{{allow_downgrades}}"
!define DISPLAYLANGUAGESELECTOR "{{display_language_selector}}"
!define INSTALLWEBVIEW2MODE "{{install_webview2_mode}}"
!define WEBVIEW2INSTALLERARGS "{{webview2_installer_args}}"
!define WEBVIEW2BOOTSTRAPPERPATH "{{webview2_bootstrapper_path}}"
!define WEBVIEW2INSTALLERPATH "{{webview2_installer_path}}"
!define MINIMUMWEBVIEW2VERSION "{{minimum_webview2_version}}"
!define UNINSTKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${PRODUCTNAME}"
!define MANUKEY "Software\${MANUFACTURER}"
!define MANUPRODUCTKEY "${MANUKEY}\${PRODUCTNAME}"
!define UNINSTALLERSIGNCOMMAND "{{uninstaller_sign_cmd}}"
!define ESTIMATEDSIZE "{{estimated_size}}"

; MagPDF 自己加的三个名字。
; 数据目录的名字：程序里写死的是 %LOCALAPPDATA%\MagPDF 和 %APPDATA%\MagPDF（apps/desktop/src-tauri/src/app.rs 的 DataDirs）。
; 不用 BUNDLEID 代替：以后 identifier 改了，“同时删除我的模板和设置”不能跟着删到别的文件夹。
!define DATADIRNAME "MagPDF"
; 运行检查要看的另外两个文件（主程序是 ${MAINBINARYNAME}.exe）：引擎进程和 PDFium。
!define ENGINEEXE "magpdf-engine.exe"
!define PDFIUMDLL "pdfium.dll"

Var PassiveMode
Var UpdateMode
Var NoShortcutMode

Name "${PRODUCTNAME}"
BrandingText "${COPYRIGHT}"
OutFile "${OUTFILE}"

; We don't actually use this value as default install path,
; it's just for nsis to append the product name folder in the directory selector
; https://nsis.sourceforge.io/Reference/InstallDir
!define PLACEHOLDER_INSTALL_DIR "placeholder\${PRODUCTNAME}"
InstallDir "${PLACEHOLDER_INSTALL_DIR}"

VIProductVersion "${VERSIONWITHBUILD}"
VIAddVersionKey "ProductName" "${PRODUCTNAME}"
VIAddVersionKey "FileDescription" "${PRODUCTNAME}"
VIAddVersionKey "LegalCopyright" "${COPYRIGHT}"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "ProductVersion" "${VERSION}"

# additional plugins
!addplugindir "${ADDITIONALPLUGINSPATH}"

; Uninstaller signing command
!if "${UNINSTALLERSIGNCOMMAND}" != ""
  !uninstfinalize '${UNINSTALLERSIGNCOMMAND}'
!endif

; 只支持“当前用户安装”（不要管理员权限）。tauri.conf.json 里的 installMode 必须是 currentUser，别的值在这里直接报错，
; 免得悄悄打出一个行为不对的安装包（官方模板里 perMachine、both 的分支已经删了）。
!if "${INSTALLMODE}" != "currentUser"
  !error "MagPDF 的安装程序只支持 installMode = currentUser（现在是 ${INSTALLMODE}）"
!endif
RequestExecutionLevel user

; Installer icon
!if "${INSTALLERICON}" != ""
  !define MUI_ICON "${INSTALLERICON}"
!endif

; Installer sidebar image
!if "${SIDEBARIMAGE}" != ""
  !define MUI_WELCOMEFINISHPAGE_BITMAP "${SIDEBARIMAGE}"
!endif

; Enable header images for installer and uninstaller pages when either image is configured.
!if "${HEADERIMAGE}" != ""
  !define MUI_HEADERIMAGE
!else if "${UNINSTALLERHEADERIMAGE}" != ""
  !define MUI_HEADERIMAGE
!endif

; Installer header image
!if "${HEADERIMAGE}" != ""
  !define MUI_HEADERIMAGE_BITMAP "${HEADERIMAGE}"
!endif

; Uninstaller header image
!if "${UNINSTALLERHEADERIMAGE}" != ""
  !define MUI_HEADERIMAGE_UNBITMAP "${UNINSTALLERHEADERIMAGE}"
!endif

; Uninstaller icon
!if "${UNINSTALLERICON}" != ""
  !define MUI_UNICON "${UNINSTALLERICON}"
!endif

; Define registry key to store installer language
!define MUI_LANGDLL_REGISTRY_ROOT "HKCU"
!define MUI_LANGDLL_REGISTRY_KEY "${MANUPRODUCTKEY}"
!define MUI_LANGDLL_REGISTRY_VALUENAME "Installer Language"

; Installer pages, must be ordered as they appear
; 1. Welcome Page
!define MUI_PAGE_CUSTOMFUNCTION_PRE SkipIfPassive
!insertmacro MUI_PAGE_WELCOME

; 2. License Page (if defined)
!if "${LICENSE}" != ""
  !define MUI_PAGE_CUSTOMFUNCTION_PRE SkipIfPassive
  !insertmacro MUI_PAGE_LICENSE "${LICENSE}"
!endif

; 3. Choose install directory page
!define MUI_PAGE_CUSTOMFUNCTION_PRE SkipIfPassive
; 目录不合格（见 .onVerifyInstDir）时“下一步”不可点
!insertmacro MUI_PAGE_DIRECTORY

; 4. Installation page
!insertmacro MUI_PAGE_INSTFILES

; 5. Finish page
;
; Don't auto jump to finish page after installation page,
; because the installation page has useful info that can be used debug any issues with the installer.
!define MUI_FINISHPAGE_NOAUTOCLOSE
; Use show readme button in the finish page as a button create a desktop shortcut
!define MUI_FINISHPAGE_SHOWREADME
!define MUI_FINISHPAGE_SHOWREADME_TEXT "$(createDesktop)"
!define MUI_FINISHPAGE_SHOWREADME_FUNCTION CreateDesktopShortcut
; 桌面快捷方式默认不勾（官方模板默认勾上）
!define MUI_FINISHPAGE_SHOWREADME_NOTCHECKED
; Show run app after installation.
!define MUI_FINISHPAGE_RUN
!define MUI_FINISHPAGE_RUN_FUNCTION RunMainBinary
!define MUI_PAGE_CUSTOMFUNCTION_PRE SkipIfPassive
!insertmacro MUI_PAGE_FINISH

Function RunMainBinary
  nsis_tauri_utils::RunAsUser "$INSTDIR\${MAINBINARYNAME}.exe" ""
FunctionEnd

; Uninstaller Pages
; 1. Confirm uninstall page
Var DeleteAppDataCheckbox
Var DeleteAppDataCheckboxState
!define /ifndef WS_EX_LAYOUTRTL         0x00400000
!define MUI_PAGE_CUSTOMFUNCTION_SHOW un.ConfirmShow
Function un.ConfirmShow ; Add add a `Delete app data` check box
  ; $1 inner dialog HWND
  ; $2 window DPI
  ; $3 style
  ; $4 x
  ; $5 y
  ; $6 width
  ; $7 height
  FindWindow $1 "#32770" "" $HWNDPARENT ; Find inner dialog
  System::Call "user32::GetDpiForWindow(p r1) i .r2"
  ${If} $(^RTL) = 1
    StrCpy $3 "${__NSD_CheckBox_EXSTYLE} | ${WS_EX_LAYOUTRTL}"
    IntOp $4 50 * $2
  ${Else}
    StrCpy $3 "${__NSD_CheckBox_EXSTYLE}"
    IntOp $4 0 * $2
  ${EndIf}
  IntOp $5 100 * $2
  IntOp $6 400 * $2
  IntOp $7 25 * $2
  IntOp $4 $4 / 96
  IntOp $5 $5 / 96
  IntOp $6 $6 / 96
  IntOp $7 $7 / 96
  System::Call 'user32::CreateWindowEx(i r3, w "${__NSD_CheckBox_CLASS}", w "$(deleteAppData)", i ${__NSD_CheckBox_STYLE}, i r4, i r5, i r6, i r7, p r1, i0, i0, i0) i .s'
  Pop $DeleteAppDataCheckbox
  SendMessage $HWNDPARENT ${WM_GETFONT} 0 0 $1
  SendMessage $DeleteAppDataCheckbox ${WM_SETFONT} $1 1
FunctionEnd
!define MUI_PAGE_CUSTOMFUNCTION_LEAVE un.ConfirmLeave
Function un.ConfirmLeave
  SendMessage $DeleteAppDataCheckbox ${BM_GETCHECK} 0 0 $DeleteAppDataCheckboxState
  ; 勾了“同时删除我的模板和设置”就再问一次（默认回答“否”）：删了找不回来。回答“否”就留在这一页。
  ${If} $DeleteAppDataCheckboxState = 1
    MessageBox MB_YESNO|MB_ICONEXCLAMATION|MB_DEFBUTTON2 "$(deleteAppDataConfirm)" IDYES delete_data_confirmed
    Abort
    delete_data_confirmed:
  ${EndIf}
FunctionEnd
!define MUI_PAGE_CUSTOMFUNCTION_PRE un.SkipIfPassive
!insertmacro MUI_UNPAGE_CONFIRM

; 2. Uninstalling Page
!insertmacro MUI_UNPAGE_INSTFILES

;Languages
{{#each languages}}
!insertmacro MUI_LANGUAGE "{{this}}"
{{/each}}
!insertmacro MUI_RESERVEFILE_LANGDLL
{{#each language_files}}
  !include "{{this}}"
{{/each}}

; ===========================================================================
; 以下是 MagPDF 自己加的宏和函数。寄存器约定：入参和结果都放在固定的 $R 寄存器里，调用的地方不依赖它们的旧值。
; ===========================================================================

; 说明原因并结束安装/卸载（Abort）。界面模式弹框；静默模式（/S）把话写到控制台，不弹框（弹框会把自动安装卡住）。
; id 是调用处自己起的短名字，同一个段/函数里不能重复（用来给标号起名）。会用到 $0。
!macro MagPdfFatal id message
  IfSilent fatal_silent_${id} 0
  MessageBox MB_OK|MB_ICONSTOP "${message}"
  Goto fatal_end_${id}
  fatal_silent_${id}:
  System::Call 'kernel32::AttachConsole(i -1)i.r0'
  ${If} $0 <> 0
    System::Call 'kernel32::GetStdHandle(i -11)i.r0'
    System::call 'kernel32::SetConsoleTextAttribute(i r0, i 0x0004)' ; 红色
    FileWrite $0 "${message}$\n"
  ${EndIf}
  fatal_end_${id}:
  Abort
!macroend

; 路径 $R0 是不是目录 $R1 本身，或者在它里面（不分大小写）。结果放 $R2：1 是，0 不是。用到 $R3、$R4。
Function IsPathInside
  StrLen $R3 $R1
  StrCpy $R4 $R0 $R3
  ${If} $R4 == $R1
    StrCpy $R4 $R0 1 $R3
    ${If} $R4 == ""
    ${OrIf} $R4 == "\"
      StrCpy $R2 1
      Return
    ${EndIf}
  ${EndIf}
  StrCpy $R2 0
FunctionEnd

; $INSTDIR 是不是在 MagPDF 的数据目录里（%LOCALAPPDATA%\MagPDF、%APPDATA%\MagPDF 本身或里面）。结果放 $R2：1 是，0 不是。
Function InstDirIsDataDir
  StrCpy $R0 $INSTDIR
  StrCpy $R1 "$LOCALAPPDATA\${DATADIRNAME}"
  Call IsPathInside
  ${If} $R2 = 1
    Return
  ${EndIf}
  StrCpy $R1 "$APPDATA\${DATADIRNAME}"
  Call IsPathInside
FunctionEnd

; 目录页：数据目录里不让装。这个回调在页面里随时会被调用，用到的寄存器先存起来。
Function .onVerifyInstDir
  Push $R0
  Push $R1
  Push $R2
  Push $R3
  Push $R4
  Call InstDirIsDataDir
  ${If} $R2 = 1
    Pop $R4
    Pop $R3
    Pop $R2
    Pop $R1
    Pop $R0
    Abort
  ${EndIf}
  Pop $R4
  Pop $R3
  Pop $R2
  Pop $R1
  Pop $R0
FunctionEnd

; 已安装的版本比这个安装包新：界面模式问一句（默认“否”），静默模式拒绝（退出码 2）。
; 官方模板默认允许降级、不提醒；MagPDF 的设置、模板文件新版本可能改了格式，旧版本不一定认得。
Function CheckDowngrade
  ReadRegStr $R0 SHCTX "${UNINSTKEY}" "DisplayVersion"
  ${If} $R0 == ""
    Return
  ${EndIf}
  nsis_tauri_utils::SemverCompare "${VERSION}" $R0
  Pop $R1
  ${If} $R1 = -1
    ${If} ${Silent}
      !insertmacro MagPdfFatal downgrade "$(silentDowngrades)"
    ${EndIf}
    MessageBox MB_YESNO|MB_ICONEXCLAMATION|MB_DEFBUTTON2 "$(newerVersionInstalled)" IDYES downgrade_confirmed
    Abort
    downgrade_confirmed:
  ${EndIf}
FunctionEnd

; 程序（主程序、引擎、PDFium）在运行吗？在运行就提示用户先关掉：选“重试”再查一遍，选“取消”结束安装/卸载；
; 静默模式直接说明原因并结束。不强行结束任何进程（会丢没保存的修改）。官方模板的 CheckIfAppIsRunning 会强行结束，这里不用它。
; 用 Windows 的 Restart Manager 查哪些进程占着这几个文件；用到 $0-$3、$R0、$R9。id 的用法同 MagPdfFatal。
!macro MagPdfRequireAppClosed id
  app_check_${id}:
  StrCpy $R9 0
  !insertmacro RestartManager_StartSession $R0
  ${If} $R0 != ""
    !insertmacro RestartManager_RegisterFile $R0 "$INSTDIR\${MAINBINARYNAME}.exe"
    !insertmacro RestartManager_RegisterFile $R0 "$INSTDIR\${ENGINEEXE}"
    !insertmacro RestartManager_RegisterFile $R0 "$INSTDIR\${PDFIUMDLL}"
    System::Call 'RSTRTMGR::RmGetList(p R0, *i .r1, *i .r2, p 0, *i .r3) i .r0'
    ; ERROR_SUCCESS 是没有进程在用；ERROR_MORE_DATA 是有
    ${If} $0 = ${ERROR_MORE_DATA}
      StrCpy $R9 1
    ${EndIf}
    !insertmacro RestartManager_EndSession $R0
  ${EndIf}
  ${If} $R9 = 1
    IfSilent 0 app_ask_${id}
    !insertmacro MagPdfFatal ${id}_silent "$(appRunningSilent)"
    app_ask_${id}:
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appRunning)" IDRETRY app_check_${id}
    Abort
  ${EndIf}
!macroend

; 升级时清掉旧版本：只运行注册表里登记的旧卸载程序（登记的目录里的 uninstall.exe，而且 UninstallString 必须正好指向它），
; 不运行安装目录里碰巧有的别的 uninstall.exe（用户可能把 MagPDF 装进了装着别的软件的文件夹）。
; 用 /S /UPDATE 静默运行：删掉旧版本装进去的文件（所以新版本不再有的文件也会清掉），不动用户数据、快捷方式、“打开方式”登记。
; 用 _?= 原地运行时它删不掉自己和目录，这里补上。旧卸载程序没成功就直接覆盖安装，只在安装日志里说一声。
; 用到 $0、$4、$R1。
Function RemovePreviousInstall
  ReadRegStr $4 SHCTX "${MANUPRODUCTKEY}" ""
  ReadRegStr $R1 SHCTX "${UNINSTKEY}" "UninstallString"
  ${If} $4 == ""
  ${OrIf} $R1 == ""
    Return
  ${EndIf}
  ${IfNot} $R1 == "$\"$4\uninstall.exe$\""
    Return
  ${EndIf}
  ${IfNot} ${FileExists} "$4\uninstall.exe"
    Return
  ${EndIf}
  DetailPrint "$(removingOldVersion)"
  ClearErrors
  ExecWait '$R1 /S /UPDATE _?=$4' $0
  ${If} ${Errors}
  ${OrIf} $0 <> 0
    DetailPrint "$(oldUninstallFailed)"
    Return
  ${EndIf}
  Delete "$4\uninstall.exe"
  RMDir "$4"
FunctionEnd

Function .onInit
  ${GetOptions} $CMDLINE "/P" $PassiveMode
  ${IfNot} ${Errors}
    StrCpy $PassiveMode 1
  ${EndIf}

  ${GetOptions} $CMDLINE "/NS" $NoShortcutMode
  ${IfNot} ${Errors}
    StrCpy $NoShortcutMode 1
  ${EndIf}

  !if "${DISPLAYLANGUAGESELECTOR}" == "true"
    !insertmacro MUI_LANGDLL_DISPLAY
  !endif

  !insertmacro SetContext

  ${If} $INSTDIR == "${PLACEHOLDER_INSTALL_DIR}"
    ; 默认装到 %LOCALAPPDATA%\Programs\MagPDF。官方模板是 %LOCALAPPDATA%\MagPDF，正好和数据目录是同一个文件夹。
    ; 以前装过就沿用上次的位置。
    StrCpy $INSTDIR "$LOCALAPPDATA\Programs\${PRODUCTNAME}"
    Call RestorePreviousInstallLocation
  ${EndIf}

  Call CheckDowngrade
FunctionEnd

; 隐藏的第一段：下载/安装 WebView2、动任何文件之前，先把不合格的情况挡掉。
Section "-PreChecks"
  ; 安装目录不能在 MagPDF 的数据目录里。图形界面里 .onVerifyInstDir 已经拦过一道；静默安装的 /D= 只能在这里拦。
  Call InstDirIsDataDir
  ${If} $R2 = 1
    !insertmacro MagPdfFatal datadir "$(instDirIsDataDir)"
  ${EndIf}

  ; 程序开着就提示先关掉（不强行结束）
  !insertmacro MagPdfRequireAppClosed pre
SectionEnd

Section WebView2
  ; Check if Webview2 is already installed and skip this section
  ${If} ${RunningX64}
    ReadRegStr $4 HKLM "SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\${WEBVIEW2APPGUID}" "pv"
  ${Else}
    ReadRegStr $4 HKLM "SOFTWARE\Microsoft\EdgeUpdate\Clients\${WEBVIEW2APPGUID}" "pv"
  ${EndIf}
  ${If} $4 == ""
    ReadRegStr $4 HKCU "SOFTWARE\Microsoft\EdgeUpdate\Clients\${WEBVIEW2APPGUID}" "pv"
  ${EndIf}

  ${If} $4 == ""
    ; Webview2 installation
    ;
    ; Skip if updating
    ${If} $UpdateMode <> 1
      !if "${INSTALLWEBVIEW2MODE}" == "downloadBootstrapper"
        Delete "$TEMP\MicrosoftEdgeWebview2Setup.exe"
        DetailPrint "$(webview2Downloading)"
        NSISdl::download "https://go.microsoft.com/fwlink/p/?LinkId=2124703" "$TEMP\MicrosoftEdgeWebview2Setup.exe"
        Pop $0
        ${If} $0 == "success"
          DetailPrint "$(webview2DownloadSuccess)"
        ${Else}
          DetailPrint "$(webview2DownloadError)"
          Abort "$(webview2AbortError)"
        ${EndIf}
        StrCpy $6 "$TEMP\MicrosoftEdgeWebview2Setup.exe"
        Goto install_webview2
      !endif

      !if "${INSTALLWEBVIEW2MODE}" == "embedBootstrapper"
        Delete "$TEMP\MicrosoftEdgeWebview2Setup.exe"
        File "/oname=$TEMP\MicrosoftEdgeWebview2Setup.exe" "${WEBVIEW2BOOTSTRAPPERPATH}"
        DetailPrint "$(installingWebview2)"
        StrCpy $6 "$TEMP\MicrosoftEdgeWebview2Setup.exe"
        Goto install_webview2
      !endif

      !if "${INSTALLWEBVIEW2MODE}" == "offlineInstaller"
        Delete "$TEMP\MicrosoftEdgeWebView2RuntimeInstaller.exe"
        File "/oname=$TEMP\MicrosoftEdgeWebView2RuntimeInstaller.exe" "${WEBVIEW2INSTALLERPATH}"
        DetailPrint "$(installingWebview2)"
        StrCpy $6 "$TEMP\MicrosoftEdgeWebView2RuntimeInstaller.exe"
        Goto install_webview2
      !endif

      Goto webview2_done

      install_webview2:
        DetailPrint "$(installingWebview2)"
        ; $6 holds the path to the webview2 installer
        ExecWait "$6 ${WEBVIEW2INSTALLERARGS} /install" $1
        ${If} $1 = 0
          DetailPrint "$(webview2InstallSuccess)"
        ${Else}
          DetailPrint "$(webview2InstallError)"
          Abort "$(webview2AbortError)"
        ${EndIf}
      webview2_done:
    ${EndIf}
  ${Else}
    !if "${MINIMUMWEBVIEW2VERSION}" != ""
      ${VersionCompare} "${MINIMUMWEBVIEW2VERSION}" "$4" $R0
      ${If} $R0 = 1
        update_webview:
          DetailPrint "$(installingWebview2)"
          ${If} ${RunningX64}
            ReadRegStr $R1 HKLM "SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate" "path"
          ${Else}
            ReadRegStr $R1 HKLM "SOFTWARE\Microsoft\EdgeUpdate" "path"
          ${EndIf}
          ${If} $R1 == ""
            ReadRegStr $R1 HKCU "SOFTWARE\Microsoft\EdgeUpdate" "path"
          ${EndIf}
          ${If} $R1 != ""
            ; Chromium updater docs: https://source.chromium.org/chromium/chromium/src/+/main:docs/updater/user_manual.md
            ; Modified from "HKEY_LOCAL_MACHINE\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\Microsoft EdgeWebView\ModifyPath"
            ExecWait `"$R1" /install appguid=${WEBVIEW2APPGUID}&needsadmin=true` $1
            ${If} $1 = 0
              DetailPrint "$(webview2InstallSuccess)"
            ${Else}
              MessageBox MB_ICONEXCLAMATION|MB_ABORTRETRYIGNORE "$(webview2InstallError)" IDIGNORE ignore IDRETRY update_webview
              Quit
              ignore:
            ${EndIf}
          ${EndIf}
      ${EndIf}
    !endif
  ${EndIf}
SectionEnd

Section Install
  ; 程序又被打开了的话（WebView2 那一段可能花了不少时间），在动文件之前再查一遍
  !insertmacro MagPdfRequireAppClosed inst

  ; 升级：先让旧版本自己的卸载程序把旧文件清掉
  Call RemovePreviousInstall

  SetOutPath $INSTDIR

  !ifmacrodef NSIS_HOOK_PREINSTALL
    !insertmacro NSIS_HOOK_PREINSTALL
  !endif

  ; Copy main executable
  File "${MAINBINARYSRCPATH}"

  ; Copy resources
  {{#each resources_dirs}}
    CreateDirectory "$INSTDIR\\{{this}}"
  {{/each}}
  {{#each resources}}
    File /a "/oname={{this.[1]}}" "{{no-escape @key}}"
  {{/each}}

  ; Create uninstaller
  WriteUninstaller "$INSTDIR\uninstall.exe"

  ; Save $INSTDIR in registry for future installations
  WriteRegStr SHCTX "${MANUPRODUCTKEY}" "" $INSTDIR

  ; Registry information for add/remove programs
  WriteRegStr SHCTX "${UNINSTKEY}" "DisplayName" "${PRODUCTNAME}"
  WriteRegStr SHCTX "${UNINSTKEY}" "DisplayIcon" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\""
  WriteRegStr SHCTX "${UNINSTKEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr SHCTX "${UNINSTKEY}" "Publisher" "${MANUFACTURER}"
  WriteRegStr SHCTX "${UNINSTKEY}" "InstallLocation" "$\"$INSTDIR$\""
  WriteRegStr SHCTX "${UNINSTKEY}" "UninstallString" "$\"$INSTDIR\uninstall.exe$\""
  WriteRegDWORD SHCTX "${UNINSTKEY}" "NoModify" "1"
  WriteRegDWORD SHCTX "${UNINSTKEY}" "NoRepair" "1"

  ; 估算大小（KB）= 打包时算的文件大小 + 卸载程序本身的大小（/M=uninstall.exe 只数它）
  ${GetSize} "$INSTDIR" "/M=uninstall.exe /S=0K /G=0" $0 $1 $2
  IntOp $0 $0 + ${ESTIMATEDSIZE}
  IntFmt $0 "0x%08X" $0
  WriteRegDWORD SHCTX "${UNINSTKEY}" "EstimatedSize" "$0"

  !if "${HOMEPAGE}" != ""
    WriteRegStr SHCTX "${UNINSTKEY}" "URLInfoAbout" "${HOMEPAGE}"
    WriteRegStr SHCTX "${UNINSTKEY}" "URLUpdateInfo" "${HOMEPAGE}"
    WriteRegStr SHCTX "${UNINSTKEY}" "HelpLink" "${HOMEPAGE}"
  !endif

  ; Create start menu shortcut
  Call CreateStartMenuShortcut

  !ifmacrodef NSIS_HOOK_POSTINSTALL
    !insertmacro NSIS_HOOK_POSTINSTALL
  !endif

  ; Auto close this page for passive mode
  ${If} $PassiveMode = 1
    SetAutoClose true
  ${EndIf}
SectionEnd

Function .onInstSuccess
  ; Check for `/R` flag only in silent and passive installers because
  ; GUI installer has a toggle for the user to (re)start the app
  ${If} $PassiveMode = 1
  ${OrIf} ${Silent}
    ${GetOptions} $CMDLINE "/R" $R0
    ${IfNot} ${Errors}
      ${GetOptions} $CMDLINE "/ARGS" $R0
      nsis_tauri_utils::RunAsUser "$INSTDIR\${MAINBINARYNAME}.exe" "$R0"
    ${EndIf}
  ${EndIf}
FunctionEnd

; 注册表键（HKCU）里既没有子键也没有值才删。DeleteRegKey /ifempty 只看子键、不看值，
; 会把只有默认值的键（比如别的程序给 .pdf 设的默认程序）也删掉，所以自己查：子键、前两个值（默认值也算一个）、默认值的内容。
; 用到 $R6-$R9。
!macro MagPdfDeleteKeyIfEmpty key
  EnumRegKey $R7 HKCU "${key}" 0
  EnumRegValue $R8 HKCU "${key}" 0
  EnumRegValue $R9 HKCU "${key}" 1
  ReadRegStr $R6 HKCU "${key}" ""
  ${If} "$R7$R8$R9$R6" == ""
    DeleteRegKey HKCU "${key}"
  ${EndIf}
!macroend

Function un.onInit
  !insertmacro SetContext

  !insertmacro MUI_UNGETLANGUAGE

  ${GetOptions} $CMDLINE "/P" $PassiveMode
  ${IfNot} ${Errors}
    StrCpy $PassiveMode 1
  ${EndIf}

  ; /UPDATE 是升级时安装程序静默调用旧卸载程序用的（见 RemovePreviousInstall）：只清旧文件，其余都不动
  ${GetOptions} $CMDLINE "/UPDATE" $UpdateMode
  ${IfNot} ${Errors}
    StrCpy $UpdateMode 1
  ${EndIf}

  ; “同时删除我的模板和设置”的勾选状态：没界面（静默、被动）时没人去勾，一直是 0
  StrCpy $DeleteAppDataCheckboxState 0
FunctionEnd

Section Uninstall

  !ifmacrodef NSIS_HOOK_PREUNINSTALL
    !insertmacro NSIS_HOOK_PREUNINSTALL
  !endif

  ; 程序开着就提示先关掉，不强行结束
  !insertmacro MagPdfRequireAppClosed un

  ; 只删自己装的文件，不整个目录 RMDir /r（用户可能把 MagPDF 装进了已经有别的东西的文件夹）
  ; Copy main executable
  Delete "$INSTDIR\${MAINBINARYNAME}.exe"

  ; Delete resources
  {{#each resources}}
    Delete "$INSTDIR\\{{this.[1]}}"
  {{/each}}

  ; Delete uninstaller
  Delete "$INSTDIR\uninstall.exe"

  ; 空了的子目录和安装目录删掉。RMDir 不带 /r：里面还有别人的文件就留着
  {{#each resources_ancestors}}
  RMDir "$INSTDIR\\{{this}}"
  {{/each}}
  RMDir "$INSTDIR"

  ; Remove shortcuts if not updating
  ${If} $UpdateMode <> 1
    !insertmacro DeleteAppUserModelId

    ; Remove start menu shortcut
    !insertmacro IsShortcutTarget "$SMPROGRAMS\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
    Pop $0
    ${If} $0 = 1
      !insertmacro UnpinShortcut "$SMPROGRAMS\${PRODUCTNAME}.lnk"
      Delete "$SMPROGRAMS\${PRODUCTNAME}.lnk"
    ${EndIf}

    ; Remove desktop shortcuts
    !insertmacro IsShortcutTarget "$DESKTOP\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
    Pop $0
    ${If} $0 = 1
      !insertmacro UnpinShortcut "$DESKTOP\${PRODUCTNAME}.lnk"
      Delete "$DESKTOP\${PRODUCTNAME}.lnk"
    ${EndIf}
  ${EndIf}

  ; Remove registry information for add/remove programs
  DeleteRegKey HKCU "${UNINSTKEY}"

  ; 记安装位置的键：升级时留着（新版本装完会再写），真卸载就删，不留残余。
  ; 上一级 Software\${MANUFACTURER} 只在里面什么都没有时才删。
  ${If} $UpdateMode <> 1
    DeleteRegKey HKCU "${MANUPRODUCTKEY}"
    !insertmacro MagPdfDeleteKeyIfEmpty "${MANUKEY}"
  ${EndIf}

  ; 用户数据（设置、模板、印章库、恢复文件、缓存）默认保留。只有同时满足下面三条才删：
  ; 卸载界面里勾了“同时删除我的模板和设置”；不是静默卸载（/S 永远不删）；不是升级时调用的（/UPDATE）。
  ${If} $DeleteAppDataCheckboxState = 1
  ${AndIfNot} ${Silent}
  ${AndIf} $UpdateMode <> 1
    SetShellVarContext current
    RmDir /r "$APPDATA\${DATADIRNAME}"
    RmDir /r "$LOCALAPPDATA\${DATADIRNAME}"
  ${EndIf}

  !ifmacrodef NSIS_HOOK_POSTUNINSTALL
    !insertmacro NSIS_HOOK_POSTUNINSTALL
  !endif

  ; Auto close if passive mode or updating
  ${If} $PassiveMode = 1
  ${OrIf} $UpdateMode = 1
    SetAutoClose true
  ${EndIf}
SectionEnd

Function RestorePreviousInstallLocation
  ReadRegStr $4 SHCTX "${MANUPRODUCTKEY}" ""
  StrCmp $4 "" +2 0
    StrCpy $INSTDIR $4
FunctionEnd

Function SkipIfPassive
  ${IfThen} $PassiveMode = 1  ${|} Abort ${|}
FunctionEnd
Function un.SkipIfPassive
  ${IfThen} $PassiveMode = 1  ${|} Abort ${|}
FunctionEnd

; 开始菜单快捷方式：直接放在“开始菜单\程序”下面，名字是 ${PRODUCTNAME}（官方模板的“开始菜单文件夹”页不要了）。
; 命令行带 /NS 就不建。
Function CreateStartMenuShortcut
  ${If} $NoShortcutMode = 1
    Return
  ${EndIf}
  CreateShortcut "$SMPROGRAMS\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
  !insertmacro SetLnkAppUserModelId "$SMPROGRAMS\${PRODUCTNAME}.lnk"
FunctionEnd

; 桌面快捷方式：只在结束页勾了“创建桌面快捷方式”才建。静默和被动安装不建。
Function CreateDesktopShortcut
  CreateShortcut "$DESKTOP\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
  !insertmacro SetLnkAppUserModelId "$DESKTOP\${PRODUCTNAME}.lnk"
FunctionEnd
