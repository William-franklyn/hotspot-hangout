#!/usr/bin/env node
// discover.js: find a Hotspot Hangout host on the LAN without knowing its IP.
// Two techniques, both UDP:
//   passive: listen for the host's periodic broadcast beacons
//   active : broadcast a "HANGOUT?" query and wait for unicast replies
// Usage: npm run discover            (or: node tools/discover.js 192.168.1.255)

import dgram from 'node:dgram';
import { listInterfaces } from '../server/net-utils.js';

const PORT = 41234;
const WAIT_MS = 5000;
const found = new Map();

const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });

sock.on('message', (buf, rinfo) => {
  let msg;
  try {
    msg = JSON.parse(buf.toString());
  } catch {
    return; // not JSON, e.g. our own "HANGOUT?" query echoing back
  }
  if (msg.app !== 'hotspot-hangout') return;
  const key = `${rinfo.address}:${msg.port}`;
  if (!found.has(key)) {
    found.set(key, msg);
    console.log(`Found "${msg.title}" -> ${msg.url}  (datagram from ${rinfo.address}:${rinfo.port}, ${buf.length} bytes, ${msg.viewers} viewers${msg.pin ? ', PIN required' : ''})`);
  }
});

sock.bind(PORT, () => {
  sock.setBroadcast(true);
  const targets = process.argv[2]
    ? [process.argv[2]]
    : [...new Set(listInterfaces().map((i) => i.broadcast)), '255.255.255.255'];
  for (const t of targets) {
    sock.send('HANGOUT?', PORT, t, (err) => {
      console.log(err ? `  could not query ${t}: ${err.message}` : `  sent query to ${t}:${PORT}`);
    });
  }
  console.log(`Listening on UDP ${PORT} for ${WAIT_MS / 1000}s...`);
});

setTimeout(() => {
  if (!found.size) {
    console.log('\nNothing found. Check: same network? firewall allows UDP 41234? Wi-Fi "client isolation" off?');
  }
  sock.close();
}, WAIT_MS);
