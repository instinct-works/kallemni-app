# كلمني (Kallemni)

Push-to-talk for two phones. One room, one button, no accounts.

The screen is a bundled HTML/JS page (`kallemni/index.html`, `kallemni/core.js`) inside a thin
Android shell that keeps the relay in a foreground service (`kallemni/android/src`). Audio is
8 kHz mono, G.711 mu-law, encrypted per room with AES-GCM (PBKDF2-SHA256, 60k rounds), carried
over MQTT 3.1.1 to public brokers.

## What is in the repo

    kallemni/            the app: page, core.js (codec, crypto, MQTT client, session), android/
    art/                 full-resolution assets the APK build copies in
    tests/               unit, broker, cross-language and static checks
    .github/workflows/   CI: tests, then a signed APK per release

## Building

    export ANDROID_HOME=/path/to/android-sdk      # build-tools 34.0.0, platform android-34
    export KEYSTORE=/path/to/signing.jks          # not in this repo, never will be
    export KS_PASS=...  KEY_PASS=...

    kallemni/build_apk.sh public  ''      out/kallemni.apk   1.0 100   # user types the room code
    kallemni/build_apk.sh private ROOM123 out/kallemni-team.apk 1.0 100 # room baked in

The build fails if `KEYSTORE` or `KS_PASS` is missing; there is no placeholder signing path.
The same inputs produce the same APK byte for byte.

## Secrets

The signing key and the room code live only in the repository's Actions secrets
(`KEYSTORE_B64`, `KS_PASS`, `KEY_PASS`, `ROOM_CODE`). They are not in the tree and not in the
history: this repository was created without them.

## Tests

    node --test tests/unit/       # codec, crypto, MQTT framing, session state machine
    npm --prefix tests install && node --test tests/broker/   # real broker, two clients
    node tests/interop/run.cjs    # Java and JS must agree byte for byte
    node tests/static/checks.mjs  # no secrets, manifest, assets, shipped-page checks
