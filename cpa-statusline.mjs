#!/usr/bin/env node
// cpa-statusline — Claude Code status line for sessions routed through CLIProxyAPI (CPA).
// See README.md. Commands: (none) render | setup | doctor | json | demo | refresh | help

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

import {
    DEFAULT_BASE_URL, fetchAccounts, getAccounts, kickBackgroundRefresh, loadConfig, readUsage,
    refreshUsage, runRefreshCommand, withConnection
} from './src/cpa.mjs';
import { demoData } from './src/demo.mjs';
import { backupFile, errorText, inspectJson, readJson, writeJsonAtomic } from './src/files.mjs';
import { convertLayout, defaultLayout, hasPoolLine, writeMaterializedSettings } from './src/layout.mjs';
import { ccstatuslineSettingsDir, claudeSettingsPath, statusLineCommand } from './src/paths.mjs';
import {
    WINDOWS, accountMark, buildState, isCoolingDown, money, pct, placeholderValues, rateLimitsFor
} from './src/quota.mjs';

const SCRIPT = fileURLToPath(import.meta.url);

const isPlainObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);

function modelIdOf(payload) {
    const m = payload?.model;
    return typeof m === 'string' ? m : m?.id || null;
}

/** The ccstatusline this package depends on, wherever npm put it (nested, hoisted or in the npx cache). */
function ccstatuslinePath(cfg) {
    if (cfg.ccstatuslineScript) return cfg.ccstatuslineScript;
    try { return fileURLToPath(import.meta.resolve('ccstatusline')); } catch { return 'ccstatusline (not installed — run npm install)'; }
}

/**
 * npm's global node_modules, to tell a global install apart from a checkout. Only used by setup.
 * Resolved through links, because version managers (nvm, nvm-windows, volta) link it while
 * this script sees its real path.
 */
function npmGlobalRoot() {
    // One command string: on Windows npm is a .cmd, which needs a shell.
    const r = spawnSync('npm root -g', { encoding: 'utf8', shell: true, windowsHide: true, timeout: 15000 });
    if (r.status !== 0) return null;
    const root = r.stdout.trim();
    try { return fs.realpathSync(root); } catch { return root; }
}

/** How to run this tool again from a terminal, for the hints setup prints. */
function selfCommand(statusLine) {
    return statusLine.startsWith('npx ') ? 'npx -y cpa-statusline@latest' : statusLine;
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
    await runRefreshCommand(loadConfig(), args);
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
    const line = (mark, label, value) => console.log(`${mark} ${label.padEnd(20)} ${value}`);
    const check = (ok, label, value) => {
        if (!ok) problems++;
        line(ok ? 'ok ' : 'XX ', label, value);
    };
    const info = (label, value) => line('   ', label, value);

    check(fs.existsSync(cfg.configFile) || Boolean(process.env.CPA_MANAGEMENT_KEY), 'config file', cfg.configFile);
    check(Boolean(cfg.managementKey), 'management key', cfg.managementKey ? 'set' : 'missing — run `cpa-statusline setup`');
    info('management url', cfg.managementUrl);
    check(fs.existsSync(ccstatuslinePath(cfg)), 'ccstatusline', ccstatuslinePath(cfg));
    check(fs.existsSync(cfg.ccstatuslineSettings), 'layout', cfg.ccstatuslineSettings);
    info('cache dir', cfg.cacheDir);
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
        for (const w of WINDOWS) {
            if (q[w.key]) console.log(`    ${w.label.padEnd(9)} ${pct(q[w.key].used).padStart(3)}%   resets ${formatTime(q[w.key].resetsAt)}`);
        }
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

async function promptForKey() {
    if (!process.stdin.isTTY) return '';
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
        return (await rl.question('CLIProxyAPI management key (management.secret-key in config.yaml): ')).trim();
    } finally {
        rl.close();
    }
}

/** Write `value` to `file` only if it differs; back the old file up first. Returns a status line. */
function writeIfChanged(file, value, options) {
    if (JSON.stringify(readJson(file)) === JSON.stringify(value)) return `ok  ${file} unchanged`;
    const old = backupFile(file);
    writeJsonAtomic(file, value, { pretty: true, ...options });
    return `ok  wrote ${file}${old ? ` (backup: ${old})` : ''}`;
}

async function setup(args) {
    const flags = parseFlags(args);
    const cfg = loadConfig();
    const saved = readJson(cfg.configFile, {});

    // 1. connection. A key that only comes from CPA_MANAGEMENT_KEY stays in the environment.
    const baseUrl = flags['base-url'] || saved.baseUrl || process.env.ANTHROPIC_BASE_URL || DEFAULT_BASE_URL;
    const keyToSave = typeof flags.key === 'string' ? flags.key : (saved.managementKey || (process.env.CPA_MANAGEMENT_KEY ? '' : await promptForKey()));
    const key = keyToSave || process.env.CPA_MANAGEMENT_KEY || '';
    if (!key) throw new Error('a management key is required: set CPA_MANAGEMENT_KEY, run setup in a terminal to be prompted, or pass --key <key>');

    const probe = withConnection({ ...cfg, requestTimeoutMs: 5000 }, baseUrl, key);
    try {
        const accounts = await fetchAccounts(probe);
        console.log(`ok  connected to ${probe.baseUrl} — ${accounts.length} Claude account(s)`);
    } catch (error) {
        if (!flags['skip-check']) throw new Error(`could not reach the Management API at ${probe.baseUrl}: ${errorText(error)} (use --skip-check to save anyway)`);
        console.log(`!!  could not reach ${probe.baseUrl} (${errorText(error)}); saving anyway`);
    }
    const nextConfig = { ...saved, baseUrl: probe.baseUrl };
    if (keyToSave) nextConfig.managementKey = keyToSave;
    else delete nextConfig.managementKey;
    console.log(writeIfChanged(cfg.configFile, nextConfig, { mode: 0o600 })
        + (keyToSave ? '' : ' — key read from CPA_MANAGEMENT_KEY, not saved'));

    // 2. layout
    const target = cfg.ccstatuslineSettings;
    if (fs.existsSync(target) && !flags.force) {
        console.log(`ok  kept existing layout ${target} (use --force to regenerate)`);
    } else {
        const source = typeof flags.from === 'string' ? flags.from : path.join(ccstatuslineSettingsDir(), 'settings.json');
        const original = readJson(source);
        let layout;
        if (original?.lines) {
            const { settings, changes } = convertLayout(original, { pool: !flags['no-pool'] });
            layout = settings;
            console.log(`ok  converted ${source}`);
            for (const c of changes) console.log(`      ${c}`);
        } else {
            layout = defaultLayout();
            if (flags['no-pool']) layout.lines = layout.lines.filter(line => !hasPoolLine({ lines: [line] }));
            console.log(`ok  no ccstatusline layout at ${source}; using the default one`);
        }
        console.log(writeIfChanged(target, layout));
        console.log('      this is a copy: after changing your ccstatusline layout, re-run `setup --force`');
    }

    // 3. Claude Code
    const command = statusLineCommand(SCRIPT, { globalRoot: npmGlobalRoot() });
    const settingsFile = claudeSettingsPath();
    if (flags.install) {
        const current = inspectJson(settingsFile);
        if (current.error || (current.exists && !isPlainObject(current.value))) {
            throw new Error(`${settingsFile} is not a valid settings object (${current.error || 'not an object'}); fix it, or add the statusLine below by hand`);
        }
        const settings = current.value || {};
        const statusLine = { ...(settings.statusLine || {}), type: 'command', command, padding: settings.statusLine?.padding ?? 0 };
        console.log(writeIfChanged(settingsFile, { ...settings, statusLine }).replace(/^ok {2}wrote/, 'ok  statusLine set in'));
    } else {
        console.log(`\nAdd this to ${settingsFile} (or re-run with --install):\n`);
        console.log(JSON.stringify({ statusLine: { type: 'command', command, padding: 0 } }, null, 2));
    }
    console.log(`\nRun \`${selfCommand(command)} doctor\` to check everything.`);
}

function help() {
    console.log(`cpa-statusline — ccstatusline for Claude Code behind CLIProxyAPI

usage: node cpa-statusline.mjs [command]

  (no command)       render the status line (reads Claude Code's JSON on stdin)
  setup [options]    write config + layout, optionally wire up Claude Code
      --key <key>        CLIProxyAPI management key. Prefer env CPA_MANAGEMENT_KEY (not saved) or
                         the interactive prompt, which keep the key out of your shell history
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
let command = name === undefined ? render : commands[name];
if (!command) {
    console.error(`error: unknown command "${name}"\n`);
    help();
    process.exit(2);
}
// Started by hand in a terminal, no payload is coming: show help instead of waiting on stdin.
if (command === render && process.stdin.isTTY) command = help;
Promise.resolve(command(rest)).catch((error) => {
    if (command === render) process.stdout.write(`cpa-statusline: ${errorText(error)}`);
    else { console.error(`error: ${errorText(error)}`); process.exitCode = 1; }
});
