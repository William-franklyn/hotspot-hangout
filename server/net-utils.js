// net-utils.js
// Layer 3 (Network layer) helpers: find this machine's IPv4 interfaces and
// do subnet math (network address, broadcast address, CIDR prefix, host count).

import os from 'node:os';

// Convert "192.168.1.10" -> 32-bit unsigned integer, and back.
export function ipToInt(ip) {
  return ip.split('.').reduce((acc, octet) => ((acc << 8) | Number(octet)) >>> 0, 0);
}

export function intToIp(n) {
  return [24, 16, 8, 0].map((shift) => (n >>> shift) & 255).join('.');
}

// Count the 1-bits in the netmask: 255.255.255.0 -> /24
export function maskToPrefix(mask) {
  let n = ipToInt(mask);
  let bits = 0;
  while (n) {
    bits += n & 1;
    n >>>= 1;
  }
  return bits;
}

// Everything a networking student would compute by hand for an interface.
export function subnetInfo(ip, netmask) {
  const ipN = ipToInt(ip);
  const maskN = ipToInt(netmask);
  const network = (ipN & maskN) >>> 0; // AND with mask keeps the network bits
  const broadcast = (network | (~maskN >>> 0)) >>> 0; // set all host bits to 1
  const prefix = maskToPrefix(netmask);
  const usableHosts = prefix >= 31 ? 2 ** (32 - prefix) : 2 ** (32 - prefix) - 2;
  return {
    ip,
    netmask,
    prefix,
    cidr: `${intToIp(network)}/${prefix}`,
    network: intToIp(network),
    broadcast: intToIp(broadcast),
    firstHost: intToIp(network + 1),
    lastHost: intToIp(broadcast - 1),
    usableHosts,
  };
}

// Is a given address inside the same subnet as our interface?
export function sameSubnet(ipA, ipB, netmask) {
  const m = ipToInt(netmask);
  return ((ipToInt(ipA) & m) >>> 0) === ((ipToInt(ipB) & m) >>> 0);
}

// RFC 1918 private ranges: 10/8, 172.16/12, 192.168/16
export function isPrivate(ip) {
  const [a, b] = ip.split('.').map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

// Well-known default subnets that hotspots hand out via DHCP.
const HOTSPOT_PREFIXES = [
  ['10.42.', 'Linux NetworkManager hotspot'],
  ['192.168.137.', 'Windows Mobile Hotspot'],
  ['192.168.43.', 'Android hotspot'],
  ['172.20.10.', 'iPhone Personal Hotspot'],
];

const VIRTUAL_IFACE = /^(lo|docker|br-|veth|virbr|vboxnet|vmnet|tailscale|wg|tun|tap|utun|awdl|llw)/i;

export function listInterfaces() {
  const out = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      if (a.address.startsWith('169.254.')) continue; // link-local = DHCP failed
      const hotspot = HOTSPOT_PREFIXES.find(([p]) => a.address.startsWith(p));
      let score = 10;
      if (VIRTUAL_IFACE.test(name)) score = 1;
      else if (hotspot) score = 100;
      else if (isPrivate(a.address)) score = 60;
      out.push({
        name,
        mac: a.mac,
        hint: hotspot ? hotspot[1] : VIRTUAL_IFACE.test(name) ? 'virtual / VPN' : 'LAN',
        score,
        ...subnetInfo(a.address, a.netmask),
      });
    }
  }
  return out.sort((x, y) => y.score - x.score);
}

export function pickInterface(forcedIp) {
  const all = listInterfaces();
  if (forcedIp) {
    const match = all.find((i) => i.ip === forcedIp);
    return match || { name: 'manual', ...subnetInfo(forcedIp, '255.255.255.0') };
  }
  return all[0] || { name: 'loopback', ...subnetInfo('127.0.0.1', '255.0.0.0') };
}
