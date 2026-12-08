/**
 * Compliance checker for community/Session Summary by zmzzzz against tosuapp/counters RULES.md.
 * Run: node dev/check-community.mjs
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, copyFileSync, rmSync } from 'node:fs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const communityRoot = path.join(repoRoot, 'community');
const folderName = 'Session Summary by zmzzzz';
const overlayDir = path.join(communityRoot, folderName);

const ALLOWED_EXTENSIONS = new Set([
    '.html', '.js', '.css',
    '.png', '.svg', '.webp', '.jpg', '.jpeg', '.jfif', '.gif', '.apng', '.ico',
    '.woff2', '.woff', '.ttf', '.otf',
]);
const ALLOWED_SPECIAL_FILES = new Set(['metadata.txt', 'settings.json', 'readme.md', 'LICENSE']);
const VALID_SETTING_TYPES = ['text', 'color', 'number', 'checkbox', 'button', 'options', 'commands', 'textarea', 'password', 'header'];
const CJK_REGEX = /[㐀-鿿豈-﫿]/;

const problems = [];

function walkFiles(dir, base = dir) {
    const out = [];
    for (const entry of readdirSync(dir)) {
        const full = path.join(dir, entry);
        const st = statSync(full);
        if (st.isDirectory()) {
            out.push(...walkFiles(full, base));
        } else {
            out.push({ full, rel: path.relative(base, full).replace(/\\/g, '/') });
        }
    }
    return out;
}

const files = walkFiles(overlayDir);

// 1. Allowed file types and zero hidden/script/archive files
for (const { rel } of files) {
    const base = path.basename(rel);
    const ext = path.extname(rel).toLowerCase();
    if (!ALLOWED_SPECIAL_FILES.has(base) && !ALLOWED_EXTENSIONS.has(ext)) {
        problems.push(`Disallowed file in community package: ${rel}`);
    }
}

// 2. Folder naming & metadata.txt consistency
const metaPath = path.join(overlayDir, 'metadata.txt');
const metaLines = readFileSync(metaPath, 'utf8').split(/\r?\n/).filter(Boolean);
const meta = {};
for (const line of metaLines) {
    const idx = line.indexOf(':');
    if (idx > 0) meta[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
}
const expectedFolder = `${meta.Name} by ${meta.Author}`;
if (folderName !== expectedFolder) {
    problems.push(`Folder name "${folderName}" does not match metadata "${expectedFolder}"`);
}
for (const field of ['Usecase', 'Name', 'Version', 'Author', 'CompatibleWith', 'Resolution', 'authorLinks', 'Notes']) {
    if (!meta[field]) problems.push(`metadata.txt missing field: ${field}`);
}

// 3. Text audits: English-only, no ../ traversal, no external CDNs, no local recorder port 8788
const textFiles = files.filter(({ rel }) => {
    const ext = path.extname(rel).toLowerCase();
    return ['.html', '.js', '.css', '.json', '.txt', '.md'].includes(ext) || path.basename(rel) === 'LICENSE';
});
for (const { full, rel } of textFiles) {
    const content = readFileSync(full, 'utf8');
    if (CJK_REGEX.test(content)) {
        problems.push(`Non-English (CJK) text found in ${rel}`);
    }
    if (content.includes('8788') || /recorder/i.test(content)) {
        problems.push(`Local recorder reference found in ${rel}`);
    }
    if (['.html', '.js', '.css'].includes(path.extname(rel).toLowerCase())) {
        if (/\.\.\//.test(content)) {
            problems.push(`Parent path traversal "../" found in ${rel}`);
        }
        if (/https?:\/\//i.test(content)) {
            problems.push(`External HTTP(S) URL found in ${rel}`);
        }
    }
}

// 4. Font parity between main.css @font-face and fonts/ directory
const css = readFileSync(path.join(overlayDir, 'main.css'), 'utf8');
const referencedFonts = new Set();
for (const match of css.matchAll(/url\(['"]?\.\/(fonts\/[^'")]+)['"]?\)/g)) {
    referencedFonts.add(match[1]);
}
const actualFonts = new Set(files.filter(({ rel }) => rel.startsWith('fonts/')).map(({ rel }) => rel));
for (const ref of referencedFonts) {
    if (!actualFonts.has(ref)) problems.push(`Missing font referenced in main.css: ${ref}`);
}
for (const font of actualFonts) {
    if (!referencedFonts.has(font)) problems.push(`Unused bundled font (bloat): ${font}`);
}

// 5. settings.json <-> js/settings.js exact consistency
const settingsJson = JSON.parse(readFileSync(path.join(overlayDir, 'settings.json'), 'utf8'));
const { DEFAULT_SETTINGS } = await import(pathToFileURL(path.join(overlayDir, 'js', 'settings.js')).href);
const declared = new Map();

for (const item of settingsJson) {
    if (!VALID_SETTING_TYPES.includes(item.type)) problems.push(`Invalid setting type "${item.type}" (${item.uniqueID})`);
    if (!/^[a-z0-9]+$/i.test(item.uniqueID)) problems.push(`Non-alphanumeric uniqueID "${item.uniqueID}"`);
    if (item.type === 'options' && (!Array.isArray(item.options) || !item.options.includes(item.value))) {
        problems.push(`Invalid options default: ${item.uniqueID}=${JSON.stringify(item.value)}`);
    }
    if (item.type === 'checkbox' && typeof item.value !== 'boolean') problems.push(`Non-boolean checkbox default: ${item.uniqueID}`);
    if (item.type === 'number' && !Number.isFinite(Number(item.value))) problems.push(`Non-numeric number default: ${item.uniqueID}`);
    declared.set(item.uniqueID, item);
}
for (const [key, fallback] of Object.entries(DEFAULT_SETTINGS)) {
    const item = declared.get(key);
    if (!item) {
        problems.push(`DEFAULT_SETTINGS.${key} missing in settings.json`);
        continue;
    }
    if (JSON.stringify(item.value) !== JSON.stringify(fallback)) {
        problems.push(`Default mismatch for ${key}: settings.json=${JSON.stringify(item.value)} vs js=${JSON.stringify(fallback)}`);
    }
}
for (const [key, item] of declared.entries()) {
    if (item.type !== 'header' && !(key in DEFAULT_SETTINGS)) {
        problems.push(`settings.json field "${key}" missing in DEFAULT_SETTINGS`);
    }
}

// 6. ESM syntax check on every .js file
const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'ss-community-check-'));
try {
    for (const { full, rel } of files.filter(({ rel }) => rel.endsWith('.js'))) {
        const tmpFile = path.join(tmpDir, rel.replace(/\//g, '__') + '.mjs');
        copyFileSync(full, tmpFile);
        try {
            execFileSync(process.execPath, ['--check', tmpFile], { stdio: 'pipe' });
        } catch (error) {
            problems.push(`JS syntax error in ${rel}: ${error.stderr?.toString() || error.message}`);
        }
    }
} finally {
    rmSync(tmpDir, { recursive: true, force: true });
}

console.log(`Community package: ${folderName}`);
console.log(`Files: ${files.length} (fonts: ${actualFonts.size}, settings fields: ${Object.keys(DEFAULT_SETTINGS).length})`);
if (problems.length === 0) {
    console.log('OK: all community compliance checks passed');
} else {
    console.error('FAILED community compliance checks:');
    for (const problem of problems) console.error(' -', problem);
    process.exitCode = 1;
}
