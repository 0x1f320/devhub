#!/bin/bash
set -euo pipefail
unset CDPATH

if [[ $(uname -s) != Darwin ]]; then
  echo "Build DevHub.app on macOS." >&2
  exit 1
fi

root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"
arch=$(uname -m)
node=$(node -p 'process.execPath')
if ! "$node" -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 24 || major === 24 && minor >= 12 ? 0 : 1)'; then
  echo "Build with Node.js 24.12 or later." >&2
  exit 1
fi
node_arch=$("$node" -p 'process.arch')
if [[ "$arch:$node_arch" != arm64:arm64 && "$arch:$node_arch" != x86_64:x64 ]]; then
  echo "Build with Node.js for the current architecture." >&2
  exit 1
fi

output="$root/dist"
mkdir -p "$output"
stage=$(mktemp -d "$output/.build.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
app="$stage/DevHub.app"
contents="$app/Contents"
resources="$contents/Resources"
runtime="$resources/devhub"
mkdir -p "$contents/MacOS" "$resources/bin" "$runtime"
cp desktop/macos/Info.plist "$contents/"
/usr/libexec/PlistBuddy -c "Set :CFBundleVersion ${GITHUB_RUN_NUMBER:-1}" "$contents/Info.plist"
cp -p "$node" "$resources/node"
cp "$(dirname "$node")/../LICENSE" "$resources/Node-LICENSE.txt"
install -m 755 desktop/macos/devhub "$resources/bin/devhub"
cp package.json package-lock.json "$runtime/"
cp -R src examples "$runtime/"
(
  cd "$runtime"
  npm ci --omit=dev
  PLAYWRIGHT_BROWSERS_PATH=0 "$resources/node" node_modules/playwright/cli.js install --only-shell chromium
)

/usr/bin/swiftc -swift-version 6 -target "$arch-apple-macosx14.0" -parse-as-library \
  desktop/macos/*.swift -o "$contents/MacOS/DevHub"

iconset="$stage/DevHub.iconset"
mkdir "$iconset"
sed 's/viewBox=/width="1024" height="1024" viewBox=/' assets/icon.svg > "$stage/icon.svg"
/usr/bin/sips -s format png "$stage/icon.svg" --out "$stage/icon.png" >/dev/null
for scale in 16 32 128 256 512; do
  /usr/bin/sips -z "$scale" "$scale" "$stage/icon.png" --out "$iconset/icon_${scale}x${scale}.png" >/dev/null
  /usr/bin/sips -z "$((scale * 2))" "$((scale * 2))" "$stage/icon.png" --out "$iconset/icon_${scale}x${scale}@2x.png" >/dev/null
done
/usr/bin/iconutil -c icns "$iconset" -o "$resources/DevHub.icns"

/usr/bin/codesign --force --sign - "$app"
/usr/bin/codesign --verify --strict "$app"
"$resources/bin/devhub" --help >/dev/null
archive="DevHub-macOS-$arch.zip"
/usr/bin/ditto -c -k --keepParent "$app" "$stage/$archive"
mv "$stage/$archive" "$output/$archive"
echo "Built $output/$archive"
