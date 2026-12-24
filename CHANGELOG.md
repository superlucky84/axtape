# Changelog

## 0.5.0

Tools that see what a user sees.

### Added
- `scrollMap()` and `axtape_scroll_map` report the scroll position of the page itself in `page`. Before, only inner scroll containers were listed, so a scrolled page looked like one that does not scroll.

### Fixed
- `actAndTrace()` and `axtape_act_and_trace` click as a mouse does: press, focus, release, `click`, with the coordinates of the element. Before, the click sent no press and left the focus in the field that had it, so a bug that starts when a field loses the focus did not show up. Clicking an SVG element no longer throws.
- `actAndTrace()` counts a click that only changes a text. Before, it threw inside its own observer, counted nothing, and reported `DEAD_CLICK`.
- `repro` and exported tests use the element that the user meant when several have the recorded selector: the one with the recorded text, and of several, the nearest to the recorded place. Before, they used the first one, so a click on one of several `a.chip` ran on another chip and the verdict was wrong without a warning. This also works for tapes that exist already.

## 0.4.0 (2026-12-23)

Race replay.

### Added
- **`axtape repro` replays races.** Clicks and `fetch` responses take turns in the recorded order and with the recorded delays, on a local server of any speed. The browser itself holds each local answer at its headers, so streaming, redirects, CORS, and aborts keep working (`RQ-26`, `DC-17`).
- **`--expect '<selector>=<text>'`** judges bugs that leave no error, such as a stale response (`RQ-27`, `DC-18`).
- **`--ignore-request <path,...>`** leaves out recorded requests that the local app does not send, such as analytics.
- `--export-test` writes the delays, the order, and the expectation into the Playwright test when responses are on the tape.
- Tapes carry `startedAt` (the time event offsets count from), `startUrl` (the page where the oldest retained event happened), `droppedEvents` when the ring buffer discarded older events, and `seq` on `network` events (the order in which requests were sent). `env.url` is still the URL at export time (`RQ-25`, `DC-16`).
- Recorded URLs keep the page of a hash router (`#/users/1`), so its tapes start there and go back in it. Any other hash is still dropped, also one behind a hash route.
- `onWait` in `replayTape()` tells which recorded request a replay waits for. The CLI prints it to stderr.
- The result of `repro` contains `requests` and, with `--expect`, the text that was found.

### Changed
- `REPLAYED` replaces `CLEAN`. A replay without an expectation and without recorded anomalies has nothing to judge by.
- `--url` with only an origin opens the recorded page there instead of `/`. Redacted query values are left out of the start URL.
- A tape whose recorded request is not sent during the replay ends as `DIVERGED` unless a recorded anomaly happens again. Before, it could be reported as `FIXED`.
- A click that is not possible (disabled or hidden target) ends as `DIVERGED` with the reason instead of an exception.
- No test is exported when a replay ends as `DIVERGED`.
- `recorder.clear()` adds the removed events to `droppedEvents`.

### Fixed
- `npx @axtape/core <command>` failed for every command where `playwright-core` was not installed. Only `repro` needs it now. It also finds the one in your project, and otherwise says how to install it.
- A tape of an app that navigates in place was replayed from the page where it was exported.
- A recorded back or forward move reloaded the page and, for tapes of the production recorder, opened the recorded production origin even with `--url`. It now moves through the history of the replayed page.
- A request that the app aborted no longer counts as a recorded `HTTP_ERROR` when a tape is judged.
- Values from a tape can no longer end up as code in an exported test.
- Checkboxes, radio buttons, `<select>`, and date, number, and range fields can be replayed, and a field that was cleared stays empty. A click on a label no longer toggles its checkbox twice.
- An exported test repeats back and forward moves.
- The path of a request with a relative URL follows the address of the page and its `<base>`, also in the Chrome extension.
- Requests to `data:` and `blob:` URLs are no longer recorded. The URL holds the data itself.
- A long error message or button label no longer blocks the recorded page while it is redacted.

`@axtape/core/recorder` is 2,545 B Brotli (was 2,483 B; the limit is still 2,560 B).

## 0.3.1 (2026-12-22)

One-line agent self-onboarding.

### Highlights
- **`axtape agents help [--json]`** (aliases: `axtape agents`, `axtape agents-help`, `axtape agent-help`): prints a runbook that an AI coding agent (Claude Code, Codex CLI, Cursor, Antigravity) can follow to finish setup by itself, resolving the installed package's real `extensionPath`, `skillPath`, and `llmsPath`:
  1. Register the MCP server (`axtape connect <agent>`).
  2. Install the `skills/axtape/SKILL.md` skill (`npx -y skills add superlucky84/axtape` or copy).
  3. Copy the unpacked extension to the stable path `~/.axtape/extension/`.
  4. Tell the human to load it via `chrome://extensions` → **Load unpacked**.
  5. Optionally run `axtape init` for the Vite plugin.
- Shell-safe POSIX single-quoting for emitted `cp` paths, runnable `agentTargets` commands in `--json` mode (no trailing comments), and `INVALID_INPUT` errors for extra positional arguments.
- Updated `README.md`, `llms.txt`, `skills/axtape/SKILL.md`, and docs (`RQ-24`, `DC-15`).

## 0.3.0 (2026-12-22)

Zero-Install MV3 Chrome Extension & Element Pin milestone.

### Highlights
- **Zero-Install MV3 Chrome Extension (`dist/extension/`, `axtape extension-path`)**:
  - Works on **any** web page (Vite/RR7 SSR, legacy MPAs, CMS pages, HTTPS apps with strict CSP `connect-src 'none'`) with zero target-repo code or dependency changes.
  - Background service worker relays `MAIN` ↔ `ISOLATED` (`window.postMessage` with per-tab random channel nonce) ↔ local loopback bridge WebSocket (`127.0.0.1:4848`), never occupying `chrome.debugger` (CDP) so it coexists cleanly with Claude in Chrome / DevTools MCP.
  - Two-tier permission model: minimal install-time permissions (`activeTab`, `scripting`, `storage`) with on-demand **Attach this tab** plus opt-in per-origin **Auto-attach on reload** (`document_start` injection via `optional_host_permissions`, with automatic cleanup on permission revocation).
- **Standalone Bridge & Auto-Start in `axtape mcp`**:
  - Added `axtape bridge [--port 4848] [--host 127.0.0.1] [--lan] [--json]` and loopback-only `GET /__axtape/health` (with loopback-restricted `chrome-extension://` CORS & WebSocket auth).
  - `axtape mcp` automatically probes `127.0.0.1:4848/__axtape/health` → Vite `127.0.0.1:5173/__axtape/sessions` → otherwise auto-starts an embedded loopback bridge on `127.0.0.1:4848` (with `EADDRINUSE` reuse fallback and clean shutdown).
- **Element Pin (`Pick` / `Copy Pin` / `pinnedTarget`) & Scroll Trajectory**:
  - Added interactive **Pick** mode and **Copy Pin** button to `<axtape-pill>` capturing `SemanticTarget`, `inspectStyles` CSS X-ray, up to 8 nearest enclosing/preceding redacted `<!-- ... -->` HTML comments (max depth 6, `<= 200` chars), and redacted loaded script/stylesheet URLs (`origin + pathname`, preserving `localhost`/`127.0.0.1` origins while stripping query secrets).
  - Added debounced `kind: 'scroll'` timeline recording, consecutive `viewport` event deduplication, and live pinned-element `scrollTrace` keyframes (up to 20 compressed keyframes capturing `scrollY`, `containerScrollTop`, `rect`, `position`, `className` toggles, and mid-scroll `occludedBy`).
  - Kept `@axtape/core/recorder` untouched (`2,483 B` Brotli `<= 2.5 KB`, zero extension/WebSocket symbols).
- **Updated Agent Self-Discovery**: Updated `llms.txt`, `skills/axtape/SKILL.md`, and `README.md` with v0.3 extension setup and guidance for using `axtape` alongside general Chrome extensions.

## 0.2.0 (2026-12-22)

Developer Experience (DX) & Agent Self-Discovery milestone (#6).

### Highlights
- **One-Command Onboarding (`axtape connect` & `axtape init`)**:
  - `npx @axtape/core connect <claude|codex|cursor|antigravity>` cleanly merges `axtape` MCP config (JSON or section-safe Codex TOML) without clobbering existing servers, supporting `--dry-run`, `--bridge-url`, `--global`/`--project`, `--config`, and `--json`.
  - `npx @axtape/core init` detects `package.json` and `vite.config.{ts,mts,js,mjs,cjs}`, safely applying the 1-line `axtapeVitePlugin()` setup or falling back to `manual_required` with an exact snippet on dynamic configs.
- **Hands-Free Pair Debugging (`axtape_wait_for_tape`)**: Loopback-only blocking long-poll endpoint (`GET /__axtape/tape/wait?timeoutMs=...`) on `AxtapeBridge` and `axtape_wait_for_tape` MCP tool resolving immediately when `<axtape-pill>` pushes a fresh tape (or returning a structured timeout payload).
- **Silent Failure Detection (`HANGING_REQUEST`)**: Configurable `hangingRequestMs` (default `10_000ms`) in both dev `LiveObserver` and production `@axtape/core/recorder` (strictly `<= 2.5 KB` Brotli) with query/PII redaction and zero request-body/auth-header leakage.
- **Agent Self-Discovery & CLI `--json`**: Added `llms.txt`, `skills/axtape/SKILL.md`, and universal `--json` output across `connect`, `init`, `repro`, and `help`.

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
