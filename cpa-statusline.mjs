#!/usr/bin/env node
// cpa-statusline — Claude Code status line for sessions routed through CLIProxyAPI (CPA).
// See README.md. Commands: (none) render | setup | doctor | json | demo | refresh | help

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

import {
    DEFAULT_BASE_URL, acquireRefreshLock, errorText, getAccounts, kickBackgroundRefresh, loadConfig,
    management, readJson, readUsage, refreshUsage, releaseRefreshLock, withConnection, writeJsonAtomic
} from './src/cpa.mjs';
import { demoData } from './src/demo.mjs';
import { convertLayout, defaultLayout, hasPoolLine, writeMaterializedSettings } from './src/layout.mjs';
import { ccstatuslineSettingsDir, claudeSettingsPath } from './src/paths.mjs';
import {
    accountMark, buildState, isCoolingDown, money, parseAuthFiles, pct, placeholderValues, rateLimitsFor
} from './src/quota.mjs';

const SCRIPT = fileURLToPath(import.meta.url);
const HERE = path.dirname(SCRIPT);

const isPlainObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);

function modelIdOf(payload) {
    const m = payload?.model;
    return typeof m === 'string' ? m : m?.id || null;
}

function ccstatuslinePath(cfg) {
    return cfg.ccstatuslineScript || path.join(HERE, 'node_modules', 'ccstatusline', 'dist', 'ccstatusline.js');
}

/** Claude Code only sends rate_limits when it talks to Anthropic directly, i.e. not via CPA. */
function hasRateLimits(payload) {
    return Boolean(payload?.rate_limits && (payload.rate_limits.five_hour || payload.rate_limits.seven_day));
}

async function collectQuotaState(cfg, modelId) {
    if (!cfg.managementKey) return { state: null, meta: { error: 'no management key configured' } };
    try {
        const { accounts, stale, error } = await getAccounts(cfg);
        const usage = readUsage(cfg);
        kickBackgroundRefresh(cfg, accounts, usage, SCRIPT);
        return { state: buildState(accounts, usage, modelId), meta: { stale, error } };
    } catch (error) {
        return { state: null, meta: { error: errorText(error) } };
    }
}

/** Run ccstatusline on the payload with the placeholders filled in. */
function renderWith(cfg, { payload, rawInput, state, meta, template }) {
    if (payload && !hasRateLimits(payload)) {
        const rateLimits = rateLimitsFor(state);
        if (rateLimits) payload.rate_limits = rateLimits;
    }
    const values = placeholderValues(state, meta);
    const args = template ? ['--config', writeMaterializedSettings(cfg.cacheDir, template, values)] : [];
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
    if (!isPlainObject(payload)) payload = null;
    const behindCpa = payload && !hasRateLimits(payload);
    const { state, meta } = behindCpa ? await collectQuotaState(cfg, modelIdOf(payload)) : { state: null, meta: {} };
    process.stdout.write(renderWith(cfg, { payload, rawInput, state, meta, template: readJson(cfg.ccstatuslineSettings) }));
}

async function refresh(args) {
    const cfg = loadConfig();
    // The background refresh is started with the lock already held; a manual run takes it
    // if it can, and otherwise runs anyway without touching someone else's lock.
    const ownsLock = args.includes('--locked') || acquireRefreshLock(cfg);
    try { await refreshUsage(cfg); } finally { if (ownsLock) releaseRefreshLock(cfg); }
}

async function demo() {
    const cfg = loadConfig();
    const { accounts, usage, payload } = demoData();
    const state = buildState(accounts, usage, modelIdOf(payload));
    process.stdout.write(renderWith(cfg, { payload, state, meta: {}, template: defaultLayout() }));
    process.stdout.write('\n');
}

function formatTime(epochSeconds) { return epochSeconds ? new Date(epochSeconds * 1000).toLocaleString() : '–'; }

async function doctor(args) {
    const cfg = loadConfig();
    let problems = 0;
    const check = (ok, label, value) => {
        if (!ok) problems++;
        console.log(`${ok ? 'ok ' : 'XX '} ${label.padEnd(20)} ${value}`);
    };
    check(fs.existsSync(cfg.configFile) || Boolean(process.env.CPA_MANAGEMENT_KEY), 'config file', cfg.configFile);
    check(Boolean(cfg.managementKey), 'management key', cfg.managementKey ? 'set' : 'missing — run `cpa-statusline setup`');
    check(true, 'management url', cfg.managementUrl);
    check(fs.existsSync(ccstatuslinePath(cfg)), 'ccstatusline', ccstatuslinePath(cfg));
    check(fs.existsSync(cfg.ccstatuslineSettings), 'layout', cfg.ccstatuslineSettings);
    check(true, 'cache dir', cfg.cacheDir);
    const statusLineCommand = readJson(claudeSettingsPath(), {})?.statusLine?.command || '(none)';
    check(/cpa-statusline/.test(statusLineCommand), 'claude statusLine', statusLineCommand);
    if (!cfg.managementKey) { process.exitCode = 1; return; }

    let accounts; let usage;
    try {
        ({ accounts, usage } = await refreshUsage(cfg, { force: true }));
    } catch (error) {
        check(false, 'management api', errorText(error));
        process.exitCode = 1;
        return;
    }
    check(accounts.length > 0, 'claude accounts', String(accounts.length));
    const state = buildState(accounts, usage, args[0] || null);
    for (const row of state.rows) {
        const q = row.quota;
        const flags = [row.account.status, isCoolingDown(row.account, state.modelId) && 'cooling down'].filter(Boolean).join(', ');
        console.log(`\n${accountMark(row, state)} ${row.account.email}  [${flags}]${row === state.active ? '  ← active' : ''}`);
        console.log(`    5h ${pct(q.fiveHour?.used).padStart(3)}%   resets ${formatTime(q.fiveHour?.resetsAt)}`);
        console.log(`    7d ${pct(q.sevenDay?.used).padStart(3)}%   resets ${formatTime(q.sevenDay?.resetsAt)}`);
        if (q.extra) {
            const e = q.extra;
            console.log(`    extra usage ${e.enabled ? `on, ${money(e.used, e.currency)} of ${e.limit === null ? 'no limit' : money(e.limit, e.currency)}` : 'off'}`);
        }
        if (usage[row.account.id]?.error) console.log(`    usage api error: ${usage[row.account.id].error}`);
        console.log(`    last response seen ${q.lastSeen ? new Date(q.lastSeen).toLocaleString() : 'never'}`);
    }
    for (const a of accounts.filter(x => x.disabled)) console.log(`\n- ${a.email}  [disabled]`);
    if (problems) process.exitCode = 1;
}

async function dumpJson(args) {
    const cfg = loadConfig();
    const { state, meta } = await collectQuotaState(cfg, args[0] || null);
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

/** Copy `file` to a unique `<file>.bak-<timestamp>[-n]` before it is overwritten. */
function backup(file) {
    if (!fs.existsSync(file)) return null;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    let dest = `${file}.bak-${stamp}`;
    for (let n = 2; fs.existsSync(dest); n++) dest = `${file}.bak-${stamp}-${n}`;
    fs.copyFileSync(file, dest);
    return dest;
}

async function promptForKey() {
    if (!process.stdin.isTTY) return '';
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
        return (await rl.question('CLIProxyAPI management key (management.secret-key in config.yaml): ')).trim();
    } finally {
        rl.close();
    }
}

async function setup(args) {
    const flags = parseFlags(args);
    const cfg = loadConfig();
    const saved = readJson(cfg.configFile, {}) || {};
    const say = msg => console.log(msg);

    // 1. connection. A key that only comes from CPA_MANAGEMENT_KEY stays in the environment.
    const baseUrl = flags['base-url'] || saved.baseUrl || process.env.ANTHROPIC_BASE_URL || DEFAULT_BASE_URL;
    const keyToSave = typeof flags.key === 'string' ? flags.key : (saved.managementKey || (process.env.CPA_MANAGEMENT_KEY ? '' : await promptForKey()));
    const key = keyToSave || process.env.CPA_MANAGEMENT_KEY || '';
    if (!key) throw new Error('a management key is required: pass --key <key> or set CPA_MANAGEMENT_KEY');

    const probe = withConnection({ ...cfg, requestTimeoutMs: 5000 }, baseUrl, key);
    try {
        const accounts = parseAuthFiles(await management(probe, 'GET', '/auth-files'), cfg.provider);
        say(`ok  connected to ${probe.baseUrl} — ${accounts.length} ${cfg.provider} account(s)`);
    } catch (error) {
        if (!flags['skip-check']) throw new Error(`could not reach the Management API at ${probe.baseUrl}: ${error.message} (use --skip-check to save anyway)`);
        say(`!!  could not reach ${probe.baseUrl} (${error.message}); saving anyway`);
    }
    const nextConfig = { ...saved, baseUrl: probe.baseUrl };
    if (keyToSave) nextConfig.managementKey = keyToSave;
    else delete nextConfig.managementKey;
    if (JSON.stringify(nextConfig) !== JSON.stringify(saved)) {
        const old = backup(cfg.configFile);
        writeJsonAtomic(cfg.configFile, nextConfig, { pretty: true, mode: 0o600 });
        say(`ok  wrote ${cfg.configFile}${old ? ` (backup: ${old})` : ''}${keyToSave ? '' : ' — key read from CPA_MANAGEMENT_KEY, not saved'}`);
    } else {
        say(`ok  ${cfg.configFile} unchanged`);
    }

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
            if (flags['no-pool']) layout.lines = layout.lines.filter(line => !hasPoolLine({ lines: [line] }));
            say(`ok  no ccstatusline layout at ${source}; using the default one`);
        }
        const old = backup(target);
        if (old) say(`      previous layout saved as ${old}`);
        writeJsonAtomic(target, layout, { pretty: true });
        say(`ok  wrote ${target}`);
    }

    // 3. Claude Code
    const command = `node "${SCRIPT.replace(/\\/g, '/')}"`;
    const settingsFile = claudeSettingsPath();
    if (flags.install) {
        const settings = readJson(settingsFile, {}) || {};
        const old = backup(settingsFile);
        settings.statusLine = { ...(settings.statusLine || {}), type: 'command', command, padding: settings.statusLine?.padding ?? 0 };
        writeJsonAtomic(settingsFile, settings, { pretty: true });
        say(`ok  statusLine set in ${settingsFile}${old ? ` (backup: ${old})` : ''}`);
    } else {
        say(`\nAdd this to ${settingsFile} (or re-run with --install):\n`);
        say(JSON.stringify({ statusLine: { type: 'command', command, padding: 0 } }, null, 2));
    }
    say('\nRun `node cpa-statusline.mjs doctor` to check everything.');
}

function help() {
    console.log(`cpa-statusline — ccstatusline for Claude Code behind CLIProxyAPI

usage: node cpa-statusline.mjs [command]

  (no command)       render the status line (reads Claude Code's JSON on stdin)
  setup [options]    write config + layout, optionally wire up Claude Code
      --key <key>        CLIProxyAPI management key (or env CPA_MANAGEMENT_KEY, which is not saved)
      --base-url <url>   CLIProxyAPI URL (default: ANTHROPIC_BASE_URL or ${DEFAULT_BASE_URL})
      --from <file>      ccstatusline layout to convert (default: ~/.config/ccstatusline/settings.json)
      --no-pool          don't add the pool line
      --install          set statusLine in Claude Code's settings.json (backs it up first)
      --force            regenerate the layout even if it exists (the old one is backed up)
      --skip-check       save the config even if CPA can't be reached
  doctor [model]     check the setup and print every account's quota
  json [model]       print the injected rate_limits and placeholder values
  demo               render with made-up accounts
  refresh            refresh the usage cache now (normally runs in the background)`);
}

const commands = { setup, doctor, json: dumpJson, demo, refresh, help, '--help': help, '-h': help };
const [name, ...rest] = process.argv.slice(2);
const command = commands[name] || render;
command(rest).catch((error) => {
    if (command === render) process.stdout.write(`cpa-statusline: ${errorText(error)}`);
    else { console.error(`error: ${errorText(error)}`); process.exitCode = 1; }
});
