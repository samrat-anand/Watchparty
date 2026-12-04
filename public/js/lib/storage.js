// Persistent client-side state (localStorage with graceful fallback).
const mem = new Map();
const get = (k) => { try { return localStorage.getItem(k); } catch { return mem.get(k) ?? null; } };
const set = (k, v) => { try { localStorage.setItem(k, v); } catch { mem.set(k, v); } };

/** Secret per-browser id used to reclaim your seat after a reconnect. Never shown to other users. */
export function clientId() {
  let id = get('wp.clientId');
  if (!id) {
    id = crypto.randomUUID();
    set('wp.clientId', id);
  }
  return id;
}

export const getName = () => get('wp.name') || '';
export const setName = (n) => set('wp.name', n);

const json = (k, fallback) => { try { return JSON.parse(get(k)) ?? fallback; } catch { return fallback; } };

export function recentRooms() {
  return json('wp.recent', []);
}
export function rememberRoom({ id, name }) {
  const list = recentRooms().filter((r) => r.id !== id);
  list.unshift({ id, name, ts: Date.now() });
  set('wp.recent', JSON.stringify(list.slice(0, 6)));
}
export function forgetRoom(id) {
  set('wp.recent', JSON.stringify(recentRooms().filter((r) => r.id !== id)));
}

/** Host tokens prove you created the room (survive page refreshes / host seat loss). */
export const hostToken = (roomId) => get(`wp.host.${roomId}`);
export const setHostToken = (roomId, token) => set(`wp.host.${roomId}`, token);

export function getPrefs() {
  return json('wp.prefs', { layout: 'grid' });
}
export function setPref(key, value) {
  set('wp.prefs', JSON.stringify({ ...getPrefs(), [key]: value }));
}

/** Pull a room code out of either a bare code or a full invite link. */
export function parseRoomCode(input) {
  const s = String(input ?? '').trim();
  const m = s.match(/([a-z0-9]{3}-[a-z0-9]{4}-[a-z0-9]{3})/i);
  return m ? m[1].toLowerCase() : null;
}
