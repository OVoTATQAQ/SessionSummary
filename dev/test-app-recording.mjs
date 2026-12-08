import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createOverlay } from '../js/app.js';
import WebSocketManager from '../js/socket.js';

function harness({ failPost = false, failRun = false, storage = null, settings = {}, deferSettings = false } = {}) {
    let clock = Date.UTC(2026, 9, 7, 4);
    const realNow = Date.now;
    Date.now = () => clock;
    const root = { documentElement: { style: { setProperty() {} } }, getElementById() { return null; } };
    const old = { document: globalThis.document, window: globalThis.window, fetch: globalThis.fetch, raf: globalThis.requestAnimationFrame, si: globalThis.setInterval, ci: globalThis.clearInterval, st: globalThis.setTimeout, ct: globalThis.clearTimeout };
    globalThis.document = root;
    globalThis.window = { COUNTER_PATH: 'Session Summary by Hermes', addEventListener() {}, removeEventListener() {} };
    const raf = [], intervals = [], timers = [], calls = [];
    globalThis.requestAnimationFrame = fn => { raf.push(fn); return raf.length; };
    globalThis.setInterval = fn => { intervals.push(fn); return intervals.length; };
    globalThis.clearInterval = () => {};
    globalThis.setTimeout = (fn, ms) => { timers.push({ fn, ms, cleared: false }); return timers.length; };
    globalThis.clearTimeout = id => { if (timers[id - 1]) timers[id - 1].cleared = true; };
    const run = { runId: `osu:123:${clock - 1000}`, pid: 123, startedAt: clock - 1000, startedAtIso: new Date(clock - 1000).toISOString() };
    let failure = failPost;
    let runFailure = failRun;
    globalThis.fetch = async (url, options = {}) => {
        calls.push({ url, options });
        if (url.endsWith('/run') && runFailure) throw new Error('fixture recorder offline');
        if (url.endsWith('/run')) return { ok: true, json: async () => ({ ok: true, run, record: null }) };
        if (options.method === 'POST' && failure) return { ok: false, status: 500, json: async () => ({ ok: false }) };
        return { ok: true, json: async () => ({ ok: true, runId: run.runId, record: null, file: 'fixture.json' }) };
    };
    const values = new Map();
    const mem = storage ?? {
        get length() { return values.size; },
        key: index => [...values.keys()][index] ?? null,
        getItem: key => values.get(key) ?? null,
        setItem: (key, value) => values.set(key, value),
        removeItem: key => values.delete(key),
    };
    let callback, settingsCallback;
    const receiveSettings = message => settingsCallback({ command: 'getSettings', message });
    const socket = {
        api_v2(fn) { callback = fn; },
        commands(fn) {
            settingsCallback = fn;
            if (!deferSettings) receiveSettings(settings);
        },
        requestSettings() {},
    };
    const app = createOverlay({ socket, root, storage: mem, storageKey: 'app-recording-test' });
    app.start();
    const posts = () => calls.filter(c => c.options.method === 'POST');
    const frame = (state = 'menu', id = 1) => ({ state: { name: state }, game: { paused: false }, beatmap: { checksum: 'a'.repeat(32), title: 'Test fixture', version: 'Test', mode: { name: 'mania' }, stats: { stars: { total: 4 } } }, resultsScreen: state.includes('result') ? { scoreId: id, score: 900000 + id, accuracy: 98, maxCombo: 100, rank: 'S', createdAt: new Date(clock).toISOString(), pp: { current: 100, fc: 120 }, hits: { '0': 0 }, playerName: 'fixture', mode: { name: 'mania' }, mods: { name: 'NM' } } : {} });
    return {
        app, mem, run, calls, intervals, timers, posts, receiveSettings,
        push(state, id) { callback(frame(state, id)); },
        advance(ms) { clock += ms; },
        async settle() { for (let i = 0; i < 20; i++) await Promise.resolve(); },
        setFailure(value) { failure = value; },
        setRunFailure(value) { runFailure = value; },
        renderFrame() { const fn = raf.shift(); fn?.(); },
        cleanup() {
            app.stop?.();
            Date.now = realNow;
            globalThis.document = old.document; globalThis.window = old.window; globalThis.fetch = old.fetch;
            globalThis.requestAnimationFrame = old.raf;
            globalThis.setInterval = old.si; globalThis.clearInterval = old.ci; globalThis.setTimeout = old.st; globalThis.clearTimeout = old.ct;
        },
    };
}

function postedScoreIds(h, url) {
    return [...new Set(h.posts().filter(call => call.url === `${url}/session`)
        .flatMap(call => JSON.parse(call.options.body).session.plays.map(play => play.scoreId)))];
}

test('收到地址设置前只记录到浏览器，回包后把已观察的成绩同步到正确地址', async () => {
    const h = harness({ deferSettings: true });
    try {
        h.push('resultScreen', 41);
        await h.settle();
        assert.equal(h.app.store.summary().count, 1);
        assert.equal(h.calls.length, 0);

        const url = 'http://127.0.0.1:8790';
        h.receiveSettings({ recorderUrl: url });
        await h.settle();
        assert.ok(h.calls.every(call => call.url.startsWith(`${url}/`)));
        assert.deepEqual(postedScoreIds(h, url), [41]);
    } finally { h.cleanup(); }
});

test('晚到的空地址设置不会向默认记录服务发请求', async () => {
    const h = harness({ deferSettings: true });
    try {
        h.push('resultScreen', 41);
        await h.settle();
        h.receiveSettings({ recorderUrl: '' });
        h.advance(150);
        h.push('resultScreen', 42);
        await h.settle();
        assert.equal(h.app.store.summary().count, 2);
        assert.equal(h.calls.length, 0);
    } finally { h.cleanup(); }
});

test('切换地址和刷新页面都不会把旧队列或旧成绩发给新地址，切回可重试', async () => {
    const originalUrl = 'http://127.0.0.1:8788';
    const nextUrl = 'http://127.0.0.1:8790';
    const first = harness({ failPost: true });
    try {
        first.push('play');
        await first.settle();
        first.advance(150);
        first.push('resultScreen', 51);
        await first.settle();
        assert.ok(first.posts().some(call => call.url === `${originalUrl}/session`));
        const pending = Object.values(first.app.recorder.outbox).flatMap(entry => entry.session.plays);
        assert.deepEqual(pending.map(play => play.scoreId), [51]);

        first.advance(150);
        first.setFailure(false);
        first.receiveSettings({ recorderUrl: nextUrl });
        await first.settle();
        first.advance(150);
        first.push('play');
        await first.settle();
        first.advance(150);
        first.push('resultScreen', 52);
        await first.settle();
        assert.deepEqual(postedScoreIds(first, nextUrl), [52]);
        const last = JSON.parse(first.posts().at(-1).options.body);
        assert.equal(last.session.playMs, 150);
        assert.equal(last.session.attempts, 1);
    } finally { first.cleanup(); }

    const reloaded = harness({ storage: first.mem, settings: { recorderUrl: nextUrl } });
    try {
        reloaded.advance(750);
        reloaded.push('menu');
        await reloaded.settle();
        assert.deepEqual(postedScoreIds(reloaded, nextUrl), [52]);

        reloaded.advance(150);
        reloaded.receiveSettings({ recorderUrl: originalUrl });
        await reloaded.settle();
        assert.deepEqual(postedScoreIds(reloaded, originalUrl), [51]);
        assert.equal(Object.keys(reloaded.app.recorder.outbox).length, 0);
    } finally { reloaded.cleanup(); }
});

test('没有有效游戏帧时，rAF不得上传旧快照', async () => {
    const h = harness();
    try { h.renderFrame(); await h.settle(); assert.equal(h.posts().length, 0); }
    finally { h.cleanup(); }
});
test('rAF完全不运行，结算仍立即请求保存并带真实runId', async () => {
    const h = harness();
    try {
        h.push('menu'); await h.settle(); const before = h.posts().length;
        h.advance(150); h.push('resultScreen'); await h.settle();
        assert.ok(h.posts().length > before, '结算没有直接触发POST');
        const body = JSON.parse(h.posts().at(-1).options.body);
        assert.equal(body.runId, h.run.runId);
        assert.equal(body.session.plays.length, 1);
    } finally { h.cleanup(); }
});
test('HTTP500保留待发数据，独立定时重试成功后才标记同步', async () => {
    const h = harness({ failPost: true });
    try {
        h.push('menu'); await h.settle(); h.advance(150); h.push('resultScreen'); await h.settle();
        assert.notEqual(h.app.state.syncedPlays, 1, '失败响应被当作成功');
        const before = h.posts().length;
        h.setFailure(false); h.advance(5000);
        for (const timer of [...h.timers]) if (!timer.cleared && timer.ms < 15000) timer.fn();
        for (const fn of h.intervals) fn();
        await h.settle();
        assert.ok(h.posts().length > before, '没有独立于rAF的重试');
        assert.equal(h.app.state.syncedPlays, 1);
    } finally { h.cleanup(); }
});
test('只有400ms数据停顿，不应重开或把旧场归到另一身份', async () => {
    const h = harness();
    try {
        h.push('menu'); await h.settle(); h.advance(150); h.push('resultScreen'); await h.settle();
        h.advance(400); h.push('menu'); await h.settle();
        assert.equal(h.app.store.summary().count, 1);
        assert.equal(h.app.store.session.runId, h.run.runId);
    } finally { h.cleanup(); }
});
test('记录服务离线不影响本地帧计时，也不会每帧轮询失败的服务', async () => {
    const h = harness({ failRun: true });
    try {
        for (let i = 0; i < 21; i++) {
            h.push('play'); await h.settle();
            if (i < 20) h.advance(150);
        }
        assert.equal(h.app.store.session.playMs, 3000);
        assert.ok(h.calls.filter(c => c.url.endsWith('/run')).length <= 4);
        assert.equal(h.posts().length, 0);
    } finally { h.cleanup(); }
});

test('600ms短停顿的帧不乱序回放或重复计时', async () => {
    const h=harness();
    try {
        h.push('play'); await h.settle();
        h.advance(600); h.push('play'); await h.settle();
        h.advance(150); h.push('play'); await h.settle();
        h.advance(300); h.push('play'); await h.settle();
        assert.equal(h.app.store.summary().playMs,1050);
        assert.equal(h.app.recorder.pendingFrames.length,0);
    } finally { h.cleanup(); }
});

test('短停顿后的菜单帧不能被更晚的结算越过而多算游玩时长', async () => {
    const h=harness();
    try {
        h.push('play'); await h.settle();
        h.advance(600); h.push('menu'); await h.settle();
        h.advance(150); h.push('resultScreen'); await h.settle();
        assert.equal(h.app.store.summary().playMs,600);
    } finally { h.cleanup(); }
});

test('身份轮询不触发每秒写盘，常规打图按五秒同步，结算立即保存', async () => {
    const h = harness();
    try {
        h.push('play');
        await h.settle();
        const before = h.posts().length;
        for (let i = 0; i < 60; i++) {
            h.advance(150);
            h.push('play');
            await h.settle();
        }
        assert.equal(h.app.store.session.playMs, 9000);
        assert.ok(h.calls.filter(call => call.url.endsWith('/run')).length >= 8);
        assert.equal(h.posts().length - before, 1);
        h.advance(150);
        h.push('resultScreen');
        await h.settle();
        const last = JSON.parse(h.posts().at(-1).options.body);
        assert.equal(last.session.plays.length, 1);
        assert.equal(last.session.playMs, 9150);
    } finally { h.cleanup(); }
});

test('断流后暂停身份轮询，仍补传最后一段时长，恢复首帧重新确认进程', async () => {
    const h = harness();
    try {
        h.push('play');
        await h.settle();
        h.advance(150);
        h.push('play');
        await h.settle();
        const runRequests = () => h.calls.filter(call => call.url.endsWith('/run')).length;
        const initial = runRequests();
        h.setFailure(true);
        h.advance(4000);
        h.app.recorder.heartbeat();
        await h.settle();
        assert.ok(Object.values(h.app.recorder.outbox).some(entry => entry.session.playMs === 150));

        h.setFailure(false);
        h.advance(5000);
        h.app.recorder.heartbeat();
        await h.settle();
        assert.equal(runRequests(), initial);
        assert.equal(Object.keys(h.app.recorder.outbox).length, 0);
        assert.equal(JSON.parse(h.posts().at(-1).options.body).session.playMs, 150);

        h.push('menu');
        await h.settle();
        assert.equal(runRequests(), initial + 1);
        assert.equal(h.app.store.session.playMs, 150);
    } finally { h.cleanup(); }
});

test('commands首次打开及重连都拉设置，慢握手请求不会丢失', () => {
    const originalWS = globalThis.WebSocket, originalST = globalThis.setTimeout, originalCT = globalThis.clearTimeout;
    const sockets = [], timers = [];
    class FakeWS {
        static OPEN = 1;
        constructor(url) { this.url = url; this.readyState = 0; this.sent = []; sockets.push(this); }
        send(text) { this.sent.push(text); }
        open() { this.readyState = 1; this.onopen?.(); }
        close() { this.readyState = 3; this.onclose?.(); }
    }
    globalThis.WebSocket = FakeWS; globalThis.setTimeout = (fn, delay) => { timers.push({ fn, delay }); return timers.length; }; globalThis.clearTimeout = () => {};
    try {
        const manager = new WebSocketManager('fixture.invalid', { counterPath: 'Session Summary by Hermes' });
        manager.commands(() => {}); manager.requestSettings();
        sockets[0].open();
        assert.equal(sockets[0].sent.filter(x => x.startsWith('getSettings:')).length, 1);
        sockets[0].close(); timers.find(t => t.delay === 1000).fn(); sockets[1].open();
        assert.equal(sockets[1].sent.filter(x => x.startsWith('getSettings:')).length, 1);
        manager.destroy?.();
    } finally { globalThis.WebSocket = originalWS; globalThis.setTimeout = originalST; globalThis.clearTimeout = originalCT; }
});
