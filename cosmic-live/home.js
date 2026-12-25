// cosmic live (versão estática / GitHub Pages) — página inicial:
// criar sala privada ou entrar por link/código. Tudo roda no navegador, sem
// servidor próprio: a sala é hospedada pelo PeerJS Cloud quando o criador
// abre a página da sala (watch.html?room=...).

const $ = (id) => document.getElementById(id);

const createForm = $('create-form');
const nameInput = $('name-input');
const roomInput = $('room-input');
const createBtn = $('create-btn');
const createError = $('create-error');

let toastTimer = null;
function toast(message) {
  const el = $('toast');
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3000);
}

try {
  const saved = sessionStorage.getItem('cosmic:name') || '';
  if (saved) nameInput.value = saved.slice(0, 24);
} catch { /* ignore */ }

function validateCreate() {
  const ok = nameInput.value.trim().length > 0 && roomInput.value.trim().length >= 2;
  createBtn.disabled = !ok;
  if (ok) hideCreateError();
  return ok;
}

function showCreateError(message) {
  createError.textContent = message;
  createError.hidden = false;
}

function hideCreateError() {
  createError.hidden = true;
  createError.textContent = '';
}

/* ---------- geração de sala no navegador (mesmo formato do servidor) ---------- */

function slugifyRoomName(name) {
  const slug = String(name ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '')
    .slice(0, 21);
  return slug || 'SALA';
}

function randomRoomCode() {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return String(buf[0] % 1_000_000).padStart(6, '0');
}

function randomOwnerKey() {
  const bytes = new Uint8Array(18);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function newRoomHandle(roomName) {
  return `priv-${slugifyRoomName(roomName)}-${randomRoomCode()}`;
}

nameInput.addEventListener('input', () => {
  try { sessionStorage.setItem('cosmic:name', nameInput.value.trim().slice(0, 24)); } catch { /* ignore */ }
  validateCreate();
});
roomInput.addEventListener('input', validateCreate);
validateCreate();

createForm.addEventListener('submit', (ev) => {
  ev.preventDefault();
  if (!validateCreate()) return;

  const name = nameInput.value.replace(/\s+/g, ' ').trim().slice(0, 24);
  const roomName = roomInput.value.replace(/\s+/g, ' ').trim().slice(0, 32);

  createBtn.disabled = true;
  createBtn.textContent = 'Criando sala…';
  hideCreateError();

  try {
    const handle = newRoomHandle(roomName);
    const key = handle.toLowerCase();
    const ownerKey = randomOwnerKey();
    sessionStorage.setItem('cosmic:name', name);
    sessionStorage.setItem('cosmic:owner:' + key, ownerKey);
    sessionStorage.setItem('cosmic:room:' + key, JSON.stringify({ name: roomName, createdAt: Date.now() }));
    location.href = `./watch.html?room=${encodeURIComponent(handle)}&auto=1`;
  } catch (err) {
    showCreateError('Não foi possível criar a sala neste navegador. Verifique se o armazenamento da sessão está liberado.');
    createBtn.disabled = false;
    createBtn.textContent = 'Criar sala e entrar';
  }
});

/* ---------- selo de status (sem contador global no modo estático) ---------- */

function setStatusBadge() {
  const badge = $('people-badge');
  if (badge) badge.textContent = 'Salas privadas ao vivo';
}

setStatusBadge();

/* ---------- entrar por link ou código ---------- */

function extractHandle(input) {
  let s = String(input || '').trim();
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      const fromQuery = (u.searchParams.get('room') || '').trim();
      if (fromQuery) return fromQuery.slice(0, 80);
      const parts = u.pathname.split('/').filter(Boolean).map((p) => {
        try { return decodeURIComponent(p); } catch { return p; }
      });
      const i = parts.lastIndexOf('watch');
      if (i >= 0 && parts[i + 1]) return parts[i + 1].slice(0, 80);
      return '';
    } catch {
      return '';
    }
  }
  // link relativo do tipo ./watch.html?room=...
  const fromQuery = s.match(/[?&]room=([^&#]+)/i);
  if (fromQuery) {
    try { return decodeURIComponent(fromQuery[1]).slice(0, 80); } catch { return fromQuery[1].slice(0, 80); }
  }
  // caminho antigo tipo /watch/xxx
  const m = s.match(/\/watch\/([^/?#]+)/i);
  if (m) {
    try { return decodeURIComponent(m[1]).slice(0, 80); } catch { return m[1].slice(0, 80); }
  }
  s = s.split(/[?#]/)[0].replace(/^\/+|\/+$/g, '');
  if (/^watch\.html?$/i.test(s)) return '';
  return s.slice(0, 80);
}

function openJoinForm() {
  if ($('join-form')) return;
  const hero = document.querySelector('.hero');
  if (!hero) return;
  const wrap = document.createElement('form');
  wrap.id = 'join-form';
  wrap.className = 'card';
  wrap.style.cssText = 'width:100%;max-width:520px;padding:16px 18px;display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:14px';
  wrap.autocomplete = 'off';
  wrap.innerHTML =
    '<span style="font-size:.86rem;font-weight:600;color:#d4d4d8;flex:0 0 auto">Recebeu um convite?</span>' +
    '<input id="join-input" class="input" type="text" placeholder="Cole o link ou o código da sala" style="flex:1 1 200px;min-width:0" aria-label="Link ou código da sala">' +
    '<button class="btn btn-ghost" type="submit">Entrar</button>';
  hero.append(wrap);

  wrap.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const handle = extractHandle($('join-input').value);
    if (!handle) {
      toast('Cole o link ou o código da sala.');
      return;
    }
    location.href = `./watch.html?room=${encodeURIComponent(handle)}`;
  });
}

openJoinForm();
