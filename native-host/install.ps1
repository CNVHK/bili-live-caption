<#
  一次性安装脚本：把「本地字幕后端」注册成浏览器能调用的 Native Messaging Host。
  之后扩展在需要时会自动拉起 server.py，你不需要再手动开 start-server.bat。

  用法（在项目根目录）：
      powershell -ExecutionPolicy Bypass -File native-host\install.ps1
      # 指定 python（默认自动找 whisper venv）：
      ... -PythonPath "C:\path\to\python.exe"
#>
param(
    [string]$PythonPath = "",
    # 扩展固定 ID：manifest.json 里写死了公钥，所有人装都是这个 ID
    [string]$ExtensionId = "gaolppahglpffklopbcmopmkilnekcjj"
)

$ErrorActionPreference = "Stop"

$nativeDir = $PSScriptRoot
$root = Split-Path -Parent $nativeDir
$hostBat = Join-Path $nativeDir "host.bat"
$hostPy = Join-Path $nativeDir "host.py"
$pyFile = Join-Path $nativeDir "python-path.txt"
$manifestPath = Join-Path $nativeDir "com.bili.livecaption.json"

Write-Host "== B站本地实时字幕 · Native Host 安装 ==" -ForegroundColor Cyan
Write-Host "项目目录: $root"

# ---------------------------------------------------------------- 找 python ---
$candidates = @()
if ($PythonPath) { $candidates += $PythonPath }
if (Test-Path $pyFile) { $candidates += (Get-Content $pyFile -Raw).Trim() }
$candidates += @(
    "E:\Software\pytools\whisper-venv\Scripts\python.exe",
    (Join-Path $root "venv\Scripts\python.exe")
)
$cmd = Get-Command python -ErrorAction SilentlyContinue
if ($cmd) { $candidates += $cmd.Source }

$python = $null
foreach ($candidate in $candidates) {
    if ($candidate -and (Test-Path $candidate)) { $python = $candidate; break }
}

if (-not $python) {
    Write-Host "[错误] 找不到 python.exe，请指定：-PythonPath <路径>" -ForegroundColor Red
    Write-Host "      需要装了 faster-whisper 的那个解释器（本项目用 E:\Software\pytools\whisper-venv）。"
    exit 1
}

Write-Host "python: $python"
try {
    $version = & $python -c "import sys; print(sys.version.split()[0])"
    Write-Host "版本: $version"
} catch {
    Write-Host "[错误] 这个 python 跑不起来：$python" -ForegroundColor Red
    exit 1
}

# 检查 faster-whisper 是否能导入（能导入才说明选对了解释器）
$hasWhisper = & $python -c "import importlib.util,sys; print('yes' if importlib.util.find_spec('faster_whisper') else 'no')" 2>$null
if ($hasWhisper -ne "yes") {
    Write-Host "[警告] 这个 python 里没有 faster-whisper，转写会失败。" -ForegroundColor Yellow
    Write-Host "       请用装了 faster-whisper 的环境，或用 start-server.bat 手动启动。"
}

# ------------------------------------------------- 编译无控制台的 host.exe ---
$hostExe = Join-Path $nativeDir "host.exe"
$csc = "C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if (-not (Test-Path $csc)) { $csc = "C:\Windows\Microsoft.NET\Framework\v4.0.30319\csc.exe" }

$hostPath = $hostBat
if (Test-Path $csc) {
    Write-Host "编译 native host（GUI 子系统，不会弹黑窗）..."
    $compileOutput = & $csc /nologo /target:winexe /optimize "/out:$hostExe" (Join-Path $nativeDir "host.cs") 2>&1
    if ($LASTEXITCODE -eq 0 -and (Test-Path $hostExe)) {
        $hostPath = $hostExe
        Write-Host "已生成: $hostExe" -ForegroundColor Green
    } else {
        Write-Host "[警告] 编译 host.exe 失败，退回 host.bat（可能会闪黑窗）" -ForegroundColor Yellow
        Write-Host ($compileOutput | Out-String)
    }
} else {
    Write-Host "[警告] 找不到 csc.exe，退回 host.bat（可能会闪黑窗）" -ForegroundColor Yellow
}

# ------------------------------------------------------------- 写 host 配置 ---
[System.IO.File]::WriteAllText($pyFile, $python, [System.Text.UTF8Encoding]::new($false))

$manifest = [ordered]@{
    name            = "com.bili.livecaption"
    description     = "B站本地实时字幕 · 本地服务管理"
    path            = $hostPath
    type            = "stdio"
    allowed_origins = @("chrome-extension://$ExtensionId/")
}
$json = $manifest | ConvertTo-Json -Depth 5
[System.IO.File]::WriteAllText($manifestPath, $json, [System.Text.UTF8Encoding]::new($false))
Write-Host "已写: $manifestPath"

# ------------------------------------------------------------------ 注册表 ---
$browsers = @(
    @{ Name = "Chrome"; Key = "Software\Google\Chrome\NativeMessagingHosts\com.bili.livecaption" },
    @{ Name = "Edge"; Key = "Software\Microsoft\Edge\NativeMessagingHosts\com.bili.livecaption" },
    @{ Name = "Chromium"; Key = "Software\Chromium\NativeMessagingHosts\com.bili.livecaption" }
)
foreach ($browser in $browsers) {
    $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($browser.Key)
    $key.SetValue("", $manifestPath)
    $key.Close()
    Write-Host "已注册 $($browser.Name): HKCU\$($browser.Key)" -ForegroundColor Green
}

Write-Host ""
Write-Host "完成。接下来：" -ForegroundColor Cyan
Write-Host "  1. 打开 edge://extensions （或 chrome://extensions）"
Write-Host "  2. 移除旧的「B站本地实时字幕」条目（如果之前装过），重新「加载解压缩的扩展」→ 选 $root\extension"
Write-Host "  3. 打开 B 站视频页，点扩展图标 → 打开开关；服务会自动启动，不用再开 bat"
Write-Host ""
Write-Host "扩展 ID 应该是：$ExtensionId" -ForegroundColor DarkGray
