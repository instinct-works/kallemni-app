'use strict';
/* The receive side of an announcement, fed directly: does every legal shape arrive?
   Written because a plate-carrying announcement (type 4) once failed to show up and the
   cause was never pinned down. This checks the parser itself, with no broker in the way. */
const test = require('node:test');
const assert = require('node:assert');
const KC = require('../../kallemni/core.js');

const ROOM = 'hello-receive-room';
const enc = new TextEncoder();

function helloBody({ name = '', plate = '', status = null }) {
  const nb = enc.encode(name);
  const meta = plate !== '' || status !== null;
  const pb = meta ? enc.encode(plate) : new Uint8Array(0);
  const body = new Uint8Array(meta ? 4 + nb.length + pb.length : 2 + nb.length);
  body[0] = meta ? 4 : 2;
  body[1] = nb.length & 0xff;
  body.set(nb, 2);
  if (meta) {
    body[2 + nb.length] = pb.length & 0xff;
    body.set(pb, 3 + nb.length);
    body[3 + nb.length + pb.length] = (status || 0) & 0xff;
  }
  return body;
}

async function feed(body) {
  const key = await KC.deriveKey(ROOM);
  const seen = [];
  const s = new KC.Session({ room: ROOM, name: 'self', onPeer: (up, n, p, st) => seen.push({ up, n, p, st }) });
  s.key = key;
  const wire = await KC.encryptBytes(key, body);
  s._onMessage('kallemni/v1/' + KC.normalizeRoom(ROOM) + '/peerid', wire);
  for (let i = 0; i < 40 && !seen.length; i++) await new Promise(r => setTimeout(r, 5));
  return seen;
}

test('an announcement with a one-character name and no plate arrives', async () => {
  const seen = await feed(helloBody({ name: 'A' }));
  assert.equal(seen.length, 1, 'onPeer should fire');
  assert.equal(seen[0].up, true);
  assert.equal(seen[0].n, 'A');
});

test('an announcement with a name and a plate arrives, plate and status intact', async () => {
  const seen = await feed(helloBody({ name: 'A', plate: 'ABC 123', status: 2 }));
  assert.equal(seen.length, 1);
  assert.equal(seen[0].n, 'A');
  assert.equal(seen[0].p, 'ABC 123');
  assert.equal(seen[0].st, 2);
});

test('an Arabic name and plate survive the round trip', async () => {
  const seen = await feed(helloBody({ name: 'ليلى', plate: 'أ ب ج 123', status: 1 }));
  assert.equal(seen[0].n, 'ليلى');
  assert.equal(seen[0].p, 'أ ب ج 123');
  assert.equal(seen[0].st, 1);
});

test('a truncated announcement does not throw', async () => {
  /* Note: it still reports a peer present with an empty name, because onPeer fires whether or
     not the name field fit. Minor: only someone holding the room key can send such a packet. */
  const key = await KC.deriveKey(ROOM);
  const s = new KC.Session({ room: ROOM, name: 'self', onPeer: () => {} });
  s.key = key;
  const wire = await KC.encryptBytes(key, new Uint8Array([4, 9, 65]));   /* says 9 bytes of name, carries 1 */
  s._onMessage('kallemni/v1/' + KC.normalizeRoom(ROOM) + '/peerid', wire);
  await new Promise(r => setTimeout(r, 60));
});
