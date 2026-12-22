# axtape

**Live Browser & Mobile WebView Pair-Debugger + 2.4 KB Deterministic Flight Recorder for AI Coding Agents.**

Works with **any web app** — React, Next.js, Vue, Svelte, Vanilla HTML, and Lithent.

> Status: **`v0.2.0`** — single scoped npm package (`@axtape/core`) with one-command onboarding (`init` / `connect`), hands-free `axtape_wait_for_tape`, `HANGING_REQUEST` detection, `llms.txt`, and `skills/axtape/SKILL.md`. See [`docs/`](./docs/) and [`examples/react-checkout-demo`](./examples/react-checkout-demo).

---

## Why axtape?

AI coding agents can write 500 lines of frontend code in 30 seconds, yet still struggle to debug real browser and mobile bugs:

- **Playwright MCP / Chrome DevTools MCP** force agents to burn thousands of tokens per turn on raw DOM snapshots and screenshots, guessing with `sleep(1000)` while missing sticky-header occlusion, CSS stacking-context traps, nested scroll containers, and iOS keyboard viewport shifts.
- **Error trackers (Sentry)** capture stack traces without interaction context. **Session replays (LogRocket / FullStory)** produce heavy videos built for humans to watch, not compact data an AI agent can replay deterministically.
- **Human-to-AI bug handoff is broken**: reproducing a bug takes a human 5 seconds, yet explaining it to Claude Code, Codex, or Antigravity takes paragraphs—and the agent still guesses wrong.

**`axtape` bridges the browser runtime and your local AI coding agent with a single compact semantic protocol (`axtape@1`).**

| Capability | Playwright / Chrome MCP | Sentry / LogRocket | **axtape** |
| --- | --- | --- | --- |
| Human-AI live pair debugging ("Watch what I just clicked") | No | No | **Yes (Chrome + iOS WebView QR + `axtape_wait_for_tape`)** |
| Layout, occlusion & CSS X-ray (`layoutAudit`, `inspectStyles`, `scrollMap`) | Raw DOM / screenshots | No | **~209–308 tokens structured JSON** |
| Real iOS In-App WebView keyboard/viewport pairing (zero USB) | No | Partial | **Yes (LAN QR + 256-bit ephemeral token)** |
| Production <= 2.5 KB Brotli PII-redacted flight tape → local deterministic replay | No | Video / stack trace only | **Yes (`npx @axtape/core repro` + `--screenshot` + `.spec.ts`)** |
| Framework support | Universal | Universal | **Universal + Tier-2 adapters (`lithent`, `state-ref`)** |

---

## Quick Start (15 Seconds)

### 1. Install & initialize Vite (0 B in production `vite build`)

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

### 2. Connect your local AI coding agent in one command

```bash
npx @axtape/core connect claude       # merges into .mcp.json (or --global -> ~/.claude.json)
npx @axtape/core connect cursor       # merges into .cursor/mcp.json (or --global)
npx @axtape/core connect codex        # merges [mcp_servers.axtape] into ~/.codex/config.toml (or --project)
npx @axtape/core connect antigravity  # merges into ~/.gemini/antigravity/mcp_config.json
```

All `connect`, `init`, `repro`, and `help` commands support `--dry-run` (where applicable) and `--json` for programmatic agent use. You can also point your MCP config manually at `npx -y @axtape/core mcp` (defaults to `http://127.0.0.1:5173`, or pass `--bridge-url` / `AXTAPE_BRIDGE_URL`).

Available MCP tools (**8 tools**):
- `axtape_wait_for_tape` — **hands-free pair debugging**: blocks until you reproduce the bug in Chrome or a mobile WebView and click **Send to Agent** on `<axtape-pill>` (returns immediately or a structured timeout payload)
- `axtape_list_sessions` — desktop Chrome & QR-paired mobile WebView sessions
- `axtape_get_latest_tape` — latest human-sent (`Send to Agent`) or live `axtape@1` tape (includes `HANGING_REQUEST`, `HTTP_ERROR`, `UNCAUGHT_ERROR`, and layout anomalies)
- `axtape_layout_audit` — sticky/fixed occlusion, horizontal overflow, hard-clipped CTAs, keyboard-hidden inputs
- `axtape_scroll_map` — nested scroll containers & sticky/fixed overlays
- `axtape_inspect_styles` — **CSS X-ray**: box model, flex/grid ancestor chain, stacking-context creators, clipping edges, alpha-composited WCAG contrast
- `axtape_act_and_trace` — click/input/scroll/focus with pre-click hit-test occlusion, DOM mutations, network count, and `DEAD_CLICK` detection
- `axtape_save_tape` — persist a tape safely inside `.axtape/tapes/<id>.json`

### 3. Capture PII-redacted tapes in production (`<= 2.5 KB` Brotli, zero deps)

```ts
import { createFlightRecorder } from '@axtape/core/recorder';

const recorder = createFlightRecorder({ hangingRequestMs: 10_000 });
recorder.start();

// Attach to Sentry / bug report modal (inputs, emails, JWTs, cards, phone numbers & query params are redacted by default)
const tape = recorder.exportTape('Checkout button unresponsive');
```

### 4. Replay deterministically & export a standalone Playwright regression test

```bash
npx @axtape/core repro .axtape/tapes/react-checkout.json \
  --url http://127.0.0.1:5173 \
  --screenshot .axtape/before.png \
  --export-test tests/checkout-regression.spec.ts \
  --json
```

---

## Agent Self-Discovery

- [`llms.txt`](./llms.txt) — concise machine-readable overview of CLI commands, MCP tools, and `axtape@1` anomaly codes
- [`skills/axtape/SKILL.md`](./skills/axtape/SKILL.md) — ready-to-use agent skill playbook for Claude Code, Codex CLI, Cursor, and Antigravity

---

## Verified Metrics (`examples/react-checkout-demo`)

Measured in `tests/browser/e2e-phase6-showcase.test.ts` on the React 19 checkout showcase (`390×844` mobile viewport):

- **`axtape_layout_audit` payload**: **209 tokens** (identifies both `#sticky-promo` occluding `[data-testid="checkout-submit"]` and `#coupon-card` clipping `[data-testid="apply-discount"]` in 1 call)
- **Full `axtape@1` flight tape**: **308 tokens** (vs. **1,389 tokens** for raw HTML even on a tiny 12-item demo, and 15,000–40,000+ tokens on typical production apps)
- **`@axtape/core/recorder` production bundle**: **`<= 2.5 KB` Brotli** (0 runtime dependencies, strictly write-only, 115+ adversarial PII redaction fuzz tests passing, including `HANGING_REQUEST` tracking)
- **`@axtape/core/vite` production overhead**: **0 B** verified in `vite build`

---

## Subpath Exports

| Subpath | Role |
| --- | --- |
| `@axtape/core` (`bin: axtape`) | Core `axtape@1` types/probes + unified CLI (`connect`, `init`, `mcp`, `repro`, `help`, `--json`) |
| `@axtape/core/vite` | Dev-only Vite plugin (`apply: 'serve'`, 0 B in prod, auto-enables `server.host` when `remote: true`) |
| `@axtape/core/recorder` | Zero-dep `<= 2.5 KB` Brotli write-only production flight recorder (with `HANGING_REQUEST` detection) |
| `@axtape/core/repro` | Deterministic Playwright replay (`REPRODUCED` / `FIXED` / `DIVERGED`), `--screenshot`, and `--export-test` |
| `@axtape/core/mcp` | Thin `stdio` MCP server exposing all 8 tools (including `axtape_wait_for_tape`) with self-repairable errors |
| `@axtape/core/bridge` | Local HTTP/WebSocket hub (`127.0.0.1` default), blocking `/tape/wait` long-poll, and opt-in LAN QR pairing |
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
- Architecture, `axtape@1` schema & decisions (`DC-1`–`DC-9`): [`docs/DESIGN.md`](./docs/DESIGN.md)
- Phased implementation plan & handoff: [`docs/IMPLEMENT.md`](./docs/IMPLEMENT.md)
- Release manual verification checklist: [`docs/MANUAL_TEST_CHECKLIST.md`](./docs/MANUAL_TEST_CHECKLIST.md)
- Release notes: [`CHANGELOG.md`](./CHANGELOG.md)

---

## License

[MIT](./LICENSE)
