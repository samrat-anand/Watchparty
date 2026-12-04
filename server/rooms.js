import crypto from 'node:crypto';
import { config } from './config.js';

const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789'; // no look-alike chars
const rand = (n) => Array.from(crypto.randomBytes(n), (b) => ALPHABET[b % ALPHABET.length]).join('');
const token = () => crypto.randomBytes(18).toString('base64url');

export const CONTROL_MODES = ['host', 'everyone'];
export const SOURCE_TYPES = ['video', 'hls', 'file', 'net11', 'stream'];

export function clamp(n, min, max) {
  n = Number(n);
  if (!Number.isFinite(n)) return min;
  return Math.min(max, Math.max(min, n));
}

export function cleanName(value, fallback = 'Guest') {
  const s = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f<>]/g, '')
    .trim()
    .slice(0, 24);
  return s || fallback;
}

function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 32).toString('hex');
}

/**
 * Validate and normalise a media source sent by a client.
 * Returns null if invalid.
 */
export function validateSource(src) {
  if (!src || typeof src !== 'object') return null;
  const type = src.type;
  if (!SOURCE_TYPES.includes(type)) return null;
  const title = String(src.title ?? '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 120);
  let url = '';
  if (type !== 'file' && type !== 'stream') {
    try {
      const u = new URL(String(src.url ?? ''));
      if (!['http:', 'https:'].includes(u.protocol)) return null;
      if (type === 'net11' && !/(^|\.)net11\.cc$/i.test(u.hostname)) return null;
      url = u.toString().slice(0, 2000);
    } catch {
      return null;
    }
  }
  return {
    type,
    url,
    title: title || (type === 'file' ? 'Local file' : type === 'stream' ? 'Live tab stream' : url),
  };
}

export class Room {
  constructor({ id, name, controlMode = 'host', password = '', locked = false }) {
    this.id = id;
    this.name = cleanName(name, 'Watch Party').slice(0, 40);
    this.createdAt = Date.now();
    this.hostToken = token();
    this.hostPid = null;
    this.settings = { locked: !!locked, controlMode: CONTROL_MODES.includes(controlMode) ? controlMode : 'host' };
    this.passwordSalt = null;
    this.passwordHash = null;
    this.setPassword(password);
    /** @type {Map<string, any>} pid -> participant */
    this.participants = new Map();
    this.banned = new Set(); // secret clientIds
    this.chat = [];
    this.emptySince = Date.now();
    this.playback = { source: null, playing: false, position: 0, rate: 1, updatedAt: Date.now(), seq: 0, by: null, reason: 'init' };
  }

  // ---------- privacy ----------
  get hasPassword() {
    return !!this.passwordHash;
  }
  setPassword(password) {
    const p = String(password ?? '').slice(0, 64);
    if (!p) {
      this.passwordSalt = this.passwordHash = null;
      return;
    }
    this.passwordSalt = crypto.randomBytes(8).toString('hex');
    this.passwordHash = hashPassword(p, this.passwordSalt);
  }
  checkPassword(password) {
    if (!this.hasPassword) return true;
    const attempt = Buffer.from(hashPassword(String(password ?? '').slice(0, 64), this.passwordSalt));
    return crypto.timingSafeEqual(attempt, Buffer.from(this.passwordHash));
  }

  // ---------- participants ----------
  findByClientId(clientId) {
    for (const p of this.participants.values()) if (p.clientId === clientId) return p;
    return null;
  }
  findByCompanionKey(key) {
    for (const p of this.participants.values()) if (p.companionKey === key) return p;
    return null;
  }
  get connectedCount() {
    let n = 0;
    for (const p of this.participants.values()) if (p.connected) n++;
    return n;
  }
  get isFull() {
    return this.participants.size >= config.maxParticipants;
  }

  addParticipant({ clientId, name, socketId }) {
    const p = {
      pid: rand(8),
      clientId,
      companionKey: token(),
      name: cleanName(name),
      socketId,
      companionSocketIds: new Set(),
      connected: true,
      cam: false,
      mic: false,
      buffering: false,
      joinedAt: Date.now(),
      graceTimer: null,
    };
    this.participants.set(p.pid, p);
    this.emptySince = null;
    return p;
  }

  removeParticipant(pid) {
    const p = this.participants.get(pid);
    if (!p) return null;
    clearTimeout(p.graceTimer);
    this.participants.delete(pid);
    let hostChanged = false;
    if (this.hostPid === pid) {
      const next = [...this.participants.values()].filter((x) => x.connected).sort((a, b) => a.joinedAt - b.joinedAt)[0]
        ?? [...this.participants.values()].sort((a, b) => a.joinedAt - b.joinedAt)[0];
      this.hostPid = next ? next.pid : null;
      hostChanged = true;
    }
    if (this.participants.size === 0) this.emptySince = Date.now();
    return { participant: p, hostChanged };
  }

  isHost(pid) {
    return this.hostPid === pid;
  }
  canControl(pid) {
    return this.isHost(pid) || this.settings.controlMode === 'everyone';
  }

  publicParticipants() {
    return [...this.participants.values()]
      .sort((a, b) => a.joinedAt - b.joinedAt)
      .map((p) => ({
        pid: p.pid,
        name: p.name,
        host: p.pid === this.hostPid,
        connected: p.connected,
        cam: p.cam,
        mic: p.mic,
        buffering: p.buffering,
        companion: p.companionSocketIds.size > 0,
      }));
  }

  publicSettings() {
    return { ...this.settings, hasPassword: this.hasPassword };
  }

  summary() {
    return {
      id: this.id,
      name: this.name,
      count: this.participants.size,
      max: config.maxParticipants,
      locked: this.settings.locked,
      hasPassword: this.hasPassword,
      full: this.isFull,
    };
  }

  // ---------- chat ----------
  addChat(entry) {
    const msg = { id: crypto.randomUUID(), ts: Date.now(), ...entry };
    this.chat.push(msg);
    if (this.chat.length > config.chatHistory) this.chat.shift();
    return msg;
  }

  // ---------- playback ----------
  /** Authoritative current position in seconds, extrapolated from the last update. */
  positionAt(now = Date.now()) {
    const pb = this.playback;
    if (!pb.playing) return pb.position;
    return pb.position + ((now - pb.updatedAt) / 1000) * pb.rate;
  }

  /**
   * Apply a playback action. Returns the new state or null if invalid.
   * Positions from clients are clamped; the server timestamps everything so
   * clients can compensate for network latency.
   */
  applyPlayback(action, payload = {}, pid = null) {
    const pb = this.playback;
    const now = Date.now();
    switch (action) {
      case 'play':
      case 'pause':
      case 'seek': {
        if (!pb.source) return null;
        const position = payload.position == null ? this.positionAt(now) : clamp(payload.position, 0, 60 * 60 * 24);
        pb.position = position;
        if (action === 'play') pb.playing = true;
        if (action === 'pause') pb.playing = false;
        break;
      }
      case 'rate': {
        const rate = clamp(payload.rate, 0.25, 2);
        pb.position = this.positionAt(now);
        pb.rate = rate;
        break;
      }
      case 'source': {
        if (payload.source === null) {
          pb.source = null;
          pb.position = 0;
          pb.playing = false;
          pb.rate = 1;
          break;
        }
        const source = validateSource(payload.source);
        if (!source) return null;
        pb.source = source;
        pb.position = 0;
        pb.playing = source.type === 'stream';
        pb.rate = 1;
        break;
      }
      default:
        return null;
    }
    pb.updatedAt = now;
    pb.seq += 1;
    pb.by = pid;
    pb.reason = action;
    return this.snapshot(now);
  }

  snapshot(now = Date.now()) {
    return { ...this.playback, serverTime: now };
  }
}

export class RoomStore {
  constructor() {
    /** @type {Map<string, Room>} */
    this.rooms = new Map();
    this.sweeper = setInterval(() => this.sweep(), 60_000);
    this.sweeper.unref?.();
  }

  create(opts) {
    let id;
    do id = `${rand(3)}-${rand(4)}-${rand(3)}`;
    while (this.rooms.has(id));
    const room = new Room({ id, ...opts });
    this.rooms.set(id, room);
    return room;
  }

  get(id) {
    return this.rooms.get(String(id ?? '').toLowerCase());
  }

  sweep() {
    const now = Date.now();
    for (const [id, room] of this.rooms) {
      if (room.participants.size === 0 && room.emptySince && now - room.emptySince > config.emptyRoomTtlMs) {
        this.rooms.delete(id);
      }
    }
  }

  close() {
    clearInterval(this.sweeper);
  }
}
