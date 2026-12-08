import { toNumber, formatBeatmap, formatMods, normalizeGrade, UNKNOWN_MAP } from './format.js';

const STRING_FIELDS = ['map', 'artist', 'title', 'diff', 'mode', 'mods', 'grade', 'playerName', 'createdAt', 'checksum'];
const NUMBER_FIELDS = ['scoreId', 'score', 'accuracy', 'pp', 'maxCombo', 'misses'];
const IMMUTABLE_STRING_FIELDS = new Set(['createdAt', 'checksum']);

function modeName(results, beatmap) {
    return String(results?.mode?.name || beatmap?.mode?.name || '');
}

/**
 * Computes tiered play identity for deduplication:
 * 1. strong: positive scoreId (never merges distinct known scoreIds)
 * 2. relink: checksum + createdAt + player + mode + mods (links late-arriving scoreId)
 * 3. fallback: includes score, accuracy, and maxCombo when scoreId/createdAt are absent
 */
export function playIdentity(results = {}, beatmap = {}) {
    const scoreId = toNumber(results?.scoreId);
    const checksum = String(beatmap?.checksum || '');
    const createdAt = String(results?.createdAt || '');
    const player = String(results?.playerName || '');
    const mode = modeName(results, beatmap);
    const mods = formatMods(results?.mods);
    const score = toNumber(results?.score);
    const accuracy = toNumber(results?.accuracy);
    const maxCombo = toNumber(results?.maxCombo);

    const strong = scoreId > 0 ? `id:${scoreId}` : '';
    const relink = ['r', checksum, createdAt, player, mode, mods].join('|');
    const fallback = ['k', checksum, String(score), accuracy.toFixed(6), String(maxCombo), createdAt, player, mode, mods].join('|');

    return { scoreId, checksum, createdAt, player, mode, mods, score, accuracy, maxCombo, strong, relink, fallback, key: strong || fallback };
}

export function identityFromPlay(play = {}) {
    return playIdentity(
        {
            scoreId: play.scoreId,
            score: play.score,
            accuracy: play.accuracy,
            maxCombo: play.maxCombo,
            createdAt: play.createdAt,
            playerName: play.playerName,
            mods: play.mods,
            mode: { name: play.mode },
        },
        { checksum: play.checksum, mode: { name: play.mode } },
    );
}

export function samePlayIdentity(a, b) {
    const idA = toNumber(a?.scoreId);
    const idB = toNumber(b?.scoreId);
    if (idA > 0 && idB > 0) return idA === idB;
    const identityA = identityFromPlay(a);
    const identityB = identityFromPlay(b);
    return identityA.fallback === identityB.fallback
        || Boolean(identityA.checksum && identityA.createdAt && identityA.relink === identityB.relink);
}

export function normalizePlay(raw = {}) {
    const play = { ...raw };
    play.at = toNumber(play.at);
    play.updatedAt = toNumber(play.updatedAt);
    play.scoreId = toNumber(play.scoreId);
    play.checksum = String(play.checksum || '');

    for (const field of ['score', 'accuracy', 'maxCombo', 'misses', 'pp']) {
        play[field] = toNumber(play[field]);
    }
    for (const field of ['map', 'artist', 'title', 'diff', 'mode', 'mods', 'grade', 'playerName', 'createdAt']) {
        play[field] = String(play[field] ?? '');
    }

    play.key = String(play.key || '') || identityFromPlay(play).key;
    return play;
}

/**
 * Merges late-arriving fields (such as PP or scoreId) into an existing play
 * without overwriting populated fields with empty or zero values.
 */
export function mergePlayFields(target, incoming) {
    if (!target || !incoming) return false;
    let changed = false;
    const newer = toNumber(incoming.updatedAt) > toNumber(target.updatedAt);

    for (const field of STRING_FIELDS) {
        const value = incoming[field];
        if (value === undefined || value === null) continue;
        const text = String(value);
        if (
            text !== ''
            && text !== '?'
            && text !== UNKNOWN_MAP
            && text !== target[field]
            && (!target[field] || (newer && !IMMUTABLE_STRING_FIELDS.has(field)))
        ) {
            target[field] = text;
            changed = true;
        }
    }

    for (const field of NUMBER_FIELDS) {
        const value = toNumber(incoming[field]);
        if (
            value !== 0
            && value !== toNumber(target[field])
            && (toNumber(target[field]) === 0 || (newer && field !== 'scoreId'))
        ) {
            target[field] = value;
            changed = true;
        }
    }

    if (toNumber(target.scoreId) > 0 && !String(target.key || '').startsWith('id:')) {
        target.key = `id:${toNumber(target.scoreId)}`;
        changed = true;
    }
    if (changed && newer) target.updatedAt = toNumber(incoming.updatedAt);
    return changed;
}

export function fieldsFromResults(identity, results = {}, beatmap = {}) {
    return {
        scoreId: identity.scoreId,
        checksum: identity.checksum,
        key: identity.key,
        map: formatBeatmap(beatmap),
        artist: String(beatmap?.artist || ''),
        title: String(beatmap?.title || ''),
        diff: String(beatmap?.version || ''),
        mode: identity.mode,
        mods: formatMods(results?.mods),
        grade: normalizeGrade(results?.rank),
        score: toNumber(results?.score),
        accuracy: toNumber(results?.accuracy),
        pp: toNumber(results?.pp?.current),
        maxCombo: toNumber(results?.maxCombo),
        misses: toNumber(results?.hits?.['0']),
        playerName: String(results?.playerName || ''),
        createdAt: String(results?.createdAt || ''),
    };
}

/** Sorts and merges overlapping active play-time intervals ([startMs, endMs]). */
export function compressIntervals(list) {
    const sorted = [...(Array.isArray(list) ? list : [])]
        .filter((item) => Array.isArray(item) && item.length >= 2 && toNumber(item[1]) > toNumber(item[0]))
        .map((item) => [toNumber(item[0]), toNumber(item[1])])
        .sort((a, b) => a[0] - b[0]);

    const merged = [];
    for (const [start, end] of sorted) {
        const last = merged[merged.length - 1];
        if (last && start <= last[1]) {
            if (end > last[1]) last[1] = end;
        } else {
            merged.push([start, end]);
        }
    }
    return merged;
}

export function normalizeAttemptEvents(raw) {
    const list = [];
    for (const item of Array.isArray(raw) ? raw : []) {
        if (!item || typeof item !== 'object') continue;
        list.push({ at: toNumber(item.at), checksum: String(item.checksum || '') });
    }
    return list;
}
