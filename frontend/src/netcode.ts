/**
 * What makes a guest play like the host: the usual client-side netcode, kept free of browser APIs so it can be tested.
 * - Predictor: your own character moves the moment you press a key, using the same collision as the host. When the
 *   host's word arrives, it is replayed forward from there and any difference is eased away.
 * - Timeline: everyone else is drawn a fraction of a second in the past, blending between the last two updates,
 *   so they glide instead of stepping.
 * - Delta: peer hosts send each guest only what changed since the last update.
 */
import type { Point, State } from '../../shared/rules.js';

// ---- your own character -----------------------------------------------------------------------------
type Frame = { seq: number; dt: number; x: number; y: number };
/** Moves `p` by input (x, y) for dt seconds, with whatever speed and collision apply right now. */
export type Sim = (p: Point, x: number, y: number, dt: number) => void;

export class Predictor {
    private frames: Frame[] = [];
    pos: Point | null = null;
    /** What's left of the last correction, drawn on top of `pos` and eased to zero. */
    private offset = { x: 0, y: 0 };
    reset() { this.frames = []; this.pos = null; this.offset = { x: 0, y: 0 }; }
    /** One rendered frame: apply this input locally and remember it until the host confirms it. */
    step(seq: number, x: number, y: number, dt: number, sim: Sim) {
        if (!this.pos) return;
        this.frames.push({ seq, dt, x, y });
        // If confirmations stop coming (a stall), don't keep more than a second to replay.
        let total = 0;
        for (let i = this.frames.length - 1; i >= 0; i--) if ((total += this.frames[i].dt) > 1) { this.frames.splice(0, i + 1); break; }
        sim(this.pos, x, y, dt);
        const k = Math.exp(-dt / 0.12);
        this.offset.x *= k; this.offset.y *= k;
    }
    /**
     * The host's position for us, which includes input `ack` applied for `ackT` seconds. Drop what it already
     * covers, replay the rest from there, and keep the jump as an offset that fades.
     */
    reconcile(server: Point, ack: number | undefined, ackT: number | undefined, sim: Sim) {
        if (ack === undefined) { this.snap(server); return; }
        while (this.frames.length && this.frames[0].seq < ack) this.frames.shift();
        let covered = ackT ?? 0;
        while (covered > 1e-6 && this.frames.length && this.frames[0].seq === ack) {
            const f = this.frames[0];
            if (f.dt <= covered) { covered -= f.dt; this.frames.shift(); } else { f.dt -= covered; covered = 0; }
        }
        const next = { x: server.x, y: server.y };
        for (const f of this.frames) sim(next, f.x, f.y, f.dt);
        if (!this.pos) { this.pos = next; return; }
        this.offset.x += this.pos.x - next.x; this.offset.y += this.pos.y - next.y;
        // A big gap means a teleport (new round, stunned, caught): jump instead of sliding across the map.
        if (Math.hypot(this.offset.x, this.offset.y) > 96) this.offset = { x: 0, y: 0 };
        this.pos = next;
    }
    snap(p: Point) { this.frames = []; this.pos = { x: p.x, y: p.y }; this.offset = { x: 0, y: 0 }; }
    /** Where to draw us. */
    shown(): Point | null { return this.pos && { x: this.pos.x + this.offset.x, y: this.pos.y + this.offset.y }; }
}

// ---- everyone else ------------------------------------------------------------------------------------
type Snap = { t: number; at: Map<string, Point> };
const TICK_MS = 1000 / 30;

export class Timeline {
    private snaps: Snap[] = [];
    /** Local clock minus host clock, from the quickest update seen (so slower ones count as jitter). */
    private skew: number | null = null;
    private jitter = 8;
    private interval = 66;
    private lastTick = -1;
    reset() { this.snaps = []; this.skew = null; this.lastTick = -1; }
    /** An update arrived at local time `now` (ms), stamped with the host's tick. */
    push(now: number, tick: number, at: Map<string, Point>) {
        if (tick <= this.lastTick) { if (tick < this.lastTick - 300) this.reset(); else return; } // old, or the host restarted
        if (this.lastTick >= 0) this.interval += ((tick - this.lastTick) * TICK_MS - this.interval) * 0.1;
        this.lastTick = tick;
        const t = tick * TICK_MS, sample = now - t;
        if (this.skew === null || sample < this.skew) this.skew = sample;
        else this.skew += (sample - this.skew) * 0.002; // drifts up slowly if clocks wander
        this.jitter += (Math.min(250, sample - this.skew) - this.jitter) * 0.1;
        this.snaps.push({ t, at });
        while (this.snaps.length > 2 && this.snaps[1].t < t - 1000) this.snaps.shift();
    }
    /** How far behind the newest update we draw: one update interval plus room for late ones. */
    delay() { return Math.max(40, Math.min(300, this.interval + 2 * this.jitter + 10)); }
    /** Where `id` was at the render time for local time `now`. */
    at(id: string, now: number): Point | null {
        if (!this.snaps.length || this.skew === null) return null;
        const t = now - this.skew - this.delay();
        let i = this.snaps.length - 1;
        while (i > 0 && this.snaps[i - 1].t >= t) i--;
        const b = this.snaps[i], a = this.snaps[i - 1], pb = b.at.get(id);
        if (!pb) return null;
        const pa = a?.at.get(id);
        if (!pa || t >= b.t || Math.hypot(pb.x - pa.x, pb.y - pa.y) > 160) return pb;
        const k = Math.max(0, Math.min(1, (t - a.t) / (b.t - a.t)));
        return { x: pa.x + (pb.x - pa.x) * k, y: pa.y + (pb.y - pa.y) * k };
    }
}

// ---- only what changed ----------------------------------------------------------------------------------
const round = (k: string, v: unknown) => typeof v !== 'number' ? v : k === 'x' || k === 'y' ? Math.round(v * 10) / 10 : k === 'aim' || k === 'ackT' ? Math.round(v * 1000) / 1000 : v;
/** Host side, one per guest: remembers what that guest was last sent. */
export class DeltaEncoder {
    private top = new Map<string, string>();
    private players = new Map<string, Map<string, string>>();
    reset() { this.top.clear(); this.players.clear(); }
    encode(s: State): any {
        const out: any = { $d: 1 }, same: string[] = [];
        for (const [k, v] of Object.entries(s)) {
            if (k === 'players' || v === undefined) continue;
            const j = JSON.stringify(v);
            if (this.top.get(k) === j) same.push(k); else { this.top.set(k, j); out[k] = v; }
        }
        for (const k of this.top.keys()) if ((s as any)[k] === undefined) { this.top.delete(k); (out.$gone ??= []).push(k); }
        if (same.length) out.$same = same;
        const ids = new Set<string>();
        out.players = s.players.map(p => {
            ids.add(p.id);
            let last = this.players.get(p.id);
            if (!last) this.players.set(p.id, last = new Map());
            const d: any = { id: p.id }, gone: string[] = [];
            for (const [k, raw] of Object.entries(p)) {
                if (k === 'id' || raw === undefined) continue;
                const v = round(k, raw), j = JSON.stringify(v);
                if (last.get(k) !== j) { last.set(k, j); d[k] = v; }
            }
            for (const k of last.keys()) if (!(k in p) || (p as any)[k] === undefined) { last.delete(k); gone.push(k); }
            if (gone.length) d.$gone = gone;
            return d;
        });
        for (const id of this.players.keys()) if (!ids.has(id)) this.players.delete(id);
        return out;
    }
}
/** Guest side: rebuild the full state from the previous one and a delta (anything without `$d` is already full). */
export function decode(prev: State | null, msg: any): State {
    if (!msg?.$d) return msg;
    const s: any = {};
    for (const k of msg.$same ?? []) s[k] = (prev as any)?.[k];
    for (const [k, v] of Object.entries(msg)) if (!k.startsWith('$') && k !== 'players') s[k] = v;
    const before = new Map((prev?.players ?? []).map(p => [p.id, p]));
    s.players = (msg.players as any[]).map(d => {
        const p: any = { ...before.get(d.id), ...d };
        for (const k of d.$gone ?? []) delete p[k];
        delete p.$gone;
        return p;
    });
    return s;
}
