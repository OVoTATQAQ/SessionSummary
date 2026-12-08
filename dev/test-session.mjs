/**
 * SessionStore / 格式化 的离线单测（不用开 osu! / tosu）
 *   node dev/test-session.mjs
 *
 * 覆盖：打图时长（帧间隔累加、暂停不计、兜底 tick、不重复累加）、结算去重（scoreId 有无两条路径）、
 *       自动分节、手动 reset、以及 formatDuration 的秒级输出。
 */
import assert from 'node:assert/strict';

import { SessionStore } from '../js/session.js';
import { formatDuration, formatGrades, signedPp, normalizeGrade } from '../js/format.js';

const memoryStorage = () => {
    const map = new Map();
    return {
        getItem: (key) => (map.has(key) ? map.get(key) : null),
        setItem: (key, value) => map.set(key, String(value)),
        removeItem: (key) => map.delete(key),
        _dump: () => map,
    };
};

let clock = Date.UTC(2026, 8, 24, 19, 0, 0);
const now = () => clock;
const advance = (ms) => { clock += ms; };

const frame = (stateName, { paused = false, results = null, beatmap: map = null, gameTime = 0 } = {}) => ({
    state: { name: stateName, number: 0 },
    game: { paused, focused: true },
    session: { playTime: gameTime },
    resultsScreen: results ?? {},
    beatmap: map ?? {},
});

const results = (overrides = {}) => ({
    scoreId: 0,
    score: 971113,
    accuracy: 98.96,
    maxCombo: 669,
    rank: 'S',
    createdAt: '2026-09-24T11:14:34.323Z',
    pp: { current: 194.27, fc: 207.8 },
    hits: { '0': 0, '50': 0, '100': 0, '300': 219, geki: 369, katu: 19 },
    mods: { name: 'NM', array: [], rate: 1 },
    mode: { name: 'mania' },
    playerName: 'zmzzzz',
    ...overrides,
});

const beatmap = {
    checksum: '097b1498f1fc06112a6cf2e35426db36',
    artist: 'Apollo',
    title: 'Brazil',
    version: 'Brazilian Jacks',
    mode: { name: 'mania' },
    stats: { stars: { total: 4.71 }, maxCombo: 1200 },
};

const newStore = (autoSplitHours = 0) => {
    const store = new SessionStore({ storageKey: 'test', storage: memoryStorage(), now });
    store.setAutoSplitHours(autoSplitHours);
    return store;
};

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

// ------------------------------------------------------------------ 打图时长
test('打图时长：按 150ms 数据帧累加', () => {
    const store = newStore();
    for (let index = 0; index < 21; index += 1) {   // 20 个间隔
        store.push(frame('play'));
        advance(150);
    }
    const expected = 20 * 150;
    assert.ok(Math.abs(store.session.playMs - expected) <= 1, `playMs=${store.session.playMs} 期望 ≈${expected}`);
});

test('打图时长：游戏内暂停 / 菜单里不计', () => {
    const store = newStore();
    store.push(frame('play'));
    advance(150);
    store.push(frame('play', { paused: true }));    // 暂停：这 150ms 之前的间隔算，之后不算
    const afterFirst = store.session.playMs;
    for (let index = 0; index < 10; index += 1) { store.push(frame('play', { paused: true })); advance(150); }
    assert.equal(store.session.playMs, afterFirst, '暂停期间不应累加');

    for (let index = 0; index < 10; index += 1) { store.push(frame('menu')); advance(1000); }
    assert.equal(store.session.playMs, afterFirst, '菜单里不应累加');
});

test('打图时长：tick 只标记过期不累计；恢复帧的已确认间隔不重复计', () => {
    const store = newStore();
    store.push(frame('play'));
    advance(150);
    store.push(frame('play'));
    const before = store.session.playMs;
    assert.equal(before, 150);

    advance(200);
    store.tick();                     // rAF：不再累计未确认时长
    assert.equal(store.session.playMs, before, 'tick 不应累计时长');

    advance(1200);
    store.tick();                     // 帧停 1.4s 仍不加
    assert.equal(store.session.playMs, before, '帧停后 tick 也不灌时长');

    store.push(frame('play'));        // 距上一帧 1.4s > 1000ms → 断流不确认
    assert.equal(store.session.playMs, before, '断流后的恢复帧不重复累计');
});

// ------------------------------------------------------------------ 结算记录
test('结算：重复推送同一份数据只记一把（scoreId 有值）', () => {
    const store = newStore();
    const data = frame('resultScreen', { results: results({ scoreId: 5000001 }), beatmap });
    for (let index = 0; index < 40; index += 1) { store.push(data); advance(150); }
    const summary = store.summary();
    assert.equal(summary.count, 1, `count=${summary.count}`);
    assert.equal(summary.plays[0].score, 971113);
    assert.equal(summary.plays[0].grade, 'S');
    assert.equal(summary.plays[0].map, 'Apollo - Brazil [Brazilian Jacks]');
});

test('结算：scoreId=0 时靠组合键去重，且 scoreId 晚几帧补上也不会重复', () => {
    const store = newStore();
    const zero = frame('resultScreen', { results: results({ scoreId: 0 }), beatmap });
    for (let index = 0; index < 5; index += 1) { store.push(zero); advance(150); }
    const later = frame('resultScreen', { results: results({ scoreId: 7777 }), beatmap });   // 同一把，scoreId 补上
    store.push(later);
    advance(150);
    assert.equal(store.summary().count, 1, 'scoreId 补上后不应记成第二把');
});

test('结算：分数为 0 / 还没到结算屏的数据不记', () => {
    const store = newStore();
    store.push(frame('resultScreen', { results: results({ score: 0 }), beatmap }));
    store.push(frame('play', { results: results(), beatmap }));
    assert.equal(store.summary().count, 0);
});

test('进入打图次数：只在从非打图切到打图时 +1', () => {
    const store = newStore();
    for (const stateName of ['play', 'play', 'play', 'resultScreen', 'play', 'menu', 'play']) {
        store.push(frame(stateName, { results: results(), beatmap }));
        advance(150);
    }
    assert.equal(store.session.attempts, 3, `attempts=${store.session.attempts}`);
});

// ------------------------------------------------------------------ 会话
test('自动分节：间隔超过 N 小时后自动开新的一节', () => {
    const store = newStore(1);
    store.push(frame('resultScreen', { results: results({ scoreId: 1 }), beatmap }));
    advance(150);
    assert.equal(store.summary().count, 1);

    advance(2 * 3600 * 1000);   // 隔了两小时
    store.push(frame('resultScreen', { results: results({ scoreId: 2, score: 900000 }), beatmap }));
    const summary = store.summary();
    assert.equal(summary.count, 1, '新的一节只应该有这一把');
    assert.equal(summary.plays[0].scoreId, 2);
});

test('手动 reset：清空次数 / 时长 / 记录，并落盘', () => {
    const storage = memoryStorage();
    const store = new SessionStore({ storageKey: 'test', storage, now });
    store.push(frame('resultScreen', { results: results({ scoreId: 3 }), beatmap }));
    advance(150);
    store.flush();
    assert.ok(store.summary().count === 1);

    store.reset();
    const summary = store.summary();
    assert.equal(summary.count, 0);
    assert.equal(summary.playMs, 0);
    assert.equal(summary.attempts, 0);
    assert.deepEqual(Object.keys(JSON.parse(storage.getItem('test')).plays).length, 0);
});

test('持久化：重新载入同一份 storage 能恢复记录', () => {
    const storage = memoryStorage();
    const first = new SessionStore({ storageKey: 'test', storage, now });
    first.push(frame('resultScreen', { results: results({ scoreId: 9 }), beatmap }));
    first.flush();

    const second = new SessionStore({ storageKey: 'test', storage, now });
    assert.equal(second.summary().count, 1);
    assert.equal(second.summary().ppTotal.toFixed(2), '194.27');
    assert.equal(second.summary().accAvg.toFixed(2), '98.96');
});

// ------------------------------------------------------------------ osu! 重开（runId 身份）
// 旧实现靠「数据断 45s」或「session.playTime 回落」猜重开，已废弃：
// 现在只有父集成层确认的 runId 明确改变才会自动重开。
test('osu! 重开：明确 runId 改变 → 自动重新统计', () => {
    const store = newStore();
    store.setResetOnOsuRestart(true);
    const t0 = now();
    store.setRunIdentity({ runId: 'run-1', pid: 100, startedAt: t0, startedAtIso: new Date(t0).toISOString() });
    store.push(frame('resultScreen', { results: results({ scoreId: 1 }), beatmap }));   // 先记一把
    advance(150);
    assert.equal(store.summary().count, 1);

    advance(60_000);
    store.setRunIdentity({ runId: 'run-2', pid: 200, startedAt: now(), startedAtIso: new Date(now()).toISOString() });
    assert.equal(store.summary().count, 0, 'runId 改变应该清掉旧记录');
    assert.equal(store.summary().attempts, 0);

    advance(150);
    store.push(frame('resultScreen', { results: results({ scoreId: 2 }), beatmap }));
    assert.equal(store.summary().count, 1, '新的一次运行只算新的一把');
});

test('同一 runId 只断十几秒 / 裸断档 → 不重置', () => {
    const store = newStore();
    store.setResetOnOsuRestart(true);
    const t0 = now();
    store.setRunIdentity({ runId: 'run-1', pid: 100, startedAt: t0, startedAtIso: new Date(t0).toISOString() });
    store.push(frame('resultScreen', { results: results({ scoreId: 1 }), beatmap }));
    advance(150);
    advance(15_000);
    store.push(frame('menu', { gameTime: 1_000 }));             // 会话时钟回落也不再触发重置
    assert.equal(store.summary().count, 1, 'runId 没变就不该清空');
});

test('短暂断档但会话时钟继续走 → 不重置（容忍 tosu 抖动）', () => {
    const store = newStore();
    store.setResetOnOsuRestart(true);
    store.push(frame('resultScreen', { results: results({ scoreId: 5 }), beatmap, gameTime: 200_000 }));
    advance(150);
    advance(15_000);
    store.push(frame('menu', { gameTime: 215_000 }));
    assert.equal(store.summary().count, 1, '只是断了一下，不该清空');
});

test('osu! 关着的时候不会清空（没有数据帧就不判断）', () => {
    const store = newStore();
    store.setResetOnOsuRestart(true);
    store.push(frame('resultScreen', { results: results({ scoreId: 7 }), beatmap }));
    advance(3 * 3600 * 1000);            // 关了三个小时，期间没有任何帧
    assert.equal(store.summary().count, 1, '记录要一直留着，直到 osu! 重新打开');
});

test('关掉「osu! 重开时重新统计」→ 断档也不清空', () => {
    const store = newStore();
    store.setResetOnOsuRestart(false);
    store.push(frame('resultScreen', { results: results({ scoreId: 6 }), beatmap, gameTime: 100_000 }));
    advance(150);
    advance(60_000);
    store.push(frame('menu', { gameTime: 1_000 }));
    assert.equal(store.summary().count, 1);
});

test('隔天使用：重新加载页面不清空，等新 runId 绑定才清空', () => {
    const storage = memoryStorage();
    const first = new SessionStore({ storageKey: 'test', storage, now });
    first.setResetOnOsuRestart(true);
    first.push(frame('resultScreen', { results: results({ scoreId: 11 }), beatmap }));
    first.flush();

    advance(20 * 3600 * 1000);
    const second = new SessionStore({ storageKey: 'test', storage, now });
    second.setResetOnOsuRestart(true);
    assert.equal(second.summary().count, 1, '只是打开页面 → 记录还在');

    const startedAt = now();
    second.setRunIdentity({ runId: 'run-next', pid: 1, startedAt, startedAtIso: new Date(startedAt).toISOString() });
    assert.equal(second.summary().count, 0, '绑定更晚的新 runId 才清空');
});

// ------------------------------------------------------------------ 格式化
test('formatDuration 精确到秒', () => {
    assert.equal(formatDuration(0), '0s');
    assert.equal(formatDuration(45_400), '45s');
    assert.equal(formatDuration(126_000), '2m 06s');
    assert.equal(formatDuration(365_000), '6m 05s');
    assert.equal(formatDuration(3_600_000 + 12 * 60_000 + 34_000), '1h 12m 34s');
});

test('其它格式化', () => {
    assert.equal(signedPp(194.267), '+194.3');
    assert.equal(signedPp(194.267, { compact: true }), '+194');
    assert.equal(signedPp(1200.6), '+1201');
    assert.equal(normalizeGrade('XH'), 'SSH');
    assert.equal(formatGrades({ S: 4, A: 2, SSH: 1 }), 'SSH×1 · S×4 · A×2');
});

// ------------------------------------------------------------------ 跑
let failed = 0;
for (const [name, fn] of tests) {
    try {
        fn();
        console.log(`  ok   ${name}`);
    } catch (error) {
        failed += 1;
        console.log(`  FAIL ${name}\n       ${error.message}`);
    }
}
console.log(`\n${tests.length - failed}/${tests.length} 通过`);
process.exitCode = failed > 0 ? 1 : 0;
