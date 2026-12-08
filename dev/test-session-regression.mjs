/**
 * SessionStore 正式回归测试 —— 真实 runId 身份 / 断流计时 / 全量去重 / 多实例持久化
 *   node dev/test-session-regression.mjs
 *
 * 这些断言按「合同」写成：先让它对旧实现失败，再实现使其转绿。
 * 覆盖：正常 21 帧 3000ms、暂停、60s 无帧不灌时长、恢复不重复、跨谱面同分短图、
 *       A/B/A、晚到 pp/id、201+ 不截断、多 storage 实例、明确 run 切换 / 短重启 / 同 run 断档、
 *       legacy key 迁移、setRunIdentity / mergeRecord 归属。
 */
import assert from 'node:assert/strict';

import { SessionStore, SESSION_VERSION, storageKeyFor, emptySession } from '../js/session.js';
import { playIdentity } from '../js/result-identity.js';

const memoryStorage = () => {
    const map = new Map();
    return {
        getItem: (key) => (map.has(key) ? map.get(key) : null),
        setItem: (key, value) => map.set(key, String(value)),
        removeItem: (key) => map.delete(key),
        dump: () => map,
    };
};

let clock = Date.UTC(2026, 9, 7, 3, 0, 0);
const now = () => clock;
const advance = (ms) => { clock += ms; };

const beatmap = (checksum, over = {}) => ({
    checksum,
    artist: 'Fixture',
    title: 'Map',
    version: 'Normal',
    mode: { name: 'mania' },
    stats: { stars: { total: 4 }, maxCombo: 1000 },
    ...over,
});

const result = (over = {}) => ({
    scoreId: 0,
    score: 900000,
    accuracy: 98.5,
    maxCombo: 500,
    rank: 'S',
    createdAt: '2026-10-07T03:00:00.000Z',
    pp: { current: 120, fc: 130 },
    hits: { '0': 0, '50': 0, '100': 0, '300': 200 },
    mods: { name: 'NM', array: [], rate: 1 },
    mode: { name: 'mania' },
    playerName: 'fixture',
    ...over,
});

const frame = (stateName, { paused = false, results: r = null, beatmap: m = null, gameTime = 100000 } = {}) => ({
    state: { name: stateName, number: 0 },
    game: { paused, focused: true },
    session: { playTime: gameTime },
    resultsScreen: r ?? {},
    beatmap: m ?? {},
});

const run = (runId, startedAt) => ({ runId, pid: 1234, startedAt, startedAtIso: new Date(startedAt).toISOString() });

const fresh = (autoSplitHours = 0, resetOnRestart = false) => {
    const store = new SessionStore({ storageKey: 'test', storage: memoryStorage(), now });
    store.setAutoSplitHours(autoSplitHours);
    store.setResetOnOsuRestart(resetOnRestart);
    return store;
};

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

// ------------------------------------------------------------------ 身份纯函数
test('playIdentity：不同已知 scoreId 永不误合并；缺 scoreId 时用 checksum 区分', () => {
    const a = playIdentity(result({ scoreId: 1 }), beatmap('a'.repeat(32)));
    const b = playIdentity(result({ scoreId: 2 }), beatmap('a'.repeat(32)));
    assert.notEqual(a.key, b.key);

    const c = playIdentity(result({ scoreId: 0, score: 100, accuracy: 100 }), beatmap('c'.repeat(32)));
    const d = playIdentity(result({ scoreId: 0, score: 100, accuracy: 100 }), beatmap('d'.repeat(32)));
    assert.notEqual(c.fallback, d.fallback, '同分同 ACC 但不同谱面必须区分');
});

// ------------------------------------------------------------------ 打图时长
test('正常 21 帧 3000ms：只累计已确认帧间隔，并压成一段区间的三元组', () => {
    const store = fresh();
    const t0 = clock;
    for (let index = 0; index < 21; index += 1) { store.push(frame('play')); advance(150); }
    assert.equal(store.session.playMs, 3000);
    assert.equal(store.session.intervals.length, 1);
    assert.deepEqual(store.session.intervals[0], [t0, t0 + 3000, '']);
});

test('游戏内暂停 / 菜单里不计', () => {
    const store = fresh();
    store.push(frame('play')); advance(150);
    store.push(frame('play', { paused: true }));
    const after = store.session.playMs;
    assert.equal(after, 150, '暂停前的 150ms 要算');
    for (let index = 0; index < 10; index += 1) { store.push(frame('play', { paused: true })); advance(150); }
    assert.equal(store.session.playMs, after, '暂停期间不累计');
    for (let index = 0; index < 10; index += 1) { store.push(frame('menu')); advance(1000); }
    assert.equal(store.session.playMs, after, '菜单里不累计');
});

test('60 秒无帧不灌时长（断流不确认）', () => {
    const store = fresh();
    store.push(frame('play')); advance(150);
    store.push(frame('play'));
    const before = store.session.playMs;
    assert.equal(before, 150);
    advance(60_000);
    store.push(frame('play'));
    assert.equal(store.session.playMs, before, `断流 60s 不应累计（多了 ${store.session.playMs - before}ms）`);
});

test('push 支持 observedAt：缓冲回放时按真实观察时间计时/记 at', () => {
    const store = fresh();
    const t0 = clock;
    store.push(frame('play'), t0);
    store.push(frame('play'), t0 + 150);
    store.push(frame('play'), t0 + 300);
    assert.equal(store.session.playMs, 300, '不依赖 rAF/当前时钟，用传入观察时间累计');
    assert.deepEqual(store.session.intervals[0], [t0, t0 + 300, '']);
});

test('tick 只标记过期不累计；恢复帧的已确认间隔只计一次', () => {
    const store = fresh();
    store.push(frame('play'));
    advance(400);
    const before = store.session.playMs;
    store.tick();
    assert.equal(store.session.playMs, before, 'rAF tick 不得累计未确认时长');
    store.push(frame('play'));
    assert.equal(store.session.playMs, 400, '恢复帧的已确认间隔只计一次');
    store.tick();
    store.tick();
    assert.equal(store.session.playMs, 400, 'tick 不得重复累计');
});

test('suspend 后不跨断流累计，也不清空成绩', () => {
    const store = fresh();
    store.push(frame('resultScreen', { results: result({ scoreId: 1 }), beatmap: beatmap('a'.repeat(32)) }));
    advance(150);
    store.push(frame('play')); advance(150);
    store.push(frame('play'));
    const before = store.session.playMs;
    assert.equal(before, 150);
    store.suspend();
    advance(60_000);
    store.push(frame('play'));
    assert.equal(store.session.playMs, before, 'suspend 后首个恢复帧不累计断流');
    assert.equal(store.summary().count, 1, 'suspend 不能清空成绩');
});

// ------------------------------------------------------------------ 去重
test('跨谱面同分同 ACC 的短图必须都记录', () => {
    const store = fresh();
    store.push(frame('resultScreen', { results: result({ scoreId: 101, score: 1000000, accuracy: 100 }), beatmap: beatmap('a'.repeat(32)) }));
    advance(150);
    store.push(frame('play'));
    advance(1000);
    store.push(frame('resultScreen', { results: result({ scoreId: 102, score: 1000000, accuracy: 100 }), beatmap: beatmap('b'.repeat(32)) }));
    assert.equal(store.summary().count, 2, `实际只记录 ${store.summary().count} 把`);
});

test('同谱面同分同 ACC 但不同已知 scoreId → 两条', () => {
    const store = fresh();
    store.push(frame('resultScreen', { results: result({ scoreId: 1, score: 1000000, accuracy: 100 }), beatmap: beatmap('a'.repeat(32)) }));
    advance(2000);
    store.push(frame('resultScreen', { results: result({ scoreId: 2, score: 1000000, accuracy: 100 }), beatmap: beatmap('a'.repeat(32)) }));
    assert.equal(store.summary().count, 2);
});

test('A→B→A 只记 2 把（重看旧成绩不新增）', () => {
    const store = fresh();
    const A = result({ scoreId: 201, createdAt: '2026-10-07T03:00:00.000Z' });
    const B = result({ scoreId: 202, score: 800000, createdAt: '2026-10-07T03:05:00.000Z' });
    store.push(frame('resultScreen', { results: A, beatmap: beatmap('a'.repeat(32)) })); advance(20_000);
    store.push(frame('resultScreen', { results: B, beatmap: beatmap('b'.repeat(32)) })); advance(20_000);
    store.push(frame('resultScreen', { results: A, beatmap: beatmap('a'.repeat(32)) }));
    assert.equal(store.summary().count, 2, `A→B→A 实际 ${store.summary().count} 把`);
});

test('scoreId / pp 晚到补全原条目，不新增、不覆盖为零', () => {
    const store = fresh();
    const initial = result({ scoreId: 0, score: 900000, pp: { current: 0, fc: 0 }, rank: '' });
    store.push(frame('resultScreen', { results: initial, beatmap: beatmap('a'.repeat(32)) }));
    advance(150);
    store.push(frame('resultScreen', {
        results: { ...initial, scoreId: 301, pp: { current: 123.45, fc: 140 }, rank: 'S' },
        beatmap: beatmap('a'.repeat(32)),
    }));
    const summary = store.summary();
    assert.equal(summary.count, 1, '晚到字段不应新增一把');
    assert.equal(summary.plays[0].scoreId, 301, 'scoreId 应补全');
    assert.equal(summary.plays[0].pp, 123.45, 'pp 应补全');
    assert.equal(summary.plays[0].grade, 'S', '等级应补全');
});

test('第 201 把不删除已有成绩（不截断）', () => {
    const store = fresh();
    for (let index = 1; index <= 201; index += 1) {
        store.push(frame('resultScreen', { results: result({ scoreId: index }), beatmap: beatmap(index.toString(16).padStart(32, '0')) }));
        advance(13_000);
    }
    assert.equal(store.summary().count, 201, `实际只剩 ${store.summary().count} 把`);
    assert.equal(store.summary().plays[0].scoreId, 1, '第一把不能丢');
});

test('完整 plays 持久化到 storage（不截断）', () => {
    const storage = memoryStorage();
    const store = new SessionStore({ storageKey: 'test', storage, now });
    for (let index = 1; index <= 205; index += 1) {
        store.push(frame('resultScreen', { results: result({ scoreId: index }), beatmap: beatmap(index.toString(16).padStart(32, '0')) }));
        advance(100);
    }
    store.flush();
    const stored = JSON.parse(storage.getItem('test'));
    assert.equal(stored.plays.length, 205, `磁盘只留了 ${stored.plays.length} 把`);
});

test('push 返回 true 表示新记录或字段变化', () => {
    const store = fresh();
    const data = frame('resultScreen', { results: result({ scoreId: 0, pp: { current: 0, fc: 0 } }), beatmap: beatmap('a'.repeat(32)) });
    assert.equal(store.push(data), true, '第一次记录应返回 true');
    assert.equal(store.push(data), false, '同一份数据重复推送不应返回 true');
    assert.equal(store.push(frame('resultScreen', { results: result({ scoreId: 0, pp: { current: 55, fc: 0 } }), beatmap: beatmap('a'.repeat(32)) })), true, 'pp 补全应返回 true');
});

test('revision 随档案变化递增', () => {
    const store = fresh();
    const before = store.session.revision;
    store.push(frame('resultScreen', { results: result({ scoreId: 1 }), beatmap: beatmap('a'.repeat(32)) }));
    assert.ok(store.session.revision > before, '记录后 revision 应递增');
});

// ------------------------------------------------------------------ run 身份
test('明确 run 切换：resetOnRestart=true 自动重开，且返回 true', () => {
    const store = fresh();
    store.setResetOnOsuRestart(true);
    const t0 = clock;
    assert.equal(store.setRunIdentity(run('runA', t0)), true, '首次绑定应返回 true');
    store.push(frame('resultScreen', { results: result({ scoreId: 1 }), beatmap: beatmap('a'.repeat(32)) }));
    advance(150);
    assert.equal(store.summary().count, 1);

    advance(1000);
    assert.equal(store.setRunIdentity(run('runB', clock)), true, 'run 改变应返回 true');
    assert.equal(store.summary().count, 0, '新 run 应重置');
    assert.equal(store.session.runId, 'runB');

    advance(150);
    store.push(frame('resultScreen', { results: result({ scoreId: 2 }), beatmap: beatmap('b'.repeat(32)) }));
    assert.equal(store.summary().count, 1, '新的一次运行只算新的一把');
});

test('同 run 重复绑定 / 同 run 断档不重置', () => {
    const store = fresh();
    store.setResetOnOsuRestart(true);
    const t0 = clock;
    store.setRunIdentity(run('runA', t0));
    store.push(frame('resultScreen', { results: result({ scoreId: 1 }), beatmap: beatmap('a'.repeat(32)) }));
    advance(150);
    advance(60_000);
    store.push(frame('menu'));
    assert.equal(store.summary().count, 1, '同一 run 断流 60s 不得清空');
    assert.equal(store.setRunIdentity(run('runA', t0)), false, '同一 run 重复绑定无变化');
    assert.equal(store.summary().count, 1);
});

test('短重启（同 run 内数据中断）不重置', () => {
    const store = fresh();
    store.setResetOnOsuRestart(true);
    store.setRunIdentity(run('runA', clock));
    store.push(frame('resultScreen', { results: result({ scoreId: 5 }), beatmap: beatmap('a'.repeat(32)) }));
    advance(15_000);
    store.push(frame('menu', { gameTime: 215000 }));
    assert.equal(store.summary().count, 1);
});

test('没有 runId 时，裸断档 / playTime 回落都不重置', () => {
    const store = fresh();
    store.setResetOnOsuRestart(true);
    store.push(frame('resultScreen', { results: result({ scoreId: 1 }), beatmap: beatmap('a'.repeat(32)), gameTime: 200000 }));
    advance(60_000);
    store.push(frame('menu', { gameTime: 2000 }));
    assert.equal(store.summary().count, 1, '没有明确 runId 变化就不重置');
});

test('首次绑定历史无 runId：resetOnRestart=true 且历史更早 → 重置', () => {
    const storage = memoryStorage();
    const hist = emptySession(clock - 3_600_000);
    hist.plays.push({ at: clock - 3_500_000, key: 'k|x|1', checksum: 'x'.repeat(32), score: 1, accuracy: 1, maxCombo: 1, createdAt: '', playerName: '', mode: 'mania', mods: 'NM', runId: '' });
    storage.setItem('test', JSON.stringify(hist));

    const store = new SessionStore({ storageKey: 'test', storage, now });
    store.setResetOnOsuRestart(true);
    assert.equal(store.summary().count, 1);
    store.setRunIdentity(run('runA', clock));
    assert.equal(store.summary().count, 0, '历史无 runId 且早于新 run → 应重置');
});

test('首次绑定历史无 runId：resetOnRestart=false 保留累计，旧成绩不标记为当前 run', () => {
    const storage = memoryStorage();
    const hist = emptySession(clock - 3_600_000);
    hist.plays.push({ at: clock - 3_500_000, key: 'k|x|1', checksum: 'x'.repeat(32), score: 1, accuracy: 1, maxCombo: 1, createdAt: '', playerName: '', mode: 'mania', mods: 'NM', runId: '' });
    storage.setItem('test', JSON.stringify(hist));

    const store = new SessionStore({ storageKey: 'test', storage, now });
    store.setResetOnOsuRestart(false);
    store.setRunIdentity(run('runA', clock));
    assert.equal(store.summary().count, 1, 'resetOnRestart=false → 保留显示累计');
    assert.equal(store.summary().plays[0].runId, '', '旧成绩不得标记为当前 run');

    store.push(frame('resultScreen', { results: result({ scoreId: 9 }), beatmap: beatmap('b'.repeat(32)) }));
    assert.equal(store.summary().plays.find((play) => play.scoreId === 9).runId, 'runA', '本页面新成绩应绑定当前 run');
});

test('本页面新观测区间在 setRunIdentity 时绑定 runId，旧缓存不绑定', () => {
    const store = fresh();
    const t0 = clock;
    store.push(frame('play')); advance(150);
    store.push(frame('play'));
    assert.equal(store.session.intervals.length, 1);
    store.setRunIdentity(run('runA', t0));
    assert.equal(store.session.intervals[0][2], 'runA', '本页面新观测区间应绑定 runId');

    // 断一下再打图 → 新的一段区间应直接归当前 run
    store.push(frame('menu')); advance(3000);
    store.push(frame('play')); advance(150);
    store.push(frame('play'));
    assert.equal(store.session.intervals.length, 2, '断档后应是新的一段区间');
    assert.equal(store.session.intervals[1][2], 'runA', '绑定后新增区间归属当前 run');
});

test('setRunIdentity(null)：只 detach 帧上下文，保留档案、不重置、不伪造新 run', () => {
    const store = fresh();
    store.setResetOnOsuRestart(true);
    store.setRunIdentity(run('runA', clock));
    store.push(frame('resultScreen', { results: result({ scoreId: 1 }), beatmap: beatmap('a'.repeat(32)) }));
    advance(150);
    store.push(frame('play'));
    advance(150);
    store.push(frame('play'));
    const playMs = store.session.playMs;
    assert.equal(playMs, 150);
    assert.equal(store.summary().count, 1);

    assert.equal(store.setRunIdentity(null), false, '无身份时不视为身份变化');
    assert.equal(store.summary().count, 1, '无服务不能 reset');
    assert.equal(store.session.runId, 'runA', '不能伪造新 run');

    // detach 后跨断流不重复计，且仍能继续记录
    advance(60_000);
    store.push(frame('play'));
    assert.equal(store.session.playMs, playMs, 'detach 帧上下文后首个恢复帧不累计断流');
    store.push(frame('resultScreen', { results: result({ scoreId: 2 }), beatmap: beatmap('b'.repeat(32)) }));
    assert.equal(store.summary().count, 2);
});

// ------------------------------------------------------------------ 持久化多实例
test('多 storage 实例：同会话同 run 成绩合并，旧实例不覆盖新成绩', () => {
    const storage = memoryStorage();
    const a = new SessionStore({ storageKey: 'test', storage, now });
    a.setRunIdentity(run('runA', clock));
    const b = new SessionStore({ storageKey: 'test', storage, now });
    b.setRunIdentity(run('runA', clock));

    a.push(frame('resultScreen', { results: result({ scoreId: 1 }), beatmap: beatmap('a'.repeat(32)) }));
    a.flush();
    b.push(frame('resultScreen', { results: result({ scoreId: 2 }), beatmap: beatmap('b'.repeat(32)) }));
    b.flush();

    const stored = JSON.parse(storage.getItem('test'));
    assert.equal(stored.plays.length, 2, `两实例成绩应合并，实际 ${stored.plays.length}`);
});

test('手动 reset 后旧实例写回不会把旧成绩 merge 回来', () => {
    const storage = memoryStorage();
    const a = new SessionStore({ storageKey: 'test', storage, now });
    a.push(frame('resultScreen', { results: result({ scoreId: 1 }), beatmap: beatmap('a'.repeat(32)) }));
    a.flush();

    const b = new SessionStore({ storageKey: 'test', storage, now });
    assert.equal(b.summary().count, 1, 'B 载入了旧成绩');

    a.reset();
    assert.equal(JSON.parse(storage.getItem('test')).plays.length, 0, 'reset 后磁盘应清空');

    b.push(frame('resultScreen', { results: result({ scoreId: 2 }), beatmap: beatmap('b'.repeat(32)) }));
    const stored = JSON.parse(storage.getItem('test'));
    assert.equal(stored.plays.some((play) => play.scoreId === 1), false, '旧成绩不应被旧实例 merge 回来');
    assert.equal(stored.plays.some((play) => play.scoreId === 2), true, '旧实例自己的新成绩应保留');
});

test('mergeRecord：只 merge 同 run 成绩，不同 run / 重置前结果不回流', () => {
    const store = fresh();
    store.setRunIdentity(run('runA', clock));
    const record = {
        runId: 'runA',
        displayResetAt: 0,
        plays: [
            { at: clock, scoreId: 11, checksum: 'a'.repeat(32), score: 100, accuracy: 99, maxCombo: 10, mods: 'NM', playerName: 'fixture', mode: 'mania', createdAt: '', key: 'id:11', runId: 'runA', map: 'A' },
            { at: clock, scoreId: 12, checksum: 'b'.repeat(32), score: 200, accuracy: 98, maxCombo: 20, mods: 'NM', playerName: 'fixture', mode: 'mania', createdAt: '', key: 'id:12', runId: 'runB', map: 'B' },
        ],
        intervals: [[clock, clock + 1000, 'runA'], [clock, clock + 1000, 'runB']],
    };
    assert.equal(store.mergeRecord(record), true, '有合并应返回 true');
    assert.equal(store.summary().count, 1, `只合并同 run 成绩，实际 ${store.summary().count}`);
    assert.ok(store.summary().plays.some((play) => play.scoreId === 11));
    assert.equal(store.summary().plays.some((play) => play.scoreId === 12), false, '不同 run 不回流');
    assert.equal(store.session.intervals.some((interval) => interval[2] === 'runB'), false, '不同 run 的区间不回流');
});

test('mergeRecord 尊重 displayResetAt：重置前结果不回流', () => {
    const store = fresh();
    store.setRunIdentity(run('runA', clock));
    const resetAt = clock + 10_000;
    store.session.displayResetAt = resetAt;   // 本页做过一次「只清显示」的手动重置
    const record = {
        runId: 'runA',
        displayResetAt: resetAt,
        plays: [
            { at: resetAt - 5000, scoreId: 21, checksum: 'a'.repeat(32), score: 1, accuracy: 1, maxCombo: 1, mods: 'NM', playerName: 'x', mode: 'mania', createdAt: '', key: 'id:21', runId: 'runA' },
            { at: resetAt + 5000, scoreId: 22, checksum: 'b'.repeat(32), score: 2, accuracy: 1, maxCombo: 1, mods: 'NM', playerName: 'x', mode: 'mania', createdAt: '', key: 'id:22', runId: 'runA' },
        ],
        intervals: [],
    };
    store.mergeRecord(record);
    assert.equal(store.summary().plays.some((play) => play.scoreId === 21), false, '重置前成绩不得回流');
    assert.equal(store.summary().plays.some((play) => play.scoreId === 22), true, '重置后成绩应回流');
});

// ------------------------------------------------------------------ legacy 迁移
test('legacy key 迁移取得 checksum，并能关联晚到 scoreId', () => {
    const storage = memoryStorage();
    const legacyPlay = {
        at: clock - 1000,
        key: `k|${'a'.repeat(32)}|971113|98.960000|669|2026-09-24T11:14:34.323Z`,
        scoreId: 0, score: 971113, accuracy: 98.96, maxCombo: 669,
        createdAt: '2026-09-24T11:14:34.323Z', pp: 194.27, fcPp: 207.8,
        playerName: 'zmzzzz', mods: 'NM', mode: 'mania', grade: 'S',
        map: 'Apollo - Brazil [Brazilian Jacks]', artist: 'Apollo', title: 'Brazil', diff: 'Brazilian Jacks',
    };
    const hist = emptySession(clock - 5000);
    hist.plays = [legacyPlay];
    storage.setItem('test', JSON.stringify(hist));

    const store = new SessionStore({ storageKey: 'test', storage, now });
    assert.equal(store.summary().count, 1);
    assert.equal(store.session.plays[0].checksum, 'a'.repeat(32), '应从 legacy key 迁移 checksum');

    store.push(frame('resultScreen', {
        results: result({
            scoreId: 555, score: 971113, accuracy: 98.96, maxCombo: 669,
            createdAt: '2026-09-24T11:14:34.323Z', pp: { current: 194.27, fc: 207.8 }, playerName: 'zmzzzz',
        }),
        beatmap: beatmap('a'.repeat(32), { artist: 'Apollo', title: 'Brazil', version: 'Brazilian Jacks' }),
    }));
    assert.equal(store.summary().count, 1, '晚到 scoreId 应关联 legacy 条目，而不是新增');
    assert.equal(store.summary().plays[0].scoreId, 555);
});

// ------------------------------------------------------------------ 兼容
test('SESSION_VERSION / storageKey 兼容 v1', () => {
    assert.equal(SESSION_VERSION, 1);
    assert.equal(storageKeyFor('Session Summary by Hermes'), 'hermes.sessionSummary.v1:session-summary-by-hermes');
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
