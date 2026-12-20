#!/usr/bin/env node
// index.js: entry point. Parses flags, picks a network interface, then starts
// the HTTP server, the WebSocket relay (both on one TCP port) and the UDP
// discovery/echo services.

import QRCode from 'qrcode';
import { createHttpServer } from './http-server.js';
import { RelayHub } from './relay.js';
import { Discovery, DISCOVERY_PORT, ECHO_PORT } from './discovery.js';
import { pickInterface, listInterfaces } from './net-utils.js';

function parseArgs(argv) {
  const args = { port: 8080, ip: '', pin: '', title: 'Hotspot Hangout Live', udp: true, maxRtc: 6 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port') args.port = Number(argv[++i]);
    else if (a === '--ip') args.ip = argv[++i];
    else if (a === '--pin') args.pin = argv[++i];
    else if (a === '--title') args.title = argv[++i];
    else if (a === '--no-udp') args.udp = false;
    else if (a === '--max-rtc') args.maxRtc = Math.max(0, Number(argv[++i]) || 0);
    else if (a === '--help' || a === '-h') {
      console.log(`Usage: npm start -- [--port 8080] [--ip 10.42.0.1] [--pin 1234] [--title "Net Lab"] [--no-udp] [--max-rtc 6]`);
      process.exit(0);
    }
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));

// Shared mutable state that every module reads.
const state = {
  port: args.port,
  title: args.title,
  pin: /^\d{4,8}$/.test(args.pin) ? args.pin : '',
  iface: pickInterface(args.ip),
  relay: null,
  discovery: null,
};

const server = createHttpServer(state);
state.relay = new RelayHub(server, {
  getPin: () => state.pin,
  getIface: () => state.iface,
  maxRtc: args.maxRtc,
});

if (args.udp) {
  state.discovery = new Discovery({
    getIface: () => state.iface,
    getInfo: () => ({
      title: state.title,
      url: `http://${state.iface.ip}:${state.port}`,
      ip: state.iface.ip,
      port: state.port,
      pin: Boolean(state.pin),
      viewers: state.relay.viewers.size,
    }),
  });
}

// 0.0.0.0 = listen on every interface (Wi-Fi, Ethernet, hotspot...).
server.listen(state.port, '0.0.0.0', async () => {
  const viewerUrl = `http://${state.iface.ip}:${state.port}`;
  const i = state.iface;
  console.log('\n  Hotspot Hangout is running\n');
  console.log(`  Host dashboard : http://localhost:${state.port}/host   (open on THIS machine)`);
  console.log(`  Viewer URL     : ${viewerUrl}`);
  console.log(`  Interface      : ${i.name}  ${i.ip}/${i.prefix}  (${i.hint || 'manual'})`);
  console.log(`  Subnet         : network ${i.network}, broadcast ${i.broadcast}, ${i.usableHosts} usable hosts`);
  console.log(`  TCP ${state.port}       : HTTP + WebSocket relay + WebRTC signaling`);
  console.log(`  WebRTC         : up to ${args.maxRtc} viewers get direct UDP video, the rest use the relay`);
  if (args.udp) console.log(`  UDP ${DISCOVERY_PORT}      : discovery beacons   UDP ${ECHO_PORT}: echo for probe tests`);
  if (state.pin) console.log(`  PIN            : ${state.pin}`);
  const others = listInterfaces().filter((x) => x.ip !== i.ip);
  if (others.length) console.log(`  Other IPs      : ${others.map((x) => `${x.ip} (${x.name})`).join(', ')}`);
  console.log('');
  console.log(await QRCode.toString(viewerUrl, { type: 'terminal', small: true }));
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') console.error(`Port ${state.port} is busy. Try: npm start -- --port ${state.port + 1}`);
  else console.error(e);
  process.exit(1);
});

function shutdown() {
  console.log('\nShutting down...');
  state.relay.close();
  state.discovery?.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
