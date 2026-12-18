# bugtape

**Live Browser & Mobile WebView Pair-Debugger + 2KB Deterministic Flight Recorder for AI Coding Agents.**

Works with **any web app** — React, Next.js, Vue, Svelte, Vanilla HTML, and Lithent.

> Status: **Planning & Architecture (`v0.x` pre-release)** — design and phased implementation plans live in [`docs/`](./docs/).

---

## Why bugtape?

AI coding agents can write 500 lines of frontend code in 30 seconds, yet still struggle to debug real browser and mobile bugs:

- **Playwright MCP / Chrome DevTools MCP** force agents to burn 10,000–30,000 tokens per turn on raw DOM snapshots and screenshots, guessing with `sleep(1000)` while missing sticky-header occlusion, nested scroll traps, and iOS keyboard viewport shifts.
- **Error trackers (Sentry)** capture stack traces without interaction context. **Session replays (LogRocket / FullStory)** produce heavy videos built for humans to watch, not compact data an AI agent can replay deterministically.
- **Human-to-AI bug handoff is broken**: reproducing a bug takes a human 5 seconds, yet explaining it to Claude Code, Codex, or Antigravity takes paragraphs—and the agent still guesses wrong.

**`bugtape` bridges the browser runtime and your local AI coding agent with a single 2KB semantic protocol (`bugtape@1`).**

| Capability | Playwright / Chrome MCP | Sentry / LogRocket | **bugtape** |
| --- | --- | --- | --- |
| Human-AI live pair debugging ("Watch what I just clicked") | No | No | **Yes (Chrome + iOS WebView QR)** |
| Token-efficient layout & occlusion telemetry (`layoutAudit`, `scrollMap`) | Raw DOM / screenshots | No | **~200-token structured JSON** |
| Real iOS In-App WebView keyboard/viewport pairing (zero USB) | No | Partial | **Yes (local QR WebSocket bridge)** |
| Production ~2KB PII-redacted flight tape → local deterministic replay | No | Video / stack trace only | **Yes (`bugtape repro` + Playwright test gen)** |
| Framework support | Universal | Universal | **Universal + deep adapters (`lithent`, `state-ref`)** |

---

## The 30-Second Workflow (Target UX)

1. **Drop in 1 line** in your React, Next.js, Vue, Svelte, or Lithent app (Vite plugin or `<script>` tag).
2. **Reproduce the bug yourself** in desktop Chrome or on a real iPhone via QR pairing, then click **Send to Agent** (or ask your agent: *"Fix what I just reproduced"*).
3. **Your local AI agent (Claude Code, Codex, Antigravity)** reads a compact ~2KB `bugtape@1` Flight Tape via MCP—seeing exact click targets, occlusion geometry (e.g., `#sticky-bar covers #pay-btn 100% at visualViewport 312px`), failed requests, and console errors—and fixes the root cause in 1 turn.
4. **Lock in the fix**: run `npx bugtape repro tape.json` to deterministically replay the tape in Playwright and export a standalone regression test.

---

## Two-Tier Architecture (Universal First, Deep Adapters Optional)

- **Tier 1 — Universal Web Core (works in every framework out of the box):**
  - Live Observer (human-AI pair debugging without fighting for cursor control)
  - Semantic Layout & Action Telemetry (`layoutAudit`, `scrollMap`, `actAndTrace`, `visualViewport` keyboard occlusion)
  - Zero-USB Mobile WebView QR Live Pairing (`@bugtape/remote`)
  - ~2KB Brotli PII-redacted Production Flight Recorder (`@bugtape/recorder`) + Local Deterministic Replay & Test Generator (`@bugtape/repro`)
  - Local Dev MCP Server (`@bugtape/mcp`)
- **Tier 2 — Optional Deep Framework Adapters:**
  - `@bugtape/adapter-lithent`: exact scheduler-idle `waitForStable()` + zero-hack causal render traces
  - `@bugtape/adapter-state-ref`: path-level immutable write journal + transactional draft diffs

---

## Documentation (Doc-Driven Development)

This repository follows Doc-Driven Development (`REQUIREMENTS` → `DESIGN` → `IMPLEMENT` → `MANUAL_TEST_CHECKLIST`):

- Requirements & constraints: [`docs/REQUIREMENTS.md`](./docs/REQUIREMENTS.md)
- Architecture, `bugtape@1` schema & decision checklist: [`docs/DESIGN.md`](./docs/DESIGN.md)
- Phased implementation plan & handoff: [`docs/IMPLEMENT.md`](./docs/IMPLEMENT.md)
- Release manual verification checklist: [`docs/MANUAL_TEST_CHECKLIST.md`](./docs/MANUAL_TEST_CHECKLIST.md)

---

## License

MIT (planned; to be finalized before public release)
