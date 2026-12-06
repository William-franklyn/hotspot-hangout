#!/usr/bin/env node
// probe.js: measure the network path to the host with raw UDP and with TCP,
// side by side.
//   UDP: send N numbered datagrams to the echo service and count how many
//        come back. UDP never retransmits, so lost = really lost.
//   TCP: time N tiny HTTP requests. TCP hides loss by retransmitting, so you
//        never see "lost" packets, you see higher and spikier latency instead.
// Usage: npm run probe -- <host-ip> [count] [http-port]

import dgram from 'node:dgram';
import http from 'node:http';

const host = process.argv[2];
const count = Number(process.argv[3] || 100);
const httpPort = Number(process.argv[4] || 8080);
const ECHO_PORT = 41235;

if (!host) {
  console.log('Usage: npm run probe -- <host-ip> [count] [http-port]');
  process.exit(1);
}

function stats(samples) {
  if (!samples.length) return { min: '-', avg: '-', max: '-', jitter: '-' };
  const avg = samples.reduce((a, b) => a + b, 0) / samples.length;
  let jitter = 0;
  for (let i = 1; i < samples.length; i++) jitter += Math.abs(samples[i] - samples[i - 1]);
  jitter = samples.length > 1 ? jitter / (samples.length - 1) : 0;
  const f = (n) => n.toFixed(2);
  return { min: f(Math.min(...samples)), avg: f(avg), max: f(Math.max(...samples)), jitter: f(jitter) };
}

function udpProbe() {
  return new Promise((resolve) => {
    const sock = dgram.createSocket('udp4');
    const sentAt = new Map();
    const rtts = [];
    let outOfOrder = 0;
    let lastSeq = 0;

    sock.on('message', (buf) => {
      const seq = buf.readUInt32BE(0);
      const t = sentAt.get(seq);
      if (t === undefined) return; // duplicate
      sentAt.delete(seq);
      rtts.push(Number(process.hrtime.bigint() - t) / 1e6);
      if (seq < lastSeq) outOfOrder++;
      lastSeq = Math.max(lastSeq, seq);
    });

    let seq = 0;
    const timer = setInterval(() => {
      seq++;
      const buf = Buffer.alloc(64); // 4-byte sequence number + padding
      buf.writeUInt32BE(seq, 0);
      sentAt.set(seq, process.hrtime.bigint());
      sock.send(buf, ECHO_PORT, host);
      if (seq >= count) {
        clearInterval(timer);
        setTimeout(() => {
          sock.close();
          resolve({ sent: count, received: rtts.length, outOfOrder, ...stats(rtts) });
        }, 1500); // wait for stragglers
      }
    }, 20);
  });
}

async function tcpProbe() {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 }); // reuse ONE TCP connection
  const rtts = [];
  let failed = 0;
  for (let i = 0; i < count; i++) {
    const t = process.hrtime.bigint();
    try {
      await new Promise((resolve, reject) => {
        const req = http.get({ host, port: httpPort, path: '/api/info', agent, timeout: 3000 }, (res) => {
          res.resume();
          res.on('end', resolve);
        });
        req.on('error', reject);
        req.on('timeout', () => req.destroy(new Error('timeout')));
      });
      rtts.push(Number(process.hrtime.bigint() - t) / 1e6);
    } catch {
      failed++;
    }
  }
  agent.destroy();
  return { sent: count, received: rtts.length, failed, ...stats(rtts) };
}

console.log(`Probing ${host} with ${count} UDP datagrams and ${count} HTTP-over-TCP requests...\n`);
const udp = await udpProbe();
const tcp = await tcpProbe();
const lossPct = (((udp.sent - udp.received) / udp.sent) * 100).toFixed(1);

console.table({
  'UDP echo': { delivered: `${udp.received}/${udp.sent}`, 'loss %': lossPct, 'min ms': udp.min, 'avg ms': udp.avg, 'max ms': udp.max, 'jitter ms': udp.jitter, 'out of order': udp.outOfOrder },
  'TCP (HTTP)': { delivered: `${tcp.received}/${tcp.sent}`, 'loss %': '0 (retransmitted)', 'min ms': tcp.min, 'avg ms': tcp.avg, 'max ms': tcp.max, 'jitter ms': tcp.jitter, 'out of order': '0 (reordered by TCP)' },
});
console.log('\nUDP shows the raw network. TCP turns lost packets into delay: compare the max and jitter columns.');
