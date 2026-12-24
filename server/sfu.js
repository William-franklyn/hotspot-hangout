// sfu.js
// The SFU (Selective Forwarding Unit): mediasoup, free and open source,
// running on the presenter's own laptop. No cloud account, no monthly fee.
//
// Why: peer-to-peer WebRTC made the host browser encode and upload a
// separate copy of the screen for EVERY viewer, so quality collapsed as
// viewers increased. With the SFU the host publishes ONCE (with simulcast:
// 360p + 720p + 1080p layers in one publish) and mediasoup forwards the
// right layer to each viewer without re-encoding. Adding viewers costs the
// SFU and the Wi-Fi, not extra host encodes.
//
// The old modes stay as fallbacks: "rtc" (direct peer-to-peer), "video"
// (WebM relay) and "frames" (JPEG, for browsers without WebRTC).

import * as mediasoup from 'mediasoup';

const RTC_MIN = Number(process.env.HH_RTC_MIN_PORT || 40000);
const RTC_MAX = Number(process.env.HH_RTC_MAX_PORT || 40100);

export class SfuHub {
  // getIface: () => the LAN interface viewers use to reach this laptop.
  // onProducer / onProducerClosed: tell the relay to notify everyone.
  constructor({ getIface, onProducer, onProducerClosed }) {
    this.getIface = getIface;
    this.onProducer = onProducer || (() => {});
    this.onProducerClosed = onProducerClosed || (() => {});
    this.ready = false;
    this.error = null;
    this.worker = null;
    this.router = null;
    // peerKey ('host' or a viewer id) -> { send, recv, producers, consumers }
    this.peers = new Map();
    // producerId -> { id, peerKey, role, name, kind, source }
    this.producers = new Map();
    this.initPromise = this.init().catch((e) => {
      this.error = e;
      console.error('[sfu] mediasoup unavailable, SFU mode off:', e.message);
    });
  }

  async init() {
    this.worker = await mediasoup.createWorker({
      logLevel: 'warn',
      rtcMinPort: RTC_MIN,
      rtcMaxPort: RTC_MAX,
    });
    this.worker.on('died', () => {
      this.ready = false;
      console.error('[sfu] mediasoup worker died, SFU mode off');
    });
    this.router = await this.worker.createRouter({
      mediaCodecs: [
        { kind: 'audio', mimeType: 'audio/opus', clockRate: 48000, channels: 2 },
        {
          kind: 'video', mimeType: 'video/VP8', clockRate: 90000,
          parameters: { 'x-google-start-bitrate': 1000 },
        },
        {
          kind: 'video', mimeType: 'video/H264', clockRate: 90000,
          parameters: {
            'packetization-mode': 1, 'profile-level-id': '42e01f',
            'level-asymmetry-allowed': 1, 'x-google-start-bitrate': 1000,
          },
        },
      ],
    });
    this.ready = true;
    console.log(`[sfu] mediasoup ready, media UDP/TCP ${RTC_MIN}-${RTC_MAX}`);
  }

  peer(peerKey) {
    let p = this.peers.get(peerKey);
    if (!p) {
      p = { send: null, recv: null, producers: new Map(), consumers: new Map() };
      this.peers.set(peerKey, p);
    }
    return p;
  }

  producerList() {
    return [...this.producers.values()];
  }

  async makeTransport() {
    const ip = this.getIface()?.ip || '127.0.0.1';
    return this.router.createWebRtcTransport({
      listenInfos: [
        { protocol: 'udp', ip: '0.0.0.0', announcedAddress: ip },
        { protocol: 'tcp', ip: '0.0.0.0', announcedAddress: ip },
      ],
      enableUdp: true,
      enableTcp: true,
      preferUdp: true,
      initialAvailableOutgoingBitrate: 6000000,
    });
  }

  // One request from a browser. ctx: { role, name, canTalk: () => boolean }
  async handle(peerKey, ctx, method, data = {}) {
    await this.initPromise;
    if (!this.ready) throw new Error('SFU unavailable on this laptop');
    const peer = this.peer(peerKey);

    switch (method) {
      case 'getCaps':
        return { rtpCapabilities: this.router.rtpCapabilities, producers: this.producerList() };

      case 'createTransport': {
        const transport = await this.makeTransport();
        if (data.direction === 'send') peer.send = transport;
        else peer.recv = transport;
        return {
          id: transport.id,
          iceParameters: transport.iceParameters,
          iceCandidates: transport.iceCandidates,
          dtlsParameters: transport.dtlsParameters,
        };
      }

      case 'connectTransport': {
        const t = data.direction === 'send' ? peer.send : peer.recv;
        if (!t) throw new Error('no transport');
        await t.connect({ dtlsParameters: data.dtlsParameters });
        return {};
      }

      case 'produce': {
        const source = data.appData?.source;
        // The server decides who may publish what, not the browser page.
        // The host publishes the screen; a viewer may publish only their
        // mic, and only while the host allows them to talk.
        if (ctx.role === 'host') {
          if (source !== 'screen') throw new Error('host may only publish the screen');
        } else {
          if (source !== 'mic' || data.kind !== 'audio') throw new Error('viewers may only publish their mic');
          if (!ctx.canTalk()) throw new Error('talking is not allowed right now');
        }
        if (!peer.send) throw new Error('no send transport');
        const producer = await peer.send.produce({
          kind: data.kind,
          rtpParameters: data.rtpParameters,
          appData: { source },
        });
        peer.producers.set(producer.id, producer);
        const info = {
          id: producer.id, peerKey, role: ctx.role, name: ctx.name,
          kind: producer.kind, source,
        };
        this.producers.set(producer.id, info);
        producer.on('transportclose', () => this.forgetProducer(peerKey, producer.id));
        this.onProducer(info);
        return { id: producer.id };
      }

      case 'closeProducer': {
        this.closeProducer(peerKey, data.producerId);
        return {};
      }

      case 'consume': {
        const info = this.producers.get(data.producerId);
        if (!info) throw new Error('producer gone');
        if (info.peerKey === peerKey) throw new Error('cannot consume your own stream');
        // Only the host hears viewer mics. Viewers never receive each
        // other's mics through the SFU.
        if (info.source === 'mic' && ctx.role !== 'host') throw new Error('viewer mics go to the host only');
        if (!this.router.canConsume({ producerId: data.producerId, rtpCapabilities: data.rtpCapabilities })) {
          throw new Error('cannot consume this stream');
        }
        if (!peer.recv) throw new Error('no recv transport');
        const consumer = await peer.recv.consume({
          producerId: data.producerId,
          rtpCapabilities: data.rtpCapabilities,
          paused: true,
        });
        peer.consumers.set(consumer.id, consumer);
        consumer.on('transportclose', () => peer.consumers.delete(consumer.id));
        consumer.on('producerclose', () => peer.consumers.delete(consumer.id));
        // Start on the middle simulcast layer; the viewer can ask for high
        // or low and mediasoup switches the forwarded layer live.
        try { await consumer.setPreferredLayers({ spatialLayer: 1, temporalLayer: 2 }); } catch {}
        return {
          id: consumer.id,
          producerId: data.producerId,
          kind: consumer.kind,
          rtpParameters: consumer.rtpParameters,
          type: consumer.type,
          producerPaused: consumer.producerPaused,
        };
      }

      case 'resumeConsumer': {
        await peer.consumers.get(data.consumerId)?.resume();
        return {};
      }

      case 'setLayer': {
        const c = peer.consumers.get(data.consumerId);
        if (c) await c.setPreferredLayers({ spatialLayer: Number(data.spatialLayer), temporalLayer: 2 });
        return { currentLayers: c?.currentLayers || null };
      }

      default:
        throw new Error(`unknown SFU method ${method}`);
    }
  }

  forgetProducer(peerKey, producerId) {
    const peer = this.peers.get(peerKey);
    peer?.producers.delete(producerId);
    if (this.producers.delete(producerId)) this.onProducerClosed(producerId);
  }

  closeProducer(peerKey, producerId) {
    const peer = this.peers.get(peerKey);
    const producer = peer?.producers.get(producerId);
    if (producer) producer.close();
    this.forgetProducer(peerKey, producerId);
  }

  // Host took the mic away (or talk mode changed): close that viewer's mic
  // producer at the SFU so no audio can flow, whatever their page does.
  closeViewerMics(viewerId) {
    const peer = this.peers.get(viewerId);
    if (!peer) return;
    for (const id of [...peer.producers.keys()]) this.closeProducer(viewerId, id);
  }

  closePeer(peerKey) {
    const peer = this.peers.get(peerKey);
    if (!peer) return;
    for (const id of [...peer.producers.keys()]) this.forgetProducer(peerKey, id);
    peer.send?.close();
    peer.recv?.close();
    this.peers.delete(peerKey);
  }

  // Per-viewer layer/score for the Network Inspector.
  statsFor(peerKey) {
    const peer = this.peers.get(peerKey);
    if (!peer) return null;
    for (const c of peer.consumers.values()) {
      if (c.kind === 'video') {
        return { layer: c.currentLayers?.spatialLayer ?? null, score: c.score ?? null };
      }
    }
    return { layer: null, score: null };
  }

  summary() {
    let consumers = 0;
    for (const p of this.peers.values()) consumers += p.consumers.size;
    return { ready: this.ready, producers: this.producers.size, consumers };
  }

  close() {
    for (const key of [...this.peers.keys()]) this.closePeer(key);
    this.worker?.close();
    this.ready = false;
  }
}
