# Changelog

## 0.1.0 (2026-12-19)

Initial public-ready release of **axtape** — Live Browser & Mobile WebView Pair-Debugger + 2.3 KB Deterministic Flight Recorder for AI Coding Agents.

### Highlights
- **Single-package subpath architecture** (`@axtape/core`, `@axtape/core/vite`, `@axtape/core/recorder`, `@axtape/core/mcp`, `@axtape/core/repro`, `@axtape/core/bridge`, `@axtape/core/adapter-lithent`, `@axtape/core/adapter-state-ref`) + unified CLI (`npx @axtape/core mcp`, `npx @axtape/core repro`).
- **Semantic Browser Probes (`axtape@1`)**: `layoutAudit()`, `scrollMap()`, CSS X-ray `inspectStyles()` (box model, flex/grid ancestor chain, stacking-context creators, clipping edges, alpha-composited WCAG contrast), and reference-counted `actAndTrace()`.
- **Local MCP Bridge (`@axtape/core/mcp`, `@axtape/core/vite`)**: 7 MCP tools with self-repairable errors, dev-only Shadow DOM `<axtape-pill>` ("Send to Agent" + optional note), strictly **0 B** in production `vite build`.
- **Zero-USB Mobile & iOS WebView QR Pairing**: Opt-in `--lan` / `remote: true` with 256-bit TTL pairing tokens, automatic `server.host` config, token URL scrubbing (`history.replaceState` + `sessionStorage`), and `visualViewport` keyboard occlusion telemetry.
- **2.3 KB Brotli Production Flight Recorder (`@axtape/core/recorder`)**: Zero dependencies, strictly write-only, default PII redaction (emails, JWTs, Bearer tokens, card/phone numbers, input values, query params), React 19 `useId()` selector escaping.
- **Deterministic Local Replay (`@axtape/core/repro`)**: Playwright replay (`REPRODUCED` / `FIXED` / `DIVERGED`), `--screenshot` hybrid PNG capture, and standalone `.spec.ts` regression test export.
- **Optional Tier-2 Deep Adapters**: `@axtape/core/adapter-lithent` and `@axtape/core/adapter-state-ref`.
