import { h, clockTime, colorFor, initials } from '../lib/dom.js';
import { icons } from '../lib/icons.js';

export class Chat {
  #lastMsg = null;
  #seen = new Set();

  /** @param {HTMLElement} root @param {{myPid: () => string, onSend: (text: string) => void, onUnread?: (n:number)=>void}} o */
  constructor(root, o) {
    this.o = o;
    this.unread = 0;
    this.active = true;

    this.list = h('div', { class: 'chat-list', role: 'log', 'aria-live': 'polite', 'aria-label': 'Chat messages' });
    this.more = h('button', { class: 'chat-more', hidden: true, onclick: () => this.scrollToEnd(true) }, '↓ New messages');
    this.input = h('textarea', { class: 'chat-input', rows: 1, maxlength: 1000, placeholder: 'Send a message…', 'aria-label': 'Message' });
    const send = h('button', { class: 'icon-btn send', title: 'Send', 'aria-label': 'Send message', html: icons.send, type: 'submit' });
    const form = h('form', { class: 'chat-form', onsubmit: (e) => { e.preventDefault(); this.#submit(); } }, this.input, send);

    this.input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); this.#submit(); }
    });
    this.input.addEventListener('input', () => {
      this.input.style.height = 'auto';
      this.input.style.height = `${Math.min(110, this.input.scrollHeight)}px`;
    });
    this.list.addEventListener('scroll', () => { if (this.#nearBottom()) this.more.hidden = true; });

    root.append(this.list, this.more, form);
  }

  #submit() {
    const text = this.input.value.trim();
    if (!text) return;
    this.o.onSend(text);
    this.input.value = '';
    this.input.style.height = 'auto';
  }

  #nearBottom() {
    return this.list.scrollHeight - this.list.scrollTop - this.list.clientHeight < 90;
  }

  scrollToEnd(smooth = false) {
    this.list.scrollTo({ top: this.list.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
    this.more.hidden = true;
  }

  load(messages) {
    this.list.replaceChildren();
    this.#seen.clear();
    this.#lastMsg = null;
    for (const m of messages) this.add(m, { silent: true });
    this.scrollToEnd();
  }

  add(m, { silent = false } = {}) {
    if (this.#seen.has(m.id)) return;
    this.#seen.add(m.id);
    const stick = this.#nearBottom();
    const mine = !m.system && m.pid === this.o.myPid();

    if (m.system) {
      this.list.append(h('div', { class: 'sys' }, m.text));
      this.#lastMsg = null;
    } else {
      const grouped = this.#lastMsg && this.#lastMsg.pid === m.pid && m.ts - this.#lastMsg.ts < 120_000;
      const bubble = h('div', { class: 'bubble' }, m.text);
      const row = h('div', { class: `msg${mine ? ' mine' : ''}${grouped ? ' grouped' : ''}` },
        h('div', { class: 'msg-avatar', style: `--c:${colorFor(m.pid)}` }, initials(m.name)),
        h('div', { class: 'msg-body' },
          grouped ? null : h('div', { class: 'msg-meta' }, h('b', {}, mine ? 'You' : m.name), h('time', { datetime: new Date(m.ts).toISOString() }, clockTime(m.ts))),
          bubble));
      bubble.title = clockTime(m.ts);
      this.list.append(row);
      this.#lastMsg = m;
    }

    while (this.list.children.length > 400) this.list.firstChild.remove();
    if (silent) return;
    if (stick || mine) this.scrollToEnd();
    else this.more.hidden = false;
    if (!mine && !m.system && !this.active) this.o.onUnread?.(++this.unread);
  }

  setActive(a) {
    this.active = a;
    if (a) {
      this.unread = 0;
      this.o.onUnread?.(0);
      requestAnimationFrame(() => this.scrollToEnd());
    }
  }

  focus() { this.input.focus(); }
}
