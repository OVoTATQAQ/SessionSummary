/**
 * Session Summary —— 数值格式化（纯函数，方便预览页/控制台单测）
 * 数字分组统一走 en-US，和参考插件（AccuracyPP / Hit Count）的风格一致。
 */

export function toNumber(value, fallback = 0) {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
}

export const DASH = '--';

/** 1234567 → "1,234,567" */
export function formatScore(value) {
    return Math.round(toNumber(value)).toLocaleString('en-US');
}

/** 97.4213 → "97.42" */
export function formatAcc(value) {
    return toNumber(value).toFixed(2);
}

/** 18.44 → "18.4"；1000+ 不留小数；compact 时 100 以上不留小数（给列表那种窄列用） */
export function formatPp(value, { compact = false } = {}) {
    const number = toNumber(value);
    const abs = Math.abs(number);
    if (abs >= 1000) return number.toFixed(0);
    if (compact && abs >= 100) return number.toFixed(0);
    return number.toFixed(1);
}

/** 12.3 → "+12.3"；-3 → "-3.0"；0 → "0" */
export function signedPp(value, options) {
    const number = toNumber(value);
    if (number > 0) return `+${formatPp(number, options)}`;
    if (number < 0) return `-${formatPp(Math.abs(number), options)}`;
    return '0';
}

/** 毫秒 → 精确到秒："45s" / "2m 06s" / "1h 12m 34s" */
export function formatDuration(ms) {
    const total = Math.max(0, Math.round(toNumber(ms) / 1000));
    if (total < 60) return `${total}s`;

    const seconds = total % 60;
    const minutes = Math.floor(total / 60);
    if (minutes < 60) return `${minutes}m ${String(seconds).padStart(2, '0')}s`;

    const hours = Math.floor(minutes / 60);
    return `${hours}h ${String(minutes % 60).padStart(2, '0')}m ${String(seconds).padStart(2, '0')}s`;
}

/** 时间戳 → 本地钟点 "21:04" */
export function formatClock(timestamp) {
    const date = new Date(toNumber(timestamp));
    if (Number.isNaN(date.getTime())) return '--:--';
    return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

/** tosu 的 mods 对象 / 字符串 → "HDDT"、"NM" */
export function formatMods(mods) {
    if (!mods) return 'NM';
    if (typeof mods === 'string') return mods || 'NM';
    if (typeof mods.name === 'string' && mods.name) return mods.name;
    if (Array.isArray(mods.array) && mods.array.length > 0) return mods.array.join('');
    return 'NM';
}

/** 谱面标签："Artist - Title [Diff]" */
export function formatBeatmap(beatmap) {
    if (!beatmap) return '';
    const artist = String(beatmap.artist || beatmap.artistUnicode || '').trim();
    const title = String(beatmap.title || beatmap.titleUnicode || '').trim();
    const diff = String(beatmap.version || '').trim();
    const song = [artist, title].filter(Boolean).join(' - ');
    if (!song) return diff ? `[${diff}]` : '未知谱面';
    return diff ? `${song} [${diff}]` : song;
}

/** tosu 的 X / XH / SH → osu! 玩家习惯的 SS / SSH / SH */
export function normalizeGrade(grade) {
    const value = String(grade || '').trim().toUpperCase();
    if (value === 'X') return 'SS';
    if (value === 'XH') return 'SSH';
    return value;
}

export const GRADE_ORDER = ['SSH', 'SS', 'SH', 'S', 'A', 'B', 'C', 'D', 'F'];

/** { SS: 1, S: 4, A: 2 } → "SS×1 · S×4 · A×2"（未知等级按数量排在最后） */
export function formatGrades(counts) {
    const entries = Object.entries(counts || {}).filter(([, count]) => toNumber(count) > 0);
    if (entries.length === 0) return '';

    const known = GRADE_ORDER.map((grade) => [grade, counts?.[grade] ?? 0]).filter(([, count]) => count > 0);
    const unknown = entries
        .filter(([grade]) => !GRADE_ORDER.includes(grade))
        .sort((a, b) => b[1] - a[1]);

    return [...known, ...unknown].map(([grade, count]) => `${grade}×${count}`).join(' · ');
}

/** 生成的结果行：等级 + 准确率 + pp + 谱面（给最近游玩列表用） */
export function compactPlay(play) {
    return {
        grade: normalizeGrade(play?.grade) || '?',
        accuracy: `${formatAcc(play?.accuracy)}%`,
        pp: toNumber(play?.pp) > 0 ? signedPp(play.pp, { compact: true }) : '—',
        map: String(play?.map || '未知谱面'),
    };
}
