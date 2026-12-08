export const DASH = '--';
export const UNKNOWN_MAP = 'Unknown Beatmap';
export const GRADE_ORDER = ['SSH', 'SS', 'SH', 'S', 'A', 'B', 'C', 'D', 'F'];

export function toNumber(value, fallback = 0) {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
}

export function formatScore(value) {
    return Math.round(toNumber(value)).toLocaleString('en-US');
}

export function formatAcc(value) {
    return toNumber(value).toFixed(2);
}

export function formatPp(value, { compact = false } = {}) {
    const number = toNumber(value);
    const abs = Math.abs(number);
    if (abs >= 1000) return number.toFixed(0);
    if (compact && abs >= 100) return number.toFixed(0);
    return number.toFixed(1);
}

export function signedPp(value, options) {
    const number = toNumber(value);
    if (number > 0) return `+${formatPp(number, options)}`;
    if (number < 0) return `-${formatPp(Math.abs(number), options)}`;
    return '0';
}

export function formatDuration(ms) {
    const total = Math.max(0, Math.round(toNumber(ms) / 1000));
    if (total < 60) return `${total}s`;

    const seconds = total % 60;
    const minutes = Math.floor(total / 60);
    if (minutes < 60) return `${minutes}m ${String(seconds).padStart(2, '0')}s`;

    const hours = Math.floor(minutes / 60);
    return `${hours}h ${String(minutes % 60).padStart(2, '0')}m ${String(seconds).padStart(2, '0')}s`;
}

export function formatClock(timestamp) {
    const date = new Date(toNumber(timestamp));
    if (Number.isNaN(date.getTime())) return '--:--';
    return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

export function formatMods(mods) {
    if (!mods) return 'NM';
    if (typeof mods === 'string') return mods || 'NM';
    if (typeof mods.name === 'string' && mods.name) return mods.name;
    if (Array.isArray(mods.array) && mods.array.length > 0) return mods.array.join('');
    return 'NM';
}

export function formatBeatmap(beatmap) {
    if (!beatmap) return '';
    const artist = String(beatmap.artist || '').trim();
    const title = String(beatmap.title || '').trim();
    const diff = String(beatmap.version || '').trim();
    const song = [artist, title].filter(Boolean).join(' - ');
    if (!song) return diff ? `[${diff}]` : UNKNOWN_MAP;
    return diff ? `${song} [${diff}]` : song;
}

export function normalizeGrade(grade) {
    const value = String(grade || '').trim().toUpperCase();
    if (value === 'X') return 'SS';
    if (value === 'XH') return 'SSH';
    return value;
}

export function formatGrades(counts) {
    const entries = Object.entries(counts || {}).filter(([, count]) => toNumber(count) > 0);
    if (entries.length === 0) return '';

    const known = GRADE_ORDER.map((grade) => [grade, counts?.[grade] ?? 0]).filter(([, count]) => count > 0);
    const unknown = entries
        .filter(([grade]) => !GRADE_ORDER.includes(grade))
        .sort((a, b) => b[1] - a[1]);

    return [...known, ...unknown].map(([grade, count]) => `${grade}×${count}`).join(' · ');
}

export function compactPlay(play) {
    return {
        grade: normalizeGrade(play?.grade) || '?',
        accuracy: `${formatAcc(play?.accuracy)}%`,
        pp: toNumber(play?.pp) > 0 ? signedPp(play.pp, { compact: true }) : '—',
        map: String(play?.map || UNKNOWN_MAP),
    };
}
