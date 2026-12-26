// cosmic live — configuração do modo estático (GitHub Pages).
//
// Sinalização: PeerJS Cloud (0.peerjs.com), serviço público e gratuito, sem cadastro.
// STUN (Google + Cloudflare) + TURN público gratuito do OpenRelay.
// ATENÇÃO: o host antigo openrelay.metered.ca com login/senha fixos foi
// DESCONTINUADO (passou a resolver para IP blackhole e travava o ICE — tela
// preta no convidado). O endpoint sem cadastro que a Metered mantém hoje é o
// staticauth, com credencial temporária estilo coturn: o peer-room.js calcula
// username=validade e credential=HMAC-SHA1(segredo público, username).
// Se um dia quiser usar um TURN seu, troque/adiciona entradas em iceServers.
window.COSMIC_STATIC = {
  // sinalização de mídia: 'mqtt-direct' (tópico por peer, sem repasse do
  // host) ou 'host-relay' (caminho antigo, rollback de 1 linha)
  mediaSignal: 'mqtt-direct',
  peer: {
    host: '0.peerjs.com',
    port: 443,
    secure: true,
    path: '/',
    debug: 0
  },
  iceServers: [
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] },
    {
      urls: [
        'turn:staticauth.openrelay.metered.ca:80',
        'turn:staticauth.openrelay.metered.ca:443',
        'turn:staticauth.openrelay.metered.ca:443?transport=tcp',
        'turns:staticauth.openrelay.metered.ca:443?transport=tcp'
      ],
      // segredo PÚBLICO documentado pela Metered para o endpoint staticauth;
      // a credencial de verdade é gerada na hora pelo peer-room.js
      staticAuthSecret: 'openrelayprojectsecret'
    }
  ]
};
