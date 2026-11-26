import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';

import {
    accountQuota, buildState, isCoolingDown, parseAuthFiles, parseUsageBody,
    placeholderValues, rateLimitsFor, shortNames, toEpochSeconds, windowFromSignals
} from '../src/quota.mjs';

const fixture = name => JSON.parse(fs.readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));
const NOW = Date.parse('2026-11-25T18:20:00Z');
const accounts = parseAuthFiles(fixture('auth-files.json'));
const byEmail = email => accounts.find(a => a.email === email);
const usageBody = parseUsageBody(fixture('usage-body.json'));

describe('parseAuthFiles', () => {
    it('keeps only the requested provider and marks disabled accounts', () => {
        assert.deepEqual(accounts.map(a => a.email),
            ['first@example.com', 'first@other.org', 'third@example.com', 'off@example.com']);
        assert.equal(byEmail('off@example.com').disabled, true);
        assert.equal(parseAuthFiles(fixture('auth-files.json'), 'codex').length, 1);
    });

    it('accepts a bare array and garbage', () => {
        assert.equal(parseAuthFiles([{ auth_index: 'x', provider: 'claude' }]).length, 1);
        assert.deepEqual(parseAuthFiles(null), []);
        assert.deepEqual(parseAuthFiles({ files: [null, 1, {}] }), []);
    });
});

describe('time and header parsing', () => {
    it('toEpochSeconds handles seconds, milliseconds, ISO and junk', () => {
        assert.equal(toEpochSeconds('1795640400'), 1795640400);
        assert.equal(toEpochSeconds(1795640400000), 1795640400);
        assert.equal(toEpochSeconds('2026-11-25T21:00:00.353436+00:00'), 1795640400);
        assert.equal(toEpochSeconds('soon'), null);
        assert.equal(toEpochSeconds(null), null);
    });

    it('windowFromSignals converts fractions to percentages', () => {
        const w = windowFromSignals(byEmail('third@example.com').signals, '5h');
        assert.deepEqual(w, { used: 31, resetsAt: 1795640400, status: null });
        assert.equal(windowFromSignals({}, '5h'), null);
    });

    it('parseUsageBody falls back to the limits list', () => {
        const body = { limits: [{ kind: 'session', percent: 12, resets_at: 1795640400 }, { kind: 'weekly_all', percent: 3 }] };
        const parsed = parseUsageBody(body);
        assert.deepEqual(parsed.fiveHour, { used: 12, resetsAt: 1795640400 });
        assert.deepEqual(parsed.sevenDay, { used: 3, resetsAt: null });
        assert.equal(parsed.sevenDayOpus, null);
    });

    it('parseUsageBody reads windows and extra usage', () => {
        assert.deepEqual(usageBody.fiveHour, { used: 33, resetsAt: 1795640400 });
        assert.equal(usageBody.sevenDayOpus, null);
        assert.equal(usageBody.sevenDaySonnet.used, 4);
        assert.deepEqual(usageBody.extra, { enabled: true, limit: 5000, used: 1234, currency: 'USD', spendLimitReached: false });
    });
});

describe('accountQuota', () => {
    const third = byEmail('third@example.com');

    it('prefers the per-model headers for the current model', () => {
        assert.equal(accountQuota(third, null, 'claude-sonnet-5', NOW).fiveHour.used, 27);
        assert.equal(accountQuota(third, null, 'claude-opus-5-5', NOW).fiveHour.used, 31);
        assert.equal(accountQuota(third, null, 'some-other-model', NOW).fiveHour.used, 31);
    });

    it('uses the usage API when it is newer than the headers', () => {
        const newer = { at: Date.parse('2026-11-25T18:19:00Z'), data: usageBody };
        const older = { at: Date.parse('2026-11-25T18:00:00Z'), data: usageBody };
        assert.equal(accountQuota(third, newer, 'claude-opus-5-5', NOW).fiveHour.used, 33);
        assert.equal(accountQuota(third, older, 'claude-opus-5-5', NOW).fiveHour.used, 31);
        assert.equal(accountQuota(third, older, null, NOW).sevenDaySonnet.used, 4);
    });

    it('falls back to the usage API for idle accounts', () => {
        const q = accountQuota(byEmail('first@example.com'), { at: NOW, data: usageBody }, null, NOW);
        assert.equal(q.fiveHour.used, 33);
        assert.equal(q.lastSeen, 0);
    });

    it('matches per-model headers despite context and date suffixes', () => {
        assert.equal(accountQuota(third, null, 'claude-sonnet-5[1m]', NOW).fiveHour.used, 27);
        assert.equal(accountQuota(third, null, 'claude-sonnet-5-20261001', NOW).fiveHour.used, 27);
    });

    it('reports when the current model was last seen, not any model', () => {
        assert.equal(accountQuota(third, null, 'claude-sonnet-5', NOW).lastSeen, Date.parse('2026-11-25T18:13:09Z'));
    });

    it('rolls over the per-model weekly windows too', () => {
        const q = accountQuota(third, { at: 0, data: usageBody }, null, (1795723200 + 1) * 1000);
        assert.deepEqual([q.sevenDaySonnet.used, q.sevenDaySonnet.resetsAt], [0, null]);
    });

    it('zeroes a window whose reset time has passed', () => {
        const later = 1795640400 * 1000 + 1000;
        const q = accountQuota(third, null, null, later);
        assert.deepEqual([q.fiveHour.used, q.fiveHour.resetsAt], [0, null]);
        assert.equal(q.sevenDay.used, 17);
    });
});

describe('isCoolingDown', () => {
    const second = byEmail('first@other.org');

    it('applies a model-scoped cooldown only to that model', () => {
        assert.equal(isCoolingDown(second, 'claude-opus-5-5', NOW), true);
        assert.equal(isCoolingDown(second, 'claude-sonnet-5', NOW), false);
        assert.equal(isCoolingDown(second, null, NOW), false, 'no model → not account-wide');
        assert.equal(isCoolingDown(second, 'claude-opus-5-5[1m]', NOW), true, 'suffixes are ignored');
        assert.equal(isCoolingDown(second, 'CLAUDE-OPUS-5-5', NOW), true);
    });

    it('ignores expired cooldowns', () => {
        assert.equal(isCoolingDown(second, 'claude-opus-5-5', Date.parse('2026-11-25T20:00:01Z')), false);
    });

    it('treats credential cooldowns and unavailable accounts as cooling', () => {
        const base = { cooldowns: [], unavailable: false };
        assert.equal(isCoolingDown({ ...base, cooldowns: [{ scope: 'credential', remaining_seconds: 30 }] }, 'x', NOW), true);
        assert.equal(isCoolingDown({ ...base, cooldowns: [{ scope: 'credential', remaining_seconds: 0 }] }, 'x', NOW), false);
        assert.equal(isCoolingDown({ ...base, unavailable: true }, 'x', NOW), true);
        assert.equal(isCoolingDown(base, 'x', NOW), false);
    });

    it('expires a cooldown that only had remaining_seconds once that time has passed', () => {
        const raw = { auth_index: 'z', provider: 'claude', cooldowns: [{ scope: 'credential', remaining_seconds: 60 }] };
        const [account] = parseAuthFiles([raw], 'claude', NOW);
        assert.equal(isCoolingDown(account, null, NOW + 30_000), true);
        assert.equal(isCoolingDown(account, null, NOW + 61_000), false);
    });
});

describe('buildState', () => {
    it('picks the account that answered last and skips disabled ones', () => {
        const state = buildState(accounts, {}, 'claude-opus-5-5', NOW);
        assert.equal(state.active.account.email, 'third@example.com');
        assert.equal(state.rows.length, 3);
    });

    it('moves on from an account that went into cooldown after answering', () => {
        const coolingThird = accounts.map(a => (a.email === 'third@example.com'
            ? { ...a, cooldowns: [{ scope: 'credential', retry_at: '2026-11-25T19:00:00Z' }] } : a));
        const state = buildState(coolingThird, {}, 'claude-sonnet-5', NOW);
        assert.equal(state.active.account.email, 'first@other.org');
        const allCooling = coolingThird.map(a => ({ ...a, unavailable: true }));
        assert.equal(buildState(allCooling, {}, null, NOW).active.account.email, 'third@example.com');
    });

    it('does not pick an account in error state while another is usable', () => {
        const erroring = accounts.map(a => (a.email === 'third@example.com' ? { ...a, status: 'error' } : a));
        assert.notEqual(buildState(erroring, {}, 'claude-sonnet-5', NOW).active.account.email, 'third@example.com');
    });

    it('falls back to the highest priority when nothing has been seen', () => {
        const fresh = accounts.map(a => ({ ...a, observedAt: 0, modelSignals: {}, priority: a.email === 'first@other.org' ? 5 : 0 }));
        assert.equal(buildState(fresh, {}, null, NOW).active.account.email, 'first@other.org');
        assert.equal(buildState([], {}, null, NOW).active, null);
    });
});

describe('output', () => {
    it('shortNames disambiguates equal local parts', () => {
        assert.deepEqual(shortNames(accounts.slice(0, 3)), ['first@example', 'first@other', 'third']);
    });

    it('rateLimitsFor matches the Claude Code payload shape', () => {
        const state = buildState(accounts, { 'aaaa000000000003': { at: 0, data: usageBody } }, 'claude-opus-5-5', NOW);
        assert.deepEqual(rateLimitsFor(state), {
            five_hour: { used_percentage: 31, resets_at: 1795640400 },
            seven_day: { used_percentage: 17, resets_at: 1795723200 },
            seven_day_sonnet: { used_percentage: 4, resets_at: 1795723200 }
        });
        assert.equal(rateLimitsFor(null), null);
    });

    it('placeholderValues describes account, overage and pool', () => {
        const usage = { 'aaaa000000000003': { at: 0, data: usageBody } };
        const v = placeholderValues(buildState(accounts, usage, 'claude-opus-5-5', NOW), {}, NOW);
        assert.equal(v.account, 'Account: third@example.com');
        assert.equal(v.overage, 'Overage Left: $37.66');
        assert.equal(v.pool, 'Pool 5h/7d%: ○ first@example –/–  ⏸ first@other 100/40  ● third 31/17');
        assert.equal(v.accounts, '3');
    });

    it('placeholderValues covers disabled overage, header-only data, stale and offline', () => {
        const off = { at: 0, data: { ...usageBody, extra: { ...usageBody.extra, enabled: false } } };
        assert.equal(placeholderValues(buildState(accounts, { 'aaaa000000000003': off }, null, NOW), {}, NOW).overage, 'Overage Left: off');
        const headerOnly = placeholderValues(buildState(accounts, {}, null, NOW), { stale: true }, NOW);
        assert.equal(headerOnly.overage, 'Overage: off');
        assert.equal(headerOnly.account, 'Account: third@example.com ~');
        assert.equal(placeholderValues(null, { error: 'ECONNREFUSED' }).account, 'CPA: offline');
        assert.equal(placeholderValues(null, {}).account, '');
    });
});
