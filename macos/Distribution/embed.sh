#!/bin/bash
# Called by Xcode before it seals the outer app. Sign every embedded executable with the build identity.
set -euo pipefail
contents="$TARGET_BUILD_DIR/$CONTENTS_FOLDER_PATH"
runtime="$contents/Resources/Gateway"
mkdir -p "$contents/Helpers"
rm -rf "$runtime"
ditto --noextattr --norsrc "$SRCROOT/Gateway" "$runtime"
install -m 755 "$SRCROOT/node" "$contents/Helpers/node"
identity="${EXPANDED_CODE_SIGN_IDENTITY:--}"
timestamp=--timestamp=none
if [[ "${EXPANDED_CODE_SIGN_IDENTITY_NAME:-}" == "Developer ID Application:"* ]]; then timestamp=--timestamp; fi
sign() {
  # Ad hoc builds have no Team ID for hardened library validation.
  if [[ "$identity" == "-" ]]; then
    codesign --force --sign - "$@"
  else
    codesign --force --options runtime "$timestamp" --sign "$identity" "$@"
  fi
}
sign --entitlements "$SRCROOT/Node.entitlements" "$contents/Helpers/node"
while IFS= read -r -d '' lib; do
  sign "$lib"
done < <(find "$runtime/server/node_modules" \( -name '*.dylib' -o -name '*.node' \) -print0)
