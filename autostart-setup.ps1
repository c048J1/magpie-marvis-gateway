# Marvis 本地网关 - 开机自启安装脚本（Windows）
# 用法：在本文件所在目录打开命令行，运行：
#   powershell -ExecutionPolicy Bypass -File autostart-setup.ps1
# 作用：自动找到网关和 Python，在启动文件夹放一个静默启动项。
# 取消：删掉脚本最后提示的那个 .vbs 文件即可。

$ErrorActionPreference = "Stop"

Write-Host "== Marvis 本地网关 开机自启安装 ==" -ForegroundColor Cyan

# ---------- 1. 找网关目录（里面有 serve.py）----------
$gw = $env:MARVIS_GATEWAY_DIR
$candidates = @(
  $gw,
  (Join-Path $PSScriptRoot "_marvis_proxy\Marvis-proxy-public-main"),
  (Join-Path $PSScriptRoot "..\_marvis_proxy\Marvis-proxy-public-main"),
  (Join-Path $env:USERPROFILE "Downloads\Marvis-proxy-public-main"),
  (Join-Path $env:USERPROFILE "Documents\Marvis-proxy-public-main")
) | Where-Object { $_ }

$gwDir = $null
foreach ($c in $candidates) {
  if (Test-Path (Join-Path $c "serve.py")) { $gwDir = (Resolve-Path $c).Path; break }
}
if (-not $gwDir) {
  Write-Host "没找到网关（要有 serve.py 的目录）。" -ForegroundColor Red
  Write-Host "先按 README 把网关下载下来，或设环境变量 MARVIS_GATEWAY_DIR 指向它。" -ForegroundColor Yellow
  exit 1
}
Write-Host ("网关目录: " + $gwDir) -ForegroundColor Green

# ---------- 2. 找 Python ----------
$py = $env:MARVIS_PYTHON
if (-not $py -or -not (Test-Path $py)) {
  $pyList = @()
  foreach ($v in @("313","312","311","310","39","314","315")) {
    $pyList += "C:\Python$v\pythonw.exe"
    if ($env:LOCALAPPDATA) { $pyList += Join-Path $env:LOCALAPPDATA "Programs\Python\Python$v\pythonw.exe" }
  }
  $onPath = Get-Command pythonw.exe -ErrorAction SilentlyContinue
  if ($onPath) { $pyList += $onPath.Source }
  foreach ($p in $pyList) { if (Test-Path $p) { $py = $p; break } }
}
if (-not $py -or -not (Test-Path $py)) {
  Write-Host "没找到 Python。装一个 Python 3.8+（勾 Add to PATH），或设 MARVIS_PYTHON。" -ForegroundColor Red
  exit 1
}
Write-Host ("Python   : " + $py) -ForegroundColor Green

# ---------- 3. 写启动项 ----------
$startup = Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs\Startup"
if (-not (Test-Path $startup)) { New-Item -ItemType Directory -Path $startup -Force | Out-Null }
$target = Join-Path $startup "marvis-gateway-autostart.vbs"

$gwEsc  = $gwDir -replace '\\', '\\'
$pyEsc  = $py     -replace '\\', '\\'

$vbs = @"
' Marvis 本地网关 - 开机静默自启（健康探活，重复运行不冲突）
On Error Resume Next
Set sh = CreateObject("WScript.Shell")
Set http = CreateObject("MSXML2.XMLHTTP")

' 网关已经活着就啥也不做
http.Open "GET", "http://127.0.0.1:8088/health", True
http.Send
alive = False
If Err.Number = 0 Then
  Do While http.ReadyState <> 4 : WScript.Sleep 100 : Loop
  alive = (http.Status = 200)
End If
If alive Then WScript.Quit

' 没起就后台拉起（隐藏窗口）
sh.CurrentDirectory = "$gwEsc"
sh.Run """$pyEsc"" serve.py", 0, False
"@

Set-Content -Path $target -Value $vbs -Encoding UTF8
Write-Host ("已安装启动项: " + $target) -ForegroundColor Green
Write-Host "以后开机就自动起网关了。想取消就删掉上面这个 .vbs 文件。" -ForegroundColor Cyan
