#!/bin/bash
# Build the universal Mac disk image. Local builds omit distribution credentials.
set -euo pipefail
cd "$(dirname "$0")"
if [[ $# == 1 && "$1" == "--local" ]]; then
  identity=-
  label=Threebot-local
elif [[ $# == 2 && "$1" == "Developer ID Application: "* && -n "$2" ]]; then
  identity=$1
  profile=$2
  label=Threebot
else
  echo 'Usage: bash distribute.sh "Developer ID Application: Name (TEAMID)" "notary-profile"'
  echo 'For a local test only: bash distribute.sh --local'
  exit 1
fi
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
xcodebuild archive -quiet -project ThreebotMac.xcodeproj -scheme ThreebotMac \
  -configuration Release -destination 'generic/platform=macOS' -archivePath "$stage/Threebot.xcarchive" \
  -derivedDataPath "$stage/derived" CODE_SIGNING_ALLOWED=NO
app="$stage/Threebot.xcarchive/Products/Applications/Threebot.app"
# Re-sign inside out for distribution, including both architectures of sharp and libvips.
if [[ "$identity" != "-" ]]; then
  SRCROOT="$PWD" TARGET_BUILD_DIR="$app" CONTENTS_FOLDER_PATH=Contents \
    EXPANDED_CODE_SIGN_IDENTITY="$identity" EXPANDED_CODE_SIGN_IDENTITY_NAME="$identity" /bin/bash embed.sh
  codesign --force --timestamp --options runtime --sign "$identity" --entitlements Threebot.entitlements "$app"
else
  codesign --force --sign - --options runtime --entitlements Threebot.entitlements "$app"
fi
codesign --verify --deep --strict --all-architectures "$app"
(cd "$app/Contents/Resources/Gateway/server"; "$app/Contents/Helpers/node" -e 'console.log("Node",process.version,"sharp",require("sharp").versions.sharp)')
mkdir -p "$stage/disk" build
mv "$app" "$stage/disk/"
ln -s /Applications "$stage/disk/Applications"
dmg="$stage/$label.dmg"
hdiutil create -quiet -format UDZO -volname Threebot -srcfolder "$stage/disk" "$dmg"
if [[ "$identity" != "-" ]]; then
  codesign --force --timestamp --sign "$identity" "$dmg"
  xcrun notarytool submit "$dmg" --keychain-profile "$profile" --wait
  xcrun stapler staple "$dmg"
  xcrun stapler validate "$dmg"
fi
hdiutil verify -quiet "$dmg"
mv "$dmg" "build/$label.dmg"
echo "Ready: $PWD/build/$label.dmg"
