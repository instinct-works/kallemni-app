'use strict';
const test = require('node:test');
const assert = require('node:assert');
const KC = require('../../kallemni/core.js');

test('mu-law: canonical byte values match the G.711 table', () => {
  assert.strictEqual(KC.encodeMulaw(Float32Array.from([0]))[0], 0xff);
  assert.strictEqual(KC.encodeMulaw(Float32Array.from([1]))[0], 0x80);
  assert.strictEqual(KC.encodeMulaw(Float32Array.from([-1]))[0], 0x00);
  assert.strictEqual(KC.decodeMulaw(Uint8Array.from([0xff]))[0], 0);
  assert.ok(Math.abs(KC.decodeMulaw(Uint8Array.from([0x80]))[0] - 32124 / 32768) < 1e-9);
});

test('mu-law: every code survives decode -> encode, apart from the second zero', () => {
  // G.711 has two zero codes: 0xFF (+0) and 0x7F (-0). Decoding 0x7F gives -0, and -0 is not
  // less than 0, so re-encoding lands on 0xFF. That is the codec behaving correctly, not a bug.
  for (let u = 0; u < 256; u++) {
    const back = KC.encodeMulaw(KC.decodeMulaw(Uint8Array.from([u])))[0];
    if (u === 0x7f) assert.strictEqual(back, 0xff, 'the -0 code folds onto +0');
    else assert.strictEqual(back, u, 'code 0x' + u.toString(16));
  }
});

test('mu-law: encode -> decode error stays inside the quantisation step', () => {
  let worst = 0;
  for (let i = -1; i <= 1; i += 0.0005) {
    const y = KC.decodeMulaw(KC.encodeMulaw(Float32Array.from([i])))[0];
    worst = Math.max(worst, Math.abs(y - i));
  }
  // 8-bit mu-law on a signal normalised to +-1 has a max step of about 1/128 at the top end
  // The coarsest segment steps 1024/32768, and full scale clamps to the top code (32124/32768),
  // so the honest bound is just under 0.02 - this is standard 8-bit mu-law headroom, not a defect.
  assert.ok(worst < 0.02, 'worst round-trip error ' + worst);
  assert.ok(worst > 0.005, 'sanity: the sweep actually exercised the coarse end');
});

test('mu-law: decoded values stay in range and are monotonic per sign', () => {
  let prev = -2;
  for (let u = 0; u < 128; u++) {           // negative half, ascending
    const v = KC.decodeMulaw(Uint8Array.from([u]))[0];
    assert.ok(v >= -1 && v <= 1);
    assert.ok(v >= prev, 'monotonic at ' + u);
    prev = v;
  }
  // 0x80 is the loudest positive code and 0xFF is +0, so the positive half descends
  prev = 2;
  for (let u = 128; u < 256; u++) {
    const v = KC.decodeMulaw(Uint8Array.from([u]))[0];
    assert.ok(v <= prev, 'monotonic at ' + u);
    prev = v;
  }
  assert.strictEqual(KC.decodeMulaw(Uint8Array.from([0xff]))[0], 0);
});

test('mu-law: 8k samples encode in well under real time (performance floor)', () => {
  const pcm = new Float32Array(8000);
  for (let i = 0; i < pcm.length; i++) pcm[i] = Math.sin(i / 20) * 0.6;
  const t0 = process.hrtime.bigint();
  for (let k = 0; k < 20; k++) KC.encodeMulaw(pcm);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  const perSecond = ms / 20;
  assert.ok(perSecond < 50, 'one second of audio encoded in ' + perSecond.toFixed(2) + 'ms');
});

test('plate: Arabic plate with spaces normalises to digits + letters', () => {
  assert.strictEqual(KC.normPlate('1234 أ ب ج'), '1234أبج');
  assert.strictEqual(KC.normPlate('  123 أ ب ج '), '123أبج');
  assert.strictEqual(KC.formatPlate('1234 أبج'), '1234 أ ب ج');
});

test('plate: Arabic-Indic digits are accepted', () => {
  assert.strictEqual(KC.normPlate('١٢٣٤ أ ب ج'), '1234أبج');
  assert.strictEqual(KC.normPlate('۱۲۳ ب ج د'), '123بجد');
});

test('plate: wrong shapes are rejected instead of half-parsed', () => {
  assert.strictEqual(KC.normPlate('12 أ ب ج'), '', 'two digits');
  assert.strictEqual(KC.normPlate('12345 أ ب ج'), '', 'five digits');
  assert.strictEqual(KC.normPlate('1234 أ ب'), '', 'two letters');
  assert.strictEqual(KC.normPlate('1234 abc'), '', 'latin letters are not plate letters');
  assert.strictEqual(KC.normPlate(''), '');
  assert.strictEqual(KC.normPlate(null), '');
  assert.strictEqual(KC.formatPlate('nonsense'), '');
});

test('plate: the letter table in the Java service matches core.js', () => {
  const fs = require('node:fs');
  const java = fs.readFileSync(__dirname + '/../../kallemni/android/src/com/kallemni/app/PttService.java', 'utf8');
  const m = java.match(/final String L = "((?:\\u[0-9A-Fa-f]{4})+)"/);
  assert.ok(m, 'letter table found in PttService.java');
  const javaLetters = m[1].replace(/\\u([0-9A-Fa-f]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
  const jsSource = fs.readFileSync(__dirname + '/../../kallemni/core.js', 'utf8');
  const jm = jsSource.match(/var PLATE_LETTERS = '((?:\\u[0-9A-Fa-f]{4})+)'/);
  assert.ok(jm, 'letter table found in core.js');
  const jsLetters = jm[1].replace(/\\u([0-9A-Fa-f]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
  assert.strictEqual(javaLetters, jsLetters, 'the two plate alphabets have drifted apart');
});
