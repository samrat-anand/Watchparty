import { h, colorFor, initials } from '../lib/dom.js';
import { icons } from '../lib/icons.js';
import { getPrefs, setPref } from '../lib/storage.js';

/**
 * Renders participant tiles and moves them between a responsive grid and a draggable floating dock.
 * Tiles are persistent DOM nodes keyed by pid so <video> elements keep their streams across updates.
 */
export class Webcams {
  tiles = new Map(); // pid -> {el, video, avatar, nameEl, badges, stream}
  participants = [];
  layout = getPrefs().layout === 'float' ? 'float' : 'grid';
  #forceFloat = false;
  #controls = new Set();

  /**
   * @param {{gridEl: HTMLElement, floatLayer: HTMLElement, local: import('../services/media.js').LocalMedia,
   *          myPid: string, onToggleCam: () => void, onToggleMic: () => void, onSelect?: (pid:string)=>void}} o
   */
  constructor(o) {
    Object.assign(this, o);
    this.dock = h('div', { class: 'dock' },
      h('div', { class: 'dock-handle', title: 'Drag to move', 'aria-label': 'Drag webcam dock' }, h('i'), h('i'), h('i')),
      this.dockBody = h('div', { class: 'dock-body' }));
    this.floatLayer.append(this.dock);
    this.#enableDrag();
    this.local.addEventListener('change', () => this.#refreshLocal());
    this.#applyLayout();
  }

  // -------------------------------------------------------------- controls
  /** Build a set of mic / cam / layout buttons. Can be called multiple times (e.g. fullscreen bar). */
  createControls({ withLayout = true } = {}) {
    const mic = h('button', { class: 'icon-btn', onclick: () => this.onToggleMic() });
    const cam = h('button', { class: 'icon-btn', onclick: () => this.onToggleCam() });
    const lay = withLayout ? h('button', { class: 'icon-btn', onclick: () => this.toggleLayout() }) : null;
    const wrap = h('div', { class: 'call-controls' }, mic, cam, lay);
    const entry = { mic, cam, lay };
    this.#controls.add(entry);
    this.#refreshControls();
    return wrap;
  }

  #refreshControls() {
    const micOn = this.local.micOn;
    const camOn = this.local.camOn;
    for (const { mic, cam, lay } of this.#controls) {
      mic.innerHTML = micOn ? icons.mic : icons.micOff;
      mic.classList.toggle('off', !micOn);
      mic.title = mic.ariaLabel = micOn ? 'Mute microphone' : 'Unmute microphone';
      cam.innerHTML = camOn ? icons.cam : icons.camOff;
      cam.classList.toggle('off', !camOn);
      cam.title = cam.ariaLabel = camOn ? 'Turn camera off' : 'Turn camera on';
      if (lay) {
        lay.innerHTML = this.layout === 'grid' ? icons.float : icons.grid;
        lay.title = lay.ariaLabel = this.layout === 'grid' ? 'Switch to floating webcams' : 'Switch to grid webcams';
        lay.classList.toggle('active', this.layout === 'float');
      }
    }
  }

  // ---------------------------------------------------------------- layout
  toggleLayout() {
    this.layout = this.layout === 'grid' ? 'float' : 'grid';
    setPref('layout', this.layout);
    this.#applyLayout();
  }

  setFullscreen(fs) {
    this.#forceFloat = fs;
    this.#applyLayout();
  }

  #applyLayout() {
    const float = this.layout === 'float' || this.#forceFloat;
    const target = float ? this.dockBody : this.gridEl;
    for (const t of this.tiles.values()) if (t.el.parentElement !== target) this.#move(t, target);
    this.dock.hidden = !float || this.tiles.size === 0;
    this.gridEl.parentElement.classList.toggle('cams-hidden', float);
    this.floatLayer.classList.toggle('float-on', float);
    this.#refreshControls();
    if (float) this.#clampDock();
  }

  #move(t, target) {
    target.append(t.el);
    t.video.play?.().catch(() => {}); // moving a <video> can pause it
  }

  // ------------------------------------------------------------------ data
  update(participants, hostPid) {
    this.participants = participants;
    this.hostPid = hostPid;
    const ids = new Set(participants.map((p) => p.pid));
    for (const [pid, t] of this.tiles) {
      if (!ids.has(pid)) { t.el.remove(); this.tiles.delete(pid); }
    }
    const target = this.layout === 'float' || this.#forceFloat ? this.dockBody : this.gridEl;
    // local first, then join order
    const ordered = [...participants].sort((a, b) => (b.pid === this.myPid) - (a.pid === this.myPid));
    for (const p of ordered) {
      let t = this.tiles.get(p.pid);
      if (!t) {
        t = this.#createTile(p);
        this.tiles.set(p.pid, t);
        if (p.pid === this.myPid) this.#attach(t, this.local.stream);
      }
      this.#paint(t, p);
      target.append(t.el); // re-append keeps order
    }
    this.dock.hidden = !(this.layout === 'float' || this.#forceFloat) || this.tiles.size === 0;
    this.gridEl.dataset.count = participants.length;
    this.dockBody.dataset.count = participants.length;
    this.#refreshLocal();
  }

  #createTile(p) {
    const local = p.pid === this.myPid;
    const video = h('video', { autoplay: '', playsinline: '' });
    video.muted = local; // never play our own mic back
    const avatar = h('div', { class: 'avatar', style: `--c:${colorFor(p.pid)}` }, h('span', {}, initials(p.name)));
    const nameEl = h('span', { class: 'tname' });
    const badges = h('span', { class: 'tbadges' });
    const el = h('div', { class: `tile${local ? ' local' : ''}`, dataset: { pid: p.pid } },
      video, avatar, h('div', { class: 'tile-foot' }, nameEl, badges));
    return { el, video, avatar, nameEl, badges, stream: null };
  }

  #paint(t, p) {
    const local = p.pid === this.myPid;
    const cam = local ? this.local.camOn : p.cam;
    t.nameEl.textContent = local ? `${p.name} (you)` : p.name;
    t.avatar.firstChild.textContent = initials(p.name);
    t.avatar.style.setProperty('--c', colorFor(p.pid));
    t.el.classList.toggle('cam-on', !!cam);
    t.el.classList.toggle('offline', !p.connected);
    t.badges.replaceChildren(...[
      p.host ? h('span', { class: 'tb host', title: 'Host', html: icons.crown }) : null,
      p.companion ? h('span', { class: 'tb net', title: 'Net11 tab synced', html: icons.link }) : null,
      !(local ? this.local.micOn : p.mic) ? h('span', { class: 'tb muted', title: 'Muted', html: icons.micOff }) : null,
      p.buffering ? h('span', { class: 'tb buf', title: 'Buffering', html: icons.wifi }) : null,
    ].filter(Boolean));
  }

  #refreshLocal() {
    const me = this.participants.find((p) => p.pid === this.myPid);
    const t = this.tiles.get(this.myPid);
    if (me && t) this.#paint(t, me);
    this.#refreshControls();
  }

  #attach(t, stream) {
    if (t.stream === stream && t.video.srcObject === stream) return;
    t.stream = stream;
    t.video.srcObject = stream;
    t.video.play?.().catch(() => this.#retryOnGesture());
  }

  setStream(pid, stream) {
    const t = this.tiles.get(pid);
    if (t) this.#attach(t, stream);
    else (this.pendingStreams ??= new Map()).set(pid, stream);
  }

  flushPending() {
    for (const [pid, s] of this.pendingStreams ?? []) if (this.tiles.has(pid)) { this.setStream(pid, s); this.pendingStreams.delete(pid); }
  }

  setSpeaking(pid, on) {
    this.tiles.get(pid)?.el.classList.toggle('speaking', on);
  }

  #retryOnGesture() {
    if (this.#retrying) return;
    this.#retrying = true;
    document.addEventListener('pointerdown', () => {
      this.#retrying = false;
      for (const t of this.tiles.values()) t.video.play?.().catch(() => {});
    }, { once: true });
  }
  #retrying = false;

  // -------------------------------------------------------------- dragging
  #enableDrag() {
    const handle = this.dock.querySelector('.dock-handle');
    let start = null;
    handle.addEventListener('pointerdown', (e) => {
      const r = this.dock.getBoundingClientRect();
      const lr = this.floatLayer.getBoundingClientRect();
      start = { x: e.clientX, y: e.clientY, left: r.left - lr.left, top: r.top - lr.top };
      handle.setPointerCapture(e.pointerId);
      this.dock.classList.add('dragging');
    });
    handle.addEventListener('pointermove', (e) => {
      if (!start) return;
      this.#placeDock(start.left + e.clientX - start.x, start.top + e.clientY - start.y);
    });
    const end = () => { start = null; this.dock.classList.remove('dragging'); };
    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', end);
    window.addEventListener('resize', () => this.#clampDock());
  }

  #placeDock(left, top) {
    const lr = this.floatLayer.getBoundingClientRect();
    const r = this.dock.getBoundingClientRect();
    const x = Math.min(Math.max(0, left), Math.max(0, lr.width - r.width));
    const y = Math.min(Math.max(0, top), Math.max(0, lr.height - r.height));
    this.dock.style.left = `${x}px`;
    this.dock.style.top = `${y}px`;
    this.dock.style.right = 'auto';
  }

  #clampDock() {
    if (this.dock.style.left) this.#placeDock(parseFloat(this.dock.style.left), parseFloat(this.dock.style.top));
  }
}
