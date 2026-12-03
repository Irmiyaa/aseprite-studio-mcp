param([string]$Req = "req1.json")
# Runs a batch request directly against Aseprite (for development only).
$root = Split-Path -Parent $PSScriptRoot
$tmp = Join-Path $root "tmp"
$reqPath = Join-Path $tmp $Req
$resPath = Join-Path $tmp ($Req -replace '\.json$', '.res.json')
if (Test-Path $resPath) { Remove-Item $resPath }
$lib = (Join-Path $root "lua") -replace '\\', '/'
$exe = if ($env:ASEPRITE_PATH) { $env:ASEPRITE_PATH } else { "C:\Aseprite\build\bin\aseprite.exe" }
$p = Start-Process -FilePath $exe -ArgumentList '-b', '--script-param', "lib=$lib", '--script-param', "req=$reqPath", '--script-param', "res=$resPath", '--script', (Join-Path $root "lua\batch.lua") -Wait -PassThru -NoNewWindow
"exit=$($p.ExitCode)"
if (Test-Path $resPath) { Get-Content $resPath -Raw } else { "NO RESPONSE FILE" }
