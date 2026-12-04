# Net11 Watch Party

Private watch rooms with **synchronized playback**, **live webcams + voice (WebRTC)** and **real-time chat** (Socket.IO).

```
npm install
npm start          # http://localhost:3000
npm test           # server + sync integration tests
```

Node 18+. Camera/mic need **HTTPS or localhost**. To invite friends over the internet, put the app behind an HTTPS tunnel/host (Cloudflare Tunnel, ngrok, Render, Fly…).

## Net11 integration — what I found

I inspected `https://net11.cc/home` before designing anything:

| Check | Result |
|---|---|
| `GET /home` | `301 → /verify2` then **403** with `cf-mitigated: challenge` (Cloudflare managed challenge) |
| Embedding | Challenge page sends `X-Frame-Options: SAMEORIGIN` + `Cross-Origin-Resource-Policy: same-origin`. Real title pages could not be inspected because they sit behind the challenge. |
| Server-side fetch / proxy | Not possible without defeating the bot check — **this project deliberately does not try**. |

So the app **does not assume iframe embedding** and never proxies Net11. Instead, you have three ways to watch inside the room:

1. **Stream a Tab / Screen directly inside Watch Party (Recommended for Net11 / NetMirror)**:
   The host opens Net11 once in one browser tab, then clicks **Stream a Tab / Screen** inside the Watch Party stage and picks that tab (with **Also share tab audio** checked). Everyone else watches the movie **directly inside the Watch Party site** over WebRTC — friends never open Net11, never install a script, and NetMirror does not need to give separate per-video URLs.
2. **Built-in player** for anything the browser can play directly: MP4/WebM links, HLS `.m3u8`, or a **local file** (each person picks the same file).
3. **Companion userscript** (`companion/net11-watch-party.user.js`, also served at `/companion/net11-watch-party.user.js`) if everyone wants to stream HD locally in their own Net11 tab synced via the room pairing code.

> ⚠️ The userscript was written against a generic `<video>` element; I could not test it on the real Net11 pages (they're behind the challenge). It is tested against the server protocol only. If Net11 renders its player inside a cross-origin iframe the script still works (it runs in every frame), as long as the video element is reachable.

## Architecture

```
server/
  index.js      Express app, REST (/api/rooms, /api/config), static files, page routes
  sockets.js    Socket.IO: join/rejoin, playback, chat, signaling relay, host actions, companion
  rooms.js      Room + RoomStore: participants, host, privacy, chat history, playback state machine
  config.js     env-driven settings (PORT, MAX_PARTICIPANTS, ICE_SERVERS, ...)
public/
  index.html, room.html
  css/          base (tokens, glass, buttons), home, room
  js/
    home.js, room.js            page controllers
    lib/                        dom helpers, icons, storage
    services/
      socket.js                 socket + server clock offset estimation
      sync.js                   SyncController (drift correction, buffering, autoplay gate)
      webrtc.js                 PeerManager (mesh, perfect negotiation, ICE restart)
      media.js                  LocalMedia (cam/mic)   speaking.js  speaking detector
    components/                 player, webcams, chat, people, settings, sourcePicker, net11Panel
companion/net11-watch-party.user.js
test/server.test.js
```

### How synchronization works
The server owns the truth: `{source, playing, position, rate, updatedAt}` (timestamps in server time).
- Host/controller actions (`play`, `pause`, `seek`, `source`) go to the server, which validates permissions, stamps the state and broadcasts it to everyone.
- Each client measures its clock offset (lowest-RTT of several pings) and computes the live position as `position + (serverNow − updatedAt) × rate`, so network delay isn't added up.
- Drift loop (1 Hz): > 1.2 s → hard seek; 0.12–1.2 s → gentle `playbackRate` nudge (±8 %); otherwise leave alone.
- **Late joiners / reconnects** receive the current state in the join ack and snap to it.
- **Buffering**: each client reports buffering; the room sees "Sam is buffering…" in the status pill.
- **Autoplay blocked** → "Click to join playback" overlay.
- **Reconnect**: a secret per-browser `clientId` lets you reclaim your seat (and host role) within a 20 s grace period; WebRTC peers are rebuilt automatically.

### Roles & privacy
- Creator gets a `hostToken` (stored locally) → always can reclaim host. If the host leaves, the longest-present participant becomes host. Host can hand over host or remove (ban) people.
- Room settings: lock room, password (scrypt-hashed), playback control = *host only* / *everyone*.
- Room ids are random (`abc-defg-hij`, ~50 bits); rooms aren't listed anywhere.

### WebRTC notes
- Mesh topology (each peer ↔ each peer), capped at **8** participants (`MAX_PARTICIPANTS`). Video is limited to ~600 kbps per stream.
- Default ICE = Google STUN. Strict NATs / corporate networks need a **TURN** server: set
  `ICE_SERVERS='[{"urls":"stun:stun.l.google.com:19302"},{"urls":"turn:turn.example.com:3478","username":"u","credential":"p"}]'`.
- Speaking highlight uses Web Audio level detection on every stream (no server involvement).

## Configuration

| Env | Default | |
|---|---|---|
| `PORT` | 3000 | |
| `MAX_PARTICIPANTS` | 8 | per room |
| `RECONNECT_GRACE_MS` | 20000 | seat held after a drop |
| `EMPTY_ROOM_TTL_MS` | 600000 | empty rooms are deleted |
| `CREATE_LIMIT` | 10 | rooms per IP per minute |
| `ICE_SERVERS` | Google STUN | JSON array |

Rooms live in memory (single instance). To scale out, move `RoomStore` to Redis and add the Socket.IO Redis adapter.

## Keyboard
`Space` play/pause · `F` fullscreen · `Enter` send chat (`Shift+Enter` newline)
