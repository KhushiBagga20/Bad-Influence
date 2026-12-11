/**
 * How this page reaches a game, and the latest state it was sent. Four ways to play:
 * - server: a game server (VITE_SERVER_URL, a `?server=` link, or the server that served this page);
 * - solo: the whole simulation runs in this tab, against bots;
 * - peer host: this tab runs the match and friends connect straight to it (WebRTC via PeerJS);
 * - peer guest: this tab connects to a friend's tab.
 * The simulation code is the same in every case (backend/src/hub.ts and game-room.ts).
 */
import type { Socket } from 'socket.io-client';
import type { DataConnection, Peer as PeerType } from 'peerjs';
import type { Player, Point, State } from '../../shared/rules.js';
import type { Hub } from '../../backend/src/hub.js';
import { DeltaEncoder, Timeline, decode } from './netcode.js';

export type Mode = 'server' | 'solo' | 'host' | 'guest';
type Session = { code: string; token: string; name: string; mode: Mode };
type Reply = { id: string; token: string; code: string };
const PREFIX = 'petty-theft-v1-';
const env = (import.meta as any).env;
const ok = (u: string | null) => { try { return !!u && /^https?:$/.test(new URL(u).protocol); } catch { return false; } };

/** A game server to use, if any: a `?server=` link (kept for this tab), else the build-time VITE_SERVER_URL. */
export const serverUrl = (() => {
    const fromLink = new URLSearchParams(location.search).get('server');
    if (ok(fromLink)) { try { sessionStorage.setItem('petty-server', fromLink!); } catch { } return fromLink!; }
    let kept: string | null = null;
    try { kept = sessionStorage.getItem('petty-server'); } catch { }
    return ok(kept) ? kept! : env.VITE_SERVER_URL || undefined;
})();

const read = (k: string) => { try { return sessionStorage.getItem(k); } catch { return null; } };
export const store = {
    state: null as State | null,
    myId: '',
    snapshotAt: 0,
    mode: null as Mode | null,
    connected: false,
    /** Only meaningful in server mode: the configured server can't be reached. */
    unreachable: false,
    session: (() => { try { return JSON.parse(read('petty-session') || 'null') as Session | null; } catch { return null; } })(),
    aim: Math.PI / 2,
    usingMouse: false,
    follow: 0,
};
export const me = (): Player | undefined => store.state?.players.find(p => p.id === store.myId);

const listeners = { state: new Set<() => void>(), notice: new Set<(s: string) => void>(), connection: new Set<() => void>() };
export const onState = (f: () => void) => listeners.state.add(f);
export const onNotice = (f: (s: string) => void) => listeners.notice.add(f);
export const onConnection = (f: () => void) => listeners.connection.add(f);
const saveSession = (s: Session | null) => { store.session = s; try { s ? sessionStorage.setItem('petty-session', JSON.stringify(s)) : sessionStorage.removeItem('petty-session'); } catch { } };
const changed = () => listeners.connection.forEach(f => f());
/** Everyone's recent positions, for drawing them smoothly a moment in the past. */
export const timeline = new Timeline();
let rtt = 0;
const sentAt = new Map<number, number>();
/** How far in the past this screen shows other players (ms): the host checks shots against that moment. */
export const lagMs = () => Math.round(timeline.delay() + (store.mode === 'guest' || store.mode === 'server' ? rtt / 2 : 0));
/** Peer hosts send only what changed; rebuild the full state from the last one. */
function receive(msg: any) {
    const s: State = decode(store.state, msg);
    const before = store.state?.message, now = performance.now();
    store.state = s; store.snapshotAt = now;
    const at = new Map<string, Point>();
    for (const p of s.players) if (!p.hidden) at.set(p.id, { x: p.x, y: p.y });
    for (const q of s.props) at.set(q.id, { x: q.x, y: q.y });
    timeline.push(now, s.tick, at);
    // Round trip: the host's ack says which input it has applied, and for how long.
    const mine = s.players.find(p => p.id === store.myId);
    if (mine?.ack !== undefined && sentAt.has(mine.ack)) {
        const sample = now - sentAt.get(mine.ack)! - (mine.ackT ?? 0) * 1000;
        if (sample >= 0 && sample < 2000) rtt += (sample - rtt) * 0.2;
        for (const k of sentAt.keys()) if (k < mine.ack) sentAt.delete(k);
    }
    if (s.message && s.message !== before) listeners.notice.forEach(f => f(s.message));
    listeners.state.forEach(f => f());
}
const notice = (m: string) => listeners.notice.forEach(f => f(m));
function endGame(message?: string) {
    saveSession(null);
    store.state = null; store.myId = ''; store.mode = null;
    listeners.state.forEach(f => f());
    // After the title screen is back, so the message lands in it.
    if (message) setTimeout(() => notice(message), 0);
}

// ---- transports ---------------------------------------------------------------------------------
/** What the rest of the client talks to, whichever way the game is reached. */
type Channel = { send(event: 'input' | 'action' | 'leave', data?: unknown): void; join(data: object): Promise<any>; close(): void };
let channel: Channel | null = null;

/** Is there a game server? An explicit address, or the page's own origin answering /health. */
let serverCheck: Promise<string | null> | null = null;
export function findServer() {
    return serverCheck ??= (async () => {
        if (serverUrl) return serverUrl;
        try { const r = await fetch('/health', { cache: 'no-store' }); if (r.ok && (await r.json()).ok) return location.origin; } catch { }
        return null;
    })();
}
/** `?p2p` forces peer mode even where a server exists (for testing). */
const forcePeer = new URLSearchParams(location.search).has('p2p');

async function serverChannel(url: string): Promise<Channel> {
    const { io } = await import('socket.io-client');
    const socket: Socket = io(url, { reconnectionDelayMax: 4000 });
    socket.on('connect', () => {
        store.connected = true; store.unreachable = false; changed();
        if (store.session?.mode === 'server' && store.myId) socket.emit('join', { code: store.session.code, token: store.session.token, name: store.session.name }, (r: any) => { if (r?.error) endGame(); });
    });
    socket.on('connect_error', () => { store.connected = false; store.unreachable = true; changed(); });
    socket.on('disconnect', () => { store.connected = false; changed(); });
    socket.on('state', receive);
    socket.on('notice', notice);
    await new Promise<void>((resolve, reject) => {
        if (socket.connected) return resolve();
        const t = setTimeout(() => reject(Error('Can’t reach the game server. Check your connection, or that the server is running.')), 8000);
        socket.once('connect', () => { clearTimeout(t); resolve(); });
    });
    return {
        send: (event, data) => socket.emit(event, data),
        join: data => new Promise((resolve, reject) => socket.timeout(6000).emit('join', data, (err: Error | null, r: any) => err ? reject(Error('The game server didn’t answer. Try again in a moment.')) : r?.error ? reject(Error(r.error)) : resolve(r))),
        close: () => socket.disconnect(),
    };
}

/**
 * Runs a Hub in this tab. A worker drives the clock, so the match keeps running at full speed even if this tab
 * is in the background (browsers slow down timers in hidden tabs, not in workers).
 */
async function localHub(code?: string) {
    const { Hub } = await import('../../backend/src/hub.js');
    const hub: Hub = new Hub({ code, maxRooms: 1, vacancyMs: 1e12 });
    const local = 'local';
    hub.connect({ id: local, send: (event, data) => event === 'state' ? receive(structuredClone(data) as State) : notice(data as string) });
    let last = performance.now(), carry = 0;
    const step = () => {
        const now = performance.now();
        carry = Math.min(carry + (now - last) / 1000, 1); last = now;
        let n = 0;
        while (carry >= 1 / 30 && n++ < 30) { hub.tick(1 / 30); carry -= 1 / 30; }
    };
    let stop: () => void;
    try {
        const worker = new Worker(URL.createObjectURL(new Blob(['setInterval(() => postMessage(0), 33)'], { type: 'text/javascript' })));
        worker.onmessage = step; stop = () => worker.terminate();
    } catch { const t = setInterval(step, 33); stop = () => clearInterval(t); }
    const channel: Channel = {
        send: (event, data) => event === 'input' ? hub.input(local, data) : event === 'action' ? hub.action(local, data) : hub.leave(local),
        join: async data => { const r = hub.join(local, data) as any; if (r.error) throw Error(r.error); return r; },
        close: () => stop(),
    };
    return { hub, channel };
}

/**
 * How browsers find a route to each other. STUN works out each player's public address, which is enough on most
 * home networks. When a direct route is impossible (mobile data, strict school or office Wi-Fi), a TURN relay
 * passes the traffic through instead. Relays need an account, so they come from the build environment:
 * - VITE_TURN_URLS (comma-separated `turn:`/`turns:` URLs) with VITE_TURN_USERNAME and VITE_TURN_CREDENTIAL, or
 * - VITE_ICE_SERVERS_URL, an address that returns a JSON list of ICE servers (as Metered's credentials API does).
 * These end up in the page, as relay logins always do for browser games; use a provider's per-app credentials.
 */
const STUN: RTCIceServer[] = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }];
export function staticTurn(e: Record<string, string | undefined> = env): RTCIceServer[] {
    const urls = (e.VITE_TURN_URLS ?? '').split(',').map(u => u.trim()).filter(u => /^turns?:/.test(u));
    return urls.length ? [{ urls, username: e.VITE_TURN_USERNAME ?? '', credential: e.VITE_TURN_CREDENTIAL ?? '' }] : [];
}
let iceServers: Promise<RTCIceServer[]> | null = null;
const getIceServers = () => iceServers ??= (async () => {
    const list = [...STUN, ...staticTurn()];
    const url = env.VITE_ICE_SERVERS_URL;
    if (url) try {
        const r = await fetch(url, { signal: AbortSignal.timeout(4000) });
        const fetched = await r.json();
        if (Array.isArray(fetched)) list.push(...fetched.filter((s: any) => s && (typeof s.urls === 'string' || Array.isArray(s.urls))));
    } catch { iceServers = null; } // try again next time
    return list;
})();
export const hasRelay = () => !!(staticTurn().length || env.VITE_ICE_SERVERS_URL);

async function newPeer(id?: string): Promise<PeerType> {
    const [{ Peer }, ice] = await Promise.all([import('peerjs'), getIceServers()]);
    return new Promise((resolve, reject) => {
        const opts = { debug: 0, config: { iceServers: ice } };
        const peer = id ? new Peer(id, opts) : new Peer(opts);
        const t = setTimeout(() => { peer.destroy(); reject(Error('Couldn’t reach the matchmaking service. Check your connection and try again.')); }, 10000);
        peer.once('open', () => { clearTimeout(t); resolve(peer); });
        peer.once('error', (e: any) => { clearTimeout(t); peer.destroy(); reject(e?.type === 'unavailable-id' ? Object.assign(Error('code taken'), { taken: true }) : Error('Couldn’t reach the matchmaking service. Check your connection and try again.')); });
    });
}
const randomCode = () => Array.from({ length: 4 }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ'[Math.floor(Math.random() * 24)]).join('');

/** Host in this tab: run the hub locally and accept friends over WebRTC. */
async function hostChannel(): Promise<Channel> {
    let peer: PeerType | null = null, code = '';
    for (let tries = 0; tries < 5 && !peer; tries++) {
        code = randomCode();
        try { peer = await newPeer(PREFIX + code.toLowerCase()); } catch (e: any) { if (!e.taken) throw e; }
    }
    if (!peer) throw Error('Couldn’t get a room code. Try again.');
    const { hub, channel } = await localHub(code);
    peer.on('connection', (conn: DataConnection) => {
        const id = 'peer:' + conn.connectionId, encoder = new DeltaEncoder();
        conn.on('open', () => hub.connect({
            id,
            // Every update the host makes (15 a second), with only what changed since this friend's last one.
            send: (event, data) => {
                if (!conn.open) return;
                conn.send({ t: event, d: event === 'state' ? encoder.encode(data as State) : data });
            },
            kick: () => conn.close(),
        }));
        conn.on('data', (msg: any) => {
            if (!msg || typeof msg !== 'object') return;
            if (msg.t === 'join') { encoder.reset(); const r = hub.join(id, msg.d); conn.send({ t: 'reply', rid: msg.rid, d: r }); }
            else if (msg.t === 'input') hub.input(id, msg.d);
            else if (msg.t === 'action') hub.action(id, msg.d);
            else if (msg.t === 'leave') hub.leave(id);
        });
        conn.on('close', () => hub.disconnect(id));
        conn.on('error', () => hub.disconnect(id));
    });
    // The matchmaking link can drop; reconnect so new friends can still find this room.
    peer.on('disconnected', () => { try { peer!.reconnect(); } catch { } });
    return { ...channel, join: data => channel.join({ ...data, create: true }), close: () => { channel.close(); peer!.destroy(); } };
}

/** For testing on one machine: `?lag=120` delays everything a guest sends and receives by that many ms. */
const fakeLag = Math.min(1000, Number(new URLSearchParams(location.search).get('lag')) || 0);
let lagDue = 0;
// Jittery, but in order, like the real connection.
const later = (f: () => void) => { if (!fakeLag) return f(); const now = performance.now(); lagDue = Math.max(lagDue, now + fakeLag * (0.85 + Math.random() * 0.3)); setTimeout(f, lagDue - now); };
/** Connect to a friend's tab that is hosting `code`. */
async function guestChannel(code: string): Promise<Channel> {
    const peer = await newPeer();
    const conn = peer.connect(PREFIX + code.toLowerCase(), { reliable: true, serialization: 'json' });
    const pending = new Map<number, (r: any) => void>();
    let rid = 0, closing = false;
    await new Promise<void>((resolve, reject) => {
        // The code was found if the host's browser started answering; after that, a failure is the network's.
        let reached = false;
        const fail = (why: string) => { clearTimeout(t); peer.destroy(); reject(Error(why)); };
        const blocked = () => 'Found the crew but couldn’t connect to the host. One of your networks blocks direct connections; try mobile data or another Wi-Fi'
            + (hasRelay() ? ', or try again.' : ', or ask whoever runs the site to add a relay (see the README).');
        const t = setTimeout(() => fail(reached ? blocked() : 'No crew with that code, or the host has left. Check the four letters.'), hasRelay() ? 20000 : 15000);
        conn.once('open', () => { clearTimeout(t); resolve(); });
        conn.on('iceStateChanged', state => { if (state === 'checking') reached = true; else if (state === 'failed') fail(blocked()); });
        peer.on('error', (e: any) => { if (e?.type === 'peer-unavailable') fail('No crew with that code, or the host has left. Check the four letters.'); });
    });
    store.connected = true; changed();
    conn.on('data', (msg: any) => later(() => {
        if (msg?.t === 'state') receive(msg.d);
        else if (msg?.t === 'notice') notice(msg.d);
        else if (msg?.t === 'reply') { pending.get(msg.rid)?.(msg.d); pending.delete(msg.rid); }
    }));
    conn.on('close', () => { if (!closing) { channel = null; endGame('The host closed the game.'); } peer.destroy(); });
    return {
        send: (event, data) => later(() => { if (conn.open) conn.send({ t: event, d: data }); }),
        join: data => new Promise((resolve, reject) => {
            const id = ++rid;
            const t = setTimeout(() => { pending.delete(id); reject(Error('The host didn’t answer. Try again.')); }, 8000);
            pending.set(id, r => { clearTimeout(t); r?.error ? reject(Error(r.error)) : resolve(r); });
            conn.send({ t: 'join', rid: id, d: data });
        }),
        close: () => { closing = true; conn.close(); peer.destroy(); },
    };
}

// ---- public API ---------------------------------------------------------------------------------
type JoinData = { create?: boolean; solo?: boolean; code?: string; token?: string; name: string; color?: string; fillBots?: boolean };
/** Start or join a game: solo in this tab, through a game server if there is one, otherwise peer-to-peer. */
export async function join(data: JoinData): Promise<Reply> {
    channel?.close(); channel = null; timeline.reset();
    let mode: Mode;
    if (data.solo) { mode = 'solo'; channel = (await localHub()).channel; store.connected = true; }
    else {
        const server = forcePeer ? null : await findServer();
        if (server) { mode = 'server'; channel = await serverChannel(server); }
        else if (data.create) { mode = 'host'; channel = await hostChannel(); store.connected = true; }
        else { mode = 'guest'; channel = await guestChannel(String(data.code ?? '').toUpperCase()); }
    }
    store.mode = mode; changed();
    const { solo, ...rest } = data;
    const reply: Reply = await channel.join(mode === 'solo' ? { ...rest, create: true } : rest);
    store.myId = reply.id;
    // Solo and hosted games live in this tab, so a reload can't come back to them.
    saveSession(mode === 'server' || mode === 'guest' ? { code: reply.code, token: reply.token, name: data.name, mode } : null);
    return reply;
}
/** After a reload: rejoin the same seat through the server or the same host tab. */
export async function resume() {
    const s = store.session;
    if (!s) return;
    try { await join({ code: s.code, token: s.token, name: s.name }); } catch { saveSession(null); }
}
export const act = (action: string) => channel?.send('action', action);
let lastMove = '', lastAim = '', lastSent = 0, seq = 0;
/**
 * Movement intent (and aim for police). A change of direction goes at once; otherwise it's repeated every 50 ms
 * while moving (each with a new number, so the host can say exactly which input it has applied) and every
 * 250 ms when still. Returns the number of the input now in effect.
 */
export function sendInput(x: number, y: number, aim?: number) {
    const move = `${x.toFixed(2)},${y.toFixed(2)}`, aimKey = aim?.toFixed(2) ?? '', now = performance.now();
    const still = Math.hypot(x, y) < 0.05;
    if (move === lastMove && now - lastSent < (still && aimKey === lastAim ? 250 : 50)) return seq;
    lastMove = move; lastAim = aimKey; lastSent = now;
    seq++; sentAt.set(seq, now);
    if (sentAt.size > 200) sentAt.delete(sentAt.keys().next().value!);
    channel?.send('input', { x, y, aim, seq });
    return seq;
}
export function leave() {
    channel?.send('leave');
    // A host leaving closes the room for everyone.
    if (store.mode !== 'server') { channel?.close(); channel = null; }
    endGame();
}
/** The link to share: this page with the room code filled in (and the server address when it came from a link). */
export const inviteUrl = (code?: string) => {
    const q = new URLSearchParams();
    if (serverUrl && serverUrl !== env.VITE_SERVER_URL) q.set('server', serverUrl);
    if (code) q.set('join', code);
    const s = q.toString();
    return location.origin + '/' + (s ? '?' + s : '');
};
/** Warn the host before closing the tab that the match lives in. */
addEventListener('beforeunload', e => { if (store.mode === 'host' && store.state?.players.some(p => p.id !== store.myId && !p.bot)) e.preventDefault(); });
