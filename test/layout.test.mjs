import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { convertLayout, defaultLayout, materializeSettings, writeMaterializedSettings } from '../src/layout.mjs';
import { expandHome } from '../src/files.mjs';
import { cacheDir, statusLineCommand } from '../src/paths.mjs';

const sep = id => ({ id, type: 'separator' });
const text = (id, customText) => ({ id, type: 'custom-text', customText });

describe('materializeSettings', () => {
    const settings = {
        version: 4,
        lines: [
            [{ id: 'm', type: 'model' }, sep('s1'), text('a', '{{cpa:account}}'), sep('s2'), text('o', '{{cpa:overage}}')],
            [text('p', '{{cpa:pool}}')],
            [text('x', '{{cpa:overage}}'), sep('s3'), { id: 'c', type: 'session-cost' }]
        ]
    };

    it('fills placeholders', () => {
        const out = materializeSettings(settings, { account: 'Account: a@b.c', overage: 'Overage Left: off', pool: 'Pool' });
        assert.equal(out.lines[0][2].customText, 'Account: a@b.c');
        assert.equal(out.lines[0][4].customText, 'Overage Left: off');
        assert.equal(out.lines.length, 3);
    });

    it('drops empty widgets with their separator, and empty lines', () => {
        const out = materializeSettings(settings, { account: 'Account: a@b.c', overage: '', pool: '' });
        assert.deepEqual(out.lines.map(l => l.map(i => i.id)), [['m', 's1', 'a'], ['c']]);
    });

    it('does not touch the input or other custom text', () => {
        const input = { lines: [[text('t', 'hello'), sep('s'), text('a', '{{cpa:account}}')]] };
        const out = materializeSettings(input, {});
        assert.deepEqual(out.lines, [[text('t', 'hello')]]);
        assert.equal(input.lines[0].length, 3);
    });

    it('treats flex separators like separators and stops merges into dropped widgets', () => {
        const input = { lines: [[{ id: 'm', type: 'model', merge: true }, text('a', '{{cpa:account}}'),
            { id: 'f', type: 'flex-separator' }, text('o', '{{cpa:overage}}'), { id: 'f2', type: 'flex-separator' }, { id: 'c', type: 'session-cost' }]] };
        const out = materializeSettings(input, {});
        assert.deepEqual(out.lines[0].map(i => i.id), ['m', 'f2', 'c']);
        assert.equal(out.lines[0][0].merge, false);
    });

    it('keeps the separator of a dropped widget that was merged into the next one', () => {
        const input = { lines: [[{ id: 'm', type: 'model' }, sep('s'), { ...text('a', '{{cpa:account}}'), merge: true }, { id: 'c', type: 'session-cost' }]] };
        assert.deepEqual(materializeSettings(input, {}).lines[0].map(i => i.id), ['m', 's', 'c']);
    });

    it('drops a widget with text around placeholders that are all empty', () => {
        const input = { lines: [[{ id: 'm', type: 'model' }, sep('s'), text('a', 'Acct: {{cpa:account}}')]] };
        assert.deepEqual(materializeSettings(input, {}).lines[0].map(i => i.id), ['m']);
        assert.equal(materializeSettings(input, { account: 'x' }).lines[0][2].customText, 'Acct: x');
    });

    it('writes a stable content-hashed file per set of values', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpa-layout-'));
        try {
            const a = writeMaterializedSettings(dir, settings, { account: 'A' });
            assert.equal(writeMaterializedSettings(dir, settings, { account: 'A' }), a);
            assert.notEqual(writeMaterializedSettings(dir, settings, { account: 'B' }), a);
            assert.equal(JSON.parse(fs.readFileSync(a, 'utf8')).lines[0][2].customText, 'A');
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('never returns zero lines', () => {
        assert.deepEqual(materializeSettings({ lines: [[text('a', '{{cpa:account}}')]] }, {}).lines, [[]]);
    });
});

describe('convertLayout', () => {
    const original = {
        version: 4,
        lines: [
            [{ id: 'cwd', type: 'current-working-dir' }, sep('s1'),
                { id: 'em', type: 'claude-account-email', dim: true }, sep('s2'),
                { id: 'xr', type: 'extra-usage-remaining', color: 'yellow' }, sep('s3'),
                { id: 'xu', type: 'extra-usage-used' }],
            [{ id: 'r', type: 'reset-timer' }]
        ]
    };

    it('swaps OAuth-only widgets for placeholders and adds a pool line', () => {
        const { settings, changes } = convertLayout(original);
        assert.deepEqual(settings.lines[0].map(i => i.customText || i.type),
            ['current-working-dir', 'separator', '{{cpa:account}}', 'separator', '{{cpa:overage}}']);
        assert.equal(settings.lines[0][2].color, 'blue');
        assert.equal(settings.lines[0][2].dim, true);
        assert.equal(settings.lines[0][4].color, 'yellow');
        assert.equal(settings.lines[2][0].customText, '{{cpa:pool}}');
        assert.equal(changes.length, 4);
        assert.equal(original.lines[0][2].type, 'claude-account-email');
    });

    it('is idempotent', () => {
        const once = convertLayout(original).settings;
        const twice = convertLayout(once);
        assert.deepEqual(twice.settings, once);
        assert.deepEqual(twice.changes, []);
    });

    it('can skip the pool line', () => {
        assert.equal(convertLayout(original, { pool: false }).settings.lines.length, 2);
    });

    it('produces a default layout that uses every placeholder', () => {
        const json = JSON.stringify(defaultLayout());
        for (const p of ['account', 'overage', 'pool']) assert.ok(json.includes(`{{cpa:${p}}}`));
        assert.ok(json.includes('"session-name"'));
    });

    it('ships a complete ccstatusline settings file and hands out copies', () => {
        const layout = defaultLayout();
        assert.equal(layout.flexMode, 'full-minus-40');
        assert.equal(layout.powerline.enabled, false);
        layout.lines.length = 0;
        assert.equal(defaultLayout().lines.length, 4);
    });
});

describe('cacheDir', () => {
    it('follows platform conventions', () => {
        const home = '/home/u';
        assert.match(cacheDir({ platform: 'win32', env: { LOCALAPPDATA: 'C:\\L' }, home }), /^C:\\L[\\/]cpa-statusline$/);
        assert.match(cacheDir({ platform: 'darwin', env: {}, home }), /Library[\\/]Caches[\\/]cpa-statusline$/);
        assert.match(cacheDir({ platform: 'linux', env: { XDG_CACHE_HOME: '/x' }, home }), /^[\\/]x[\\/]cpa-statusline$/);
        assert.match(cacheDir({ platform: 'linux', env: {}, home }), /\.cache[\\/]cpa-statusline$/);
        assert.equal(cacheDir({ platform: 'linux', env: { CPA_STATUSLINE_CACHE_DIR: '/c' }, home }), '/c');
    });
});

describe('expandHome', () => {
    it('expands a leading ~ only', () => {
        assert.equal(expandHome('~/a/b.json', '/h'), path.join('/h', 'a/b.json'));
        assert.equal(expandHome('~', '/h'), path.join('/h'));
        assert.equal(expandHome('/x/~/y', '/h'), '/x/~/y');
        assert.equal(expandHome('~user/x', '/h'), '~user/x');
        assert.equal(expandHome(null, '/h'), null);
    });
});

describe('statusLineCommand', () => {
    it('matches how the script was started', () => {
        assert.equal(statusLineCommand(String.raw`C:\Users\u\AppData\Local\npm-cache\_npx\1a2b\node_modules\cpa-statusline\cpa-statusline.mjs`),
            'npx -y cpa-statusline@latest');
        assert.equal(statusLineCommand('/usr/lib/node_modules/cpa-statusline/cpa-statusline.mjs', { globalRoot: '/usr/lib/node_modules' }),
            'cpa-statusline');
        assert.equal(statusLineCommand(String.raw`C:\nvm\node_modules\cpa-statusline\cpa-statusline.mjs`, { globalRoot: String.raw`c:\nvm\node_modules\\` }),
            'cpa-statusline');
        assert.equal(statusLineCommand(String.raw`C:\src\cpa-statusline\cpa-statusline.mjs`, { globalRoot: '/usr/lib/node_modules' }),
            'node "C:/src/cpa-statusline/cpa-statusline.mjs"');
    });
});
