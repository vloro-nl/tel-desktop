#!/bin/bash
# Ondertekent de Mac-app met het vaste vloro-certificaat (zelf gemaakt, gratis) en maakt
# de zip (voor automatische updates) en de dmg (voor de eerste installatie).
set -euo pipefail
cd "$(dirname "$0")/.."
APP="dist/mac-universal/vloro telefoon.app"
[ -d "$APP" ] || { echo "Geen app gevonden"; exit 1; }
if [ -n "${MAC_CERT_P12:-}" ]; then
  KC="$RUNNER_TEMP/vloro.keychain-db"
  security create-keychain -p ci "$KC"
  security set-keychain-settings "$KC"
  security unlock-keychain -p ci "$KC"
  echo "$MAC_CERT_P12" | base64 --decode > "$RUNNER_TEMP/cert.p12"
  security import "$RUNNER_TEMP/cert.p12" -k "$KC" -P "$MAC_CERT_PASSWORD" -T /usr/bin/codesign
  # Zelf gemaakt certificaat vertrouwen voor ondertekenen (alleen op de bouwmachine)
  openssl pkcs12 -in "$RUNNER_TEMP/cert.p12" -passin "pass:$MAC_CERT_PASSWORD" -nokeys -legacy -out "$RUNNER_TEMP/cert.pem" 2>/dev/null || \
    openssl pkcs12 -in "$RUNNER_TEMP/cert.p12" -passin "pass:$MAC_CERT_PASSWORD" -nokeys -out "$RUNNER_TEMP/cert.pem"
  sudo security add-trusted-cert -d -r trustRoot -p codeSign -k /Library/Keychains/System.keychain "$RUNNER_TEMP/cert.pem" || true
  security set-key-partition-list -S apple-tool:,apple: -s -k ci "$KC" >/dev/null
  security list-keychains -d user -s "$KC" $(security list-keychains -d user | tr -d '"')
  ID=$(security find-identity -p codesigning "$KC" | awk '/"vloro tel"/{print $2; exit}')
  echo "Ondertekenen met $ID"
  codesign --force --deep --entitlements build/entitlements.mac.plist --sign "$ID" --keychain "$KC" "$APP"
else
  echo "Geen certificaat: ad-hoc ondertekenen"
  codesign --force --deep --entitlements build/entitlements.mac.plist --sign - "$APP"
fi
codesign --verify --deep --strict "$APP"
codesign -dvvv "$APP" 2>&1 | grep -E "^(Authority|Identifier|TeamIdentifier)" || true
codesign -d -r- "$APP" 2>&1 | tail -1
rm -f dist/vloro-tel-mac.zip dist/vloro-tel-mac.dmg
ditto -c -k --keepParent "$APP" dist/vloro-tel-mac.zip
STAGE="$RUNNER_TEMP/dmg"; rm -rf "$STAGE"; mkdir -p "$STAGE"
ditto "$APP" "$STAGE/vloro telefoon.app"
ln -s /Applications "$STAGE/Apps"
hdiutil create -volname "vloro telefoon" -srcfolder "$STAGE" -ov -format UDZO dist/vloro-tel-mac.dmg
ls -la dist
