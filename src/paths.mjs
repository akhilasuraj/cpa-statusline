import os from 'node:os';
import path from 'node:path';

// ccstatusline always keeps its settings in ~/.config/ccstatusline (on every platform),
// so this tool keeps its config next to it for consistency.

export function configPath({ env = process.env, home = os.homedir() } = {}) {
    return env.CPA_STATUSLINE_CONFIG || path.join(home, '.config', 'cpa-statusline', 'config.json');
}

export function ccstatuslineSettingsDir({ home = os.homedir() } = {}) {
    return path.join(home, '.config', 'ccstatusline');
}

export function cacheDir({ platform = process.platform, env = process.env, home = os.homedir() } = {}) {
    if (env.CPA_STATUSLINE_CACHE_DIR) return env.CPA_STATUSLINE_CACHE_DIR;
    if (platform === 'win32') return path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'cpa-statusline');
    if (platform === 'darwin') return path.join(home, 'Library', 'Caches', 'cpa-statusline');
    return path.join(env.XDG_CACHE_HOME || path.join(home, '.cache'), 'cpa-statusline');
}

/** Claude Code's user settings file (honours CLAUDE_CONFIG_DIR). */
export function claudeSettingsPath({ env = process.env, home = os.homedir() } = {}) {
    return path.join(env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'), 'settings.json');
}

/**
 * The statusLine command for Claude Code, depending on how this script was started:
 * through npx (its cache is temporary, so run npx again), from a global npm install
 * (the `cpa-statusline` bin is on PATH), or from a git checkout (run the file).
 */
export function statusLineCommand(script, { globalRoot = null } = {}) {
    const p = script.replace(/\\/g, '/');
    if (/\/_npx\/[^/]+\/node_modules\/cpa-statusline\//.test(p)) return 'npx -y cpa-statusline@latest';
    const root = globalRoot?.replace(/\\/g, '/').replace(/\/+$/, '');
    if (root && p.toLowerCase().startsWith(`${root.toLowerCase()}/cpa-statusline/`)) return 'cpa-statusline';
    return `node "${p}"`;
}
