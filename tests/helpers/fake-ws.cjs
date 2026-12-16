'use strict';
/* A stand-in for the browser WebSocket, enough for core.js's MiniMqtt.
   It records everything the client sends and lets a test push bytes back. */
class FakeWS {
  constructor(url, protocol) {
    this.url = url;
    this.protocol = protocol;
    this.readyState = 0;
    this.sent = [];
    this.binaryType = 'blob';
    FakeWS.instances.push(this);
  }
  send(data) {
    if (this.readyState !== 1) throw new Error('send on socket in state ' + this.readyState);
    this.sent.push(Buffer.from(data));
  }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    if (this.onclose) this.onclose({});
  }
  /* --- test controls --- */
  open() { this.readyState = 1; if (this.onopen) this.onopen({}); }
  recv(bytes) {
    const b = Buffer.from(bytes);
    const ab = b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
    if (this.onmessage) this.onmessage({ data: ab });
  }
  fail() { if (this.onerror) this.onerror({}); }
  static reset() { FakeWS.instances.length = 0; }
  static last() { return FakeWS.instances[FakeWS.instances.length - 1]; }
}
FakeWS.instances = [];

/* --- MQTT 3.1.1 helpers, independent of core.js so they cross-check it --- */
function remLen(n) {
  const out = [];
  do { let d = n % 128; n = Math.floor(n / 128); if (n > 0) d |= 0x80; out.push(d); } while (n > 0);
  return out;
}
function u16(n) { return [(n >> 8) & 0xff, n & 0xff]; }
function mqttStr(s) { const b = Buffer.from(s, 'utf8'); return Buffer.from([...u16(b.length), ...b]); }
function readRemLen(buf, at) {
  let mul = 1, len = 0, i = at, d;
  do { d = buf[i++]; len += (d & 0x7f) * mul; mul *= 128; } while (d & 0x80);
  return { len, next: i };
}
function parsePublish(buf) {
  const header = buf[0];
  const { len, next } = readRemLen(buf, 1);
  let p = next;
  const tlen = buf.readUInt16BE(p); p += 2;
  const topic = buf.slice(p, p + tlen).toString('utf8'); p += tlen;
  const pid = buf.readUInt16BE(p); p += 2;
  const payload = buf.slice(p, next + len);
  return { header, type: header >> 4, qos: (header >> 1) & 3, topic, pid, payload, total: len };
}
function connack(rc = 0) { return Buffer.from([0x20, 0x02, 0x00, rc]); }
function suback(pid) { return Buffer.from([0x90, 0x03, ...u16(pid), 0x01]); }
function publishIn(topic, payload, qos = 1, pid = 7) {
  const t = mqttStr(topic);
  const body = Buffer.concat([t, Buffer.from(u16(pid)), Buffer.from(payload)]);
  return Buffer.concat([Buffer.from([0x30 | (qos << 1)]), Buffer.from(remLen(body.length)), body]);
}
module.exports = { FakeWS, remLen, u16, mqttStr, readRemLen, parsePublish, connack, suback, publishIn };
