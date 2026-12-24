# axtape

**Live Browser & Mobile WebView Pair-Debugger + Zero-Install Chrome Extension (Element Pin) + 2.5 KB Deterministic Flight Recorder for AI Coding Agents.**

Works with **any web app** — React, Next.js, React Router 7, Vue, Svelte, CMS/MPA, Vanilla HTML, and Lithent.

> Status: **`v0.4.0`** — single scoped npm package (`@axtape/core`) shipping one-line agent self-onboarding (`npx -y @axtape/core agents help`), a **Zero-Install MV3 Chrome Extension** (`dist/extension`), **Element Pin (`Pick` / `Copy Pin`)** with HTML comment & local-resource context, standalone/auto-started `axtape bridge`, one-command onboarding (`connect` / `init`), hands-free `axtape_wait_for_tape`, `HANGING_REQUEST` detection, `llms.txt`, and `skills/axtape/SKILL.md`. See [`docs/`](./docs/) and [`examples/react-checkout-demo`](./examples/react-checkout-demo).

---

## Why axtape?

AI coding agents can write 500 lines of frontend code in 30 seconds, yet still struggle to debug real browser and mobile bugs:

- **Playwright MCP / Chrome DevTools MCP / general AI browser extensions** are built for *AI-driven browsing*—burning thousands of tokens per turn on raw DOM snapshots and screenshots, guessing with sleeps while missing sticky-header occlusion, CSS stacking-context traps, nested scroll containers, and iOS keyboard viewport shifts.
- **Error trackers (Sentry)** capture stack traces without interaction context. **Session replays (LogRocket / FullStory)** produce heavy videos built for humans to watch, not compact data an AI agent can replay deterministically.
- **Human-to-AI bug handoff is broken**: reproducing a bug takes a human 5 seconds, yet explaining *which element, which template, and which local script* broke takes paragraphs—and the agent still guesses wrong.

**`axtape` runs cleanly alongside general Chrome extensions (never occupies `chrome.debugger` / CDP) and delivers a compact ~300–600 token semantic protocol (`axtape@1`) directly from the browser you're already using.**

| Capability | Playwright / Chrome AI Extensions | Sentry / LogRocket | **axtape** |
| --- | --- | --- | --- |
| Human-AI live pair debugging ("Watch what I clicked & pinned") | AI drives browser | No | **Yes (Zero-Install Chrome Ext + Vite + iOS QR + `axtape_wait_for_tape`)** |
| Element Pin (`Pick` → CSS X-ray + HTML comments + local/CDN resources + `Copy Pin`) | Raw DOM / screenshots | No | **Yes (~300–600 tokens structured JSON + 5-line chat pin)** |
| Layout, occlusion & CSS X-ray (`layoutAudit`, `inspectStyles`, `scrollMap`) | Raw DOM / screenshots | No | **~209–326 tokens structured JSON** |
| Real iOS In-App WebView keyboard/viewport pairing (zero USB) | No | Partial | **Yes (LAN QR + 256-bit ephemeral token)** |
| Production <= 2.5 KB Brotli PII-redacted flight tape → local deterministic replay | No | Video / stack trace only | **Yes (`npx @axtape/core repro` + `--screenshot` + `.spec.ts`)** |
| Agent & framework support | Often vendor-locked | Universal | **Claude Code, Codex, Cursor, Antigravity · Any web framework + Tier-2 adapters** |

---

## Quick Start (15 Seconds)

### Fastest: Let Your AI Agent Set Everything Up Automatically

Paste this into Claude Code, Codex CLI, Cursor, or Antigravity:

> **Run `npx -y @axtape/core agents help` and follow the steps to set up axtape for me.**

`agents help` prints an LLM-ready runbook (or structured JSON with `--json`) with resolved package paths so your agent automatically registers the MCP server, installs `SKILL.md`, copies the Chrome extension to `~/.axtape/extension`, and tells you the single 10-second `chrome://extensions` Load Unpacked step.

### Path A: Zero-Install Chrome Extension (Zero app code or dependency changes)

Works on **any** web page—Vite/React Router 7 SSR apps, legacy MPAs, CMS pages, and HTTPS pages with strict CSP (relayed via the MV3 background service worker to `127.0.0.1:4848`).

```bash
# 1. Print the packaged unpacked extension path and load it in chrome://extensions (Load unpacked)
npx @axtape/core extension-path

# 2. Register axtape MCP in your local AI coding agent (auto-starts/reuses 127.0.0.1:4848 bridge)
npx @axtape/core connect claude       # .mcp.json (or --global -> ~/.claude.json)
npx @axtape/core connect cursor       # .cursor/mcp.json (or --global)
npx @axtape/core connect codex        # ~/.codex/config.toml (or --project)
npx @axtape/core connect antigravity  # ~/.gemini/antigravity/mcp_config.json
```

Then in Chrome:
1. Click the `axtape` extension icon → **Attach this tab** (uses minimal `activeTab` permission — zero site-wide permissions at install).
2. Optionally toggle **Auto-attach on reload** per origin (`document_start` injection to catch early page-load/hydration errors).
3. On `<axtape-pill>`, click **Pick** to pin any element (captures CSS X-ray, nearest redacted `<!-- ... -->` HTML comments, loaded `localhost`/CDN scripts & stylesheets, and live `scrollTrace` keyframes if you scroll through sticky/fixed transitions after pinning), add an optional 1-line note, and click **Send to Agent** (or **Copy Pin** to paste into any chat).

Need a dedicated bridge terminal (or `--lan` QR mode)?
```bash
npx @axtape/core bridge              # loopback 127.0.0.1:4848 (GET /__axtape/health)
npx @axtape/core bridge --lan        # opt-in LAN QR pairing
```

### Path B: Vite Dev Plugin (0 B in production `vite build`)

```bash
npm install -D @axtape/core
npx @axtape/core init            # detects vite.config.{ts,js,mjs} and adds axtapeVitePlugin() safely (use --dry-run to preview)
```

Or add the plugin manually:

```ts
// vite.config.ts
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { axtapeVitePlugin } from '@axtape/core/vite';

export default defineConfig({
  plugins: [
    react(),
    axtapeVitePlugin({
      remote: process.env.AXTAPE_LAN === '1', // auto-binds LAN host & prints terminal QR for iOS/Android WebView pairing
    }),
  ],
});
```

### Available MCP Tools (**8 tools**)

When `npx -y @axtape/core mcp` starts without an explicit `--bridge-url` / `AXTAPE_BRIDGE_URL`, it automatically probes `127.0.0.1:4848/__axtape/health` → Vite `127.0.0.1:5173/__axtape/sessions` → otherwise auto-starts an embedded loopback bridge on `127.0.0.1:4848`.

- `axtape_wait_for_tape` — **hands-free pair debugging**: blocks until you reproduce the bug in Chrome or a mobile WebView and click **Send to Agent** on `<axtape-pill>` (returns immediately or a structured timeout payload)
- `axtape_list_sessions` — desktop Chrome (`dev-extension` / `dev-live`) & QR-paired mobile WebView sessions
- `axtape_get_latest_tape` — latest human-sent (`Send to Agent`) or live `axtape@1` tape (includes `pinnedTarget`, `note`, `HANGING_REQUEST`, `HTTP_ERROR`, `UNCAUGHT_ERROR`, and layout anomalies)
- `axtape_layout_audit` — sticky/fixed occlusion, horizontal overflow, hard-clipped CTAs, keyboard-hidden inputs
- `axtape_scroll_map` — scroll position of the page and of nested containers, plus sticky/fixed overlays
- `axtape_inspect_styles` — **CSS X-ray**: box model, flex/grid ancestor chain, stacking-context creators, clipping edges, alpha-composited WCAG contrast
- `axtape_act_and_trace` — click/input/scroll/focus with pre-click hit-test occlusion, DOM mutations, network count, and `DEAD_CLICK` detection
- `axtape_save_tape` — persist a tape safely inside `.axtape/tapes/<id>.json`

### Capture PII-Redacted Tapes in Production (`<= 2.5 KB` Brotli, zero deps)

```ts
import { createFlightRecorder } from '@axtape/core/recorder';

const recorder = createFlightRecorder({ hangingRequestMs: 10_000 });
recorder.start();

// Attach to Sentry / bug report modal (inputs, emails, JWTs, cards, phone numbers & query params are redacted by default)
const tape = recorder.exportTape('Checkout button unresponsive');
```

### Replay Deterministically & Export a Standalone Playwright Regression Test

`repro` needs Chrome and `playwright-core` in your project (`npm install -D playwright-core`). No other command does.

```bash
npx @axtape/core repro .axtape/tapes/react-checkout.json \
  --url http://127.0.0.1:5173 \
  --screenshot .axtape/before.png \
  --export-test tests/checkout-regression.spec.ts \
  --json
```

`--url` with only an origin opens the recorded page there. A URL with its own path or query is opened as is.

### Replay Races: Responses That Arrive in the Wrong Order

A stale response that overwrites a newer one leaves no error behind, only the wrong text. Say what the page should show:

```bash
npx @axtape/core repro tape.json --url http://127.0.0.1:5173 --expect '#results=3 items'
```

`repro` replays the recorded order of clicks and `fetch` responses with the recorded delays, however fast your local server is. The answers come from your local server; the browser holds them until it is their turn.

| Status | Meaning |
|---|---|
| `REPRODUCED` | The page shows another text than `--expect`, or a recorded anomaly happened again. |
| `FIXED` | The page shows the expected text, or no recorded anomaly happened again. |
| `REPLAYED` | The steps ran in order, and there was neither an expectation nor a recorded anomaly to judge them by. |
| `DIVERGED` | The app did not follow the tape, for example a recorded request was never sent. See `divergedReason`. No `--export-test` file is written. |

- Leave out requests that only production makes: `--ignore-request /collect,/analytics/*`.
- `--export-test` writes the delays, the order, and the expectation into a standalone Playwright test. It hands over each answer as a whole, so use `repro` for a stream that never ends.
- Turn off a service worker (MSW, a PWA) for the replay. Its answers cannot be held back, and `repro` ends as `DIVERGED` when it meets one.
- The tape has the length of what was typed, not the text. `repro` enters a placeholder of the same length, or another valid value in a date, number, or select field.
- A tape of an app without a web origin (`capacitor://`, `file://`) needs `--url`.
- Only `fetch` is recorded. `XMLHttpRequest` (the default of axios), IndexedDB, and timers are not, so a race between them is not replayed.

---

## Agent Self-Discovery

- [`llms.txt`](./llms.txt) — concise machine-readable overview of CLI commands, Chrome extension setup, MCP tools, and `axtape@1` anomaly codes
- [`skills/axtape/SKILL.md`](./skills/axtape/SKILL.md) — ready-to-use agent skill playbook for Claude Code, Codex CLI, Cursor, and Antigravity (including guidance for using `axtape` alongside general Chrome extensions)

---

## Verified Metrics (`examples/react-checkout-demo`)

Measured in `tests/browser/e2e-phase6-showcase.test.ts` on the React 19 checkout showcase (`390×844` mobile viewport):

- **`axtape_layout_audit` payload**: **209 tokens** (identifies both `#sticky-promo` occluding `[data-testid="checkout-submit"]` and `#coupon-card` clipping `[data-testid="apply-discount"]` in 1 call)
- **Full `axtape@1` flight tape**: **326 tokens** (vs. **1,389 tokens** for raw HTML even on a tiny 12-item demo, and 15,000–40,000+ tokens on typical production apps)
- **`@axtape/core/recorder` production bundle**: **2,545 B Brotli** (`<= 2.5 KB`, 0 runtime dependencies, strictly write-only, 115+ adversarial PII redaction fuzz tests passing, including `HANGING_REQUEST` tracking)
- **`@axtape/core/vite` production overhead**: **0 B** verified in `vite build`

---

## Subpath Exports & Bundled Extension

| Path | Role |
| --- | --- |
| `@axtape/core` (`bin: axtape`) | Core `axtape@1` types/probes/Element Pin + unified CLI (`agents help`, `bridge`, `extension-path`, `connect`, `init`, `mcp`, `repro`, `help`, `--json`) |
| `dist/extension/` (`axtape extension-path`) | Zero-install MV3 Chrome extension (`activeTab` default, opt-in per-origin `document_start` auto-attach, CSP-safe background relay) |
| `@axtape/core/vite` | Dev-only Vite plugin (`apply: 'serve'`, 0 B in prod, auto-enables `server.host` when `remote: true`) |
| `@axtape/core/recorder` | Zero-dep `<= 2.5 KB` Brotli write-only production flight recorder (with `HANGING_REQUEST` detection) |
| `@axtape/core/repro` | Playwright replay in the recorded order of clicks and responses (`REPRODUCED` / `FIXED` / `REPLAYED` / `DIVERGED`), `--expect`, `--screenshot`, and `--export-test` |
| `@axtape/core/mcp` | Thin `stdio` MCP server exposing all 8 tools (including `axtape_wait_for_tape`) with auto-bridge & self-repairable errors |
| `@axtape/core/bridge` | Local HTTP/WebSocket hub (`127.0.0.1` default, loopback-only `chrome-extension://` WS auth), blocking `/tape/wait` long-poll, `/health`, and opt-in LAN QR pairing |
| `@axtape/core/adapter-lithent` | Optional Tier-2 adapter: scheduler-idle `waitForStable()` & causal `renew()` traces |
| `@axtape/core/adapter-state-ref` | Optional Tier-2 adapter: path-level write journal & `createDraft` diff snapshots |

---

## Development

```bash
pnpm install
pnpm run test   # build + strict typecheck + unit tests + real Chrome E2E tests
```

Run the flagship React 19 demo:

```bash
pnpm --filter react-checkout-demo dev
# Enable zero-USB mobile QR pairing:
AXTAPE_LAN=1 pnpm --filter react-checkout-demo dev
```

---

## Documentation (Doc-Driven Development)

- Requirements & constraints: [`docs/REQUIREMENTS.md`](./docs/REQUIREMENTS.md)
- Architecture, `axtape@1` schema & decisions (`DC-1`–`DC-18`): [`docs/DESIGN.md`](./docs/DESIGN.md)
- Phased implementation plan & handoff: [`docs/IMPLEMENT.md`](./docs/IMPLEMENT.md)
- Release manual verification checklist: [`docs/MANUAL_TEST_CHECKLIST.md`](./docs/MANUAL_TEST_CHECKLIST.md)
- Release notes: [`CHANGELOG.md`](./CHANGELOG.md)

---

## License

[MIT](./LICENSE)
