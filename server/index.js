#!/usr/bin/env node
// index.js: entry point. Parses flags, picks a network interface, then starts
// the HTTP server, the WebSocket relay (both on one TCP port) and the UDP
// discovery/echo services.

import QRCode from 'qrcode';
import { createHttpServer } from './http-server.js';
import { RelayHub } from './relay.js';
import { Discovery, DISCOVERY_PORT, ECHO_PORT } from './discovery.js';
import { pickInterface, listInterfaces } from './net-utils.js';
import { getCertificate } from './tls.js';
import { startTunnel, INSTALL_HELP } from './tunnel.js';
import crypto from 'node:crypto';

function parseArgs(argv) {
  const args = { port: 8080, ip: '', pin: '', title: 'Hotspot Hangout Live', udp: true, maxRtc: 6, httpsPort: 8443, online: false, sfu: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port') args.port = Number(argv[++i]);
    else if (a === '--ip') args.ip = argv[++i];
    else if (a === '--pin') args.pin = argv[++i];
    else if (a === '--title') args.title = argv[++i];
    else if (a === '--no-udp') args.udp = false;
    else if (a === '--https-port') args.httpsPort = Number(argv[++i]);
    else if (a === '--no-https') args.httpsPort = 0;
    else if (a === '--online') args.online = true;
    else if (a === '--no-sfu') args.sfu = false;
    else if (a === '--max-rtc') args.maxRtc = Math.max(0, Number(argv[++i]) || 0);
    else if (a === '--help' || a === '-h') {
      console.log(`Usage: npm start -- [--port 8080] [--ip 10.42.0.1] [--pin 1234] [--title "Net Lab"] [--no-udp] [--max-rtc 6] [--https-port 8443 | --no-https] [--online] [--no-sfu]`);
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
  httpsPort: 0, // set below once the HTTPS server is listening
  online: args.online,
  publicUrl: '', // set once the Cloudflare tunnel is up
  iceServers: [],
  relay: null,
  discovery: null,
};

// Online mode: viewers on other networks sit behind their own routers (NAT),
// so WebRTC asks a free public STUN server "what is my public address?".
// Optional TURN relay for very strict networks, if you set these variables.
if (args.online) {
  state.iceServers = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }];
  if (process.env.TURN_URL) {
    state.iceServers.push({
      urls: process.env.TURN_URL,
      username: process.env.TURN_USERNAME || '',
      credential: process.env.TURN_CREDENTIAL || '',
    });
  }
  // A public link can travel (WhatsApp groups...), so online mode always has a PIN.
  if (!state.pin) state.pin = String(crypto.randomInt(100000, 1000000));
}

let tunnel = null;
const server = createHttpServer(state);
state.relay = new RelayHub(server, {
  getPin: () => state.pin,
  getIface: () => state.iface,
  maxRtc: args.maxRtc,
  sfu: args.sfu,
});

// A second, HTTPS copy of the same site. Only needed for viewers who want to
// TALK: browsers block the microphone on plain-HTTP pages. Watching and typing
// questions work fine over plain HTTP, so the QR code still uses that.
let secureServer = null;
if (args.httpsPort) {
  try {
    const tls = getCertificate();
    secureServer = createHttpServer(state, { key: tls.key, cert: tls.cert });
    state.relay.attach(secureServer);
    secureServer.on('error', (e) => {
      console.error(`  HTTPS port ${args.httpsPort} unavailable (${e.code}); talking will be off. Try --https-port ${args.httpsPort + 1}`);
      state.httpsPort = 0;
    });
    secureServer.listen(args.httpsPort, '0.0.0.0', () => {
      state.httpsPort = args.httpsPort;
    });
  } catch (e) {
    console.error('  Could not create the HTTPS certificate, talking will be off:', e.message);
  }
}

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
  if (args.httpsPort) console.log(`  Secure URL     : https://${i.ip}:${args.httpsPort}   (for viewers who want to talk; accept the warning once)`);
  console.log(args.sfu
    ? '  SFU            : host publishes once, mediasoup forwards to every viewer (360p/720p/1080p layers)'
    : `  WebRTC         : up to ${args.maxRtc} viewers get direct UDP video, the rest use the relay`);
  if (args.udp) console.log(`  UDP ${DISCOVERY_PORT}      : discovery beacons   UDP ${ECHO_PORT}: echo for probe tests`);
  if (state.pin) console.log(`  PIN            : ${state.pin}`);
  const others = listInterfaces().filter((x) => x.ip !== i.ip);
  if (others.length) console.log(`  Other IPs      : ${others.map((x) => `${x.ip} (${x.name})`).join(', ')}`);
  console.log('');
  console.log(await QRCode.toString(viewerUrl, { type: 'terminal', small: true }));

  if (args.online) {
    console.log('  Online mode: asking Cloudflare for a free public link...');
    tunnel = startTunnel(state.port, {
      onUrl: async (url) => {
        state.publicUrl = url;
        console.log(`\n  Public link    : ${url}   (works from anywhere, new every start)`);
        console.log(`  Room PIN       : ${state.pin}   (share it only with your people)\n`);
        console.log(await QRCode.toString(url, { type: 'terminal', small: true }));
      },
      onExit: (err) => {
        state.publicUrl = '';
        if (err && err.code === 'ENOENT') console.log(INSTALL_HELP);
        else if (err) console.log(`  Public link stopped: ${err.message}. Local Wi-Fi still works.`);
      },
    });
  }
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
  secureServer?.close();
  tunnel?.kill();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
