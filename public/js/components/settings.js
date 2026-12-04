import { h, modal, toast, copyText } from '../lib/dom.js';

/** Host-only room settings modal: name, privacy, playback control. */
export function openSettings({ room, settings, isHost, inviteUrl, onSave }) {
  return modal((close) => {
    const name = h('input', { class: 'input', value: room.name, maxlength: 40, disabled: !isHost });
    const locked = h('input', { type: 'checkbox', checked: settings.locked, disabled: !isHost });
    const pass = h('input', { class: 'input', type: 'password', maxlength: 64, autocomplete: 'new-password', disabled: !isHost,
      placeholder: settings.hasPassword ? 'Password set — type a new one to change' : 'No password' });
    const clearPw = h('input', { type: 'checkbox', disabled: !isHost || !settings.hasPassword });
    const mode = h('select', { class: 'select', disabled: !isHost },
      h('option', { value: 'host', selected: settings.controlMode === 'host' }, 'Only the host'),
      h('option', { value: 'everyone', selected: settings.controlMode === 'everyone' }, 'Everyone in the room'));

    const row = (title, desc, control) => h('div', { class: 'set-row' }, h('div', {}, h('b', {}, title), h('div', { class: 'hint' }, desc)), control);

    const save = h('button', { class: 'btn btn-primary', type: 'submit', disabled: !isHost }, 'Save changes');
    const form = h('form', {
      style: 'display:grid;gap:16px',
      onsubmit: (e) => {
        e.preventDefault();
        const patch = { name: name.value, locked: locked.checked, controlMode: mode.value };
        if (clearPw.checked) patch.password = '';
        else if (pass.value) patch.password = pass.value;
        onSave(patch);
        toast('Room settings updated', 'success');
        close(true);
      },
    },
      !isHost ? h('div', { class: 'hint' }, 'Only the host can change these settings.') : null,
      h('div', { class: 'field' }, h('label', {}, 'Room name'), name),
      row('Lock room', 'Nobody new can join while locked. People already inside stay.', h('label', { class: 'switch' }, locked, h('span'))),
      h('div', { class: 'field' }, h('label', {}, 'Room password'), pass,
        h('label', { class: 'hint', style: 'display:flex;gap:8px;align-items:center' }, clearPw, 'Remove current password')),
      h('div', { class: 'field' }, h('label', {}, 'Who can control playback'), mode),
      h('div', { class: 'field' }, h('label', {}, 'Invite link'),
        h('div', { style: 'display:flex;gap:8px' },
          h('input', { class: 'input', readonly: '', value: inviteUrl, onfocus: (e) => e.target.select() }),
          h('button', { class: 'btn', type: 'button', onclick: async () => { await copyText(inviteUrl); toast('Link copied', 'success'); } }, 'Copy'))),
      h('div', { class: 'modal-actions' }, h('button', { class: 'btn', type: 'button', onclick: () => close() }, 'Close'), save));
    return [h('h2', {}, 'Room settings'), form];
  });
}
