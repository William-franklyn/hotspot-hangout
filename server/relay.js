// relay.js
// Layer 4/7: a WebSocket hub running over TCP.
// One "host" (the presenter's browser) pushes media; many "viewers" receive it.
// For every viewer we keep live network stats: RTT, jitter, throughput,
// dropped messages (backpressure) and NAT grouping.
//
// "rtc" viewers are different: their video does NOT pass through this server.
// It goes straight from the host's browser to the viewer's browser over
// WebRTC (RTP over UDP). For them the server is only the "signaling" channel:
// it passes the offer, answer and ICE candidates back and forth so the two
// browsers can find each other.

import crypto from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import { sameSubnet } from './net-utils.js';
import { SfuHub } from './sfu.js';

const MSG_VIDEO = 0x01; // WebM chunk from MediaRecorder (depends on previous chunks)
const MSG_FRAME = 0x02; // standalone JPEG image (independent of other frames)
const MSG_AUDIO = 0x03; // raw PCM audio for frames-mode viewers (iPhone), which can't play WebM sound

// Frames-mode viewers get a mix of JPEG pictures and PCM audio on one socket,
// so each message they receive starts with a 1-byte tag telling them which it is.
const AUDIO_BACKLOG_LIMIT = 400 * 1024;

const VIDEO_BACKLOG_LIMIT = 1.5 * 1024 * 1024; // bytes waiting in a viewer's TCP send buffer
const FRAME_BACKLOG_LIMIT = 300 * 1024;
const VIDEO_CACHE_LIMIT = 4 * 1024 * 1024; // keep chunks so late joiners can catch up
const PING_EVERY_MS = 1000;
const MODES = ['sfu', 'rtc', 'video', 'frames'];
const TALK_MODES = ['off', 'hand', 'all']; // who may use their mic: nobody, approved hands, everyone
const QUESTION_MAX_CHARS = 300;
const QUESTION_GAP_MS = 2000; // one question per viewer every 2 s, so nobody can flood the host

export function isLoopback(addr = '') {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

export function cleanIp(addr = '') {
  return addr.startsWith('::ffff:') ? addr.slice(7) : addr;
}

// In online mode, internet visitors arrive through the Cloudflare tunnel, which
// connects to us FROM this laptop (127.0.0.1). So "came from localhost" is no
// longer proof that it's the presenter. Cloudflare always adds the visitor's
// real address in a cf-connecting-ip header, so its presence means "remote".
export function viaTunnel(req) {
  return Boolean(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for']);
}

// True only for the presenter on this machine, never for a tunnel visitor.
export function isHostRequest(req) {
  return isLoopback(req.socket.remoteAddress) && !viaTunnel(req);
}

// The visitor's real IP: Cloudflare's header for tunnel visitors, else the socket.
export function clientIp(req) {
  const cf = req.headers['cf-connecting-ip'];
  return cf ? String(cf).trim() : cleanIp(req.socket.remoteAddress);
}

export class RelayHub {
  constructor(httpServer, { getPin, getIface, maxRtc = 6, sfu = true }) {
    this.getPin = getPin;
    this.getIface = getIface;
    // WebRTC is peer-to-peer, so the host laptop encodes one separate copy of
    // the video for EVERY rtc viewer. Past this many, new viewers are told to
    // use the relay modes instead, so the laptop's CPU and upload don't choke.
    this.maxRtc = maxRtc;
    // Talking back. The host decides at the start (and any time later):
    //   off  = viewers can only watch and type questions
    //   hand = a viewer raises a hand, the host approves them one by one
    //   all  = every WebRTC viewer may turn on their mic
    this.talkMode = 'off';
    this.httpServers = [];
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 });
    this.host = null;
    this.viewers = new Map(); // id -> viewer record

    // Video stream state. An "epoch" = one MediaRecorder run (one init segment).
    this.epoch = 0;
    this.mime = 'video/webm;codecs=vp8';
    this.videoCache = []; // [init segment, chunk, chunk, ...] for the current epoch
    this.videoCacheBytes = 0;
    this.lastFrame = null;
    this.audioRate = 0; // PCM sample rate the host is sending, 0 = no audio for frames viewers
    this.live = false;
    this.restartTimer = null;

    // The SFU: host publishes once, mediasoup forwards to every sfu viewer.
    // If mediasoup cannot start on this laptop, sfu viewers fall back to rtc.
    this.sfu = sfu ? new SfuHub({
      getIface,
      onProducer: (info) => this.broadcastSfuProducer(info),
      onProducerClosed: (producerId) => {
        this.sendJson(this.host, { type: 'sfu_producer_closed', producerId });
        for (const v of this.viewers.values()) this.sendJson(v.ws, { type: 'sfu_producer_closed', producerId });
      },
    }) : null;
    this.attach(httpServer);
    this.pingTimer = setInterval(() => this.tick(), PING_EVERY_MS);
  }

  // The same hub can listen on several servers (plain HTTP and HTTPS).
  attach(server) {
    this.httpServers.push(server);
    server.on('upgrade', (req, socket, head) => this.onUpgrade(req, socket, head));
  }

  // ---- HTTP Upgrade handshake (HTTP/1.1 101 Switching Protocols) ----
  onUpgrade(req, socket, head) {
    const url = new URL(req.url, 'http://x');
    const reject = (code, text) => {
      socket.write(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    };
    if (url.pathname !== '/ws') return reject(404, 'Not Found');

    const role = url.searchParams.get('role');
    if (role === 'host' && !isHostRequest(req)) return reject(403, 'Forbidden');
    if (role === 'viewer') {
      const pin = this.getPin();
      if (pin && url.searchParams.get('pin') !== pin) return reject(401, 'Unauthorized');
    }
    if (role !== 'host' && role !== 'viewer') return reject(400, 'Bad Request');

    this.wss.handleUpgrade(req, socket, head, (ws) => {
      if (role === 'host') this.attachHost(ws);
      else this.attachViewer(ws, req, url.searchParams);
    });
  }

  // ---------------- host ----------------
  attachHost(ws) {
    if (this.host) this.host.close(4001, 'Replaced by a new host tab');
    this.host = ws;
    console.log('[relay] host connected');
    this.sendDemand(this.countMode('video') > 0);
    this.sendJson(ws, { type: 'talk_mode', mode: this.talkMode });
    if (this.sfu) this.sendJson(ws, { type: 'sfu_producers', producers: this.sfu.producerList() });

    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        const type = data[0];
        const payload = data.subarray(1);
        if (type === MSG_VIDEO) this.onVideoChunk(payload);
        else if (type === MSG_FRAME) this.onFrame(payload);
        else if (type === MSG_AUDIO) this.onAudio(payload);
        return;
      }
      let msg;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (msg.type === 'video_start') {
        // Host started a fresh MediaRecorder: new epoch, everyone resyncs.
        this.epoch += 1;
        this.mime = msg.mime || this.mime;
        this.videoCache = [];
        this.videoCacheBytes = 0;
        this.live = true;
        for (const v of this.viewers.values()) {
          if (v.mode !== 'video') continue;
          v.synced = true;
          v.lagging = false;
          this.sendJson(v.ws, { type: 'video_start', mime: this.mime, epoch: this.epoch });
        }
      } else if (msg.type === 'audio_meta') {
        // Host announces the PCM format (sample rate). Pass it to frames viewers
        // so they can set up playback before the first audio chunk arrives.
        this.audioRate = Number(msg.rate) || 0;
        for (const v of this.viewers.values()) {
          if (v.mode === 'frames') this.sendJson(v.ws, { type: 'audio_meta', rate: this.audioRate });
        }
      } else if (msg.type === 'live') {
        this.live = true;
      } else if (msg.type === 'stopped') {
        this.stopStream();
      } else if (msg.type === 'talk_mode' && TALK_MODES.includes(msg.mode)) {
        this.setTalkMode(msg.mode);
      } else if (msg.type === 'allow_talk') {
        const v = this.viewers.get(msg.id);
        if (v) {
          v.approved = Boolean(msg.allow);
          if (v.approved) v.hand = false; // their hand was answered
          this.sendTalk(v);
        }
      } else if (msg.type === 'signal') {
        // WebRTC signaling, host -> one viewer. We only pass it along.
        const v = this.viewers.get(msg.to);
        if (v && v.mode === 'rtc') this.sendJson(v.ws, { type: 'signal', data: msg.data });
      } else if (msg.type === 'sfu_request') {
        this.onSfuRequest('host', { role: 'host', name: 'Host', canTalk: () => true }, ws, msg);
      }
    });

    ws.on('close', () => {
      if (this.host === ws) {
        this.host = null;
        console.log('[relay] host disconnected');
        this.sfu?.closePeer('host');
        this.stopStream();
      }
    });
  }

  // ---------------- talking back ----------------
  setTalkMode(mode) {
    this.talkMode = mode;
    if (mode !== 'hand') for (const v of this.viewers.values()) v.approved = false;
    for (const v of this.viewers.values()) this.sendTalk(v);
    this.sendJson(this.host, { type: 'talk_mode', mode });
  }

  // May this viewer send their mic right now? The server decides, not the
  // viewer's page, so a modified page can't give itself permission. (The host
  // browser also ignores audio from anyone the server hasn't allowed.)
  canTalk(v) {
    if (v.mode !== 'rtc' && v.mode !== 'sfu') return false; // the mic travels over WebRTC (direct or via the SFU)
    return this.talkMode === 'all' || (this.talkMode === 'hand' && v.approved);
  }

  // Tell one viewer what they're allowed to do.
  sendTalk(v) {
    const allowed = this.canTalk(v);
    if (!allowed) {
      v.talking = false;
      this.sfu?.closeViewerMics(v.id);
    }
    this.sendJson(v.ws, { type: 'talk', allowed, mode: this.talkMode, hand: v.hand });
  }

  onQuestion(v, text) {
    const now = Date.now();
    const clean = String(text || '').replace(/\s+/g, ' ').trim().slice(0, QUESTION_MAX_CHARS);
    if (!clean) return;
    if (now - v.lastQuestionAt < QUESTION_GAP_MS) {
      this.sendJson(v.ws, { type: 'question_ack', ok: false, reason: 'Too fast, wait a moment' });
      return;
    }
    v.lastQuestionAt = now;
    this.sendJson(this.host, { type: 'question', from: v.id, name: v.name, text: clean, at: now });
    this.sendJson(v.ws, { type: 'question_ack', ok: Boolean(this.host) });
  }

  stopStream() {
    this.live = false;
    this.videoCache = [];
    this.videoCacheBytes = 0;
    this.lastFrame = null;
    this.audioRate = 0;
    for (const v of this.viewers.values()) this.sendJson(v.ws, { type: 'stopped' });
  }

  // Send a tagged binary message to a frames-mode viewer: 1-byte type + payload.
  // (Video-mode viewers get raw WebM with no tag, so this is frames-only.)
  sendTagged(v, tag, payload) {
    if (v.ws.readyState !== WebSocket.OPEN) return;
    const out = Buffer.allocUnsafe(payload.length + 1);
    out[0] = tag;
    payload.copy(out, 1);
    this.sendBinary(v, out);
  }

  onVideoChunk(chunk) {
    const copy = Buffer.from(chunk);
    if (this.videoCacheBytes < VIDEO_CACHE_LIMIT) {
      this.videoCache.push(copy);
      this.videoCacheBytes += copy.length;
    }
    for (const v of this.viewers.values()) {
      if (v.mode !== 'video' || !v.synced) continue;
      // Video chunks depend on each other, so we cannot just skip one.
      // If this viewer's TCP buffer is too full, mark it lagging and stop
      // sending until the next epoch (a fresh keyframe) instead.
      if (v.ws.bufferedAmount > VIDEO_BACKLOG_LIMIT) {
        v.synced = false;
        v.lagging = true;
        v.dropped += 1;
        this.scheduleRestart();
        continue;
      }
      this.sendBinary(v, copy);
    }
  }

  onFrame(jpeg) {
    this.lastFrame = Buffer.from(jpeg);
    for (const v of this.viewers.values()) {
      if (v.mode !== 'frames') continue;
      // Each JPEG stands alone, so dropping one for a slow viewer is harmless:
      // the next frame replaces it. (Same idea as UDP media: newest data wins.)
      if (v.ws.bufferedAmount > FRAME_BACKLOG_LIMIT) {
        v.dropped += 1;
        continue;
      }
      this.sendTagged(v, MSG_FRAME, this.lastFrame);
    }
  }

  // PCM audio for frames-mode viewers (iPhone). Like JPEG frames, audio chunks
  // are time-sensitive: if a viewer is backed up, skip this chunk rather than
  // queue it, so sound stays close to live instead of drifting later and later.
  onAudio(pcm) {
    const buf = Buffer.from(pcm);
    for (const v of this.viewers.values()) {
      if (v.mode !== 'frames') continue;
      if (v.ws.bufferedAmount > AUDIO_BACKLOG_LIMIT) {
        v.dropped += 1;
        continue;
      }
      this.sendTagged(v, MSG_AUDIO, buf);
    }
  }

  // Ask the host for a new MediaRecorder epoch, but not more than every 3 s.
  scheduleRestart() {
    if (this.restartTimer) return;
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      this.sendDemand(true);
    }, 800);
  }

  sendDemand(restart = false) {
    if (!this.host || this.host.readyState !== WebSocket.OPEN) return;
    this.sendJson(this.host, {
      type: 'demand',
      video: this.countMode('video'),
      frames: this.countMode('frames'),
      rtc: this.countMode('rtc'),
      sfu: this.countMode('sfu'),
      sfuReady: Boolean(this.sfu?.ready),
      // The host opens one RTCPeerConnection per id in this list (and closes
      // any it has for ids that are gone), each one to a viewer it reaches by IP.
      rtcPeers: [...this.viewers.values()].filter((v) => v.mode === 'rtc').map((v) => ({ id: v.id, ip: v.ip })),
      restart,
    });
  }

  countMode(mode) {
    let n = 0;
    for (const v of this.viewers.values()) if (v.mode === mode) n++;
    return n;
  }

  // ---------------- viewers ----------------
  attachViewer(ws, req, params) {
    const id = crypto.randomBytes(3).toString('hex');
    const ip = clientIp(req);
    const v = {
      id,
      ws,
      ip,
      port: req.socket.remotePort, // the viewer's ephemeral TCP source port
      name: (params.get('name') || '').trim().slice(0, 24) || `viewer-${id}`,
      mode: MODES.includes(params.get('mode')) ? params.get('mode') : 'video',
      userAgent: String(req.headers['user-agent'] || '').slice(0, 80),
      joinedAt: Date.now(),
      synced: false,
      lagging: false,
      rtt: null,
      rttAvg: null,
      jitter: 0,
      pingSeq: 0,
      pending: new Map(), // seq -> send time
      lost: 0,
      bytesSent: 0,
      bytesWindow: 0,
      kbps: 0,
      dropped: 0,
      hand: false, // raised hand, waiting for the host
      approved: false, // host said yes (used in "hand" talk mode)
      talking: false, // viewer reports their mic is on
      lastQuestionAt: 0,
    };
    if (v.mode === 'rtc' && this.countMode('rtc') >= this.maxRtc) {
      // Too many peer-to-peer streams already. Tell the viewer to reconnect in
      // a relay mode, where the host encodes once for everybody.
      this.sendJson(ws, { type: 'rtc_full', max: this.maxRtc });
      ws.close(4002, 'WebRTC is full');
      return;
    }
    this.viewers.set(id, v);
    console.log(`[relay] viewer ${v.name} joined from ${ip}:${v.port} (${v.mode}), total ${this.viewers.size}`);
    this.sendJson(ws, { type: 'hello', id, ip, port: v.port });

    if (v.mode === 'video') {
      if (this.live && this.videoCache.length && this.videoCacheBytes < VIDEO_CACHE_LIMIT) {
        // Late joiner: replay this epoch from its init segment, viewer jumps to the live edge.
        v.synced = true;
        this.sendJson(ws, { type: 'video_start', mime: this.mime, epoch: this.epoch, catchUp: true });
        for (const c of this.videoCache) this.sendBinary(v, c);
      } else if (this.live) {
        this.scheduleRestart();
      }
    } else if (v.mode === 'frames') {
      // Frames viewer: tell it the audio format (if any) so it can start playback,
      // then give it the most recent picture right away.
      if (this.audioRate) this.sendJson(ws, { type: 'audio_meta', rate: this.audioRate });
      if (this.lastFrame) this.sendTagged(v, MSG_FRAME, this.lastFrame);
    }
    if (!this.live) this.sendJson(ws, { type: 'stopped' });
    if (v.mode === 'sfu' && this.sfu) {
      this.sendJson(ws, { type: 'sfu_producers', producers: this.sfu.producerList() });
    }
    this.sendTalk(v);
    this.sendDemand(false);

    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      let msg;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (msg.type === 'pong') this.onPong(v, msg);
      else if (msg.type === 'question') this.onQuestion(v, msg.text);
      else if (msg.type === 'hand') {
        v.hand = Boolean(msg.up) && !this.canTalk(v);
        this.sendTalk(v);
      } else if (msg.type === 'talking') {
        v.talking = Boolean(msg.on) && this.canTalk(v);
      }
      // WebRTC signaling, viewer -> host. We add the viewer's IP as the server
      // sees it, which helps the host when the browser hides its local address.
      else if (msg.type === 'signal' && v.mode === 'rtc') {
        this.sendJson(this.host, { type: 'signal', from: id, ip: v.ip, data: msg.data });
      } else if (msg.type === 'sfu_request' && v.mode === 'sfu') {
        this.onSfuRequest(id, { role: 'viewer', name: v.name, canTalk: () => this.canTalk(v) }, ws, msg);
      }
    });
    const bye = () => {
      if (!this.viewers.has(id)) return;
      this.viewers.delete(id);
      this.sfu?.closePeer(id);
      console.log(`[relay] viewer ${v.name} left, total ${this.viewers.size}`);
      this.sendDemand(false);
    };
    ws.on('close', bye);
    ws.on('error', bye);
  }

  // Application-level ping. We put our own timestamp in the message and the
  // viewer echoes it, so RTT = now - timestamp. This measures the full path:
  // Wi-Fi, any chained hotspot, TCP queues and the browser's event loop.
  onPong(v, msg) {
    const sentAt = v.pending.get(msg.seq);
    if (sentAt === undefined) return;
    v.pending.delete(msg.seq);
    const rtt = Date.now() - sentAt;
    if (v.rtt !== null) {
      // RFC 3550 style smoothed jitter: J = J + (|D| - J) / 16
      v.jitter += (Math.abs(rtt - v.rtt) - v.jitter) / 16;
    }
    v.rtt = rtt;
    // Exponentially weighted moving average, like TCP's SRTT (RFC 6298, alpha = 1/8)
    v.rttAvg = v.rttAvg === null ? rtt : v.rttAvg + (rtt - v.rttAvg) / 8;
  }

  sendBinary(v, buf) {
    if (v.ws.readyState !== WebSocket.OPEN) return;
    v.ws.send(buf, { binary: true });
    v.bytesSent += buf.length;
    v.bytesWindow += buf.length;
  }

  sendJson(ws, obj) {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
  }

  // Runs once per second: send pings, compute throughput, push stats to host.
  tick() {
    const now = Date.now();
    for (const v of this.viewers.values()) {
      // Pings older than 5 s with no pong count as lost.
      for (const [seq, t] of v.pending) {
        if (now - t > 5000) {
          v.pending.delete(seq);
          v.lost += 1;
        }
      }
      v.pingSeq += 1;
      v.pending.set(v.pingSeq, now);
      // We also tell the viewer its last measured RTT so it can show it.
      this.sendJson(v.ws, { type: 'ping', seq: v.pingSeq, rtt: v.rtt, jitter: Math.round(v.jitter) });
      v.kbps = Math.round((v.bytesWindow * 8) / 1000);
      v.bytesWindow = 0;
    }
    if (this.host) this.sendJson(this.host, { type: 'stats', viewers: this.snapshot() });
  }

  snapshot() {
    const iface = this.getIface();
    const perIp = new Map();
    for (const v of this.viewers.values()) perIp.set(v.ip, (perIp.get(v.ip) || 0) + 1);
    return [...this.viewers.values()].map((v) => ({
      id: v.id,
      name: v.name,
      ip: v.ip,
      port: v.port,
      mode: v.mode,
      userAgent: v.userAgent,
      connectedSec: Math.round((Date.now() - v.joinedAt) / 1000),
      rtt: v.rtt,
      rttAvg: v.rttAvg === null ? null : Math.round(v.rttAvg),
      jitter: Math.round(v.jitter * 10) / 10,
      pingsLost: v.lost,
      kbps: v.kbps,
      totalKB: Math.round(v.bytesSent / 1024),
      bufferedKB: Math.round(v.ws.bufferedAmount / 1024),
      dropped: v.dropped,
      lagging: v.lagging,
      inSubnet: iface && v.ip.includes('.') ? sameSubnet(v.ip, iface.ip, iface.netmask) : null,
      // Several viewers showing the SAME source IP means they sit behind one NAT
      // device (for example a student re-sharing the hotspot from their phone).
      sharedIp: perIp.get(v.ip),
      hand: v.hand,
      sfu: v.mode === 'sfu' ? this.sfu?.statsFor(v.id) : null,
      canTalk: this.canTalk(v),
      talking: v.talking,
    }));
  }

  // SFU signaling rides the same WebSocket as everything else. The media
  // itself goes browser -> mediasoup -> browser over UDP/TCP, never TCP here.
  async onSfuRequest(peerKey, ctx, ws, msg) {
    try {
      if (!this.sfu) throw new Error('SFU is off (--no-sfu)');
      const data = await this.sfu.handle(peerKey, ctx, msg.method, msg.data || {});
      this.sendJson(ws, { type: 'sfu_response', reqId: msg.reqId, ok: true, data });
    } catch (e) {
      this.sendJson(ws, { type: 'sfu_response', reqId: msg.reqId, ok: false, error: String(e?.message || e) });
    }
  }

  broadcastSfuProducer(info) {
    if (info.peerKey !== 'host') this.sendJson(this.host, { type: 'sfu_new_producer', producer: info });
    for (const v of this.viewers.values()) {
      if (v.mode === 'sfu' && v.id !== info.peerKey) {
        this.sendJson(v.ws, { type: 'sfu_new_producer', producer: info });
      }
    }
    this.sendDemand(false);
  }

  kick(id) {
    const v = this.viewers.get(id);
    if (!v) return false;
    v.ws.close(4000, 'Removed by host');
    return true;
  }

  close() {
    this.sfu?.close();
    clearInterval(this.pingTimer);
    for (const v of this.viewers.values()) v.ws.terminate();
    this.host?.terminate();
    this.wss.close();
  }
}
