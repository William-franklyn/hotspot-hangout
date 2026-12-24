#!/usr/bin/env node
// selftest.js: starts the server on a spare port and checks HTTP, the
// WebSocket relay (with a fake host), WebRTC signaling, PIN protection,
// RTT stats and UDP.
// Usage: npm test

import { spawn } from 'node:child_process';
import dgram from 'node:dgram';
import https from 'node:https';
import WebSocket from 'ws';

const PORT = 18080;
const base = `http://127.0.0.1:${PORT}`;
let failures = 0;
const check = (ok, label) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`);
  if (!ok) failures++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const server = spawn(process.execPath, ['server/index.js', '--port', String(PORT), '--title', 'Selftest', '--max-rtc', '1', '--https-port', '18443'], { stdio: 'pipe' });
let log = '';
server.stdout.on('data', (d) => (log += d));
server.stderr.on('data', (d) => (log += d));
// Wait for the server (mediasoup worker startup can take a moment).
for (let i = 0; i < 40; i++) {
  try {
    const r = await fetch(`${base}/api/info`);
    if (r.ok) break;
  } catch {}
  await sleep(250);
}

try {
  // ---- HTTP ----
  const info = await (await fetch(`${base}/api/info`)).json();
  check(info.title === 'Selftest', 'GET /api/info returns title');
  check((await fetch(`${base}/host`)).status === 200, 'GET /host allowed from localhost');
  check((await fetch(`${base}/nope`)).status === 404, 'unknown route -> 404');
  const who = await (await fetch(`${base}/api/whoami`)).json();
  check(who.yourIp === '127.0.0.1' && who.yourPort > 0, 'GET /api/whoami shows client IP:port');
  const st = await (await fetch(`${base}/api/host/state`)).json();
  check(st.iface && st.iface.cidr && st.qrSvg.startsWith('<svg'), 'host state has subnet info and QR');

  // ---- relay with a fake host ----
  const host = new WebSocket(`ws://127.0.0.1:${PORT}/ws?role=host`);
  const hostMsgs = [];
  host.on('message', (d, bin) => !bin && hostMsgs.push(JSON.parse(d.toString())));
  await new Promise((r) => host.on('open', r));
  host.send(JSON.stringify({ type: 'live' }));

  const openViewer = (mode, name) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws?role=viewer&mode=${mode}&name=${name}`);
    const got = { json: [], bin: [] };
    ws.on('message', (d, bin) => {
      if (bin) return got.bin.push(d);
      const m = JSON.parse(d.toString());
      got.json.push(m);
      if (m.type === 'ping') ws.send(JSON.stringify({ type: 'pong', seq: m.seq }));
    });
    return { ws, got, ready: new Promise((r) => ws.on('open', r)) };
  };

  const v1 = openViewer('video', 'alice');
  const f1 = openViewer('frames', 'bob');
  await Promise.all([v1.ready, f1.ready]);
  await sleep(1000);
  const demand = hostMsgs.filter((m) => m.type === 'demand').pop();
  check(demand && demand.video === 1 && demand.frames === 1, 'host told about 1 video + 1 frames viewer');
  check(hostMsgs.some((m) => m.type === 'demand' && m.restart), 'host asked to start a recorder epoch');

  host.send(JSON.stringify({ type: 'video_start', mime: 'video/webm;codecs=vp8,opus' }));
  for (let i = 0; i < 5; i++) host.send(Buffer.concat([Buffer.from([0x01]), Buffer.alloc(1000, i)]));
  host.send(Buffer.concat([Buffer.from([0x02]), Buffer.alloc(500, 9)])); // one JPEG frame
  host.send(JSON.stringify({ type: 'audio_meta', rate: 48000 }));
  host.send(Buffer.concat([Buffer.from([0x03]), Buffer.alloc(200, 7)])); // one PCM audio chunk
  await sleep(300);
  check(v1.got.json.some((m) => m.type === 'video_start'), 'video viewer got video_start');
  check(v1.got.bin.length === 5 && v1.got.bin[0].length === 1000, 'video viewer got 5 chunks without the 1-byte header');
  check(v1.got.bin.every((b) => b.length === 1000), 'video viewer got NO audio/frames (sound is inside its WebM)');
  // Frames viewer gets tagged messages: [0x02]+JPEG (501) and [0x03]+PCM (201)
  const jpeg = f1.got.bin.find((b) => b[0] === 0x02);
  const pcm = f1.got.bin.find((b) => b[0] === 0x03);
  check(jpeg && jpeg.length === 501, 'frames viewer got the tagged JPEG (0x02 + 500 bytes)');
  check(pcm && pcm.length === 201, 'frames viewer got the tagged PCM audio (0x03 + 200 bytes)');
  check(f1.got.json.some((m) => m.type === 'audio_meta' && m.rate === 48000), 'frames viewer got audio_meta with sample rate');

  // late joiner should get the cached epoch
  const v2 = openViewer('video', 'carol');
  await v2.ready;
  await sleep(300);
  check(v2.got.json.some((m) => m.type === 'video_start' && m.catchUp) && v2.got.bin.length === 5, 'late joiner replayed cached epoch');

  // a frames viewer joining AFTER audio started should still learn the sample rate
  const f2 = openViewer('frames', 'dina');
  await f2.ready;
  await sleep(300);
  check(f2.got.json.some((m) => m.type === 'audio_meta' && m.rate === 48000), 'late frames joiner got cached audio_meta');

  await sleep(2300);
  const stats = hostMsgs.filter((m) => m.type === 'stats').pop();
  const alice = stats?.viewers.find((v) => v.name === 'alice');
  check(alice && typeof alice.rtt === 'number', `RTT measured (${alice?.rtt} ms)`);
  check(alice && alice.sharedIp === 4, 'NAT grouping counts 4 viewers on one source IP');

  // ---- WebRTC signaling ----
  // The server never touches rtc media; it only forwards offers, answers and
  // ICE candidates between the host and one viewer, adding the viewer's IP.
  const r1 = openViewer('rtc', 'erin');
  await r1.ready;
  await sleep(300);
  const rtcDemand = hostMsgs.filter((m) => m.type === 'demand').pop();
  const erinId = rtcDemand?.rtcPeers?.[0]?.id;
  check(rtcDemand && rtcDemand.rtc === 1 && erinId && rtcDemand.rtcPeers[0].ip === '127.0.0.1', 'host told about 1 rtc viewer with its id and IP');
  check(rtcDemand && rtcDemand.frames === 2 && rtcDemand.video === 2, 'rtc viewer not counted as a frames or video viewer');

  host.send(JSON.stringify({ type: 'signal', to: erinId, data: { sdp: { type: 'offer', sdp: 'v=0 fake' } } }));
  await sleep(200);
  check(r1.got.json.some((m) => m.type === 'signal' && m.data?.sdp?.type === 'offer'), 'host offer forwarded to the rtc viewer');

  r1.ws.send(JSON.stringify({ type: 'signal', data: { sdp: { type: 'answer', sdp: 'v=0 fake' } } }));
  await sleep(200);
  const fwd = hostMsgs.find((m) => m.type === 'signal');
  check(fwd && fwd.from === erinId && fwd.ip === '127.0.0.1' && fwd.data.sdp.type === 'answer', 'viewer answer forwarded to host with viewer id and IP');

  host.send(Buffer.concat([Buffer.from([0x01]), Buffer.alloc(100, 1)]));
  host.send(Buffer.concat([Buffer.from([0x02]), Buffer.alloc(100, 2)]));
  await sleep(200);
  check(r1.got.bin.length === 0, 'rtc viewer gets no relay media over the WebSocket');

  const r2 = openViewer('rtc', 'fred'); // --max-rtc 1, so this one must be turned away
  const r2Close = new Promise((r) => r2.ws.on('close', (code) => r(code)));
  const r2Code = await r2Close;
  check(r2.got.json.some((m) => m.type === 'rtc_full' && m.max === 1) && r2Code === 4002, 'rtc viewer past --max-rtc told rtc_full (close 4002)');

  // ---- questions, raised hands, talking back ----
  const last = (got, type) => got.json.filter((m) => m.type === type).pop();
  r1.ws.send(JSON.stringify({ type: 'question', text: '  What is   NAT? ' }));
  await sleep(200);
  const q = hostMsgs.find((m) => m.type === 'question');
  check(q && q.name === 'erin' && q.text === 'What is NAT?' && last(r1.got, 'question_ack')?.ok, 'typed question reaches the host, cleaned up, and is acknowledged');
  r1.ws.send(JSON.stringify({ type: 'question', text: 'again' }));
  await sleep(200);
  check(last(r1.got, 'question_ack')?.ok === false && hostMsgs.filter((m) => m.type === 'question').length === 1, 'second question within 2 s is refused (flood limit)');

  check(last(r1.got, 'talk')?.allowed === false, 'talking starts off');
  r1.ws.send(JSON.stringify({ type: 'hand', up: true }));
  await sleep(1200);
  let erinRow = hostMsgs.filter((m) => m.type === 'stats').pop()?.viewers.find((v) => v.name === 'erin');
  check(last(r1.got, 'talk')?.hand === true && erinRow?.hand === true, 'raised hand shows up for the viewer and the host');

  host.send(JSON.stringify({ type: 'talk_mode', mode: 'hand' }));
  host.send(JSON.stringify({ type: 'allow_talk', id: erinId, allow: true }));
  await sleep(200);
  check(last(r1.got, 'talk')?.allowed === true && last(r1.got, 'talk')?.hand === false, 'host approves the hand: viewer may talk, hand goes down');
  host.send(JSON.stringify({ type: 'allow_talk', id: erinId, allow: false }));
  await sleep(200);
  check(last(r1.got, 'talk')?.allowed === false, 'host can take the mic away again');

  host.send(JSON.stringify({ type: 'talk_mode', mode: 'all' }));
  await sleep(200);
  check(last(r1.got, 'talk')?.allowed === true && last(v1.got, 'talk')?.allowed === false, '"everyone" mode lets rtc viewers talk, not relay viewers (no WebRTC to carry the mic)');
  host.send(JSON.stringify({ type: 'talk_mode', mode: 'off' }));
  await sleep(200);
  check(last(r1.got, 'talk')?.allowed === false, '"nobody" mode takes every mic away');

  // ---- HTTPS copy of the site (needed for the viewer's mic) ----
  const secure = await new Promise((r) => {
    https.get('https://127.0.0.1:18443/api/info', { rejectUnauthorized: false }, (res) => {
      let b = '';
      const tls = res.socket.getProtocol(); // read now: the socket is gone after 'end'
      res.on('data', (c) => (b += c));
      res.on('end', () => r({ status: res.statusCode, body: JSON.parse(b), tls }));
    }).on('error', (e) => r({ error: e.message }));
  });
  check(secure.status === 200 && secure.body.title === 'Selftest' && secure.body.securePort === 18443, `HTTPS server answers with a self-signed cert (${secure.tls || secure.error})`);

  // ---- online mode safety: tunnel visitors are never the host ----
  // Cloudflare's tunnel connects from 127.0.0.1 but adds cf-connecting-ip.
  const viaCf = { headers: { 'cf-connecting-ip': '203.0.113.7' } };
  check((await fetch(`${base}/host`, viaCf)).status === 403, 'tunnel visitor (cf-connecting-ip) blocked from /host');
  check((await fetch(`${base}/api/host/state`, viaCf)).status === 403, 'tunnel visitor blocked from host API');
  const cfWho = await (await fetch(`${base}/api/whoami`, viaCf)).json();
  check(cfWho.yourIp === '203.0.113.7', 'tunnel visitor seen by their real IP');
  const fakeHost = new WebSocket(`ws://127.0.0.1:${PORT}/ws?role=host`, { headers: { 'cf-connecting-ip': '203.0.113.7' } });
  const fakeHostResult = await new Promise((r) => {
    fakeHost.on('unexpected-response', (_req, res) => r(res.statusCode));
    fakeHost.on('open', () => r('open'));
    fakeHost.on('error', () => r('error'));
  });
  check(fakeHostResult === 403, 'tunnel visitor cannot connect as host over WebSocket');
  const offlineInfo = await (await fetch(`${base}/api/info`)).json();
  check(Array.isArray(offlineInfo.iceServers) && offlineInfo.iceServers.length === 0, 'offline mode uses no STUN servers');

  // ---- SFU (mediasoup on the host laptop) ----
  // Host publishes once; mediasoup forwards a layer to each sfu viewer.
  // Here we check signaling and authorization without a real browser.
  const sfuInfo = await (await fetch(`${base}/api/info`)).json();
  check(sfuInfo.sfuAvailable === true, 'SFU available for local viewers');
  const s1 = openViewer('sfu', 'gina');
  await s1.ready;
  await sleep(400);
  const sfuDemand = hostMsgs.filter((m) => m.type === 'demand').pop();
  check(sfuDemand && sfuDemand.sfu === 1 && sfuDemand.sfuReady === true, 'host told about 1 sfu viewer, SFU ready');
  const sfuReq = (ws, got, reqId, method, data = {}) => new Promise((resolve) => {
    const iv = setInterval(() => {
      const m = got.json.find((x) => x.type === 'sfu_response' && x.reqId === reqId);
      if (m) { clearInterval(iv); resolve(m); }
    }, 50);
    ws.send(JSON.stringify({ type: 'sfu_request', reqId, method, data }));
    setTimeout(() => { clearInterval(iv); resolve(null); }, 3000);
  });
  const caps = await sfuReq(s1.ws, s1.got, 1, 'getCaps');
  const codecNames = caps?.data?.rtpCapabilities?.codecs?.map((c) => c.mimeType) || [];
  check(caps?.ok && codecNames.includes('video/VP8') && codecNames.includes('audio/opus'), 'SFU router offers VP8 + Opus');
  const transport = await sfuReq(s1.ws, s1.got, 2, 'createTransport', { direction: 'recv' });
  check(transport?.ok && transport.data.id && transport.data.iceCandidates.length > 0, 'SFU creates a WebRTC transport with ICE candidates');
  const micDenied = await sfuReq(s1.ws, s1.got, 3, 'produce', {
    kind: 'audio', rtpParameters: { codecs: [], encodings: [] }, appData: { source: 'mic' },
  });
  check(micDenied && micDenied.ok === false, 'viewer mic publish refused while talking is off (server decides)');
  const screenDenied = await sfuReq(s1.ws, s1.got, 4, 'produce', {
    kind: 'video', rtpParameters: { codecs: [], encodings: [] }, appData: { source: 'screen' },
  });
  check(screenDenied && screenDenied.ok === false, 'viewer cannot publish a screen, only the host can');
  const clientLib = await fetch(`${base}/mediasoup-client/index.js`);
  check(clientLib.status === 200, 'mediasoup-client library served to browsers');
  s1.ws.close();
  await sleep(200);

  // ---- PIN ----
  await fetch(`${base}/api/host/settings`, { method: 'POST', body: JSON.stringify({ pin: '4321' }) });
  const bad = new WebSocket(`ws://127.0.0.1:${PORT}/ws?role=viewer&pin=0000`);
  const badResult = await new Promise((r) => {
    bad.on('unexpected-response', (_req, res) => r(res.statusCode));
    bad.on('open', () => r('open'));
    bad.on('error', () => r('error'));
  });
  check(badResult === 401, 'wrong PIN rejected with HTTP 401 during upgrade');

  // ---- UDP echo + discovery query ----
  const udp = dgram.createSocket('udp4');
  const echoed = await new Promise((r) => {
    udp.once('message', (b) => r(b.toString()));
    udp.send('hello', 41235, '127.0.0.1');
    setTimeout(() => r(null), 1000);
  });
  check(echoed === 'hello', 'UDP echo service bounced the datagram');
  const reply = await new Promise((r) => {
    udp.once('message', (b) => r(JSON.parse(b.toString())));
    udp.send('HANGOUT?', 41234, '127.0.0.1');
    setTimeout(() => r(null), 1000);
  });
  check(reply && reply.app === 'hotspot-hangout' && reply.url, 'UDP discovery query answered');
  udp.close();

  [host, v1.ws, f1.ws, v2.ws, f2.ws, r1.ws].forEach((w) => w.close());
} catch (e) {
  console.error(e);
  failures++;
} finally {
  server.kill('SIGINT');
  await sleep(300);
  if (failures) console.log('\n--- server log ---\n' + log);
  console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
  process.exit(failures ? 1 : 0);
}
