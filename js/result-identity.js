/**
 * Session Summary —— 成绩身份（纯函数，供 SessionStore 去重/补全/持久化合并复用）
 *
 * 身份分层：
 *   1. 已知 scoreId（>0）：强身份 `id:<scoreId>`，不同 scoreId 永不误合并。
 *   2. 关联身份 relink = checksum + createdAt + player + mode + mods：
 *      scoreId 晚到的同一把成绩靠它关联到已有条目。
 *   3. 兜底身份 fallback = checksum + score + ACC + maxCombo + createdAt + player + mode + mods：
 *      scoreId / createdAt 都缺时用，至少含 checksum+score+ACC+combo+player+mods，
 *      且 checksum 参与 → 同分同 ACC 的跨谱面短图不会被抑制。
 *
 * legacy v1 key 形如 `k|checksum|score|acc|maxcombo|createdAt`，可从中迁移 checksum。
 */

import { toNumber, formatBeatmap, formatMods, normalizeGrade } from './format.js';

/** 从 v1 的 `k|checksum|...` key 里取出 checksum（取不到返回 ''） */
export function checksumFromLegacyKey(key) {
    const text = String(key || '');
    if (!text.startsWith('k|')) return '';
    const parts = text.split('|');
    const checksum = String(parts[1] || '').trim();
    if (!checksum || checksum === '?') return '';
    return checksum;
}

function modeName(results, beatmap) {
    return String(results?.mode?.name || beatmap?.mode?.name || '');
}

/** 由 tosu v2 的 resultsScreen + beatmap 计算身份 */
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

/** 由一条已存成绩重新计算身份（字段已归一为标量） */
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

/** 两条已存成绩是否同一把：都知 scoreId 就用 scoreId，否则用兜底身份 */
export function samePlayIdentity(a, b) {
    const idA = toNumber(a?.scoreId);
    const idB = toNumber(b?.scoreId);
    if (idA > 0 && idB > 0) return idA === idB;
    const identityA = identityFromPlay(a), identityB = identityFromPlay(b);
    return identityA.fallback === identityB.fallback
        || Boolean(identityA.checksum && identityA.createdAt && identityA.relink === identityB.relink);
}

/** 把任意来源（历史缓存 / 服务 record / 新结果）的成绩对象归一成稳定的持久形状 */
export function normalizePlay(raw = {}) {
    const play = { ...raw };
    play.at = toNumber(play.at);
    play.scoreId = toNumber(play.scoreId);

    const rawChecksum = String(play.checksum || '');
    play.checksum = rawChecksum || checksumFromLegacyKey(play.key);
    play.runId = String(play.runId || '');

    for (const field of ['score', 'accuracy', 'maxCombo', 'misses', 'stars', 'pp', 'fcPp']) {
        play[field] = toNumber(play[field]);
    }
    for (const field of ['map', 'artist', 'title', 'diff', 'mode', 'mods', 'grade', 'playerName', 'createdAt']) {
        play[field] = String(play[field] ?? '');
    }

    play.key = String(play.key || '') || identityFromPlay(play).key;
    return play;
}

const STRING_FIELDS = ['map', 'artist', 'title', 'diff', 'mode', 'mods', 'grade', 'playerName', 'createdAt', 'checksum', 'runId'];
const NUMBER_FIELDS = ['scoreId', 'stars', 'score', 'accuracy', 'pp', 'fcPp', 'maxCombo', 'misses'];

/**
 * 用 incoming 补全 target 的空白字段（只填空，不覆盖非空为零，不动 at）。
 * 返回是否发生变化 —— 供 push 判断要不要触发同步。
 */
export function mergePlayFields(target, incoming) {
    if (!target || !incoming) return false;
    let changed = false;
    const newer = toNumber(incoming.updatedAt) > toNumber(target.updatedAt);
    const immutable = new Set(['createdAt', 'checksum', 'runId']);

    for (const field of STRING_FIELDS) {
        const value = incoming[field];
        if (value === undefined || value === null) continue;
        const text = String(value);
        if (text !== '' && text !== '?' && text !== '未知谱面' && text !== target[field]
            && (!target[field] || (newer && !immutable.has(field)))) { target[field] = text; changed = true; }
    }

    for (const field of NUMBER_FIELDS) {
        const value = toNumber(incoming[field]);
        if (value !== 0 && value !== toNumber(target[field])
            && (toNumber(target[field]) === 0 || (newer && field !== 'scoreId'))) { target[field] = value; changed = true; }
    }

    // scoreId 补上后把 key 归一成 id: 形式（不刷新 at / updatedAt，避免无尽修改）
    if (toNumber(target.scoreId) > 0 && !String(target.key || '').startsWith('id:')) {
        target.key = `id:${toNumber(target.scoreId)}`;
        changed = true;
    }
    if (changed && newer) target.updatedAt = toNumber(incoming.updatedAt);
    return changed;
}

/** 由 tosu 结果帧生成可写入成绩的字段集合 */
export function fieldsFromResults(identity, results = {}, beatmap = {}) {
    return {
        scoreId: identity.scoreId,
        checksum: identity.checksum,
        key: identity.key,
        map: formatBeatmap(beatmap),
        artist: String(beatmap?.artist || beatmap?.artistUnicode || ''),
        title: String(beatmap?.title || beatmap?.titleUnicode || ''),
        diff: String(beatmap?.version || ''),
        mode: identity.mode,
        stars: toNumber(beatmap?.stats?.stars?.total),
        mods: formatMods(results?.mods),
        grade: normalizeGrade(results?.rank),
        score: toNumber(results?.score),
        accuracy: toNumber(results?.accuracy),
        pp: toNumber(results?.pp?.current),
        fcPp: toNumber(results?.pp?.fc),
        maxCombo: toNumber(results?.maxCombo),
        misses: toNumber(results?.hits?.['0']),
        playerName: String(results?.playerName || ''),
        createdAt: String(results?.createdAt || ''),
    };
}

/** 归一并压缩连续区间（[start,end,runId]，按 start 升序） */
export function compressIntervals(list) {
    const sorted = [...(Array.isArray(list) ? list : [])]
        .filter((item) => Array.isArray(item) && item.length >= 2 && toNumber(item[1]) > toNumber(item[0]))
        .map((item) => [toNumber(item[0]), toNumber(item[1]), String(item[2] || '')])
        .sort((a, b) => a[0] - b[0]);

    const out = [];
    const lastByRun = new Map();
    for (const row of sorted) {
        const [start, end, runId] = row;
        const last = lastByRun.get(runId);
        if (last && start <= last[1]) {
            if (end > last[1]) last[1] = end;
        } else {
            out.push(row);
            lastByRun.set(runId, row);
        }
    }
    return out;
}

export function normalizeIntervals(raw) {
    return compressIntervals(raw);
}

export function normalizeAttemptEvents(raw) {
    const list = [];
    for (const item of Array.isArray(raw) ? raw : []) {
        if (!item || typeof item !== 'object') continue;
        list.push({ at: toNumber(item.at), checksum: String(item.checksum || ''), runId: String(item.runId || '') });
    }
    return list;
}
