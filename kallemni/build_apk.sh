#!/bin/bash
# Build and sign one Kallemni APK.
#
#   ./build_apk.sh <variant> <room> <out.apk> [versionName] [versionCode]
#
#   variant   private = room baked in, opens straight into the room (no code screen)
#             public  = user types the code (nothing secret inside the APK)
#   room      the room code, ignored for the public variant
#   out.apk   output path; relative paths land next to this script
#
# Environment:
#   ANDROID_HOME   required; needs build-tools (default 34.0.0) and a platform (default 34)
#   BUILD_TOOLS    build-tools version directory      (default 34.0.0)
#   PLATFORM       platform version                   (default 34)
#   KEYSTORE       signing keystore path              (default: none -> unsigned build fails)
#   KS_PASS        keystore password                  (default: none)
#   KEY_PASS       key password                       (default: KS_PASS)
#   KS_ALIAS       key alias                          (default: kal)
#
# Prints "SIGNED <path>" and a sha256 on success. Any compile error fails the build.
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(cd "$HERE/.." && pwd)

VARIANT=${1:?usage: build_apk.sh <variant> <room> <out.apk> [versionName] [versionCode]}
ROOM=${2:-}
OUT=${3:-kallemni.apk}
VNAME=${4:-}
VCODE=${5:-}

case "$VARIANT" in
  team) VARIANT=private ;;                 # the release workflow calls it team
  private|public) ;;
  *) echo "unknown variant '$VARIANT' (expected private or public)" >&2; exit 2 ;;
esac
case "$OUT" in /*) ;; *) OUT="$HERE/$OUT" ;; esac

ANDROID_HOME=${ANDROID_HOME:?set ANDROID_HOME to the Android SDK root}
BT="$ANDROID_HOME/build-tools/${BUILD_TOOLS:-34.0.0}"
AJ="$ANDROID_HOME/platforms/android-${PLATFORM:-34}/android.jar"
for f in "$BT/aapt2" "$BT/d8" "$BT/zipalign" "$BT/apksigner" "$AJ"; do
  [ -e "$f" ] || { echo "missing build tool: $f" >&2; exit 2; }
done
command -v javac >/dev/null || { echo "javac not found on PATH" >&2; exit 2; }

KEYSTORE=${KEYSTORE:-}
if [ -z "$KEYSTORE" ]; then
  echo "KEYSTORE is not set; refusing to produce an unsigned release" >&2
  exit 2
fi
[ -f "$KEYSTORE" ] || { echo "keystore not found: $KEYSTORE" >&2; exit 2; }
KS_PASS=${KS_PASS:?set KS_PASS to the keystore password}
KEY_PASS=${KEY_PASS:-$KS_PASS}
KS_ALIAS=${KS_ALIAS:-kal}

cd "$HERE"
rm -rf build/apk
mkdir -p build/apk/assets build/apk/gen build/apk/obj build/apk/dex

cp core.js manifest.json site_assets/bg1.jpg site_assets/bg2.jpg site_assets/bg3.jpg \
   "$REPO"/art/wordmark.png "$REPO"/art/Cairo.ttf \
   "$REPO"/art/icon-180.png "$REPO"/art/icon-192.png "$REPO"/art/icon-512.png \
   "$REPO"/art/icon-96.png "$REPO"/art/icon-48.png build/apk/assets/

python3 - "$VARIANT" "$ROOM" "$HERE" <<'PY'
import sys
variant, room, here = sys.argv[1], sys.argv[2], sys.argv[3]
s = open(here + '/index.html', encoding='utf-8').read()
if variant == 'private':
    if not room:
        sys.exit('private variant needs a room code')
    s = s.replace("var DEFAULT_ROOM = '';", "var DEFAULT_ROOM = '%s';" % room)
    s = s.replace("var PRIVATE = false;", "var PRIVATE = true;")
s = s.replace('<div id="debug"></div>', '')
open(here + '/build/apk/assets/index.html', 'w', encoding='utf-8').write(s)
print('variant', variant, 'room', room or '(typed)')
PY

# The manifest carries its own version attributes, and aapt2's --version-name/--version-code are
# ignored when it does, so the version is written into a copy of the manifest instead.
python3 - "$VNAME" "$VCODE" "$HERE" <<'PY'
import re, sys
name, code, here = sys.argv[1], sys.argv[2], sys.argv[3]
s = open(here + '/android/AndroidManifest.xml', encoding='utf-8').read()
if code:
    s = re.sub(r'android:versionCode="[^"]*"', 'android:versionCode="%s"' % code, s, count=1)
if name:
    s = re.sub(r'android:versionName="[^"]*"', 'android:versionName="%s"' % name, s, count=1)
open(here + '/build/apk/AndroidManifest.xml', 'w', encoding='utf-8').write(s)
PY

"$BT/aapt2" compile --dir android/res -o build/apk/res.zip
"$BT/aapt2" link -o build/apk/base.apk -I "$AJ" --manifest build/apk/AndroidManifest.xml \
  -R build/apk/res.zip -A build/apk/assets --min-sdk-version 24 --target-sdk-version 34 \
  --java build/apk/gen

find android/src build/apk/gen -name '*.java' > build/apk/sources.txt
javac -encoding UTF-8 -source 8 -target 8 -nowarn -classpath "$AJ" -d build/apk/obj @build/apk/sources.txt

find build/apk/obj -name '*.class' > build/apk/classes.txt
[ -s build/apk/classes.txt ] || { echo "no classes compiled" >&2; exit 1; }
"$BT/d8" --lib "$AJ" --min-api 24 --output build/apk/dex $(cat build/apk/classes.txt)

cp build/apk/base.apk build/apk/work.apk
# fixed mtime so the same inputs give the same APK on every machine
touch -d '1980-01-01 00:00:00 UTC' build/apk/dex/classes.dex
(cd build/apk/dex && zip -q ../work.apk classes.dex)
rm -rf build/apk/repack && mkdir build/apk/repack && (cd build/apk/repack && unzip -q ../work.apk)
(cd build/apk/repack && zip -q -0 -X ../work2.apk resources.arsc && zip -q -X -r ../work2.apk . -x resources.arsc)
"$BT/zipalign" -f 4 build/apk/work2.apk build/apk/aligned.apk
"$BT/apksigner" sign --ks "$KEYSTORE" --ks-pass "pass:$KS_PASS" --key-pass "pass:$KEY_PASS" \
  --ks-key-alias "$KS_ALIAS" --out "$OUT" build/apk/aligned.apk
"$BT/apksigner" verify "$OUT"
echo "SIGNED $OUT"
sha256sum "$OUT"
ls -l "$OUT"
