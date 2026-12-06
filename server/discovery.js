// discovery.js
// UDP side of Hotspot Hangout (connectionless, no handshake, no delivery guarantee).
//  1. Beacon: every 2 s we broadcast a small JSON datagram to the subnet's
//     broadcast address (e.g. 192.168.1.255). Every device on the LAN gets it,
//     which is how `npm run discover` finds the host without typing an IP.
//  2. Query/reply: a client can broadcast "HANGOUT?" and we unicast back.
//  3. Echo: a UDP echo service used by `npm run probe` to measure packet loss
//     and jitter, so you can compare raw UDP with the TCP-based stream.

import dgram from 'node:dgram';

export const DISCOVERY_PORT = 41234;
export const ECHO_PORT = 41235;

export class Discovery {
  constructor({ getIface, getInfo }) {
    this.getIface = getIface;
    this.getInfo = getInfo;
    this.stats = { beaconsSent: 0, queriesAnswered: 0, echoPackets: 0, lastError: null };

    // reuseAddr lets the discover tool listen on the same port on this machine.
    this.sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.sock.on('error', (e) => (this.stats.lastError = e.message));
    this.sock.on('message', (buf, rinfo) => {
      if (buf.toString() !== 'HANGOUT?') return;
      this.sock.send(this.payload(), rinfo.port, rinfo.address);
      this.stats.queriesAnswered += 1;
      console.log(`[udp] discovery query from ${rinfo.address}:${rinfo.port}, replied`);
    });
    this.sock.bind(DISCOVERY_PORT, () => {
      this.sock.setBroadcast(true); // required to send to x.x.x.255
      this.timer = setInterval(() => this.beacon(), 2000);
      this.beacon();
    });

    this.echo = dgram.createSocket('udp4');
    this.echo.on('error', (e) => (this.stats.lastError = e.message));
    this.echo.on('message', (buf, rinfo) => {
      this.stats.echoPackets += 1;
      this.echo.send(buf, rinfo.port, rinfo.address); // bounce it straight back
    });
    this.echo.bind(ECHO_PORT);
  }

  payload() {
    return Buffer.from(JSON.stringify({ app: 'hotspot-hangout', ...this.getInfo() }));
  }

  beacon() {
    const iface = this.getIface();
    if (!iface || iface.ip.startsWith('127.')) return;
    this.sock.send(this.payload(), DISCOVERY_PORT, iface.broadcast, (err) => {
      if (err) this.stats.lastError = err.message;
      else this.stats.beaconsSent += 1;
    });
  }

  close() {
    clearInterval(this.timer);
    this.sock.close();
    this.echo.close();
  }
}
