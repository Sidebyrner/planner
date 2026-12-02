#!/bin/zsh
# Build Planner for the Mac and install it as /Applications/Planner.app, replacing the copy
# there. Run it after a change to keep the one installed Planner current:
#
#   apple/scripts/install-mac.sh
#
# Same bundle ID and team every time, so your server, sign-in and settings carry over.
set -euo pipefail

cd "${0:A:h}/.."
app_id=com.sidebyrner.planner
derived=build/install
target=/Applications/Planner.app
build=$(date +%Y%m%d.%H%M)   # shows in About Planner, so you can tell which build is installed

xcodegen --quiet

echo "==> Building Planner (Release, build $build)"
xcodebuild build -quiet \
  -project Planner.xcodeproj -scheme Planner -configuration Release \
  -destination "generic/platform=macOS" \
  -derivedDataPath $derived \
  CURRENT_PROJECT_VERSION=$build \
  -allowProvisioningUpdates

built=$derived/Build/Products/Release/Planner.app
[[ -d $built ]] || { echo "Build finished but $built is missing." >&2; exit 1; }

# Quit every running Planner (including debug copies from Xcode) so only this one runs.
if pgrep -f "Planner.app/Contents/MacOS/Planner" >/dev/null; then
  echo "==> Quitting Planner"
  osascript -e "quit app id \"$app_id\"" 2>/dev/null || true
  for _ in {1..20}; do pgrep -f "Planner.app/Contents/MacOS/Planner" >/dev/null || break; sleep 0.25; done
  pkill -f "Planner.app/Contents/MacOS/Planner" 2>/dev/null || true
fi

echo "==> Installing to $target"
rm -rf $target
ditto $built $target

open $target
echo "==> Planner build $build is installed and open."
