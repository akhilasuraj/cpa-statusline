// ccstatusline settings handling: filling {{cpa:*}} placeholders at render time, and
// converting a user's existing layout into a CPA-aware one during `setup`.

const PLACEHOLDER = /\{\{cpa:([a-z]+)\}\}/g;

/** Widgets that cannot work behind CPA, mapped to the placeholder that replaces them. */
export const REPLACED_WIDGETS = {
    'claude-account-email': { placeholder: 'account', color: 'blue' },
    'extra-usage-remaining': { placeholder: 'overage', color: 'green' },
    'extra-usage-used': { placeholder: 'overage', color: 'green' },
    'extra-usage-limit': { placeholder: 'overage', color: 'green' },
    'extra-usage-utilization': { placeholder: 'overage', color: 'green' },
    'extra-usage-today': { placeholder: 'overage', color: 'green' },
    'extra-usage-daily-budget': { placeholder: 'overage', color: 'green' }
};

function trimSeparators(line) {
    const out = line.slice();
    while (out.length && out[0].type === 'separator') out.shift();
    while (out.length && out[out.length - 1].type === 'separator') out.pop();
    // collapse runs of separators left behind by removed widgets
    return out.filter((item, i) => !(item.type === 'separator' && out[i - 1]?.type === 'separator'));
}

function hasPlaceholder(item) {
    return item.type === 'custom-text' && typeof item.customText === 'string' && item.customText.includes('{{cpa:');
}

/** Replace {{cpa:*}} in custom-text widgets; drop widgets that end up empty (and their separator). */
export function materializeSettings(settings, values) {
    const copy = structuredClone(settings);
    copy.lines = (copy.lines || []).map((line) => {
        const out = [];
        for (const item of line) {
            if (!hasPlaceholder(item)) { out.push(item); continue; }
            const text = item.customText.replace(PLACEHOLDER, (_, key) => values[key] ?? '').trim();
            if (!text) {
                if (out.length && out[out.length - 1].type === 'separator') out.pop();
                continue;
            }
            out.push({ ...item, customText: text });
        }
        return trimSeparators(out);
    }).filter(line => line.length > 0);
    if (copy.lines.length === 0) copy.lines = [[]];
    return copy;
}

/** A sensible layout for people without an existing ccstatusline config. */
export function defaultLayout() {
    let n = 0;
    const id = () => `cpa-${++n}`;
    const sep = () => ({ id: id(), type: 'separator' });
    return {
        version: 4,
        lines: [
            [{ id: id(), type: 'model', color: 'magenta' }, sep(),
                { id: id(), type: 'thinking-effort', color: 'white' }, sep(),
                { id: id(), type: 'context-bar', color: 'brightBlack' }],
            [{ id: id(), type: 'current-working-dir', color: 'brightGreen' }, sep(),
                { id: id(), type: 'git-branch', color: 'cyan' }, sep(),
                { id: id(), type: 'custom-text', customText: '{{cpa:account}}', color: 'blue' }, sep(),
                { id: id(), type: 'custom-text', customText: '{{cpa:overage}}', color: 'green' }],
            [{ id: id(), type: 'reset-timer', color: 'brightCyan' }, sep(),
                { id: id(), type: 'session-usage', color: 'brightMagenta' }, sep(),
                { id: id(), type: 'weekly-reset-timer', color: 'yellow' }, sep(),
                { id: id(), type: 'weekly-usage', color: 'brightYellow' }, sep(),
                { id: id(), type: 'session-cost', color: 'green' }],
            [{ id: id(), type: 'custom-text', customText: '{{cpa:pool}}', color: 'brightBlack' }]
        ]
    };
}

/**
 * Turn an existing ccstatusline layout into a CPA-aware one: widgets that need Claude OAuth
 * credentials become placeholders (each placeholder at most once), and a pool line is added.
 * Returns { settings, changes } where changes describes what happened.
 */
export function convertLayout(settings, { pool = true } = {}) {
    const copy = structuredClone(settings);
    const changes = [];
    const used = new Set();
    for (const line of copy.lines || []) for (const item of line) {
        if (hasPlaceholder(item)) for (const m of item.customText.matchAll(PLACEHOLDER)) used.add(m[1]);
    }
    copy.lines = (copy.lines || []).map((line) => {
        const out = [];
        for (const item of line) {
            const swap = REPLACED_WIDGETS[item.type];
            if (!swap) { out.push(item); continue; }
            if (used.has(swap.placeholder)) {
                changes.push(`removed ${item.type} (already shown by {{cpa:${swap.placeholder}}})`);
                if (out.length && out[out.length - 1].type === 'separator') out.pop();
                continue;
            }
            used.add(swap.placeholder);
            changes.push(`${item.type} → {{cpa:${swap.placeholder}}}`);
            const { type, ...rest } = item;
            out.push({ ...rest, id: item.id, type: 'custom-text', customText: `{{cpa:${swap.placeholder}}}`, color: item.color || swap.color });
        }
        return trimSeparators(out);
    }).filter(line => line.length > 0);
    if (pool && !used.has('pool')) {
        copy.lines.push([{ id: 'cpa-pool', type: 'custom-text', customText: '{{cpa:pool}}', color: 'brightBlack' }]);
        changes.push('added pool line {{cpa:pool}}');
    }
    return { settings: copy, changes };
}
