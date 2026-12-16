/* kallemni core: mu-law codec, AES-GCM room crypto, minimal MQTT-over-WebSocket client, streaming session.
   Runs unchanged in the browser and in Node (>=22, which has global WebSocket + crypto). */
(function (global) {
  'use strict';

  var SAMPLE_RATE = 8000;
  var CHUNK_BYTES = 2000;          /* 250 ms of speech per packet while streaming */
  var TOPIC_PREFIX = 'kallemni/v1/';
  var BROKERS = ['wss://broker.hivemq.com:8884/mqtt', 'wss://broker.emqx.io:8084/mqtt'];

  var encoder = new TextEncoder();
  function utf8(s) { return encoder.encode(s); }

  /* ---------- G.711 mu-law ---------- */
  var BIAS = 0x84;
  function linear2ulaw(s) {
    var x = s < -1 ? -1 : (s > 1 ? 1 : s);
    var sign = x < 0 ? 0x80 : 0;
    var mag = Math.round(Math.abs(x) * 32767);
    if (mag > 32635) mag = 32635;
    mag += BIAS;
    var exponent = 7;
    for (var mask = 0x4000; (mag & mask) === 0 && exponent > 0; mask >>= 1) exponent--;
    var mantissa = (mag >> (exponent + 3)) & 0x0f;
    return (~(sign | (exponent << 4) | mantissa)) & 0xff;
  }
  function ulaw2linear(u) {
    u = ~u & 0xff;
    var sign = u & 0x80;
    var exponent = (u >> 4) & 0x07;
    var mantissa = u & 0x0f;
    var t = (((mantissa << 3) + BIAS) << exponent) - BIAS;
    return (sign ? -t : t) / 32768;
  }
  function encodeMulaw(f32) {
    var out = new Uint8Array(f32.length);
    for (var i = 0; i < f32.length; i++) out[i] = linear2ulaw(f32[i]);
    return out;
  }
  function decodeMulaw(bytes) {
    var out = new Float32Array(bytes.length);
    for (var i = 0; i < bytes.length; i++) out[i] = ulaw2linear(bytes[i]);
    return out;
  }

  function downsample(input, inRate, outRate) {
    if (inRate === outRate) return input;
    var ratio = inRate / outRate;
    var outLen = Math.floor(input.length / ratio);
    var out = new Float32Array(outLen);
    for (var i = 0; i < outLen; i++) {
      var start = Math.floor(i * ratio);
      var end = Math.min(input.length, Math.floor((i + 1) * ratio));
      var sum = 0, c = 0;
      for (var j = start; j < end; j++) { sum += input[j]; c++; }
      out[i] = c ? sum / c : 0;
    }
    return out;
  }
  function rms(f32) {
    var s = 0;
    for (var i = 0; i < f32.length; i++) s += f32[i] * f32[i];
    return Math.sqrt(s / (f32.length || 1));
  }

  /* ---------- room crypto ---------- */
  function normalizeRoom(code) {
    return String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  }
  function deriveKey(code) {
    var subtle = global.crypto.subtle;
    return subtle.importKey('raw', utf8('kallemni-room:' + normalizeRoom(code)), 'PBKDF2', false, ['deriveKey'])
      .then(function (base) {
        return subtle.deriveKey(
          { name: 'PBKDF2', salt: utf8('kallemni-salt-v1'), iterations: 60000, hash: 'SHA-256' },
          base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
      });
  }
  function encryptBytes(key, bytes) {
    var iv = global.crypto.getRandomValues(new Uint8Array(12));
    return global.crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv }, key, bytes).then(function (ct) {
      var out = new Uint8Array(12 + ct.byteLength);
      out.set(iv, 0); out.set(new Uint8Array(ct), 12);
      return out;
    });
  }
  function decryptBytes(key, buf) {
    if (!buf || buf.length < 29) return Promise.resolve(null);
    var iv = buf.subarray(0, 12);
    return global.crypto.subtle.decrypt({ name: 'AES-GCM', iv: iv }, key, buf.subarray(12))
      .then(function (pt) { return new Uint8Array(pt); })
      .catch(function () { return null; });
  }

  /* ---------- minimal MQTT 3.1.1 over WebSocket ---------- */
  function remLen(n) {
    var out = [];
    do { var d = n % 128; n = Math.floor(n / 128); if (n > 0) d |= 0x80; out.push(d); } while (n > 0);
    return out;
  }
  function u16(n) { return [(n >> 8) & 0xff, n & 0xff]; }
  function str(s) { var b = utf8(s); return u16(b.length).concat(Array.from(b)); }

  function MiniMqtt(opts) {
    this.url = opts.url;
    this.clientId = opts.clientId;
    this.onMessage = opts.onMessage || function () {};
    this.onState = opts.onState || function () {};
    this.ws = null;
    this.connected = false;
    this.packetId = 1;
    this.inbuf = new Uint8Array(0);
    this.pingTimer = null;
    this.subs = [];
    this.manualClose = false;
    this.dead = false;
  }
  MiniMqtt.prototype.connect = function () {
    var self = this;
    this.manualClose = false;
    var ws;
    try { ws = new WebSocket(this.url, 'mqtt'); } catch (e) { this.onState('error'); return; }
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    ws.onopen = function () {
      var vh = [0x00, 0x04, 0x4d, 0x51, 0x54, 0x54, 0x04, 0x02].concat(u16(60)).concat(str(self.clientId));
      var pkt = [0x10].concat(remLen(vh.length)).concat(vh);
      ws.send(new Uint8Array(pkt));
    };
    ws.onmessage = function (ev) { self.lastRx = Date.now(); self._onData(new Uint8Array(ev.data)); };
    ws.onerror = function () { if (!self.dead) { self.dead = true; self.onState('error'); } };
    ws.onclose = function () {
      self.connected = false;
      clearInterval(self.pingTimer);
      if (!self.dead) { self.dead = true; self.onState(self.manualClose ? 'closed' : 'lost'); }
    };
  };
  MiniMqtt.prototype._send = function (bytes) { if (this.ws && this.ws.readyState === 1) this.ws.send(new Uint8Array(bytes)); };
  MiniMqtt.prototype._onData = function (chunk) {
    var buf = new Uint8Array(this.inbuf.length + chunk.length);
    buf.set(this.inbuf, 0); buf.set(chunk, this.inbuf.length);
    this.inbuf = buf;
    for (;;) {
      if (this.inbuf.length < 2) return;
      var mul = 1, len = 0, i = 1, d;
      do {
        if (i >= this.inbuf.length) return;
        d = this.inbuf[i++]; len += (d & 0x7f) * mul; mul *= 128;
      } while (d & 0x80);
      if (this.inbuf.length < i + len) return;
      var header = this.inbuf[0];
      var body = this.inbuf.subarray(i, i + len);
      this.inbuf = this.inbuf.subarray(i + len);
      this._packet(header, body);
    }
  };
  MiniMqtt.prototype._packet = function (header, body) {
    this.lastRx = Date.now();
    var type = header >> 4;
    if (type === 2) {
      if (body[1] === 0) {
        this.connected = true;
        this.onState('connected');
        var self = this;
        this.subs.forEach(function (t) { self.subscribe(t); });
        clearInterval(this.pingTimer);
        this.pingTimer = setInterval(function () {
          if (self.ws && self.ws.readyState === 1) self._send([0xc0, 0x00]);
        }, 45000);
      } else {
        this.onState('refused:' + body[1]);
      }
    } else if (type === 3) {
      var qos = (header >> 1) & 0x03;
      var tlen = (body[0] << 8) | body[1];
      var topic = new TextDecoder().decode(body.subarray(2, 2 + tlen));
      var pos = 2 + tlen, pid = 0;
      if (qos > 0) { pid = (body[pos] << 8) | body[pos + 1]; pos += 2; }
      var payload = body.slice(pos);
      if (qos === 1) this._send([0x40, 0x02].concat(u16(pid)));
      try { this.onMessage(topic, payload); } catch (e) {}
    }
  };
  MiniMqtt.prototype.subscribe = function (topic) {
    if (this.subs.indexOf(topic) < 0) this.subs.push(topic);
    if (!this.connected) return;
    var pid = this.packetId++;
    if (this.packetId > 60000) this.packetId = 1;
    var vh = u16(pid).concat(str(topic)).concat([0x01]);
    this._send([0x82].concat(remLen(vh.length)).concat(vh));
  };
  MiniMqtt.prototype.publish = function (topic, payload) {
    var pid = this.packetId++;
    if (this.packetId > 60000) this.packetId = 1;
    var vh = str(topic).concat(u16(pid));
    var total = vh.length + payload.length;
    var head = [0x32].concat(remLen(total)).concat(vh);
    var out = new Uint8Array(head.length + payload.length);
    out.set(head, 0); out.set(payload, head.length);
    this._send(out);
    return pid;
  };
  MiniMqtt.prototype.close = function () {
    this.manualClose = true;
    this.dead = true;
    clearInterval(this.pingTimer);
    if (this.ws && this.ws.readyState === 1) this._send([0xe0, 0x00]);
    try { this.ws.close(); } catch (e) {}
  };

  /* ---------- plate ---------- */
  var PLATE_LETTERS = '\u0623\u0625\u0622\u0627\u0628\u062A\u062B\u062C\u062D\u062E\u062F\u0630\u0631\u0632\u0633\u0634\u0635\u0636\u0637\u0638\u0639\u063A\u0641\u0642\u0643\u0644\u0645\u0646\u0647\u0648\u064A\u0649\u0629\u0621';
  function normPlate(v) {
    if (!v) return '';
    var d = '', l = '';
    for (var i = 0; i < v.length; i++) {
      var c = v.charAt(i);
      if (c >= '\u0660' && c <= '\u0669') c = String.fromCharCode(48 + (c.charCodeAt(0) - 0x0660));
      if (c >= '\u06F0' && c <= '\u06F9') c = String.fromCharCode(48 + (c.charCodeAt(0) - 0x06F0));
      if (c >= '0' && c <= '9') d += c;
      else if (PLATE_LETTERS.indexOf(c) >= 0) l += c;
    }
    if (d.length < 3 || d.length > 4 || l.length !== 3) return '';
    return d + l;
  }

  function formatPlate(v) {
    var n = normPlate(v);
    if (!n) return '';
    var d = n.slice(0, n.length - 3), l = n.slice(n.length - 3);
    return d + ' ' + l.split('').join(' ');
  }

  /* ---------- session ---------- */
  function randId(n) {
    var chars = 'abcdefghijklmnopqrstuvwxyz0123456789', s = '';
    var rnd = global.crypto.getRandomValues(new Uint8Array(n));
    for (var i = 0; i < n; i++) s += chars[rnd[i] % chars.length];
    return s;
  }

  function Session(opts) {
    this.room = normalizeRoom(opts.room);
    this.selfId = opts.selfId || randId(8);
    this.myName = (opts.name || '').slice(0, 24);
    this.myPlate = normPlate(opts.plate || '');
    this.myStatus = (opts.status || 0) & 0xff;
    this.peerName = '';
    this.peerPlate = '';
    this.peerStatus = 0;
    this.onStatus = opts.onStatus || function () {};
    this.onPeer = opts.onPeer || function () {};
    this.onChunk = opts.onChunk || function () {};
    this.onSent = opts.onSent || function () {};
    this.key = null;
    this.mqtt = null;
    this.connecting = false;
    this.retryMs = 1500;
    this.retryTimer = null;
    this.brokerIdx = 0;
    this.streamId = 0;
    this.streamSeq = 0;
    this.lastPeer = 0;
    this.hb = null;
    this.watch = null;
    this.closed = false;
    this.stats = { sentMessages: 0, sentBytes: 0, recvMessages: 0, recvBytes: 0 };
  }
  Session.prototype.topic = function () { return TOPIC_PREFIX + this.room + '/' + this.selfId; };
  Session.prototype.start = function () {
    var self = this;
    return deriveKey(this.room).then(function (k) {
      self.key = k;
      self._connect();
      self.hb = setInterval(function () { self._hello(); }, 15000);
      self.watch = setInterval(function () {
        self.onPeer(self.lastPeer && (Date.now() - self.lastPeer) < 45000, self.peerName || '', self.peerPlate || '', self.peerStatus || 0);
      }, 4000);
    });
  };
  Session.prototype._connect = function () {
    var self = this;
    if (this.closed) return;
    if (this.connecting) return;                     /* single flight: never stack connections */
    if (this.mqtt && this.mqtt.connected) return;
    if (this.mqtt) { try { this.mqtt.close(); } catch (e) {} this.mqtt = null; }
    this.connecting = true;
    clearTimeout(this.retryTimer);
    var url = BROKERS[this.brokerIdx % BROKERS.length];
    this.onStatus('connecting');
    var m = new MiniMqtt({
      url: url,
      clientId: 'kal-' + randId(12),
      onState: function (st) {
        if (st === 'connected') {
          self.connecting = false;
          self.retryMs = 1500;
          self.onStatus('connected');
          m.subscribe(TOPIC_PREFIX + self.room + '/+');
          self._hello();
        } else if (st === 'lost' || st === 'error' || st.indexOf('refused') === 0) {
          self.connecting = false;
          if (self.mqtt === m) self.mqtt = null;
          try { m.close(); } catch (e) {}
          if (!self.closed) self._scheduleRetry();
        }
      },
      onMessage: function (topic, payload) { self._onMessage(topic, payload); }
    });
    this.mqtt = m;
    m.connect();
  };
  Session.prototype._scheduleRetry = function () {
    var self = this;
    if (this.closed) return;
    clearTimeout(this.retryTimer);
    var online = (typeof navigator === 'undefined') || navigator.onLine !== false;
    this.onStatus(online ? 'retrying' : 'offline');
    var wait = this.retryMs;
    this.retryMs = Math.min(Math.round(this.retryMs * 1.8), 20000);
    this.brokerIdx++;
    this.retryTimer = setTimeout(function () { self._connect(); }, wait);
  };
  Session.prototype.kick = function () {
    /* called when the app comes back to the foreground */
    if (this.closed) return;
    var alive = this.mqtt && this.mqtt.connected && (Date.now() - (this.mqtt.lastRx || 0)) < 45000;
    if (alive) { this._hello(); return; }
    if (this.mqtt) { try { this.mqtt.close(); } catch (e) {} this.mqtt = null; }
    this.retryMs = 800;
    this.connecting = false;
    this._connect();
  };
  Session.prototype.hasMeta = function () { return !!(this.myPlate || this.myStatus); };
  Session.prototype.setMeta = function (name, plate, status) {
    if (typeof name === 'string') this.myName = name.slice(0, 24);
    if (typeof plate === 'string') this.myPlate = normPlate(plate);
    if (typeof status === 'number') this.myStatus = status & 0xff;
    this._hello();
  };
  Session.prototype._announceBack = function () {
    /* a peer was already waiting: answer at once so their screen fills in now,
       not at the next 15s heartbeat. Quiet for a while = worth answering. */
    var now = Date.now();
    var quiet = !this._peerHeardAt || (now - this._peerHeardAt) > 3000;
    this._peerHeardAt = now;
    if (!quiet) return;
    if (this._helloSentAt && (now - this._helloSentAt) < 1000) return;
    this._hello();
  };
  Session.prototype._hello = function () {
    if (!this.mqtt || this.mqtt.connected !== true) return;
    this._helloSentAt = Date.now();
    var self = this;
    var nb = utf8(this.myName || '');
    var meta = this.hasMeta();
    var pb = meta ? utf8(this.myPlate || '') : new Uint8Array(0);
    var body = new Uint8Array(meta ? (4 + nb.length + pb.length) : (2 + nb.length));
    body[0] = meta ? 4 : 2;
    body[1] = nb.length & 0xff;
    body.set(nb, 2);
    if (meta) {
      body[2 + nb.length] = pb.length & 0xff;
      body.set(pb, 3 + nb.length);
      body[3 + nb.length + pb.length] = this.myStatus & 0xff;
    }
    encryptBytes(this.key, body).then(function (enc) {
      /* the session may have closed while the body was being encrypted */
      try { if (self.mqtt && self.mqtt.connected) self.mqtt.publish(self.topic(), enc); } catch (e) { }
    });
  };
  Session.prototype.startStream = function () {
    this.streamId = (this.streamId + 1) & 0x7fffffff;
    this.streamSeq = 0;
    return this.streamId;
  };
  Session.prototype._publishChunk = function (msgId, seq, total, data) {
    var self = this;
    if (!this.mqtt || !this.mqtt.connected) return Promise.resolve(false);
    var nb = utf8(this.myName || '');
    var meta = this.hasMeta();
    var pb = meta ? utf8(this.myPlate || '') : new Uint8Array(0);
    var body = new Uint8Array((meta ? 12 : 10) + nb.length + pb.length + data.length);
    body[0] = meta ? 3 : 1;
    body[1] = (msgId >> 24) & 0xff; body[2] = (msgId >> 16) & 0xff; body[3] = (msgId >> 8) & 0xff; body[4] = msgId & 0xff;
    body[5] = (seq >> 8) & 0xff; body[6] = seq & 0xff;
    body[7] = (total >> 8) & 0xff; body[8] = total & 0xff;
    body[9] = nb.length & 0xff;
    body.set(nb, 10);
    var dataAt = 10 + nb.length;
    if (meta) {
      body[dataAt] = pb.length & 0xff;
      body.set(pb, dataAt + 1);
      body[dataAt + 1 + pb.length] = this.myStatus & 0xff;
      dataAt += 2 + pb.length;
    }
    body.set(data, dataAt);
    return encryptBytes(this.key, body).then(function (enc) {
      try {
        if (!self.mqtt || !self.mqtt.connected) return false;
        self.mqtt.publish(self.topic(), enc);
      } catch (e) { return false; }
      self.stats.sentBytes += enc.length;
      return true;
    });
  };
  Session.prototype.pushPcm = function (pcm) {
    var seq = this.streamSeq++;
    return this._publishChunk(this.streamId, seq, 0, pcm);
  };
  Session.prototype.endStream = function () {
    var seq = this.streamSeq;
    var total = seq + 1;
    this.stats.sentMessages++;
    return this._publishChunk(this.streamId, seq, total, new Uint8Array(0));
  };
  Session.prototype._onMessage = function (topic, payload) {
    var self = this;
    var id = topic.split('/').pop();
    if (id === this.selfId) return;
    decryptBytes(this.key, payload).then(function (plain) {
      if (!plain || !plain.length) return;
      var type = plain[0];
      /* an announcement is [type, nameLen, name...] so 3 bytes is a valid floor;
         an audio packet carries a 10-byte header before any audio */
      var minLen = (type === 2 || type === 4) ? 3 : 10;
      if (plain.length < minLen) return;
      self.lastPeer = Date.now();
      var dec = new TextDecoder();
      if (type === 2 || type === 4) {
        var hlen = plain.length > 1 ? (plain[1] & 0xff) : 0;
        var hname = hlen && plain.length >= 2 + hlen ? dec.decode(plain.subarray(2, 2 + hlen)) : '';
        if (hname) self.peerName = hname;
        if (type === 4) {
          var hp = 2 + hlen;
          var hplen = hp < plain.length ? (plain[hp] & 0xff) : 0;
          if (hplen && plain.length >= hp + 1 + hplen) self.peerPlate = dec.decode(plain.subarray(hp + 1, hp + 1 + hplen));
          else self.peerPlate = '';
          self.peerStatus = plain.length > hp + 1 + hplen ? (plain[hp + 1 + hplen] & 0xff) : 0;
        }
        self.onPeer(true, self.peerName || '', self.peerPlate || '', self.peerStatus || 0);
        self._announceBack();
        return;
      }
      if (type !== 1 && type !== 3) return;
      var msgId = (plain[1] << 24) | (plain[2] << 16) | (plain[3] << 8) | plain[4];
      var seq = (plain[5] << 8) | plain[6];
      var total = (plain[7] << 8) | plain[8];
      var nlen = plain.length > 9 ? (plain[9] & 0xff) : 0;
      var name = nlen && plain.length >= 10 + nlen ? dec.decode(plain.subarray(10, 10 + nlen)) : '';
      if (name) self.peerName = name;
      var dataAt = 10 + nlen;
      if (type === 3) {
        var plen = dataAt < plain.length ? (plain[dataAt] & 0xff) : 0;
        self.peerPlate = plen && plain.length >= dataAt + 1 + plen ? dec.decode(plain.subarray(dataAt + 1, dataAt + 1 + plen)) : '';
        self.peerStatus = plain.length > dataAt + 1 + plen ? (plain[dataAt + 1 + plen] & 0xff) : 0;
        dataAt += 2 + plen;
      }
      var data = plain.subarray(dataAt);
      var final = total !== 0 && (seq + 1) >= total;
      self.stats.recvBytes += data.length;
      if (final) self.stats.recvMessages++;
      self.onChunk(decodeMulaw(data), { msgId: msgId, seq: seq, final: final, bytes: data.length, name: name || self.peerName || '', plate: self.peerPlate || '', status: self.peerStatus || 0 });
    });
  };
  Session.prototype.close = function () {
    this.closed = true;
    clearInterval(this.hb); clearInterval(this.watch); clearTimeout(this.retryTimer);
    if (this.mqtt) this.mqtt.close();
  };

  var api = {
    SAMPLE_RATE: SAMPLE_RATE, CHUNK_BYTES: CHUNK_BYTES, BROKERS: BROKERS, normalizeRoom: normalizeRoom,
    encodeMulaw: encodeMulaw, decodeMulaw: decodeMulaw, downsample: downsample, rms: rms,
    deriveKey: deriveKey, encryptBytes: encryptBytes, decryptBytes: decryptBytes,
    MiniMqtt: MiniMqtt, Session: Session, randId: randId, normPlate: normPlate, formatPlate: formatPlate
  };
  global.KC = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
