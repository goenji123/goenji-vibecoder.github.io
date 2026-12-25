// cosmic live — configuração do modo estático (GitHub Pages).
//
// Sinalização: PeerJS Cloud (0.peerjs.com), serviço público e gratuito, sem cadastro.
// STUN do Google + TURN público gratuito do OpenRelay (o TURN do PeerJS foi desligado).
// Se um dia quiser usar um TURN seu, troque/adiciona entradas em iceServers.
window.COSMIC_STATIC = {
  peer: {
    host: '0.peerjs.com',
    port: 443,
    secure: true,
    path: '/',
    debug: 0
  },
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    {
      urls: [
        'turn:openrelay.metered.ca:80',
        'turn:openrelay.metered.ca:443',
        'turns:openrelay.metered.ca:443?transport=tcp'
      ],
      username: 'openrelayproject',
      credential: 'openrelayproject'
    }
  ]
};
