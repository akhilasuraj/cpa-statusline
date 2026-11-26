// CLIProxyAPI Management API access with small on-disk caches, so a status line render
// costs one local HTTP call at most and the slow upstream usage calls run in the background.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { cacheDir, ccstatuslineSettingsDir, configPath } from './paths.mjs';
import { parseAuthFiles, parseUsageBody } from './quota.mjs';

export const DEFAULTS = {
    baseUrl: null,                 // falls back to ANTHROPIC_BASE_URL, then http://127.0.0.1:8317
    managementKey: null,           // or env CPA_MANAGEMENT_KEY
    ccstatuslineSettings: null,    // defaults to ~/.config/ccstatusline/settings-cpa.json
    ccstatuslineScript: null,      // defaults to the copy installed with this tool
    authFilesTtlSeconds: 10,
    usageTtlSeconds: 120,
    requestTimeoutMs: 1500,
    provider: 'claude'
};

export function readJson(file, fallback = null) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

export function writeJsonAtomic(file, value, pretty = false) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(value, null, pretty ? 2 : 0) + (pretty ? '\n' : ''));
    fs.renameSync(tmp, file);
}

export function normalizeBaseUrl(url) {
    return String(url).trim().replace(/\/+$/, '').replace(/\/v1$/, '');
}

export function loadConfig(env = process.env) {
    const file = configPath({ env });
    const cfg = { ...DEFAULTS, ...(readJson(file, {}) || {}) };
    cfg.configFile = file;
    cfg.managementKey = env.CPA_MANAGEMENT_KEY || cfg.managementKey;
    cfg.baseUrl = normalizeBaseUrl(cfg.baseUrl || env.ANTHROPIC_BASE_URL || 'http://127.0.0.1:8317');
    cfg.managementUrl = `${cfg.baseUrl}/v0/management`;
    cfg.ccstatuslineSettings ||= path.join(ccstatuslineSettingsDir(), 'settings-cpa.json');
    cfg.cacheDir = cacheDir({ env });
    return cfg;
}

const files = cfg => ({
    auth: path.join(cfg.cacheDir, 'auth-files.json'),
    usage: path.join(cfg.cacheDir, 'usage.json'),
    lock: path.join(cfg.cacheDir, 'refresh.lock')
});

export async function management(cfg, method, route, body) {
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

export async function getAccounts(cfg, { maxAgeSeconds = cfg.authFilesTtlSeconds } = {}) {
    const file = files(cfg).auth;
    const cached = readJson(file);
    if (cached && Date.now() - cached.at < maxAgeSeconds * 1000) return { accounts: cached.accounts, stale: false };
    try {
        const accounts = parseAuthFiles(await management(cfg, 'GET', '/auth-files'), cfg.provider);
        writeJsonAtomic(file, { at: Date.now(), accounts });
        return { accounts, stale: false };
    } catch (error) {
        if (cached) return { accounts: cached.accounts, stale: true, error: String(error.message || error) };
        throw error;
    }
}

export function readUsage(cfg) {
    return readJson(files(cfg).usage, {}) || {};
}

/** Anthropic's /api/oauth/usage for one account, fetched by CPA with that account's token. */
export async function fetchUsage(cfg, account) {
    const res = await management(cfg, 'POST', '/api-call', {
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

export async function refreshUsage(cfg, { force = false } = {}) {
    const { accounts } = await getAccounts(cfg, { maxAgeSeconds: force ? 0 : cfg.authFilesTtlSeconds });
    const usage = readUsage(cfg);
    const now = Date.now();
    await Promise.all(accounts.filter(a => !a.disabled).map(async (account) => {
        const prev = usage[account.id];
        if (!force && prev && now - prev.at < cfg.usageTtlSeconds * 1000) return;
        try {
            usage[account.id] = { at: Date.now(), data: await fetchUsage(cfg, account) };
        } catch (error) {
            // keep the last good data, but back off for a full TTL
            usage[account.id] = { ...(prev || {}), at: Date.now(), error: String(error.message || error) };
        }
    }));
    writeJsonAtomic(files(cfg).usage, usage);
    return { accounts, usage };
}

/** Start `<script> refresh` detached when any account's usage data is older than the TTL. */
export function kickBackgroundRefresh(cfg, accounts, usage, script) {
    const { lock } = files(cfg);
    const now = Date.now();
    const due = accounts.some(a => !a.disabled
        && (!usage[a.id] || now - usage[a.id].at >= cfg.usageTtlSeconds * 1000));
    if (!due) return false;
    try {
        if (now - fs.statSync(lock).mtimeMs < 30000) return false;   // a refresh is (probably) in flight
    } catch { /* no lock */ }
    try {
        fs.mkdirSync(cfg.cacheDir, { recursive: true });
        fs.writeFileSync(lock, String(process.pid));
        spawn(process.execPath, [script, 'refresh'], {
            detached: true, stdio: 'ignore', windowsHide: true, env: process.env
        }).unref();
        return true;
    } catch {
        return false;
    }
}

export function releaseRefreshLock(cfg) {
    fs.rmSync(files(cfg).lock, { force: true });
}
