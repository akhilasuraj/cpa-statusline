// Fake pool used by `cpa-statusline demo` (README screenshot) — no real accounts involved.

import { normalizeAccount } from './quota.mjs';

export function demoData(now = Date.now()) {
    const sec = Math.round(now / 1000);
    const seen = new Date(now - 20_000).toISOString();
    const headers = (five, seven, fiveReset, sevenReset) => ({
        'Anthropic-Ratelimit-Unified-5h-Utilization': String(five),
        'Anthropic-Ratelimit-Unified-5h-Reset': String(sec + fiveReset),
        'Anthropic-Ratelimit-Unified-7d-Utilization': String(seven),
        'Anthropic-Ratelimit-Unified-7d-Reset': String(sec + sevenReset),
        'Anthropic-Ratelimit-Unified-Overage-Status': 'rejected'
    });
    const raw = [
        { auth_index: 'a1', email: 'work@example.com', provider: 'claude', status: 'active',
            quota: { observed_at: seen, signals: headers(0.42, 0.27, 2 * 3600 + 38 * 60, 26 * 3600) } },
        { auth_index: 'a2', email: 'personal@example.com', provider: 'claude', status: 'active',
            cooldowns: [{ scope: 'credential', reason: 'quota', retry_at: new Date(now + 3600_000).toISOString() }],
            quota: { observed_at: new Date(now - 3 * 3600_000).toISOString(), signals: headers(1, 0.64, 3600, 3 * 86400) } },
        { auth_index: 'a3', email: 'side@example.org', provider: 'claude', status: 'active', quota: { signals: {} } }
    ];
    const usage = {
        a3: { at: now - 60_000, data: { fiveHour: { used: 0, resetsAt: null }, sevenDay: { used: 8, resetsAt: sec + 5 * 86400 },
            sevenDayOpus: null, sevenDaySonnet: null,
            extra: { enabled: false, limit: null, used: null, currency: 'USD', spendLimitReached: false } } }
    };
    const payload = {
        session_id: '00000000-0000-0000-0000-000000000000',
        cwd: '~/projects/demo',
        workspace: { current_dir: '~/projects/demo', project_dir: '~/projects/demo' },
        model: { id: 'claude-opus-5-5', display_name: 'Opus 5.5' },
        effort: { level: 'medium' },
        cost: { total_cost_usd: 3.46 },
        context_window: {
            context_window_size: 1000000, used_percentage: 12,
            current_usage: { input_tokens: 1000, cache_read_input_tokens: 110000, cache_creation_input_tokens: 9000, output_tokens: 500 }
        }
    };
    return { accounts: raw.map(normalizeAccount), usage, payload };
}
