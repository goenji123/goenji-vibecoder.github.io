/* Cosmic Live — fundo estrelado + interações (Goenji 2026-12-25).
   Estrelas pontuais contidas, parallax leve, estrela cadente rara,
   explosão curta ao transmitir. Sem nebulosa/glow: preto chapado. */
(() => {
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const canvas = document.createElement('canvas');
  canvas.id = 'cosmic-stars';
  canvas.setAttribute('aria-hidden', 'true');
  document.body.prepend(canvas);
  const ctx = canvas.getContext('2d');
  let W = 0, H = 0, stars = [], raf = 0, mx = 0, my = 0, tx = 0, ty = 0;
  let burst = 0, shooting = null, nextShoot = performance.now() + 7000 + Math.random() * 6000;

  function resize() {
    const dpr = Math.min(devicePixelRatio || 1, 1.5);
    W = innerWidth; H = innerHeight;
    canvas.width = W * dpr; canvas.height = H * dpr;
    canvas.style.width = W + 'px'; canvas.style.height = H + 'px';
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const n = Math.min(480, Math.round(W * H / 3000));
    stars = Array.from({ length: n }, () => ({
      x: Math.random() * W, y: Math.random() * H,
      r: Math.random() < .12 ? 1.4 + Math.random() * .7 : .5 + Math.random() * .9,
      depth: .25 + Math.random() * .75,
      phase: Math.random() * Math.PI * 2,
      speed: .4 + Math.random() * .9,
      purple: Math.random() < .18, spark: Math.random() < .045,
    }));
    if (reduced) draw(0);
  }

  function draw(now) {
    ctx.clearRect(0, 0, W, H);
    mx += (tx - mx) * .04; my += (ty - my) * .04;
    const cx = W / 2, cy = H / 2;
    for (const s of stars) {
      const tw = reduced ? .85 : .62 + .38 * Math.sin(now * .001 * s.speed + s.phase);
      let x = s.x + mx * 10 * s.depth;
      let y = s.y + my * 7 * s.depth + (reduced ? 0 : (now * .0016 * s.depth) % H);
      if (y > H + 2) y -= H + 4;
      if (burst > 0) {
        const dx = x - cx, dy = y - cy, d = Math.hypot(dx, dy) || 1;
        const push = burst * 46 * s.depth * Math.max(0, 1 - d / Math.max(W, H));
        x += dx / d * push; y += dy / d * push;
      }
      ctx.globalAlpha = tw * (.6 + .4 * s.depth);
      ctx.fillStyle = s.purple ? '#c9a3ec' : '#f5f2fa';
      ctx.beginPath(); ctx.arc(x, y, s.r, 0, Math.PI * 2); ctx.fill();
      if (s.spark) {
        const L = 5 + 3 * tw;
        ctx.strokeStyle = ctx.fillStyle; ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x - L, y); ctx.lineTo(x + L, y);
        ctx.moveTo(x, y - L); ctx.lineTo(x, y + L);
        ctx.stroke();
      }
    }
    ctx.globalAlpha = 1;
    if (!reduced && !shooting && now > nextShoot) {
      shooting = { x: W * (.15 + Math.random() * .6), y: H * Math.random() * .3, t: now };
    }
    if (shooting) {
      const p = (now - shooting.t) / 850;
      if (p >= 1) { shooting = null; nextShoot = now + 9000 + Math.random() * 8000; }
      else {
        const x = shooting.x + p * 190, y = shooting.y + p * 84;
        const grad = ctx.createLinearGradient(x - 74, y - 33, x, y);
        grad.addColorStop(0, 'rgba(201,163,236,0)');
        grad.addColorStop(1, `rgba(245,242,250,${.85 * (1 - p)})`);
        ctx.strokeStyle = grad; ctx.lineWidth = 1.6; ctx.lineCap = 'round';
        ctx.beginPath(); ctx.moveTo(x - 74, y - 33); ctx.lineTo(x, y); ctx.stroke();
      }
    }
    if (burst > 0) burst = Math.max(0, burst - .016);
    if (!reduced && !document.hidden) raf = requestAnimationFrame(draw);
  }

  addEventListener('resize', resize);
  addEventListener('pointermove', (e) => {
    tx = e.clientX / Math.max(W, 1) - .5;
    ty = e.clientY / Math.max(H, 1) - .5;
    const card = e.target.closest?.('.ctrl,.feature,.btn-primary,.gate-card,.hero-card');
    if (card) {
      const r = card.getBoundingClientRect();
      card.style.setProperty('--mx', ((e.clientX - r.left) / r.width * 100) + '%');
      card.style.setProperty('--my', ((e.clientY - r.top) / r.height * 100) + '%');
    }
  }, { passive: true });
  document.addEventListener('visibilitychange', () => {
    cancelAnimationFrame(raf);
    if (!document.hidden && !reduced) raf = requestAnimationFrame(draw);
  });

  /* Animação ao transmitir: anel saindo do botão + estrelas explodem
     um instante + faixa da onda dele varre o palco. Não mexe na lógica
     do watch.js — só escuta o clique e o estado real (aria-pressed). */
  function launchFx(btn) {
    if (reduced) return;
    burst = 1;
    const ring = document.createElement('span');
    ring.className = 'launch-ring';
    const r = btn.getBoundingClientRect();
    ring.style.left = (r.left + r.width / 2) + 'px';
    ring.style.top = (r.top + r.height / 2) + 'px';
    document.body.append(ring);
    setTimeout(() => ring.remove(), 950);
    const stage = document.querySelector('.stage-area');
    if (stage) {
      stage.classList.remove('launching'); void stage.offsetWidth;
      stage.classList.add('launching');
      setTimeout(() => stage.classList.remove('launching'), 1100);
    }
  }
  const screenBtn = document.getElementById('btn-screen');
  if (screenBtn) {
    screenBtn.addEventListener('click', () => {
      if (screenBtn.getAttribute('aria-pressed') !== 'true') launchFx(screenBtn);
    });
    new MutationObserver(() => {
      if (screenBtn.getAttribute('aria-pressed') === 'true') {
        document.body.classList.add('is-live');
      } else document.body.classList.remove('is-live');
    }).observe(screenBtn, { attributes: true, attributeFilter: ['aria-pressed'] });
  }
  const createBtn = document.getElementById('create-btn');
  if (createBtn) createBtn.addEventListener('click', () => { if (!createBtn.disabled) launchFx(createBtn); });

  resize();
  if (!reduced) raf = requestAnimationFrame(draw);
})();
