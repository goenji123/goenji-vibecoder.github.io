// Hub do Goenji — micro-interações estilo UI Moments, sem biblioteca.
const cards = [...document.querySelectorAll(".card")];
const vazio = document.getElementById("vazio");
const busca = document.getElementById("busca");
const navBtns = [...document.querySelectorAll(".nav-item")];
const navInd = document.querySelector(".nav-ind");
const live = document.getElementById("resultado-live");
const reduzido = matchMedia("(prefers-reduced-motion: reduce)").matches;
let filtro = "todos";
let visiveisAntes = new Set(cards);

const normalizar = (s) =>
  (s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

function moverIndicador() {
  const ativo = navBtns.find((b) => b.classList.contains("is-active"));
  if (!ativo || !navInd) return;
  navInd.style.width = ativo.offsetWidth + "px";
  navInd.style.transform = `translateX(${ativo.offsetLeft}px)`;
}

function aplicar(animar = true) {
  const termo = normalizar(busca?.value).trim();
  // FLIP: guarda posição de quem estava visível
  const antes = new Map();
  if (animar && !reduzido)
    for (const c of cards) if (!c.hidden) antes.set(c, c.getBoundingClientRect());

  const visiveis = new Set();
  for (const card of cards) {
    const okCat = filtro === "todos" || card.dataset.cat === filtro;
    const texto = normalizar((card.dataset.nome || "") + " " + card.textContent);
    const mostrar = okCat && (!termo || texto.includes(termo));
    card.hidden = !mostrar;
    if (mostrar) visiveis.add(card);
  }
  if (vazio) vazio.hidden = visiveis.size > 0;
  if (live) live.textContent = visiveis.size + " projeto(s) visível(is)";

  if (animar && !reduzido) {
    for (const card of visiveis) {
      const de = antes.get(card);
      const para = card.getBoundingClientRect();
      if (de) {
        const dx = de.left - para.left, dy = de.top - para.top;
        if (dx || dy)
          card.animate(
            [{ transform: `translate(${dx}px,${dy}px)` }, { transform: "none" }],
            { duration: 340, easing: "cubic-bezier(.16,1,.3,1)" }
          );
      } else if (!visiveisAntes.has(card)) {
        card.animate(
          [
            { opacity: 0, transform: "translateY(8px) scale(.98)", filter: "blur(4px)" },
            { opacity: 1, transform: "none", filter: "blur(0)" },
          ],
          { duration: 300, easing: "cubic-bezier(.16,1,.3,1)" }
        );
      }
    }
  }
  visiveisAntes = visiveis;

  const params = new URLSearchParams();
  if (filtro !== "todos") params.set("f", filtro);
  if (termo) params.set("q", busca.value.trim());
  history.replaceState(null, "", params.size ? "#" + params : location.pathname);
}

function ativar(btn, animar = true) {
  navBtns.forEach((b) => {
    b.classList.toggle("is-active", b === btn);
    b.setAttribute("aria-pressed", b === btn ? "true" : "false");
  });
  filtro = btn.dataset.filter;
  moverIndicador();
  aplicar(animar);
}

navBtns.forEach((btn) => btn.addEventListener("click", () => ativar(btn)));
busca?.addEventListener("input", () => aplicar(false));

// estado vindo do hash (#f=app&q=cosmic)
const hash = new URLSearchParams(location.hash.slice(1));
if (hash.get("q") && busca) busca.value = hash.get("q");
const btnInicial = navBtns.find((b) => b.dataset.filter === hash.get("f"));
if (btnInicial) ativar(btnInicial, false); else aplicar(false);
requestAnimationFrame(moverIndicador);
addEventListener("resize", moverIndicador);

// atalhos: Ctrl+K ou / focam a busca, Esc limpa
addEventListener("keydown", (e) => {
  const digitando = /INPUT|TEXTAREA/.test(document.activeElement?.tagName || "");
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
    e.preventDefault(); busca?.focus(); busca?.select();
  } else if (e.key === "/" && !digitando) {
    e.preventDefault(); busca?.focus();
  } else if (e.key === "Escape" && digitando && busca) {
    busca.value = ""; aplicar(false); busca.blur();
  }
});

// spotlight verde nos cards (rAF, só ponteiro fino)
if (matchMedia("(hover:hover) and (pointer:fine)").matches && !reduzido) {
  for (const card of cards) {
    let pendente = false;
    card.addEventListener("pointermove", (e) => {
      if (pendente) return;
      pendente = true;
      requestAnimationFrame(() => {
        const r = card.getBoundingClientRect();
        card.style.setProperty("--mx", ((e.clientX - r.left) / r.width) * 100 + "%");
        card.style.setProperty("--my", ((e.clientY - r.top) / r.height) * 100 + "%");
        pendente = false;
      });
    });
  }
  // CTA magnético leve
  const cta = document.querySelector(".cta");
  cta?.addEventListener("pointermove", (e) => {
    const r = cta.getBoundingClientRect();
    const x = (e.clientX - r.left - r.width / 2) * 0.25;
    const y = (e.clientY - r.top - r.height / 2) * 0.35;
    cta.style.transform = `translate(${x}px,${y}px)`;
  });
  cta?.addEventListener("pointerleave", () => { cta.style.transform = ""; });
  cta?.addEventListener("pointerdown", () => {
    cta.dataset.base = cta.style.transform;
    cta.style.transform = (cta.dataset.base || "") + " scale(.97)";
  });
  cta?.addEventListener("pointerup", () => { cta.style.transform = cta.dataset.base || ""; });
}

// contadores reais, sem número hardcoded dessincronizando
const livres = document.getElementById("count-livres");
if (livres) livres.textContent = cards.filter((c) => c.dataset.cat === "livre").length;
const ano = document.getElementById("ano");
if (ano) ano.textContent = new Date().getFullYear();
