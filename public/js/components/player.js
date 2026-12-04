import { h, formatTime } from '../lib/dom.js';
import { icons } from '../lib/icons.js';
import { Net11Panel } from './net11Panel.js';

let hlsLoader = null;
function loadHls() {
  hlsLoader ??= new Promise((resolve, reject) => {
    if (window.Hls) return resolve(window.Hls);
    const s = document.createElement('script');
    s.src = '/vendor/hls.js';
    s.onload = () => resolve(window.Hls);
    s.onerror = () => reject(new Error('Could not load HLS support'));
    document.head.append(s);
  });
  return hlsLoader;
}

export const sameSource = (a, b) => (!a && !b) || (a && b && a.type === b.type && a.url === b.url && a.title === b.title);

/**
 * The stage: <video> element, custom controls, overlays and the Net11 companion panel.
 * It knows nothing about the network — SyncController drives it and listens to its <video>.
 */
export class Player {
  source = null;
  canControl = false;
  #hls = null;
  #objectUrl = null;
  #idleTimer = null;

  /**
   * @param {HTMLElement} root  .stage element
   * @param {{onDenied: () => void, onPickSource: () => void, onPickFile: (title:string) => void, net11: object}} opts
   */
  constructor(root, opts) {
    this.root = root;
    this.opts = opts;
    this.#build();
  }

  #build() {
    const o = this.opts;
    this.video = h('video', { class: 'video', playsinline: '', preload: 'auto' });
    this.net11 = new Net11Panel(o.net11);

    this.emptyEl = h('div', { class: 'overlay empty' },
      h('div', { class: 'empty-icon', html: icons.film }),
      h('h3', {}, 'Nothing playing yet'),
      this.emptyText = h('p', {}, 'Waiting for the host to pick something to watch.'),
      h('div', { class: 'empty-actions' },
        this.emptyStreamBtn = h('button', { class: 'btn btn-primary', onclick: () => o.onShareStream?.() }, 'Stream a Tab / Screen'),
        this.emptyBtn = h('button', { class: 'btn', onclick: () => o.onPickSource() }, 'Load video / file')));

    this.fileGate = h('div', { class: 'overlay', hidden: true },
      h('div', { class: 'empty-icon', html: icons.upload }),
      h('h3', {}, 'Open the same local file'),
      this.fileGateText = h('p', {}),
      h('button', { class: 'btn btn-primary', onclick: () => o.onPickFile(this.source?.title) }, 'Choose file'));

    this.spinner = h('div', { class: 'spinner', hidden: true, 'aria-label': 'Buffering' });
    this.autoplayGate = h('button', { class: 'overlay gate', hidden: true }, h('span', { class: 'gate-btn', html: icons.play }), h('span', {}, 'Click to join playback'));
    this.errorEl = h('div', { class: 'overlay err', hidden: true });
    this.statusPill = h('div', { class: 'status-pill' }, this.statusDot = h('i'), this.statusText = h('span', {}, 'Idle'));
    this.floatLayer = h('div', { class: 'float-layer' });

    // ---- controls
    this.playBtn = h('button', { class: 'icon-btn ghost ctl-media ctl-play', title: 'Play / pause (space)', 'aria-label': 'Play or pause', html: icons.play, onclick: () => this.toggle() });
    this.timeEl = h('span', { class: 'time' }, '0:00');
    this.seek = h('input', { class: 'seek', type: 'range', min: 0, max: 1000, value: 0, step: 1, 'aria-label': 'Seek' });
    this.durEl = h('span', { class: 'time' }, '0:00');
    this.muteBtn = h('button', { class: 'icon-btn ghost ctl-media', title: 'Mute (this device only)', 'aria-label': 'Mute', html: icons.volume, onclick: () => { this.video.muted = !this.video.muted; this.#refreshVolume(); } });
    this.vol = h('input', { class: 'vol ctl-media', type: 'range', min: 0, max: 1, step: 0.02, value: 1, 'aria-label': 'Volume' });
    this.resyncBtn = h('button', { class: 'icon-btn ghost', title: 'Resync with the room', 'aria-label': 'Resync', html: icons.refresh, onclick: () => this.onResync?.() });
    this.stopShareBtn = h('button', { class: 'btn btn-sm btn-danger', hidden: true, onclick: () => o.onStopStream?.() }, 'Stop sharing');
    this.fsBtn = h('button', { class: 'icon-btn ghost', title: 'Fullscreen (f)', 'aria-label': 'Fullscreen', html: icons.fullscreen, onclick: () => this.toggleFullscreen() });
    this.callSlot = h('div', { class: 'call-slot' });
    this.controls = h('div', { class: 'controls' },
      h('div', { class: 'seek-row' }, this.timeEl, this.seek, this.durEl),
      h('div', { class: 'ctl-row' },
        this.playBtn, this.muteBtn, this.vol,
        h('div', { class: 'spacer' }),
        this.stopShareBtn, this.callSlot, this.resyncBtn, this.fsBtn));

    this.root.append(
      h('div', { class: 'stage-inner' }, this.video, this.net11.el, this.emptyEl, this.fileGate, this.spinner, this.autoplayGate, this.errorEl, this.statusPill),
      this.floatLayer, this.controls);

    // ---- events
    this.video.addEventListener('click', () => this.toggle());
    this.video.addEventListener('dblclick', () => this.toggleFullscreen());
    this.video.addEventListener('play', () => this.#refresh());
    this.video.addEventListener('pause', () => this.#refresh());
    this.video.addEventListener('timeupdate', () => this.#refresh());
    this.video.addEventListener('loadedmetadata', () => this.#refresh());
    this.video.addEventListener('durationchange', () => this.#refresh());
    this.video.addEventListener('volumechange', () => this.#refreshVolume());
    this.video.addEventListener('waiting', () => this.#setBuffering(true));
    this.video.addEventListener('seeking', () => this.#setBuffering(true));
    this.video.addEventListener('playing', () => this.#setBuffering(false));
    this.video.addEventListener('canplay', () => this.#setBuffering(false));
    this.video.addEventListener('seeked', () => this.#setBuffering(false));
    this.video.addEventListener('error', () => this.#showError());

    this.seek.addEventListener('input', () => {
      this.#seeking = true;
      this.timeEl.textContent = formatTime((this.seek.value / 1000) * (this.video.duration || 0));
    });
    this.seek.addEventListener('change', () => {
      this.#seeking = false;
      if (!this.canControl) return this.opts.onDenied();
      if (this.video.duration) this.video.currentTime = (this.seek.value / 1000) * this.video.duration;
    });
    this.vol.addEventListener('input', () => { this.video.volume = Number(this.vol.value); this.video.muted = false; });
    this.autoplayGate.addEventListener('click', () => {
      this.autoplayGate.hidden = true;
      this.onGateClick?.();
    });

    document.addEventListener('fullscreenchange', () => {
      const fs = document.fullscreenElement === this.root;
      if (fs || !this.root.classList.contains('fs-fallback')) this.#applyFullscreenUi(fs, false);
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && this.root.classList.contains('fs-fallback')) this.#applyFullscreenUi(false, false);
    });
    const wake = () => {
      this.root.classList.remove('idle');
      clearTimeout(this.#idleTimer);
      this.#idleTimer = setTimeout(() => this.root.classList.add('idle'), 2800);
    };
    this.root.addEventListener('pointermove', wake);
    this.root.addEventListener('pointerdown', wake);

    setInterval(() => this.#refresh(), 500);
    this.#refreshVolume();
    this.setSource(null);
  }

  #seeking = false;
  #buffering = false;
  #sharerMuted = false;

  // ------------------------------------------------------------- public API
  get hasVideo() {
    return !!this.source && this.source.type !== 'net11' && this.video.readyState >= 1;
  }
  get isBuffering() { return this.#buffering; }

  setCanControl(v) {
    this.canControl = v;
    this.seek.disabled = !v;
    this.root.classList.toggle('readonly', !v);
    this.emptyBtn.hidden = !v;
    this.emptyStreamBtn.hidden = !v;
    this.emptyText.textContent = v ? 'Stream a Net11/browser tab right here, or load a video link / local file.' : 'Waiting for the host to pick something to watch.';
    this.net11.setCanControl(v);
  }

  toggle() {
    if (!this.source || this.source.type === 'net11' || this.source.type === 'stream') return;
    if (!this.canControl) return this.opts.onDenied();
    if (this.video.paused) this.video.play().catch(() => {});
    else this.video.pause();
  }

  #applyFullscreenUi(fs, fallback) {
    this.root.classList.toggle('is-fullscreen', fs);
    this.root.classList.toggle('fs-fallback', fs && fallback);
    document.body.classList.toggle('fs-lock', fs && fallback);
    this.fsBtn.innerHTML = fs ? icons.exitFullscreen : icons.fullscreen;
    this.fsBtn.title = fs ? 'Exit fullscreen (f)' : 'Fullscreen (f)';
    this.fsBtn.setAttribute('aria-label', fs ? 'Exit fullscreen' : 'Fullscreen');
    this.onFullscreenChange?.(fs);
  }

  async toggleFullscreen() {
    if (document.fullscreenElement === this.root) return document.exitFullscreen();
    if (this.root.classList.contains('fs-fallback')) return this.#applyFullscreenUi(false, false);
    const req = this.root.requestFullscreen ?? this.root.webkitRequestFullscreen;
    if (!req || document.fullscreenEnabled === false) return this.#applyFullscreenUi(true, true);
    try {
      await Promise.race([
        Promise.resolve(req.call(this.root)),
        new Promise((r) => setTimeout(r, 200)),
      ]);
      if (document.fullscreenElement !== this.root) this.#applyFullscreenUi(true, true);
    } catch {
      this.#applyFullscreenUi(true, true);
    }
  }

  showAutoplayGate(show) { this.autoplayGate.hidden = !show; }

  setStatus(text, tone = 'idle') {
    this.statusText.textContent = text;
    this.statusPill.dataset.tone = tone;
  }

  async setSource(source, { file, stream, isSharer = false } = {}) {
    this.source = source;
    this.#teardown();
    this.errorEl.hidden = true;
    this.fileGate.hidden = true;
    this.autoplayGate.hidden = true;
    const none = !source;
    const net = source?.type === 'net11';
    const isStream = source?.type === 'stream';
    this.video.hidden = none || net;
    this.emptyEl.hidden = !none;
    this.net11.el.hidden = !net;
    this.controls.classList.toggle('no-media', none || net);
    this.controls.classList.toggle('live-stream', isStream);
    this.stopShareBtn.hidden = !(isStream && isSharer);
    if (net) this.net11.setSource(source);
    if (!source || net) return this.#refresh();

    if (isStream) {
      if (stream) this.attachLiveStream(stream, { isSharer });
      else this.spinner.hidden = false;
      return;
    }

    if (source.type === 'file') {
      if (!file) {
        this.fileGateText.textContent = `The host is playing “${source.title}”. Everyone picks the same file from their own device.`;
        this.fileGate.hidden = false;
        this.video.hidden = true;
        return;
      }
      this.#objectUrl = URL.createObjectURL(file);
      this.video.src = this.#objectUrl;
      return;
    }
    if (source.type === 'hls') {
      if (this.video.canPlayType('application/vnd.apple.mpegurl')) {
        this.video.src = source.url;
      } else {
        try {
          const Hls = await loadHls();
          if (this.source !== source) return;
          if (!Hls.isSupported()) throw new Error('HLS is not supported in this browser');
          this.#hls = new Hls({ enableWorker: true, lowLatencyMode: false });
          this.#hls.on(Hls.Events.ERROR, (_e, d) => {
            if (!d.fatal) return;
            if (d.type === Hls.ErrorTypes.NETWORK_ERROR) this.#hls.startLoad();
            else if (d.type === Hls.ErrorTypes.MEDIA_ERROR) this.#hls.recoverMediaError();
            else this.#showError('Stream failed to load');
          });
          this.#hls.loadSource(source.url);
          this.#hls.attachMedia(this.video);
        } catch (e) {
          this.#showError(e.message);
        }
      }
      return;
    }
    this.video.src = source.url;
  }

  attachLiveStream(stream, { isSharer = false } = {}) {
    if (this.source?.type !== 'stream') return;
    this.video.hidden = false;
    this.errorEl.hidden = true;
    this.spinner.hidden = true;
    this.stopShareBtn.hidden = !isSharer;
    this.#sharerMuted = !!isSharer;
    this.video.muted = !!isSharer;
    if (this.video.srcObject !== stream) this.video.srcObject = stream;
    this.#refreshVolume();
    this.video.play().then(() => {
      this.showAutoplayGate(false);
    }).catch((e) => {
      if (e?.name === 'NotAllowedError') this.showAutoplayGate(true);
    });
  }

  /** Called by SyncController when the connection to the media stalls for good. */
  retry() {
    if (!this.source || this.source.type === 'net11' || this.source.type === 'file' || this.source.type === 'stream') return;
    const t = this.video.currentTime;
    this.errorEl.hidden = true;
    if (this.#hls) { this.#hls.startLoad(); return; }
    this.video.load();
    this.video.addEventListener('loadedmetadata', () => { this.video.currentTime = t; }, { once: true });
  }

  #teardown() {
    if (this.#hls) { this.#hls.destroy(); this.#hls = null; }
    if (this.#objectUrl) { URL.revokeObjectURL(this.#objectUrl); this.#objectUrl = null; }
    this.video.pause();
    if (this.video.srcObject) this.video.srcObject = null;
    if (this.#sharerMuted) {
      this.#sharerMuted = false;
      this.video.muted = false;
      this.#refreshVolume();
    }
    this.stopShareBtn.hidden = true;
    this.controls.classList.remove('live-stream');
    this.video.removeAttribute('src');
    this.video.load();
    this.#setBuffering(false);
  }

  // --------------------------------------------------------------- internals
  #setBuffering(b) {
    if (b && (!this.source || this.source.type === 'net11' || this.source.type === 'stream' || this.video.readyState >= 3 && !this.video.seeking)) b = false;
    if (this.#buffering === b) return;
    this.#buffering = b;
    this.spinner.hidden = !b;
    this.onBuffering?.(b);
  }

  #showError(msg) {
    if (!this.source || this.source.type === 'net11' || this.source.type === 'stream') return;
    const code = this.video.error?.code;
    this.errorEl.replaceChildren(
      h('h3', {}, 'Can’t play this video'),
      h('p', {}, msg || (code === 4 ? 'The format isn’t supported or the link can’t be played by a browser (it may block cross-site playback).' : 'A network or decoding error occurred.')),
      h('button', { class: 'btn', onclick: () => this.retry() }, 'Retry'));
    this.errorEl.hidden = false;
    this.#setBuffering(false);
  }

  #refresh() {
    const v = this.video;
    const playing = !v.paused && !v.ended;
    this.playBtn.innerHTML = playing ? icons.pause : icons.play;
    if (!this.#seeking) {
      const d = v.duration;
      this.timeEl.textContent = formatTime(v.currentTime);
      this.durEl.textContent = Number.isFinite(d) ? formatTime(d) : '--:--';
      const ratio = Number.isFinite(d) && d > 0 ? v.currentTime / d : 0;
      this.seek.value = Math.round(ratio * 1000);
      this.seek.style.setProperty('--p', `${ratio * 100}%`);
    }
  }

  #refreshVolume() {
    const m = this.video.muted || this.video.volume === 0;
    this.muteBtn.innerHTML = m ? icons.volumeOff : icons.volume;
    this.vol.value = this.video.muted ? 0 : this.video.volume;
  }
}

