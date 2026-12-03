'use strict';
/**
 * sources.js - the values Cluster Gauges shows, read from the engine unit (DME, 0x12) with read-only UDS
 * (kit/readonly-diag: service 22 only), plus the car's own oil temperature signal. Identifiers and scalings are
 * the DME8FF_R catalog's (apps/live_data/builtin, B58 / B48 / B38 of the G series).
 *
 *   boost    22 4205 pressure before the throttle (u16 * 0.078125 hPa, absolute) minus 22 4201 outside air
 *            pressure (u16 * 0.0390625 hPa), in bar. Else 22 580B (actual boost, u16 * 0.0390625 hPa, as M Vitals)
 *   timing   22 59FA actual ignition angle (s8 * 0.75 deg crank), else cylinder 1's, 22 4A49 (s16 * 0.1)
 *   lambda   22 5889 actual lambda, bank 1 (u16 * 0.000244140625), else 22 5640 lambda from the probe
 *   afr      lambda x the fuel's stoichiometric ratio (setting "stoich", 14.7 for petrol): a calculation, not
 *            a second sensor
 *   iat      22 580F intake air temperature (u8 * 0.75 - 48), else 22 59D4 (u16 * 0.0234375 - 273.15)
 *   egt      22 579B the DME's MODELLED exhaust temperature (the B58 has no exhaust gas temperature sensor),
 *            else 22 582F (after the catalyst, model); s16 * 0.1 - 273.14. Setting "egtFrom" picks one by hand.
 *   oil      the car's signal CDS.statusEngineTemperature.temperatureEngineOilDrive (raw - 48, 255 = none),
 *            else 22 4402 (u16 * 0.75 - 48)
 *
 * Each identifier is first asked on its own; those that answer are then read together, up to 8 in one request:
 * the fast ones (boost, timing, lambda) every tick (250 ms), the slow ones (IAT, EGT, oil, outside pressure)
 * every 4th. A refused one (NRC 11 / 12 / 31) is dropped and its fallback tried. The DME is asked only while
 * the car is awake (the engine signal came in the last 15 s) or the app's screen shows, and only while
 * something wants the values (wanted()).
 *
 *   const s = new Sources(signals, log, settings, wanted).start();
 *   s.data()  -> { boost, timing, lambda, afr, iat, egt, oil, src: { ... }, awake, demo }
 */
const { ReadOnlyDiag } = require('./kit/readonly-diag');

const DME = 0x12;
const CDS = 'de.bmw.infotainment.vehicle.CDS';
const FRESH_MS = 3000, SIG_FRESH_MS = 15000, TICK_MS = 250, SLOW_EVERY = 4;
const ABSENT = [0x11, 0x12, 0x31];          // NRCs meaning "this unit has no such identifier"

const u8 = (b, i) => b[i];
const s8 = (b, i) => (b[i] >= 0x80 ? b[i] - 0x100 : b[i]);
const u16 = (b, i) => (b[i] << 8) | b[i + 1];
const s16 = (b, i) => { const v = u16(b, i); return v >= 0x8000 ? v - 0x10000 : v; };

/* Each DID: its data length, decoding, plausible range, fast or slow. */
const DIDS = {
    0x4205: { name: 'pre-throttle pressure', len: 2, dec: (b, i) => u16(b, i) * 0.078125, min: 300, max: 4000, fast: true },
    0x580B: { name: 'boost actual', len: 2, dec: (b, i) => u16(b, i) * 0.0390625, min: 300, max: 4000, fast: true },
    0x4201: { name: 'outside pressure', len: 2, dec: (b, i) => u16(b, i) * 0.0390625, min: 500, max: 1100, fast: false },
    0x59FA: { name: 'ignition angle', len: 1, dec: (b, i) => s8(b, i) * 0.75, min: -40, max: 60, fast: true },
    0x4A49: { name: 'ignition angle cyl 1', len: 2, dec: (b, i) => s16(b, i) * 0.1, min: -40, max: 60, fast: true },
    0x5889: { name: 'lambda actual', len: 2, dec: (b, i) => u16(b, i) * 0.000244140625, min: 0.5, max: 2.5, fast: true },
    0x5640: { name: 'lambda probe', len: 2, dec: (b, i) => u16(b, i) * 0.00024414, min: 0.5, max: 2.5, fast: true },
    0x580F: { name: 'intake air', len: 1, dec: (b, i) => u8(b, i) * 0.75 - 48, min: -40, max: 150, fast: false },
    0x59D4: { name: 'intake air before throttle', len: 2, dec: (b, i) => u16(b, i) * 0.0234375 - 273.15, min: -40, max: 150, fast: false },
    0x579B: { name: 'exhaust temp model (manifold)', len: 2, dec: (b, i) => s16(b, i) * 0.1 - 273.14, min: -40, max: 1200, fast: false },
    0x582F: { name: 'exhaust temp model (after cat)', len: 2, dec: (b, i) => s16(b, i) * 0.1 - 273.14, min: -40, max: 1200, fast: false },
    0x4402: { name: 'oil temp', len: 2, dec: (b, i) => u16(b, i) * 0.75 - 48, min: -40, max: 180, fast: false },
};

/* Per value: its candidate DIDs in order. */
const CHAINS = {
    boost: [0x4205, 0x580B],
    timing: [0x59FA, 0x4A49],
    lambda: [0x5889, 0x5640],
    iat: [0x580F, 0x59D4],
    egt: [0x579B, 0x582F],
    oil: [0x4402],
};
/* Which setting switches a value on (afr needs lambda). */
const SHOWN = { boost: ['showBoost'], timing: ['showTiming'], lambda: ['showLambda', 'showAfr'], iat: ['showIat'], egt: ['showEgt'], oil: ['showOil'] };

class Val {
    constructor(fresh) { this.v = null; this.at = 0; this.fresh = fresh || FRESH_MS; }
    put(v) { if (typeof v === 'number' && isFinite(v)) { this.v = v; this.at = Date.now(); } }
    get() { return this.v !== null && Date.now() - this.at < this.fresh ? this.v : null; }
}

class Sources {
    constructor(signals, log, settings, wanted) {
        this.signals = signals; this.log = log; this.settings = settings;
        this.wanted = wanted || (() => true);
        this.oilSig = new Val(SIG_FRESH_MS);
        this.vals = {}; this.state = {};          // did -> Val; did -> 'ok' | 'gone' (unknown: not asked yet)
        Object.keys(DIDS).forEach((k) => { this.vals[k] = new Val(DIDS[k].fast ? FRESH_MS : FRESH_MS * 3); });
        this.engineAt = 0; this.tick = 0; this.timer = null; this.link = null; this.logged = {};
        this.screenShown = false;
    }

    start() {
        if (this.signals && this.signals.watch) {
            Promise.resolve(this.signals.watch(CDS, '1', {
                statusEngineTemperature: (x) => {
                    this.engineAt = Date.now();
                    const o = x && x.temperatureEngineOilDrive;
                    if (typeof o === 'number' && o !== 255) this.oilSig.put(o - 48);
                },
            }, this.log)).then((s) => this.log.info('sources: engine signal ' + (s && s.error ? 'error: ' + s.error : 'watched')))
                .catch((e) => this.log.warn('sources: engine signal: ' + (e && e.message || e)));
        }
        try {
            this.link = new ReadOnlyDiag(this.signals, this.log);
            this.link.init().then(() => this.log.info('sources: diagnostic link ' + (this.link.ready ? 'up' : 'not available')))
                .catch((e) => this.log.warn('sources: diagnostic link: ' + (e && e.message || e)));
        } catch (e) { this.log.warn('sources: no diagnostic link: ' + (e && e.message || e)); }
        this.timer = setInterval(() => { this._poll().catch((e) => this._once('poll', 'sources: ' + (e && e.message || e))); }, TICK_MS);
        if (this.timer.unref) this.timer.unref();
        return this;
    }

    stop() { clearInterval(this.timer); this.timer = null; }

    awake() { return Date.now() - this.engineAt < SIG_FRESH_MS; }

    /** The DID a value uses now: the first in its chain not refused (egt: by the setting). */
    _current(key) {
        let chain = CHAINS[key];
        if (key === 'egt') {
            const f = this.settings.get('egtFrom');
            if (f === 'manifold') chain = [0x579B]; else if (f === 'aftercat') chain = [0x582F];
        }
        return chain.find((d) => this.state[d] !== 'gone');
    }

    _wantedDids(slowTick) {
        const out = [];
        Object.keys(CHAINS).forEach((key) => {
            if (!SHOWN[key].some((s) => this.settings.get(s) !== false)) return;
            if (key === 'oil' && this.oilSig.get() !== null) return;          // the car's signal has it
            const d = this._current(key);
            if (d === undefined) return;
            if (DIDS[d].fast || slowTick) out.push(d);
            if (key === 'boost' && d === 0x4205 && slowTick && this.state[0x4201] !== 'gone') out.push(0x4201);
        });
        return out;
    }

    async _poll() {
        this.tick++;
        if (this.busy || !this.link || !this.link.ready) return;
        if (!this.wanted() || !(this.awake() || this.screenShown)) return;
        this.busy = true;
        try {
            const dids = this._wantedDids(this.tick % SLOW_EVERY === 0 || !this.firstDone);
            this.firstDone = true;
            // new ones on their own first: a refusal then names that one only
            const fresh = dids.filter((d) => !this.state[d]), known = dids.filter((d) => this.state[d] === 'ok');
            for (const d of fresh) await this._ask([d]);
            for (let i = 0; i < known.length; i += 8) await this._ask(known.slice(i, i + 8));
        } finally { this.busy = false; }
    }

    async _ask(dids) {
        let r = null;
        try { r = await this.link.readMany(DME, dids); } catch (e) { this._once('err', 'sources: ' + (e && e.message || e)); return; }
        if (!r) return;
        if (r[0] === 0x7F) {
            if (dids.length === 1 && ABSENT.indexOf(r[2]) >= 0) {
                this.state[dids[0]] = 'gone';
                this.log.info('sources: the DME has no ' + hex(dids[0]) + ' (' + DIDS[dids[0]].name + ')');
            } else if (dids.length > 1) dids.forEach((d) => { delete this.state[d]; });   // ask them one by one again
            return;
        }
        if (r[0] !== 0x62) return;
        let i = 1;
        while (i + 2 <= r.length) {
            const did = (r[i] << 8) | r[i + 1], d = DIDS[did];
            if (!d || dids.indexOf(did) < 0 || i + 2 + d.len > r.length) break;
            const v = d.dec(r, i + 2);
            if (v >= d.min && v <= d.max) this.vals[did].put(v);
            if (this.state[did] !== 'ok') { this.state[did] = 'ok'; this.log.info('sources: ' + hex(did) + ' (' + d.name + ') -> ' + v.toFixed(2)); }
            i += 2 + d.len;
        }
    }

    data() {
        const s = this.settings, demo = s.get('demo');
        if (demo === 'on' || (demo === 'auto' && this.engineAt === 0)) return demoData(s);
        const out = { src: {}, awake: this.awake(), demo: false };
        Object.keys(CHAINS).forEach((key) => {
            const d = this._current(key);
            out[key] = d !== undefined ? this.vals[d].get() : null;
            out.src[key] = d !== undefined && out[key] !== null ? 'DME ' + hex(d) : null;
        });
        if (out.boost !== null && this._current('boost') === 0x4205) {
            const baro = this.vals[0x4201].get();
            out.boost = baro !== null ? (out.boost - baro) / 1000 : null;
        } else if (out.boost !== null) out.boost = (out.boost - 1013) / 1000;    // 580B: against standard air pressure
        const oil = this.oilSig.get();
        if (oil !== null) { out.oil = oil; out.src.oil = 'car signal'; }
        if (out.egt !== null) out.src.egt += ' (calculated)';
        out.afr = out.lambda !== null ? out.lambda * (s.get('stoich') || 14.7) : null;
        out.src.afr = out.afr !== null ? 'lambda x ' + (s.get('stoich') || 14.7) : null;
        return out;
    }

    _once(key, msg) { if (!this.logged[key]) { this.logged[key] = true; this.log.info(msg); } }
}

const hex = (d) => ('000' + d.toString(16).toUpperCase()).slice(-4);

/** Made-up values that move, for the emulator and the preview. */
function demoData(settings) {
    const t = Date.now() / 1000, pull = Math.max(0, Math.sin(t / 5));
    const lambda = 1 - 0.18 * pull;
    const d = {
        boost: -0.5 + 1.9 * pull, timing: 22 - 16 * pull, lambda, afr: lambda * ((settings && settings.get('stoich')) || 14.7),
        iat: 32 + 8 * pull, egt: 620 + 300 * pull, oil: 104 + 4 * Math.sin(t / 23), awake: true, demo: true, src: {},
    };
    Object.keys(d).forEach((k) => { if (typeof d[k] === 'number') d.src[k] = 'demo'; });
    return d;
}

module.exports = { Sources, DIDS, CHAINS, demoData };
