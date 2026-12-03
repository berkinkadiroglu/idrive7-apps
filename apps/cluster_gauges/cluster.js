'use strict';
/**
 * cluster.js - the card on the instrument cluster (or the HUD), through cluster-render
 * (robertnisipeanu/idrive-apps native/cluster-render, installed from the MGU Store as "Cluster renderer").
 *
 *   - One IMAGE layer, class 'overlay', on the target 'panel' (iDrive 7: slot 0x203, 1920x720, the whole
 *     cluster drawn over the gauges) or 'hud'. Pictures only: shaders run on the cluster's own GPU, and a heavy
 *     one restarted a G21's cluster twice (apps/redline/README.md, "HUD drawing"), so none are used here.
 *   - Only the tiles that changed are sent (changedRects), at most 4 times a second, nothing when the picture is
 *     the same: tens of KB per update, against cluster-render's 2000-5500 KB/s budget shared with the map.
 *   - Hidden (the slot released after cluster-render's 3 s linger) while the car sends no temperatures.
 *   - Never throws: an uncaught error exits the app, and MainApp wipes an app's data on its first crash and
 *     uninstalls it on the second.
 *
 * Settings: cluster (off | on | test), target (panel | hud), position, moveX, moveY, size.
 */
const { Canvas } = require('./kit/canvas');
const Card = require('./card');
let ClusterRender = null;
try { ClusterRender = require('./cluster_render_client').ClusterRender; } catch (e) { /* logged at start */ }

const TICK_MS = 250;
const DEFAULT_SIZES = { panel: [1920, 720], hud: [800, 480] };

function sizesOf(targets) {
    const out = {};
    String(targets || '').split(',').forEach((p) => {
        const m = /^(\w+):(\d+)x(\d+)$/.exec(p.trim());
        if (m) out[m[1]] = [Number(m[2]), Number(m[3])];
    });
    return out;
}

/** Where the card goes on the target: { x, y, w, h }. */
function placeOf(settings, target, size) {
    const [sw, sh] = size || DEFAULT_SIZES[target] || DEFAULT_SIZES.panel;
    const pct = (settings.get('size') || 100) / 100 * (target === 'hud' ? 0.7 : 1);
    const g = Card.size(settings), w = Math.round(g.iw * pct), h = Math.round(g.ih * pct);
    let x, y;
    if (target === 'hud') { x = (sw - w) / 2; y = sh * 0.3; } else {
        switch (settings.get('position')) {
            case 'top': x = (sw - w) / 2; y = 24; break;
            case 'left': x = 80; y = sh - h - 60; break;
            case 'right': x = sw - w - 80; y = sh - h - 60; break;
            case 'middle': x = (sw - w) / 2; y = (sh - h) / 2; break;
            default: x = (sw - w) / 2; y = sh - h - 24;            // 'bottom'
        }
    }
    x += settings.get('moveX') || 0; y += settings.get('moveY') || 0;
    x = Math.max(0, Math.min(sw - w, Math.round(x))); y = Math.max(0, Math.min(sh - h, Math.round(y)));
    return { x, y, w, h };
}

class ClusterOut {
    constructor(settings, log, sources) {
        this.settings = settings; this.log = log; this.sources = sources;
        this.cr = null; this.layer = 0; this.layerTarget = ''; this.place = null; this.visible = null;
        this.cv = null; this.prev = null; this.lastSent = 0;
        this.sizes = {}; this.state = 'off'; this.timer = null;
    }

    start() {
        if (!ClusterRender) this.log.warn('cluster: cluster_render_client.js is missing from the app');
        this.timer = setInterval(() => this._safe('tick', () => this._tick()), TICK_MS);
        if (this.timer.unref) this.timer.unref();
        return this;
    }

    /** For the centre screen: what the cluster card is doing, in words. */
    status() { return this.state; }

    _safe(what, fn) { try { fn(); } catch (e) { this.log.warn('cluster: ' + what + ': ' + (e && e.stack || e)); } }

    _tick() {
        const mode = this.settings.get('cluster');
        if (mode === 'off' || !ClusterRender) { this._disconnect(); this.state = ClusterRender ? 'off' : 'client missing'; return; }
        if (!this.cr) this._connect();
        if (!this.ready) return;
        const target = this.settings.get('target') === 'hud' ? 'hud' : 'panel';
        const g = Card.size(this.settings);
        if (this.layer && (this.layerTarget !== target || !this.cv || this.cv.w !== g.iw || this.cv.h !== g.ih)) this._dropLayer();
        const place = placeOf(this.settings, target, this.sizes[target]);
        if (!this.layer) {
            this.layer = this.cr.image({ target, klass: 'overlay', x: place.x, y: place.y, w: place.w, h: place.h,
                iw: g.iw, ih: g.ih, fps: 4, visible: false });
            if (!this.layer) { this.state = 'layer refused'; return; }
            this.cv = new Canvas(g.iw, g.ih);
            this.layerTarget = target; this.place = place; this.visible = false; this.prev = null;
            this.log.info('cluster: layer on ' + target + ' at ' + JSON.stringify(place));
        } else if (!this.place || ['x', 'y', 'w', 'h'].some((k) => this.place[k] !== place[k])) {
            this.cr.set(this.layer, place); this.place = place;
            this.log.info('cluster: moved to ' + JSON.stringify(place));
        }
        const test = mode === 'test', d = test ? sampleData() : this.sources.data();
        const has = Card.items(this.settings).some((it) => Card.isNum(d[it.key]));
        const show = test || (has && (d.awake || this.settings.get('demo') === 'on'));
        this._draw(d, test);
        if (show !== this.visible) { this.cr.set(this.layer, { visible: show }); this.visible = show; }
    }

    _draw(d, test) {
        const now = Date.now();
        if (now - this.lastSent < 250) return;
        Card.draw(this.cv, d, this.settings, { test });
        const cur = this.cv.d, row = this.cv.w * 4;
        if (!this.prev) {
            if (this.cr.pixels(this.layer, null, Buffer.from(cur))) { this.prev = Uint8Array.from(cur); this.lastSent = now; }
            return;
        }
        const rects = changedRects(cur, this.prev, this.cv.w, this.cv.h);
        if (!rects.length) return;
        if (this.cr.pixels(this.layer, rects, packRects(cur, this.cv.w, rects))) { this.prev.set(cur); this.lastSent = now; }
    }

    _connect() {
        this.cr = new ClusterRender('cluster_gauges');
        this.ready = false; this.state = 'connecting to cluster-render';
        this.cr.on('ready', () => this._safe('ready', () => {
            this.ready = true; this.prev = null;      // the client sends the layer again whole; then ours
            this.sizes = sizesOf(this.cr.targets);
            this.log.info('cluster: connected (' + this.cr.backend + ', targets ' + this.cr.targets + ')');
            if (this.cr.backend === 'id8' && this.settings.get('target') !== 'hud') {
                this.log.warn('cluster: iDrive 8 has no panel target; set the target to HUD');
            }
            this.state = 'connected';
        }));
        this.cr.on('disconnected', () => this._safe('disconnected', () => {
            this.ready = false; this.state = 'cluster-render not running (installed from the MGU Store?)';
        }));
        this.cr.on('target', (name, state, holder, reason, guideDisabled, disabled) => this._safe('target', () => {
            if (name !== this.layerTarget) return;
            this.state = disabled ? 'turned off by cluster-render\'s guard' : name + ': ' + state + (holder ? ' behind ' + holder : '') + (reason ? ' (' + reason + ')' : '');
            this.log.info('cluster: target ' + this.state);
        }));
        this.cr.on('layer', (ref, state, reason) => this._safe('layer', () => {
            if (ref === this.layer) this.log.info('cluster: layer ' + state + (reason ? ' (' + reason + ')' : ''));
        }));
        this.cr.on('refused', (op, ref, reason) => this._safe('refused', () => {
            this.log.warn('cluster: refused ' + op + ' ' + ref + ': ' + reason); this.state = 'refused: ' + reason;
        }));
        this.cr.on('error', (e) => this._safe('error', () => this.log.warn('cluster: ' + (e && e.message || e))));
        this.cr.connect();
        this.log.info('cluster: connecting to cluster-render');
    }

    _dropLayer() {
        if (this.cr && this.layer) this.cr.drop(this.layer);
        this.layer = 0; this.layerTarget = ''; this.place = null; this.visible = null; this.prev = null;
    }

    _disconnect() {
        if (!this.cr) return;
        this._dropLayer();
        this._safe('close', () => { this.cr.removeAllListeners(); this.cr.close(); });
        this.cr = null; this.ready = false;
        this.log.info('cluster: off');
    }
}

/**
 * The changed parts of picture a against b (both w x h RGBA), as rects: TW x TH tiles, runs of changed tiles in a
 * tile row merged. Each value's digits change alone, so a few small rects go instead of whole rows.
 * More than 64 rects (the protocol's most): one box around them all.
 */
const TW = 50, TH = 31;
function changedRects(a, b, w, h) {
    const out = [], row = w * 4;
    for (let ty = 0; ty < h; ty += TH) {
        const th = Math.min(TH, h - ty);
        let run = null;
        for (let tx = 0; tx < w; tx += TW) {
            const tw = Math.min(TW, w - tx);
            let diff = false;
            for (let y = ty; y < ty + th && !diff; y++) {
                const s = y * row + tx * 4, e = s + tw * 4;
                for (let i = s; i < e; i++) if (a[i] !== b[i]) { diff = true; break; }
            }
            if (diff) { if (run) run.w += tw; else { run = { x: tx, y: ty, w: tw, h: th }; out.push(run); } } else run = null;
        }
    }
    if (out.length <= 64) return out;
    const x0 = Math.min.apply(null, out.map((r) => r.x)), y0 = Math.min.apply(null, out.map((r) => r.y));
    const x1 = Math.max.apply(null, out.map((r) => r.x + r.w)), y1 = Math.max.apply(null, out.map((r) => r.y + r.h));
    return [{ x: x0, y: y0, w: x1 - x0, h: y1 - y0 }];
}

/** The rects' rows packed one rect after another (what cr.pixels takes). */
function packRects(d, w, rects) {
    let n = 0;
    rects.forEach((r) => { n += r.w * r.h * 4; });
    const out = Buffer.alloc(n), src = Buffer.from(d.buffer, d.byteOffset, d.length);
    let off = 0;
    rects.forEach((r) => {
        for (let y = 0; y < r.h; y++) { src.copy(out, off, ((r.y + y) * w + r.x) * 4, ((r.y + y) * w + r.x + r.w) * 4); off += r.w * 4; }
    });
    return out;
}

/** What the test frame shows: one value in each band. */
function sampleData() { return { boost: 1.42, timing: 8.5, lambda: 0.98, afr: 14.4, iat: 58, egt: 955, oil: 72, awake: true, demo: false }; }

module.exports = { ClusterOut, placeOf, sizesOf, changedRects, packRects };
