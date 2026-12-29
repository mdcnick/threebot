#!/bin/bash
# Prepare portable Xcode projects. A signer only needs the resulting folder and Xcode.
set -euo pipefail
cd "$(dirname "$0")/.."
OUT="${1:-$PWD/dist/Apple}"
mkdir -p "$OUT"
OUT=$(cd "$OUT" && pwd)
cache="$PWD/macos/.build/apple"
mkdir -p "$cache"
version=$(node -p 'require("./package.json").version.split("-")[0]')
build="${BUILD_NUMBER:-2}"
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && "$build" =~ ^[1-9][0-9]*$ ]]
stage=$(mktemp -d "$cache/stage.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
mac="$stage/macOS"
ios="$stage/iOS"
mkdir -p "$mac/Resources" "$ios/ThreebotCore" "$ios/Config"
cp -R mobile/ios/{project.yml,Threebot,ThreebotNotificationService} "$ios/"
cp mobile/ios/Config/{Threebot.xcconfig,Local.xcconfig.example} "$ios/Config/"
cp -R mobile/ios/ThreebotCore/{Sources,Tests,Package.swift} "$ios/ThreebotCore/"
cp -R macos/Distribution/. "$mac/"
cp -R macos/Sources/ThreebotMac "$mac/Sources"
cp mobile/ios/ThreebotCore/Sources/ThreebotCore/*.swift "$mac/Sources/"
cp macos/Sources/ThreebotMacCore/*.swift "$mac/Sources/"
for file in "$mac/project.yml" "$ios/project.yml"; do
  sed -i '' -E -e "s/MARKETING_VERSION: .*/MARKETING_VERSION: \"$version\"/" \
    -e "s/CURRENT_PROJECT_VERSION: .*/CURRENT_PROJECT_VERSION: \"$build\"/" "$file"
done
iconset="$stage/Threebot.iconset"
mkdir -p "$iconset"
for size in 16 32 128 256 512; do
  sips -z "$size" "$size" web/public/icon-512.png --out "$iconset/icon_${size}x${size}.png" >/dev/null
  sips -z "$((size*2))" "$((size*2))" web/public/icon-512.png --out "$iconset/icon_${size}x${size}@2x.png" >/dev/null
done
iconutil -c icns "$iconset" -o "$mac/Resources/Threebot.icns"

# The same pinned Node as the Windows release. No dependency on Homebrew on the target Mac.
for cpu in arm64 x64; do
  if [[ "$cpu" = arm64 ]]; then
    hash=ff6e17d4874b76d272212b908cc020d6e815fba5a6c7eaaa06add725840307fd
  else
    hash=977614af0504c81045e7fd85596dbca0e5f951b96681516dadafedcca8c447f7
  fi
  name=node-v24.22.3-darwin-$cpu
  file="$cache/$name.tar.gz"
  if [[ ! -f "$file" ]] || ! echo "$hash  $file" | shasum -c -a 256 --status; then
    curl -fsSL --retry 3 "https://nodejs.org/dist/v24.22.3/$name.tar.gz" -o "$file"
  fi
  echo "$hash  $file" | shasum -c -a 256
  tar -xzf "$file" -C "$stage" "$name/bin/node" "$name/LICENSE"
done
lipo -create "$stage"/node-*/bin/node -output "$mac/node"
if [[ "${SKIP_WEB_BUILD:-0}" != 1 ]]; then
  npm ci --prefix web
  npm run build --prefix web
fi
runtime="$mac/Gateway"
test -f web/dist/index.html
node scripts/release-files.mts stage "$runtime"
cp package.json LICENSE NOTICE "$runtime/"
cp "$stage"/node-*-arm64/LICENSE "$runtime/Node-LICENSE"
for cpu in arm64 x64; do
  dir="$stage/$cpu"
  mkdir -p "$dir"
  cp server/package{,-lock}.json "$dir/"
  npm ci --prefix "$dir" --omit=dev --ignore-scripts --os=darwin --cpu="$cpu" --no-fund --no-audit
  test -d "$dir/node_modules/@img/sharp-darwin-$cpu"
  mkdir -p "$runtime/server/node_modules"
  ditto "$dir/node_modules" "$runtime/server/node_modules"
done
rm -rf "$runtime/server/node_modules/.bin"
node scripts/release-files.mts verify "$runtime/server"
for dir in "$ios" "$mac"; do
  (cd "$dir"; xcodegen generate)
  target="$OUT/$(basename "$dir")"
  if [[ -e "$target" ]]; then
    test -f "$target/.generated-apple-project" || { echo "Refusing to overwrite $target"; exit 1; }
    rm -rf "$target"
  fi
  touch "$dir/.generated-apple-project"
  mv "$dir" "$target"
done
cp LICENSE NOTICE "$OUT/"
cp macos/Apple-signing.txt "$OUT/START HERE.txt"
echo "Xcode projects ready in $OUT"
