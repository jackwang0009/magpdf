; MagPDF 的安装钩子（tauri.conf.json 的 bundle.windows.nsis.installerHooks）。
; 模板在 installer.nsi 里按名字调用 NSIS_HOOK_POSTINSTALL、NSIS_HOOK_POSTUNINSTALL。
; 本文件必须带 UTF-8 BOM：NSIS 按 BOM 判断编码，没有 BOM 的话中文注释和字符串会被当成 ANSI 读成乱码。
;
; 文件关联：只在“打开方式”里登记，不抢默认程序（Tauri 自带的 fileAssociations 会改 .pdf 的默认 ProgID，所以不用）。
; 安装时只写下面这几项（全部在 HKCU 下，当前用户）：
;   HKCU\Software\Classes\Applications\magpdf-desktop.exe
;       FriendlyAppName = MagPDF
;       SupportedTypes\.pdf = ""
;       shell\open\command\(默认) = "<安装目录>\magpdf-desktop.exe" "%1"
;   HKCU\Software\Classes\MagPDF.PDF                      自己的 ProgID
;       (默认) = PDF 文档（MagPDF）
;       DefaultIcon\(默认) = "<安装目录>\magpdf-desktop.exe",0
;       shell\open\command\(默认) = "<安装目录>\magpdf-desktop.exe" "%1"
;   HKCU\Software\Classes\.pdf\OpenWithProgids\MagPDF.PDF = ""   在 .pdf 的“打开方式”列表里加自己；不动 .pdf 的默认值
; 卸载时只删上面这些：应用登记和 ProgID 要 command 还指着自己的程序（或者已经没有）才删；
; .pdf\OpenWithProgids 和 .pdf 两个键删掉自己那一项后，里面还有别的东西就留着。别的程序写在 .pdf 下面的东西一个不动。
; 升级时（旧卸载程序带 /UPDATE 运行）不删，新版本装完会再写。
; .maglic 还没有授权功能，不登记。

!macro NSIS_HOOK_POSTINSTALL
  ; 应用登记：出现在“打开方式 → 选择其他应用”里
  WriteRegStr HKCU "Software\Classes\Applications\${MAINBINARYNAME}.exe" "FriendlyAppName" "${PRODUCTNAME}"
  WriteRegStr HKCU "Software\Classes\Applications\${MAINBINARYNAME}.exe\SupportedTypes" ".pdf" ""
  WriteRegStr HKCU "Software\Classes\Applications\${MAINBINARYNAME}.exe\shell\open\command" "" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\""

  ; 自己的 ProgID
  WriteRegStr HKCU "Software\Classes\MagPDF.PDF" "" "$(pdfProgIdName)"
  WriteRegStr HKCU "Software\Classes\MagPDF.PDF\DefaultIcon" "" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\",0"
  WriteRegStr HKCU "Software\Classes\MagPDF.PDF\shell\open\command" "" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\""

  ; 加进 .pdf 的“打开方式”列表（只写自己的一个值）
  WriteRegStr HKCU "Software\Classes\.pdf\OpenWithProgids" "MagPDF.PDF" ""

  ; 通知资源管理器关联有变（SHCNE_ASSOCCHANGED、SHCNF_FLUSH）
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0x1000, p 0, p 0)'
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $UpdateMode <> 1
    ; 应用登记：command 还指着自己的程序才删
    ReadRegStr $R0 HKCU "Software\Classes\Applications\${MAINBINARYNAME}.exe\shell\open\command" ""
    ${If} $R0 == "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\""
      DeleteRegKey HKCU "Software\Classes\Applications\${MAINBINARYNAME}.exe"
    ${EndIf}

    ; 自己的 ProgID：command 指着自己的程序，或者 ProgID 已经没有了，才清自己的东西
    ReadRegStr $R0 HKCU "Software\Classes\MagPDF.PDF\shell\open\command" ""
    ${If} $R0 == ""
    ${OrIf} $R0 == "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\""
      DeleteRegKey HKCU "Software\Classes\MagPDF.PDF"
      DeleteRegValue HKCU "Software\Classes\.pdf\OpenWithProgids" "MagPDF.PDF"
      ; 这两个键可能是我们建的，也可能原来就有（别的程序的东西）：里面一点东西都没有才删
      !insertmacro MagPdfDeleteKeyIfEmpty "Software\Classes\.pdf\OpenWithProgids"
      !insertmacro MagPdfDeleteKeyIfEmpty "Software\Classes\.pdf"
    ${EndIf}

    System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0x1000, p 0, p 0)'
  ${EndIf}
!macroend
