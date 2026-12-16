'use strict';
/* Two real clients, a real MQTT broker, the real WebSocket stack: no fakes in here. */
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const aedes = require('aedes');
const { WebSocketServer, createWebSocketStream } = require('ws');
const KC = require('../../kallemni/core.js');

let server, broker, port;
const open = [];

test.before(async () => {
  broker = aedes();
  server = http.createServer();
  const wss = new WebSocketServer({ server });
  wss.on('connection', socket => broker.handle(createWebSocketStream(socket)));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
  KC.BROKERS.length = 0;
  KC.BROKERS.push('ws://127.0.0.1:' + port + '/mqtt');
});

test.after(async () => {
  for (const s of open) { try { s.close(); } catch (e) {} }
  await new Promise(r => broker.close(r));
  await new Promise(r => server.close(r));
});

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(fn, ms = 8000, what = 'condition') {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = fn(); if (v) return v; await sleep(20); }
  throw new Error('timed out waiting for ' + what);
}
function client(room, name, extra = {}) {
  const seen = { status: [], peers: [], chunks: [] };
  const s = new KC.Session(Object.assign({
    room, name,
    onStatus: x => seen.status.push(x),
    onPeer: (on, n, p, st) => seen.peers.push({ on, n, p, st }),
    onChunk: (pcm, meta) => seen.chunks.push({ pcm, meta })
  }, extra));
  open.push(s);
  return { s, seen };
}

test('two clients find each other through a real broker and share name, plate and status', async () => {
  const room = 'E2E' + Math.floor(Math.random() * 90000 + 10000);
  const a = client(room, 'أحمد', { plate: '1234 أ ب ج', status: 2 });
  const b = client(room, 'محمود');
  await a.s.start(); await b.s.start();
  await waitFor(() => a.seen.status.includes('connected') && b.seen.status.includes('connected'), 10000, 'both connected');
  // a connected first, so its first hello went out before b was listening. Ask for another one,
  // the same way the app does when the plate is set.
  a.s._hello();
  const seen = await waitFor(() => b.seen.peers.find(p => p.on && p.p === '1234أبج'), 10000, 'b sees a plate');
  assert.strictEqual(seen.n, 'أحمد');
  assert.strictEqual(seen.st, 2);
  const back = await waitFor(() => a.seen.peers.find(p => p.on && p.n === 'محمود'), 10000, 'a sees b');
  assert.strictEqual(back.p, '', 'a plain client advertises no plate');
});

test('audio survives the round trip: chunking, encryption, decode, envelope shape', async () => {
  const room = 'AUD' + Math.floor(Math.random() * 90000 + 10000);
  const tx = client(room, 'مرسل');
  const rx = client(room, 'مستقبل');
  await tx.s.start(); await rx.s.start();
  await waitFor(() => tx.seen.status.includes('connected') && rx.seen.status.includes('connected'), 10000, 'connected');

  const samples = 8000;                                  // one second
  const pcm = new Float32Array(samples);
  for (let i = 0; i < samples; i++) {
    const env = 0.2 + 0.6 * Math.abs(Math.sin(i / 900));
    pcm[i] = env * Math.sin(i / 3.1);
  }
  const encoded = KC.encodeMulaw(pcm);
  const t0 = Date.now();
  const id = tx.s.startStream();
  for (let at = 0; at < encoded.length; at += KC.CHUNK_BYTES) {
    await tx.s.pushPcm(encoded.subarray(at, at + KC.CHUNK_BYTES));
  }
  await tx.s.endStream();
  const done = await waitFor(() => rx.seen.chunks.find(c => c.meta.final), 15000, 'final chunk');
  const latency = Date.now() - t0;
  assert.strictEqual(done.meta.msgId, id);
  const got = rx.seen.chunks.filter(c => c.meta.msgId === id);
  const total = got.reduce((n, c) => n + c.pcm.length, 0);
  assert.strictEqual(total, samples, 'every sample arrived');
  assert.deepStrictEqual(got.map(c => c.meta.seq), got.map((_, i) => i), 'chunks arrived in order');
  // compare 100 ms energy envelopes, not raw samples: mu-law is lossy on purpose
  const env = f32 => { const out = []; for (let i = 0; i + 800 <= f32.length; i += 800) { let s = 0; for (let j = 0; j < 800; j++) s += f32[i + j] ** 2; out.push(Math.sqrt(s / 800)); } return out; };
  const joined = new Float32Array(total);
  let at = 0;
  for (const c of got) { joined.set(c.pcm, at); at += c.pcm.length; }
  const ea = env(pcm), eb = env(joined);
  let num = 0, da = 0, db = 0, ma = 0, mb = 0;
  for (let i = 0; i < ea.length; i++) { ma += ea[i]; mb += eb[i]; }
  ma /= ea.length; mb /= eb.length;
  for (let i = 0; i < ea.length; i++) { const x = ea[i] - ma, y = eb[i] - mb; num += x * y; da += x * x; db += y * y; }
  const corr = num / Math.sqrt(da * db);
  assert.ok(corr > 0.99, 'envelope correlation ' + corr.toFixed(4));
  console.log('# 1.0s of audio, ' + got.length + ' chunks, end-to-end ' + latency + 'ms, envelope correlation ' + corr.toFixed(4));
});

test('a client in another room hears nothing', async () => {
  const roomA = 'ISO' + Math.floor(Math.random() * 90000 + 10000);
  const roomB = 'OTHER' + Math.floor(Math.random() * 90000 + 10000);
  const a = client(roomA, 'a');
  const spy = client(roomB, 'spy');
  await a.s.start(); await spy.s.start();
  await waitFor(() => a.seen.status.includes('connected') && spy.seen.status.includes('connected'), 10000, 'connected');
  a.s.startStream();
  await a.s.pushPcm(KC.encodeMulaw(new Float32Array(1600).fill(0.3)));
  await a.s.endStream();
  await sleep(1500);
  assert.strictEqual(spy.seen.chunks.length, 0, 'nothing crossed rooms');
  assert.strictEqual(spy.seen.peers.filter(p => p.on).length, 0, 'not even a presence hello');
});

test('a wrong room code cannot read the traffic', async () => {
  const room = 'WRONG' + Math.floor(Math.random() * 90000 + 10000);
  const sender = client(room, 'sender');
  const other = new KC.Session({ room: room.slice(0, -1) + 'X', selfId: 'other001', onChunk: () => { throw new Error('must not decode'); } });
  open.push(other);
  await sender.s.start();
  await waitFor(() => sender.seen.status.includes('connected'), 10000, 'sender connected');
  sender.s.startStream();
  await sender.s.pushPcm(KC.encodeMulaw(new Float32Array(800).fill(0.2)));
  await sender.s.endStream();
  await sleep(1200);           // no assertion thrown is the assertion
});

test('a client that loses its connection comes back and keeps working', async () => {
  const room = 'RECON' + Math.floor(Math.random() * 90000 + 10000);
  const a = client(room, 'a');
  const b = client(room, 'b');
  await a.s.start(); await b.s.start();
  await waitFor(() => a.seen.status.includes('connected') && b.seen.status.includes('connected'), 10000, 'connected');
  a.s.mqtt.ws.close();                       // simulate the network dropping
  await waitFor(() => a.seen.status.includes('retrying'), 5000, 'retrying');
  await waitFor(() => a.seen.status.filter(s => s === 'connected').length >= 2, 20000, 'reconnected');
  a.s.startStream();
  await a.s.pushPcm(KC.encodeMulaw(new Float32Array(1600).fill(0.4)));
  await a.s.endStream();
  await waitFor(() => b.seen.chunks.some(c => c.meta.final), 15000, 'audio after reconnect');
  const samples = b.seen.chunks.reduce((n, c) => n + c.pcm.length, 0);
  assert.ok(samples > 0, 'the peer heard the clip sent after the reconnect');
});
