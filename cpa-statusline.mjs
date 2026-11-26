#!/usr/bin/env node
// cpa-statusline — Claude Code status line for sessions routed through CLIProxyAPI (CPA).
// See README.md. Commands: (none) render | setup | doctor | json | demo | refresh | help

import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

import {
    getAccounts, kickBackgroundRefresh, loadConfig, management, normalizeBaseUrl, readJson,
    readUsage, refreshUsage, releaseRefreshLock, writeJsonAtomic
} from './src/cpa.mjs';
import { demoData } from './src/demo.mjs';
import { convertLayout, defaultLayout, materializeSettings } from './src/layout.mjs';
import { ccstatuslineSettingsDir, claudeConfigDir } from './src/paths.mjs';
import {
    accountMark, buildState, isCoolingDown, money, parseAuthFiles, pct, placeholderValues, rateLimitsFor
} from './src/quota.mjs';

const SCRIPT = fileURLToPath(import.meta.url);
const HERE = path.dirname(SCRIPT);

function modelIdOf(payload) {
    const m = payload?.model;
    return typeof m === 'string' ? m : m?.id || null;
}

function ccstatuslinePath(cfg) {
    return cfg.ccstatuslineScript || path.join(HERE, 'node_modules', 'ccstatusline', 'dist', 'ccstatusline.js');
}

function hasRateLimits(payload) {
    return Boolean(payload?.rate_limits && (payload.rate_limits.five_hour || payload.rate_limits.seven_day));
}

async function collect(cfg, modelId) {
    if (!cfg.managementKey) return { state: null, meta: { error: 'no management key configured' } };
    try {
        const { accounts, stale, error } = await getAccounts(cfg);
        const usage = readUsage(cfg);
        kickBackgroundRefresh(cfg, accounts, usage, SCRIPT);
        return { state: buildState(accounts, usage, modelId), meta: { stale, error } };
    } catch (error) {
        return { state: null, meta: { error: String(error.message || error) } };
    }
}

function pruneMaterialized(cfg, keep) {
    try {
        const cutoff = Date.now() - 10 * 60 * 1000;
        for (const f of fs.readdirSync(cfg.cacheDir)) {
            if (!/^ccstatusline-[0-9a-f]+\.json$/.test(f)) continue;
            const full = path.join(cfg.cacheDir, f);
            if (full !== keep && fs.statSync(full).mtimeMs < cutoff) fs.rmSync(full, { force: true });
        }
    } catch { /* ignore */ }
}

/** Run ccstatusline on the payload with the placeholders filled in. */
function renderWith(cfg, { payload, rawInput, state, meta, template }) {
    if (payload && !hasRateLimits(payload)) {
        const rl = rateLimitsFor(state);
        if (rl) payload.rate_limits = rl;
    }
    const values = placeholderValues(state, meta);
    const args = [];
    if (template) {
        const materialized = JSON.stringify(materializeSettings(template, values), null, 2);
        const hash = crypto.createHash('sha1').update(materialized).digest('hex').slice(0, 12);
        const file = path.join(cfg.cacheDir, `ccstatusline-${hash}.json`);
        if (!fs.existsSync(file)) {
            fs.mkdirSync(cfg.cacheDir, { recursive: true });
            fs.writeFileSync(file, materialized);
            pruneMaterialized(cfg, file);
        } else {
            fs.utimesSync(file, new Date(), new Date());
        }
        args.push('--config', file);
    }
    const result = spawnSync(process.execPath, [ccstatuslinePath(cfg), ...args], {
        input: payload ? JSON.stringify(payload) : rawInput,
        encoding: 'utf8',
        env: process.env,
        windowsHide: true,
        timeout: 15000,
        maxBuffer: 4 * 1024 * 1024
    });
    if (result.stdout) return result.stdout;
    return [values.account, values.pool].filter(Boolean).join(' | ') || 'cpa-statusline: ccstatusline failed (run `cpa-statusline doctor`)';
}

// ---------------------------------------------------------------- commands

async function render() {
    const cfg = loadConfig();
    const rawInput = fs.readFileSync(0, 'utf8');
    let payload = null;
    try { payload = JSON.parse(rawInput); } catch { /* pass through untouched */ }
    // Without CPA in the way (payload already has rate_limits) only the placeholders need data.
    const { state, meta } = payload ? await collect(cfg, modelIdOf(payload)) : { state: null, meta: {} };
    process.stdout.write(renderWith(cfg, { payload, rawInput, state, meta, template: readJson(cfg.ccstatuslineSettings) }));
}

async function refresh() {
    const cfg = loadConfig();
    try { await refreshUsage(cfg); } finally { releaseRefreshLock(cfg); }
}

async function demo() {
    const cfg = loadConfig();
    const { accounts, usage, payload } = demoData();
    const state = buildState(accounts, usage, modelIdOf(payload));
    process.stdout.write(renderWith(cfg, { payload, state, meta: {}, template: defaultLayout() }));
    process.stdout.write('\n');
}

function when(sec) { return sec ? new Date(sec * 1000).toLocaleString() : '–'; }

async function doctor(args) {
    const cfg = loadConfig();
    let problems = 0;
    const line = (ok, label, value) => {
        if (!ok) problems++;
        console.log(`${ok ? 'ok ' : 'XX '} ${label.padEnd(20)} ${value}`);
    };
    line(fs.existsSync(cfg.configFile) || Boolean(process.env.CPA_MANAGEMENT_KEY), 'config file', cfg.configFile);
    line(Boolean(cfg.managementKey), 'management key', cfg.managementKey ? 'set' : 'missing — run `cpa-statusline setup`');
    line(true, 'management url', cfg.managementUrl);
    line(fs.existsSync(ccstatuslinePath(cfg)), 'ccstatusline', ccstatuslinePath(cfg));
    line(fs.existsSync(cfg.ccstatuslineSettings), 'layout', cfg.ccstatuslineSettings);
    line(true, 'cache dir', cfg.cacheDir);
    const claudeSettings = readJson(path.join(claudeConfigDir(), 'settings.json'), {});
    const cmd = claudeSettings?.statusLine?.command || '(none)';
    line(/cpa-statusline/.test(cmd), 'claude statusLine', cmd);
    if (!cfg.managementKey) { process.exitCode = 1; return; }

    let accounts; let usage;
    try {
        ({ accounts, usage } = await refreshUsage(cfg, { force: true }));
    } catch (error) {
        line(false, 'management api', String(error.message || error));
        process.exitCode = 1;
        return;
    }
    line(accounts.length > 0, 'claude accounts', String(accounts.length));
    const state = buildState(accounts, usage, args[0] || null);
    for (const r of state.rows) {
        const q = r.quota;
        const flags = [r.account.status, isCoolingDown(r.account, state.modelId) && 'cooling down'].filter(Boolean).join(', ');
        console.log(`\n${accountMark(r, state)} ${r.account.email}  [${flags}]${r === state.active ? '  ← active' : ''}`);
        console.log(`    5h ${pct(q.fiveHour?.used).padStart(3)}%   resets ${when(q.fiveHour?.resetsAt)}`);
        console.log(`    7d ${pct(q.sevenDay?.used).padStart(3)}%   resets ${when(q.sevenDay?.resetsAt)}`);
        if (q.extra) {
            const e = q.extra;
            console.log(`    extra usage ${e.enabled ? `on, ${money(e.used, e.currency)} of ${e.limit === null ? 'no limit' : money(e.limit, e.currency)}` : 'off'}`);
        }
        if (usage[r.account.id]?.error) console.log(`    usage api error: ${usage[r.account.id].error}`);
        console.log(`    last response seen ${q.lastSeen ? new Date(q.lastSeen).toLocaleString() : 'never'}`);
    }
    for (const a of accounts.filter(x => x.disabled)) console.log(`\n- ${a.email}  [disabled]`);
    if (problems) process.exitCode = 1;
}

async function dumpJson(args) {
    const cfg = loadConfig();
    const { state, meta } = await collect(cfg, args[0] || null);
    console.log(JSON.stringify({ meta, rate_limits: rateLimitsFor(state), placeholders: placeholderValues(state, meta) }, null, 2));
}

function parseFlags(args) {
    const flags = {};
    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (!a.startsWith('--')) continue;
        const [k, inline] = a.slice(2).split('=', 2);
        if (inline !== undefined) flags[k] = inline;
        else if (args[i + 1] && !args[i + 1].startsWith('--')) flags[k] = args[++i];
        else flags[k] = true;
    }
    return flags;
}

function backup(file) {
    if (!fs.existsSync(file)) return null;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const dest = `${file}.bak-${stamp}`;
    fs.copyFileSync(file, dest);
    return dest;
}

async function setup(args) {
    const flags = parseFlags(args);
    const cfg = loadConfig();
    const existing = readJson(cfg.configFile, {}) || {};
    const say = msg => console.log(msg);

    // 1. connection
    const baseUrl = normalizeBaseUrl(flags['base-url'] || existing.baseUrl || process.env.ANTHROPIC_BASE_URL || 'http://127.0.0.1:8317');
    let key = typeof flags.key === 'string' ? flags.key : (process.env.CPA_MANAGEMENT_KEY || existing.managementKey || '');
    if (!key && process.stdin.isTTY) {
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        key = (await rl.question('CLIProxyAPI management key (management.secret-key in config.yaml): ')).trim();
        rl.close();
    }
    if (!key) throw new Error('a management key is required: pass --key <key> or set CPA_MANAGEMENT_KEY');

    const probe = { ...cfg, baseUrl, managementUrl: `${baseUrl}/v0/management`, managementKey: key, requestTimeoutMs: 5000 };
    try {
        const accounts = parseAuthFiles(await management(probe, 'GET', '/auth-files'), cfg.provider);
        say(`ok  connected to ${baseUrl} — ${accounts.length} ${cfg.provider} account(s)`);
    } catch (error) {
        if (!flags.force) throw new Error(`could not reach the Management API at ${baseUrl}: ${error.message} (use --force to save anyway)`);
        say(`!!  could not reach ${baseUrl} (${error.message}); saving anyway`);
    }
    const nextConfig = { ...existing, baseUrl, managementKey: key };
    writeJsonAtomic(cfg.configFile, nextConfig, true);
    say(`ok  wrote ${cfg.configFile}`);

    // 2. layout
    const target = cfg.ccstatuslineSettings;
    if (fs.existsSync(target) && !flags.force) {
        say(`ok  kept existing layout ${target} (use --force to regenerate)`);
    } else {
        const source = typeof flags.from === 'string' ? flags.from : path.join(ccstatuslineSettingsDir(), 'settings.json');
        const original = readJson(source);
        let layout;
        if (original?.lines) {
            const { settings, changes } = convertLayout(original, { pool: !flags['no-pool'] });
            layout = settings;
            say(`ok  converted ${source}`);
            for (const c of changes) say(`      ${c}`);
        } else {
            layout = defaultLayout();
            if (flags['no-pool']) layout.lines = layout.lines.filter(l => !l.some(w => w.customText === '{{cpa:pool}}'));
            say(`ok  no ccstatusline layout at ${source}; using the default one`);
        }
        const old = backup(target);
        if (old) say(`      previous layout saved as ${old}`);
        writeJsonAtomic(target, layout, true);
        say(`ok  wrote ${target}`);
    }

    // 3. Claude Code
    const command = `node "${SCRIPT.replace(/\\/g, '/')}"`;
    const claudeSettingsFile = path.join(claudeConfigDir(), 'settings.json');
    if (flags.install) {
        const settings = readJson(claudeSettingsFile, {}) || {};
        const old = backup(claudeSettingsFile);
        settings.statusLine = { ...(settings.statusLine || {}), type: 'command', command, padding: settings.statusLine?.padding ?? 0 };
        writeJsonAtomic(claudeSettingsFile, settings, true);
        say(`ok  statusLine set in ${claudeSettingsFile}${old ? ` (backup: ${old})` : ''}`);
    } else {
        say(`\nAdd this to ${claudeSettingsFile} (or re-run with --install):\n`);
        say(JSON.stringify({ statusLine: { type: 'command', command, padding: 0 } }, null, 2));
    }
    say('\nRun `node cpa-statusline.mjs doctor` to check everything.');
}

function help() {
    console.log(`cpa-statusline — ccstatusline for Claude Code behind CLIProxyAPI

usage: node cpa-statusline.mjs [command]

  (no command)       render the status line (reads Claude Code's JSON on stdin)
  setup [options]    write config + layout, optionally wire up Claude Code
      --key <key>        CLIProxyAPI management key (or env CPA_MANAGEMENT_KEY)
      --base-url <url>   CLIProxyAPI URL (default: ANTHROPIC_BASE_URL or http://127.0.0.1:8317)
      --from <file>      ccstatusline layout to convert (default: ~/.config/ccstatusline/settings.json)
      --no-pool          don't add the pool line
      --install          set statusLine in Claude Code's settings.json (backs it up first)
      --force            regenerate the layout / save config even if CPA is unreachable
  doctor [model]     check the setup and print every account's quota
  json [model]       print the injected rate_limits and placeholder values
  demo               render with made-up accounts
  refresh            refresh the usage cache now (normally runs in the background)`);
}

const commands = { setup, doctor, json: dumpJson, demo, refresh, help, '--help': help, '-h': help };
const [name, ...rest] = process.argv.slice(2);
const command = commands[name] || render;
command(rest).catch((error) => {
    if (command === render) process.stdout.write(`cpa-statusline: ${error.message || error}`);
    else { console.error(`error: ${error.message || error}`); process.exitCode = 1; }
});
