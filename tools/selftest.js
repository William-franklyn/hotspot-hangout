#!/usr/bin/env node
// selftest.js: starts the server on a spare port and checks HTTP, the
// WebSocket relay (with a fake host), PIN protection, RTT stats and UDP.
// Usage: npm test

import { spawn } from 'node:child_process';
import dgram from 'node:dgram';
import WebSocket from 'ws';

const PORT = 18080;
const base = `http://127.0.0.1:${PORT}`;
let failures = 0;
const check = (ok, label) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`);
  if (!ok) failures++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const server = spawn(process.execPath, ['server/index.js', '--port', String(PORT), '--title', 'Selftest'], { stdio: 'pipe' });
let log = '';
server.stdout.on('data', (d) => (log += d));
server.stderr.on('data', (d) => (log += d));
await sleep(800);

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

  [host, v1.ws, f1.ws, v2.ws].forEach((w) => w.close());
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
