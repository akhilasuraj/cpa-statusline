# cpa-statusline

**[ccstatusline](https://github.com/sirmalloc/ccstatusline) for Claude Code behind [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI).**
The 5h and weekly usage, reset timers, account and overage widgets show real numbers again,
and a new pool line shows every account. If you already use ccstatusline, your layout keeps working.

![status line rendered by cpa-statusline (demo data)](docs/screenshot.svg)

Website: https://akhilasuraj.github.io/cpa-statusline/

## Why

If Claude Code runs through CLIProxyAPI (`ANTHROPIC_BASE_URL=http://127.0.0.1:8317`):

- Claude Code leaves `rate_limits` out of the status line payload;
- there are no local Claude OAuth credentials, so ccstatusline can't call Anthropic's usage API;
- the account widget shows whichever login was last stored in `~/.claude.json`, which may not be the account the proxy is actually using.

So the usage, reset, account and extra-usage widgets end up empty, show `n/a` or show the wrong account.

CLIProxyAPI still has all of this data, and this tool puts it back into your status line.

## How it works

```
Claude Code ──stdin JSON──▶ cpa-statusline ──JSON + rate_limits──▶ ccstatusline ──▶ status line
                                 │
                                 ├─ GET  /v0/management/auth-files   (cached 10 s)
                                 │    every account's latest anthropic-ratelimit-unified-* headers,
                                 │    per model, plus cooldowns
                                 └─ POST /v0/management/api-call     (background, every 300 s)
                                      Anthropic's /api/oauth/usage, called by CPA with each
                                      account's own token: extra usage, Opus/Sonnet weekly,
                                      quotas of idle accounts
```

1. The **active account** is the one that answered most recently. CPA updates its headers on every upstream response.
2. That account's 5h and 7d windows go into the payload as `rate_limits`, the same shape Claude Code uses without a proxy. Every ccstatusline usage widget then works unchanged.
3. `{{cpa:…}}` placeholders in Custom Text widgets are filled in. A widget whose value is empty disappears, along with its separator.
4. If Claude Code sends its own `rate_limits` (it is talking to Anthropic directly, not through the proxy), they are kept and CPA is not queried.

A render takes about 0.5 s and makes at most one local HTTP call. The slower calls to Anthropic run in a detached background process.

## Requirements

- Node.js 22 or newer
- CLIProxyAPI with the Management API enabled (`management.secret-key` set in `config.yaml`) and at least one Claude OAuth account
- Windows, Linux or macOS (tested on Windows 11 and Ubuntu; CI also runs the tests on macOS)

**You don't need to install ccstatusline.** cpa-statusline does the data part (quotas, accounts,
extra usage) and uses ccstatusline to draw the status line, so ccstatusline is installed with it
(a pinned version). If you already have ccstatusline, that copy isn't used or changed; only your
layout file is read, and `setup` writes a converted copy next to it.

**This tool is only for Claude Code behind CLIProxyAPI.** All of its numbers come from
CLIProxyAPI. If Claude Code talks to Anthropic directly, use ccstatusline on its own.

## Install

**Global install (recommended).** Claude Code runs the status line command on every repaint, so
it should start fast:

```sh
npm install -g cpa-statusline
cpa-statusline setup --install   # asks for the management key; sets "command": "cpa-statusline"
cpa-statusline doctor
```

Update later with `npm install -g cpa-statusline@latest`.

**No install, with npx.** Like ccstatusline's `npx -y ccstatusline@latest`:

```sh
npx -y cpa-statusline@latest setup --install   # sets "command": "npx -y cpa-statusline@latest"
```

This always runs the latest version, but npx adds a second or more to every repaint.

**From a git checkout:**

```sh
git clone https://github.com/akhilasuraj/cpa-statusline.git
cd cpa-statusline
npm install
node cpa-statusline.mjs setup --install   # sets "command": "node \"<path>/cpa-statusline.mjs\""
node cpa-statusline.mjs doctor
```

`setup --install` writes the command that matches how you ran it.

To keep the key off disk, set `CPA_MANAGEMENT_KEY` in your environment instead of typing it
(and avoid `--key <key>`, which ends up in your shell history).

`setup`:

1. checks the key against the Management API and saves it to `~/.config/cpa-statusline/config.json`;
2. converts your current ccstatusline layout (`~/.config/ccstatusline/settings.json`) into
   `~/.config/ccstatusline/settings-cpa.json`, replacing the widgets that need OAuth credentials
   and adding the pool line. If you have no layout, it uses a sensible default. Your original
   file is not changed. `settings-cpa.json` is a copy: after changing your original layout,
   re-run `setup --force` (or edit `settings-cpa.json` directly, see below).
3. with `--install`, sets `statusLine` in `~/.claude/settings.json` (a backup is written first;
   a file that is not valid JSON is left alone).
   Without it, `setup` prints the snippet to paste in yourself.

Running `setup` again only rewrites files that would change. Restart Claude Code afterwards.

| Option | Meaning |
|---|---|
| `--key <key>` | Management key. Better: let `setup` prompt for it, or set env `CPA_MANAGEMENT_KEY` (used but not saved) |
| `--base-url <url>` | CLIProxyAPI URL (default: `ANTHROPIC_BASE_URL`, then `http://127.0.0.1:8317`) |
| `--from <file>` | ccstatusline layout to convert |
| `--no-pool` | don't add the pool line |
| `--install` | point Claude Code's status line at this tool |
| `--force` | regenerate an existing layout (the old one is backed up) |
| `--skip-check` | save the config even if CPA can't be reached |

## Placeholders

Use these in ccstatusline **Custom Text** widgets:

| Placeholder | Example | Replaces |
|---|---|---|
| `{{cpa:account}}` | `Account: work@example.com` | `claude-account-email` |
| `{{cpa:overage}}` | `Overage Left: $37.66` · `Overage Left: off` | `extra-usage-*` |
| `{{cpa:pool}}` | `Pool 5h/7d%: ● work 42/27  ⏸ personal 100/64  ○ side 0/8` | new |
| `{{cpa:accounts}}` | `3` | new |

Pool marks: `●` active · `○` available · `⏸` cooling down (for the current model) · `✕` error.
A trailing `~` after the account means CPA could not be reached and cached data is shown.
If CPA is down and nothing is cached, the account widget shows `CPA: offline`.

To edit the layout with ccstatusline's own editor:

```sh
npx ccstatusline@2.2.34 --config ~/.config/ccstatusline/settings-cpa.json
```

## Commands

```sh
node cpa-statusline.mjs                 # render (what Claude Code runs)
node cpa-statusline.mjs setup [opts]    # configure, see above
node cpa-statusline.mjs doctor [model]  # check the setup and print every account's quota
node cpa-statusline.mjs json [model]    # show the injected rate_limits and placeholder values
node cpa-statusline.mjs demo            # render with made-up accounts
node cpa-statusline.mjs refresh         # refresh the usage cache now
```

## Configuration

`~/.config/cpa-statusline/config.json` (override the path with `CPA_STATUSLINE_CONFIG`):

```json
{
  "baseUrl": "http://127.0.0.1:8317",
  "managementKey": "…",
  "ccstatuslineSettings": "~/.config/ccstatusline/settings-cpa.json",
  "authFilesTtlSeconds": 10,
  "usageTtlSeconds": 300,
  "requestTimeoutMs": 1500
}
```

Only `managementKey` is required; paths may start with `~`. Caches are kept in `%LOCALAPPDATA%\cpa-statusline`,
`~/Library/Caches/cpa-statusline` or `$XDG_CACHE_HOME/cpa-statusline` (override with `CPA_STATUSLINE_CACHE_DIR`).

## Things to know

- **The active account is a best guess.** It is the account that most recently answered for the
  current model, skipping accounts that have since gone into cooldown or into an error state. If no account has answered yet,
  it falls back to the highest priority. That matches `fill-first` routing with a single client.
  With round-robin, or several clients sharing the pool, it shows whichever account answered last.
- **The management key** is stored in plain text in your config (owner-only permissions on Linux
  and macOS). Set `CPA_MANAGEMENT_KEY` instead to keep it off disk. The key controls your whole CPA
  instance, so keep `management.allow-remote: false` unless you need remote access, and use HTTPS if you do.
- **ccstatusline is pinned** (`2.2.34`). The wrapper only relies on its `--config` flag, Custom Text
  widgets, and support for `rate_limits` in the payload. To upgrade, run `npm install ccstatusline@latest --save-exact`, then
  `npm test` and `node cpa-statusline.mjs demo`.
- Only Claude accounts are supported for now.

## Development

```sh
npm test                          # unit tests + end-to-end against a fake Management API
node scripts/screenshot.mjs       # regenerate docs/screenshot.svg from the demo
```

## Related

- [ccstatusline](https://github.com/sirmalloc/ccstatusline), which does the actual rendering
- [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) and its [Management API](https://help.router-for.me/management/api)
- [kinka/cc-status-line](https://github.com/kinka/cc-status-line), a standalone CPA status line (Bun + sh) that also covers Codex, Gemini, Grok and Kimi

## License

MIT
