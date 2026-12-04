function parseIceServers() {
  if (process.env.ICE_SERVERS) {
    try {
      const parsed = JSON.parse(process.env.ICE_SERVERS);
      if (Array.isArray(parsed)) return parsed;
    } catch {
      console.warn('[config] ICE_SERVERS is not valid JSON, falling back to defaults');
    }
  }
  return [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
  ];
}

export const config = {
  port: Number(process.env.PORT) || 3000,
  /** WebRTC mesh gets expensive quickly; 8 is a sensible ceiling. */
  maxParticipants: Number(process.env.MAX_PARTICIPANTS) || 8,
  /** How long a dropped participant keeps their seat (and host role) while reconnecting. */
  reconnectGraceMs: Number(process.env.RECONNECT_GRACE_MS) || 20_000,
  /** Empty rooms are deleted after this long. */
  emptyRoomTtlMs: Number(process.env.EMPTY_ROOM_TTL_MS) || 10 * 60_000,
  chatHistory: 200,
  /** Rooms one IP may create per minute. */
  createLimitPerMinute: Number(process.env.CREATE_LIMIT) || 10,
  iceServers: parseIceServers(),
};
