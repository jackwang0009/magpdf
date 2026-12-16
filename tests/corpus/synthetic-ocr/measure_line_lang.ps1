<#
.SYNOPSIS
  量按行复核语言（--lang auto）对速度和内存的影响：同一批图，zh 和 auto 轮流各跑 -Passes 遍（V09 报告 8.7、9.1 的补记）。

.DESCRIPTION
  每一遍起一个 magpdf-cli 进程，把挑出来的图（默认和准确率评测是同一批：300 dpi 干净、300 dpi 噪声、200 dpi
  噪声、仿拍照 300 万像素，三种页面语言，共 360 张）一张接一张识别完。zh 和 auto 轮流跑（zh、auto、zh、auto……），
  机器忙闲的变化摊在两边。每一遍记：
    系统 CPU 占用（启动前取样 1 秒；别的任务占了多少）
    进程的墙上时间、CPU 时间、峰值工作集
    每页的识别耗时（结果 JSON 里的 timings.total：从位图转换到出结果，不含读文件解码）、解码耗时、挑了几行、采用几行
    英文模型的加载耗时（auto 里第一次用到它的那一页的 timings.rec_en_load）
  结果写成 out/<Name>/timing.json，统计用 line_lang_timing.py。

  -Threads 是每个会话的线程数，默认 4：引擎进程里后台识别就用最多 4 个线程（engine-proc 的 ocr.rs）。
  评测最多占 6 个线程，所以一次只跑一个进程。

  -SpeedPages：另外把 out/speed 里 V09 量速度用的三页（中文合同、英文提单、30 行货物的英文装箱单，300 dpi 噪声）
  各连着识别 -Repeat 次，zh 和 auto 轮流，和 V09 报告第 12 节同一批页对着看。

.EXAMPLE
  ./tests/corpus/synthetic-ocr/measure_line_lang.ps1
  ./tests/corpus/synthetic-ocr/measure_line_lang.ps1 -Passes 3 -Threads 6 -Name ol-timing-t6
#>
param(
    [string]$Name = 'ol-timing',
    [string[]]$Filter = @('*_clean_300', '*_noise_300', '*_noise_200', '*_photo_3mp'),
    [ValidateRange(1, 6)] [int]$Passes = 2,
    [ValidateRange(1, 6)] [int]$Threads = 4,
    [string]$Cli = '',
    [switch]$SpeedPages,
    [ValidateRange(3, 20)] [int]$Repeat = 6,
    # 再加一种配置 auto-nums：纯数字的行也复核（--line-min-letters 0，按行复核第一版的挑法），看这类行占多少时间
    [switch]$WithNumberLines
)
$ErrorActionPreference = 'Stop'
$root = Resolve-Path (Join-Path $PSScriptRoot '..\..\..')
$out = Join-Path $PSScriptRoot 'out'
$images = Join-Path $out 'images'
if (-not (Test-Path (Join-Path $out 'Label.txt'))) { throw "没有合成样本，先运行 python $PSScriptRoot\gen_synthetic.py" }
if (-not $Cli) { $Cli = Join-Path $root 'target\release\magpdf-cli.exe' }
if (-not (Test-Path $Cli)) { throw "找不到 $Cli，先 cargo build -p magpdf-cli --release" }
if ($Name -in 'images', 'speed') { throw "输出目录不能叫 $Name" }

$work = Join-Path $out $Name
Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue
$inDir = Join-Path $work 'in'
New-Item -ItemType Directory -Force $inDir | Out-Null
$picked = @(Get-ChildItem $images -File | Where-Object {
    $item = $_
    $item.Extension -in '.png', '.jpg', '.jpeg' -and ($Filter | Where-Object { $item.BaseName -like $_ })
} | Sort-Object Name)
if ($picked.Count -eq 0) { throw "过滤条件 $($Filter -join ', ') 没有匹配到图片" }
foreach ($f in $picked) { New-Item -ItemType HardLink -Path (Join-Path $inDir $f.Name) -Target $f.FullName | Out-Null }

function CpuLoad {
    try { [Math]::Round((Get-Counter '\Processor(_Total)\% Processor Time').CounterSamples.CookedValue, 1) } catch { $null }
}

# 跑一个进程，返回墙上时间、峰值工作集、CPU 时间。
function Invoke-Cli([string[]]$ArgList, [string]$Log) {
    $sw = [Diagnostics.Stopwatch]::StartNew()
    $p = Start-Process -FilePath $Cli -ArgumentList $ArgList -NoNewWindow -PassThru `
        -RedirectStandardOutput $Log -RedirectStandardError "$Log.err"
    $peak = 0
    while (-not $p.HasExited) {
        try { $p.Refresh(); $peak = [Math]::Max($peak, $p.PeakWorkingSet64) } catch {}
        Start-Sleep -Milliseconds 20
    }
    $p.WaitForExit()
    $sw.Stop()
    if ($p.ExitCode -ne 0) {
        Get-Content "$Log.err" | Select-Object -Last 10
        throw "magpdf-cli 退出码 $($p.ExitCode)：$($ArgList -join ' ')"
    }
    $cpuMs = try { $p.TotalProcessorTime.TotalMilliseconds } catch { $null }
    [pscustomobject]@{ WallMs = $sw.Elapsed.TotalMilliseconds; PeakMb = $peak / 1MB; CpuMs = $cpuMs }
}

# 读一个输出目录里的每页结果。
function Read-Pages([string]$PredDir) {
    Get-ChildItem $PredDir -Filter '*.json' | Sort-Object Name | ForEach-Object {
        $j = Get-Content $_.FullName -Raw -Encoding UTF8 | ConvertFrom-Json
        $t = $j.timings
        $rc = $j.recheck
        [ordered]@{
            stem           = $_.BaseName
            lines          = @($j.lines).Count
            total_ms       = $t.total
            det_ms         = $t.det.resize + $t.det.infer + $t.det.postprocess
            cls_ms         = $t.cls
            rec_ms         = $t.rec
            rec_en_ms      = [double]$t.rec_en
            rec_en_load_ms = [double]$t.rec_en_load
            acquire_ms     = $j.acquire
            picked         = if ($rc) { [int]$rc.picked } else { 0 }
            adopted        = if ($rc) { [int]$rc.adopted } else { 0 }
            disagreed      = if ($rc) { [int]$rc.disagreed } else { 0 }
            load_total_ms  = $j.load_timings.total
            runs_total_ms  = @($j.runs | ForEach-Object { $_.total })
        }
    }
}

$modes = @(
    @{ name = 'zh'; args = @('--lang', 'zh') },
    @{ name = 'auto'; args = @('--lang', 'auto') }
)
if ($WithNumberLines) { $modes += @{ name = 'auto-nums'; args = @('--lang', 'auto', '--line-min-letters', '0') } }
$runs = @()
$threadArgs = @('--threads', "$Threads")
for ($pass = 1; $pass -le $Passes; $pass++) {
    foreach ($m in $modes) {
        $mode = $m.name
        $tag = "p$pass-$mode"
        $predDir = Join-Path $work "pred-$tag"
        New-Item -ItemType Directory -Force $predDir | Out-Null
        $cpu = CpuLoad
        $r = Invoke-Cli (@('ocr', $inDir, '--json', $predDir) + $m.args + $threadArgs) (Join-Path $work "run-$tag.log")
        $pages = @(Read-Pages $predDir)
        $runs += [ordered]@{
            kind = 'set'; mode = $mode; pass = $pass; threads = $Threads; images = $pages.Count
            system_cpu_before_pct = $cpu
            wall_s = [Math]::Round($r.WallMs / 1000, 2); cpu_s = [Math]::Round($r.CpuMs / 1000, 2); peak_mb = [Math]::Round($r.PeakMb, 1)
            pages = $pages
        }
        "{0}：{1} 张，墙上 {2} s，CPU {3} s，峰值 {4} MB，启动前系统 CPU {5}%" -f $tag, $pages.Count, [Math]::Round($r.WallMs / 1000, 1), [Math]::Round($r.CpuMs / 1000, 1), [Math]::Round($r.PeakMb), $cpu
        Remove-Item -Recurse -Force $predDir
        @{ meta = @{ name = $Name; filter = $Filter; threads = $Threads; passes = $Passes; cli = "$Cli"; runs_completed = $runs.Count }; runs = $runs } |
            ConvertTo-Json -Depth 8 | Set-Content (Join-Path $work 'timing.json') -Encoding utf8
    }
}

if ($SpeedPages) {
    $speed = Join-Path $out 'speed'
    $speedIn = Join-Path $work 'speed-in'
    New-Item -ItemType Directory -Force $speedIn | Out-Null
    foreach ($n in 'speed_zh_contract', 'speed_en_bl', 'speed_en_packing_dense') {
        $f = Join-Path $speed "${n}_noise_300.png"
        if (-not (Test-Path $f)) { throw "缺少 $f（out/speed 是 gen_synthetic.py --sets speed 生成的）" }
        New-Item -ItemType HardLink -Path (Join-Path $speedIn (Split-Path $f -Leaf)) -Target $f | Out-Null
    }
    for ($pass = 1; $pass -le $Passes; $pass++) {
        foreach ($m in $modes) {
            $mode = $m.name
            $tag = "speed-p$pass-$mode"
            $predDir = Join-Path $work "pred-$tag"
            New-Item -ItemType Directory -Force $predDir | Out-Null
            $cpu = CpuLoad
            $r = Invoke-Cli (@('ocr', $speedIn, '--json', $predDir) + $m.args + @('--repeat', "$Repeat") + $threadArgs) (Join-Path $work "run-$tag.log")
            $pages = @(Read-Pages $predDir)
            $runs += [ordered]@{
                kind = 'speed'; mode = $mode; pass = $pass; threads = $Threads; repeat = $Repeat; images = $pages.Count
                system_cpu_before_pct = $cpu
                wall_s = [Math]::Round($r.WallMs / 1000, 2); cpu_s = [Math]::Round($r.CpuMs / 1000, 2); peak_mb = [Math]::Round($r.PeakMb, 1)
                pages = $pages
            }
            "{0}：{1} 页各 {2} 次，墙上 {3} s，峰值 {4} MB，启动前系统 CPU {5}%" -f $tag, $pages.Count, $Repeat, [Math]::Round($r.WallMs / 1000, 1), [Math]::Round($r.PeakMb), $cpu
            Remove-Item -Recurse -Force $predDir
            @{ meta = @{ name = $Name; filter = $Filter; threads = $Threads; passes = $Passes; cli = "$Cli"; runs_completed = $runs.Count }; runs = $runs } |
                ConvertTo-Json -Depth 8 | Set-Content (Join-Path $work 'timing.json') -Encoding utf8
        }
    }
}
"结果：$(Join-Path $work 'timing.json')；统计：python line_lang_timing.py $(Join-Path $work 'timing.json')"
