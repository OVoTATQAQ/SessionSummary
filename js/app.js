/**
 * Session Summary —— 数据装配 + 渲染
 *
 * 数据流：tosu v2 websocket → SessionStore（记录每把结算 / 累计打图时长）→ 本地聚合 → 渲染
 *
 * 加新显示项只需要三步：
 *   1. index.html 里加一个元素（给它 id）
 *   2. elements 里登记
 *   3. render() 里加一行 renderRowVariants(...)（或像最近游玩列表那样自己渲染）
 *   外观默认值对齐参考插件 AccuracyPP：右对齐堆叠、纯白泛光、小号字距大写副信息。
 */

import { SessionStore, storageKeyFor, isPlayingState, isResultsState } from './session.js';
import { normalizeSettings, applyCssVariables } from './settings.js';
import { RecorderClient, FRAME_TIMEOUT_MS } from './recorder-client.js';
import * as fmt from './format.js';

/** 只订阅需要字段（tosu 的 filters 是白名单：没写的字段不会推送） */
const V2_FILTERS = [
    'state',
    { field: 'game', keys: ['paused', 'focused'] },

    {
        field: 'resultsScreen',
        keys: [
            'scoreId', 'playerName', 'score', 'accuracy', 'maxCombo', 'rank', 'createdAt',
            { field: 'pp', keys: ['current', 'fc'] },
            { field: 'hits', keys: ['0', '50', '100', '300', 'geki', 'katu'] },
            { field: 'mods', keys: ['name', 'array', 'rate'] },
            { field: 'mode', keys: ['name', 'number'] },
        ],
    },
    {
        field: 'beatmap',
        keys: [
            'checksum', 'id', 'set', 'artist', 'title', 'version',
            { field: 'mode', keys: ['name'] },
            { field: 'stats', keys: ['maxCombo', { field: 'stars', keys: ['total'] }] },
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

/** 副信息行的几种写法，从「全都要」到「只留最要紧的」——放不下时逐级降级 */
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

/** 最佳一把：放不下时先丢掉艺术家名，再只留 pp/分数 */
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

/** 本次时段：放不下时先丢掉跨度，再丢掉 SESSION 前缀 */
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
        // 记录服务（tools/session-recorder.py）同步状态
        syncedStartedAt: 0,
        syncedPlays: -1,
        lastSyncAt: 0,
        recorderError: '',
    };

    const store = new SessionStore({
        storageKey: storageKey || storageKeyFor((typeof window !== 'undefined' && window.COUNTER_PATH) || ''),
        storage: storage ?? (typeof window !== 'undefined' ? window.localStorage : null),
    });

    let dirty = true;
    let frameHandle = null;
    const rowVariants = new Map();
    let recentSignature = '';
    const recorder = new RecorderClient({
        store, state,
        counter: (typeof window !== 'undefined' && window.COUNTER_PATH) || '',
        onChange: () => { dirty = true; },
    });

    // ------------------------------------------------------------------ 渲染
    function invalidateLayout() {
        rowVariants.clear();
        dirty = true;
    }

    /** 文案、可用宽度或字体变化时，重新选第一个放得下的写法。 */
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

        // 刚打开页面、还没收到任何数据帧、也没有历史统计时先不显示（避免闪一个空面板）
        // 例外：开了状态提示时保留面板，否则「未连接 tosu」胶囊永远看不到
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
            text = '未连接 tosu';
            kind = 'error';
        } else if (!state.live.hasData) {
            text = '等待 osu! 数据';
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
        const plays = summary.plays.slice(-count).reverse();   // 最新的一把在最上面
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

    // ------------------------------------------------------------------ 设置
    function applySettings(raw, { initial = false } = {}) {
        const previous = state.settings;
        const next = normalizeSettings({ ...previous, ...(raw || {}) });

        // 手动重置：resetSession 由 false 变 true 的那一次触发
        // （保留 true 值不再重复触发；在面板里取消勾选后可以再次使用）
        if (state.settingsSeen && !previous.resetSession && next.resetSession) {
            recorder.capture();
            store.reset();
            recorder.lastFingerprint = '';
        }
        state.settings = next;
        if (!initial) state.settingsSeen = true;

        store.setAutoSplitHours(next.autoResetHours);
        store.setResetOnOsuRestart(next.resetOnOsuRestart);
        store.maybeSplitOnLoad();
        // The data socket can deliver frames before the saved tosu settings arrive.
        if (!initial) recorder.configure(next.recorderUrl);

        applyCssVariables(next);
        invalidateLayout();
    }

    // ------------------------------------------------------------------ 记录服务
    /**
     * 把当前这一节推给本机记录服务，由它落成 sessions/ 里的 JSON 文件。
     * 结算和字段补全会立即入队，连续游玩的时长由记录客户端定期同步。关闭页面前再收一次尾。
     * 服务没在跑时静默失败 —— counter 本身功能不受影响。
     */
    function syncRecorder({ force = false } = {}) {
        recorder.capture();
        return recorder.sync({ force });
    }

    // ------------------------------------------------------------------ 循环
    function frame() {
        const wall = performance.now();

        // 看门狗：tosu 关了 / osu! 没起来时 v2 通道不再推数据
        if (state.live.hasData && wall - state.lastFrameAt > FRAME_TIMEOUT_MS) {
            state.live = { ...state.live, hasData: false, isPlaying: false, isResults: false, paused: false };
            recorder.suspend();
            dirty = true;
        }

        if (store.tick()) dirty = true;

        if (dirty) {
            dirty = false;
            render();
        }

        frameHandle = requestAnimationFrame(frame);
    }

    // ------------------------------------------------------------------ 启动
    function flushBeforeUnload() {
        store.flush();
        syncRecorder({ force: true });
    }

    function start() {
        applySettings({}, { initial: true });

        socket.onConnectionChange = (connected) => {
            state.socketConnected = connected;
            if (!connected) recorder.suspend();
            dirty = true;
        };

        socket.api_v2((data) => {
            if (!data?.state?.name) return;
            state.lastFrameAt = performance.now();

            const stateName = String(data?.state?.name ?? '').toLowerCase();
            state.live = {
                hasData: true,
                stateName,
                paused: Boolean(data?.game?.paused),
                isPlaying: isPlayingState(stateName),
                isResults: isResultsState(stateName),
            };

            recorder.observe(data);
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
        recorder.stop();
        socket.destroy?.();
        if (frameHandle !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frameHandle);
        frameHandle = null;
    }

    return { start, stop, applySettings, render, store, state, elements, syncRecorder, recorder };
}

export default createOverlay;
