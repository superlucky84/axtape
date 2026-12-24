# Implementation Plan — axtape

> Status: **Phases 1–18 done; Phase 19 (`v0.4.0` race replay) is released; Phases 20 (page position in `scrollMap()`), 21 (clicks like a mouse), and 22 (the right element in a replay) are ready for release as `v0.5.0`** — all decisions (`DC-1`–`DC-18`) implemented & verified.

---

## Phase 1 — Core Schema, Semantic Probes & Local Dev MCP Bridge: done

Refs: RQ-1, RQ-2, RQ-3, RQ-4, RQ-11, RQ-12, RQ-13, DC-1, DC-3, DC-5, M-1

### Entry Criteria
- `DC-3` (package layout) and `DC-5` (MCP bridge transport) confirmed.
- Node.js 22+ and pnpm workspace initialized.

### Implementation Checklist
- [x] Initialize TypeScript monorepo workspace with strict `tsc`, Vitest, and Playwright test harness.
- [x] Implement `axtape@1` schema types, selector generator (`data-testid` > `#id` > `aria-label` > concise CSS), and bounded ring buffer.
- [x] Implement universal browser semantic probes: `layoutAudit()`, `scrollMap()`, `inspectStyles()`, `actAndTrace()`, and passive `Live Observer` event capture.
- [x] Build dev-only Shadow DOM `<axtape-pill>` overlay with anomaly count and **"Send to Agent"** trigger.
- [x] Build local WebSocket bridge (`127.0.0.1` default) and `axtape mcp` (`stdio`) exposing `axtape_list_sessions`, `axtape_get_latest_tape`, `axtape_layout_audit`, `axtape_scroll_map`, `axtape_inspect_styles`, `axtape_act_and_trace`, and `axtape_save_tape`.
- [x] Implement `axtape/vite` plugin injecting the dev-only runtime (verified 0B in `vite build`).

### Baseline Tests
- [x] Unit tests for `axtape@1` ring-buffer bounds, selector stability, CSS X-ray (`inspectStyles`) helpers, and structured MCP error payloads (`tests/unit/core-and-mcp.test.ts` — 8/8 passed).
- [x] Browser tests (Playwright + headless Chrome) verifying `layoutAudit`, `scrollMap`, `inspectStyles`, and `actAndTrace` catch sticky occlusion, stacking-context traps, overflow clipping, and `DEAD_CLICK` in a real Vite web app (`tests/browser/e2e-phase1.test.ts` — 2/2 passed).
- [x] Production build check confirming 0B of dev runtime is emitted into `dist/`.

### Exit Criteria
- A local AI coding agent (Claude Code / Codex / Antigravity) can receive a human-triggered tape from a Vite web app via MCP and diagnose occlusion/CSS bugs in 1 turn.

Files:
- `.github/workflows/ci.yml` (added)
- `.gitignore` (added)
- `docs/DESIGN.md` (modified)
- `docs/IMPLEMENT.md` (modified)
- `docs/MANUAL_TEST_CHECKLIST.md` (modified)
- `docs/REQUIREMENTS.md` (modified)
- `package.json` (added)
- `packages/bridge/package.json` (added)
- `packages/bridge/src/index.ts` (added)
- `packages/bridge/tsconfig.json` (added)
- `packages/core/package.json` (added)
- `packages/core/src/browser.ts` (added)
- `packages/core/src/client-entry.ts` (added)
- `packages/core/src/index.ts` (added)
- `packages/core/src/observer.ts` (added)
- `packages/core/src/pill.ts` (added)
- `packages/core/src/probes.ts` (added)
- `packages/core/src/ring-buffer.ts` (added)
- `packages/core/src/schema.ts` (added)
- `packages/core/src/selector.ts` (added)
- `packages/core/tsconfig.json` (added)
- `packages/mcp/package.json` (added)
- `packages/mcp/src/cli.ts` (added)
- `packages/mcp/src/index.ts` (added)
- `packages/mcp/tsconfig.json` (added)
- `packages/vite/package.json` (added)
- `packages/vite/src/index.ts` (added)
- `packages/vite/tsconfig.json` (added)
- `pnpm-lock.yaml` (added)
- `pnpm-workspace.yaml` (added)
- `tests/browser/e2e-phase1.test.ts` (added)
- `tests/unit/core-and-mcp.test.ts` (added)
- `tsconfig.base.json` (added)
- `vitest.browser.config.ts` (added)
- `vitest.config.ts` (added)

---

## Phase 2 — Zero-USB Mobile & iOS WebView QR Pairing: done

Refs: RQ-3, RQ-5, RQ-12, DC-4, M-2

### Entry Criteria
- Phase 1 exit criteria passed.
- `DC-4` (LAN vs. optional tunnel strategy) confirmed.

### Implementation Checklist
- [x] Add `--lan` mode to the local bridge with ephemeral 256-bit pairing tokens (15-minute TTL, origin/token handshake check).
- [x] Print scannable terminal QR code pointing to the paired app URL with token bootstrap.
- [x] Implement `visualViewport` keyboard-inset tracking and `FOCUSED_INPUT_HIDDEN_BY_KEYBOARD` anomaly detection.
- [x] Ensure touch/tap hit-testing (`pointerdown`/`touchend`) accurately detects sticky-bar occlusion on mobile viewports.

### Baseline Tests
- [x] Unit/integration tests for token issuance, expiration, invalid-token rejection, and unauthorized origin rejection (`tests/unit/phase2-pairing.test.ts` — 3/3 passed).
- [x] Mobile viewport Playwright tests simulating `visualViewport` shrink and confirming `FOCUSED_INPUT_HIDDEN_BY_KEYBOARD` emission (`tests/browser/e2e-phase2-mobile.test.ts` — 1/1 passed).

### Exit Criteria
- Scanning the QR code from a real iOS browser/WebView streams live viewport and tap-occlusion telemetry to `axtape mcp` without USB cables.

Files:
- `docs/IMPLEMENT.md` (modified)
- `package.json` (modified)
- `packages/bridge/package.json` (modified)
- `packages/bridge/src/index.ts` (modified)
- `packages/bridge/src/pairing.ts` (added)
- `packages/core/src/observer.ts` (modified)
- `packages/vite/src/index.ts` (modified)
- `pnpm-lock.yaml` (modified)
- `tests/browser/e2e-phase2-mobile.test.ts` (added)
- `tests/unit/phase2-pairing.test.ts` (added)

---

## Phase 3 — 2KB Production Flight Recorder & Deterministic Local Repro: done

Refs: RQ-6, RQ-7, RQ-8, RQ-11, DC-2, M-3, M-4

### Entry Criteria
- Phase 1 `axtape@1` schema stabilized.

### Implementation Checklist
- [x] Implement `axtape/recorder`: zero-dependency, write-only production ring buffer with automatic PII redaction (input values, auth/cookie headers, query params, email/card/JWT patterns).
- [x] Add automated Brotli size check enforcing `<= 2.5 KB` (measured: **2,296 B Brotli**).
- [x] Implement `axtape repro <tape.json>`: Playwright replay runner reproducing recorded viewport, navigation, interactions, optional `--screenshot <path>` pixel capture, and comparing recorded vs. current anomalies (`REPRODUCED` / `FIXED` / `DIVERGED`).
- [x] Implement `--export-test <path>` generating clean, dependency-free Playwright `.spec.ts` regression tests.

### Baseline Tests
- [x] Redaction test suite covering sensitive inputs, headers, tokens, emails, and credit-card-like numbers across all event kinds (`tests/unit/phase3-recorder.test.ts` — 3/3 passed).
- [x] Bundle size CI gate verifying `axtape/recorder` <= 2.5 KB Brotli (2,296 B) and strictly zero WebSocket/eval/remote-control symbols.
- [x] Replay tests verifying a recorded bug tape reports `REPRODUCED` before fix (with PNG screenshot), `FIXED` after fix, and emits a passing standalone Playwright spec (`tests/browser/e2e-phase3-repro.test.ts` — 1/1 passed).

### Exit Criteria
- A production tape captured in a browser can be replayed locally via `npx axtape repro tape.json` and exported into a passing Playwright regression test.

Files:
- `docs/IMPLEMENT.md` (modified)
- `packages/recorder/package.json` (added)
- `packages/recorder/src/index.ts` (added)
- `packages/recorder/tsconfig.json` (added)
- `packages/repro/package.json` (added)
- `packages/repro/src/cli.ts` (added)
- `packages/repro/src/index.ts` (added)
- `packages/repro/tsconfig.json` (added)
- `pnpm-lock.yaml` (modified)
- `tests/browser/e2e-phase3-repro.test.ts` (added)
- `tests/unit/phase3-recorder.test.ts` (added)

---

## Phase 4 — Optional Tier-2 Deep Adapters (`lithent` & `state-ref`): done

Refs: RQ-9, DC-1, M-6

### Entry Criteria
- Phase 1 and Phase 3 complete with stable `AxTapeAdapter` contract.

### Implementation Checklist
- [x] Finalize public `AxTapeAdapter` interface (`waitForStable`, `captureTurnTrace`) and `registerAdapter()` in core with zero overhead when unused.
- [x] Implement `axtape/adapter-lithent` integrating `nextTick()` / `lithent-concurrent` idle signals and causal `renew()` traces.
- [x] Implement `axtape/adapter-state-ref` integrating path-level write journals and `createDraft` field-diff snapshots.

### Baseline Tests
- [x] Adapter contract compliance tests for both `axtape/adapter-lithent` and `axtape/adapter-state-ref` (`tests/unit/phase4-adapters.test.ts` — 4/4 passed).
- [x] Verify universal core bundle size and behavior remain unchanged when adapters are not installed.

### Exit Criteria
- Both adapters attach seamlessly to the same `axtape@1` tape and MCP tools without altering universal core behavior.

Files:
- `docs/IMPLEMENT.md` (modified)
- `packages/adapter-lithent/package.json` (added)
- `packages/adapter-lithent/src/index.ts` (added)
- `packages/adapter-lithent/tsconfig.json` (added)
- `packages/adapter-state-ref/package.json` (added)
- `packages/adapter-state-ref/src/index.ts` (added)
- `packages/adapter-state-ref/tsconfig.json` (added)
- `packages/core/src/client-entry.ts` (modified)
- `packages/core/src/observer.ts` (modified)
- `pnpm-lock.yaml` (modified)
- `tests/unit/phase4-adapters.test.ts` (added)

---

## Phase 5 — Test Hardening (Security, Edge Cases & Cross-Browser Resilience): done

Refs: RQ-3, RQ-6, RQ-7, RQ-11, RQ-12, RQ-13, DC-2, M-2, M-3, M-4

### Entry Criteria
- Phases 1–4 implemented and passing baseline tests.

### Implementation Checklist
- [x] Fuzz-test PII redaction against obfuscated inputs, nested JSON error messages, and malformed URLs.
- [x] Stress-test `layoutAudit`, `scrollMap`, and `inspectStyles` on complex real-world DOM patterns: Shadow DOM, CSS transforms, `isolation: isolate`, `position: sticky` inside nested overflow containers, horizontal overflow, low contrast, and rapid SPA route transitions.
- [x] Security audit of WebSocket/QR pairing bridge: CSRF/origin checks, replay of expired tokens, malformed origins, and loopback-only binding when `--lan` is off.
- [x] Configure macOS and Linux CI matrix (Node.js 22+) with cross-platform Chrome executable detection.

### Baseline Tests
- [x] Zero-leak redaction fuzz suite (115+ adversarial payloads across `axtape` & `axtape/recorder`; `tests/unit/phase5-hardening.test.ts` — 3/3 passed).
- [x] Complex DOM stress test in real Chrome (`tests/browser/e2e-phase5-hardening.test.ts` — 1/1 passed).
- [x] Security regression tests for bridge auth, expired token replay, malformed origins, and dev/prod 0B tree-shaking boundaries.

### Exit Criteria
- All hardening suites pass cleanly with zero known P0/P1 defects.

Files:
- `.github/workflows/ci.yml` (modified)
- `docs/IMPLEMENT.md` (modified)
- `tests/browser/chrome-path.ts` (added)
- `tests/browser/e2e-phase1.test.ts` (modified)
- `tests/browser/e2e-phase2-mobile.test.ts` (modified)
- `tests/browser/e2e-phase3-repro.test.ts` (modified)
- `tests/browser/e2e-phase5-hardening.test.ts` (added)
- `tests/unit/phase5-hardening.test.ts` (added)

---

## Phase 6 — End-to-End Integration & Flagship React/Next.js Demo Verification: done

Refs: RQ-1, RQ-2, RQ-4, RQ-5, RQ-8, RQ-10, DC-1, M-1, M-2, M-4, M-5

### Entry Criteria
- Phase 5 hardening complete.

### Implementation Checklist
- [x] Build flagship `examples/react-checkout-demo` (React 19 + Vite) containing realistic mobile sticky occlusion, CSS transform/overflow clipping, and dead-click bugs plus `?mode=fixed`.
- [x] Run end-to-end integration tests exercising the full loop: Live Observer → MCP (`layoutAudit`, `inspectStyles`, `actAndTrace`, `get_latest_tape`, `save_tape`) → `axtape repro` (`REPRODUCED` + PNG screenshot → `FIXED` + exported Playwright `.spec.ts`).
- [x] Record reproducible token-efficiency benchmark on the React 19 demo (`rawDOM=1,389 tok` vs `layoutAudit=209 tok`, `fullTape=308 tok`) in `README.md`.
- [x] Polish English `README.md` with Quick Start, MCP configuration, verified metrics, and workspace package map (manual physical iOS device check `M-2` ready for pre-public release).

### Baseline Tests
- [x] Full automated E2E pipeline test running `examples/react-checkout-demo` through capture, MCP query, replay, screenshot, and exported Playwright spec (`tests/browser/e2e-phase6-showcase.test.ts` — 1/1 passed).

### Exit Criteria
- Automated unit (21/21) and real Chrome E2E (6/6) suites pass across all 9 workspace packages; ready for deferred code review and physical iOS QR check (`M-2`) before public launch.

Files:
- `README.md` (modified)
- `docs/IMPLEMENT.md` (modified)
- `examples/react-checkout-demo/index.html` (added)
- `examples/react-checkout-demo/package.json` (added)
- `examples/react-checkout-demo/src/App.tsx` (added)
- `examples/react-checkout-demo/src/main.tsx` (added)
- `examples/react-checkout-demo/tsconfig.json` (added)
- `examples/react-checkout-demo/vite.config.ts` (added)
- `pnpm-lock.yaml` (modified)
- `pnpm-workspace.yaml` (modified)
- `tests/browser/e2e-phase6-showcase.test.ts` (added)

---

## Phase 7 — Consolidated Review Remediation & Unified CLI: done

Refs: RQ-3, RQ-5, RQ-6, RQ-8, RQ-10, RQ-12, DC-3, DC-4, M-1, M-2, M-4

### Entry Criteria
- Consolidated review (`doc-driven-reviewer-v1`) completed on Phases 1–6 with 4 Critical and 8 Warning findings.

### Implementation Checklist
- [x] **Critical #1 (`saveTape` path containment):** Enforce `options.dir` containment within `tapesDir`, reject `..`/separators in filenames, and cap `readJsonBody` at `maxBodyBytes` (1 MiB).
- [x] **Critical #2 (QR token security & reconnect backoff):** Move `?__axtape_token` into `sessionStorage`, scrub immediately from URL via `history.replaceState`, and add bounded exponential backoff on initial `401`/`403` failures.
- [x] **Critical #3 (`replayTape` false-negative `FIXED` fix):** Replay `nav`/`viewport`, verify `CLIPPED_INTERACTIVE` and `FOCUSED_INPUT_HIDDEN_BY_KEYBOARD` in `finalCheck`, return `DIVERGED` if only unverifiable codes exist, and use monotonic `target_${stepIdx}` identifiers in `generatePlaywrightTest`.
- [x] **Critical #4 (`actAndTrace` global race fix):** Replace per-call `win.fetch`/`console.error` monkey-patching with a reference-counted `WeakMap` tap.
- [x] **Warnings & Suggestions:** Auto-set `server.host = true` in `axtape/vite` when `remote: true`, reject pending RPCs & clear stale `lastPushedTape` immediately on WS close with `sessionId` ownership check, escape React 19 `:r0:` IDs & guard URL parsing in `axtape/recorder` (`2,356 B` Brotli), distinguish scrollable containers from hard clipping in `layoutAudit`, compute Porter-Duff alpha-composited WCAG contrast ratios, serialize MCP `stdio` queue & guard non-JSON bridge responses, deduplicate `exportTape` anomalies, add optional note input on `<axtape-pill>`, and ship unified `packages/cli` (`axtape mcp` / `axtape repro`).
- [x] **Doc Sync:** Clarify `v0.1` React 19 + Vite showcase vs. `v0.2` Next.js example in `docs/REQUIREMENTS.md` (`RQ-10`) and document unified `axtape` CLI in `README.md` (WebKit CI matrix deferred to `v0.2`).

### Baseline Tests
- [x] Unit & security regression suite (`tests/unit/phase7-review-remediation.test.ts` — 6/6 passed; total unit tests: **27/27 passed**).
- [x] Real Chrome E2E remediation suite (`tests/browser/e2e-phase7-remediation.test.ts` — 2/2 passed; total Chrome E2E tests: **8/8 passed**).
- [x] Production `axtape/recorder` Brotli size gate passing at **2,356 B** (`<= 2.5 KB`).

### Exit Criteria
- All 4 Critical and 8 Warning findings from the consolidated review are remediated with regression tests passing across all 10 workspace packages.

Files:
- `README.md` (modified)
- `docs/IMPLEMENT.md` (modified)
- `docs/REQUIREMENTS.md` (modified)
- `packages/bridge/src/index.ts` (modified)
- `packages/cli/package.json` (added)
- `packages/cli/src/cli.ts` (added)
- `packages/cli/tsconfig.json` (added)
- `packages/core/src/client-entry.ts` (modified)
- `packages/core/src/observer.ts` (modified)
- `packages/core/src/pill.ts` (modified)
- `packages/core/src/probes.ts` (modified)
- `packages/core/src/schema.ts` (modified)
- `packages/mcp/src/cli.ts` (modified)
- `packages/mcp/src/index.ts` (modified)
- `packages/recorder/src/index.ts` (modified)
- `packages/repro/src/index.ts` (modified)
- `packages/vite/src/index.ts` (modified)
- `pnpm-lock.yaml` (modified)
- `tests/browser/e2e-phase6-showcase.test.ts` (modified)
- `tests/browser/e2e-phase7-remediation.test.ts` (added)
- `tests/unit/phase7-review-remediation.test.ts` (added)

---

## Phase 8 — v0.2 DX: Onboarding CLI (`connect` / `init`), `axtape_wait_for_tape`, `HANGING_REQUEST`, and Self-Discovery: done

Refs: RQ-14, RQ-15, RQ-16, RQ-17, DC-6, DC-7, DC-8, DC-9, M-7, M-8, M-9, M-10

### Entry Criteria
- Phases 1–7 (`v0.1.0`) passing unit and Chrome E2E suites cleanly.
- `DC-6`–`DC-9` recorded in `docs/DESIGN.md`.

### Implementation Checklist
- [x] Add `src/cli/onboarding.ts` implementing `connectAgent()` (`claude`, `codex`, `cursor`, `antigravity` with JSON & section-safe TOML merging, `--dry-run`, `--bridge-url`, `--global`/`--project`, `--config`) and `initViteProject()` (safe `vite.config.{ts,mts,js,mjs,cjs}` detection & 1-line `axtapeVitePlugin()` insertion with `manual_required` fallback).
- [x] Extend `src/cli/cli.ts` with `connect`, `init`, and universal `--json` support across `connect`, `init`, `repro`, and `help` (including structured JSON errors).
- [x] Extend `AxtapeBridge` (`src/bridge/index.ts`) with `waitForTape()` and loopback-only `GET /__axtape/tape/wait?timeoutMs=...&sessionId=...` (abort/close cleanup, bounded timeout `[100, 240_000]`, structured timeout payload) and expose `axtape_wait_for_tape` in `src/mcp/index.ts`.
- [x] Add `HANGING_REQUEST` anomaly code and configurable `hangingRequestMs` (default `10_000ms`, `<= 0` disables) to `LiveObserver` (`src/core/observer.ts`), `axtapeVitePlugin` (`src/vite/index.ts`), and production `createFlightRecorder` (`src/recorder/index.ts`) while staying strictly `<= 2.5 KB` Brotli (measured **2,475 B Brotli**).
- [x] Fix `LiveObserver.exportTape` anomaly deduplication so distinct `HANGING_REQUEST` / `HTTP_ERROR` / `UNCAUGHT_ERROR` entries without DOM targets are preserved.
- [x] Ship `llms.txt` and `skills/axtape/SKILL.md` (and publish both in `package.json` `files`), plus update `README.md` and `CHANGELOG.md` for `v0.2.0`.

### Baseline Tests
- [x] Unit tests for `connectAgent` across all 4 targets (JSON merge, TOML section merge/append, `--dry-run`, malformed JSON safety, invalid `--bridge-url`), `initViteProject` (standard TS/JS/ESM/CJS, idempotency, complex config fallback), and CLI `--json` subcommands (`tests/unit/phase8-v02-dx.test.ts`).
- [x] Unit tests for `AxtapeBridge.waitForTape` & `axtape_wait_for_tape` (immediate resolution on `tape_push`, structured timeout, concurrent waiters, abort cleanup).
- [x] Unit tests for `HANGING_REQUEST` in both `LiveObserver` and `createFlightRecorder` (fires after threshold, clears on fast settle, clears on `stop()`, redacts query/path/auth/body, and passes `dist/recorder/recorder.min.js <= 2.5 KB` Brotli gate at **2,475 B**).

### Exit Criteria
- All four v0.2 DX capabilities work cleanly via CLI, MCP, and browser/recorder APIs with zero regressions on Phases 1–7.

Files:
- `CHANGELOG.md` (modified)
- `README.md` (modified)
- `docs/DESIGN.md` (modified)
- `docs/IMPLEMENT.md` (modified)
- `docs/MANUAL_TEST_CHECKLIST.md` (modified)
- `docs/REQUIREMENTS.md` (modified)
- `llms.txt` (added)
- `package.json` (modified)
- `skills/axtape/SKILL.md` (added)
- `src/bridge/index.ts` (modified)
- `src/cli/cli.ts` (modified)
- `src/cli/onboarding.ts` (added)
- `src/core/client-entry.ts` (modified)
- `src/core/observer.ts` (modified)
- `src/core/schema.ts` (modified)
- `src/mcp/index.ts` (modified)
- `src/recorder/index.ts` (modified)
- `src/vite/index.ts` (modified)
- `tests/unit/core-and-mcp.test.ts` (modified)
- `tests/unit/phase8-v02-dx.test.ts` (added)

---

## Phase 9 — v0.2 Test Hardening (Edge Cases, Security & Recorder Budget): done

Refs: RQ-11, RQ-12, RQ-14, RQ-15, RQ-16, RQ-17, DC-6, DC-7, DC-8, DC-9, M-7, M-8, M-9

### Entry Criteria
- Phase 8 implementation and baseline unit tests passing.

### Implementation Checklist
- [x] Verify non-loopback requests to `GET /__axtape/tape/wait` are rejected with HTTP 403.
- [x] Stress-test concurrent `waitForTape` callers, mid-wait abort cleanup, and stale pre-wait tape rejection.
- [x] Verify `HANGING_REQUEST` redaction with adversarial URLs (tokens in query string, emails in URL path, auth headers, request bodies) in both `LiveObserver` and `createFlightRecorder`, and verify `recorder.min.js` remains **2,475 B Brotli** (`<= 2,560 B`) with zero dev/WebSocket symbols.
- [x] Verify `axtape init` does not corrupt configs with custom `plugins` variables, comments, or CRLF line endings, and `axtape connect codex` preserves unrelated TOML tables and comments.

### Baseline Tests
- [x] Dedicated hardening & review-remediation unit suite (`tests/unit/phase8-v02-dx.test.ts` — 15/15 passed; total unit suite: **42/42 passed**).

### Exit Criteria
- All hardening cases and `doc-driven-reviewer-v1` Critical/Warning remediation regressions pass with zero P0/P1 defects and strict Brotli size gate passing (**2,483 B / 2,560 B**).

Files:
- `docs/IMPLEMENT.md` (modified)
- `tests/unit/phase8-v02-dx.test.ts` (modified)

---

## Phase 10 — v0.2 End-to-End Chrome Integration & Review Remediation: done

Refs: RQ-14, RQ-15, RQ-16, RQ-17, DC-6, DC-7, DC-8, DC-9, M-7, M-8, M-9, M-10

### Entry Criteria
- Phase 9 hardening suite passing.

### Implementation Checklist
- [x] Add real Chrome E2E test (`tests/browser/e2e-phase8-v02.test.ts`) exercising:
  - `axtape_wait_for_tape` blocking until a real `<axtape-pill>` `#send` (**Send to Agent**) click arrives from Chrome carrying a redacted `HANGING_REQUEST`.
  - Real browser stalled `fetch` triggering redacted `HANGING_REQUEST` in both dev `LiveObserver` and production `createFlightRecorder`.
  - `axtape init` applied to a fresh temporary Vite app, validated with `esbuild.transform` and built cleanly via `vite build` verifying 0 B dev runtime in production output.
- [x] Remediate all `doc-driven-reviewer-v1` findings (Critical #1 arrow/factory Vite config handling, Critical #2 Codex TOML `[[array_of_tables]]` & quoted headers, Warning #3 comment/dynamic-import handling, Warning #4 MCP stdio error recovery & non-blocking `ping`/`axtape_wait_for_tape` + stdin close abort, Warning #5 pinned-`sessionId` disconnect wakeup, Warning #6 strict CLI flag parser, Warning #7 `esbuild` syntax validation, Warning #8 doc sync, plus Suggestions #9–#12).
- [x] Verify full `pnpm run test` (build + demo build + strict typecheck + **42/42 unit tests** + **10/10 real Chrome E2E tests**) and `npm pack --dry-run` (confirming `llms.txt` and `skills/axtape/SKILL.md` are packaged in `@axtape/core@0.2.0`).

### Baseline Tests
- [x] Real Chrome E2E suite (`tests/browser/e2e-phase8-v02.test.ts` — 2/2 passed; total Chrome E2E suite: **10/10 passed**).

### Exit Criteria
- Full `pnpm run test` passes cleanly, `Files:` blocks are recorded for Phases 8–10, and `Current Handoff` is updated.

Files:
- `README.md` (modified)
- `docs/IMPLEMENT.md` (modified)
- `src/bridge/index.ts` (modified)
- `src/cli/cli.ts` (modified)
- `src/cli/onboarding.ts` (modified)
- `src/core/observer.ts` (modified)
- `src/mcp/index.ts` (modified)
- `src/recorder/index.ts` (modified)
- `tests/browser/e2e-phase8-v02.test.ts` (added)
- `tests/unit/core-and-mcp.test.ts` (modified)
- `tests/unit/phase8-v02-dx.test.ts` (modified)

---

## Phase 11 — Standalone/Auto-Start Bridge, Extension Packaging CLI & Element Pin Core: done

Refs: RQ-18, RQ-19, RQ-21, RQ-22, DC-10, DC-12, DC-13, M-11, M-13

### Entry Criteria
- `DC-10`, `DC-11`, `DC-12`, and `DC-13` confirmed in `docs/DESIGN.md`.
- Phases 1–10 baseline (`pnpm run test:unit`) passing cleanly.

### Implementation Checklist
- [x] Extend `AxtapeBridge` (`src/bridge/index.ts`, `src/bridge/pairing.ts`) with:
  - Loopback-only `GET /__axtape/health` returning `{ ok: true, service: 'axtape-bridge', version, port, sessions }`.
  - Loopback-restricted `chrome-extension://` WebSocket origin allow-list (rejecting non-loopback `chrome-extension://` and untrusted web origins with HTTP `403`).
- [x] Extend `src/cli/cli.ts` (and `src/bridge/auto-bridge.ts`, `src/mcp/cli.ts`) with:
  - `axtape bridge [--port 4848] [--host 127.0.0.1] [--lan] [--json]` standalone server command.
  - `axtape extension-path [--json]` resolving and returning the packaged `dist/extension` path.
  - Auto-bridge resolution in `axtape mcp` (probe `127.0.0.1:4848/__axtape/health` → probe `127.0.0.1:5173/__axtape/sessions` → auto-start loopback `AxtapeBridge` on `127.0.0.1:4848` with `EADDRINUSE` reuse fallback and clean shutdown on `stdin` close / signal; preserve explicit `--bridge-url` / `AXTAPE_BRIDGE_URL` behavior).
- [x] Extend `axtape@1` schema (`src/core/schema.ts`), probes (`src/core/probes.ts`), and observer (`src/core/observer.ts`):
  - Add `'dev-extension'` to `AxTapeSource` and optional `pinnedTarget?: PinnedTargetContext` to `AxTapeV1`.
  - Implement generic `capturePinnedTarget(el)` extracting `SemanticTarget`, `inspectStyles`, up to 8 nearest enclosing/preceding redacted `<!-- ... -->` HTML comments (max ancestor depth 6, `<= 200` chars each), and redacted loaded script/stylesheet resource URLs (`origin + pathname`, query stripped).
  - Add `formatClipboardPin(pinnedTarget, options)` for compact chat-ready pin summaries.
- [x] Extend `src/core/pill.ts`, `src/core/client-entry.ts`, and `src/core/relay.ts`:
  - Add pluggable transport (`'ws'` default vs `'extension'` `window.postMessage` relay with channel nonce) so `client-bundle.js` works identically in both Vite/QR and Chrome Extension modes.
  - Add **Pick** element-picker mode (hover outline, ignores `[data-axtape-internal="true"]`, `Esc` cancel), pinned chip display, and **Copy Pin** button alongside optional 1-line note and **Send to Agent**.
  - Keep `src/recorder/index.ts` untouched (`dist/recorder/recorder.min.js` **2,483 B Brotli** `<= 2.5 KB`).

### Baseline Tests
- [x] Unit tests for `GET /__axtape/health`, `chrome-extension://` loopback-only WS authorization, `axtape bridge`, `axtape extension-path --json`, and `axtape mcp` auto-start/reuse resolution (`tests/unit/phase11-v03-core.test.ts` — 9/9 passed).
- [x] Unit tests for `capturePinnedTarget` (HTML comment extraction, ancestor depth/count/length caps, PII redaction in comments and resource query strings, `localhost` resource preservation, and `formatClipboardPin`).
- [x] Confirm `dist/recorder/recorder.min.js` remains strictly `<= 2.5 KB` Brotli (**2,483 B**) and all existing unit tests remain green (**51/51 unit tests passed**, strict `tsc` typecheck passed).

### Exit Criteria
- `axtape bridge`, `axtape mcp` auto-bridge, `axtape extension-path`, pluggable `extension` client transport, and `pinnedTarget` Element Picker core pass all unit tests with zero regressions on Phases 1–10.

Files:
- `docs/IMPLEMENT.md` (modified)
- `src/bridge/auto-bridge.ts` (added)
- `src/bridge/index.ts` (modified)
- `src/bridge/pairing.ts` (modified)
- `src/cli/cli.ts` (modified)
- `src/core/browser.ts` (modified)
- `src/core/client-entry.ts` (modified)
- `src/core/index.ts` (modified)
- `src/core/observer.ts` (modified)
- `src/core/pill.ts` (modified)
- `src/core/probes.ts` (modified)
- `src/core/relay.ts` (added)
- `src/core/ring-buffer.ts` (modified)
- `src/core/schema.ts` (modified)
- `src/mcp/cli.ts` (modified)
- `src/mcp/index.ts` (modified)
- `tests/unit/phase11-v03-core.test.ts` (added)

---

## Phase 12 — Zero-Install Chrome Extension (MV3) with `activeTab` & Per-Origin `document_start` Auto-Attach: done

Refs: RQ-18, RQ-20, RQ-21, RQ-22, DC-11, DC-12, DC-13, M-11, M-12, M-13

### Entry Criteria
- Phase 11 exit criteria passed.

### Implementation Checklist
- [x] Create MV3 Chrome extension under `extension/`:
  - `extension/manifest.json` (`activeTab`, `scripting`, `storage`, `optional_host_permissions: ["http://*/*", "https://*/*"]`, zero install-time site-wide permissions).
  - `extension/src/auto-attach.ts`: pure origin normalization, port-free Chrome match patterns, dynamic content-script ID/descriptor builders, permission reconciliation, loopback bridge URL/port validation, and bounded reconnect backoff.
  - `extension/src/main-bootstrap.ts` (`MAIN` world bootstrap setting `window.__AXTAPE_CONFIG__ = { transport: 'extension', channelId, source: 'dev-extension' }` before running shared `client-bundle.js`).
  - `extension/src/content-relay.ts` (`ISOLATED` world bidirectional relay between `window.postMessage` and `chrome.runtime.Port` with `event.source === window` and channel nonce validation, plus 20s heartbeat keep-alive).
  - `extension/src/background.ts` (1:1 `tabId` ↔ WebSocket session manager to loopback bridge, bounded exponential reconnect backoff, on-demand `activeTab` injection, per-origin `chrome.scripting.registerContentScripts` with `runAt: "document_start"`, `chrome.permissions.onRemoved` auto-cleanup, and tab-close detach).
  - `extension/src/popup.html`, `extension/src/popup.ts`, `extension/src/popup.css` (bridge health indicator, loopback port setting, **Attach / Detach this tab**, and **Auto-attach on `<origin>`** requesting permission synchronously in click handler).
- [x] Wire `pnpm run build` (`scripts/build-extension.mjs`) in `package.json` to build `dist/extension/` (bundling extension scripts + syncing `manifest.json` version + copying popup assets and shared `client-bundle.js`), verify `dist/extension` is included via `package.json` `"files"`, and update `llms.txt`, `skills/axtape/SKILL.md`, and `README.md`.

### Baseline Tests
- [x] Unit tests for `extension/src/auto-attach.ts` (origin validation, rejecting `chrome://` / `file://` / invalid URLs, script ID stability, permission revocation reconciliation, loopback-only bridge port validation) (`tests/unit/phase12-extension.test.ts` — 5/5 passed).
- [x] Build & manifest validation tests verifying `dist/extension/` contains all referenced MV3 entry points, minimal install-time permissions, and `axtape extension-path --json` reports `exists: true` (**56/56 total unit tests passed**, strict `tsc` across `src/`, `extension/`, and demo).

### Exit Criteria
- `pnpm run build` emits a valid, self-contained unpacked MV3 extension in `dist/extension/` that passes all unit and manifest validation checks.

Files:
- `README.md` (modified)
- `docs/IMPLEMENT.md` (modified)
- `extension/manifest.json` (added)
- `extension/src/auto-attach.ts` (added)
- `extension/src/background.ts` (added)
- `extension/src/chrome.d.ts` (added)
- `extension/src/content-relay.ts` (added)
- `extension/src/main-bootstrap.ts` (added)
- `extension/src/popup.css` (added)
- `extension/src/popup.html` (added)
- `extension/src/popup.ts` (added)
- `extension/tsconfig.json` (added)
- `llms.txt` (modified)
- `package.json` (modified)
- `scripts/build-extension.mjs` (added)
- `skills/axtape/SKILL.md` (modified)
- `tests/unit/phase12-extension.test.ts` (added)

---

## Phase 13 — v0.3 Test Hardening (Extension Security, CSP/Mixed-Content, Reconnect & PII Redaction): done

Refs: RQ-11, RQ-12, RQ-18, RQ-19, RQ-20, RQ-21, DC-10, DC-11, DC-12, M-11, M-12, M-13

### Entry Criteria
- Phase 12 exit criteria passed.

### Implementation Checklist
- [x] Security tests for bridge WS upgrade: reject non-loopback `chrome-extension://`, malformed extension origins, and untrusted web origins (`403`); reject non-loopback `GET /__axtape/health` (`403`).
- [x] Hardening tests for `content-relay.ts` / `client-entry.ts` postMessage channel: ignore spoofed messages with wrong channel nonce or foreign `event.source`, prevent duplicate injection on repeated **Attach** clicks.
- [x] Hardening tests for `axtape mcp` auto-bridge under 5-way concurrent startup (`EADDRINUSE` race) and unrelated port occupant (must surface clear error rather than crashing or hijacking another service).
- [x] Adversarial PII redaction tests for `pinnedTarget.htmlComments` (40+ payloads: emails, JWTs, bearer tokens, API secret keys, credit-card-like strings inside comments; tightened `SENSITIVE_PATTERNS` + `SENSITIVE_KV_PATTERN` in `src/core/ring-buffer.ts`) and `pinnedTarget.resources` (sensitive query tokens stripped while preserving `localhost:8082` host/port).
- [x] Verify `dist/recorder/recorder.min.js` remains strictly `<= 2.5 KB` Brotli (**2,483 B**) with zero extension/WebSocket symbols.

### Baseline Tests
- [x] Dedicated hardening unit suite (`tests/unit/phase13-v03-hardening.test.ts` — 5/5 passed; total unit suite: **61/61 passed**).

### Exit Criteria
- All v0.3 hardening tests pass with zero P0/P1 defects and strict recorder Brotli gate passing (**2,483 B / 2,560 B**).

Files:
- `docs/IMPLEMENT.md` (modified)
- `src/core/ring-buffer.ts` (modified)
- `tests/unit/phase13-v03-hardening.test.ts` (added)

---

## Phase 14 — v0.3 Real Chrome Extension End-to-End Integration: done

Refs: RQ-18, RQ-19, RQ-20, RQ-21, RQ-22, DC-10, DC-11, DC-12, DC-13, M-11, M-12, M-13

### Entry Criteria
- Phase 13 hardening suite passing cleanly.

### Implementation Checklist
- [x] Add real Chrome (unpacked MV3 extension via `playwright-core` persistent context with Chrome-for-Testing/Chromium executable resolution in `tests/browser/chrome-path.ts`) E2E suite (`tests/browser/e2e-phase14-extension.test.ts`) testing:
  - Zero-install attachment to a local page served with **strict CSP (`connect-src 'none'`)**, verifying background relay bypasses page CSP and connects to loopback `AxtapeBridge` with `source: 'dev-extension'`.
  - Full MCP roundtrip (`axtape_list_sessions`, `axtape_layout_audit`, `axtape_inspect_styles`, `axtape_wait_for_tape`) against the extension-attached tab.
  - Interactive **Pick** mode clicking `#hero-cta` inside `<!-- START {nodeName=tems:tp, id=750, name=Sample} -->` / `<!-- START {nodeName=tems:cp, id=101, name=HeroCard} -->` comments, adding a 1-line note, clicking **Send to Agent**, and verifying `pinnedTarget.htmlComments`, `pinnedTarget.styles`, `pinnedTarget.resources` (query secrets stripped), and `note` arrive intact via MCP.
  - Per-origin `document_start` auto-attach across page reload capturing an early load-time `UNCAUGHT_ERROR`, followed by clean disable/detach leaving subsequent reloads untouched.
- [x] Resolve macOS `/var` → `/private/var` `realpath` symlink in `tests/browser/e2e-phase1.test.ts` and `tests/browser/e2e-phase8-v02.test.ts`, and add Playwright Chromium install step in `.github/workflows/ci.yml`.
- [x] Remediate all consolidated `doc-driven-reviewer-v1` findings (3 Critical, 7 Warning, 5 Suggestion):
  - **C-1**: Emit `Access-Control-Allow-Origin: <origin>` + `Vary: Origin` on loopback-only `GET /__axtape/health` strictly for valid `chrome-extension://` origins.
  - **C-2**: Persist `prepare_auto_attach` + handle `chrome.permissions.onAdded` in `extension/src/background.ts` so first-time permission prompts that close the Chrome popup still complete `document_start` registration idempotently.
  - **C-3**: Defer `port.disconnect()` after `{ type: 'detach' }` and tear down MAIN world on `port.onDisconnect` in `content-relay.ts` so in-place detach removes `<axtape-pill>` without reload and re-attach works cleanly.
  - **W-1–W-7 & S-1–S-5**: Quoted/JSON secret redaction + path PII scrubbing in `redactUrl`, `<axtape-pill>` `document_start` status/anomaly sync + detach listener cleanup, `window`-level Pick pointer/click capture isolation, `http:`-only `--auto-bridge`, strict `src/mcp/cli.ts` arg parsing, `closeIdleConnections`/`closeAllConnections` in `AxtapeBridge.close()`, extension RPC sender validation, narrowed `postMessage` `targetOrigin`, non-CSS `link` filtering, `#note` hotkey isolation, defensive WS validation, and `0.3.0` version/doc sync (`package.json`, `extension/manifest.json`, `src/mcp/index.ts`, `CHANGELOG.md`, `docs/DESIGN.md`).
- [x] Run full `pnpm run test` (build:all + strict typecheck + **61/61 unit tests** + **11/11 real Chrome E2E tests**) and `npm pack --dry-run` (`@axtape/core@0.3.0`, 108 files, verifying `dist/extension/*`, `llms.txt`, and `skills/axtape/SKILL.md`).

### Baseline Tests
- [x] Real Chrome MV3 extension E2E test suite (`tests/browser/e2e-phase14-extension.test.ts` — 1/1 passed, including strict CSP bypass, Element Pin, in-place detach/re-attach without reload, `document_start` pill sync & early error capture; total Chrome E2E suite: **11/11 passed**).

### Exit Criteria
- Full `pnpm run test` and `npm pack --dry-run` pass cleanly; all consolidated review findings remediated; `Files:` blocks and `Current Handoff` are updated for v0.3.0.

Files:
- `.github/workflows/ci.yml` (modified)
- `CHANGELOG.md` (modified)
- `docs/DESIGN.md` (modified)
- `docs/IMPLEMENT.md` (modified)
- `extension/manifest.json` (modified)
- `extension/src/background.ts` (modified)
- `extension/src/chrome.d.ts` (modified)
- `extension/src/content-relay.ts` (modified)
- `extension/src/main-bootstrap.ts` (modified)
- `extension/src/popup.ts` (modified)
- `package.json` (modified)
- `src/bridge/auto-bridge.ts` (modified)
- `src/bridge/index.ts` (modified)
- `src/core/client-entry.ts` (modified)
- `src/core/pill.ts` (modified)
- `src/core/probes.ts` (modified)
- `src/core/ring-buffer.ts` (modified)
- `src/mcp/cli.ts` (modified)
- `src/mcp/index.ts` (modified)
- `tests/browser/chrome-path.ts` (modified)
- `tests/browser/e2e-phase1.test.ts` (modified)
- `tests/browser/e2e-phase14-extension.test.ts` (added)
- `tests/browser/e2e-phase8-v02.test.ts` (modified)
- `tests/unit/phase13-v03-hardening.test.ts` (modified)

---

## Phase 15 — Scroll Timeline, Viewport Deduplication & Pinned Element Scroll/State Trajectory: done

Refs: RQ-21, RQ-23, RQ-11, DC-14, M-14

### Entry Criteria
- Phases 11–14 passing full `pnpm run test` and approved by `doc-driven-reviewer-v1`.
- `DC-14` confirmed in `docs/DESIGN.md`.

### Implementation Checklist
- [x] Extend `src/core/schema.ts` with `PinnedScrollSample` and optional `scrollTrace?: PinnedScrollSample[]` on `PinnedTargetContext`.
- [x] Update `LiveObserver` (`src/core/observer.ts`):
  - Suppress consecutive unchanged `viewport` events (`visualHeight`, `keyboardInsetPx`, `focusedOccluded`).
  - Record debounced (`200ms`, `>= 4px` delta) `kind: 'scroll'` events for window and nested scrollable containers (ignoring `[data-axtape-internal="true"]`), flushing pending scroll state on `exportTape()`.
  - Add `pinElement(el, doc, win)` live watcher tracking rAF-throttled scroll and `class`/`style` attribute mutations on the pinned element (recording up to 20 compressed keyframes on position/class/occlusion/rect/scroll changes, preserving baseline + latest state, refreshing styles on `exportTape()`, and cleaning up cleanly on unpin or `stop()`).
- [x] Wire `observer.pinElement` in `src/core/client-entry.ts`, show live keyframe count on `<axtape-pill>` chip (`src/core/pill.ts`), include scroll-trace summary in `formatClipboardPin` (`src/core/probes.ts`), and update `llms.txt` / `skills/axtape/SKILL.md` / `README.md` / `CHANGELOG.md`.
  - Omit noisy `textContent` labels on `html`/`body` root scroll containers (`src/core/selector.ts`) and deduplicate repeated `HTTP_ERROR` anomalies differing only by `(XXms)` duration (`src/core/observer.ts`).
- [x] Keep `src/recorder/index.ts` untouched (`dist/recorder/recorder.min.js` **2,483 B Brotli** `<= 2.5 KB`).

### Baseline Tests
- [x] Unit tests covering `viewport` deduplication, debounced `kind: 'scroll'` recording & flush, `PinnedScrollSample` keyframe compression/redaction/cap (<= 20), watcher cleanup on unpin/`stop()`, root scroll container label omission, `HTTP_ERROR` duration-agnostic dedup, and `formatClipboardPin` scroll-trace summary (`tests/unit/phase15-scroll-trace.test.ts` — 5/5 passed; total unit suite: **66/66 passed**).
- [x] Real Chrome E2E test verifying Pick → scroll through a sticky/class-toggling transition → Send to Agent delivers `kind: 'scroll'` events and `pinnedTarget.scrollTrace` keyframes showing `position` & `className` transitions (`tests/browser/e2e-phase15-scroll-trace.test.ts` — 1/1 passed; total Chrome E2E suite: **12/12 passed**).

### Exit Criteria
- Full `pnpm run test` passes cleanly (**66/66 unit + 12/12 Chrome E2E**), `recorder.min.js <= 2.5 KB` Brotli holds (**2,483 B**), and `dist/extension/` is rebuilt cleanly.

Files:
- `CHANGELOG.md` (modified)
- `README.md` (modified)
- `docs/DESIGN.md` (modified)
- `docs/IMPLEMENT.md` (modified)
- `docs/MANUAL_TEST_CHECKLIST.md` (modified)
- `docs/REQUIREMENTS.md` (modified)
- `llms.txt` (modified)
- `skills/axtape/SKILL.md` (modified)
- `src/core/client-entry.ts` (modified)
- `src/core/observer.ts` (modified)
- `src/core/pill.ts` (modified)
- `src/core/probes.ts` (modified)
- `src/core/schema.ts` (modified)
- `src/core/selector.ts` (modified)
- `tests/browser/e2e-phase15-scroll-trace.test.ts` (added)
- `tests/unit/phase15-scroll-trace.test.ts` (added)

---

## Phase 16 — Agent Self-Onboarding Command (`axtape agents help`): done

Refs: RQ-24, RQ-17, DC-15

### Entry Criteria
- Phases 1–15 passing full `pnpm run test` and committed (`v0.3.0`).
- `DC-15` confirmed in `docs/DESIGN.md`.

### Implementation Checklist
- [x] Implement `src/cli/agents-help.ts` (`buildAgentsHelpPayload`, `formatAgentsHelpMarkdown`) dynamically resolving installed `extensionPath`, `skillPath`, and `llmsPath` and emitting a concise LLM-executable onboarding runbook (MCP registration, skill installation, stable Chrome extension staging `~/.axtape/extension`, 10-second human Chrome step, optional Vite `init`, and post-setup rules).
- [x] Wire `axtape agents help [--json]` (plus `axtape agents [--json]` / `agents-help` / `agent-help` aliases) in `src/cli/cli.ts` and document in `help [--json]`, `README.md`, `llms.txt`, and `skills/axtape/SKILL.md`.

### Baseline Tests
- [x] Unit tests verifying structured payload, resolved existing asset paths, Markdown runbook content, CLI aliases, `--json` output, POSIX single-quote escaping (`$`, `'`, spaces), clean JSON `agentTargets`, and extra-argument/invalid-topic rejection (`tests/unit/phase16-agents-help.test.ts` — 3/3 passed; total unit suite: **69/69 passed**).

### Exit Criteria
- Full `pnpm run build && pnpm run typecheck && pnpm run test:unit` passes cleanly with zero regressions.

Files:
- `README.md` (modified)
- `docs/DESIGN.md` (modified)
- `docs/IMPLEMENT.md` (modified)
- `docs/REQUIREMENTS.md` (modified)
- `llms.txt` (modified)
- `skills/axtape/SKILL.md` (modified)
- `src/cli/agents-help.ts` (added)
- `src/cli/cli.ts` (modified)
- `tests/unit/phase16-agents-help.test.ts` (added)

---

## Phase 17 — Tape Origin (`startedAt`, `startUrl`, `droppedEvents`): done

Refs: RQ-25, RQ-6, RQ-7, DC-16

### Entry Criteria
- `v0.3.1` released; build, typecheck, 69 unit tests, and 12 Chrome tests pass on `main` (`0dc556f`).
- `DC-16` confirmed in `docs/DESIGN.md`.

### Implementation Checklist
- [x] Add the three optional fields to `AxTapeV1` and to the recorder's own tape type.
- [x] Track the URL of every retained event in the production recorder and in `LiveObserver`.
- [x] Number the requests in the order they were sent (`seq`, found necessary in Phase 19).
- [x] Register the recorder's listeners through one helper to stay under the 2,560 B gate (measured: 2,559 B then, **2,545 B** after Phase 19).

### Baseline Tests
- [x] Unit tests for both sources: in-place navigation, query and hash redaction, dropped events, time base, pause and resume; plus `clear()`, export before `start()`, and the size gate (`tests/unit/phase17-tape-origin.test.ts`, 15 tests). Undoing each of 11 key lines makes at least one test fail.
- [x] Real Chrome test with `history.pushState` (`tests/browser/e2e-phase17-tape-origin.test.ts`, 2 tests).

### Exit Criteria
- Build and typecheck pass, **82/82 unit** and **14/14 Chrome** tests passed at the end of this phase.

Files:
- `CHANGELOG.md` (modified)
- `README.md` (modified)
- `docs/DESIGN.md` (modified)
- `docs/IMPLEMENT.md` (modified)
- `docs/MANUAL_TEST_CHECKLIST.md` (modified)
- `docs/REQUIREMENTS.md` (modified)
- `src/core/observer.ts` (modified)
- `src/core/ring-buffer.ts` (modified)
- `src/core/schema.ts` (modified)
- `src/recorder/index.ts` (modified)
- `tests/browser/e2e-phase17-tape-origin.test.ts` (added)
- `tests/unit/phase17-tape-origin.test.ts` (added)

---

## Phase 18 — Race Replay and Verdict by Expectation: done

Refs: RQ-26, RQ-27, RQ-8, DC-17, DC-18, M-15, M-16

### Entry Criteria
- Phase 17 complete.

### Implementation Checklist
- [x] Start at `startUrl` and let steps and responses take turns by the rules in `docs/DESIGN.md` §10.
- [x] Move through the history of the page for recorded back and forward moves instead of loading the recorded URL.
- [x] Add `--expect`, `--ignore-request`, the `REPLAYED` status, and help text to both CLIs.
- [x] Export Playwright tests that contain the recorded delays, the turns, and the expectation, and quote every value that comes from a tape.

### Baseline Tests
- [x] Stale-response search in real Chrome: 10 of 10 `REPRODUCED` before the fix, 10 of 10 `FIXED` after each of two fixes (`tests/browser/e2e-phase18-race-replay.test.ts`, 11 tests).
- [x] A slower local server, a missing request, a tape from before 0.4, and the exported test run by Playwright: it fails before the fix and passes after it.
- [x] In-place navigation, back and forward, and the CLI (`tests/browser/e2e-phase18-in-place-navigation.test.ts`, 7 tests).
- [x] Timeline, start URL, expectation, export, and hostile tapes (`tests/unit/phase18-race-replay.test.ts`, 23 tests).

### Exit Criteria
- Build and typecheck pass and all earlier tests stay green.

Files:
- `package.json` (modified)
- `pnpm-lock.yaml` (modified)
- `src/cli/cli.ts` (modified)
- `src/repro/cli.ts` (modified)
- `src/repro/export-test.ts` (added)
- `src/repro/flags.ts` (added)
- `src/repro/index.ts` (modified)
- `src/repro/response-gate.ts` (added)
- `src/repro/timeline.ts` (added)
- `tests/browser/e2e-phase18-in-place-navigation.test.ts` (added)
- `tests/browser/e2e-phase18-race-replay.test.ts` (added)
- `tests/browser/race-app.ts` (added)
- `tests/unit/phase18-race-replay.test.ts` (added)

---

## Phase 19 — v0.4 Test Hardening and Release: done

Refs: RQ-25, RQ-26, RQ-27, DC-16, DC-17, DC-18, M-15, M-16

### Entry Criteria
- Phase 18 complete. Releasing needs the user's approval.

### Implementation Checklist
- [x] Concurrent requests to one path, endless streams, redirects, preflights, a click during the first load, debounced input, timers in shortened idle time, aborted requests, dropped connections, iframes, dropped events, and impossible clicks (`tests/browser/e2e-phase19-replay-hardening.test.ts`, 16 tests).
- [x] Keep the page of a hash router in recorded URLs and in the replay, which the Lithent side needs for `createHashRouter`.
- [x] Undo 25 key lines of the replay one by one: every fault makes a test fail.
- [x] Update `README.md`, `llms.txt`, `skills/axtape/SKILL.md`, and `CHANGELOG.md`; bump to `0.4.0`.
- [x] Review with `doc-driven-reviewer-v1`, once at the end together with the Lithent side, as the user asked. Fix all of its findings (3 critical, 12 warnings, 4 suggestions) with a real Chrome test for each behavior (`tests/browser/e2e-phase19-replay-accuracy.test.ts`, 25 tests): a request takes only an entry that can be its own, waits end in time, tokens behind a hash route are dropped, service workers are noticed, and the exported test agrees with the replay in 9 flows before and after a fix.
- [x] Let the tests decide when the server answers, so that no recording depends on the speed of the machine.
- [x] Undo 39 key lines of these fixes one by one: every fault makes a test fail.
- [x] Load `playwright-core` only for a replay. Before, every `npx @axtape/core` command failed where this optional peer was missing, also in 0.3.1. Found by installing the packed 0.4.0 in an empty project (`tests/unit/phase19-optional-playwright.test.ts`).
- [x] Release `0.4.0` (2026-12-23) and repeat the race experiment with the package installed from npm: 10 of 10 runs `REPRODUCED` before the fix and `FIXED` after it.

### Baseline Tests
- [x] **118/118 unit** and **73/73 Chrome** tests pass.

### Exit Criteria
- npm `latest` is `0.4.0` and the race experiment passes with it.

Files:
- `CHANGELOG.md` (modified)
- `README.md` (modified)
- `docs/DESIGN.md` (modified)
- `docs/IMPLEMENT.md` (modified)
- `docs/MANUAL_TEST_CHECKLIST.md` (modified)
- `extension/manifest.json` (modified)
- `llms.txt` (modified)
- `package.json` (modified)
- `skills/axtape/SKILL.md` (modified)
- `src/cli/cli.ts` (modified)
- `src/core/observer.ts` (modified)
- `src/core/ring-buffer.ts` (modified)
- `src/core/schema.ts` (modified)
- `src/mcp/index.ts` (modified)
- `src/recorder/index.ts` (modified)
- `src/repro/cli.ts` (modified)
- `src/repro/export-test.ts` (modified)
- `src/repro/index.ts` (modified)
- `src/repro/page-functions.ts` (added)
- `src/repro/response-gate.ts` (modified)
- `src/repro/timeline.ts` (modified)
- `tests/browser/e2e-phase18-in-place-navigation.test.ts` (modified)
- `tests/browser/e2e-phase18-race-replay.test.ts` (modified)
- `tests/browser/e2e-phase19-replay-accuracy.test.ts` (added)
- `tests/browser/e2e-phase19-replay-hardening.test.ts` (added)
- `tests/browser/race-app.ts` (modified)
- `tests/browser/replay-app.ts` (added)
- `tests/unit/phase13-v03-hardening.test.ts` (modified)
- `tests/unit/phase17-tape-origin.test.ts` (modified)
- `tests/unit/phase18-race-replay.test.ts` (modified)
- `tests/unit/phase19-optional-playwright.test.ts` (added)
- `tests/unit/phase3-recorder.test.ts` (modified)

---

## Phase 20 — Page Position in `scrollMap()`: done

Refs: RQ-3

### Entry Criteria
- `0.4.0` is on npm. The Lithent demo app ([lithent #184](https://github.com/superlucky84/lithent/issues/184)) found that `scrollMap()` answers `containers: []` on a page that is scrolled down.

### Implementation Checklist
- [x] Report the scroll position of the page itself in `page`, next to the unchanged `containers`.
- [x] Update `README.md`, `llms.txt`, `skills/axtape/SKILL.md`, the MCP tool description, and `CHANGELOG.md`.
- [x] Record the release of `0.4.0` in Phase 19.
- [x] Bump to `0.5.0`, with Phases 21 and 22.
- [ ] Release it. The release needs the user's approval.

### Baseline Tests
- [x] A page scrolled in both directions with an inner container, a page without a doctype, and a page that does not scroll (`e2e-phase20-page-scroll.test.ts`).
- [x] **118/118 unit** and **75/75 Chrome** tests pass.

### Exit Criteria
- An agent reads the position of the page with one `axtape_scroll_map` call.

Files:
- `CHANGELOG.md` (modified)
- `README.md` (modified)
- `docs/DESIGN.md` (modified)
- `docs/IMPLEMENT.md` (modified)
- `extension/manifest.json` (modified)
- `llms.txt` (modified)
- `package.json` (modified)
- `skills/axtape/SKILL.md` (modified)
- `src/core/probes.ts` (modified)
- `src/core/schema.ts` (modified)
- `src/mcp/index.ts` (modified)
- `tests/browser/e2e-phase20-page-scroll.test.ts` (added)

---

## Phase 21 — Clicks Like a Mouse in `actAndTrace()`: done

Refs: RQ-3

### Entry Criteria
- The Lithent demo app has a dialog that is not drawn once a field loses the focus. `axtape_act_and_trace` clicked with `el.click()`, the focus stayed in the field, and the tool showed a working dialog.

### Implementation Checklist
- [x] Send the press, move the focus, send the release and the click, in the order of Chrome.
- [x] Count changes of texts as DOM mutations. Their target is a text node, on which the check for elements of axtape threw.
- [x] Update `docs/DESIGN.md` and `CHANGELOG.md`.
- [ ] Release it with Phase 20.

### Baseline Tests
- [x] The same twelve targets clicked with the mouse of Playwright and with `actAndTrace()` give the same events, focus, and URL: buttons, links, text, SVG, labels, checkboxes, form submit, disabled controls, and cancelled presses (`e2e-phase21-real-click.test.ts`).
- [x] The tape has the point of the click, an element that goes away with the focus is not clicked, and a click that only changes a text is not dead.
- [x] **118/118 unit** and **90/90 Chrome** tests pass.

### Exit Criteria
- An agent that clicks with `axtape_act_and_trace` sees what a user with a mouse sees.

Files:
- `CHANGELOG.md` (modified)
- `docs/DESIGN.md` (modified)
- `docs/IMPLEMENT.md` (modified)
- `src/core/probes.ts` (modified)
- `tests/browser/e2e-phase21-real-click.test.ts` (added)

---

## Phase 22 — The Right Element in a Replay: done

Refs: RQ-8, RQ-26, DC-17

### Entry Criteria
- The report of the Lithent demo app has two clicks on `a.chip` with the texts `Tea` and `Cups & pots`. `repro` clicked the first `a.chip` both times and answered `REPRODUCED` for the corrected app too.

### Implementation Checklist
- [x] Choose among the elements with the recorded selector by the recorded text, then by the recorded place, for clicks, inputs, inner scrolling, and the anomaly checks. The recorder does not grow.
- [x] The same choice in exported tests.
- [x] Update `docs/DESIGN.md` §10 and `CHANGELOG.md`.
- [ ] Release it with Phases 20 and 21.

### Baseline Tests
- [x] Eleven pages with several equal selectors, each with a production and a dev tape, each through `repro` and its exported test: text, order, place, hidden copies, redacted, cut, and Korean texts, fields, and a text that comes late (`e2e-phase22-replay-target.test.ts`).
- [x] The report of the demo app gives `REPRODUCED` before and `FIXED` after the correction.
- [x] **118/118 unit** and **112/112 Chrome** tests pass.

### Exit Criteria
- A verdict never comes from a click on another element that shares the selector while the recorded one is on the page.

Files:
- `CHANGELOG.md` (modified)
- `docs/DESIGN.md` (modified)
- `docs/IMPLEMENT.md` (modified)
- `src/repro/export-test.ts` (modified)
- `src/repro/index.ts` (modified)
- `src/repro/page-functions.ts` (modified)
- `tests/browser/e2e-phase22-replay-target.test.ts` (added)

---

## Current Handoff

- **Completed**: Phases 1–22, except for releasing Phases 20–22. `v0.4.0` is on npm since 2026-12-23.
- **Next step**: Release `0.5.0` with the user's approval, once the pull request for Phases 20–22 is merged. The Lithent demo measures with that release.
- **Blockers**: None.
- **Branch**: `feat/race-replay`.
