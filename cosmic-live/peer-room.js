// cosmic live — transporte estático via PeerJS Cloud (sinalização + DataChannel).
//
// Sem servidor próprio: quem cria a sala hospeda a "autoridade" da sala no
// próprio navegador (PeerJS ID derivado do handle) e os outros participantes
// conectam nele por DataConnection. O protocolo de mensagens é o mesmo do
// servidor Node (register/join/chat/signal/view-quality/...), então o watch.js
// funciona igual nos dois modos.
(function () {
  'use strict';

  if (typeof window === 'undefined') return;

  const cfg = window.COSMIC_STATIC || {};
  // openrelay.metered.ca (login fixo) foi descontinuado e virou blackhole;
  // o endpoint sem cadastro atual é o staticauth com credencial temporária.
  const DEFAULT_ICE = [
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] },
    {
      urls: ['turn:staticauth.openrelay.metered.ca:80', 'turn:staticauth.openrelay.metered.ca:443', 'turn:staticauth.openrelay.metered.ca:443?transport=tcp', 'turns:staticauth.openrelay.metered.ca:443?transport=tcp'],
      staticAuthSecret: 'openrelayprojectsecret'
    }
  ];

  /* SHA-1 + HMAC síncronos (WebCrypto é assíncrono e iceServers() precisa
     responder na hora). Só para gerar a credencial temporária do TURN
     estilo coturn: username = validade (unix), credential =
     base64(HMAC-SHA1(segredo, username)). */
  function sha1Bytes(input) {
    const ml = input.length;
    const withPad = [];
    for (const b of input) withPad.push(b);
    withPad.push(0x80);
    while (withPad.length % 64 !== 56) withPad.push(0);
    const bitLen = ml * 8;
    for (let i = 7; i >= 0; i--) withPad.push(Math.floor(bitLen / Math.pow(2, i * 8)) & 0xff);
    let h0 = 0x67452301, h1 = 0xefcdab89, h2 = 0x98badcfe, h3 = 0x10325476, h4 = 0xc3d2e1f0;
    const w = new Array(80);
    const rotl = (x, n) => ((x << n) | (x >>> (32 - n))) | 0;
    for (let chunk = 0; chunk < withPad.length; chunk += 64) {
      for (let i = 0; i < 16; i++) {
        const j = chunk + i * 4;
        w[i] = (withPad[j] << 24) | (withPad[j + 1] << 16) | (withPad[j + 2] << 8) | withPad[j + 3];
      }
      for (let i = 16; i < 80; i++) w[i] = rotl(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
      let a = h0, b = h1, c = h2, d = h3, e = h4;
      for (let i = 0; i < 80; i++) {
        let f, k;
        if (i < 20) { f = (b & c) | (~b & d); k = 0x5a827999; }
        else if (i < 40) { f = b ^ c ^ d; k = 0x6ed9eba1; }
        else if (i < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8f1bbcdc; }
        else { f = b ^ c ^ d; k = 0xca62c1d6; }
        const tmp = (rotl(a, 5) + f + e + k + w[i]) | 0;
        e = d; d = c; c = rotl(b, 30); b = a; a = tmp;
      }
      h0 = (h0 + a) | 0; h1 = (h1 + b) | 0; h2 = (h2 + c) | 0; h3 = (h3 + d) | 0; h4 = (h4 + e) | 0;
    }
    const out = [];
    for (const h of [h0, h1, h2, h3, h4]) {
      out.push((h >>> 24) & 0xff, (h >>> 16) & 0xff, (h >>> 8) & 0xff, h & 0xff);
    }
    return out;
  }

  function hmacSha1Base64(secret, message) {
    const enc = (str) => Array.from(new TextEncoder().encode(str));
    let key = enc(secret);
    if (key.length > 64) key = sha1Bytes(key);
    while (key.length < 64) key.push(0);
    const ipad = key.map((b) => b ^ 0x36);
    const opad = key.map((b) => b ^ 0x5c);
    const digest = sha1Bytes(opad.concat(sha1Bytes(ipad.concat(enc(message)))));
    let bin = '';
    for (const b of digest) bin += String.fromCharCode(b);
    return btoa(bin);
  }

  const MAX_NAME_LENGTH = 24;
  const MAX_ROOM_NAME_LENGTH = 32;
  const MAX_CHAT_LENGTH = 800;
  const MAX_CHAT_HISTORY = 200;
  const MAX_PEERS_PER_ROOM = 16;
  const MESSAGE_WINDOW_MS = 4000;
  const MESSAGE_WINDOW_MAX = 8;
  const NAME_COLORS = ['#f9a8d4', '#c4b5fd', '#93c5fd', '#7dd3fc', '#86efac', '#fde68a', '#fdba74', '#fca5a5'];
  const ROOM_PREFIX = 'cosmic-live-room-';
  const CODE_PREFIX = 'cosmic-live-code-';

  /* ------------------------------------------------------------------ */
  /* Helpers                                                             */
  /* ------------------------------------------------------------------ */

  function iceServers() {
    const list = Array.isArray(cfg.iceServers) && cfg.iceServers.length ? cfg.iceServers : DEFAULT_ICE;
    const copy = JSON.parse(JSON.stringify(list));
    for (const entry of copy) {
      if (entry && typeof entry.staticAuthSecret === 'string' && entry.staticAuthSecret) {
        // credencial temporária estilo coturn (validade de 12h)
        // formato coturn: "<validade-unix>:<rótulo>" — sem o rótulo o
        // servidor pode rejeitar a credencial e nenhum relay é concedido
        const username = String(Math.floor(Date.now() / 1000) + 12 * 3600) + ':cosmic';
        entry.username = username;
        entry.credential = hmacSha1Base64(entry.staticAuthSecret, username);
        delete entry.staticAuthSecret;
      }
    }
    return copy;
  }

  function stableToken(id) {
    try {
      const k = 'cosmic:peertoken:' + id;
      let t = sessionStorage.getItem(k);
      if (!t) { t = uuid().replace(/-/g, ''); sessionStorage.setItem(k, t); }
      return t;
    } catch { return undefined; }
  }

  function peerOptions(id) {
    const extra = cfg.peer && typeof cfg.peer === 'object' ? cfg.peer : {};
    const extraConfig = extra.config && typeof extra.config === 'object' ? extra.config : {};
    return {
      host: '0.peerjs.com',
      port: 443,
      secure: true,
      path: '/',
      debug: 0,
      ...extra,
      ...(id ? { token: stableToken(id) } : {}),
      config: { ...extraConfig, iceServers: iceServers() }
    };
  }

  function uuid() {
    try {
      if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
    } catch { /* ignore */ }
    return `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}-${Math.random().toString(36).slice(2, 10)}`;
  }

  function cleanLine(value, maxLength) {
    return String(value ?? '')
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, maxLength);
  }

  function cleanMultiline(value, maxLength) {
    return String(value ?? '')
      .replace(/\r\n?/g, '\n')
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
      .slice(0, maxLength);
  }

  function safeEqual(a, b) {
    const sa = String(a ?? '');
    const sb = String(b ?? '');
    if (sa.length !== sb.length) return false;
    let diff = 0;
    for (let i = 0; i < sa.length; i++) diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
    return diff === 0;
  }

  function colorForId(id) {
    let hash = 0;
    for (let i = 0; i < id.length; i++) hash = (hash * 31 + id.charCodeAt(i)) >>> 0;
    return NAME_COLORS[hash % NAME_COLORS.length];
  }

  function emptySharing() {
    return { sharing: false, screen: false, camera: false };
  }

  function normHandle(handle) {
    return String(handle ?? '').trim().toLowerCase();
  }

  function roomPeerId(handle) {
    return ROOM_PREFIX + normHandle(handle);
  }

  function codePeerId(code) {
    return CODE_PREFIX + String(code).trim();
  }

  function normalizeHandleInput(input) {
    let s = String(input ?? '').trim();
    if (!s) return '';
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
      try {
        const u = new URL(s);
        const fromQuery = u.searchParams.get('room');
        if (fromQuery) return fromQuery.trim().replace(/^\/+|\/+$/g, '').slice(0, 80);
        const parts = u.pathname.split('/').filter(Boolean).map(decodeURIComponent);
        const i = parts.lastIndexOf('watch');
        if (i >= 0 && parts[i + 1]) s = parts[i + 1];
      } catch { /* ignore */ }
    }
    return s.replace(/^\/+|\/+$/g, '').slice(0, 80);
  }

  function defaultRoomName(handle) {
    const slug = String(handle || '')
      .replace(/^priv-/i, '')
      .replace(/-\d{6}$/i, '')
      .replace(/[-_]+/g, ' ')
      .trim();
    return slug.slice(0, MAX_ROOM_NAME_LENGTH) || 'Sala';
  }

  function storageGet(key) {
    try { return sessionStorage.getItem(key) || ''; } catch { return ''; }
  }

  function readOwnerKey(handle) {
    return storageGet('cosmic:owner:' + normHandle(handle));
  }

  function readRoomConfig(handle) {
    try {
      const raw = storageGet('cosmic:room:' + normHandle(handle));
      if (!raw) return null;
      const data = JSON.parse(raw);
      return data && typeof data === 'object' ? data : null;
    } catch {
      return null;
    }
  }

  function normalizeData(data) {
    if (typeof data === 'string') {
      try { return JSON.parse(data); } catch { return null; }
    }
    return data;
  }

  function normalizeError(err, fallbackCode) {
    const out = err instanceof Error ? err : new Error(String(err && err.message ? err.message : err));
    if (!out.code) out.code = (err && err.type) || fallbackCode || 'error';
    return out;
  }

  /* ------------------------------------------------------------------ */
  /* PeerJS do cliente (uma por aba) + controle de conexões pendentes    */
  /* ------------------------------------------------------------------ */

  let clientPeer = null;
  let clientPeerPromise = null;
  const pendingTargets = new Map();

  function markPending(target, reject) {
    let set = pendingTargets.get(target);
    if (!set) {
      set = new Set();
      pendingTargets.set(target, set);
    }
    set.add(reject);
    return () => {
      const cur = pendingTargets.get(target);
      if (!cur) return;
      cur.delete(reject);
      if (!cur.size) pendingTargets.delete(target);
    };
  }

  function rejectTarget(target, err) {
    const set = pendingTargets.get(target);
    if (!set) return;
    pendingTargets.delete(target);
    for (const reject of [...set]) {
      try { reject(err); } catch { /* ignore */ }
    }
  }

  function rejectAllPending(err) {
    for (const target of [...pendingTargets.keys()]) rejectTarget(target, err);
  }

  function onClientPeerError(peer, err) {
    const type = err && err.type;
    if (type === 'peer-unavailable') {
      const m = /peer\s+(\S+)\s*$/.exec(String(err.message || ''));
      const notFound = normalizeError(err, 'not-found');
      notFound.code = 'not-found';
      if (m && m[1]) rejectTarget(m[1], notFound);
      else rejectAllPending(notFound);
      return;
    }
    if (type === 'network' || type === 'server-error' || type === 'socket-error' || type === 'socket-closed' || type === 'ssl-unavailable' || type === 'invalid-key') {
      rejectAllPending(normalizeError(err, 'network'));
      return;
    }
    if (!peer.destroyed) console.warn('[cosmic live] PeerJS:', type || (err && err.message) || err);
  }

  function attachClientPeerEvents(peer) {
    peer.on('disconnected', () => {
      if (peer.destroyed) return;
      setTimeout(() => {
        if (!peer.destroyed && peer.disconnected) {
          try { peer.reconnect(); } catch { /* ignore */ }
        }
      }, 900);
    });
  }

  function ensureClientPeer() {
    if (clientPeer && !clientPeer.destroyed) {
      if (clientPeer.open) return Promise.resolve(clientPeer);
    } else {
      clientPeer = null;
      clientPeerPromise = null;
    }
    if (clientPeerPromise) return clientPeerPromise;

    clientPeerPromise = new Promise((resolve, reject) => {
      if (typeof Peer !== 'function') {
        reject(Object.assign(new Error('PeerJS não carregou.'), { code: 'network' }));
        return;
      }
      let settled = false;
      const peer = new Peer(peerOptions());
      clientPeer = peer;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        clientPeerPromise = null;
        clientPeer = null;
        try { peer.destroy(); } catch { /* ignore */ }
        reject(Object.assign(new Error('Tempo esgotado conectando ao PeerJS.'), { code: 'timeout' }));
      }, 45000);

      peer.on('open', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        attachClientPeerEvents(peer);
        resolve(peer);
      });

      peer.on('error', (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          clientPeer = null;
          clientPeerPromise = null;
          try { peer.destroy(); } catch { /* ignore */ }
          reject(normalizeError(err, 'network'));
          return;
        }
        onClientPeerError(peer, err);
      });
    });

    clientPeerPromise.catch(() => {
      clientPeerPromise = null;
    });
    return clientPeerPromise;
  }

  function peerConnectionOpen(conn) {
    return Boolean(conn && (conn.open || conn._open || conn.dataChannel && conn.dataChannel.readyState === 'open'));
  }

  /* ------------------------------------------------------------------ */
  /* Host da sala (roda no navegador de quem criou a sala)               */
  /* ------------------------------------------------------------------ */

  let activeHost = null;

  function createServerPeer(id, maxUnavailableRetries, retryDelay) {
    return new Promise((resolve, reject) => {
      if (typeof Peer !== 'function') {
        reject(Object.assign(new Error('PeerJS não carregou.'), { type: 'network' }));
        return;
      }
      let attempts = 0;
      const attempt = () => {
        let settled = false;
        let peer;
        try {
          peer = new Peer(id, peerOptions(id));
        } catch (err) {
          reject(normalizeError(err, 'peer-error'));
          return;
        }
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          try { peer.destroy(); } catch { /* ignore */ }
          // PeerJS Cloud às vezes demora/falha na 1ª conexão: tenta de novo
          // em vez de derrubar a sala (causa do "Não foi possível conectar").
          if (attempts < 3) {
            attempts += 1;
            setTimeout(attempt, retryDelay);
            return;
          }
          reject(Object.assign(new Error('Tempo esgotado conectando ao PeerJS.'), { code: 'timeout' }));
        }, 12000);

        peer.on('open', () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          peer.on('error', (err) => {
            if (err && err.type === 'peer-unavailable') return;
            if (!peer.destroyed) console.warn('[cosmic live] PeerJS host:', (err && (err.type || err.message)) || err);
          });
          peer.on('disconnected', () => {
            if (peer.destroyed) return;
            setTimeout(() => {
              if (!peer.destroyed && peer.disconnected) {
                try { peer.reconnect(); } catch { /* ignore */ }
              }
            }, 900);
          });
          resolve(peer);
        });

        peer.on('error', (err) => {
          if (settled) return;
          const retryable = err && (err.type === 'unavailable-id'
            || err.type === 'network' || err.type === 'server-error'
            || err.type === 'socket-error' || err.type === 'socket-closed');
          const limit = err && err.type === 'unavailable-id' ? maxUnavailableRetries : 3;
          if (retryable && attempts < limit) {
            attempts += 1;
            settled = true;
            clearTimeout(timer);
            try { peer.destroy(); } catch { /* ignore */ }
            setTimeout(attempt, retryDelay);
            return;
          }
          settled = true;
          clearTimeout(timer);
          try { peer.destroy(); } catch { /* ignore */ }
          reject(normalizeError(err, 'peer-error'));
        });
      };
      attempt();
    });
  }

  function startCodePeer(host) {
    const code = String(host.handle || '').slice(-6);
    if (!/^\d{6}$/.test(code)) return;
    let peer;
    try {
      peer = new Peer(codePeerId(code), peerOptions(codePeerId(code)));
    } catch { return; }
    host.codePeer = peer;
    peer.on('connection', (conn) => {
      conn.on('data', (data) => {
        const msg = normalizeData(data);
        if (!msg || msg.type !== 'code-lookup') return;
        try {
          if (peerConnectionOpen(conn)) conn.send({ type: 'code-info', handle: host.handle, name: host.name });
        } catch { /* ignore */ }
      });
    });
    peer.on('error', (err) => {
      if (err && (err.type === 'unavailable-id' || err.type === 'peer-unavailable')) return;
      if (!peer.destroyed) console.warn('[cosmic live] PeerJS código:', (err && (err.type || err.message)) || err);
    });
    peer.on('disconnected', () => {
      if (peer.destroyed || host.destroyed) return;
      setTimeout(() => {
        if (!peer.destroyed && !host.destroyed && peer.disconnected) {
          try { peer.reconnect(); } catch { /* ignore */ }
        }
      }, 1200);
    });
  }

  function newClientSession(host, conn, local, deliver) {
    const session = {
      id: uuid(),
      name: null,
      nameColor: null,
      joined: false,
      local: Boolean(local),
      conn: conn || null,
      deliver: typeof deliver === 'function' ? deliver : null,
      mic: false,
      sharing: emptySharing(),
      chatTimes: [],
      refreshAt: 0,
      mediaId: null,
      proto: null,
      lastSeen: Date.now(),
      sendQueue: [],
      closed: false
    };
    host.sessions.set(session.id, session);
    return session;
  }

  function acceptPeerConnection(host, conn) {
    const session = newClientSession(host, conn, false, null);
    conn.on('data', (data) => {
      if (session.closed || host.destroyed) return;
      const msg = normalizeData(data);
      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
      handleHostMessage(host, session, msg);
    });
    conn.on('close', () => closeSession(host, session));
    conn.on('error', () => closeSession(host, session));
  }

  function closeSession(host, session) {
    if (!session || session.closed) return;
    session.closed = true;
    if (host.sessions.get(session.id) === session) host.sessions.delete(session.id);
    if (session.joined) leaveHostRoom(host, session);
    try {
      if (session.conn && session.conn.open) session.conn.close();
    } catch { /* ignore */ }
  }

  function sessionSendNow(session, msg) {
    if (session.local) {
      if (typeof session.deliver === 'function') {
        try { session.deliver(msg); return true; } catch { return false; }
      }
      return false;
    }
    if (typeof session.sendFn === 'function') {
      try { return session.sendFn(msg) > 0; } catch { return false; }
    }
    const conn = session.conn;
    if (!conn) return false;
    try {
      if (peerConnectionOpen(conn)) { conn.send(msg); return true; }
    } catch { /* ignore */ }
    return false;
  }

  function sessionSend(session, msg) {
    if (!session || session.closed) return false;
    if (sessionSendNow(session, msg)) return true;
    // Antes: conn fechado/broker fora do ar = mensagem perdida sem rastro
    // (oferta/candidato sumiam). Agora enfileira e tenta de novo por ~30s.
    if (session.sendQueue.length < 100) {
      session.sendQueue.push({ msg, ts: Date.now() });
      if (!session._queueTimer) {
        session._queueTimer = setInterval(() => {
          if (session.closed || !session.sendQueue.length) {
            clearInterval(session._queueTimer);
            session._queueTimer = null;
            return;
          }
          const now = Date.now();
          session.sendQueue = session.sendQueue.filter((item) => {
            if (now - item.ts > 30000) return false;
            return !sessionSendNow(session, item.msg);
          });
        }, 2000);
      }
    }
    return false;
  }

  function broadcast(host, msg, exceptId) {
    for (const peer of host.peers.values()) {
      if (exceptId && peer.id === exceptId) continue;
      sessionSend(peer, msg);
    }
  }

  function peerView(client, host) {
    return {
      id: client.id,
      name: client.name,
      nameColor: client.nameColor,
      mic: client.mic,
      sharing: { ...client.sharing },
      mediaId: client.mediaId || null,
      proto: client.proto || null,
      owner: host.ownerId === client.id
    };
  }

  function sendRoomState(host, client) {
    const peers = [...host.peers.values()].filter((p) => p.id !== client.id).map((p) => peerView(p, host));
    sessionSend(client, {
      type: 'room-state',
      room: { handle: host.handle, name: host.name, visibility: 'private', createdAt: host.createdAt },
      selfId: client.id,
      selfName: client.name,
      selfColor: client.nameColor,
      ownerId: host.ownerId,
      peers,
      messages: host.messages.slice(-MAX_CHAT_HISTORY)
    });
  }

  function sendHostJoinError(host, client, handle, reason, message) {
    sessionSend(client, { type: 'join-error', room: handle, reason, message });
  }

  function hostRegister(host, client, msg) {
    if (typeof msg.mediaId === 'string' && /^[a-zA-Z0-9-]{8,64}$/.test(msg.mediaId)) {
      client.mediaId = msg.mediaId;
    }
    if (typeof msg.proto === 'string') client.proto = cleanLine(msg.proto, 24) || null;
    const name = cleanLine(msg.name, MAX_NAME_LENGTH);
    if (!name) {
      sessionSend(client, { type: 'register-error', retryable: true, message: 'Escolha um nome para entrar.' });
      return;
    }
    if (client.joined) {
      const duplicate = [...host.peers.values()].some(
        (p) => p.id !== client.id && p.name.toLowerCase() === name.toLowerCase()
      );
      if (duplicate) {
        sessionSend(client, { type: 'register-error', retryable: true, message: 'Já tem alguém com esse nome na sala.' });
        return;
      }
      const renamed = name !== client.name;
      client.name = name;
      if (!client.nameColor) client.nameColor = colorForId(client.id);
      if (renamed) {
        broadcast(host, { type: 'peer-renamed', id: client.id, name: client.name, nameColor: client.nameColor });
      }
    } else {
      client.name = name;
      if (!client.nameColor) client.nameColor = colorForId(client.id);
    }
    sessionSend(client, {
      type: 'registered',
      id: client.id,
      name: client.name,
      nameColor: client.nameColor,
      account: null,
      guestToken: null
    });
  }

  function hostJoin(host, client, msg) {
    if (!client.name) {
      sessionSend(client, { type: 'register-error', retryable: true, message: 'Escolha um nome antes de entrar na sala.' });
      return;
    }
    const inputHandle = normalizeHandleInput(msg.room);
    const key = normHandle(inputHandle);
    const code = key.replace(/^\/+|\/+$/g, '');
    const matchesRoom = key === host.key || (/^\d{6}$/.test(code) && code === String(host.handle).slice(-6).toLowerCase());
    if (!matchesRoom) {
      sendHostJoinError(host, client, inputHandle, 'not-found', 'Sala não encontrada ou já foi encerrada.');
      return;
    }
    if (client.joined) {
      sendRoomState(host, client);
      return;
    }
    if (host.peers.size >= MAX_PEERS_PER_ROOM) {
      sendHostJoinError(host, client, host.handle, 'full', 'A sala está cheia. Tente novamente mais tarde.');
      return;
    }
    const sameName = [...host.peers.values()].find(
      (p) => p.id !== client.id && p.name.toLowerCase() === client.name.toLowerCase()
    );
    if (sameName) {
      // sessão MQTT fantasma (aba fechada sem bye, sem heartbeat há >25s)
      // não pode bloquear o rejoin nem receber as ofertas no lugar do vivo
      const ghost = typeof sameName.sendFn === 'function' && Date.now() - (sameName.lastSeen || 0) > 25000;
      if (ghost) closeSession(host, sameName);
      else {
        sendHostJoinError(host, client, host.handle, 'name-taken', 'Já tem alguém com esse nome na sala. Escolha outro.');
        return;
      }
    }

    client.mic = false;
    client.sharing = emptySharing();
    client.chatTimes = [];
    client.refreshAt = 0;
    client.joined = true;
    host.peers.set(client.id, client);

    const ownerKeyOk = typeof msg.ownerKey === 'string' && msg.ownerKey.length > 0 && safeEqual(msg.ownerKey, host.ownerKey);
    let ownerChanged = false;
    if (ownerKeyOk) {
      if (host.ownerId !== client.id) {
        host.ownerId = client.id;
        ownerChanged = true;
      }
    } else if (!host.ownerId || !host.peers.has(host.ownerId)) {
      host.ownerId = client.id;
      ownerChanged = true;
    }

    broadcast(host, {
      type: 'peer-joined',
      id: client.id,
      name: client.name,
      nameColor: client.nameColor,
      mic: client.mic,
      sharing: { ...client.sharing },
      mediaId: client.mediaId || null,
      proto: client.proto || null,
      owner: host.ownerId === client.id
    }, client.id);

    sendRoomState(host, client);

    if (ownerChanged && host.peers.size > 1) {
      broadcast(host, { type: 'room-owner', ownerId: host.ownerId }, client.id);
    }
  }

  function leaveHostRoom(host, client) {
    if (!client.joined) return;
    client.joined = false;
    client.mic = false;
    client.sharing = emptySharing();
    client.chatTimes = [];
    if (host.peers.get(client.id) === client) host.peers.delete(client.id);
    if (host.peers.size === 0) {
      host.ownerId = null;
      return;
    }
    broadcast(host, { type: 'peer-left', id: client.id });
    if (host.ownerId === client.id) {
      const next = host.peers.values().next().value;
      host.ownerId = next ? next.id : null;
      if (next) broadcast(host, { type: 'room-owner', ownerId: host.ownerId });
    }
  }

  function hostSharing(host, client, msg) {
    if (!client.joined) return;
    const screen = Boolean(msg.screen);
    const camera = Boolean(msg.camera);
    client.sharing = { sharing: screen || camera, screen, camera };
    broadcast(host, { type: 'peer-sharing', id: client.id, ...client.sharing }, client.id);
  }

  function hostMic(host, client, msg) {
    if (!client.joined) return;
    client.mic = Boolean(msg.mic);
    broadcast(host, { type: 'peer-mic', id: client.id, mic: client.mic }, client.id);
  }

  function hostChat(host, client, msg) {
    if (!client.joined) return;
    const now = Date.now();
    client.chatTimes = client.chatTimes.filter((t) => now - t < MESSAGE_WINDOW_MS);
    if (client.chatTimes.length >= MESSAGE_WINDOW_MAX) {
      sessionSend(client, { type: 'chat-blocked', message: 'Calma lá! Espere alguns segundos antes de mandar mais mensagens.' });
      return;
    }
    const text = cleanMultiline(msg.text, MAX_CHAT_LENGTH);
    if (!text) return;
    client.chatTimes.push(now);
    const message = {
      id: uuid(),
      from: client.id,
      name: client.name,
      nameColor: client.nameColor,
      text,
      ts: now
    };
    host.messages.push(message);
    if (host.messages.length > MAX_CHAT_HISTORY) host.messages.splice(0, host.messages.length - MAX_CHAT_HISTORY);
    broadcast(host, { type: 'chat-message', ...message });
  }

  function hostSignal(host, client, msg) {
    if (!client.joined) return;
    const to = typeof msg.to === 'string' ? msg.to : '';
    const target = host.peers.get(to);
    if (!target || target === client) return;
    const data = msg.data;
    if (!data || typeof data !== 'object' || Array.isArray(data)) return;
    if (data.kind !== 'description' && data.kind !== 'candidate' && data.kind !== 'candidates' && data.kind !== 'restart-request' && data.kind !== 'diag') return;
    sessionSend(target, { type: 'signal', from: client.id, data });
  }

  function hostViewQuality(host, client, msg) {
    if (!client.joined) return;
    const to = typeof msg.to === 'string' ? msg.to : '';
    const target = host.peers.get(to);
    if (!target || target === client) return;
    const media = msg.media === 'screen' || msg.media === 'camera' ? msg.media : '';
    if (!media) return;
    const height = Number(msg.height);
    if (!Number.isFinite(height) || height < 1 || height > 4320) return;
    sessionSend(target, { type: 'view-quality', from: client.id, media, height: Math.round(height) });
  }

  function hostRefreshConns(host, client) {
    if (!client.joined) return;
    const now = Date.now();
    if (client.refreshAt && now - client.refreshAt < 1000) return;
    client.refreshAt = now;
    broadcast(host, { type: 'refresh-conns', from: client.id }, client.id);
  }

  function handleHostMessage(host, client, msg) {
    if (!host || host.destroyed || !client || client.closed) return;
    client.lastSeen = Date.now();
    if (msg.type === 'ping') return;
    if (msg.type === 'peek') {
      if (client.joined) return;
      sessionSend(client, {
        type: 'room-info',
        room: { handle: host.handle, name: host.name, visibility: 'private', createdAt: host.createdAt },
        people: host.peers.size
      });
      return;
    }
    switch (msg.type) {
      case 'register':
        hostRegister(host, client, msg);
        break;
      case 'join':
        hostJoin(host, client, msg);
        break;
      case 'leave':
        leaveHostRoom(host, client);
        break;
      case 'sharing':
        hostSharing(host, client, msg);
        break;
      case 'mic':
        hostMic(host, client, msg);
        break;
      case 'chat':
        hostChat(host, client, msg);
        break;
      case 'signal':
        hostSignal(host, client, msg);
        break;
      case 'view-quality':
        hostViewQuality(host, client, msg);
        break;
      case 'refresh-conns':
        hostRefreshConns(host, client);
        break;
      default:
        break;
    }
  }

  function roomInfo(host) {
    return {
      handle: host.handle,
      name: host.name,
      visibility: 'private',
      people: host.peers.size,
      createdAt: host.createdAt
    };
  }

  function destroyHost(host) {
    if (!host || host.destroyed) return;
    host.destroyed = true;
    for (const s of [...host.sessions.values()]) {
      s.closed = true;
      try { if (s.conn && s.conn.open) s.conn.close(); } catch { /* ignore */ }
    }
    host.sessions.clear();
    host.peers.clear();
    try { host.roomPeer?.destroy(); } catch { /* ignore */ }
    try { host.codePeer?.destroy(); } catch { /* ignore */ }
    try {
      if (host.mqttBus && host.mqttTopics) {
        host.mqttBus.publish(host.mqttTopics.presence, { id: uuid(), from: 'host', msg: { type: 'host-gone' } }, { retain: true, qos: 1 });
      }
      host.mqttBus?.close();
    } catch { /* ignore */ }
    if (activeHost === host) activeHost = null;
  }

  async function tryStartHost(handle, ownerKey) {
    const config = readRoomConfig(handle) || {};
    const name = cleanLine(config.name || '', MAX_ROOM_NAME_LENGTH) || defaultRoomName(handle);
    const host = {
      handle,
      key: normHandle(handle),
      name,
      visibility: 'private',
      ownerKey,
      ownerId: null,
      createdAt: Number(config.createdAt) || Date.now(),
      peers: new Map(),
      sessions: new Map(),
      messages: [],
      roomPeer: null,
      codePeer: null,
      mqttBus: null,
      mqttTopics: null,
      mqttSessions: new Map(),
      destroyed: false
    };

    // Transporte reserva MQTT sobe já, em paralelo: se o PeerJS Cloud
    // falhar nesta rede, a sala funciona pelo MQTT do mesmo jeito.
    const mqttReady = startMqttHost(host).catch(() => false);

    let roomPeer = null;
    let peerErr = null;
    try {
      roomPeer = await createServerPeer(roomPeerId(handle), 6, 450);
    } catch (err) {
      peerErr = err;
    }

    if (!roomPeer) {
      if (peerErr && peerErr.type === 'unavailable-id') {
        // outra aba já está hospedando esta sala: entra como convidado
        try { host.mqttBus?.close(); } catch { /* ignore */ }
        return null;
      }
      const mqttOk = await Promise.race([
        mqttReady,
        new Promise((r) => setTimeout(() => r(false), 12000))
      ]);
      if (!mqttOk) {
        try { host.mqttBus?.close(); } catch { /* ignore */ }
        throw peerErr || Object.assign(new Error('Não foi possível conectar.'), { code: 'network' });
      }
      console.warn('[cosmic live] PeerJS falhou, sala só no MQTT:', peerErr && (peerErr.type || peerErr.message));
    }

    host.roomPeer = roomPeer;
    activeHost = host;
    if (roomPeer) {
      roomPeer.on('connection', (conn) => acceptPeerConnection(host, conn));
      startCodePeer(host);
    }
    window.addEventListener('pagehide', () => destroyHost(host), { once: true });
    return host;
  }

  /* Transporte reserva MQTT (host) */
  async function startMqttHost(host) {
    if (!window.CosmicMqtt) return false;
    const key = await window.CosmicMqtt.topicKey(host.handle);
    const base = 'cosmic-live/v1/' + key;
    const topics = {
      toHost: base + '/host',
      presence: base + '/presence',
      guest: (clientId) => base + '/guest/' + clientId,
      code: 'cosmic-live/v1/code/' + String(host.handle).slice(-6)
    };
    host.mqttTopics = topics;
    const bus = new window.CosmicMqtt.Bus('host');
    host.mqttBus = bus;

    const publishPresence = () => {
      bus.publish(topics.presence, {
        id: uuid(), from: 'host',
        msg: { type: 'host-presence', handle: host.handle, name: host.name, people: host.peers.size }
      }, { retain: true, qos: 1 });
    };

    bus.on(topics.toHost, (env) => {
      if (host.destroyed || !env || !env.from || !env.msg) return;
      const clientId = String(env.from).slice(0, 64);
      let session = host.mqttSessions.get(clientId);
      if (!session || session.closed) {
        session = newClientSession(host, null, false, null);
        session.sendFn = (msg) => bus.publish(topics.guest(clientId), { id: uuid(), from: 'host', msg });
        host.mqttSessions.set(clientId, session);
        // sessão que nunca entra (peek) expira sozinha
        session._expire = setTimeout(() => {
          if (!session.joined) {
            host.mqttSessions.delete(clientId);
            closeSession(host, session);
          }
        }, 90000);
      }
      if (env.msg.type === 'bye') {
        host.mqttSessions.delete(clientId);
        closeSession(host, session);
        return;
      }
      handleHostMessage(host, session, env.msg);
    });

    bus.on(topics.code, (env) => {
      if (host.destroyed || !env || env.msg?.type !== 'code-lookup' || !env.reply) return;
      bus.publish(String(env.reply).slice(0, 200), {
        id: uuid(), from: 'host',
        msg: { type: 'code-info', handle: host.handle, name: host.name }
      });
    });

    const ok = await bus.waitUp(12000);
    if (ok) {
      publishPresence();
      host._presenceTimer = setInterval(() => {
        if (host.destroyed) return;
        publishPresence();
        // sessão MQTT que entrou e sumiu (sem heartbeat há >75s) expira:
        // antes ficava fantasma na sala recebendo ofertas pra tópico morto
        const now = Date.now();
        for (const [cid, sess] of [...host.mqttSessions]) {
          if (sess.joined && now - (sess.lastSeen || 0) > 75000) {
            host.mqttSessions.delete(cid);
            closeSession(host, sess);
          }
        }
      }, 30000);
    }
    return ok;
  }

  /* ------------------------------------------------------------------ */
  /* Sockets estilo WebSocket (usados pelo watch.js como state.ws)       */
  /* ------------------------------------------------------------------ */

  class FakeSocket {
    constructor() {
      this.readyState = 0;
      this.onopen = null;
      this.onmessage = null;
      this.onclose = null;
      this.onerror = null;
      this._ended = false;
    }
    _doOpen() {
      if (this._ended) return;
      this.readyState = 1;
      try {
        if (typeof this.onopen === 'function') this.onopen({});
      } catch (err) {
        console.error('[cosmic live] socket open', err);
      }
    }
    _deliver(msg) {
      if (this.readyState !== 1) return;
      try {
        if (typeof this.onmessage === 'function') this.onmessage({ data: JSON.stringify(msg) });
      } catch (err) {
        console.error('[cosmic live] socket message', err);
      }
    }
    _finish() {
      if (this._ended) return;
      this._ended = true;
      this.readyState = 3;
      try { this._cleanup?.(); } catch { /* ignore */ }
      try {
        if (typeof this.onclose === 'function') this.onclose({});
      } catch { /* ignore */ }
    }
    close() {
      this._finish();
    }
    _fail() {
      this._finish();
    }
  }

  class LocalSocket extends FakeSocket {
    constructor(host) {
      super();
      this._transport = 'local';
      this._host = host;
      this._session = newClientSession(host, null, true, (msg) => this._deliver(msg));
      setTimeout(() => this._doOpen(), 0);
    }
    send(data) {
      if (this.readyState !== 1 || !this._session) return;
      let msg;
      try { msg = JSON.parse(data); } catch { return; }
      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
      handleHostMessage(this._host, this._session, msg);
    }
    _cleanup() {
      const session = this._session;
      this._session = null;
      if (session) closeSession(this._host, session);
    }
  }

  class RemoteSocket extends FakeSocket {
    constructor(targetId) {
      super();
      this._transport = 'peerjs';
      this._target = targetId;
      this._conn = null;
      this._unregister = null;
      this._timer = null;
      setTimeout(() => { this._start(); }, 0);
    }
    async _start() {
      if (this._ended) return;
      let peer;
      try {
        peer = await ensureClientPeer();
      } catch {
        this._fail();
        return;
      }
      if (this._ended) return;

      this._timer = setTimeout(() => {
        if (this.readyState === 0) this._fail();
      }, 45000);
      this._unregister = markPending(this._target, () => {
        if (this.readyState === 0) this._fail();
      });

      let conn;
      try {
        conn = peer.connect(this._target, { reliable: true });
      } catch {
        this._fail();
        return;
      }
      this._conn = conn;

      conn.on('open', () => {
        if (this._ended) {
          try { conn.close(); } catch { /* ignore */ }
          return;
        }
        if (this._timer) {
          clearTimeout(this._timer);
          this._timer = null;
        }
        if (this._unregister) {
          this._unregister();
          this._unregister = null;
        }
        this._doOpen();
      });
      conn.on('data', (data) => {
        if (this.readyState !== 1) return;
        const msg = normalizeData(data);
        if (msg && typeof msg === 'object') this._deliver(msg);
      });
      conn.on('close', () => this._fail());
      conn.on('error', () => this._fail());
    }
    send(data) {
      if (this.readyState !== 1 || !this._conn) return;
      let msg;
      try { msg = JSON.parse(data); } catch { return; }
      if (!msg || typeof msg !== 'object') return;
      try {
        this._conn.send(msg);
      } catch {
        this._fail();
      }
    }
    _cleanup() {
      if (this._timer) {
        clearTimeout(this._timer);
        this._timer = null;
      }
      if (this._unregister) {
        this._unregister();
        this._unregister = null;
      }
      const conn = this._conn;
      this._conn = null;
      if (conn) {
        try { conn.removeAllListeners?.(); } catch { /* ignore */ }
        try { conn.close(); } catch { /* ignore */ }
      }
    }
  }

  const transportChoice = new Map(); // handle -> 'peerjs' | 'mqtt'
  const socketAttempts = new Map();

  class MqttSocket extends FakeSocket {
    constructor(handle) {
      super();
      this._transport = 'mqtt';
      this._preOpen = [];
      this._handle = handle;
      this._clientId = uuid();
      this._bus = null;
      this._topics = null;
      setTimeout(() => { this._start(); }, 0);
    }
    async _start() {
      if (this._ended || !window.CosmicMqtt) { this._fail(); return; }
      const key = await window.CosmicMqtt.topicKey(this._handle);
      const base = 'cosmic-live/v1/' + key;
      this._topics = { toHost: base + '/host', mine: base + '/guest/' + this._clientId };
      const bus = new window.CosmicMqtt.Bus('guest');
      this._bus = bus;
      bus.on(this._topics.mine, (env) => {
        if (!env || !env.msg) return;
        // antes: mensagem pré-open era descartada (e envenenava o dedup)
        if (this.readyState !== 1) {
          if (this._preOpen.length < 100) this._preOpen.push(env.msg);
          return;
        }
        this._deliver(env.msg);
      });
      const ok = await bus.waitUp(15000);
      if (this._ended) return;
      if (!ok) { this._fail(); return; }
      this._doOpen();
      const queued = this._preOpen.splice(0);
      for (const msg of queued) this._deliver(msg);
    }
    send(data) {
      if (this.readyState !== 1 || !this._bus) return;
      let msg;
      try { msg = JSON.parse(data); } catch { return; }
      if (!msg || typeof msg !== 'object') return;
      this._bus.publish(this._topics.toHost, { id: uuid(), from: this._clientId, msg });
    }
    _cleanup() {
      try {
        if (this._bus && this._topics) {
          this._bus.publish(this._topics.toHost, { id: uuid(), from: this._clientId, msg: { type: 'bye' } });
        }
      } catch { /* ignore */ }
      try { this._bus?.close(); } catch { /* ignore */ }
      this._bus = null;
    }
  }

  function createSocket(handle) {
    const key = normHandle(handle);
    if (activeHost && !activeHost.destroyed && activeHost.key === key) {
      return new LocalSocket(activeHost);
    }
    // alterna transporte a cada reconexão: se um caiu, o outro assume
    const attempt = (socketAttempts.get(key) || 0) + 1;
    socketAttempts.set(key, attempt);
    const first = transportChoice.get(key) || 'mqtt';
    const useMqtt = attempt % 2 === 1 ? first === 'mqtt' : first !== 'mqtt';
    if (useMqtt && window.CosmicMqtt) return new MqttSocket(handle);
    return new RemoteSocket(roomPeerId(key));
  }

  /* ------------------------------------------------------------------ */
  /* Descoberta: peek da sala e resolução de código de 6 dígitos          */
  /* ------------------------------------------------------------------ */

  function requestPeer(target, request, accept, timeoutMs) {
    return ensureClientPeer().then((peer) => new Promise((resolve, reject) => {
      let settled = false;
      let conn = null;
      let unregister = null;

      const finish = (fn, arg) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (unregister) {
          unregister();
          unregister = null;
        }
        if (conn) {
          try { conn.removeAllListeners?.(); } catch { /* ignore */ }
          try { conn.close(); } catch { /* ignore */ }
        }
        fn(arg);
      };

      const timer = setTimeout(() => {
        finish(reject, Object.assign(new Error('Tempo esgotado conectando ao PeerJS.'), { code: 'timeout' }));
      }, timeoutMs || 30000);

      unregister = markPending(target, (err) => finish(reject, err));

      try {
        conn = peer.connect(target, { reliable: true });
      } catch (err) {
        finish(reject, normalizeError(err, 'network'));
        return;
      }

      conn.on('open', () => {
        try {
          conn.send(request);
        } catch (err) {
          finish(reject, normalizeError(err, 'network'));
        }
      });
      conn.on('data', (data) => {
        const msg = normalizeData(data);
        if (!msg || typeof msg !== 'object') return;
        if (accept(msg)) {
          finish(resolve, msg);
          return;
        }
        if (msg.type === 'room-error' || msg.type === 'error') {
          finish(reject, Object.assign(new Error(msg.message || 'Sala não encontrada.'), { code: msg.reason === 'not-found' ? 'not-found' : 'remote' }));
        }
      });
      conn.on('close', () => {
        if (!settled) finish(reject, Object.assign(new Error('Conexão fechada.'), { code: 'not-found' }));
      });
      conn.on('error', (err) => {
        if (!settled) finish(reject, normalizeError(err, 'network'));
      });
    }));
  }

  async function peekRoom(handle) {
    let msg;
    try {
      msg = await requestPeer(roomPeerId(handle), { type: 'peek' }, (m) => m.type === 'room-info', 30000);
    } catch (err) {
      if (err && (err.code === 'not-found' || err.type === 'peer-unavailable')) {
        throw Object.assign(new Error('Sala não encontrada'), { code: 'not-found' });
      }
      throw err;
    }
    const room = msg.room && typeof msg.room === 'object' ? msg.room : {};
    return {
      handle: room.handle || handle,
      name: room.name || defaultRoomName(handle),
      visibility: 'private',
      people: Number(msg.people) || 0,
      createdAt: Number(room.createdAt) || Date.now()
    };
  }

  async function resolveCode(code) {
    const clean = String(code || '').trim();
    if (!/^\d{6}$/.test(clean)) {
      throw Object.assign(new Error('Código inválido'), { code: 'invalid' });
    }
    let msg;
    try {
      msg = await requestPeer(codePeerId(clean), { type: 'code-lookup' }, (m) => m.type === 'code-info', 30000);
    } catch (err) {
      if (err && (err.code === 'not-found' || err.type === 'peer-unavailable')) {
        throw Object.assign(new Error('Sala não encontrada'), { code: 'not-found' });
      }
      throw err;
    }
    if (!msg || !msg.handle) {
      throw Object.assign(new Error('Sala não encontrada'), { code: 'not-found' });
    }
    return String(msg.handle);
  }

  async function mqttRequest(handle, requestMsg, acceptType, timeoutMs) {
    if (!window.CosmicMqtt) throw Object.assign(new Error('MQTT indisponível'), { code: 'network' });
    const key = await window.CosmicMqtt.topicKey(handle);
    const base = 'cosmic-live/v1/' + key;
    const clientId = uuid();
    const mine = base + '/guest/' + clientId;
    const bus = new window.CosmicMqtt.Bus('peek');
    try {
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(Object.assign(new Error('Tempo esgotado no MQTT.'), { code: 'timeout' })), timeoutMs || 14000);
        bus.on(mine, (env) => {
          if (!env || !env.msg) return;
          if (env.msg.type === acceptType) { clearTimeout(timer); resolve(env.msg); }
          else if (env.msg.type === 'room-error' || env.msg.type === 'error') {
            clearTimeout(timer);
            reject(Object.assign(new Error(env.msg.message || 'Sala não encontrada.'), { code: 'not-found' }));
          }
        });
        bus.waitUp(12000).then((ok) => {
          if (!ok) { clearTimeout(timer); reject(Object.assign(new Error('MQTT não conectou.'), { code: 'network' })); return; }
          // repete o pedido: host pode estar subindo agora
          let tries = 0;
          const sendReq = () => {
            bus.publish(base + '/host', { id: uuid(), from: clientId, msg: requestMsg });
            tries += 1;
            if (tries < 4) setTimeout(sendReq, 2500);
          };
          sendReq();
        });
      });
    } finally {
      try { bus.publish(base + '/host', { id: uuid(), from: clientId, msg: { type: 'bye' } }); } catch { /* ignore */ }
      setTimeout(() => { try { bus.close(); } catch { /* ignore */ } }, 300);
    }
  }

  async function peekRoomMqtt(handle) {
    const msg = await mqttRequest(handle, { type: 'peek' }, 'room-info', 14000);
    const room = msg.room && typeof msg.room === 'object' ? msg.room : {};
    return {
      handle: room.handle || handle,
      name: room.name || defaultRoomName(handle),
      visibility: 'private',
      people: Number(msg.people) || 0,
      createdAt: Number(room.createdAt) || Date.now()
    };
  }

  async function resolveCodeMqtt(code) {
    if (!window.CosmicMqtt) throw Object.assign(new Error('MQTT indisponível'), { code: 'network' });
    const clientId = uuid();
    const mine = 'cosmic-live/v1/code-reply/' + clientId;
    const bus = new window.CosmicMqtt.Bus('code');
    try {
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(Object.assign(new Error('Tempo esgotado no MQTT.'), { code: 'timeout' })), 14000);
        bus.on(mine, (env) => {
          if (env && env.msg && env.msg.type === 'code-info' && env.msg.handle) {
            clearTimeout(timer);
            resolve(String(env.msg.handle));
          }
        });
        bus.waitUp(12000).then((ok) => {
          if (!ok) { clearTimeout(timer); reject(Object.assign(new Error('MQTT não conectou.'), { code: 'network' })); return; }
          let tries = 0;
          const sendReq = () => {
            bus.publish('cosmic-live/v1/code/' + code, { id: uuid(), from: clientId, reply: mine, msg: { type: 'code-lookup' } });
            tries += 1;
            if (tries < 4) setTimeout(sendReq, 2500);
          };
          sendReq();
        });
      });
    } finally {
      setTimeout(() => { try { bus.close(); } catch { /* ignore */ } }, 300);
    }
  }

  function raceTransports(peerFn, mqttFn) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let failures = 0;
      let lastErr = null;
      const win = (transport) => (value) => {
        if (settled) return;
        settled = true;
        resolve({ value, transport });
      };
      const fail = (err) => {
        failures += 1;
        lastErr = err;
        if (!settled && failures >= 2) { settled = true; reject(lastErr); }
      };
      Promise.resolve().then(peerFn).then(win('peerjs'), fail);
      Promise.resolve().then(mqttFn).then(win('mqtt'), fail);
    });
  }

  async function prepareRoom(inputHandle) {
    let handle = String(inputHandle || '').trim();
    if (/^\d{6}$/.test(handle)) {
      const r = await raceTransports(() => resolveCode(handle), () => resolveCodeMqtt(handle));
      handle = r.value;
    }
    handle = normalizeHandleInput(handle);
    if (!handle) {
      throw Object.assign(new Error('Link inválido'), { code: 'invalid' });
    }
    const key = normHandle(handle);
    const ownerKey = readOwnerKey(key);
    if (ownerKey) {
      const host = await tryStartHost(handle, ownerKey);
      if (host) return roomInfo(host);
    }
    const r = await raceTransports(() => peekRoom(handle), () => peekRoomMqtt(handle));
    transportChoice.set(key, r.transport);
    return r.value;
  }

  window.CosmicPeer = {
    iceServers,
    prepareRoom,
    createSocket,
    resolveCode,
    // exposto só para depuração/testes
    _debug: {
      normHandle,
      roomPeerId,
      codePeerId,
      get activeHost() { return activeHost; }
    }
  };
})();
