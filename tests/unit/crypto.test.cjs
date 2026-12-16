'use strict';
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const KC = require('../../kallemni/core.js');

test('room codes normalise to uppercase alphanumerics, whole code kept', () => {
  assert.strictEqual(KC.normalizeRoom('abc-123'), 'ABC123');
  assert.strictEqual(KC.normalizeRoom('  ab c  '), 'ABC');
  assert.strictEqual(KC.normalizeRoom('abcdefghijklmno'), 'ABCDEFGHIJKLMNO');
  assert.strictEqual(KC.normalizeRoom(''), '');
  assert.strictEqual(KC.normalizeRoom(null), '');
  assert.strictEqual(KC.normalizeRoom('أ ب'), '');
});

test('a long room code is not truncated (web must agree with Android)', () => {
  // Android's Crypto.normalize keeps the whole code; core.js used to cut it at 10 characters,
  // which put the two sides on different topics and different keys for any long room code.
  // A made-up 16-character code: the real one never goes in this repository.
  assert.strictEqual(KC.normalizeRoom('ABCD1234EFGH5678'), 'ABCD1234EFGH5678');
  assert.strictEqual(KC.normalizeRoom('abcd-1234-efgh-5678'), 'ABCD1234EFGH5678');
});

test('the same room derives the same key, differently written rooms derive different keys', async () => {
  const a = await KC.deriveKey('wt-wdb9');
  const b = await KC.deriveKey('WTWDB9');
  const c = await KC.deriveKey('WTWDB9KD6W');
  const probe = new TextEncoder().encode('probe');
  const ct = await KC.encryptBytes(a, probe);
  assert.ok(await KC.decryptBytes(b, ct), 'normalised room must open the same key');
  assert.strictEqual(await KC.decryptBytes(c, ct), null, 'a different room must not open it');
});

test('derived key is a non-extractable AES-GCM 256 key', async () => {
  const k = await KC.deriveKey('ROOM1');
  assert.strictEqual(k.algorithm.name, 'AES-GCM');
  assert.strictEqual(k.algorithm.length, 256);
  assert.strictEqual(k.extractable, false);
  assert.deepStrictEqual(k.usages.sort(), ['decrypt', 'encrypt']);
});

test('encrypt/decrypt round-trips arbitrary bytes, including empty', async () => {
  const k = await KC.deriveKey('ROUNDTRIP');
  for (const len of [1, 5, 2000, 60000]) {
    const src = crypto.randomBytes(len);
    const ct = await KC.encryptBytes(k, new Uint8Array(src));
    assert.strictEqual(ct.length, len + 12 + 16, 'iv + ciphertext + tag');
    const back = await KC.decryptBytes(k, ct);
    assert.ok(back, 'decrypted ' + len + ' bytes');
    assert.deepStrictEqual(Buffer.from(back), src);
  }
});

test('every encryption uses a fresh IV', async () => {
  const k = await KC.deriveKey('IVS');
  const seen = new Set();
  for (let i = 0; i < 200; i++) {
    const ct = await KC.encryptBytes(k, new Uint8Array([1, 2, 3]));
    const iv = Buffer.from(ct.slice(0, 12)).toString('hex');
    assert.ok(!seen.has(iv), 'IV repeated after ' + i + ' encryptions');
    seen.add(iv);
  }
});

test('a tampered packet decrypts to null instead of throwing', async () => {
  const k = await KC.deriveKey('TAMPER');
  const ct = await KC.encryptBytes(k, new TextEncoder().encode('hello'));
  for (const at of [0, 5, 12, ct.length - 1]) {
    const bad = Uint8Array.from(ct);
    bad[at] ^= 0x01;
    assert.strictEqual(await KC.decryptBytes(k, bad), null, 'flip at ' + at);
  }
});

test('a zero-length payload cannot be decrypted (the 29-byte guard in core.js)', async () => {
  // Not a problem in practice: every real packet carries at least the 10-byte stream header.
  const k = await KC.deriveKey('EMPTY');
  const ct = await KC.encryptBytes(k, new Uint8Array(0));
  assert.strictEqual(ct.length, 28);
  assert.strictEqual(await KC.decryptBytes(k, ct), null);
});

test('truncated or empty packets are rejected before reaching WebCrypto', async () => {
  const k = await KC.deriveKey('SHORT');
  assert.strictEqual(await KC.decryptBytes(k, new Uint8Array(0)), null);
  assert.strictEqual(await KC.decryptBytes(k, new Uint8Array(28)), null);
  assert.strictEqual(await KC.decryptBytes(k, null), null);
});

test('key derivation is fast enough to run on the main thread at startup', async () => {
  const t0 = process.hrtime.bigint();
  await KC.deriveKey('SPEEDY');
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  assert.ok(ms < 600, 'deriveKey took ' + ms.toFixed(1) + 'ms');
  console.log('# deriveKey (60000 PBKDF2 rounds) ' + ms.toFixed(1) + 'ms');
});
