'use strict';
/**
 * Cluster Gauges - boost, ignition timing, AFR, lambda, intake air, EGT and oil temperature on the
 * INSTRUMENT CLUSTER.
 *
 *   - sources.js: where each value comes from (read-only UDS reads of the DME, the car's oil signal).
 *     EGT is the DME's modelled exhaust temperature: the B58 has no exhaust gas temperature sensor.
 *   - cluster.js: the card on the cluster (or the HUD) through cluster-render (MGU Store, "Cluster renderer").
 *   - card.js: the card's drawing, shared by the cluster and this screen's preview.
 *
 * Started with the head unit (app.json "autostart"), so the card is on the cluster on every drive without
 * opening the app. The centre screen shows the same values large, where each comes from, and the card's state.
 *
 * Settings: Show on cluster (Off / On / Test frame), On (cluster / HUD), Position, Move, Size, which values,
 * the warning bands, lean warning, fuel (AFR), EGT from (auto / manifold model / after-cat model), units, demo.
 */
const mgu = require('./kit/mgu');
const G = require('./kit/gauges');
const { Sources } = require('./sources');
const { ClusterOut } = require('./cluster');
const Card = require('./card');

const W = 1600, H = 520;

async function background(bg) {
    const { settings, signals, log } = bg;
    let screenShown = false;
    // the units are asked only while the card or the screen wants the values
    const sources = new Sources(signals, log, settings, () => settings.get('cluster') !== 'off' || screenShown).start();
    const cluster = new ClusterOut(settings, log, sources).start();
    log.info('cluster gauges: running (cluster ' + settings.get('cluster') + ', on ' + settings.get('target') + ')');
    return { sources, cluster, shown: (v) => { screenShown = v; sources.screenShown = v; } };
}

mgu.run({
    background,
    async start(ctx) {
        const { ui, settings } = ctx;
        const bgd = ctx.background || await background(ctx);
        const { sources, cluster } = bgd;
        if (ui.onVisible) ui.onVisible((name, on) => { if (name === 'MAIN') bgd.shown(on); });
        if (!ui.isVisible || ui.isVisible('MAIN')) bgd.shown(true);
        const NAMES = { boost: 'Boost', timing: 'Ignition timing', afr: 'Air-fuel ratio', lambda: 'Lambda', iat: 'Intake air',
            egt: 'EGT (calculated)', oil: 'Engine oil' };

        function render() {
            const t = ctx.theme(), d = sources.data();
            const cv = ctx.canvas(W, H).clear(t.bg);
            const list = Card.items(settings);
            const n = Math.max(1, list.length), gap = 12, pw = (W - 48 - gap * (n - 1)) / n;
            list.forEach((it, i) => {
                const x = 24 + i * (pw + gap), v = d[it.key], b = Card.band(it, d, settings);
                G.panel(cv, t, x, 24, pw, 224, NAMES[it.key]);
                cv.text(Card.isNum(v) ? it.fmt(v, settings) : '--', x + pw / 2, 150, 64, b === 'none' ? t.dim : Card.COLOURS[b], { align: 'center', font: 'num', literal: true });
                cv.text(it.unit(settings), x + pw / 2, 186, 24, t.dim, { align: 'center', literal: true });
                cv.text(d.src[it.key] ? String(d.src[it.key]) : 'no data yet', x + pw / 2, 226, 16, t.dim, { align: 'center', literal: true });
            });
            if (!list.length) cv.text('Every value is switched off in Settings', W / 2, 150, 32, t.dim, { align: 'center' });
            // the card as the cluster gets it, and its state
            G.panel(cv, t, 24, 260, W - 48, 252, 'On the cluster');
            const g = Card.size(settings);
            Card.draw(cv, d, settings, { test: settings.get('cluster') === 'test', x: W - 24 - 8 - g.iw, y: 262 });
            const mode = settings.get('cluster');
            cv.text(mode === 'off' ? 'Off (Settings > Show on cluster)' : mode === 'test' ? 'Test frame (sample values)' : 'On', 48, 340, 28, t.text);
            cv.text(String(cluster.status()), 48, 380, 20, t.dim, { literal: true });
            if (d.demo) cv.text('DEMO: no car data', 48, 420, 20, t.warn);
            return ui.image('MAIN_GFX', cv);
        }
        ctx.loop('MAIN', 4, render);
        render().then(() => ctx.log.info('first frame done')).catch((e) => ctx.log.warn('first render: ' + e));
    },
});
