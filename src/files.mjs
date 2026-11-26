// Small file helpers shared by the CLI and the CPA client.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function errorText(error) {
    return String(error?.message || error);
}

/** Parsed JSON, or `fallback` when the file is missing, unreadable, invalid or `null`. */
export function readJson(file, fallback = null) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')) ?? fallback; } catch { return fallback; }
}

/** Like readJson, but tells "missing" apart from "exists and is broken". */
export function inspectJson(file) {
    if (!fs.existsSync(file)) return { exists: false, value: null };
    try {
        return { exists: true, value: JSON.parse(fs.readFileSync(file, 'utf8')) };
    } catch (error) {
        return { exists: true, value: null, error: errorText(error) };
    }
}

/** Write via a temp file + rename so readers never see half a file. `mode` applies on POSIX. */
export function writeJsonAtomic(file, value, { pretty = false, mode } = {}) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(value, null, pretty ? 2 : 0) + (pretty ? '\n' : ''), mode ? { mode } : undefined);
    fs.renameSync(tmp, file);
}

/** Copy `file` to a unique `<file>.bak-<timestamp>[-n]`; returns the copy's path, or null if there was no file. */
export function backupFile(file) {
    if (!fs.existsSync(file)) return null;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    let dest = `${file}.bak-${stamp}`;
    for (let n = 2; fs.existsSync(dest); n++) dest = `${file}.bak-${stamp}-${n}`;
    fs.copyFileSync(file, dest);
    return dest;
}

/** Expand a leading `~` (as written in JSON config files) to the home directory. */
export function expandHome(p, home = os.homedir()) {
    if (typeof p !== 'string') return p;
    return p === '~' || p.startsWith('~/') || p.startsWith('~\\') ? path.join(home, p.slice(1)) : p;
}
