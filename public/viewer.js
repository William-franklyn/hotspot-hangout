// viewer.js: runs on students' phones/laptops at http://HOST_IP:PORT/
// Two playback modes:
//   video  -> WebM chunks fed into MediaSource (smooth, low bandwidth)
//   frames -> independent JPEG images (works everywhere, e.g. iPhone Safari)

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);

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
      return mode === 'video' ? appendVideo(e.data) : showFrame(e.data);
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

function resetVideo(mime, catchUp) {
  queue = [];
  sourceBuffer = null;
  jumpToLive = Boolean(catchUp);
  mediaSource = new MediaSource();
  const video = $('video');
  video.src = URL.createObjectURL(mediaSource);
  mediaSource.addEventListener('sourceopen', () => {
    sourceBuffer = mediaSource.addSourceBuffer(mime);
    sourceBuffer.mode = 'sequence'; // play chunks in arrival order, ignore their timestamps
    sourceBuffer.addEventListener('updateend', pump);
    pump();
  }, { once: true });
  video.play().catch(() => setHud('Tap the screen to start playback'));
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
