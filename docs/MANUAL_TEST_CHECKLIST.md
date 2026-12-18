# Manual Test Checklist — bugtape

Release-facing manual verification gates to run before public launch (`v0.1.0`) and major milestones.

---

## M-1 — Desktop React Live Pair-Debugging via MCP
- **Covers**: `RQ-1`, `RQ-2`, `RQ-3`, `RQ-4`, `DC-1`, `DC-5`
- **Steps**:
  1. Start `examples/react-checkout-demo` with `@bugtape/vite` enabled and connect `bugtape mcp` in Claude Code or Codex CLI.
  2. Open the app in desktop Chrome, trigger the sticky-header occluded CTA bug, and click **Send to Agent** on `<bugtape-pill>`.
  3. Ask the local AI agent: *"Inspect the latest bugtape and explain what went wrong."*
- **Pass Criteria**:
  - Agent retrieves the `bugtape@1` tape via `bugtape_get_latest_tape` in 1 call (response <= 600 tokens).
  - Tape identifies `CLICK_OCCLUDED` with exact target and blocker selectors without needing screenshots or DOM dumps.
  - Calling `bugtape_inspect_styles` on a clipped or z-index-blocked element returns exact box model, flex/grid ancestor chain, stacking-context creator, and clipping edges.
  - Running `vite build` produces **0 B** of dev overlay or WebSocket code in production output.

## M-2 — Real iOS Device / In-App WebView QR Live Pairing
- **Covers**: `RQ-3`, `RQ-5`, `RQ-12`, `DC-4`
- **Steps**:
  1. Start the demo with `--lan` QR pairing enabled; verify default mode without `--lan` binds strictly to `127.0.0.1`.
  2. Scan the terminal QR code on a physical iPhone (iOS Safari and an In-App WebView such as Slack/KakaoTalk/Instagram WebView).
  3. Focus a lower-screen input field so the iOS soft keyboard appears and covers the field or submit button.
  4. Attempt to open the WebSocket from a second browser without the ephemeral token or after token expiry.
- **Pass Criteria**:
  - Local MCP `bugtape_list_sessions` shows the iOS device with zero USB cable connected.
  - `visualViewport` height drop and `FOCUSED_INPUT_HIDDEN_BY_KEYBOARD` appear in the live tape.
  - Unauthorized/expired token connections are rejected with HTTP 401/403.

## M-3 — Production Flight Recorder Size & PII Redaction Audit
- **Covers**: `RQ-6`, `RQ-7`, `RQ-11`, `DC-2`
- **Steps**:
  1. Build a production bundle importing only `@bugtape/recorder` and measure minified Brotli size.
  2. Type realistic sensitive data (email, password, credit card number, bearer token in URL query) into form fields, trigger a failed API request, and call `recorder.exportTape()`.
  3. Inspect the exported JSON tape and production bundle symbols.
- **Pass Criteria**:
  - `@bugtape/recorder` minified Brotli size is **<= 2.5 KB**.
  - Exported JSON contains **zero** raw input values, passwords, emails, card numbers, cookies, or auth tokens.
  - Production bundle contains zero WebSocket, remote-eval, or DOM-control code.

## M-4 — Deterministic Local Replay & Playwright Test Export
- **Covers**: `RQ-8`
- **Steps**:
  1. Save a tape from `M-1` or `M-3` to `.bugtape/tapes/sample.json`.
  2. Run `npx bugtape repro .bugtape/tapes/sample.json --screenshot .bugtape/repro-before.png` against the buggy app.
  3. Apply the fix and re-run `npx bugtape repro .bugtape/tapes/sample.json --export-test tests/repro.spec.ts`.
  4. Run `npx playwright test tests/repro.spec.ts` independently (without `bugtape` running).
- **Pass Criteria**:
  - Replay reports `REPRODUCED` before the fix, writes a valid PNG screenshot, and reports `FIXED` after the fix.
  - Exported `tests/repro.spec.ts` is clean, readable, has no runtime dependency on `bugtape`, and passes under Playwright.

## M-5 — Flagship 30-Second Demo & Token Comparison Benchmark
- **Covers**: `RQ-10`, `DC-1`
- **Steps**:
  1. Run the 3 showcase bug scenarios on `examples/react-checkout-demo` with (a) raw Playwright/Chrome MCP and (b) `bugtape` MCP.
  2. Record total turns, approximate input/output tokens, and whether the agent fixed each bug on the first attempt.
- **Pass Criteria**:
  - `bugtape` achieves measurably fewer tokens and turns on occlusion and mobile keyboard scenarios, and the recorded numbers are documented reproducibly in the README.

## M-6 — Optional Tier-2 Adapters (`lithent` & `state-ref`)
- **Covers**: `RQ-9`, `DC-1`
- **Steps**:
  1. Connect `@bugtape/adapter-lithent` and `@bugtape/adapter-state-ref` to a sample app using `lithent` + `state-ref`.
  2. Trigger an interaction and inspect `adapterTraces` in `bugtape_get_latest_tape`.
- **Pass Criteria**:
  - `adapterTraces` includes scheduler-idle settle metadata and path-level state write diffs.
  - Removing both adapters leaves universal Tier-1 telemetry working cleanly with zero errors.
