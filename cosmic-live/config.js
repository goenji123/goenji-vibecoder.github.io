// cosmic live — configuração do modo estático (GitHub Pages).
//
// Sinalização: PeerJS Cloud (0.peerjs.com), serviço público e gratuito, sem cadastro.
// STUN/TURN: servidores públicos gratuitos do PeerJS + STUN do Google.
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
        'turn:eu-0.turn.peerjs.com:3478',
        'turn:eu-0.turn.peerjs.com:3478?transport=tcp',
        'turn:us-0.turn.peerjs.com:3478',
        'turn:us-0.turn.peerjs.com:3478?transport=tcp'
      ],
      username: 'peerjs',
      credential: 'peerjsp'
    }
  ]
};
