# Manual Test Checklist — axtape

Release-facing manual verification gates to run before public launch (`v0.1.0`) and major milestones.

---

## M-1 — Desktop React Live Pair-Debugging via MCP
- **Covers**: `RQ-1`, `RQ-2`, `RQ-3`, `RQ-4`, `DC-1`, `DC-5`
- **Steps**:
  1. Start `examples/react-checkout-demo` with `axtape/vite` enabled and connect `axtape mcp` in Claude Code or Codex CLI.
  2. Open the app in desktop Chrome, trigger the sticky-header occluded CTA bug, and click **Send to Agent** on `<axtape-pill>`.
  3. Ask the local AI agent: *"Inspect the latest axtape and explain what went wrong."*
- **Pass Criteria**:
  - Agent retrieves the `axtape@1` tape via `axtape_get_latest_tape` in 1 call (response <= 600 tokens).
  - Tape identifies `CLICK_OCCLUDED` with exact target and blocker selectors without needing screenshots or DOM dumps.
  - Calling `axtape_inspect_styles` on a clipped or z-index-blocked element returns exact box model, flex/grid ancestor chain, stacking-context creator, and clipping edges.
  - Running `vite build` produces **0 B** of dev overlay or WebSocket code in production output.

## M-2 — Real iOS Device / In-App WebView QR Live Pairing
- **Covers**: `RQ-3`, `RQ-5`, `RQ-12`, `DC-4`
- **Steps**:
  1. Start the demo with `--lan` QR pairing enabled; verify default mode without `--lan` binds strictly to `127.0.0.1`.
  2. Scan the terminal QR code on a physical iPhone (iOS Safari and an In-App WebView such as Slack/KakaoTalk/Instagram WebView).
  3. Focus a lower-screen input field so the iOS soft keyboard appears and covers the field or submit button.
  4. Attempt to open the WebSocket from a second browser without the ephemeral token or after token expiry.
- **Pass Criteria**:
  - Local MCP `axtape_list_sessions` shows the iOS device with zero USB cable connected.
  - `visualViewport` height drop and `FOCUSED_INPUT_HIDDEN_BY_KEYBOARD` appear in the live tape.
  - Unauthorized/expired token connections are rejected with HTTP 401/403.

## M-3 — Production Flight Recorder Size & PII Redaction Audit
- **Covers**: `RQ-6`, `RQ-7`, `RQ-11`, `DC-2`
- **Steps**:
  1. Build a production bundle importing only `axtape/recorder` and measure minified Brotli size.
  2. Type realistic sensitive data (email, password, credit card number, bearer token in URL query) into form fields, trigger a failed API request, and call `recorder.exportTape()`.
  3. Inspect the exported JSON tape and production bundle symbols.
- **Pass Criteria**:
  - `axtape/recorder` minified Brotli size is **<= 2.5 KB**.
  - Exported JSON contains **zero** raw input values, passwords, emails, card numbers, cookies, or auth tokens.
  - Production bundle contains zero WebSocket, remote-eval, or DOM-control code.

## M-4 — Deterministic Local Replay & Playwright Test Export
- **Covers**: `RQ-8`
- **Steps**:
  1. Save a tape from `M-1` or `M-3` to `.axtape/tapes/sample.json`.
  2. Run `npx axtape repro .axtape/tapes/sample.json --screenshot .axtape/repro-before.png` against the buggy app.
  3. Apply the fix and re-run `npx axtape repro .axtape/tapes/sample.json --export-test tests/repro.spec.ts`.
  4. Run `npx playwright test tests/repro.spec.ts` independently (without `axtape` running).
- **Pass Criteria**:
  - Replay reports `REPRODUCED` before the fix, writes a valid PNG screenshot, and reports `FIXED` after the fix.
  - Exported `tests/repro.spec.ts` is clean, readable, has no runtime dependency on `axtape`, and passes under Playwright.

## M-5 — Flagship 30-Second Demo & Token Comparison Benchmark
- **Covers**: `RQ-10`, `DC-1`
- **Steps**:
  1. Run the 3 showcase bug scenarios on `examples/react-checkout-demo` with (a) raw Playwright/Chrome MCP and (b) `axtape` MCP.
  2. Record total turns, approximate input/output tokens, and whether the agent fixed each bug on the first attempt.
- **Pass Criteria**:
  - `axtape` achieves measurably fewer tokens and turns on occlusion and mobile keyboard scenarios, and the recorded numbers are documented reproducibly in the README.

## M-6 — Optional Tier-2 Adapters (`lithent` & `state-ref`)
- **Covers**: `RQ-9`, `DC-1`
- **Steps**:
  1. Connect `axtape/adapter-lithent` and `axtape/adapter-state-ref` to a sample app using `lithent` + `state-ref`.
  2. Trigger an interaction and inspect `adapterTraces` in `axtape_get_latest_tape`.
- **Pass Criteria**:
  - `adapterTraces` includes scheduler-idle settle metadata and path-level state write diffs.
  - Removing both adapters leaves universal Tier-1 telemetry working cleanly with zero errors.

---

## M-7 — One-Command Onboarding (`axtape connect` & `axtape init`)
- **Covers**: `RQ-14`, `RQ-17`, `DC-6`, `DC-7`
- **Steps**:
  1. Run `npx @axtape/core connect claude --dry-run --json` and `npx @axtape/core connect codex --dry-run --json`.
  2. Run `npx @axtape/core connect claude` in a project with an existing `.mcp.json` containing another MCP server.
  3. Run `npx @axtape/core init --dry-run` and then `npx @axtape/core init` in a Vite project (`vite.config.ts`).
- **Pass Criteria**:
  - `--dry-run` writes zero files and outputs valid JSON with exact target path and preview.
  - Existing MCP servers in `.mcp.json` / `config.toml` are preserved untouched; `axtape` registers `npx -y @axtape/core mcp`.
  - `axtape init` inserts `axtapeVitePlugin()` cleanly (or safely falls back to `manual_required` snippet on complex configs) and running `axtape init` a second time reports `already_configured`.

## M-8 — Hands-Free Pair Debugging (`axtape_wait_for_tape`)
- **Covers**: `RQ-15`, `DC-8`
- **Steps**:
  1. Start a Vite dev app with `axtapeVitePlugin()` and tell a connected coding agent: *"Wait for my next axtape and inspect it."*
  2. Agent calls `axtape_wait_for_tape({ timeoutMs: 60000 })`.
  3. Reproduce a UI issue in desktop Chrome or a QR-paired mobile WebView and tap **Send to Agent** on `<axtape-pill>`.
  4. Also verify calling `axtape_wait_for_tape({ timeoutMs: 1000 })` with no push returns a structured timeout payload.
- **Pass Criteria**:
  - `axtape_wait_for_tape` ignores stale earlier tapes and resolves immediately upon clicking **Send to Agent**.
  - Timeout returns `{ timedOut: true, waitedMs, activeSessions, suggested_action }` cleanly without crashing the MCP session.

## M-9 — Silent Failure Detection (`HANGING_REQUEST`)
- **Covers**: `RQ-16`, `RQ-7`, `RQ-11`, `DC-9`
- **Steps**:
  1. Trigger a `fetch('/api/slow?token=secret_123')` that never responds past `hangingRequestMs` (default 10s, testable with a lower threshold) in both dev `LiveObserver` and production `createFlightRecorder`.
  2. Export the tape and inspect `anomalies`.
  3. Measure `dist/recorder/recorder.min.js` Brotli size.
- **Pass Criteria**:
  - Both dev and production tapes contain a `HANGING_REQUEST` anomaly with method + pathname only (query token redacted, zero request body/auth headers).
  - Fast requests that settle before the threshold never emit `HANGING_REQUEST`.
  - `dist/recorder/recorder.min.js` remains **<= 2.5 KB Brotli**.

## M-10 — Agent Self-Discovery (`llms.txt`, `skills/axtape/SKILL.md`, CLI `--json`)
- **Covers**: `RQ-17`
- **Steps**:
  1. Inspect `llms.txt` and `skills/axtape/SKILL.md` and run `npm pack --dry-run`.
  2. Run `axtape help --json`, `axtape connect cursor --dry-run --json`, and `axtape init --dry-run --json`.
- **Pass Criteria**:
  - `llms.txt` and `skills/axtape/SKILL.md` are concise, accurate for `@axtape/core` v0.2, and included in the published tarball.
  - All CLI commands emit valid, machine-readable JSON when `--json` is passed.

---

## M-11 — Zero-Install Chrome Extension on HTTPS App via Auto-Started Bridge & MCP
- **Covers**: `RQ-18`, `RQ-19`, `RQ-22`, `DC-10`, `DC-13`
- **Steps**:
  1. Run `npx @axtape/core extension-path` and load the printed `dist/extension` folder in `chrome://extensions` (Developer mode → Load unpacked).
  2. Ensure no standalone `axtape bridge` is running, then connect an AI coding agent (`axtape mcp` with default bridge resolution). Verify `GET http://127.0.0.1:4848/__axtape/health` returns `{ ok: true, service: "axtape-bridge" }`.
  3. Open an HTTPS app with zero `@axtape/core` dependency (e.g., an HTTPS React Router 7 SSR dev app or an HTTPS site with strict CSP), click the `axtape` extension icon, and click **Attach this tab**.
  4. From the AI agent, run `axtape_list_sessions`, `axtape_layout_audit`, and `axtape_inspect_styles`.
- **Pass Criteria**:
  - Target project's `package.json`, lockfile, and Vite/SSR config remain completely unmodified.
  - `<axtape-pill>` shows connected (`axtape`), `axtape_list_sessions` lists the tab with `source: "dev-extension"`, and MCP diagnostic tools return valid structured JSON without CSP or mixed-content errors.
  - Also verify running `axtape bridge` explicitly in a terminal causes `axtape mcp` to reuse that existing bridge cleanly without port conflict.

## M-12 — Per-Host `document_start` Auto-Attach Across Reloads & Permission Revocation
- **Covers**: `RQ-20`, `DC-11`
- **Steps**:
  1. On a newly loaded extension, confirm Chrome does **not** grant all-sites host access at install.
  2. Open a dev origin (e.g., `https://local-www.joongang.co.kr/mynews` or `http://localhost:5173`), open the extension popup, and enable **Auto-attach on `<origin>`**. Approve the native Chrome origin permission prompt.
  3. Trigger a page reload that emits an early script/network error during initial page load (`DOMContentLoaded`), then inspect the tape via `axtape_get_latest_tape`.
  4. Navigate to an unrelated site (e.g., `https://example.com`) and verify `<axtape-pill>` is **not** injected.
  5. Disable **Auto-attach** (or revoke the origin's site access in `chrome://extensions`), reload the dev origin, and verify `<axtape-pill>` no longer auto-injects.
- **Pass Criteria**:
  - Early load-time console/network errors on the opted-in origin are captured automatically across reload via `document_start` injection.
  - Unrelated origins remain untouched; revoking permission cleanly removes dynamic content scripts with no console errors.

## M-13 — Element Picker (`Pick`) with HTML Comments, Resource Summary & Clipboard Pin
- **Covers**: `RQ-21`, `RQ-7`, `RQ-11`, `DC-12`
- **Steps**:
  1. Open a page containing HTML debug comments (e.g., Moka `?cache=N&debug` or template comments) and local/CDN script assets, with `axtape` attached.
  2. Click **Pick** on `<axtape-pill>`, hover elements (verifying hover highlight ignores `<axtape-pill>` itself and `Esc` cancels cleanly), and click a target element inside an HTML-comment-annotated section.
  3. Enter a 1-line note (e.g., `"button click ignored on mobile"`), click **Copy Pin**, and also click **Send to Agent**.
  4. Call `axtape_get_latest_tape` from the AI agent and inspect `pinnedTarget` and `note`.
  5. Verify `dist/recorder/recorder.min.js` Brotli size remains `<= 2.5 KB`.
- **Pass Criteria**:
  - `pinnedTarget` contains accurate `target`, `styles` (CSS X-ray), nearest redacted `htmlComments` (e.g., `tems:tp`/`ct`/`cp` markers without secrets), and redacted `resources.scripts` / `resources.stylesheets` (distinguishing `localhost` redirected scripts from CDN URLs).
  - Clipboard contains a concise, readable pin summary ready to paste into chat.
  - Production `dist/recorder/recorder.min.js` remains strictly `<= 2.5 KB` Brotli with zero dev/extension symbols.

## M-14 — Scroll Timeline & Pinned Element Sticky/Scroll Trajectory
- **Covers**: `RQ-21`, `RQ-23`, `DC-14`
- **Steps**:
  1. Attach `axtape` to a scrollable page with a `position: sticky` header/sidebar or scroll-triggered `.is-sticky` / `position: fixed` element.
  2. Click **Pick** on `<axtape-pill>` and select the sticky element at the top of the page (`scrollY: 0`).
  3. Scroll down past the sticky transition point and back up, then click **Send to Agent**.
  4. Inspect `tape.events` and `tape.pinnedTarget.scrollTrace` via `axtape_get_latest_tape`.
- **Pass Criteria**:
  - `tape.events` contains compact debounced `kind: 'scroll'` entries without repeated identical `kind: 'viewport'` noise.
  - `tape.pinnedTarget.scrollTrace` contains `<= 20` keyframes capturing `scrollY`, `rect`, `position`, `className` transitions, and `occludedBy` (if occluded mid-scroll).
  - Clearing the pin or detaching leaves zero dangling listeners or `MutationObserver`s.

## M-15 — Race Replay and Verdict by Expectation
- **Covers**: `RQ-26`, `RQ-27`, `DC-17`, `DC-18`
- **Status**: Automated in `e2e-phase18-race-replay.test.ts`. Not run by hand in a real app yet.
- **Steps**:
  1. In an app where a slow first response overwrites a newer one, trigger the bug and export a tape.
  2. Run `npx @axtape/core repro tape.json --url <dev server> --expect '<selector>=<correct text>'`.
  3. Fix the bug and run the same command again.
- **Pass Criteria**:
  - `REPRODUCED` before the fix and `FIXED` after it, on every run.

## M-16 — Exported Race Regression Test
- **Covers**: `RQ-27`, `RQ-8`, `DC-18`
- **Status**: Automated in `e2e-phase18-race-replay.test.ts`. Not run by hand in a real app yet.
- **Steps**:
  1. Add `--export-test tests/race.spec.ts` to the command of `M-15`.
  2. Run the exported file with Playwright before and after the fix.
- **Pass Criteria**:
  - It fails before the fix, passes after it, and imports nothing from `@axtape/`.
