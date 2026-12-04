import { h, $, toast, copyText, modal } from './lib/dom.js';
import { icons } from './lib/icons.js';
import { clientId, getName, setName, rememberRoom, hostToken } from './lib/storage.js';
import { createSocket, ServerClock } from './services/socket.js';
import { LocalMedia, describeMediaError } from './services/media.js';
import { SpeakingMonitor } from './services/speaking.js';
import { PeerManager } from './services/webrtc.js';
import { StageStream } from './services/stageStream.js';
import { SyncController } from './services/sync.js';
import { Player } from './components/player.js';
import { Webcams } from './components/webcams.js';
import { Chat } from './components/chat.js';
import { People } from './components/people.js';
import { openSettings } from './components/settings.js';
import { openSourcePicker } from './components/sourcePicker.js';

const roomId = decodeURIComponent(location.pathname.split('/').filter(Boolean).pop() ?? '').toLowerCase();
const el = (id) => document.getElementById(id);
const local = new LocalMedia();

/** Shared room state (single source of truth for UI components). */
const S = {
  pid: null,
  hostPid: null,
  participants: [],
  settings: { locked: false, controlMode: 'host', hasPassword: false },
  roomName: 'Watch Party',
  companionKey: null,
  joined: false,
  joinPayload: null,
  iceServers: [],
};
const isHost = () => S.pid && S.hostPid === S.pid;
const canControl = () => isHost() || S.settings.controlMode === 'everyone';
const nameOf = (pid) => S.participants.find((p) => p.pid === pid)?.name;

let socket, clock, peers, stageStream, sync, player, webcams, chat, people, speaking;
let ui = {}; // top-bar elements

// ============================================================ boot / lobby
async function boot() {
  let info;
  try {
    const res = await fetch(`/api/rooms/${encodeURIComponent(roomId)}`);
    if (!res.ok) throw new Error('missing');
    info = await res.json();
  } catch {
    el('gone').hidden = false;
    return;
  }
  openLobby(info);
}

function openLobby(info) {
  const lobby = el('lobby');
  lobby.hidden = false;
  const isOwner = !!hostToken(roomId);
  el('lobbyTitle').textContent = info.name;
  el('lobbyBadge').textContent = isOwner ? 'You’re the host' : info.hasPassword ? '🔒 Private room' : 'Watch room';
  el('lobbySub').textContent = info.count ? `${info.count} ${info.count === 1 ? 'person is' : 'people are'} watching` : 'No one is here yet — you’ll be first.';
  const nameInput = el('lobbyName');
  nameInput.value = getName();
  const needsPw = info.hasPassword && !isOwner;
  el('lobbyPwField').hidden = !needsPw;
  const savedPw = sessionStorage.getItem(`wp.pw.${roomId}`);
  if (savedPw) el('lobbyPw').value = savedPw;
  if (info.locked && !isOwner) el('lobbyErr').textContent = 'This room is locked by the host.';
  if (info.full) el('lobbyErr').textContent = 'This room is full.';

  const preview = el('lobbyVideo');
  preview.srcObject = local.stream;
  const avatar = el('lobbyAvatar');
  const controls = el('lobbyControls');
  const mic = h('button', { class: 'icon-btn', type: 'button' });
  const cam = h('button', { class: 'icon-btn', type: 'button' });
  controls.append(mic, cam);

  const paint = () => {
    mic.innerHTML = local.micOn ? icons.mic : icons.micOff;
    mic.classList.toggle('off', !local.micOn);
    mic.title = local.micOn ? 'Mute microphone' : 'Unmute microphone';
    cam.innerHTML = local.camOn ? icons.cam : icons.camOff;
    cam.classList.toggle('off', !local.camOn);
    cam.title = local.camOn ? 'Turn camera off' : 'Turn camera on';
    avatar.hidden = local.camOn;
    avatar.firstChild.textContent = (nameInput.value.trim()[0] || '?').toUpperCase();
    el('lobbyMediaHint').textContent = local.error && !local.camOn && !local.micOn ? `${describeMediaError(local.error)} You can still join and watch.` : '';
  };
  local.addEventListener('change', paint);
  nameInput.addEventListener('input', paint);
  mic.addEventListener('click', () => (local.micOn ? local.muteMic() : local.enableMic()));
  cam.addEventListener('click', () => (local.camOn ? local.disableCam() : local.enableCam()));
  paint();

  if (!LocalMedia.supported) {
    el('lobbyMediaHint').textContent = window.isSecureContext ? 'Your browser doesn’t support camera/mic.' : 'Camera and mic need HTTPS (or localhost). You can still join and watch.';
  } else {
    local.enableBoth().then(paint);
  }

  el('lobbyForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = el('lobbyJoin');
    btn.disabled = true;
    btn.textContent = 'Joining…';
    el('lobbyErr').textContent = '';
    try {
      const name = nameInput.value.trim() || 'Guest';
      setName(name);
      const password = el('lobbyPw').value;
      if (password) sessionStorage.setItem(`wp.pw.${roomId}`, password);
      await join({ name, password });
      local.removeEventListener('change', paint);
      lobby.hidden = true;
    } catch (err) {
      el('lobbyErr').textContent = err.message;
      if (err.code === 'password') {
        el('lobbyPwField').hidden = false;
        el('lobbyPw').focus();
      }
      if (err.code === 'not_found') el('gone').hidden = false;
    } finally {
      btn.disabled = false;
      btn.textContent = 'Join now';
    }
  });
}

// ================================================================== join
const emitAck = (event, data, timeout = 8000) => new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('Server did not respond. Check your connection.')), timeout);
  socket.emit(event, data, (res) => { clearTimeout(t); resolve(res); });
});

async function join({ name, password }) {
  if (!socket) {
    socket = createSocket();
    clock = new ServerClock();
    const [cfg] = await Promise.all([
      fetch('/api/config').then((r) => r.json()).catch(() => ({ iceServers: [] })),
      new Promise((res, rej) => {
        if (socket.connected) return res();
        socket.once('connect', res);
        socket.once('connect_error', () => rej(new Error('Can’t reach the server.')));
      }),
    ]);
    S.iceServers = cfg.iceServers;
  }
  await clock.sync(socket);
  S.joinPayload = {
    roomId,
    clientId: clientId(),
    name,
    password,
    hostToken: hostToken(roomId) || undefined,
  };
  const ack = await emitAck('room:join', { ...S.joinPayload, media: { cam: local.camOn, mic: local.micOn } });
  if (!ack?.ok) throw Object.assign(new Error(ack?.error || 'Could not join'), { code: ack?.code });
  S.joined = true;
  enterRoom(ack);
}

function enterRoom(ack) {
  S.pid = ack.you.pid;
  S.companionKey = ack.you.companionKey;
  S.hostPid = ack.room.hostPid;
  S.settings = ack.room.settings;
  S.roomName = ack.room.name;
  S.participants = ack.participants;
  rememberRoom({ id: roomId, name: S.roomName });
  document.title = `${S.roomName} — Net11 Party`;
  el('roomName').textContent = S.roomName;
  el('app').hidden = false;
  buildRoomUI();
  chat.load(ack.chat);
  onParticipants({ participants: ack.participants, hostPid: ack.room.hostPid });
  sync.applyState(ack.playback, { force: true });
  if (ack.playback?.source?.type === 'stream' && ack.playback.by === S.pid && !stageStream.active) {
    sync.send('source', { source: null });
  }
  bindSocketEvents();
  setConn('ok');
}

// =============================================================== room UI
function buildRoomUI() {
  speaking = new SpeakingMonitor((id, on) => webcams?.setSpeaking(id, on));

  player = new Player(el('stage'), {
    onDenied: () => toast(isHost() ? 'Nothing to control yet.' : 'Only the host controls playback in this room.'),
    onPickSource: pickSource,
    onShareStream: quickShareStream,
    onStopStream: stopStream,
    onPickFile: pickLocalFile,
    net11: {
      getPairing: () => (S.companionKey ? `${location.origin}|${roomId}|${S.companionKey}` : ''),
      getCompanionCount: () => S.participants.filter((p) => p.companion).length,
      onAction: (action, payload) => (canControl() ? sync.send(action, payload) : player.opts.onDenied()),
      onStreamHere: quickShareStream,
    },
  });

  webcams = new Webcams({
    gridEl: el('camsGrid'),
    floatLayer: player.floatLayer,
    local,
    myPid: S.pid,
    onToggleCam: toggleCam,
    onToggleMic: toggleMic,
  });
  el('camsControls').append(webcams.createControls());
  player.callSlot.append(webcams.createControls({ withLayout: false }));
  player.onFullscreenChange = (fs) => webcams.setFullscreen(fs);

  stageStream = new StageStream({ socket, iceServers: S.iceServers, myPid: S.pid });
  stageStream.addEventListener('stream', (e) => {
    if (sync.state?.source?.type === 'stream' && e.detail.from === sync.state.by) {
      player.attachLiveStream(e.detail.stream, { isSharer: false });
      sync.updateStatus();
    }
  });
  stageStream.addEventListener('ended', () => {
    sync.rememberStream(null);
    if (sync.state?.source?.type === 'stream' && sync.state.by === S.pid) {
      sync.send('source', { source: null });
    }
  });

  sync = new SyncController({
    socket, clock, player, net11Panel: player.net11,
    getMe: () => ({ pid: S.pid, canControl: canControl() }),
    nameOf,
    othersBuffering: () => S.participants.filter((p) => p.buffering && p.pid !== S.pid && p.connected).map((p) => p.name),
    getLiveStream: () => stageStream.localStream,
    onRequestStream: (pid) => stageStream.requestFrom(pid),
    onStreamSource: (state) => {
      if (state.source?.type !== 'stream') {
        stageStream.stop();
        stageStream.stopReceive();
        sync.rememberStream(null);
        return;
      }
      if (state.by === S.pid) {
        stageStream.stopReceive();
      } else {
        stageStream.stop();
        stageStream.requestFrom(state.by);
      }
    },
  });

  chat = new Chat(el('panel-chat'), {
    myPid: () => S.pid,
    onSend: (text) => socket.emit('chat:send', { text }),
    onUnread: (n) => { const b = el('unread'); b.hidden = n === 0; b.textContent = n > 9 ? '9+' : n; },
  });
  chat.setActive(true);

  people = new People(el('panel-people'), {
    myPid: () => S.pid,
    isHost,
    onTransfer: (pid) => socket.emit('room:transfer', { pid }),
    onKick: (pid) => socket.emit('room:kick', { pid }),
  });

  peers = new PeerManager({ socket, iceServers: S.iceServers, local, myPid: S.pid });
  peers.addEventListener('stream', (e) => {
    webcams.setStream(e.detail.pid, e.detail.stream);
    speaking.watch(e.detail.pid, e.detail.stream);
  });
  peers.addEventListener('removed', (e) => speaking.unwatch(e.detail.pid));

  // Keep peers + others informed about our cam/mic, and re-detect local speech when the mic changes.
  let lastAudio = null;
  local.addEventListener('change', () => {
    socket.emit('media:state', { cam: local.camOn, mic: local.micOn });
    if (local.audioTrack !== lastAudio) {
      lastAudio = local.audioTrack;
      speaking.watch(S.pid, local.stream);
    }
  });
  lastAudio = local.audioTrack;
  speaking.watch(S.pid, local.stream);

  buildTopBar();
  bindTabs();
  bindKeys();
}

function buildTopBar() {
  const box = el('topActions');
  ui.load = h('button', { class: 'btn btn-sm', onclick: pickSource, hidden: true }, h('span', { html: icons.film }), 'Load video');
  ui.count = h('button', { class: 'btn btn-sm', title: 'Participants', onclick: () => selectTab('people') }, h('span', { html: icons.users }), ui.countText = h('span', {}, '1'));
  ui.privacy = h('span', { class: 'badge', hidden: true }, h('span', { html: icons.lock, style: 'width:12px;height:12px;display:inline-flex' }), 'Private');
  ui.copy = h('button', { class: 'btn btn-sm btn-primary', 'aria-label': 'Copy invite link', onclick: copyInvite }, h('span', { html: icons.link }), h('span', { class: 'hide-sm' }, 'Copy invite'));
  ui.settings = h('button', { class: 'icon-btn sm', title: 'Room settings', 'aria-label': 'Room settings', html: icons.settings, onclick: showSettings });
  ui.role = h('span', { class: 'badge', hidden: true }, h('span', { html: icons.crown, style: 'width:12px;height:12px;display:inline-flex' }), 'Host');
  ui.leave = h('button', { class: 'btn btn-sm btn-danger', 'aria-label': 'Leave room', onclick: leave }, h('span', { html: icons.leave }), h('span', { class: 'hide-sm' }, 'Leave'));
  box.append(ui.role, ui.privacy, ui.load, ui.count, ui.copy, ui.settings, ui.leave);
}

function refreshTopBar() {
  const live = S.participants.filter((p) => p.connected).length;
  ui.countText.textContent = live;
  el('peopleCount').textContent = live;
  ui.load.hidden = !canControl();
  ui.role.hidden = !isHost();
  ui.privacy.hidden = !(S.settings.locked || S.settings.hasPassword);
  ui.privacy.lastChild.textContent = S.settings.locked ? 'Locked' : 'Private';
  el('roomName').textContent = S.roomName;
  document.title = `${S.roomName} — Net11 Party`;
}

function setConn(state, text) {
  const c = el('conn');
  c.dataset.state = state;
  el('connText').textContent = text ?? { ok: 'Connected', bad: 'Reconnecting…' }[state];
  const banner = el('banner');
  banner.hidden = state === 'ok';
  banner.textContent = state === 'ok' ? '' : 'Connection lost — reconnecting. Your seat is held for a few seconds.';
  if (sync) {
    sync.connected = state === 'ok';
    sync.updateStatus();
  }
}

// ======================================================== socket events
function onParticipants({ participants, hostPid }) {
  const prevHost = S.hostPid;
  S.participants = participants;
  S.hostPid = hostPid;
  if (prevHost !== hostPid && prevHost && hostPid === S.pid) toast('You are now the host', 'success');
  player.setCanControl(canControl());
  webcams.update(participants, hostPid);
  webcams.flushPending();
  people.render(participants);
  peers.sync(participants);
  stageStream?.sync(participants);
  refreshTopBar();
  el('camsLabel').textContent = `In the room · ${participants.filter((p) => p.connected).length}`;
}

let socketBound = false;
function bindSocketEvents() {
  if (socketBound) return;
  socketBound = true;

  socket.on('room:participants', onParticipants);
  socket.on('playback:state', (state) => sync.applyState(state));
  socket.on('chat:message', (m) => chat.add(m));
  socket.on('rtc:signal', (msg) => {
    if (msg?.data?.channel === 'stage') stageStream.handleSignal(msg);
    else peers.handleSignal(msg);
  });
  socket.on('rtc:peer-left', ({ pid }) => {
    peers.remove(pid);
    stageStream.removePeer(pid);
  });
  socket.on('room:settings', ({ name, settings }) => {
    const modeChanged = settings.controlMode !== S.settings.controlMode;
    S.settings = settings;
    S.roomName = name;
    player.setCanControl(canControl());
    refreshTopBar();
    if (modeChanged) toast(settings.controlMode === 'everyone' ? 'Everyone can now control playback' : 'Only the host controls playback now');
  });
  socket.on('room:kicked', () => {
    cleanup();
    sessionStorage.setItem('wp.flash', 'You were removed from the room by the host.');
    location.href = '/';
  });
  socket.on('room:replaced', () => {
    cleanup();
    modal(() => [h('h2', {}, 'Joined elsewhere'), h('p', { class: 'hint' }, 'You opened this room in another tab or window, so this one has been disconnected.'),
      h('div', { class: 'modal-actions' }, h('button', { class: 'btn btn-primary', onclick: () => location.reload() }, 'Use this tab instead'))], { dismissible: false });
  });

  socket.on('disconnect', (reason) => {
    if (reason === 'io client disconnect') return;
    setConn('bad');
  });
  socket.io.on('reconnect_attempt', () => setConn('bad'));
  socket.on('connect', async () => {
    if (!S.joined) return;
    try {
      await clock.sync(socket, 4);
      const ack = await emitAck('room:join', { ...S.joinPayload, media: { cam: local.camOn, mic: local.micOn } });
      if (!ack?.ok) throw Object.assign(new Error(ack?.error), { code: ack?.code });
      S.pid = ack.you.pid;
      S.companionKey = ack.you.companionKey;
      S.settings = ack.room.settings;
      S.roomName = ack.room.name;
      peers.closeAll(); // remote peers dropped us during the outage; renegotiate cleanly
      stageStream.sync(ack.participants);
      onParticipants({ participants: ack.participants, hostPid: ack.room.hostPid });
      chat.load(ack.chat);
      await sync.applyState(ack.playback, { force: true });
      if (ack.playback?.source?.type === 'stream' && ack.playback.by === S.pid && !stageStream.active) {
        sync.send('source', { source: null });
      }
      setConn('ok');
      toast('Reconnected', 'success');
    } catch (e) {
      cleanup();
      sessionStorage.setItem('wp.flash', e.message || 'Could not rejoin the room.');
      location.href = '/';
    }
  });
}

// ================================================================ actions
async function toggleCam() {
  if (local.camOn) return local.disableCam();
  if (!(await local.enableCam())) toast(describeMediaError(local.error), 'error', 5000);
}
async function toggleMic() {
  if (local.micOn) return local.muteMic();
  if (!(await local.enableMic())) toast(describeMediaError(local.error), 'error', 5000);
}

async function pickSource() {
  if (!canControl()) return player.opts.onDenied();
  const res = await openSourcePicker({ current: sync.state?.source });
  if (!res) return;
  if (res.file) sync.rememberFile(res.source.title, res.file);
  if (res.stream) {
    startStageStream(res.stream, res.source.title);
    return;
  }
  sync.send('source', { source: res.source });
}

async function quickShareStream() {
  if (!canControl()) return player.opts.onDenied();
  try {
    const stream = await StageStream.capture();
    const title = stream.getVideoTracks()[0]?.label || 'Live tab stream';
    startStageStream(stream, title);
  } catch (ex) {
    if (ex?.name !== 'NotAllowedError' && ex?.name !== 'AbortError') {
      toast(ex?.message || 'Could not start tab sharing.', 'error', 5000);
    }
  }
}

function startStageStream(stream, title) {
  sync.rememberStream(stream);
  stageStream.start(stream, S.participants);
  if (!stream.getAudioTracks().length) {
    toast('Sharing video only — check “Also share tab audio” in the picker if friends should hear the movie.', 'info', 6000);
  }
  sync.send('source', { source: { type: 'stream', url: '', title } });
}

function stopStream() {
  stageStream.stop();
  sync.rememberStream(null);
  if (sync.state?.source?.type === 'stream') sync.send('source', { source: null });
}

function pickLocalFile(expectedTitle) {
  const input = h('input', { type: 'file', accept: 'video/*,.mkv', hidden: true });
  input.addEventListener('change', () => {
    const f = input.files[0];
    if (!f) return;
    if (expectedTitle && f.name !== expectedTitle) toast(`Heads up: the host is playing “${expectedTitle}”. Make sure it’s the same video.`, 'info', 6000);
    sync.chooseFile(f);
  });
  document.body.append(input);
  input.click();
  setTimeout(() => input.remove(), 60_000);
}

async function copyInvite() {
  const ok = await copyText(`${location.origin}/r/${roomId}`);
  toast(ok ? 'Invite link copied — send it to your friends' : 'Couldn’t copy. Copy the address bar link instead.', ok ? 'success' : 'error');
}

function showSettings() {
  openSettings({
    room: { name: S.roomName },
    settings: S.settings,
    isHost: isHost(),
    inviteUrl: `${location.origin}/r/${roomId}`,
    onSave: (patch) => socket.emit('room:settings', patch),
  });
}

function cleanup() {
  S.joined = false;
  try { sync?.destroy(); peers?.destroy(); stageStream?.destroy(); speaking?.destroy(); } catch {}
  local.stop();
}

function leave() {
  socket.emit('room:leave');
  cleanup();
  socket.disconnect();
  location.href = '/';
}

// ===================================================== tabs / keyboard
function selectTab(name) {
  document.querySelectorAll('.tab').forEach((t) => {
    const on = t.dataset.tab === name;
    t.classList.toggle('on', on);
    t.setAttribute('aria-selected', on);
  });
  el('panel-chat').classList.toggle('on', name === 'chat');
  el('panel-people').classList.toggle('on', name === 'people');
  chat.setActive(name === 'chat');
  if (name === 'chat') document.querySelector('.side')?.scrollIntoView?.({ block: 'nearest' });
}
function bindTabs() {
  document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => selectTab(t.dataset.tab)));
}

function bindKeys() {
  document.addEventListener('keydown', (e) => {
    const t = e.target;
    if (/^(input|textarea|select)$/i.test(t.tagName) || t.isContentEditable || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === ' ' && player.source && player.source.type !== 'net11') {
      e.preventDefault();
      player.toggle();
    } else if (e.key === 'f' || e.key === 'F') {
      player.toggleFullscreen();
    }
  });
}

window.__watchParty = { S, get sync() { return sync; }, get player() { return player; }, get peers() { return peers; }, local };
boot();

