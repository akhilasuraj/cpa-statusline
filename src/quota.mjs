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

function lowerKeys(obj) {
    const out = {};
    for (const [k, v] of Object.entries(obj || {})) out[k.toLowerCase()] = v;
    return out;
}

/** One entry of GET /v0/management/auth-files → the fields this tool uses. */
export function normalizeAccount(raw) {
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
        cooldowns: Array.isArray(raw.cooldowns) ? raw.cooldowns : [],
        observedAt: Date.parse(raw.quota?.observed_at) || 0,
        signals: lowerKeys(raw.quota?.signals),
        modelSignals
    };
}

/** GET /auth-files response → normalized accounts of one provider. */
export function parseAuthFiles(data, provider = 'claude') {
    const files = Array.isArray(data) ? data : (data?.files || []);
    return files
        .filter(f => f && (f.provider || f.type) === provider && f.auth_index)
        .map(normalizeAccount);
}

/** Body of Anthropic's /api/oauth/usage (as relayed by POST /api-call). */
export function parseUsageBody(body) {
    const win = w => (w && typeof w === 'object' && num(w.utilization) !== null)
        ? { used: num(w.utilization), resetsAt: toEpochSeconds(w.resets_at) }
        : null;
    const extra = body?.extra_usage || {};
    return {
        fiveHour: win(body?.five_hour),
        sevenDay: win(body?.seven_day),
        sevenDayOpus: win(body?.seven_day_opus),
        sevenDaySonnet: win(body?.seven_day_sonnet),
        extra: {
            enabled: extra.is_enabled === true,
            limit: num(extra.monthly_limit),           // minor units (cents)
            used: num(extra.used_credits),
            currency: extra.currency || 'USD',
            spendLimitReached: extra.spend_limit_reached === true
        }
    };
}

export function windowFromSignals(signals, label) {
    const used = num(signals?.[`anthropic-ratelimit-unified-${label}-utilization`]);
    if (used === null) return null;
    return {
        // Headers carry a 0–1 fraction; tolerate a percentage too.
        used: used <= 1 ? round1(used * 100) : used,
        resetsAt: toEpochSeconds(signals[`anthropic-ratelimit-unified-${label}-reset`]),
        status: signals[`anthropic-ratelimit-unified-${label}-status`] || null
    };
}

function lastSeenOf(account) {
    return Math.max(account.observedAt || 0,
        ...Object.values(account.modelSignals || {}).map(m => m.observedAt || 0));
}

/**
 * Freshest view of one account's windows. Response headers (per model when CPA has them)
 * win over the usage API when they were observed after the last usage fetch.
 */
export function accountQuota(account, usageEntry, modelId, now = Date.now()) {
    const nowSec = now / 1000;
    const modelHeaders = modelId && account.modelSignals?.[modelId];
    const headers = modelHeaders && modelHeaders.observedAt
        ? modelHeaders
        : { observedAt: account.observedAt, signals: account.signals };
    const api = usageEntry?.data || null;
    const headersNewer = Boolean(headers.observedAt) && (!usageEntry?.at || headers.observedAt >= usageEntry.at);

    const pick = (label, apiKey) => {
        const fromHeaders = windowFromSignals(headers.signals, label);
        const fromApi = api?.[apiKey] && api[apiKey].used !== null ? api[apiKey] : null;
        let w = (headersNewer && fromHeaders) || fromApi || fromHeaders;
        if (!w) return null;
        w = { ...w };
        if (w.resetsAt && w.resetsAt < nowSec) { w.used = 0; w.resetsAt = null; }  // window rolled over
        return w;
    };

    return {
        fiveHour: pick('5h', 'fiveHour'),
        sevenDay: pick('7d', 'sevenDay'),
        sevenDayOpus: api?.sevenDayOpus ?? null,
        sevenDaySonnet: api?.sevenDaySonnet ?? null,
        extra: api?.extra ?? null,
        overageStatus: headers.signals?.['anthropic-ratelimit-unified-overage-status'] || null,
        lastSeen: lastSeenOf(account)
    };
}

function sameModel(a, b) {
    const x = String(a).toLowerCase();
    const y = String(b).toLowerCase();
    return x === y || x.endsWith(`/${y}`) || y.endsWith(`/${x}`);
}

/**
 * CPA reports cooldowns as {scope: "credential"|"model", model_key, reason, retry_at,
 * remaining_seconds}. A model-scoped one only matters for the model in use.
 */
export function isCoolingDown(account, modelId = null, now = Date.now()) {
    if (account.unavailable) return true;
    return (account.cooldowns || []).some((c) => {
        if (!c || typeof c !== 'object') return false;
        const retryAt = Date.parse(c.retry_at ?? '');
        const remaining = num(c.remaining_seconds);
        const running = Number.isFinite(retryAt) ? retryAt > now : (remaining === null || remaining > 0);
        if (!running) return false;
        if (c.scope === 'model' && c.model_key && modelId) return sameModel(c.model_key, modelId);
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

/**
 * The account that answered most recently is the one the session is (almost certainly)
 * using: CPA refreshes these headers on every upstream response.
 */
export function buildState(accounts, usage, modelId, now = Date.now()) {
    const enabled = accounts.filter(a => !a.disabled);
    const rows = enabled.map(a => ({ account: a, quota: accountQuota(a, usage?.[a.id], modelId, now) }));
    let active = null;
    for (const r of rows) {
        if (r.quota.lastSeen && (!active || r.quota.lastSeen > active.quota.lastSeen)) active = r;
    }
    if (!active) active = rows.slice().sort((x, y) => y.account.priority - x.account.priority)[0] || null;
    return { rows, active, modelId };
}

export function rateLimitsFor(state) {
    const q = state?.active?.quota;
    if (!q) return null;
    const period = w => (w && w.used !== null ? { used_percentage: w.used, resets_at: w.resetsAt } : undefined);
    const out = {};
    for (const [key, w] of [['five_hour', q.fiveHour], ['seven_day', q.sevenDay],
        ['seven_day_opus', q.sevenDayOpus], ['seven_day_sonnet', q.sevenDaySonnet]]) {
        const p = period(w);
        if (p) out[key] = p;
    }
    return Object.keys(out).length ? out : null;
}

export function pct(n) { return n === null || n === undefined ? '–' : `${Math.round(n)}`; }

export function money(minor, currency) {
    const v = (minor || 0) / 100;
    return `${!currency || currency === 'USD' ? '$' : `${currency} `}${v.toFixed(2)}`;
}

export function accountMark(row, state, now = Date.now()) {
    if (row === state.active) return '●';
    if (row.account.status === 'error') return '✕';
    if (isCoolingDown(row.account, state.modelId, now)) return '⏸';
    return '○';
}

/** Values for the {{cpa:*}} placeholders. Empty strings make the widget disappear. */
export function placeholderValues(state, meta = {}, now = Date.now()) {
    const values = { account: '', overage: '', pool: '', accounts: '' };
    if (!state?.active) {
        if (meta.error) values.account = 'CPA: offline';
        return values;
    }
    const { account, quota } = state.active;
    values.account = `Account: ${account.email}${meta.stale ? ' ~' : ''}`;

    if (quota.extra) {
        const { enabled, limit, used, currency, spendLimitReached } = quota.extra;
        if (!enabled) values.overage = 'Overage Left: off';
        else if (limit === null) values.overage = `Overage Used: ${money(used, currency)}`;
        else values.overage = `Overage Left: ${money(Math.max(0, limit - (used || 0)), currency)}${spendLimitReached ? ' (cap hit)' : ''}`;
    } else if (quota.overageStatus) {
        values.overage = `Overage: ${quota.overageStatus === 'rejected' ? 'off' : quota.overageStatus}`;
    }

    const names = shortNames(state.rows.map(r => r.account));
    const parts = state.rows.map((r, i) =>
        `${accountMark(r, state, now)} ${names[i]} ${pct(r.quota.fiveHour?.used)}/${pct(r.quota.sevenDay?.used)}`);
    values.pool = parts.length ? `Pool 5h/7d%: ${parts.join('  ')}` : '';
    values.accounts = String(state.rows.length);
    return values;
}
