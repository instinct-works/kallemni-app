'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { FakeWS, parsePublish, connack, suback, publishIn, readRemLen } = require('../helpers/fake-ws.cjs');
global.WebSocket = FakeWS;
const KC = require('../../kallemni/core.js');
const test2 = require('node:test');
const clients = [];
test2.after(() => { for (const c of clients) { try { c.close(); } catch (e) {} } });

function fresh() {
  FakeWS.reset();
  const events = [];
  const messages = [];
  const m = new KC.MiniMqtt({
    url: 'wss://example.invalid/mqtt',
    clientId: 'kal-testclient',
    onState: s => events.push(s),
    onMessage: (t, p) => messages.push({ topic: t, payload: Buffer.from(p) })
  });
  m.connect();
  clients.push(m);
  return { m, events, messages, ws: FakeWS.last() };
}

test('CONNECT packet is a well-formed MQTT 3.1.1 connect', () => {
  const { ws } = fresh();
  ws.open();
  assert.strictEqual(ws.sent.length, 1);
  const pkt = ws.sent[0];
  assert.strictEqual(pkt[0], 0x10, 'CONNECT header');
  const { len, next } = readRemLen(pkt, 1);
  assert.strictEqual(next + len, pkt.length, 'remaining length matches the body');
  const body = pkt.slice(next);
  assert.strictEqual(body.slice(0, 2).toString('latin1'), '\x00\x04');
  assert.strictEqual(body.slice(2, 6).toString('latin1'), 'MQTT', 'protocol name');
  assert.strictEqual(body[6], 0x04, 'protocol level 4');
  assert.strictEqual(body[7], 0x02, 'clean session flag');
  assert.strictEqual(body.readUInt16BE(8), 60, 'keepalive 60s');
  assert.strictEqual(body.readUInt16BE(10), 14, 'client id length prefix');
  assert.strictEqual(body.slice(12).toString('utf8'), 'kal-testclient');
});

test('CONNACK marks the client connected and flushes queued subscriptions', () => {
  const { m, events, ws } = fresh();
  ws.open();
  m.subscribe('kallemni/v1/ROOM/+');          // queued while offline
  assert.strictEqual(ws.sent.length, 1, 'nothing sent before CONNACK');
  ws.recv(connack(0));
  assert.deepStrictEqual(events, ['connected']);
  assert.strictEqual(m.connected, true);
  const sub = ws.sent[1];
  assert.strictEqual(sub[0], 0x82, 'SUBSCRIBE header');
  const { next } = readRemLen(sub, 1);
  const body = sub.slice(next);
  const pid = body.readUInt16BE(0);
  const tlen = body.readUInt16BE(2);
  assert.strictEqual(body.slice(4, 4 + tlen).toString('utf8'), 'kallemni/v1/ROOM/+');
  assert.strictEqual(body[4 + tlen], 0x01, 'requested QoS 1');
  assert.ok(pid > 0);
});

test('a refused CONNACK reports the return code instead of pretending to connect', () => {
  const { events, ws } = fresh();
  ws.open();
  ws.recv(connack(5));                        // not authorised
  assert.deepStrictEqual(events, ['refused:5']);
});

test('PUBLISH is QoS1 with an incrementing packet id', () => {
  const { m, ws } = fresh();
  ws.open(); ws.recv(connack(0));
  const p1 = m.publish('kallemni/v1/ROOM/abc', new Uint8Array([9, 8, 7]));
  const p2 = m.publish('kallemni/v1/ROOM/abc', new Uint8Array([1]));
  assert.strictEqual(p2, p1 + 1);
  const pub = parsePublish(ws.sent[1]);
  assert.strictEqual(pub.type, 3);
  assert.strictEqual(pub.qos, 1);
  assert.strictEqual(pub.topic, 'kallemni/v1/ROOM/abc');
  assert.deepStrictEqual([...pub.payload], [9, 8, 7]);
});

test('an inbound packet split across three websocket frames is reassembled', () => {
  const { m, messages, ws } = fresh();
  ws.open(); ws.recv(connack(0));
  const packet = publishIn('kallemni/v1/ROOM/peer1', Buffer.from('split-payload'));
  ws.recv(packet.slice(0, 3));
  ws.recv(packet.slice(3, 10));
  assert.strictEqual(messages.length, 0, 'nothing until the packet is complete');
  ws.recv(packet.slice(10));
  assert.strictEqual(messages.length, 1);
  assert.strictEqual(messages[0].topic, 'kallemni/v1/ROOM/peer1');
  assert.strictEqual(messages[0].payload.toString(), 'split-payload');
});

test('two packets arriving in one frame are both delivered, in order', () => {
  const { messages, ws } = fresh();
  ws.open(); ws.recv(connack(0));
  ws.recv(Buffer.concat([
    publishIn('kallemni/v1/ROOM/a', Buffer.from('first')),
    publishIn('kallemni/v1/ROOM/a', Buffer.from('second'))
  ]));
  assert.deepStrictEqual(messages.map(m => m.payload.toString()), ['first', 'second']);
});

test('QoS1 inbound gets a PUBACK with the same packet id', () => {
  const { ws } = fresh();
  ws.open(); ws.recv(connack(0));
  ws.recv(publishIn('kallemni/v1/ROOM/a', Buffer.from('x'), 1, 4242));
  const ack = ws.sent[ws.sent.length - 1];
  assert.strictEqual(ack[0], 0x40);
  assert.strictEqual(ack[1], 0x02);
  assert.strictEqual(ack.readUInt16BE(2), 4242);
});

test('remaining length uses the multi-byte form above 127 and above 16383', () => {
  const { m, ws } = fresh();
  ws.open(); ws.recv(connack(0));
  for (const size of [0, 127, 128, 16383, 16384]) {
    m.publish('kallemni/v1/ROOM/a', new Uint8Array(size));
    const pkt = ws.sent[ws.sent.length - 1];
    const { len, next } = readRemLen(pkt, 1);
    assert.strictEqual(next + len, pkt.length, 'payload ' + size + ' encoded consistently');
    assert.strictEqual(len, 2 + 18 + 2 + size, 'remaining length value for ' + size);
  }
});

test('an inbound packet with a 20KB payload is reassembled', () => {
  const { messages, ws } = fresh();
  ws.open(); ws.recv(connack(0));
  const big = Buffer.alloc(20000, 7);
  ws.recv(publishIn('kallemni/v1/ROOM/a', big));
  assert.strictEqual(messages.length, 1);
  assert.strictEqual(messages[0].payload.length, 20000);
});
