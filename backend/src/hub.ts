/**
 * Rooms, sessions and per-role broadcasts, independent of how players are connected. The Node server plugs
 * Socket.IO sockets into it; the browser plugs in the local player (solo) and PeerJS connections (peer hosting).
 */
import { Room, snapshotKey } from './game-room.js';
import type { State } from '../../shared/rules.js';

/** One connected client, however it's connected. */
export type Link = { id: string; send(event: 'state' | 'notice', data: unknown): void; kick?(): void };
type Reply = { id: string; token: string; code: string } | { error: string };
const randomCode = () => Array.from({ length: 4 }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ'[Math.floor(Math.random() * 24)]).join('');

export class Hub {
    rooms = new Map<string, Room>();
    private sessions = new Map<string, { room: Room; id: string }>();
    private links = new Map<string, Link>();
    private members = new Map<string, Set<string>>();
    private lastAction = new Map<string, number>();
    private frame = 0;
    /** `code`: a peer host has exactly one room, with its own code. */
    constructor(private opts: { maxRooms?: number; code?: string; vacancyMs?: number } = {}) {}

    connect(link: Link) { this.links.set(link.id, link); }
    join(linkId: string, data: any): Reply {
        try {
            if (this.sessions.has(linkId)) throw Error('Already in a crew.');
            if (!data || typeof data.name !== 'string') throw Error('Choose a nickname.');
            let room: Room | undefined;
            if (data.create) {
                if (this.rooms.size >= (this.opts.maxRooms ?? 500)) throw Error('The museum is busy. Try later.');
                let c = this.opts.code ?? randomCode();
                while (!this.opts.code && this.rooms.has(c)) c = randomCode();
                room = this.rooms.get(c) ?? new Room(c, data.fillBots !== false);
                this.rooms.set(c, room);
            } else room = this.rooms.get(String(data.code ?? this.opts.code).toUpperCase());
            if (!room) throw Error('No crew with that code. Check the four letters.');
            const { p, token } = room.join(data.name, typeof data.token === 'string' ? data.token : undefined, typeof data.color === 'string' ? data.color : undefined);
            // A second connection with the same token replaces the first.
            for (const [lid, session] of this.sessions) if (session.room === room && session.id === p.id && lid !== linkId) { this.sessions.delete(lid); this.members.get(room.code)?.delete(lid); this.links.get(lid)?.kick?.(); }
            this.sessions.set(linkId, { room, id: p.id });
            if (!this.members.has(room.code)) this.members.set(room.code, new Set());
            this.members.get(room.code)!.add(linkId);
            this.broadcast(room);
            return { id: p.id, token, code: room.code };
        } catch (e) { return { error: (e as Error).message }; }
    }
    input(linkId: string, data: any) {
        const s = this.sessions.get(linkId);
        if (s && data && typeof data.x === 'number' && typeof data.y === 'number') s.room.input(s.id, data.x, data.y, data.aim, data.seq);
    }
    action(linkId: string, action: unknown) {
        // Shots have their own cooldown in the rules; this only stops floods.
        const now = Date.now();
        if (now - (this.lastAction.get(linkId) ?? 0) < 60) return;
        this.lastAction.set(linkId, now);
        const s = this.sessions.get(linkId);
        if (!s || typeof action !== 'string') return;
        try { s.room.act(s.id, action); } catch (e) { this.links.get(linkId)?.send('notice', (e as Error).message); }
    }
    leave(linkId: string) {
        const s = this.sessions.get(linkId);
        if (!s) return;
        s.room.leave(s.id);
        this.sessions.delete(linkId); this.members.get(s.room.code)?.delete(linkId);
        this.broadcast(s.room);
    }
    disconnect(linkId: string) {
        const s = this.sessions.get(linkId);
        if (s) { s.room.disconnect(s.id); this.sessions.delete(linkId); this.members.get(s.room.code)?.delete(linkId); }
        this.links.delete(linkId); this.lastAction.delete(linkId);
    }
    /** Each link gets the view its seat may see: police the filtered one, everyone else the full one. */
    broadcast(room: Room) {
        const views: Partial<Record<'full' | 'police', State>> = {};
        for (const lid of this.members.get(room.code) ?? []) {
            const s = this.sessions.get(lid), viewer = s && room.player(s.id), key = snapshotKey(room, viewer);
            this.links.get(lid)?.send('state', views[key] ??= room.snapshot(viewer?.id));
        }
    }
    /** Advance every room; broadcast every `every` ticks. Rooms with no humans for a while are closed. */
    tick(dt: number, every = 2) {
        this.frame++;
        const now = Date.now();
        for (const [c, room] of this.rooms) {
            try { room.update(dt); if (this.frame % every === 0) this.broadcast(room); } catch (e) { console.error(`Room ${c} tick failed:`, e); }
            if (room.humans().length) room.vacantSince = 0;
            else if (!room.vacantSince) room.vacantSince = now;
            else if (now - room.vacantSince > (this.opts.vacancyMs ?? 120000)) { this.rooms.delete(c); this.members.delete(c); }
        }
    }
}
