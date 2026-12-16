# What the tests actually prove

Written against the source in this repository, on the builds published at
https://github.com/instinct-works/kallemni/releases

## Proven, with tests that fail if they stop being true

| Area | What is checked | Where |
| --- | --- | --- |
| Audio codec | G.711 mu-law matches the reference table, all 256 codes round-trip (except the negative-zero code folding onto `0xff`), error stays inside the quantisation step, one second of audio encodes in well under a millisecond | `tests/unit/mulaw-plate.test.cjs` |
| Room crypto | PBKDF2-SHA256 then AES-GCM; a room code always derives the same key, a different room never opens the packet, every packet gets a fresh IV, tampered or truncated packets are rejected instead of throwing | `tests/unit/crypto.test.cjs` |
| Wire format | MQTT 3.1.1 CONNECT/SUBSCRIBE/PUBLISH byte layout, packet ids, QoS1 acks, packets split across frames and several packets in one frame, multi-byte remaining length up to 20 KB | `tests/unit/mqtt-framing.test.cjs` |
| Session | hello layouts (with and without plate), stream chunk headers (id, sequence, total), own-topic echo ignored, garbage dropped, reconnect with capped backoff, close stops every timer | `tests/unit/session.test.cjs` |
| Two clients, real broker | A real MQTT broker, two real clients: presence with name/plate/status, a second of audio arrives complete and in order (envelope correlation 0.99+), a client in another room hears nothing, a wrong room code cannot read the traffic, a dropped client reconnects and keeps working | `tests/broker/e2e.test.cjs` |
| Sustained use | 60 clips back to back with no loss or duplicates (p95 7 ms, heap +2.9 MB), and a peer that drops and rejoins gets exactly one new clip | `tests/broker/soak.test.cjs` |
| Java and JS agree | mu-law byte for byte, room normalisation, the same PBKDF2 key, and a packet encrypted by one side opens on the other | `tests/interop/run.cjs` |
| The screen | No console errors, RTL and the Cairo font, no sideways scroll at 360x640 / 390x844 / 412x915 / 800x1280 / 800x360 (screenshots kept), both first-run flows, press-and-hold changes state, two browsers in one room see each other, DOMContentLoaded ~50 ms, 114 nodes, no long tasks over 200 ms, contrast and tap targets | `tests/ui/app.spec.mjs` |
| The tree itself | No keystore, no room file, no signing password, no real room code anywhere in the tree, `DEFAULT_ROOM` empty in the source, manifest permissions and exports, every referenced asset present, only the two named brokers, the build refuses to sign without a key | `tests/static/checks.mjs` |
| The APK | Version, signature, that the public build carries no room, that it carries no key file | `.github/workflows/ci.yml` |
| An announcement, received | The receive side fed directly, no broker: a plain announcement, one carrying a plate and status, an Arabic one, and a one-character name all arrive with their fields intact; a truncated one does not throw | `tests/unit/hello-receive.test.cjs` |
| Presence when you join | A person who joins a room where someone is already waiting sees them at once, not at the next 15-second heartbeat, and a one or two character name is announced like any other. Measured on both real brokers: about 1.0 s from joining to seeing the other side (it was 12.0 s, or never). `node tests/live/presence.cjs`, or with `--broker wss://broker.hivemq.com:8884/mqtt` against a real one | `tests/live/presence.cjs` |
| The brokers it ships with | The app's own `core.js` against the real `broker.hivemq.com:8884` and `broker.emqx.io:8084`: both connect in under a second, presence both ways, a 4-second clip arrives complete, in order, as one message, sample-for-sample identical, and a client in another room hears nothing. Run by hand (it depends on a third-party service): `node tests/live/public-broker.cjs` | `tests/live/public-broker.cjs` |
| The Android Java, without a device | The app's own sources compiled against `android.jar` on a plain JVM: the plate parser accepts and rejects the same inputs as `core.js`, the bridge escapes apostrophes and backslashes before handing strings to the WebView, the room normaliser keeps the whole code | `tests/android-logic/run.cjs` |

## Not proven, and not claimed

- **Audio in the ears.** Nothing here records or plays real sound. The fake microphone in the browser tests produces a tone; the codec is verified numerically, not by listening. Whether it sounds right on a phone is untested.
- **The public brokers under stress.** One clip and a 40-second idle window (then talking again, no reconnect) were run against both real brokers and passed. Their rate limits under sustained use, their outages, and whether a mobile network blocks them are still unknown, and the live test depends on a third-party service, so it is run by hand and not part of CI.
- **Battery, heat, background lifetime.** No measurement of what the foreground service costs over an hour in a pocket.
- **Two real phones at once.** Everything two-client is either two browser contexts or two Node clients.
- **Other Android versions and skins.** The device smoke runs one emulator image (API 30, x86_64). minSdk is 24; nothing below 30 has been tried.
- **The Arabic on a real device.** Font fallback, shaping and the plate rendering are checked in Chromium, not in the Android WebView.
- **Long-term drift.** Six builds were not run for hours each.
- **A real Android runtime.** `device.yml` is written and does the work — install, launch, foreground
  service, notification, microphone denied then granted, talk press, audio focus dump, service stop,
  logcat crash scan, screenshots — but it has not passed yet: the emulator does not finish booting
  on a two-core hosted runner (three attempts: 11 min and 16 min through the emulator action, 5 min
  booted directly with KVM present). Until it runs on a device that boots, nothing in this repository
  proves the app on Android itself.

## Known defects

- Fixed in 0.6: the web build truncated the room code at 10 characters while Android kept all of it, so a browser and a phone in the same room never met. Regression test: `tests/interop/run.cjs`, plus the normalisation test in `tests/unit/crypto.test.cjs`.
- Fixed in 0.6: a session closed while a hello or chunk was still being encrypted threw on a null socket.
- Fixed in 0.7: a person joining a room where someone was already waiting saw an empty room for up to 15 seconds, because presence was only announced on connect and on a 15-second heartbeat and nothing asked who was there. A peer's announcement now gets an answer straight back, rate-limited to once a second.
- Fixed in 0.7: an announcement shorter than 5 bytes was thrown away on receipt, so anyone with a one or two character name and no plate was never announced at all. The minimum is now per type: 3 bytes for an announcement, 10 for an audio packet.
- Open: `0x7f` (negative zero) is not preserved by the codec; it folds onto `0xff`. Harmless, but it means the codec is not a perfect round trip.
- Open: the browser build asks for a name on first run even when the room is baked in. A choice, not a bug, but worth knowing.

## How to run it

    node --test tests/unit/*.test.cjs
    npm install --prefix tests && node --test tests/broker/*.test.cjs
    node --test tests/interop/run.cjs          # needs a JDK
    node tests/static/checks.mjs               # ROOM_CODE=... to also scan for a real code
    cd tests && npx playwright install chromium && npx playwright test
