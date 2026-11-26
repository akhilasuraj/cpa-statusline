// Renders `cpa-statusline demo` (fake accounts) and converts its ANSI output to
// docs/screenshot.svg for the README.  Usage: node scripts/screenshot.mjs

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const out = spawnSync(process.execPath, [path.join(ROOT, 'cpa-statusline.mjs'), 'demo'], {
    encoding: 'utf8', env: { ...process.env, COLUMNS: '200', FORCE_COLOR: '2' }
}).stdout;

function xterm256(n) {
    const base = ['#000000', '#cd0000', '#00cd00', '#cdcd00', '#0000ee', '#cd00cd', '#00cdcd', '#e5e5e5',
        '#7f7f7f', '#ff0000', '#00ff00', '#ffff00', '#5c5cff', '#ff00ff', '#00ffff', '#ffffff'];
    if (n < 16) return base[n];
    if (n < 232) {
        const i = n - 16; const v = [0, 95, 135, 175, 215, 255];
        const c = [v[Math.floor(i / 36)], v[Math.floor(i / 6) % 6], v[i % 6]];
        return `#${c.map(x => x.toString(16).padStart(2, '0')).join('')}`;
    }
    const g = 8 + (n - 232) * 10;
    return `#${g.toString(16).padStart(2, '0').repeat(3)}`;
}

const DEFAULT_FG = '#d0d0d0';
const lines = out.replace(/ /g, ' ').split('\n').filter(l => l.replace(/\x1b\[[0-9;]*m/g, '').trim());
const rows = lines.map((line) => {
    const spans = []; let fg = DEFAULT_FG; let dim = false; let buf = '';
    const flush = () => { if (buf) spans.push({ text: buf, fg, dim }); buf = ''; };
    for (const part of line.split(/(\x1b\[[0-9;]*m)/)) {
        const m = part.match(/^\x1b\[([0-9;]*)m$/);
        if (!m) { buf += part; continue; }
        flush();
        const codes = m[1].split(';').map(Number);
        for (let i = 0; i < codes.length; i++) {
            const c = codes[i];
            if (c === 0) { fg = DEFAULT_FG; dim = false; } else if (c === 2) dim = true;
            else if (c === 22) dim = false;
            else if (c === 39) fg = DEFAULT_FG;
            else if (c === 38 && codes[i + 1] === 5) { fg = xterm256(codes[i + 2]); i += 2; }
            else if (c >= 30 && c <= 37) fg = xterm256(c - 30);
            else if (c >= 90 && c <= 97) fg = xterm256(c - 90 + 8);
        }
    }
    flush();
    return spans;
});

const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const CH = 8.4; const LH = 22; const PAD = 18;
const width = Math.ceil(Math.max(...rows.map(r => r.reduce((n, s) => n + [...s.text].length, 0))) * CH + PAD * 2);
const height = rows.length * LH + PAD * 2 + 26;
const body = rows.map((spans, i) => {
    const tspans = spans.map(s => `<tspan fill="${s.fg}"${s.dim ? ' opacity="0.6"' : ''}>${esc(s.text)}</tspan>`).join('');
    return `<text x="${PAD}" y="${PAD + 26 + LH * (i + 0.75)}" xml:space="preserve">${tspans}</text>`;
}).join('\n  ');

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <rect width="100%" height="100%" rx="8" fill="#1e1e1e"/>
  <circle cx="20" cy="18" r="5" fill="#ff5f56"/><circle cx="38" cy="18" r="5" fill="#ffbd2e"/><circle cx="56" cy="18" r="5" fill="#27c93f"/>
  <g font-family="ui-monospace, 'Cascadia Mono', Menlo, Consolas, monospace" font-size="14">
  ${body}
  </g>
</svg>
`;
fs.mkdirSync(path.join(ROOT, 'docs'), { recursive: true });
fs.writeFileSync(path.join(ROOT, 'docs', 'screenshot.svg'), svg);
console.log(`wrote docs/screenshot.svg (${rows.length} lines)`);
