// sfu-client.js: browser side of the SFU, shared by host and viewer pages.
// Signaling rides the existing WebSocket (sfu_request / sfu_response); media
// goes browser -> mediasoup on the presenter's laptop -> browser over UDP.

import { Device } from '/mediasoup-client/index.js';

export class SfuClient {
  // send: (obj) => void, sends a JSON message on the page's WebSocket.
  constructor(send) {
    this.send = send;
    this.seq = 0;
    this.pending = new Map();
    this.device = null;
    this.sendTransport = null;
    this.recvTransport = null;
    this.producers = new Map(); // my producerId -> Producer
    this.consumers = new Map(); // producerId -> { consumer, info }
    this.known = new Map(); // producerId -> info from the server
    this.onConsumer = () => {}; // (info, consumer) => void
    this.onProducerClosed = () => {}; // (producerId, info) => void
  }

  request(method, data = {}) {
    return new Promise((resolve, reject) => {
      const reqId = ++this.seq;
      this.pending.set(reqId, { resolve, reject });
      this.send({ type: 'sfu_request', reqId, method, data });
    });
  }

  // Feed every WebSocket JSON message here; returns true if it was SFU's.
  async handleMessage(msg) {
    if (msg.type === 'sfu_response') {
      const p = this.pending.get(msg.reqId);
      if (!p) return true;
      this.pending.delete(msg.reqId);
      if (msg.ok) p.resolve(msg.data);
      else p.reject(new Error(msg.error));
      return true;
    }
    if (msg.type === 'sfu_producers') {
      for (const info of msg.producers) this.known.set(info.id, info);
      await this.consumeKnown();
      return true;
    }
    if (msg.type === 'sfu_new_producer') {
      this.known.set(msg.producer.id, msg.producer);
      await this.consumeKnown();
      return true;
    }
    if (msg.type === 'sfu_producer_closed') {
      const info = this.known.get(msg.producerId);
      this.known.delete(msg.producerId);
      const entry = this.consumers.get(msg.producerId);
      if (entry) {
        entry.consumer.close();
        this.consumers.delete(msg.producerId);
      }
      this.onProducerClosed(msg.producerId, info);
      return true;
    }
    return false;
  }

  async ensureDevice() {
    if (this.device) return;
    const { rtpCapabilities, producers } = await this.request('getCaps');
    for (const info of producers) this.known.set(info.id, info);
    this.device = new Device();
    await this.device.load({ routerRtpCapabilities: rtpCapabilities });
  }

  async ensureSendTransport() {
    await this.ensureDevice();
    if (this.sendTransport) return this.sendTransport;
    this.sendTransport = this.device.createSendTransport(
      await this.request('createTransport', { direction: 'send' }),
    );
    this.sendTransport.on('connect', async ({ dtlsParameters }, cb, errCb) => {
      try {
        await this.request('connectTransport', { direction: 'send', dtlsParameters });
        cb();
      } catch (e) { errCb(e); }
    });
    this.sendTransport.on('produce', async ({ kind, rtpParameters, appData }, cb, errCb) => {
      try {
        const { id } = await this.request('produce', { kind, rtpParameters, appData });
        cb({ id });
      } catch (e) { errCb(e); }
    });
    return this.sendTransport;
  }

  async ensureRecvTransport() {
    await this.ensureDevice();
    if (this.recvTransport) return this.recvTransport;
    this.recvTransport = this.device.createRecvTransport(
      await this.request('createTransport', { direction: 'recv' }),
    );
    this.recvTransport.on('connect', async ({ dtlsParameters }, cb, errCb) => {
      try {
        await this.request('connectTransport', { direction: 'recv', dtlsParameters });
        cb();
      } catch (e) { errCb(e); }
    });
    return this.recvTransport;
  }

  async publish(track, source, encodings) {
    const transport = await this.ensureSendTransport();
    const producer = await transport.produce({
      track,
      encodings,
      codecOptions: { videoGoogleStartBitrate: 1000 },
      appData: { source },
    });
    this.producers.set(producer.id, producer);
    return producer;
  }

  async unpublish(producerId) {
    if (!producerId) return;
    try { await this.request('closeProducer', { producerId }); } catch {}
    this.producers.get(producerId)?.close();
    this.producers.delete(producerId);
  }

  // Consume every producer the server told us about that we can take.
  // want(info) decides: viewers take the host screen, the host takes mics.
  async consumeKnown(want) {
    if (want) this.want = want;
    want = this.want || (() => true);
    if (!this.device) return;
    for (const [producerId, info] of this.known) {
      if (this.consumers.has(producerId) || !want(info)) continue;
      try {
        await this.consume(producerId, info);
      } catch (e) {
        console.warn('SFU consume failed', e);
      }
    }
  }

  async consume(producerId, info) {
    const transport = await this.ensureRecvTransport();
    const data = await this.request('consume', {
      producerId,
      rtpCapabilities: this.device.rtpCapabilities,
    });
    const consumer = await transport.consume(data);
    this.consumers.set(producerId, { consumer, info });
    await this.request('resumeConsumer', { consumerId: consumer.id });
    this.onConsumer(info, consumer);
    return consumer;
  }

  async setLayer(producerId, spatialLayer) {
    const entry = this.consumers.get(producerId);
    if (!entry) return;
    await this.request('setLayer', { consumerId: entry.consumer.id, spatialLayer });
  }

  close() {
    for (const p of this.producers.values()) p.close();
    for (const { consumer } of this.consumers.values()) consumer.close();
    this.sendTransport?.close();
    this.recvTransport?.close();
    this.producers.clear();
    this.consumers.clear();
    this.device = null;
    this.sendTransport = null;
    this.recvTransport = null;
  }
}
