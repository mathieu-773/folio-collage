#!/usr/bin/env bash
# Reproducible Linux packaging for Folio (.deb + portable .tar.xz).
#
# Usage:
#   scripts/package-deb.sh [out-dir]   (default: /tmp/folio-pkg)
# Env:
#   FOLIO_BIN      Binary path (default: src-tauri/target/dist/folio, else release)
#   FOLIO_ORT_LIB  Path to libonnxruntime.so (default: /tmp/folio-ort/onnxruntime-linux-x64-1.32.0/lib/libonnxruntime.so)
set -euo pipefail
umask 022

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
VERSION="$(grep -m1 '^version[[:space:]]*=' "$ROOT/src-tauri/Cargo.toml" | sed -E 's/.*"([^"]+)".*/\1/')"
[ -n "$VERSION" ] || { echo "ERROR: could not read version from src-tauri/Cargo.toml" >&2; exit 1; }
OUT="${1:-/tmp/folio-pkg}"
if [ -n "${FOLIO_BIN:-}" ]; then
  BIN="$FOLIO_BIN"
elif [ -x "$ROOT/src-tauri/target/dist/folio" ]; then
  BIN="$ROOT/src-tauri/target/dist/folio"
else
  BIN="$ROOT/src-tauri/target/release/folio"
fi
[ -x "$BIN" ] || { echo "ERROR: binary missing: $BIN — build first" >&2; exit 1; }

SMART_SRC="$ROOT/src-tauri/resources/smart"
ORT_LIB="${FOLIO_ORT_LIB:-/tmp/folio-ort/onnxruntime-linux-x64-1.32.0/lib/libonnxruntime.so}"
SKILL_MD="$ROOT/skills/folio-collage/SKILL.md"
for f in "$SMART_SRC/yunet.onnx" "$SMART_SRC/dfine.onnx" "$SMART_SRC/THIRD_PARTY.md" "$SKILL_MD" "$ORT_LIB"; do
  [ -s "$f" ] || { echo "ERROR: required package input missing: $f (set FOLIO_ORT_LIB for ONNX Runtime)" >&2; exit 1; }
done
ORT_NOTICES="$(dirname "$ORT_LIB")/../ThirdPartyNotices.txt"

# Anti-blank-window gate: reject dev-URL builds or missing embedded font.
DEV_URL_COUNT="$(strings "$BIN" | grep -c '127\.0\.0\.1:8080' || true)"
if [ "$DEV_URL_COUNT" != "0" ]; then
  echo "ERROR: $BIN embeds dev URL 127.0.0.1:8080 ($DEV_URL_COUNT occurrences) — rebuild with npm run build first" >&2
  exit 1
fi
if ! strings "$BIN" | grep -F '/fonts/InterVariable.woff2' >/dev/null; then
  echo "ERROR: $BIN is missing embedded /fonts/InterVariable.woff2" >&2
  exit 1
fi

# Dynamically declare libwebp7 only if actually linked via NEEDED.
DEPS="libwebkit2gtk-4.1-0, libjavascriptcoregtk-4.1-0, libsoup-3.0-0, libgtk-3-0t64 | libgtk-3-0, libheif1"
TAR_APT_HINT="libwebkit2gtk-4.1-0 libgtk-3-0t64 libsoup-3.0-0 libheif1"
if readelf -d "$BIN" | grep -F 'libwebp.so.7' >/dev/null; then
  DEPS="$DEPS, libwebp7"
  TAR_APT_HINT="$TAR_APT_HINT libwebp7"
fi

mkdir -p "$OUT"
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT

# --- .deb staging tree --------------------------------------------------
mkdir -p "$STAGE/deb/DEBIAN" \
         "$STAGE/deb/usr/bin" \
         "$STAGE/deb/usr/share/applications" \
         "$STAGE/deb/usr/share/icons/hicolor/32x32/apps" \
         "$STAGE/deb/usr/share/icons/hicolor/128x128/apps" \
         "$STAGE/deb/usr/share/icons/hicolor/256x256/apps" \
         "$STAGE/deb/usr/share/folio/sample-photos" \
         "$STAGE/deb/usr/share/folio/smart" \
         "$STAGE/deb/usr/share/folio/skills/folio-collage"

cp "$BIN" "$STAGE/deb/usr/bin/folio"
cp -r "$ROOT/sample-photos/." "$STAGE/deb/usr/share/folio/sample-photos/"
cp "$SKILL_MD" "$STAGE/deb/usr/share/folio/skills/folio-collage/SKILL.md"
cp "$SMART_SRC/yunet.onnx" "$SMART_SRC/dfine.onnx" "$SMART_SRC/THIRD_PARTY.md" \
   "$STAGE/deb/usr/share/folio/smart/"
# Dereference symlink so the real shared library bytes ship in the package.
cp -L "$ORT_LIB" "$STAGE/deb/usr/share/folio/smart/libonnxruntime.so"
[ -s "$ORT_NOTICES" ] && cp "$ORT_NOTICES" "$STAGE/deb/usr/share/folio/smart/ThirdPartyNotices.txt"

cp "$ROOT/src-tauri/icons/32x32.png"      "$STAGE/deb/usr/share/icons/hicolor/32x32/apps/folio.png"
cp "$ROOT/src-tauri/icons/128x128.png"    "$STAGE/deb/usr/share/icons/hicolor/128x128/apps/folio.png"
cp "$ROOT/src-tauri/icons/128x128@2x.png" "$STAGE/deb/usr/share/icons/hicolor/256x256/apps/folio.png"

cat > "$STAGE/deb/usr/share/applications/folio.desktop" <<'DESKTOP'
[Desktop Entry]
Name=Folio
GenericName=Collage Studio
Comment=Local-first print collage studio
Exec=folio
Icon=folio
Terminal=false
Type=Application
Categories=Graphics;Photography;
StartupWMClass=folio
DESKTOP

cat > "$STAGE/deb/DEBIAN/control" <<CONTROL
Package: folio
Version: $VERSION
Section: graphics
Priority: optional
Architecture: amd64
Maintainer: Mathieu <mathieu@local>
Depends: $DEPS
Description: Folio: Local-first print collage studio
 Desktop print collage editor with adaptive layouts, native HEIC/ICC
 handling, multi-page projects, smart crop (YuNet+D-FINE), agent CLI/MCP
 interface, and print-DPI JPEG/PNG/TIFF/WebP/PDF export.
CONTROL

# --- portable tarball staging tree -------------------------------------
mkdir -p "$STAGE/tar/folio/sample-photos" \
         "$STAGE/tar/folio/smart" \
         "$STAGE/tar/folio/skills/folio-collage"
cp "$BIN" "$STAGE/tar/folio/folio"
cp -r "$ROOT/sample-photos/." "$STAGE/tar/folio/sample-photos/"
cp "$SKILL_MD" "$STAGE/tar/folio/skills/folio-collage/SKILL.md"
cp "$SMART_SRC/yunet.onnx" "$SMART_SRC/dfine.onnx" "$SMART_SRC/THIRD_PARTY.md" \
   "$STAGE/tar/folio/smart/"
cp -L "$ORT_LIB" "$STAGE/tar/folio/smart/libonnxruntime.so"
[ -s "$ORT_NOTICES" ] && cp "$ORT_NOTICES" "$STAGE/tar/folio/smart/ThirdPartyNotices.txt"

cat > "$STAGE/tar/folio/README.txt" <<README
Folio: local-first collage editor (Linux x86_64)
Run: ./folio
Agent interface: ./folio agent guide | ./folio mcp (skill: skills/folio-collage/SKILL.md)
Needs: $TAR_APT_HINT (Ubuntu: sudo apt install $TAR_APT_HINT)
README

# --- explicit permissions (never inherited from umask) ------------------
find "$STAGE" -type d -exec chmod 755 {} +
find "$STAGE" -type f -exec chmod 644 {} +
chmod 755 "$STAGE/deb/usr/bin/folio" \
          "$STAGE/tar/folio/folio" \
          "$STAGE/deb/usr/share/folio/smart/libonnxruntime.so" \
          "$STAGE/tar/folio/smart/libonnxruntime.so"

# --- build --------------------------------------------------------------
DEB_OUT="$OUT/folio_${VERSION}_amd64.deb"
TAR_OUT="$OUT/folio-linux-x86_64.tar.xz"
rm -f "$DEB_OUT" "$TAR_OUT"
dpkg-deb -Zxz -z9 --root-owner-group --build "$STAGE/deb" "$DEB_OUT" >/dev/null
XZ_OPT=-9 tar -cJf "$TAR_OUT" -C "$STAGE/tar" folio

# --- verify permissions & bundled payloads ------------------------------
DEB_LIST="$(dpkg-deb --contents "$DEB_OUT")"
TAR_LIST="$(tar -tJvf "$TAR_OUT")"
fail=0
echo "$DEB_LIST" | grep -qE '^-rwxr-xr-x .*usr/bin/folio$' \
  || { echo "PERMISSION FAIL: /usr/bin/folio not 755 in .deb" >&2; fail=1; }
echo "$TAR_LIST" | grep -qE '^-rwxr-xr-x .*folio/folio$' \
  || { echo "PERMISSION FAIL: folio/folio not 755 in tarball" >&2; fail=1; }
for entry in usr/share/folio/smart/yunet.onnx usr/share/folio/smart/dfine.onnx \
             usr/share/folio/smart/THIRD_PARTY.md usr/share/folio/skills/folio-collage/SKILL.md; do
  echo "$DEB_LIST" | grep -qE "^-rw-r--r-- .*$entry\$" \
    || { echo "BUNDLE FAIL: $entry missing or not 644 in .deb" >&2; fail=1; }
done
echo "$DEB_LIST" | grep -qE '^-rwxr-xr-x .*usr/share/folio/smart/libonnxruntime\.so$' \
  || { echo "BUNDLE FAIL: libonnxruntime.so missing or not 755 in .deb" >&2; fail=1; }
echo "$TAR_LIST" | grep -qE '^-rwxr-xr-x .*folio/smart/libonnxruntime\.so$' \
  || { echo "BUNDLE FAIL: libonnxruntime.so missing or not 755 in tarball" >&2; fail=1; }
echo "$TAR_LIST" | grep -qE '^-rw-r--r-- .*folio/skills/folio-collage/SKILL\.md$' \
  || { echo "BUNDLE FAIL: SKILL.md missing or not 644 in tarball" >&2; fail=1; }
[ "$fail" = 0 ] || { echo "PACKAGING VERIFICATION FAILED — do not ship" >&2; exit 1; }

echo "Permissions & payloads verified (Depends: $DEPS)."
ls -lh "$DEB_OUT" "$TAR_OUT"
sha256sum "$DEB_OUT" "$TAR_OUT"
