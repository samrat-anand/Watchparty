import { h, colorFor, initials } from '../lib/dom.js';
import { icons } from '../lib/icons.js';

/** Participant list with host actions (make host / remove). */
export class People {
  /** @param {HTMLElement} root @param {{myPid: () => string, isHost: () => boolean, onTransfer: (pid:string)=>void, onKick: (pid:string)=>void}} o */
  constructor(root, o) {
    this.root = root;
    this.o = o;
  }

  render(participants) {
    const me = this.o.myPid();
    const amHost = this.o.isHost();
    this.root.replaceChildren(
      ...participants.map((p) => {
        const actions = amHost && p.pid !== me
          ? h('div', { class: 'p-actions' },
              h('button', { class: 'btn btn-sm', title: 'Make host', onclick: () => this.o.onTransfer(p.pid) }, h('span', { html: icons.crown }), 'Host'),
              h('button', { class: 'btn btn-sm btn-danger', title: 'Remove from room', onclick: () => confirm(`Remove ${p.name} from the room?`) && this.o.onKick(p.pid) }, 'Remove'))
          : null;
        return h('div', { class: `person${p.connected ? '' : ' offline'}` },
          h('div', { class: 'msg-avatar', style: `--c:${colorFor(p.pid)}` }, initials(p.name)),
          h('div', { class: 'p-info' },
            h('div', { class: 'p-name' }, p.name, p.pid === me ? ' (you)' : '', p.host ? h('span', { class: 'badge', style: 'margin-left:8px' }, 'Host') : null),
            h('div', { class: 'p-sub' },
              !p.connected ? 'Reconnecting…' : [p.mic ? 'Mic on' : 'Muted', p.cam ? 'Cam on' : 'Cam off', p.companion ? 'Net11 synced' : null].filter(Boolean).join(' · '))),
          actions);
      }));
  }
}
