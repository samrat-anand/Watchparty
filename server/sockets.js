import { config } from './config.js';
import { cleanName } from './rooms.js';

const ch = (id) => `room:${id}`; // full room traffic (real participants only)
const sy = (id) => `sync:${id}`; // playback traffic (participants + companion scripts)

/** Tiny token bucket so a single socket can't flood the room. */
function bucket(capacity, refillMs) {
  let tokens = capacity;
  let last = Date.now();
  return () => {
    const now = Date.now();
    tokens = Math.min(capacity, tokens + (now - last) / refillMs);
    last = now;
    if (tokens < 1) return false;
    tokens -= 1;
    return true;
  };
}

const isStr = (v, max = 200) => typeof v === 'string' && v.length <= max;

export function registerSockets(io, store) {
  const emitParticipants = (room) => io.to(ch(room.id)).emit('room:participants', { participants: room.publicParticipants(), hostPid: room.hostPid });

  const systemMessage = (room, text) => {
    const msg = room.addChat({ system: true, text });
    io.to(ch(room.id)).emit('chat:message', msg);
  };

  function dropParticipant(room, pid, reason) {
    const res = room.removeParticipant(pid);
    if (!res) return;
    for (const cid of res.participant.companionSocketIds) io.sockets.sockets.get(cid)?.disconnect(true);
    systemMessage(room, `${res.participant.name} ${reason}`);
    if (res.hostChanged && room.hostPid) {
      const host = room.participants.get(room.hostPid);
      systemMessage(room, `${host.name} is now the host`);
    }
    if (room.playback.source?.type === 'stream' && room.playback.by === pid) {
      const state = room.applyPlayback('source', { source: null }, pid);
      io.to(sy(room.id)).emit('playback:state', state);
    }
    emitParticipants(room);
    io.to(ch(room.id)).emit('rtc:peer-left', { pid });
  }

  io.on('connection', (socket) => {
    const chatLimit = bucket(5, 1500);
    const actionLimit = bucket(30, 200);
    const signalLimit = bucket(400, 25);
    /** @type {{room: any, pid: string, kind: 'user'|'companion'} | null} */
    let ctx = null;

    const me = () => (ctx ? ctx.room.participants.get(ctx.pid) : null);
    const asUser = () => (ctx && ctx.kind === 'user' ? ctx : null);

    socket.on('time:sync', (ack) => typeof ack === 'function' && ack(Date.now()));

    // ------------------------------------------------------------------ join
    socket.on('room:join', (data, ack) => {
      if (typeof ack !== 'function') return;
      if (ctx) return ack({ ok: false, error: 'Already joined' });
      if (!data || !isStr(data.roomId, 40) || !isStr(data.clientId, 80) || !data.clientId) return ack({ ok: false, error: 'Bad request' });

      const room = store.get(data.roomId);
      if (!room) return ack({ ok: false, error: 'This room does not exist or has ended.', code: 'not_found' });
      if (room.banned.has(data.clientId)) return ack({ ok: false, error: 'You were removed from this room.', code: 'banned' });

      const isOwner = isStr(data.hostToken, 100) && data.hostToken === room.hostToken;
      let participant = room.findByClientId(data.clientId);
      const rejoining = !!participant;

      if (!rejoining) {
        if (!isOwner) {
          if (room.settings.locked) return ack({ ok: false, error: 'This room is locked by the host.', code: 'locked' });
          if (room.hasPassword && !room.checkPassword(data.password)) {
            return ack({ ok: false, error: data.password ? 'Wrong password.' : 'This room needs a password.', code: 'password' });
          }
        }
        if (room.isFull) return ack({ ok: false, error: `Room is full (${config.maxParticipants} max).`, code: 'full' });
        participant = room.addParticipant({ clientId: data.clientId, name: data.name, socketId: socket.id });
      } else {
        // Same person, new socket (reconnect or second tab). Kick the stale socket.
        clearTimeout(participant.graceTimer);
        if (participant.socketId !== socket.id) {
          const old = io.sockets.sockets.get(participant.socketId);
          if (old && old.connected) old.emit('room:replaced');
          old?.disconnect(true);
        }
        participant.socketId = socket.id;
        participant.connected = true;
        participant.name = cleanName(data.name, participant.name);
      }

      if (isOwner || !room.hostPid) {
        room.hostPid = participant.pid;
      }

      participant.cam = !!data.media?.cam;
      participant.mic = !!data.media?.mic;
      ctx = { room, pid: participant.pid, kind: 'user' };
      socket.join(ch(room.id));
      socket.join(sy(room.id));

      if (!rejoining) systemMessage(room, `${participant.name} joined`);
      emitParticipants(room);

      ack({
        ok: true,
        rejoined: rejoining,
        serverTime: Date.now(),
        you: { pid: participant.pid, companionKey: participant.companionKey },
        room: { id: room.id, name: room.name, settings: room.publicSettings(), hostPid: room.hostPid },
        participants: room.publicParticipants(),
        playback: room.snapshot(),
        chat: room.chat,
        maxParticipants: config.maxParticipants,
      });
    });

    // ------------------------------------------------- companion (Net11 tab)
    socket.on('companion:join', (data, ack) => {
      if (typeof ack !== 'function') return;
      if (ctx) return ack({ ok: false, error: 'Already joined' });
      if (!data || !isStr(data.roomId, 40) || !isStr(data.key, 80)) return ack({ ok: false, error: 'Bad request' });
      const room = store.get(data.roomId);
      const participant = room?.findByCompanionKey(data.key);
      if (!room || !participant) return ack({ ok: false, error: 'Invalid companion code or room has ended.' });
      ctx = { room, pid: participant.pid, kind: 'companion' };
      participant.companionSocketIds.add(socket.id);
      socket.join(sy(room.id));
      emitParticipants(room);
      ack({ ok: true, serverTime: Date.now(), name: participant.name, host: room.isHost(participant.pid), playback: room.snapshot() });
    });

    // -------------------------------------------------------------- playback
    socket.on('playback:action', (data, ack) => {
      const reply = typeof ack === 'function' ? ack : () => {};
      if (!ctx || !data || !isStr(data.action, 12)) return reply({ ok: false });
      if (!actionLimit()) return reply({ ok: false, error: 'rate_limited' });
      const { room, pid } = ctx;
      if (!room.canControl(pid)) return reply({ ok: false, error: 'not_allowed', state: room.snapshot() });
      const state = room.applyPlayback(data.action, data, pid);
      if (!state) return reply({ ok: false, error: 'invalid' });
      if (data.action === 'source') {
        for (const p of room.participants.values()) p.buffering = false;
        systemMessage(room, state.source ? `${me().name} loaded “${state.source.title}”` : `${me().name} stopped playback`);
        emitParticipants(room);
      }
      // Everyone (including the sender) gets the authoritative state.
      io.to(sy(room.id)).emit('playback:state', state);
      reply({ ok: true, state });
    });

    socket.on('playback:sync', (ack) => {
      if (typeof ack === 'function' && ctx) ack({ serverTime: Date.now(), state: ctx.room.snapshot() });
    });

    socket.on('playback:buffering', (value) => {
      const p = me();
      if (!p) return;
      const b = !!value;
      if (p.buffering === b) return;
      p.buffering = b;
      emitParticipants(ctx.room);
    });

    // ------------------------------------------------------------------ chat
    socket.on('chat:send', (data) => {
      const c = asUser();
      if (!c || !data || typeof data.text !== 'string') return;
      const text = data.text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim().slice(0, 1000);
      if (!text || !chatLimit()) return;
      const p = me();
      const msg = c.room.addChat({ pid: p.pid, name: p.name, text });
      io.to(ch(c.room.id)).emit('chat:message', msg);
    });

    // ----------------------------------------------------------- media state
    socket.on('media:state', (data) => {
      const c = asUser();
      const p = me();
      if (!c || !p || !data) return;
      p.cam = !!data.cam;
      p.mic = !!data.mic;
      emitParticipants(c.room);
    });

    // ------------------------------------------------------ WebRTC signaling
    socket.on('rtc:signal', (data) => {
      const c = asUser();
      if (!c || !data || !isStr(data.to, 20) || !signalLimit()) return;
      const target = c.room.participants.get(data.to);
      if (!target || !target.connected) return;
      io.to(target.socketId).emit('rtc:signal', { from: c.pid, data: data.data });
    });

    // ---------------------------------------------------------- host actions
    socket.on('room:settings', (data, ack) => {
      const reply = typeof ack === 'function' ? ack : () => {};
      const c = asUser();
      if (!c || !c.room.isHost(c.pid) || !data) return reply({ ok: false });
      const { room } = c;
      if (typeof data.locked === 'boolean') room.settings.locked = data.locked;
      if (data.controlMode === 'host' || data.controlMode === 'everyone') room.settings.controlMode = data.controlMode;
      if (typeof data.password === 'string') room.setPassword(data.password);
      if (typeof data.name === 'string' && data.name.trim()) room.name = cleanName(data.name, room.name).slice(0, 40);
      io.to(ch(room.id)).emit('room:settings', { name: room.name, settings: room.publicSettings() });
      reply({ ok: true });
    });

    socket.on('room:kick', (data) => {
      const c = asUser();
      if (!c || !c.room.isHost(c.pid) || !data || data.pid === c.pid) return;
      const target = c.room.participants.get(data.pid);
      if (!target) return;
      c.room.banned.add(target.clientId);
      const s = io.sockets.sockets.get(target.socketId);
      s?.emit('room:kicked');
      dropParticipant(c.room, target.pid, 'was removed by the host');
      s?.disconnect(true);
    });

    socket.on('room:transfer', (data) => {
      const c = asUser();
      if (!c || !c.room.isHost(c.pid) || !data) return;
      const target = c.room.participants.get(data.pid);
      if (!target || !target.connected) return;
      c.room.hostPid = target.pid;
      systemMessage(c.room, `${target.name} is now the host`);
      emitParticipants(c.room);
    });

    // ----------------------------------------------------------------- leave
    socket.on('room:leave', () => {
      const c = asUser();
      if (!c) return;
      const { room, pid } = c;
      ctx = null;
      socket.leave(ch(room.id));
      socket.leave(sy(room.id));
      dropParticipant(room, pid, 'left');
    });

    socket.on('disconnect', () => {
      if (!ctx) return;
      const { room, pid, kind } = ctx;
      const p = room.participants.get(pid);
      if (!p) return;
      if (kind === 'companion') {
        p.companionSocketIds.delete(socket.id);
        emitParticipants(room);
        return;
      }
      // Ignore if this participant already moved to a newer socket.
      if (p.socketId !== socket.id) return;
      p.connected = false;
      p.buffering = false;
      emitParticipants(room);
      io.to(ch(room.id)).emit('rtc:peer-left', { pid });
      p.graceTimer = setTimeout(() => {
        if (!p.connected) dropParticipant(room, pid, 'disconnected');
      }, config.reconnectGraceMs);
    });
  });
}
