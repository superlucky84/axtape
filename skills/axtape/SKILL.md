---
name: axtape
description: Debug live desktop Chrome and mobile WebView UI bugs via axtape MCP tools (axtape_wait_for_tape, axtape_get_latest_tape, axtape_layout_audit, axtape_inspect_styles, axtape_scroll_map, axtape_act_and_trace, axtape_save_tape), onboard Vite projects with axtape init/connect, and replay/export Playwright regression tests with axtape repro.
---

# axtape Agent Playbook

Use `axtape` whenever debugging a live web app or mobile WebView instead of dumping raw HTML or taking repeated blind screenshots.

## 1. First-Time Setup (15 seconds)

Check or apply setup using machine-readable `--json` flags:

```bash
# Preview Vite plugin setup safely, then apply
npx @axtape/core init --dry-run --json
npx @axtape/core init --json

# Register axtape MCP server in the current agent's config
npx @axtape/core connect claude --dry-run --json   # or codex | cursor | antigravity
npx @axtape/core connect claude --json
```

Never hand-edit a user's MCP config when `axtape connect` can merge it safely without clobbering existing servers.

## 2. Live Pair-Debugging Loop

### Hands-Free Mode (User is reproducing a bug live)
1. Call `axtape_wait_for_tape({ timeoutMs: 60000 })`.
2. Tell the user to reproduce the bug in Chrome or their QR-paired mobile WebView and click **Send to Agent** on `<axtape-pill>`.
3. On resolution (`timedOut: false`), inspect `tape.anomalies` first, then `tape.events` and `tape.env.visualViewport`.
4. If `timedOut: true`, check `activeSessions` and offer to wait again once the user is ready.

### Active Inspection Mode (App is already open)
1. Call `axtape_list_sessions()` to confirm a live browser or mobile WebView is connected.
2. Call `axtape_get_latest_tape()` (or `{ live: true }` for a fresh snapshot) to read recent interactions, viewport state, `HTTP_ERROR`, `HANGING_REQUEST`, `UNCAUGHT_ERROR`, and layout anomalies.
3. For CSS/layout root-cause analysis (`CLICK_OCCLUDED`, `CLIPPED_INTERACTIVE`, `HORIZONTAL_OVERFLOW`, z-index or flex overflow issues):
   - Call `axtape_layout_audit()` to locate exact target and blocker selectors.
   - Call `axtape_inspect_styles({ selector })` to inspect box model, flex/grid ancestor chain, stacking-context creators, clipping ancestors, and WCAG contrast.
   - Call `axtape_scroll_map()` when dealing with inner `overflow: auto/scroll` containers or sticky bars.
4. To verify a fix live without scraping the DOM:
   - Call `axtape_act_and_trace({ action: "click", selector })` and verify `occludedBy` is absent, `deadClick` is false, and `anomalies` is empty.

## 3. Deterministic Replay & Regression Tests

1. Persist the bug tape before fixing (or use a tape exported from `@axtape/core/recorder`):
   - MCP: `axtape_save_tape({ filename: "bug-case.json" })`
2. Reproduce before the fix and verify after the fix:
   ```bash
   npx @axtape/core repro .axtape/tapes/bug-case.json \
     --url http://127.0.0.1:5173 \
     --screenshot .axtape/repro.png \
     --export-test tests/bug-case.spec.ts \
     --json
   ```
3. Confirm status transitions from `REPRODUCED` -> `FIXED` and run the exported standalone Playwright spec.

## 4. Safety & Privacy Invariants

- Dev bridge binds to `127.0.0.1` by default; mobile QR pairing requires explicit `remote: true` (`--lan`) and ephemeral 256-bit tokens.
- `@axtape/core/vite` is strictly `apply: 'serve'` (0 B in production `vite build`).
- `@axtape/core/recorder` is write-only, `<= 2.5 KB` Brotli, and redacts input values, query strings, emails, JWTs, Bearer tokens, card numbers, and phone numbers by default.
