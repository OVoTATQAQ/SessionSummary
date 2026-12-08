/**
 * Session Summary —— 离线预览用的假 socket
 *
 * 接口与 js/socket.js 一致（api_v2 / commands / sendCommand / requestSettings / onConnectionChange），
 * 所以 js/app.js 完全不知道数据是假的。
 *
 * 场景参数（URL query）：
 *   plays=6            模拟游玩几把
 *   step=900           每把「打图阶段」的毫秒数（随后进入结算，结算停留约 0.75s）
 *   end=results        plays 跑完后的状态：results | play | menu
 *   visibility=Always  显示时机（默认 Always，方便截图；真实默认是 Play+Results）
 *   main=TotalPP       主数值口径：TotalPP | BestPP | Plays | AvgAcc | PlayTime
 *   opts=recent,span,score,misses,grades,attempts,playtime,badge,label
 *                      逗号分隔地打开各个可选显示项
 *   recent=5           最近游玩列表行数（同时打开 showRecent）
 *   label=本次统计      顶部标题
 *   op=0.35            背景不透明度（仅预览用，方便看清面板范围）
 *   font=34 / glow=Soft / color=#ffffff
 *   ppscale=10         把假数据的 pp 放大 N 倍（验证三位数 pp 的排版）
 *   playms=126000      预置「累计打图时长」（看 "2m 06s" 这类排版用）
 *   recorder=http://127.0.0.1:8788   把记录推给本机记录服务（默认不推，免得弄脏 sessions/）
 *   offline=1          模拟「tosu 没连上」，用来检查状态胶囊
 */
import { createOverlay } from '../js/app.js';

const params = new URLSearchParams(window.location.search);
const num = (key, fallback) => {
    const raw = params.get(key);
    if (raw === null || raw.trim() === '') return fallback;
    const value = Number(raw);
    return Number.isFinite(value) ? value : fallback;
};

const opts = new Set((params.get('opts') || '').split(',').map((item) => item.trim()).filter(Boolean));
if (params.get('recent') !== null) opts.add('recent');

const scenario = {
    plays: Math.max(1, Math.round(num('plays', 6))),
    stepMs: Math.max(150, num('step', 900)),
    end: (params.get('end') || 'results').toLowerCase(),
    visibility: params.get('visibility') || 'Always',
    main: params.get('main') || 'TotalPP',
    recentCount: Math.max(1, Math.round(num('recent', 5))),
    label: params.get('label') || (opts.has('label') ? '本次统计' : ''),
    opacity: num('op', 0),
    fontSize: num('font', 34),
    glow: params.get('glow') || 'Soft',
    color: params.get('color') || '#ffffff',
    offline: params.get('offline') === '1',
    noFrames: params.get('noframes') === '1',
    recorder: params.get('recorder') || '',   // 留空默认不写盘，预览不会污染 sessions/
    pollMs: 150,          // 与 tosu.env 的 POLL_RATE 一致
};

/** 假的谱面池（内容仅供预览，不代表真实成绩） */
const MAPS = [
    { artist: 'xi', title: 'Freedom Dive', diff: '4K Another', stars: 6.42, mods: 'NM' },
    { artist: 'Camellia', title: "Exit This Earth's Atomosphere", diff: '4K Insane', stars: 5.86, mods: 'HD' },
    { artist: 'Aoi', title: 'sasakure.UK - Jack-the-Ripper', diff: '4K Extra', stars: 6.78, mods: 'DT' },
    { artist: 'ginkiha', title: 'Nightmare Rider', diff: '4K Hard', stars: 4.32, mods: 'NM' },
    { artist: 'Kobaryo', title: 'Bookmaker', diff: '4K Another', stars: 6.05, mods: 'HDDT' },
    { artist: 'Masahiro "Godspeed" Aoki', title: 'Black or White?', diff: '4K Insane', stars: 5.41, mods: 'NM' },
];

/** 可复现的伪随机（预览每次刷新结果一致，方便对比截图） */
function makeRandom(seed) {
    let value = seed >>> 0;
    return () => {
        value = (value * 1664525 + 1013904223) >>> 0;
        return value / 4294967296;
    };
}

const random = makeRandom(20260924);
const ppScale = Math.max(0.1, num('ppscale', 1));   // 把假数据的 pp 整体放大，用来验证三位数 pp 的排版

const PLAYS = Array.from({ length: scenario.plays }, (_, index) => {
    const map = MAPS[index % MAPS.length];
    const accuracy = 92 + random() * 7.6;                       // 92.00 ~ 99.60
    const score = Math.round((700000 + random() * 299000) / 10) * 10;
    const pp = Math.round((3 + random() * 26) * ppScale * 10) / 10;
    const misses = random() < 0.45 ? 0 : Math.round(random() * 14);
    const grade = accuracy >= 99.5 && misses === 0 ? 'S' : accuracy >= 96 ? 'A' : accuracy >= 92 ? 'B' : 'C';

    return {
        beatmap: {
            checksum: `preview-checksum-${index}`,
            id: 200000 + index,
            set: 100000 + index,
            artist: map.artist,
            title: map.title,
            version: map.diff,
            mode: { number: 3, name: 'mania' },
            stats: { maxCombo: 1400 + index * 37, stars: { total: map.stars } },
        },
        results: {
            scoreId: index === 0 ? 0 : 5000000 + index,   // 第一把故意给 0：演练 scoreId 缺失时的去重
            playerName: 'Player',
            mode: { number: 3, name: 'mania' },
            score,
            accuracy,
            maxCombo: Math.round(600 + random() * 800),
            rank: grade,
            pp: { current: pp, fc: Math.round((pp + 4 + random() * 10) * 10) / 10 },
            hits: { '300': 900 + index * 11, geki: 420, katu: 60, '100': 22, '50': 4, '0': misses },
            mods: { checksum: map.mods, number: 0, name: map.mods, array: map.mods.split(''), rate: map.mods.includes('DT') ? 1.5 : 1 },
            createdAt: new Date(Date.UTC(2026, 8, 24, 13, 10 + index)).toISOString(),
        },
    };
});

function frame(stateName, play, paused = false) {
    return {
        state: { number: stateName === 'play' ? 2 : stateName === 'menu' ? 0 : 7, name: stateName },
        game: { paused, focused: true },
        beatmap: play ? play.beatmap : {},
        resultsScreen: stateName === 'resultScreen' && play ? play.results : {},
    };
}

/** 时间线：每把 = 若干 play 帧 + 若干结算帧；跑完后按 end 停在对应状态 */
function buildTimeline() {
    const timeline = [];
    const playFrames = Math.max(1, Math.round(scenario.stepMs / scenario.pollMs));
    const resultFrames = 5;

    for (const play of PLAYS) {
        for (let index = 0; index < playFrames; index += 1) timeline.push(frame('play', play));
        for (let index = 0; index < resultFrames; index += 1) timeline.push(frame('resultScreen', play, true));
    }

    const last = PLAYS[PLAYS.length - 1];
    for (let index = 0; index < 16; index += 1) {
        if (scenario.end === 'menu') timeline.push(frame('menu', last));
        else if (scenario.end === 'play') timeline.push(frame('play', last));
        else timeline.push(frame('resultScreen', last, true));   // 结算界面会一直挂着，正好验证去重
    }

    return timeline;
}

const STORAGE_KEY = 'hermes.sessionSummary.preview';

class FakeSocket {
    constructor() {
        this.timeline = buildTimeline();
        this.cursor = -1;
        this.timer = null;
    }

    api_v2(callback) {
        if (scenario.offline) {   // ?offline=1：模拟 tosu 没连上，用来看状态胶囊
            window.setTimeout(() => this.onConnectionChange?.(false), 20);
            return;
        }
        if (scenario.noFrames) {  // ?noframes=1：tosu 连上了但没数据（osu! 没开）
            window.setTimeout(() => this.onConnectionChange?.(true), 20);
            return;
        }
        window.setTimeout(() => this.onConnectionChange?.(true), 20);
        this.timer = window.setInterval(() => {
            // 时间线跑完后一直重复最后一帧（真实 tosu 也是每 150ms 推一次同样的数据）
            const index = Math.min(this.cursor + 1, this.timeline.length - 1);
            this.cursor += 1;
            callback(this.timeline[index]);
        }, scenario.pollMs);
    }

    commands(callback) {
        window.setTimeout(() => {
            callback({
                command: 'getSettings',
                message: {
                    visibility: scenario.visibility,
                    mainMetric: scenario.main,
                    labelText: scenario.label,
                    showStatsRow: true,
                    showBest: true,
                    showPlayTime: opts.has('playtime'),
                    showSpan: opts.has('span'),
                    showScore: opts.has('score'),
                    showMisses: opts.has('misses'),
                    showGrades: opts.has('grades'),
                    showAttempts: opts.has('attempts'),
                    showRecent: opts.has('recent'),
                    recentCount: scenario.recentCount,
                    showStatusBadge: opts.has('badge'),
                    backgroundOpacity: scenario.opacity,
                    fontSize: scenario.fontSize,
                    glow: scenario.glow,
                    accentColor: scenario.color,
                    recorderUrl: scenario.recorder,
                },
            });
        }, 30);
    }

    sendCommand() { }
    requestSettings() { }
}

window.localStorage.removeItem(STORAGE_KEY);   // 预览每次从零开始
const overlay = createOverlay({ socket: new FakeSocket(), storage: window.localStorage, storageKey: STORAGE_KEY });
overlay.start();
window.sessionSummary = overlay;

// ?playms=126000：直接把「累计打图时长」预置成某个值（查看分钟级的排版，不用真的推两分钟的帧）
if (params.get('playms')) {
    overlay.store.session.playMs = Math.max(0, Number(params.get('playms')) || 0);
    overlay.store.flush();
    overlay.render();
}

const caption = document.getElementById('preview-caption');
const setCaption = (text, isError = false) => {
    if (!caption) return;
    caption.textContent = text;
    caption.style.color = isError ? '#ff7777' : '#8b94a3';
};

window.addEventListener('error', (event) => setCaption(`JS ERROR: ${event.message} @${event.filename}:${event.lineno}`, true));
window.addEventListener('unhandledrejection', (event) => setCaption(`PROMISE ERROR: ${event.reason}`, true));

setCaption(
    `preview · plays=${scenario.plays} · end=${scenario.end} · main=${scenario.main}`
    + ` · opts=${[...opts].join('|') || '默认'} · visibility=${scenario.visibility}`,
);
