<#
  一键准备：让拿到这个项目的人跑一次就能用。

  做四件事：
    1. 找一个装了 faster-whisper 的 Python；没有就在项目里建 venv 并装依赖
    2. 准备模型（没有就下载；已有配置里的模型就沿用）
    3. 写 server/config.json（模型路径、设备、yt-dlp 路径）
    4. 注册 native messaging host（扩展才能免手动启动服务）

  用法：
      setup.bat                       # 普通用法（自动检查 + 补齐）
      setup.bat -Model medium         # 指定模型：small / medium / large-v3
      setup.bat -PythonPath "C:\...\python.exe"
      setup.bat -SkipModel            # 不下载模型（已有模型目录时用）
      setup.bat -NoNativeHost         # 只准备环境，不注册 native host
#>
param(
    [string]$PythonPath = "",
    [string]$Model = "",
    [switch]$SkipModel,
    [switch]$NoNativeHost
)

$ErrorActionPreference = "Stop"
$root = $PSScriptRoot
$configPath = Join-Path $root "server\config.json"
$downloadScript = Join-Path $root "tools\download-model.py"

Write-Host ""
Write-Host "== B站本地实时字幕 · 环境准备 ==" -ForegroundColor Cyan
Write-Host "项目目录: $root"
Write-Host ""

# ------------------------------------------------------------------ 找 python ---
function Test-PythonHasWhisper([string]$exe) {
    try {
        $probe = & $exe -c "import importlib.util;print(1 if importlib.util.find_spec('faster_whisper') else 0)" 2>$null
        return ("$probe".Trim() -eq "1")
    } catch {
        return $false
    }
}

$candidates = @()
if ($PythonPath) { $candidates += $PythonPath }
$candidates += (Join-Path $root "venv\Scripts\python.exe")
if (Test-Path (Join-Path $root "native-host\python-path.txt")) {
    $candidates += (Get-Content (Join-Path $root "native-host\python-path.txt") -Raw).Trim()
}
$candidates += "E:\Software\pytools\whisper-venv\Scripts\python.exe"
$systemPython = (Get-Command python -ErrorAction SilentlyContinue)
if ($systemPython) { $candidates += $systemPython.Source }

$python = $null
foreach ($candidate in $candidates) {
    if ($candidate -and (Test-Path $candidate) -and (Test-PythonHasWhisper $candidate)) {
        $python = $candidate
        break
    }
}

# 找一块 NVIDIA 显卡，决定装不装 CUDA 版依赖
$nvidia = Get-CimInstance Win32_VideoController -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -match "NVIDIA" } | Select-Object -First 1
$hasGpu = [bool]$nvidia
Write-Host ("显卡: " + $(if ($hasGpu) { $nvidia.Name + "（会用 CUDA）" } else { "没检测到 NVIDIA，走 CPU（慢一些）" }))

if (-not $python) {
    Write-Host ""
    Write-Host "没找到装了 faster-whisper 的 Python，在项目里建一个 venv..." -ForegroundColor Yellow

    $base = $null
    $pyLauncher = (Get-Command py -ErrorAction SilentlyContinue)
    if ($pyLauncher) {
        $base = $pyLauncher.Source
        $baseArgs = @("-3", "-m", "venv")
    } elseif ($systemPython) {
        $base = $systemPython.Source
        $baseArgs = @("-m", "venv")
    }
    if (-not $base) {
        Write-Host "[错误] 这台机器没有 Python。请先从 https://www.python.org/downloads/ 装 Python 3.10+，再重新运行 setup.bat。" -ForegroundColor Red
        exit 1
    }

    $venvDir = Join-Path $root "venv"
    & $base @baseArgs $venvDir
    if ($LASTEXITCODE -ne 0) { Write-Host "[错误] 创建 venv 失败。" -ForegroundColor Red; exit 1 }

    $python = Join-Path $venvDir "Scripts\python.exe"
    & $python -m pip install --upgrade pip
    $packages = @("faster-whisper", "yt-dlp", "zhconv")
    if ($hasGpu) { $packages += @("nvidia-cublas-cu12", "nvidia-cudnn-cu12") }
    Write-Host ("安装依赖: " + ($packages -join ", "))
    & $python -m pip install @packages
    if ($LASTEXITCODE -ne 0) { Write-Host "[错误] 依赖安装失败，检查网络（可配 pip 镜像）。" -ForegroundColor Red; exit 1 }
}

Write-Host "python: $python" -ForegroundColor Green
& $python -c "import sys; print('版本:', sys.version.split()[0])"

# -------------------------------------------------------------------- 模型 ---
$config = [ordered]@{
    host = "127.0.0.1"
    port = 8765
    model = ""
    device = $(if ($hasGpu) { "cuda" } else { "cpu" })
    compute_type = $(if ($hasGpu) { "float16" } else { "int8" })
    language = "zh"
    beam_size = 5
    vad_filter = $false
    condition_on_previous_text = $false
    initial_prompt = "以下是普通话的句子，请使用简体中文输出。"
    ytdlp = "yt-dlp"
    cookies_from_browser = ""
    cache_dir = "cache"
    keep_audio = $false
    download_timeout = 900
    preheat = $false
    idle_unload_minutes = 10
    exit_after_idle_minutes = 5
    simplified_chinese = $true
}
if (Test-Path $configPath) {
    try {
        $existing = Get-Content $configPath -Raw | ConvertFrom-Json
        foreach ($property in $existing.PSObject.Properties) {
            if ($config.Contains($property.Name)) { $config[$property.Name] = $property.Value }
        }
    } catch {
        Write-Host "[警告] 现有 config.json 解析失败，将重写" -ForegroundColor Yellow
    }
}

$modelDir = $config["model"]
if ($Model) {
    $modelDir = Join-Path $root "models\whisper-$Model"
} elseif (-not $modelDir -or -not (Test-Path (Join-Path $modelDir "model.bin"))) {
    $Model = "small"
    $modelDir = Join-Path $root "models\whisper-$Model"
}

if (-not $SkipModel -and -not (Test-Path (Join-Path $modelDir "model.bin"))) {
    if (-not (Test-Path $downloadScript)) {
        Write-Host "[错误] 找不到 tools\download-model.py" -ForegroundColor Red
        exit 1
    }
    Write-Host ""
    Write-Host "下载模型到 $modelDir（走 hf-mirror，几分钟）..." -ForegroundColor Yellow
    $env:HF_ENDPOINT = "https://hf-mirror.com"
    & $python $downloadScript --repo "Systran/faster-whisper-$Model" --dest $modelDir
    if ($LASTEXITCODE -ne 0) {
        Write-Host "[错误] 模型下载失败。可以手动重试：$python tools\download-model.py --repo Systran/faster-whisper-$Model --dest `"$modelDir`"" -ForegroundColor Red
        exit 1
    }
}

$config["model"] = $modelDir

# venv 里的 yt-dlp 不在 PATH 上，直接把绝对路径写进配置
$ytdlp = Join-Path (Split-Path $python) "yt-dlp.exe"
if (Test-Path $ytdlp) { $config["ytdlp"] = $ytdlp }

$config | ConvertTo-Json -Depth 5 | Set-Content $configPath -Encoding utf8
Write-Host "已写配置: $configPath" -ForegroundColor Green
Write-Host ("模型: " + $modelDir)

# --------------------------------------------------------- native messaging ---
if (-not $NoNativeHost) {
    $installer = Join-Path $root "native-host\install.ps1"
    if (Test-Path $installer) {
        Write-Host ""
        Write-Host "注册 native messaging host（让扩展能自动拉起服务）..." -ForegroundColor Yellow
        & $installer -PythonPath $python
    } else {
        Write-Host "[警告] 找不到 native-host\install.ps1，跳过注册。" -ForegroundColor Yellow
    }
}

Write-Host ""
Write-Host "全部完成。" -ForegroundColor Green
Write-Host ""
Write-Host "接下来："
Write-Host "  1. 打开 edge://extensions （Chrome 用 chrome://extensions），开启「开发人员模式」"
Write-Host "  2. 点「加载解压缩的扩展」，选：$root\extension"
Write-Host "  3. 打开 B 站视频页 → 点扩展图标开启总开关 → 点视频右上角「▶ 本地字幕」"
Write-Host ""
