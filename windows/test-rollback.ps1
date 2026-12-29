# End-to-end check of desktop update rollback (windows\launcher\rollback.go) on an installed copy.
#
#   -Mode trial     after Threebot-Setup upgraded the copy: wait for Threebot.exe's trial of it to
#                   finish and check it kept the new version and deleted the rollback copy.
#   -Mode rollback  simulate an update to a version whose gateway can't start (the backup taken the
#                   way installer.iss takes it), run Threebot.exe --background, and check it put the
#                   previous version back, started it and recorded the rollback for the app.
#
# CI runs both against a real install (.github/workflows/windows-launcher.yml). The gateway must be
# able to bind 127.0.0.1:3780. Set THREEBOT_HOME to keep the test away from a real profile.
param(
  [Parameter(Mandatory = $true)][string]$InstallDir,
  [ValidateSet("trial", "rollback")][string]$Mode = "rollback",
  [int]$TimeoutSec = 240
)

$ErrorActionPreference = "Stop"
$ThreebotHome = if ($env:THREEBOT_HOME) { $env:THREEBOT_HOME } else { Join-Path $env:USERPROFILE ".threebot" }
$UpdateLog = Join-Path $ThreebotHome "logs\update.log"
$Rollback = Join-Path $InstallDir "rollback"

function Fail($message) {
  Write-Host "::error::$message"
  foreach ($log in @($UpdateLog, (Join-Path $ThreebotHome "logs\gateway.log"))) {
    if (Test-Path $log) { Write-Host "----- $log"; Get-Content $log -Tail 40 | Write-Host }
  }
  exit 1
}
function Get-HealthVersion {
  try { return (Invoke-RestMethod -Uri "http://127.0.0.1:3780/api/health" -TimeoutSec 2).version } catch { return $null }
}
function Read-AppVersion($dir) {
  $file = Join-Path $dir "app\VERSION"
  if (Test-Path $file) { return (Get-Content $file -Raw).Trim() } else { return "" }
}
function Get-Sha256($file) { return (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLowerInvariant() }
function Wait-Until([scriptblock]$condition, [string]$what) {
  $deadline = (Get-Date).AddSeconds($TimeoutSec)
  while ((Get-Date) -lt $deadline) {
    if (& $condition) { return }
    Start-Sleep -Milliseconds 500
  }
  Fail "Timed out after ${TimeoutSec}s waiting for $what"
}
function Stop-Gateway {
  $pidFile = Join-Path $ThreebotHome "gateway.pid"
  if (Test-Path $pidFile) {
    $id = 0
    if ([int]::TryParse((Get-Content $pidFile -Raw).Trim(), [ref]$id) -and $id -gt 0) {
      Stop-Process -Id $id -Force -ErrorAction SilentlyContinue
      # Its files stay open until it has really exited.
      Wait-Process -Id $id -Timeout 30 -ErrorAction SilentlyContinue
    }
    Remove-Item $pidFile -Force -ErrorAction SilentlyContinue
  }
  Wait-Until { -not (Get-HealthVersion) } "the gateway to stop"
}

$installed = Read-AppVersion $InstallDir
if (-not $installed) { Fail "No installed copy in $InstallDir" }

# The update.log lines of the latest trial of $installed.
function Get-TrialLines {
  if (-not (Test-Path $UpdateLog)) { return @() }
  $lines = @(Get-Content $UpdateLog)
  $start = -1
  for ($i = 0; $i -lt $lines.Count; $i++) { if ($lines[$i] -like "*Windows update: trying $installed *") { $start = $i } }
  if ($start -lt 0) { return @() }
  return $lines[$start..($lines.Count - 1)]
}

if ($Mode -eq "trial") {
  Wait-Until { @(Get-TrialLines | Where-Object { $_ -match "is running; removed the rollback copy|rolling back" }).Count -gt 0 } "Threebot.exe to finish trying $installed"
  if (@(Get-TrialLines | Where-Object { $_ -match "rolling back" }).Count) { Fail "The upgraded copy ($installed) was rolled back" }
  if (Test-Path $Rollback) { Fail "The rollback copy is still there after a passed trial" }
  Wait-Until { (Get-HealthVersion) -eq $installed } "the gateway to answer as $installed"
  Write-Host "Trial passed: $installed is running and its rollback copy is gone."
  exit 0
}

# ---------- rollback ----------
# A folder can stay locked for a moment after the gateway stops (Defender scanning what it just ran).
function Move-WithRetry([string]$From, [string]$To) {
  for ($i = 1; ; $i++) {
    try { Move-Item -LiteralPath $From -Destination $To -ErrorAction Stop; return }
    catch { if ($i -ge 30) { throw }; Start-Sleep -Seconds 1 }
  }
}

$broken = "9.9.9-broken"
Wait-Until { (Get-HealthVersion) -eq $installed } "the installed gateway ($installed) to answer before the test"
Stop-Gateway

# The backup, exactly as installer.iss's PrepareRollback takes it.
if (Test-Path $Rollback) { Remove-Item -Recurse -Force $Rollback }
New-Item -ItemType Directory -Path $Rollback | Out-Null
Move-WithRetry (Join-Path $InstallDir "app") (Join-Path $Rollback "app")
Move-WithRetry (Join-Path $InstallDir "runtime") (Join-Path $Rollback "runtime")
Copy-Item (Join-Path $InstallDir "Threebot.exe") (Join-Path $Rollback "Threebot.exe")
$marker = "from=$installed`r`nto=$broken`r`nnode_sha256=$(Get-Sha256 (Join-Path $Rollback 'runtime\node.exe'))`r`nlauncher_sha256=$(Get-Sha256 (Join-Path $Rollback 'Threebot.exe'))`r`n"
[System.IO.File]::WriteAllText((Join-Path $Rollback "pending"), $marker)

# The "new" version: Node is fine, the gateway exits at once.
Copy-Item -Recurse (Join-Path $Rollback "runtime") (Join-Path $InstallDir "runtime")
New-Item -ItemType Directory -Force -Path (Join-Path $InstallDir "app\server") | Out-Null
[System.IO.File]::WriteAllText((Join-Path $InstallDir "app\VERSION"), $broken)
[System.IO.File]::WriteAllText((Join-Path $InstallDir "app\server\cli.mjs"), "console.error('simulated broken release'); process.exit(3);`n")

Remove-Item (Join-Path $ThreebotHome "windows-update.json") -Force -ErrorAction SilentlyContinue
# WaitForExit on the launcher alone: Start-Process -Wait would also wait for the gateway it leaves running.
$launcher = Start-Process -FilePath (Join-Path $InstallDir "Threebot.exe") -ArgumentList "--background" -PassThru
$null = $launcher.Handle # keeps ExitCode and WaitForExit reliable in every PowerShell
if (-not $launcher.WaitForExit($TimeoutSec * 1000)) { Fail "Threebot.exe --background didn't finish" }

$now = Read-AppVersion $InstallDir
if ($now -ne $installed) { Fail "After the rollback the app is '$now', expected $installed" }
if (Test-Path $Rollback) { Fail "The rollback copy should have been moved back" }
if (Get-ChildItem -LiteralPath $InstallDir -Filter ".failed-*" -Force -ErrorAction SilentlyContinue) { Write-Host "Note: a .failed-* folder remains until the next launch (expected while Threebot.exe ran from it)." }
if ((Get-Sha256 (Join-Path $InstallDir "Threebot.exe")) -ne ($marker -split "launcher_sha256=")[1].Trim()) { Fail "The previous Threebot.exe wasn't put back" }
$record = Get-Content (Join-Path $ThreebotHome "windows-update.json") -Raw | ConvertFrom-Json
if ($record.kind -ne "rolledBack" -or $record.from -ne $installed -or $record.to -ne $broken -or -not $record.healthy) {
  Fail "Unexpected windows-update.json: $($record | ConvertTo-Json -Compress)"
}
Wait-Until { (Get-HealthVersion) -eq $installed } "the restored gateway to answer as $installed"
if (-not (Select-String -Path $UpdateLog -Pattern "Windows update: $([regex]::Escape($broken)) failed .*rolling back to $([regex]::Escape($installed))" -Quiet)) { Fail "update.log doesn't record the rollback" }
Write-Host "Rollback passed: $broken never answered, $installed is back and running, and the app will say so."
