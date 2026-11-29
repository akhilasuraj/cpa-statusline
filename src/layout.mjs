// ccstatusline settings handling: filling {{cpa:*}} placeholders at render time, and
// converting a user's existing layout into a CPA-aware one during `setup`.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const PLACEHOLDERS = ['account', 'overage', 'pool', 'accounts'];
export const placeholder = name => `{{cpa:${name}}}`;
const placeholderPattern = () => /\{\{cpa:([a-z]+)\}\}/g;

/** A ccstatusline Custom Text widget showing one placeholder. */
function placeholderWidget(id, name, color) {
    return { id, type: 'custom-text', customText: placeholder(name), color };
}

/** Widgets that cannot work behind CPA, mapped to the placeholder that replaces them. */
const REPLACED_WIDGETS = {
    'claude-account-email': { placeholder: 'account', color: 'blue' },
    'extra-usage-remaining': { placeholder: 'overage', color: 'green' },
    'extra-usage-used': { placeholder: 'overage', color: 'green' },
    'extra-usage-limit': { placeholder: 'overage', color: 'green' },
    'extra-usage-utilization': { placeholder: 'overage', color: 'green' },
    'extra-usage-today': { placeholder: 'overage', color: 'green' },
    'extra-usage-daily-budget': { placeholder: 'overage', color: 'green' }
};

const isSeparator = item => item?.type === 'separator' || item?.type === 'flex-separator';

function placeholdersIn(item) {
    if (item?.type !== 'custom-text' || typeof item.customText !== 'string') return [];
    return [...item.customText.matchAll(placeholderPattern())].map(m => m[1]);
}

/**
 * Rebuild every line of a layout. `visit(item)` returns the item to keep (possibly
 * replaced) or null to drop it. A dropped widget takes the separator before it along,
 * unless it was merged into the next widget (then that separator now belongs to the
 * next one); a widget merged into a dropped one stops merging. Leading, trailing and
 * doubled separators and empty lines are removed.
 */
function rewriteLines(settings, visit) {
    const copy = structuredClone(settings);
    copy.lines = (copy.lines || []).map((line) => {
        const out = [];
        for (const item of line) {
            const kept = visit(item);
            if (kept) { out.push(kept); continue; }
            if (!item.merge && isSeparator(out.at(-1))) out.pop();
            const prev = out.at(-1);
            if (prev?.merge && !isSeparator(prev)) out[out.length - 1] = { ...prev, merge: false };
        }
        while (isSeparator(out[0])) out.shift();
        while (isSeparator(out.at(-1))) out.pop();
        return out.filter((item, i) => !(isSeparator(item) && isSeparator(out[i - 1])));
    }).filter(line => line.length > 0);
    return copy;
}

/**
 * Replace {{cpa:*}} in custom-text widgets. A widget whose placeholders are all empty is
 * dropped, even if it has text around them (e.g. "Acct: {{cpa:account}}").
 */
export function materializeSettings(settings, values) {
    const copy = rewriteLines(settings, (item) => {
        const keys = placeholdersIn(item);
        if (keys.length === 0) return item;
        if (keys.every(key => !values[key])) return null;
        return { ...item, customText: item.customText.replace(placeholderPattern(), (_, key) => values[key] ?? '').trim() };
    });
    if (copy.lines.length === 0) copy.lines = [[]];
    return copy;
}

/**
 * Write the materialized settings to `dir` under a content-hashed name (so ccstatusline
 * sees a stable file while values don't change) and prune old ones. Returns the path.
 */
export function writeMaterializedSettings(dir, settings, values) {
    const json = JSON.stringify(materializeSettings(settings, values), null, 2);
    const file = path.join(dir, `ccstatusline-${crypto.createHash('sha1').update(json).digest('hex').slice(0, 12)}.json`);
    if (fs.existsSync(file)) {
        fs.utimesSync(file, new Date(), new Date());
        return file;
    }
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, json);
    try {
        const cutoff = Date.now() - 10 * 60 * 1000;
        for (const f of fs.readdirSync(dir)) {
            const full = path.join(dir, f);
            if (/^ccstatusline-[0-9a-f]+\.json$/.test(f) && full !== file && fs.statSync(full).mtimeMs < cutoff) fs.rmSync(full, { force: true });
        }
    } catch { /* pruning is best effort */ }
    return file;
}

const DEFAULT_LAYOUT = JSON.parse(fs.readFileSync(new URL('./default-layout.json', import.meta.url), 'utf8'));

/**
 * The layout for people without an existing ccstatusline config: a complete ccstatusline
 * settings file (widgets plus display settings), kept in default-layout.json.
 */
export function defaultLayout() {
    return structuredClone(DEFAULT_LAYOUT);
}

/**
 * Turn an existing ccstatusline layout into a CPA-aware one: widgets that need Claude OAuth
 * credentials become placeholders (each placeholder at most once), and a pool line is added.
 * Returns { settings, changes } where changes describes what happened.
 */
export function convertLayout(settings, { pool = true } = {}) {
    const changes = [];
    const used = new Set((settings.lines || []).flat().flatMap(placeholdersIn));
    const copy = rewriteLines(settings, (item) => {
        const swap = REPLACED_WIDGETS[item.type];
        if (!swap) return item;
        if (used.has(swap.placeholder)) {
            changes.push(`removed ${item.type} (already shown by ${placeholder(swap.placeholder)})`);
            return null;
        }
        used.add(swap.placeholder);
        changes.push(`${item.type} → ${placeholder(swap.placeholder)}`);
        return { ...item, ...placeholderWidget(item.id, swap.placeholder, item.color || swap.color) };
    });
    if (pool && !used.has('pool')) {
        copy.lines.push([placeholderWidget('cpa-pool', 'pool', 'brightBlack')]);
        changes.push(`added pool line ${placeholder('pool')}`);
    }
    return { settings: copy, changes };
}

export function hasPoolLine(settings) {
    return (settings.lines || []).flat().some(item => placeholdersIn(item).includes('pool'));
}
