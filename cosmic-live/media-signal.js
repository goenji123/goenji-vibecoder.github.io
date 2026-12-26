// cosmic live — sinalização de mídia direta por MQTT, tópico por peer.
//
// Antes o signal de mídia (oferta/answer/candidatos) passava pelo repasse
// do host no transporte que o convidado usou pra entrar (MQTT ou PeerJS,
// alternando a cada reconexão), com descartes silenciosos no caminho.
// Agora cada participante tem um mediaId (uuid gerado na página, anunciado
// no register; o host só repassa o mapa sessão->mediaId) e assina a
// própria caixa:
//
//   cosmic-live/v1/<sha256(handle)[:40]>/media/<mediaId>
//
// Envelope: { id, from, to, seq, ts, msg: { type:'signal'|'signal-ack', data } }
// O Bus multi-broker (signal-mqtt.js) publica em todos os brokers de pé,
// com QoS1 + retransmissão sem PUBACK e fila quando nenhum broker está de
// pé. O repasse pelo host continua como fallback (watch.js decide).
(function () {
  'use strict';
  if (typeof window === 'undefined') return;

  function create(opts) {
    const handle = opts.handle;
    const mediaId = opts.mediaId;
    const onSignal = opts.onSignal || (() => {});
    const onAck = opts.onAck || (() => {});
    let bus = null;
    let base = null;
    let seq = 0;
    const stats = { sent: 0, received: 0, acksSent: 0, acksReceived: 0, droppedForeign: 0 };

    const ready = (async () => {
      if (!window.CosmicMqtt) return false;
      const key = await window.CosmicMqtt.topicKey(handle);
      base = 'cosmic-live/v1/' + key;
      bus = new window.CosmicMqtt.Bus('media');
      bus.on(base + '/media/' + mediaId, (env) => {
        if (!env || env.to !== mediaId || !env.from || env.from === mediaId || !env.msg) {
          stats.droppedForeign += 1;
          return;
        }
        if (env.msg.type === 'signal') {
          stats.received += 1;
          try { onSignal(env.from, env.msg.data, env); } catch (err) { console.warn('[cosmic live] media signal', err); }
        } else if (env.msg.type === 'signal-ack') {
          stats.acksReceived += 1;
          try { onAck(env.from, env.msg.data, env); } catch (err) { console.warn('[cosmic live] media ack', err); }
        }
      });
      return bus.waitUp(15000);
    })();

    function publish(to, type, data) {
      if (!bus || !base || !to || to === mediaId) return 0;
      seq += 1;
      const env = {
        id: window.CosmicMqtt.uuid(),
        from: mediaId,
        to,
        seq,
        ts: Date.now(),
        msg: { type, data }
      };
      const sent = bus.publish(base + '/media/' + to, env, { qos: 1 });
      if (sent > 0) {
        if (type === 'signal') stats.sent += 1; else stats.acksSent += 1;
      }
      return sent;
    }

    return {
      mediaId,
      ready,
      stats,
      sendSignal(toMediaId, data) { return publish(toMediaId, 'signal', data); },
      sendAck(toMediaId, data) { return publish(toMediaId, 'signal-ack', data); },
      brokersUp() { return bus ? bus.upCount : 0; },
      close() { try { bus && bus.close(); } catch { /* ignore */ } }
    };
  }

  window.CosmicMediaSignal = { create };
})();
