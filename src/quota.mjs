// Pure quota logic: turns CLIProxyAPI Management API data into the active account,
// a ccstatusline-compatible `rate_limits` object and display strings. No I/O here.

export function num(value) {
    if (value === null || value === undefined || value === '') return null;
    const n = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(n) ? n : null;
}

/** Accepts epoch seconds, epoch milliseconds or an ISO date; returns epoch seconds. */
export function toEpochSeconds(value) {
    if (value === null || value === undefined || value === '') return null;
    const n = num(value);
    if (n !== null) return n > 1e12 ? Math.round(n / 1000) : n;
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? Math.round(ms / 1000) : null;
}

function round1(n) { return Math.round(n * 10) / 10; }

/**
 * The usage windows this tool knows, in one place:
 *  key          – field name in a quota object
 *  usageField   – bucket in Anthropic's /api/oauth/usage body (and in Claude Code's rate_limits)
 *  limitKind    – entry kind in the usage body's newer `limits` list, used as a fallback
 *  header       – window name in the anthropic-ratelimit-unified-* response headers
 */
export const WINDOWS = [
    { key: 'fiveHour', usageField: 'five_hour', limitKind: 'session', header: '5h', label: '5h' },
    { key: 'sevenDay', usageField: 'seven_day', limitKind: 'weekly_all', header: '7d', label: '7d' },
    { key: 'sevenDayOpus', usageField: 'seven_day_opus', label: '7d opus' },
    { key: 'sevenDaySonnet', usageField: 'seven_day_sonnet', label: '7d sonnet' }
];

/**
 * Name of an Anthropic unified rate-limit response header, lower-cased as stored here.
 * window: '5h' | '7d' | null (overall); field: 'utilization' | 'reset' | 'status'.
 */
export function unifiedHeader(window, field) {
    return ['anthropic-ratelimit-unified', window, field].filter(Boolean).join('-');
}

function lowerKeys(obj) {
    const out = {};
    for (const [k, v] of Object.entries(obj || {})) out[k.toLowerCase()] = v;
    return out;
}

/** Give every cooldown an absolute retry_at, so cached data can't keep it alive forever. */
function normalizeCooldown(c, fetchedAt) {
    if (!c || typeof c !== 'object') return null;
    if (Number.isFinite(Date.parse(c.retry_at ?? ''))) return c;
    const remaining = num(c.remaining_seconds);
    return remaining === null ? c : { ...c, retry_at: new Date(fetchedAt + remaining * 1000).toISOString() };
}

/** One entry of GET /v0/management/auth-files → the fields this tool uses. */
export function normalizeAccount(raw, fetchedAt = Date.now()) {
    const modelSignals = {};
    for (const [model, q] of Object.entries(raw.model_quotas || {})) {
        modelSignals[model] = { observedAt: Date.parse(q?.observed_at) || 0, signals: lowerKeys(q?.signals) };
    }
    return {
        id: raw.auth_index,
        email: raw.email || raw.account || raw.label || raw.name || String(raw.auth_index),
        provider: raw.provider || raw.type,
        disabled: raw.disabled === true || raw.status === 'disabled',
        unavailable: raw.unavailable === true,
        status: raw.status || '',
        statusMessage: raw.status_message || '',
        priority: num(raw.priority) ?? 0,
        cooldowns: (Array.isArray(raw.cooldowns) ? raw.cooldowns : []).map(c => normalizeCooldown(c, fetchedAt)).filter(Boolean),
        observedAt: Date.parse(raw.quota?.observed_at) || 0,
        signals: lowerKeys(raw.quota?.signals),
        modelSignals
    };
}

/** GET /auth-files response → normalized accounts of one provider. */
export function parseAuthFiles(data, provider = 'claude', fetchedAt = Date.now()) {
    const files = Array.isArray(data) ? data : (data?.files || []);
    return files
        .filter(f => f && (f.provider || f.type) === provider && f.auth_index)
        .map(raw => normalizeAccount(raw, fetchedAt));
}

/** Body of Anthropic's /api/oauth/usage (as relayed by POST /api-call). */
export function parseUsageBody(body) {
    const bucket = w => (w && typeof w === 'object' && num(w.utilization) !== null)
        ? { used: num(w.utilization), resetsAt: toEpochSeconds(w.resets_at) }
        : null;
    const limits = Array.isArray(body?.limits) ? body.limits : [];
    const fromLimits = (kind) => {
        const l = kind && limits.find(x => x?.kind === kind && num(x.percent) !== null);
        return l ? { used: num(l.percent), resetsAt: toEpochSeconds(l.resets_at) } : null;
    };
    const extra = body?.extra_usage || {};
    const windows = {};
    for (const w of WINDOWS) windows[w.key] = bucket(body?.[w.usageField]) || fromLimits(w.limitKind);
    return {
        ...windows,
        extra: {
            enabled: extra.is_enabled === true,
            limit: num(extra.monthly_limit),           // minor units (cents)
            used: num(extra.used_credits),
            currency: extra.currency || 'USD',
            spendLimitReached: extra.spend_limit_reached === true
        }
    };
}

export function windowFromSignals(signals, window) {
    const used = num(signals?.[unifiedHeader(window, 'utilization')]);
    if (used === null) return null;
    return {
        // Anthropic sends a 0–1 fraction; a value above 1 can only be a percentage.
        used: used <= 1 ? round1(used * 100) : used,
        resetsAt: toEpochSeconds(signals[unifiedHeader(window, 'reset')]),
        status: signals[unifiedHeader(window, 'status')] || null
    };
}

/** The window as of now: one whose reset time has passed has rolled over, nothing used yet. */
function windowAsOf(window, nowSec) {
    if (!window || window.used === null) return null;
    if (window.resetsAt && window.resetsAt < nowSec) return { ...window, used: 0, resetsAt: null };
    return window;
}

/** 'Claude-Opus-4-5-20251101[1m]' → 'claude-opus-4-5' */
function canonicalModel(model) {
    return String(model).toLowerCase().trim().replace(/\[[^\]]*\]$/, '').replace(/-\d{8}$/, '');
}

function sameModel(a, b) {
    const x = canonicalModel(a);
    const y = canonicalModel(b);
    return x === y || x.endsWith(`/${y}`) || y.endsWith(`/${x}`);
}

/** {observedAt, signals} of the newest response headers for this model (or any model). */
function headerSnapshot(account, modelId) {
    if (modelId) {
        const key = Object.keys(account.modelSignals || {}).find(m => sameModel(m, modelId));
        if (key && account.modelSignals[key].observedAt) return account.modelSignals[key];
    }
    return { observedAt: account.observedAt, signals: account.signals };
}

/**
 * Freshest view of one account's windows. Response headers (per model when CPA has them)
 * win over the usage API when they were observed after the usage data was fetched.
 */
export function accountQuota(account, usageEntry, modelId, now = Date.now()) {
    const nowSec = now / 1000;
    const headers = headerSnapshot(account, modelId);
    const api = usageEntry?.data || null;
    const headersNewer = Boolean(headers.observedAt) && (!usageEntry?.at || headers.observedAt >= usageEntry.at);

    const windows = {};
    for (const w of WINDOWS) {
        const fromHeaders = w.header ? windowFromSignals(headers.signals, w.header) : null;
        const fromApi = api?.[w.key]?.used != null ? api[w.key] : null;
        windows[w.key] = windowAsOf((headersNewer && fromHeaders) || fromApi || fromHeaders, nowSec);
    }
    return {
        ...windows,
        extra: api?.extra ?? null,
        overageStatus: headers.signals?.[unifiedHeader('overage', 'status')] || null,
        lastSeen: headers.observedAt || 0
    };
}

/**
 * CPA reports cooldowns as {scope: "credential"|"model", model_key, reason, retry_at,
 * remaining_seconds}. A model-scoped one only matters for that model, so without a model
 * it does not make the whole account unavailable.
 */
export function isCoolingDown(account, modelId = null, now = Date.now()) {
    if (account.unavailable) return true;
    return (account.cooldowns || []).some((c) => {
        if (!c || typeof c !== 'object') return false;
        const retryAt = Date.parse(c.retry_at ?? '');
        const remaining = num(c.remaining_seconds);
        const running = Number.isFinite(retryAt) ? retryAt > now : (remaining === null || remaining > 0);
        if (!running) return false;
        if (c.scope === 'model') return Boolean(modelId && c.model_key && sameModel(c.model_key, modelId));
        return true;
    });
}

export function shortNames(accounts) {
    const locals = accounts.map(a => String(a.email || a.id).split('@')[0]);
    return accounts.map((a, i) => {
        if (locals.filter(l => l === locals[i]).length < 2) return locals[i];
        const domain = String(a.email || '').split('@')[1] || '';
        return `${locals[i]}@${domain.split('.')[0]}`;
    });
}

function mostRecent(rows) {
    let best = null;
    for (const r of rows) if (r.quota.lastSeen && (!best || r.quota.lastSeen > best.quota.lastSeen)) best = r;
    return best;
}

function highestPriority(rows) {
    // CPA's selectors prefer the highest priority; fill-first then takes the first of those.
    return rows.reduce((best, r) => (!best || r.account.priority > best.account.priority ? r : best), null);
}

/**
 * Guess the account serving this session. CPA refreshes the rate-limit headers on every
 * upstream response, so the account (for this model) that answered last is the best
 * signal, unless it has since gone into cooldown, in which case CPA has moved on.
 */
export function buildState(accounts, usage, modelId, now = Date.now()) {
    const rows = accounts.filter(a => !a.disabled)
        .map(a => ({ account: a, quota: accountQuota(a, usage?.[a.id], modelId, now) }));
    const available = rows.filter(r => r.account.status !== 'error' && !isCoolingDown(r.account, modelId, now));
    const active = mostRecent(available) || highestPriority(available) || mostRecent(rows) || highestPriority(rows);
    return { rows, active, modelId };
}

export function rateLimitsFor(state) {
    const q = state?.active?.quota;
    if (!q) return null;
    const out = {};
    for (const { key, usageField } of WINDOWS) {
        const w = q[key];
        if (w && w.used !== null) out[usageField] = { used_percentage: w.used, resets_at: w.resetsAt };
    }
    return Object.keys(out).length ? out : null;
}

export function pct(n) { return n === null || n === undefined ? '–' : `${Math.round(n)}`; }

export function money(minor, currency) {
    const v = (minor || 0) / 100;
    return `${!currency || currency === 'USD' ? '$' : `${currency} `}${v.toFixed(2)}`;
}

export function accountMark(row, state, now = Date.now()) {
    if (row.account.status === 'error') return '✕';
    if (isCoolingDown(row.account, state.modelId, now)) return '⏸';
    return row === state.active ? '●' : '○';
}

function overageText(quota) {
    if (quota.extra) {
        const { enabled, limit, used, currency, spendLimitReached } = quota.extra;
        if (!enabled) return 'Overage Left: off';
        if (limit === null) return `Overage Used: ${money(used, currency)}`;
        return `Overage Left: ${money(Math.max(0, limit - (used || 0)), currency)}${spendLimitReached ? ' (cap hit)' : ''}`;
    }
    if (quota.overageStatus) return `Overage: ${quota.overageStatus === 'rejected' ? 'off' : quota.overageStatus}`;
    return '';
}

/** Values for the {{cpa:*}} placeholders (see PLACEHOLDERS in layout.mjs). Empty strings hide the widget. */
export function placeholderValues(state, meta = {}, now = Date.now()) {
    const values = { account: '', overage: '', pool: '', accounts: '' };
    if (!state?.active) {
        if (meta.error) values.account = 'CPA: offline';
        return values;
    }
    const { account, quota } = state.active;
    values.account = `Account: ${account.email}${meta.stale ? ' ~' : ''}`;
    values.overage = overageText(quota);
    const names = shortNames(state.rows.map(r => r.account));
    const parts = state.rows.map((r, i) =>
        `${accountMark(r, state, now)} ${names[i]} ${pct(r.quota.fiveHour?.used)}/${pct(r.quota.sevenDay?.used)}`);
    values.pool = parts.length ? `Pool 5h/7d%: ${parts.join('  ')}` : '';
    values.accounts = String(state.rows.length);
    return values;
}
