export const DEFAULT_SETTINGS = {
    labelText: '',
    mainMetric: 'TotalPP',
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

    resetOnOsuRestart: true,
    autoResetHours: 4,
    resetSession: false,

    fontSize: 34,
    textColor: '#ffffff',
    accentColor: '#ffffff',
    fontFamily: 'Roboto Mono, sans-serif',
    glow: 'Soft',
    backgroundOpacity: 0,

    visibility: 'Play+Results',
};

export const MAIN_METRICS = ['TotalPP', 'BestPP', 'Plays', 'AvgAcc', 'PlayTime'];
export const VISIBILITY_MODES = ['Play+Results', 'Always', 'Play only', 'Results only'];

const BOOLEAN_KEYS = [
    'showStatsRow', 'showBest', 'showPlayTime', 'showSpan', 'showScore',
    'showMisses', 'showGrades', 'showAttempts', 'showRecent', 'showStatusBadge',
    'resetOnOsuRestart', 'resetSession',
];
const NUMBER_KEYS = ['recentCount', 'autoResetHours', 'fontSize', 'backgroundOpacity'];

const GLOW_PRESETS = {
    off: '0 2px 6px rgba(0, 0, 0, 0.75)',
    soft: '0 0 10px rgba(255, 255, 255, 0.28), 0 2px 8px rgba(0, 0, 0, 0.65)',
    strong: '0 0 25px rgba(255, 255, 255, 0.9), 0 0 25px rgba(255, 255, 255, 0.6), 0 2px 6px rgba(0, 0, 0, 0.55)',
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

export function applyCssVariables(settings, styleTarget = (typeof document !== 'undefined' ? document.documentElement?.style : null)) {
    if (!styleTarget) return;
    styleTarget.setProperty('--ss-text', settings.textColor);
    styleTarget.setProperty('--ss-accent', settings.accentColor);
    styleTarget.setProperty('--ss-font', settings.fontFamily);
    styleTarget.setProperty('--ss-font-size', `${settings.fontSize}px`);
    styleTarget.setProperty('--ss-bg-opacity', String(settings.backgroundOpacity));
    styleTarget.setProperty('--ss-glow', GLOW_PRESETS[String(settings.glow).toLowerCase()] ?? GLOW_PRESETS.soft);
}
