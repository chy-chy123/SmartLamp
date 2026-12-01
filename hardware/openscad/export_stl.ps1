# 一键导出 SmartLamp v2.0 三个独立可 3D 打印的 STL 分件
# 使用方法：在项目根目录运行 powershell -ExecutionPolicy Bypass -File hardware\openscad\export_stl.ps1

param(
    [ValidateSet("pcb_compact", "breadboard_proto")]
    [string]$Variant = "pcb_compact"
)

$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$ScadFile = Join-Path $ScriptDir "smartlamp_v2_enclosure.scad"
$OutDir = Join-Path $ScriptDir "stl"
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

$OpenScad = Get-Command openscad.com -ErrorAction SilentlyContinue
if (-not $OpenScad) {
    $OpenScad = Get-Command openscad -ErrorAction SilentlyContinue
}
if (-not $OpenScad) {
    throw "未找到 openscad 命令，请确认 OpenSCAD 已安装并加入 PATH。"
}

$VariantId = if ($Variant -eq "breadboard_proto") { 1 } else { 0 }
$Parts = @(
    @{ Name = "base_bottom"; Id = 1 },
    @{ Name = "top_lid";     Id = 2 },
    @{ Name = "arm_collar";  Id = 3 }
)

foreach ($p in $Parts) {
    $OutFile = Join-Path $OutDir "smartlamp_v2_${Variant}_$($p.Name).stl"
    Write-Host "[OpenSCAD] Exporting $($p.Name) ($Variant) -> $OutFile"
    & $OpenScad.Source -D "VARIANT_ID=$VariantId" -D "PART_ID=$($p.Id)" -o $OutFile $ScadFile
    if ($LASTEXITCODE -ne 0) {
        throw "Export failed for $($p.Name)"
    }
}

Write-Host "ALL STL PARTS EXPORTED SUCCESSFULLY!"
Get-Item (Join-Path $OutDir "*.stl") | Select-Object Name, Length | Format-Table -AutoSize
