// ==UserScript==
// @name         Net11 Watch Party Companion
// @namespace    https://github.com/net11-watch-party
// @version      1.0.0
// @description  Keeps the video on net11.cc in sync with your Net11 Watch Party room (play / pause / seek).
// @match        https://net11.cc/*
// @match        https://*.net11.cc/*
// @run-at       document-idle
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @require      https://cdn.socket.io/4.7.5/socket.io.min.js
// ==/UserScript==

/*
 * How it works
 * ------------
 * net11.cc is protected by a Cloudflare browser check and cannot be embedded or proxied by the watch
 * party site. Instead, each viewer opens Net11 normally in their own tab (passing the check themselves),
 * and this script — running only in *your* browser — controls the <video> element on that page.
 *
 *   1. In the room, open the "Net11" panel and click "Copy code".
 *   2. On net11.cc, click the small purple "Watch Party" pill, paste the code, press Connect.
 *   3. Start the same title. The host's play / pause / seek now drive everyone.
 *
 * The script only talks to the watch party server named in your pairing code, and only reads/controls
 * the <video> element's playback state. It never sends page content, cookies, or video data anywhere.
 *
 * Note: if Net11's Content-Security-Policy blocks WebSocket connections to your server the badge will
 * show "can't reach server". In that case use the room's Play-all / Pause-all cues manually.
 */

(function () {
  'use strict';

  const IS_TOP = window.top === window;
  const KEY = 'wp.pairing';
  const HARD_SEEK = 1.2;
  let video = null;
  let socket = null;
  let pairing = null; // {origin, roomId, key}
  let state = null;
  let offset = 0; // server time - local time
  let canControl = false;
  let expect = { play: 0, pause: 0, seek: [] };
  let badge, badgeText;

  // -------------------------------------------------------------- UI
  const css = (el, s) => Object.assign(el.style, s);
  function ensureBadge() {
    if (badge) return;
    badge = document.createElement('div');
    badge.setAttribute('data-wp', '1');
    css(badge, {
      position: 'fixed', left: '12px', bottom: '12px', zIndex: 2147483647, font: '600 12px/1.2 system-ui, sans-serif',
      background: 'rgba(20,16,40,.92)', color: '#fff', border: '1px solid rgba(139,92,246,.7)', borderRadius: '999px',
      padding: '7px 12px', cursor: 'pointer', display: 'flex', gap: '8px', alignItems: 'center', boxShadow: '0 6px 24px rgba(0,0,0,.5)',
    });
    badgeText = document.createElement('span');
    badge.append(badgeText);
    badge.addEventListener('click', openPairingDialog);
    document.documentElement.append(badge);
  }
  function setBadge(text, color = '#a78bfa') {
    ensureBadge();
    badgeText.textContent = `● ${text}`;
    badgeText.style.color = color;
  }
  function openPairingDialog() {
    const code = prompt('Net11 Watch Party — paste your pairing code from the room\'s Net11 panel.\n(Leave empty and press OK to disconnect.)', '');
    if (code === null) return;
    if (!code.trim()) { GM_deleteValue(KEY); disconnect(); setBadge('Watch Party: not paired'); return; }
    const parsed = parsePairing(code);
    if (!parsed) { alert('That code doesn\'t look right. Copy it again from the room.'); return; }
    GM_setValue(KEY, code.trim());
  }
  function parsePairing(code) {
    const [origin, roomId, key] = String(code).trim().split('|');
    try {
      const u = new URL(origin);
      if (!/^https?:$/.test(u.protocol) || !roomId || !key) return null;
      return { origin: u.origin, roomId, key };
    } catch { return null; }
  }

  // ----------------------------------------------------- video discovery
  function findVideo() {
    const vids = [...document.querySelectorAll('video')].filter((v) => v.offsetWidth > 200 && v.offsetHeight > 100);
    return vids.sort((a, b) => b.offsetWidth * b.offsetHeight - a.offsetWidth * a.offsetHeight)[0] || null;
  }

  // ------------------------------------------------------------ sync core
  const now = () => Date.now() + offset;
  function expected() {
    if (!state) return 0;
    let p = state.position;
    if (state.playing) p += ((now() - state.updatedAt) / 1000) * state.rate;
    return Math.max(0, p);
  }
  const expectEvent = (k) => { const t = performance.now() + 2000; k === 'seek' ? expect.seek.push(t) : (expect[k] = t); };
  function consume(k) {
    const t = performance.now();
    if (k === 'seek') { expect.seek = expect.seek.filter((x) => x > t); return expect.seek.shift() !== undefined; }
    const ok = expect[k] > t; expect[k] = 0; return ok;
  }

  function apply(hard) {
    if (!video || !state || !state.source || state.source.type !== 'net11') return;
    const target = expected();
    const drift = video.currentTime - target;
    const tol = state.playing ? (hard ? 0.4 : HARD_SEEK) : 0.35;
    if (Math.abs(drift) > tol) {
      const d = video.duration;
      expectEvent('seek');
      video.currentTime = Number.isFinite(d) ? Math.min(target, d) : target;
    }
    if (state.playing) {
      if (video.paused) {
        expectEvent('play');
        video.play().catch(() => { consume('play'); setBadge('Click the page to start playback', '#fbbf24'); });
      }
    } else if (!video.paused) {
      expectEvent('pause');
      video.pause();
    }
  }

  function send(action, position) {
    if (!socket || !state || state.source?.type !== 'net11') return;
    socket.emit('playback:action', { action, position }, (res) => {
      if (res && !res.ok && res.state) { state = res.state; apply(true); }
    });
  }

  function bindVideo(v) {
    video = v;
    v.addEventListener('play', () => { if (!consume('play')) onLocal('play'); });
    v.addEventListener('pause', () => { if (!consume('pause')) onLocal('pause'); });
    v.addEventListener('seeked', () => { if (!consume('seek')) onLocal('seek'); });
    setInterval(drift, 1000);
  }
  function onLocal(kind) {
    if (!state || state.source?.type !== 'net11') return;
    if (!canControl) { setTimeout(() => apply(true), 150); return; }
    send(kind, video.currentTime);
  }
  function drift() {
    if (!video || !state || !state.playing || video.seeking || state.source?.type !== 'net11') return;
    const d = video.currentTime - expected();
    if (Math.abs(d) > HARD_SEEK) apply(true);
    else if (Math.abs(d) > 0.12) video.playbackRate = Math.min(1.08, Math.max(0.92, state.rate * (1 - d * 0.5)));
    else if (video.playbackRate !== state.rate) video.playbackRate = state.rate;
    if (video.paused && !video.ended) apply(false);
  }

  // ----------------------------------------------------------- connection
  function disconnect() {
    if (socket) { socket.removeAllListeners(); socket.disconnect(); socket = null; }
    state = null;
  }

  function connect(p) {
    disconnect();
    pairing = p;
    setBadge('Connecting…', '#fbbf24');
    socket = io(p.origin, { transports: ['websocket'], reconnectionDelayMax: 4000 });
    const join = () => {
      socket.emit('time:sync', (t0) => {
        const a = Date.now();
        socket.emit('time:sync', (serverTime) => {
          const b = Date.now();
          offset = serverTime - (a + b) / 2;
          socket.emit('companion:join', { roomId: p.roomId, key: p.key }, (res) => {
            if (!res || !res.ok) { setBadge(res?.error || 'Pairing rejected', '#f87171'); return; }
            canControl = res.host;
            state = res.playback;
            setBadge(`Synced · room ${p.roomId}${canControl ? ' · host' : ''}`, '#34d399');
            apply(true);
          });
        });
      });
    };
    socket.on('connect', join);
    socket.on('connect_error', () => setBadge('Can\'t reach server (blocked or offline)', '#f87171'));
    socket.on('disconnect', () => setBadge('Reconnecting…', '#fbbf24'));
    socket.on('playback:state', (s) => {
      state = s;
      apply(s.reason === 'seek' || s.reason === 'source');
    });
  }

  // ------------------------------------------------------------- main loop
  let current = null;
  function tick() {
    const code = GM_getValue(KEY, '');
    const p = code ? parsePairing(code) : null;

    if (!video) {
      const v = findVideo();
      if (v) bindVideo(v);
    }
    // Only frames that contain the video (and the top frame, for the pairing UI) show a badge / connect.
    if (!video && !IS_TOP) return;
    if (!p) { disconnectIfNeeded(); setBadge('Watch Party: click to pair'); return; }
    if (!video) { setBadge('Watch Party: paired — start a video'); return; }
    if (code !== current) { current = code; connect(p); }
  }
  function disconnectIfNeeded() { if (socket) disconnect(); current = null; }

  tick();
  setInterval(tick, 2000);
})();
