# 取 PDFium 预编译库，装到 third_party/ 下。两种风味（-Flavor）：
#   mag    默认。我们自己的修补版（magpdf-pdfium 仓库的 mag/main：上游 chromium/8138 加 14 个补丁，补丁清单和本地构建方法见
#          third_party/pdfium/README.md），从它的 GitHub Release 取，装到 third_party/pdfium-prebuilt/；
#          pdfium-sys 默认链接这里（方案 2.1、12：非引擎组成员不从源码构建 PDFium，靠它编译运行）。
#   stock  pdfium-binaries 发布的原版（chromium/8138），装到 third_party/pdfium-prebuilt-stock/，
#          只给往返对比的实验用（engine/magpdf-content/tools/run-experiments.ps1 的 -StockDir 默认指到这里）。
# 版本、地址和校验和固定在下面，升级时一起改。
#
# 修补版现在用的 Release 2026-12-25 发布（标签 v159.0.8138.0-mag.3）；换版本时标签、zip 名、$MagSha256 三样一起改，都要和 Release 一致。
#
# 用法：
#   pwsh scripts/fetch-pdfium-prebuilt.ps1 [-Force]                        # 修补版，从 Release 取
#   pwsh scripts/fetch-pdfium-prebuilt.ps1 -From <dist 目录或 zip> [-Force]   # 从本地构建装：不下载、不查校验和，打印 DLL 的 SHA-256
#   pwsh scripts/fetch-pdfium-prebuilt.ps1 -Flavor stock [-Force]          # 原版，装到 third_party/pdfium-prebuilt-stock/
# 目标目录里有 SOURCE.txt（风味、来源、DLL 的 SHA-256），三样都对得上就跳过，加 -Force 重装；
# 旧版脚本装的没有 SOURCE.txt、风味不对的，都会重新装（两种的 VERSION 内容一样，靠它分不出来）。
# 装的过程在 <目标目录>.partial 里做：下载、解压、核对 bin/pdfium.dll、lib/pdfium.dll.lib、VERSION 都在，
# 再整个换上去；中途失败不会留下装到一半的目录，原来装的也不会丢。
# -Dest 只给测试用（装到别的目录，不碰 third_party/pdfium-prebuilt*）。
# 代理：读取环境变量 HTTPS_PROXY（国内直连 GitHub Release 常超时）。
param(
    [ValidateSet('mag', 'stock')] [string]$Flavor = 'mag',
    [string]$From = '',
    [switch]$Force,
    [string]$Dest = ''
)
$ErrorActionPreference = 'Stop'

# 修补版：magpdf-pdfium 的 Release（third_party/pdfium/ci/build-pdfium.yml 打 v* 标签时发，zip 的内容就是 build.ps1 的 dist/）。
$MagRepo = 'jackwang0009/magpdf-pdfium'
$MagTag = 'v159.0.8138.0-mag.3'
$MagAsset = 'pdfium-win-x64-159.0.8138.0.zip'
# Release 里这个 zip 的 SHA-256（2026-12-25 发布时算的）。
$MagSha256 = 'BF3390715DEB1BA6E84C2D2C4D37CB0CED2CE33B91E5893EF0D666961199DF3F'

# 原版：pdfium-binaries 的 chromium/8138。
$StockRepo = 'bblanchon/pdfium-binaries'
$StockRelease = 'chromium/8138'
$StockAsset = 'pdfium-win-x64.tgz'
$StockSha256 = '8D48973E3EB472DDA0F5F2435E595AC043F9F2219DD71883392F549445AFA8A5'

# 两种的 VERSION 都是这个，所以另外写 SOURCE.txt 来分。
$ExpectedVersion = 'BUILD=8138'
# 装好的目录里必须有的文件。
$RequiredFiles = @('bin\pdfium.dll', 'lib\pdfium.dll.lib', 'VERSION')

$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path

function Resolve-Target([string]$Path) {
    $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Path).TrimEnd('\', '/')
}

function Get-DllSha256([string]$Dir) {
    (Get-FileHash -LiteralPath (Join-Path $Dir 'bin\pdfium.dll') -Algorithm SHA256).Hash
}

function Get-MissingFiles([string]$Dir) {
    @($RequiredFiles | Where-Object {
        $file = Join-Path $Dir $_
        -not ((Test-Path -LiteralPath $file -PathType Leaf) -and ((Get-Item -LiteralPath $file).Length -gt 0))
    })
}

function Assert-Layout([string]$Dir, [string]$What) {
    $missing = Get-MissingFiles $Dir
    if ($missing.Count -gt 0) {
        throw "$What 不是 PDFium 预编译库的布局，缺 $($missing -join '、')（$Dir）。要有 bin\pdfium.dll、lib\pdfium.dll.lib 和 VERSION；本地构建就是 third_party/pdfium/build.ps1 产出的 dist 目录。"
    }
}

# SOURCE.txt 是一行一个 key=value：flavor、source、dll_sha256、installed_at。
function Read-SourceFile([string]$Dir) {
    $info = @{}
    $file = Join-Path $Dir 'SOURCE.txt'
    if (Test-Path -LiteralPath $file -PathType Leaf) {
        foreach ($line in Get-Content -LiteralPath $file -Encoding UTF8) {
            $at = $line.IndexOf('=')
            if ($at -gt 0) { $info[$line.Substring(0, $at).Trim()] = $line.Substring($at + 1).Trim() }
        }
    }
    return $info
}

# 已经装好：文件齐，SOURCE.txt 里的风味和来源对得上，DLL 的 SHA-256 和记下的一样（知道要装的那个的话，也和它一样）。
function Test-Installed([string]$Dir, [string]$Source, [string]$NewDllSha256) {
    if (-not (Test-Path -LiteralPath $Dir -PathType Container)) { return $false }
    if (@(Get-MissingFiles $Dir).Count -gt 0) { return $false }
    $info = Read-SourceFile $Dir
    if ($info['flavor'] -ne $Flavor -or $info['source'] -ne $Source -or -not $info['dll_sha256']) { return $false }
    $now = Get-DllSha256 $Dir
    if ($now -ne $info['dll_sha256']) { return $false }
    if ($NewDllSha256 -and $now -ne $NewDllSha256) { return $false }
    return $true
}

function Save-Download([string]$Url, [string]$To) {
    Write-Host "下载 $Url"
    $curlArgs = @('-L', '--fail', '--retry', '3', '-o', $To, $Url)
    if ($env:HTTPS_PROXY) { $curlArgs = @('-x', $env:HTTPS_PROXY) + $curlArgs }
    & curl.exe @curlArgs
    if ($LASTEXITCODE -ne 0) { throw "下载失败（exit $LASTEXITCODE）：$Url" }
}

function Expand-Zip([string]$Zip, [string]$To) {
    try {
        Expand-Archive -LiteralPath $Zip -DestinationPath $To -Force
    } catch {
        throw "解压失败，$Zip 不是能用的 zip：$($_.Exception.Message)"
    }
}

# --- 装哪里、从哪里来 ---
if ($Dest) {
    $dest = Resolve-Target $Dest
} elseif ($Flavor -eq 'mag') {
    $dest = Join-Path $root 'third_party\pdfium-prebuilt'
} else {
    $dest = Join-Path $root 'third_party\pdfium-prebuilt-stock'
}
$work = "$dest.partial"
if ((Test-Path -LiteralPath $dest) -and -not (Test-Path -LiteralPath $dest -PathType Container)) {
    throw "$dest 是个文件，不是目录，不能装到这里"
}

$url = ''
$archive = ''
$expectedArchiveSha256 = ''
$isTgz = $false
$fromPath = ''
$fromIsDir = $false
if ($From) {
    $fromPath = Resolve-Target $From
    if (-not (Test-Path -LiteralPath $fromPath)) { throw "-From 指的路径不存在：$From" }
    $fromIsDir = Test-Path -LiteralPath $fromPath -PathType Container
    if (-not $fromIsDir -and [System.IO.Path]::GetExtension($fromPath) -ne '.zip') {
        throw "-From 只能是 dist 目录或 .zip 文件：$From"
    }
    $source = "local $fromPath"
} elseif ($Flavor -eq 'mag') {
    $source = "release https://github.com/$MagRepo/releases/tag/$MagTag"
    $url = "https://github.com/$MagRepo/releases/download/$MagTag/$MagAsset"
    $archive = $MagAsset
    $expectedArchiveSha256 = $MagSha256
} else {
    $escaped = [uri]::EscapeDataString($StockRelease)
    $source = "release https://github.com/$StockRepo/releases/tag/$escaped"
    $url = "https://github.com/$StockRepo/releases/download/$escaped/$StockAsset"
    $archive = $StockAsset
    $expectedArchiveSha256 = $StockSha256
    $isTgz = $true
}
# 不带 -From 的下载没有校验和就不下：在动手之前停下来，原来装的一点没动。
if (-not $From -and -not $expectedArchiveSha256) {
    throw ("脚本里没有修补版（$MagRepo 的 $MagTag）的 SHA-256（`$MagSha256 是空的），不能下载。发布了 Release 就把 zip 的 SHA-256 填进去；`n" +
        "还没发布的话用 -From 指到本地构建的 dist 目录（或同样布局的 zip）：`n" +
        "  pwsh scripts/fetch-pdfium-prebuilt.ps1 -From <third_party/pdfium/build.ps1 构建出的 dist>`n" +
        "构建方法见 third_party/pdfium/README.md。只要原版的话加 -Flavor stock（装到 third_party/pdfium-prebuilt-stock/，用它编译要设 PDFIUM_PREBUILT_DIR）。")
}

# --- 已经装好就跳过（-From 指到 zip 的要解开才知道 DLL 是哪个，放到后面判断）---
$fromIsZip = $From -and -not $fromIsDir
$newDllSha256 = ''
if ($From -and $fromIsDir) {
    Assert-Layout $fromPath '-From 指的目录'
    $newDllSha256 = Get-DllSha256 $fromPath
}
if (-not $Force -and -not $fromIsZip -and (Test-Installed $dest $source $newDllSha256)) {
    Write-Host "pdfium-prebuilt（$Flavor）已经装在 $dest，$source，跳过（加 -Force 重新装）"
    Write-Host "DLL SHA-256：$(Get-DllSha256 $dest)"
    exit 0
}

# --- 装：先在 $work 里准备好，核对完才换上去 ---
if (Test-Path -LiteralPath $work) { Remove-Item -LiteralPath $work -Recurse -Force }
New-Item -ItemType Directory -Path $work -Force | Out-Null
$keepWork = $false
$skipped = $false
$dllSha256 = ''
try {
    $stage = Join-Path $work 'new'
    New-Item -ItemType Directory -Path $stage | Out-Null

    if ($From -and $fromIsDir) {
        Write-Host "从本地目录复制 $fromPath"
        Get-ChildItem -LiteralPath $fromPath -Force | Copy-Item -Destination $stage -Recurse -Force
    } else {
        if ($From) {
            $archivePath = $fromPath
            Write-Host "从本地 zip 解压 $fromPath"
        } else {
            $archivePath = Join-Path $work $archive
            Save-Download $url $archivePath
            $actual = (Get-FileHash -LiteralPath $archivePath -Algorithm SHA256).Hash
            if ($actual -ne $expectedArchiveSha256) {
                throw "SHA-256 不匹配：期望 $expectedArchiveSha256，实际 $actual（$url）"
            }
        }
        if ($isTgz) {
            & tar -xzf $archivePath -C $stage
            if ($LASTEXITCODE -ne 0) { throw "解压失败（tar exit $LASTEXITCODE）：$archivePath" }
        } else {
            Expand-Zip $archivePath $stage
        }
    }

    # zip 里多包了一层目录（比如整个 dist 文件夹压成的）：进到里面找。
    if (@(Get-MissingFiles $stage).Count -gt 0) {
        $inner = @(Get-ChildItem -LiteralPath $stage -Force)
        if ($inner.Count -eq 1 -and $inner[0].PSIsContainer) { $stage = $inner[0].FullName }
    }
    Assert-Layout $stage $(if ($From) { '-From 指的内容' } else { '下载的压缩包' })

    $dllSha256 = Get-DllSha256 $stage
    if (-not $Force -and $fromIsZip -and (Test-Installed $dest $source $dllSha256)) {
        $skipped = $true
    } else {
        $versionFile = Join-Path $stage 'VERSION'
        if (-not (Select-String -LiteralPath $versionFile -Pattern $ExpectedVersion -SimpleMatch -Quiet)) {
            $message = "VERSION 里没有 $ExpectedVersion：这不是仓库固定的 PDFium chromium/8138（pdfium-sys 的绑定和往返基线都是按它做的）"
            if ($From) { Write-Warning $message } else { throw $message }
        }

        $sourceLines = @("flavor=$Flavor", "source=$source", "dll_sha256=$dllSha256", "installed_at=$((Get-Date).ToString('o'))")
        [System.IO.File]::WriteAllLines((Join-Path $stage 'SOURCE.txt'), $sourceLines, (New-Object System.Text.UTF8Encoding($false)))

        # 换上去：旧的整个改名挪开，新的改名进来，新的进不来就把旧的放回去。
        # 用 .NET 的 Directory.Move，它就是一次改名，要么成要么不成。不用 Move-Item：它改名失败时会退回“复制再删除”，
        # 目录里有文件被占着（编译或测试还在跑）的话，删到一半停下，留下缺了一块的目录。
        $old = Join-Path $work 'old'
        $hadOld = Test-Path -LiteralPath $dest
        if ($hadOld) {
            try {
                [System.IO.Directory]::Move($dest, $old)
            } catch {
                throw "换不掉原来装的 $dest（里面的文件正被别的程序用着？比如编译或测试还在跑），什么都没改：$($_.Exception.Message)"
            }
        }
        try {
            [System.IO.Directory]::Move($stage, $dest)
        } catch {
            $moveError = $_.Exception.Message
            if ($hadOld) {
                try {
                    [System.IO.Directory]::Move($old, $dest)
                } catch {
                    $keepWork = $true
                    throw "装上新的失败（$moveError），原来装的也没能放回去，留在 $old：$($_.Exception.Message)"
                }
            }
            throw "装上新的失败（$moveError）。原来装的已放回 $dest。"
        }
    }
} finally {
    if (-not $keepWork -and (Test-Path -LiteralPath $work)) {
        Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
        if (Test-Path -LiteralPath $work) { Write-Warning "临时目录没删干净，可以手动删掉：$work" }
    }
}

if ($skipped) {
    Write-Host "pdfium-prebuilt（$Flavor）已经装在 $dest，$source，DLL 一样，跳过（加 -Force 重新装）"
} else {
    Write-Host "已安装到 $dest（$Flavor，$source）"
    Get-Content -LiteralPath (Join-Path $dest 'VERSION') | Write-Host
}
Write-Host "DLL SHA-256：$dllSha256"
