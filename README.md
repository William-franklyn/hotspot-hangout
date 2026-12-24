# Hotspot Hangout

**Share your laptop screen with every phone and laptop in the room, using only Wi-Fi. No internet, no apps, no projector.**

The presenter runs Hotspot Hangout on their laptop. Everyone else joins the same Wi-Fi or hotspot, scans a QR code, and watches the screen live in their browser. A built-in **Network Inspector** shows what the network is doing while it happens: delay, speed, lost data, and how each device is connected.

It isn't one-way. Viewers can **type questions**, **raise a hand** and, if the presenter allows it, **talk** with their phone's mic. The presenter decides at the start who may talk: nobody, only people they approve, or everyone.

**Highlights**

- **Smooth video, even movies, and it scales.** The presenter publishes the screen **once** to a free local **SFU** (mediasoup, running on the same laptop), which forwards a 360p, 720p or 1080p layer to each viewer. Adding viewers no longer makes the laptop encode and upload a separate copy for each person, which is what used to make quality collapse as the room grew. Direct WebRTC and the server relay remain as automatic fallbacks.
- **Fully offline.** No internet, no STUN servers, no cloud. Just a laptop and Wi-Fi.
- **Questions, raised hands and talking back**, controlled by the presenter and enforced by the server.
- **A live Network Inspector** for teaching: RTT, jitter, throughput, TCP backlog, NAT detection, and WebRTC's own UDP stats.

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
2. Set **Content**: **Real-time video** (movies, YouTube, live demos) keeps motion smooth; **Slides / text** (presentations, documents, code) keeps text sharp.
3. Tick **Screen audio** and/or **Microphone** if you want sound, then click **Share screen** and choose a screen, window or tab. To include sound, turn on **Share tab audio** / **Share system audio** in the browser's picker. The badge turns **LIVE**.
4. Choose who may talk in **Questions and talking** (it starts at **Nobody**).
5. Viewers connect to the same Wi-Fi/hotspot and **scan the QR code** (or type the Viewer URL shown in the terminal).
6. They type a name and tap **Join stream**. To talk, a viewer taps **Talk**; the first time, their browser opens the secure link (`https://<laptop IP>:8443`) and shows a one-time "not private" warning to accept.

> Why `localhost`? Browsers only allow screen capture on `localhost` or HTTPS sites. Viewers use the laptop's IP; only the presenter uses `localhost`.

Options:

```bash
npm start -- --port 9000            # use a different TCP port
npm start -- --ip 192.168.43.12     # force a specific network interface
npm start -- --pin 4821             # viewers must enter this PIN
npm start -- --title "Net Lab 3"    # title shown to viewers
npm start -- --no-udp               # turn off discovery and echo
npm start -- --max-rtc 6            # how many viewers get direct WebRTC video (default 6, 0 = off)
npm start -- --no-sfu               # turn the SFU off (direct WebRTC + relay only)
npm start -- --https-port 8443      # port for the secure link viewers use to talk (default 8443)
npm start -- --no-https             # no secure link: viewers can type questions but not talk
npm start -- --online               # ALSO share a free public link so people anywhere can join (see below)
```

### Online mode (free): let people join from anywhere

By default everything stays on your local Wi-Fi. With `--online`, Hotspot Hangout also gets a **public `https://` link** so people on the internet can watch, ask and talk, while people in the room keep using the local link.

1. Install Cloudflare's free `cloudflared` program once (no account needed):
   - Windows: `winget install --id Cloudflare.cloudflared`
   - macOS: `brew install cloudflared`
2. Run `npm start -- --online`. After a few seconds the terminal prints a link like `https://some-words.trycloudflare.com`, a QR code, and a **room PIN**. The host dashboard shows the public link and QR too.
3. Share the link **and** the PIN with your people only.

How it works and what it costs:

| Piece | What it does | Cost |
| :--- | :--- | :--- |
| Cloudflare quick tunnel | `cloudflared` opens an outgoing connection to Cloudflare, which forwards the public link to your laptop. No router or port-forwarding changes. | Free, no account |
| STUN servers (Cloudflare and Google) | Tell each browser its public address, so WebRTC video can go straight from your laptop to a viewer on another network | Free |
| Fallback | If a strict network blocks direct WebRTC, the viewer switches to the video relay, which travels through the tunnel | Free |
| TURN relay (optional) | Only for very strict networks. Set `TURN_URL`, `TURN_USERNAME`, `TURN_CREDENTIAL` before starting to use one | Often has a free tier; not needed for most viewers |

Safety rules built in:

- **The link changes every time** you start, and stops working when you stop.
- **Online mode always has a PIN.** If you didn't set one, it makes a random 6-digit PIN and prints it.
- **Visitors from the internet can never reach the host controls.** The tunnel connects to your laptop from `localhost`, so the server checks Cloudflare's `cf-connecting-ip` header: any request carrying it is treated as a remote viewer, never the presenter.
- The public link is already HTTPS, so remote viewers can use their mic without the "not private" warning.

The limit is **your laptop's upload speed**: a few remote viewers is fine; a whole class over home internet is a stretch.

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

One laptop does everything. It runs a small server that **serves the web pages**, **relays the video** to some viewers, and **introduces** the others to the presenter's browser so they can get the video directly over **WebRTC**. Pages, the relay and the WebRTC setup messages all use one TCP port (8080). WebRTC video itself travels over UDP. Two small UDP services help devices find the laptop and measure the network.

```mermaid
flowchart LR
    subgraph Laptop["Presenter laptop"]
        direction TB
        H["Host page in browser<br/>localhost:8080/host<br/>captures the screen"]
        S["Node.js server"]
        H -- "WebSocket: video + JPEG frames" --> S
    end

    H == "WebRTC: RTP over UDP<br/>(direct, browser to browser)" ==> P0["Phone or laptop<br/>rtc mode"]
    S -. "TCP 8080<br/>signaling only" .-> P0
    S -- "TCP 8080<br/>HTTP + WebSocket" --> P1["Phone<br/>video mode"]
    S -- "TCP 8080" --> P3["Older browser<br/>frames mode"]
    S -. "UDP 41234<br/>broadcast beacon" .-> LAN(("Whole subnet"))
```

**In plain words:** the presenter's browser captures the screen. For the first few viewers (6 by default) it sends real video **straight to each of them** over WebRTC. Everyone else gets it through the server, which copies one stream to all of them.

The server is made of four parts:

| File | Job | Network layer |
| :--- | :--- | :--- |
| `server/http-server.js` | Serves the pages and a small JSON API | Application (HTTP) |
| `server/relay.js` | Receives the stream and fans it out; passes WebRTC setup messages; measures every viewer | Application (WebSocket) over Transport (TCP) |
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

Not every browser can play the same kind of stream, and some setups are bigger than others, so there are three ways to deliver the picture. Each viewer starts with the best one it supports and falls back automatically.

### SFU mode (default for local viewers)

The host browser publishes the screen **once** to mediasoup, a free open-source SFU (Selective Forwarding Unit) running on the presenter's laptop. The publish carries three simulcast layers (360p, 720p, 1080p), and mediasoup forwards the layer each viewer asks for, without re-encoding. A weak phone can take 360p while a laptop takes 1080p, from the same single publish. Viewers pick High, Medium or Low in the player; Medium is the default so a full room does not flood the Wi-Fi.

This fixes the old scaling problem: peer-to-peer WebRTC made the laptop encode and upload a separate copy for every viewer, so quality dropped as users increased. With the SFU, adding viewers costs the SFU and the Wi-Fi, not extra host encodes. Viewer mics also travel through the SFU to the host, and the server still decides who may talk: a viewer mic publish is refused unless the host allows it, and taking the mic away closes it at the SFU.

SFU media goes straight to the presenter's LAN address (UDP/TCP 40000-40100 by default), so it is for local viewers. Online tunnel viewers, and laptops where mediasoup cannot start, fall back automatically to direct WebRTC, then to the relay modes. Turn it off with `--no-sfu`.

### WebRTC mode (direct fallback)

This is the mode that fixed choppy movies. The relay modes below send either self-made WebM chunks over TCP or separate JPEG pictures, and both struggle when everything on screen moves. WebRTC is the technology video calls use: the browser's built-in real-time encoder compresses the screen as **real video** (VP8 or H.264, sending one full picture and then mostly the changes), and sends it **straight to the viewer's browser over UDP**.

```mermaid
sequenceDiagram
    participant H as Host browser
    participant S as Server (signaling only)
    participant V as Viewer browser
    V->>S: join (mode=rtc)
    S->>H: demand: rtcPeers [id, ip]
    H->>S: offer (SDP: I will send VP8/H.264 video + Opus audio)
    S->>V: offer
    V->>S: answer (SDP)
    S->>H: answer
    H-->>V: ICE candidates (addresses to try), both ways via S
    H->>V: RTP over UDP: video + sound, direct
```

- **Signaling:** two browsers can't find each other alone. The server passes their **offer**, **answer** and **ICE candidates** (lists of IP:port pairs to try) over the WebSocket that's already open. After that, the server is out of the media path.
- **No internet needed:** normal video calls ask a STUN server on the internet to discover a public address. Here everyone is on the same LAN, so the browsers use their local addresses and the app passes `iceServers: []`.
- **Hidden local IPs:** Chrome hides local addresses behind random `xxxx.local` names (mDNS) for privacy. Those names can't be looked up through a re-shared hotspot (NAT). The viewer already knows the host's real IP (it loaded the page from it), and the server tells the host each viewer's IP, so both sides swap the real IP in.
- **UDP, not TCP:** a lost video packet is **skipped, never resent**, and the encoder lowers quality on a weak link instead of freezing. This is the "newest data wins" idea from frames mode, done properly.
- **Content setting:** the host chooses **Real-time video** (for example movies, YouTube or live demos) or **Slides / text** (for example presentations, documents or code). This sets the screen track's `contentHint` and the sender's `degradationPreference`. A shared screen defaults to "detail", which keeps text sharp by dropping frames, and that's why movies used to look choppy. **Real-time video** keeps the frame rate and lets the picture get a little softer instead.
- **The cost:** WebRTC is peer to peer, so the laptop encodes one separate copy for **every** WebRTC viewer. That's why only the first `--max-rtc` viewers (6 by default) get it. Anyone after that is told `rtc_full` and joins a relay mode, where the laptop encodes once for everybody. If WebRTC can't connect within 10 seconds (for example UDP is blocked), the viewer falls back by itself.
- **Scaling past a few viewers:** direct WebRTC does not scale, which is why SFU mode above is now the default for local viewers. Direct mode remains for online viewers and as a fallback.

### Relay modes

The other two modes go through the server over TCP. The host only encodes for a mode when someone is watching in it.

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

| | **WebRTC mode** | **Video mode** | **Frames mode** |
| :--- | :--- | :--- | :--- |
| Used by | First 6 viewers on any modern browser | Later viewers, or when WebRTC fails | Browsers without MediaSource |
| Path | Host browser → viewer, direct | Through the server | Through the server |
| Transport | RTP over **UDP** | WebSocket over TCP | WebSocket over TCP |
| Format | VP8/H.264 video + Opus audio | WebM (VP8 video + Opus audio) | Separate JPEG pictures + raw PCM audio |
| Smoothness | Smooth, up to 30 fps, about 0.2 s delay | Smooth, about 24 fps | About 6 fps |
| Host encodes | Once **per viewer** | Once for all | Once for all |
| If one piece is lost | Skipped; quality drops briefly | **Breaks the video.** Each chunk depends on the ones before it. | **No problem.** Each picture stands alone. |

That last row matters for networking. Video chunks are **dependent** data, so they need reliable, in-order delivery. JPEG frames are **independent**, so dropping one is fine because the next replaces it. This is the same reason real-time media often uses UDP while file downloads use TCP.

Force a mode by opening the viewer URL with `?mode=sfu`, `?mode=rtc`, `?mode=video` or `?mode=frames`.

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

### Questions and talking back

Viewers aren't stuck just watching. Every viewer has three buttons:

| Button | What it does | Travels over |
| :--- | :--- | :--- |
| **Ask** | Types a question that pops up in the presenter's **Questions and talking** panel | WebSocket (works in every mode) |
| **Raise hand** | Puts the viewer's name in the presenter's "hands" list | WebSocket |
| **Talk** | Turns on the viewer's mic so the presenter hears them | WebRTC, back over the same connection as the video |

**The presenter decides who may talk**, with the **Viewers can talk** setting at the top of that panel. It starts at **Nobody**:

| Setting | Meaning |
| :--- | :--- |
| **Nobody** (default) | Watch and type questions only |
| **If I approve** | A viewer raises a hand, the presenter clicks **Let talk** next to their name, and the Talk button appears for them. **Stop** takes it away again. |
| **Everyone** | Every WebRTC viewer gets a Talk button |

How it works under the hood:

- **The server is the referee.** It decides who may talk and tells each viewer (`talk` message). The presenter's page also keeps a viewer's audio muted unless the server allows it, so a modified viewer page can't force its way onto the speakers.
- **No new handshake to start talking.** When the viewer answers the WebRTC offer, it already marks the audio channel as two-way, with no mic plugged in. Pressing **Talk** just plugs the mic in (`replaceTrack`), so there's no second offer/answer round.
- **Why talking needs the secure link:** browsers only allow the microphone on **HTTPS** pages (or `localhost`). Viewers normally open plain `http://`, which is fine for watching and typing. When a viewer presses **Talk** on the plain link, the page offers to switch to `https://<laptop IP>:8443`. There's no internet, so no real certificate authority can sign a certificate for a local IP. The laptop makes its own **self-signed** certificate (`server/tls.js`), and the browser shows a "not private" warning **once**: tap **Advanced** / **Show details**, then continue. The link is still encrypted (TLS); the warning only means nobody outside vouched for it.
- **Flood limit:** one question per viewer every 2 seconds, up to 300 characters.
- Viewers in the relay modes (video or frames) can ask and raise a hand, but can't talk, because there's no WebRTC connection to carry their voice.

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
| **Mode** | rtc, video or frames | Chosen by the viewer from browser support. For rtc it also shows the codec, picture size and frames per second. |
| **RTT (avg)** | How long a message takes to go there and back | Application-level ping/pong over the WebSocket. Average is smoothed like TCP's SRTT: `avg += (rtt − avg) / 8` (RFC 6298). |
| **Jitter** | How much the delay keeps changing | RTP-style smoothing: `J += (abs(rtt − prevRtt) − J) / 16` (RFC 3550). High jitter means choppy playback. |
| **Throughput** | How fast data is flowing to that viewer right now | Bytes sent in the last second × 8 / 1000 = kbps |
| **TCP backlog** | Data waiting that the network hasn't taken yet | `ws.bufferedAmount`. Growing backlog = congestion or weak signal. |
| **Dropped** | Frames skipped or resyncs for this viewer, plus lost pings | Pings with no reply after 5 s count as lost. For rtc viewers: RTP packets lost on UDP. |
| **Path** | How the viewer reaches you | **direct** = same subnet · **NAT** = shares an IP with others · **routed** = different subnet |

For **rtc** viewers the WebSocket only carries pings and signaling, so **Throughput** and **Dropped** come from WebRTC's own counters (`RTCPeerConnection.getStats()`), there is no TCP backlog, and the RTT cell adds **UDP ms**, the round trip measured on the media path itself. Hover the backlog cell to see the exact UDP address pair in use. The viewer's **Network** panel shows the same: media path, UDP round trip, codec, frames per second, lost packets and media jitter.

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
| Signaling, SDP, ICE | `relay.js` (`signal` forwarding), `host.js` / `viewer.js` WebRTC sections |
| Real-time media over UDP (RTP) | WebRTC mode, `getStats()` numbers in both dashboards |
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
| **8443** | TCP | Secure (HTTPS + wss) copy of the site, for viewers who talk | Only for talking |
| **41234** | UDP | Discovery beacons and queries | Only for `npm run discover` |
| **41235** | UDP | Echo service | Only for `npm run probe` |

**Windows:** when you join a new hotspot, Windows often labels it a **Public** network and blocks incoming connections. Set it to **Private** (Settings → Network & internet → Wi-Fi → your network → Network profile type → Private), or add rules in PowerShell as administrator:

```powershell
New-NetFirewallRule -DisplayName "Hotspot Hangout TCP" -Direction Inbound -Protocol TCP -LocalPort 8080,8443 -Action Allow
New-NetFirewallRule -DisplayName "Hotspot Hangout UDP" -Direction Inbound -Protocol UDP -LocalPort 41234-41235 -Action Allow
```

**Linux (ufw):**

```bash
sudo ufw allow 8080/tcp
sudo ufw allow 8443/tcp
sudo ufw allow 41234:41235/udp
```

**WebRTC video:** the presenter's **browser** sends it from a random UDP port, so the firewall rule is for the browser, not for port 8080. If Windows asks whether Chrome or Edge may use the network, click **Allow** for private networks. If WebRTC is blocked, viewers fall back to the relay after 10 seconds, so nothing breaks.

**macOS:** click **Allow** when asked whether `node` can accept incoming connections. For screen capture, enable your browser under System Settings → Privacy & Security → Screen Recording.

---

## 15. Message protocol and API reference

### WebSocket: `ws://<host>:8080/ws`

| Query parameter | Values |
| :--- | :--- |
| `role` | `host` (localhost only) or `viewer` |
| `mode` | `sfu`, `rtc`, `video` or `frames` (viewers) |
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
| server → host | `demand` | How many rtc, video and frames viewers; `rtcPeers` lists each rtc viewer's `id` and `ip`; `restart` asks for a new epoch |
| host → server | `signal` | WebRTC offer or ICE candidate for viewer `to` (passed on as is) |
| server → host | `signal` | Viewer's answer or ICE candidate, with `from` (viewer id) and `ip` |
| viewer → server | `signal` | Answer or ICE candidate for the host |
| server → viewer | `signal` | Host's offer or ICE candidate |
| server → viewer | `rtc_full` | WebRTC limit reached (`max`); the viewer reconnects in a relay mode |
| viewer → server | `question` | Typed question `text` |
| server → host | `question` | `from`, `name`, `text`, `at` (time) |
| server → viewer | `question_ack` | `ok`, or a `reason` such as "Too fast" |
| viewer → server | `hand` | `up: true/false` |
| viewer → server | `talking` | `on: true/false`, the viewer's mic state |
| host → server | `talk_mode` | `off`, `hand` or `all` (server echoes it back to the host) |
| host → server | `allow_talk` | `id`, `allow: true/false` (for `hand` mode) |
| server → viewer | `talk` | `allowed`, `mode`, `hand`: what this viewer may do right now |
| server → host | `stats` | Network Inspector rows, every second |
| server → viewer | `hello` | Your IP and port as the server sees them |
| server → viewer | `video_start` | Reset the player; `catchUp: true` means jump to live edge |
| server → viewer | `audio_meta` | PCM sample rate, so frames viewers can play the audio |
| server → viewer | `ping` | Includes your last RTT and jitter |
| viewer → server | `pong` | Echoes the ping's `seq` |

Close code `4000` = removed by host. Close code `4001` = another host tab took over. Close code `4002` = WebRTC is full, rejoin in a relay mode.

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
│   ├── relay.js          WebSocket hub: fan-out, WebRTC signaling, late joiners, backpressure, RTT/jitter stats
│   ├── discovery.js      UDP broadcast beacons, discovery replies, echo service
│   ├── tls.js            self-signed certificate for the secure (talking) link
│   ├── tunnel.js         online mode: free Cloudflare quick tunnel for a public link
│   └── net-utils.js      interface detection and subnet math
├── public/
│   ├── host.html, host.js       presenter dashboard: capture, WebRTC peers, encoding, Network Inspector
│   ├── index.html, viewer.js    viewer page: WebRTC, MediaSource video or JPEG frames, Network panel
│   └── style.css
├── tools/
│   ├── discover.js       find hosts with UDP broadcast
│   ├── probe.js          UDP vs TCP loss, latency and jitter
│   └── selftest.js       automated end-to-end checks
├── site/
│   └── index.html        landing page (static, deploy on Vercel with Root Directory = site)
├── package.json          three dependencies: ws, qrcode, selfsigned
└── LICENSE
```

---

## 17. Testing

```bash
npm test
```

The self-test starts a real server and checks 40 things, including:

- HTTP routes, `404` for unknown paths, and that host pages work from localhost
- A fake host streaming to a video viewer and a frames viewer, with the 1-byte header stripped correctly
- A late joiner receiving the cached video epoch
- WebRTC signaling: the host is told about rtc viewers, offers and answers are forwarded with the viewer's id and IP, rtc viewers get no relay media, and a viewer past `--max-rtc` is told `rtc_full`
- RTT being measured and three local viewers grouped as NAT
- Questions reaching the host, the 2-second flood limit, raised hands, and every talk setting (approve, take away, everyone, nobody)
- The HTTPS copy of the site answering with its self-signed certificate
- Online-mode safety: a request that came through the tunnel (`cf-connecting-ip`) is blocked from the host page, the host API and the host WebSocket, and is seen by its real IP
- A wrong PIN rejected with `HTTP 401` during the WebSocket upgrade
- The UDP echo service and UDP discovery replies

It was also tested by hand in Chrome (1080p video playback and JPEG mode) and on real phones over an offline phone hotspot with several viewers. WebRTC mode was tested with two Chrome instances on one LAN: the viewer connected directly over UDP with no internet, and fell back to video mode when the WebRTC limit was set to 0. Talking was tested the same way: a viewer on the secure link asked a question, raised a hand, was approved, and its mic audio arrived at the host over WebRTC; setting **Nobody** removed its Talk button.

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
| Video still looks choppy | Content set to **Slides / text**, or the viewer is in a relay mode | Set Content to **Real-time video**; check the viewer's Mode says WebRTC |
| Viewer says "WebRTC timed out, switching to video mode" | UDP blocked by a firewall, or the browser hid its address | Allow the browser through the firewall (see Ports and firewall). The relay still works. |
| Viewer's **Talk** button asks to open a secure link | Mics only work on HTTPS pages | Tap OK, accept the "not private" warning once, rejoin |
| Viewer has no **Talk** button | Talk setting is **Nobody**, hand not approved yet, or the viewer is in a relay mode | Change the setting or click **Let talk**; the viewer's Mode must say WebRTC |
| Echo or a loud squeal when someone talks | The laptop's speakers feed back into a mic in the same room | Lower the laptop volume, or turn off the presenter's **Microphone** |
| Laptop fan loud, video stutters for everyone | Too many WebRTC viewers, each encoded separately | Lower `--max-rtc` (for example `npm start -- --max-rtc 3`) |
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
- WebRTC is peer to peer, so each WebRTC viewer costs the laptop one more encode and one more copy of the upload. The `--max-rtc` limit (6 by default) keeps this safe; a whole class needs an SFU such as LiveKit, which is the next planned step.
- Some browsers, especially Safari, hide or skip their local addresses until a page has camera or mic permission. If they can't connect, they fall back to a relay mode after 10 seconds.
- The normal link is plain HTTP, so the page, the relay video and the setup messages are not encrypted; use a PIN and a password-protected hotspot. WebRTC video and voice are always encrypted, and the secure link (port 8443) encrypts everything, at the cost of a one-time certificate warning.
- Only the presenter hears a viewer who talks; other viewers don't. Sending one viewer's voice to everyone is a planned next step.
- The landing page in `site/` is just a website. The app itself must run on a laptop on the local network; it can't be hosted online.

**Ideas for next versions**

- UDP multicast streaming as an experiment, to compare with the TCP relay
- Packaging as a desktop app (Electron) so the presenter double-clicks instead of using a terminal
- Let viewers raise a hand or send a question to the presenter
- A traceroute-style "hops" view for chained hotspots

---

Built by **William Mahunda** and **Mike Maeda** for a computer networking course. MIT License.
