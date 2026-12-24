// host.js: runs in the presenter's browser at http://localhost:PORT/host
// Captures the screen and pushes it to the server over ONE WebSocket:
//   0x01 + WebM chunk  -> "video" viewers (MediaRecorder output, efficient)
//   0x02 + JPEG image  -> "frames" viewers (works on browsers without MediaSource, e.g. iPhone)
//   WebRTC             -> "rtc" viewers: video + sound go browser to browser over
//                         RTP/UDP, and only the setup messages (signaling) use the WebSocket
// Encoding only happens when at least one viewer of that kind is connected.
//
// "sfu" viewers are the new default: the host publishes ONCE to mediasoup
// (the SFU on this laptop, see server/sfu.js) with 360p/720p/1080p simulcast
// layers, and mediasoup forwards the right layer to each viewer. Adding
// viewers no longer adds host encodes or uploads, which is what used to make
// quality collapse as the room grew. "rtc" stays as a direct fallback.

import { SfuClient } from '/sfu-client.js';

const $ = (id) => document.getElementById(id);
const MSG_VIDEO = 0x01;
const MSG_FRAME = 0x02;
const MSG_AUDIO = 0x03; // raw PCM, sent to frames-mode viewers (iPhone) that can't play WebM sound

let ws = null;
let stream = null;
let recorder = null;
let recorderGen = 0; // increments every restart so stale chunks are ignored
let sendChain = Promise.resolve(); // keeps chunks in order
let frameTimer = null;
let demand = { video: 0, frames: 0, rtc: 0, sfu: 0, sfuReady: false, rtcPeers: [] };
let bytesSent = 0;

// One RTCPeerConnection per rtc viewer: id -> { pc, ip, stats, last, audio }
const peers = new Map();
// Latest Network Inspector row per viewer id, from the server's stats.
let viewerRows = new Map();

// SFU publish state: one publish for every sfu viewer.
const sfu = new SfuClient((obj) => {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
});
sfu.want = (info) => info.source === 'mic';
let sfuVideoProducerId = null;
let sfuAudioProducerId = null;
let sfuPublishing = false;
const sfuMicAudio = new Map(); // producerId -> <audio> for a viewer's mic
sfu.onConsumer = (info, consumer) => {
  if (info.source !== 'mic') return;
  const el = new Audio();
  el.autoplay = true;
  el.srcObject = new MediaStream([consumer.track]);
  el.muted = !viewerRows.get(info.peerKey)?.canTalk;
  sfuMicAudio.set(info.id, el);
  el.play().catch(() => {});
};
sfu.onProducerClosed = (producerId) => {
  const el = sfuMicAudio.get(producerId);
  if (el) { el.srcObject = null; sfuMicAudio.delete(producerId); }
};

// ---------------- WebSocket to our own server ----------------
function connect() {
  ws = new WebSocket(`ws://${location.host}/ws?role=host`);
  ws.binaryType = 'arraybuffer';
  ws.onopen = () => {
    if (stream) ws.send(JSON.stringify({ type: 'live' }));
  };
  ws.onmessage = async (e) => {
    const msg = JSON.parse(e.data);
    if (await sfu.handleMessage(msg).catch(() => false)) return;
    if (msg.type === 'demand') onDemand(msg);
    if (msg.type === 'stats') renderViewers(msg.viewers);
    if (msg.type === 'signal') onSignal(msg);
    if (msg.type === 'question') addQuestion(msg);
    if (msg.type === 'talk_mode') $('talkMode').value = msg.mode;
  };
  ws.onclose = () => setTimeout(connect, 1000); // auto-reconnect
}

function sendBinary(type, arrayBuffer) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  const out = new Uint8Array(arrayBuffer.byteLength + 1);
  out[0] = type; // 1-byte header = our tiny application protocol
  out.set(new Uint8Array(arrayBuffer), 1);
  ws.send(out);
  bytesSent += out.byteLength;
}

// ---------------- capture ----------------
// `stream` is what the screen picker gave us (picture + maybe screen sound).
// `recordStream` is what we actually encode: the picture plus ONE mixed audio
// track (screen sound and/or microphone), built with the Web Audio API.
let recordStream = null;
let micStream = null;
let audioCtx = null;

async function startShare() {
  const wantScreenAudio = $('optScreenAudio').checked;
  const wantMic = $('optMic').checked;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: 24, max: 30 }, width: { max: 1920 }, height: { max: 1080 } },
      // Ask for the sound too. Turn off echo cancellation and other voice
      // processing, which would make music and video sound worse.
      audio: wantScreenAudio ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false } : false,
      systemAudio: 'include', // Chrome hint: offer "share system audio" when sharing a whole screen
    });
  } catch (err) {
    alert('Screen capture was cancelled or blocked: ' + err.message);
    return;
  }

  if (wantMic) {
    try {
      // Voice processing stays ON for the mic: it removes echo and background hum.
      micStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    } catch (err) {
      alert('Microphone blocked or not found, sharing without it: ' + err.message);
    }
  }

  applyContentHint();
  recordStream = buildRecordStream();
  $('preview').srcObject = stream; // the preview stays muted so you don't hear yourself twice
  stream.getVideoTracks()[0].addEventListener('ended', stopShare); // user clicked browser's "Stop sharing"
  $('shareBtn').disabled = true;
  $('stopBtn').disabled = false;
  $('optScreenAudio').disabled = $('optMic').disabled = true;
  setBadge(true);
  ws.send(JSON.stringify({ type: 'live' }));
  onDemand({ ...demand, restart: true });
}

// Mix every audio source into one track. MediaRecorder records only one audio
// track, so screen sound and mic have to be combined first.
function buildRecordStream() {
  const sources = [stream, micStream].filter((s) => s && s.getAudioTracks().length);
  const videoTrack = stream.getVideoTracks()[0];
  const labels = [];
  if (stream.getAudioTracks().length) labels.push('screen audio');
  if (micStream?.getAudioTracks().length) labels.push('microphone');
  $('audioInfo').textContent = labels.length
    ? `Sending sound: ${labels.join(' + ')}. Opus to SFU, WebRTC and video viewers, raw PCM to frames viewers.`
    : 'No sound is being sent. If you wanted screen audio, stop and share again, and turn on "Share audio" in the picker.';
  if (!sources.length) return new MediaStream([videoTrack]);

  audioCtx = new AudioContext();
  const mixOut = audioCtx.createMediaStreamDestination();
  for (const s of sources) audioCtx.createMediaStreamSource(s).connect(mixOut);
  return new MediaStream([videoTrack, ...mixOut.stream.getAudioTracks()]);
}

function stopShare() {
  closeAllPeers();
  stopSfuPublish();
  stopRecorder();
  stopFrames();
  stopPcm();
  stream?.getTracks().forEach((t) => t.stop());
  micStream?.getTracks().forEach((t) => t.stop());
  audioCtx?.close();
  stream = micStream = recordStream = audioCtx = null;
  $('preview').srcObject = null;
  $('shareBtn').disabled = false;
  $('stopBtn').disabled = true;
  $('optScreenAudio').disabled = $('optMic').disabled = false;
  setBadge(false);
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'stopped' }));
}

// The server tells us how many viewers of each kind exist.
function onDemand(msg) {
  demand = {
    video: msg.video, frames: msg.frames, rtc: msg.rtc || 0,
    sfu: msg.sfu || 0, sfuReady: Boolean(msg.sfuReady), rtcPeers: msg.rtcPeers || [],
  };
  if (!stream) return;
  syncPeers();
  if (demand.sfu > 0 && demand.sfuReady) publishSfu();
  if (demand.video > 0 && (!recorder || msg.restart)) startRecorder();
  if (demand.video === 0) stopRecorder();
  if (demand.frames > 0) {
    startFrames();
    startPcm(); // iPhone viewers get sound as raw PCM, since they can't decode WebM audio
  } else {
    stopFrames();
    stopPcm();
  }
}

// ---------------- SFU path (sfu viewers) ----------------
// Publish the screen once, with three simulcast layers. The bitrate picker
// sets the top layer; the lower layers are fractions of it, so crowded
// Wi-Fi still gets a clean 360p instead of a broken 1080p.
async function publishSfu() {
  if (sfuPublishing || sfuVideoProducerId || !recordStream) return;
  sfuPublishing = true;
  try {
    await sfu.ensureDevice();
    // Hear viewer mics that are already published.
    await sfu.consumeKnown((info) => info.source === 'mic');
    const top = Number($('bitrate').value);
    const videoTrack = recordStream.getVideoTracks()[0];
    const producer = await sfu.publish(videoTrack, 'screen', [
      { scaleResolutionDownBy: 4, maxBitrate: Math.min(350000, top), maxFramerate: 15 },
      { scaleResolutionDownBy: 2, maxBitrate: Math.round(top / 2), maxFramerate: 24 },
      { scaleResolutionDownBy: 1, maxBitrate: top, maxFramerate: 30 },
    ]);
    sfuVideoProducerId = producer.id;
    const audioTrack = recordStream.getAudioTracks()[0];
    if (audioTrack) {
      const audioProducer = await sfu.publish(audioTrack, 'screen');
      sfuAudioProducerId = audioProducer.id;
    }
    console.log('[sfu] published once for', demand.sfu, 'sfu viewer(s)');
  } catch (err) {
    console.warn('[sfu] publish failed, sfu viewers will fall back:', err);
  } finally {
    sfuPublishing = false;
  }
}

async function stopSfuPublish() {
  const videoId = sfuVideoProducerId;
  const audioId = sfuAudioProducerId;
  sfuVideoProducerId = null;
  sfuAudioProducerId = null;
  await sfu.unpublish(videoId);
  await sfu.unpublish(audioId);
}

// ---------------- WebRTC path (rtc viewers) ----------------
// For each rtc viewer the browser builds a direct connection to that viewer and
// sends the screen as real video: H.264 or VP8 with inter-frame compression,
// over RTP on UDP. Lost packets are skipped instead of resent, and the encoder
// lowers quality on a weak link instead of freezing. The server only relays
// the setup messages.
//
// No STUN or TURN servers: everyone is on the same local network, so the
// browsers can reach each other by their LAN addresses. This keeps it offline.
// Online mode adds public STUN servers here (filled in from /api/host/state).
const RTC_CONFIG = { iceServers: [] };

// Chrome hides local IPs in ICE candidates behind random "xxxx.local" names
// (mDNS) for privacy. Those names only resolve on the same subnet. The server
// tells us the viewer's real IP, so we swap it in. If it's wrong, that one
// candidate just fails its connectivity check, nothing else breaks.
function fixLocalCandidate(cand, ip) {
  if (!cand || !ip) return cand;
  return cand.replace(/(candidate:\S+ \d+ \S+ \d+ )(\S+\.local)( )/i, `$1${ip}$3`);
}

// Open a connection for each rtc viewer the server lists, close the rest.
function syncPeers() {
  const wanted = new Map(demand.rtcPeers.map((p) => [p.id, p.ip]));
  for (const id of peers.keys()) if (!wanted.has(id)) closePeer(id);
  for (const [id, ip] of wanted) if (!peers.has(id)) createPeer(id, ip);
}

async function createPeer(id, ip) {
  const pc = new RTCPeerConnection(RTC_CONFIG);
  const peer = { pc, ip, stats: null, last: null };
  peers.set(id, peer);

  pc.onicecandidate = (e) => sendSignal(id, { candidate: e.candidate ? e.candidate.toJSON() : null });
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'failed') closePeer(id); // the viewer falls back to the relay by itself
    if (pc.connectionState === 'connected') applySenderSettings(pc); // some browsers only accept limits once connected
  };

  // Same picture + mixed sound we give MediaRecorder.
  for (const track of recordStream.getTracks()) pc.addTrack(track, recordStream);
  // The audio channel must be two-way so a viewer can later talk back on it.
  // If we send no sound ourselves, open an audio channel anyway, just to listen.
  if (!recordStream.getAudioTracks().length) pc.addTransceiver('audio', { direction: 'sendrecv' });

  // A viewer's mic arrives here. It plays only while the server says that
  // viewer may talk; otherwise the element stays muted.
  pc.ontrack = (e) => {
    if (e.track.kind !== 'audio') return;
    const el = new Audio();
    el.autoplay = true;
    el.srcObject = new MediaStream([e.track]);
    el.muted = !viewerRows.get(id)?.canTalk;
    peer.audio = el;
    el.play().catch(() => {});
  };
  try {
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await applySenderSettings(pc);
    sendSignal(id, { sdp: pc.localDescription.toJSON() });
  } catch (err) {
    console.warn('WebRTC offer failed for', id, err);
    closePeer(id);
  }
}

async function onSignal(msg) {
  const peer = peers.get(msg.from);
  if (!peer) return;
  const { sdp, candidate } = msg.data || {};
  try {
    if (sdp) await peer.pc.setRemoteDescription(sdp);
    else if (candidate) {
      await peer.pc.addIceCandidate({ ...candidate, candidate: fixLocalCandidate(candidate.candidate, msg.ip) });
    }
  } catch (err) {
    console.warn('WebRTC signal error for', msg.from, err);
  }
}

function sendSignal(to, data) {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'signal', to, data }));
}

// Bitrate cap and what to sacrifice when the network gets tight.
async function applySenderSettings(pc) {
  const motion = $('content').value === 'motion';
  for (const sender of pc.getSenders()) {
    if (sender.track?.kind !== 'video') continue;
    const params = sender.getParameters();
    if (!params.encodings || !params.encodings.length) params.encodings = [{}];
    params.encodings[0].maxBitrate = Number($('bitrate').value);
    params.encodings[0].maxFramerate = 30;
    // Real-time video: keep it smooth and let it get a bit blurry. Slides: keep text
    // sharp and let the frame rate drop.
    params.degradationPreference = motion ? 'maintain-framerate' : 'maintain-resolution';
    try {
      await sender.setParameters(params);
    } catch (err) {
      console.warn('setParameters failed', err);
    }
  }
}

// contentHint tells the encoder what kind of picture this is. A shared screen
// defaults to "detail", which keeps text sharp but drops frames, and that is
// exactly why a movie looked choppy. "motion" asks for smooth frames instead.
function applyContentHint() {
  const track = stream?.getVideoTracks()[0];
  if (track && 'contentHint' in track) track.contentHint = $('content').value === 'motion' ? 'motion' : 'detail';
}

function closePeer(id) {
  const peer = peers.get(id);
  if (!peer) return;
  peer.pc.onconnectionstatechange = null;
  if (peer.audio) {
    peer.audio.srcObject = null;
    peer.audio = null;
  }
  peer.pc.close();
  peers.delete(id);
}

function closeAllPeers() {
  for (const id of [...peers.keys()]) closePeer(id);
}

// Once a second, read each connection's own counters (RTCPeerConnection.getStats).
// These are measured by WebRTC itself over UDP, so they show the real media path.
async function pollPeerStats() {
  for (const [id, peer] of peers) {
    let report;
    try {
      report = await peer.pc.getStats();
    } catch {
      continue;
    }
    const s = { kbps: 0, fps: null, width: null, rtt: null, lost: 0, codec: '', path: '' };
    let bytes = 0;
    let pairId = null;
    report.forEach((r) => {
      if (r.type === 'outbound-rtp' && r.kind === 'video') {
        bytes += r.bytesSent || 0;
        s.fps = r.framesPerSecond ?? s.fps;
        s.width = r.frameWidth ? `${r.frameWidth}x${r.frameHeight}` : s.width;
        const codec = r.codecId && report.get(r.codecId);
        if (codec) s.codec = codec.mimeType.split('/')[1];
      } else if (r.type === 'outbound-rtp' && r.kind === 'audio') {
        bytes += r.bytesSent || 0;
      } else if (r.type === 'remote-inbound-rtp' && r.kind === 'video') {
        s.lost = r.packetsLost || 0;
        if (r.roundTripTime != null) s.rtt = Math.round(r.roundTripTime * 1000);
      } else if (r.type === 'transport' && r.selectedCandidatePairId) {
        pairId = r.selectedCandidatePairId;
      } else if (r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded' && !pairId) {
        pairId = r.id;
      }
    });
    const pair = pairId && report.get(pairId);
    if (pair) {
      const local = report.get(pair.localCandidateId);
      const remote = report.get(pair.remoteCandidateId);
      if (remote) s.path = `${(remote.protocol || '').toUpperCase()} ${remote.address || remote.ip || '?'}:${remote.port} (${remote.candidateType})`;
      if (s.rtt == null && pair.currentRoundTripTime != null) s.rtt = Math.round(pair.currentRoundTripTime * 1000);
      if (local?.protocol) s.proto = local.protocol;
    }
    const now = performance.now();
    if (peer.last) s.kbps = Math.round(((bytes - peer.last.bytes) * 8) / (now - peer.last.time));
    peer.last = { bytes, time: now };
    peer.stats = { ...s, state: peer.pc.connectionState };
  }
}

// ---------------- PCM audio path (for frames-mode / iPhone viewers) ----------------
// Video viewers get sound inside the WebM stream. Frames viewers can't decode that,
// so we grab the mixed audio as raw samples and send them to be played with Web Audio.
let pcmCtx = null;
let pcmNode = null;

function startPcm() {
  if (pcmCtx || !recordStream) return;
  const audioTracks = recordStream.getAudioTracks();
  if (!audioTracks.length) return; // nothing to send if the host shared no sound

  pcmCtx = new AudioContext();
  const src = pcmCtx.createMediaStreamSource(new MediaStream(audioTracks));
  // ScriptProcessorNode is old but works everywhere and needs no extra file.
  // It hands us the raw samples 4096 at a time.
  pcmNode = pcmCtx.createScriptProcessor(4096, 1, 1);
  pcmNode.onaudioprocess = (e) => {
    const input = e.inputBuffer.getChannelData(0); // Float32 samples, -1 to 1
    const pcm = new Int16Array(input.length); // convert to 16-bit, the common wire format
    for (let i = 0; i < input.length; i++) {
      const s = Math.max(-1, Math.min(1, input[i]));
      pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    sendBinary(MSG_AUDIO, pcm.buffer);
  };
  // The node only runs when connected to the speakers, but gain 0 means the
  // presenter doesn't hear their own audio twice.
  const silent = pcmCtx.createGain();
  silent.gain.value = 0;
  src.connect(pcmNode);
  pcmNode.connect(silent);
  silent.connect(pcmCtx.destination);
  // Tell the server (and through it, the phones) what sample rate to expect.
  ws.send(JSON.stringify({ type: 'audio_meta', rate: pcmCtx.sampleRate }));
}

function stopPcm() {
  if (!pcmCtx) return;
  try {
    pcmNode.onaudioprocess = null;
    pcmNode.disconnect();
  } catch {}
  pcmCtx.close();
  pcmCtx = pcmNode = null;
}

// ---------------- video path (MediaRecorder -> WebM chunks) ----------------
// With sound we need a codec string that names BOTH codecs: VP8 for the
// picture, Opus for the audio. Viewers use this exact string to set up their player.
function pickMime(hasAudio) {
  const options = hasAudio
    ? ['video/webm;codecs=vp8,opus', 'video/webm;codecs=vp9,opus', 'video/webm']
    : ['video/webm;codecs=vp8', 'video/webm;codecs=vp9', 'video/webm'];
  return options.find((m) => MediaRecorder.isTypeSupported(m)) || '';
}

function startRecorder() {
  stopRecorder();
  const hasAudio = recordStream.getAudioTracks().length > 0;
  const mime = pickMime(hasAudio);
  if (!mime) {
    console.warn('MediaRecorder WebM not supported in this browser; only frames mode will work.');
    return;
  }
  const gen = ++recorderGen;
  recorder = new MediaRecorder(recordStream, {
    mimeType: mime,
    videoBitsPerSecond: Number($('bitrate').value),
    audioBitsPerSecond: 96000, // 96 kbps Opus: clear voice and decent music, small next to the video
  });
  // Tell the server a new "epoch" starts. The very next chunk contains the
  // WebM header (init segment) every viewer needs before it can decode.
  ws.send(JSON.stringify({ type: 'video_start', mime }));
  recorder.ondataavailable = (e) => {
    if (gen !== recorderGen || e.data.size === 0) return;
    // Blob -> ArrayBuffer is async; chaining keeps chunks in their original order.
    sendChain = sendChain.then(async () => {
      const buf = await e.data.arrayBuffer();
      if (gen === recorderGen) sendBinary(MSG_VIDEO, buf);
    });
  };
  recorder.start(200); // emit a chunk every 200 ms
}

function stopRecorder() {
  recorderGen++;
  if (recorder && recorder.state !== 'inactive') recorder.stop();
  recorder = null;
}

// ---------------- frames path (canvas -> JPEG) ----------------
const canvas = document.createElement('canvas');
const ctx = canvas.getContext('2d');

function startFrames() {
  if (frameTimer) return;
  frameTimer = setInterval(() => {
    const video = $('preview');
    if (!video.videoWidth || !ws || ws.bufferedAmount > 1_000_000) return; // host-side backpressure
    const scale = Math.min(1, 1280 / video.videoWidth);
    canvas.width = Math.round(video.videoWidth * scale);
    canvas.height = Math.round(video.videoHeight * scale);
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    canvas.toBlob(async (blob) => blob && sendBinary(MSG_FRAME, await blob.arrayBuffer()), 'image/jpeg', 0.7);
  }, 1000 / 6); // 6 frames per second
}

function stopFrames() {
  clearInterval(frameTimer);
  frameTimer = null;
}

// ---------------- dashboard rendering ----------------
function setBadge(live) {
  $('liveBadge').textContent = live ? 'LIVE' : 'offline';
  $('liveBadge').className = 'pill ' + (live ? 'good' : 'muted');
}

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

function rttClass(ms) {
  if (ms == null) return 'muted';
  return ms < 60 ? 'good' : ms < 200 ? 'warn' : 'bad';
}

function renderViewers(list) {
  viewerRows = new Map(list.map((v) => [v.id, v]));
  // Only play the mics of viewers the server currently allows.
  for (const [id, peer] of peers) if (peer.audio) peer.audio.muted = !viewerRows.get(id)?.canTalk;
  for (const [producerId, el] of sfuMicAudio) {
    const info = sfu.known.get(producerId);
    el.muted = !viewerRows.get(info?.peerKey)?.canTalk;
  }
  renderHands(list);
  const tbody = $('viewers');
  if (!list.length) {
    tbody.innerHTML = '<tr><td colspan="11" class="muted">No viewers yet.</td></tr>';
    return;
  }
  tbody.innerHTML = list
    .map((v) => {
      const path = v.sharedIp > 1 ? `<span class="warn">NAT (${v.sharedIp} share IP)</span>`
        : v.inSubnet === false ? '<span class="warn">routed (other subnet)</span>'
        : '<span class="good">direct</span>';
      // rtc viewers: the WebSocket only carries signaling, so throughput and
      // loss come from WebRTC's own counters instead of the relay's.
      const r = v.mode === 'rtc' ? peers.get(v.id)?.stats : null;
      const layerName = ['360p', '720p', '1080p'][v.sfu?.layer] || 'starting';
      const mode = v.mode === 'sfu' ? `sfu <span class="muted">${layerName} layer</span>`
        : v.mode !== 'rtc' ? v.mode
        : !r ? 'rtc <span class="muted">(waiting)</span>'
        : r.state !== 'connected' ? `rtc <span class="warn">(${r.state})</span>`
        : `rtc <span class="muted">${esc(r.codec)} ${r.width || ''} ${r.fps ?? '-'} fps</span>`;
      const kbps = v.mode === 'rtc' ? (r ? r.kbps : 0) : v.mode === 'sfu' ? sfuKbps : v.kbps;
      const backlog = v.mode === 'rtc' || v.mode === 'sfu' ? `<span class="muted" title="${esc(r?.path || '')}">UDP, n/a</span>` : `${v.bufferedKB} KB`;
      const dropped = v.mode === 'rtc' ? `${r?.lost ?? 0} pkts` : v.mode === 'sfu' ? `score ${v.sfu?.score ?? '-'}` : `${v.dropped}`;
      return `<tr>
        <td>${esc(v.name)}${v.lagging ? ' <span class="bad">lagging</span>' : ''}</td>
        <td class="mono">${esc(v.ip)}:${v.port}</td>
        <td>${mode}</td>
        <td class="mono ${rttClass(v.rttAvg)}">${v.rtt ?? '-'} ms (${v.rttAvg ?? '-'})${r?.rtt != null ? `<br><span class="muted">UDP ${r.rtt} ms</span>` : ''}</td>
        <td class="mono">${v.jitter} ms</td>
        <td class="mono">${kbps} kbps</td>
        <td class="mono ${v.mode !== 'rtc' && v.bufferedKB > 500 ? 'bad' : ''}">${backlog}</td>
        <td class="mono">${dropped}${v.pingsLost ? ` / ${v.pingsLost} pings` : ''}</td>
        <td>${path}</td>
        <td>${talkCell(v)}</td>
        <td><button data-kick="${v.id}">Remove</button></td>
      </tr>`;
    })
    .join('');
}

$('viewers').addEventListener('click', (e) => {
  const id = e.target.dataset?.kick;
  if (id) fetch('/api/host/kick', { method: 'POST', body: JSON.stringify({ id }) });
  onTalkClick(e);
});

// ---------------- questions and talking back ----------------
// Talk column: what this viewer is doing, and the host's buttons.
function talkCell(v) {
  const mode = $('talkMode').value;
  const live = v.talking ? '<span class="good">talking</span> ' : '';
  if (v.mode !== 'rtc' && v.mode !== 'sfu') return v.hand ? '<span class="warn">hand up</span> <span class="muted">(needs WebRTC to talk)</span>' : '<span class="muted">-</span>';
  if (mode === 'off') return v.hand ? '<span class="warn">hand up</span>' : '<span class="muted">off</span>';
  if (mode === 'all') return live || '<span class="muted">may talk</span>';
  if (v.canTalk) return `${live}<button data-deny="${v.id}">Stop</button>`;
  return `${v.hand ? '<span class="warn">hand up</span> ' : ''}<button data-allow="${v.id}">Let talk</button>`;
}

function onTalkClick(e) {
  const allow = e.target.dataset?.allow;
  const deny = e.target.dataset?.deny;
  if ((allow || deny) && ws?.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: 'allow_talk', id: allow || deny, allow: Boolean(allow) }));
  }
}

// Raised hands, shown above the questions so the presenter sees them.
function renderHands(list) {
  const hands = list.filter((v) => v.hand);
  $('hands').innerHTML = hands.length
    ? hands.map((v) => `<span class="pill warn">${esc(v.name)}${(v.mode === 'rtc' || v.mode === 'sfu') && $('talkMode').value === 'hand' ? ` <button data-allow="${v.id}">Let talk</button>` : ''}</span>`).join(' ')
    : '<span class="muted">No hands raised.</span>';
}
$('hands').addEventListener('click', onTalkClick);

function addQuestion(q) {
  const li = document.createElement('li');
  const time = new Date(q.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  li.innerHTML = `<span class="muted mono">${time}</span> <b>${esc(q.name)}</b>: ${esc(q.text)} <button class="link">Done</button>`;
  li.querySelector('button').onclick = () => li.remove();
  $('questions').prepend(li);
  $('noQuestions').style.display = 'none';
}

$('talkMode').onchange = () => {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'talk_mode', mode: $('talkMode').value }));
};

async function refreshState() {
  const s = await (await fetch('/api/host/state')).json();
  $('title').textContent = s.title;
  $('qr').innerHTML = s.qrSvg;
  $('viewerUrl').textContent = s.viewerUrl;
  RTC_CONFIG.iceServers = s.iceServers || [];
  $('onlineLine').textContent = s.online
    ? (s.publicUrl ? 'Online mode: anyone with this link and the PIN can join' : 'Online mode: waiting for the public link...')
    : '';
  $('secureUrl').textContent = s.secureUrl ? `To talk: ${s.secureUrl}` : 'Talking is off (no HTTPS)';
  $('pinLine').textContent = s.pin ? `PIN: ${s.pin}` : 'No PIN required';
  if (document.activeElement !== $('titleIn')) $('titleIn').value = s.title;

  const i = s.iface;
  $('subnet').innerHTML = [
    ['Interface', `${i.name} (${i.hint || 'manual'})`],
    ['IP / prefix', `${i.ip}/${i.prefix}`],
    ['Netmask', i.netmask],
    ['Network', i.network],
    ['Broadcast', i.broadcast],
    ['Host range', `${i.firstHost} - ${i.lastHost}`],
    ['Usable hosts', i.usableHosts],
    ['MAC', i.mac || '-'],
  ].map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join('');

  const sel = $('ifaceSel');
  if (document.activeElement !== sel) {
    sel.innerHTML = s.interfaces
      .map((x) => `<option value="${x.ip}" ${x.ip === i.ip ? 'selected' : ''}>${x.name}: ${x.ip}/${x.prefix} (${x.hint})</option>`)
      .join('');
  }

  $('udp').innerHTML = s.udp
    ? [
        ['Beacon target', `${i.broadcast}:41234`],
        ['Beacons sent', s.udp.beaconsSent],
        ['Queries answered', s.udp.queriesAnswered],
        ['Echo packets', s.udp.echoPackets],
        ['Last error', s.udp.lastError || 'none'],
      ].map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join('')
    : '<dt>Status</dt><dd>disabled (--no-udp)</dd>';
}

$('ifaceSel').onchange = async (e) => {
  await fetch('/api/host/settings', { method: 'POST', body: JSON.stringify({ ip: e.target.value }) });
  refreshState();
};
$('saveBtn').onclick = async () => {
  await fetch('/api/host/settings', {
    method: 'POST',
    body: JSON.stringify({ title: $('titleIn').value, pin: $('pinIn').value.trim() }),
  });
  refreshState();
};
$('shareBtn').onclick = startShare;
$('stopBtn').onclick = stopShare;
$('bitrate').onchange = async () => {
  if (stream && demand.video) startRecorder();
  for (const { pc } of peers.values()) applySenderSettings(pc); // WebRTC changes bitrate live, no restart
  // SFU layers are set at publish time, so republish at the new top bitrate.
  if (stream && sfuVideoProducerId) {
    await stopSfuPublish();
    publishSfu();
  }
};
$('content').onchange = () => {
  applyContentHint();
  for (const { pc } of peers.values()) applySenderSettings(pc);
};

// Upload rate display: relay (WebSocket) plus every direct WebRTC stream
let sfuKbps = 0;
let sfuLast = null;
async function pollSfuStats() {
  const producer = sfuVideoProducerId ? sfu.producers.get(sfuVideoProducerId) : null;
  if (!producer) { sfuKbps = 0; sfuLast = null; return; }
  let bytes = 0;
  const report = await producer.getStats().catch(() => null);
  report?.forEach((r) => { if (r.type === 'outbound-rtp') bytes += r.bytesSent || 0; });
  const now = performance.now();
  if (sfuLast) sfuKbps = Math.round(((bytes - sfuLast.bytes) * 8) / (now - sfuLast.time));
  sfuLast = { bytes, time: now };
}

setInterval(async () => {
  await pollPeerStats();
  await pollSfuStats();
  let rtcKbps = 0;
  for (const p of peers.values()) rtcKbps += p.stats?.kbps || 0;
  const wsKbps = Math.round((bytesSent * 8) / 1000);
  const parts = [];
  if (wsKbps) parts.push(`relay ${wsKbps}`);
  if (sfuVideoProducerId) parts.push(`SFU ${sfuKbps} once for ${demand.sfu} viewer(s)`);
  if (peers.size) parts.push(`WebRTC ${rtcKbps} to ${peers.size}`);
  $('sendInfo').textContent = stream
    ? `upload ${wsKbps + rtcKbps + sfuKbps} kbps` + (parts.length ? ` (${parts.join(', ')})` : '')
    : '';
  bytesSent = 0;
}, 1000);

connect();
refreshState();
setInterval(refreshState, 3000);
