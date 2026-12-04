import './env.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { io as ioc } from 'socket.io-client';
import { createApp } from '../server/index.js';
import { validateSource } from '../server/rooms.js';

let ctx, base;
const sockets = [];

test.before(async () => {
  ctx = createApp();
  await new Promise((r) => ctx.server.listen(0, r));
  base = `http://localhost:${ctx.server.address().port}`;
});

test.after(async () => {
  sockets.forEach((s) => s.close());
  ctx.store.close();
  ctx.io.close();
  await new Promise((r) => ctx.server.close(r));
});

const api = async (path, opts) => {
  const res = await fetch(base + path, { headers: { 'Content-Type': 'application/json' }, ...opts });
  return { status: res.status, body: await res.json() };
};
const createRoom = (body = {}) => api('/api/rooms', { method: 'POST', body: JSON.stringify(body) }).then((r) => r.body);

async function connect() {
  const s = ioc(base, { transports: ['websocket'], forceNew: true });
  sockets.push(s);
  await new Promise((r) => s.on('connect', r));
  return s;
}
const emit = (s, ev, data) => new Promise((r) => s.emit(ev, data, r));
const once = (s, ev, pred = () => true) => new Promise((resolve) => {
  const fn = (d) => { if (pred(d)) { s.off(ev, fn); resolve(d); } };
  s.on(ev, fn);
});
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function joinAs(room, name, extra = {}) {
  const s = await connect();
  const clientId = extra.clientId ?? `${name}-${Math.random()}`;
  const ack = await emit(s, 'room:join', { roomId: room.id, clientId, name, ...extra });
  return { s, ack, clientId };
}

test('creates unique, well-formed room ids', async () => {
  const ids = new Set();
  for (let i = 0; i < 5; i++) {
    const r = await createRoom({ name: 'x' });
    assert.match(r.id, /^[a-z0-9]{3}-[a-z0-9]{4}-[a-z0-9]{3}$/);
    ids.add(r.id);
  }
  assert.equal(ids.size, 5);
});

test('unknown room returns 404 and join error', async () => {
  assert.equal((await api('/api/rooms/zzz-zzzz-zzz')).status, 404);
  const s = await connect();
  const ack = await emit(s, 'room:join', { roomId: 'zzz-zzzz-zzz', clientId: 'a', name: 'A' });
  assert.equal(ack.ok, false);
});

test('host controls playback; guests are rejected; everyone converges', async () => {
  const room = await createRoom({ name: 'Movie' });
  const host = await joinAs(room, 'Host', { hostToken: room.hostToken });
  const guest = await joinAs(room, 'Guest');
  assert.equal(host.ack.ok, true);
  assert.equal(host.ack.room.hostPid, host.ack.you.pid);
  assert.notEqual(guest.ack.room.hostPid, guest.ack.you.pid);

  const src = { type: 'video', url: 'https://example.com/a.mp4', title: 'Test' };
  const gotSource = once(guest.s, 'playback:state', (st) => st.reason === 'source');
  assert.equal((await emit(host.s, 'playback:action', { action: 'source', source: src })).ok, true);
  assert.equal((await gotSource).source.url, src.url);

  // guest cannot play
  const denied = await emit(guest.s, 'playback:action', { action: 'play', position: 5 });
  assert.equal(denied.ok, false);
  assert.equal(denied.error, 'not_allowed');

  const guestSees = once(guest.s, 'playback:state', (st) => st.reason === 'play');
  await emit(host.s, 'playback:action', { action: 'play', position: 10 });
  const st = await guestSees;
  assert.equal(st.playing, true);
  assert.equal(st.position, 10);

  // pause + seek
  const seek = once(guest.s, 'playback:state', (x) => x.reason === 'seek');
  await emit(host.s, 'playback:action', { action: 'seek', position: 120 });
  assert.equal((await seek).position, 120);
  const pause = once(guest.s, 'playback:state', (x) => x.reason === 'pause');
  await emit(host.s, 'playback:action', { action: 'pause', position: 123 });
  const p = await pause;
  assert.equal(p.playing, false);
  assert.equal(p.position, 123);
});

test('late joiner gets extrapolated position', async () => {
  const room = await createRoom();
  const host = await joinAs(room, 'Host', { hostToken: room.hostToken });
  await emit(host.s, 'playback:action', { action: 'source', source: { type: 'video', url: 'https://example.com/a.mp4' } });
  await emit(host.s, 'playback:action', { action: 'play', position: 30 });
  await wait(1100);
  const late = await joinAs(room, 'Late');
  const pb = late.ack.playback;
  assert.equal(pb.playing, true);
  const pos = pb.position + ((pb.serverTime - pb.updatedAt) / 1000) * pb.rate;
  assert.ok(pos >= 31 && pos < 33, `expected ~31s, got ${pos}`);
});

test('everyone-control mode lets guests control', async () => {
  const room = await createRoom({ controlMode: 'everyone' });
  const host = await joinAs(room, 'Host', { hostToken: room.hostToken });
  const guest = await joinAs(room, 'Guest');
  await emit(host.s, 'playback:action', { action: 'source', source: { type: 'video', url: 'https://example.com/a.mp4' } });
  assert.equal((await emit(guest.s, 'playback:action', { action: 'play', position: 1 })).ok, true);
  // host flips back
  await emit(host.s, 'room:settings', { controlMode: 'host' });
  await wait(50);
  assert.equal((await emit(guest.s, 'playback:action', { action: 'pause', position: 2 })).ok, false);
});

test('rejects invalid sources and foreign net11 hosts', () => {
  assert.equal(validateSource({ type: 'video', url: 'javascript:alert(1)' }), null);
  assert.equal(validateSource({ type: 'net11', url: 'https://evil.com/net11.cc' }), null);
  assert.ok(validateSource({ type: 'net11', url: 'https://net11.cc/watch/1', title: 'X' }));
  assert.equal(validateSource({ type: 'bogus', url: 'https://a.com' }), null);
  assert.equal(validateSource({ type: 'file', title: 'a.mkv' }).type, 'file');
  assert.equal(validateSource({ type: 'stream', title: 'One Piece' }).type, 'stream');
});

test('password and lock enforcement', async () => {
  const room = await createRoom({ password: 'secret' });
  assert.equal((await api(`/api/rooms/${room.id}`)).body.hasPassword, true);
  const bad = await joinAs(room, 'A', { password: 'nope' });
  assert.equal(bad.ack.code, 'password');
  const ok = await joinAs(room, 'B', { password: 'secret' });
  assert.equal(ok.ack.ok, true);

  const host = await joinAs(room, 'Host', { hostToken: room.hostToken }); // owner bypasses password
  assert.equal(host.ack.ok, true);
  await emit(host.s, 'room:settings', { locked: true, password: '' });
  await wait(50);
  const locked = await joinAs(room, 'C');
  assert.equal(locked.ack.code, 'locked');
  // existing participants can still reconnect while locked
  const again = await joinAs(room, 'B', { clientId: ok.clientId, password: 'x' });
  assert.equal(again.ack.ok, true);
  assert.equal(again.ack.rejoined, true);
});

test('chat is broadcast with name + timestamp, sanitised and limited', async () => {
  const room = await createRoom();
  const a = await joinAs(room, 'Ann', { hostToken: room.hostToken });
  const b = await joinAs(room, 'Bob');
  const got = once(b.s, 'chat:message', (m) => !m.system);
  a.s.emit('chat:send', { text: '  hello <b>world</b>  ' });
  const m = await got;
  assert.equal(m.name, 'Ann');
  assert.equal(m.text, 'hello <b>world</b>'); // stored raw; client renders via textContent
  assert.ok(m.ts > 0);
  // history for new joiners
  const c = await joinAs(room, 'Cy');
  assert.ok(c.ack.chat.some((x) => x.text.includes('hello')));
});

test('WebRTC signals are relayed to the right peer only', async () => {
  const room = await createRoom();
  const a = await joinAs(room, 'A', { hostToken: room.hostToken });
  const b = await joinAs(room, 'B');
  const c = await joinAs(room, 'C');
  let cGot = false;
  c.s.on('rtc:signal', () => (cGot = true));
  const got = once(b.s, 'rtc:signal');
  a.s.emit('rtc:signal', { to: b.ack.you.pid, data: { sid: 'x', description: { type: 'offer', sdp: 'v=0' } } });
  const sig = await got;
  assert.equal(sig.from, a.ack.you.pid);
  await wait(80);
  assert.equal(cGot, false);
});

test('reconnect keeps seat and host role; abandoned seat is released and host migrates', async () => {
  const room = await createRoom();
  const host = await joinAs(room, 'Host', { hostToken: room.hostToken });
  const guest = await joinAs(room, 'Guest');

  host.s.close(); // network drop
  await wait(100);
  const back = await joinAs(room, 'Host', { clientId: host.clientId, hostToken: room.hostToken });
  assert.equal(back.ack.rejoined, true);
  assert.equal(back.ack.you.pid, host.ack.you.pid);
  assert.equal(back.ack.room.hostPid, host.ack.you.pid);

  // now guest vanishes for good
  const gone = once(back.s, 'room:participants', (d) => d.participants.length === 1);
  guest.s.close();
  await gone;

  // host leaves explicitly: with only one person the room empties
  const g2 = await joinAs(room, 'G2');
  const migrated = once(g2.s, 'room:participants', (d) => d.hostPid === g2.ack.you.pid);
  back.s.emit('room:leave');
  assert.equal((await migrated).hostPid, g2.ack.you.pid);
});

test('companion (Net11 tab) can drive playback for a host and is read-only for guests', async () => {
  const room = await createRoom();
  const host = await joinAs(room, 'Host', { hostToken: room.hostToken });
  const guest = await joinAs(room, 'Guest');
  await emit(host.s, 'playback:action', { action: 'source', source: { type: 'net11', url: 'https://net11.cc/home', title: 'Net11' } });

  const bad = await connect();
  assert.equal((await emit(bad, 'companion:join', { roomId: room.id, key: 'wrong' })).ok, false);

  const hc = await connect();
  const hAck = await emit(hc, 'companion:join', { roomId: room.id, key: host.ack.you.companionKey });
  assert.equal(hAck.ok, true);
  assert.equal(hAck.host, true);
  const gc = await connect();
  const gAck = await emit(gc, 'companion:join', { roomId: room.id, key: guest.ack.you.companionKey });
  assert.equal(gAck.host, false);

  const seen = once(gc, 'playback:state', (s) => s.reason === 'play');
  assert.equal((await emit(hc, 'playback:action', { action: 'play', position: 42 })).ok, true);
  assert.equal((await seen).position, 42);
  assert.equal((await emit(gc, 'playback:action', { action: 'pause', position: 1 })).ok, false);
});

test('host can transfer host and remove (ban) a participant', async () => {
  const room = await createRoom();
  const host = await joinAs(room, 'Host', { hostToken: room.hostToken });
  const guest = await joinAs(room, 'Guest');
  const ally = await joinAs(room, 'Ally');

  const transferred = once(ally.s, 'room:participants', (d) => d.hostPid === ally.ack.you.pid);
  host.s.emit('room:transfer', { pid: ally.ack.you.pid });
  assert.equal((await transferred).hostPid, ally.ack.you.pid);

  const kicked = once(guest.s, 'room:kicked');
  ally.s.emit('room:kick', { pid: guest.ack.you.pid });
  await kicked;
  const retry = await joinAs(room, 'Guest', { clientId: guest.clientId });
  assert.equal(retry.ack.code, 'banned');
});

test('media state and buffering updates propagate to participants', async () => {
  const room = await createRoom();
  const host = await joinAs(room, 'Host', { hostToken: room.hostToken });
  const guest = await joinAs(room, 'Guest');

  const mediaUpdate = once(guest.s, 'room:participants', (d) => {
    const h = d.participants.find((p) => p.pid === host.ack.you.pid);
    return h && h.cam === true && h.mic === true;
  });
  host.s.emit('media:state', { cam: true, mic: true });
  await mediaUpdate;

  const bufUpdate = once(host.s, 'room:participants', (d) => {
    const g = d.participants.find((p) => p.pid === guest.ack.you.pid);
    return g && g.buffering === true;
  });
  guest.s.emit('playback:buffering', true);
  await bufUpdate;
});

test('serves pages, companion script and a clean 404', async () => {
  for (const p of ['/', '/r/abc-defg-hij', '/companion/net11-watch-party.user.js', '/vendor/hls.js', '/js/room.js', '/socket.io/socket.io.js']) {
    const res = await fetch(base + p);
    assert.equal(res.status, 200, p);
  }
  const nf = await fetch(base + '/nope');
  assert.equal(nf.status, 404);
  assert.ok(!(await nf.text()).includes('node_modules'));
});

test('enforces maxParticipants and clamps playback rate', async () => {
  const room = await createRoom({ name: 'Cap' });
  const cfg = (await api('/api/config')).body;
  const host = await joinAs(room, 'Host', { hostToken: room.hostToken });
  await emit(host.s, 'playback:action', { action: 'source', source: { type: 'video', url: 'https://example.com/a.mp4' } });
  const rateRes = await emit(host.s, 'playback:action', { action: 'rate', rate: 10 });
  assert.equal(rateRes.ok, true);
  assert.equal(rateRes.state.rate, 2);

  for (let i = 1; i < cfg.maxParticipants; i++) {
    const g = await joinAs(room, `P${i}`);
    assert.equal(g.ack.ok, true);
  }
  const extra = await joinAs(room, 'Overflow');
  assert.equal(extra.ack.ok, false);
  assert.equal(extra.ack.code, 'full');
});

test('second tab with same clientId replaces older socket cleanly', async () => {
  const room = await createRoom();
  const tab1 = await joinAs(room, 'TabUser', { clientId: 'same-browser-id' });
  const replaced = once(tab1.s, 'room:replaced');
  const tab2 = await joinAs(room, 'TabUser', { clientId: 'same-browser-id' });
  await replaced;
  assert.equal(tab2.ack.ok, true);
  assert.equal(tab2.ack.rejoined, true);
  assert.equal(tab2.ack.you.pid, tab1.ack.you.pid);
});

test('live stream source can be cleared and auto-clears when sharer leaves', async () => {
  const room = await createRoom({ name: 'StreamRoom' });
  const host = await joinAs(room, 'Host', { hostToken: room.hostToken });
  const guest = await joinAs(room, 'Guest');

  const started = once(guest.s, 'playback:state', (s) => s.source?.type === 'stream');
  const res = await emit(host.s, 'playback:action', { action: 'source', source: { type: 'stream', title: 'One Piece' } });
  assert.equal(res.ok, true);
  assert.equal((await started).playing, true);

  // Sharer explicitly stops
  const cleared = once(guest.s, 'playback:state', (s) => s.source === null);
  assert.equal((await emit(host.s, 'playback:action', { action: 'source', source: null })).ok, true);
  assert.equal((await cleared).source, null);

  // Start again, then sharer leaves -> auto-cleared for remaining viewers
  await emit(host.s, 'playback:action', { action: 'source', source: { type: 'stream', title: 'One Piece' } });
  const autoCleared = once(guest.s, 'playback:state', (s) => s.source === null);
  host.s.emit('room:leave');
  assert.equal((await autoCleared).source, null);
});
