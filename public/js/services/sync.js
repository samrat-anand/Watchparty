import { sameSource } from '../components/player.js';

const HARD_SEEK = 1.2; // seconds of drift tolerated while playing before jumping
const SOFT_MIN = 0.12; // below this we leave playbackRate alone
const clamp = (n, a, b) => Math.min(b, Math.max(a, n));

/**
 * Keeps the local <video> in step with the server's authoritative playback state, and turns local
 * play/pause/seek into room events when this user is allowed to control playback.
 *
 * The server stores {position, playing, updatedAt, rate}. Everyone computes the live position as
 *   position + (serverNow − updatedAt) × rate
 * using a clock offset measured against the server, so network delay doesn't accumulate.
 */
export class SyncController {
  state = null;
  connected = true;
  #expect = { play: 0, pause: 0, seek: [] };
  #blocked = false;
  #notice = null; // {text, until}
  #pendingFile = null;
  #pendingStream = null;
  #loopTimer = null;

  constructor({ socket, clock, player, net11Panel, getMe, nameOf, othersBuffering, getLiveStream, onStreamSource, onRequestStream }) {
    Object.assign(this, { socket, clock, player, net11Panel, getMe, nameOf, othersBuffering, getLiveStream, onStreamSource, onRequestStream });
    const v = player.video;

    v.addEventListener('play', () => this.#onNative('play'));
    v.addEventListener('pause', () => this.#onNative('pause'));
    v.addEventListener('seeked', () => this.#onNative('seek'));
    v.addEventListener('loadedmetadata', () => this.#enforce(true));
    v.addEventListener('canplay', () => this.#enforce(false));

    player.onBuffering = (b) => {
      this.socket.emit('playback:buffering', b);
      this.updateStatus();
    };
    player.onGateClick = () => {
      if (this.state?.source?.type === 'stream') {
        this.player.video.play().catch(() => {});
        return;
      }
      this.#enforce(true);
    };
    player.onResync = () => this.resync();
    net11Panel.setPositionGetter(() => this.expected());

    this.#loopTimer = setInterval(() => this.#loop(), 1000);
  }

  destroy() { clearInterval(this.#loopTimer); }

  // ------------------------------------------------------------ helpers
  expected() {
    const s = this.state;
    if (!s) return 0;
    let p = s.position;
    if (s.playing) p += ((this.clock.now() - s.updatedAt) / 1000) * s.rate;
    return Math.max(0, p);
  }

  #expectEvent(kind) {
    const until = performance.now() + 2000;
    if (kind === 'seek') this.#expect.seek.push(until);
    else this.#expect[kind] = until;
  }
  #consume(kind) {
    const now = performance.now();
    if (kind === 'seek') {
      this.#expect.seek = this.#expect.seek.filter((t) => t > now);
      return this.#expect.seek.shift() !== undefined;
    }
    const ok = this.#expect[kind] > now;
    this.#expect[kind] = 0;
    return ok;
  }

  #seekTo(t) {
    const v = this.player.video;
    const d = v.duration;
    if (Number.isFinite(d)) t = clamp(t, 0, d);
    this.#expectEvent('seek');
    v.currentTime = t;
  }

  // ---------------------------------------------- local → room (controllers)
  #onNative(kind) {
    if (this.#consume(kind)) return; // we caused this ourselves
    const v = this.player.video;
    if (!this.state?.source || this.state.source.type === 'net11' || this.state.source.type === 'stream') return;
    if (!this.getMe().canControl) {
      // Not allowed: undo (e.g. keyboard media keys, or a stray click).
      setTimeout(() => this.#enforce(true), 120);
      return;
    }
    if (kind === 'seek' && v.readyState < 1) return;
    this.send(kind, { position: v.currentTime });
  }

  /** Send a playback action to the room. */
  send(action, payload = {}) {
    this.socket.emit('playback:action', { action, ...payload }, (res) => {
      if (res && !res.ok && res.state) {
        this.applyState(res.state, { force: true });
        if (res.error === 'not_allowed') this.player.opts.onDenied();
      }
    });
  }

  // ----------------------------------------------------- room → local
  /** Host picked a local file: remember it so the echoed state doesn't wipe it. */
  rememberFile(title, file) { this.#pendingFile = { title, file }; }
  rememberStream(stream) { this.#pendingStream = stream; }

  async chooseFile(file) {
    const src = this.state?.source;
    if (!src || src.type !== 'file') return;
    this.#pendingFile = { title: src.title, file };
    await this.player.setSource(src, { file });
    this.#enforce(true);
  }

  async applyState(state, { force = false } = {}) {
    this.state = state;
    const own = state.by && state.by === this.getMe().pid;
    const srcChanged = !sameSource(this.player.source, state.source);
    const isStream = state.source?.type === 'stream';

    if (srcChanged) {
      const file = this.#pendingFile && this.#pendingFile.title === state.source?.title ? this.#pendingFile.file : undefined;
      const stream = isStream && own ? this.#pendingStream : undefined;
      await this.player.setSource(state.source, { file, stream, isSharer: isStream && own });
      this.onStreamSource?.(state);
    }
    this.net11Panel.update(state);

    // Friendly cue for what just happened (not for our own actions).
    if (!own && !force && state.by && ['play', 'pause', 'seek'].includes(state.reason)) {
      const who = this.nameOf(state.by) ?? 'Someone';
      const t = this.#fmt(state.position);
      const text = { play: `${who} pressed play`, pause: `${who} paused at ${t}`, seek: `${who} jumped to ${t}` }[state.reason];
      this.#notice = { text, until: performance.now() + 3500 };
    }
    this.updateStatus();

    if (!state.source || state.source.type === 'net11' || isStream) return;
    if (own && !srcChanged && !force) return; // already applied locally
    this.#enforce(force || srcChanged || state.reason === 'seek' || state.reason === 'source');
  }

  #fmt(sec) {
    const s = Math.floor(sec % 60), m = Math.floor((sec / 60) % 60), h = Math.floor(sec / 3600);
    return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
  }

  /** Drive the <video> toward the shared state. */
  #enforce(hard) {
    const s = this.state;
    const p = this.player;
    const v = p.video;
    if (!s?.source || s.source.type === 'net11' || s.source.type === 'stream' || p.video.hidden) return;
    if (v.readyState < 1) return; // loadedmetadata will call us again

    const target = this.expected();
    const drift = v.currentTime - target;
    const tol = s.playing ? (hard ? 0.25 : HARD_SEEK) : 0.3;
    const dur = v.duration;
    const atEnd = Number.isFinite(dur) && target >= dur - 0.25;

    if (Math.abs(drift) > tol) this.#seekTo(target);
    if (Math.abs(v.playbackRate - s.rate) > 0.001 && (hard || Math.abs(drift) <= SOFT_MIN)) v.playbackRate = s.rate;

    if (s.playing && !atEnd) {
      if (v.paused) {
        this.#expectEvent('play');
        v.play().then(() => {
          this.#blocked = false;
          p.showAutoplayGate(false);
        }).catch((e) => {
          this.#consume('play');
          if (e?.name === 'NotAllowedError') {
            this.#blocked = true;
            p.showAutoplayGate(true);
          }
        });
      }
    } else if (!v.paused) {
      this.#expectEvent('pause');
      v.pause();
    }
  }

  /** 1 Hz loop: gentle drift correction + safety net. */
  #loop() {
    this.updateStatus();
    const s = this.state;
    const v = this.player.video;
    if (!s?.source || s.source.type === 'net11' || s.source.type === 'stream' || v.hidden || v.readyState < 1) return;
    if (!s.playing || v.seeking || this.player.isBuffering || this.#blocked) {
      if (!s.playing && !v.paused) this.#enforce(true);
      return;
    }
    const drift = v.currentTime - this.expected();
    if (Math.abs(drift) > HARD_SEEK) {
      this.#seekTo(this.expected());
    } else if (Math.abs(drift) > SOFT_MIN) {
      // Nudge speed ±8% max so the picture never visibly jumps.
      v.playbackRate = clamp(s.rate * (1 - drift * 0.5), s.rate * 0.92, s.rate * 1.08);
    } else if (v.playbackRate !== s.rate) {
      v.playbackRate = s.rate;
    }
    if (v.paused && !v.ended) this.#enforce(false);
  }

  /** Ask the server for fresh state and snap to it. */
  async resync() {
    if (this.state?.source?.type === 'stream') {
      this.onRequestStream?.(this.state.by);
      return;
    }
    await this.clock.sync(this.socket, 3);
    this.socket.emit('playback:sync', ({ state } = {}) => state && this.applyState(state, { force: true }));
  }

  // --------------------------------------------------------------- status
  updateStatus() {
    const p = this.player;
    const s = this.state;
    if (!this.connected) return p.setStatus('Reconnecting…', 'warn');
    if (!s?.source) return p.setStatus('Waiting for a video', 'idle');
    if (s.source.type === 'stream') {
      if (s.by === this.getMe().pid) {
        const live = this.getLiveStream?.();
        const hasAudio = !!live?.getAudioTracks().length;
        return p.setStatus(hasAudio ? 'Streaming tab · live' : 'Streaming video only (no tab audio)', hasAudio ? 'ok' : 'warn');
      }
      const who = this.nameOf(s.by) ?? 'Host';
      return p.setStatus(this.player.video.srcObject ? `Watching ${who}’s tab · live` : `Connecting to ${who}’s stream…`, this.player.video.srcObject ? 'ok' : 'warn');
    }
    if (this.#notice && this.#notice.until > performance.now()) return p.setStatus(this.#notice.text, 'ok');
    if (p.isBuffering) return p.setStatus('Buffering…', 'warn');
    const others = this.othersBuffering();
    if (others.length) return p.setStatus(`${others.slice(0, 2).join(', ')}${others.length > 2 ? ` +${others.length - 2}` : ''} buffering…`, 'warn');
    const net = s.source.type === 'net11' ? ' on Net11' : '';
    p.setStatus(s.playing ? `Playing${net} · in sync` : `Paused${net}`, s.playing ? 'ok' : 'idle');
  }
}
