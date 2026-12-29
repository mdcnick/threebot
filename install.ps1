# Install Threebot on Windows:  irm https://raw.githubusercontent.com/swk-tools/threebot/main/install.ps1 | iex
# Nightly channel:              & ([scriptblock]::Create((irm https://raw.githubusercontent.com/swk-tools/threebot/main/install.ps1))) -Nightly
# (Or download Threebot-Setup-<version>.exe from the releases for a one-click install.)
# Downloads a release, checks its SHA-256, installs it in %THREEBOT_HOME%\runtime\versions.
# Without Node.js 22.18+ it fetches Node's official build into %THREEBOT_HOME%\runtime\node (checked
# against Node's SHASUMS256.txt; system Node untouched). Then it puts `threebot` on the user PATH and runs
# `threebot up`, which installs T3 Code if needed, starts Threebot in the background and opens it.
# -NoUp, THREEBOT_NO_UP=1 or CI=true install only; THREEBOT_NO_PATH=1 leaves the user PATH alone.
param(
  [switch]$Nightly,
  [string]$Channel = "",
  [switch]$NoUp
)

$ErrorActionPreference = "Stop"
# Windows PowerShell's download progress bar slows big downloads (like Node) to a crawl.
$ProgressPreference = "SilentlyContinue"
$Repo = "swk-tools/threebot"
$HomeDir = if ($env:THREEBOT_HOME) { $env:THREEBOT_HOME } else { Join-Path $env:USERPROFILE ".threebot" }
$BinDir = if ($env:THREEBOT_INSTALL_BIN_DIR) { $env:THREEBOT_INSTALL_BIN_DIR } else { Join-Path $env:USERPROFILE ".local\bin" }
$BaseUrl = if ($env:THREEBOT_RELEASE_BASE_URL) { $env:THREEBOT_RELEASE_BASE_URL } else { "https://github.com/$Repo/releases/download" }

function Say($msg) { Write-Host $msg }
function Die($msg) { Write-Error "threebot install: $msg"; exit 1 }
function Test-Truthy($value) { return [bool]$value -and @("0", "false", "no") -notcontains "$value".Trim().ToLowerInvariant() }
# The Node.js the Windows bundle ships too.
$NodeVersion = if ($env:THREEBOT_NODE_VERSION) { $env:THREEBOT_NODE_VERSION.TrimStart("v") } else { "24.22.3" }
$NodeBaseUrl = if ($env:THREEBOT_NODE_BASE_URL) { $env:THREEBOT_NODE_BASE_URL } else { "https://nodejs.org/dist" }
$SkipUp = $NoUp -or (Test-Truthy $env:THREEBOT_NO_UP) -or (Test-Truthy $env:CI)
# A script with its output redirected installs only, unless THREEBOT_UP=1.
if (-not $SkipUp -and -not (Test-Truthy $env:THREEBOT_UP) -and [Console]::IsOutputRedirected) { $SkipUp = $true }

$ResolvedChannel = if ($Nightly) { "nightly" } elseif ($Channel) { $Channel } elseif ($env:THREEBOT_CHANNEL) { $env:THREEBOT_CHANNEL } else { "stable" }
$ResolvedChannel = $ResolvedChannel.Trim().ToLowerInvariant()
if ($ResolvedChannel -eq "preview") { $ResolvedChannel = "nightly" }
if ($ResolvedChannel -ne "stable" -and $ResolvedChannel -ne "nightly") {
  Die "unknown channel: $ResolvedChannel (expected stable or nightly)"
}

if (-not (Get-Command tar -ErrorAction SilentlyContinue)) { Die "tar is required (ships with Windows 10+)" }

# True for Node 22.18 or newer; never throws when the command is missing or prints something odd.
function Test-NodeOk($nodeCmd) {
  try { $v = "$(& $nodeCmd --version 2>$null)".Trim().TrimStart("v") } catch { return $false }
  if ($v -notmatch '^(\d+)\.(\d+)\.') { return $false }
  $major = [int]$Matches[1]; $minor = [int]$Matches[2]
  return ($major -gt 22) -or ($major -eq 22 -and $minor -ge 18)
}

$Version = $env:THREEBOT_VERSION
$tmp = New-Item -ItemType Directory -Path (Join-Path $env:TEMP "threebot-install-$(Get-Random)")
try {
  # Threebot runs on Node 22.18+ next to T3 Code. Use the system's when it's new enough (with npm);
  # otherwise fetch Node's official build into $HomeDir\runtime\node, just for Threebot.
  $systemNode = Get-Command node -ErrorAction SilentlyContinue
  $nodeDir = $null
  if ($systemNode -and (Test-NodeOk $systemNode.Source) -and (Get-Command npm -ErrorAction SilentlyContinue)) {
    $nodeExe = $systemNode.Source
    $npmCmd = "npm.cmd"
  } else {
    $cpu = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
    $nodeArch = switch ($cpu) { "AMD64" { "x64" } "ARM64" { "arm64" } default { $null } }
    if (-not $nodeArch) { Die "no official Node.js build for $cpu; install Node.js 22.18 or newer: https://nodejs.org" }
    $nodeDir = Join-Path $HomeDir "runtime\node\v$NodeVersion"
    if (-not ((Test-NodeOk (Join-Path $nodeDir "node.exe")) -and (Test-Path (Join-Path $nodeDir "npm.cmd")))) {
      if ($systemNode) { Say "Node.js on this PC is older than 22.18; fetching Node.js $NodeVersion for Threebot" } else { Say "Fetching Node.js $NodeVersion for Threebot" }
      $nodeName = "node-v$NodeVersion-win-$nodeArch"
      $nodeZip = Join-Path $tmp "$nodeName.zip"
      Invoke-WebRequest -Uri "$NodeBaseUrl/v$NodeVersion/$nodeName.zip" -OutFile $nodeZip -UseBasicParsing
      Invoke-WebRequest -Uri "$NodeBaseUrl/v$NodeVersion/SHASUMS256.txt" -OutFile (Join-Path $tmp "SHASUMS256.txt") -UseBasicParsing
      $nodeLine = (Get-Content (Join-Path $tmp "SHASUMS256.txt")) | Where-Object { ($_ -split '\s+')[1] -eq "$nodeName.zip" } | Select-Object -First 1
      if (-not $nodeLine) { Die "SHASUMS256.txt has no entry for $nodeName.zip" }
      $nodeExpected = ($nodeLine -split '\s+')[0].ToLower()
      $nodeActual = (Get-FileHash $nodeZip -Algorithm SHA256).Hash.ToLower()
      if ($nodeExpected -ne $nodeActual) { Die "checksum mismatch for $nodeName.zip (expected $nodeExpected, got $nodeActual)" }
      $nodeRoot = Join-Path $HomeDir "runtime\node"
      New-Item -ItemType Directory -Force -Path $nodeRoot | Out-Null
      $nodeStaging = New-Item -ItemType Directory -Path (Join-Path $nodeRoot ".staging-$(Get-Random)")
      tar -xf $nodeZip -C $nodeStaging
      if ($LASTEXITCODE -ne 0) { Remove-Item -Recurse -Force $nodeStaging; Die "couldn't unpack $nodeName.zip" }
      if (Test-Path $nodeDir) { Remove-Item -Recurse -Force $nodeDir }
      Move-Item (Join-Path $nodeStaging $nodeName) $nodeDir
      Remove-Item -Recurse -Force $nodeStaging
      if (-not (Test-NodeOk (Join-Path $nodeDir "node.exe"))) { Die "the downloaded Node.js doesn't run on this PC" }
    }
    $nodeExe = Join-Path $nodeDir "node.exe"
    $npmCmd = Join-Path $nodeDir "npm.cmd"
    # npm.cmd finds node.exe next to it; scripts it runs find node through PATH.
    $env:Path = "$nodeDir;$env:Path"
  }

  if (-not $Version) {
    $apiHeaders = @{ "Accept" = "application/vnd.github+json"; "User-Agent" = "threebot-installer" }
    if ($ResolvedChannel -eq "nightly") {
      $releasesUrl = if ($env:THREEBOT_RELEASES_URL) { $env:THREEBOT_RELEASES_URL } else { "https://api.github.com/repos/$Repo/releases?per_page=50" }
      $releasesFile = Join-Path $tmp "releases.json"
      Invoke-WebRequest -Uri $releasesUrl -Headers $apiHeaders -OutFile $releasesFile -UseBasicParsing
      $picker = @'
const fs = require("node:fs");
const list = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const mirror = process.argv[3] === "1";
const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const NUM = /^\d+$/;
const cmp = (a, b) => {
  const x = SEMVER.exec(a), y = SEMVER.exec(b);
  for (let i = 1; i <= 3; i++) if (+x[i] !== +y[i]) return +x[i] - +y[i];
  if (!x[4] || !y[4]) return x[4] ? -1 : y[4] ? 1 : 0;
  const pa = x[4].split("."), pb = y[4].split(".");
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if (pa[i] === undefined) return -1;
    if (pb[i] === undefined) return 1;
    if (pa[i] === pb[i]) continue;
    const na = NUM.test(pa[i]), nb = NUM.test(pb[i]);
    if (na && nb) return BigInt(pa[i]) < BigInt(pb[i]) ? -1 : 1;
    if (na !== nb) return na ? -1 : 1;
    return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
};
const hasAssets = (r, v) => {
  if (mirror) return true;
  const names = new Set((r.assets || []).map((a) => a && a.name));
  return names.has(`threebot-${v}.tar.gz`) && names.has("SHA256SUMS");
};
const prereleases = (Array.isArray(list) ? list : [])
  .filter((r) => r && !r.draft && typeof r.tag_name === "string")
  .map((r) => ({ r, v: r.tag_name.replace(/^v/, "") }))
  .filter(({ r, v }) => SEMVER.test(v) && (r.prerelease || v.includes("-")) && hasAssets(r, v));
const nightlies = prereleases.filter(({ v }) => /-nightly\.\d{8}\.\d+$/.test(v));
const pool = nightlies.length ? nightlies : prereleases;
pool.sort((a, b) => cmp(b.v, a.v));
if (pool[0]) process.stdout.write(pool[0].v);
'@
      $pickerFile = Join-Path $tmp "pick-nightly.cjs"
      [System.IO.File]::WriteAllText($pickerFile, $picker)
      $mirrorFlag = if ($env:THREEBOT_RELEASE_BASE_URL) { "1" } else { "0" }
      $Version = (& $nodeExe $pickerFile $releasesFile $mirrorFlag)
      if ($LASTEXITCODE -ne 0) { Die "couldn't parse nightly releases" }
      if ($Version) { $Version = "$Version".Trim() }
      if (-not $Version) { Die "couldn't find a nightly release" }
    } else {
      $latestUrl = if ($env:THREEBOT_RELEASES_URL) { $env:THREEBOT_RELEASES_URL } else { "https://api.github.com/repos/$Repo/releases/latest" }
      $latest = Invoke-RestMethod -Uri $latestUrl -Headers $apiHeaders -UseBasicParsing
      if ($latest -is [System.Array]) {
        $latest = $latest | Where-Object { -not $_.draft -and -not $_.prerelease -and ($_.tag_name -match '^v?\d+\.\d+\.\d+$') } | Select-Object -First 1
      }
      if ($latest -and $latest.tag_name) {
        $Version = ($latest.tag_name -replace '^v','')
      }
    }
  }
  if (-not $Version) { Die "couldn't read the latest release" }
  $Version = $Version.TrimStart("v")
  $archive = "threebot-$Version.tar.gz"
  Say "Downloading Threebot $Version"
  Invoke-WebRequest -Uri "$BaseUrl/v$Version/$archive" -OutFile (Join-Path $tmp $archive) -UseBasicParsing
  Invoke-WebRequest -Uri "$BaseUrl/v$Version/SHA256SUMS" -OutFile (Join-Path $tmp "SHA256SUMS") -UseBasicParsing

  $expectedLine = (Get-Content (Join-Path $tmp "SHA256SUMS")) | Where-Object { $_ -match [regex]::Escape($archive) } | Select-Object -First 1
  if (-not $expectedLine) { Die "SHA256SUMS has no entry for $archive" }
  $expected = ($expectedLine -split '\s+')[0]
  $actual = (Get-FileHash (Join-Path $tmp $archive) -Algorithm SHA256).Hash.ToLower()
  if ($expected.ToLower() -ne $actual) { Die "checksum mismatch for $archive (expected $expected, got $actual)" }

  $versions = Join-Path $HomeDir "runtime\versions"
  $target = Join-Path $versions $Version
  New-Item -ItemType Directory -Force -Path $versions | Out-Null
  if (-not (Test-Path (Join-Path $target ".install-complete"))) {
    $staging = New-Item -ItemType Directory -Path (Join-Path $versions ".staging-$(Get-Random)")
    tar -xzf (Join-Path $tmp $archive) -C $staging --strip-components=1
    if ($LASTEXITCODE -ne 0) { throw "Release extraction failed" }
    Say "Installing server dependencies"
    Push-Location (Join-Path $staging "server")
    try {
      & $npmCmd ci --omit=dev --no-audit --no-fund --loglevel=error
      if ($LASTEXITCODE -ne 0) { throw "Server dependency installation failed" }
    } finally { Pop-Location }
    (Get-Date) | Out-File (Join-Path $staging ".install-complete")
    if (Test-Path $target) { Remove-Item -Recurse -Force $target }
    # A name, not a path: a short (8.3) THREEBOT_HOME or TEMP makes the two paths look different.
    Rename-Item -LiteralPath $staging -NewName (Split-Path -Leaf $target)
  }

  $runtime = Join-Path $HomeDir "runtime"
  $current = Join-Path $runtime "current"
  # Remove a junction itself, never the version folder it points at. Remove-Item asks for confirmation
  # on a junction to a non-empty folder (and fails without a console), so delete just the link.
  function Remove-Junction($link) {
    $item = Get-Item -LiteralPath $link -Force -ErrorAction SilentlyContinue
    if (-not $item) { return }
    if (-not ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) { Die "$link is a real folder, not a link. Move it out of the way and run the installer again." }
    [System.IO.Directory]::Delete($link, $false)
  }
  function New-Junction($link, $to) {
    cmd /c "mklink /J `"$link`" `"$to`"" | Out-Null
    if ($LASTEXITCODE -ne 0) { Die "couldn't link $link to $to" }
  }
  $currentItem = Get-Item -LiteralPath $current -Force -ErrorAction SilentlyContinue
  if ($currentItem) {
    $prev = @($currentItem.Target)[0]
    if ($prev -and $prev -ne $target) {
      $previous = Join-Path $runtime "previous"
      Remove-Junction $previous
      New-Junction $previous $prev
    }
  }
  Remove-Junction $current
  New-Junction $current $target

  New-Item -ItemType Directory -Force -Path $BinDir | Out-Null
  $launcher = Join-Path $BinDir "threebot.cmd"
  # A private Node also leads PATH for `threebot`, so `threebot update` finds its npm.
  $nodePathLine = if ($nodeDir) { "set `"PATH=$nodeDir;%PATH%`"`r`n" } else { "" }
  @"
@echo off
set THREEBOT_HOME=$HomeDir
$nodePathLine"$nodeExe" "%THREEBOT_HOME%\runtime\current\server\cli.mjs" %*
"@ | Out-File -Encoding ASCII $launcher
  if (-not (Test-Truthy $env:THREEBOT_NO_PATH)) {
    $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
    if (-not $userPath) { $userPath = "" }
    if (($userPath -split ';') -notcontains $BinDir) {
      [Environment]::SetEnvironmentVariable("Path", $(if ($userPath) { "$BinDir;$userPath" } else { $BinDir }), "User")
      Say "Added $BinDir to your user PATH (new terminals pick it up)."
    }
  }
  if (($env:Path -split ';') -notcontains $BinDir) { $env:Path = "$BinDir;$env:Path" }
  Say ""
  Say "Threebot $Version is installed."
  if ($SkipUp) {
    Say "Next: run ``threebot up`` - it installs T3 Code automatically if needed, starts Threebot in the background, and guides you through setting up an AI provider."
  } else {
    Say "Starting Threebot (threebot up)..."
    & $launcher up
    if ($LASTEXITCODE -ne 0) { Die "Threebot is installed, but ``threebot up`` failed (see above). Fix that, then run: threebot up" }
  }
} finally {
  Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
}