'use strict';
/* Does the app work on the brokers it actually ships pointed at?
   No fakes: the real core.js Session, the real wss endpoints, the real public broker.
   Usage: node tests/live/public-broker.cjs [--idle-seconds N]   exit 1 on any failure */
const crypto = require('node:crypto');
const KC = require('../../kallemni/core.js');

const REAL = ['wss://broker.hivemq.com:8884/mqtt', 'wss://broker.emqx.io:8084/mqtt'];
const idleArg = process.argv.indexOf('--idle-seconds');
const IDLE = idleArg > -1 ? Number(process.argv[idleArg + 1]) : 40;
const sleep = ms => new Promise(r => setTimeout(r, ms));
function waitFor(fn, ms, what) {
  const end = Date.now() + ms;
  return (async () => {
    while (Date.now() < end) { const v = fn(); if (v) return v; await sleep(20); }
    throw new Error('timed out waiting for ' + what);
  })();
}
const room = 'live' + crypto.randomBytes(6).toString('hex');
const results = [];

function mk(name, plate, status) {
  const seen = { status: [], peers: [], chunks: [], peerUp: false };
  const s = new KC.Session({
    room, name, plate, status,
    onStatus: x => seen.status.push(x),
    onPeer: (up, n, p) => { seen.peerUp = up; if (up) { seen.peerName = n; seen.peerPlate = p; } },
    onChunk: (c, meta) => seen.chunks.push({ pcm: c, meta }),
  });
  return { s, seen };
}

async function runOne(url) {
  const out = { broker: url, room };
  KC.BROKERS.length = 0;
  KC.BROKERS.push(url);          /* one broker only, so a failure is attributable */
  const a = mk('ليلى', 'أ ب ج 123', 1);
  const b = mk('كريم', '', 0);
  const t0 = Date.now();
  try {
    await a.s.start(); await b.s.start();
    await waitFor(() => a.seen.status.includes('connected') && b.seen.status.includes('connected'), 20000, 'both clients connected');
    out.connectMs = Date.now() - t0;
    await waitFor(() => a.seen.peerUp && b.seen.peerUp, 15000, 'presence both ways');
    out.presenceMs = Date.now() - t0 - out.connectMs;
    out.peerName = b.seen.peerName;
    out.peerPlate = a.seen.peerPlate;

    /* four seconds of speech: 16 chunks of 2000 bytes, paced like the app paces them */
    const pcm = Buffer.alloc(2000);
    for (let i = 0; i < 2000; i++) pcm[i] = (i * 7 + 3) & 0xff;
    a.s.startStream();
    const sentAt = Date.now();
    for (let i = 0; i < 16; i++) { await a.s.pushPcm(new Uint8Array(pcm)); await sleep(250); }
    await a.s.endStream();
    await waitFor(() => b.seen.chunks.filter(c => !c.meta.final).length >= 16, 20000, '16 chunks on the far side');
    await waitFor(() => b.seen.chunks.some(c => c.meta.final), 10000, 'the end-of-clip packet');
    out.clipMs = Date.now() - sentAt;
    /* onChunk hands back mu-law-decoded samples, so compare against the same decode */
    const expect = KC.decodeMulaw(new Uint8Array(pcm));
    const got = b.seen.chunks.filter(c => !c.meta.final).sort((x, y) => x.meta.seq - y.meta.seq);
    out.bytes = got.reduce((n, c) => n + c.pcm.length, 0);
    out.ordered = got.every((c, i) => c.meta.seq === i);
    out.oneMessage = new Set(b.seen.chunks.map(c => c.meta.msgId)).size === 1;
    let diff = 0;
    for (const c of got) for (let i = 0; i < c.pcm.length; i++) if (c.pcm[i] !== expect[i]) diff++;
    out.sampleDiffs = diff;
    out.finalFlag = b.seen.chunks.filter(c => c.meta.final).length;
    out.identical = out.bytes === 32000 && diff === 0 && out.ordered;

    /* a stranger in another room must hear nothing */
    const stranger = mk('x', '', 0);
    stranger.s.room = KC.normalizeRoom('other' + crypto.randomBytes(6).toString('hex'));
    await stranger.s.start();
    await waitFor(() => stranger.seen.status.includes('connected'), 20000, 'stranger connected');
    await sleep(3000);
    out.strangerChunks = stranger.seen.chunks.length;
    stranger.s.close();

    /* idle: public brokers drop quiet websockets. Talk again after the idle window. */
    if (IDLE > 0) {
      await sleep(IDLE * 1000);
      const before = b.seen.chunks.filter(c => !c.meta.final).length;
      a.s.startStream();
      for (let i = 0; i < 4; i++) { await a.s.pushPcm(new Uint8Array(pcm)); await sleep(250); }
      await a.s.endStream();
      try {
        await waitFor(() => b.seen.chunks.filter(c => !c.meta.final).length >= before + 4, 25000, 'talk after idle');
        out.afterIdle = 'ok';
      } catch (e) {
        out.afterIdle = 'lost: ' + e.message;
      }
      out.statusTrail = a.seen.status.join('>');
    }
    out.sentMessages = a.s.stats.sentMessages;
  } catch (e) {
    out.error = e.message;
    out.statusTrail = a.seen.status.join('>') + ' | ' + b.seen.status.join('>');
  } finally {
    try { a.s.close(); } catch (e) {}
    try { b.s.close(); } catch (e) {}
  }
  return out;
}

(async () => {
  console.log('room', room, 'idle', IDLE + 's');
  for (const url of REAL) {
    const r = await runOne(url);
    results.push(r);
    console.log(JSON.stringify(r));
  }
  const bad = results.filter(r => r.error || r.identical === false || r.strangerChunks > 0 || (IDLE > 0 && r.afterIdle !== 'ok'));
  console.log('\n' + (bad.length ? 'FAIL' : 'PASS') + ' ' + (results.length - bad.length) + '/' + results.length + ' brokers');
  process.exit(bad.length ? 1 : 0);
})();
