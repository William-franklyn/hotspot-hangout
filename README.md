# Hotspot Hangout

**Share your laptop screen with every phone and laptop in the room, using only Wi-Fi. No internet, no apps, no projector.**

The presenter runs Hotspot Hangout on their laptop. Everyone else joins the same Wi-Fi or hotspot, scans a QR code, and watches the screen live in their browser. A built-in **Network Inspector** shows what the network is doing while it happens: delay, speed, lost data, and how each device is connected.

It was built as a computer networking class project, so every networking piece (HTTP server, WebSocket relay, UDP discovery, subnet math) is written by hand instead of hidden inside a framework.

> **Tested:** working fully offline on a phone hotspot with mobile data off, with several people watching at the same time.

**Landing page:** see [`site/`](site/) · **Slides:** [`docs/Hotspot-Hangout.pptx`](docs/Hotspot-Hangout.pptx) · **Built by** William Mahunda and Mike Maeda · **License:** MIT

---

## Contents

1. [Why this exists](#1-why-this-exists)
2. [Quick start](#2-quick-start)
3. [The big picture](#3-the-big-picture)
4. [What happens when someone joins](#4-what-happens-when-someone-joins)
5. [How the screen gets to the phone](#5-how-the-screen-gets-to-the-phone)
6. [Finding the host without an IP: UDP discovery](#6-finding-the-host-without-an-ip-udp-discovery)
7. [Subnets, explained with your own network](#7-subnets-explained-with-your-own-network)
8. [NAT and chained hotspots](#8-nat-and-chained-hotspots)
9. [Slow devices and backpressure](#9-slow-devices-and-backpressure)
10. [Reading the Network Inspector](#10-reading-the-network-inspector)
11. [TCP vs UDP, measured](#11-tcp-vs-udp-measured)
12. [Networking concepts by layer](#12-networking-concepts-by-layer)
13. [Running it fully offline](#13-running-it-fully-offline)
14. [Ports and firewall](#14-ports-and-firewall)
15. [Message protocol and API reference](#15-message-protocol-and-api-reference)
16. [Project structure](#16-project-structure)
17. [Testing](#17-testing)
18. [Troubleshooting](#18-troubleshooting)
19. [Limitations and ideas](#19-limitations-and-ideas)

---

## 1. Why this exists

Classrooms and workshops often have one of these problems:

| Problem | How Hotspot Hangout handles it |
| :--- | :--- |
| The projector is broken, missing, or there is no power for it | Laptops and phones run on battery. Everyone watches on their own screen. |
| There is no internet, or mobile data is expensive | All traffic stays on the local network. Nothing goes to the cloud. |
| Students can't install apps | Viewers only need a web browser. |
| A phone hotspot only allows about 8 to 10 devices | Students can re-share the hotspot from their own phone. Thanks to NAT, the people behind them still reach the presenter. |

---

## 2. Quick start

You need **Node.js 18 or newer**, and internet **once** to download the project.

```bash
git clone https://github.com/William-franklyn/hotspot-hangout.git
cd hotspot-hangout
npm install        # needs internet, only this one time
npm start          # from here on, works offline
```

Then:

1. On the **same laptop**, open **http://localhost:8080/host** in Chrome, Edge or Firefox.
2. Tick **Screen audio** and/or **Microphone** if you want sound, then click **Share screen** and choose a screen, window or tab. To include sound, turn on **Share tab audio** / **Share system audio** in the browser's picker. The badge turns **LIVE**.
3. Viewers connect to the same Wi-Fi/hotspot and **scan the QR code** (or type the Viewer URL shown in the terminal).
4. They type a name and tap **Join stream**.

> Why `localhost`? Browsers only allow screen capture on `localhost` or HTTPS sites. Viewers use the laptop's IP; only the presenter uses `localhost`.

Options:

```bash
npm start -- --port 9000            # use a different TCP port
npm start -- --ip 192.168.43.12     # force a specific network interface
npm start -- --pin 4821             # viewers must enter this PIN
npm start -- --title "Net Lab 3"    # title shown to viewers
npm start -- --no-udp               # turn off discovery and echo
```

### Desktop app (for non-technical users)

The quick start above is for developers. A teacher shouldn't have to touch a terminal, so there's also an Electron wrapper in [`desktop/`](desktop/). It starts the server and opens the dashboard on its own — the user just double-clicks the app icon.

Build the Windows installer (do this once, on a Windows machine with Node.js installed):

```bash
npm install          # installs Electron + electron-builder too
npm run desktop      # try it right now, no packaging
npm run dist         # build the installer into dist/
```

`npm run dist` produces an installer in `dist/` (e.g. `Hotspot Hangout Setup 0.1.0.exe`). The teacher runs that once, then launches the app from the Start menu or desktop.

Notes:
- Windows shows an **"unknown publisher"** warning because the app isn't code-signed. Signing costs money and can be added later; for now, click **More info → Run anyway**.
- v1 shares the **whole primary screen**. A screen/window picker can be added later.
- The app still only works on the **local network** — it does not put the stream on the internet.

---

## 3. The big picture

One laptop does everything. It runs a small server that both **serves the web pages** and **relays the video**. Everything travels over one TCP port (8080). Two small UDP services help devices find the laptop and measure the network.

```mermaid
flowchart LR
    subgraph Laptop["Presenter laptop"]
        direction TB
        H["Host page in browser<br/>localhost:8080/host<br/>captures the screen"]
        S["Node.js server"]
        H -- "WebSocket: video + JPEG frames" --> S
    end

    S -- "TCP 8080<br/>HTTP + WebSocket" --> P1["Phone<br/>video mode"]
    S -- "TCP 8080" --> P2["Laptop<br/>video mode"]
    S -- "TCP 8080" --> P3["iPhone<br/>frames mode"]
    S -. "UDP 41234<br/>broadcast beacon" .-> LAN(("Whole subnet"))
```

**In plain words:** the presenter's browser records the screen and sends it to the server running on the same laptop. The server copies that stream to every viewer that is connected.

The server is made of four parts:

| File | Job | Network layer |
| :--- | :--- | :--- |
| `server/http-server.js` | Serves the pages and a small JSON API | Application (HTTP) |
| `server/relay.js` | Receives the stream and fans it out; measures every viewer | Application (WebSocket) over Transport (TCP) |
| `server/discovery.js` | Broadcasts "I'm here" beacons and runs an echo service | Transport (UDP) |
| `server/net-utils.js` | Finds the right network interface and does subnet math | Network (IP) |

---

## 4. What happens when someone joins

This is the full conversation between a viewer's phone and the laptop, from scanning the QR code to watching video.

```mermaid
sequenceDiagram
    autonumber
    participant V as Viewer phone
    participant S as Server (laptop)
    participant H as Host page

    V->>S: TCP 3-way handshake (SYN, SYN-ACK, ACK)
    V->>S: HTTP GET /
    S-->>V: 200 OK + index.html
    V->>S: GET /viewer.js, /style.css, /api/info
    S-->>V: 200 OK (files + JSON: title, PIN needed?)
    Note over V: User types name, taps Join
    V->>S: GET /ws?role=viewer&mode=video<br/>Upgrade: websocket
    S-->>V: 101 Switching Protocols
    S-->>V: {"type":"hello", ip, port}
    S->>H: {"type":"demand", video: 1, restart: true}
    H->>S: {"type":"video_start"} then WebM chunks
    S-->>V: {"type":"video_start"} then WebM chunks
    loop Every second
        S-->>V: {"type":"ping", seq}
        V->>S: {"type":"pong", seq}
        Note over S: RTT = now minus send time
    end
```

Key ideas:

- **The TCP handshake** (step 1) sets up a reliable connection before any data moves.
- **HTTP** (steps 2 to 5) delivers the page. The server logs every request with the viewer's IP and **ephemeral port**, for example `192.168.43.57:51544`. Together with the server's IP and port, that makes the **TCP 4-tuple** that uniquely identifies the connection.
- **The Upgrade** (steps 6 to 7): the same TCP connection switches from HTTP to the WebSocket protocol. If the PIN is wrong, the server answers `401 Unauthorized` and never upgrades.
- **Demand-driven encoding** (step 9): the host only encodes video when someone is actually watching, which saves the laptop's CPU and battery.

---

## 5. How the screen gets to the phone

Not every browser can play the same kind of stream, so the host can encode in two ways. Each viewer picks the best one it supports.

```mermaid
flowchart TD
    A["Screen capture<br/>getDisplayMedia"] --> B{"Who is watching?"}
    SA["Screen audio"] --> MIX["Web Audio mixer<br/>one audio track"]
    MIC["Microphone"] --> MIX
    MIX --> C
    B -- "video viewers > 0" --> C["MediaRecorder<br/>WebM: VP8 video + Opus audio<br/>chunk every 200 ms"]
    B -- "frames viewers > 0" --> D["Canvas snapshot<br/>JPEG, 6 per second"]
    C --> E["Send: 0x01 + chunk"]
    D --> F["Send: 0x02 + image"]
    E --> G["Server relay"]
    F --> G
    G --> H["Video viewer<br/>MediaSource plays chunks"]
    G --> I["Frames viewer<br/>shows each JPEG"]
```

| | **Video mode** | **Frames mode** |
| :--- | :--- | :--- |
| Used by | Chrome, Edge, Firefox, Android | iPhone Safari, older browsers |
| Format | WebM (VP8 video + Opus audio) | Separate JPEG pictures + raw PCM audio |
| Sound | Yes, inside the WebM | Yes, as a separate audio stream |
| Smoothness | Smooth, about 24 fps | About 6 fps |
| Bandwidth | Lower (about 0.8 to 3 Mbps, you choose) | Higher per frame |
| If one piece is lost | **Breaks the video.** Each chunk depends on the ones before it. | **No problem.** Each picture stands alone. |

That last row matters for networking. Video chunks are **dependent** data, so they need reliable, in-order delivery. JPEG frames are **independent**, so dropping one is fine because the next replaces it. This is the same reason real-time media often uses UDP while file downloads use TCP.

Force a mode by opening the viewer URL with `?mode=frames` or `?mode=video`.

### Sound

The host can send **screen audio** (a video or song playing on the laptop), **microphone** (the presenter's voice), or both. Sound reaches **both** kinds of viewer, but by two different routes, because an iPhone can't decode the WebM video the others use.

```mermaid
flowchart LR
    T["Screen / tab audio<br/>(no echo cancelling, keeps music clean)"] --> M["AudioContext mixer<br/>one audio track"]
    V["Microphone<br/>(echo + noise cancelling on)"] --> M
    M --> R["MediaRecorder<br/>VP8 + Opus, 96 kbps"]
    M --> P["PCM tap<br/>raw 16-bit samples"]
    R --> WV["Video viewers<br/>sound inside the WebM"]
    P --> WF["Frames viewers (iPhone)<br/>Web Audio plays the samples"]
```

- **Why mix?** A recorder handles only one audio track, so screen sound and mic are combined with the Web Audio API first.
- **Video viewers** get sound the efficient way: Opus packed inside the same WebM chunks as the picture, so it stays in sync automatically and adds under 10% to the bandwidth.
- **Frames viewers (iPhone)** can't play WebM, so the host also taps the mixed audio as **raw PCM** (plain 16-bit samples) and streams it separately. The phone plays those samples with the Web Audio API, scheduling each chunk right after the last so the sound is gapless. This costs more bandwidth (no compression), which is fine on a local network.
- **One socket, two kinds of data:** a frames viewer now receives both pictures and sound on the same connection, so each binary message starts with a 1-byte tag (`0x02` = JPEG, `0x03` = audio) to tell them apart.
- **Autoplay rules:** browsers only play sound after the user taps something. Tapping **Join stream** counts, and on iPhone it also unlocks the Web Audio engine. If a browser still blocks it, the viewer taps the **Sound** button once.
- The viewer's **Network** panel shows whether sound is arriving and in which form.

**Late joiners:** the server keeps the current video "epoch" (the WebM header plus recent chunks, up to 4 MB). A new viewer gets that replay and jumps straight to the live edge, so nobody else's video has to restart.

---

## 6. Finding the host without an IP: UDP discovery

Typing `192.168.43.12:8080` is annoying. So the server **broadcasts** a small message to every device on the subnet every 2 seconds.

```mermaid
sequenceDiagram
    participant S as Server
    participant N as Every device on subnet
    participant D as npm run discover

    loop Every 2 seconds
        S-)N: UDP to 192.168.43.255:41234<br/>{"app":"hotspot-hangout","url":"http://192.168.43.12:8080"}
    end
    D-)N: UDP broadcast "HANGOUT?"
    S--)D: UDP unicast reply with the URL
    Note over D: Prints: Found "Hotspot Hangout Live" at http://...
```

- **Broadcast address:** sending to the last address of the subnet (for example `192.168.43.255`) delivers the packet to **every** device on that subnet. The server calculates this address itself (see the next section).
- **UDP** has no handshake and no delivery guarantee. That's fine here: if one beacon is lost, another comes 2 seconds later.
- Try it from a second laptop on the same network:

```bash
npm run discover
```

---

## 7. Subnets, explained with your own network

A **subnet** is a group of addresses that can talk to each other directly, without going through a router. The dashboard's **Interface and subnet** panel works this out live from your laptop.

Example on an Android hotspot, laptop IP `192.168.43.12`, netmask `255.255.255.0`:

| Step | Binary (last byte) | Result |
| :--- | :--- | :--- |
| IP address | `...00001100` | `192.168.43.12` |
| Netmask | `...00000000` (24 ones in front) | `/24` |
| **Network** = IP **AND** mask | `...00000000` | `192.168.43.0` |
| **Broadcast** = network **OR** inverted mask | `...11111111` | `192.168.43.255` |
| Usable hosts = 2^(32 − 24) − 2 | | **254** |

```mermaid
flowchart LR
    IP["IP 192.168.43.12"] --> AND{"AND"}
    M["Mask 255.255.255.0"] --> AND
    AND --> NET["Network 192.168.43.0/24"]
    NET --> OR{"OR NOT mask"}
    OR --> BC["Broadcast 192.168.43.255"]
```

The server also recognises the default subnets that hotspots hand out with **DHCP**, so it picks the right interface automatically:

| Hotspot type | Typical subnet |
| :--- | :--- |
| Android phone | `192.168.43.0/24` |
| iPhone | `172.20.10.0/28` |
| Windows Mobile Hotspot | `192.168.137.0/24` |
| Linux NetworkManager | `10.42.0.0/24` |

All of these are **private addresses** (RFC 1918). They only work inside the local network, which is exactly why this app needs no internet.

---

## 8. NAT and chained hotspots

A phone hotspot usually allows only 8 to 10 devices. To fit a whole class, some students connect to the presenter's hotspot and then **turn on their own hotspot** for the people near them.

```mermaid
flowchart TD
    L["Presenter laptop<br/>192.168.43.12"]
    A["Amina's phone<br/>192.168.43.23"]
    J["Juma's phone<br/>192.168.43.57"]
    N["Neema's phone<br/>192.168.43.61<br/>re-shares as a hotspot"]
    B["Baraka<br/>192.168.50.2 (private, hidden)"]
    K["Kiko<br/>192.168.50.3 (private, hidden)"]

    L --- A
    L --- J
    L --- N
    N -. "NAT" .- B
    N -. "NAT" .- K
```

Neema's phone acts as a small **router with NAT** (Network Address Translation). When Baraka and Kiko send packets to the laptop, Neema's phone **rewrites the source address** to its own (`192.168.43.61`) and uses a different source port for each connection, so it knows where to send the replies.

What the server sees:

| Viewer | Source IP:port seen by server |
| :--- | :--- |
| Neema | `192.168.43.61:50233` |
| Baraka | `192.168.43.61:50240` |
| Kiko | `192.168.43.61:50251` |

Three viewers, **one IP**, different ports. The Network Inspector spots this and marks them **NAT (3 share IP)**. On the viewer side, the **Network** panel shows "Server sees you as ...", so Baraka can see his traffic arriving as Neema's address.

---

## 9. Slow devices and backpressure

If one phone is far from the hotspot, it can't receive data as fast as the server sends it. TCP then **holds the extra data in a queue** (the send buffer). If the server kept pushing, that queue would grow forever and that viewer would fall further and further behind.

The server checks each viewer's queue (`bufferedAmount`) before every send:

```mermaid
stateDiagram-v2
    [*] --> Synced: joins / new video epoch
    Synced --> Synced: queue small, send chunk
    Synced --> Lagging: queue > 1.5 MB (video)
    Lagging --> Synced: host starts a fresh epoch<br/>with a new keyframe
    state "Frames viewer" as F
    [*] --> F
    F --> F: queue < 300 KB, send JPEG
    F --> F: queue full, skip this JPEG (counted as dropped)
```

- **Frames viewers:** just skip a picture. The next one replaces it.
- **Video viewers:** a chunk can't be skipped without breaking the video, so the viewer is paused and marked **lagging** until the host starts a fresh stream that begins with a keyframe.
- **Either way, one slow phone never slows down everyone else.** This is **flow control** at the application level, on top of TCP's own flow control.
- The viewer also **chases the live edge**: if its player falls more than 1.5 s behind, it jumps forward instead of building up delay.

---

## 10. Reading the Network Inspector

The host dashboard updates this table every second for each viewer.

| Column | Plain meaning | Technical detail |
| :--- | :--- | :--- |
| **Source IP:port** | Where the viewer's connection comes from | The remote half of the TCP 4-tuple. The port is an ephemeral port chosen by the viewer's OS. |
| **Mode** | Video or frames | Chosen by the viewer from browser support |
| **RTT (avg)** | How long a message takes to go there and back | Application-level ping/pong over the WebSocket. Average is smoothed like TCP's SRTT: `avg += (rtt − avg) / 8` (RFC 6298). |
| **Jitter** | How much the delay keeps changing | RTP-style smoothing: `J += (abs(rtt − prevRtt) − J) / 16` (RFC 3550). High jitter means choppy playback. |
| **Throughput** | How fast data is flowing to that viewer right now | Bytes sent in the last second × 8 / 1000 = kbps |
| **TCP backlog** | Data waiting that the network hasn't taken yet | `ws.bufferedAmount`. Growing backlog = congestion or weak signal. |
| **Dropped** | Frames skipped or resyncs for this viewer, plus lost pings | Pings with no reply after 5 s count as lost |
| **Path** | How the viewer reaches you | **direct** = same subnet · **NAT** = shares an IP with others · **routed** = different subnet |

Rough guide for Wi-Fi:

| RTT | Meaning |
| :--- | :--- |
| under 60 ms | 🟢 Good |
| 60 to 200 ms | 🟡 Busy or far from the hotspot |
| over 200 ms | 🔴 Congested; expect lag |

---

## 11. TCP vs UDP, measured

`npm run probe` tests the path to the host **both ways** and prints them side by side.

```bash
npm run probe -- 192.168.43.12 200
```

```mermaid
flowchart LR
    subgraph UDP["UDP test"]
        U1["Send 200 numbered datagrams<br/>to echo port 41235"] --> U2["Count replies<br/>missing = lost"]
    end
    subgraph TCP["TCP test"]
        T1["Send 200 HTTP requests<br/>on ONE kept-alive connection"] --> T2["Time each one"]
    end
```

Real run (Windows laptop probing its own Wi-Fi IP, so packets stay inside the laptop and never cross the air):

![npm run probe results: UDP echo vs TCP (HTTP)](docs/probe-results.png)

The same numbers as text:

```text
(index)      delivered  loss %                min ms  avg ms  max ms  jitter ms  out of order
UDP echo     100/100    0.0                   0.41    0.75    5.54    0.27       0
TCP (HTTP)   100/100    0 (retransmitted)     0.73    2.44    64.62   1.95       0 (reordered by TCP)
```

Even with no real network in the way, TCP + HTTP is about 3× slower on average than a bare UDP echo. Each HTTP request has to be parsed, routed and answered with headers, while the UDP echo just bounces bytes back. The one 64 ms spike is the laptop being busy for a moment (Node's event loop or Windows scheduling), not packet loss. Run it from a second device over Wi-Fi to see the air link's real loss and delay.

How to read it:

- **UDP** shows the raw network. If a packet is lost, it's simply gone, and you see it in the loss column.
- **TCP** never shows loss, because it **retransmits** missing data and **reorders** packets. The cost appears as a higher max and more jitter instead.
- Run it close to the hotspot, then from the far side of the room, and compare.

---

## 12. Networking concepts by layer

```mermaid
flowchart TB
    L7["Application · HTTP/1.1, WebSocket, JSON control messages, binary 1-byte header protocol"]
    L4["Transport · TCP: 4-tuple, keep-alive, send buffer, backpressure · UDP: broadcast, datagrams, echo"]
    L3["Network · IPv4, subnets, CIDR, broadcast address, private ranges, NAT"]
    L2["Link · Wi-Fi / hotspot, DHCP-assigned addresses, MAC shown in dashboard"]
    L7 --> L4 --> L3 --> L2
```

| Concept | Where to see it in the project |
| :--- | :--- |
| HTTP methods, status codes, headers | `server/http-server.js`, terminal request log |
| Protocol upgrade (HTTP → WebSocket) | `relay.js` → `onUpgrade()` |
| Application protocol design | 1-byte type header: `0x01` video, `0x02` JPEG |
| TCP connection identity | Source IP:port column, `/api/whoami` |
| Keep-alive | `server.keepAliveTimeout`, TCP probe uses one connection |
| Flow control / backpressure | `bufferedAmount` checks in `relay.js` |
| RTT and jitter estimation | `relay.js` → `onPong()` |
| UDP broadcast | `discovery.js` → `beacon()` |
| Subnetting and CIDR | `net-utils.js` → `subnetInfo()` |
| NAT detection | `relay.js` → `snapshot()` → `sharedIp` |
| Access control by source address | Host routes only accept `127.0.0.1` / `::1` |

---

## 13. Running it fully offline

```mermaid
flowchart TD
    A["1. Phone: turn mobile data OFF"] --> B["2. Phone: turn hotspot ON"]
    B --> C["3. Laptop: join the phone's hotspot"]
    C --> D["4. Laptop: stop and re-run npm start"]
    D --> E{"Viewer URL starts with<br/>192.168.43 or 172.20.10?"}
    E -- "Yes" --> F["5. Others join the hotspot<br/>and scan the QR code"]
    E -- "No" --> G["Pick the hotspot interface<br/>in the dashboard dropdown"]
    G --> F
```

**Always restart the server after switching networks.** The laptop gets a new IP from the hotspot, and the QR code must show that new IP. If you can't restart, choose the right interface in the dashboard's **Interface and subnet** dropdown.

---

## 14. Ports and firewall

| Port | Protocol | Used for | Required? |
| :--- | :--- | :--- | :--- |
| **8080** | TCP | Pages, API, WebSocket video relay | Yes |
| **41234** | UDP | Discovery beacons and queries | Only for `npm run discover` |
| **41235** | UDP | Echo service | Only for `npm run probe` |

**Windows:** when you join a new hotspot, Windows often labels it a **Public** network and blocks incoming connections. Set it to **Private** (Settings → Network & internet → Wi-Fi → your network → Network profile type → Private), or add rules in PowerShell as administrator:

```powershell
New-NetFirewallRule -DisplayName "Hotspot Hangout TCP" -Direction Inbound -Protocol TCP -LocalPort 8080 -Action Allow
New-NetFirewallRule -DisplayName "Hotspot Hangout UDP" -Direction Inbound -Protocol UDP -LocalPort 41234-41235 -Action Allow
```

**Linux (ufw):**

```bash
sudo ufw allow 8080/tcp
sudo ufw allow 41234:41235/udp
```

**macOS:** click **Allow** when asked whether `node` can accept incoming connections. For screen capture, enable your browser under System Settings → Privacy & Security → Screen Recording.

---

## 15. Message protocol and API reference

### WebSocket: `ws://<host>:8080/ws`

| Query parameter | Values |
| :--- | :--- |
| `role` | `host` (localhost only) or `viewer` |
| `mode` | `video` or `frames` (viewers) |
| `name` | Display name, up to 24 characters |
| `pin` | Required if the host set a PIN |

**Binary messages** (host → server → viewer):

Host → server, first byte tells the server what it is:

| First byte | Payload | Goes to |
| :--- | :--- | :--- |
| `0x01` | WebM chunk | Video viewers (raw, header removed) |
| `0x02` | JPEG image | Frames viewers (re-tagged, see below) |
| `0x03` | PCM audio (16-bit samples) | Frames viewers (re-tagged, see below) |

Server → frames viewer: because a frames viewer gets both pictures and sound on one socket, each binary message keeps a 1-byte tag: `0x02` = JPEG, `0x03` = PCM audio. Video viewers get raw WebM with no tag (their sound is inside it).

**JSON messages:**

| Direction | `type` | Meaning |
| :--- | :--- | :--- |
| host → server | `video_start` | New recorder epoch begins; next chunk is the WebM header |
| host → server | `audio_meta` | Announces PCM `rate` (sample rate) for frames viewers |
| host → server | `live` / `stopped` | Sharing started / stopped |
| server → host | `demand` | How many video and frames viewers; `restart` asks for a new epoch |
| server → host | `stats` | Network Inspector rows, every second |
| server → viewer | `hello` | Your IP and port as the server sees them |
| server → viewer | `video_start` | Reset the player; `catchUp: true` means jump to live edge |
| server → viewer | `audio_meta` | PCM sample rate, so frames viewers can play the audio |
| server → viewer | `ping` | Includes your last RTT and jitter |
| viewer → server | `pong` | Echoes the ping's `seq` |

Close code `4000` = removed by host. Close code `4001` = another host tab took over.

### HTTP API

| Method and path | Who | Returns |
| :--- | :--- | :--- |
| `GET /api/info` | Anyone | Title, PIN required, live, viewer count |
| `GET /api/whoami` | Anyone | Your IP:port as seen by the server, server IP, subnet, same-subnet check |
| `GET /api/host/state` | Localhost | Interfaces, subnet info, QR code SVG, UDP stats |
| `POST /api/host/settings` | Localhost | Set `title`, `pin`, or `ip` (interface) |
| `POST /api/host/kick` | Localhost | Remove a viewer by `id` |

---

## 16. Project structure

```text
hotspot-hangout/
├── server/
│   ├── index.js          start-up: flags, picks interface, prints URLs + terminal QR
│   ├── http-server.js    raw node:http server, routes, request log
│   ├── relay.js          WebSocket hub: fan-out, late joiners, backpressure, RTT/jitter stats
│   ├── discovery.js      UDP broadcast beacons, discovery replies, echo service
│   └── net-utils.js      interface detection and subnet math
├── public/
│   ├── host.html, host.js       presenter dashboard: capture, encoding, Network Inspector
│   ├── index.html, viewer.js    viewer page: MediaSource video or JPEG frames, Network panel
│   └── style.css
├── tools/
│   ├── discover.js       find hosts with UDP broadcast
│   ├── probe.js          UDP vs TCP loss, latency and jitter
│   └── selftest.js       automated end-to-end checks
├── site/
│   └── index.html        landing page (static, deploy on Vercel with Root Directory = site)
├── package.json          only two dependencies: ws, qrcode
└── LICENSE
```

---

## 17. Testing

```bash
npm test
```

The self-test starts a real server and checks 16 things, including:

- HTTP routes, `404` for unknown paths, and that host pages work from localhost
- A fake host streaming to a video viewer and a frames viewer, with the 1-byte header stripped correctly
- A late joiner receiving the cached video epoch
- RTT being measured and three local viewers grouped as NAT
- A wrong PIN rejected with `HTTP 401` during the WebSocket upgrade
- The UDP echo service and UDP discovery replies

It was also tested by hand in Chrome (1080p video playback and JPEG mode) and on real phones over an offline phone hotspot with several viewers.

---

## 18. Troubleshooting

| Symptom | Likely cause | Fix |
| :--- | :--- | :--- |
| Viewers can't open the page after switching to a hotspot | QR code still shows the old Wi-Fi IP | Restart `npm start`, or pick the hotspot in the interface dropdown |
| Page times out on Windows | Network marked **Public**, firewall blocks it | Set the network to **Private**, or add the firewall rules above |
| Page times out on campus Wi-Fi | **Client isolation**: the access point blocks device-to-device traffic | Use a phone or laptop hotspot instead |
| `Port 8080 is busy` | Another program uses the port | `npm start -- --port 8081` |
| Black screen or no Share button prompt | Opened the dashboard by IP, not `localhost` | Use `http://localhost:8080/host` |
| Black screen on macOS | No screen recording permission | System Settings → Privacy & Security → Screen Recording |
| Viewer says "Tap the screen to start playback" | Mobile browsers block autoplay | Tap once |
| Video freezes for one viewer | Viewer is **lagging** (weak signal) | Move closer, lower the bitrate, or use `?mode=frames` |
| Laggy for everyone | Hotspot overloaded | Lower bitrate to 0.8 Mbps; use 5 GHz if the hotspot supports it |
| `npm run discover` finds nothing | UDP blocked or different subnet | Allow UDP 41234; check both devices are on the same network |
| VPN on the laptop | VPN changes routes | Turn the VPN off |

---

## 19. Limitations and ideas

**Limitations**

- Sound reaches both video and frames (iPhone) viewers, but the frames audio is uncompressed PCM, so it uses more bandwidth than the Opus audio video viewers get. Fine on a LAN.
- On macOS, Chrome can share sound from a **browser tab** but not from the whole computer. On Windows and ChromeOS, "Share system audio" works for the whole screen.
- In one room, keep the microphone off or viewers' speakers low, or you'll get echo and feedback.
- One presenter at a time.
- Plain HTTP, not HTTPS. Traffic on the local network is not encrypted; use a PIN and a password-protected hotspot.
- The landing page in `site/` is just a website. The app itself must run on a laptop on the local network; it can't be hosted online.

**Ideas for next versions**

- UDP multicast streaming as an experiment, to compare with the TCP relay
- Packaging as a desktop app (Electron) so the presenter double-clicks instead of using a terminal
- Let viewers raise a hand or send a question to the presenter
- A traceroute-style "hops" view for chained hotspots

---

Built by **William Mahunda** and **Mike Maeda** for a computer networking course. MIT License.
