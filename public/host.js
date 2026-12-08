// host.js: runs in the presenter's browser at http://localhost:PORT/host
// Captures the screen and pushes it to the server over ONE WebSocket:
//   0x01 + WebM chunk  -> "video" viewers (MediaRecorder output, efficient)
//   0x02 + JPEG image  -> "frames" viewers (works on browsers without MediaSource, e.g. iPhone)
// Encoding only happens when at least one viewer of that kind is connected.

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
    ? `Sending sound: ${labels.join(' + ')}. Opus to video viewers, raw PCM to iPhone viewers.`
    : 'No sound is being sent. If you wanted screen audio, stop and share again, and turn on "Share audio" in the picker.';
  if (!sources.length) return new MediaStream([videoTrack]);

  audioCtx = new AudioContext();
  const mixOut = audioCtx.createMediaStreamDestination();
  for (const s of sources) audioCtx.createMediaStreamSource(s).connect(mixOut);
  return new MediaStream([videoTrack, ...mixOut.stream.getAudioTracks()]);
}

function stopShare() {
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
  demand = { video: msg.video, frames: msg.frames };
  if (!stream) return;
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
