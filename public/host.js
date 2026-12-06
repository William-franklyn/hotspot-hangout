// host.js: runs in the presenter's browser at http://localhost:PORT/host
// Captures the screen and pushes it to the server over ONE WebSocket:
//   0x01 + WebM chunk  -> "video" viewers (MediaRecorder output, efficient)
//   0x02 + JPEG image  -> "frames" viewers (works on browsers without MediaSource, e.g. iPhone)
// Encoding only happens when at least one viewer of that kind is connected.

const $ = (id) => document.getElementById(id);
const MSG_VIDEO = 0x01;
const MSG_FRAME = 0x02;

let ws = null;
let stream = null;
let recorder = null;
let recorderGen = 0; // increments every restart so stale chunks are ignored
let sendChain = Promise.resolve(); // keeps chunks in order
let frameTimer = null;
let demand = { video: 0, frames: 0 };
let bytesSent = 0;

// ---------------- WebSocket to our own server ----------------
function connect() {
  ws = new WebSocket(`ws://${location.host}/ws?role=host`);
  ws.binaryType = 'arraybuffer';
  ws.onopen = () => {
    if (stream) ws.send(JSON.stringify({ type: 'live' }));
  };
  ws.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    if (msg.type === 'demand') onDemand(msg);
    if (msg.type === 'stats') renderViewers(msg.viewers);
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
async function startShare() {
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: 24, max: 30 }, width: { max: 1920 }, height: { max: 1080 } },
      audio: false,
    });
  } catch (err) {
    alert('Screen capture was cancelled or blocked: ' + err.message);
    return;
  }
  $('preview').srcObject = stream;
  stream.getVideoTracks()[0].addEventListener('ended', stopShare); // user clicked browser's "Stop sharing"
  $('shareBtn').disabled = true;
  $('stopBtn').disabled = false;
  setBadge(true);
  ws.send(JSON.stringify({ type: 'live' }));
  onDemand({ ...demand, restart: true });
}

function stopShare() {
  stopRecorder();
  stopFrames();
  stream?.getTracks().forEach((t) => t.stop());
  stream = null;
  $('preview').srcObject = null;
  $('shareBtn').disabled = false;
  $('stopBtn').disabled = true;
  setBadge(false);
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'stopped' }));
}

// The server tells us how many viewers of each kind exist.
function onDemand(msg) {
  demand = { video: msg.video, frames: msg.frames };
  if (!stream) return;
  if (demand.video > 0 && (!recorder || msg.restart)) startRecorder();
  if (demand.video === 0) stopRecorder();
  if (demand.frames > 0) startFrames();
  else stopFrames();
}

// ---------------- video path (MediaRecorder -> WebM chunks) ----------------
function pickMime() {
  const options = ['video/webm;codecs=vp8', 'video/webm;codecs=vp9', 'video/webm'];
  return options.find((m) => MediaRecorder.isTypeSupported(m)) || '';
}

function startRecorder() {
  stopRecorder();
  const mime = pickMime();
  if (!mime) {
    console.warn('MediaRecorder WebM not supported in this browser; only frames mode will work.');
    return;
  }
  const gen = ++recorderGen;
  recorder = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: Number($('bitrate').value) });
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
  const tbody = $('viewers');
  if (!list.length) {
    tbody.innerHTML = '<tr><td colspan="10" class="muted">No viewers yet.</td></tr>';
    return;
  }
  tbody.innerHTML = list
    .map((v) => {
      const path = v.sharedIp > 1 ? `<span class="warn">NAT (${v.sharedIp} share IP)</span>`
        : v.inSubnet === false ? '<span class="warn">routed (other subnet)</span>'
        : '<span class="good">direct</span>';
      return `<tr>
        <td>${esc(v.name)}${v.lagging ? ' <span class="bad">lagging</span>' : ''}</td>
        <td class="mono">${esc(v.ip)}:${v.port}</td>
        <td>${v.mode}</td>
        <td class="mono ${rttClass(v.rttAvg)}">${v.rtt ?? '-'} ms (${v.rttAvg ?? '-'})</td>
        <td class="mono">${v.jitter} ms</td>
        <td class="mono">${v.kbps} kbps</td>
        <td class="mono ${v.bufferedKB > 500 ? 'bad' : ''}">${v.bufferedKB} KB</td>
        <td class="mono">${v.dropped}${v.pingsLost ? ` / ${v.pingsLost} pings` : ''}</td>
        <td>${path}</td>
        <td><button data-kick="${v.id}">Remove</button></td>
      </tr>`;
    })
    .join('');
}

$('viewers').addEventListener('click', (e) => {
  const id = e.target.dataset?.kick;
  if (id) fetch('/api/host/kick', { method: 'POST', body: JSON.stringify({ id }) });
});

async function refreshState() {
  const s = await (await fetch('/api/host/state')).json();
  $('title').textContent = s.title;
  $('qr').innerHTML = s.qrSvg;
  $('viewerUrl').textContent = s.viewerUrl;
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
$('bitrate').onchange = () => stream && demand.video && startRecorder();

// Upload rate display
setInterval(() => {
  $('sendInfo').textContent = stream ? `upload ${Math.round((bytesSent * 8) / 1000)} kbps` : '';
  bytesSent = 0;
}, 1000);

connect();
refreshState();
setInterval(refreshState, 3000);
