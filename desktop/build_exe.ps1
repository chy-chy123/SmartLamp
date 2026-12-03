# 一键打包 SmartLamp Hub 独立 Windows 桌面客户端 (.exe)
# 用法：powershell -ExecutionPolicy Bypass -File desktop/build_exe.ps1 -DefaultServer "http://<你的服务器IP>:8080"
param(
    [string]$DefaultServer = ""
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$py = Join-Path $root ".venv\Scripts\python.exe"
if (-not (Test-Path $py)) { $py = "python" }

Write-Host "[1/2] 检查 PyInstaller（如未安装将自动安装）..." -ForegroundColor Cyan
& $py -c "import importlib.util, sys; sys.exit(0 if importlib.util.find_spec('PyInstaller') else 1)"
if ($LASTEXITCODE -ne 0) {
    & $py -m pip install pyinstaller
    if ($LASTEXITCODE -ne 0) { throw "PyInstaller 安装失败" }
}

Write-Host "[2/2] 打包单文件 SmartLampHub.exe ..." -ForegroundColor Cyan
Push-Location $root
try {
    $buildDir = Join-Path $root "build"
    New-Item -ItemType Directory -Force -Path $buildDir | Out-Null
    $extraArgs = @()
    if ($DefaultServer.Trim()) {
        $cfgPath = Join-Path $buildDir "default_server.json"
        $payload = @{ server_url = $DefaultServer.Trim().TrimEnd('/') } | ConvertTo-Json -Compress
        [System.IO.File]::WriteAllText($cfgPath, $payload, [System.Text.UTF8Encoding]::new($false))
        $extraArgs += @("--add-data", "$cfgPath;.")
        Write-Host "已内嵌默认服务器地址：$($DefaultServer.Trim())（不写入 Git 源码）" -ForegroundColor Yellow
    }
    & $py -m PyInstaller --noconfirm --onefile --windowed --specpath build --name SmartLampHub @extraArgs "desktop/smartlamp_hub.py"
    if ($LASTEXITCODE -ne 0) { throw "PyInstaller 打包失败" }
    Write-Host "打包完成！可执行文件位于：dist\SmartLampHub.exe" -ForegroundColor Green
} finally {
    Pop-Location
}
