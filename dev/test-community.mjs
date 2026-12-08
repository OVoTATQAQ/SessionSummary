/**
 * Unit and integration tests for the pure-frontend community edition.
 * Run: node --test dev/test-community.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const communityJs = (file) => pathToFileURL(path.resolve(here, '..', 'community', 'Session Summary by zmzzzz', 'js', file)).href;

const { SessionStore, storageKeyFor } = await import(communityJs('session.js'));
const fmt = await import(communityJs('format.js'));
const { normalizeSettings, DEFAULT_SETTINGS } = await import(communityJs('settings.js'));
const { createOverlay } = await import(communityJs('app.js'));

function memoryStorage() {
    const map = new Map();
    return {
        getItem: (k) => (map.has(k) ? map.get(k) : null),
        setItem: (k, v) => { map.set(k, String(v)); },
        removeItem: (k) => { map.delete(k); },
    };
}

function makeFrame(stateName, { paused = false, gameTime = 0, results = null, beatmap = null } = {}) {
    return {
        state: { name: stateName },
        game: { paused },
        session: { playTime: gameTime },
        resultsScreen: results,
        beatmap,
    };
}

function makeResults(overrides = {}) {
    return {
        scoreId: 1001,
        playerName: 'zmzzzz',
        score: 950000,
        accuracy: 98.75,
        maxCombo: 450,
        rank: 'S',
        createdAt: '2026-12-08T10:00:00Z',
        pp: { current: 215.4 },
        hits: { '0': 2 },
        mods: { name: 'HD', array: ['HD'] },
        mode: { name: 'osu' },
        ...overrides,
    };
}

const sampleBeatmap = {
    checksum: 'abc123',
    artist: 'Camellia',
    title: 'Exit This Earths Atomosphere',
    version: 'Evolution',
    mode: { name: 'osu' },
};

test('community defaults match pure-frontend configuration', () => {
    const settings = normalizeSettings({});
    assert.equal('recorderUrl' in settings, false);
    assert.equal(settings.resetOnOsuRestart, true);
    assert.equal(settings.autoResetHours, 4);
    assert.equal(settings.fontFamily, 'Roboto Mono, sans-serif');
    assert.equal(settings.mainMetric, DEFAULT_SETTINGS.mainMetric);
});

test('play time accumulates only confirmed unpaused intervals <= 1s', () => {
    let clock = 1_000_000;
    const store = new SessionStore({ storageKey: 't1', storage: memoryStorage(), now: () => clock });

    store.push(makeFrame('play', { beatmap: sampleBeatmap }));
    clock += 200;
    store.push(makeFrame('play', { beatmap: sampleBeatmap }));
    clock += 250;
    store.push(makeFrame('play', { paused: true, beatmap: sampleBeatmap }));
    clock += 500;
    store.push(makeFrame('play', { paused: true, beatmap: sampleBeatmap }));
    clock += 300;
    store.push(makeFrame('play', { beatmap: sampleBeatmap }));
    clock += 2500; // unconfirmed gap > 1000ms
    store.push(makeFrame('play', { beatmap: sampleBeatmap }));

    assert.equal(store.summary().playMs, 450);
    assert.equal(store.summary().attempts, 1);
});

test('osu!stable restart requires two consecutive dropped session.playTime frames', () => {
    let clock = 2_000_000;
    const store = new SessionStore({ storageKey: 't2', storage: memoryStorage(), now: () => clock });
    store.setResetOnOsuRestart(true);

    store.push(makeFrame('resultScreen', { gameTime: 180_000, results: makeResults({ scoreId: 1 }), beatmap: sampleBeatmap }));
    assert.equal(store.summary().count, 1);

    // Single-frame corrupt read must NOT reset
    clock += 1000;
    store.push(makeFrame('menu', { gameTime: 500 }));
    assert.equal(store.summary().count, 1);

    // Next frame returns to normal high clock -> streak resets
    clock += 1000;
    store.push(makeFrame('menu', { gameTime: 182_000 }));
    assert.equal(store.summary().count, 1);

    // Real osu!stable restart: two consecutive positive low clock frames
    clock += 60_000;
    store.push(makeFrame('menu', { gameTime: 3_000 }));
    assert.equal(store.summary().count, 1, 'wait for second confirmation frame');
    clock += 200;
    store.push(makeFrame('menu', { gameTime: 3_200 }));
    assert.equal(store.summary().count, 0, 'session should reset on confirmed restart');
    assert.equal(store.session.maxGameTime, 3_200);
});

test('osu!lazer (session.playTime = 0) never false-triggers restart reset', () => {
    let clock = 3_000_000;
    const store = new SessionStore({ storageKey: 't3', storage: memoryStorage(), now: () => clock });
    store.setResetOnOsuRestart(true);

    store.push(makeFrame('resultScreen', { gameTime: 0, results: makeResults({ scoreId: 2 }), beatmap: sampleBeatmap }));
    clock += 5000;
    store.push(makeFrame('menu', { gameTime: 0 }));
    clock += 5000;
    store.push(makeFrame('menu', { gameTime: 0 }));
    assert.equal(store.summary().count, 1);
});

test('autoResetHours splits session after idle gap and preserves game clock', () => {
    let clock = 4_000_000;
    const store = new SessionStore({ storageKey: 't4', storage: memoryStorage(), now: () => clock });
    store.setAutoSplitHours(4);

    store.push(makeFrame('resultScreen', { gameTime: 50_000, results: makeResults({ scoreId: 10 }), beatmap: sampleBeatmap }));
    assert.equal(store.summary().count, 1);

    clock += 5 * 3600 * 1000;
    store.push(makeFrame('resultScreen', { gameTime: 60_000, results: makeResults({ scoreId: 11, score: 800000 }), beatmap: sampleBeatmap }));
    assert.equal(store.summary().count, 1);
    assert.equal(store.summary().plays[0].scoreId, 11);
    assert.equal(store.session.maxGameTime, 60_000);
});

test('late-arriving PP and scoreId merge into existing play without duplicating', () => {
    let clock = 5_000_000;
    const store = new SessionStore({ storageKey: 't5', storage: memoryStorage(), now: () => clock });

    store.push(makeFrame('resultScreen', {
        results: makeResults({ scoreId: 0, pp: { current: 0 } }),
        beatmap: sampleBeatmap,
    }));
    assert.equal(store.summary().count, 1);
    assert.equal(store.summary().ppTotal, 0);

    clock += 500;
    store.push(makeFrame('resultScreen', {
        results: makeResults({ scoreId: 7777, pp: { current: 312.5 } }),
        beatmap: sampleBeatmap,
    }));
    assert.equal(store.summary().count, 1);
    assert.equal(store.summary().ppTotal, 312.5);
    assert.equal(store.summary().plays[0].scoreId, 7777);
});

test('two instances sharing localStorage merge plays/intervals and respect reset generation', () => {
    let clock = 6_000_000;
    const shared = memoryStorage();
    const a = new SessionStore({ storageKey: 'shared', storage: shared, now: () => clock });
    const b = new SessionStore({ storageKey: 'shared', storage: shared, now: () => clock });

    a.push(makeFrame('play', { beatmap: sampleBeatmap }));
    b.push(makeFrame('play', { beatmap: sampleBeatmap }));
    clock += 500;
    a.push(makeFrame('play', { beatmap: sampleBeatmap }));
    b.push(makeFrame('play', { beatmap: sampleBeatmap }));
    a.flush();
    b.flush();

    assert.equal(b.summary().playMs, 500, 'overlapping intervals must union, not double');
    assert.equal(b.summary().attempts, 1, 'simultaneous attempts must deduplicate');

    a.push(makeFrame('resultScreen', { results: makeResults({ scoreId: 21 }), beatmap: sampleBeatmap }));
    b.push(makeFrame('resultScreen', { results: makeResults({ scoreId: 22, score: 910000 }), beatmap: sampleBeatmap }));
    assert.equal(b.summary().count, 2);

    a.reset();
    clock += 5000;
    b.push(makeFrame('menu'));
    assert.equal(b.summary().count, 0, 'older instance adopts higher generation reset');
});

test('format helpers use English fallback and grade normalization', () => {
    assert.equal(fmt.formatBeatmap({}), 'Unknown Beatmap');
    assert.equal(fmt.compactPlay({}).map, 'Unknown Beatmap');
    assert.equal(fmt.normalizeGrade('XH'), 'SSH');
    assert.equal(fmt.normalizeGrade('X'), 'SS');
    assert.equal(fmt.formatDuration(126_000), '2m 06s');
    assert.equal(storageKeyFor('Session Summary by zmzzzz'), 'sessionSummary.v1:session-summary-by-zmzzzz');
});

test('createOverlay renders English UI, enforces V2_FILTERS, and handles resetSession rising edge', () => {
    const makeEl = () => {
        const classes = new Set();
        return {
            hidden: false,
            textContent: '',
            dataset: {},
            scrollWidth: 100,
            clientWidth: 320,
            children: [],
            classList: {
                toggle: (name, force) => { if (force) classes.add(name); else classes.delete(name); },
                contains: (name) => classes.has(name),
            },
            replaceChildren(...nodes) { this.children = nodes; },
            append(...nodes) { this.children.push(...nodes); },
        };
    };

    const byId = new Map([
        ['session', makeEl()], ['ss-label', makeEl()], ['ss-main', makeEl()],
        ['ss-stats', makeEl()], ['ss-best', makeEl()], ['ss-playtime', makeEl()],
        ['ss-span', makeEl()], ['ss-score', makeEl()], ['ss-misses', makeEl()],
        ['ss-grades', makeEl()], ['ss-recent', makeEl()], ['ss-badge', makeEl()],
    ]);
    const cssVars = new Map();
    const fakeDoc = {
        getElementById: (id) => byId.get(id) || null,
        createElement: () => makeEl(),
        documentElement: { style: { setProperty: (k, v) => cssVars.set(k, v) } },
    };

    let v2Callback = null;
    let v2Filters = null;
    let cmdCallback = null;
    const fakeSocket = {
        onConnectionChange: null,
        api_v2: (cb, filters) => { v2Callback = cb; v2Filters = filters; },
        commands: (cb) => { cmdCallback = cb; },
        requestSettings: () => {},
        destroy: () => {},
    };

    const origRaf = globalThis.requestAnimationFrame;
    const origCancelRaf = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = () => 1;
    globalThis.cancelAnimationFrame = () => {};

    try {
        const overlay = createOverlay({ socket: fakeSocket, root: fakeDoc, storage: memoryStorage(), storageKey: 'ui-test' });
        overlay.start();

        assert.ok(Array.isArray(v2Filters) && v2Filters.length > 0, 'must pass WebSocket filters');
        assert.ok(v2Filters.some((f) => f.field === 'session' && f.keys.includes('playTime')));

        // Saved resetSession: true on initial getSettings must NOT wipe existing plays
        overlay.store.push(makeFrame('resultScreen', { results: makeResults({ scoreId: 50 }), beatmap: sampleBeatmap }));
        cmdCallback({ command: 'getSettings', message: { showStatusBadge: true, resetSession: true, visibility: 'Always' } });
        assert.equal(overlay.store.summary().count, 1, 'initial saved resetSession=true must not reset');

        overlay.render();
        assert.equal(byId.get('ss-badge').textContent, 'DISCONNECTED');
        assert.equal(cssVars.get('--ss-font'), 'Roboto Mono, sans-serif');

        fakeSocket.onConnectionChange(true);
        overlay.render();
        assert.equal(byId.get('ss-badge').textContent, 'WAITING FOR OSU!');

        v2Callback(makeFrame('resultScreen', { results: makeResults({ scoreId: 51, pp: { current: 100 } }), beatmap: sampleBeatmap }));
        overlay.render();
        assert.equal(byId.get('ss-badge').hidden, true);
        assert.equal(byId.get('ss-main').textContent, '+315.4PP');

        // Uncheck then check resetSession -> triggers manual reset
        cmdCallback({ command: 'getSettings', message: { resetSession: false } });
        cmdCallback({ command: 'getSettings', message: { resetSession: true } });
        assert.equal(overlay.store.summary().count, 0);

        overlay.stop();
    } finally {
        globalThis.requestAnimationFrame = origRaf;
        globalThis.cancelAnimationFrame = origCancelRaf;
    }
});
