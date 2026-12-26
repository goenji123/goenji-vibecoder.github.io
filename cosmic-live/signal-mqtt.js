// cosmic live — sinalização reserva via MQTT público (WebSocket seguro).
//
// Por quê: o PeerJS Cloud (0.peerjs.com) falha para alguns usuários/redes e
// derrubava a criação da sala. Este transporte roda EM PARALELO ao PeerJS:
// o host escuta nos dois, o convidado usa o que responder. Sem cadastro,
// sem servidor próprio: brokers MQTT públicos gratuitos.
//
// Host e convidado conectam em TODOS os brokers que responderem e publicam
// em todos (dedupe por id da mensagem), então não importa em qual broker
// cada um conseguiu entrar — eles se encontram em pelo menos um.
//
// Protocolo MQTT 3.1.1 mínimo na mão (CONNECT/SUBSCRIBE/PUBLISH QoS1/PING),
// sem biblioteca externa.
(function () {
  'use strict';
  if (typeof window === 'undefined') return;

  const cfg = window.COSMIC_STATIC || {};
  const BROKERS = Array.isArray(cfg.mqttBrokers) && cfg.mqttBrokers.length ? cfg.mqttBrokers : [
    'wss://broker.emqx.io:8084/mqtt',
    'wss://broker.hivemq.com:8884/mqtt',
    'wss://test.mosquitto.org:8081/mqtt',
    'wss://mqtt.eclipseprojects.io:443/mqtt'
  ];

  const enc = new TextEncoder();
  const dec = new TextDecoder();

  function uuid() {
    try {
      if (crypto && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
    } catch { /* ignore */ }
    return `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}-${Math.random().toString(36).slice(2, 10)}`;
  }

  async function topicKey(handle) {
    const clean = String(handle || '').trim().toLowerCase();
    try {
      const digest = await crypto.subtle.digest('SHA-256', enc.encode('cosmic-live:' + clean));
      return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 40);
    } catch {
      // fallback simples (contexto sem crypto.subtle)
      let h = 0;
      for (let i = 0; i < clean.length; i++) h = (h * 31 + clean.charCodeAt(i)) >>> 0;
      return 'h' + h.toString(16) + clean.replace(/[^a-z0-9]/g, '').slice(0, 24);
    }
  }

  /* ---------------- MQTT mínimo ---------------- */

  function remainingLength(len) {
    const out = [];
    do {
      let d = len % 128;
      len = Math.floor(len / 128);
      if (len > 0) d |= 0x80;
      out.push(d);
    } while (len > 0);
    return out;
  }

  function utf8Field(str) {
    const b = enc.encode(str);
    const out = new Uint8Array(2 + b.length);
    out[0] = (b.length >> 8) & 0xff;
    out[1] = b.length & 0xff;
    out.set(b, 2);
    return out;
  }

  function packet(typeByte, body) {
    const head = [typeByte, ...remainingLength(body.length)];
    const out = new Uint8Array(head.length + body.length);
    out.set(head, 0);
    out.set(body, head.length);
    return out;
  }

  function concat(parts) {
    const total = parts.reduce((n, p) => n + p.length, 0);
    const out = new Uint8Array(total);
    let off = 0;
    for (const p of parts) { out.set(p, off); off += p.length; }
    return out;
  }

  class MqttConn {
    constructor(url, clientId, handlers) {
      this.url = url;
      this.clientId = clientId;
      this.handlers = handlers; // {onMessage(topic, payloadStr), onUp(), onDown()}
      this.ws = null;
      this.up = false;
      this.dead = false;
      this.packetId = 1;
      this.buffer = new Uint8Array(0);
      this.subscriptions = new Map(); // topic -> qos
      this.inflight = new Map(); // packetId -> {topic,payload,ts,retries}
      this.pingTimer = null;
      this.retryMs = 1000;
    }

    connect() {
      if (this.dead) return;
      let ws;
      try {
        ws = new WebSocket(this.url, ['mqtt']);
      } catch {
        this._scheduleRetry();
        return;
      }
      this.ws = ws;
      ws.binaryType = 'arraybuffer';
      const openTimer = setTimeout(() => {
        if (!this.up) { try { ws.close(); } catch { /* ignore */ } }
      }, 12000);

      ws.onopen = () => {
        // CONNECT: MQTT 3.1.1, clean session, keepalive 30s
        const vh = concat([utf8Field('MQTT'), new Uint8Array([4, 0x02, 0, 30])]);
        const body = concat([vh, utf8Field(this.clientId)]);
        try { ws.send(packet(0x10, body)); } catch { /* ignore */ }
      };
      ws.onmessage = (ev) => {
        const chunk = new Uint8Array(ev.data);
        this.buffer = concat([this.buffer, chunk]);
        this._drain(openTimer);
      };
      ws.onerror = () => { /* onclose cuida */ };
      ws.onclose = () => {
        clearTimeout(openTimer);
        const wasUp = this.up;
        this.up = false;
        this.buffer = new Uint8Array(0);
        if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
        if (wasUp && this.handlers.onDown) this.handlers.onDown(this);
        this._scheduleRetry();
      };
    }

    _scheduleRetry() {
      if (this.dead) return;
      const wait = this.retryMs;
      this.retryMs = Math.min(15000, this.retryMs * 1.7);
      setTimeout(() => this.connect(), wait);
    }

    _drain(openTimer) {
      for (;;) {
        const buf = this.buffer;
        if (buf.length < 2) return;
        let len = 0;
        let mult = 1;
        let i = 1;
        let byte;
        do {
          if (i >= buf.length) return;
          byte = buf[i++];
          len += (byte & 0x7f) * mult;
          mult *= 128;
          if (i > 5) { this.buffer = new Uint8Array(0); return; }
        } while (byte & 0x80);
        if (buf.length < i + len) return;
        const type = buf[0] >> 4;
        const flags = buf[0] & 0x0f;
        const body = buf.slice(i, i + len);
        this.buffer = buf.slice(i + len);
        this._handle(type, flags, body, openTimer);
      }
    }

    _handle(type, flags, body, openTimer) {
      if (type === 2) { // CONNACK
        if (body.length >= 2 && body[1] === 0) {
          this.up = true;
          this.retryMs = 1000;
          clearTimeout(openTimer);
          for (const [topic, qos] of this.subscriptions) this._sendSubscribe(topic, qos);
          if (this.pingTimer) clearInterval(this.pingTimer);
          this.pingTimer = setInterval(() => {
            try { this.ws && this.ws.readyState === 1 && this.ws.send(packet(0xc0, new Uint8Array(0))); } catch { /* ignore */ }
            this._resendInflight();
          }, 20000);
          // QoS1 sem PUBACK de antes da queda: reenvia nesta conexão nova
          this._resendInflight(true);
          if (this.handlers.onUp) this.handlers.onUp(this);
        } else {
          try { this.ws.close(); } catch { /* ignore */ }
        }
        return;
      }
      if (type === 3) { // PUBLISH
        const qos = (flags >> 1) & 0x03;
        if (body.length < 2) return;
        const tlen = (body[0] << 8) | body[1];
        const topic = dec.decode(body.slice(2, 2 + tlen));
        let off = 2 + tlen;
        let pid = 0;
        if (qos > 0) {
          pid = (body[off] << 8) | body[off + 1];
          off += 2;
        }
        const payload = dec.decode(body.slice(off));
        if (qos === 1 && pid) {
          try { this.ws.send(packet(0x40, new Uint8Array([(pid >> 8) & 0xff, pid & 0xff]))); } catch { /* ignore */ }
        }
        if (this.handlers.onMessage) this.handlers.onMessage(topic, payload, this);
      }
      if (type === 4) { // PUBACK: broker confirmou o QoS1
        if (body.length >= 2) this.inflight.delete((body[0] << 8) | body[1]);
        return;
      }
      // SUBACK/PINGRESP: nada a fazer
    }

    _nextPacketId() {
      this.packetId = (this.packetId % 60000) + 1;
      return this.packetId;
    }

    _sendSubscribe(topic, qos) {
      const pid = this._nextPacketId();
      const body = concat([
        new Uint8Array([(pid >> 8) & 0xff, pid & 0xff]),
        utf8Field(topic),
        new Uint8Array([qos])
      ]);
      try { this.ws.send(packet(0x82, body)); } catch { /* ignore */ }
    }

    subscribe(topic, qos = 1) {
      this.subscriptions.set(topic, qos);
      if (this.up) this._sendSubscribe(topic, qos);
    }

    publish(topic, payloadStr, opts = {}) {
      if (!this.up || !this.ws || this.ws.readyState !== 1) return false;
      const qos = opts.qos == null ? 1 : opts.qos;
      const retain = opts.retain ? 1 : 0;
      const pid = this._nextPacketId();
      const parts = [utf8Field(topic)];
      if (qos > 0) parts.push(new Uint8Array([(pid >> 8) & 0xff, pid & 0xff]));
      parts.push(enc.encode(payloadStr));
      const typeByte = 0x30 | (qos << 1) | retain;
      try {
        this.ws.send(packet(typeByte, concat(parts)));
        // QoS1 de verdade: sem PUBACK em ~7s, reenvia (dedupe por env.id
        // no destino protege contra duplicata). Antes o PUBACK era
        // ignorado e publish perdido em broker público sumia em silêncio.
        if (qos === 1 && !retain) {
          this.inflight.set(pid, { topic, payload: payloadStr, ts: Date.now(), retries: 0 });
          if (this.inflight.size > 200) {
            const first = this.inflight.keys().next().value;
            this.inflight.delete(first);
          }
        }
        return true;
      } catch {
        return false;
      }
    }

    _resendInflight(force = false) {
      if (!this.up || !this.ws || this.ws.readyState !== 1) return;
      const now = Date.now();
      for (const [pid, item] of [...this.inflight]) {
        if (!force && now - item.ts < 7000) continue;
        if (item.retries >= 4) { this.inflight.delete(pid); continue; }
        this.inflight.delete(pid);
        item.retries += 1;
        item.ts = now;
        const npid = this._nextPacketId();
        const parts = [utf8Field(item.topic), new Uint8Array([(npid >> 8) & 0xff, npid & 0xff]), enc.encode(item.payload)];
        try {
          this.ws.send(packet(0x32, concat(parts))); // PUBLISH QoS1
          this.inflight.set(npid, item);
        } catch { /* próxima rodada tenta */ }
      }
    }

    close() {
      this.dead = true;
      if (this.pingTimer) clearInterval(this.pingTimer);
      try { this.ws && this.ws.readyState === 1 && this.ws.send(packet(0xe0, new Uint8Array(0))); } catch { /* ignore */ }
      try { this.ws && this.ws.close(); } catch { /* ignore */ }
    }
  }

  /* ---------------- barramento multi-broker ---------------- */

  class Bus {
    constructor(tag) {
      this.tag = tag;
      this.clientId = 'cosmic-' + uuid().replace(/-/g, '').slice(0, 20);
      this.conns = [];
      this.seen = new Map(); // msgId -> ts (dedupe entre brokers)
      this.listeners = []; // {topic, fn(payloadObj, envelope)}
      this.upCount = 0;
      this.outbox = []; // publishes sem broker de pé: fila com retry
      this._upWaiters = [];
      this.closed = false;
      for (const url of BROKERS) {
        const conn = new MqttConn(url, this.clientId + '-' + Math.random().toString(36).slice(2, 6), {
          onMessage: (topic, payload) => this._onMessage(topic, payload),
          onUp: () => {
            this.upCount += 1;
            this._flushOutbox();
            const waiters = this._upWaiters.splice(0);
            for (const w of waiters) w(true);
          },
          onDown: () => { this.upCount = Math.max(0, this.upCount - 1); }
        });
        this.conns.push(conn);
        conn.connect();
      }
    }

    _onMessage(topic, payload) {
      let env;
      try { env = JSON.parse(payload); } catch { return; }
      if (!env || typeof env !== 'object' || !env.id) return;
      if (this.seen.has(env.id)) return;
      // dedupe só DEPOIS de entregar: antes, a 1ª cópia descartada a
      // jusante envenenava as cópias dos outros brokers/redeliveries
      let delivered = false;
      for (const l of this.listeners) {
        if (l.topic === topic) {
          delivered = true;
          try { l.fn(env); } catch (err) { console.warn('[cosmic live] mqtt listener', err); }
        }
      }
      if (!delivered) return;
      this.seen.set(env.id, Date.now());
      if (this.seen.size > 2000) {
        const cutoff = Date.now() - 60000;
        for (const [k, ts] of this.seen) if (ts < cutoff) this.seen.delete(k);
      }
    }

    on(topic, fn) {
      this.listeners.push({ topic, fn });
      for (const c of this.conns) c.subscribe(topic, 1);
    }

    publish(topic, envelope, opts) {
      const payload = JSON.stringify(envelope);
      let sent = 0;
      for (const c of this.conns) if (c.publish(topic, payload, opts)) sent += 1;
      if (sent === 0 && !this.closed) {
        // nenhum broker de pé agora: enfileira em vez de perder a
        // mensagem (oferta/candidato sumia sem rastro). Retorna 1 =
        // aceito na fila; o flush acontece quando um broker subir.
        if (this.outbox.length < 100) {
          this.outbox.push({ topic, payload, opts, ts: Date.now() });
          return 1;
        }
      }
      return sent;
    }

    _flushOutbox() {
      if (!this.outbox.length) return;
      const now = Date.now();
      const keep = [];
      for (const item of this.outbox) {
        if (now - item.ts > 90000) continue; // velho demais, descarta
        let sent = 0;
        for (const c of this.conns) if (c.publish(item.topic, item.payload, item.opts)) sent += 1;
        if (sent === 0) keep.push(item);
      }
      this.outbox = keep;
    }

    waitUp(timeoutMs) {
      if (this.upCount > 0) return Promise.resolve(true);
      return new Promise((resolve) => {
        const timer = setTimeout(() => resolve(this.upCount > 0), timeoutMs);
        this._upWaiters.push((ok) => { clearTimeout(timer); resolve(ok); });
      });
    }

    close() {
      this.closed = true;
      for (const c of this.conns) c.close();
    }
  }

  window.CosmicMqtt = { Bus, topicKey, uuid, BROKERS };
})();
