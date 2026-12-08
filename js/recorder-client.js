/** Recording independent of the overlay's paint loop.
 * The disk service is authoritative about osu process identity. Pending writes stay
 * in a separate localStorage outbox, so resetting the display cannot discard them.
 */
import { toNumber } from './format.js';
import { DEFAULT_SETTINGS } from './settings.js';

const POLL_MS = 1000;
export const FRAME_TIMEOUT_MS = 3500;
const REQUEST_TIMEOUT_MS = 3000;
const CAPTURE_MS = 5000;
const MAX_KEEPALIVE_BYTES = 60 * 1024;
const copy = value => JSON.parse(JSON.stringify(value));

function unionIntervals(intervals, runId, since = 0) {
    const sorted = intervals.filter(row => Array.isArray(row) && row[2] === runId
        && Number.isFinite(row[0]) && Number.isFinite(row[1]) && row[1] > Math.max(row[0], since))
        .sort((a, b) => a[0] - b[0]);
    const output = [];
    for (const [from, end] of sorted) {
        const start = Math.max(from, since);
        const last = output.at(-1);
        if (last && start <= last[1]) last[1] = Math.max(last[1], end);
        else output.push([start, end, runId]);
    }
    return output;
}

export class RecorderClient {
    constructor({ store, state, counter = '', onChange = () => {}, fetchImpl = (...args) => fetch(...args), now = () => Date.now() }) {
        this.store = store;
        this.state = state;
        this.counter = counter;
        this.onChange = onChange;
        this.fetch = fetchImpl;
        this.now = now;
        this.url = null;
        this.captureSince = 0;
        this.run = null;
        this.hasFrame = false;
        this.lastObservedAt = 0;
        this.lastRunAttemptAt = -Infinity;
        this.identityDetached = false;
        this.verifiedAt = 0;
        this.pendingFrames = [];
        this.runRequest = null;
        this.sendRequest = null;
        this.retryTimer = null;
        this.retryCount = 0;
        this.nextAttemptAt = 0;
        this.entryRetries = new Map();
        this.lastCaptureAt = 0;
        this.lastFingerprint = '';
        this.stopped = false;
        this.generation = 0;
        this.sequence = 0;
        this.controllers = new Set();
        this.outboxKey = `${store.storageKey}:recorder-outbox-v2`;
        this.destinationKey = `${store.storageKey}:recorder-destination`;
        this.outbox = {};
        this.outboxSources = new Map();
        this.clientId = globalThis.crypto?.randomUUID?.() || `client-${this.now()}-${Math.random().toString(36).slice(2)}`;
        try {
            const saved = JSON.parse(store.storage?.getItem(this.outboxKey) || '{}');
            if (saved.version === 2 && saved.runs && typeof saved.runs === 'object') {
                for (const [runId, entry] of Object.entries(saved.runs)) {
                    const key = `legacy:${runId}`;
                    this.outbox[key] = entry;
                    this.outboxSources.set(key, { storageKey: this.outboxKey, url: DEFAULT_SETTINGS.recorderUrl });
                }
            }
            for (let i = 0; i < (store.storage?.length || 0); i++) {
                const key = store.storage.key(i);
                if (!key?.startsWith(`${this.outboxKey}:`)) continue;
                try {
                    const queued = JSON.parse(store.storage.getItem(key));
                    if (!queued?.entry?.runId || !queued.entry.session) continue;
                    const url = queued.version === 3 ? DEFAULT_SETTINGS.recorderUrl : queued.url;
                    if ((queued.version !== 3 && queued.version !== 4) || typeof url !== 'string' || !url) continue;
                    this.outbox[key] = queued.entry;
                    this.outboxSources.set(key, { storageKey: key, url });
                } catch { /* Ignore unrelated/broken entries; don't overwrite them. */ }
            }
        } catch { /* Memory recording remains available when storage is denied. */ }
        this.timer = setInterval(() => this.heartbeat(), POLL_MS);
    }

    configure(url) {
        const next = String(url || '').trim().replace(/\/+$/, '');
        if (this.stopped || next === this.url) return;

        if (this.url) {
            this.capture();
            // Unverified frames are still useful for the browser history.
            this.store.setRunIdentity?.(null);
            this.identityDetached = true;
            for (const frame of this.pendingFrames.splice(0)) this.store.push(frame.data, frame.observedAt);
        }

        this.captureSince = this._captureStartFor(next);
        this.generation += 1;
        this.url = next;
        clearTimeout(this.retryTimer);
        this.retryTimer = null;
        this._abortRequests();
        this.verifiedAt = 0;
        this.lastRunAttemptAt = -Infinity;
        this.run = null;
        this.lastFingerprint = '';
        this.nextAttemptAt = 0;
        this.retryCount = 0;
        this.entryRetries.clear();
        if (this.hasFrame && this.url) this.refreshRun();
    }

    _captureStartFor(url) {
        let previous = this.url === null ? null : { url: this.url, since: this.captureSince };
        try {
            const saved = JSON.parse(this.store.storage?.getItem(this.destinationKey) || 'null');
            if (typeof saved?.url === 'string' && Number.isFinite(saved.since)) previous = saved;
        } catch { /* The current page can still track the destination in memory. */ }
        if (previous?.url === url) return previous.since;

        // The original address can still recover cached data from before this setting was stored.
        let since = this.store.pageEpoch ?? this.now();
        if (previous) since = Math.max(this.now(), this.lastObservedAt + 1);
        else if (url === DEFAULT_SETTINGS.recorderUrl) since = 0;
        try {
            this.store.storage?.setItem(this.destinationKey, JSON.stringify({ url, since }));
        } catch { /* Continue using this boundary for the lifetime of the page. */ }
        return since;
    }

    _saveOutbox(key) {
        try {
            // Separate client/run keys prevent competing windows overwriting a shared JSON blob.
            const { url } = this.outboxSources.get(key);
            this.store.storage?.setItem(key, JSON.stringify({ version: 4, url, entry: this.outbox[key] }));
            this.state.recorderError = '';
        } catch (error) {
            // Retain in-memory work; never quietly truncate a user's records.
            this.state.recorderError = `待发送记录缓存失败: ${error?.message || error}`;
        }
    }

    _ackEntry(key, snapshot) {
        if (this.outbox[key]?.sequence !== snapshot.sequence) return;
        const sourceKey = this.outboxSources.get(key)?.storageKey || key;
        try {
            const saved = JSON.parse(this.store.storage?.getItem(sourceKey) || 'null');
            if (saved?.version === 3 || saved?.version === 4) {
                if (JSON.stringify(saved.entry) === JSON.stringify(snapshot)) this.store.storage?.removeItem?.(sourceKey);
                else { this.outbox[key] = saved.entry; return; }
            } else if (saved?.version === 2) {
                if (JSON.stringify(saved.runs?.[snapshot.runId]) !== JSON.stringify(snapshot)) {
                    this.outbox[key] = saved.runs?.[snapshot.runId]; return;
                }
                delete saved.runs[snapshot.runId];
                this.store.storage?.setItem(sourceKey, JSON.stringify(saved));
            }
            delete this.outbox[key];
            this.outboxSources.delete(key);
        } catch (error) {
            this.state.recorderError = `已保存但待发送队列清理失败: ${error?.message || error}`;
        }
    }

    async _request(url, options = {}) {
        const controller = new AbortController();
        this.controllers.add(controller);
        const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
        try {
            const response = await this.fetch(url, { ...options, signal: controller.signal });
            if (!response.ok) throw new Error(`HTTP ${response.status || 'error'}`);
            const body = await response.json();
            if (!body?.ok) throw new Error(body?.error || '记录服务未确认写入');
            return body;
        } finally {
            clearTimeout(timeout);
            this.controllers.delete(controller);
        }
    }

    observe(data, observedAt = this.now()) {
        if (this.stopped || !data?.state?.name) return;
        const gap = this.lastObservedAt ? observedAt - this.lastObservedAt : Infinity;
        this.lastObservedAt = observedAt;
        this.hasFrame = true;
        if (!this.url) {
            this.store.push(data, observedAt);
            this.onChange();
            return;
        }
        if (!this.run && !this.runRequest && this.now() - this.lastRunAttemptAt < POLL_MS) {
            this._consume(data, observedAt);
            return;
        }
        if (!this.run || gap > 500 || this.now() - this.verifiedAt >= POLL_MS || this.runRequest) {
            if (gap > 1000) this.store.suspend?.();
            this.pendingFrames.push({ data, observedAt });
            this.refreshRun({ force: gap > 500 });
        } else {
            this._consume(data, observedAt);
        }
    }

    _consume(data, observedAt) {
        if (this.run && (this.store.session.runId !== this.run.runId || this.store.observedRunId !== this.run.runId)) this.store.setRunIdentity?.(this.run);
        const changed = this.store.push(data, observedAt);
        this.onChange();
        if (changed || this.now() - this.lastCaptureAt >= CAPTURE_MS) {
            this.capture();
            this.sync();
        }
    }

    async refreshRun({ force = false } = {}) {
        if (this.stopped || !this.url || !this.hasFrame || this.runRequest) return this.runRequest;
        if (!force && this.now() - this.lastRunAttemptAt < POLL_MS) return;
        this.lastRunAttemptAt = this.now();
        const generation = this.generation;
        const url = this.url;
        const request = (async () => {
            try {
                const body = await this._request(`${url}/run`, { cache: 'no-store' });
                if (generation !== this.generation || this.stopped) return;
                this.verifiedAt = this.now();
                const previousRunId = this.run?.runId;
                this.run = body.run?.runId ? body.run : null;
                const ownsObservedFrame = this.run && this.lastObservedAt >= this.run.startedAt;
                if (ownsObservedFrame) {
                    this.store.setRunIdentity?.(this.run);
                    this.identityDetached = false;
                } else if (!this.run && !this.identityDetached) {
                    this.store.setRunIdentity?.(null);
                    this.identityDetached = true;
                }
                if (ownsObservedFrame && body.record) this.store.mergeRecord?.(body.record);
                const buffered = this.pendingFrames.splice(0);
                for (const frame of buffered) {
                    // A fresh process cannot own frames observed before its creation.
                    if (this.run && frame.observedAt < this.run.startedAt) continue;
                    this._consume(frame.data, frame.observedAt);
                }
                this.onChange();
                this.state.recorderError = '';
                if (ownsObservedFrame && (this.run.runId !== previousRunId || this.now() - this.lastCaptureAt >= CAPTURE_MS)) {
                    this.capture();
                }
            } catch (error) {
                if (generation !== this.generation || this.stopped) return;
                this.run = null;
                if (!this.identityDetached) {
                    this.store.setRunIdentity?.(null);
                    this.identityDetached = true;
                }
                this.state.recorderError = String(error?.message || error);
                // Recording locally must work even when the loopback service is down.
                for (const frame of this.pendingFrames.splice(0)) {
                    this.store.push(frame.data, frame.observedAt);
                }
                this.onChange();
            }
        })();
        this.runRequest = request;
        try { await request; } finally {
            if (this.runRequest === request) this.runRequest = null;
        }
        if (generation === this.generation && !this.stopped) this.sync();
    }

    capture() {
        if (!this.url || !this.hasFrame || !this.run || this.stopped) return false;
        if (this.lastObservedAt < this.run.startedAt) return false;
        const runId = this.run.runId;
        const entryKey = `${this.outboxKey}:${this.clientId}:${this.generation}:${runId}`;
        const current = this.store.session;
        const since = this.captureSince;
        const plays = current.plays.filter(play => play.runId === runId && play.at >= since);
        const intervals = unionIntervals(current.intervals || [], runId, since);
        const attempts = (current.attemptEvents || []).filter(event => event.runId === runId && event.at >= since);
        const fingerprint = JSON.stringify([runId, plays, intervals, attempts]);
        this.lastCaptureAt = this.now();
        if (fingerprint === this.lastFingerprint) return false;
        this.lastFingerprint = fingerprint;
        const existing = this.outbox[entryKey]?.session;
        const byKey = new Map((existing?.plays || []).map(play => [play.key || `id:${play.scoreId}`, play]));
        for (const play of plays) byKey.set(play.key || `id:${play.scoreId}`, copy(play));
        const mergedPlays = [...byKey.values()];
        const mergedIntervals = unionIntervals([...(existing?.intervals || []), ...intervals], runId);
        const eventMap = new Map([...(existing?.attemptEvents || []), ...attempts].map(event => [`${event.at}:${event.checksum}`, event]));
        this.outbox[entryKey] = {
            counter: this.counter,
            clientId: this.clientId,
            runId,
            sentAt: this.now(),
            sequence: ++this.sequence,
            session: {
                version: current.version,
                startedAt: this.run.startedAt,
                runId,
                runStartedAt: this.run.startedAt,
                revision: current.revision || this.sequence,
                lastPlayAt: mergedPlays.reduce((latest, play) => Math.max(latest, play.at, toNumber(play.updatedAt)), 0),
                plays: mergedPlays,
                intervals: mergedIntervals,
                attemptEvents: [...eventMap.values()],
                playMs: mergedIntervals.reduce((sum, row) => sum + row[1] - row[0], 0),
                attempts: eventMap.size,
            },
        };
        this.outboxSources.set(entryKey, { storageKey: entryKey, url: this.url });
        this._saveOutbox(entryKey);
        return true;
    }

    async sync({ force = false } = {}) {
        if (this.stopped || !this.hasFrame || !this.url) return false;
        if (this.sendRequest) return this.sendRequest;
        const queued = Object.entries(this.outbox).find(([key, item]) => item?.runId && item?.session
            && this.outboxSources.get(key)?.url === this.url
            && (force || this.now() >= (this.entryRetries.get(key)?.at || 0)));
        if (!queued) return false;
        const [entryKey, entry] = queued;
        const snapshot = copy(entry);
        const generation = this.generation;
        const url = this.url;
        const body = JSON.stringify(snapshot);
        const request = (async () => {
            try {
                const reply = await this._request(`${url}/session`, {
                    method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
                    // Oversized history stays in the durable outbox instead of being
                    // submitted as an invalid keepalive request on page teardown.
                    keepalive: force && new TextEncoder().encode(body).byteLength <= MAX_KEEPALIVE_BYTES,
                });
                if (generation !== this.generation || this.stopped) return false;
                if (reply.runId !== snapshot.runId) throw new Error('记录服务确认了错误的游戏场次');
                this._ackEntry(entryKey, snapshot);
                this.entryRetries.delete(entryKey);
                this.retryCount = 0;
                this.nextAttemptAt = 0;
                if (snapshot.runId === this.store.session.runId) {
                    this.state.syncedStartedAt = this.store.session.startedAt;
                    this.state.syncedPlays = snapshot.session.plays.length;
                    this.state.lastSyncAt = this.now();
                    if (reply.record && snapshot.runId === this.run?.runId) this.store.mergeRecord?.(reply.record);
                }
                this.onChange();
                return true;
            } catch (error) {
                if (generation !== this.generation || this.stopped) return false;
                this.state.recorderError = String(error?.message || error);
                const previous = this.entryRetries.get(entryKey)?.count || 0;
                const delay = Math.min(1000 * 2 ** Math.min(previous, 4), 15000);
                this.entryRetries.set(entryKey, { at: this.now() + delay, count: previous + 1 });
                this.nextAttemptAt = this.now() + delay;
                clearTimeout(this.retryTimer);
                this.retryTimer = setTimeout(() => { this.retryTimer = null; this.sync(); }, delay);
                return false;
            }
        })();
        this.sendRequest = request;
        const succeeded = await request;
        if (this.sendRequest === request) {
            this.sendRequest = null;
            this.sync();
        }
        return succeeded;
    }

    heartbeat() {
        if (this.stopped || !this.hasFrame) return;
        if (this.now() - this.lastObservedAt > FRAME_TIMEOUT_MS) {
            this.suspend();
        } else if (this.url) {
            this.refreshRun();
            if (this.now() - this.lastCaptureAt >= CAPTURE_MS) this.capture();
        }
        if (this.url) this.sync();
    }

    suspend() {
        if (this.run) this.capture();
        this.store.suspend?.();
        this.verifiedAt = 0;
        this.run = null;
    }

    stop() {
        this.stopped = true;
        clearInterval(this.timer);
        clearTimeout(this.retryTimer);
        this._abortRequests();
    }

    _abortRequests() {
        for (const controller of this.controllers) controller.abort();
        this.controllers.clear();
        this.runRequest = null;
        this.sendRequest = null;
    }
}
