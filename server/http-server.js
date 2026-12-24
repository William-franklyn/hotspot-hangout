// http-server.js
// Layer 7: a plain HTTP/1.1 server built on node:http (no Express), so every
// part is visible: method, path, headers, status codes, content types.
// Every request is logged with the client's IP:port (the TCP 4-tuple).

import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';
import { isHostRequest, clientIp } from './relay.js';
import { listInterfaces, sameSubnet } from './net-utils.js';

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const CLIENT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'node_modules', 'mediasoup-client', 'lib');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendFile(res, file) {
  const full = path.join(PUBLIC_DIR, file);
  if (!full.startsWith(PUBLIC_DIR)) return sendJson(res, 403, { error: 'Forbidden' }); // block ../ tricks
  fs.readFile(full, (err, data) => {
    if (err) return sendJson(res, 404, { error: 'Not found' });
    res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream' });
    res.end(data);
  });
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
      if (raw.length > 10_000) req.destroy(); // tiny API, tiny bodies
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(raw || '{}'));
      } catch {
        resolve({});
      }
    });
  });
}

// With `tls` ({ key, cert }) this makes an HTTPS server with the same routes.
export function createHttpServer(state, tls = null) {
  const handler = async (req, res) => {
    const started = Date.now();
    const ip = clientIp(req);
    const local = isHostRequest(req); // the presenter on this laptop, never a tunnel visitor
    res.on('finish', () => {
      if (req.url.startsWith('/api/host/state')) return; // polled often, keep the log readable
      console.log(`[http] ${ip}:${req.socket.remotePort} ${req.method} ${req.url} -> ${res.statusCode} (${Date.now() - started} ms)`);
    });

    const url = new URL(req.url, 'http://x');
    const p = url.pathname;

    // ---------- public routes ----------
    if (req.method === 'GET' && p === '/') return sendFile(res, 'index.html');

    if (req.method === 'GET' && p === '/api/info') {
      return sendJson(res, 200, {
        title: state.title,
        pinRequired: Boolean(state.pin),
        live: state.relay.live,
        viewers: state.relay.viewers.size,
        // The viewer page offers this link when someone needs their mic.
        securePort: state.httpsPort || null,
        // STUN servers for WebRTC (online mode only; offline this is empty).
        iceServers: state.iceServers,
        // SFU media goes straight to this laptop's LAN address, so it only
        // works for local viewers. Online (tunnel) viewers use rtc/video.
        sfuAvailable: Boolean(state.relay.sfu?.ready) && !state.online,
      });
    }

    // "What does the server see?" Behind a NAT this shows the NAT device's
    // address, not the phone's own private IP. Great for explaining NAT.
    if (req.method === 'GET' && p === '/api/whoami') {
      const iface = state.iface;
      return sendJson(res, 200, {
        yourIp: ip,
        yourPort: req.socket.remotePort,
        serverIp: iface.ip,
        serverPort: state.port,
        subnet: iface.cidr,
        sameSubnet: ip.includes('.') ? sameSubnet(ip, iface.ip, iface.netmask) : null,
        httpVersion: req.httpVersion,
        headers: { host: req.headers.host, 'user-agent': req.headers['user-agent'] },
      });
    }

    // ---------- host-only routes (must come from this machine) ----------
    if (p === '/host' || p.startsWith('/api/host/')) {
      if (!local) return sendJson(res, 403, { error: 'Host controls only work on the host machine (localhost).' });

      if (req.method === 'GET' && p === '/host') return sendFile(res, 'host.html');

      if (req.method === 'GET' && p === '/api/host/state') {
        const viewerUrl = state.publicUrl || `http://${state.iface.ip}:${state.port}`;
        return sendJson(res, 200, {
          secureUrl: state.httpsPort ? `https://${state.iface.ip}:${state.httpsPort}` : null,
          publicUrl: state.publicUrl || null,
          online: state.online,
          iceServers: state.iceServers,
          sfu: state.relay.sfu ? state.relay.sfu.summary() : null,
          title: state.title,
          pin: state.pin,
          port: state.port,
          viewerUrl,
          qrSvg: await QRCode.toString(viewerUrl, { type: 'svg', margin: 1 }),
          iface: state.iface,
          interfaces: listInterfaces(),
          udp: state.discovery ? state.discovery.stats : null,
        });
      }

      if (req.method === 'POST' && p === '/api/host/settings') {
        const body = await readBody(req);
        if (typeof body.title === 'string' && body.title.trim()) state.title = body.title.trim().slice(0, 60);
        if (typeof body.pin === 'string') state.pin = /^\d{4,8}$/.test(body.pin) ? body.pin : '';
        if (typeof body.ip === 'string') {
          const pick = listInterfaces().find((i) => i.ip === body.ip);
          if (pick) state.iface = pick;
        }
        return sendJson(res, 200, { ok: true, title: state.title, pin: state.pin, iface: state.iface });
      }

      if (req.method === 'POST' && p === '/api/host/kick') {
        const body = await readBody(req);
        return sendJson(res, 200, { ok: state.relay.kick(String(body.id || '')) });
      }
    }

    // mediasoup-client browser library (ES modules), served from node_modules.
    if (req.method === 'GET' && p.startsWith('/mediasoup-client/')) {
      const rel = p.slice('/mediasoup-client/'.length);
      const full = path.join(CLIENT_DIR, rel);
      if (!full.startsWith(CLIENT_DIR) || !full.endsWith('.js')) return sendJson(res, 403, { error: 'Forbidden' });
      return fs.readFile(full, (err, data) => {
        if (err) return sendJson(res, 404, { error: 'Not found' });
        res.writeHead(200, { 'Content-Type': MIME['.js'] });
        res.end(data);
      });
    }

    // ---------- static files ----------
    if (req.method === 'GET' && /^\/[\w.-]+\.(js|css|svg|png)$/.test(p) && p !== '/host.js') {
      return sendFile(res, p.slice(1));
    }
    if (req.method === 'GET' && p === '/host.js' && local) return sendFile(res, 'host.js');

    sendJson(res, 404, { error: 'Not found' });
  };
  const server = tls ? https.createServer(tls, handler) : http.createServer(handler);

  // Keep-alive: one TCP connection can carry many HTTP requests.
  server.keepAliveTimeout = 5000;
  return server;
}
