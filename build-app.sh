#!/bin/zsh
# Builds dist/Mac Android Transfer.app and dist/Mac-Android-Transfer-mac.zip (the "Download for Mac" file).
# The app carries its own copy of Node.js, so nothing else needs installing to Send and Receive.
set -euo pipefail
cd "$(dirname "$0")"
NODE_VERSION="v$(node -p 'process.versions.node')"
ARCH=$([ "$(uname -m)" = arm64 ] && echo arm64 || echo x64)
APP="dist/Mac Android Transfer.app"
NODE_TGZ="dist/node-$NODE_VERSION-darwin-$ARCH.tar.gz"

mkdir -p dist
# Homebrew's node depends on other Homebrew libraries, so bundle the self-contained build from nodejs.org.
[ -f "$NODE_TGZ" ] || curl -fL -o "$NODE_TGZ" "https://nodejs.org/dist/$NODE_VERSION/node-$NODE_VERSION-darwin-$ARCH.tar.gz"

rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
swiftc -O -o "$APP/Contents/MacOS/MacAndroidTransfer" app/main.swift
tar -xzf "$NODE_TGZ" -C dist "node-$NODE_VERSION-darwin-$ARCH/bin/node"
mv "dist/node-$NODE_VERSION-darwin-$ARCH/bin/node" "$APP/Contents/Resources/node"
rm -rf "dist/node-$NODE_VERSION-darwin-$ARCH"
# App icon: draw it, then pack every size macOS wants into an .icns.
ICONSET=dist/AppIcon.iconset
rm -rf "$ICONSET"; mkdir -p "$ICONSET"
swift app/make-icon.swift dist/icon-1024.png
for s in 16 32 128 256 512; do
  sips -z $s $s dist/icon-1024.png --out "$ICONSET/icon_${s}x${s}.png" >/dev/null
  sips -z $((s*2)) $((s*2)) dist/icon-1024.png --out "$ICONSET/icon_${s}x${s}@2x.png" >/dev/null
done
iconutil -c icns "$ICONSET" -o "$APP/Contents/Resources/AppIcon.icns"
cp server.ts quickshare.ts phone-page.ts index.html phone.html "$APP/Contents/Resources/"

cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>Mac Android Transfer</string>
  <key>CFBundleDisplayName</key><string>Mac Android Transfer</string>
  <key>CFBundleIdentifier</key><string>com.anasaran05.mac-android-transfer</string>
  <key>CFBundleExecutable</key><string>MacAndroidTransfer</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>LSMinimumSystemVersion</key><string>12.0</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSLocalNetworkUsageDescription</key><string>Finds your phone on Wi-Fi so it can send and receive files.</string>
  <key>NSBonjourServices</key><array><string>_FC9F5ED42C8A._tcp</string></array>
</dict></plist>
PLIST

codesign --force --deep -s - "$APP" # ad-hoc signature; not notarized
rm -f dist/Mac-Android-Transfer-mac.zip
ditto -c -k --keepParent "$APP" dist/Mac-Android-Transfer-mac.zip
echo "Built: $APP"
echo "Download file: dist/Mac-Android-Transfer-mac.zip"
