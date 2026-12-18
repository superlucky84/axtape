# Implementation Plan — bugtape

> Status: **Phases 1–6 done** — ready for consolidated code review, physical iOS `M-2` check, and public launch prep.

---

## Phase 1 — Core Schema, Semantic Probes & Local Dev MCP Bridge: done

Refs: RQ-1, RQ-2, RQ-3, RQ-4, RQ-11, RQ-12, RQ-13, DC-1, DC-3, DC-5, M-1

### Entry Criteria
- `DC-3` (package layout) and `DC-5` (MCP bridge transport) confirmed.
- Node.js 22+ and pnpm workspace initialized.

### Implementation Checklist
- [x] Initialize TypeScript monorepo workspace with strict `tsc`, Vitest, and Playwright test harness.
- [x] Implement `bugtape@1` schema types, selector generator (`data-testid` > `#id` > `aria-label` > concise CSS), and bounded ring buffer.
- [x] Implement universal browser semantic probes: `layoutAudit()`, `scrollMap()`, `inspectStyles()`, `actAndTrace()`, and passive `Live Observer` event capture.
- [x] Build dev-only Shadow DOM `<bugtape-pill>` overlay with anomaly count and **"Send to Agent"** trigger.
- [x] Build local WebSocket bridge (`127.0.0.1` default) and `bugtape mcp` (`stdio`) exposing `bugtape_list_sessions`, `bugtape_get_latest_tape`, `bugtape_layout_audit`, `bugtape_scroll_map`, `bugtape_inspect_styles`, `bugtape_act_and_trace`, and `bugtape_save_tape`.
- [x] Implement `@bugtape/vite` plugin injecting the dev-only runtime (verified 0B in `vite build`).

### Baseline Tests
- [x] Unit tests for `bugtape@1` ring-buffer bounds, selector stability, CSS X-ray (`inspectStyles`) helpers, and structured MCP error payloads (`tests/unit/core-and-mcp.test.ts` — 8/8 passed).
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
- Scanning the QR code from a real iOS browser/WebView streams live viewport and tap-occlusion telemetry to `bugtape mcp` without USB cables.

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
- Phase 1 `bugtape@1` schema stabilized.

### Implementation Checklist
- [x] Implement `@bugtape/recorder`: zero-dependency, write-only production ring buffer with automatic PII redaction (input values, auth/cookie headers, query params, email/card/JWT patterns).
- [x] Add automated Brotli size check enforcing `<= 2.5 KB` (measured: **2,296 B Brotli**).
- [x] Implement `bugtape repro <tape.json>`: Playwright replay runner reproducing recorded viewport, navigation, interactions, optional `--screenshot <path>` pixel capture, and comparing recorded vs. current anomalies (`REPRODUCED` / `FIXED` / `DIVERGED`).
- [x] Implement `--export-test <path>` generating clean, dependency-free Playwright `.spec.ts` regression tests.

### Baseline Tests
- [x] Redaction test suite covering sensitive inputs, headers, tokens, emails, and credit-card-like numbers across all event kinds (`tests/unit/phase3-recorder.test.ts` — 3/3 passed).
- [x] Bundle size CI gate verifying `@bugtape/recorder` <= 2.5 KB Brotli (2,296 B) and strictly zero WebSocket/eval/remote-control symbols.
- [x] Replay tests verifying a recorded bug tape reports `REPRODUCED` before fix (with PNG screenshot), `FIXED` after fix, and emits a passing standalone Playwright spec (`tests/browser/e2e-phase3-repro.test.ts` — 1/1 passed).

### Exit Criteria
- A production tape captured in a browser can be replayed locally via `npx bugtape repro tape.json` and exported into a passing Playwright regression test.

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
- Phase 1 and Phase 3 complete with stable `BugTapeAdapter` contract.

### Implementation Checklist
- [x] Finalize public `BugTapeAdapter` interface (`waitForStable`, `captureTurnTrace`) and `registerAdapter()` in core with zero overhead when unused.
- [x] Implement `@bugtape/adapter-lithent` integrating `nextTick()` / `lithent-concurrent` idle signals and causal `renew()` traces.
- [x] Implement `@bugtape/adapter-state-ref` integrating path-level write journals and `createDraft` field-diff snapshots.

### Baseline Tests
- [x] Adapter contract compliance tests for both `@bugtape/adapter-lithent` and `@bugtape/adapter-state-ref` (`tests/unit/phase4-adapters.test.ts` — 4/4 passed).
- [x] Verify universal core bundle size and behavior remain unchanged when adapters are not installed.

### Exit Criteria
- Both adapters attach seamlessly to the same `bugtape@1` tape and MCP tools without altering universal core behavior.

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
- [x] Zero-leak redaction fuzz suite (115+ adversarial payloads across `@bugtape/core` & `@bugtape/recorder`; `tests/unit/phase5-hardening.test.ts` — 3/3 passed).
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
- [x] Run end-to-end integration tests exercising the full loop: Live Observer → MCP (`layoutAudit`, `inspectStyles`, `actAndTrace`, `get_latest_tape`, `save_tape`) → `bugtape repro` (`REPRODUCED` + PNG screenshot → `FIXED` + exported Playwright `.spec.ts`).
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

## Current Handoff

- **Completed**: All 6 planned phases implemented and verified end-to-end (`@bugtape/core`, `@bugtape/bridge`, `@bugtape/mcp`, `@bugtape/vite`, `@bugtape/recorder` 2,296 B Brotli, `@bugtape/repro`, `@bugtape/adapter-lithent`, `@bugtape/adapter-state-ref`, `examples/react-checkout-demo`; 21/21 unit tests + 6/6 real Chrome E2E tests passing).
- **Next step**: Consolidated code review (`doc-driven-reviewer-v1` when requested), physical iOS device QR check (`M-2` in `docs/MANUAL_TEST_CHECKLIST.md`), and optional npm publish + public repo launch.
- **Blockers**: None.
- **Latest commit**: Phase 6 completion commit on `main` (see `git log -1`).
