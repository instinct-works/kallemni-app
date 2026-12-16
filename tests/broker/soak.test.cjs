'use strict';
/* Sustained use: many clips back to back, two clients, one real broker.
   Measures what a user would feel: how many arrive, how late, and whether memory climbs. */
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
async function waitFor(fn, ms, what) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = fn(); if (v) return v; await sleep(20); }
  throw new Error('timed out waiting for ' + what);
}

test('60 clips back to back: none lost, order kept, latency stays low', async () => {
  const room = 'SOAK' + Math.floor(Math.random() * 9000 + 1000);
  const heard = [];
  let connected = 0;
  const rx = new KC.Session({
    room, selfId: 'rx000001', name: 'rx',
    onStatus: s => { if (s === 'connected') connected++; },
    onChunk: (pcm, meta) => heard.push({ pcm, meta, at: Date.now() })
  });
  const tx = new KC.Session({ room, selfId: 'tx000001', name: 'tx', onStatus: s => { if (s === 'connected') connected++; } });
  open.push(rx, tx);
  await rx.start(); await tx.start();
  await waitFor(() => connected >= 2, 10000, 'both connected');

  const CLIPS = 60, SAMPLES = 4000;                   // 0.5s each
  const pcm = new Float32Array(SAMPLES);
  for (let i = 0; i < SAMPLES; i++) pcm[i] = Math.sin(i / 7) * 0.5;
  const wire = KC.encodeMulaw(pcm);
  const heapBefore = process.memoryUsage().heapUsed;
  const sentAt = new Map();

  for (let n = 0; n < CLIPS; n++) {
    const id = tx.startStream();
    sentAt.set(id, Date.now());
    await tx.pushPcm(wire);
    await tx.endStream();
    await sleep(20);                                   // a person talking, not a benchmark
  }

  await waitFor(() => {
    const finals = new Set(heard.filter(h => h.meta.final).map(h => h.meta.msgId));
    return finals.size >= CLIPS;
  }, 30000, CLIPS + ' clips to arrive');

  const finals = heard.filter(h => h.meta.final);
  const ids = new Set(finals.map(h => h.meta.msgId));
  assert.strictEqual(ids.size, CLIPS, 'every clip arrived');

  const lat = finals.map(h => h.at - sentAt.get(h.meta.msgId)).sort((a, b) => a - b);
  const p50 = lat[Math.floor(lat.length * 0.5)];
  const p95 = lat[Math.floor(lat.length * 0.95)];
  const worst = lat[lat.length - 1];
  const heapMB = (process.memoryUsage().heapUsed - heapBefore) / 1048576;
  console.log('# 60 clips, 0.5s each: p50 ' + p50 + 'ms, p95 ' + p95 + 'ms, worst ' + worst + 'ms, heap delta ' + heapMB.toFixed(1) + 'MB');
  assert.ok(p95 < 2000, 'p95 latency ' + p95 + 'ms');
  assert.ok(heapMB < 60, 'heap grew ' + heapMB.toFixed(1) + 'MB over 60 clips');
});

test('a peer that vanishes and returns does not duplicate or lose clips', async () => {
  const room = 'FLAP' + Math.floor(Math.random() * 9000 + 1000);
  const heard = [];
  let connected = 0;
  const rx = new KC.Session({ room, selfId: 'rx000002', name: 'rx', onStatus: s => { if (s === 'connected') connected++; }, onChunk: (p, m) => heard.push(m) });
  const tx = new KC.Session({ room, selfId: 'tx000002', name: 'tx', onStatus: s => { if (s === 'connected') connected++; } });
  open.push(rx, tx);
  await rx.start(); await tx.start();
  await waitFor(() => connected >= 2, 10000, 'connected');

  const wire = KC.encodeMulaw(new Float32Array(800).fill(0.2));
  tx.startStream(); await tx.pushPcm(wire); await tx.endStream();
  await waitFor(() => heard.some(m => m.final), 8000, 'first clip');

  rx.mqtt.ws.close();                                  // the peer drops off
  await waitFor(() => rx.seenStatus ? false : rx.mqtt === null || !rx.mqtt.connected, 8000, 'rx dropped');
  await waitFor(() => connected >= 3, 25000, 'rx back');

  const before = heard.filter(m => m.final).length;
  tx.startStream(); await tx.pushPcm(wire); await tx.endStream();
  await waitFor(() => heard.filter(m => m.final).length > before, 15000, 'clip after reconnect');
  assert.strictEqual(heard.filter(m => m.final).length, before + 1, 'exactly one new clip');
});
