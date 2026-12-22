# Implementation Plan — axtape

> Status: **Phases 1–10 done** — `v0.2.0` (`#6`) DX features implemented, reviewed & remediated (42/42 unit + 10/10 Chrome E2E, `recorder` 2,483 B Brotli).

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

## Current Handoff

- **Completed**: Phases 1–10 complete (`v0.2.0` / issue `#6`) on branch `feat/v0.2-dx` with all `doc-driven-reviewer-v1` Critical/Warning findings remediated and verified (`pnpm run build:all`, `pnpm run typecheck`, **42/42 unit tests**, **10/10 real Chrome E2E tests**, `recorder.min.js` at **2,483 B Brotli** `<= 2,560 B`, `npm pack --dry-run` verified).
- **Next step**: Merge `feat/v0.2-dx` PR for `axtape #6`, then proceed with `lithent #182` and `lithent #179`.
- **Blockers**: None.
- **Latest commit**: Committed on `feat/v0.2-dx` (see `git log -1`).

