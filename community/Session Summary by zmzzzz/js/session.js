import { toNumber } from './format.js';
import {
    playIdentity,
    identityFromPlay,
    normalizePlay,
    mergePlayFields,
    samePlayIdentity,
    fieldsFromResults,
    compressIntervals,
    normalizeAttemptEvents,
} from './result-identity.js';

export const SESSION_VERSION = 1;

const MAX_CONFIRMED_GAP_MS = 1000;
const WRITE_THROTTLE_MS = 4000;
const MAX_ATTEMPT_EVENTS = 5000;
const ATTEMPT_CLUSTER_MS = 750;
const MIN_RESTART_UPTIME_MS = 30000;
const RESTART_DROP_MARGIN_MS = 15000;
const RESTART_CONFIRM_FRAMES = 2;

export function isPlayingState(name) {
    const value = String(name || '').toLowerCase();
    return value === 'play' || value === 'watching' || value === 'multiplayerplay';
}

export function isResultsState(name) {
    return String(name || '').toLowerCase().includes('result');
}

export function emptySession(now = Date.now()) {
    return {
        version: SESSION_VERSION,
        startedAt: now,
        lastPlayAt: 0,
        maxGameTime: 0,
        playMs: 0,
        attempts: 0,
        generation: 0,
        plays: [],
        intervals: [],
        attemptEvents: [],
    };
}

export function storageKeyFor(counterPath) {
    const slug = String(counterPath || 'default').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    return `sessionSummary.v${SESSION_VERSION}:${slug || 'default'}`;
}

function intervalTotal(list) {
    return list.reduce((sum, [start, end]) => sum + (end - start), 0);
}

function attemptTotal(events) {
    const groups = new Map();
    for (const event of events || []) {
        const key = event.checksum || '';
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(toNumber(event.at));
    }
    let count = 0;
    for (const times of groups.values()) {
        times.sort((a, b) => a - b);
        for (let i = 0; i < times.length; i++) {
            if (i === 0 || times[i] - times[i - 1] > ATTEMPT_CLUSTER_MS) count += 1;
        }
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
        this.lastStateName = '';
        this.frame = { stateName: '', paused: false, hasData: false };
        this.autoSplitMs = 0;
        this.resetOnRestart = false;
        this.restartDropStreak = 0;
        this.lastFrameAt = 0;
        this.lastSaveAt = 0;
        this.lastReconcileAt = 0;
    }

    _normalizeSession(parsed, base) {
        const intervals = compressIntervals(parsed.intervals);
        return {
            ...base,
            ...parsed,
            startedAt: toNumber(parsed.startedAt) || base.startedAt,
            lastPlayAt: toNumber(parsed.lastPlayAt),
            maxGameTime: toNumber(parsed.maxGameTime),
            playMs: Math.max(toNumber(parsed.playMs), intervalTotal(intervals)),
            attempts: toNumber(parsed.attempts),
            generation: toNumber(parsed.generation),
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
            console.error('[SessionSummary] Failed to load saved session:', error);
            return emptySession(this.now());
        }
    }

    _reconcileStored() {
        const now = this.now();
        if (now - this.lastReconcileAt < WRITE_THROTTLE_MS) return false;
        this.lastReconcileAt = now;
        const stored = this._readStored();
        if (!stored) return false;
        if (toNumber(stored.generation) > toNumber(this.session.generation)) {
            this.session = this._normalizeSession(stored, emptySession(this.now()));
            this.restartDropStreak = 0;
            return true;
        }
        return false;
    }

    _isSameSession(a, b) {
        return toNumber(a?.startedAt) === toNumber(b?.startedAt)
            && toNumber(a?.generation) === toNumber(b?.generation);
    }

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
                return;
            }
            const raw = JSON.stringify(this.session);
            this.storage.setItem(this.storageKey, raw);
            this.lastStoredSnapshot = raw;
        } catch (error) {
            console.error('[SessionSummary] Failed to persist session:', error);
        }
    }

    /** Merges concurrent localStorage updates from another open instance (e.g. OBS + in-game overlay). */
    _unionStored(stored) {
        const storedIntervals = compressIntervals(stored.intervals);
        const legacyMs = Math.max(
            0,
            this.session.playMs - intervalTotal(this.session.intervals),
            toNumber(stored.playMs) - intervalTotal(storedIntervals),
        );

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
            if (this.session.attemptEvents.some((entry) => entry.at === at && entry.checksum === checksum)) continue;
            this.session.attemptEvents.push({ at, checksum });
        }

        this.session.attempts = Math.max(toNumber(this.session.attempts), toNumber(stored.attempts), attemptTotal(this.session.attemptEvents));
        this.session.playMs = legacyMs + intervalTotal(this.session.intervals);
        this.session.lastPlayAt = Math.max(toNumber(this.session.lastPlayAt), toNumber(stored.lastPlayAt));
        this.session.maxGameTime = Math.max(toNumber(this.session.maxGameTime), toNumber(stored.maxGameTime));
    }

    flush() {
        this._write(true);
    }

    reset({ maxGameTime = 0 } = {}) {
        const generation = toNumber(this.session.generation) + 1;
        this.session = emptySession(this.now());
        this.session.generation = generation;
        this.session.maxGameTime = toNumber(maxGameTime);
        this.restartDropStreak = 0;
        this._detachFrame();
        this.lastStateName = this.frame.stateName;
        this._write(true);
    }

    setAutoSplitHours(hours) {
        this.autoSplitMs = Math.max(0, toNumber(hours)) * 3600 * 1000;
    }

    setResetOnOsuRestart(enabled) {
        this.resetOnRestart = Boolean(enabled);
        if (!this.resetOnRestart) this.restartDropStreak = 0;
    }

    _detachFrame() {
        this.frame = { ...this.frame, hasData: false };
        this.lastFrameAt = 0;
    }

    maybeSplitOnLoad() {
        const lastPlayAt = this.session.lastPlayAt;
        if (this.autoSplitMs > 0 && lastPlayAt > 0 && this.now() - lastPlayAt > this.autoSplitMs) {
            this.reset();
            return true;
        }
        return false;
    }

    /**
     * Detects osu!stable restart when session.playTime drops sharply below the
     * recorded peak across two consecutive positive frames (ignored on lazer where playTime is 0).
     */
    _checkGameClockReset(gameTime) {
        if (gameTime <= 0) {
            this.restartDropStreak = 0;
            return false;
        }

        const peak = toNumber(this.session.maxGameTime);
        if (this.resetOnRestart && peak >= MIN_RESTART_UPTIME_MS && gameTime + RESTART_DROP_MARGIN_MS < peak) {
            this.restartDropStreak += 1;
            if (this.restartDropStreak >= RESTART_CONFIRM_FRAMES) {
                this.reset({ maxGameTime: gameTime });
                return true;
            }
            return false;
        }

        this.restartDropStreak = 0;
        if (gameTime > peak) this.session.maxGameTime = gameTime;
        return false;
    }

    push(data, observedAt = this.now()) {
        const at = toNumber(observedAt) || this.now();
        const stateName = String(data?.state?.name ?? '').toLowerCase();
        const paused = Boolean(data?.game?.paused);
        const gameTime = toNumber(data?.session?.playTime);

        this._reconcileStored();
        const restarted = this._checkGameClockReset(gameTime);

        let archiveChanged = restarted;

        if (!restarted && this.frame.hasData && isPlayingState(this.frame.stateName) && !this.frame.paused) {
            const gap = at - this.lastFrameAt;
            if (gap > 0 && gap <= MAX_CONFIRMED_GAP_MS) {
                this._addInterval(this.lastFrameAt, at);
                archiveChanged = true;
            }
        }

        this.frame = { stateName, paused, hasData: true };
        this.lastFrameAt = at;

        if (isPlayingState(stateName) && !isPlayingState(this.lastStateName)) {
            this.session.attempts += 1;
            this._addAttemptEvent(at, data);
            archiveChanged = true;
        }
        this.lastStateName = stateName;

        const recordChanged = this._recordIfFinished(data, stateName, at);
        if (archiveChanged && !recordChanged) this._write();
        return recordChanged;
    }

    _addInterval(start, end) {
        const list = this.session.intervals;
        const last = list[list.length - 1];
        if (!last || start > last[1]) {
            list.push([start, end]);
            this.session.playMs += end - start;
            return;
        }
        if (start >= last[0]) {
            const extra = Math.max(0, end - last[1]);
            last[1] += extra;
            this.session.playMs += extra;
            return;
        }

        const before = intervalTotal(list);
        this.session.intervals = compressIntervals([...list, [start, end]]);
        this.session.playMs += intervalTotal(this.session.intervals) - before;
    }

    _addAttemptEvent(at, data) {
        const checksum = String(data?.beatmap?.checksum || '');
        this.session.attemptEvents.push({ at, checksum });
        if (this.session.attemptEvents.length > MAX_ATTEMPT_EVENTS) {
            this.session.attemptEvents.splice(0, this.session.attemptEvents.length - MAX_ATTEMPT_EVENTS);
        }
    }

    suspend() {
        this._detachFrame();
        this.restartDropStreak = 0;
    }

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
                this.session.lastPlayAt = Math.max(toNumber(this.session.lastPlayAt), at);
                this._write(true);
            }
            return changed;
        }

        if (this.autoSplitMs > 0 && this.session.lastPlayAt > 0 && at - this.session.lastPlayAt > this.autoSplitMs) {
            this.reset({ maxGameTime: this.session.maxGameTime });
        }

        this.session.plays.push({
            at,
            updatedAt: at,
            ...fieldsFromResults(identity, results, beatmap),
        });
        this.session.lastPlayAt = at;
        this._write(true);
        return true;
    }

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
            firstPlayAt: count > 0 ? plays[0].at : 0,
            lastPlayAt: this.session.lastPlayAt || (count > 0 ? plays[count - 1].at : 0),
            ppTotal,
            accAvg: count > 0 ? accuracySum / count : 0,
            scoreTotal,
            misses,
            grades,
            best,
            plays,
        };
    }
}
