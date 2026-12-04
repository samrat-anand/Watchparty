import { h, copyText, toast, formatTime } from '../lib/dom.js';
import { icons } from '../lib/icons.js';

/**
 * Shown instead of the <video> when the room source is Net11.
 *
 * net11.cc sits behind a Cloudflare challenge and can't be embedded or proxied, so each viewer opens
 * Net11 in their own tab and a companion userscript syncs that tab's <video> through the room.
 * This panel shows the shared state, pairing info, and (for people who may control) play/pause/jump buttons.
 */
export class Net11Panel {
  state = null;
  canControl = false;
  #revealed = false;

  /** @param {{getPairing: () => string, onAction: (action: string, payload?: object) => void, getCompanionCount: () => number}} opts */
  constructor(opts) {
    this.opts = opts;
    const jump = h('input', { class: 'input', placeholder: 'mm:ss', size: 6, 'aria-label': 'Jump to time', style: 'width:90px' });
    this.jump = jump;

    this.titleEl = h('h3', {}, 'Watching on Net11');
    this.link = h('a', { class: 'btn btn-primary', target: '_blank', rel: 'noopener noreferrer', href: 'https://net11.cc/home' }, h('span', { html: icons.external }), 'Open Net11');
    this.stateEl = h('div', { class: 'n11-state' });
    this.timeEl = h('div', { class: 'n11-time' }, '0:00');
    this.pairEl = h('div', { class: 'n11-pair' });
    this.codeEl = h('code', {}, '••••••••');
    this.revealBtn = h('button', {
      class: 'btn btn-sm',
      type: 'button',
      onclick: () => {
        this.#revealed = !this.#revealed;
        this.revealBtn.textContent = this.#revealed ? 'Hide' : 'Show';
        this.#renderCode();
      },
    }, 'Show');

    this.streamHereBtn = h('button', { class: 'btn btn-primary', type: 'button', onclick: () => opts.onStreamHere?.() }, 'Stream Net11 tab here instead');
    this.hostBtns = h('div', { class: 'n11-actions' },
      this.streamHereBtn,
      h('button', { class: 'btn', onclick: () => opts.onAction('play') }, h('span', { html: icons.play }), 'Play all'),
      h('button', { class: 'btn', onclick: () => opts.onAction('pause') }, h('span', { html: icons.pause }), 'Pause all'),
      h('form', {
        class: 'n11-jump',
        onsubmit: (e) => {
          e.preventDefault();
          const t = parseTime(jump.value);
          if (t == null) return toast('Use mm:ss or hh:mm:ss', 'error');
          opts.onAction('seek', { position: t });
          jump.value = '';
        },
      }, jump, h('button', { class: 'btn', type: 'submit' }, 'Jump all')));

    this.el = h('div', { class: 'overlay net11', hidden: true },
      h('div', { class: 'n11-card glass' },
        h('span', { class: 'badge' }, 'Net11 sync'),
        this.titleEl,
        h('div', { class: 'n11-status' }, this.stateEl, this.timeEl),
        this.hostBtns,
        h('ol', { class: 'n11-steps' },
          h('li', {}, h('b', {}, 'Open Net11 '), 'in your own tab and start the same title. ', this.link),
          h('li', {}, h('b', {}, 'Install the companion '), 'userscript once (Tampermonkey / Violentmonkey). ',
            h('a', { href: '/companion/net11-watch-party.user.js', target: '_blank', rel: 'noopener' }, 'Get script')),
          h('li', {}, h('b', {}, 'Paste your pairing code '), 'into the small panel the script adds on Net11.',
            h('div', { class: 'n11-code' }, this.codeEl,
              this.revealBtn,
              h('button', { class: 'btn btn-sm', type: 'button', onclick: async () => { await copyText(opts.getPairing()); toast('Pairing code copied', 'success'); } }, 'Copy code'))),
        ),
        this.pairEl,
        h('p', { class: 'hint' }, 'Net11 is behind a Cloudflare browser check, so it can’t be embedded here. Your tabs sync through this room instead; the video itself never passes through our server.')));

    setInterval(() => this.#tick(), 500);
  }

  setCanControl(v) {
    this.canControl = v;
    this.hostBtns.hidden = !v;
  }

  setSource(source) {
    this.titleEl.textContent = source.title && source.title !== source.url ? source.title : 'Watching on Net11';
    this.link.href = source.url || 'https://net11.cc/home';
  }

  update(state, expectedPosition) {
    this.state = state;
    this.#tick(expectedPosition);
  }

  /** Provide a getter so the clock keeps ticking between server updates. */
  setPositionGetter(fn) { this.getPosition = fn; }

  #tick() {
    if (!this.state || this.el.hidden) return;
    const pos = this.getPosition?.() ?? this.state.position;
    this.timeEl.textContent = formatTime(pos);
    this.stateEl.textContent = this.state.playing ? '▶ Playing' : '⏸ Paused';
    this.stateEl.dataset.playing = this.state.playing ? '1' : '0';
    const n = this.opts.getCompanionCount();
    this.pairEl.textContent = n > 0 ? `${n} Net11 tab${n > 1 ? 's' : ''} connected to this room` : 'No Net11 tab connected yet — followers can also just press play when you do.';
    this.pairEl.className = `n11-pair ${n > 0 ? 'ok' : ''}`;
    this.#renderCode();
  }

  #renderCode() {
    const raw = this.opts.getPairing();
    if (!raw) {
      this.codeEl.textContent = 'unavailable';
      return;
    }
    if (this.#revealed) {
      this.codeEl.textContent = raw;
      return;
    }
    const [, id = '', key = ''] = raw.split('|');
    this.codeEl.textContent = `${id} · ${key.slice(0, 4)}••••`;
  }
}

export function parseTime(str) {
  const parts = String(str).trim().split(':').map(Number);
  if (!parts.length || parts.length > 3 || parts.some((n) => !Number.isFinite(n) || n < 0)) return null;
  return parts.reduce((acc, n) => acc * 60 + n, 0);
}
