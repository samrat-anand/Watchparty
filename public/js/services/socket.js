// Socket.IO connection + server clock estimation.
// `io` is provided globally by /socket.io/socket.io.js

export function createSocket() {
  return window.io({
    transports: ['websocket', 'polling'],
    reconnection: true,
    reconnectionDelay: 500,
    reconnectionDelayMax: 4000,
  });
}

/** Estimates (server time − local time) using the lowest-RTT sample of several pings. */
export class ServerClock {
  offset = 0;
  rtt = 0;
  async sync(socket, samples = 6) {
    let best = null;
    for (let i = 0; i < samples; i++) {
      const t0 = performance.now();
      const wall0 = Date.now();
      const serverTime = await new Promise((res) => {
        const timer = setTimeout(() => res(null), 2000);
        socket.emit('time:sync', (t) => { clearTimeout(timer); res(t); });
      });
      if (serverTime == null) continue;
      const rtt = performance.now() - t0;
      if (!best || rtt < best.rtt) best = { rtt, offset: serverTime + rtt / 2 - (wall0 + rtt) };
      await new Promise((r) => setTimeout(r, 60));
    }
    if (best) {
      this.offset = best.offset;
      this.rtt = best.rtt;
    }
    return this;
  }
  /** Current server time in ms. */
  now() {
    return Date.now() + this.offset;
  }
}
