// viewer.js: runs on students' phones/laptops at http://HOST_IP:PORT/
// Two playback modes:
//   video  -> WebM chunks fed into MediaSource (smooth, low bandwidth); sound is inside the WebM
//   frames -> independent JPEG images (works everywhere, e.g. iPhone Safari); sound arrives
//             separately as raw PCM and is played with the Web Audio API
// In frames mode each binary message starts with a 1-byte tag: 0x02 = JPEG, 0x03 = audio.

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);

const TAG_FRAME = 0x02;
const TAG_AUDIO = 0x03;

const VIDEO_MIME_TEST = 'video/webm; codecs="vp8"';
const canUseVideo = 'MediaSource' in window && MediaSource.isTypeSupported(VIDEO_MIME_TEST);
const mode = params.get('mode') || (canUseVideo ? 'video' : 'frames');
$('modeLabel').textContent = mode === 'video' ? 'video (MediaSource)' : 'frames (JPEG)';

let ws = null;
let info = null;
let net = { rtt: null, jitter: null, bytes: 0, kbps: 0, myIp: '?', myPort: '?' };
let whoami = null;

// ---------------- join screen ----------------
async function loadInfo() {
  try {
    info = await (await fetch('/api/info')).json();
    $('title').textContent = info.title;
    $('status').textContent = info.live ? `Live now, ${info.viewers} watching` : 'Waiting for the host to start sharing';
    $('pinWrap').style.display = info.pinRequired ? 'block' : 'none';
  } catch {
    $('status').textContent = 'Cannot reach the server. Are you on the same Wi-Fi/hotspot?';
  }
}
$('nameIn').value = localStorage.getItem('hh-name') || '';

$('joinBtn').onclick = () => {
  try { localStorage.setItem('hh-name', $('nameIn').value); } catch {}
  $('join').style.display = 'none';
  $('stage').style.display = 'block';
  $(mode === 'video' ? 'video' : 'frame').style.display = 'block';
  $(mode === 'video' ? 'frame' : 'video').style.display = 'none';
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
  ws = new WebSocket(`ws://${location.host}/ws?${q}`);
  ws.binaryType = 'arraybuffer';
  setHud('Connecting...');

  ws.onmessage = (e) => {
    if (typeof e.data !== 'string') {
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
    } else if (msg.type === 'stopped') {
      setHud('Host is not sharing right now');
    }
  };

  ws.onclose = (e) => {
    if (e.code === 4000) return setHud('You were removed by the host');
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
  return mode === 'video' ? streamHasAudio : audioRate > 0;
}

function isMuted() {
  return mode === 'video' ? $('video').muted : !soundWanted;
}

function applyMute(muted) {
  soundWanted = !muted;
  if (mode === 'video') {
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

setInterval(() => {
  net.kbps = Math.round((net.bytes * 8) / 1000);
  net.bytes = 0;
  if ($('netpanel').style.display !== 'block') return;
  const rows = [
    ['Server sees you as', `${net.myIp}:${net.myPort}`],
    ['Server', whoami ? `${whoami.serverIp}:${whoami.serverPort}` : '?'],
    ['Subnet', whoami?.subnet ?? '?'],
    ['Same subnet?', whoami ? (whoami.sameSubnet ? 'yes (direct)' : 'no (routed or NAT)') : '?'],
    ['Round-trip time', net.rtt == null ? 'measuring...' : `${net.rtt} ms`],
    ['Jitter', net.jitter == null ? '-' : `${net.jitter} ms`],
    ['Download', `${net.kbps} kbps`],
    ['Transport', 'WebSocket over TCP'],
    ['Mode', mode],
    ['Audio', !thisModeHasAudio() ? 'host sends none' : isMuted() ? 'available, muted' : mode === 'video' ? 'Opus, playing' : `PCM ${audioRate} Hz, playing`],
  ];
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
