// CLIProxyAPI Management API access with small on-disk caches, so a status line render
// costs one local HTTP call at most and the slow upstream usage calls run in the background.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { errorText, expandHome, readJson, writeJsonAtomic } from './files.mjs';
import { cacheDir, ccstatuslineSettingsDir, configPath } from './paths.mjs';
import { parseAuthFiles, parseUsageBody } from './quota.mjs';

export const DEFAULT_BASE_URL = 'http://127.0.0.1:8317';
const PROVIDER = 'claude';           // the quota logic is specific to Anthropic accounts
const STALE_LOCK_MS = 60_000;
const LOCKED_FLAG = '--locked';      // passed to the detached `refresh` that inherits the lock

const DEFAULTS = {
    baseUrl: null,                 // falls back to ANTHROPIC_BASE_URL, then DEFAULT_BASE_URL
    managementKey: null,           // or env CPA_MANAGEMENT_KEY
    ccstatuslineSettings: null,    // defaults to ~/.config/ccstatusline/settings-cpa.json
    ccstatuslineScript: null,      // defaults to the copy installed with this tool
    authFilesTtlSeconds: 10,
    usageTtlSeconds: 300,
    requestTimeoutMs: 1500
};

export function normalizeBaseUrl(url) {
    return String(url).trim().replace(/\/+$/, '').replace(/\/v1$/, '');
}

/** cfg pointed at another CPA instance / key (used by `setup` before anything is saved). */
export function withConnection(cfg, baseUrl, managementKey) {
    const base = normalizeBaseUrl(baseUrl);
    return { ...cfg, baseUrl: base, managementUrl: `${base}/v0/management`, managementKey };
}

export function loadConfig(env = process.env) {
    const file = configPath({ env });
    const saved = readJson(file, {});
    const cfg = withConnection({ ...DEFAULTS, ...saved },
        saved.baseUrl || env.ANTHROPIC_BASE_URL || DEFAULT_BASE_URL,
        env.CPA_MANAGEMENT_KEY || saved.managementKey);
    cfg.configFile = file;
    cfg.ccstatuslineSettings = expandHome(cfg.ccstatuslineSettings) || path.join(ccstatuslineSettingsDir(), 'settings-cpa.json');
    cfg.ccstatuslineScript = expandHome(cfg.ccstatuslineScript);
    cfg.cacheDir = cacheDir({ env });
    return cfg;
}

export function cachePaths(cfg) {
    return {
        authFiles: path.join(cfg.cacheDir, 'auth-files.json'),
        usage: path.join(cfg.cacheDir, 'usage.json'),
        refreshLock: path.join(cfg.cacheDir, 'refresh.lock')
    };
}

/** An entry is fresh when it was last fetched (or last attempted) within ttlSeconds. */
function isFresh(entry, ttlSeconds, now = Date.now()) {
    const checkedAt = entry?.checkedAt ?? entry?.at;
    return typeof checkedAt === 'number' && now - checkedAt < ttlSeconds * 1000;
}

export async function managementRequest(cfg, method, route, body) {
    const res = await fetch(`${cfg.managementUrl}${route}`, {
        method,
        headers: {
            Authorization: `Bearer ${cfg.managementKey}`,
            ...(body ? { 'Content-Type': 'application/json' } : {})
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(method === 'GET' ? cfg.requestTimeoutMs : 10000)
    });
    if (!res.ok) throw new Error(`management ${route}: HTTP ${res.status}`);
    return res.json();
}

/** The Claude accounts in CPA, straight from the Management API. */
export async function fetchAccounts(cfg) {
    const fetchedAt = Date.now();
    return parseAuthFiles(await managementRequest(cfg, 'GET', '/auth-files'), PROVIDER, fetchedAt);
}

export async function getAccounts(cfg, { maxAgeSeconds = cfg.authFilesTtlSeconds } = {}) {
    const file = cachePaths(cfg).authFiles;
    const cached = readJson(file);
    if (isFresh(cached, maxAgeSeconds)) return { accounts: cached.accounts, stale: false };
    try {
        const accounts = await fetchAccounts(cfg);
        writeJsonAtomic(file, { at: Date.now(), accounts });
        return { accounts, stale: false };
    } catch (error) {
        if (cached) return { accounts: cached.accounts, stale: true, error: errorText(error) };
        throw error;
    }
}

export function readUsage(cfg) {
    return readJson(cachePaths(cfg).usage, {});
}

/** Anthropic's /api/oauth/usage for one account, fetched by CPA with that account's token. */
async function fetchUsage(cfg, account) {
    const res = await managementRequest(cfg, 'POST', '/api-call', {
        auth_index: account.id,
        method: 'GET',
        url: 'https://api.anthropic.com/api/oauth/usage',
        header: {
            Authorization: 'Bearer $TOKEN$',
            'anthropic-beta': 'oauth-2025-04-20',
            Accept: 'application/json'
        }
    });
    let body = res.body;
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch { /* keep text */ } }
    if (res.status_code !== 200 || typeof body !== 'object' || body === null) {
        throw new Error(`usage HTTP ${res.status_code}`);
    }
    return parseUsageBody(body);
}

/**
 * Refresh the usage cache. `at` is when the data was fetched; `checkedAt` when it was
 * last attempted, so a failing account backs off for a TTL without its old data
 * pretending to be newer than fresher response headers.
 */
export async function refreshUsage(cfg, { force = false } = {}) {
    const { accounts } = await getAccounts(cfg, { maxAgeSeconds: force ? 0 : cfg.authFilesTtlSeconds });
    const before = readUsage(cfg);
    const updates = {};
    await Promise.all(accounts.filter(a => !a.disabled).map(async (account) => {
        const prev = before[account.id];
        if (!force && isFresh(prev, cfg.usageTtlSeconds)) return;
        try {
            const data = await fetchUsage(cfg, account);
            const at = Date.now();
            updates[account.id] = { at, checkedAt: at, data };
        } catch (error) {
            updates[account.id] = { ...(prev || {}), checkedAt: Date.now(), error: errorText(error) };
        }
    }));
    // Merge into the latest file so a concurrent refresh's results are not lost.
    const usage = { ...readUsage(cfg), ...updates };
    writeJsonAtomic(cachePaths(cfg).usage, usage);
    return { accounts, usage };
}

/**
 * Take the refresh lock atomically. An abandoned lock (older than a minute) is first
 * renamed away: only one process can win that rename, so two processes finding the same
 * stale lock can't both end up holding a new one.
 */
export function acquireRefreshLock(cfg) {
    const lock = cachePaths(cfg).refreshLock;
    fs.mkdirSync(cfg.cacheDir, { recursive: true });
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            fs.closeSync(fs.openSync(lock, 'wx'));
            return true;
        } catch (error) {
            if (error.code !== 'EEXIST') return false;
            try {
                if (Date.now() - fs.statSync(lock).mtimeMs < STALE_LOCK_MS) return false;
                const grave = `${lock}.${process.pid}.stale`;
                fs.renameSync(lock, grave);
                fs.rmSync(grave, { force: true });
            } catch { return false; }
        }
    }
    return false;
}

export function releaseRefreshLock(cfg) {
    fs.rmSync(cachePaths(cfg).refreshLock, { force: true });
}

/** Start a detached `<script> refresh --locked` when any account's usage data is due. */
export function kickBackgroundRefresh(cfg, accounts, usage, script) {
    const due = accounts.some(a => !a.disabled && !isFresh(usage[a.id], cfg.usageTtlSeconds));
    if (!due || !acquireRefreshLock(cfg)) return;
    try {
        spawn(process.execPath, [script, 'refresh', LOCKED_FLAG], {
            detached: true, stdio: 'ignore', windowsHide: true, env: process.env
        }).unref();
    } catch {
        releaseRefreshLock(cfg);
    }
}

/**
 * The `refresh` command. The background refresh is started with the lock already held;
 * a manual run takes it if it can, and otherwise runs anyway without touching someone
 * else's lock.
 */
export async function runRefreshCommand(cfg, args) {
    const ownsLock = args.includes(LOCKED_FLAG) || acquireRefreshLock(cfg);
    try { await refreshUsage(cfg); } finally { if (ownsLock) releaseRefreshLock(cfg); }
}
