# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

A Claude Code user whose requests go through CLIProxyAPI and who uses ccstatusline for their status line. Behind the proxy, their usage, reset, account and extra-usage widgets are empty, show `n/a`, or show the wrong account. They want their existing status line to show real numbers for the account the proxy is actually using, plus a line for the whole account pool.

## Product Purpose

cpa-statusline sits between Claude Code and ccstatusline. It reads each account's rate-limit data from CLIProxyAPI's Management API, puts the active account's 5-hour and weekly windows back into the status line payload as `rate_limits`, and fills `{{cpa:…}}` placeholders in Custom Text widgets. Success means every ccstatusline usage widget works unchanged behind the proxy.

## Positioning

A drop-in companion to ccstatusline (by sirmalloc), not a replacement: the user's layout keeps working. The data comes from the user's own proxy, which already sees every account's headers, so no local Claude credentials are needed.

## Operating Context

- Runs as Claude Code's status line command on every repaint (npm global install recommended; npx and git checkout also supported).
- Talks only to the local CLIProxyAPI Management API with the user's management key; Anthropic's usage endpoint is called by the proxy, in a detached background process.
- The public website is a GitHub Pages docs page (`docs/index.html`).
- Requirements: Node.js 22+, CLIProxyAPI with the Management API enabled, at least one Claude OAuth account. Windows, Linux and macOS.

## Capabilities and Constraints

- Active account = the one that answered most recently.
- If Claude Code sends its own `rate_limits` (no proxy), they are kept and the proxy is not queried.
- A widget whose value is empty disappears along with its separator.
- Commands: `setup` (with `--install`), `doctor`.

## Brand Commitments

- Name: cpa-statusline. MIT licensed, published on npm and GitHub (akhilasuraj/cpa-statusline).
- Always credit ccstatusline and present this as its companion.
- The user's existing ccstatusline layout must keep working; never rearrange or break it.
- Fast repaints: about 0.5 s per render with at most one local HTTP call; slower calls stay in the background.

## Evidence on Hand

- Status line rendering with demo data: `docs/screenshot.svg`.
- README with install, placeholders and troubleshooting.
- No testimonials, download counts or benchmarks beyond the stated render time. Do not invent them.

## Product Principles

1. Drop-in: zero changes to how the user's status line looks unless they add placeholders.
2. Fast first: a status line that slows Claude Code down is worse than an empty widget.
3. Real numbers only: show the proxy's actual data, and leave a widget empty rather than guess.
4. Privacy: the management key stays local, no telemetry, demo data in every public example.
