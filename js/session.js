/**
 * Session Summary —— 本次统计的存储 + 聚合
 *
 * 口径（v1 存储格式兼容，新增 runId / intervals / attemptEvents / revision）：
 *   - 一次「游玩」= osu! 结算界面（state.name 含 result）出现的一把，数据取自 tosu v2 的 resultsScreen
 *   - 一次「运行」= 一个明确的 osu! runId（由父集成层确认后经 setRunIdentity 告知）；
 *     只有 runId 明确改变才会自动重开，不再靠数据断档或 session.playTime 指针猜
 *   - 打图时长：只累计两个有效数据帧之间 <=1000ms 的已确认未暂停间隔；rAF tick 不再灌时长
 *   - 去重：全档案按成绩身份（scoreId 优先，其次 checksum+createdAt+player+mode+mods，再兜底）
 *   - 持久化：写回同一 storageKey 会 merge 同会话同 run 的成绩/区间，避免旧实例覆盖
 */

import { toNumber } from './format.js';
import {
    playIdentity,
    identityFromPlay,
    normalizePlay,
    mergePlayFields,
    samePlayIdentity,
    fieldsFromResults,
    compressIntervals,
    normalizeIntervals,
    normalizeAttemptEvents,
} from './result-identity.js';

export const SESSION_VERSION = 1;

/** 只有两个有效数据帧之间 <= 这个间隔才算「已确认」的游玩时长 */
const MAX_CONFIRMED_GAP_MS = 1000;
const WRITE_THROTTLE_MS = 4000;
const MAX_ATTEMPT_EVENTS = 5000;
/** 判断「本页面新成绩是否属于某 run」时，createdAt 允许的时钟容差 */
const CREATED_AT_TOLERANCE_MS = 5000;

/** 正在进行游玩的状态（tosu GameState 名，比较前统一小写） */
export function isPlayingState(name) {
    const value = String(name || '').toLowerCase();
    return value === 'play' || value === 'watching' || value === 'multiplayerplay';
}

/** 结算界面（tosu 里是 resultScreen，兼容两种拼写） */
export function isResultsState(name) {
    return String(name || '').toLowerCase().includes('result');
}

export function emptySession(now = Date.now()) {
    return {
        version: SESSION_VERSION,
        startedAt: now,
        lastPlayAt: 0,
        /** 最后一次收到 tosu 数据帧的时间（旧字段，保留兼容） */
        lastSeenAt: 0,
        /** osu! 自己的会话时钟见过的最大值（旧字段，保留兼容，不再驱动重置） */
        maxGameTime: 0,
        playMs: 0,
        attempts: 0,
        plays: [],
        /** 旧字段，保留兼容（去重已改为全档案身份索引） */
        lastKey: '',
        /** 当前归属的 osu! 运行身份（由 setRunIdentity 绑定） */
        runId: '',
        runStartedAt: 0,
        /** 档案每次变化递增（供父集成层判断是否需要同步） */
        revision: 0,
        /** 手动重置代际：更大的 generation 视为更新的重置，旧实例不得覆盖 */
        generation: 0,
        /** 手动「只清显示」重置的时刻；mergeRecord 拒绝早于它的结果回流 */
        displayResetAt: 0,
        /** 已确认游玩区间：[startMs, endMs, runId]，按 start 升序、连续段压缩 */
        intervals: [],
        /** 每次进入打图的尝试事件（多页面去重用）：{at, checksum, runId} */
        attemptEvents: [],
    };
}

/** localStorage 键：按 counter 目录区分，避免多个 counter 互相覆盖 */
export function storageKeyFor(counterPath) {
    const slug = String(counterPath || 'default').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    return `hermes.sessionSummary.v${SESSION_VERSION}:${slug || 'default'}`;
}

function intervalTotal(list) {
    return list.reduce((sum, [start, end]) => sum + (end - start), 0);
}

function attemptTotal(events) {
    const groups = new Map();
    for (const event of events || []) {
        const key = `${event.runId || ''}|${event.checksum || ''}`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(toNumber(event.at));
    }
    let count = 0;
    for (const times of groups.values()) {
        times.sort((a, b) => a - b);
        for (let i = 0; i < times.length; i++) if (!i || times[i] - times[i - 1] > 750) count++;
    }
    return count;
}

export class SessionStore {
    constructor({ storageKey, storage = null, now = () => Date.now() } = {}) {
        this.storageKey = storageKey || storageKeyFor('');
        this.storage = storage;
        this.now = now;

        this.lastStoredSnapshot = null;
        this.session = this._load();
        /** 本页面开始观察的时间；只有 >= 它的观测才算「本页面新数据」，用于绑定 runId */
        this.pageEpoch = this.now();
        this.lastStateName = '';
        this.observedRunId = '';
        this.frame = { stateName: '', paused: false, hasData: false };
        this.autoSplitMs = 0;
        this.resetOnRestart = false;
        this.lastFrameAt = 0;
        this.lastTickAt = this.now();
        this.lastSaveAt = 0;
        this.lastReconcileAt = 0;
        this.stale = false;
    }

    // ------------------------------------------------------------------ 持久化
    _normalizeSession(parsed, base) {
        const intervals = normalizeIntervals(parsed.intervals);
        return {
            ...base,
            ...parsed,
            startedAt: toNumber(parsed.startedAt) || base.startedAt,
            lastPlayAt: toNumber(parsed.lastPlayAt),
            lastSeenAt: toNumber(parsed.lastSeenAt),
            maxGameTime: toNumber(parsed.maxGameTime),
            playMs: Math.max(toNumber(parsed.playMs), intervalTotal(intervals)),
            attempts: toNumber(parsed.attempts),
            lastKey: String(parsed.lastKey || ''),
            runId: String(parsed.runId || ''),
            runStartedAt: toNumber(parsed.runStartedAt),
            revision: toNumber(parsed.revision),
            generation: toNumber(parsed.generation),
            displayResetAt: toNumber(parsed.displayResetAt ?? parsed.manualResetAt),
            plays: (Array.isArray(parsed.plays) ? parsed.plays : [])
                .filter((play) => play && typeof play === 'object')
                .map(normalizePlay),
            intervals,
            attemptEvents: normalizeAttemptEvents(parsed.attemptEvents),
        };
    }

    _parseStored(raw) {
        if (!raw) return null;
        try {
            const parsed = JSON.parse(raw);
            if (!parsed || parsed.version !== SESSION_VERSION || !Array.isArray(parsed.plays)) return null;
            return parsed;
        } catch {
            return null;
        }
    }

    _readStored() {
        try {
            const raw = this.storage?.getItem(this.storageKey);
            // 自己已载入或写出的完整快照已在内存里。其它页面的写入仍按原规则合并。
            return raw === this.lastStoredSnapshot ? null : this._parseStored(raw);
        } catch {
            return null;
        }
    }

    _load() {
        try {
            const raw = this.storage?.getItem(this.storageKey);
            const parsed = this._parseStored(raw);
            if (!parsed) return emptySession(this.now());
            const session = this._normalizeSession(parsed, emptySession(this.now()));
            this.lastStoredSnapshot = raw;
            return session;
        } catch (error) {
            console.log('[SessionSummary] 读取本地统计失败，改为重新开始:', error);
            return emptySession(this.now());
        }
    }

    /**
     * 若磁盘上是更新代际的手动重置（另一个实例刚清过显示），采用它作为本实例基线，
     * 以免本实例把旧成绩重新写回去。返回是否发生了采用。
     * 按 WRITE_THROTTLE_MS 节流（避免每帧 JSON.parse 整个档案）；setRunIdentity 可 force。
     */
    _reconcileStored(force = false) {
        const now = this.now();
        if (!force && now - this.lastReconcileAt < WRITE_THROTTLE_MS) return false;
        this.lastReconcileAt = now;
        const stored = this._readStored();
        if (!stored) return false;
        if (toNumber(stored.generation) > toNumber(this.session.generation)) {
            this.session = this._normalizeSession(stored, emptySession(this.now()));
            this.pageEpoch = this.now();
            return true;
        }
        return false;
    }

    _isSameSession(a, b) {
        return toNumber(a?.startedAt) === toNumber(b?.startedAt)
            && toNumber(a?.generation) === toNumber(b?.generation);
    }

    /** 写入节流：打图时长每帧都在变，别每帧都序列化 */
    _write(force = false) {
        const now = this.now();
        if (!force && now - this.lastSaveAt < WRITE_THROTTLE_MS) return;
        this.lastSaveAt = now;
        if (!this.storage) return;
        try {
            const stored = this._readStored();
            if (stored && this._isSameSession(stored, this.session)) {
                this._unionStored(stored);
            } else if (stored && toNumber(stored.generation) > toNumber(this.session.generation)) {
                return;   // 更新的手动重置在别处发生 → 不覆盖
            }
            const raw = JSON.stringify(this.session);
            this.storage.setItem(this.storageKey, raw);
            this.lastStoredSnapshot = raw;
        } catch (error) {
            console.log('[SessionSummary] 写入本地统计失败:', error);
        }
    }

    /** 同会话同代际：把磁盘上的成绩/区间按身份并回本实例（旧实例不覆盖新成绩） */
    _unionStored(stored) {
        const storedIntervals = normalizeIntervals(stored.intervals);
        const legacyMs = Math.max(0, this.session.playMs - intervalTotal(this.session.intervals), toNumber(stored.playMs) - intervalTotal(storedIntervals));
        for (const raw of Array.isArray(stored.plays) ? stored.plays : []) {
            if (!raw || typeof raw !== 'object') continue;
            const play = normalizePlay(raw);
            const match = this.session.plays.find((existing) => samePlayIdentity(existing, play));
            if (match) mergePlayFields(match, play);
            else this.session.plays.push(play);
        }
        this.session.plays.sort((a, b) => toNumber(a.at) - toNumber(b.at));

        this.session.intervals = compressIntervals([...this.session.intervals, ...storedIntervals]);

        for (const raw of Array.isArray(stored.attemptEvents) ? stored.attemptEvents : []) {
            if (!raw || typeof raw !== 'object') continue;
            const at = toNumber(raw.at);
            const checksum = String(raw.checksum || '');
            const runId = String(raw.runId || '');
            if (this.session.attemptEvents.some((entry) => entry.at === at && entry.checksum === checksum && entry.runId === runId)) continue;
            this.session.attemptEvents.push({ at, checksum, runId });
        }

        this.session.attempts = Math.max(toNumber(this.session.attempts), toNumber(stored.attempts), attemptTotal(this.session.attemptEvents));
        this.session.playMs = legacyMs + intervalTotal(this.session.intervals);
        this.session.lastPlayAt = Math.max(toNumber(this.session.lastPlayAt), toNumber(stored.lastPlayAt));
        this.session.revision = Math.max(toNumber(this.session.revision), toNumber(stored.revision));
    }

    flush() { this._write(true); }

    // ------------------------------------------------------------------ 会话
    /** 手动重置：清显示并换新代际（旧 storage 不会被 merge 回来） */
    reset({ manual = true } = {}) {
        const generation = toNumber(this.session.generation) + 1;
        const runId = this.session.runId;
        const runStartedAt = this.session.runStartedAt;
        const now = this.now();
        this.session = emptySession(now);
        this.session.generation = generation;
        this.session.runId = runId;
        this.session.runStartedAt = runStartedAt;
        this.session.displayResetAt = now;
        this._detachFrame();
        this.lastStateName = this.frame.stateName;
        this._bumpRevision();
        this._write(true);
    }

    setAutoSplitHours(hours) {
        this.autoSplitMs = Math.max(0, toNumber(hours)) * 3600 * 1000;
    }

    /** 「osu! 重开就重新统计」开关（默认由设置里的同名字段控制） */
    setResetOnOsuRestart(enabled) {
        this.resetOnRestart = Boolean(enabled);
    }

    _sessionIsEmpty() {
        return this.session.plays.length === 0
            && toNumber(this.session.attempts) === 0
            && toNumber(this.session.playMs) === 0
            && this.session.intervals.length === 0;
    }

    /**
     * 绑定 osu! 运行身份（父集成层在确认 run 后调用）。
     *   run = { runId, pid, startedAt(ms), startedAtIso }
     *   run 为 null / 无 runId → 只 detach 帧上下文（等同 suspend），保留档案，不重置、不伪造新 run。
     * 返回是否发生身份 / 重置变化。
     *
     * 归属规则：只把「本页面新观测」且时间 >= run.startedAt 的无 runId 记录绑定到该 run，
     * 绝不把 _load 的旧快照或更早 run 的数据归进新 run。
     */
    setRunIdentity(run) {
        const runId = String(run?.runId ?? '').trim();
        if (!runId) {
            this.observedRunId = '';
            this._detachFrame();
            return false;
        }

        const startedAt = toNumber(run?.startedAt);
        this._reconcileStored(true);
        const prevRunId = String(this.session.runId || '');
        const nextGeneration = toNumber(this.session.generation) + 1;
        this.observedRunId = runId;
        const observationFloor = Math.max(this.pageEpoch, startedAt);
        const freshPlays = this.session.plays.filter(play => !play.runId && play.at >= observationFloor
            && (!Number.isFinite(Date.parse(play.createdAt)) || Date.parse(play.createdAt) >= startedAt - CREATED_AT_TOLERANCE_MS));
        const freshIntervals = this.session.intervals.filter(row => !row[2] && row[1] > observationFloor)
            .map(row => [Math.max(row[0], observationFloor), row[1], runId]);
        const freshAttempts = this.session.attemptEvents.filter(event => !event.runId && event.at >= observationFloor)
            .map(event => ({ ...event, runId }));

        if (prevRunId === runId) {
            let changed = this._stampOwnData(runId, startedAt);
            if (startedAt > 0 && toNumber(this.session.runStartedAt) !== startedAt) {
                this.session.runStartedAt = startedAt;
                changed = true;
            }
            if (startedAt > 0 && !this.session.displayResetAt && this._sessionIsEmpty() && toNumber(this.session.startedAt) !== startedAt) {
                this.session.startedAt = startedAt;   // 多页面同 run 收敛到 run 时间
                changed = true;
            }
            if (changed) { this._bumpRevision(); this._write(true); }
            return changed;
        }

        // runId 改变（或首次绑定）
        let didReset = false;
        if (!prevRunId) {
            const historyStartedAt = toNumber(this.session.startedAt);
            if (this.resetOnRestart && startedAt > 0 && historyStartedAt < startedAt) {
                this.session = emptySession(this.now());
                this.session.generation = nextGeneration;
                didReset = true;
            }
        } else if (this.resetOnRestart) {
            this.session = emptySession(this.now());
            this.session.generation = nextGeneration;
            didReset = true;
        }

        this.session.runId = runId;
        if (didReset) {
            this._detachFrame();
            this.lastStateName = '';
            this.session.plays = freshPlays;
            this.session.intervals = freshIntervals;
            this.session.attemptEvents = freshAttempts;
            this.session.playMs = intervalTotal(freshIntervals);
            this.session.attempts = attemptTotal(freshAttempts);
        }
        if (startedAt > 0) {
            this.session.runStartedAt = startedAt;
            if (didReset || this._sessionIsEmpty()) this.session.startedAt = startedAt;
        }

        this._stampOwnData(runId, startedAt);
        this._bumpRevision();
        this._write(true);
        return true;
    }

    /** detach 帧上下文：下一帧不把它当成连续游玩续上（不碰档案） */
    _detachFrame() {
        this.frame = { ...this.frame, hasData: false };
        this.lastFrameAt = 0;
        this.stale = true;
    }

    /** 只把本页面新观测（>= pageEpoch 且 >= run.startedAt）的无 runId 记录绑定到当前 run */
    _stampOwnData(runId, runStartedAt) {
        const floor = Math.max(toNumber(this.pageEpoch), toNumber(runStartedAt));
        const createdFloor = toNumber(runStartedAt) > 0 ? toNumber(runStartedAt) - CREATED_AT_TOLERANCE_MS : 0;
        let changed = false;

        for (const play of this.session.plays) {
            if (play.runId || toNumber(play.at) < floor) continue;
            const created = Date.parse(play.createdAt);
            if (createdFloor > 0 && Number.isFinite(created) && created < createdFloor) continue;
            play.runId = runId;
            changed = true;
        }
        let intervalsStamped = false;
        for (const interval of this.session.intervals) {
            if (!interval[2] && interval[0] >= floor) {
                interval[2] = runId;
                intervalsStamped = true;
            }
        }
        if (intervalsStamped) {
            const legacyMs = Math.max(0, this.session.playMs - intervalTotal(this.session.intervals));
            this.session.intervals = compressIntervals(this.session.intervals);
            this.session.playMs = legacyMs + intervalTotal(this.session.intervals);
            changed = true;
        }
        for (const event of this.session.attemptEvents) {
            if (!event.runId && toNumber(event.at) >= floor) { event.runId = runId; changed = true; }
        }
        return changed;
    }

    /** 距上一把太久 → 直接开新的一节（页面加载 / 改设置时调用，幂等；非手动重置） */
    maybeSplitOnLoad() {
        const lastPlayAt = this.session.lastPlayAt;
        if (this.autoSplitMs > 0 && lastPlayAt > 0 && this.now() - lastPlayAt > this.autoSplitMs) {
            this.reset({ manual: false });
            return true;
        }
        return false;
    }

    // ------------------------------------------------------------------ 数据帧
    /**
     * 每收到一帧 tosu v2 数据调用一次。
     *   observedAt：该帧的真实观察时间（缓冲回放时由父集成层给出），默认当前时钟。
     * 返回 true 表示记下了新的一把或补全了已有成绩的字段（供父层触发同步）。
     */
    push(data, observedAt = this.now()) {
        const at = toNumber(observedAt) || this.now();
        const stateName = String(data?.state?.name ?? '').toLowerCase();
        const paused = Boolean(data?.game?.paused);
        const gameTime = toNumber(data?.session?.playTime);

        this._reconcileStored();

        let archiveChanged = false;

        // 只累计两个有效帧之间 <=1000ms 的已确认未暂停游玩间隔
        if (this.frame.hasData && isPlayingState(this.frame.stateName) && !this.frame.paused) {
            const gap = at - this.lastFrameAt;
            if (gap > 0 && gap <= MAX_CONFIRMED_GAP_MS) {
                this._addInterval(this.lastFrameAt, at, this.observedRunId);
                this.stale = false;
                archiveChanged = true;
                this._bumpRevision();
            }
        }

        this.frame = { stateName, paused, hasData: true };
        this.lastFrameAt = at;
        this.session.lastSeenAt = at;
        if (gameTime > this.session.maxGameTime) this.session.maxGameTime = gameTime;

        if (isPlayingState(stateName) && !isPlayingState(this.lastStateName)) {
            this.session.attempts += 1;
            this._addAttemptEvent(at, data);
            archiveChanged = true;
            this._bumpRevision();
        }
        this.lastStateName = stateName;

        const recordChanged = this._recordIfFinished(data, stateName, at);
        if (archiveChanged && !recordChanged) this._write();
        return recordChanged;
    }

    /** 把区间并入压缩列表：[start,end,runId]，连续段合并 */
    _addInterval(start, end, runId) {
        const list = this.session.intervals;
        const last = list[list.length - 1];
        const id = String(runId || '');
        if (!last || (last[2] === id && start > last[1])) {
            list.push([start, end, id]);
            this.session.playMs += end - start;
            return;
        }
        if (last[2] === id && start >= last[0]) {
            const extra = Math.max(0, end - last[1]);
            last[1] += extra;
            this.session.playMs += extra;
            return;
        }

        // 另一页面可能已经写入更晚的区间，缓冲帧也可能比它早。
        const before = intervalTotal(list);
        this.session.intervals = compressIntervals([...list, [start, end, id]]);
        this.session.playMs += intervalTotal(this.session.intervals) - before;
    }

    _addAttemptEvent(at, data) {
        const identity = playIdentity(data?.resultsScreen || {}, data?.beatmap || {});
        this.session.attemptEvents.push({ at, checksum: identity.checksum, runId: this.observedRunId });
        if (this.session.attemptEvents.length > MAX_ATTEMPT_EVENTS) {
            this.session.attemptEvents.splice(0, this.session.attemptEvents.length - MAX_ATTEMPT_EVENTS);
        }
    }

    _bumpRevision() {
        this.session.revision = toNumber(this.session.revision) + 1;
    }

    /**
     * rAF 兜底：帧停了只标记「已过期」，不再累加未确认时长。
     * 返回过期状态是否发生变化（供父层标记重绘）。
     */
    tick(now = this.now()) {
        const wasStale = this.stale;
        this.lastTickAt = now;
        this.stale = Boolean(this.frame.hasData) && now - this.lastFrameAt > MAX_CONFIRMED_GAP_MS;
        return this.stale !== wasStale;
    }

    /** 断流：让帧计时不跨断流重计，且不能清空成绩 */
    suspend() {
        this._detachFrame();
        return false;
    }

    // ------------------------------------------------------------------ 记录一把
    _recordIfFinished(data, stateName, at) {
        if (!isResultsState(stateName)) return false;

        const results = data?.resultsScreen;
        const score = toNumber(results?.score);
        if (!results || score <= 0) return false;

        const beatmap = data?.beatmap || {};
        const identity = playIdentity(results, beatmap);
        const existing = this._findExistingPlay(identity);

        if (existing) {
            const changed = mergePlayFields(existing, { ...fieldsFromResults(identity, results, beatmap), updatedAt: at });
            if (changed) {
                this.session.lastKey = identity.key;
                this.session.lastPlayAt = Math.max(toNumber(this.session.lastPlayAt), at);
                this._bumpRevision();
                this._write(true);
            }
            return changed;
        }

        // 分节：距上一把太久 → 先开新的一节，再把这一把记进去
        if (this.autoSplitMs > 0 && this.session.lastPlayAt > 0 && at - this.session.lastPlayAt > this.autoSplitMs) {
            this.reset({ manual: false });
        }

        this.session.plays.push(this._makePlay(identity, results, beatmap, at));
        this.session.lastKey = identity.key;
        this.session.lastPlayAt = at;
        this._bumpRevision();
        this._write(true);
        return true;
    }

    _makePlay(identity, results, beatmap, at) {
        return {
            at,
            updatedAt: at,
            runId: this.observedRunId || '',
            ...fieldsFromResults(identity, results, beatmap),
        };
    }

    /** 全档案身份查找：scoreId 优先，其次用 relink / 兜底身份关联晚到字段 */
    _findExistingPlay(identity) {
        const plays = this.session.plays;

        if (identity.scoreId > 0) {
            const byId = plays.find((play) => toNumber(play.scoreId) === identity.scoreId);
            if (byId) return byId;
            const soft = plays.filter((play) => toNumber(play.scoreId) <= 0);
            if (identity.checksum && identity.createdAt) {
                const byRelink = soft.find((play) => identityFromPlay(play).relink === identity.relink);
                if (byRelink) return byRelink;
            }
            return soft.find((play) => identityFromPlay(play).fallback === identity.fallback) || null;
        }

        const byFallback = plays.find((play) => identityFromPlay(play).fallback === identity.fallback);
        if (byFallback) return byFallback;
        if (identity.checksum && identity.createdAt) {
            return plays.find((play) => identityFromPlay(play).relink === identity.relink) || null;
        }
        return null;
    }

    // ------------------------------------------------------------------ 服务回读
    /**
     * 记录服务回读 canonical record：以同 run 成绩 merge 进本实例。
     *   - 不同 run 的成绩 / 区间不回流
     *   - 早于 displayResetAt（本页或 record）的结果不回流
     * 返回是否发生合并。
     */
    mergeRecord(record) {
        if (!record || typeof record !== 'object') return false;
        const recordRunId = String(record.runId || '').trim();
        if (recordRunId && recordRunId !== this.session.runId) return false;
        const displayResetAt = Math.max(
            toNumber(this.session.displayResetAt),
            toNumber(record.displayResetAt ?? record.manualResetAt),
        );
        let changed = false;

        for (const raw of Array.isArray(record.plays) ? record.plays : []) {
            if (!raw || typeof raw !== 'object') continue;
            const play = normalizePlay(raw);
            if (recordRunId && play.runId && play.runId !== recordRunId) continue;
            if (this.session.runId && play.runId && play.runId !== this.session.runId) continue;
            if (displayResetAt > 0 && toNumber(play.at) > 0 && toNumber(play.at) < displayResetAt) continue;

            const match = this.session.plays.find((existing) => samePlayIdentity(existing, play));
            if (match) {
                if (mergePlayFields(match, play)) changed = true;
            } else {
                play.runId = play.runId || this.session.runId;
                this.session.plays.push(play);
                changed = true;
            }
        }
        this.session.plays.sort((a, b) => toNumber(a.at) - toNumber(b.at));

        const incomingIntervals = [];
        for (const item of Array.isArray(record.intervals) ? record.intervals : []) {
            if (!Array.isArray(item) || item.length < 2) continue;
            const start = Math.max(displayResetAt, toNumber(item[0]));
            const end = toNumber(item[1]);
            const runId = String(item[2] || recordRunId || '');
            if (end <= start) continue;
            if (this.session.runId && runId && runId !== this.session.runId) continue;
            incomingIntervals.push([start, end, runId]);
        }
        if (incomingIntervals.length) {
            const merged = compressIntervals([...this.session.intervals, ...incomingIntervals]);
            const addedMs = intervalTotal(merged) - intervalTotal(this.session.intervals);
            if (addedMs > 0) {
                this.session.intervals = merged;
                this.session.playMs += addedMs;
                changed = true;
            }
        }

        if (displayResetAt > this.session.displayResetAt) {
            this.session.displayResetAt = displayResetAt;
            changed = true;
        }
        for (const event of normalizeAttemptEvents(record.attemptEvents)) {
            const runId = event.runId || recordRunId;
            if (runId !== this.session.runId || event.at < displayResetAt) continue;
            if (this.session.attemptEvents.some(row => row.at === event.at && row.checksum === event.checksum && row.runId === runId)) continue;
            this.session.attemptEvents.push({ ...event, runId });
            changed = true;
        }
        const attempts = Math.max(this.session.attempts, displayResetAt ? 0 : toNumber(record.attempts), attemptTotal(this.session.attemptEvents));
        if (attempts !== this.session.attempts) {
            this.session.attempts = attempts;
            changed = true;
        }
        for (const play of this.session.plays) this.session.lastPlayAt = Math.max(this.session.lastPlayAt, play.at);
        if (changed) { this._bumpRevision(); this._write(true); }
        return changed;
    }

    // ------------------------------------------------------------------ 聚合
    summary() {
        const plays = this.session.plays;
        const count = plays.length;

        let ppTotal = 0;
        let scoreTotal = 0;
        let misses = 0;
        let accuracySum = 0;
        let bestByPp = null;
        let bestByScore = null;
        const grades = {};

        for (const play of plays) {
            ppTotal += play.pp;
            scoreTotal += play.score;
            misses += play.misses;
            accuracySum += play.accuracy;

            const grade = play.grade || '?';
            grades[grade] = (grades[grade] || 0) + 1;

            if (!bestByPp || play.pp > bestByPp.pp) bestByPp = play;
            if (!bestByScore || play.score > bestByScore.score) bestByScore = play;
        }

        const best = bestByPp && bestByPp.pp > 0
            ? { ...bestByPp, kind: 'pp' }
            : (bestByScore ? { ...bestByScore, kind: 'score' } : null);

        return {
            count,
            attempts: this.session.attempts,
            playMs: this.session.playMs,
            startedAt: this.session.startedAt,
            runId: this.session.runId,
            revision: this.session.revision,
            firstPlayAt: count > 0 ? plays[0].at : 0,
            lastPlayAt: this.session.lastPlayAt || (count > 0 ? plays[count - 1].at : 0),
            ppTotal,
            ppRankedCount: plays.filter((play) => play.pp > 0).length,
            accAvg: count > 0 ? accuracySum / count : 0,
            scoreTotal,
            misses,
            grades,
            best,
            plays,
        };
    }
}
