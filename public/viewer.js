// viewer.js: runs on students' phones/laptops at http://HOST_IP:PORT/
// Playback modes, best first:
//   sfu    -> the host publishes once to mediasoup on their laptop and it
//             forwards a 360p/720p/1080p layer to each viewer. This is what
//             keeps quality up as the room grows.
//   rtc    -> WebRTC: real video (H.264/VP8) straight from the host's browser over
//             RTP/UDP. Smooth, low delay, and it adapts to weak Wi-Fi. The WebSocket
//             only carries the setup messages (signaling) and the pings.
//   video  -> WebM chunks fed into MediaSource (smooth, low bandwidth); sound is inside the WebM
//   frames -> independent JPEG images (works everywhere, e.g. iPhone Safari); sound arrives
//             separately as raw PCM and is played with the Web Audio API
// In frames mode each binary message starts with a 1-byte tag: 0x02 = JPEG, 0x03 = audio.

import { SfuClient } from '/sfu-client.js';

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);

const TAG_FRAME = 0x02;
const TAG_AUDIO = 0x03;

const VIDEO_MIME_TEST = 'video/webm; codecs="vp8"';
const canUseVideo = 'MediaSource' in window && MediaSource.isTypeSupported(VIDEO_MIME_TEST);
const canUseRtc = 'RTCPeerConnection' in window;
// If WebRTC can't connect (or the host is full), we drop to this relay mode.
const fallbackMode = canUseVideo ? 'video' : 'frames';
let mode = params.get('mode') || (canUseRtc ? 'sfu' : fallbackMode);

const MODE_LABELS = { sfu: 'SFU (shared stream, UDP)', rtc: 'WebRTC (direct, UDP)', video: 'video (MediaSource)', frames: 'frames (JPEG)' };
const usesVideoEl = () => mode !== 'frames'; // rtc and video both play in the <video> element
function showMode() {
  $('modeLabel').textContent = MODE_LABELS[mode];
  $('quality').style.display = mode === 'sfu' ? '' : 'none';
  $('video').style.display = usesVideoEl() ? 'block' : 'none';
  $('frame').style.display = usesVideoEl() ? 'none' : 'block';
}
$('modeLabel').textContent = MODE_LABELS[mode];

let ws = null;
let info = null;
const sfu = new SfuClient((obj) => {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
});
sfu.want = (info2) => info2.source === 'screen';
let sfuScreenProducerId = null;
let sfuMicProducerId = null;
let sfuWatchdog = null;
sfu.onConsumer = (info2, consumer) => {
  if (info2.source !== 'screen') return;
  if (consumer.kind === 'video') {
    sfuScreenProducerId = info2.id;
    clearTimeout(sfuWatchdog);
    const video = $('video');
    const tracks = video.srcObject ? video.srcObject.getAudioTracks() : [];
    video.srcObject = new MediaStream([consumer.track, ...tracks]);
    video.muted = !soundWanted;
    video.play().catch(() => {
      video.muted = true;
      video.play().catch(() => setHud('Tap the screen to start playback'));
      updateSoundButton();
    });
    setHud('Live (SFU)');
    sfu.setLayer(info2.id, Number($('quality').value)).catch(() => {});
  } else {
    streamHasAudio = true;
    const video = $('video');
    const tracks = video.srcObject ? video.srcObject.getVideoTracks() : [];
    video.srcObject = new MediaStream([...tracks, consumer.track]);
    video.play().catch(() => {});
    updateSoundButton();
  }
};
sfu.onProducerClosed = (producerId, info2) => {
  if (info2?.source === 'screen' && info2.kind === 'video') {
    sfuScreenProducerId = null;
    $('video').srcObject = null;
    setHud('Host is not sharing right now');
  }
};
let net = { rtt: null, jitter: null, bytes: 0, kbps: 0, myIp: '?', myPort: '?' };
let whoami = null;

// ---------------- join screen ----------------
async function loadInfo() {
  try {
    info = await (await fetch('/api/info')).json();
    $('title').textContent = info.title;
    $('status').textContent = info.live ? `Live now, ${info.viewers} watching` : 'Waiting for the host to start sharing';
    $('pinWrap').style.display = info.pinRequired ? 'block' : 'none';
    RTC_CONFIG.iceServers = info.iceServers || []; // STUN servers in online mode
    // SFU media goes to the presenter's LAN address, so online viewers and
    // laptops where mediasoup could not start use direct WebRTC instead.
    if (mode === 'sfu' && !info.sfuAvailable && !params.get('mode')) {
      mode = canUseRtc ? 'rtc' : fallbackMode;
      $('modeLabel').textContent = MODE_LABELS[mode];
    }
  } catch {
    $('status').textContent = 'Cannot reach the server. Are you on the same Wi-Fi/hotspot?';
  }
}
$('nameIn').value = params.get('name') || localStorage.getItem('hh-name') || '';

$('joinBtn').onclick = () => {
  try { localStorage.setItem('hh-name', $('nameIn').value); } catch {}
  $('join').style.display = 'none';
  $('stage').style.display = 'block';
  showMode();
  // Browsers only allow sound after the user taps something. This tap counts,
  // so we unmute video now, and for frames mode we unlock the audio engine here.
  $('video').muted = !soundWanted;
  if (mode === 'frames') ensureAudio();
  connect();
  loadWhoami();
};

// ---------------- WebSocket ----------------
function connect() {
  const q = new URLSearchParams({ role: 'viewer', mode, name: $('nameIn').value, pin: $('pinIn').value });
  // On the secure (HTTPS) link the WebSocket must be secure too: wss = WebSocket over TLS.
  const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${scheme}://${location.host}/ws?${q}`);
  ws.binaryType = 'arraybuffer';
  setHud('Connecting...');

  ws.onmessage = (e) => {
    if (typeof e.data !== 'string') {
      if (mode === 'rtc' || mode === 'sfu') return; // media never comes over the WebSocket
      net.bytes += e.data.byteLength;
      if (mode === 'video') return appendVideo(e.data);
      // Frames mode: read the 1-byte tag, then the payload.
      const tag = new Uint8Array(e.data, 0, 1)[0];
      const payload = e.data.slice(1);
      if (tag === TAG_FRAME) showFrame(payload);
      else if (tag === TAG_AUDIO) playPcm(payload);
      return;
    }
    const msg = JSON.parse(e.data);
    if (msg.type.startsWith('sfu_')) {
      sfu.handleMessage(msg).catch((err) => {
        console.warn('SFU error', err);
        if (mode === 'sfu') fallBack('SFU could not connect');
      });
      return;
    }
    if (msg.type === 'hello') {
      net.myIp = msg.ip;
      net.myPort = msg.port;
    } else if (msg.type === 'ping') {
      ws.send(JSON.stringify({ type: 'pong', seq: msg.seq })); // echo back so the server can time the round trip
      net.rtt = msg.rtt;
      net.jitter = msg.jitter;
    } else if (msg.type === 'video_start') {
      resetVideo(msg.mime, msg.catchUp);
      setHud('Live');
    } else if (msg.type === 'audio_meta') {
      // The host told us the PCM sample rate. Set up the audio engine and show the Sound button.
      audioRate = msg.rate;
      ensureAudio();
      audioCtx.resume().catch(() => {});
      updateSoundButton();
    } else if (msg.type === 'signal') {
      onSignal(msg.data);
    } else if (msg.type === 'talk') {
      onTalkPermission(msg);
    } else if (msg.type === 'question_ack') {
      $('askStatus').textContent = msg.ok ? 'Sent to the presenter.' : msg.reason || 'The presenter is not connected.';
      if (msg.ok) $('askIn').value = '';
    } else if (msg.type === 'rtc_full') {
      fallBack(`WebRTC is full (max ${msg.max})`);
    } else if (msg.type === 'stopped') {
      if (mode === 'rtc') closePeer();
      setHud('Host is not sharing right now');
    }
  };

  const thisWs = ws;
  if (mode === 'sfu') startSfu();
  ws.onclose = (e) => {
    if (thisWs !== ws) return; // an old socket we replaced on purpose (mode switch)
    if (e.code === 4000) return setHud('You were removed by the host');
    if (e.code === 4002) return; // rtc_full: fallBack() already reconnected
    // 1006 = abnormal close, e.g. Wi-Fi dropped or wrong PIN (HTTP 401 during the upgrade)
    setHud(`Disconnected (code ${e.code}), retrying...`);
    setTimeout(connect, 2000);
  };
}

function setHud(text) {
  $('hudStatus').textContent = text;
}

// ---------------- video mode (MediaSource Extensions) ----------------
let mediaSource = null;
let sourceBuffer = null;
let queue = [];
let jumpToLive = false;

// ---------------- sound ----------------
// Video mode: sound rides inside the <video>, so we mute/unmute that element.
// Frames mode: sound comes as PCM, so we play it through a Web Audio gain node
// and turn it up or down there. The Sound button works the same way for both.
let soundWanted = true; // the viewer's choice; the button toggles it
let streamHasAudio = false; // video mode: does the WebM carry an audio track?

// Web Audio playback state (frames mode)
let audioCtx = null;
let audioGain = null;
let audioRate = 0; // PCM sample rate announced by the host, 0 = no audio yet
let nextPlayTime = 0; // when the next audio chunk should start, in the context's clock

function thisModeHasAudio() {
  return usesVideoEl() ? streamHasAudio : audioRate > 0;
}

function isMuted() {
  return usesVideoEl() ? $('video').muted : !soundWanted;
}

function applyMute(muted) {
  soundWanted = !muted;
  if (usesVideoEl()) {
    $('video').muted = muted;
    $('video').play().catch(() => {});
  } else if (audioGain) {
    audioGain.gain.value = muted ? 0 : 1;
    audioCtx.resume().catch(() => {});
  }
}

function updateSoundButton() {
  const btn = $('soundBtn');
  btn.style.display = thisModeHasAudio() ? '' : 'none';
  btn.textContent = isMuted() ? 'Sound: off' : 'Sound: on';
}

$('soundBtn').onclick = (e) => {
  e.stopPropagation();
  applyMute(!isMuted());
  updateSoundButton();
};

// Create the audio engine. Must be called from a user gesture (the Join tap) so
// iOS Safari allows sound. A gain node lets the Sound button mute without
// tearing anything down.
function ensureAudio() {
  if (audioCtx) return;
  const Ctx = window.AudioContext || window.webkitAudioContext;
  audioCtx = new Ctx();
  audioGain = audioCtx.createGain();
  audioGain.gain.value = soundWanted ? 1 : 0;
  audioGain.connect(audioCtx.destination);
}

// Play one PCM chunk (16-bit signed samples). Each chunk is scheduled to start
// right when the previous one ends, so the sound is gapless. If we fall behind
// or run too far ahead, we nudge back toward the live edge.
function playPcm(buf) {
  if (!audioCtx || !audioRate) return;
  const int16 = new Int16Array(buf);
  const f32 = new Float32Array(int16.length);
  for (let i = 0; i < int16.length; i++) f32[i] = int16[i] / 0x8000; // back to -1..1
  const ab = audioCtx.createBuffer(1, f32.length, audioRate);
  ab.copyToChannel(f32, 0);
  const node = audioCtx.createBufferSource();
  node.buffer = ab;
  node.connect(audioGain);

  const now = audioCtx.currentTime;
  if (nextPlayTime < now + 0.05) nextPlayTime = now + 0.05; // fell behind: restart just ahead of now
  if (nextPlayTime > now + 0.5) nextPlayTime = now + 0.2; // too far ahead: trim the backlog
  node.start(nextPlayTime);
  nextPlayTime += ab.duration;
}

// ---------------- rtc mode (WebRTC) ----------------
// The host sends an offer (what it will send: video + audio, which codecs).
// We answer, then both browsers try pairs of addresses (ICE) until one works.
// No STUN/TURN servers: on a LAN the host's own address is enough, so this
// works with no internet.
let pc = null;
let rtcWatchdog = null;
let rtcLast = null; // previous getStats sample, to compute kbps
const RTC_CONFIG = { iceServers: [] };
const RTC_CONNECT_TIMEOUT_MS = 10000;

// Browsers hide local IPs behind random "xxxx.local" names (mDNS). Those
// don't resolve across a NAT (a re-shared hotspot), but we already know the
// host's real IP: it's the address we loaded this page from.
function fixLocalCandidate(cand) {
  if (!cand) return cand;
  // Only when we reached the laptop by its IP (local Wi-Fi). Through the public
  // link, location.hostname is a name like x.trycloudflare.com, not an address,
  // and STUN finds the public address instead.
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(location.hostname)) return cand;
  return cand.replace(/(candidate:\S+ \d+ \S+ \d+ )(\S+\.local)( )/i, `$1${location.hostname}$3`);
}

function fixSdp(sdp) {
  return sdp.replace(/^a=(candidate:.*)$/gm, (_line, c) => `a=${fixLocalCandidate(c)}`);
}

async function onSignal(data) {
  if (mode !== 'rtc' || !data) return;
  try {
    if (data.sdp && data.sdp.type === 'offer') {
      // A new offer means a new session (host started sharing again): start fresh.
      closePeer();
      createPeer();
      await pc.setRemoteDescription({ type: 'offer', sdp: fixSdp(data.sdp.sdp) });
      // Make the audio channel two-way now, with no mic attached yet. Later,
      // if the host lets us talk, we just plug the mic in (replaceTrack) and
      // no new offer/answer round is needed.
      for (const t of pc.getTransceivers()) {
        if (t.receiver.track?.kind === 'audio') t.direction = 'sendrecv';
      }
      await pc.setLocalDescription(await pc.createAnswer());
      ws.send(JSON.stringify({ type: 'signal', data: { sdp: pc.localDescription.toJSON() } }));
    } else if (data.candidate && pc) {
      await pc.addIceCandidate({ ...data.candidate, candidate: fixLocalCandidate(data.candidate.candidate) });
    }
  } catch (err) {
    console.warn('WebRTC signal error', err);
  }
}

function createPeer() {
  pc = new RTCPeerConnection(RTC_CONFIG);
  rtcLast = null;
  setHud('Connecting (WebRTC)...');
  pc.onicecandidate = (e) => {
    if (ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'signal', data: { candidate: e.candidate ? e.candidate.toJSON() : null } }));
    }
  };
  pc.ontrack = (e) => {
    const video = $('video');
    const stream = e.streams[0] || new MediaStream([e.track]);
    if (video.srcObject !== stream) video.srcObject = stream;
    streamHasAudio = stream.getAudioTracks().length > 0;
    video.muted = !soundWanted;
    video.play().catch(() => {
      video.muted = true;
      video.play().catch(() => setHud('Tap the screen to start playback'));
      updateSoundButton();
    });
    updateSoundButton();
  };
  const thisPc = pc;
  pc.onconnectionstatechange = () => {
    if (thisPc !== pc) return;
    const st = pc.connectionState;
    if (st === 'connected') {
      clearTimeout(rtcWatchdog);
      setHud('Live (WebRTC)');
    } else if (st === 'failed') {
      fallBack('WebRTC could not connect');
    }
  };
  // If ICE never finds a working path (for example UDP blocked), don't leave
  // the viewer staring at a black screen: switch to the TCP relay.
  clearTimeout(rtcWatchdog);
  rtcWatchdog = setTimeout(() => {
    if (thisPc === pc && pc.connectionState !== 'connected') fallBack('WebRTC timed out');
  }, RTC_CONNECT_TIMEOUT_MS);
}

function closePeer() {
  clearTimeout(rtcWatchdog);
  stopTalking(true);
  if (!pc) return;
  pc.onconnectionstatechange = null;
  pc.close();
  pc = null;
  $('video').srcObject = null;
}

async function startSfu() {
  setHud('Connecting (SFU)...');
  clearTimeout(sfuWatchdog);
  // If no screen arrives (host not sharing is fine, but a dead SFU path is
  // not), drop to direct WebRTC instead of a black screen. The watchdog is
  // cleared when the screen consumer arrives; if the host simply has not
  // started, the SFU setup below still succeeds and we re-arm a longer wait.
  try {
    await sfu.ensureDevice();
    await sfu.ensureRecvTransport();
    await sfu.consumeKnown((info2) => info2.source === 'screen');
    if (!sfuScreenProducerId) setHud('Waiting for the host to share (SFU)');
  } catch (err) {
    console.warn('SFU setup failed', err);
    fallBack('SFU could not connect');
  }
}

$('quality').onchange = () => {
  if (sfuScreenProducerId) sfu.setLayer(sfuScreenProducerId, Number($('quality').value)).catch(() => {});
};

// Give up on this mode and reconnect in the next best one:
// sfu -> rtc (direct) -> video/frames (WebSocket relay).
function fallBack(reason) {
  if (mode !== 'rtc' && mode !== 'sfu') return;
  console.warn('Falling back:', reason);
  closePeer();
  stopSfuMic();
  sfu.close();
  sfuScreenProducerId = null;
  mode = mode === 'sfu' && canUseRtc ? 'rtc' : fallbackMode;
  showMode();
  if (mode === 'frames') ensureAudio();
  setHud(`${reason}, switching to ${mode} mode...`);
  const old = ws;
  ws = null;
  old?.close();
  connect();
}

// ---------------- asking and talking ----------------
// Typed questions and the raised hand travel over the WebSocket, so they work
// in every mode. The voice itself rides back to the host on the WebRTC
// connection, so talking needs rtc mode.
let canTalk = false;
let handUp = false;
let micTrack = null;

$('askBtn').onclick = (e) => {
  e.stopPropagation();
  const box = $('askbox');
  box.style.display = box.style.display === 'block' ? 'none' : 'block';
  if (box.style.display === 'block') $('askIn').focus();
  $('askStatus').textContent = '';
};
$('askCancel').onclick = () => ($('askbox').style.display = 'none');
$('askSend').onclick = () => {
  const text = $('askIn').value.trim();
  if (!text || ws?.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify({ type: 'question', text }));
  $('askStatus').textContent = 'Sending...';
};
$('askIn').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    $('askSend').click();
  }
});
$('askbox').addEventListener('click', (e) => e.stopPropagation());

$('handBtn').onclick = (e) => {
  e.stopPropagation();
  if (ws?.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify({ type: 'hand', up: !handUp }));
};

// The server tells us what we may do. It changes whenever the host changes
// the talk setting or answers our raised hand.
function onTalkPermission(msg) {
  canTalk = msg.allowed;
  handUp = Boolean(msg.hand);
  if (!canTalk) stopTalking();
  $('talkBtn').style.display = canTalk ? '' : 'none';
  // No hand to raise if everyone may already talk.
  $('handBtn').style.display = canTalk ? 'none' : '';
  $('handBtn').textContent = handUp ? 'Lower hand' : 'Raise hand';
  $('handBtn').classList.toggle('on', handUp);
  if (canTalk && msg.mode === 'hand') setHud('The presenter lets you talk. Tap "Talk".');
  updateTalkButton();
}

function updateTalkButton() {
  $('talkBtn').textContent = micTrack ? 'Mic: on' : 'Talk';
  $('talkBtn').classList.toggle('on', Boolean(micTrack));
}

$('talkBtn').onclick = async (e) => {
  e.stopPropagation();
  if (micTrack) return stopTalking();
  // Browsers only allow the microphone on secure (HTTPS) pages.
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
    if (info?.securePort) {
      const url = `https://${location.hostname}:${info.securePort}/?name=${encodeURIComponent($('nameIn').value)}`;
      if (confirm('To talk, your browser needs the secure link. Open it now? You may see a "not private" warning once: choose "Advanced" or "Show details", then continue.')) {
        location.href = url;
      }
    } else {
      alert('Talking is not available: the presenter started without HTTPS.');
    }
    return;
  }
  if (mode === 'rtc' && (!pc || pc.connectionState !== 'connected')) return alert('Talking needs the WebRTC connection. Wait until the video says "Live (WebRTC)".');
  try {
    const mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    micTrack = mic.getAudioTracks()[0];
    if (mode === 'sfu') {
      const producer = await sfu.publish(micTrack, 'mic');
      sfuMicProducerId = producer.id;
      if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'talking', on: true }));
    } else {
      attachMic();
    }
    setHud(mode === 'sfu' ? 'Live (SFU), your mic is on' : 'Live (WebRTC), your mic is on');
  } catch (err) {
    alert('Could not use the microphone: ' + err.message);
  }
  updateTalkButton();
};

function audioSender() {
  return pc?.getTransceivers().find((t) => t.receiver.track?.kind === 'audio')?.sender;
}

function attachMic() {
  const sender = audioSender();
  if (sender && micTrack) sender.replaceTrack(micTrack).catch(() => {});
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'talking', on: true }));
}

function stopSfuMic() {
  if (sfuMicProducerId) sfu.unpublish(sfuMicProducerId);
  sfuMicProducerId = null;
}

function stopTalking(keepQuiet = false) {
  if (!micTrack) return;
  stopSfuMic();
  audioSender()?.replaceTrack(null).catch(() => {});
  micTrack.stop();
  micTrack = null;
  if (!keepQuiet && ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'talking', on: false }));
  updateTalkButton();
}

// WebRTC's own counters for the Network panel.
async function readRtcStats() {
  if (mode === 'sfu') {
    const entry = sfuScreenProducerId ? sfu.consumers.get(sfuScreenProducerId) : null;
    if (!entry) return null;
    const report = await entry.consumer.getStats();
    return statsFromReport(report);
  }
  if (!pc) return null;
  const report = await pc.getStats();
  return statsFromReport(report);
}

function statsFromReport(report) {
  const out = { kbps: 0, fps: null, size: null, lost: 0, jitter: null, codec: '', rtt: null, path: '' };
  let bytes = 0;
  let pairId = null;
  report.forEach((r) => {
    if (r.type === 'inbound-rtp') {
      bytes += r.bytesReceived || 0;
      if (r.kind === 'video') {
        out.fps = r.framesPerSecond ?? null;
        out.size = r.frameWidth ? `${r.frameWidth}x${r.frameHeight}` : null;
        out.lost = r.packetsLost || 0;
        out.jitter = r.jitter != null ? Math.round(r.jitter * 1000) : null;
        const codec = r.codecId && report.get(r.codecId);
        if (codec) out.codec = codec.mimeType;
      }
    } else if (r.type === 'transport' && r.selectedCandidatePairId) {
      pairId = r.selectedCandidatePairId;
    } else if (r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded' && !pairId) {
      pairId = r.id;
    }
  });
  const pair = pairId && report.get(pairId);
  if (pair) {
    if (pair.currentRoundTripTime != null) out.rtt = Math.round(pair.currentRoundTripTime * 1000);
    const local = report.get(pair.localCandidateId);
    const remote = report.get(pair.remoteCandidateId);
    if (local && remote) {
      out.path = `${(local.protocol || '').toUpperCase()} ${local.address || local.ip || 'hidden'}:${local.port} -> ${remote.address || remote.ip || '?'}:${remote.port}`;
    }
  }
  const now = performance.now();
  if (rtcLast) out.kbps = Math.round(((bytes - rtcLast.bytes) * 8) / (now - rtcLast.time));
  rtcLast = { bytes, time: now };
  return out;
}

function resetVideo(mime, catchUp) {
  queue = [];
  sourceBuffer = null;
  jumpToLive = Boolean(catchUp);
  // The host's mime string says which codecs are inside, e.g. "video/webm;codecs=vp8,opus".
  streamHasAudio = /opus|vorbis/i.test(mime);
  mediaSource = new MediaSource();
  const video = $('video');
  video.src = URL.createObjectURL(mediaSource);
  mediaSource.addEventListener('sourceopen', () => {
    // One SourceBuffer can hold both the video and the audio track of a WebM stream.
    sourceBuffer = mediaSource.addSourceBuffer(mime);
    sourceBuffer.mode = 'sequence'; // play chunks in arrival order, ignore their timestamps
    sourceBuffer.addEventListener('updateend', pump);
    pump();
  }, { once: true });
  video.muted = !soundWanted;
  video.play().catch(() => {
    // Autoplay WITH sound was blocked. Play muted so the picture still shows,
    // and let the user turn sound on with one tap.
    video.muted = true;
    video.play().catch(() => setHud('Tap the screen to start playback'));
    if (streamHasAudio) setHud('Live (tap "Sound" to hear it)');
    updateSoundButton();
  });
  updateSoundButton();
}

function appendVideo(buf) {
  queue.push(buf);
  pump();
}

// A SourceBuffer accepts one append at a time, so we queue the rest.
function pump() {
  if (!sourceBuffer || sourceBuffer.updating || !queue.length) return;
  try {
    sourceBuffer.appendBuffer(queue.shift());
  } catch (err) {
    if (err.name === 'QuotaExceededError') trimBuffer();
    else setHud('Video error, resyncing...');
  }
}

function trimBuffer() {
  const v = $('video');
  if (sourceBuffer && !sourceBuffer.updating && v.currentTime > 20) sourceBuffer.remove(0, v.currentTime - 10);
}

// Stay close to the live edge. If we fall behind (slow Wi-Fi, tab in
// background), skip forward instead of playing an ever-growing delay.
setInterval(() => {
  const v = $('video');
  if (mode !== 'video' || !v.buffered.length) return;
  const end = v.buffered.end(v.buffered.length - 1);
  if (jumpToLive || end - v.currentTime > 1.5) {
    v.currentTime = Math.max(0, end - 0.2);
    jumpToLive = false;
  }
  if (v.paused) v.play().catch(() => {});
  if (v.currentTime > 60) trimBuffer();
}, 500);

document.addEventListener('click', () => $('video').play().catch(() => {}));

// ---------------- frames mode ----------------
let lastUrl = null;
function showFrame(buf) {
  const url = URL.createObjectURL(new Blob([buf], { type: 'image/jpeg' }));
  $('frame').src = url;
  if (lastUrl) URL.revokeObjectURL(lastUrl); // free the previous image's memory
  lastUrl = url;
  setHud('Live');
}

// ---------------- network panel ----------------
async function loadWhoami() {
  try {
    whoami = await (await fetch('/api/whoami')).json();
  } catch {}
}

setInterval(async () => {
  net.kbps = Math.round((net.bytes * 8) / 1000);
  net.bytes = 0;
  const rtc = mode === 'rtc' || mode === 'sfu' ? await readRtcStats().catch(() => null) : null;
  if ($('netpanel').style.display !== 'block') return;
  const rows = [
    ['Server sees you as', `${net.myIp}:${net.myPort}`],
    ['Server', whoami ? `${whoami.serverIp}:${whoami.serverPort}` : '?'],
    ['Subnet', whoami?.subnet ?? '?'],
    ['Same subnet?', whoami ? (whoami.sameSubnet ? 'yes (direct)' : 'no (routed or NAT)') : '?'],
    ['Round-trip time', net.rtt == null ? 'measuring...' : `${net.rtt} ms`],
    ['Jitter', net.jitter == null ? '-' : `${net.jitter} ms`],
    ['Download', `${mode === 'rtc' || mode === 'sfu' ? rtc?.kbps ?? 0 : net.kbps} kbps`],
    ['Transport', mode === 'sfu' ? 'Video: RTP over UDP via the SFU on the presenter laptop. Signaling + pings: WebSocket over TCP' : mode === 'rtc' ? 'Video: RTP over UDP (WebRTC). Signaling + pings: WebSocket over TCP' : 'WebSocket over TCP'],
    ['Mode', MODE_LABELS[mode]],
    ['Audio', !thisModeHasAudio() ? 'host sends none' : isMuted() ? 'available, muted' : usesVideoEl() ? 'Opus, playing' : `PCM ${audioRate} Hz, playing`],
  ];
  if (mode === 'rtc' || mode === 'sfu') {
    rows.push(
      ['WebRTC state', mode === 'sfu' ? (sfuScreenProducerId ? 'connected (SFU)' : 'waiting for the host') : pc ? pc.connectionState : 'waiting for the host'],
      ['Media path', rtc?.path || '-'],
      ['UDP round trip', rtc?.rtt == null ? '-' : `${rtc.rtt} ms`],
      ['Codec', rtc?.codec || '-'],
      ['Picture', rtc?.size ? `${rtc.size} at ${rtc.fps ?? '-'} fps` : '-'],
      ['Packets lost', rtc ? `${rtc.lost} (skipped, never resent)` : '-'],
      ['Media jitter', rtc?.jitter == null ? '-' : `${rtc.jitter} ms`],
    );
  }
  $('netInfo').innerHTML = rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('');
}, 1000);

$('netBtn').onclick = (e) => {
  e.stopPropagation();
  const p = $('netpanel');
  p.style.display = p.style.display === 'block' ? 'none' : 'block';
};
$('fsBtn').onclick = (e) => {
  e.stopPropagation();
  document.fullscreenElement ? document.exitFullscreen() : $('stage').requestFullscreen?.();
};

loadInfo();
