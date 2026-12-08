/**
 * 设置：默认值 + tosu Settings API 回包合并 + 写进 CSS 变量。
 *
 * settings.json（counter 目录）是给 tosu 面板用的“表单定义”，
 * 这里 DEFAULT_SETTINGS 是 counter 侧的兜底默认值 —— 两边字段名（uniqueID）必须一致，
 * 改默认值时记得同时改 settings.json 里的 value，否则会出现“面板显示 A、实际生效 B”。
 */

export const DEFAULT_SETTINGS = {
    // ---- 显示内容 ----
    labelText: '',
    mainMetric: 'TotalPP',      // TotalPP | BestPP | Plays | AvgAcc | PlayTime
    showStatsRow: true,
    showBest: true,
    showPlayTime: false,
    showSpan: false,
    showScore: false,
    showMisses: false,
    showGrades: false,
    showAttempts: false,
    showRecent: false,
    recentCount: 5,
    showStatusBadge: false,

    // ---- 统计口径 ----
    autoResetHours: 0,          // 0 = 不分节（一直累计到手动重置）
    resetOnOsuRestart: true,    // osu! 重开 → 自动重新统计
    resetSession: false,        // 勾选即清空（重置后请取消勾选）
    recorderUrl: 'http://127.0.0.1:8788',   // 本机记录服务（tools/session-recorder.py），留空 = 不落盘

    // ---- 外观 ----
    fontSize: 34,
    textColor: '#ffffff',
    accentColor: '#ffffff',
    fontFamily: 'Roboto Mono, Montserrat, sans-serif',
    glow: 'Soft',
    backgroundOpacity: 0,

    // ---- 行为 ----
    visibility: 'Play+Results', // Play+Results | Always | Play only | Results only
};

export const MAIN_METRICS = ['TotalPP', 'BestPP', 'Plays', 'AvgAcc', 'PlayTime'];
export const VISIBILITY_MODES = ['Play+Results', 'Always', 'Play only', 'Results only'];

const BOOLEAN_KEYS = [
    'showStatsRow', 'showBest', 'showPlayTime', 'showSpan', 'showScore',
    'showMisses', 'showGrades', 'showAttempts', 'showRecent', 'showStatusBadge',
    'resetOnOsuRestart', 'resetSession',
];
const NUMBER_KEYS = ['recentCount', 'autoResetHours', 'fontSize', 'backgroundOpacity'];

/** 泛光预设：Off 最简 / Soft 默认 / Strong 同参考插件 AccuracyPP */
const GLOW_PRESETS = {
    off: '0 2px 6px rgba(0, 0, 0, .75)',
    soft: '0 0 10px rgba(255, 255, 255, .28), 0 2px 8px rgba(0, 0, 0, .65)',
    strong: '0 0 25px rgba(255, 255, 255, .9), 0 0 25px rgba(255, 255, 255, .6), 0 2px 6px rgba(0, 0, 0, .55)',
};

export const clamp = (value, min, max) => Math.min(Math.max(value, min), max);

function coerce(key, value, fallback) {
    if (BOOLEAN_KEYS.includes(key)) {
        if (typeof value === 'string') return value.toLowerCase() === 'true';
        return Boolean(value);
    }
    if (NUMBER_KEYS.includes(key)) {
        const number = Number(value);
        return Number.isFinite(number) ? number : fallback;
    }
    if (value === null || value === undefined) return fallback;
    return String(value);
}

/** 合并 tosu 传来的设置值与默认值（未知字段忽略，缺失字段补默认） */
export function normalizeSettings(raw) {
    const settings = { ...DEFAULT_SETTINGS };
    if (!raw || typeof raw !== 'object') return settings;

    for (const [key, value] of Object.entries(raw)) {
        if (!(key in DEFAULT_SETTINGS)) continue;
        settings[key] = coerce(key, value, DEFAULT_SETTINGS[key]);
    }

    if (!MAIN_METRICS.includes(settings.mainMetric)) settings.mainMetric = DEFAULT_SETTINGS.mainMetric;
    if (!VISIBILITY_MODES.includes(settings.visibility)) settings.visibility = DEFAULT_SETTINGS.visibility;

    settings.recentCount = clamp(Math.round(settings.recentCount), 1, 10);
    settings.autoResetHours = clamp(settings.autoResetHours, 0, 72);
    settings.fontSize = clamp(settings.fontSize, 8, 120);
    settings.backgroundOpacity = clamp(settings.backgroundOpacity, 0, 1);

    return settings;
}

/** 把外观类设置写进 CSS 变量（main.css 里用 --ss-* 读） */
export function applyCssVariables(settings, styleTarget = document.documentElement.style) {
    styleTarget.setProperty('--ss-text', settings.textColor);
    styleTarget.setProperty('--ss-accent', settings.accentColor);
    styleTarget.setProperty('--ss-font', settings.fontFamily);
    styleTarget.setProperty('--ss-font-size', `${settings.fontSize}px`);
    styleTarget.setProperty('--ss-bg-opacity', String(settings.backgroundOpacity));
    styleTarget.setProperty('--ss-glow', GLOW_PRESETS[String(settings.glow).toLowerCase()] ?? GLOW_PRESETS.soft);
}
