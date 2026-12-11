import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DeltaEncoder, Predictor, Timeline, decode, type Sim } from '../../frontend/src/netcode.js';
import { cellCenter, blocked } from '../../shared/layout.js';
import { SPEED, type State } from '../../shared/rules.js';
import { hitRadius } from '../../backend/src/combat.js';
import { match, advance, place, tick } from './helpers.js';

const rounded = (s: State) => JSON.parse(JSON.stringify({ ...s, players: s.players.map(p => ({ ...p, x: Math.round(p.x * 10) / 10, y: Math.round(p.y * 10) / 10, aim: Math.round(p.aim * 1000) / 1000, ...(p.ackT !== undefined && { ackT: Math.round(p.ackT * 1000) / 1000 }) })) }));

test('peer deltas rebuild every snapshot exactly, and are much smaller than full ones', () => {
    const { r, humans } = match({ humans: 1 });
    const enc = new DeltaEncoder();
    let guest: State | null = null, full = 0, sent = 0, n = 0;
    for (const phase of ['briefing', 'prep', 'play'] as const) {
        advance(r, phase);
        for (let i = 0; i < 120; i++) {
            r.update(1 / 30);
            if (i % 2) continue;
            const snap = r.snapshot(humans[0].p.id), wire = JSON.stringify(enc.encode(snap));
            guest = decode(guest, JSON.parse(wire));
            assert.deepEqual(guest, rounded(snap), `tick ${r.state.tick} in ${phase}`);
            if (phase === 'play') { full += JSON.stringify(snap).length; sent += wire.length; n++; }
        }
    }
    assert.ok(sent < full / 3, `deltas average ${Math.round(sent / n)} bytes vs ${Math.round(full / n)} full`);
});

test('a delta clears fields that went away (a bot’s line, a hidden thief)', () => {
    const enc = new DeltaEncoder();
    const base = { tick: 1, players: [{ id: 'a', x: 1, y: 2, say: { text: 'hi', until: 9 } }] } as unknown as State;
    let g = decode(null, JSON.parse(JSON.stringify(enc.encode(base))));
    g = decode(g, JSON.parse(JSON.stringify(enc.encode({ tick: 2, players: [{ id: 'a', x: 1, y: 2 }] } as unknown as State))));
    assert.deepEqual(g, { tick: 2, players: [{ id: 'a', x: 1, y: 2 }] });
});

/**
 * A guest 100 ms from the host each way, holding a direction, then stopping: what they see of themselves
 * should lead the host by the latency, with only small corrections, and end exactly where the host says.
 */
test('prediction keeps your own character responsive and in step with the host over a laggy link', () => {
    const free: Sim = (p, x, y, dt) => { p.x += x * SPEED.thief * dt; p.y += y * SPEED.thief * dt; };
    const host = { x: 0, y: 0, input: { x: 0, y: 0 }, ack: undefined as number | undefined, ackT: 0 };
    const pred = new Predictor(); pred.snap(host);
    const toHost: { at: number; seq: number; x: number }[] = [], toGuest: { at: number; x: number; y: number; ack?: number; ackT: number }[] = [];
    let seq = 0, lastSend = -1, lastX = 0, worstJump = 0, prev = 0, hostTick = 0, firstMove = -1;
    for (let ms = 0; ms <= 3000; ms += 1000 / 60) {
        const x = ms > 200 && ms < 1800 ? 1 : 0; // hold right for 1.6 s
        if (x !== lastX || ms - lastSend >= 50) { seq++; lastSend = ms; lastX = x; toHost.push({ at: ms + 100, seq, x }); }
        while (toHost[0]?.at <= ms) { const m = toHost.shift()!; host.input.x = m.x; if (m.seq !== host.ack) { host.ack = m.seq; host.ackT = 0; } }
        while (hostTick * (1000 / 30) <= ms) { // the host's 30 Hz loop, broadcasting every other tick
            host.ackT += 1 / 30; host.x += host.input.x * SPEED.thief / 30;
            if (hostTick++ % 2 === 0) toGuest.push({ at: ms + 100, x: host.x, y: 0, ack: host.ack, ackT: host.ackT });
        }
        while (toGuest[0]?.at <= ms) { const m = toGuest.shift()!; pred.reconcile(m, m.ack, m.ackT, free); }
        pred.step(seq, x, 0, 1 / 60, free);
        const shown = pred.shown()!.x;
        if (firstMove < 0 && shown > 0) firstMove = ms;
        if (ms > 250) worstJump = Math.max(worstJump, Math.abs(shown - prev - x * SPEED.thief / 60));
        prev = shown;
    }
    assert.ok(firstMove - 200 < 20, 'moves on the very next frame, not after a round trip');
    assert.ok(worstJump < 2, `corrections stay under 2 px a frame (worst ${worstJump.toFixed(2)})`);
    assert.ok(Math.abs(pred.shown()!.x - host.x) < 0.5, `ends where the host says (${pred.shown()!.x} vs ${host.x})`);
});

test('the timeline blends between updates, even when they arrive unevenly', () => {
    const tl = new Timeline();
    // Updates every two host ticks; the network delivers them 80–130 ms late.
    for (let tick = 0; tick <= 60; tick += 2) tl.push(tick * 1000 / 30 + 80 + ((tick * 7) % 50), tick, new Map([['a', { x: tick * 10, y: 0 }]]));
    const now = 60 * 1000 / 30 + 100;
    const xs = Array.from({ length: 10 }, (_, i) => tl.at('a', now - 60 + i * 6)!.x);
    for (let i = 1; i < xs.length; i++) assert.ok(xs[i] > xs[i - 1], `keeps moving between updates: ${xs.join(', ')}`);
    assert.ok(xs.some(x => x % 20 !== 0), 'positions in between updates, not just the updates themselves');
    assert.equal(tl.at('nobody', now), null);
});

test('shots are checked against where the shooter saw the thief', () => {
    const setup = () => {
        const { r, humans } = match({ humans: 2, fillBots: false });
        advance(r, 'play');
        const [a, b] = humans.map(h => h.p), thief = a.role === 'thief' ? a : b, cop = thief === a ? b : a;
        r.state.props = [];
        const c = cellCenter(31, 28);
        place(cop, cellCenter(36, 28).x, cellCenter(36, 28).y);
        place(thief, c.x, c.y);
        // Run across the cop's line of fire (whichever way is open).
        const dir = [[0, -1], [0, 1]].find(([dx, dy]) => [10, 30, 50].every(d => !blocked(r.layout!, r.flags, c.x + dx * d, c.y + dy * d, 16)))!;
        r.update(0);
        const seen = { x: thief.x, y: thief.y };
        thief.input = { x: dir[0], y: dir[1] };
        tick(r, 0.2);
        assert.ok(Math.hypot(thief.x - seen.x, thief.y - seen.y) > hitRadius(null) + 4, 'the thief has moved clear of where they were');
        return { r, thief, cop, aim: Math.atan2(seen.y - cop.y, seen.x - cop.x) };
    };
    let t = setup();
    t.r.act(t.cop.id, `shoot:${t.aim}`);
    assert.equal(t.thief.captured, false, 'without the delay it misses');
    t = setup();
    t.r.act(t.cop.id, `shoot:${t.aim}:200`);
    assert.equal(t.thief.captured, true, 'with the screen’s delay it hits');
    // Claims are capped at 300 ms: asking for 5 s rewinds no further than that.
    t = setup();
    const capped = t.r.pastPosition(t.thief, 5), limit = t.r.pastPosition(t.thief, 0.5);
    assert.deepEqual(capped, limit, 'the trail itself only reaches half a second back');
    t.r.act(t.cop.id, `shoot:${t.aim}:5000`);
    const hitAt = t.r.state.shots.at(-1)!;
    assert.ok(hitAt, 'the shot still happens');
});
