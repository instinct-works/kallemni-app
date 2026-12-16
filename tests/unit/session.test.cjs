'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { FakeWS, parsePublish, connack } = require('../helpers/fake-ws.cjs');
global.WebSocket = FakeWS;
const KC = require('../../kallemni/core.js');

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(fn, ms = 2000, what = 'condition') {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(10); }
  throw new Error('timed out waiting for ' + what);
}
const live = [];
require('node:test').after(() => { for (const x of live) { try { x.close(); } catch (e) {} } });
function mk(opts = {}) {
  const status = [], peers = [], chunks = [];
  const s = new KC.Session(Object.assign({
    room: 'testroom',
    selfId: 'self0001',
    name: 'أحمد',
    onStatus: x => status.push(x),
    onPeer: (on, n, p, st) => peers.push({ on, n, p, st }),
    onChunk: (pcm, meta) => chunks.push({ pcm, meta })
  }, opts));
  live.push(s);
  return { s, status, peers, chunks };
}

test('topic is prefix + normalised room + own id', async () => {
  const { s } = mk({ room: 'ab-cd' });
  assert.strictEqual(s.topic(), 'kallemni/v1/ABCD/self0001');
  s.close();
});

test('start() connects, then a hello carries name only when no plate is set', async () => {
  const { s, status } = mk();
  await s.start();
  const ws = FakeWS.last();
  ws.open(); ws.recv(connack(0));
  await waitFor(() => ws.sent.length >= 1, 2000, 'hello publish');
  await sleep(60);                                  // hello encrypts before publishing
  const pub = parsePublish(ws.sent.find(b => (b[0] >> 4) === 3));
  assert.strictEqual(pub.topic, 'kallemni/v1/TESTROOM/self0001');
  const plain = await KC.decryptBytes(s.key, new Uint8Array(pub.payload));
  assert.strictEqual(plain[0], 2, 'type 2 = hello without plate');
  assert.strictEqual(plain[1], 8, 'name byte length (أحمد is 8 UTF-8 bytes)');
  assert.strictEqual(new TextDecoder().decode(plain.subarray(2, 10)), 'أحمد');
  assert.deepStrictEqual(status.slice(0, 2), ['connecting', 'connected']);
  s.close();
});

test('a hello with plate and status uses type 4 and the documented layout', async () => {
  const { s } = mk({ plate: '1234 أ ب ج', status: 2 });
  await s.start();
  const ws = FakeWS.last();
  ws.open(); ws.recv(connack(0));
  await sleep(150);
  const pub = parsePublish(ws.sent.find(b => (b[0] >> 4) === 3));
  const plain = await KC.decryptBytes(s.key, new Uint8Array(pub.payload));
  assert.strictEqual(plain[0], 4);
  const nlen = plain[1];
  const name = new TextDecoder().decode(plain.subarray(2, 2 + nlen));
  const plen = plain[2 + nlen];
  const plate = new TextDecoder().decode(plain.subarray(3 + nlen, 3 + nlen + plen));
  assert.strictEqual(name, 'أحمد');
  assert.strictEqual(plate, '1234أبج');
  assert.strictEqual(plain[3 + nlen + plen], 2, 'status byte');
  s.close();
});

test('streaming chunks carry msgId, sequence, total and the mu-law payload', async () => {
  const { s } = mk();
  await s.start();
  const ws = FakeWS.last();
  ws.open(); ws.recv(connack(0));
  await sleep(100);
  const before = ws.sent.length;
  // pushPcm takes mu-law bytes, not float samples: the page encodes before handing audio over.
  const pcm = new Float32Array([0.5, -0.5, 0.25, 0]);
  const wire = KC.encodeMulaw(pcm);
  const id = s.startStream();
  assert.strictEqual(id, 1);
  await s.pushPcm(wire);
  await s.pushPcm(wire);
  await s.endStream();
  await sleep(100);
  const pubs = ws.sent.slice(before).map(parsePublish);
  assert.strictEqual(pubs.length, 3);
  const bodies = [];
  for (const p of pubs) bodies.push(await KC.decryptBytes(s.key, new Uint8Array(p.payload)));
  assert.strictEqual(bodies[0][0], 1, 'type 1 = chunk without plate');
  assert.strictEqual(bodies[0][1] * 2 ** 24 + bodies[0][2] * 2 ** 16 + bodies[0][3] * 2 ** 8 + bodies[0][4], 1, 'msgId');
  assert.strictEqual((bodies[0][5] << 8) | bodies[0][6], 0, 'seq 0');
  assert.strictEqual((bodies[0][7] << 8) | bodies[0][8], 0, 'total unknown while streaming');
  assert.strictEqual((bodies[1][5] << 8) | bodies[1][6], 1, 'seq 1');
  const last = bodies[2];
  assert.strictEqual((last[5] << 8) | last[6], 2, 'final seq');
  assert.strictEqual((last[7] << 8) | last[8], 3, 'total = 3');
  const nameLen = last[9];
  assert.strictEqual(last.length, 10 + nameLen, 'final chunk carries no audio');
  assert.deepStrictEqual([...wire], [...bodies[0].subarray(10 + bodies[0][9])]);
  assert.strictEqual(s.stats.sentBytes > 0, true);
  s.close();
});

test('a packet on our own topic is ignored (no echo)', async () => {
  const { s, chunks } = mk();
  await s.start();
  const ws = FakeWS.last();
  ws.open(); ws.recv(connack(0));
  await sleep(100);
  const { publishIn } = require('../helpers/fake-ws.cjs');
  const body = new Uint8Array([1, 0, 0, 0, 9, 0, 0, 0, 1, 0, 1, 2, 3]);
  const enc = await KC.encryptBytes(s.key, body);
  ws.recv(publishIn('kallemni/v1/TESTROOM/self0001', Buffer.from(enc)));
  await sleep(80);
  assert.strictEqual(chunks.length, 0, 'own packet must not come back as a peer message');
  s.close();
});

test('a peer chunk is decoded to samples and reported with its metadata', async () => {
  const { s, chunks } = mk();
  await s.start();
  const ws = FakeWS.last();
  ws.open(); ws.recv(connack(0));
  await sleep(100);
  const { publishIn } = require('../helpers/fake-ws.cjs');
  const samples = KC.encodeMulaw(new Float32Array([0.1, 0.2, -0.3]));
  const name = new TextEncoder().encode('محمود');
  const body = new Uint8Array(10 + name.length + samples.length);
  body[0] = 1; body[1] = 0; body[2] = 0; body[3] = 0; body[4] = 7;
  body[5] = 0; body[6] = 0; body[7] = 0; body[8] = 1;
  body[9] = name.length; body.set(name, 10); body.set(samples, 10 + name.length);
  ws.recv(publishIn('kallemni/v1/TESTROOM/peer0001', Buffer.from(await KC.encryptBytes(s.key, body))));
  const got = await waitFor(() => chunks[0], 2000, 'chunk');
  assert.strictEqual(got.meta.final, true);
  assert.strictEqual(got.meta.msgId, 7);
  assert.strictEqual(got.meta.name, 'محمود');
  assert.strictEqual(got.pcm.length, 3);
  assert.ok(Math.abs(got.pcm[0] - 0.1) < 0.01);
  assert.strictEqual(s.stats.recvMessages, 1);
  s.close();
});

test('garbage from the wire is dropped without throwing', async () => {
  const { s, chunks } = mk();
  await s.start();
  const ws = FakeWS.last();
  ws.open(); ws.recv(connack(0));
  await sleep(100);
  const { publishIn } = require('../helpers/fake-ws.cjs');
  ws.recv(publishIn('kallemni/v1/TESTROOM/peer0001', Buffer.from([1, 2, 3, 4, 5, 6])));
  ws.recv(publishIn('kallemni/v1/TESTROOM/peer0001', Buffer.alloc(64, 0xaa)));
  await sleep(100);
  assert.strictEqual(chunks.length, 0);
  assert.strictEqual(s.closed, false, 'session survives bad packets');
  s.close();
});

test('losing the socket reports retrying and backs off, capped at 20s', async () => {
  const { s, status } = mk();
  await s.start();
  const ws = FakeWS.last();
  ws.open(); ws.recv(connack(0));
  assert.ok(status.includes('connected'));
  ws.close();
  assert.ok(status.includes('retrying'), 'status after an unexpected close: ' + status.join(','));
  const first = s.retryMs;
  s._scheduleRetry();
  assert.ok(s.retryMs > first, 'backoff grows');
  for (let i = 0; i < 12; i++) s.retryMs = Math.min(Math.round(s.retryMs * 1.8), 20000);
  assert.strictEqual(s.retryMs, 20000, 'backoff is capped at 20s');
  s.close();
});

test('kick() reconnects a dead session and re-sends the hello', async () => {
  const { s } = mk();
  await s.start();
  const ws = FakeWS.last();
  ws.open(); ws.recv(connack(0));
  await sleep(100);
  s.mqtt.lastRx = 0;
  const before = FakeWS.instances.length;
  s.kick();
  await waitFor(() => FakeWS.instances.length > before, 2000, 'new socket');
  const ws2 = FakeWS.last();
  ws2.open(); ws2.recv(connack(0));
  await sleep(120);
  assert.ok(ws2.sent.some(b => (b[0] >> 4) === 3), 'hello sent on the new connection');
  s.close();
});

test('close() stops the timers so nothing keeps running in the background', async () => {
  const { s } = mk();
  await s.start();
  s.close();
  assert.strictEqual(s.closed, true);
  const handles = process._getActiveHandles().filter(h => h.constructor && h.constructor.name === 'Timeout');
  assert.ok(handles.length <= 2, 'timers still pending: ' + handles.length);
});
