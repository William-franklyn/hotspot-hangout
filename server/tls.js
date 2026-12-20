// tls.js
// Makes a self-signed certificate so viewers can open an HTTPS (secure) link.
//
// Why: browsers only let a page use the microphone on a "secure context",
// which means HTTPS or localhost. Viewers reach us by IP over plain HTTP, so
// without this their mic is blocked. There is no internet here, so we can't
// get a certificate from a real authority (like Let's Encrypt). Instead we
// sign our own. The browser shows a "not private" warning once, because no
// authority vouches for it, but the connection is still encrypted (TLS).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import selfsigned from 'selfsigned';
import { listInterfaces } from './net-utils.js';

const CERT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '.certs');
const CERT_FILE = path.join(CERT_DIR, 'cert.json');

// Returns { key, cert, fingerprint }. Reuses the saved certificate if it still
// covers every current IP, so viewers don't see a new warning every start.
export function getCertificate() {
  const ips = ['127.0.0.1', ...listInterfaces().map((i) => i.ip)].sort();
  try {
    const saved = JSON.parse(fs.readFileSync(CERT_FILE, 'utf8'));
    if (ips.every((ip) => saved.ips.includes(ip))) return saved;
  } catch {}

  const pems = selfsigned.generate([{ name: 'commonName', value: 'Hotspot Hangout' }], {
    days: 3650,
    keySize: 2048,
    algorithm: 'sha256',
    extensions: [
      { name: 'basicConstraints', cA: false },
      {
        name: 'subjectAltName',
        // type 2 = DNS name, type 7 = IP address
        altNames: [{ type: 2, value: 'localhost' }, ...ips.map((ip) => ({ type: 7, ip }))],
      },
    ],
  });
  const out = { key: pems.private, cert: pems.cert, fingerprint: pems.fingerprint, ips };
  try {
    fs.mkdirSync(CERT_DIR, { recursive: true });
    fs.writeFileSync(CERT_FILE, JSON.stringify(out), { mode: 0o600 });
  } catch {
    // Read-only install folder: fine, we just make a new one next time.
  }
  return out;
}
