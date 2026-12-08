/**
 * settings.json ↔ js/settings.js 一致性检查（写完 counter 跑一次）
 *   node dev/check-settings.mjs            # 在 counter 目录里跑
 *
 * 检查项：
 *   1. settings.json 是合法 JSON、类型合法、uniqueID 只含字母数字（tosu 面板保存时会把非字母数字删掉）
 *   2. settings.json 的每个 uniqueID 在 DEFAULT_SETTINGS 里存在，且类型对得上
 *   3. DEFAULT_SETTINGS 的每个字段都在 settings.json 里出现过（否则面板里改不了，只能靠默认值）
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { DEFAULT_SETTINGS } from '../js/settings.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const settings = JSON.parse(readFileSync(path.join(here, '..', 'settings.json'), 'utf8'));

const VALID_TYPES = ['text', 'color', 'number', 'checkbox', 'button', 'options', 'commands', 'textarea', 'password', 'header'];

const problems = [];
const declared = new Map();

for (const item of settings) {
    if (!VALID_TYPES.includes(item.type)) problems.push(`未知类型 "${item.type}"（${item.uniqueID}）`);
    if (!/^[a-z0-9]+$/i.test(item.uniqueID)) problems.push(`uniqueID 含非字母数字："${item.uniqueID}"，tosu 面板保存时会被改掉`);
    if (item.type === 'options' && (!Array.isArray(item.options) || !item.options.includes(item.value))) {
        problems.push(`options 默认值不在选项里：${item.uniqueID} = ${JSON.stringify(item.value)}`);
    }
    if (item.type === 'checkbox' && typeof item.value !== 'boolean') problems.push(`checkbox 默认值不是布尔：${item.uniqueID}`);
    if (item.type === 'number' && !Number.isFinite(Number(item.value))) problems.push(`number 默认值不是数字：${item.uniqueID}`);
    declared.set(item.uniqueID, item);
}

for (const [key, fallback] of Object.entries(DEFAULT_SETTINGS)) {
    const item = declared.get(key);
    if (!item) {
        problems.push(`DEFAULT_SETTINGS 里的 ${key} 没有出现在 settings.json（面板里改不到）`);
        continue;
    }
    if (typeof fallback === 'boolean' && item.type !== 'checkbox') problems.push(`${key}：JS 是布尔，settings.json 是 ${item.type}`);
    if (typeof fallback === 'number' && item.type !== 'number') problems.push(`${key}：JS 是数字，settings.json 是 ${item.type}`);
    if (typeof fallback === 'string' && item.type === 'checkbox') problems.push(`${key}：JS 是字符串，settings.json 是 checkbox`);
    if (JSON.stringify(item.value) !== JSON.stringify(fallback)) {
        // 两边不一致最容易出现“面板里显示的值 ≠ 实际生效的值”
        problems.push(`默认值两边不一致：${key}（settings.json=${JSON.stringify(item.value)} / JS=${JSON.stringify(fallback)}）`);
    }
}

console.log(`settings.json 条目：${settings.length}（含 ${[...declared.values()].filter((i) => i.type === 'header').length} 个分组标题）`);
console.log(`可调字段：${[...declared.values()].filter((i) => i.type !== 'header').length} 个`);
if (problems.length === 0) {
    console.log('✅ 一致');
} else {
    console.log('⚠️ 发现问题：');
    for (const line of problems) console.log(' -', line);
    process.exitCode = 1;
}
