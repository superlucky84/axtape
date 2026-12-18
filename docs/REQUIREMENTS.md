# Requirements — bugtape

> Canonical document location: `docs/` at the repository root, covering all planned workspace packages (`core`, `recorder`, `vite`, `mcp`, `repro`, `remote`, and optional framework adapters).

## 1. Product Goal

Build **bugtape**, a framework-agnostic Agentic Experience (AX) tool that gives AI coding agents (Claude Code, Codex CLI, Antigravity, Cursor) and human developers a shared, compact, deterministic view of what actually happens inside desktop browsers and mobile WebViews—both during live development and from production bug reports.

### Confirmed User Decisions
- **Repository & Brand**: `superlucky84/bugtape`, created as a private repository first so specs and MVP can be validated before public launch.
- **Framework-Agnostic First**: Core capabilities must work in React, Next.js, Vue, Svelte, and plain HTML without requiring framework migration; Lithent and `state-ref` integrate as optional Tier-2 deep adapters.
- **Doc-Driven Workflow**: Requirements, architecture decisions, phased implementation, and manual verification are maintained in `docs/` before writing production code.

---

## 2. Core Requirements

### Universal Telemetry & Live Pair-Debugging
- **RQ-1 (Framework-Agnostic Integration)**: Any web application (React, Next.js, Vue, Svelte, Lithent, Vanilla HTML) MUST be able to enable `bugtape` dev pairing via either a Vite plugin (`@bugtape/vite`) or a single `<script>` tag, with zero framework lock-in.
- **RQ-2 (Human-AI Live Observer)**: While a human interacts with the app in a normal browser tab, `bugtape` MUST passively record semantic interaction events, DOM/viewport anomalies, console errors, and failed network summaries into a rolling session buffer, and expose a one-click **"Send to Agent"** snapshot trigger without hijacking user focus or cursor control.
- **RQ-3 (Token-Efficient Semantic Telemetry)**: `bugtape` MUST provide compact, structured JSON diagnostics (target <= 500 tokens for typical single-action reports) covering:
  - `layoutAudit`: overlapping/occluded interactive elements, clipped text/buttons, horizontal overflow, off-screen focus traps.
  - `scrollMap`: nested scroll containers, scroll positions, sticky/fixed headers and footers that reduce effective hit area.
  - `actAndTrace`: cause-and-effect trace for a user or agent action (resolved target element, hit-test occlusion check via `elementsFromPoint`, resulting network requests, console errors, and DOM mutation summary).
  - `inspectStyles`: CSS X-ray diagnostic for a target selector returning its box model, flex/grid ancestor chain, stacking-context creator chain (`z-index`, `transform`, `opacity`, `isolation`), overflow-clipping ancestors, and computed typography/color contrast.
  - `visualViewport` tracking: soft-keyboard height changes and occluded focused inputs on mobile viewports.
  - Hybrid visual capture (dev-only / replay): optional screenshot attachment on the dev pair overlay and `bugtape repro --screenshot` pixel capture so agents combine exact geometry/CSS JSON with real rendered visuals when needed.

### Local MCP Bridge & Mobile WebView Pairing
- **RQ-4 (First-Class Local MCP Bridge)**: `bugtape` MUST expose a local MCP server (`@bugtape/mcp`, connectable from Claude Code, Codex, Antigravity, and Vite dev middleware) providing read/inspect/pair tools (`get_latest_tape`, `layout_audit`, `scroll_map`, `act_and_trace`, `list_sessions`) with structured, self-repairable error payloads.
- **RQ-5 (Zero-USB Mobile & iOS WebView QR Pairing)**: Developers and QA MUST be able to connect a real iOS/Android browser or In-App WebView to the local `bugtape` dev bridge by scanning a QR code over LAN/tunnel WebSocket—receiving live `visualViewport`/keyboard occlusion, touch hit-test, and console/network telemetry without USB cables or Xcode/Safari Web Inspector setup.

### Production Flight Recorder & Deterministic Replay
- **RQ-6 (Compact PII-Redacted Production Recorder)**: `@bugtape/recorder` MUST provide an opt-in, write-only production ring buffer targeting **<= 2.5 KB Brotli** (stretch goal: <= 2.0 KB) that captures recent semantic actions, viewport transitions, console errors, and redacted network metadata into a portable `bugtape@1` JSON tape.
- **RQ-7 (Privacy & Redaction by Default)**: `@bugtape/recorder` MUST redact all `<input>` / `<textarea>` / `contenteditable` values, Authorization/Cookie headers, query tokens, and email/phone/card-like strings by default—never capturing raw DOM innerHTML or screenshots in production.
- **RQ-8 (Deterministic Local Replay & Regression Test Export)**: `npx bugtape repro <tape.json>` MUST replay a `bugtape@1` tape locally against a dev or preview URL in Playwright—reconstructing viewport dimensions, network stub fixtures (where recorded), and interaction sequence—and export a clean, runnable Playwright regression test file.

### Ecosystem Adapters & Proof Demo
- **RQ-9 (Optional Tier-2 Deep Adapters)**: `bugtape` MUST define a clean adapter extension interface so framework-specific packages (`@bugtape/adapter-lithent`, `@bugtape/adapter-state-ref`) can enrich tapes with scheduler-idle `waitForStable()`, causal render traces, and path-level state write journals without bloating the universal core.
- **RQ-10 (Flagship Before/After Showcase)**: Before public launch, the repository MUST include a runnable **React 19 + Vite** showcase app (`examples/react-checkout-demo`; Next.js App Router example deferred to `v0.2`) demonstrating the 30-second viral workflow (mobile/viewport occlusion bug → Live Pair-Debug → 1-turn AI fix → `bugtape repro` Playwright regression test) with measurable token and turn-count comparison against raw DOM/Playwright snapshots.

---

## 3. Non-Functional Constraints

- **RQ-11 (Strict Dev vs. Prod Boundary)**: Dev inspection/control/MCP/WebSocket pairing code MUST be strictly dev-only (**0 B** in production bundles). Production `@bugtape/recorder` MUST be strictly write-only (cannot execute arbitrary remote commands or inspect live state remotely).
- **RQ-12 (Security for Local/QR Bridge)**: The local dev WebSocket/MCP bridge MUST bind to `127.0.0.1` by default, require an explicit opt-in flag (`--lan` / QR pairing) with a short-lived one-time pairing token for mobile devices, and refuse cross-origin connections from untrusted origins.
- **RQ-13 (Cross-Platform Support)**: CLI, MCP server, and Vite plugin MUST work on macOS and Linux (Node.js 22+).

---

## 4. Non-Goals (v1)

- Replacing Playwright as a general-purpose browser automation engine (bugtape complements Playwright and exports Playwright tests).
- Building a hosted SaaS cloud backend, user accounts, or paid video session-replay storage (tapes are portable local JSON files; optional upload hooks are user-supplied).
- Supporting Internet Explorer or legacy non-ESM browsers.
- Automatic source-code patching inside `bugtape` itself (`bugtape` delivers high-signal structured evidence and deterministic replay; the user's chosen AI coding agent owns edits).

---

## 5. Open Questions (`TBD`)

- **RQ-TBD-1**: Should the primary launch distribution be a single unscoped `bugtape` meta-package (`npx bugtape`, `import { bugtape } from 'bugtape/vite'`, `import { createRecorder } from 'bugtape/recorder'`) or scoped `@bugtape/*` packages? (Tracked in `DESIGN.md` `DC-1`.)
- **RQ-TBD-2**: Exact tunnel strategy for QR pairing when corporate Wi-Fi blocks LAN device-to-device traffic (`--lan` local IP first vs. optional Cloudflare Quick Tunnel / Tailscale detection). (Tracked in `DESIGN.md` `DC-4`.)
