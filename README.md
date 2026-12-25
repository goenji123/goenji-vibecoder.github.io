# GOENJI — site

Site estático do Goenji, hospedado no GitHub Pages.
Um site só: página inicial guardando tudo, cada app na sua subpasta.

- `index.html` — página inicial / hub
- `cosmic-live/` — Cosmic Live (compartilhar tela), aguardando os arquivos do app
- `style.css` / `script.js` — visual e comportamento

Pra adicionar um app novo: criar uma pasta com `index.html` dentro
e um card novo no `index.html` principal.

## Como adicionar um card (obrigatório)
- `data-cat`: categoria do filtro (`app` ou `livre`)
- `data-nome`: palavras de busca (sem acento também funciona)
- Sem esses dois, o card quebra filtro/busca.

## Publicação
GitHub Pages no repo `goenji123.github.io` (público, raiz do repo).
Enquanto o repo não existir, o site roda local: `python3 -m http.server --directory .`
