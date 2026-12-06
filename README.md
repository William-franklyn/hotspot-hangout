# Hotspot Hangout

**Broadcast your screen to every phone and laptop on a local Wi-Fi or hotspot, with no internet, no apps, and a live view of what the network is doing.**

Hotspot Hangout is an offline LAN screen broadcaster built as a networking course project. The presenter's laptop runs a small Node.js server. Viewers join from any browser on the same network. A built-in **Network Inspector** shows RTT, jitter, throughput, TCP backlog, subnet math and NAT detection live, so the app doubles as a demo of the protocols underneath it.

Built by William Frank Mahunda.

---

## What it demonstrates

| Concept | Where it shows up |
| :--- | :--- |
| **IPv4 addressing and subnetting** | `server/net-utils.js` computes network address, broadcast address, CIDR prefix, host range and usable host count from each interface's IP and netmask (bitwise AND/OR on 32-bit integers). Shown in the dashboard. |
| **Private address ranges (RFC 1918) and DHCP defaults** | Interface auto-detection recognises the subnets hotspots hand out: `10.42.0.0/24` (Linux), `192.168.137.0/24` (Windows), `192.168.43.0/24` (Android), `172.20.10.0/28` (iPhone). |
| **TCP and the 4-tuple** | Every HTTP request and WebSocket is logged with the client's IP and ephemeral source port. The dashboard shows each viewer's `IP:port`. |
| **HTTP/1.1** | `server/http-server.js` uses raw `node:http` (no framework): routing, status codes, `Content-Type`, keep-alive, path traversal protection. |
| **Protocol upgrade (HTTP to WebSocket)** | `server/relay.js` handles the `Upgrade` request itself and rejects with real HTTP status lines (`401`, `403`, `404`) before switching protocols with `101`. |
| **Application-layer protocol design** | Binary messages carry a 1-byte type header (`0x01` video chunk, `0x02` JPEG frame); control messages are JSON. |
| **RTT and jitter measurement** | Server pings each viewer every second. RTT is smoothed with TCP's SRTT formula (RFC 6298, alpha = 1/8) and jitter with the RTP formula (RFC 3550, 1/16). |
| **Flow control and backpressure** | `ws.bufferedAmount` shows bytes stuck in a viewer's send queue. Slow viewers have frames dropped (JPEG mode) or get resynced (video mode) instead of slowing down everyone. |
| **Loss tolerance: dependent vs independent data** | Video chunks depend on earlier chunks, so one can't be skipped. JPEG frames are independent, so dropping one is harmless. This is the same tradeoff behind TCP vs UDP for media. |
| **UDP broadcast** | `server/discovery.js` broadcasts a beacon to the subnet's broadcast address every 2 s. `npm run discover` finds the host with no IP typed in. |
| **UDP vs TCP, measured** | `npm run probe` sends numbered UDP datagrams to an echo service and times HTTP requests over one TCP connection, then compares loss, latency, jitter and reordering. |
| **NAT** | `/api/whoami` shows the address the server sees. Behind a re-shared hotspot, several viewers appear with the *same* source IP, and the dashboard flags them as `NAT`. |
| **Access control by source address** | Host controls only accept connections from loopback (`127.0.0.1` / `::1`). Optional PIN for viewers. |

---

## Architecture

```text
 PRESENTER LAPTOP
 ┌───────────────────────────────────────────────────────────────┐
 │ Browser: http://localhost:8080/host                           │
 │   getDisplayMedia ─┬─ MediaRecorder ──► 0x01 + WebM chunk  ─┐ │
 │                    └─ canvas.toBlob ──► 0x02 + JPEG frame  ─┤ │
 │                                          WebSocket (TCP)    │ │
 │ Node.js server                                              ▼ │
 │   TCP 8080  HTTP + WebSocket relay  (one hub, many viewers)   │
 │   UDP 41234 discovery beacons  ──► broadcast x.x.x.255        │
 │   UDP 41235 echo service (for probe tests)                    │
 └───────────────────────────────┬───────────────────────────────┘
                                 │ Wi-Fi / hotspot (no internet)
               ┌─────────────────┼──────────────────┐
               ▼                 ▼                  ▼
        Phone (video)     Laptop (video)     Student phone re-sharing
        MediaSource       MediaSource        its connection (NAT)
                                               ├─► iPhone (frames)
                                               └─► Phone (video)
```

Viewers pick a mode automatically: **video** if the browser supports MediaSource with WebM (Chrome, Edge, Firefox, Android), **frames** otherwise (iPhone Safari). Force one with `?mode=frames` or `?mode=video`.

---

## Setup

Requires **Node.js 18+**.

```bash
git clone https://github.com/<your-username>/hotspot-hangout.git
cd hotspot-hangout
npm install
npm start
```

Then open **http://localhost:8080/host** on the same laptop (browsers only allow screen capture on `localhost` or HTTPS), click **Share screen**, and have viewers scan the QR code.

Options:

```bash
npm start -- --port 9000            # different TCP port
npm start -- --ip 10.42.0.1         # force an interface
npm start -- --pin 4821             # require a PIN
npm start -- --title "Net Lab 3"    # session title
npm start -- --no-udp               # disable discovery/echo
```

### Firewall

| Port | Protocol | Purpose |
| :--- | :--- | :--- |
| 8080 | TCP | HTTP pages, API, WebSocket relay |
| 41234 | UDP | Discovery beacons and queries |
| 41235 | UDP | Echo service for `npm run probe` |

```bash
# Linux (ufw)
sudo ufw allow 8080/tcp && sudo ufw allow 41234:41235/udp
```

```powershell
# Windows (PowerShell as admin); also set the Wi-Fi profile to Private
New-NetFirewallRule -DisplayName "Hotspot Hangout TCP" -Direction Inbound -Protocol TCP -LocalPort 8080 -Action Allow
New-NetFirewallRule -DisplayName "Hotspot Hangout UDP" -Direction Inbound -Protocol UDP -LocalPort 41234-41235 -Action Allow
```

---

## Tools

```bash
npm run discover                     # find hosts on the LAN via UDP broadcast
npm run probe -- 192.168.43.12 200   # UDP vs TCP: loss, latency, jitter, reordering
npm test                             # automated self-test (HTTP, relay, PIN, RTT, UDP)
```

Example probe output:

```text
│ UDP echo   │ '50/50' │ '0.0'               │ '0.17' │ '0.39' │ '2.61' │ '0.12' │ 0                      │
│ TCP (HTTP) │ '50/50' │ '0 (retransmitted)' │ '0.14' │ '0.49' │ '8.35' │ '0.26' │ '0 (reordered by TCP)' │
```

---

## Suggested class demo

1. **Subnetting:** start the server and read the dashboard's subnet panel. Work out the network and broadcast address by hand from the IP and netmask, then compare.
2. **Discovery:** on a second laptop run `npm run discover`. It finds the host through a UDP broadcast with no IP typed in.
3. **TCP connections:** join from two phones. Point at the different ephemeral ports in the Source IP:port column.
4. **NAT:** have one phone turn on its own hotspot while connected, and join a third device through it. The dashboard shows two viewers sharing one IP, marked `NAT`. Open the viewer's Network panel to see the address the server sees.
5. **Congestion and backpressure:** walk a phone away from the hotspot. Watch RTT, jitter and TCP backlog rise, and dropped frames appear.
6. **UDP vs TCP:** run `npm run probe` close to the hotspot and again far away, and compare the loss column (UDP) with the max and jitter columns (TCP).

---

## Project structure

```text
hotspot-hangout/
├── server/
│   ├── index.js          entry point, CLI flags, startup banner + terminal QR
│   ├── http-server.js    raw node:http server, routes, request logging
│   ├── relay.js          WebSocket hub, per-viewer RTT/jitter/throughput/backpressure stats
│   ├── discovery.js      UDP broadcast beacons, discovery replies, echo service
│   └── net-utils.js      interface detection and subnet math
├── public/
│   ├── host.html / host.js      presenter dashboard and screen capture
│   ├── index.html / viewer.js   viewer page (MediaSource video or JPEG frames)
│   └── style.css
└── tools/
    ├── discover.js       find hosts via UDP
    ├── probe.js          UDP vs TCP path measurement
    └── selftest.js       automated end-to-end checks
```

## Troubleshooting

- **Viewers can't load the page:** same network? Firewall open? Some campus Wi-Fi has *client isolation* (devices can't reach each other). Use a laptop or phone hotspot instead.
- **Wrong IP in the QR code:** pick the right interface in the dashboard's *Interface and subnet* dropdown, or restart with `--ip`.
- **Port busy (`EADDRINUSE`):** another process holds the port. Use `--port`.
- **Black screen when sharing on macOS:** allow your browser under System Settings → Privacy & Security → Screen Recording.

## License

MIT
