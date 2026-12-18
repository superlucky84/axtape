# bugtape

**Live Browser & Mobile WebView Pair-Debugger + 2.2 KB Deterministic Flight Recorder for AI Coding Agents.**

Works with **any web app** — React, Next.js, Vue, Svelte, Vanilla HTML, and Lithent.

> Status: **`v0.1.0-alpha` (Phases 1–6 implemented & verified in real Chrome)** — see [`docs/`](./docs/) and [`examples/react-checkout-demo`](./examples/react-checkout-demo).

---

## Why bugtape?

AI coding agents can write 500 lines of frontend code in 30 seconds, yet still struggle to debug real browser and mobile bugs:

- **Playwright MCP / Chrome DevTools MCP** force agents to burn thousands of tokens per turn on raw DOM snapshots and screenshots, guessing with `sleep(1000)` while missing sticky-header occlusion, CSS stacking-context traps, nested scroll containers, and iOS keyboard viewport shifts.
- **Error trackers (Sentry)** capture stack traces without interaction context. **Session replays (LogRocket / FullStory)** produce heavy videos built for humans to watch, not compact data an AI agent can replay deterministically.
- **Human-to-AI bug handoff is broken**: reproducing a bug takes a human 5 seconds, yet explaining it to Claude Code, Codex, or Antigravity takes paragraphs—and the agent still guesses wrong.

**`bugtape` bridges the browser runtime and your local AI coding agent with a single compact semantic protocol (`bugtape@1`).**

| Capability | Playwright / Chrome MCP | Sentry / LogRocket | **bugtape** |
| --- | --- | --- | --- |
| Human-AI live pair debugging ("Watch what I just clicked") | No | No | **Yes (Chrome + iOS WebView QR)** |
| Layout, occlusion & CSS X-ray (`layoutAudit`, `inspectStyles`, `scrollMap`) | Raw DOM / screenshots | No | **~209–308 tokens structured JSON** |
| Real iOS In-App WebView keyboard/viewport pairing (zero USB) | No | Partial | **Yes (LAN QR + 256-bit ephemeral token)** |
| Production ~2.2 KB Brotli PII-redacted flight tape → local deterministic replay | No | Video / stack trace only | **Yes (`bugtape-repro` + `--screenshot` + `.spec.ts`)** |
| Framework support | Universal | Universal | **Universal + Tier-2 adapters (`lithent`, `state-ref`)** |

---

## Quick Start

### 1. Add the dev-only Vite plugin (0 B in production `vite build`)

```ts
// vite.config.ts
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { bugtapeVitePlugin } from '@bugtape/vite';

export default defineConfig({
  plugins: [
    react(),
    bugtapeVitePlugin({
      remote: process.env.BUGTAPE_LAN === '1', // prints terminal QR for iOS/Android WebView pairing
    }),
  ],
});
```

### 2. Connect `@bugtape/mcp` to Claude Code, Codex CLI, or Antigravity

Point your local MCP config at `bugtape-mcp` (defaults to `http://127.0.0.1:5173`, or set `BUGTAPE_BRIDGE_URL`):

```json
{
  "mcpServers": {
    "bugtape": {
      "command": "bugtape-mcp",
      "args": ["--bridge-url", "http://127.0.0.1:5173"]
    }
  }
}
```

Available MCP tools:
- `bugtape_list_sessions` — desktop Chrome & QR-paired mobile WebView sessions
- `bugtape_get_latest_tape` — latest human-sent (`Send to Agent`) or live `bugtape@1` tape
- `bugtape_layout_audit` — sticky/fixed occlusion, horizontal overflow, clipped CTAs, keyboard-hidden inputs
- `bugtape_scroll_map` — nested scroll containers & sticky/fixed overlays
- `bugtape_inspect_styles` — **CSS X-ray**: box model, flex/grid ancestor chain, stacking-context creators, clipping edges, WCAG contrast
- `bugtape_act_and_trace` — click/input/scroll/focus with pre-click hit-test occlusion, DOM mutations, network count, and `DEAD_CLICK` detection
- `bugtape_save_tape` — persist a tape to `.bugtape/tapes/<id>.json`

### 3. Capture PII-redacted tapes in production (`2,296 B` Brotli, zero deps)

```ts
import { createFlightRecorder } from '@bugtape/recorder';

const recorder = createFlightRecorder();
recorder.start();

// Attach to Sentry / bug report modal (inputs, emails, JWTs, cards, phone numbers & query params are redacted by default)
const tape = recorder.exportTape('Checkout button unresponsive');
```

### 4. Replay deterministically & export a standalone Playwright regression test

```bash
bugtape-repro .bugtape/tapes/react-checkout.json \
  --url http://127.0.0.1:5173 \
  --screenshot .bugtape/before.png \
  --export-test tests/checkout-regression.spec.ts
```

---

## Verified Metrics (`examples/react-checkout-demo`)

Measured in `tests/browser/e2e-phase6-showcase.test.ts` on the React 19 checkout showcase (`390×844` mobile viewport):

- **`bugtape_layout_audit` payload**: **209 tokens** (identifies both `#sticky-promo` occluding `[data-testid="checkout-submit"]` and `#coupon-card` clipping `[data-testid="apply-discount"]` in 1 call)
- **Full `bugtape@1` flight tape**: **308 tokens** (vs. **1,389 tokens** for raw HTML even on a tiny 12-item demo, and 15,000–40,000+ tokens on typical production apps)
- **`@bugtape/recorder` production bundle**: **2,296 B Brotli** (0 dependencies, strictly write-only, 115+ adversarial PII redaction fuzz tests passing)
- **`@bugtape/vite` production overhead**: **0 B** verified in `vite build`

---

## Workspace Packages

| Package | Role |
| --- | --- |
| [`bugtape`](./packages/cli) | Unified CLI entrypoint (`bugtape mcp`, `bugtape repro`) |
| [`@bugtape/core`](./packages/core) | `bugtape@1` schema, selector engine, `layoutAudit`, `scrollMap`, `inspectStyles`, `actAndTrace`, `LiveObserver`, `<bugtape-pill>` |
| [`@bugtape/bridge`](./packages/bridge) | Local HTTP/WebSocket hub (`127.0.0.1` default) + opt-in LAN QR pairing (`256-bit` TTL tokens, origin checks) |
| [`@bugtape/mcp`](./packages/mcp) | Thin `stdio` MCP server exposing all 7 tools with self-repairable errors |
| [`@bugtape/vite`](./packages/vite) | Dev-only Vite plugin (`apply: 'serve'`, 0 B in prod, auto-enables `server.host` when `remote: true`) |
| [`@bugtape/recorder`](./packages/recorder) | Zero-dep `~2.3 KB` Brotli write-only production flight recorder |
| [`@bugtape/repro`](./packages/repro) | Deterministic Playwright replay (`REPRODUCED` / `FIXED` / `DIVERGED`), `--screenshot`, and `--export-test` |
| [`@bugtape/adapter-lithent`](./packages/adapter-lithent) | Optional Tier-2 adapter: scheduler-idle `waitForStable()` & causal `renew()` traces |
| [`@bugtape/adapter-state-ref`](./packages/adapter-state-ref) | Optional Tier-2 adapter: path-level write journal & `createDraft` diff snapshots |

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
BUGTAPE_LAN=1 pnpm --filter react-checkout-demo dev
```

---

## Documentation (Doc-Driven Development)

- Requirements & constraints: [`docs/REQUIREMENTS.md`](./docs/REQUIREMENTS.md)
- Architecture, `bugtape@1` schema & decisions (`DC-1`–`DC-5`): [`docs/DESIGN.md`](./docs/DESIGN.md)
- Phased implementation plan & handoff: [`docs/IMPLEMENT.md`](./docs/IMPLEMENT.md)
- Release manual verification checklist: [`docs/MANUAL_TEST_CHECKLIST.md`](./docs/MANUAL_TEST_CHECKLIST.md)

---

## License

MIT
