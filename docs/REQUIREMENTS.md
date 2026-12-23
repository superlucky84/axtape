# Requirements — axtape

> Canonical document location: `docs/` at the repository root, covering all planned workspace packages (`core`, `recorder`, `vite`, `mcp`, `repro`, `remote`, and optional framework adapters).

## 1. Product Goal

Build **axtape**, a framework-agnostic Agentic Experience (AX) tool that gives AI coding agents (Claude Code, Codex CLI, Antigravity, Cursor) and human developers a shared, compact, deterministic view of what actually happens inside desktop browsers and mobile WebViews—both during live development and from production bug reports.

### Confirmed User Decisions
- **Repository & Brand**: `superlucky84/axtape`, created as a private repository first so specs and MVP can be validated before public launch.
- **Framework-Agnostic First**: Core capabilities must work in React, Next.js, Vue, Svelte, and plain HTML without requiring framework migration; Lithent and `state-ref` integrate as optional Tier-2 deep adapters.
- **Doc-Driven Workflow**: Requirements, architecture decisions, phased implementation, and manual verification are maintained in `docs/` before writing production code.

---

## 2. Core Requirements

### Universal Telemetry & Live Pair-Debugging
- **RQ-1 (Framework-Agnostic Integration)**: Any web application (React, Next.js, Vue, Svelte, Lithent, Vanilla HTML) MUST be able to enable `axtape` dev pairing via either a Vite plugin (`axtape/vite`) or a single `<script>` tag, with zero framework lock-in.
- **RQ-2 (Human-AI Live Observer)**: While a human interacts with the app in a normal browser tab, `axtape` MUST passively record semantic interaction events, DOM/viewport anomalies, console errors, and failed network summaries into a rolling session buffer, and expose a one-click **"Send to Agent"** snapshot trigger without hijacking user focus or cursor control.
- **RQ-3 (Token-Efficient Semantic Telemetry)**: `axtape` MUST provide compact, structured JSON diagnostics (target <= 500 tokens for typical single-action reports) covering:
  - `layoutAudit`: overlapping/occluded interactive elements, clipped text/buttons, horizontal overflow, off-screen focus traps.
  - `scrollMap`: nested scroll containers, scroll positions, sticky/fixed headers and footers that reduce effective hit area.
  - `actAndTrace`: cause-and-effect trace for a user or agent action (resolved target element, hit-test occlusion check via `elementsFromPoint`, resulting network requests, console errors, and DOM mutation summary).
  - `inspectStyles`: CSS X-ray diagnostic for a target selector returning its box model, flex/grid ancestor chain, stacking-context creator chain (`z-index`, `transform`, `opacity`, `isolation`), overflow-clipping ancestors, and computed typography/color contrast.
  - `visualViewport` tracking: soft-keyboard height changes and occluded focused inputs on mobile viewports.
  - Hybrid visual capture (dev-only / replay): optional screenshot attachment on the dev pair overlay and `axtape repro --screenshot` pixel capture so agents combine exact geometry/CSS JSON with real rendered visuals when needed.

### Local MCP Bridge & Mobile WebView Pairing
- **RQ-4 (First-Class Local MCP Bridge)**: `axtape` MUST expose a local MCP server (`axtape/mcp`, connectable from Claude Code, Codex, Antigravity, and Vite dev middleware) providing read/inspect/pair tools (`get_latest_tape`, `layout_audit`, `scroll_map`, `act_and_trace`, `list_sessions`) with structured, self-repairable error payloads.
- **RQ-5 (Zero-USB Mobile & iOS WebView QR Pairing)**: Developers and QA MUST be able to connect a real iOS/Android browser or In-App WebView to the local `axtape` dev bridge by scanning a QR code over LAN/tunnel WebSocket—receiving live `visualViewport`/keyboard occlusion, touch hit-test, and console/network telemetry without USB cables or Xcode/Safari Web Inspector setup.

### Production Flight Recorder & Deterministic Replay
- **RQ-6 (Compact PII-Redacted Production Recorder)**: `axtape/recorder` MUST provide an opt-in, write-only production ring buffer targeting **<= 2.5 KB Brotli** (stretch goal: <= 2.0 KB) that captures recent semantic actions, viewport transitions, console errors, and redacted network metadata into a portable `axtape@1` JSON tape.
- **RQ-7 (Privacy & Redaction by Default)**: `axtape/recorder` MUST redact all `<input>` / `<textarea>` / `contenteditable` values, Authorization/Cookie headers, query tokens, and email/phone/card-like strings by default—never capturing raw DOM innerHTML or screenshots in production.
- **RQ-8 (Deterministic Local Replay & Regression Test Export)**: `npx axtape repro <tape.json>` MUST replay a `axtape@1` tape locally against a dev or preview URL in Playwright—reconstructing viewport dimensions, network stub fixtures (where recorded), and interaction sequence—and export a clean, runnable Playwright regression test file.

### Ecosystem Adapters & Proof Demo
- **RQ-9 (Optional Tier-2 Deep Adapters)**: `axtape` MUST define a clean adapter extension interface so framework-specific packages (`axtape/adapter-lithent`, `axtape/adapter-state-ref`) can enrich tapes with scheduler-idle `waitForStable()`, causal render traces, and path-level state write journals without bloating the universal core.
- **RQ-10 (Flagship Before/After Showcase)**: Before public launch, the repository MUST include a runnable **React 19 + Vite** showcase app (`examples/react-checkout-demo`; Next.js App Router example deferred to `v0.2`) demonstrating the 30-second viral workflow (mobile/viewport occlusion bug → Live Pair-Debug → 1-turn AI fix → `axtape repro` Playwright regression test) with measurable token and turn-count comparison against raw DOM/Playwright snapshots.

### v0.2 Developer Experience & Agent Self-Discovery (`#6`)
- **RQ-14 (One-Command Onboarding — `axtape connect` & `axtape init`)**:
  - `npx @axtape/core connect <claude|codex|cursor|antigravity>` MUST register the `axtape` stdio MCP server (`npx -y @axtape/core mcp`) cleanly in the target agent's configuration file without clobbering existing MCP servers or unrelated config keys, supporting `--dry-run` preview, `--bridge-url <url>` override, `--global` / `--project` scope flags, and `--config <path>`.
  - `npx @axtape/core init` MUST detect Vite (`vite.config.{ts,mts,js,mjs,cjs}`) and `package.json`, and either apply the 1-line `axtapeVitePlugin()` setup cleanly (when unambiguous and `--dry-run` is not set) or safely fall back to printing the exact setup snippet without corrupting complex or already-configured Vite files.
- **RQ-15 (Hands-Free Pair Debugging — `axtape_wait_for_tape`)**: `AxtapeBridge` MUST expose a loopback-only blocking long-poll endpoint (`GET /__axtape/tape/wait?timeoutMs=...`) and `@axtape/core/mcp` MUST expose `axtape_wait_for_tape` so an agent can wait for the next human-triggered **Send to Agent** push (`tape_push`) from desktop Chrome or a QR-paired mobile WebView, resolving immediately on arrival and returning a structured non-fatal timeout payload when `timeoutMs` elapses.
- **RQ-16 (Silent Failure Detection — `HANGING_REQUEST`)**: Both `LiveObserver` and production `@axtape/core/recorder` MUST track pending `fetch` calls and emit a `HANGING_REQUEST` anomaly when a request remains unsettled past a configurable threshold (default `10_000ms`, `<= 0` to disable), redacting query strings and never capturing request bodies or auth headers, while keeping `dist/recorder/recorder.min.js` strictly **<= 2.5 KB Brotli**.
- **RQ-17 (Agent Self-Discovery & Machine-Readable CLI)**: The package MUST ship a concise `llms.txt` and `skills/axtape/SKILL.md` documenting `axtape` workflows and tool contracts, and all CLI subcommands (`connect`, `init`, `repro`, `help`) MUST support `--json` structured output (including structured errors).

### v0.3 Zero-Install Chrome Extension & Element Pin
- **RQ-18 (Zero-Install Chrome Extension MV3 — No App Code or Dependency Changes)**: Developers MUST be able to attach `axtape` live pair-debugging (`LiveObserver`, semantic probes, `<axtape-pill>`, and MCP tools) to **any** web page (Vite/React Router 7 SSR apps, legacy MPAs, CMS pages, HTTPS apps with strict CSP) using a Manifest V3 Chrome extension without installing `@axtape/core` in the target project or editing its source/config files. Extension-to-bridge transport MUST relay through the extension background service worker so HTTPS pages with strict CSP or mixed-content restrictions still pair cleanly with the local loopback bridge.
- **RQ-19 (Standalone `axtape bridge` CLI & Auto-Start/Reuse in `axtape mcp`)**: `axtape` MUST provide a standalone `axtape bridge [--port 4848] [--lan] [--json]` CLI command exposing a loopback-only `GET /__axtape/health` probe, and `axtape mcp` MUST automatically reuse an already-running loopback `axtape` bridge or auto-start one on `127.0.0.1:4848` when no explicit Vite/custom `--bridge-url` is running, while remaining 100% compatible with explicit `--bridge-url` / `AXTAPE_BRIDGE_URL` (e.g., Vite `:5173`).
- **RQ-20 (Two-Tier Extension Attachment & `document_start` Auto-Attach)**: By default, the Chrome extension MUST require zero site-wide host permissions at install and attach on demand to the active tab (`activeTab`). Users MUST be able to opt in per origin (`optional_host_permissions`) to **Auto-attach on reload**, injecting the probe at `document_start` so initial page-load errors, early network failures, and startup anomalies are captured automatically; revoking permission MUST cleanly unregister auto-attach scripts for that origin.
- **RQ-21 (Interactive Element Picker / Pin with Surrounding HTML Comments, Resource Context & Scroll Trajectory)**: `<axtape-pill>` MUST provide an interactive **Pick** mode allowing a human to click any DOM element to capture a compact `pinnedTarget` context (`SemanticTarget`, `inspectStyles` CSS X-ray, nearest enclosing/preceding redacted `<!-- ... -->` HTML comments, and redacted loaded script/stylesheet resource URLs), passively track compact scroll/state keyframes (`pinnedTarget.scrollTrace`: `scrollY`, container `scrollTop`, `rect`, `position`, `className`, `occludedBy`) as the user scrolls after pinning, attach an optional 1-line human note, and either push it to the agent via **Send to Agent** (`axtape@1`) or copy a compact pin summary to the clipboard for pasting into any chat window.
- **RQ-23 (Debounced Scroll Timeline & Deduplicated Viewport Events)**: `LiveObserver` MUST record debounced page/container `scroll` events (`kind: 'scroll'`, container selector, `scrollTop`, `scrollHeight`) into the rolling event buffer and suppress consecutive identical `viewport` events so scroll-driven and sticky bugs preserve clean, token-efficient timelines.
- **RQ-24 (Agent Self-Onboarding Command — `axtape agents help`)**: `axtape` MUST provide `npx -y @axtape/core agents help [--json]` (with `axtape agents [--json]` alias) outputting a concise, LLM-ready onboarding runbook (and structured JSON with `--json`) that gives any AI coding agent the exact steps, commands, and resolved package asset paths (`extensionPath`, `skillPath`, `llmsPath`) to register MCP (`connect`), install the `axtape` skill, copy/expose the Chrome extension folder for `chrome://extensions`, and optionally configure Vite (`init`) autonomously.
- **RQ-22 (Monorepo Single-Package Packaging & `axtape extension-path`)**: Extension source MUST live inside `superlucky84/axtape` (`extension/`), build cleanly into `dist/extension/` using the shared `axtape@1` client bundle, ship inside `@axtape/core` (`package.json` `files`), and expose `axtape extension-path [--json]` so users and AI agents can immediately locate the unpacked extension directory for `chrome://extensions`.

### v0.4 Race Replay
- **RQ-25 (Replayable Tape Origin)**: Every `axtape@1` tape from `LiveObserver` and `@axtape/core/recorder` MUST carry `startedAt` (the wall-clock time that event offsets `t` count from), `startUrl` (the redacted page URL where its oldest retained event happened), and `droppedEvents` when the ring buffer discarded older events, so a tape of an app that navigates in place can be replayed from the page where it began and external traces can be aligned with its events. Tapes without these fields MUST stay readable.
- **RQ-26 (Race Replay)**: `axtape repro` MUST reproduce bugs that depend on the order in which `fetch` responses arrive, by replaying the recorded intervals between interactions and holding each local response for its recorded duration and arrival order, without changes to the app under test.
- **RQ-27 (Verdict by Expectation)**: `axtape repro` MUST accept an expected on-screen text (`--expect '<selector>=<text>'`) so that a bug without any runtime anomaly can be judged `REPRODUCED` or `FIXED`, MUST NOT report a clean bill of health for a tape it had nothing to judge by, and MUST put the recorded latencies and the expectation into the exported Playwright test.

---

## 3. Non-Functional Constraints

- **RQ-11 (Strict Dev vs. Prod Boundary)**: Dev inspection/control/MCP/WebSocket pairing code MUST be strictly dev-only (**0 B** in production bundles). Production `axtape/recorder` MUST be strictly write-only (cannot execute arbitrary remote commands or inspect live state remotely).
- **RQ-12 (Security for Local/QR Bridge)**: The local dev WebSocket/MCP bridge MUST bind to `127.0.0.1` by default, require an explicit opt-in flag (`--lan` / QR pairing) with a short-lived one-time pairing token for mobile devices, and refuse cross-origin connections from untrusted origins. Chrome extension (`chrome-extension://`) WebSocket connections MUST be accepted strictly from loopback (`127.0.0.1` / `::1`) only.
- **RQ-13 (Cross-Platform Support)**: CLI, MCP server, and Vite plugin MUST work on macOS and Linux (Node.js 22+).

---

## 4. Non-Goals (v1 / v0.2 / v0.3)

- Replacing Playwright as a general-purpose browser automation engine (axtape complements Playwright and exports Playwright tests).
- Building a hosted SaaS cloud backend, user accounts, or paid video session-replay storage (tapes are portable local JSON files; optional upload hooks are user-supplied).
- Supporting Internet Explorer or legacy non-ESM browsers.
- Automatic source-code patching inside `axtape` itself (`axtape` delivers high-signal structured evidence and deterministic replay; the user's chosen AI coding agent owns edits).
- Hardcoding company-specific domains, CMS parsers, or proprietary workflows inside `axtape` or its Chrome extension (CMS/framework debug markers such as HTML comments are captured generically).
- Publishing to the Chrome Web Store during v0.3 (unpacked local loading via `dist/extension/` and `axtape extension-path` is the release gate; Web Store publishing is deferred).

---

## 5. Open Questions (`TBD`)

- All v0.1 open questions (`RQ-TBD-1` -> `DC-3`, `RQ-TBD-2` -> `DC-4`) are closed in `docs/DESIGN.md`.
- v0.2 design decisions are tracked and closed in `docs/DESIGN.md` (`DC-6`–`DC-9`).
- v0.3 Chrome extension, Element Pin, scroll trajectory, and agent self-onboarding decisions are tracked and closed in `docs/DESIGN.md` (`DC-10`–`DC-15`).
- v0.4 race replay decisions are tracked and closed in `docs/DESIGN.md` (`DC-16`–`DC-18`).

