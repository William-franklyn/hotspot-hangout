// tunnel.js
// Online mode: gives this laptop a public https:// address using a free
// Cloudflare "quick tunnel", so people anywhere on the internet can join.
//
// How it works: the cloudflared program on this laptop opens an OUTGOING
// connection to Cloudflare. Cloudflare gives us a random address like
// https://some-words.trycloudflare.com and sends every request for it down that
// connection to http://localhost:PORT. Because the connection goes out from the
// laptop, no router settings (port forwarding) are needed. It's free and needs
// no account. The address is new every time you start, and dies when you stop.

import { spawn } from 'node:child_process';

const URL_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i;

// Starts cloudflared and calls onUrl(publicUrl) once Cloudflare hands us an address.
export function startTunnel(port, { onUrl, onExit }) {
  let child;
  try {
    child = spawn('cloudflared', ['tunnel', '--no-autoupdate', '--url', `http://localhost:${port}`], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    onExit?.(err);
    return null;
  }
  let found = false;
  const read = (chunk) => {
    if (found) return;
    const m = String(chunk).match(URL_RE);
    if (m) {
      found = true;
      onUrl(m[0]);
    }
  };
  child.stdout.on('data', read);
  child.stderr.on('data', read); // cloudflared prints its log, including the address, on stderr
  child.on('error', (err) => onExit?.(err)); // e.g. cloudflared is not installed
  child.on('exit', (code) => onExit?.(code === 0 ? null : new Error(`cloudflared stopped (code ${code})`)));
  return child;
}

export const INSTALL_HELP = `
  Online mode needs Cloudflare's free "cloudflared" program. Install it once:
    Windows : winget install --id Cloudflare.cloudflared
    macOS   : brew install cloudflared
    Linux   : see https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/
  Then run  npm start -- --online  again.`;
