'use strict';
/**
 * card.js - the readout card drawn on the instrument cluster (and as a preview on the centre screen):
 * BOOST, TIMING, AFR, LAMBDA, IAT, EGT, OIL (those switched on), one row of up to four, else two rows.
 * Each cell is a label, the value and its unit, coloured by its band (cold blue, normal white, warm amber,
 * hot / lean red). Pure drawing: no I/O.
 *
 *   ITEMS                        the items, their keys, labels and formats
 *   items(settings)              the ones switched on, in order
 *   size(settings)               { iw, ih, cols, rows }: the picture's size for that many
 *   band(it, data, settings)     'none' | 'cold' | 'ok' | 'warn' | 'crit'
 *   draw(cv, data, settings, opts)   draws the card into cv (made at size()), opts.test: a bright frame;
 *                                    opts.x, opts.y: draw it there on a bigger canvas (not cleared)
 */
const { withAlpha } = require('./kit/canvas');

const CW = 150, CH = 124;
const isNum = (x) => typeof x === 'number' && isFinite(x);
const F = (s) => s.get('tempUnit') === 'f';
const temp = (c, s) => (F(s) ? c * 9 / 5 + 32 : c);
const tUnit = (s) => (F(s) ? '°F' : '°C');
const psi = (s) => s.get('boostUnit') === 'psi';

/* Lean under boost: lambda above the setting "leanAt" while boost is over 0.3 bar. */
function lean(d, s) {
    if (!isNum(d.lambda) || !isNum(d.boost) || d.boost < 0.3) return null;
    const at = s.get('leanAt') || 0.95;
    return d.lambda >= at + 0.05 ? 'crit' : d.lambda >= at ? 'warn' : 'ok';
}
function bands(v, s, cold, warn, crit) {
    if (crit && v >= s.get(crit)) return 'crit';
    if (warn && v >= s.get(warn)) return 'warn';
    if (cold && v < s.get(cold)) return 'cold';
    return 'ok';
}

const ITEMS = [
    { key: 'boost', set: 'showBoost', label: 'BOOST', unit: (s) => (psi(s) ? 'psi' : 'bar'),
        fmt: (v, s) => (psi(s) ? (v * 14.5038).toFixed(1) : v.toFixed(2)), band: () => 'ok' },
    { key: 'timing', set: 'showTiming', label: 'TIMING', unit: () => '°', fmt: (v) => v.toFixed(1), band: () => 'ok' },
    { key: 'afr', set: 'showAfr', label: 'AFR', unit: () => ':1', fmt: (v) => v.toFixed(1), band: (v, s, d) => lean(d, s) || 'ok' },
    { key: 'lambda', set: 'showLambda', label: 'LAMBDA', unit: () => '', fmt: (v) => v.toFixed(2), band: (v, s, d) => lean(d, s) || 'ok' },
    { key: 'iat', set: 'showIat', label: 'IAT', unit: tUnit, fmt: (v, s) => String(Math.round(temp(v, s))),
        band: (v, s) => bands(v, s, null, 'iatWarn', 'iatCrit') },
    { key: 'egt', set: 'showEgt', label: 'EGT', unit: tUnit, fmt: (v, s) => String(Math.round(temp(v, s))),
        band: (v, s) => bands(v, s, null, 'egtWarn', 'egtCrit') },
    { key: 'oil', set: 'showOil', label: 'OIL', unit: tUnit, fmt: (v, s) => String(Math.round(temp(v, s))),
        band: (v, s) => bands(v, s, 'oilCold', 'oilWarn', 'oilCrit') },
];
const COLOURS = { none: '#6b6f78', cold: '#4fa3ff', ok: '#ffffff', warn: '#ffb31a', crit: '#ff2a2a' };

function items(settings) { return ITEMS.filter((it) => settings.get(it.set) !== false); }

function size(settings) {
    const n = Math.max(1, items(settings).length);
    const rows = n <= 4 ? 1 : 2, cols = Math.ceil(n / rows);
    return { iw: cols * CW, ih: rows * CH, cols, rows };
}

function band(it, d, settings) { const v = d[it.key]; return isNum(v) ? it.band(v, settings, d) : 'none'; }

/** Draws the card. data: { boost, timing, afr, lambda, iat, egt, oil, demo }. */
function draw(cv, data, settings, opts) {
    opts = opts || {};
    const X = opts.x || 0, Y = opts.y || 0;
    if (opts.x === undefined) cv.clear([0, 0, 0, 0]);
    const list = items(settings), g = size(settings), IW = g.iw, IH = g.ih;
    const bg = settings.get('cardBg') || 'box';
    if (bg === 'box') cv.roundRect(X, Y, IW, IH, 18, withAlpha('#000000', 0.72));
    if (opts.test) cv.strokeRoundRect(X + 2, Y + 2, IW - 4, IH - 4, 16, 4, '#00e5ff');
    list.forEach((it, i) => {
        const col = i % g.cols, row = Math.floor(i / g.cols);
        // a short last row is centred
        const inRow = row === g.rows - 1 ? list.length - row * g.cols : g.cols;
        const x0 = X + (IW - inRow * CW) / 2 + col * CW, y0 = Y + row * CH, cx = x0 + CW / 2;
        const v = data[it.key], b = band(it, data, settings);
        cv.text(it.label, cx, y0 + 32, 20, '#9aa0a8', { align: 'center', font: 'bold', spacing: 1, literal: true });
        cv.text(isNum(v) ? it.fmt(v, settings) : '--', cx, y0 + 84, 46, COLOURS[b], { align: 'center', font: 'num', literal: true });
        cv.text(it.unit(settings), cx, y0 + 110, 18, '#9aa0a8', { align: 'center', literal: true });
        if (b === 'crit' || b === 'warn') cv.fillRect(x0 + 18, y0 + CH - 7, CW - 36, 4, COLOURS[b]);
    });
    if (data.demo) cv.text('DEMO', X + IW - 12, Y + IH - 8, 14, '#ffb31a', { align: 'right', font: 'bold', literal: true });
    return cv;
}

module.exports = { ITEMS, COLOURS, items, size, band, draw, isNum };
