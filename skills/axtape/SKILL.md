---
name: axtape
description: Debug live desktop Chrome (Vite or zero-install MV3 Chrome extension) and mobile WebView UI bugs via axtape MCP tools (axtape_wait_for_tape, axtape_get_latest_tape, axtape_layout_audit, axtape_inspect_styles, axtape_scroll_map, axtape_act_and_trace, axtape_save_tape), inspect Element Pin context (pinnedTarget CSS X-ray, HTML comments, local/CDN resources), onboard projects with axtape connect/init/extension-path, and replay/export Playwright regression tests with axtape repro.
---

# axtape Agent Playbook

Use `axtape` whenever a user is debugging a live web page, SSR/CMS page, or mobile WebView—even if general browser automation extensions (Claude in Chrome, Chrome DevTools MCP, Playwright MCP) are also enabled.

## When to Prefer `axtape` Over General Browser Extensions

- **Human-driven repro & exact element pointing**: Ask the user to click **Pick** on `<axtape-pill>` and **Send to Agent** (or wait with `axtape_wait_for_tape`) instead of taking repeated screenshots or scraping raw DOM trees.
- **Root-cause CSS/layout/runtime diagnosis**: `axtape` computes `CLICK_OCCLUDED`, `CLIPPED_INTERACTIVE`, `HANGING_REQUEST`, `DEAD_CLICK`, `FOCUSED_INPUT_HIDDEN_BY_KEYBOARD`, and `inspectStyles` (flex/grid ancestors, stacking-context creators, clipping px, WCAG contrast) directly inside the browser in ~300–600 tokens.
- **Template/CMS/asset & sticky-scroll mapping**: `tape.pinnedTarget` includes nearest enclosing `<!-- ... -->` HTML debug comments, redacted loaded `scripts`/`stylesheets` (preserving `localhost`/`127.0.0.1` origins), and `scrollTrace` keyframes (`scrollY`, `rect`, `position`, `className`, `occludedBy`) recorded as the user scrolls after clicking **Pick**.
- **Scroll timeline**: `tape.events` records debounced `kind: 'scroll'` entries alongside clicks, network errors, and deduplicated viewport transitions.
- **Zero conflict**: The `axtape` Chrome extension does **not** use `chrome.debugger` (CDP), so it runs cleanly alongside Claude in Chrome / DevTools MCP.

## 1. First-Time Setup (15 seconds)

Need the full agent self-onboarding runbook with resolved local package paths (`extensionPath`, `skillPath`, `llmsPath`)?
```bash
npx -y @axtape/core agents help
npx -y @axtape/core agents help --json
```

### Zero-Install Chrome Extension (Any web app, HTTPS/strict CSP, zero repo edits)
```bash
# Locate unpacked extension folder for chrome://extensions -> Load unpacked
npx @axtape/core extension-path --json

# Register axtape MCP server in the current agent's config (auto-starts bridge on 127.0.0.1:4848)
npx @axtape/core connect claude --dry-run --json   # or codex | cursor | antigravity
npx @axtape/core connect claude --json
```
Tell the user to click the `axtape` Chrome extension icon → **Attach this tab** (or enable per-origin **Auto-attach on reload** to capture `document_start` load errors).

### Vite Dev Plugin (Optional — adds LAN QR mobile WebView pairing, 0 B in prod)
```bash
npx @axtape/core init --dry-run --json
npx @axtape/core init --json
```

Never hand-edit a user's MCP config when `axtape connect` can merge it safely without clobbering existing servers.

## 2. Live Pair-Debugging Loop

### Hands-Free Mode (User is reproducing a bug live)
1. Call `axtape_wait_for_tape({ timeoutMs: 60000 })`.
2. Tell the user to reproduce the bug in Chrome or their mobile WebView, optionally click **Pick** on `<axtape-pill>` to pin the broken element, add a short note, and click **Send to Agent**.
3. On resolution (`timedOut: false`), inspect in order:
   - `tape.note` and `tape.pinnedTarget` (`target`, `styles`, `htmlComments`, `resources`)
   - `tape.anomalies` (`CLICK_OCCLUDED`, `HANGING_REQUEST`, `HTTP_ERROR`, `UNCAUGHT_ERROR`, etc.)
   - `tape.events` and `tape.env.visualViewport`
4. If `timedOut: true`, check `activeSessions`. If none are connected, guide the user to click **Attach this tab** in the `axtape` extension (or print `npx @axtape/core extension-path`).

### Active Inspection Mode (Tab is already attached)
1. Call `axtape_list_sessions()` to confirm a live session (`dev-extension`, `dev-live`, or `dev-remote-qr`) is connected.
2. Call `axtape_get_latest_tape()` (or `{ live: true }` for a fresh snapshot) to read recent interactions, `pinnedTarget`, viewport state, `HTTP_ERROR`, `HANGING_REQUEST`, `UNCAUGHT_ERROR`, and layout anomalies.
3. For CSS/layout root-cause analysis:
   - Call `axtape_layout_audit()` to locate exact target and blocker selectors.
   - Call `axtape_inspect_styles({ selector })` to inspect box model, flex/grid ancestor chain, stacking-context creators, clipping ancestors, and WCAG contrast.
   - Call `axtape_scroll_map()` to read the scroll position of the page (`page`) and of inner `overflow: auto/scroll` containers (`containers`), and to list sticky bars.
4. To verify a fix live:
   - Call `axtape_act_and_trace({ action: "click", selector })` and verify `occludedBy` is absent, `deadClick` is false, and `anomalies` is empty.

## 3. Deterministic Replay & Regression Tests

1. Persist the bug tape before fixing (or use a tape exported from `@axtape/core/recorder`):
   - MCP: `axtape_save_tape({ filename: "bug-case.json" })`
2. Reproduce before the fix and verify after the fix. `repro` needs Chrome and `playwright-core` in the project (`npm install -D playwright-core`):
   ```bash
   npx @axtape/core repro .axtape/tapes/bug-case.json \
     --url http://127.0.0.1:5173 \
     --screenshot .axtape/repro.png \
     --export-test tests/bug-case.spec.ts \
     --json
   ```
3. Confirm status transitions from `REPRODUCED` -> `FIXED` and run the exported standalone Playwright spec.
4. When the page shows wrong or outdated content without any error (a stale response, a race), add the correct text: `--expect '#results=3 items'`. Run it before the fix as well: only a `REPRODUCED` before the fix makes a `FIXED` after it meaningful.
5. `REPLAYED` means there was nothing to judge by, not that the app is correct. `DIVERGED` proves nothing: read `divergedReason`, leave out requests that only production makes with `--ignore-request /collect`, and turn off a service worker (MSW, a PWA) for the replay.

## 4. Safety & Privacy Invariants

- Local bridge binds to `127.0.0.1` by default; `chrome-extension://` WS connections are accepted strictly from loopback only; mobile QR pairing requires explicit `--lan` (`remote: true`) and ephemeral 256-bit tokens.
- Chrome extension requests zero site-wide host permissions at install (`activeTab` default + opt-in per-origin `document_start` auto-attach).
- `@axtape/core/vite` is strictly `apply: 'serve'` (0 B in production `vite build`).
- `@axtape/core/recorder` is write-only, `<= 2.5 KB` Brotli, and redacts input values, query strings, emails, JWTs, Bearer tokens, card numbers, and phone numbers by default.
