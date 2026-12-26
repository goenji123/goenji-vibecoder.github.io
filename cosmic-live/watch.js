// cosmic live — lógica da sala: sinalização WS, WebRTC mesh, chat.

const $ = (id) => document.getElementById(id);

// Modo estático (GitHub Pages): o HTML carrega config.js + PeerJS antes deste
// módulo; a sala e a sinalização passam pelo PeerJS Cloud em vez do WebSocket
// do servidor próprio. No servidor normal nada muda.
const IS_STATIC = typeof window !== 'undefined' && Boolean(window.COSMIC_STATIC);

const screens = {
  loading: $('loading-screen'),
  error: $('error-screen'),
  gate: $('gate-screen'),
  app: $('app')
};

const MAX_CHAT_MESSAGES = 200;
const chatEmptyEl = $('chat-empty');

// Versão do protocolo de mídia: vai no register e volta no peerView; se
// alguém estiver com aba antiga (cache), o outro lado avisa em vez de
// ficar no spinner sem explicação.
const PROTO = 'tela4';
// Caixa de entrada direta de mídia (media-signal.js): mediaId estável
// nesta página, sobrevive a reconexões da sala.
const MY_MEDIA_ID = (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function')
  ? crypto.randomUUID()
  : `m-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
let mediaChannel = null;
let mediaChannelHandle = '';
const pendingMediaSignals = []; // [fromMediaId, data] sem peer conhecido ainda
const peerDiag = new Map(); // peerId -> último diag reportado por ele
let protoWarned = false;

const state = {
  handle: '',
  room: null,
  selfId: null,
  selfName: '',
  selfColor: '#c4b5fd',
  ownerId: null,
  ownerKey: null,
  peers: new Map(),
  messages: [],
  ws: null,
  joined: false,
  manualLeave: false,
  reconnectTimer: null,
  reconnectAttempts: 0,
  iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
  iceHasTurn: false,
  desiredName: '',
  connecting: false
};

const local = {
  screen: { active: false, stream: null },
  camera: { active: false, stream: null },
  mic: { active: false, stream: null }
};

/* Qualidade da transmissão (como no Go Live): resolução, taxa de quadros,
   bitrate, perfil do conteúdo e controle inteligente de qualidade. */

const QUALITY_STORAGE = {
  resolution: 'cosmic:shareResolution',
  fps: 'cosmic:shareFps',
  bitrate: 'cosmic:shareBitrate',
  profile: 'cosmic:shareProfile',
  smartQuality: 'cosmic:smartQuality',
  forceRelay: 'cosmic:forceRelay'
};

// Mesmas opções do Go Live — incluindo as que lá são pagas (2K, 4K, 120/240 fps,
// 16/32 Mbps e conexão sem limite), liberadas aqui de graça.
const RESOLUTION_OPTIONS = [
  { value: '576p', label: '576p', width: 1024, height: 576 },
  { value: '720p', label: '720p', width: 1280, height: 720 },
  { value: '1080p', label: 'Full HD (1080p)', width: 1920, height: 1080 },
  { value: '1440p', label: '2K (1440p)', width: 2560, height: 1440 },
  { value: '2160p', label: '4K (2160p)', width: 3840, height: 2160 }
];
const FPS_OPTIONS = [15, 24, 30, 60, 120, 240];
const BITRATE_OPTIONS = [
  { value: 'low', kbps: 700, label: 'Bitrate baixo (~700 kbps)' },
  { value: 'medium', kbps: 2000, label: 'Bitrate médio (~2 Mbps)' },
  { value: 'high', kbps: 6000, label: 'Bitrate alto (~6 Mbps)' },
  { value: 'ultra', kbps: 8000, label: 'Bitrate ultra (~8 Mbps)' },
  { value: 'maximo', kbps: 16000, label: 'Bitrate máximo (~16 Mbps)' },
  { value: 'extremo', kbps: 32000, label: 'Bitrate extremo (~32 Mbps)' }
];
const PROFILE_OPTIONS = [
  { value: 'text', label: 'Texto / código', hint: 'prioriza nitidez' },
  { value: 'balanced', label: 'Equilibrado', hint: 'nitidez e fluidez' },
  { value: 'motion', label: 'Vídeo / jogo', hint: 'prioriza fluidez' }
];
const DEFAULT_QUALITY = {
  resolution: '1080p',
  fps: 30,
  bitrate: 'high',
  profile: 'balanced',
  smartQuality: true,
  forceRelay: false
};

function readStoredQuality(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStoredQuality(key, value) {
  try {
    localStorage.setItem(key, String(value));
  } catch { /* ignore */ }
}

function loadQuality() {
  const res = readStoredQuality(QUALITY_STORAGE.resolution);
  const rawFps = Number(readStoredQuality(QUALITY_STORAGE.fps));
  const bit = readStoredQuality(QUALITY_STORAGE.bitrate);
  const prof = readStoredQuality(QUALITY_STORAGE.profile);
  const smart = readStoredQuality(QUALITY_STORAGE.smartQuality);
  return {
    resolution: RESOLUTION_OPTIONS.some((o) => o.value === res) ? res : DEFAULT_QUALITY.resolution,
    fps: FPS_OPTIONS.includes(rawFps) ? rawFps : DEFAULT_QUALITY.fps,
    bitrate: BITRATE_OPTIONS.some((o) => o.value === bit) ? bit : DEFAULT_QUALITY.bitrate,
    profile: PROFILE_OPTIONS.some((o) => o.value === prof) ? prof : DEFAULT_QUALITY.profile,
    smartQuality: smart === null ? DEFAULT_QUALITY.smartQuality : smart !== '0',
    forceRelay: readStoredQuality(QUALITY_STORAGE.forceRelay) === '1'
  };
}

const quality = loadQuality();
/** caps por espectador recebidos pelo controle inteligente: `${peerId}|${media}` → {height} */
const viewCaps = new Map();
const trackFpsApplied = new WeakMap();
const trackResApplied = new WeakMap();

/** @type {Map<string, {pc: RTCPeerConnection, peerId: string, media: string, pending: any[]}>} */
const outConns = new Map();
/** @type {Map<string, {pc: RTCPeerConnection, peerId: string, media: string, pending: any[]}>} */
const inConns = new Map();
/** @type {Map<string, {root: HTMLElement, video: HTMLVideoElement, placeholder: HTMLElement, nameEl: HTMLElement, kindEl: HTMLElement, peerId: string, media: string}>} */
const tiles = new Map();
/** @type {Map<string, HTMLAudioElement>} */
const audioEls = new Map();

const ICONS = {
  crown:
    '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M3 7.5 7.2 11 12 4.8 16.8 11 21 7.5l-1.6 10.2a1.2 1.2 0 0 1-1.2 1H5.8a1.2 1.2 0 0 1-1.2-1L3 7.5Z"/></svg>',
  screen:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.5" y="4" width="19" height="13" rx="2"/><path d="M8 21h8M12 17v4"/></svg>',
  camera:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.5" y="6.5" width="13" height="11" rx="2"/><path d="m15.5 10.5 6-3.5v10l-6-3.5"/></svg>',
  micOn:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="2.5" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21M8.5 21h7"/></svg>',
  micOff:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 9v1.5a3 3 0 0 0 5.2 2M15 10V5.5a3 3 0 0 0-5.6-1.5M5.5 11a6.5 6.5 0 0 0 10.4 5.2M18.5 11A6.5 6.5 0 0 1 17 15M12 17.5V21M8.5 21h7M4 4l16 16"/></svg>'
};

const KIND_LABEL = { screen: 'Tela', camera: 'Câmera' };

/* ------------------------------------------------------------------ */
/* UI básica                                                           */
/* ------------------------------------------------------------------ */

function showScreen(name) {
  for (const key of Object.keys(screens)) screens[key].hidden = key !== name;
}

let toastTimer = null;
function toast(message) {
  const el = $('toast');
  if (!el) return;
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3200);
}

function formatTime(ts) {
  try {
    return new Date(ts).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

function initialOf(name) {
  const s = String(name || '?').trim();
  return s ? Array.from(s)[0].toUpperCase() : '?';
}

function showSoundBanner() {
  const b = $('sound-banner');
  if (b) b.hidden = false;
}

function resumeAllMedia(hideBanner = true) {
  const tryPlay = (el) => {
    const p = el.play?.();
    if (p && typeof p.catch === 'function') {
      p.catch((err) => {
        if (err && err.name === 'NotAllowedError') showSoundBanner();
      });
    }
  };
  for (const t of tiles.values()) tryPlay(t.video);
  for (const a of audioEls.values()) tryPlay(a);
  if (hideBanner) $('sound-banner').hidden = true;
}

$('sound-banner').addEventListener('click', () => resumeAllMedia(true));
// qualquer toque/clique é gesto: aproveita para destravar vídeo/áudio que o
// navegador tenha bloqueado (autoplay com som no celular)
document.addEventListener('pointerdown', () => resumeAllMedia(true), { passive: true });
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') resumeAllMedia(false);
});

function roomLabelVisibility(visibility) {
  return visibility === 'private' ? 'Privada' : 'Pública';
}

/* ------------------------------------------------------------------ */
/* Entrada na sala (gate)                                              */
/* ------------------------------------------------------------------ */

function setGateError(message) {
  const el = $('gate-error');
  el.textContent = message || '';
  el.hidden = !message;
}

function setGateBusy(busy) {
  $('gate-btn').disabled = busy || !$('gate-name').value.trim();
  $('gate-spinner').hidden = !busy;
  $('gate-btn-label').textContent = busy ? 'Entrando…' : 'Entrar na sala';
  $('gate-name').readOnly = busy;
}

function showGateError(message) {
  state.connecting = false;
  showScreen('gate');
  setGateBusy(false);
  setGateError(message);
  $('gate-name').focus();
  try {
    state.ws?.close();
  } catch { /* ignore */ }
  state.ws = null;
}

function showFatalError(title, text) {
  $('error-title').textContent = title;
  $('error-text').textContent = text;
  showScreen('error');
  document.title = `${title} — cosmic live`;
}

function staticHandleFromLocation() {
  try {
    const fromQuery = (new URLSearchParams(location.search).get('room') || '').trim();
    if (fromQuery) return fromQuery.slice(0, 80);
  } catch { /* ignore */ }
  const parts = location.pathname.split('/').filter(Boolean).map((p) => {
    try { return decodeURIComponent(p); } catch { return p; }
  });
  const i = parts.lastIndexOf('watch');
  if (i >= 0 && parts[i + 1]) return parts[i + 1].slice(0, 80);
  return parts.find((p) => /^priv-/i.test(p)) || '';
}

async function init() {
  const params = new URLSearchParams(location.search);
  let inputHandle = '';
  if (IS_STATIC) {
    inputHandle = staticHandleFromLocation();
  } else {
    const parts = location.pathname.split('/').filter(Boolean).map((p) => {
      try { return decodeURIComponent(p); } catch { return p; }
    });
    inputHandle = parts[1] || '';
  }
  if (!inputHandle) {
    showFatalError('Link incompleto', 'O endereço não aponta para nenhuma sala. Volte ao início e crie ou entre em uma sala.');
    return;
  }

  if (IS_STATIC) {
    if (!window.CosmicPeer) {
      showFatalError('Não foi possível carregar', 'O componente de conexão PeerJS não carregou. Verifique sua internet e recarregue a página.');
      return;
    }
    state.iceServers = window.CosmicPeer.iceServers();
    state.iceHasTurn = hasTurnServer(state.iceServers);
    syncQualityUi();
  } else {
    // ICE servers (STUN/TURN fornecidos pelo próprio servidor, se houver)
    fetch('/api/ice-servers')
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (data && Array.isArray(data.iceServers) && data.iceServers.length) {
          state.iceServers = data.iceServers;
          state.iceHasTurn = hasTurnServer(state.iceServers);
          syncQualityUi();
        }
      })
      .catch(() => {});
  }

  // Nome salvo de visitas anteriores
  try {
    const saved = sessionStorage.getItem('cosmic:name') || '';
    if (saved) $('gate-name').value = saved.slice(0, 24);
  } catch { /* ignore */ }

  $('gate-btn').disabled = !$('gate-name').value.trim();

  let info;
  if (IS_STATIC) {
    try {
      // PeerJS Cloud pode demorar/falhar na 1ª conexão: tenta até 3x
      // antes de mostrar erro (não desiste na primeira).
      let lastErr;
      for (let i = 0; i < 3 && !info; i++) {
        try {
          info = await window.CosmicPeer.prepareRoom(inputHandle);
        } catch (err) {
          lastErr = err;
          if (err && err.code === 'not-found') throw err;
          await new Promise((r) => setTimeout(r, 1500));
        }
      }
      if (!info) throw lastErr;
    } catch (err) {
      if (err && err.code === 'not-found') {
        showFatalError('Sala não encontrada', 'Essa sala não existe mais ou o link está incorreto. Confira com quem te convidou.');
      } else {
        const detail = err ? ` (${err.code || err.type || err.message || 'erro'})` : '';
        showFatalError('Não foi possível conectar', 'Verifique sua conexão e recarregue a página para tentar de novo.' + detail);
      }
      return;
    }
  } else {
    try {
      const res = await fetch(`/api/rooms/${encodeURIComponent(inputHandle)}`, { headers: { accept: 'application/json' } });
      if (res.status === 404) {
        showFatalError('Sala não encontrada', 'Essa sala não existe mais ou o link está incorreto. Confira com quem te convidou.');
        return;
      }
      if (!res.ok) throw new Error('http ' + res.status);
      info = await res.json();
    } catch {
      showFatalError('Não foi possível conectar', 'Verifique sua conexão e recarregue a página para tentar de novo.');
      return;
    }
  }

  state.handle = info.handle || inputHandle;
  state.room = info;

  try {
    const key = sessionStorage.getItem('cosmic:owner:' + state.handle.toLowerCase()) || '';
    if (key) state.ownerKey = key;
  } catch { /* ignore */ }

  document.title = `${info.name || state.handle} — cosmic live`;

  $('gate-title').textContent = `Entrar na sala ${info.name || ''}`.trim();
  $('gate-visibility').textContent = roomLabelVisibility(info.visibility);
  $('gate-visibility').className = 'badge ' + (info.visibility === 'private' ? 'badge-private' : 'badge-public');
  $('gate-people').textContent = `${info.people || 0} na sala`;

  const auto = params.get('auto') === '1';
  const name = $('gate-name').value.trim();

  if (auto && name) {
    startConnecting(name);
    return;
  }

  showScreen('gate');
  $('gate-name').focus();
}

$('gate-name').addEventListener('input', () => {
  setGateError('');
  $('gate-btn').disabled = state.connecting || !$('gate-name').value.trim();
});

$('gate-form').addEventListener('submit', (ev) => {
  ev.preventDefault();
  if (state.connecting) return;
  const name = $('gate-name').value.replace(/\s+/g, ' ').trim().slice(0, 24);
  if (!name) {
    setGateError('Escolha um nome para entrar.');
    return;
  }
  $('gate-name').value = name;
  startConnecting(name);
});

function startConnecting(name) {
  state.connecting = true;
  state.desiredName = name;
  state.manualLeave = false;
  state.joined = false;
  try { sessionStorage.setItem('cosmic:name', name); } catch { /* ignore */ }
  setGateError('');
  setGateBusy(true);
  showScreen('gate');
  connect();
}

/* ------------------------------------------------------------------ */
/* WebSocket                                                           */
/* ------------------------------------------------------------------ */

function wsUrl() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${location.host}/ws`;
}

function send(message) {
  const ws = state.ws;
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(message));
    return true;
  }
  return false;
}

const signalOutbox = []; // sinais que não saíram: retry por ~30s
let signalOutboxTimer = null;

function sendSignal(to, data) {
  // Caminho principal (tela4): direto pro tópico MQTT do peer, sem
  // repasse do host e sem depender do transporte da sala. Fallback:
  // repasse pelo host (transporte da sala), como antes.
  const peer = state.peers.get(to);
  const directOff = window.COSMIC_STATIC && window.COSMIC_STATIC.mediaSignal === 'host-relay';
  if (!directOff && mediaChannel && peer && peer.mediaId && mediaChannel.brokersUp() > 0) {
    if (mediaChannel.sendSignal(peer.mediaId, data) > 0) return true;
  }
  if (send({ type: 'signal', to, data })) return true;
  // nada saiu: enfileira em vez de perder (antes o retorno era ignorado)
  if (signalOutbox.length < 100) {
    signalOutbox.push({ to, data, ts: Date.now() });
    if (!signalOutboxTimer) {
      signalOutboxTimer = setInterval(() => {
        const now = Date.now();
        for (let i = signalOutbox.length - 1; i >= 0; i--) {
          const item = signalOutbox[i];
          if (now - item.ts > 30000) { signalOutbox.splice(i, 1); continue; }
          const p2 = state.peers.get(item.to);
          let ok = false;
          if (mediaChannel && p2 && p2.mediaId && mediaChannel.brokersUp() > 0) {
            ok = mediaChannel.sendSignal(p2.mediaId, item.data) > 0;
          }
          if (!ok) ok = send({ type: 'signal', to: item.to, data: item.data });
          if (ok) signalOutbox.splice(i, 1);
        }
        if (!signalOutbox.length) {
          clearInterval(signalOutboxTimer);
          signalOutboxTimer = null;
        }
      }, 2000);
    }
  }
  return false;
}

function sessionIdForMediaId(mediaId) {
  for (const p of state.peers.values()) if (p.mediaId === mediaId) return p.id;
  return null;
}

function onDirectSignal(fromMediaId, data) {
  if (!data || typeof data !== 'object') return;
  const from = sessionIdForMediaId(fromMediaId);
  if (!from) {
    // peer ainda não apareceu na lista (room-state a caminho): guarda
    if (pendingMediaSignals.length < 100) pendingMediaSignals.push([fromMediaId, data]);
    return;
  }
  if (!state.joined) {
    if (pendingSignals.length < 200) pendingSignals.push([from, data]);
    return;
  }
  queueSignal(from, data);
}

function onDirectAck(fromMediaId, data) {
  const from = sessionIdForMediaId(fromMediaId);
  if (!from || !data) return;
  const prev = peerDiag.get(from) || {};
  peerDiag.set(from, { ...prev, lastAck: `${data.stage || '?'} ${new Date().toLocaleTimeString('pt-BR')}` });
  renderParticipants();
}

function ensureMediaChannel() {
  if (!IS_STATIC || !window.CosmicMediaSignal || !state.handle) return;
  if (mediaChannel && mediaChannelHandle === state.handle) return;
  try { mediaChannel?.close(); } catch { /* ignore */ }
  mediaChannelHandle = state.handle;
  mediaChannel = window.CosmicMediaSignal.create({
    handle: state.handle,
    mediaId: MY_MEDIA_ID,
    onSignal: onDirectSignal,
    onAck: onDirectAck
  });
}

function drainPendingMediaSignals() {
  if (!pendingMediaSignals.length) return;
  const keep = [];
  for (const [fromMediaId, data] of pendingMediaSignals.splice(0)) {
    const from = sessionIdForMediaId(fromMediaId);
    if (from && state.joined) queueSignal(from, data);
    else if (from) pendingSignals.push([from, data]);
    else keep.push([fromMediaId, data]);
  }
  pendingMediaSignals.push(...keep.slice(-100));
}

function connect() {
  clearTimeout(state.reconnectTimer);
  ensureMediaChannel();
  // estado de sinalização de uma entrada anterior não pode envenenar a
  // próxima (epoch visto, órfãos e buffer pré-joined velhos)
  seenOfferEpochs.clear();
  orphanCandidates.clear();
  pendingSignals.length = 0;
  try {
    state.ws?.close();
  } catch { /* ignore */ }
  const ws = IS_STATIC && window.CosmicPeer
    ? window.CosmicPeer.createSocket(state.handle)
    : new WebSocket(wsUrl());
  state.ws = ws;
  let opened = false;

  ws.onopen = () => {
    opened = true;
    state.reconnectAttempts = 0;
    const sendRegister = () => {
      if (state.joined || state.ws !== ws) return;
      send({ type: 'register', name: state.desiredName, mediaId: MY_MEDIA_ID, proto: PROTO });
      // register/join perdidos (host ainda não assinou o tópico MQTT,
      // QoS1 sem assinante some) não podem travar a entrada pra sempre
      if (state.selfId) send({ type: 'join', room: state.handle, ownerKey: state.ownerKey || undefined });
    };
    sendRegister();
    if (state.registerTimer) clearInterval(state.registerTimer);
    state.registerTimer = setInterval(() => {
      if (state.joined || state.ws !== ws) {
        clearInterval(state.registerTimer);
        state.registerTimer = null;
        return;
      }
      sendRegister();
    }, 3000);
  };

  ws.onmessage = (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    handleMessage(msg).catch((err) => console.error('[cosmic live] erro ao tratar mensagem', msg.type, err));
  };

  ws.onclose = () => {
    if (state.ws !== ws) return;
    state.ws = null;
    if (state.manualLeave) return;
    if (!opened && !state.joined && state.connecting) {
      // falhou antes de entrar: volta ao gate com aviso
      state.connecting = false;
      if (screens.gate.hidden === false) {
        setGateBusy(false);
        setGateError('Não foi possível conectar. Tente novamente.');
      }
      return;
    }
    scheduleReconnect();
  };

  ws.onerror = () => {
    /* onclose cuida do resto */
  };
}

function scheduleReconnect() {
  if (state.manualLeave) return;
  clearTimeout(state.reconnectTimer);
  const wasJoined = state.joined;
  teardownRemote();
  state.joined = false;
  if (wasJoined) toast('Conexão caiu. Reconectando…');
  state.reconnectAttempts += 1;
  const delay = Math.min(8000, 800 * state.reconnectAttempts);
  state.reconnectTimer = setTimeout(() => {
    if (state.manualLeave) return;
    connect();
  }, delay);
}

setInterval(() => {
  if (state.joined) send({ type: 'ping' });
}, 20000);

const pendingSignals = [];
const signalChains = new Map(); // connId -> promise (serializa por conexão)
function queueSignal(from, data) {
  const key = typeof data.connId === 'string' && data.connId ? data.connId : 'misc';
  const prev = signalChains.get(key) || Promise.resolve();
  const next = prev.then(() => Promise.race([
    handleSignal(from, data),
    new Promise((r) => setTimeout(r, 10000)) // await pendurado não trava a fila
  ])).catch((err) => console.error('[cosmic live] signal', err));
  signalChains.set(key, next);
  next.finally(() => { if (signalChains.get(key) === next) signalChains.delete(key); });
}

async function handleMessage(msg) {
  switch (msg.type) {
    case 'welcome':
      // O servidor cumprimenta assim que conecta; o register vai em seguida.
      break;

    case 'registered':
      state.selfId = msg.id;
      state.selfName = msg.name || state.desiredName;
      if (msg.nameColor) state.selfColor = msg.nameColor;
      send({ type: 'join', room: state.handle, ownerKey: state.ownerKey || undefined });
      break;

    case 'register-error':
      if (!state.joined) showGateError(msg.message || 'Não foi possível usar esse nome.');
      else toast(msg.message || 'Não foi possível mudar o nome.');
      break;

    case 'join-error':
      handleJoinError(msg);
      break;

    case 'room-state':
      onRoomState(msg);
      break;

    case 'peer-joined':
      onPeerJoined(msg);
      break;

    case 'peer-left':
      onPeerLeft(msg.id);
      break;

    case 'peer-renamed':
      onPeerRenamed(msg);
      break;

    case 'peer-sharing':
      onPeerSharing(msg);
      break;

    case 'peer-mic':
      onPeerMic(msg);
      break;

    case 'room-owner':
      state.ownerId = msg.ownerId;
      renderParticipants();
      renderTileLabels();
      break;

    case 'chat-message':
      onChatMessage(msg);
      break;

    case 'chat-blocked':
      showChatBlocked(msg.message || 'Calma lá! Espere alguns segundos antes de mandar mais mensagens.');
      break;

    case 'signal':
      if (typeof msg.from === 'string' && msg.data && typeof msg.data === 'object') {
        if (!state.joined) {
          // MQTT multi-broker pode entregar a oferta ANTES do room-state;
          // processar agora criaria a conexão e o teardownRemote do
          // onRoomState a destruiria (answer nunca sairia). Guarda e
          // processa depois de entrar.
          if (pendingSignals.length < 200) pendingSignals.push([msg.from, msg.data]);
          break;
        }
        queueSignal(msg.from, msg.data);
      }
      break;

    case 'view-quality':
      onViewQuality(msg);
      break;

    case 'refresh-conns':
      onRefreshConns(msg);
      break;

    case 'room-removed':
      showFatalError('Você saiu da sala', 'Você foi removido desta sala.');
      break;

    default:
      break;
  }
}

function handleJoinError(msg) {
  const reason = msg.reason || 'error';
  const messages = {
    'not-found': 'Sala não encontrada ou já foi encerrada.',
    full: 'A sala está cheia. Tente novamente mais tarde.',
    'name-taken': 'Já tem alguém com esse nome na sala. Escolha outro.',
    banned: 'Você foi banido desta sala.',
    'rate-limited': 'Muitas tentativas seguidas. Espere um pouco e tente de novo.',
    'other-device': 'Sua conta já está conectada em outro dispositivo.'
  };
  const text = msg.message || messages[reason] || 'Não foi possível entrar na sala.';

  if (reason === 'not-found') {
    state.manualLeave = true;
    showFatalError('Sala não encontrada', text);
    return;
  }
  // name-taken e afins: fecha a conexão atual e deixa tentar outro nome no gate
  state.manualLeave = true;
  state.joined = false;
  state.connecting = false;
  showGateError(text);
  state.manualLeave = false;
  state.connecting = false;
}

/* ------------------------------------------------------------------ */
/* Estado da sala                                                      */
/* ------------------------------------------------------------------ */

function onRoomState(msg) {
  state.joined = true;
  state.connecting = false;
  state.selfId = msg.selfId;
  if (msg.selfName) state.selfName = msg.selfName;
  if (msg.selfColor) state.selfColor = msg.selfColor;
  state.ownerId = msg.ownerId || null;
  state.room = { ...(state.room || {}), ...(msg.room || {}) };
  state.handle = state.room.handle || state.handle;

  // reseta tudo que é remoto (também cobre reconexão)
  teardownRemote(true);
  state.peers.clear();
  viewCaps.clear();

  for (const p of Array.isArray(msg.peers) ? msg.peers : []) {
    if (!p || p.id === state.selfId) continue;
    state.peers.set(p.id, normalizePeer(p));
  }

  // chat
  state.messages = [];
  const chatBox = $('chat-messages');
  chatBox.textContent = '';
  chatBox.append(chatEmptyEl);
  const msgs = Array.isArray(msg.messages) ? msg.messages.slice(-MAX_CHAT_MESSAGES) : [];
  for (const m of msgs) appendMessage(m, false);
  ensureChatEmpty();
  scrollChat(true);

  // interface
  document.title = `${state.room.name || state.handle} — cosmic live`;
  $('room-name-top').textContent = state.room.name || state.handle;
  $('room-handle').textContent = state.handle;
  syncRoomCodeLabel();
  const badge = $('room-badge');
  badge.textContent = roomLabelVisibility(state.room.visibility);
  badge.className = 'badge ' + (state.room.visibility === 'private' ? 'badge-private' : 'badge-public');
  showScreen('app');

  renderParticipants();
  // quem já estava transmitindo quando entrei: cria o tile e pede a mídia
  // (antes só aparecia se chegasse peer-sharing ou ontrack — podia ficar sem nada)
  for (const p of state.peers.values()) {
    for (const kind of ['screen', 'camera']) {
      if (p.sharing && p.sharing[kind]) {
        ensureTile(p.id, kind);
        sendSignal(p.id, { kind: 'restart-request', media: kind });
      }
    }
  }
  renderTileLabels();
  updateStageVisibility();
  syncControlButtons();

  // se estamos reconectando com mídia local ativa, reanuncia e refaz as conexões
  if (local.screen.active || local.camera.active || local.mic.active) {
    for (const [kind, item] of Object.entries(local)) {
      if (item.active && item.stream) ensureOwnTile(kind);
    }
    announceSharing();
    announceMic();
    for (const kind of ['screen', 'camera', 'mic']) {
      if (!local[kind].active) continue;
      for (const peerId of state.peers.keys()) {
        startOutgoingForPeer(peerId, kind).catch((err) => console.error('[cosmic live] outgoing', err));
      }
    }
  }

  $('chat-input').focus({ preventScroll: true });

  // sinais que chegaram antes do room-state (reordenação MQTT)
  if (pendingSignals.length) {
    const queued = pendingSignals.splice(0);
    for (const [from, data] of queued) queueSignal(from, data);
  }
  drainPendingMediaSignals();
  warnProtoMismatch();
}

function warnProtoMismatch() {
  if (protoWarned) return;
  for (const p of state.peers.values()) {
    if (p.proto && p.proto !== PROTO) {
      protoWarned = true;
      toast('Alguém está com uma versão antiga do Cosmic Live. Peça pra recarregar a página.');
      return;
    }
  }
}

function normalizePeer(p) {
  const sharing = p.sharing && typeof p.sharing === 'object' ? p.sharing : {};
  const screen = Boolean(sharing.screen);
  const camera = Boolean(sharing.camera);
  return {
    id: p.id,
    name: typeof p.name === 'string' && p.name ? p.name : 'Convidado',
    nameColor: typeof p.nameColor === 'string' ? p.nameColor : '#c4b5fd',
    mic: Boolean(p.mic),
    sharing: { sharing: Boolean(sharing.sharing) || screen || camera, screen, camera },
    mediaId: typeof p.mediaId === 'string' ? p.mediaId : null,
    proto: typeof p.proto === 'string' ? p.proto : null,
    owner: Boolean(p.owner)
  };
}

function onPeerJoined(msg) {
  if (!msg || !msg.id || msg.id === state.selfId) return;
  state.peers.set(msg.id, normalizePeer(msg));
  renderParticipants();
  drainPendingMediaSignals();
  warnProtoMismatch();
  // se estamos transmitindo ou com mic ligado, manda a mídia para o recém-chegado
  for (const kind of ['screen', 'camera', 'mic']) {
    if (!local[kind].active) continue;
    startOutgoingForPeer(msg.id, kind).catch((err) => console.error('[cosmic live] outgoing', err));
  }
}

function onPeerLeft(id) {
  if (!id) return;
  state.peers.delete(id);
  for (const key of [...viewCaps.keys()]) {
    if (key.startsWith(id + '|')) viewCaps.delete(key);
  }
  closeConnsByPeer(id);
  for (const key of [...tiles.keys()]) {
    if (key.startsWith(id + ':')) removeTile(key);
  }
  removePeerAudios(id);
  renderParticipants();
  updateStageVisibility();
}

function onPeerRenamed(msg) {
  const peer = state.peers.get(msg.id);
  if (!peer) return;
  peer.name = msg.name || peer.name;
  if (msg.nameColor) peer.nameColor = msg.nameColor;
  renderParticipants();
  renderTileLabels();
}

function onPeerSharing(msg) {
  if (!msg || msg.id === state.selfId) return;
  const peer = state.peers.get(msg.id);
  if (!peer) return;
  const screen = Boolean(msg.screen);
  const camera = Boolean(msg.camera);
  peer.sharing = { sharing: Boolean(msg.sharing) || screen || camera, screen, camera };
  renderParticipants();

  for (const kind of ['screen', 'camera']) {
    const active = peer.sharing[kind];
    if (active) {
      ensureTile(msg.id, kind);
    } else {
      closeIncomingByPeer(msg.id, kind);
      removeTile(tileKey(msg.id, kind));
      removeAudio(`${msg.id}:${kind}`);
    }
  }
  updateStageVisibility();
}

function onPeerMic(msg) {
  if (!msg || msg.id === state.selfId) return;
  const peer = state.peers.get(msg.id);
  if (!peer) return;
  peer.mic = Boolean(msg.mic);
  renderParticipants();
  if (!peer.mic) {
    closeIncomingByPeer(msg.id, 'mic');
    removeAudio(msg.id);
  }
}

/* ------------------------------------------------------------------ */
/* Participantes                                                       */
/* ------------------------------------------------------------------ */

function participantIcons(entry) {
  const icons = [];
  if (entry.owner) icons.push(`<span class="owner" title="Anfitrião">${ICONS.crown}</span>`);
  if (entry.sharing.screen) icons.push(`<span class="on" title="Transmitindo a tela">${ICONS.screen}</span>`);
  if (entry.sharing.camera) icons.push(`<span class="on" title="Câmera ligada">${ICONS.camera}</span>`);
  icons.push(entry.mic ? `<span class="on" title="Microfone ligado">${ICONS.micOn}</span>` : `<span class="off" title="Microfone desligado">${ICONS.micOff}</span>`);
  return icons.join('');
}

let diagStyleInjected = false;
function ensureDiagStyle() {
  if (diagStyleInjected) return;
  diagStyleInjected = true;
  const st = document.createElement('style');
  st.textContent = '.person{flex-wrap:wrap}.person:has(.person-diag){border-radius:16px;align-items:flex-start;max-width:min(320px,92vw)}.person-diag{flex-basis:100%;order:4;font-size:10px;line-height:1.35;opacity:.75;word-break:break-word;padding:2px 4px 4px 34px}';
  document.head.append(st);
}

function renderParticipants() {
  const list = $('people-list');
  list.textContent = '';

  const entries = [];
  const selfPeer = {
    id: state.selfId,
    name: state.selfName || state.desiredName || 'Você',
    nameColor: state.selfColor,
    mic: local.mic.active,
    sharing: {
      sharing: local.screen.active || local.camera.active,
      screen: local.screen.active,
      camera: local.camera.active
    },
    owner: state.selfId && state.ownerId === state.selfId,
    isSelf: true
  };
  entries.push(selfPeer);
  for (const p of state.peers.values()) entries.push({ ...p, owner: state.ownerId ? state.ownerId === p.id : p.owner });

  // anfitrião primeiro, depois você, depois os demais
  entries.sort((a, b) => {
    if (a.owner !== b.owner) return a.owner ? -1 : 1;
    if (a.isSelf !== b.isSelf) return a.isSelf ? -1 : 1;
    return a.name.localeCompare(b.name, 'pt-BR');
  });

  for (const entry of entries) {
    const pill = document.createElement('div');
    pill.className = 'person' + (entry.isSelf ? ' self' : '');
    if (entry.owner) pill.title = 'Anfitrião da sala';

    const avatar = document.createElement('span');
    avatar.className = 'avatar';
    avatar.style.background = entry.nameColor || '#c4b5fd';
    avatar.textContent = initialOf(entry.name);

    const name = document.createElement('span');
    name.className = 'person-name';
    name.textContent = entry.isSelf ? `${entry.name} (você)` : entry.name;

    const icons = document.createElement('span');
    icons.className = 'person-icons';
    icons.innerHTML = participantIcons(entry);

    pill.append(avatar, name, icons);
    ensureDiagStyle();
    const diag = !entry.isSelf && peerDiag.get(entry.id);
    if (diag && diag.summary) {
      const d = document.createElement('span');
      d.className = 'person-diag';
      d.textContent = diag.summary;
      d.title = diag.summary;
      pill.append(d);
    } else if (diag && diag.lastAck) {
      pill.title = `Mídia: ${diag.lastAck}`;
    }
    list.append(pill);
  }

  $('people-count').textContent = String(entries.length);
  const self = state.selfId ? state.selfId : null;
  if (self) {
    // nada extra
  }
}

/* ------------------------------------------------------------------ */
/* Palco / tiles                                                       */
/* ------------------------------------------------------------------ */

function tileKey(peerId, media) {
  return `${peerId}:${media}`;
}

function createTileElement(peerId, media) {
  const root = document.createElement('div');
  root.className = 'tile' + (peerId === state.selfId ? ' tile-own' : '');
  root.dataset.peer = peerId;
  root.dataset.media = media;

  const video = document.createElement('video');
  video.autoplay = true;
  video.playsInline = true;
  video.setAttribute('playsinline', '');
  // vídeo sempre muted: no celular, vídeo remoto COM som é bloqueado pelo
  // autoplay e o tile fica preto. O som (tela/mic) chega por <audio> separado.
  video.muted = true;
  video.setAttribute('muted', '');

  const placeholder = document.createElement('div');
  placeholder.className = 'tile-placeholder';
  // o <video> é absolute e cobria o placeholder (spinner/texto invisíveis)
  placeholder.style.position = 'relative';
  placeholder.style.zIndex = '2';
  const spinner = document.createElement('div');
  spinner.className = 'spinner sm';
  const text = document.createElement('span');
  text.textContent = peerId === state.selfId ? 'Preparando transmissão…' : 'Conectando transmissão…';
  placeholder.append(spinner, text);

  const label = document.createElement('div');
  label.className = 'tile-label';
  const dot = document.createElement('span');
  dot.className = 'tile-live-dot';
  const kindEl = document.createElement('span');
  kindEl.className = 'tile-kind';
  kindEl.textContent = KIND_LABEL[media] || media;
  const nameEl = document.createElement('span');
  nameEl.className = 'tile-name';
  label.append(dot, kindEl, nameEl);

  root.append(video, placeholder, label);
  return { root, video, placeholder, placeholderText: text, nameEl, kindEl };
}

function ensureTile(peerId, media, stream = null) {
  const key = tileKey(peerId, media);
  let tile = tiles.get(key);
  if (!tile) {
    const parts = createTileElement(peerId, media);
    tile = { ...parts, peerId, media, hasFrame: false, frameWatchdog: null };
    tiles.set(key, tile);
    $('stage-grid').append(tile.root);
    // placeholder só some quando chega frame de verdade (antes sumia ao
    // atribuir o stream e o convidado via um tile preto silencioso)
    const onFrame = () => {
      if (tile.video.videoWidth > 0) {
        tile.hasFrame = true;
        tile.placeholder.hidden = true;
        if (tile.frameWatchdog) { clearTimeout(tile.frameWatchdog); tile.frameWatchdog = null; }
      }
    };
    tile.video.addEventListener('loadeddata', onFrame);
    tile.video.addEventListener('playing', onFrame);
    tile.video.addEventListener('resize', onFrame);
    if (peerId !== state.selfId && (media === 'screen' || media === 'camera')) {
      observeRemoteTile(tile, peerId, media);
      // se a oferta nem chegar, o watchdog pede a mídia de novo (antes só
      // armava quando o stream chegava: spinner infinito sem recuperação)
      armFrameWatchdog(tile);
      tile.root.addEventListener('click', () => showTileDiag(tile));
    }
  }
  if (stream && tile.video.srcObject !== stream) {
    tile.video.srcObject = stream;
    tile.hasFrame = tile.video.videoWidth > 0;
    tile.placeholder.hidden = tile.hasFrame;
    if (!tile.hasFrame) {
      tile.placeholderText.textContent = peerId === state.selfId
        ? 'Preparando transmissão…' : 'Conectando transmissão…';
    }
    armFrameWatchdog(tile);
  }
  if (stream) {
    const p = tile.video.play();
    if (p && typeof p.catch === 'function') p.catch(() => {});
  }
  renderTileLabels();
  updateStageVisibility();
  return tile;
}

/* Diagnóstico de mídia: contadores por peer/mídia pra separar "oferta não
   chegou" de "answer não saiu" de "candidato não entrou" — antes tudo era
   só ICE:new e cada rodada era um chute. O convidado reporta pro remetente
   (kind:'diag') e o host mostra na pill do participante. */
const mediaDiag = new Map(); // `${peerId}:${media}` -> contadores
function diagFor(peerId, media) {
  const key = `${peerId}:${media}`;
  let d = mediaDiag.get(key);
  if (!d) {
    d = { offers: 0, remoteDesc: 0, answers: 0, candRecv: 0, candAdded: 0, candErr: 0, localCand: 0, embedded: 0, gather: '-', policy: '-', lastError: '' };
    mediaDiag.set(key, d);
  }
  return d;
}
function diagSummary(peerId, media) {
  const d = diagFor(peerId, media);
  let ice = 'sem-conexao';
  let sinal = '-';
  for (const c of inConns.values()) {
    if (c.peerId === peerId && c.media === media) { ice = c.pc.iceConnectionState; sinal = c.pc.signalingState; }
  }
  const transport = (state.ws && state.ws._transport) || '?';
  const brokers = mediaChannel ? mediaChannel.brokersUp() : 0;
  return `ICE:${ice} sinal:${sinal} ofertas:${d.offers} desc:${d.remoteDesc} resp:${d.answers} cand:${d.candAdded}/${d.candRecv} emb:${d.embedded} loc:${d.localCand} gather:${d.gather} pol:${d.policy} err:${d.candErr} via:${transport} brokers:${brokers}${d.lastError ? ' erro:' + d.lastError : ''}`;
}
function reportDiag(peerId, media) {
  if (!state.joined || peerId === state.selfId) return;
  sendSignal(peerId, { kind: 'diag', media, summary: diagSummary(peerId, media) });
}

// Se o stream chegou mas nenhum frame aparece, não deixa preto silencioso:
// mostra "Reconectando…" e pede para o remetente refazer a conexão.
function armFrameWatchdog(tile) {
  if (tile.frameWatchdog) clearTimeout(tile.frameWatchdog);
  if (tile.peerId === state.selfId) return;
  tile.frameWatchdog = setTimeout(() => {
    tile.frameWatchdog = null;
    if (!tiles.has(tileKey(tile.peerId, tile.media))) return;
    if (tile.hasFrame && tile.video.videoWidth > 0) return;
    tile.placeholder.hidden = false;
    tile.placeholderText.textContent = 'Reconectando transmissão… ' + tileDiagSummary(tile);
    reportDiag(tile.peerId, tile.media);
    scheduleIncomingRecovery(tile.peerId, tile.media);
    armFrameWatchdog(tile);
  }, 6000);
}

function tileDiagSummary(tile) {
  return `(${diagSummary(tile.peerId, tile.media)} · toque para detalhes)`;
}

async function showTileDiag(tile) {
  let conn = null;
  for (const c of inConns.values()) {
    if (c.peerId === tile.peerId && c.media === tile.media) conn = c;
  }
  if (!conn) {
    tile.placeholder.hidden = false;
    tile.placeholderText.textContent = 'Sem conexão de mídia ainda — pedindo de novo…';
    scheduleIncomingRecovery(tile.peerId, tile.media);
    return;
  }
  const pc = conn.pc;
  let extra = '';
  try {
    const stats = await pc.getStats();
    stats.forEach((r) => {
      if (r.type === 'candidate-pair' && (r.nominated || r.state === 'succeeded')) {
        const l = stats.get(r.localCandidateId);
        const rem = stats.get(r.remoteCandidateId);
        extra += ` par:${l?.candidateType || '?'}>${rem?.candidateType || '?'}`;
      }
      if (r.type === 'inbound-rtp' && r.kind === 'video') {
        extra += ` bytes:${r.bytesReceived || 0} frames:${r.framesDecoded || 0}`;
        const codec = r.codecId ? stats.get(r.codecId) : null;
        if (codec?.mimeType) extra += ` codec:${codec.mimeType.split('/')[1]}`;
      }
    });
  } catch { /* ignore */ }
  tile.placeholder.hidden = tile.hasFrame && tile.video.videoWidth > 0;
  if (!tile.placeholder.hidden) {
    tile.placeholderText.textContent =
      `ICE:${pc.iceConnectionState} conn:${pc.connectionState} sinal:${pc.signalingState}${extra}`;
  }
}

function removeTile(key) {
  const tile = tiles.get(key);
  if (!tile) return;
  if (tile.frameWatchdog) clearTimeout(tile.frameWatchdog);
  if (typeof tile.cleanupSize === 'function') tile.cleanupSize();
  try { tile.video.pause(); } catch { /* ignore */ }
  tile.video.srcObject = null;
  tile.root.remove();
  tiles.delete(key);
  updateStageVisibility();
}

function attachStream(peerId, media, stream) {
  if (!stream) return;
  if (media === 'mic') {
    attachAudio(peerId, stream, peerId);
    return;
  }
  if (media !== 'screen' && media !== 'camera') return;
  ensureTile(peerId, media, stream);
  // o som da tela/câmera sai por <audio> separado (o vídeo é muted para o
  // autoplay do celular não bloquear); chave própria, sem duplicar com o mic
  if (stream.getAudioTracks().length > 0) {
    attachAudio(`${peerId}:${media}`, stream, null);
  }
}

function attachAudio(key, stream, micPeerId) {
  let el = audioEls.get(key);
  if (!el) {
    el = document.createElement('audio');
    el.autoplay = true;
    el.dataset.peer = key;
    $('audio-sink').append(el);
    audioEls.set(key, el);
  }
  if (el.srcObject !== stream) el.srcObject = stream;
  const p = el.play();
  if (p && typeof p.catch === 'function') {
    p.catch((err) => {
      if (err && err.name === 'NotAllowedError') showSoundBanner();
    });
  }
  if (micPeerId) {
    const peer = state.peers.get(micPeerId);
    if (peer && !peer.mic) {
      peer.mic = true;
      renderParticipants();
    }
  }
}

function removeAudio(key) {
  const el = audioEls.get(key);
  if (!el) return;
  try { el.pause(); } catch { /* ignore */ }
  el.srcObject = null;
  el.remove();
  audioEls.delete(key);
}

function removePeerAudios(peerId) {
  removeAudio(peerId);
  removeAudio(`${peerId}:screen`);
  removeAudio(`${peerId}:camera`);
}

function renderTileLabels() {
  for (const tile of tiles.values()) {
    let name;
    if (tile.peerId === state.selfId) name = 'Você';
    else name = state.peers.get(tile.peerId)?.name || 'Convidado';
    tile.nameEl.textContent = name;
    tile.kindEl.textContent = KIND_LABEL[tile.media] || tile.media;
    tile.root.classList.toggle('tile-own', tile.peerId === state.selfId);
  }
}

function updateStageVisibility() {
  const grid = $('stage-grid');
  const empty = $('stage-empty');
  const count = tiles.size;
  grid.hidden = count === 0;
  empty.hidden = count > 0;
  grid.classList.toggle('single', count === 1);
}

function ensureOwnTile(kind) {
  if (!state.selfId) return;
  const stream = local[kind]?.stream;
  if (!stream) return;
  if (kind !== 'screen' && kind !== 'camera') return;
  ensureTile(state.selfId, kind, stream);
}

function removeOwnTile(kind) {
  if (!state.selfId) return;
  removeTile(tileKey(state.selfId, kind));
}

/* ------------------------------------------------------------------ */
/* WebRTC — conexões unidirecionais por (remetente → destinatário, tipo) */
/* ------------------------------------------------------------------ */

function closeConn(map, connId) {
  const conn = map.get(connId);
  if (!conn) return;
  map.delete(connId);
  if (conn.offerTimer) clearInterval(conn.offerTimer);
  if (conn.answerTimer) clearInterval(conn.answerTimer);
  if (conn.candTimer) clearInterval(conn.candTimer);
  if (conn.relayZeroTimer) clearTimeout(conn.relayZeroTimer);
  if (conn.connectWatchdog) clearTimeout(conn.connectWatchdog);
  try { conn.pc.onicecandidate = null; conn.pc.ontrack = null; } catch { /* ignore */ }
  try { conn.pc.close(); } catch { /* ignore */ }
}

function closeConnsByPeer(peerId) {
  for (const [id, c] of [...outConns]) if (c.peerId === peerId) closeConn(outConns, id);
  for (const [id, c] of [...inConns]) if (c.peerId === peerId) closeConn(inConns, id);
}

function closeIncomingByPeer(peerId, media) {
  for (const [id, c] of [...inConns]) {
    if (c.peerId === peerId && (!media || c.media === media)) closeConn(inConns, id);
  }
}

function closeIncomingByMedia(peerId, media) {
  closeIncomingByPeer(peerId, media);
}

function closeOutgoingByMedia(media, peerId = null) {
  for (const [id, c] of [...outConns]) {
    if (c.media === media && (!peerId || c.peerId === peerId)) closeConn(outConns, id);
  }
}

function teardownRemote(keepTiles = false) {
  for (const id of [...outConns.keys()]) closeConn(outConns, id);
  for (const id of [...inConns.keys()]) closeConn(inConns, id);
  for (const a of [...audioEls.keys()]) removeAudio(a);
  if (!keepTiles) {
    for (const key of [...tiles.keys()]) {
      const tile = tiles.get(key);
      if (tile && tile.peerId === state.selfId && (tile.media === 'screen' || tile.media === 'camera')) continue;
      removeTile(key);
    }
  } else {
    // remove apenas tiles remotos; os próprios serão recriados em seguida
    for (const key of [...tiles.keys()]) {
      const tile = tiles.get(key);
      if (tile && tile.peerId === state.selfId) continue;
      removeTile(key);
    }
  }
  updateStageVisibility();
}

function tracksFor(kind) {
  const stream = local[kind]?.stream;
  if (!stream) return [];
  if (kind === 'screen') return stream.getTracks().filter((t) => t.readyState === 'live');
  if (kind === 'camera') return stream.getVideoTracks().filter((t) => t.readyState === 'live');
  if (kind === 'mic') return stream.getAudioTracks().filter((t) => t.readyState === 'live');
  return [];
}

/* Recuperação de mídia: antes, ICE failed fechava a conexão e sumia com o
   tile, sem tentar de novo — convidado ficava no preto. Agora os dois lados
   tentam refazer a conexão com espera crescente (backoff), sem duplicar. */
const recoveryState = new Map(); // chave -> { attempts, timer, lastRedo }
const RECOVERY_DELAYS = [4000, 6000, 10000, 15000, 30000];

function recoveryEntry(key) {
  let entry = recoveryState.get(key);
  if (!entry) {
    entry = { attempts: 0, timer: null, lastRedo: 0 };
    recoveryState.set(key, entry);
  }
  return entry;
}

function resetRecovery(key) {
  const entry = recoveryState.get(key);
  if (!entry) return;
  entry.attempts = 0;
  entry.redoCount = 0;
  if (entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
}

function redoOutgoing(peerId, kind) {
  const entry = recoveryEntry(`out:${peerId}:${kind}`);
  const now = Date.now();
  if (now - entry.lastRedo < 3000) return; // anti-loop: no máx. 1 refazer a cada 3s
  entry.lastRedo = now;
  entry.redoCount = (entry.redoCount || 0) + 1;
  for (const [id, c] of [...outConns]) {
    if (c.peerId === peerId && c.media === kind) closeConn(outConns, id);
  }
  if (!state.joined || !local[kind]?.active || !state.peers.has(peerId)) return;
  // alterna: tentativa ímpar normal, par só-relay (se o caminho direto
  // está quebrado — mDNS/hairpin — o relay resolve; se o relay estiver
  // morto, a próxima volta ao normal). Só com TURN configurado.
  relayOnlyNextAttempt = Boolean(state.iceHasTurn && entry.redoCount % 2 === 0);
  startOutgoingForPeer(peerId, kind)
    .catch((err) => console.error('[cosmic live] outgoing', err))
    .finally(() => { relayOnlyNextAttempt = false; });
}

function scheduleOutgoingRecovery(peerId, kind) {
  const entry = recoveryEntry(`out:${peerId}:${kind}`);
  if (entry.timer) return;
  const delay = RECOVERY_DELAYS[Math.min(entry.attempts, RECOVERY_DELAYS.length - 1)];
  entry.attempts += 1;
  entry.timer = setTimeout(() => {
    entry.timer = null;
    if (!state.joined || !local[kind]?.active || !state.peers.has(peerId)) return;
    // se já reconectou sozinho, não refaz
    for (const c of outConns.values()) {
      if (c.peerId === peerId && c.media === kind && c.pc.connectionState === 'connected') return;
    }
    redoOutgoing(peerId, kind);
  }, delay);
}

function scheduleIncomingRecovery(peerId, media) {
  const entry = recoveryEntry(`in:${peerId}:${media}`);
  if (entry.timer) return;
  const delay = RECOVERY_DELAYS[Math.min(entry.attempts, RECOVERY_DELAYS.length - 1)];
  entry.attempts += 1;
  entry.timer = setTimeout(() => {
    entry.timer = null;
    if (!state.joined || !state.peers.has(peerId)) return;
    // conectado mas sem frame (codec/keyframe) também precisa refazer:
    // o guard antigo desistia se connectionState==='connected' e o tile
    // ficava preto para sempre mesmo com ICE ok
    const tile = tiles.get(tileKey(peerId, media));
    if (tile && tile.hasFrame && tile.video.videoWidth > 0) return;
    // quem oferece é o remetente: pede para ele refazer a conexão
    sendSignal(peerId, { kind: 'restart-request', media });
    scheduleIncomingRecovery(peerId, media);
  }, delay);
}

/* Nao-trickle (tela5): a oferta/answer que o codigo antigo mandava tinha
   ZERO candidatos embutidos (snapshot logo apos setLocalDescription) e o
   trickle era o unico caminho — no aparelho real os candidatos nao
   chegaram em nenhum sentido (cand:0/0, ICE:new pra sempre), mesmo com
   oferta/answer atravessando. Agora espera o gathering (complete ou
   timeout) antes de capturar o SDP: os candidatos vao EMBUTIDOS na
   descricao, que comprovadamente atravessa. Trickle avulso continua
   como reforco pra candidato tardio. Servidor ICE morto trava o
   gathering por >8s, entao o timeout e obrigatorio. */
const ICE_GATHER_TIMEOUT_MS = 2500;
function waitIceGathering(pc, timeoutMs = ICE_GATHER_TIMEOUT_MS) {
  if (!pc || pc.iceGatheringState === 'complete') return Promise.resolve('complete');
  return new Promise((resolve) => {
    let done = false;
    const finish = (how) => {
      if (done) return;
      done = true;
      try { pc.removeEventListener('icegatheringstatechange', check); } catch { /* ignore */ }
      resolve(how);
    };
    const check = () => { if (pc.iceGatheringState === 'complete') finish('complete'); };
    try { pc.addEventListener('icegatheringstatechange', check); } catch { /* ignore */ }
    setTimeout(() => finish('timeout'), timeoutMs);
    check();
  });
}
function embeddedCandidateCount(sdp) {
  if (typeof sdp !== 'string') return 0;
  return (sdp.match(/^a=candidate:/gm) || []).length;
}

async function startOutgoingForPeer(peerId, kind) {
  if (!state.joined || !peerId || peerId === state.selfId) return;
  const tracks = tracksFor(kind);
  if (!tracks.length) return;

  // evita duplicar conexão do mesmo tipo para o mesmo peer (PC morto
  // remanescente não pode travar a transmissão pra sempre)
  for (const [oldId, c] of [...outConns]) {
    if (c.peerId !== peerId || c.media !== kind) continue;
    if (c.pc.signalingState === 'closed' || c.pc.connectionState === 'closed') closeConn(outConns, oldId);
    else return;
  }

  const connId = typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `c-${Date.now()}-${Math.random().toString(36).slice(2)}`;

  let pc;
  try {
    pc = new RTCPeerConnection(rtcConfig());
  } catch (err) {
    console.error('[cosmic live] RTCPeerConnection', err);
    scheduleOutgoingRecovery(peerId, kind);
    return;
  }
  const conn = { pc, peerId, media: kind, pending: [], localCandidates: [] };
  const outDiag = diagFor(peerId, kind);
  outDiag.policy = (!relayZeroFallback && (forceRelayActive() || relayOnlyNextAttempt)) ? 'relay' : 'direto';
  conn.relayOnly = outDiag.policy === 'relay';
  try {
    pc.addEventListener('icecandidateerror', (ev) => {
      outDiag.lastError = 'icecand:' + (ev && ev.errorCode ? ev.errorCode : 'erro');
    });
  } catch { /* ignore */ }
  outConns.set(connId, conn);
  adoptOrphanCandidates(connId, conn);

  pc.onicecandidate = (ev) => {
    if (ev.candidate) {
      const cand = ev.candidate.toJSON ? ev.candidate.toJSON() : ev.candidate;
      conn.localCandidates.push(cand);
      diagFor(peerId, kind).localCand += 1;
      sendSignal(peerId, { kind: 'candidate', connId, candidate: cand });
    }
  };
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'connected') {
      resetRecovery(`out:${peerId}:${kind}`);
    } else if (pc.connectionState === 'failed') {
      if (outConns.get(connId)?.pc === pc) {
        closeConn(outConns, connId);
        scheduleOutgoingRecovery(peerId, kind);
      }
    } else if (pc.connectionState === 'disconnected') {
      // disconnected pode voltar sozinho: espera a graça do backoff
      scheduleOutgoingRecovery(peerId, kind);
    }
  };

  try {
    const stream = new MediaStream(tracks);
    for (const track of tracks) pc.addTrack(track, stream);
    preferSafeCodecs(pc);
    applyQualityToConn(conn);
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    applyQualityToConn(conn);
    outDiag.gather = await waitIceGathering(pc);
    if (outConns.get(connId)?.pc !== pc) return; // refeita/fechada durante a espera
    const epochKey = `${peerId}:${kind}`;
    // base temporal: epoch nunca volta pra 1 quando o convidado reconecta
    // (antes as ofertas novas eram descartadas como "velhas" pelo guard)
    const epoch = Math.max((offerEpochs.get(epochKey) || 0) + 1, Date.now() * 1000);
    offerEpochs.set(epochKey, epoch);
    const offerMsg = {
      kind: 'description',
      connId,
      media: kind,
      epoch,
      description: { type: pc.localDescription.type, sdp: pc.localDescription.sdp }
    };
    sendSignal(peerId, offerMsg);
    // sinalização por broker público pode perder a oferta: reenvia a mesma
    // até vir answer (o receptor trata oferta repetida da mesma connId)
    let resends = 0;
    conn.offerTimer = setInterval(() => {
      if (outConns.get(connId)?.pc !== pc || pc.signalingState !== 'have-local-offer' || resends >= 4) {
        clearInterval(conn.offerTimer);
        return;
      }
      resends += 1;
      sendSignal(peerId, offerMsg);
      // candidato perdido não tinha reenvio nenhum: vai junto no lote
      if (conn.localCandidates.length) {
        sendSignal(peerId, { kind: 'candidates', connId, list: conn.localCandidates });
      }
    }, 4000);
    // Lote de candidatos reenviado ate o ICE comecar a checar, independente
    // da answer (antes o host so reenviava junto do reenvio da oferta e,
    // quando a answer chegava, nunca mais — candidato perdido era definitivo)
    let candResends = 0;
    conn.candTimer = setInterval(() => {
      const ice = pc.iceConnectionState;
      if (outConns.get(connId)?.pc !== pc || ice === 'checking' || ice === 'connected' ||
          ice === 'completed' || candResends >= 6) {
        clearInterval(conn.candTimer);
        conn.candTimer = null;
        return;
      }
      candResends += 1;
      if (conn.localCandidates.length) {
        sendSignal(peerId, { kind: 'candidates', connId, list: conn.localCandidates });
      }
    }, 4000);
    // Relay-only com ZERO candidatos = TURN nao concedeu (staticauth morto
    // ou forceRelay persistido): nao espera 14s de spinner, refaz direto ja
    if (conn.relayOnly) {
      conn.relayZeroTimer = setTimeout(() => {
        if (outConns.get(connId)?.pc !== pc) return;
        if (conn.localCandidates.length > 0 || pc.iceConnectionState === 'connected') return;
        outDiag.lastError = 'relay-sem-candidato';
        relayZeroFallback = true;
        toast('Relay não respondeu: tentando conexão direta…');
        redoOutgoing(peerId, kind);
      }, 5000);
    }
    // ICE preso em checking nunca vira failed sozinho em alguns casos:
    // se não conectar em 14s, refaz (alternando relay nas tentativas pares)
    conn.connectWatchdog = setTimeout(() => {
      if (outConns.get(connId)?.pc !== pc) return;
      if (pc.connectionState === 'connected') return;
      scheduleOutgoingRecovery(peerId, kind);
      redoOutgoing(peerId, kind);
    }, 14000);
  } catch (err) {
    console.error('[cosmic live] falha ao criar oferta', err);
    diagFor(peerId, kind).lastError = 'oferta:' + (err && err.name || 'erro');
    closeConn(outConns, connId);
    scheduleOutgoingRecovery(peerId, kind);
  }
}

function flushPending(conn) {
  if (!conn || !conn.pc.remoteDescription) return;
  const list = conn.pending || [];
  conn.pending = [];
  const d = diagFor(conn.peerId, conn.media);
  for (const cand of list) {
    conn.pc.addIceCandidate(cand)
      .then(() => { d.candAdded += 1; })
      .catch(() => { d.candErr += 1; });
  }
}

function sendAckTo(peerId, stage, connId, media) {
  const peer = state.peers.get(peerId);
  if (mediaChannel && peer && peer.mediaId && mediaChannel.brokersUp() > 0) {
    mediaChannel.sendAck(peer.mediaId, { stage, connId, media });
  }
}

const offerEpochs = new Map(); // remetente->destinatário:mídia -> epoch
const seenOfferEpochs = new Map(); // remetente:mídia -> maior epoch aceito
const orphanCandidates = new Map(); // connId -> { list, ts }
function bufferOrphanCandidate(connId, candidate) {
  const now = Date.now();
  for (const [id, e] of orphanCandidates) if (now - e.ts > 30000) orphanCandidates.delete(id);
  let e = orphanCandidates.get(connId);
  if (!e) { e = { list: [], ts: now }; orphanCandidates.set(connId, e); }
  if (e.list.length < 60) e.list.push(candidate);
}
function adoptOrphanCandidates(connId, conn) {
  const e = orphanCandidates.get(connId);
  if (!e) return;
  orphanCandidates.delete(connId);
  for (const c of e.list) conn.pending.push(c);
}

// VP8 primeiro (decoder garantido no Android), H.264 depois, VP9 por último;
// AV1 fora: em muito celular ele negocia e não decodifica (preto com bytes).
function preferSafeCodecs(pc) {
  try {
    const caps = RTCRtpSender.getCapabilities && RTCRtpSender.getCapabilities('video');
    if (!caps || !caps.codecs) return;
    const rank = (mime) => {
      const m = String(mime || '').toLowerCase();
      if (m.endsWith('/vp8')) return 0;
      if (m.endsWith('/h264')) return 1;
      if (m.endsWith('/vp9')) return 2;
      if (m.endsWith('/av1')) return 9;
      return 3; // rtx/red/ulpfec acompanham
    };
    const codecs = caps.codecs.filter((c) => rank(c.mimeType) < 9)
      .sort((a, b) => rank(a.mimeType) - rank(b.mimeType));
    if (!codecs.length) return;
    for (const tr of pc.getTransceivers()) {
      if (tr.sender && tr.sender.track && tr.sender.track.kind === 'video' &&
          typeof tr.setCodecPreferences === 'function') {
        try { tr.setCodecPreferences(codecs); } catch { /* ignore */ }
      }
    }
  } catch { /* ignore */ }
}

async function handleSignal(from, data) {
  if (data.kind === 'diag') {
    const prev = peerDiag.get(from) || {};
    peerDiag.set(from, { ...prev, summary: String(data.summary || '').slice(0, 220) });
    renderParticipants();
    return;
  }
  if (data.kind === 'restart-request') {
    const media = data.media === 'screen' || data.media === 'camera' || data.media === 'mic' ? data.media : '';
    if (media && state.joined && local[media]?.active && state.peers.has(from)) {
      redoOutgoing(from, media);
    }
    return;
  }
  const connId = typeof data.connId === 'string' ? data.connId : '';
  if (!connId) return;

  if (data.kind === 'description') {
    const desc = data.description;
    if (!desc || typeof desc.sdp !== 'string') return;

    if (desc.type === 'offer') {
      const media = data.media === 'screen' || data.media === 'camera' || data.media === 'mic' ? data.media : 'camera';
      const diag = diagFor(from, media);
      diag.offers += 1;
      sendAckTo(from, 'offer-received', connId, media);
      // reordenação MQTT: oferta velha chegando depois da nova fecharia a
      // conexão boa. Epoch monotônico por remetente/mídia resolve.
      const epoch = Number(data.epoch) || 0;
      if (epoch > 0) {
        const eKey = `${from}:${media}`;
        const seen = seenOfferEpochs.get(eKey) || 0;
        if (epoch < seen) return;
        seenOfferEpochs.set(eKey, epoch);
      }
      // nova oferta do mesmo remetente/mídia (ex.: ele ligou "Impedir conexões
      // diretas" e refez as conexões) substitui a conexão de entrada antiga
      for (const [oldId, old] of [...inConns]) {
        if (oldId !== connId && old.peerId === from && old.media === media) closeConn(inConns, oldId);
      }
      let conn = inConns.get(connId);
      if (conn && (conn.pc.signalingState === 'closed' || conn.pc.connectionState === 'closed')) {
        closeConn(inConns, connId);
        conn = null;
      }
      if (!conn) {
        let pc;
        try {
          pc = new RTCPeerConnection(rtcConfig(true));
        } catch (err) {
          console.error('[cosmic live] RTCPeerConnection', err);
          return;
        }
        conn = { pc, peerId: from, media, pending: [], localCandidates: [] };
        diag.policy = 'direto';
        try {
          pc.addEventListener('icecandidateerror', (ev) => {
            diag.lastError = 'icecand:' + (ev && ev.errorCode ? ev.errorCode : 'erro');
          });
        } catch { /* ignore */ }
        inConns.set(connId, conn);
        adoptOrphanCandidates(connId, conn);
        pc.onicecandidate = (ev) => {
          if (ev.candidate) {
            const cand = ev.candidate.toJSON ? ev.candidate.toJSON() : ev.candidate;
            conn.localCandidates.push(cand);
            diag.localCand += 1;
            sendSignal(from, { kind: 'candidate', connId, candidate: cand });
          }
        };
        pc.ontrack = (ev) => {
          let stream = ev.streams && ev.streams[0];
          if (!stream) {
            stream = conn.remoteStream || new MediaStream();
            conn.remoteStream = stream;
            if (!stream.getTracks().includes(ev.track)) stream.addTrack(ev.track);
          }
          attachStream(from, media, stream);
        };
        pc.onconnectionstatechange = () => {
          if (pc.connectionState === 'connected') {
            resetRecovery(`in:${from}:${media}`);
          } else if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') {
            if (inConns.get(connId)?.pc !== pc) return;
            if (pc.connectionState === 'failed') closeConn(inConns, connId);
            if (media !== 'mic') {
              const tile = tiles.get(tileKey(from, media));
              if (tile && !(tile.hasFrame && tile.video.videoWidth > 0)) {
                tile.placeholder.hidden = false;
                tile.placeholderText.textContent = 'Reconectando transmissão…';
              }
            }
            scheduleIncomingRecovery(from, media);
          }
        };
      }
      try {
        if (conn.pc.signalingState === 'stable' && conn.pc.remoteDescription) {
          // oferta reenviada (retransmissão): só reenvia a answer atual
          if (conn.pc.localDescription) {
            sendSignal(from, {
              kind: 'description',
              connId,
              media: conn.media,
              description: { type: conn.pc.localDescription.type, sdp: conn.pc.localDescription.sdp }
            });
          }
          return;
        }
        diag.embedded = embeddedCandidateCount(desc.sdp);
        await conn.pc.setRemoteDescription({ type: 'offer', sdp: desc.sdp });
        diag.remoteDesc += 1;
        preferSafeCodecs(conn.pc);
        flushPending(conn);
        const answer = await conn.pc.createAnswer();
        await conn.pc.setLocalDescription(answer);
        diag.gather = await waitIceGathering(conn.pc);
        if (inConns.get(connId)?.pc !== conn.pc) return; // substituida durante a espera
        const answerMsg = {
          kind: 'description',
          connId,
          media: conn.media,
          description: { type: conn.pc.localDescription.type, sdp: conn.pc.localDescription.sdp }
        };
        diag.answers += 1;
        sendSignal(from, answerMsg);
        sendAckTo(from, 'answer-sent', connId, media);
        // answer/candidato perdidos não tinham reenvio: repete o lote
        // até o ICE começar a checar/conectar (máx. 4x a cada 4s)
        let resends = 0;
        if (conn.answerTimer) clearInterval(conn.answerTimer);
        conn.answerTimer = setInterval(() => {
          const ice = conn.pc.iceConnectionState;
          if (inConns.get(connId)?.pc !== conn.pc || ice === 'checking' || ice === 'connected' ||
              ice === 'completed' || resends >= 4) {
            clearInterval(conn.answerTimer);
            conn.answerTimer = null;
            return;
          }
          resends += 1;
          sendSignal(from, answerMsg);
          if (conn.localCandidates.length) {
            sendSignal(from, { kind: 'candidates', connId, list: conn.localCandidates });
          }
        }, 4000);
      } catch (err) {
        console.error('[cosmic live] falha ao responder oferta', err);
        diag.lastError = 'responder:' + (err && err.name || 'erro');
        // antes: PC ficava em inConns com ICE:new pra sempre, sem answer.
        // Agora fecha, reporta e pede pro remetente refazer na hora.
        closeConn(inConns, connId);
        reportDiag(from, media);
        sendSignal(from, { kind: 'restart-request', media });
      }
      return;
    }

    if (desc.type === 'answer') {
      const conn = outConns.get(connId);
      if (!conn) return;
      diagFor(from, conn.media).answers += 1;
      try {
        if (conn.pc.signalingState === 'have-local-offer') {
          await conn.pc.setRemoteDescription({ type: 'answer', sdp: desc.sdp });
          flushPending(conn);
        }
      } catch (err) {
        console.error('[cosmic live] falha ao aplicar resposta', err);
      }
    }
    return;
  }

  if ((data.kind === 'candidate' && data.candidate) ||
      (data.kind === 'candidates' && Array.isArray(data.list))) {
    const list = data.kind === 'candidates' ? data.list.slice(0, 60) : [data.candidate];
    const conn = inConns.get(connId) || outConns.get(connId);
    for (const candidate of list) {
      if (!candidate || typeof candidate !== 'object') continue;
      if (!conn) {
        // MQTT multi-broker entrega fora de ordem: candidato pode chegar
        // antes da oferta. Guardar e aplicar quando a conexão nascer.
        // Conta no diag: cand:0/0 tem que significar zero de verdade.
        diagFor(from, 'screen').candRecv += 1;
        bufferOrphanCandidate(connId, candidate);
        continue;
      }
      const d = diagFor(conn.peerId, conn.media);
      d.candRecv += 1;
      if (!conn.pc.remoteDescription || !conn.pc.remoteDescription.type) {
        conn.pending.push(candidate);
        continue;
      }
      try {
        await conn.pc.addIceCandidate(candidate);
        d.candAdded += 1;
      } catch { d.candErr += 1; }
    }
  }
}

/* ------------------------------------------------------------------ */
/* Qualidade da transmissão                                            */
/* ------------------------------------------------------------------ */

function resolutionSpec(value) {
  return RESOLUTION_OPTIONS.find((o) => o.value === value) || RESOLUTION_OPTIONS[RESOLUTION_OPTIONS.length - 1];
}

function bitrateSpec(value) {
  return BITRATE_OPTIONS.find((o) => o.value === value) || BITRATE_OPTIONS[2];
}

function hasTurnServer(servers) {
  return (servers || []).some((s) => {
    if (!s) return false;
    const urls = Array.isArray(s.urls) ? s.urls : [s.urls];
    return urls.some((u) => typeof u === 'string' && /^turns?:/i.test(u));
  });
}

let relayOnlyNextAttempt = false;
let relayZeroFallback = false; // relay rendeu 0 candidatos: proxima tentativa vai direta mesmo com forceRelay ligado
function forceRelayActive() {
  return Boolean(quality.forceRelay && state.iceHasTurn);
}

// Configuração de todo RTCPeerConnection: com "Impedir conexões diretas" ligado
// e um TURN disponível, só candidatos relay são usados (esconde o IP, como no Go Live Pro).
function rtcConfig(incoming = false) {
  // TURN sem username/credential faz o RTCPeerConnection lançar erro e mata
  // a mídia inteira: descarta entradas quebradas e segue com o resto.
  const iceServers = (state.iceServers || []).filter((entry) => {
    if (!entry) return false;
    const urls = Array.isArray(entry.urls) ? entry.urls : [entry.urls];
    const hasTurn = urls.some((u) => typeof u === 'string' && /^turns?:/i.test(u));
    return !hasTurn || (entry.username && entry.credential);
  });
  const config = {
    iceServers: iceServers.length ? iceServers : [{ urls: 'stun:stun.l.google.com:19302' }],
    bundlePolicy: 'max-bundle',
    rtcpMuxPolicy: 'require',
    iceCandidatePoolSize: 4
  };
  if (!incoming && !relayZeroFallback && (forceRelayActive() || relayOnlyNextAttempt)) config.iceTransportPolicy = 'relay';
  if (!incoming && relayZeroFallback) relayZeroFallback = false; // vale so pra uma tentativa
  return config;
}

function persistQuality() {
  writeStoredQuality(QUALITY_STORAGE.resolution, quality.resolution);
  writeStoredQuality(QUALITY_STORAGE.fps, quality.fps);
  writeStoredQuality(QUALITY_STORAGE.bitrate, quality.bitrate);
  writeStoredQuality(QUALITY_STORAGE.profile, quality.profile);
  writeStoredQuality(QUALITY_STORAGE.smartQuality, quality.smartQuality ? '1' : '0');
  writeStoredQuality(QUALITY_STORAGE.forceRelay, quality.forceRelay ? '1' : '0');
}

function degradationFor(profile) {
  if (profile === 'text') return 'maintain-resolution';
  if (profile === 'motion') return 'maintain-framerate';
  return 'balanced';
}

function hintFor(profile, media) {
  if (profile === 'text') return 'detail';
  if (profile === 'motion') return 'motion';
  return media === 'screen' ? 'detail' : 'motion';
}

function captureConstraints(soft = false) {
  const spec = resolutionSpec(quality.resolution);
  return {
    width: { ideal: spec.width },
    height: { ideal: spec.height },
    // "ideal" deixa o navegador entregar o mais perto que a tela/câmera conseguir;
    // o teto duro só é pedido no primeiro intento (com fallback macio se recusarem).
    frameRate: soft ? { ideal: quality.fps } : { ideal: quality.fps, max: quality.fps }
  };
}

async function captureScreenStream() {
  try {
    return await navigator.mediaDevices.getDisplayMedia({ video: captureConstraints(), audio: true });
  } catch (err) {
    if (!err || (err.name !== 'OverconstrainedError' && err.name !== 'TypeError')) throw err;
    return navigator.mediaDevices.getDisplayMedia({ video: captureConstraints(true), audio: true });
  }
}

async function captureCameraStream() {
  try {
    return await navigator.mediaDevices.getUserMedia({ video: captureConstraints(), audio: false });
  } catch (err) {
    if (!err || err.name !== 'OverconstrainedError') throw err;
    return navigator.mediaDevices.getUserMedia({ video: captureConstraints(true), audio: false });
  }
}

// Teto por espectador do "controle inteligente": quem está num quadradinho
// recebe menos resolução/fps/bitrate; quem está em tela grande recebe o teto cheio.
// Os degraus seguem as faixas do Go Live (até 4K/240 fps).
function smartCapForTile(height) {
  if (!(height > 0)) return null;
  if (height <= 240) return { height: 360, fps: 24 };
  if (height <= 432) return { height: 480, fps: 30 };
  if (height <= 576) return { height: 576, fps: 30 };
  if (height <= 720) return { height: 720, fps: 30 };
  if (height <= 1080) return { height: 1080, fps: 60 };
  if (height <= 1440) return { height: 1440, fps: 120 };
  if (height <= 2160) return { height: 2160, fps: 240 };
  return null;
}

function effectiveQualityFor(media, peerId) {
  const spec = resolutionSpec(quality.resolution);
  const base = {
    height: spec.height,
    fps: quality.fps,
    kbps: bitrateSpec(quality.bitrate).kbps,
    profile: quality.profile
  };
  if (!quality.smartQuality || media === 'mic' || !peerId) return base;
  const cap = viewCaps.get(`${peerId}|${media}`);
  if (!cap) return base;
  const limit = smartCapForTile(cap.height);
  if (!limit) return base;
  const height = Math.min(base.height, limit.height);
  const fps = Math.min(base.fps, limit.fps);
  // mesma fórmula do Go Live: reduz bitrate por altura^1.5 e fps^0.5
  const ratio = Math.pow(height / base.height, 1.5) * Math.pow(fps / base.fps, 0.5);
  const kbps = Math.max(180, Math.round((base.kbps * ratio) / 10) * 10);
  return { ...base, height, fps, kbps };
}

// Resolução aplicada na hora (ideal): trocar 1080p → 2K/4K renegocia o que a
// captura consegue entregar, sem reiniciar a transmissão nem pedir a tela de novo.
function applyTrackResolution(kind) {
  const spec = resolutionSpec(quality.resolution);
  const sig = `${spec.width}x${spec.height}`;
  const tracks = local[kind]?.stream?.getVideoTracks?.() || [];
  for (const track of tracks) {
    if (!track || track.readyState !== 'live') continue;
    if (trackResApplied.get(track) === sig) continue;
    trackResApplied.set(track, sig);
    let base = {};
    try {
      base = track.getConstraints ? track.getConstraints() || {} : {};
    } catch { /* ignore */ }
    try {
      const ret = track.applyConstraints({ ...base, width: { ideal: spec.width }, height: { ideal: spec.height } });
      if (ret && typeof ret.then === 'function') {
        ret.then(() => {
          // as dimensões reais da captura mudaram: recalcula o scaleResolutionDownBy
          for (const conn of outConns.values()) {
            if (conn.media === kind) applyQualityToConn(conn);
          }
        }).catch(() => {
          if (trackResApplied.get(track) === sig) trackResApplied.delete(track);
        });
      }
    } catch {
      if (trackResApplied.get(track) === sig) trackResApplied.delete(track);
    }
  }
}

function applyTrackFps(kind, fps) {
  const tracks = local[kind]?.stream?.getVideoTracks?.() || [];
  for (const track of tracks) {
    if (!track || track.readyState !== 'live') continue;
    if (trackFpsApplied.get(track) === fps) continue;
    trackFpsApplied.set(track, fps);
    let base = {};
    try {
      base = track.getConstraints ? track.getConstraints() || {} : {};
    } catch { /* ignore */ }
    const attempt = (frameRate) => {
      try {
        const ret = track.applyConstraints({ ...base, frameRate });
        if (ret && typeof ret.catch === 'function') return ret;
      } catch (err) {
        return Promise.reject(err);
      }
      return Promise.resolve();
    };
    attempt({ ideal: fps, max: fps })
      .catch(() => attempt({ ideal: fps }))
      .catch(() => {
        if (trackFpsApplied.get(track) === fps) trackFpsApplied.delete(track);
      });
  }
}

function applyQualityToConn(conn) {
  if (!conn || !conn.pc || conn.media === 'mic') return;
  const pc = conn.pc;
  if (!pc || pc.signalingState === 'closed') return;
  const eff = effectiveQualityFor(conn.media, conn.peerId);

  let senders = [];
  try {
    senders = pc.getSenders();
  } catch {
    return;
  }

  for (const sender of senders) {
    const track = sender.track;
    if (!track || track.kind !== 'video') continue;

    let settings = {};
    try {
      settings = track.getSettings ? track.getSettings() : {};
    } catch { /* ignore */ }
    const srcHeight = Number(settings.height) || resolutionSpec(quality.resolution).height;
    const scale = Math.round(Math.min(8, Math.max(1, srcHeight / eff.height)) * 100) / 100;

    const hint = hintFor(eff.profile, conn.media);
    if (track.contentHint !== hint) {
      try { track.contentHint = hint; } catch { /* ignore */ }
    }

    let params;
    try {
      params = sender.getParameters();
    } catch {
      continue;
    }
    if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
    params.encodings[0].active = true;
    params.encodings[0].maxBitrate = Math.round(eff.kbps * 1000);
    params.encodings[0].maxFramerate = eff.fps;
    params.encodings[0].scaleResolutionDownBy = scale;
    params.degradationPreference = degradationFor(eff.profile);

    const apply = (p) => {
      try {
        const ret = sender.setParameters(p);
        if (ret && typeof ret.catch === 'function') return ret;
      } catch (err) {
        return Promise.reject(err);
      }
      return Promise.resolve();
    };
    apply(params).catch(() => {
      // alguns navegadores recusam degradationPreference: tenta de novo sem ele
      if (!params.degradationPreference) return;
      const copy = { ...params, encodings: params.encodings.map((e) => ({ ...e })) };
      delete copy.degradationPreference;
      apply(copy).catch(() => {});
    });
  }

  applyTrackFps(conn.media, quality.fps);
}

function applyQualityToAll() {
  for (const conn of outConns.values()) applyQualityToConn(conn);
  applyTrackResolution('screen');
  applyTrackResolution('camera');
  applyTrackFps('screen', quality.fps);
  applyTrackFps('camera', quality.fps);
  syncQualityUi();
}

function setQuality(patch) {
  let changed = false;
  if (patch.resolution && patch.resolution !== quality.resolution && RESOLUTION_OPTIONS.some((o) => o.value === patch.resolution)) {
    quality.resolution = patch.resolution;
    changed = true;
  }
  if (patch.fps && patch.fps !== quality.fps && FPS_OPTIONS.includes(patch.fps)) {
    quality.fps = patch.fps;
    changed = true;
  }
  if (patch.bitrate && patch.bitrate !== quality.bitrate && BITRATE_OPTIONS.some((o) => o.value === patch.bitrate)) {
    quality.bitrate = patch.bitrate;
    changed = true;
  }
  if (patch.profile && patch.profile !== quality.profile && PROFILE_OPTIONS.some((o) => o.value === patch.profile)) {
    quality.profile = patch.profile;
    changed = true;
  }
  if (typeof patch.smartQuality === 'boolean' && patch.smartQuality !== quality.smartQuality) {
    quality.smartQuality = patch.smartQuality;
    changed = true;
  }
  let relayChanged = false;
  if (typeof patch.forceRelay === 'boolean' && patch.forceRelay !== quality.forceRelay) {
    quality.forceRelay = patch.forceRelay;
    changed = true;
    relayChanged = true;
  }
  if (!changed) {
    syncQualityUi();
    return;
  }
  persistQuality();
  if (relayChanged) {
    // a política de ICE só vale para conexões novas: refaz as minhas de saída e
    // pede para os outros refazerem as de saída deles para mim (assim as duas
    // pontas usam a política nova — relay de verdade, sem vazar IP direto)
    restartAllConnections();
    if (state.joined && state.ws && state.ws.readyState === WebSocket.OPEN) send({ type: 'refresh-conns' });
  }
  applyQualityToAll();
}

function restartOutgoingForPeer(peerId) {
  for (const [id, c] of [...outConns]) {
    if (c.peerId === peerId) closeConn(outConns, id);
  }
  for (const kind of ['screen', 'camera', 'mic']) {
    if (!local[kind].active) continue;
    startOutgoingForPeer(peerId, kind).catch((err) => console.error('[cosmic live] outgoing', err));
  }
}

// Só as conexões de saída (as que eu ofereço): as de entrada serão refeitas
// pelos outros quando receberem meu "refresh-conns" / novas ofertas.
function restartAllConnections() {
  for (const peerId of state.peers.keys()) restartOutgoingForPeer(peerId);
}

function onRefreshConns(msg) {
  if (!msg || typeof msg.from !== 'string' || msg.from === state.selfId) return;
  if (!state.peers.has(msg.from)) return;
  restartOutgoingForPeer(msg.from);
}

function observeRemoteTile(tile, peerId, media) {
  let last = -1;
  let timer = null;
  let closed = false;

  const report = () => {
    timer = null;
    if (closed || !tiles.has(tileKey(peerId, media))) return;
    const rect = tile.video.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const height = Math.round(rect.height * dpr);
    if (height <= 0) return;
    if (last > 0 && Math.abs(height - last) < Math.max(24, last * 0.08)) return;
    last = height;
    if (!state.joined || !state.selfId) return;
    send({ type: 'view-quality', to: peerId, media, height });
  };

  const schedule = () => {
    if (closed || timer) return;
    timer = setTimeout(report, 250);
  };

  if (typeof ResizeObserver === 'function') {
    tile.sizeObserver = new ResizeObserver(schedule);
    tile.sizeObserver.observe(tile.video);
  }
  window.addEventListener('resize', schedule);
  tile.cleanupSize = () => {
    closed = true;
    if (timer) clearTimeout(timer);
    timer = null;
    if (tile.sizeObserver) {
      tile.sizeObserver.disconnect();
      tile.sizeObserver = null;
    }
    window.removeEventListener('resize', schedule);
  };
  schedule();
}

function onViewQuality(msg) {
  if (!msg || typeof msg.from !== 'string' || msg.from === state.selfId) return;
  const media = msg.media === 'screen' || msg.media === 'camera' ? msg.media : '';
  if (!media) return;
  const height = Number(msg.height);
  if (!Number.isFinite(height) || height <= 0) return;
  const key = `${msg.from}|${media}`;
  const prev = viewCaps.get(key);
  if (prev && prev.height === height) return;
  viewCaps.set(key, { height });
  if (!quality.smartQuality) return;
  for (const conn of outConns.values()) {
    if (conn.peerId === msg.from && conn.media === media) applyQualityToConn(conn);
  }
}

let qualityUiReady = false;

function setQualityPanelOpen(open) {
  const panel = $('quality-panel');
  if (!panel) return;
  panel.hidden = !open;
  $('btn-quality').setAttribute('aria-expanded', open ? 'true' : 'false');
  if (open) syncQualityUi();
}

function syncQualityUi() {
  if (!qualityUiReady) return;
  const resSel = $('q-resolution');
  const fpsSel = $('q-fps');
  const bitSel = $('q-bitrate');
  resSel.value = quality.resolution;
  fpsSel.value = String(quality.fps);
  bitSel.value = quality.bitrate;
  $('q-smart').checked = quality.smartQuality;
  for (const btn of $('q-profile').querySelectorAll('.quality-profile')) {
    btn.setAttribute('aria-checked', btn.dataset.value === quality.profile ? 'true' : 'false');
  }
  $('q-profile-warning').hidden = !(quality.profile === 'text' && quality.fps > 30);

  const relayBox = $('q-force-relay');
  const relayRow = $('q-relay-row');
  const relayHint = $('q-force-relay-hint');
  relayBox.checked = quality.forceRelay && state.iceHasTurn;
  relayBox.disabled = !state.iceHasTurn;
  relayRow.dataset.unavailable = state.iceHasTurn ? 'false' : 'true';
  relayHint.textContent = state.iceHasTurn
    ? 'Força as transmissões a passar por um servidor TURN (relay), sem revelar seu IP. As opções de qualidade continuam valendo nas conexões relay, sem limite. Ao mudar, as conexões atuais são reiniciadas.'
    : 'Indisponível: nenhum servidor TURN configurado. Defina TURN_URLS no servidor para usar.';

  const spec = resolutionSpec(quality.resolution);
  const kbps = bitrateSpec(quality.bitrate).kbps;
  const bitLabel = kbps >= 1000 ? `~${kbps / 1000} Mbps` : `~${kbps} kbps`;
  $('quality-summary').textContent = `${spec.label} · ${quality.fps} fps · ${bitLabel}`;
  $('btn-quality').title = `Qualidade da transmissão — ${spec.label} · ${quality.fps} fps · ${bitLabel}`;
}

function initQualityUi() {
  if (qualityUiReady) return;
  qualityUiReady = true;

  const resSel = $('q-resolution');
  resSel.innerHTML = '';
  for (const o of RESOLUTION_OPTIONS) {
    const opt = document.createElement('option');
    opt.value = o.value;
    opt.textContent = o.label;
    resSel.append(opt);
  }

  const fpsSel = $('q-fps');
  fpsSel.innerHTML = '';
  for (const fps of FPS_OPTIONS) {
    const opt = document.createElement('option');
    opt.value = String(fps);
    opt.textContent = `${fps} fps`;
    fpsSel.append(opt);
  }

  const bitSel = $('q-bitrate');
  bitSel.innerHTML = '';
  for (const o of BITRATE_OPTIONS) {
    const opt = document.createElement('option');
    opt.value = o.value;
    opt.textContent = o.label;
    bitSel.append(opt);
  }

  const profWrap = $('q-profile');
  profWrap.innerHTML = '';
  for (const o of PROFILE_OPTIONS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'quality-profile';
    btn.dataset.value = o.value;
    btn.setAttribute('role', 'radio');
    const strong = document.createElement('strong');
    strong.textContent = o.label;
    const small = document.createElement('small');
    small.textContent = o.hint;
    btn.append(strong, small);
    btn.addEventListener('click', () => setQuality({ profile: o.value }));
    profWrap.append(btn);
  }

  resSel.addEventListener('change', () => setQuality({ resolution: resSel.value }));
  fpsSel.addEventListener('change', () => setQuality({ fps: Number(fpsSel.value) }));
  bitSel.addEventListener('change', () => setQuality({ bitrate: bitSel.value }));
  $('q-smart').addEventListener('change', (ev) => setQuality({ smartQuality: Boolean(ev.target.checked) }));
  $('q-force-relay').addEventListener('change', (ev) => {
    if (!state.iceHasTurn) {
      ev.target.checked = false;
      syncQualityUi();
      return;
    }
    setQuality({ forceRelay: Boolean(ev.target.checked) });
  });

  $('btn-quality').addEventListener('click', () => {
    setQualityPanelOpen($('quality-panel').hidden);
  });
  $('quality-close').addEventListener('click', () => setQualityPanelOpen(false));
  document.addEventListener('pointerdown', (ev) => {
    const panel = $('quality-panel');
    if (panel.hidden) return;
    const target = ev.target;
    if (panel.contains(target) || $('btn-quality').contains(target)) return;
    setQualityPanelOpen(false);
  });
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && !$('quality-panel').hidden) setQualityPanelOpen(false);
  });

  syncQualityUi();
}

/* ------------------------------------------------------------------ */
/* Mídia local (tela, câmera, microfone)                               */
/* ------------------------------------------------------------------ */

function syncControlButtons() {
  $('btn-screen').setAttribute('aria-pressed', local.screen.active ? 'true' : 'false');
  $('btn-camera').setAttribute('aria-pressed', local.camera.active ? 'true' : 'false');
  $('btn-mic').setAttribute('aria-pressed', local.mic.active ? 'true' : 'false');
  $('btn-screen-label').textContent = local.screen.active ? 'Parar tela' : 'Tela';
  renderParticipants();
}

function announceSharing() {
  const screen = local.screen.active;
  const camera = local.camera.active;
  send({ type: 'sharing', sharing: screen || camera, screen, camera });
}

function announceMic() {
  send({ type: 'mic', mic: local.mic.active });
}

async function toggleScreen() {
  if (local.screen.active) {
    await stopLocal('screen');
    return;
  }
  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getDisplayMedia !== 'function') {
    toast('Seu navegador não suporta compartilhamento de tela.');
    return;
  }
  const btn = $('btn-screen');
  btn.disabled = true;
  try {
    const stream = await captureScreenStream();
    local.screen.stream = stream;
    local.screen.active = true;

    const [videoTrack] = stream.getVideoTracks();
    if (videoTrack) {
      videoTrack.addEventListener('ended', () => {
        // usuário parou pelo aviso do navegador
        if (local.screen.active) stopLocal('screen');
      });
    }

    ensureOwnTile('screen');
    syncControlButtons();
    announceSharing();
    await Promise.all([...state.peers.keys()].map((peerId) => startOutgoingForPeer(peerId, 'screen')));
    if (state.peers.size === 0) toast('Você está transmitindo. Quem entrar na sala já vê.');
  } catch (err) {
    if (err && (err.name === 'NotAllowedError' || err.name === 'AbortError')) {
      // usuário cancelou o seletor de tela: sem erro
    } else if (err && err.name === 'NotFoundError') {
      toast('Nenhuma tela disponível para compartilhar.');
    } else {
      console.error('[cosmic live] getDisplayMedia', err);
      toast('Não foi possível compartilhar a tela.');
    }
  } finally {
    btn.disabled = false;
    syncControlButtons();
  }
}

async function toggleCamera() {
  if (local.camera.active) {
    await stopLocal('camera');
    return;
  }
  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
    toast('Seu navegador não suporta acesso à câmera.');
    return;
  }
  const btn = $('btn-camera');
  btn.disabled = true;
  try {
    const stream = await captureCameraStream();
    local.camera.stream = stream;
    local.camera.active = true;
    for (const track of stream.getVideoTracks()) {
      track.addEventListener('ended', () => {
        if (local.camera.active) stopLocal('camera');
      });
    }
    ensureOwnTile('camera');
    syncControlButtons();
    announceSharing();
    await Promise.all([...state.peers.keys()].map((peerId) => startOutgoingForPeer(peerId, 'camera')));
  } catch (err) {
    if (err && err.name === 'NotAllowedError') {
      toast('Permissão de câmera negada. Libere o acesso no navegador e tente de novo.');
    } else if (err && err.name === 'NotFoundError') {
      toast('Nenhuma câmera encontrada neste dispositivo.');
    } else {
      console.error('[cosmic live] getUserMedia câmera', err);
      toast('Não foi possível ligar a câmera.');
    }
  } finally {
    btn.disabled = false;
    syncControlButtons();
  }
}

async function toggleMic() {
  if (local.mic.active) {
    await stopLocal('mic');
    return;
  }
  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
    toast('Seu navegador não suporta acesso ao microfone.');
    return;
  }
  const btn = $('btn-mic');
  btn.disabled = true;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: false
    });
    local.mic.stream = stream;
    local.mic.active = true;
    for (const track of stream.getAudioTracks()) {
      track.addEventListener('ended', () => {
        if (local.mic.active) stopLocal('mic');
      });
    }
    syncControlButtons();
    announceMic();
    await Promise.all([...state.peers.keys()].map((peerId) => startOutgoingForPeer(peerId, 'mic')));
  } catch (err) {
    if (err && err.name === 'NotAllowedError') {
      toast('Permissão de microfone negada. Libere o acesso no navegador e tente de novo.');
    } else if (err && err.name === 'NotFoundError') {
      toast('Nenhum microfone encontrado neste dispositivo.');
    } else {
      console.error('[cosmic live] getUserMedia microfone', err);
      toast('Não foi possível ligar o microfone.');
    }
  } finally {
    btn.disabled = false;
    syncControlButtons();
  }
}

async function stopLocal(kind) {
  const item = local[kind];
  if (!item.active) return;
  item.active = false;

  closeOutgoingByMedia(kind);
  if (kind === 'screen' || kind === 'camera') removeOwnTile(kind);

  const stream = item.stream;
  item.stream = null;
  if (stream) {
    try {
      for (const track of stream.getTracks()) track.stop();
    } catch { /* ignore */ }
  }

  if (kind === 'mic') announceMic();
  else announceSharing();
  syncControlButtons();
}

function stopAllLocal() {
  for (const kind of ['screen', 'camera', 'mic']) {
    const item = local[kind];
    if (!item) continue;
    item.active = false;
    if (kind === 'screen' || kind === 'camera') removeOwnTile(kind);
    if (item.stream) {
      try {
        for (const track of item.stream.getTracks()) track.stop();
      } catch { /* ignore */ }
    }
    item.stream = null;
  }
}

$('btn-screen').addEventListener('click', toggleScreen);
$('btn-camera').addEventListener('click', toggleCamera);
$('btn-mic').addEventListener('click', toggleMic);

/* ------------------------------------------------------------------ */
/* Chat                                                                */
/* ------------------------------------------------------------------ */

function ensureChatEmpty() {
  const box = $('chat-messages');
  if (state.messages.length === 0) {
    chatEmptyEl.hidden = false;
  } else {
    chatEmptyEl.hidden = true;
  }
  if (!chatEmptyEl.isConnected) box.append(chatEmptyEl);
}

function scrollChat(force = false) {
  const box = $('chat-messages');
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 140;
  if (force || nearBottom) box.scrollTop = box.scrollHeight;
}

function onChatMessage(msg) {
  if (!msg || typeof msg.text !== 'string') return;
  const message = {
    id: msg.id || `${Date.now()}-${Math.random()}`,
    from: msg.from,
    name: typeof msg.name === 'string' ? msg.name : 'Convidado',
    nameColor: typeof msg.nameColor === 'string' ? msg.nameColor : '#c4b5fd',
    text: msg.text.slice(0, 800),
    ts: Number(msg.ts) || Date.now()
  };
  appendMessage(message, true);
  ensureChatEmpty();
  scrollChat();
}

function appendMessage(message, live) {
  if (state.messages.length >= MAX_CHAT_MESSAGES) {
    state.messages.shift();
    const first = $('chat-messages').querySelector('.chat-msg');
    if (first) first.remove();
  }
  state.messages.push(message);

  const own = message.from === state.selfId;
  const wrap = document.createElement('div');
  wrap.className = 'chat-msg' + (own ? ' own' : '');

  const header = document.createElement('div');
  header.className = 'chat-author';

  const author = document.createElement('span');
  author.style.color = message.nameColor || '#c4b5fd';
  author.textContent = own ? `${message.name} (você)` : message.name;

  const time = document.createElement('span');
  time.className = 'chat-time';
  time.textContent = formatTime(message.ts);

  header.append(author, time);

  const text = document.createElement('p');
  text.className = 'chat-text';
  text.textContent = message.text;

  wrap.append(header, text);
  $('chat-messages').insertBefore(wrap, chatEmptyEl);
}

let chatBlockedTimer = null;
function showChatBlocked(text) {
  const el = $('chat-blocked');
  el.textContent = text;
  el.hidden = false;
  clearTimeout(chatBlockedTimer);
  chatBlockedTimer = setTimeout(() => { el.hidden = true; }, 4500);
}

$('chat-input').addEventListener('input', () => {
  $('chat-send').disabled = !$('chat-input').value.trim() || !state.joined;
});

$('chat-form').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const input = $('chat-input');
  const text = input.value.replace(/\r\n?/g, '\n').trim();
  if (!text || !state.joined) return;
  if (!send({ type: 'chat', text: text.slice(0, 800) })) {
    toast('Sem conexão com o servidor.');
    return;
  }
  input.value = '';
  $('chat-send').disabled = true;
  input.focus();
});

/* ------------------------------------------------------------------ */
/* Topbar / convite / sair                                             */
/* ------------------------------------------------------------------ */

async function copyText(text, okMsg, failMsg) {
  try {
    await navigator.clipboard.writeText(text);
    toast(okMsg);
  } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.append(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      toast(ok ? okMsg : failMsg);
    } catch {
      toast(failMsg);
    }
  }
}

function roomCode() {
  const code = String(state.handle || '').slice(-6);
  return /^\d{6}$/.test(code) ? code : '';
}

function syncRoomCodeLabel() {
  const code = roomCode();
  const label = $('room-code-label');
  if (label) label.textContent = code || 'Código';
  const btn = $('copy-code');
  if (btn) btn.disabled = !code;
}

$('copy-invite').addEventListener('click', () => {
  const url = IS_STATIC
    ? new URL(`./watch.html?room=${encodeURIComponent(state.handle)}`, location.href).href
    : `${location.origin}/watch/${encodeURIComponent(state.handle)}`;
  copyText(url, 'Link de convite copiado!', 'Copie o endereço da página para convidar.');
});

$('copy-code').addEventListener('click', () => {
  const code = roomCode();
  if (!code) { toast('Código da sala ainda não disponível.'); return; }
  copyText(code, `Código ${code} copiado!`, `O código da sala é ${code}.`);
});

function leaveRoom() {
  state.manualLeave = true;
  clearTimeout(state.reconnectTimer);
  try { stopAllLocal(); } catch { /* ignore */ }
  try { send({ type: 'leave' }); } catch { /* ignore */ }
  try { state.ws?.close(); } catch { /* ignore */ }
  state.ws = null;
  location.href = IS_STATIC ? './index.html' : '/';
}

$('leave-btn').addEventListener('click', leaveRoom);

window.addEventListener('pagehide', () => {
  state.manualLeave = true;
  try { stopAllLocal(); } catch { /* ignore */ }
  try { state.ws?.close(); } catch { /* ignore */ }
});

/* ------------------------------------------------------------------ */
/* Início                                                              */
/* ------------------------------------------------------------------ */

initQualityUi();

init().catch((err) => {
  console.error('[cosmic live] init', err);
  showFatalError('Algo deu errado', 'Não foi possível carregar a sala. Recarregue a página para tentar de novo.');
});
