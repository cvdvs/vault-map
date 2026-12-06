#!/bin/bash
# Build mac/Vault Map.app. Add --install to also copy it to /Applications.
set -euo pipefail
cd "$(dirname "$0")/.."

APP="mac/Vault Map.app"
RES="$APP/Contents/Resources/app"
NODE="$(node -p 'process.execPath')"

[ -f mac/icon.icns ] || python3 mac/icon.py

rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$RES/scripts" "$RES/public"
clang -fobjc-arc -O2 -framework Cocoa -framework WebKit -o "$APP/Contents/MacOS/VaultMap" mac/main.m
cp mac/Info.plist "$APP/Contents/Info.plist"
cp mac/icon.icns "$APP/Contents/Resources/vault-map.icns"

# The app's own copy of Node, so it keeps working if the Mac's Node version changes.
cp "$NODE" "$APP/Contents/MacOS/vault-map-node"

cp scripts/scan.mjs scripts/serve.mjs scripts/refresh.mjs scripts/bake.mjs "$RES/scripts/"
cp public/index.html public/map.js "$RES/public/"
cp package.json "$RES/"
# The app reads the same settings file as `npm start`, copied in at build time.
[ -f vault-map.config.json ] && cp vault-map.config.json "$RES/"

# Only the files the app loads, not the whole of node_modules.
copy() { mkdir -p "$RES/$(dirname "$1")"; cp -R "$1" "$RES/$1"; }
copy node_modules/js-yaml
# The bake, for Rebuild map: these three packages and everything they need.
for pkg in $(node -e '
  const seen = new Set(), visit = (n) => { if (seen.has(n)) return; seen.add(n);
    Object.keys(require(`./node_modules/${n}/package.json`).dependencies ?? {}).forEach(visit); };
  ["graphology", "graphology-communities-louvain", "d3-force-3d"].forEach(visit);
  console.log([...seen].join(" "))'); do
  copy "node_modules/$pkg"
done
copy node_modules/marked/lib/marked.esm.js
copy node_modules/dompurify/dist/purify.es.mjs
copy node_modules/three/build/three.module.min.js
copy node_modules/three/examples/jsm/controls/OrbitControls.js
for f in node_modules/@fontsource/alegreya-sans/files/alegreya-sans-latin{,-ext}-{400,500}-normal.woff2 \
         node_modules/@fontsource/spectral/files/spectral-latin{,-ext}-{400,500}-normal.woff2; do
  copy "$f"
done

codesign --force -s - "$APP/Contents/MacOS/vault-map-node"
codesign --force -s - "$APP"

if [ "${1:-}" = "--install" ]; then
  rm -rf "/Applications/Vault Map.app"
  ditto "$APP" "/Applications/Vault Map.app"
  echo "installed: /Applications/Vault Map.app"
else
  echo "built: $APP ($(du -sh "$APP" | cut -f1)). Run npm run app -- --install to copy it to /Applications."
fi
