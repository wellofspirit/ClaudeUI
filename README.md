# ClaudeUI

A desktop client for coding agents. ClaudeUI runs [Claude Code](https://docs.anthropic.com/en/docs/claude-code) and [opencode](https://opencode.ai) side by side in one native app — multi-session chat, visual diffs and approvals, integrated git, terminals, automation, and usage analytics.

Built with Electron, React 19, and TypeScript. Apache-2.0.

## What it is

Coding agents live in the terminal. ClaudeUI gives them a proper surface: streaming markdown, tool calls as structured cards, approval prompts you can actually read, plans you can comment on line by line, and a sidebar of concurrent sessions across projects. It is a client, not a wrapper script — both engines are driven over their native wire protocols, and every feature works the same way regardless of which engine (or model vendor) is behind the session.

## What makes it different

- **Native Claude Code integration, no SDK.** ClaudeUI runs Anthropic's official Claude Code binary, downloaded and checksum-verified into its own store, and speaks the stream-json wire protocol directly from an in-house harness. At install time it changes one instruction, to open Claude Code's own dictation request, so voice input uses Anthropic's cloud transcription; when a version cannot be patched safely, the binary runs unmodified and voice uses on-device transcription. Everything else runs on the CLI's own wire surfaces, so chat works the same on a Claude Code you installed yourself. The full protocol is documented in [`docs/protocol-cc/`](docs/protocol-cc/).
- **True multi-engine.** opencode is a first-class second engine, bringing OpenAI, Google, and local models under the same UI — same tool cards, same approval flow, same session list, same usage dashboard. Engine capabilities are resolved per session and per model, so the UI only offers what the backend can actually do.
- **Cross-engine dispatch.** A session on one engine can delegate a task to a headless agent on the other — ask a GPT-backed opencode agent to review a Claude session's diff, or vice versa. The dispatched work renders as a live-streaming task card in the calling chat, with approvals forwarded, a cost cap, and usage attributed back to the dispatching session.
- **Multiple accounts.** Run several Claude accounts with per-account credentials and switch between them; usage is attributed to the right account and billing window.
- **Serious usage analytics.** 5-hour billing windows with capacity projection, daily history, per-model and per-engine breakdowns, delegated-work costs, and a configurable status line — computed locally from transcripts and live events.
- **Remote access.** An end-to-end-encrypted web client serves the same sessions to a browser or phone (QR pairing), locally or over a Cloudflare tunnel.

Alongside that: an integrated git panel with worktree support and AI commit messages, a plan-review panel with inline comments, an xterm terminal grouped per project, cron-scheduled automations with run history, voice input, Mermaid and UI-mockup rendering, a plugin system, and three themes.

## Getting started

**Requirements:** [Bun](https://bun.sh/), and a Claude subscription or API key (sign-in happens in-app). Windows and macOS are supported; Linux is a work in progress. ClaudeUI installs Claude Code on first launch; the other engines install from Settings › Harnesses (in development, `bun install` installs them all) — bring your own provider keys for opencode.

```bash
bun install        # also rebuilds native modules and installs the engines
bun run dev        # development mode with hot reload
```

Packaged builds:

```bash
bun run build:win     # Windows
bun run build:mac     # macOS
```

The pinned engine versions live in `src/shared/harness-manifests/<engine>.json` (`tested`, with the reviewed download digests). No engine is bundled (ADR-082, ADR-127): `postinstall` installs their tested versions into `~/.claude/ui/harnesses` on supported hosts, and `bun run update-claude`, `update-opencode`, `update-pi` and `update-antigravity` reinstall them.

## Contributing

Issues and PRs are welcome. For anything non-trivial, open an issue first to discuss the approach.

**Orientation.** `CLAUDE.md` is the map of the codebase — architecture, services, gotchas. Design decisions are recorded in [`docs/adr/`](docs/adr/); the Claude Code wire protocol in [`docs/protocol-cc/`](docs/protocol-cc/). Read the relevant ADR before changing a documented seam.

**Development.**

```bash
bun run dev          # run the app
bun run test         # unit, unit-node, unit-forks, component, e2e, browser (~35 s)
bun run test:ci      # + git-backed tests (what CI runs)
bun run typecheck && bun run lint
```

Two things that bite everyone once:

- `bun install` runs `postinstall`, which rebuilds node-pty for Electron and installs every engine; in an agent shell that sets `NoDefaultCurrentDirectoryInExePath`, it unsets the variable for the native rebuild (node-pty's `GetCommitHash.bat` fails otherwise).
- UI changes should be verified against the real app, not just jsdom — `scripts/app-shot.mjs` launches the built app, asserts the live DOM by `data-testid`, and screenshots it.

**Conventions.** Write tests alongside code (the suite is fast; keep it that way). Follow the two-tier `data-testid` convention for new components (ADR-027). One focused commit per change, with a descriptive message.

## License

[Apache License 2.0](LICENSE)
