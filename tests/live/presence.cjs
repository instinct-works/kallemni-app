'use strict';
/* Presence: does a person who joins a room see the person already waiting, and quickly?
   Regression test for two defects found on 2026-12-16:
     1. a joiner waited for the other side's 15s heartbeat (measured 12.0s)
     2. an announcement shorter than 5 bytes was dropped, so a 1-2 character name was never announced
   Local broker, no network. Exit 1 on any failure. */
const http = require('node:http');
const aedes = require('aedes');
const { WebSocketServer, createWebSocketStream } = require('ws');
const KC = require('../../kallemni/core.js');

const JOIN_BUDGET_MS = 1500;    /* a person should see the room fill almost at once */
/* default: a local broker, no network. --broker <wss url> runs the same checks against a real one. */
const bi = process.argv.indexOf('--broker');
const REAL = bi > -1 ? process.argv[bi + 1] : null;
const only = process.argv.indexOf('--only');
const ONLY = only > -1 ? Number(process.argv[only + 1]) : -1;
const sleep = ms => new Promise(r => setTimeout(r, ms));

function mk(room, name, plate, status) {
  const seen = { peerAt: 0, peerName: '', peerPlate: '', status: [] };
  const s = new KC.Session({
    room, name, plate, status,
    onStatus: x => seen.status.push(x),
    onPeer: (up, n, p) => { if (up && !seen.peerAt) { seen.peerAt = Date.now(); seen.peerName = n; seen.peerPlate = p; } },
  });
  return { s, seen };
}

async function trial(brokerUrl, label, aOpts, bOpts) {
  const room = 'pr' + Math.random().toString(16).slice(2, 10);
  KC.BROKERS.length = 0;
  KC.BROKERS.push(brokerUrl);
  const a = mk(room, ...aOpts);
  await a.s.start();
  const tA = Date.now();
  while (Date.now() - tA < 15000 && !a.seen.status.includes('connected')) await sleep(20);
  await sleep(3000);                                   /* A is settled, its connect hello is long gone */
  const t0 = Date.now();
  const b = mk(room, ...bOpts);
  await b.s.start();
  const end = Date.now() + 18000;
  while (Date.now() < end && !b.seen.peerAt) await sleep(25);
  const out = {
    case: label,
    aSawB_ms: a.seen.peerAt ? a.seen.peerAt - t0 : null,
    bSawA_ms: b.seen.peerAt ? b.seen.peerAt - t0 : null,
    bSawName: b.seen.peerName,
  };
  a.s.close(); b.s.close();
  await sleep(200);
  return out;
}

(async () => {
  let broker = null, server = null, url = REAL;
  if (!REAL) {
    broker = aedes();
    server = http.createServer();
    const wss = new WebSocketServer({ server });
    wss.on('connection', socket => broker.handle(createWebSocketStream(socket)));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    url = 'ws://127.0.0.1:' + server.address().port + '/mqtt';
  }

  const cases = [
    ['ordinary names', ['ليلى', 'أ ب ج 123', 1], ['كريم', '', 0]],
    ['one-character name, no plate, status 0', ['A', '', 0], ['B', '', 0]],
    ['plate set, status 0', ['A', 'ABC 123', 0], ['Peer', '', 0]],
  ];
  const rows = [];
  for (let i = 0; i < cases.length; i++) {
    if (ONLY > -1 && i !== ONLY) continue;
    rows.push(await trial(url, ...cases[i]));
  }

  let failed = 0;
  for (const r of rows) {
    const ok = r.aSawB_ms !== null && r.aSawB_ms < JOIN_BUDGET_MS &&
               r.bSawA_ms !== null && r.bSawA_ms < JOIN_BUDGET_MS;
    if (!ok) failed++;
    console.log((ok ? 'PASS ' : 'FAIL ') + r.case + ' -> A saw B in ' + r.aSawB_ms + 'ms, B saw A in ' + r.bSawA_ms + 'ms' + (r.bSawName ? ' (name "' + r.bSawName + '")' : ''));
  }
  console.log('\n' + (rows.length - failed) + '/' + rows.length + ' cases within ' + JOIN_BUDGET_MS + 'ms');
  if (broker) await new Promise(r => broker.close(r));
  if (server) await new Promise(r => server.close(r));
  process.exit(failed ? 1 : 0);
})();
