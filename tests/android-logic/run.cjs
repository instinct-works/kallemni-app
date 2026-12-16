'use strict';
/* The Android Java that no other test touches, run on a plain JVM with android.jar on the
   classpath. No emulator, no device, seconds to run. */
const test = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const { mkdtempSync, mkdirSync, existsSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const KC = require('../../kallemni/core.js');

const ROOT = join(__dirname, '..', '..');
const SRC = join(ROOT, 'kallemni', 'android', 'src', 'com', 'kallemni', 'app');
const SDK = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || '';
const AJ = join(SDK, 'platforms', 'android-34', 'android.jar');

function run() {
  if (!existsSync(AJ)) throw new Error('android.jar not found at ' + AJ + ' (set ANDROID_HOME)');
  const out = mkdtempSync(join(tmpdir(), 'kal-android-'));
  mkdirSync(join(out, 'classes'));
  const sources = ['MainActivity.java', 'PttService.java', 'Mqtt.java', 'Crypto.java', 'Mulaw.java'].map(f => join(SRC, f));
  execFileSync('javac', ['-encoding', 'UTF-8', '-nowarn', '-classpath', AJ, '-d', join(out, 'classes'),
    ...sources, join(__dirname, 'AndroidLogicTest.java')], { stdio: 'inherit' });
  return execFileSync('java', ['-classpath', join(out, 'classes') + ':' + AJ, 'AndroidLogicTest'], { encoding: 'utf8' });
}

const unesc = v => v.replace(/\\u([0-9a-f]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
const lines = run().trim().split('\n').map(l => l.split('\t').map(unesc));

test('the Java plate parser accepts what the app accepts, and rejects the rest', () => {
  const rows = lines.filter(r => r[0] === 'PLATE');
  assert.ok(rows.length >= 8);
  for (const [, input, got, want] of rows) {
    assert.strictEqual(got, want, 'normPlate(' + JSON.stringify(input) + ')');
  }
});

test('the Java plate parser agrees with core.js on the same inputs', () => {
  for (const [, input, got] of lines.filter(r => r[0] === 'PLATE')) {
    assert.strictEqual(got, KC.normPlate(input), 'disagreement on ' + JSON.stringify(input));
  }
});

test('the bridge escapes what it must before handing strings to the WebView', () => {
  const rows = lines.filter(r => r[0] === 'JSSTR');
  assert.ok(rows.length >= 3);
  for (const [, input, got, want] of rows) {
    assert.strictEqual(got, want, 'jsStr(' + JSON.stringify(input) + ')');
  }
});

test('the Android room normaliser keeps the whole code', () => {
  // a made-up 16-character code: the real one never goes in this repository
  const row = lines.find(r => r[0] === 'NORMALIZE');
  assert.strictEqual(row[2], 'ABCD1234EFGH5678');
});
