// End-to-end: a fake CLIProxyAPI Management API, a throwaway HOME, and the real ccstatusline.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { acquireRefreshLock, cachePaths, loadConfig, refreshUsage, releaseRefreshLock } from '../src/cpa.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CLI = path.join(ROOT, 'cpa-statusline.mjs');
const KEY = 'test-management-key';
// Fixture reset/retry times are fixed dates; move them into the future so the
// end-to-end tests do not depend on when they run.
const nowSec = Math.round(Date.now() / 1000);
const iso = sec => new Date(sec * 1000).toISOString();
const SHIFTS = [
    ['1795640400', String(nowSec + 2 * 3600)],
    ['1795723200', String(nowSec + 26 * 3600)],
    ['2026-11-25T20:00:00Z', iso(nowSec + 3600)],
    ['2026-11-25T21:00:00.353436+00:00', iso(nowSec + 2 * 3600)],
    ['2026-11-26T20:00:00.353477+00:00', iso(nowSec + 26 * 3600)],
    ['2026-11-26T20:00:00+00:00', iso(nowSec + 26 * 3600)]
];
const fixture = (name) => {
    let text = fs.readFileSync(path.join(ROOT, 'test', 'fixtures', name), 'utf8');
    for (const [from, to] of SHIFTS) text = text.split(from).join(to);
    return text;
};

let server; let baseUrl; let home; let hits; let failUsage = false;

function run(args, { input = '', env = {} } = {}) {
    return new Promise((resolve) => {
        const child = spawn(process.execPath, [CLI, ...args], {
            env: {
                ...process.env,
                HOME: home, USERPROFILE: home,
                CPA_STATUSLINE_CACHE_DIR: path.join(home, 'cache'),
                CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
                CPA_MANAGEMENT_KEY: '', ANTHROPIC_BASE_URL: baseUrl, COLUMNS: '200',
                ...env
            }
        });
        let stdout = ''; let stderr = '';
        child.stdout.on('data', d => { stdout += d; });
        child.stderr.on('data', d => { stderr += d; });
        child.on('close', code => resolve({ code, stdout, stderr, plain: stdout.replace(/\x1b\[[0-9;]*m/g, '').replace(/ /g, ' ') }));
        child.stdin.end(input);
    });
}

before(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'cpa-statusline-'));
    hits = [];
    server = http.createServer((req, res) => {
        let body = '';
        req.on('data', d => { body += d; });
        req.on('end', () => {
            hits.push({ method: req.method, url: req.url, body });
            if (req.headers.authorization !== `Bearer ${KEY}`) { res.writeHead(401).end('{}'); return; }
            res.setHeader('Content-Type', 'application/json');
            if (req.method === 'GET' && req.url === '/v0/management/auth-files') { res.end(fixture('auth-files.json')); return; }
            if (req.method === 'POST' && req.url === '/v0/management/api-call') {
                if (failUsage) { res.end(JSON.stringify({ status_code: 500, body: 'upstream error' })); return; }
                res.end(JSON.stringify({ status_code: 200, body: fixture('usage-body.json') }));
                return;
            }
            res.writeHead(404).end('{}');
        });
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
});

const payload = JSON.stringify({
    session_id: 's', cwd: os.tmpdir(), workspace: { current_dir: os.tmpdir() },
    model: { id: 'claude-opus-5-5', display_name: 'Opus 5.5' },
    cost: { total_cost_usd: 1.5 }
});

describe('cli', () => {
    it('setup refuses a wrong key', async () => {
        const r = await run(['setup', '--key', 'nope', '--base-url', baseUrl]);
        assert.equal(r.code, 1);
        assert.match(r.stderr, /HTTP 401/);
    });

    it('setup converts the ccstatusline layout and installs the status line', async () => {
        const ccDir = path.join(home, '.config', 'ccstatusline');
        fs.mkdirSync(ccDir, { recursive: true });
        fs.writeFileSync(path.join(ccDir, 'settings.json'), JSON.stringify({
            version: 4,
            lines: [
                [{ id: '1', type: 'model' }, { id: '2', type: 'separator' }, { id: '3', type: 'claude-account-email' }],
                [{ id: '4', type: 'session-usage' }, { id: '5', type: 'separator' }, { id: '6', type: 'extra-usage-remaining' }]
            ]
        }));
        fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
        fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ model: 'opus', statusLine: { type: 'command', command: 'npx -y ccstatusline@latest', padding: 0 } }));

        const r = await run(['setup', '--key', KEY, '--base-url', baseUrl, '--install']);
        assert.equal(r.code, 0, r.stderr);
        assert.match(r.stdout, /4 Claude account/);

        const config = JSON.parse(fs.readFileSync(path.join(home, '.config', 'cpa-statusline', 'config.json'), 'utf8'));
        assert.deepEqual(config, { baseUrl, managementKey: KEY });
        const layout = fs.readFileSync(path.join(ccDir, 'settings-cpa.json'), 'utf8');
        for (const p of ['account', 'overage', 'pool']) assert.ok(layout.includes(`{{cpa:${p}}}`));
        const claude = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
        assert.match(claude.statusLine.command, /cpa-statusline\.mjs"$/);
        assert.equal(claude.model, 'opus');
        if (process.platform !== 'win32') {
            assert.equal(fs.statSync(path.join(home, '.config', 'cpa-statusline', 'config.json')).mode & 0o777, 0o600);
        }
        assert.ok(fs.readdirSync(path.join(home, '.claude')).some(f => f.startsWith('settings.json.bak-')));
    });

    it('setup run again changes nothing and makes no new backups', async () => {
        const backups = () => [path.join(home, '.claude'), path.join(home, '.config', 'cpa-statusline')]
            .flatMap(dir => fs.readdirSync(dir).filter(f => f.includes('.bak-')));
        const count = backups().length;
        const r = await run(['setup', '--key', KEY, '--base-url', baseUrl, '--install', '--force']);
        assert.equal(r.code, 0, r.stderr);
        assert.match(r.stdout, /unchanged/);
        assert.equal(backups().length, count);
    });

    it('setup --install refuses to overwrite a settings.json it cannot parse', async () => {
        const claudeDir = path.join(home, 'broken-claude');
        fs.mkdirSync(claudeDir, { recursive: true });
        const settingsFile = path.join(claudeDir, 'settings.json');
        fs.writeFileSync(settingsFile, '{ "model": "opus", // a comment\n}');
        const r = await run(['setup', '--key', KEY, '--base-url', baseUrl, '--install'], { env: { CLAUDE_CONFIG_DIR: claudeDir } });
        assert.equal(r.code, 1);
        assert.match(r.stderr, /not a valid settings object/);
        assert.equal(fs.readFileSync(settingsFile, 'utf8'), '{ "model": "opus", // a comment\n}');
    });

    it('rejects an unknown command with exit code 2', async () => {
        const r = await run(['bogus']);
        assert.equal(r.code, 2);
        assert.match(r.stderr, /unknown command "bogus"/);
        assert.match(r.stdout, /usage:/);
    });

    it('renders quotas from the Management API through ccstatusline', async () => {
        const r = await run([], { input: payload });
        assert.equal(r.code, 0, r.stderr);
        assert.match(r.plain, /Account: third@example\.com/);
        assert.match(r.plain, /5h: 31\.0%/);
        assert.match(r.plain, /Pool 5h\/7d%: .*⏸ first@other 100\/40/);
        assert.ok(hits.some(h => h.url === '/v0/management/auth-files'));
    });

    it('refreshes usage in the background and then shows extra usage', async () => {
        const usageFile = path.join(home, 'cache', 'usage.json');
        for (let i = 0; i < 50 && !fs.existsSync(usageFile); i++) await new Promise(r => setTimeout(r, 100));
        const usage = JSON.parse(fs.readFileSync(usageFile, 'utf8'));
        assert.equal(Object.keys(usage).length, 3);
        const call = JSON.parse(hits.find(h => h.url === '/v0/management/api-call').body);
        assert.equal(call.url, 'https://api.anthropic.com/api/oauth/usage');
        assert.equal(call.header.Authorization, 'Bearer $TOKEN$');

        const r = await run([], { input: payload });
        assert.match(r.plain, /Overage Left: \$37\.66/);
    });

    it('keeps Claude Code payload rate_limits when they are present', async () => {
        const withLimits = JSON.parse(payload);
        withLimits.rate_limits = { five_hour: { used_percentage: 77, resets_at: Math.round(Date.now() / 1000) + 600 } };
        const r = await run([], { input: JSON.stringify(withLimits) });
        assert.match(r.plain, /5h: 77\.0%/);
    });

    it('shows CPA: offline when the proxy is down and nothing is cached', async () => {
        const r = await run([], {
            input: payload,
            env: { CPA_STATUSLINE_CACHE_DIR: path.join(home, 'empty-cache'), CPA_STATUSLINE_CONFIG: path.join(home, 'missing.json'), CPA_MANAGEMENT_KEY: KEY, ANTHROPIC_BASE_URL: 'http://127.0.0.1:9' }
        });
        assert.equal(r.code, 0);
        assert.match(r.plain, /CPA: offline/);
    });

    it('does not query CPA when Claude Code already sends rate_limits', async () => {
        const withLimits = JSON.parse(payload);
        withLimits.rate_limits = { five_hour: { used_percentage: 5, resets_at: nowSec + 600 } };
        const before = hits.length;
        await run([], { input: JSON.stringify(withLimits), env: { CPA_STATUSLINE_CACHE_DIR: path.join(home, 'cache-direct') } });
        assert.equal(hits.length, before);
    });

    it('survives input that is JSON but not an object', async () => {
        for (const input of ['"x"', '[1,2]', 'null', 'not json']) {
            const r = await run([], { input });
            assert.equal(r.code, 0);
            assert.doesNotMatch(r.stdout, /TypeError|Cannot (create|read|set) propert/, input);
        }
    });

    it('setup does not persist a key that only came from CPA_MANAGEMENT_KEY', async () => {
        const configFile = path.join(home, 'env-only', 'config.json');
        const r = await run(['setup', '--base-url', baseUrl], { env: { CPA_MANAGEMENT_KEY: KEY, CPA_STATUSLINE_CONFIG: configFile } });
        assert.equal(r.code, 0, r.stderr);
        assert.deepEqual(JSON.parse(fs.readFileSync(configFile, 'utf8')), { baseUrl });
    });

    it('setup --force alone does not save an unreachable CPA; --skip-check does', async () => {
        const configFile = path.join(home, 'offline', 'config.json');
        const env = { CPA_STATUSLINE_CONFIG: configFile };
        const forced = await run(['setup', '--key', KEY, '--base-url', 'http://127.0.0.1:9', '--force'], { env });
        assert.equal(forced.code, 1);
        assert.equal(fs.existsSync(configFile), false);
        const skipped = await run(['setup', '--key', KEY, '--base-url', 'http://127.0.0.1:9', '--skip-check'], { env });
        assert.equal(skipped.code, 0, skipped.stderr);
        assert.equal(JSON.parse(fs.readFileSync(configFile, 'utf8')).managementKey, KEY);
    });

    it('demo renders without touching the network', async () => {
        const before = hits.length;
        const r = await run(['demo']);
        assert.equal(r.code, 0, r.stderr);
        assert.match(r.plain, /Account: work@example\.com/);
        assert.equal(hits.length, before);
    });
});

describe('cache', () => {
    const cfgFor = dir => loadConfig({
        CPA_STATUSLINE_CONFIG: path.join(home, 'none.json'), CPA_STATUSLINE_CACHE_DIR: dir,
        CPA_MANAGEMENT_KEY: KEY, ANTHROPIC_BASE_URL: baseUrl
    });

    it('a failed usage fetch keeps the old data and its timestamp, and other entries', async () => {
        const cfg = cfgFor(path.join(home, 'cache-fail'));
        fs.mkdirSync(cfg.cacheDir, { recursive: true });
        const old = { at: 1000, checkedAt: 1000, data: { fiveHour: { used: 12, resetsAt: null } } };
        fs.writeFileSync(cachePaths(cfg).usage, JSON.stringify({ aaaa000000000003: old, unrelated: { at: 5 } }));
        failUsage = true;
        try {
            const { usage } = await refreshUsage(cfg);
            assert.equal(usage.aaaa000000000003.at, 1000);
            assert.deepEqual(usage.aaaa000000000003.data, old.data);
            assert.match(usage.aaaa000000000003.error, /usage HTTP 500/);
            assert.ok(usage.aaaa000000000003.checkedAt > Date.now() - 60_000);
            assert.deepEqual(usage.unrelated, { at: 5 });
        } finally {
            failUsage = false;
        }
    });

    it('the refresh lock is exclusive and recovers when abandoned', () => {
        const cfg = cfgFor(path.join(home, 'cache-lock'));
        assert.equal(acquireRefreshLock(cfg), true);
        assert.equal(acquireRefreshLock(cfg), false);
        const old = new Date(Date.now() - 5 * 60_000);
        fs.utimesSync(cachePaths(cfg).refreshLock, old, old);
        assert.equal(acquireRefreshLock(cfg), true);
        releaseRefreshLock(cfg);
        assert.equal(acquireRefreshLock(cfg), true);
        releaseRefreshLock(cfg);
    });
});
