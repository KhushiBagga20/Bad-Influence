import { fileURLToPath } from 'node:url';
import express from 'express';
import { createServer } from 'node:http';
import { Server } from 'socket.io';
import { Hub } from './hub.js';

const app = express(), http = createServer(app);
const io = new Server(http, { cors: process.env.CLIENT_ORIGIN ? { origin: process.env.CLIENT_ORIGIN.split(',').map(s => s.trim()) } : undefined, maxHttpBufferSize: 8192 });
const hub = new Hub();
app.get('/health', (_, res) => res.json({ ok: true, rooms: hub.rooms.size }));
if (process.env.NODE_ENV === 'production') app.use(express.static(fileURLToPath(new URL('../../frontend/dist', import.meta.url))));
else {
    const { createServer: vite } = await import('vite');
    const server = await vite({ configFile: fileURLToPath(new URL('../../frontend/vite.config.ts', import.meta.url)), server: { middlewareMode: true }, appType: 'spa' });
    app.use(server.middlewares);
}

io.on('connection', socket => {
    let attempts = 0;
    hub.connect({ id: socket.id, send: (event, data) => socket.emit(event, data), kick: () => socket.disconnect(true) });
    socket.on('join', (data, reply) => {
        if (typeof reply !== 'function') return;
        if (++attempts > 30) return reply({ error: 'Too many attempts. Reconnect to try again.' });
        reply(hub.join(socket.id, data));
    });
    socket.on('input', data => hub.input(socket.id, data));
    socket.on('action', action => hub.action(socket.id, action));
    socket.on('leave', () => hub.leave(socket.id));
    socket.on('disconnect', () => hub.disconnect(socket.id));
});

// Rooms live in memory only: a restart closes them all.
let previous = Date.now();
setInterval(() => { const now = Date.now(); hub.tick(Math.min((now - previous) / 1000, 0.1)); previous = now; }, 1000 / 30);

const port = Number(process.env.PORT) || 3000;
http.listen(port, '0.0.0.0', () => console.log(`BAD INFLUENCE listening on http://localhost:${port}`));
