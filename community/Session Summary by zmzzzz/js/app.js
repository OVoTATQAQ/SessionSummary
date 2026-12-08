import { SessionStore, storageKeyFor, isPlayingState, isResultsState } from './session.js';
import { normalizeSettings, applyCssVariables } from './settings.js';
import * as fmt from './format.js';

const FRAME_TIMEOUT_MS = 3500;

const V2_FILTERS = [
    { field: 'state', keys: ['name'] },
    { field: 'game', keys: ['paused'] },
    { field: 'session', keys: ['playTime'] },
    {
        field: 'resultsScreen',
        keys: [
            'scoreId', 'playerName', 'score', 'accuracy', 'maxCombo', 'rank', 'createdAt',
            { field: 'pp', keys: ['current'] },
            { field: 'hits', keys: ['0'] },
            { field: 'mods', keys: ['name', 'array'] },
            { field: 'mode', keys: ['name'] },
        ],
    },
    {
        field: 'beatmap',
        keys: [
            'checksum', 'artist', 'title', 'version',
            { field: 'mode', keys: ['name'] },
        ],
    },
];

const setVisible = (element, visible) => {
    if (element && element.hidden !== !visible) element.hidden = !visible;
};

const setText = (element, text) => {
    if (element && element.textContent !== text) element.textContent = text;
};

function mainText(summary, settings) {
    switch (settings.mainMetric) {
        case 'BestPP':
            return summary.best && summary.best.kind === 'pp' ? `${fmt.formatPp(summary.best.pp)}PP` : fmt.DASH;
        case 'Plays':
            return `${summary.count} PLAYS`;
        case 'AvgAcc':
            return summary.count > 0 ? `${fmt.formatAcc(summary.accAvg)}%` : fmt.DASH;
        case 'PlayTime':
            return summary.playMs > 0 ? fmt.formatDuration(summary.playMs) : fmt.DASH;
        case 'TotalPP':
        default:
            return `${fmt.signedPp(summary.ppTotal)}PP`;
    }
}

function statsVariants(summary, settings) {
    const plays = settings.mainMetric !== 'Plays' ? `${summary.count} PLAYS` : '';
    const acc = settings.mainMetric !== 'AvgAcc'
        ? (summary.count > 0 ? `${fmt.formatAcc(summary.accAvg)}% ACC` : `${fmt.DASH} ACC`)
        : '';
    const pp = (settings.mainMetric !== 'TotalPP' && summary.ppTotal > 0) ? `${fmt.signedPp(summary.ppTotal)}PP` : '';
    const tries = (settings.showAttempts && summary.attempts > summary.count) ? `${summary.attempts} TRIES` : '';

    return [
        [plays, acc, pp, tries],
        [plays, acc, pp],
        [plays, acc],
        [plays],
    ].map((parts) => parts.filter(Boolean).join(' · ')).filter(Boolean);
}

function bestVariants(summary) {
    const best = summary.best;
    if (!best) return [];

    const value = best.kind === 'pp' ? `${fmt.signedPp(best.pp)}PP` : fmt.formatScore(best.score);
    const compact = [best.title, best.diff ? `[${best.diff}]` : ''].filter(Boolean).join(' ');

    return [
        `BEST ${value} · ${best.map}`,
        compact ? `BEST ${value} · ${compact}` : '',
    ];
}

function playTimeVariants(summary) {
    return summary.playMs > 0 ? [`PLAYED ${fmt.formatDuration(summary.playMs)}`] : [];
}

function spanVariants(summary) {
    if (summary.count === 0) return [];

    const from = summary.firstPlayAt;
    const to = summary.lastPlayAt || from;
    if (summary.count === 1) return [`SESSION ${fmt.formatClock(from)}`];

    return [
        `SESSION ${fmt.formatClock(from)} → ${fmt.formatClock(to)} · ${fmt.formatDuration(to - from)}`,
        `SESSION ${fmt.formatClock(from)} → ${fmt.formatClock(to)}`,
        `${fmt.formatClock(from)} → ${fmt.formatClock(to)}`,
    ];
}

function scoreVariants(summary) {
    return summary.count > 0 ? [`SCORE ${fmt.formatScore(summary.scoreTotal)}`] : [];
}

function missVariants(summary) {
    return summary.count > 0 ? [`MISS ${summary.misses}`] : [];
}

function gradeVariants(summary) {
    const grades = summary.count > 0 ? fmt.formatGrades(summary.grades) : '';
    return grades ? [grades] : [];
}

export function createOverlay({ socket, root = document, storage, storageKey } = {}) {
    const doc = root.ownerDocument || root;
    const elements = {
        container: root.getElementById('session'),
        label: root.getElementById('ss-label'),
        main: root.getElementById('ss-main'),
        stats: root.getElementById('ss-stats'),
        best: root.getElementById('ss-best'),
        playtime: root.getElementById('ss-playtime'),
        span: root.getElementById('ss-span'),
        score: root.getElementById('ss-score'),
        misses: root.getElementById('ss-misses'),
        grades: root.getElementById('ss-grades'),
        recent: root.getElementById('ss-recent'),
        badge: root.getElementById('ss-badge'),
    };

    const state = {
        settings: normalizeSettings({}),
        socketConnected: false,
        settingsSeen: false,
        lastFrameAt: 0,
        live: { hasData: false, stateName: '', paused: false, isPlaying: false, isResults: false },
    };

    const store = new SessionStore({
        storageKey: storageKey || storageKeyFor((typeof window !== 'undefined' && window.COUNTER_PATH) || ''),
        storage: storage ?? (typeof window !== 'undefined' ? window.localStorage : null),
    });

    let dirty = true;
    let frameHandle = null;
    const rowVariants = new Map();
    let recentSignature = '';

    function invalidateLayout() {
        rowVariants.clear();
        dirty = true;
    }

    /** Picks the first text variant that fits within the element width without clipping. */
    function renderRowVariants(element, variants, enabled) {
        if (!element) return;

        const list = enabled ? variants.filter(Boolean) : [];
        const previous = rowVariants.get(element);
        if (previous && previous.length === list.length && list.every((text, i) => text === previous[i])) return;
        rowVariants.set(element, list);
        setVisible(element, list.length > 0);
        for (const text of list) {
            setText(element, text);
            if (element.scrollWidth <= element.clientWidth + 1) break;
        }
    }

    function computeVisible(summary) {
        const live = state.live;
        let visible;

        switch (state.settings.visibility) {
            case 'Always':
                visible = true;
                break;
            case 'Play only':
                visible = live.isPlaying;
                break;
            case 'Results only':
                visible = live.isResults;
                break;
            case 'Play+Results':
            default:
                visible = live.isPlaying || live.isResults;
                break;
        }

        if (!live.hasData && summary.count === 0 && !state.settings.showStatusBadge) visible = false;
        return visible;
    }

    function renderBadge() {
        const element = elements.badge;
        if (!element) return;

        if (!state.settings.showStatusBadge) {
            setVisible(element, false);
            return;
        }

        let text = '';
        let kind = 'idle';
        if (!state.socketConnected) {
            text = 'DISCONNECTED';
            kind = 'error';
        } else if (!state.live.hasData) {
            text = 'WAITING FOR OSU!';
            kind = 'idle';
        }

        if (!text) {
            setVisible(element, false);
            return;
        }

        setText(element, text);
        if (element.dataset.kind !== kind) element.dataset.kind = kind;
        setVisible(element, true);
    }

    function renderRecent(summary, settings) {
        const list = elements.recent;
        if (!list) return;

        const visible = Boolean(settings.showRecent) && summary.count > 0;
        setVisible(list, visible);
        if (!visible) {
            if (recentSignature) list.replaceChildren();
            recentSignature = '';
            return;
        }

        const count = Math.min(Math.max(Math.round(settings.recentCount), 1), 10);
        const plays = summary.plays.slice(-count).reverse();
        const rows = plays.map((play) => {
            const compact = fmt.compactPlay(play);
            const label = [play.title, play.diff ? `[${play.diff}]` : ''].filter(Boolean).join(' ');
            return [label || compact.map, compact.grade, compact.accuracy, compact.pp];
        });
        const signature = JSON.stringify(rows);
        if (signature === recentSignature) return;
        recentSignature = signature;

        list.replaceChildren(...rows.map(([label, gradeText, accuracyText, ppText]) => {
            const row = doc.createElement('li');
            row.className = 'ss__recent-row';

            const map = doc.createElement('span');
            map.className = 'ss__recent-map';
            map.textContent = label;

            const grade = doc.createElement('span');
            grade.className = 'ss__recent-grade';
            grade.textContent = gradeText;

            const accuracy = doc.createElement('span');
            accuracy.className = 'ss__recent-acc';
            accuracy.textContent = accuracyText;

            const pp = doc.createElement('span');
            pp.className = 'ss__recent-pp';
            pp.textContent = ppText;

            row.append(map, grade, accuracy, pp);
            return row;
        }));
    }

    function render() {
        const settings = state.settings;
        const summary = store.summary();

        if (elements.label) {
            const text = String(settings.labelText || '').trim();
            setText(elements.label, text);
            setVisible(elements.label, Boolean(text));
        }

        setText(elements.main, mainText(summary, settings));

        renderRowVariants(elements.stats, statsVariants(summary, settings), settings.showStatsRow);
        renderRowVariants(elements.best, bestVariants(summary), settings.showBest);
        renderRowVariants(elements.playtime, playTimeVariants(summary), settings.showPlayTime);
        renderRowVariants(elements.span, spanVariants(summary), settings.showSpan);
        renderRowVariants(elements.score, scoreVariants(summary), settings.showScore);
        renderRowVariants(elements.misses, missVariants(summary), settings.showMisses);
        renderRowVariants(elements.grades, gradeVariants(summary), settings.showGrades);

        renderRecent(summary, settings);
        renderBadge();

        if (elements.container) {
            elements.container.classList.toggle('ss--hidden', !computeVisible(summary));
        }
    }

    function applySettings(raw, { initial = false } = {}) {
        const previous = state.settings;
        const next = normalizeSettings({ ...previous, ...(raw || {}) });

        // Trigger manual reset only on a false -> true transition after saved settings load.
        if (state.settingsSeen && !previous.resetSession && next.resetSession) {
            store.reset();
        }
        state.settings = next;
        if (!initial) state.settingsSeen = true;

        store.setAutoSplitHours(next.autoResetHours);
        store.setResetOnOsuRestart(next.resetOnOsuRestart);
        store.maybeSplitOnLoad();

        applyCssVariables(next, doc.documentElement?.style);
        invalidateLayout();
    }

    function frame() {
        const wall = performance.now();

        if (state.live.hasData && wall - state.lastFrameAt > FRAME_TIMEOUT_MS) {
            state.live = { ...state.live, hasData: false, isPlaying: false, isResults: false, paused: false };
            store.suspend();
            dirty = true;
        }

        if (dirty) {
            dirty = false;
            render();
        }

        frameHandle = requestAnimationFrame(frame);
    }

    function flushBeforeUnload() {
        store.flush();
    }

    function start() {
        applySettings({}, { initial: true });

        socket.onConnectionChange = (connected) => {
            state.socketConnected = connected;
            if (!connected) store.suspend();
            dirty = true;
        };

        socket.api_v2((data) => {
            if (!data?.state?.name) return;
            state.lastFrameAt = performance.now();

            const stateName = String(data.state.name).toLowerCase();
            state.live = {
                hasData: true,
                stateName,
                paused: Boolean(data?.game?.paused),
                isPlaying: isPlayingState(stateName),
                isResults: isResultsState(stateName),
            };

            store.push(data);
            dirty = true;
        }, V2_FILTERS);

        socket.commands((data) => {
            if (data?.command !== 'getSettings') return;
            if (!data.message || typeof data.message !== 'object' || Array.isArray(data.message)) return;
            applySettings(data.message);
        });
        socket.requestSettings?.();

        if (typeof window !== 'undefined') {
            window.addEventListener('resize', invalidateLayout);
            window.addEventListener('beforeunload', flushBeforeUnload);
        }
        doc.fonts?.addEventListener('loadingdone', invalidateLayout);

        if (frameHandle === null) frameHandle = requestAnimationFrame(frame);
    }

    function stop() {
        if (typeof window !== 'undefined') {
            window.removeEventListener('resize', invalidateLayout);
            window.removeEventListener('beforeunload', flushBeforeUnload);
        }
        doc.fonts?.removeEventListener('loadingdone', invalidateLayout);
        socket.destroy?.();
        if (frameHandle !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frameHandle);
        frameHandle = null;
    }

    return { start, stop, applySettings, render, store, state, elements };
}

export default createOverlay;
