# Builds the portable Windows bundle: Threebot.exe + app/ + runtime/node.exe.
#
#   powershell -ExecutionPolicy Bypass -File windows\build-bundle.ps1
#
# Output: dist\windows\Threebot-<version>-win64\ and Threebot-<version>-win64.zip
param(
  [string]$OutDir = (Join-Path (Split-Path -Parent $PSScriptRoot) "dist\windows"),
  [string]$NodeExe = "",
  [string]$Version = "",
  [switch]$SkipZip
)

$ErrorActionPreference = "Stop"
$repo = Split-Path -Parent $PSScriptRoot
if (-not $Version) {
  $Version = (Get-Content (Join-Path $repo "package.json") -Raw | ConvertFrom-Json).version
}
$version = $Version.TrimStart("v")
if ($version -notmatch '^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$') {
  throw "Invalid version: $version"
}
$name = "Threebot-$version-win64"
$bundle = Join-Path $OutDir $name

if (-not (Test-Path (Join-Path $repo "web\dist\index.html"))) {
  throw "web\dist is missing. Build the web app first: npm ci --prefix web; npm run build --prefix web"
}

if (-not $NodeExe) {
  $NodeExe = (Get-Command node.exe -ErrorAction SilentlyContinue).Source
  if (-not $NodeExe) { throw "node.exe not found on PATH; pass -NodeExe <path>" }
}

Write-Host "bundle: $bundle"
if (Test-Path $bundle) { Remove-Item -Recurse -Force $bundle }
New-Item -ItemType Directory -Force -Path (Join-Path $bundle "app"), (Join-Path $bundle "runtime") | Out-Null

# The portable archive and installer use the same staged app as the tarball.
$appDir = Join-Path $bundle "app"
& $NodeExe (Join-Path $repo "scripts\release-files.mts") stage $appDir $version
if ($LASTEXITCODE -ne 0) { throw "Staging the app sources failed ($LASTEXITCODE); node.exe must be 22.18 or later" }

Copy-Item -LiteralPath (Join-Path $repo "assets") -Destination (Join-Path $appDir "assets") -Recurse

# Install from the staged lockfile before applying a nightly version stamp.
# Leave development dependencies in the checkout untouched.
$serverDir = Join-Path $appDir "server"
$npmCli = Join-Path (Split-Path -Parent $NodeExe) "node_modules\npm\bin\npm-cli.js"
$npmArgs = @("ci", "--omit=dev", "--include=optional", "--prefer-offline", "--no-audit", "--no-fund", "--prefix", $serverDir)
Write-Host "installing production dependencies into $serverDir"
# npm writes warnings to stderr; with "Stop", PowerShell 5.1 can turn those into terminating errors.
# The exit code is what says whether the install worked.
$previousPreference = $ErrorActionPreference
$ErrorActionPreference = "Continue"
try {
  if (Test-Path $npmCli) {
    & $NodeExe $npmCli @npmArgs
  } else {
    $npm = (Get-Command npm.cmd -ErrorAction SilentlyContinue).Source
    if (-not $npm) { throw "npm not found beside $NodeExe or on PATH" }
    & $npm @npmArgs
  }
  $npmExit = $LASTEXITCODE
} finally {
  $ErrorActionPreference = $previousPreference
}
if ($npmExit -ne 0) { throw "npm ci --omit=dev failed in $serverDir with exit code $npmExit" }
& $NodeExe (Join-Path $repo "scripts\release-files.mts") verify $serverDir
if ($LASTEXITCODE -ne 0) { throw "The staged server dependencies are not a production install of the lockfile ($LASTEXITCODE)" }

foreach ($file in @("package.json", "README.md", "LICENSE", "NOTICE", "PRIVACY.md", ".env.example")) {
  $source = Join-Path $repo $file
  if (Test-Path $source) { Copy-Item $source (Join-Path $bundle "app\$file") -Force }
}
# Stamp the requested version into the staged package manifests without modifying the repository.
& $NodeExe -e "const fs=require('fs');const v=process.argv[1];for(const f of process.argv.slice(2)){if(!fs.existsSync(f))continue;const p=JSON.parse(fs.readFileSync(f,'utf8'));p.version=v;fs.writeFileSync(f,JSON.stringify(p,null,2)+'\n');}" $version (Join-Path $bundle "app\package.json") (Join-Path $bundle "app\server\package.json")
if ($LASTEXITCODE -ne 0) { throw "Failed to stamp bundle package.json version ($LASTEXITCODE)" }
Set-Content -Path (Join-Path $bundle "app\VERSION") -Value $version -NoNewline

# The runtime and the launcher.
Copy-Item $NodeExe (Join-Path $bundle "runtime\node.exe") -Force
& (Join-Path $PSScriptRoot "launcher\build.ps1") -Out (Join-Path $bundle "Threebot.exe") -IconPng (Join-Path $repo "web\public\icon-512.png") -Version $version
if (-not (Test-Path (Join-Path $bundle "Threebot.exe"))) { throw "launcher build did not produce Threebot.exe" }
Copy-Item (Join-Path $PSScriptRoot "launcher\threebot.ico") (Join-Path $bundle "threebot.ico") -Force
if (Test-Path (Join-Path $PSScriptRoot "README.txt")) {
  Copy-Item (Join-Path $PSScriptRoot "README.txt") (Join-Path $bundle "README.txt") -Force
}

$size = [math]::Round(((Get-ChildItem $bundle -Recurse -File | Measure-Object Length -Sum).Sum / 1MB), 1)
Write-Host "built $bundle ($size MB)"

if (-not $SkipZip) {
  # Build the archive outside the output folder: zipping the folder that will hold the zip
  # makes the archive include itself.
  $zip = Join-Path $OutDir "$name.zip"
  # A unique staging name avoids clobbering another build's archive in the shared temp folder.
  $temp = Join-Path $env:TEMP "$name-$([guid]::NewGuid().ToString('N')).zip"
  Remove-Item -Force $zip -ErrorAction SilentlyContinue
  Write-Host "zipping to $zip"
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  [System.IO.Compression.ZipFile]::CreateFromDirectory($bundle, $temp, [System.IO.Compression.CompressionLevel]::Optimal, $true)
  Move-Item $temp $zip -Force
  Write-Host "zip: $([math]::Round((Get-Item $zip).Length / 1MB, 1)) MB"
}
