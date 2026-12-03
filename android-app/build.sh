#!/bin/bash
# Build the Pen Plotter phone app (no Gradle needed): ./build.sh  ->  build/PenPlotter.apk
set -euo pipefail
cd "$(dirname "$0")"
SDK="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Library/Android/sdk}}"
BT="$(ls -d "$SDK"/build-tools/* | sort -V | tail -1)"
PLATFORM="$(ls -d "$SDK"/platforms/android-3[4-9]* 2>/dev/null | sort -V | head -1)"
JAR="$PLATFORM/android.jar"
[ -f "$JAR" ] || { echo "No Android platform (34+) found in $SDK/platforms"; exit 1; }

rm -rf build && mkdir -p build/gen build/classes build/dex build/assets/www
# the workbench page goes inside the app, so the phone needs no computer (LocalServer serves it)
cp ../index.html ../finlay_handwriting.json ../printer-sim.js build/assets/www/
"$BT/aapt2" compile --dir res -o build/res.zip
"$BT/aapt2" link -o build/unsigned.apk -I "$JAR" --manifest AndroidManifest.xml build/res.zip -A build/assets \
    --java build/gen --min-sdk-version 26 --target-sdk-version 34 --version-code 3 --version-name 2.1 --auto-add-overlay
javac -nowarn --release 11 -encoding UTF-8 -classpath "$JAR" -d build/classes \
    $(find src build/gen -name '*.java')
"$BT/d8" --release --lib "$JAR" --min-api 26 --output build/dex $(find build/classes -name '*.class')
(cd build/dex && zip -q ../unsigned.apk classes.dex)
"$BT/zipalign" -f 4 build/unsigned.apk build/aligned.apk

KS="$HOME/.android/debug.keystore"
if [ ! -f "$KS" ]; then
    mkdir -p "$HOME/.android"
    keytool -genkeypair -keystore "$KS" -storepass android -keypass android -alias androiddebugkey \
        -dname "CN=Android Debug,O=Android,C=US" -keyalg RSA -keysize 2048 -validity 10000 >/dev/null
fi
"$BT/apksigner" sign --ks "$KS" --ks-pass pass:android --key-pass pass:android --out build/PenPlotter.apk build/aligned.apk
echo "Built $(pwd)/build/PenPlotter.apk"
