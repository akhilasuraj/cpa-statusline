// End-to-end: a fake CLIProxyAPI Management API, a throwaway HOME, and the real ccstatusline.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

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

let server; let baseUrl; let home; let hits;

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
        assert.match(r.stdout, /4 claude account/);

        const config = JSON.parse(fs.readFileSync(path.join(home, '.config', 'cpa-statusline', 'config.json'), 'utf8'));
        assert.deepEqual(config, { baseUrl, managementKey: KEY });
        const layout = fs.readFileSync(path.join(ccDir, 'settings-cpa.json'), 'utf8');
        for (const p of ['account', 'overage', 'pool']) assert.ok(layout.includes(`{{cpa:${p}}}`));
        const claude = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
        assert.match(claude.statusLine.command, /cpa-statusline\.mjs"$/);
        assert.equal(claude.model, 'opus');
        assert.ok(fs.readdirSync(path.join(home, '.claude')).some(f => f.startsWith('settings.json.bak-')));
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

    it('demo renders without touching the network', async () => {
        const before = hits.length;
        const r = await run(['demo']);
        assert.equal(r.code, 0, r.stderr);
        assert.match(r.plain, /Account: work@example\.com/);
        assert.equal(hits.length, before);
    });
});
