import { h, $, modal, toast } from './lib/dom.js';
import { getName, setName, recentRooms, forgetRoom, rememberRoom, setHostToken, parseRoomCode } from './lib/storage.js';

function openCreate() {
  modal((close) => {
    const name = h('input', { class: 'input', placeholder: 'Friday movie night', maxlength: 40, autocomplete: 'off' });
    const you = h('input', { class: 'input', placeholder: 'Your display name', maxlength: 24, value: getName() });
    const pass = h('input', { class: 'input', type: 'password', placeholder: 'Leave empty for link-only access', maxlength: 64, autocomplete: 'new-password' });
    const mode = h('select', { class: 'select' },
      h('option', { value: 'host' }, 'Only me (host controls)'),
      h('option', { value: 'everyone' }, 'Everyone can control'));
    const err = h('div', { class: 'error-text' });
    const submit = h('button', { class: 'btn btn-primary', type: 'submit' }, 'Create room');

    const form = h('form', {
      style: 'display:grid;gap:16px',
      onsubmit: async (e) => {
        e.preventDefault();
        if (!you.value.trim()) { err.textContent = 'Please enter your display name.'; you.focus(); return; }
        submit.disabled = true;
        err.textContent = '';
        try {
          const res = await fetch('/api/rooms', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: name.value, controlMode: mode.value, password: pass.value }),
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || 'Could not create room');
          setName(you.value.trim());
          setHostToken(data.id, data.hostToken);
          rememberRoom({ id: data.id, name: data.name });
          if (pass.value) sessionStorage.setItem(`wp.pw.${data.id}`, pass.value);
          location.href = `/r/${data.id}`;
        } catch (ex) {
          err.textContent = ex.message;
          submit.disabled = false;
        }
      },
    },
      h('div', { class: 'field' }, h('label', {}, 'Room name'), name),
      h('div', { class: 'field' }, h('label', {}, 'Your name'), you),
      h('div', { class: 'field' }, h('label', {}, 'Room password (optional)'), pass),
      h('div', { class: 'field' }, h('label', {}, 'Who controls playback?'), mode,
        h('span', { class: 'hint' }, 'You can change this and lock the room any time from Room settings.')),
      err,
      h('div', { class: 'modal-actions' }, h('button', { class: 'btn', type: 'button', onclick: () => close() }, 'Cancel'), submit));
    return [h('h2', {}, 'Create a watch room'), form];
  });
}

function openJoin() {
  modal((close) => {
    const code = h('input', { class: 'input', placeholder: 'abc-defg-hij or paste invite link', autocomplete: 'off', spellcheck: 'false' });
    const err = h('div', { class: 'error-text' });
    const form = h('form', {
      style: 'display:grid;gap:16px',
      onsubmit: async (e) => {
        e.preventDefault();
        const id = parseRoomCode(code.value);
        if (!id) { err.textContent = 'That doesn’t look like a room code.'; return; }
        const res = await fetch(`/api/rooms/${id}`).catch(() => null);
        if (!res || !res.ok) { err.textContent = 'Room not found — it may have ended.'; return; }
        location.href = `/r/${id}`;
      },
    },
      h('div', { class: 'field' }, h('label', {}, 'Room code or link'), code),
      err,
      h('div', { class: 'modal-actions' }, h('button', { class: 'btn', type: 'button', onclick: () => close() }, 'Cancel'), h('button', { class: 'btn btn-primary', type: 'submit' }, 'Join room')));
    return [h('h2', {}, 'Join a room'), form];
  });
}

async function renderRecent() {
  const list = recentRooms();
  $('#recentBlock').hidden = list.length === 0;
  const box = $('#recentList');
  box.replaceChildren();
  for (const r of list) {
    const dot = h('span', { class: 'dot', title: 'Checking…' });
    const sub = h('small', {}, r.id);
    const row = h('a', { class: 'recent glass', href: `/r/${r.id}` },
      dot,
      h('div', { class: 'meta' }, h('strong', {}, r.name || 'Watch Party'), sub),
      h('button', { class: 'x', title: 'Remove', 'aria-label': 'Remove from recent rooms', onclick: (e) => { e.preventDefault(); forgetRoom(r.id); renderRecent(); } }, '×'));
    box.append(row);
    fetch(`/api/rooms/${r.id}`).then(async (res) => {
      if (res.ok) {
        const info = await res.json();
        dot.classList.add('live');
        dot.title = 'Active';
        sub.textContent = `${r.id} · ${info.count} watching`;
      } else {
        dot.title = 'Ended';
        sub.textContent = `${r.id} · ended`;
        row.style.opacity = '.55';
        row.addEventListener('click', (e) => { e.preventDefault(); toast('That room has ended.', 'error'); });
      }
    }).catch(() => {});
  }
}

const flash = sessionStorage.getItem('wp.flash');
if (flash) {
  sessionStorage.removeItem('wp.flash');
  toast(flash, 'error', 6000);
}

['navCreate', 'heroCreate'].forEach((id) => $(`#${id}`).addEventListener('click', openCreate));
['navJoin', 'heroJoin'].forEach((id) => $(`#${id}`).addEventListener('click', openJoin));
renderRecent();
