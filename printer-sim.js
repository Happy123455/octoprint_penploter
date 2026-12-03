/* Virtual Kobra Neo — a light printer simulator for the pen-plotter workbench.
 *
 * A trimmed-down port of the standalone "Anycubic Kobra Neo" digital twin:
 *  - firmware: the stock Neo (Marlin 2, V1.3.3) motion limits, a 16-block look-ahead planner with jerk junctions
 *    and S-curve trapezoids, homing with bump moves, soft endstops, the 5×5 bilinear mesh (G29 / M420), babystepping,
 *    simple heaters, EEPROM (M500/M501/M502/M503) and Marlin's replies;
 *  - machine: a bed-slinger drawn with Canvas 2D (no WebGL, no three.js) — the bed moves in Y, the head in X and the
 *    gantry in Z; the pen sits in a spring holder and leaves ink only where it really touches the paper;
 *  - screen and knob laid out like the stock 320×240 UI;
 *  - a virtual OctoPrint: with "Virtual Kobra Neo" selected as the printer, everything the workbench sends to
 *    OctoPrint (upload & print, jog moves, babysteps, pause, the job monitor) runs here instead.
 *
 * It is kept light on purpose: the file only loads when it is first needed, nothing is drawn while the Printer tab is
 * hidden or the machine is still, the 3D view is capped at 30 fps by default, the ink lives in one fixed-size canvas
 * (≈5 MB, it never grows), and the terminal and event lists are capped.
 */
(function () {
'use strict';
if (window.PrinterSim && window.PrinterSim.ready) return;

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const LS = {
    get(k, d) { try { const v = localStorage.getItem('plotter_psim_' + k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem('plotter_psim_' + k, JSON.stringify(v)); } catch (e) {} },
};
const fmtTime = (s) => {
    s = Math.max(0, Math.round(s || 0));
    const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, ss = s % 60;
    return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(ss).padStart(2, '0');
};
const f2 = (v) => (Math.round(v * 100) / 100).toFixed(2);

// ---------------- Kobra Neo stock hardware (Configuration.h, V1.3.3) ----------------
const HW = {
    minPos: [-8, -17.5, -10], maxPos: [224, 222, 250],   // soft endstops
    homePos: [-8, -17.5, 0],                             // X/Y mechanical switches, optical Z switch
    hwMin: [-9, -18.5, -3], hwMax: [229, 226, 255],      // where the carriage physically stops
    homingFr: [50, 50, 4], bump: [5, 5, 2], bumpDiv: [2, 2, 2], zHomingHeight: 10,
    meshN: 5, probeOffset: [37.5, 0], probeX: [29.5, 210], probeY: [10, 210], zClear: 5, probeXYFr: 100,
    probeTrigger: 1.0, blockBuffer: 16,
    steps: [80, 80, 400, 390],
};
const DEF_CFG = () => ({
    maxFeed: [300, 300, 4, 25], maxAccel: [500, 500, 100, 500],
    accel: 500, retractAccel: 500, travelAccel: 1000, jerk: [5, 5, 5, 5], minFeed: 0,
    zOffset: 0, mesh: null,
});

// The bed is not flat: a slight dome plus tilt from the four corner screws (mm, + is up). G29 measures it.
const bedState = Object.assign({ corners: [0.06, 0.18, -0.2, -0.05], warp: 1.0 }, LS.get('bed', {}));
function bedProfile(x, y) {
    const u = (x - 110) / 110, v = (y - 110) / 110;
    const warp = 0.09 * (1 - (u * u + v * v) * 0.5) - 0.06 + 0.015 * Math.sin(x * 0.07 + 1) * Math.cos(y * 0.05);
    const c = bedState.corners, a = clamp((x - 10) / 200, -0.1, 1.1), b = clamp((y - 10) / 200, -0.1, 1.1);
    const tilt = (c[0] * (1 - a) + c[1] * a) * (1 - b) + (c[2] * (1 - a) + c[3] * a) * b;
    return warp * bedState.warp + tilt;
}

// ---------------- Motion planner (Marlin 2: look-ahead, classic jerk, S-curve) ----------------
class Planner {
    constructor(fw) { this.fw = fw; this.buf = []; this.cur = null; this.prevUnit = null; this.prevNominal = 0; this.prevSafe = 0; }
    isFull() { return this.buf.length >= HW.blockBuffer - 1; }
    idle() { return !this.cur && this.buf.length === 0; }
    clear() { this.buf.length = 0; this.cur = null; this.prevNominal = 0; this.prevUnit = null; }

    add(start, end, frReq, info, scaled) {
        const cfg = this.fw.cfg;
        const fr = frReq * (scaled ? this.fw.feedMul / 100 : 1);
        const d = [end[0] - start[0], end[1] - start[1], end[2] - start[2], end[3] - start[3]];
        const xyz = Math.hypot(d[0], d[1], d[2]);
        const isE = xyz < 1e-6;
        if (isE && Math.abs(d[3]) < 1e-6) return null;
        const mm = isE ? Math.abs(d[3]) : xyz;
        let v = Math.max(fr, 0.01);
        for (let a = 0; a < 4; a++) {
            if (!d[a]) continue;
            const av = Math.abs(d[a]) / mm * v;
            if (av > cfg.maxFeed[a]) v *= cfg.maxFeed[a] / av;
        }
        let acc = isE ? cfg.retractAccel : (Math.abs(d[3]) > 1e-9 ? cfg.accel : cfg.travelAccel);
        for (let a = 0; a < 4; a++) {
            if (!d[a]) continue;
            const lim = cfg.maxAccel[a] * mm / Math.abs(d[a]);
            if (acc > lim) acc = lim;
        }
        acc = Math.max(acc, 1);
        const unit = d.map(q => q / mm);
        let safe = v;
        for (let a = 0; a < 4; a++) {
            const j = Math.abs(unit[a] * v);
            if (j > cfg.jerk[a]) safe = Math.min(safe, cfg.jerk[a] / Math.abs(unit[a]));
        }
        let vmax;
        if (!this.idle() && this.prevUnit && this.prevNominal > 1e-4) {
            vmax = Math.min(v, this.prevNominal);
            let f = 1;
            for (let a = 0; a < 4; a++) {
                const ve = this.prevUnit[a] * vmax * f, vi = unit[a] * vmax * f;
                let jerk;
                if (ve > vi) jerk = (vi > 0 || ve < 0) ? ve - vi : Math.max(ve, -vi);
                else jerk = (vi < 0 || ve > 0) ? vi - ve : Math.max(-ve, vi);
                if (jerk > cfg.jerk[a]) f *= cfg.jerk[a] / jerk;
            }
            vmax *= f;
            const thr = vmax * 0.99;
            if (this.prevSafe > thr && safe > thr) vmax = safe;
        } else vmax = safe;
        vmax = Math.min(vmax, v);
        const b = { start: start.slice(), d, mm, unit, nominal: v, accel: acc, maxEntry: vmax, entry: 0, exit: 0, info, isE, t: 0, T: 0, frReq, scaled: !!scaled };
        this.prevUnit = unit; this.prevNominal = v; this.prevSafe = safe;
        this.buf.push(b);
        this.recalc();
        return b;
    }
    recalc() {
        const B = this.buf, n = B.length;
        if (!n) return;
        let next = 0;
        for (let i = n - 1; i >= 0; i--) {
            B[i].entry = Math.min(B[i].maxEntry, Math.sqrt(next * next + 2 * B[i].accel * B[i].mm));
            next = B[i].entry;
        }
        B[0].entry = this.cur ? this.cur.exit : 0;
        for (let i = 1; i < n; i++) {
            const p = B[i - 1];
            const reach = Math.sqrt(p.entry * p.entry + 2 * p.accel * p.mm);
            if (B[i].entry > reach) B[i].entry = reach;
        }
        for (let i = 0; i < n; i++) B[i].exit = i < n - 1 ? B[i + 1].entry : 0;
    }
    // speed % changed: re-plan what is still waiting so the change shows on the very next move
    rescale() {
        const cfg = this.fw.cfg;
        for (const b of this.buf) {
            if (b.isE || !b.scaled) continue;
            let v = Math.max(b.frReq * this.fw.feedMul / 100, 0.01);
            for (let a = 0; a < 4; a++) {
                const q = b.unit[a];
                if (!q) continue;
                const av = Math.abs(q) * v;
                if (av > cfg.maxFeed[a]) v *= cfg.maxFeed[a] / av;
            }
            const ratio = v / b.nominal;
            b.nominal = v;
            b.maxEntry = Math.min(b.maxEntry * ratio, v);
        }
        this.recalc();
    }
    start() {
        const b = this.buf.shift();
        b.exit = this.buf.length ? this.buf[0].entry : 0;
        if (b.entry > b.exit && b.entry > Math.sqrt(b.exit * b.exit + 2 * b.accel * b.mm)) b.entry = Math.sqrt(b.exit * b.exit + 2 * b.accel * b.mm);
        Planner.profile(b);
        this.cur = b;
        return b;
    }
    static profile(b) {
        const a = b.accel, L = b.mm, v0 = b.entry, v1 = b.exit, vn = Math.max(b.nominal, v0, v1);
        let da = Math.max(0, (vn * vn - v0 * v0) / (2 * a));
        let dd = Math.max(0, (vn * vn - v1 * v1) / (2 * a));
        let vp = vn;
        if (da + dd > L) {
            da = clamp((2 * a * L - v0 * v0 + v1 * v1) / (4 * a), 0, L);
            dd = L - da;
            vp = Math.sqrt(Math.max(v0 * v0 + 2 * a * da, 1e-12));
        }
        const dc = Math.max(0, L - da - dd);
        b.vp = vp; b.da = da; b.dc = dc;
        b.ta = Math.max(0, (vp - v0) / a);
        b.td = Math.max(0, (vp - v1) / a);
        b.tc = vp > 1e-9 ? dc / vp : 0;
        if (!(b.ta + b.tc + b.td > 0)) { b.ta = 0; b.td = 0; b.tc = L / Math.max(vp, 1e-3); b.da = 0; b.dc = L; }
        b.T = b.ta + b.tc + b.td;
    }
    static dist(b, t) {
        if (t <= 0) return 0;
        if (t >= b.T) return b.mm;
        if (t < b.ta) {
            const u = t / b.ta;
            return b.entry * t + (b.vp - b.entry) * b.ta * (u * u * u * u * (u * u - 3 * u + 2.5));
        }
        if (t < b.ta + b.tc) return b.da + b.vp * (t - b.ta);
        const t2 = t - b.ta - b.tc, u = t2 / b.td;
        return Math.min(b.mm, b.da + b.dc + b.vp * t2 - (b.vp - b.exit) * b.td * (u * u * u * u * (u * u - 3 * u + 2.5)));
    }
    static vel(b, t) {
        const S = (u) => u * u * u * (10 - 15 * u + 6 * u * u);
        if (t < b.ta) return b.entry + (b.vp - b.entry) * S(t / b.ta);
        if (t < b.ta + b.tc) return b.vp;
        if (b.td <= 0) return b.exit;
        return b.vp - (b.vp - b.exit) * S(Math.min(1, (t - b.ta - b.tc) / b.td));
    }
}

// ---------------- Firmware ----------------
class Firmware {
    constructor(opts = {}) {
        this.dry = !!opts.dry;                     // dry = estimate only: no ink, no log, instant heating
        this.out = opts.out || (() => {});         // (text, src)
        this.onEvent = opts.onEvent || (() => {}); // (msg, level)
        this.onMove = opts.onMove || null;         // (from, to, block)
        this.getDrawZ = opts.getDrawZ || (() => 1.5);
        this.phys = [62, 141, 34, 0];              // where the nozzle is when you switch it on (machine coords)
        this.clock = 0;
        this.powered = false;
        this.amb = 25;
        this.hot = { T: 25, target: 0 }; this.bed = { T: 25, target: 0 };
        this.reset();
    }
    reset() {
        this.cfg = DEF_CFG();
        if (!this.dry) this.loadEeprom(true);
        this.planner = new Planner(this);
        this.M = this.phys.slice();                // machine position at the end of the last planned move
        this.L = [0, 0, 0, this.phys[3]];          // Marlin believes it is at 0,0,0 until it homes
        this.shift = [this.phys[0], this.phys[1], this.phys[2]];
        this.homed = [false, false, false];
        this.abs = true; this.relE = false; this.inch = false;
        this.feed = 3000; this.feedMul = 100; this.fan = 0;
        this.leveling = false;
        this.hostQ = []; this.macro = []; this.job = null;
        this.dwell = 0; this.waitFn = null; this.pendingOk = null;
        this.hot.target = 0; this.bed.target = 0;
        this.killed = false; this.msg = '';
        this.steppers = false;
        this.vel = [0, 0, 0];
        this.lastClampEvt = -1e9;
    }
    // ---- EEPROM ----
    loadEeprom(quiet) {
        const e = LS.get('eeprom', null);
        if (e) {
            for (const k of ['maxFeed', 'maxAccel', 'accel', 'retractAccel', 'travelAccel', 'jerk', 'zOffset', 'mesh']) if (e[k] !== undefined) this.cfg[k] = e[k];
            if (!quiet) this.out('echo:Stored settings retrieved');
        } else if (!quiet) this.out('echo:Hardcoded Default Settings Loaded');
    }
    saveEeprom() {
        const c = this.cfg;
        LS.set('eeprom', { maxFeed: c.maxFeed, maxAccel: c.maxAccel, accel: c.accel, retractAccel: c.retractAccel, travelAccel: c.travelAccel, jerk: c.jerk, zOffset: c.zOffset, mesh: c.mesh });
    }
    // ---- power ----
    powerOn() {
        if (this.powered) return;
        this.powered = true;
        this.reset();
        if (this.dry) return;
        this.out('start');
        this.out('echo:Marlin bugfix-2.0.x  (Anycubic Kobra Neo V1.3.3, virtual)');
        this.out('echo: Free Memory: 31884  PlannerBufferBytes: 1408');
        this.loadEeprom(false);
        this.out('echo:SD card ok');
        this.msg = 'Kobra Neo ready.';
    }
    powerOff() {
        this.powered = false;
        this.planner.clear(); this.hostQ = []; this.macro = []; this.job = null;
        this.waitFn = null; this.dwell = 0; this.hot.target = 0; this.bed.target = 0;
        this.vel = [0, 0, 0];
        this.steppers = false;
    }
    kill(reason) {
        this.out('Error:' + (reason || 'Printer halted. kill() called!'));
        this.killed = true;
        this.planner.clear(); this.hostQ = []; this.macro = []; this.dwell = 0; this.waitFn = null;
        if (this.job) this.job.state = 'Error';
        this.hot.target = 0; this.bed.target = 0; this.vel = [0, 0, 0];
        this.onEvent('Printer halted (kill). Switch it off and on to recover.', 'bad');
    }

    // ---- input ----
    send(line, src = 'host') {
        if (!this.powered) return false;
        const t = String(line).trim();
        if (!t) return true;
        if (/^(N\d+\s+)?M112\b/i.test(t)) { this.kill(); return true; }   // emergency parser
        if (/^(N\d+\s+)?M410\b/i.test(t)) { this.quickStop(); return true; }
        if (/^(N\d+\s+)?M108\b/i.test(t)) { if (this.waitFn) { this.waitFn = null; this.ok(); } return true; }
        if (this.killed) { this.out('echo:Printer halted. kill() called!', src); return false; }
        this.hostQ.push({ line: t, src });
        return true;
    }
    startJob(name, text) {
        const lines = text.split(/\r?\n/);
        this.job = { name, lines, idx: 0, paused: false, state: 'Printing', bytes: text.length, t0: this.clock, done: false, missed: 0 };
        return this.job;
    }
    busy() {
        if (!this.powered || this.killed) return false;
        if (!this.planner.idle() || this.hostQ.length || this.macro.length || this.dwell > 0 || this.waitFn) return true;
        if (this.job && !this.job.paused && !this.job.done) return true;
        return this.hot.target > 0 || this.bed.target > 0 || this.hot.T > this.amb + 0.5 || this.bed.T > this.amb + 0.5;
    }
    nextCommand() {
        if (this.hostQ.length) return this.hostQ.shift();
        const j = this.job;
        if (j && !j.paused && !j.done && j.state === 'Printing') {
            while (j.idx < j.lines.length) {
                const raw = j.lines[j.idx++];
                const s = raw.indexOf(';') >= 0 ? raw.slice(0, raw.indexOf(';')) : raw;
                if (s.trim()) return { line: s, src: 'job', n: j.idx };
            }
        }
        return null;
    }
    ok() {
        if (this.pendingOk !== null) { this.out('ok', this.pendingOk); this.pendingOk = null; }
    }

    // ---- main loop: advance the machine by dt seconds of machine time ----
    step(dt) {
        if (!this.powered) return;
        if (!this.dry) this.thermal(dt);
        if (this.killed) return;
        let rem = dt, guard = 0;
        const maxIter = this.dry ? Infinity : 200000;
        while (rem > 1e-9 && guard++ < maxIter) {
            this.pump();
            const pl = this.planner;
            if (!pl.cur && pl.buf.length) pl.start();
            if (pl.cur) {
                const b = pl.cur;
                const adv = Math.min(b.T - b.t, rem);
                b.t += adv; rem -= adv; this.clock += adv;
                this.advance(b, b.t);
                if (b.t >= b.T - 1e-12) {
                    pl.cur = null;
                    if (b.info && b.info.done) b.info.done();
                }
                continue;
            }
            this.vel[0] = this.vel[1] = this.vel[2] = 0;
            if (this.dwell > 0) { const a = Math.min(this.dwell, rem); this.dwell -= a; rem -= a; this.clock += a; if (this.dwell <= 1e-9) { this.dwell = 0; this.ok(); } continue; }
            if (this.waitFn) { if (this.waitFn()) { this.waitFn = null; this.ok(); continue; } this.clock += rem; rem = 0; break; }
            this.checkJobDone();
            this.clock += rem;
            break;
        }
    }
    advance(b, t) {
        const prev = this.phys.slice();
        const s = Planner.dist(b, t), k = s / b.mm;
        if (b.isE) this.phys[3] = b.start[3] + b.d[3] * k;
        else for (let a = 0; a < 4; a++) this.phys[a] = b.start[a] + b.d[a] * k;
        const v = Planner.vel(b, t);
        for (let a = 0; a < 3; a++) this.vel[a] = b.isE ? 0 : b.unit[a] * v;
        if (this.onMove) this.onMove(prev, this.phys, b, v);
    }
    checkJobDone() {
        const j = this.job;
        if (j && !j.done && j.state === 'Printing' && j.idx >= j.lines.length && this.planner.idle() && !this.macro.length && !this.hostQ.length) {
            j.done = true; j.state = 'Done'; j.t1 = this.clock;
            this.onEvent(`Job “${j.name}” finished in ${fmtTime(j.t1 - j.t0)}` + (j.missed > 0.5 ? ` — ${j.missed.toFixed(0)} mm of strokes never touched the paper` : ''), j.missed > 0.5 ? 'warn' : 'ok');
        }
    }
    pump() {
        for (let n = 0; n < 64; n++) {
            if (this.killed || this.waitFn || this.dwell > 0) return;
            if (this.macro.length) {
                const m = this.macro[0];
                if (m.fn) { if (!this.planner.idle()) return; this.macro.shift(); m.fn(); continue; }
                if (this.planner.isFull()) return;
                this.macro.shift();
                const to = [m.to[0], m.to[1], m.to[2], this.M[3]];
                this.planner.add(this.M, to, m.fr, { line: null, macro: true }, false);
                this.M = to;
                continue;
            }
            this.ok();   // a command that waited for its moves (G28, M400, M84 …) is finished now
            if (this.planner.isFull()) return;
            const c = this.nextCommand();
            if (!c) return;
            this.pendingOk = c.src;
            this.exec(c);
            if (!this.waitFn && this.dwell <= 0 && !this.macro.length) this.ok();
        }
    }
    // wait until every queued move has finished, then (optionally) run fn
    afterMoves(fn) { this.macro.push({ fn: fn || (() => {}) }); }

    // ---- G-code ----
    exec(c) {
        let s = c.line.replace(/\(.*?\)/g, '').replace(/\*\d+\s*$/, '').trim();
        s = s.replace(/^N\d+\s*/i, '');
        const m = /^([GMT])(\d+)(?:\.(\d+))?/i.exec(s);
        if (!m) { if (s) this.out(`echo:Unknown command: "${s}"`, c.src); return; }
        const code = m[1].toUpperCase() + m[2];
        const rest = s.slice(m[0].length);
        const A = {};
        if (code !== 'M117' && code !== 'M118') {
            const re = /([A-Z])\s*([-+]?(?:\d+\.?\d*|\.\d+))?/gi;
            let r;
            while ((r = re.exec(rest))) A[r[1].toUpperCase()] = r[2] === undefined ? true : parseFloat(r[2]);
        }
        const num = (k, d) => (typeof A[k] === 'number' ? A[k] : d);
        const has = (k) => k in A;
        const src = c.src, info = { line: c.n || null, src };
        switch (code) {
            case 'G0': case 'G1': return this.linear(A, code === 'G1', info);
            case 'G2': case 'G3': return this.arc(A, code === 'G2', info);
            case 'G4': this.dwellAfter(has('P') ? num('P', 0) / 1000 : num('S', 0)); return;
            case 'G20': this.inch = true; return;
            case 'G21': this.inch = false; return;
            case 'G28': return this.home(has('X') || has('Y') || has('Z') ? ['X', 'Y', 'Z'].filter(has) : ['X', 'Y', 'Z']);
            case 'G29': return this.probeMesh(src);
            case 'G30': return this.probeOne(num('X', this.L[0] + HW.probeOffset[0]), num('Y', this.L[1]), src);
            case 'G90': this.abs = true; this.relE = false; return;
            case 'G91': this.abs = false; this.relE = true; return;
            case 'G92': {
                const sc = this.inch ? 25.4 : 1;
                ['X', 'Y', 'Z'].forEach((k, a) => { if (has(k)) { const v = num(k, 0) * sc; this.shift[a] += this.L[a] - v; this.L[a] = v; } });
                if (has('E')) this.L[3] = num('E', 0);
                return;
            }
            case 'M17': this.steppers = true; return;
            case 'M18': case 'M84':
                this.afterMoves(() => {
                    this.steppers = false;
                    if (this.homed.some(Boolean)) this.onEvent('Motors off (M84): the carriage can be pushed by hand, so the position is no longer trusted. Home again before drawing.', 'warn');
                    this.homed = [false, false, false];
                });
                return;
            case 'M20': this.out('Begin file list', src); if (this.job) this.out(this.job.name.toUpperCase().slice(0, 8) + '.GCO ' + this.job.bytes, src); this.out('End file list', src); return;
            case 'M21': this.out('echo:SD card ok', src); return;
            case 'M22': case 'M23': case 'M24': case 'M25': case 'M26': case 'M73': case 'M75': case 'M76': case 'M77': case 'M80': case 'M82': case 'M83': case 'M92': case 'M300': case 'T0':
                if (code === 'M82') this.relE = false;
                if (code === 'M83') this.relE = true;
                return;
            case 'M27': this.out(this.job && !this.job.done ? `SD printing byte ${Math.round(this.job.idx / this.job.lines.length * this.job.bytes)}/${this.job.bytes}` : 'Not SD printing.', src); return;
            case 'M81': this.afterMoves(() => { this.onEvent('M81: power supply switched off.', 'warn'); this.powerOff(); }); return;
            case 'M104': this.hot.target = clamp(num('S', 0), 0, 260); return;
            case 'M140': this.bed.target = clamp(num('S', 0), 0, 110); return;
            case 'M109': case 'M190': {
                const h = code === 'M109' ? this.hot : this.bed;
                const tgt = clamp(num('S', num('R', h.target)), 0, code === 'M109' ? 260 : 110);
                h.target = tgt;
                if (tgt <= 0) return;
                if (this.dry) { this.dwell = Math.max(0, (tgt - h.T)) / (code === 'M109' ? 2.5 : 0.3); h.T = tgt; return; }
                const cool = has('R') && h.T > tgt;
                let lastRep = this.clock;
                this.waitFn = () => {
                    if (src === 'term' && this.clock - lastRep >= 1) { lastRep = this.clock; this.out(this.tempLine() + ' W:?', src); }
                    return cool ? h.T <= tgt + 1 : h.T >= tgt - 1;
                };
                return;
            }
            case 'M105': this.out('ok ' + this.tempLine(), src); this.pendingOk = null; return;
            case 'M106': this.fan = clamp(num('S', 255), 0, 255); return;
            case 'M107': this.fan = 0; return;
            case 'M114': {
                const L = this.L, st = this.phys.map((v, a) => Math.round(v * HW.steps[a]));
                this.out(`X:${f2(L[0])} Y:${f2(L[1])} Z:${f2(L[2])} E:${f2(L[3])} Count X:${st[0]} Y:${st[1]} Z:${st[2]}`, src);
                return;
            }
            case 'M115':
                this.out('FIRMWARE_NAME:Marlin V1.3.3 (Kobra Neo, virtual) SOURCE_CODE_URL:github.com/MarlinFirmware/Marlin PROTOCOL_VERSION:1.0 MACHINE_TYPE:Kobra Neo EXTRUDER_COUNT:1', src);
                this.out('Cap:AUTOREPORT_TEMP:1', src); this.out('Cap:EMERGENCY_PARSER:1', src); this.out('Cap:BABYSTEPPING:1', src);
                return;
            case 'M117': this.msg = rest.trim(); return;
            case 'M118': this.out(rest.trim().replace(/^E1\s*/, 'echo:'), src); return;
            case 'M119': {
                const trig = (a) => Math.abs(this.phys[a] - HW.homePos[a]) < 0.05 ? 'TRIGGERED' : 'open';
                this.out('Reporting endstop status', src); this.out('x_min: ' + trig(0), src); this.out('y_min: ' + trig(1), src); this.out('z_min: ' + trig(2), src);
                return;
            }
            case 'M201': ['X', 'Y', 'Z', 'E'].forEach((k, a) => { if (has(k)) this.cfg.maxAccel[a] = Math.max(1, num(k, 0)); }); return;
            case 'M203': ['X', 'Y', 'Z', 'E'].forEach((k, a) => { if (has(k)) this.cfg.maxFeed[a] = Math.max(0.1, num(k, 0)); }); return;
            case 'M204':
                if (has('S')) this.cfg.accel = this.cfg.travelAccel = num('S', 500);
                if (has('P')) this.cfg.accel = num('P', 500);
                if (has('R')) this.cfg.retractAccel = num('R', 500);
                if (has('T')) this.cfg.travelAccel = num('T', 1000);
                return;
            case 'M205': ['X', 'Y', 'Z', 'E'].forEach((k, a) => { if (has(k)) this.cfg.jerk[a] = Math.max(0, num(k, 0)); }); return;
            case 'M220': if (has('S')) { this.feedMul = clamp(num('S', 100), 10, 999); this.planner.rescale(); } else this.out(`FR:${this.feedMul}%`, src); return;
            case 'M221': return;
            case 'M290': {
                const dz = num('Z', num('P', 0));
                this.cfg.zOffset = Math.round((this.cfg.zOffset + dz) * 1000) / 1000;
                this.out(`echo:Probe Offset Z${f2(this.cfg.zOffset)}`, src);
                return;
            }
            case 'M851': if (has('Z')) this.cfg.zOffset = num('Z', 0); this.out(`Probe Offset X${HW.probeOffset[0]} Y${HW.probeOffset[1]} Z${f2(this.cfg.zOffset)}`, src); return;
            case 'M400': this.afterMoves(); return;
            case 'M420': {
                if (has('S')) {
                    const on = num('S', 0) > 0;
                    if (on && !this.cfg.mesh) {
                        this.out('Error:Failed to enable Bed Leveling', src);
                        this.out('echo:Bed Leveling OFF', src);
                        this.onEvent('M420 S1 failed: no bed mesh is saved. Run Auto Leveling (G29 + M500) first, or turn off "Enable bed mesh (M420 S1)" in Machine → Pen & motion.', 'bad');
                        if (src === 'job') this.hostErrorStop('the printer answered “Error:Failed to enable Bed Leveling”');
                        return;
                    }
                    this.setLeveling(on);
                }
                if (has('V')) this.printMesh(src);
                this.out('echo:Bed Leveling ' + (this.leveling ? 'ON' : 'OFF'), src);
                this.out('echo:Fade Height OFF', src);
                return;
            }
            case 'M500': this.saveEeprom(); this.out('echo:Settings Stored (634 bytes; crc 28561)', src); return;
            case 'M501': this.loadEeprom(false); return;
            case 'M502': { const keep = this.cfg.mesh; this.cfg = DEF_CFG(); this.cfg.mesh = keep; this.out('echo:Hardcoded Default Settings Loaded', src); return; }
            case 'M503': {
                const c = this.cfg;
                this.out(`echo:  M203 X${c.maxFeed[0]} Y${c.maxFeed[1]} Z${c.maxFeed[2]} E${c.maxFeed[3]}`, src);
                this.out(`echo:  M201 X${c.maxAccel[0]} Y${c.maxAccel[1]} Z${c.maxAccel[2]} E${c.maxAccel[3]}`, src);
                this.out(`echo:  M204 P${c.accel} R${c.retractAccel} T${c.travelAccel}`, src);
                this.out(`echo:  M205 X${c.jerk[0]} Y${c.jerk[1]} Z${c.jerk[2]} E${c.jerk[3]}`, src);
                this.out(`echo:  M420 S${this.leveling ? 1 : 0} Z0.00 ; mesh ${c.mesh ? 'saved' : 'none'}`, src);
                this.out(`echo:  M851 X${HW.probeOffset[0]} Y${HW.probeOffset[1]} Z${f2(c.zOffset)}`, src);
                return;
            }
            case 'M999': if (this.killed) this.out('echo:Printer halted. Power cycle to recover.', src); return;
            default:
                this.out(`echo:Unknown command: "${s.split(/\s+/)[0]}"`, src);
        }
    }
    tempLine() {
        const h = this.hot, b = this.bed;
        return `T:${h.T.toFixed(2)} /${h.target.toFixed(2)} B:${b.T.toFixed(2)} /${b.target.toFixed(2)} @:${h.target > h.T ? 127 : 0} B@:${b.target > b.T ? 127 : 0}`;
    }
    // OctoPrint reacts to "Error:" lines from the printer by sending M112 and disconnecting
    hostErrorStop(why) {
        this.onEvent(`OctoPrint stopped the job: ${why}. It sends M112 (emergency stop) and disconnects.`, 'bad');
        this.kill('Printer halted. kill() called!');
    }
    dwellAfter(sec) { this.afterMoves(() => { this.dwell = Math.max(0, sec); }); }
    setLeveling(on) {
        if (on === this.leveling) return;
        // keep the logical Z where it is: the mesh is applied from the next move on
        this.leveling = on;
    }
    meshZ(x, y) {
        const m = this.cfg.mesh;
        if (!m || !this.leveling) return 0;
        const n = HW.meshN;
        const gx = clamp((x - HW.probeX[0]) / (HW.probeX[1] - HW.probeX[0]) * (n - 1), 0, n - 1);
        const gy = clamp((y - HW.probeY[0]) / (HW.probeY[1] - HW.probeY[0]) * (n - 1), 0, n - 1);
        const i = Math.min(n - 2, Math.floor(gx)), j = Math.min(n - 2, Math.floor(gy));
        const u = gx - i, v = gy - j;
        return (m[j][i] * (1 - u) + m[j][i + 1] * u) * (1 - v) + (m[j + 1][i] * (1 - u) + m[j + 1][i + 1] * u) * v;
    }
    // logical → machine target, with soft endstops (homed axes) and the frame (unhomed axes can hit it)
    toMachine(L, info) {
        const T = [0, 0, 0, L[3]];
        for (let a = 0; a < 3; a++) {
            if (this.homed[a] && (L[a] < HW.minPos[a] || L[a] > HW.maxPos[a])) {
                const c = clamp(L[a], HW.minPos[a], HW.maxPos[a]);
                if (this.clock - this.lastClampEvt > 2) {
                    this.lastClampEvt = this.clock;
                    this.onEvent(`Soft endstop: ${'XYZ'[a]}${f2(L[a])} is outside ${HW.minPos[a]}…${HW.maxPos[a]} mm, clamped to ${f2(c)}` + (info && info.line ? ` (line ${info.line})` : ''), 'warn');
                }
                L[a] = c;
            }
            T[a] = L[a] + this.shift[a];
        }
        T[2] += this.meshZ(T[0], T[1]);
        for (let a = 0; a < 3; a++) {
            if (T[a] < HW.hwMin[a] || T[a] > HW.hwMax[a]) {
                const c = clamp(T[a], HW.hwMin[a], HW.hwMax[a]);
                this.onEvent(`${'XYZ'[a]} carriage ran into the frame (asked for ${f2(T[a])} mm) — the motor skipped steps, so the position is now off by ${f2(Math.abs(T[a] - c))} mm. Home (G28) before drawing.` + (info && info.line ? ` Line ${info.line}.` : ''), 'bad');
                this.shift[a] -= T[a] - c;
                T[a] = c;
            }
        }
        return T;
    }
    linear(A, isG1, info) {
        const sc = this.inch ? 25.4 : 1;
        if (typeof A.F === 'number' && A.F > 0) this.feed = A.F * sc;
        const L = this.L.slice();
        let xy = false;
        ['X', 'Y', 'Z'].forEach((k, a) => {
            if (typeof A[k] !== 'number') return;
            const v = A[k] * sc;
            L[a] = this.abs ? v : L[a] + v;
            if (a < 2) xy = true;
        });
        if (typeof A.E === 'number') L[3] = this.relE ? L[3] + A.E : A.E;
        const T = this.toMachine(L, info);
        info.draw = isG1 && xy && L[2] <= this.getDrawZ();
        info.travel = !isG1;
        this.steppers = true;
        this.planner.add(this.M, T, this.feed / 60, info, true);
        this.M = T; this.L = L;
    }
    arc(A, cw, info) {
        const sc = this.inch ? 25.4 : 1;
        if (typeof A.F === 'number' && A.F > 0) this.feed = A.F * sc;
        const x0 = this.L[0], y0 = this.L[1];
        const x1 = typeof A.X === 'number' ? (this.abs ? A.X * sc : x0 + A.X * sc) : x0;
        const y1 = typeof A.Y === 'number' ? (this.abs ? A.Y * sc : y0 + A.Y * sc) : y0;
        let cx, cy;
        if (typeof A.R === 'number') {
            const r = A.R * sc, dx = x1 - x0, dy = y1 - y0, d = Math.hypot(dx, dy);
            if (d < 1e-6 || d > 2 * Math.abs(r)) return this.out('echo:Arc radius too small', info.src);
            const h = Math.sqrt(Math.max(0, r * r - d * d / 4)) * ((cw ? 1 : -1) * (r > 0 ? 1 : -1));
            cx = (x0 + x1) / 2 - h * dy / d; cy = (y0 + y1) / 2 + h * dx / d;
        } else { cx = x0 + (A.I || 0) * sc; cy = y0 + (A.J || 0) * sc; }
        const r = Math.hypot(x0 - cx, y0 - cy);
        let a0 = Math.atan2(y0 - cy, x0 - cx), a1 = Math.atan2(y1 - cy, x1 - cx);
        let sweep = a1 - a0;
        if (cw && sweep >= -1e-9) sweep -= 2 * Math.PI;
        if (!cw && sweep <= 1e-9) sweep += 2 * Math.PI;
        const n = Math.max(1, Math.ceil(Math.abs(sweep) * r / 1));
        const z0 = this.L[2], z1 = typeof A.Z === 'number' ? (this.abs ? A.Z * sc : z0 + A.Z * sc) : z0;
        for (let i = 1; i <= n; i++) {
            const t = i / n, a = a0 + sweep * t;
            const seg = { X: i === n ? x1 : cx + r * Math.cos(a), Y: i === n ? y1 : cy + r * Math.sin(a), Z: z0 + (z1 - z0) * t };
            const save = this.abs; this.abs = true;
            this.linear({ X: seg.X / sc, Y: seg.Y / sc, Z: seg.Z / sc }, true, Object.assign({}, info));
            this.abs = save;
        }
    }
    // G28: lift Z, home X, Y, then Z onto its switch — each with a fast approach, a bump back and a slow re-approach
    home(axes) {
        this.steppers = true;
        const mv = (to, fr) => this.macro.push({ to, fr });
        const lvl = this.leveling;
        this.afterMoves(() => {
            this.leveling = false;
            const p = this.M.slice();
            const zUp = Math.min(HW.hwMax[2], p[2] + HW.zHomingHeight);
            if (!this.homed[2] || p[2] < HW.zHomingHeight) { p[2] = this.homed[2] ? Math.max(p[2], HW.zHomingHeight) : zUp; mv(p.slice(0, 3), HW.homingFr[2]); }
            for (const k of axes) {
                const a = 'XYZ'.indexOf(k);
                const sw = HW.homePos[a];
                const q = p.slice(0, 3);
                q[a] = sw; mv(q.slice(), HW.homingFr[a]);
                q[a] = sw + HW.bump[a]; mv(q.slice(), HW.homingFr[a]);
                q[a] = sw; mv(q.slice(), HW.homingFr[a] / HW.bumpDiv[a]);
                p[a] = sw;
                this.macro.push({ fn: () => { this.homed[a] = true; this.shift[a] = 0; this.L[a] = sw; } });
            }
            this.macro.push({ fn: () => { this.leveling = lvl && !!this.cfg.mesh; if (axes.includes('Z')) this.L[2] = 0; } });
        });
    }
    probeAt(px, py, after) {
        const x = px - HW.probeOffset[0], y = py - HW.probeOffset[1];
        const surf = bedProfile(px, py);
        this.macro.push({ to: [x, y, HW.zClear], fr: HW.probeXYFr });
        this.macro.push({ to: [x, y, surf + HW.probeTrigger], fr: 4 });
        this.macro.push({ to: [x, y, surf + HW.probeTrigger + 2], fr: 4 });
        this.macro.push({ to: [x, y, surf + HW.probeTrigger], fr: 2 });
        this.macro.push({ fn: () => after(surf) });
        this.macro.push({ to: [x, y, HW.zClear], fr: 4 });
    }
    probeMesh(src) {
        if (!this.homed.every(Boolean)) { this.out('echo:Home XYZ first', src); return; }
        const n = HW.meshN, mesh = [];
        this.afterMoves(() => {
            this.leveling = false;
            this.M = this.phys.slice();
            for (let j = 0; j < n; j++) {
                mesh.push(new Array(n).fill(0));
                for (let ii = 0; ii < n; ii++) {
                    const i = j % 2 ? n - 1 - ii : ii;   // serpentine
                    const px = HW.probeX[0] + (HW.probeX[1] - HW.probeX[0]) * i / (n - 1);
                    const py = HW.probeY[0] + (HW.probeY[1] - HW.probeY[0]) * j / (n - 1);
                    this.probeAt(px, py, (z) => { mesh[j][i] = Math.round(z * 1000) / 1000; });
                }
            }
            this.macro.push({ fn: () => {
                this.cfg.mesh = mesh; this.leveling = true;
                this.L = [this.M[0] - this.shift[0], this.M[1] - this.shift[1], this.M[2] - this.shift[2] - this.meshZ(this.M[0], this.M[1]), this.L[3]];
                this.out('Bilinear Leveling Grid:', src); this.printMesh(src);
                this.onEvent('Auto leveling done: 25 points measured. Send M500 to keep the mesh after a restart.', 'ok');
            } });
        });
    }
    probeOne(px, py, src) {
        if (!this.homed.every(Boolean)) { this.out('echo:Home XYZ first', src); return; }
        this.afterMoves(() => {
            this.M = this.phys.slice();
            this.probeAt(px, py, (z) => this.out(`Bed X: ${f2(px)} Y: ${f2(py)} Z: ${f2(z)}`, src));
        });
    }
    printMesh(src) {
        const m = this.cfg.mesh;
        if (!m) { this.out('echo:Invalid mesh.', src); return; }
        this.out('      0      1      2      3      4', src);
        for (let j = m.length - 1; j >= 0; j--) this.out(` ${j} ` + m[j].map(v => (v >= 0 ? '+' : '') + v.toFixed(3)).join(' '), src);
    }
    quickStop() {
        this.planner.clear(); this.macro = []; this.dwell = 0; this.waitFn = null;
        this.M = this.phys.slice();
        this.L = [this.M[0] - this.shift[0], this.M[1] - this.shift[1], this.M[2] - this.shift[2] - this.meshZ(this.M[0], this.M[1]), this.M[3]];
        this.vel = [0, 0, 0];
    }
    // the stock screen's "Stop": cancel, stop at once, lift the pen 10 mm
    stopJob() {
        if (this.job && !this.job.done) { this.job.state = 'Cancelled'; this.job.done = true; this.onEvent(`Job “${this.job.name}” stopped.`, 'warn'); }
        this.quickStop();
        this.hostQ = [];
        this.send('G91'); this.send('G0 Z10 F600'); this.send('G90');
    }
    thermal(dt) {
        for (let left = dt; left > 0; left -= 0.5) {
            const h = Math.min(0.5, left);
            for (const [H, P, C, k] of [[this.hot, 40, 12, 0.12], [this.bed, 200, 700, 1.0]]) {
                const duty = H.target > 0 && this.powered && !this.killed ? clamp((H.target - H.T) * 0.15 + k * (H.target - this.amb) / P, 0, 1) : 0;
                H.T += (duty * P - k * (H.T - this.amb)) / C * h;
            }
        }
    }
}

// ============================================================ UI + rendering ============================================================
const PS = window.PrinterSim = window.PrinterSim || {};
let root = null, hooks = {};
let fw = null;
const st = {
    speed: LS.get('speed', 1), eco: LS.get('eco', true), follow: false,
    penColor: LS.get('penColor', '#1d4ed8'), penWidth: LS.get('penWidth', 0.5),
    contactAuto: LS.get('contactAuto', true), contactZ: LS.get('contactZ', 0.5), spring: 3,
    paper: LS.get('paper', 'A4'), showMissed: LS.get('showMissed', true),
    visible: false, dirty: true, lastUi: 0,
    hideOk: true,
    stats: { inked: 0, missed: 0 },
};

// ---- ink: one fixed canvas, 4 px/mm over the bed and an overhanging sheet ----
const K = 4, INK_X0 = -10, INK_Y0 = -82, INK_W = 240, INK_H = 314;
let ink = null, ictx = null, inkPath = null;
function makeInk() {
    ink = document.createElement('canvas');
    ink.width = INK_W * K; ink.height = INK_H * K;
    ictx = ink.getContext('2d');
    ictx.lineCap = 'round'; ictx.lineJoin = 'round';
}
function inkFlush() {
    if (!inkPath) return;
    ictx.strokeStyle = inkPath.style; ictx.lineWidth = inkPath.w * K; ictx.globalAlpha = inkPath.a;
    ictx.stroke(); ictx.globalAlpha = 1;
    inkPath = null;
}
function inkSeg(x0, y0, x1, y1, style, w, a) {
    const key = style + '|' + w.toFixed(2) + '|' + a.toFixed(2);
    const ix0 = (x0 - INK_X0) * K, iy0 = (y0 - INK_Y0) * K, ix1 = (x1 - INK_X0) * K, iy1 = (y1 - INK_Y0) * K;
    if (!inkPath || inkPath.key !== key || Math.abs(inkPath.x - ix0) > 0.01 || Math.abs(inkPath.y - iy0) > 0.01 || inkPath.n > 400) {
        inkFlush();
        inkPath = { key, style, w, a, x: ix0, y: iy0, n: 0 };
        ictx.beginPath(); ictx.moveTo(ix0, iy0);
    }
    ictx.lineTo(ix1 + (ix1 === ix0 && iy1 === iy0 ? 0.01 : 0), iy1);
    inkPath.x = ix1; inkPath.y = iy1; inkPath.n++;
    st.dirtyInk = true;
}
function clearInk() { inkPath = null; ictx.clearRect(0, 0, ink.width, ink.height); st.stats = { inked: 0, missed: 0 }; st.dirty = true; }

// ---- pen in its spring holder ----
const BED_TOP = 92;          // world Z of the bed surface (Z = 0)
function bookT() { try { return Math.max(0, +(hooks.getBook ? hooks.getBook() : 0) || 0); } catch (e) { return 0; } }
function contactZ() {
    if (st.contactAuto && hooks.getPenDownZ) { try { const z = hooks.getPenDownZ(); if (isFinite(z)) return z + 0.3; } catch (e) {} }
    return st.contactZ;
}
// how far the pen is pushed in (mm, > 0 = touching) with the nozzle at machine (x, y, z)
function compression(x, y, z) { return contactZ() + bedProfile(x, y) - (z + fw.cfg.zOffset); }
let missLine = -1, crashLine = -1, missEvents = 0, dragKey = null, dragEvents = 0;
function onMove(a, b, blk, v) {
    st.dirty = true;
    if (blk.isE) return;
    const ca = compression(a[0], a[1], a[2]), cb = compression(b[0], b[1], b[2]);
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (ca <= 0 && cb <= 0) {
        if (blk.info && blk.info.draw && len > 1e-4) {
            st.stats.missed += len;
            if (fw.job && blk.info.src === 'job') fw.job.missed += len;
            if (st.showMissed) inkSeg(a[0], a[1], b[0], b[1], '#ef4444', 0.25, 0.4);
            const ln = blk.info.line || 0;
            if (ln && ln - missLine > 3 && missEvents < 40) {
                missEvents++;
                event(`Pen in the air on a drawing move (line ${ln}, ${f2(-Math.max(ca, cb))} mm above the paper)`, 'warn', ln);
            }
            missLine = ln;
        }
        return;
    }
    let x0 = a[0], y0 = a[1], x1 = b[0], y1 = b[1];
    if (ca <= 0) { const t = ca / (ca - cb); x0 += (x1 - x0) * t; y0 += (y1 - y0) * t; }
    else if (cb <= 0) { const t = ca / (ca - cb); x1 = a[0] + (b[0] - a[0]) * t; y1 = a[1] + (b[1] - a[1]) * t; }
    const c = Math.max(ca, cb);
    if (blk.info && !blk.info.draw && len > 0.5) {
        const ln = blk.info.line || 0, key = ln || ('m' + Math.round(fw.clock));
        if (key !== dragKey && dragEvents < 20) {
            dragEvents++;
            event(`The pen touches the paper/bed on a move that isn't meant to draw (${blk.info.macro ? 'homing or probing' : (blk.info.travel ? 'G0 travel' : 'pen-up height')}${ln ? ', line ' + ln : ''}) — it drags a line.`, 'warn', ln);
        }
        dragKey = key;
    }
    if (c > st.spring) {
        const ln = blk.info && blk.info.line || 0;
        if (Math.abs(ln - crashLine) > 3 || !ln) event(`Pen holder bottomed out: the pen is pushed ${f2(c)} mm into the paper (spring travel ${st.spring} mm)` + (ln ? ` at line ${ln}` : '') + ' — it can tear the paper or scratch the bed.', 'bad', ln);
        crashLine = ln;
    }
    const w = st.penWidth * (0.85 + 0.25 * Math.min(1, c / 1.5));
    const alpha = clamp(1.02 - v / 300, 0.55, 0.95);
    inkSeg(x0, y0, x1, y1, st.penColor, w, alpha);
    st.stats.inked += Math.hypot(x1 - x0, y1 - y0);
}

// ---- terminal, events, toasts ----
const logBuf = [];
function out(text, src) {
    if (src === 'job') { if (!/^(Error|echo:Unknown|Bilinear|\s*\d|Bed X)/.test(text)) return; }
    if (st.hideOk && text === 'ok' && src !== 'term') return;
    logBuf.push({ text, cls: /^Error/.test(text) ? 'text-red-400' : /^echo:Unknown/.test(text) ? 'text-amber-400' : '' });
    if (logBuf.length > 600) logBuf.splice(0, logBuf.length - 300);
}
const events = [];
function event(msg, level = 'warn', line) {
    events.unshift({ msg, level, line, t: fw ? fw.clock : 0 });
    if (events.length > 120) events.length = 120;
    st.eventsDirty = true;
    if (level === 'bad' || level === 'ok') toast(msg, level);
}
let toastTimer = null;
function toast(msg, level) {
    const el = $('psToast');
    if (!el) return;
    el.textContent = msg;
    el.className = 'absolute right-3 top-3 max-w-[55%] rounded-md px-3 py-1.5 text-[11px] shadow-lg pointer-events-none border ' +
        (level === 'bad' ? 'bg-red-950/90 border-red-700 text-red-200' : level === 'ok' ? 'bg-emerald-950/90 border-emerald-700 text-emerald-200' : 'bg-slate-900/90 border-slate-700 text-slate-200');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.className = 'hidden'; }, 4500);
}
const $ = (id) => document.getElementById(id);

// ---- 3D (orthographic, Canvas 2D, painter's algorithm) ----
const cam = Object.assign({ yaw: 0.62, pitch: 0.42, zoom: 1, tx: 110, ty: 0, tz: 190 }, LS.get('cam', {}));
const PRESETS = {
    iso: { yaw: 0.62, pitch: 0.42, zoom: 1, tx: 110, ty: 0, tz: 190 },
    front: { yaw: 0, pitch: 0.12, zoom: 1, tx: 110, ty: 0, tz: 210 },
    side: { yaw: -Math.PI / 2, pitch: 0.12, zoom: 1, tx: 110, ty: 0, tz: 210 },
    top: { yaw: 0, pitch: 1.45, zoom: 1.15, tx: 110, ty: -20, tz: 100 },
    pen: { yaw: 0.45, pitch: 0.62, zoom: 4.2, tx: 110, ty: 0, tz: 100 },
};
let cv, ctx, W = 0, H = 0, DPR = 1, P = null;
const LIGHT = (() => { const v = [-0.35, -0.6, 0.72], n = Math.hypot(...v); return v.map(q => q / n); })();
function setupProj() {
    const cy = Math.cos(cam.yaw), sy = Math.sin(cam.yaw), cp = Math.cos(cam.pitch), sp = Math.sin(cam.pitch);
    const s = Math.min(W / 560, H / 600) * cam.zoom;
    let tx = cam.tx, ty = cam.ty, tz = cam.tz;
    if (st.follow || cam.followPen) { const p = penWorld(); tx = p[0]; ty = p[1]; tz = p[2] + 10; }
    P = { cy, sy, cp, sp, s, tx, ty, tz, D: [sy * cp, cy * cp, -sp] };
}
function pr(x, y, z) {
    x -= P.tx; y -= P.ty; z -= P.tz;
    const u = x * P.cy - y * P.sy, w = x * P.sy + y * P.cy;
    return [W / 2 + P.s * u, H / 2 - P.s * (z * P.cp + w * P.sp), w * P.cp - z * P.sp];
}
// affine map for drawing in the bed plane (bed mm, origin at bed X0/Y0, at height z) → screen
function bedXform(ox, oy, scale, z) {
    const by = -fw.phys[1];
    const o = pr(ox, oy + by, z);
    const vx = [P.s * P.cy, -P.s * P.sy * P.sp], vy = [-P.s * P.sy, -P.s * P.cy * P.sp];
    ctx.setTransform(vx[0] * scale * DPR, vx[1] * scale * DPR, vy[0] * scale * DPR, vy[1] * scale * DPR, o[0] * DPR, o[1] * DPR);
}
function shadeCol(c, n) {
    const l = 0.4 + 0.6 * Math.max(0, n[0] * LIGHT[0] + n[1] * LIGHT[1] + n[2] * LIGHT[2]);
    return `rgb(${(c[0] * l) | 0},${(c[1] * l) | 0},${(c[2] * l) | 0})`;
}
const visible = (n) => n[0] * P.D[0] + n[1] * P.D[1] + n[2] * P.D[2] < 0;
function poly(pts, fill) {
    ctx.beginPath(); ctx.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
    ctx.closePath(); ctx.fillStyle = fill; ctx.fill(); ctx.stroke();
}
const BOX_FACES = [
    [[0, 2, 6, 4], [-1, 0, 0]], [[1, 5, 7, 3], [1, 0, 0]], [[0, 4, 5, 1], [0, -1, 0]],
    [[2, 3, 7, 6], [0, 1, 0]], [[0, 1, 3, 2], [0, 0, -1]], [[4, 6, 7, 5], [0, 0, 1]],
];
function box(x0, y0, z0, x1, y1, z1, col, extra) { return { t: 'box', a: [x0, y0, z0], b: [x1, y1, z1], col, extra, c: [(x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2] }; }
function prism(cx, cy, r, z0, z1, col, n = 10, r1) { return { t: 'prism', cx, cy, r, r1: r1 === undefined ? r : r1, z0, z1, col, n, c: [cx, cy, (z0 + z1) / 2] }; }
function drawShape(o) {
    if (o.t === 'box') {
        const v = [];
        for (let i = 0; i < 8; i++) v.push(pr(i & 1 ? o.b[0] : o.a[0], i & 2 ? o.b[1] : o.a[1], i & 4 ? o.b[2] : o.a[2]));
        for (let f = 0; f < 6; f++) {
            const [ix, n] = BOX_FACES[f];
            if (!visible(n)) continue;
            const col = o.extra && o.extra[f] ? o.extra[f] : o.col;
            poly(ix.map(i => v[i]), shadeCol(col, n));
            if (o.extra && o.extra.paint && o.extra.paint[f]) o.extra.paint[f]();
        }
        return;
    }
    const { cx, cy, r, r1, z0, z1, n } = o;
    const lo = [], hi = [];
    for (let i = 0; i < n; i++) { const a = i / n * Math.PI * 2; lo.push(pr(cx + r * Math.cos(a), cy + r * Math.sin(a), z0)); hi.push(pr(cx + r1 * Math.cos(a), cy + r1 * Math.sin(a), z1)); }
    for (let i = 0; i < n; i++) {
        const am = (i + 0.5) / n * Math.PI * 2, nn = [Math.cos(am), Math.sin(am), 0];
        if (!visible(nn)) continue;
        const j = (i + 1) % n;
        poly([lo[i], lo[j], hi[j], hi[i]], shadeCol(o.col, nn));
    }
    if (visible([0, 0, 1])) poly(hi, shadeCol(o.col, [0, 0, 1]));
}
const COL = {
    base: [46, 49, 56], frame: [124, 130, 142], rail: [150, 156, 166], motor: [28, 30, 34], head: [52, 56, 64], accent: [52, 104, 196],
    bed: [36, 38, 44], carriage: [62, 66, 74], screw: [196, 196, 202], brass: [196, 150, 70], book: [122, 74, 44], pen: [226, 232, 240],
};
function hexRgb(h) { const n = parseInt(h.slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; }
function penWorld() {
    const z = fw.phys[2] + fw.cfg.zOffset;
    const book = bookT();
    const free = BED_TOP + z - contactZ() + book;
    const surf = BED_TOP + book + bedProfile(fw.phys[0], fw.phys[1]);
    return [fw.phys[0], 0, Math.max(free, surf)];
}
function paperRect() {
    const P2 = { A4: [210, 297], A5: [148, 210], Letter: [216, 279] }[st.paper];
    if (!P2) return null;
    return [110 - P2[0] / 2, 220 - P2[1], P2[0], P2[1]];
}
let lcdCanvas = null;
function render() {
    st.dirty = false;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, cv.width, cv.height);
    setupProj();
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx.lineWidth = 0.6; ctx.strokeStyle = 'rgba(0,0,0,0.28)'; ctx.lineJoin = 'round';
    const X = fw.phys[0], hz = BED_TOP + fw.phys[2] + fw.cfg.zOffset, bedY = -fw.phys[1];
    const pen = penWorld();
    const penCol = hexRgb(st.penColor);

    // ground shadow
    const g = [pr(-95, -225, 0), pr(315, -225, 0), pr(315, 230, 0), pr(-95, 230, 0)];
    ctx.save(); ctx.fillStyle = 'rgba(0,0,0,0.35)'; ctx.strokeStyle = 'transparent';
    ctx.beginPath(); g.forEach((p, i) => i ? ctx.lineTo(p[0], p[1] + 6) : ctx.moveTo(p[0], p[1] + 6)); ctx.closePath(); ctx.fill(); ctx.restore();

    // layer 1: everything below the bed surface
    const lcdFace = () => {
        if (!lcdCanvas) return;
        const o = pr(228, -219.6, 50), ex = pr(278, -219.6, 50), ez = pr(228, -219.6, 12.5);
        ctx.save();
        ctx.setTransform((ex[0] - o[0]) / 320 * DPR, (ex[1] - o[1]) / 320 * DPR, (ez[0] - o[0]) / 240 * DPR, (ez[1] - o[1]) / 240 * DPR, o[0] * DPR, o[1] * DPR);
        ctx.drawImage(lcdCanvas, 0, 0);
        ctx.restore();
    };
    const below = [
        box(-80, -205, 0, 300, 215, 62, COL.base),
        box(220, -219, 6, 286, -205, 56, COL.motor, { paint: { 2: lcdFace } }),
        prism(296, -195, 9, 34, 40, COL.motor, 12),
        box(95, -205, 62, 125, 215, 82, COL.rail),
        box(-62, 18, 40, -26, 58, 110, COL.motor),
        box(-55, 32, 62, -35, 52, BED_TOP, COL.frame), box(255, 32, 62, 275, 52, BED_TOP, COL.frame),
    ];
    sortDraw(below);

    // layer 2: the bed, the book and the paper, with the ink on top
    sortDraw([box(-2, bedY - 2, 82, 222, bedY + 222, 87, COL.carriage)]);
    drawShape(box(-7.5, bedY - 7.5, 87, 227.5, bedY + 227.5, BED_TOP, COL.bed));
    bedXform(0, 0, 1, BED_TOP + 0.02);
    ctx.fillStyle = '#2d3038'; ctx.fillRect(-7.5, -7.5, 235, 235);
    ctx.strokeStyle = 'rgba(255,255,255,0.05)'; ctx.lineWidth = 0.4;
    ctx.beginPath(); for (let i = 0; i <= 220; i += 20) { ctx.moveTo(i, 0); ctx.lineTo(i, 220); ctx.moveTo(0, i); ctx.lineTo(220, i); } ctx.stroke();
    const book = bookT(), pz = BED_TOP + book + 0.05;
    const pr4 = paperRect();
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0); ctx.lineWidth = 0.6; ctx.strokeStyle = 'rgba(0,0,0,0.28)';
    if (book > 0.05 && pr4) drawShape(box(pr4[0] + 1, bedY + pr4[1] + 1, BED_TOP, pr4[0] + pr4[2] - 1, bedY + pr4[1] + pr4[3] - 1, BED_TOP + book, COL.book));
    bedXform(0, 0, 1, pz);
    if (pr4) {
        ctx.fillStyle = 'rgba(0,0,0,0.25)'; ctx.fillRect(pr4[0] + 1.2, pr4[1] - 1.2, pr4[2], pr4[3]);
        ctx.fillStyle = '#f5f3ec'; ctx.fillRect(pr4[0], pr4[1], pr4[2], pr4[3]);
    }
    bedXform(INK_X0, INK_Y0, 1 / K, pz + 0.01);
    ctx.drawImage(ink, 0, 0);
    // the pen's shadow on the paper
    bedXform(0, 0, 1, pz + 0.02);
    const gap = Math.max(0, pen[2] - pz);
    ctx.fillStyle = `rgba(0,0,0,${clamp(0.45 - gap / 40, 0.08, 0.45)})`;
    ctx.beginPath(); ctx.arc(X + gap * 0.25, fw.phys[1] - gap * 0.35, 2.2 + gap * 0.18, 0, Math.PI * 2); ctx.fill();
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx.lineWidth = 0.6; ctx.strokeStyle = 'rgba(0,0,0,0.28)';

    // layer 3: the frame, gantry and head (always above the bed, so they never hide behind it)
    const beamZ0 = hz + 42, beamZ1 = hz + 82;
    const above = [
        box(-55, 32, BED_TOP, -35, 52, 470, COL.frame), box(255, 32, BED_TOP, 275, 52, 470, COL.frame),
        box(-58, 30, 450, 278, 54, 472, COL.frame),
        prism(-44, 38, 4, 110, 450, COL.screw, 8),
        box(-46, 26, beamZ0, 266, 54, beamZ1, COL.frame),
        box(-70, 54, beamZ0 - 2, -40, 86, beamZ1 + 2, COL.motor),
        box(X - 30, 4, hz + 14, X + 30, 30, hz + 96, COL.head, { 2: COL.accent }),
        box(X - 10, 30, hz + 50, X + 10, 54, hz + 70, COL.motor),
        prism(X, 17, 3.2, hz, hz + 14, COL.brass, 6, 1.6),
        box(X - 9, -8, hz + 30, X + 9, 4, hz + 52, COL.motor),
        prism(X, 0, 4.6, pen[2] + 9, pen[2] + 118, COL.pen, 10),
        prism(X, 0, 4.9, pen[2] + 104, pen[2] + 126, penCol, 10),
        prism(X, 0, 0.7, pen[2], pen[2] + 9, [40, 40, 44], 8, 4.6),
        prism(160, 42, 22, 472, 478, COL.motor, 14),
    ];
    sortDraw(above);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
}
function sortDraw(list) {
    for (const o of list) o.d = pr(o.c[0], o.c[1], o.c[2])[2];
    list.sort((a, b) => b.d - a.d);
    for (const o of list) drawShape(o);
}

// ---- pen camera ----
let pcv, pctx;
function renderPenCam() {
    const w = pcv.width, h = pcv.height, z = 7;   // px per mm
    pctx.setTransform(1, 0, 0, 1, 0, 0);
    pctx.fillStyle = '#2d3038'; pctx.fillRect(0, 0, w, h);
    const px = fw.phys[0], py = fw.phys[1];
    const r = paperRect();
    pctx.setTransform(z, 0, 0, -z, w / 2 - px * z, h / 2 + py * z);
    if (r) { pctx.fillStyle = '#f5f3ec'; pctx.fillRect(r[0], r[1], r[2], r[3]); }
    pctx.setTransform(z / K, 0, 0, -z / K, w / 2 + (INK_X0 - px) * z, h / 2 - (INK_Y0 - py) * z);
    pctx.drawImage(ink, 0, 0);
    pctx.setTransform(1, 0, 0, 1, 0, 0);
    const c = compression(px, py, fw.phys[2]);
    const gap = Math.max(0, -c);
    pctx.strokeStyle = c > 0 ? 'rgba(16,185,129,0.9)' : 'rgba(148,163,184,0.8)';
    pctx.lineWidth = 1.5;
    pctx.beginPath(); pctx.arc(w / 2, h / 2, 4 + Math.min(gap, 20) * 1.2, 0, Math.PI * 2); pctx.stroke();
    pctx.beginPath(); pctx.moveTo(w / 2 - 10, h / 2); pctx.lineTo(w / 2 + 10, h / 2); pctx.moveTo(w / 2, h / 2 - 10); pctx.lineTo(w / 2, h / 2 + 10); pctx.stroke();
}

// ---- stock-style screen (320×240) and knob ----
const lcd = { sel: 0, edit: false, screen: 'status', menuSel: 0, bootUntil: 0 };
const TILES = ['nozzle', 'bed', 'fan', 'zoff', 'speed', 'menu', 'pause', 'stop'];
const MENU = [
    ['Back', () => { lcd.screen = 'status'; }],
    ['Home all axes', () => fw.send('G28', 'lcd')],
    ['Auto leveling', () => { fw.send('G28', 'lcd'); fw.send('G29', 'lcd'); fw.send('M500', 'lcd'); }],
    ['Disable steppers', () => fw.send('M84', 'lcd')],
    ['Preheat PLA', () => { fw.send('M104 S190', 'lcd'); fw.send('M140 S60', 'lcd'); }],
    ['Cool down', () => { fw.send('M104 S0', 'lcd'); fw.send('M140 S0', 'lcd'); }],
    ['Store settings', () => fw.send('M500', 'lcd')],
    ['About printer', () => { lcd.screen = 'about'; }],
];
function knob(dir) {
    if (!fw.powered || fw.killed) return;
    if (lcd.screen === 'menu') { lcd.menuSel = clamp(lcd.menuSel + dir, 0, MENU.length - 1); }
    else if (lcd.screen === 'confirm') { lcd.confirmYes = !lcd.confirmYes; }
    else if (lcd.screen === 'about') { /* nothing */ }
    else if (lcd.edit) {
        const t = TILES[lcd.sel];
        if (t === 'nozzle') fw.hot.target = clamp(fw.hot.target + dir * 5, 0, 260);
        if (t === 'bed') fw.bed.target = clamp(fw.bed.target + dir * 5, 0, 110);
        if (t === 'fan') fw.fan = clamp(fw.fan + dir * 25.5, 0, 255);
        if (t === 'zoff') fw.send(`M290 Z${dir * 0.05}`, 'lcd');
        if (t === 'speed') fw.send(`M220 S${clamp(fw.feedMul + dir * 5, 10, 999)}`, 'lcd');
    } else lcd.sel = (lcd.sel + dir + TILES.length) % TILES.length;
    kick(); drawLcd();
}
function knobPress() {
    if (!fw.powered || fw.killed) return;
    if (lcd.screen === 'menu') { MENU[lcd.menuSel][1](); if (lcd.screen === 'menu' && lcd.menuSel) lcd.screen = 'status'; }
    else if (lcd.screen === 'about') lcd.screen = 'status';
    else if (lcd.screen === 'confirm') { if (lcd.confirmYes) fw.stopJob(); lcd.screen = 'status'; }
    else {
        const t = TILES[lcd.sel];
        if (['nozzle', 'bed', 'fan', 'zoff', 'speed'].includes(t)) lcd.edit = !lcd.edit;
        if (t === 'menu') { lcd.screen = 'menu'; lcd.menuSel = 0; }
        if (t === 'pause') togglePause();
        if (t === 'stop' && fw.job && !fw.job.done) { lcd.screen = 'confirm'; lcd.confirmYes = false; }
    }
    kick(); drawLcd(); updateUi(true);
}
let lcdSig = '';
function drawLcd() {
    // redraw only when something on the screen changed (and only then mark the 3D view, which shows it, as dirty)
    const j = fw.job, booting = performance.now() < lcd.bootUntil;
    const sig = [fw.powered, fw.killed, booting, lcd.screen, lcd.sel, lcd.edit, lcd.menuSel, lcd.confirmYes, Math.round(fw.hot.T), fw.hot.target,
        Math.round(fw.bed.T), fw.bed.target, fw.fan, fw.cfg.zOffset, fw.feedMul, fw.msg, fw.cfg.mesh ? 1 : 0, fw.leveling,
        j ? j.name + j.state + j.paused + j.done + Math.round(j.idx / j.lines.length * 300) : ''].join('|');
    if (sig === lcdSig) return;
    lcdSig = sig;
    const c = lcdCanvas.getContext('2d');
    c.setTransform(1, 0, 0, 1, 0, 0);
    if (!fw.powered) { c.fillStyle = '#050505'; c.fillRect(0, 0, 320, 240); st.dirty = true; return; }
    if (fw.killed) {
        c.fillStyle = '#7f1d1d'; c.fillRect(0, 0, 320, 240);
        c.fillStyle = '#fff'; c.font = 'bold 22px Inter, sans-serif'; c.textAlign = 'center';
        c.fillText('PRINTER HALTED', 160, 105); c.font = '15px Inter, sans-serif'; c.fillText('Please reset (power off / on)', 160, 135);
        st.dirty = true; return;
    }
    c.fillStyle = '#1652b5'; c.fillRect(0, 0, 320, 240);
    c.textAlign = 'center'; c.textBaseline = 'middle';
    if (performance.now() < lcd.bootUntil) {
        c.fillStyle = '#fff'; c.font = 'bold 34px Inter, sans-serif'; c.fillText('ANYCUBIC', 160, 110);
        c.font = '14px Inter, sans-serif'; c.fillText('Kobra Neo · V1.3.3', 160, 145); st.dirty = true; return;
    }
    const tile = (x, y, w, h, title, value, i) => {
        const on = lcd.sel === i && lcd.screen === 'status';
        c.fillStyle = on && lcd.edit ? '#ffffff' : 'rgba(255,255,255,0.10)';
        c.fillRect(x, y, w, h);
        if (on) { c.strokeStyle = '#fff'; c.lineWidth = 3; c.strokeRect(x + 1.5, y + 1.5, w - 3, h - 3); }
        c.fillStyle = on && lcd.edit ? '#1652b5' : '#cfe0ff'; c.font = '12px Inter, sans-serif'; c.fillText(title, x + w / 2, y + 14);
        c.fillStyle = on && lcd.edit ? '#1652b5' : '#fff'; c.font = 'bold 19px Inter, sans-serif'; c.fillText(value, x + w / 2, y + h / 2 + 8);
    };
    if (lcd.screen === 'menu') {
        c.fillStyle = '#fff'; c.font = 'bold 16px Inter, sans-serif'; c.fillText('Menu', 160, 16);
        const top = clamp(lcd.menuSel - 4, 0, Math.max(0, MENU.length - 6));
        for (let i = 0; i < 6 && top + i < MENU.length; i++) {
            const k = top + i, y = 34 + i * 34;
            if (k === lcd.menuSel) { c.fillStyle = '#fff'; c.fillRect(10, y, 300, 30); }
            c.fillStyle = k === lcd.menuSel ? '#1652b5' : '#fff'; c.font = '16px Inter, sans-serif'; c.textAlign = 'left';
            c.fillText(MENU[k][0], 24, y + 16); c.textAlign = 'center';
        }
        st.dirty = true; return;
    }
    if (lcd.screen === 'about') {
        c.fillStyle = '#fff'; c.font = 'bold 18px Inter, sans-serif'; c.fillText('Anycubic Kobra Neo', 160, 50);
        c.font = '14px Inter, sans-serif';
        ['Firmware V1.3.3 (virtual)', 'Bed 220 × 220 × 250 mm', 'Steps 80 / 80 / 400 / 390', `Mesh: ${fw.cfg.mesh ? 'saved' : 'none'} · leveling ${fw.leveling ? 'on' : 'off'}`, 'Press the knob to go back'].forEach((t, i) => c.fillText(t, 160, 88 + i * 26));
        st.dirty = true; return;
    }
    if (lcd.screen === 'confirm') {
        c.fillStyle = '#fff'; c.font = 'bold 20px Inter, sans-serif'; c.fillText('Stop the print?', 160, 80);
        [['No', 90, !lcd.confirmYes], ['Yes', 230, lcd.confirmYes]].forEach(([t, x, on]) => {
            c.fillStyle = on ? '#fff' : 'rgba(255,255,255,0.15)'; c.fillRect(x - 55, 130, 110, 46);
            c.fillStyle = on ? '#1652b5' : '#fff'; c.font = 'bold 18px Inter, sans-serif'; c.fillText(t, x, 153);
        });
        st.dirty = true; return;
    }
    tile(6, 6, 98, 64, 'Nozzle', `${Math.round(fw.hot.T)}/${Math.round(fw.hot.target)}°`, 0);
    tile(111, 6, 98, 64, 'Bed', `${Math.round(fw.bed.T)}/${Math.round(fw.bed.target)}°`, 1);
    tile(216, 6, 98, 64, 'Fan', `${Math.round(fw.fan / 2.55)}%`, 2);
    tile(6, 76, 151, 50, 'Z Offset', (fw.cfg.zOffset >= 0 ? '+' : '') + fw.cfg.zOffset.toFixed(2), 3);
    tile(163, 76, 151, 50, 'Speed', fw.feedMul + '%', 4);
    // status line + progress
    c.fillStyle = 'rgba(0,0,0,0.18)'; c.fillRect(6, 132, 308, 44);
    c.fillStyle = '#fff'; c.font = '13px Inter, sans-serif'; c.textAlign = 'left';
    const line1 = j ? (j.done ? (j.state === 'Done' ? 'Finished: ' : 'Stopped: ') + j.name : (j.paused ? 'Paused: ' : 'Printing: ') + j.name) : (fw.msg || 'Ready.');
    c.fillText(line1.length > 40 ? line1.slice(0, 39) + '…' : line1, 12, 145);
    const pct = j ? (j.done && j.state === 'Done' ? 1 : j.idx / j.lines.length) : 0;
    c.fillStyle = 'rgba(255,255,255,0.25)'; c.fillRect(12, 158, 230, 10);
    c.fillStyle = '#7dd3fc'; c.fillRect(12, 158, 230 * pct, 10);
    c.fillStyle = '#fff'; c.textAlign = 'right'; c.fillText(Math.round(pct * 100) + '%', 308, 163);
    c.textAlign = 'center';
    tile(6, 182, 98, 52, 'Menu', '☰', 5);
    tile(111, 182, 98, 52, j && !j.done && j.paused ? 'Resume' : 'Pause', j && !j.done && j.paused ? '▶' : '❚❚', 6);
    tile(216, 182, 98, 52, 'Stop', '■', 7);
    st.dirty = true;
}

// ---- loop: sim + render; sleeps completely when nothing moves and nothing changed ----
let raf = 0, bgTimer = 0, lastT = 0, lastRender = 0;
function kick() {
    if (!fw) return;
    if (st.visible) { if (!raf) { lastT = performance.now(); raf = requestAnimationFrame(frame); } }
    else if (!bgTimer && fw.busy()) { lastT = performance.now(); bgTimer = setTimeout(bgTick, 200); }
}
function advance(wallDt, cap = 0.25) {
    if (!fw.powered) return;
    const sp = st.speed;
    if (sp === 'max') {
        const t0 = performance.now();
        do { fw.step(2); } while (fw.busy() && performance.now() - t0 < 14);
    } else fw.step(Math.min(wallDt, cap) * sp);
    inkFlush();
}
// hidden (another tab, or the window in the background, where timers run once a second): keep real time, draw nothing
function bgTick() {
    bgTimer = 0;
    const now = performance.now();
    advance((now - lastT) / 1000, 2.5);
    lastT = now;
    updateUi();
    if (st.visible) kick();
    else if (fw.busy()) bgTimer = setTimeout(bgTick, 200);
}
function frame(now) {
    raf = 0;
    const dt = (now - lastT) / 1000; lastT = now;
    const busy = fw.busy();
    if (busy) advance(dt);
    const minGap = st.eco ? 31 : 0;
    if (st.dirty && now - lastRender >= minGap) { render(); renderPenCam(); lastRender = now; }
    updateUi();
    if (!st.visible) { if (fw.busy()) kick(); return; }
    if (fw.busy() || st.dirty || performance.now() < lcd.bootUntil) { raf = requestAnimationFrame(frame); return; }
    // going to sleep: make sure the panel shows the final state (this may mark the view dirty once more)
    updateUi(true);
    if (st.dirty) raf = requestAnimationFrame(frame);
}

// ---- panel updates (≤ 8 per second) ----
function updateUi(force) {
    const now = performance.now();
    if (!force && now - st.lastUi < 125) return;
    st.lastUi = now;
    if (st.visible) {
        drawLcd();
        hud();
    }
    flushLog();
    jobPanel();
    if (st.eventsDirty && st.visible) renderEvents();
}
function hud() {
    const L = fw.L, ph = fw.phys;
    const c = compression(ph[0], ph[1], ph[2]);
    const v = Math.hypot(fw.vel[0], fw.vel[1], fw.vel[2]);
    const pen = !fw.powered ? '' : c > 0
        ? `<span class="text-emerald-400">● pen down</span> · pressed ${f2(c)} mm`
        : `<span class="text-slate-400">○ pen up</span> · ${f2(-c)} mm above paper`;
    const bar = (a) => {
        const p = clamp(Math.abs(fw.vel[a]) / fw.cfg.maxFeed[a], 0, 1);
        return `<div class="flex items-center gap-1"><span class="w-3">${'XYZ'[a]}</span><div class="w-20 h-1.5 rounded bg-slate-800 overflow-hidden"><div class="h-full ${p > 0.85 ? 'bg-amber-400' : 'bg-sky-400'}" style="width:${(p * 100).toFixed(0)}%"></div></div><span class="w-14 text-right">${Math.abs(fw.vel[a]).toFixed(1)}</span></div>`;
    };
    const homed = fw.homed.every(Boolean) ? '' : ' <span class="text-amber-400">· not homed</span>';
    const el = $('psHud');
    if (!el) return;
    el.innerHTML = `<div>X <b class="text-white">${f2(L[0])}</b> Y <b class="text-white">${f2(L[1])}</b> Z <b class="text-white">${f2(L[2])}</b>${homed}</div>
        <div>${v.toFixed(1)} mm/s · speed ${fw.feedMul}%${fw.leveling ? ' · mesh on' : ''}</div>
        <div>${pen}</div><div class="mt-1 space-y-0.5 text-slate-400">${bar(0)}${bar(1)}${bar(2)}</div>`;
    const pc = $('psPenCamLbl');
    if (pc) pc.textContent = `PEN CAM · ${c > 0 ? 'touching' : f2(-c) + ' mm up'}`;
}
function flushLog() {
    if (!logBuf.length) return;
    const el = $('psLog');
    if (!el) return;
    const frag = document.createDocumentFragment();
    for (const l of logBuf.splice(0)) { const d = document.createElement('div'); d.textContent = l.text; if (l.cls) d.className = l.cls; frag.appendChild(d); }
    const atEnd = el.scrollTop + el.clientHeight >= el.scrollHeight - 30;
    el.appendChild(frag);
    while (el.childNodes.length > 400) el.removeChild(el.firstChild);
    if (atEnd) el.scrollTop = el.scrollHeight;
}
function stateName() {
    if (!fw.powered) return 'Offline';
    if (fw.killed) return 'Error';
    const j = fw.job;
    if (j && !j.done) return j.paused ? (fw.planner.idle() ? 'Paused' : 'Pausing') : 'Printing';
    return 'Operational';
}
let lastJobHtml = '';
function jobPanel() {
    const j = fw.job, s = stateName();
    const chip = $('psState');
    if (chip) {
        chip.textContent = s === 'Offline' ? 'Off' : s === 'Error' ? 'Halted' : s === 'Operational' ? (fw.busy() ? 'Busy' : 'Idle') : s;
        chip.className = 'chip ' + (s === 'Error' ? 'chip-bad' : s === 'Printing' ? 'chip-ok' : s.startsWith('Paus') ? 'chip-warn' : 'chip-muted');
    }
    const pct = j ? (j.done && j.state === 'Done' ? 1 : j.idx / j.lines.length) : 0;
    const el = $('psJobInfo');
    if (el) {
        const elapsed = j ? (j.done ? (j.t1 || fw.clock) - j.t0 : fw.clock - j.t0) : 0;
        const est = j && j.est ? j.est : 0;
        const left = j && !j.done ? (est ? Math.max(0, est - elapsed) : (pct > 0.02 ? elapsed / pct - elapsed : 0)) : 0;
        const html = j
            ? `<div class="flex justify-between gap-2"><span class="truncate text-slate-200">${escapeHtml(j.name)}</span><span class="font-mono">${(pct * 100).toFixed(1)}%</span></div>
               <div class="flex justify-between gap-2 font-mono text-slate-400"><span>${fmtTime(elapsed)} elapsed</span><span>${j.done ? j.state.toLowerCase() : (left ? fmtTime(left) + ' left' : '…')}</span></div>
               <div class="text-slate-500">${est ? 'Estimated ' + fmtTime(est) + ' machine time · ' : ''}line ${Math.min(j.idx, j.lines.length)} / ${j.lines.length}${st.stats.missed > 0.5 ? ` · <span class="text-amber-400">${st.stats.missed.toFixed(0)} mm not inked</span>` : ''}</div>`
            : '<div class="text-slate-500">No job. Run the workbench\'s G-code here, or pick <b class="text-slate-300">Virtual Kobra Neo</b> under Machine → OctoPrint so “Upload &amp; print” comes here.</div>';
        if (html !== lastJobHtml) { el.innerHTML = html; lastJobHtml = html; }
    }
    const bar = $('psBar'); if (bar) bar.style.width = (pct * 100).toFixed(1) + '%';
    const pb = $('psPause');
    if (pb) { pb.disabled = !j || j.done; pb.textContent = j && !j.done && j.paused ? 'Resume' : 'Pause'; }
    const sb = $('psStop'); if (sb) sb.disabled = !j || j.done;
    const pw = $('psPower');
    if (pw) { pw.textContent = fw.powered ? '⏻ Off' : '⏻ On'; pw.title = fw.powered ? 'Switch the printer off' : 'Switch the printer on'; }
    const tm = $('psClock'); if (tm) tm.textContent = fmtTime(fw.clock);
}
function renderEvents() {
    st.eventsDirty = false;
    const el = $('psEvents');
    if (!el) return;
    el.innerHTML = events.length ? events.map(e => `<div class="py-1 border-b border-slate-800/70 ${e.level === 'bad' ? 'text-red-300' : e.level === 'ok' ? 'text-emerald-300' : 'text-amber-200'}"><span class="text-slate-500 font-mono">${fmtTime(e.t)}</span> ${escapeHtml(e.msg)}</div>`).join('')
        : '<div class="text-slate-500 py-2">Nothing yet. Warnings about the pen (in the air on a drawing move, pushed too far), soft endstops, the frame and leveling show up here.</div>';
    const n = $('psEvtCount'); if (n) n.textContent = events.length ? String(events.length) : '';
}
const escapeHtml = (s) => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// ---- jobs ----
function estimate(text) {
    try {
        const d = new Firmware({ dry: true, getDrawZ: fw.getDrawZ });
        d.powered = true;
        for (const k of ['phys', 'M', 'L']) d[k] = fw[k].slice();
        d.shift = fw.shift.slice(); d.homed = fw.homed.slice(); d.cfg = JSON.parse(JSON.stringify(fw.cfg)); d.leveling = fw.leveling;
        d.feedMul = fw.feedMul;
        const j = d.startJob('est', text);
        for (let i = 0; i < 400 && !j.done && !d.killed; i++) d.step(36000);
        return j.done && j.state === 'Done' ? j.t1 - j.t0 : 0;
    } catch (e) { return 0; }
}
function runJob(text, name) {
    if (!text || !text.trim()) { toast('There is no G-code to run yet.', 'warn'); return false; }
    if (!fw.powered) powerOn();
    if (fw.killed) { toast('The printer is halted. Switch it off and on first.', 'bad'); return false; }
    if (fw.job && !fw.job.done) { toast('A job is already running. Stop it first.', 'warn'); return false; }
    missLine = -1; crashLine = -1; missEvents = 0; dragKey = null; dragEvents = 0; st.stats.missed = 0;
    const j = fw.startJob(name || 'plot.gcode', text);
    j.est = estimate(text);
    out(`echo:Now printing ${j.name}${j.est ? ' (about ' + fmtTime(j.est) + ')' : ''}`, 'host');
    kick(); updateUi(true);
    return true;
}
function togglePause() {
    const j = fw.job;
    if (!j || j.done) return;
    j.paused = !j.paused;
    event(j.paused ? 'Job paused (the moves already queued finish first).' : 'Job resumed.', 'warn');
    kick(); updateUi(true);
}
function powerOn() {
    fw.powerOn();
    lcd.bootUntil = performance.now() + 1400; lcd.screen = 'status'; lcd.edit = false;
    kick(); updateUi(true);
}
function powerToggle() {
    if (fw.powered) { fw.powerOff(); out('— power off —', 'host'); event('Printer switched off.', 'warn'); }
    else powerOn();
    st.dirty = true; kick(); updateUi(true);
}

// ---- virtual OctoPrint (fetch("sim://…") is routed here by the page) ----
const json = (obj, status = 200) => new Response(status === 204 ? null : JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });
async function api(url, init = {}) {
    const path = String(url).replace(/^sim:\/\/[^/]*/, '').split('?')[0];
    const method = (init.method || 'GET').toUpperCase();
    if (!fw.powered && method === 'POST') powerOn();   // status polls never switch it on
    const body = typeof init.body === 'string' ? (() => { try { return JSON.parse(init.body); } catch (e) { return {}; } })() : null;
    const s = stateName();
    const flags = { operational: s !== 'Offline' && s !== 'Error', printing: s === 'Printing', paused: s.startsWith('Paus'), ready: s === 'Operational', error: s === 'Error', closedOrError: s === 'Error' || s === 'Offline' };
    if (path === '/api/version') return json({ api: '0.1', server: '1.10.3 (virtual Kobra Neo)', text: 'OctoPrint 1.10.3 · virtual Kobra Neo' });
    if (path === '/api/connection') return json({ current: { state: s, port: 'VIRTUAL', baudrate: 115200, printerProfile: '_default' }, options: { ports: ['VIRTUAL'], baudrates: [115200] } });
    if (path === '/api/printer' && method === 'GET') return json({ state: { text: s, flags }, temperature: { tool0: { actual: fw.hot.T, target: fw.hot.target }, bed: { actual: fw.bed.T, target: fw.bed.target } } });
    if (path === '/api/printer/command' && method === 'POST') {
        if (fw.killed) return json({ error: 'Printer is not operational' }, 409);
        const cmds = body ? (body.commands || (body.command ? [body.command] : [])) : [];
        for (const c of cmds) { fw.send(c, 'host'); out('> ' + c, 'host'); }
        kick();
        return json(null, 204);
    }
    if (path.startsWith('/api/files/local') && method === 'POST') {
        const fd = init.body;
        if (!fd || typeof fd.get !== 'function') return json({ error: 'No file' }, 400);
        const file = fd.get('file');
        const text = file && typeof file.text === 'function' ? await file.text() : String(file || '');
        const name = (file && file.name) || 'upload.gcode';
        PS.selected = { name, text };
        let started = false;
        if (String(fd.get('print')) === 'true') started = runJob(text, name);
        else event(`“${name}” uploaded to the virtual printer. Press Run here or “Upload & print” to start it.`, 'ok');
        if (String(fd.get('print')) === 'true' && !started) return json({ error: 'Printer is busy or not operational' }, 409);
        return json({ done: true, files: { local: { name, origin: 'local' } } }, 201);
    }
    if (path === '/api/job' && method === 'GET') {
        const j = fw.job;
        const pct = j ? (j.done && j.state === 'Done' ? 100 : j.idx / j.lines.length * 100) : null;
        const t = j ? (j.done ? (j.t1 || fw.clock) - j.t0 : fw.clock - j.t0) : null;
        return json({ job: { file: { name: j ? j.name : (PS.selected && PS.selected.name) || null, size: j ? j.bytes : null }, estimatedPrintTime: j ? j.est || null : null },
            progress: { completion: pct, filepos: j ? Math.round(pct / 100 * j.bytes) : null, printTime: t, printTimeLeft: j && j.est && !j.done ? Math.max(0, j.est - t) : null }, state: s });
    }
    if (path === '/api/job' && method === 'POST') {
        const cmd = body && body.command, act = body && body.action;
        const j = fw.job;
        if (cmd === 'pause') {
            if (!j || j.done) return json({ error: 'Printer is neither printing nor paused' }, 409);
            const want = act === 'resume' ? false : act === 'pause' ? true : !j.paused;
            if (want !== j.paused) togglePause();
        } else if (cmd === 'cancel') {
            if (!j || j.done) return json({ error: 'No active job' }, 409);
            j.state = 'Cancelled'; j.done = true; event(`Job “${j.name}” cancelled.`, 'warn');
        } else if (cmd === 'start' || cmd === 'restart') {
            if (!PS.selected) return json({ error: 'No file selected' }, 409);
            if (!runJob(PS.selected.text, PS.selected.name)) return json({ error: 'Printer is busy' }, 409);
        }
        kick(); updateUi(true);
        return json(null, 204);
    }
    return json({ error: 'Not found on the virtual printer' }, 404);
}

// ---- building the panel ----
const btn = (id, label, cls = 'btn-secondary', title = '') => `<button type="button" id="${id}" class="btn btn-sm ${cls}" title="${title}">${label}</button>`;
function buildDom() {
    root.innerHTML = `
<div class="flex-1 min-h-0 flex flex-col lg:flex-row">
  <div id="psStage" class="relative flex-1 min-h-[380px] overflow-hidden select-none" style="touch-action:none;background:radial-gradient(ellipse at 50% 35%, #1f2937 0%, #0b1120 70%)">
    <canvas id="psCanvas" class="absolute inset-0 w-full h-full cursor-grab"></canvas>
    <div id="psHud" class="absolute left-3 top-3 max-w-[calc(100%-24px)] rounded-md bg-slate-950/80 border border-slate-800 px-2 py-1.5 text-[10px] font-mono text-slate-300 pointer-events-none leading-relaxed"></div>
    <div class="absolute left-3 bottom-3 right-[136px] sm:right-[230px] flex flex-wrap items-center gap-1" id="psCams">
      ${['iso:Iso', 'front:Front', 'side:Side', 'top:Top', 'pen:Pen close-up'].map(s => { const [k, l] = s.split(':'); return `<button type="button" data-cam="${k}" class="btn btn-sm btn-secondary h-7 px-2 text-[11px]">${l}</button>`; }).join('')}
      <label class="check-row text-[11px] ml-1 bg-slate-950/70 rounded px-1.5 py-1"><input type="checkbox" id="psFollow" class="check" />Follow pen</label>
    </div>
    <div class="absolute right-3 bottom-3 rounded-md overflow-hidden border border-slate-700 shadow-xl bg-slate-950">
      <canvas id="psPenCam" width="200" height="140" class="block w-[120px] h-[84px] sm:w-[200px] sm:h-[140px]"></canvas>
      <div id="psPenCamLbl" class="absolute left-1.5 top-1 text-[9px] font-mono text-slate-300 bg-slate-950/70 px-1 rounded">PEN CAM</div>
    </div>
    <div id="psToast" class="hidden"></div>
  </div>
  <aside class="lg:w-[340px] shrink-0 min-h-0 overflow-y-auto border-t lg:border-t-0 lg:border-l border-slate-800/80 bg-slate-950">
    <div class="p-3 space-y-3">
      <div class="flex items-center gap-3">
        <canvas id="psLcd" width="320" height="240" tabindex="0" class="w-[208px] h-[156px] rounded-md border-[5px] border-slate-800 bg-black outline-none focus:ring-2 focus:ring-indigo-500" title="Printer screen — click it, then use ← / → and Enter"></canvas>
        <div class="flex flex-col items-center gap-2">
          <div id="psKnob" class="relative w-16 h-16 rounded-full border-2 border-slate-600 bg-gradient-to-b from-slate-700 to-slate-900 shadow-inner cursor-pointer" title="Knob — scroll or drag to turn, click to press">
            <div id="psKnobMark" class="absolute left-1/2 top-1 w-1 h-3 -ml-0.5 rounded bg-slate-300"></div>
          </div>
          <div class="flex gap-1">
            <button type="button" id="psKL" class="btn btn-sm btn-ghost btn-icon" title="Turn left (←)">⟲</button>
            <button type="button" id="psKP" class="btn btn-sm btn-ghost btn-icon" title="Press (Enter)">●</button>
            <button type="button" id="psKR" class="btn btn-sm btn-ghost btn-icon" title="Turn right (→)">⟳</button>
          </div>
        </div>
      </div>
      <div class="flex flex-wrap items-center gap-1.5">
        ${btn('psPower', '⏻ On', 'btn-secondary', 'Power switch')}
        <span id="psState" class="chip chip-muted">Off</span>
        <span class="text-[10px] text-slate-500 font-mono" title="Machine time">⏱ <span id="psClock">0:00</span></span>
        <select id="psSpeed" class="field field-sm w-auto ml-auto" title="Simulation speed">
          ${[['0.5', '½×'], ['1', '1× real time'], ['2', '2×'], ['5', '5×'], ['10', '10×'], ['25', '25×'], ['100', '100×'], ['max', 'Max']].map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}
        </select>
      </div>
      <div class="card"><div class="card-bd space-y-2 text-[11px]">
        <div id="psJobInfo" class="space-y-0.5"></div>
        <div class="h-1.5 rounded bg-slate-800 overflow-hidden"><div id="psBar" class="h-full bg-indigo-500" style="width:0%"></div></div>
        <div class="grid grid-cols-3 gap-1.5">
          ${btn('psRun', '▶ Run G-code', 'btn-primary col-span-3', 'Generate the G-code for the current page (if needed) and run it on the virtual printer')}
          ${btn('psPause', 'Pause', 'btn-secondary')}${btn('psStop', 'Stop', 'btn-danger', 'Stop at once and lift the pen 10 mm')}${btn('psClear', 'New paper', 'btn-ghost', 'Take the drawing off the bed')}
        </div>
      </div></div>
      <div class="seg w-full" id="psTabs">
        <button type="button" class="seg-btn seg-on flex-1" data-pt="term">Terminal</button>
        <button type="button" class="seg-btn flex-1" data-pt="pen">Pen &amp; paper</button>
        <button type="button" class="seg-btn flex-1" data-pt="events">Events <span id="psEvtCount" class="text-amber-400"></span></button>
      </div>
      <div data-pp="term" class="space-y-1.5">
        <div id="psLog" class="h-56 overflow-y-auto rounded-md bg-black/60 border border-slate-800 p-2 text-[10.5px] font-mono text-emerald-300/90 leading-snug select-text"></div>
        <form id="psTermForm" class="flex gap-1.5"><input id="psTermIn" class="field field-sm field-mono flex-1" autocomplete="off" spellcheck="false" placeholder="G-code, e.g. G28, M114, G29 (↑/↓ history)" /><button class="btn btn-sm btn-primary">Send</button></form>
        <div class="flex flex-wrap gap-1">${['G28', 'M114', 'M105', 'G29', 'M420 S1', 'M500', 'M503', 'M119', 'M84', 'M112'].map(c => `<button type="button" class="ps-q btn btn-sm btn-ghost h-6 px-1.5 text-[10px] font-mono">${c}</button>`).join('')}</div>
        <label class="check-row text-[11px] text-slate-400"><input type="checkbox" id="psHideOk" class="check" checked />Hide “ok” replies to the workbench</label>
      </div>
      <div data-pp="pen" class="hidden space-y-2.5 text-[11px]">
        <div class="grid grid-cols-2 gap-2">
          <div><label class="lbl">Pen colour</label><select id="psPenColor" class="field field-sm">
            ${[['#1d4ed8', 'Blue'], ['#111827', 'Black'], ['#dc2626', 'Red'], ['#15803d', 'Green']].map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select></div>
          <div><label class="lbl">Tip width</label><select id="psPenWidth" class="field field-sm">
            ${[0.3, 0.5, 0.7, 1.0].map(v => `<option value="${v}">${v} mm</option>`).join('')}</select></div>
          <div><label class="lbl">Paper</label><select id="psPaper" class="field field-sm">
            ${['A4', 'Letter', 'A5', 'None'].map(v => `<option>${v}</option>`).join('')}</select></div>
          <div><label class="lbl">Pen touches at Z</label><div class="relative"><input type="number" id="psContactZ" step="0.05" class="field field-sm field-mono pr-8" /><span class="unit">mm</span></div></div>
        </div>
        <label class="check-row" title="Take it from Machine → Pen &amp; motion: the pen touches 0.3 mm above “Pen down height” (spring preload), plus the book thickness"><input type="checkbox" id="psContactAuto" class="check" />Same as the workbench's pen-down height (+0.3 mm preload)</label>
        <label class="check-row"><input type="checkbox" id="psShowMissed" class="check" />Mark drawing moves where the pen is in the air (red)</label>
        <div class="slider-row"><div class="flex justify-between"><span class="lbl">Bed warp / dome</span><b id="psWarpV" class="font-mono text-slate-300"></b></div><input type="range" id="psWarp" min="0" max="4" step="0.1" class="slider w-full" /></div>
        <div><div class="flex items-center justify-between"><span class="lbl">Bed mesh</span><span id="psMeshInfo" class="text-slate-500"></span></div><div id="psMesh" class="grid grid-cols-5 gap-0.5 mt-1 font-mono text-[9px]"></div></div>
        <div class="flex flex-wrap gap-1.5">${btn('psLevel', 'Auto leveling', 'btn-secondary', 'G28, G29, M500')}${btn('psMeshClear', 'Forget saved mesh', 'btn-ghost', 'Erase the mesh from the virtual EEPROM, to reproduce “Failed to enable Bed Leveling”')}${btn('psPng', 'Save drawing (.png)', 'btn-ghost')}</div>
        <div class="flex flex-wrap items-center gap-3 text-slate-400">
          <label class="check-row" title="Draw the 3D view at up to 30 frames a second (lighter on the CPU and battery)"><input type="checkbox" id="psEco" class="check" />Eco (30 fps)</label>
        </div>
        <p class="hint">The paper sits on the bed (on the book when Book mode is on). The pen leaves ink only where it really touches; the bed's dome and tilt change the pressure unless the mesh is on (<code>M420 S1</code>).</p>
      </div>
      <div data-pp="events" class="hidden"><div id="psEvents" class="text-[11px] max-h-80 overflow-y-auto"></div></div>
    </div>
  </aside>
</div>`;
}
function bindUi() {
    cv = $('psCanvas'); ctx = cv.getContext('2d');
    pcv = $('psPenCam'); pctx = pcv.getContext('2d');
    lcdCanvas = $('psLcd');
    const stage = $('psStage');
    const resize = () => {
        const r = stage.getBoundingClientRect();
        if (!r.width || !r.height) return;
        DPR = Math.min(window.devicePixelRatio || 1, 2);
        W = r.width; H = r.height;
        cv.width = Math.round(W * DPR); cv.height = Math.round(H * DPR);
        st.dirty = true; kick();
    };
    new ResizeObserver(resize).observe(stage);
    new IntersectionObserver((ents) => {
        const v = ents[0].isIntersecting && !document.hidden;
        if (v !== st.visible) { st.visible = v; if (v) { st.dirty = true; st.eventsDirty = true; updateUi(true); } kick(); }
    }).observe(stage);
    document.addEventListener('visibilitychange', () => { st.visible = !document.hidden && stage.offsetParent !== null; kick(); });

    // camera: drag to orbit, shift/right-drag to pan, wheel to zoom, double-click to reset
    let drag = null;
    cv.addEventListener('pointerdown', (e) => { drag = { x: e.clientX, y: e.clientY, pan: e.shiftKey || e.button === 2 }; cv.setPointerCapture(e.pointerId); cv.style.cursor = 'grabbing'; });
    cv.addEventListener('pointermove', (e) => {
        if (!drag) return;
        const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
        drag.x = e.clientX; drag.y = e.clientY;
        if (drag.pan) {
            const s = P ? P.s : 1;
            cam.tx -= (dx * Math.cos(cam.yaw)) / s; cam.ty += (dx * Math.sin(cam.yaw)) / s; cam.tz += dy / s;
        } else { cam.yaw += dx * 0.008; cam.pitch = clamp(cam.pitch + dy * 0.006, 0.06, 1.52); }
        st.dirty = true; kick();
    });
    const end = () => { if (drag) { drag = null; cv.style.cursor = ''; LS.set('cam', cam); } };
    cv.addEventListener('pointerup', end); cv.addEventListener('pointercancel', end);
    cv.addEventListener('contextmenu', (e) => e.preventDefault());
    cv.addEventListener('wheel', (e) => { e.preventDefault(); cam.zoom = clamp(cam.zoom * Math.exp(-e.deltaY * 0.0015), 0.4, 12); st.dirty = true; kick(); LS.set('cam', cam); }, { passive: false });
    cv.addEventListener('dblclick', () => { Object.assign(cam, PRESETS.iso, { followPen: false }); st.dirty = true; kick(); LS.set('cam', cam); });
    root.querySelectorAll('[data-cam]').forEach(b => b.addEventListener('click', () => {
        Object.assign(cam, PRESETS[b.dataset.cam], { followPen: b.dataset.cam === 'pen' });
        st.dirty = true; kick(); LS.set('cam', cam);
    }));
    $('psFollow').addEventListener('change', (e) => { st.follow = e.target.checked; st.dirty = true; kick(); });

    // knob + screen
    let rot = 0;
    const turn = (d) => { rot += d * 24; $('psKnobMark').parentElement.style.transform = `rotate(${rot}deg)`; knob(d); };
    $('psKL').addEventListener('click', () => turn(-1));
    $('psKR').addEventListener('click', () => turn(1));
    $('psKP').addEventListener('click', knobPress);
    const knobEl = $('psKnob');
    let acc = 0;
    const wheel = (e) => { e.preventDefault(); acc += e.deltaY; while (Math.abs(acc) >= 40) { turn(Math.sign(acc)); acc -= Math.sign(acc) * 40; } };
    knobEl.addEventListener('wheel', wheel, { passive: false });
    lcdCanvas.addEventListener('wheel', wheel, { passive: false });
    let kd = null;
    knobEl.addEventListener('pointerdown', (e) => { kd = { x: e.clientX, moved: 0 }; knobEl.setPointerCapture(e.pointerId); });
    knobEl.addEventListener('pointermove', (e) => { if (!kd) return; const d = e.clientX - kd.x; if (Math.abs(d) >= 14) { turn(Math.sign(d)); kd.x = e.clientX; kd.moved++; } });
    knobEl.addEventListener('pointerup', () => { if (kd && !kd.moved) knobPress(); kd = null; });
    lcdCanvas.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') { e.preventDefault(); turn(-1); }
        else if (e.key === 'ArrowRight' || e.key === 'ArrowDown') { e.preventDefault(); turn(1); }
        else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); knobPress(); }
    });
    lcdCanvas.addEventListener('click', () => lcdCanvas.focus());

    // job controls
    $('psPower').addEventListener('click', powerToggle);
    const sp = $('psSpeed'); sp.value = String(st.speed);
    sp.addEventListener('change', () => { st.speed = sp.value === 'max' ? 'max' : parseFloat(sp.value); LS.set('speed', st.speed); kick(); });
    $('psRun').addEventListener('click', () => {
        let g = hooks.getGcode ? hooks.getGcode() : '';
        if (!g && hooks.generate) { hooks.generate(); g = hooks.getGcode(); }
        if (runJob(g, 'kobra_neo_plotter.gcode')) event('Started the workbench\'s G-code on the virtual printer.', 'ok');
    });
    $('psPause').addEventListener('click', togglePause);
    $('psStop').addEventListener('click', () => { fw.stopJob(); kick(); updateUi(true); });
    $('psClear').addEventListener('click', () => { clearInk(); kick(); });

    // sub tabs
    root.querySelectorAll('[data-pt]').forEach(b => b.addEventListener('click', () => {
        root.querySelectorAll('[data-pt]').forEach(x => x.classList.toggle('seg-on', x === b));
        root.querySelectorAll('[data-pp]').forEach(p => p.classList.toggle('hidden', p.dataset.pp !== b.dataset.pt));
        if (b.dataset.pt === 'events') renderEvents();
        if (b.dataset.pt === 'pen') renderMesh();
    }));

    // terminal
    const hist = []; let hi = 0;
    $('psTermForm').addEventListener('submit', (e) => {
        e.preventDefault();
        const inp = $('psTermIn'), v = inp.value.trim();
        if (!v) return;
        hist.push(v); hi = hist.length; inp.value = '';
        termSend(v);
    });
    $('psTermIn').addEventListener('keydown', (e) => {
        if (e.key === 'ArrowUp' && hi > 0) { hi--; e.target.value = hist[hi]; e.preventDefault(); }
        if (e.key === 'ArrowDown') { hi = Math.min(hist.length, hi + 1); e.target.value = hist[hi] || ''; e.preventDefault(); }
    });
    root.querySelectorAll('.ps-q').forEach(b => b.addEventListener('click', () => termSend(b.textContent)));
    $('psHideOk').addEventListener('change', (e) => { st.hideOk = e.target.checked; });

    // pen & paper
    const bindSel = (id, key, cast = (v) => v) => { const el = $(id); el.value = String(st[key]); el.addEventListener('change', () => { st[key] = cast(el.value); LS.set(key, st[key]); st.dirty = true; kick(); }); };
    bindSel('psPenColor', 'penColor'); bindSel('psPenWidth', 'penWidth', parseFloat); bindSel('psPaper', 'paper');
    const cz = $('psContactZ'), ca = $('psContactAuto');
    const syncContact = () => { cz.value = contactZ().toFixed(2); cz.disabled = st.contactAuto; ca.checked = st.contactAuto; };
    ca.addEventListener('change', () => { st.contactAuto = ca.checked; LS.set('contactAuto', st.contactAuto); syncContact(); st.dirty = true; kick(); });
    cz.addEventListener('change', () => { st.contactZ = parseFloat(cz.value) || 0; LS.set('contactZ', st.contactZ); st.dirty = true; kick(); });
    syncContact();
    root.querySelector('[data-pt="pen"]').addEventListener('click', syncContact);
    const sm = $('psShowMissed'); sm.checked = st.showMissed; sm.addEventListener('change', () => { st.showMissed = sm.checked; LS.set('showMissed', st.showMissed); });
    const eco = $('psEco'); eco.checked = st.eco; eco.addEventListener('change', () => { st.eco = eco.checked; LS.set('eco', st.eco); });
    const wp = $('psWarp'), wv = $('psWarpV');
    wp.value = bedState.warp; wv.textContent = '×' + (+bedState.warp).toFixed(1);
    wp.addEventListener('input', () => { bedState.warp = parseFloat(wp.value); wv.textContent = '×' + bedState.warp.toFixed(1); LS.set('bed', bedState); st.dirty = true; kick(); });
    $('psLevel').addEventListener('click', () => { if (!fw.powered) powerOn(); ['G28', 'G29', 'M500'].forEach(c => termSend(c)); });
    $('psMeshClear').addEventListener('click', () => { fw.cfg.mesh = null; fw.leveling = false; fw.saveEeprom(); renderMesh(); event('Saved mesh erased: M420 S1 will now fail like on a printer that was never leveled.', 'warn'); });
    $('psPng').addEventListener('click', savePng);
}
function termSend(v) {
    if (!fw.powered) { out('echo:The printer is off — press ⏻ On.', 'term'); flushLog(); return; }
    out('> ' + v, 'term');
    fw.send(v, 'term');
    kick(); updateUi(true);
    setTimeout(renderMesh, 50);
}
function renderMesh() {
    const el = $('psMesh'), info = $('psMeshInfo');
    if (!el) return;
    const m = fw.cfg.mesh;
    if (info) info.textContent = m ? (fw.leveling ? 'saved · on' : 'saved · off') : 'none saved';
    if (!m) { el.innerHTML = ''; return; }
    let html = '';
    for (let j = m.length - 1; j >= 0; j--) for (let i = 0; i < m[j].length; i++) {
        const v = m[j][i], hue = clamp(120 - (v + 0.25) / 0.5 * 120, 0, 120);
        html += `<div class="text-center rounded-sm py-0.5 text-slate-950" style="background:hsl(${hue} 70% 55%)">${(v >= 0 ? '+' : '') + v.toFixed(2)}</div>`;
    }
    el.innerHTML = html;
}
function savePng() {
    const r = paperRect() || [0, 0, 220, 220];
    const sc = K;
    const c = document.createElement('canvas');
    c.width = Math.round(r[2] * sc); c.height = Math.round(r[3] * sc);
    const x = c.getContext('2d');
    x.fillStyle = '#ffffff'; x.fillRect(0, 0, c.width, c.height);
    // paper seen from above: Y up
    x.setTransform(1, 0, 0, -1, 0, c.height);
    x.drawImage(ink, (r[0] - INK_X0) * K, (r[1] - INK_Y0) * K, r[2] * K, r[3] * K, 0, 0, c.width, c.height);
    c.toBlob((b) => {
        if (!b) return;
        const a = document.createElement('a');
        a.href = URL.createObjectURL(b); a.download = 'virtual-kobra-neo-drawing.png';
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    }, 'image/png');
}

// ---- public ----
PS.init = function (container, h) {
    if (PS.ready) return PS;
    root = container; hooks = h || {};
    makeInk();
    fw = new Firmware({
        out, onEvent: (m, l) => event(m, l), onMove,
        getDrawZ: () => { try { return hooks.getDrawZ ? hooks.getDrawZ() : 1.5; } catch (e) { return 1.5; } },
    });
    buildDom(); bindUi();
    out('Virtual Kobra Neo — type G-code here; the workbench talks to it when “Virtual Kobra Neo” is chosen under Machine → OctoPrint.', 'host');
    powerOn();
    renderEvents();
    PS.ready = true;
    return PS;
};
PS.api = (url, init) => api(url, init);
PS.run = (text, name) => runJob(text, name);
PS.firmware = () => fw;
// average cost of one 3D frame + pen cam, in ms (for checking that it stays light)
PS.bench = (n = 60) => { const t0 = performance.now(); for (let i = 0; i < n; i++) { render(); renderPenCam(); } return (performance.now() - t0) / n; };
})();
