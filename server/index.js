import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { Server } from 'socket.io';
import { config } from './config.js';
import { RoomStore, cleanName } from './rooms.js';
import { registerSockets } from './sockets.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

export function createApp() {
  const app = express();
  const server = http.createServer(app);
  const io = new Server(server, { cors: { origin: true, methods: ['GET', 'POST'] }, pingInterval: 10_000, pingTimeout: 8_000 });
  const store = new RoomStore();
  registerSockets(io, store);

  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(self), microphone=(self), fullscreen=(self)');
    next();
  });
  app.use(express.json({ limit: '4kb' }));

  // --- tiny per-IP limiter for room creation
  const hits = new Map();
  const createLimiter = (req, res, next) => {
    const now = Date.now();
    const list = (hits.get(req.ip) ?? []).filter((t) => now - t < 60_000);
    if (list.length >= config.createLimitPerMinute) return res.status(429).json({ error: 'Too many rooms created. Try again in a minute.' });
    list.push(now);
    hits.set(req.ip, list);
    next();
  };

  // ------------------------------------------------------------------ API
  app.get('/api/config', (_req, res) => res.json({ iceServers: config.iceServers, maxParticipants: config.maxParticipants }));

  app.post('/api/rooms', createLimiter, (req, res) => {
    const b = req.body ?? {};
    const room = store.create({
      name: cleanName(b.name, 'Watch Party'),
      controlMode: b.controlMode,
      password: typeof b.password === 'string' ? b.password : '',
      locked: false,
    });
    res.status(201).json({ id: room.id, hostToken: room.hostToken, name: room.name });
  });

  app.get('/api/rooms/:id', (req, res) => {
    const room = store.get(req.params.id);
    if (!room) return res.status(404).json({ exists: false });
    res.json({ exists: true, ...room.summary() });
  });

  // ---------------------------------------------------------------- pages
  app.use('/vendor/hls.js', express.static(path.join(root, 'node_modules/hls.js/dist/hls.min.js')));
  app.get('/companion/net11-watch-party.user.js', (_req, res) => {
    res.type('application/javascript').sendFile('companion/net11-watch-party.user.js', { root });
  });
  app.use(express.static(path.join(root, 'public'), { extensions: ['html'] }));
  app.get('/r/:id', (_req, res) => res.sendFile('public/room.html', { root }));
  app.use((_req, res) => res.status(404).sendFile('public/404.html', { root }));
  // Never leak stack traces / filesystem paths.
  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    console.error(err);
    res.status(err.status || 500).type('text').send('Something went wrong.');
  });

  return { app, server, io, store };
}

// Start when executed directly
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { server } = createApp();
  server.listen(config.port, () => {
    console.log(`\n  Net11 Watch Party running → http://localhost:${config.port}\n`);
  });
}

