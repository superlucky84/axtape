# Design — axtape

## 1. High-Level Architecture

`axtape` separates **capture**, **dev pair-debugging**, **agent transport (MCP)**, and **deterministic replay** around one versioned wire format (`axtape@1`).

```mermaid
flowchart LR
  subgraph Browser["Target Web App (React / Next / Vue / Svelte / Lithent)"]
    U["Human User / QA"] --> OBS["Live Observer (dev-only)"]
    OBS --> SEM["Semantic Probes\n(layoutAudit, scrollMap,\nactAndTrace, visualViewport)"]
    REC["Flight Recorder (~2KB, prod-safe)\nPII-redacted ring buffer"]
    ADP["Optional Tier-2 Adapters\n(lithent, state-ref)"] -. enriches .-> OBS
    ADP -. enriches .-> REC
  end

  subgraph Bridge["Local Dev Bridge (Node 22)"]
    WS["Authenticated WebSocket Hub\n(127.0.0.1 / opt-in QR LAN)"]
    STORE["In-Memory Tape & Session Ring"]
    MCP["axtape MCP Server (stdio / HTTP)"]
  end

  subgraph Agent["Local AI Coding Agent"]
    AI["Claude Code / Codex / Antigravity"]
  end

  subgraph Replay["Local Verification"]
    REPRO["axtape repro <tape.json>\n(Playwright runner + test exporter)"]
  end

  SEM --> WS
  WS --> STORE
  STORE --> MCP
  MCP <--> AI
  REC -- "export tape.json" --> REPRO
  STORE -- "save tape.json" --> REPRO
  AI -- "runs & verifies" --> REPRO
```

---

## 2. Core Data Contract: `axtape@1` Flight Tape Schema

All tools (`Live Observer`, `Flight Recorder`, `MCP`, `axtape repro`) speak a single compact JSON envelope (`axtape@1`) designed to stay small (~2KB compressed for a typical 30–60s incident window) and directly readable by LLMs without noisy DOM dumps.

```ts
export interface AxTapeV1 {
  schema: 'axtape@1';
  id: string;
  createdAt: string; // ISO-8601
  source: 'dev-live' | 'dev-remote-qr' | 'dev-extension' | 'prod-recorder';
  startedAt?: string; // ISO-8601 time that every event's `t` counts from (absent before 0.4)
  startUrl?: string; // redacted URL where the oldest retained event happened (absent before 0.4)
  droppedEvents?: number; // events discarded by the ring buffer, absent when complete
  note?: string; // optional 1-line redacted human note
  env: {
    url: string; // page URL at export time: origin + pathname (query redacted by default)
    userAgentFamily: string; // coarse UA family, e.g., "iOS Safari 18"
    viewport: { width: number; height: number; dpr: number };
    visualViewport?: {
      width: number;
      height: number;
      offsetTop: number;
      scale: number;
      keyboardInsetPx: number;
    };
    frameworkHint?: string; // e.g., "react", "nextjs", "vue", "lithent"
  };
  events: AxTapeEvent[]; // bounded ring buffer (default max 80 events)
  anomalies: LayoutAnomaly[]; // occlusion, overflow, clipped CTA, console/net failures
  pinnedTarget?: PinnedTargetContext; // optional Element Pin context (dev-only)
  adapterTraces?: Record<string, unknown>; // Tier-2 optional enrichment
}

export type AxTapeEvent =
  | { t: number; kind: 'nav'; to: string }
  | {
      t: number;
      kind: 'click' | 'tap';
      target: SemanticTarget;
      point: { x: number; y: number };
      occludedBy?: SemanticTarget; // populated via elementsFromPoint hit-test
      effect?: { domMutations: number; networkStarted: number; consoleErrors: number };
    }
  | { t: number; kind: 'input'; target: SemanticTarget; length: number; redacted: true }
  | { t: number; kind: 'viewport'; visualHeight: number; keyboardInsetPx: number; focusedOccluded?: boolean }
  | { t: number; kind: 'scroll'; container: SemanticTarget; scrollTop: number; scrollHeight: number }
  | { t: number; kind: 'network'; seq?: number; method: string; path: string; status: number; durationMs: number; ok: boolean } // seq: order in which requests were sent (absent before 0.4)
  | { t: number; kind: 'error'; message: string; source?: string; stackTop?: string };

export interface SemanticTarget {
  selector: string; // stable short selector (data-testid / id / aria-label / role+text)
  role?: string;
  tag: string;
  label?: string; // truncated <= 40 chars, redacted if sensitive
  rect?: [number, number, number, number]; // [x, y, w, h] rounded ints
}

export interface LayoutAnomaly {
  code:
    | 'CLICK_OCCLUDED'
    | 'FOCUSED_INPUT_HIDDEN_BY_KEYBOARD'
    | 'HORIZONTAL_OVERFLOW'
    | 'CLIPPED_INTERACTIVE'
    | 'DEAD_CLICK'
    | 'HTTP_ERROR'
    | 'HANGING_REQUEST'
    | 'UNCAUGHT_ERROR';
  severity: 'error' | 'warn';
  target?: SemanticTarget;
  blocker?: SemanticTarget;
  detail: string;
}
```

### Design Invariants for `axtape@1`
1. **Selector priority**: `data-testid` > `#id` > `aria-label`/role > concise CSS path. Never emit brittle 12-level `:nth-child` chains unless no shorter unique selector exists.
2. **Hard size budget**: Ring buffer caps events (default 80) and truncates strings (`label <= 40`, `message <= 200`, `stackTop <= 3 frames`) so tapes stay <= 2–4KB gzip/Brotli even on complex SPAs.
3. **Zero raw PII in prod**: Input values are never recorded in `prod-recorder` (only `length` and `redacted: true`). Query strings strip values (`?token=[REDACTED]`), and email/card/JWT patterns are scrubbed in `message`/`label`.

---

## 3. Semantic Probes & Dev Runtime (`Live Observer`)

### 3.1 `layoutAudit()`
Runs synchronously on demand or post-action (debounced via `requestAnimationFrame`):
- Detects **horizontal overflow** (`document.documentElement.scrollWidth > window.innerWidth + 1`).
- Detects **occluded interactive elements**: samples visible clickable targets (`button`, `a`, `[role="button"]`, `input`) and checks `document.elementsFromPoint(cx, cy)` to flag when a `position: fixed/sticky` overlay covers >= 50% of the element.
- Detects **keyboard-occluded focused inputs**: compares `activeElement.getBoundingClientRect().bottom` against `window.visualViewport.offsetTop + window.visualViewport.height`.

### 3.2 `scrollMap()`
Identifies the active scroll hierarchy (all elements with `overflow-y: auto|scroll` and `scrollHeight > clientHeight`), returning each container's semantic selector, current `scrollTop`/`maxScroll`, and sticky/fixed bars intersecting it. `page` holds the same numbers for the page itself (`document.scrollingElement`), which has no `overflow` style of its own in most apps and so is not among the containers. Eliminates the #1 reason AI browser agents fail to scroll inner panels.

### 3.3 `actAndTrace(action)`
Executes or observes a single interaction and returns a causal summary within a short settle window:
1. Pre-check hit-test (`elementsFromPoint`) → flags `CLICK_OCCLUDED` immediately if another node intercepts the pointer.
2. Clicks in the order of a mouse: press, focus, release, `click`. The focus leaves the field that had it and goes to the nearest element that takes it, unless the page cancels the press. A disabled control is not clicked, nor is an element that the press or the lost focus removes. `el.click()` does none of this, so a page that reacts to `blur` or `pointerdown` answered it in another way than its users.
3. Tracks DOM mutations (`MutationObserver` count/summary), `fetch`/`XHR` starts/completions, and `console.error` / `window.onerror` during the settle window.
4. Flags `DEAD_CLICK` when a button/link click produces zero navigation, zero DOM mutations, zero network activity, and zero state-adapter writes.

### 3.4 `inspectStyles(selector)` (CSS X-Ray)
Provides targeted CSS root-cause diagnostics (~250–400 tokens) so agents do not have to guess from screenshots why a layout broke:
- **Box model & sizing**: `rect`, `margin`, `padding`, `border`, `boxSizing`, `display`, `position`, `overflowX`/`overflowY`, and `scrollWidth > clientWidth` / `scrollHeight > clientHeight` overflow flags.
- **Flex/Grid ancestor chain**: walks up to the nearest flex/grid containers (max 4 ancestors), reporting `display`, `flexDirection`, `flexWrap`, `minWidth`, `minHeight`, `alignItems`, `justifyContent`, `gap`, and `gridTemplateColumns` so agents immediately spot missing `min-width: 0` or flex shrinking traps.
- **Stacking context chain**: walks ancestors and flags every node creating a new stacking context (`position != static && zIndex != auto`, `opacity < 1`, `transform != none`, `filter != none`, `isolation: isolate`, `contain: layout|paint`) so agents see why a `z-index` failed.
- **Clipping ancestors**: flags any ancestor with `overflow: hidden|clip|auto|scroll` whose rect clips the target element, reporting clipped edges (`top`/`right`/`bottom`/`left` px).
- **Typography & contrast**: computed `fontSize`, `lineHeight`, `color`, effective `backgroundColor`, and WCAG contrast ratio.

### 3.5 Human-AI Pair Overlay (Dev-Only)
A minimal Shadow DOM floating pill (`<axtape-pill>`, dev-only, 0B in prod) showing:
- Connection indicator (`Connected to local MCP` / `QR Paired`)
- Anomaly counter badge
- One-click **"Send to Agent"** button (freezes the current rolling tape, attaches an optional 1-line human note or optional user-supplied screenshot, and pushes it to the MCP bridge as the latest active tape).

---

## 4. Local Bridge, QR Mobile Pairing & MCP Contract

### 4.1 MCP Tool Surface (`axtape mcp`)
Designed to be compact, deterministic, and self-repairable:

| MCP Tool | Purpose | Typical Response Budget |
| --- | --- | --- |
| `axtape_list_sessions` | List connected desktop Chrome & QR-paired mobile sessions | ~150 tokens |
| `axtape_get_latest_tape` | Fetch the latest human-sent or active `axtape@1` flight tape (with anomalies summarized first) | ~300–600 tokens |
| `axtape_layout_audit` | Run live `layoutAudit()` on a target session | ~200–400 tokens |
| `axtape_scroll_map` | Read the scroll position of the page and of nested containers, and list sticky overlays, on a target session | ~200 tokens |
| `axtape_inspect_styles` | Run CSS X-ray (`inspectStyles`) on a selector: box model, flex/grid chain, stacking context, clipping, contrast | ~250–400 tokens |
| `axtape_act_and_trace` | Trigger a targeted action (click/input/scroll) and return causal trace | ~250 tokens |
| `axtape_save_tape` | Persist the active tape to `.axtape/tapes/<id>.json` for `axtape repro` | ~100 tokens |
| `axtape_wait_for_tape` | Block until the next human **Send to Agent** push (`GET /__axtape/tape/wait`) or return structured timeout | ~300–600 tokens |

All MCP errors return `{ code, message, suggested_action }` (e.g., `NO_CONNECTED_SESSION`, `SESSION_DISCONNECTED`, `TARGET_NOT_FOUND` with top-3 nearest interactive selectors).

### 4.2 Zero-USB Mobile & iOS WebView QR Pairing (`@axtape/remote`)
1. Developer runs `axtape dev --lan` (or enables `remote: true` in `axtape/vite`).
2. CLI prints a terminal QR code encoding `http://<lan-ip>:<port>/?__axtape_token=<ephemeral-256bit-token>`.
3. Scanning on iOS Safari or opening inside an In-App WebView opens an authenticated WebSocket to the local bridge using the ephemeral token (15-minute TTL, single-session scope, origin-checked).
4. Telemetry (`visualViewport`, touch hit-test occlusion, console, network) streams live to the local MCP bridge—no Mac USB cable or Safari Web Inspector required.

---

## 5. Production Flight Recorder & Deterministic Local Replay

### 5.1 `axtape/recorder` (Production)
- Zero dependencies, ES module, tree-shakeable, **<= 2.5 KB Brotli** target.
- Passive listeners only (`click`/`pointerdown`, `input` metadata, `visualViewport` resize, `popstate`, wrapped `fetch` metadata, `error`/`unhandledrejection`).
- Exposes `recorder.exportTape(): AxTapeV1` so apps can attach the ~2KB JSON to an error reporter (Sentry attachment, bug-report modal, support ticket) or download locally.
- **Strictly write-only**: zero WebSocket connections, zero remote command execution, zero DOM serialization.

### 5.2 `axtape repro <tape.json>` (Local Verification & Test Export)
1. Reads a `axtape@1` JSON file.
2. Launches Playwright with the exact recorded `viewport` / `dpr` (and simulated `visualViewport` height when reproducing mobile keyboard bugs).
3. Replays semantic interactions and `fetch` responses in the recorded order (§10) and judges the result by `--expect` or by the recorded anomalies (`REPRODUCED`, `FIXED`, `REPLAYED`, or `DIVERGED`).
4. `--screenshot <path>` captures a real pixel PNG at the anomaly/final step for hybrid visual verification alongside the structured JSON trace.
5. `--export-test <path>` generates a clean, human-readable `.spec.ts` Playwright regression test with zero runtime dependency on `axtape`.

---

## 6. Tier-2 Deep Adapter Interface

```ts
export interface AxTapeAdapter {
  name: string;
  waitForStable?: (timeoutMs?: number) => Promise<{ settled: boolean; reason?: string }>;
  captureTurnTrace?: () => unknown; // e.g., Lithent causal renew() tree or state-ref write journal
}
```

- Universal apps work with zero adapters (settling via rAF + pending fetch + short quiet window).
- `axtape/adapter-lithent` plugs in `nextTick()` / `lithent-concurrent` `whenIdle()` and `@lithent/router` navigation state.
- `axtape/adapter-state-ref` plugs in path-level write journals and `createDraft` diff snapshots.

---

## 7. Decision Checklist (`DC-*`)

- [x] **DC-1 (Confirmed): Framework-agnostic universal core with optional deep adapters.**
  - *Decision*: Build `axtape` as an independent framework-agnostic project (React, Next.js, Vue, Svelte, Vanilla, Lithent), exposing Tier-2 adapter hooks for `lithent` and `state-ref`.
  - *Rationale*: Keeps the addressable market universal (Vite playbook) while preserving Lithent/`state-ref` structural advantages as opt-in deep adapters.
  - *Validation*: Phase 1 & Phase 6 React/Next.js showcase tests (`M-1`, `M-5`).
- [x] **DC-2 (Confirmed): Strict dev vs. prod bundle separation.**
  - *Decision*: Dev pairing/MCP/overlay ships exclusively in dev builds (0B in prod); production `axtape/recorder` is write-only, PII-redacted by default, and capped at <= 2.5 KB Brotli.
  - *Rationale*: Eliminates security and bundle-size objections for production adoption.
  - *Validation*: Phase 3 & Phase 5 bundle size and redaction hardening tests (`M-3`).
- [x] **DC-3 (Confirmed — Updated for Release): Single publishable `@axtape/core` package with subpath exports.**
  - *Decision*: Publish under the `@axtape` npm organization as a single scoped `@axtape/core` package exposing clean subpaths (`@axtape/core`, `@axtape/core/vite`, `@axtape/core/recorder`, `@axtape/core/mcp`, `@axtape/core/repro`, `@axtape/core/bridge`, `@axtape/core/adapter-lithent`, `@axtape/core/adapter-state-ref`) plus `bin: axtape`, with `vite` and `playwright-core` as optional peer dependencies.
  - *Rationale*: Unscoped `axtape` is rejected by npm's typosquatting filter (edit distance ≤ 2 from `tape`). Using `@axtape/core` preserves the `axtape` brand and `superlucky84/axtape` repository, avoids multi-package version skew, keeps `@axtape/core/recorder` completely dependency-free and tree-shakeable (<= 2.5 KB Brotli), and avoids forced Playwright installs.
  - *Validation*: Build, strict typecheck, 0B Vite production check, `@axtape/core/recorder` Brotli size gate, and `npm pack --dry-run`.
- [x] **DC-4 (Closed): LAN IP WebSocket + ephemeral token first for QR mobile pairing.**
  - *Decision*: Implement `--lan` local IP WebSocket pairing with ephemeral 256-bit tokens (15-min TTL) in Phase 2; defer optional external tunnel integration (`--tunnel`) to a future opt-in release.
  - *Rationale*: Avoids third-party binary/network coupling in MVP while supporting real iOS Safari and In-App WebViews on the same Wi-Fi immediately.
  - *Validation*: Phase 2 & `M-2` iOS WebView manual verification.
- [x] **DC-5 (Closed): Local HTTP/WS Bridge Hub + thin `stdio` MCP server.**
  - *Decision*: Run a local bridge hub on `127.0.0.1` (standalone or mounted inside `axtape/vite` dev middleware) and expose `axtape-mcp` as a thin `stdio` MCP server that talks to the bridge over local HTTP.
  - *Rationale*: Works seamlessly with Claude Code, Codex CLI, and Antigravity without dropping the MCP connection when the Vite dev server restarts.
  - *Validation*: Phase 1 & Phase 6 MCP end-to-end integration tests (`M-1`).
- [x] **DC-6 (Closed): `axtape connect` registers `npx -y @axtape/core mcp` with format-safe JSON/TOML merging.**
  - *Decision*: Target config defaults:
    - `claude`: `<cwd>/.mcp.json` (`--global`: `~/.claude.json`), JSON `mcpServers.axtape`.
    - `cursor`: `<cwd>/.cursor/mcp.json` (`--global`: `~/.cursor/mcp.json`), JSON `mcpServers.axtape`.
    - `codex`: `~/.codex/config.toml` (`--project`: `<cwd>/.codex/config.toml`), TOML `[mcp_servers.axtape]` with section-level replacement preserving unrelated tables and comments.
    - `antigravity`: `~/.gemini/antigravity/mcp_config.json`, JSON `mcpServers.axtape`.
    All targets accept `--config <path>`, `--dry-run`, `--bridge-url <url>` (passed via `args: ["-y", "@axtape/core", "mcp", "--bridge-url", "<url>"]`), and `--json`.
  - *Rationale*: Package is published as `@axtape/core` (`bin: axtape`), so `npx -y @axtape/core mcp` resolves reliably without package-name ambiguity; passing `--bridge-url` in `args` keeps JSON and TOML serialization uniform and avoids nested env-table TOML pitfalls.
  - *Validation*: Phase 8 & Phase 9 onboarding unit/hardening tests (`M-7`).
- [x] **DC-7 (Closed): `axtape init` applies safe 1-line Vite plugin edits by default and falls back to `manual_required` on complex configs.**
  - *Decision*: Detect `package.json` and `vite.config.{ts,mts,js,mjs,cjs}`. When unambiguous (standard `defineConfig({ plugins: [...] })`, `export default { plugins: [...] }`, or `defineConfig({ ... })` without `plugins`), insert `import { axtapeVitePlugin } from '@axtape/core/vite'` (or CJS `require`) and `axtapeVitePlugin()` (or `axtapeVitePlugin({ remote: true })` with `--remote`). Support `--dry-run` and `--json`. If already configured, return `status: 'already_configured'`; if the config uses dynamic/referenced `plugins` expressions that cannot be safely patched, return `status: 'manual_required'` with an exact copy-paste snippet without touching the file.
  - *Rationale*: Zero-dependency, deterministic config patching covers 95%+ of Vite templates while guaranteeing complex configs are never corrupted.
  - *Validation*: Phase 8, Phase 9, and Phase 10 real Vite build E2E (`M-7`).
- [x] **DC-8 (Closed): `axtape_wait_for_tape` waits strictly for the next `tape_push` with bounded timeout `[100, 240_000]ms`.**
  - *Decision*: Add loopback-only `GET /__axtape/tape/wait?timeoutMs=...&sessionId=...` on `AxtapeBridge`. Waiters resolve only on a fresh `tape_push` arriving *after* the wait starts (ignoring stale pre-wait `lastPushedTape`), work even if no session is connected yet when `sessionId` is omitted, clean up immediately on HTTP client disconnect or bridge shutdown, clamp `timeoutMs` to `[100, 240_000]` (default `60_000`, safely below Node `undici` 300s default `headersTimeout`), and return HTTP 200 `{ timedOut: true, waitedMs, activeSessions, suggested_action }` on timeout.
  - *Rationale*: Prevents stale tape loops, allows starting hands-free wait before QR pairing/reload, avoids undici headers-timeout errors, and keeps MCP tool calls clean on timeout.
  - *Validation*: Phase 8, Phase 9 concurrency/security tests, and Phase 10 real Chrome `<axtape-pill>` E2E (`M-8`).
- [x] **DC-9 (Closed): `HANGING_REQUEST` timer tracking in both `LiveObserver` and `axtape/recorder` within the `<= 2.5 KB` Brotli cap.**
  - *Decision*: Track pending `fetch` timers with configurable `hangingRequestMs` (default `10_000`, `<= 0` disables; also configurable via `axtapeVitePlugin({ hangingRequestMs })`). When a `fetch` remains unsettled past `hangingRequestMs`, emit `HANGING_REQUEST` with method + pathname only (query params redacted, zero request bodies/auth headers), clear timers on settle and `stop()`, and preserve distinct detail-keyed runtime anomalies in `LiveObserver.exportTape()`.
  - *Rationale*: Surfaces silent pending-request failures identically in dev and production without leaking secrets or exceeding the `2.5 KB` Brotli recorder budget.
  - *Validation*: Phase 8, Phase 9 redaction/size-gate tests, and Phase 10 real Chrome E2E (`M-9`).
- [x] **DC-10 (Confirmed): Standalone `axtape bridge` CLI (`127.0.0.1:4848`) + automatic start/reuse inside `axtape mcp`.**
  - *Decision*: Add `axtape bridge [--port 4848] [--lan] [--json]` and loopback-only `GET /__axtape/health` returning `{ ok: true, service: 'axtape-bridge', version, port, sessions }`. When `axtape mcp` starts without an explicit `--bridge-url` / `AXTAPE_BRIDGE_URL`, it probes `http://127.0.0.1:4848/__axtape/health` (reuse existing standalone bridge) → then `http://127.0.0.1:5173/__axtape/sessions` (reuse running Vite plugin bridge) → otherwise auto-starts an embedded loopback `AxtapeBridge` on `127.0.0.1:4848` (falling back cleanly to reuse on `EADDRINUSE` if another agent starts it concurrently). Explicit `--bridge-url` / `AXTAPE_BRIDGE_URL` keeps exact v0.2 behavior (with opt-in `--auto-bridge` if desired).
  - *Rationale*: Users working on Chrome extension sessions never need an extra terminal to keep a bridge running, while existing Vite `:5173` setups and tests continue working with zero breakage.
  - *Validation*: Phase 11 unit/concurrency tests, Phase 13 hardening, and Phase 14 E2E (`M-11`).
- [x] **DC-11 (Confirmed): Two-tier MV3 Chrome extension attachment (`activeTab` default + opt-in per-origin `document_start` auto-attach).**
  - *Decision*: Declare minimal install-time permissions (`activeTab`, `scripting`, `storage`) and `optional_host_permissions: ["http://*/*", "https://*/*"]`. Clicking **Attach this tab** injects once into the current tab via `activeTab`. Toggling **Auto-attach on `<origin>`** requests `chrome.permissions.request({ origins: ["<origin>/*"] })` synchronously from the click handler and registers dynamic `MAIN` + `ISOLATED` content scripts with `runAt: "document_start"` via `chrome.scripting.registerContentScripts`. Revoking host permission removes the corresponding registered scripts.
  - *Rationale*: Zero scary all-sites permission prompts at install, yet full `document_start` capture of startup/hydration/module-init errors across reloads on opted-in dev origins (e.g., `https://local-www.joongang.co.kr`, `https://stg-www.joongang.co.kr`, `http://localhost:*`).
  - *Validation*: Phase 12 unit tests, Phase 13 permission/revocation hardening, and Phase 14 real Chrome reload E2E (`M-12`).
- [x] **DC-12 (Confirmed): Interactive Element Picker (`Pick`) + `pinnedTarget` in `axtape@1` with redacted HTML comments and resource URLs.**
  - *Decision*: Extend `AxTapeV1` with optional `pinnedTarget?: PinnedTargetContext` and `AxTapeSource` with `'dev-extension'`. Add a `Pick` button to `<axtape-pill>` that enters hover-highlight selection (ignoring `[data-axtape-internal="true"]`, `Esc` to cancel) and captures `target`, `inspectStyles`, up to 8 nearest preceding/enclosing redacted `<!-- ... -->` HTML comments (walking up to 6 ancestors, each `<= 200` chars), and redacted loaded script/stylesheet resource URLs (`performance.getEntriesByType('resource')`, preserving `localhost`/`127.0.0.1` origins so redirected local assets are visible while stripping query values). Provide both **Send to Agent** (with optional 1-line note) and **Copy Pin** (compact 5-line Markdown/text summary for chat). Keep `src/recorder/index.ts` completely untouched so production `recorder.min.js` stays strictly `<= 2.5 KB` Brotli.
  - *Rationale*: Solves human-AI ambiguity ("which exact element/template/local script am I talking about?") generically across React, RR7, Vue, Svelte, Lithent, and HTML-comment-annotated CMS pages without hardcoding any CMS/company logic into `axtape`.
  - *Validation*: Phase 11 core/redaction unit tests, Phase 13 adversarial comment/URL redaction hardening, and Phase 14 Chrome E2E (`M-13`).
- [x] **DC-13 (Confirmed): Monorepo `extension/` source built into `dist/extension/`, packaged inside `@axtape/core` with `axtape extension-path`.**
  - *Decision*: Keep extension sources in `extension/` at the repository root (consistent with `DC-3` single publishable `@axtape/core` package), bundle them during `pnpm run build` into `dist/extension/` (reusing `dist/core/client-bundle.js`), include `dist/extension` in `package.json` `files`, and expose `axtape extension-path [--json]` printing the resolved absolute path to `dist/extension`.
  - *Rationale*: Guarantees single-source-of-truth protocol/probe parity with `@axtape/core`, zero multi-package version skew, and effortless one-command discovery for `chrome://extensions` Load Unpacked.
  - *Validation*: `pnpm run build`, `npm pack --dry-run`, `axtape extension-path --json`, and Phase 14 Chrome extension E2E (`M-11`).
- [x] **DC-14 (Confirmed): Debounced scroll timeline (`kind: 'scroll'`) + pinned-element keyframe tracking (`pinnedTarget.scrollTrace`).**
  - *Decision*: In `LiveObserver` (dev-only; production `src/recorder/index.ts` remains untouched), deduplicate unchanged `viewport` snapshots, record debounced (`200ms`) `kind: 'scroll'` events for window/element scroll containers when `scrollTop` shifts by `>= 4px`, and when an element is pinned via `Pick`, passively observe rAF-throttled scroll and `class`/`style` attribute mutations to record up to **20** compressed keyframes (`scrollTrace`: `t`, `scrollY`, optional `containerScrollTop`, `rect`, `position`, redacted `className`, optional `occludedBy`). Flush pending scroll/pin keyframes on `exportTape()` and clean up watchers on unpin/`stop()`.
  - *Rationale*: Captures sticky/fixed transitions, class toggles (e.g., `.is-sticky`), position jumps, and scroll-induced occlusion in ~150–250 tokens without flooding the 80-event ring buffer or bloating production recorder size.
  - *Validation*: Phase 15 unit tests and real Chrome sticky/scroll E2E (`M-14`).
- [x] **DC-15 (Confirmed): `axtape agents help [--json]` LLM-executable self-onboarding runbook.**
  - *Decision*: Add `axtape agents help [--json]` (and `axtape agents [--json]` alias) implemented in `src/cli/agents-help.ts`, resolving the installed package's `dist/extension`, `skills/axtape/SKILL.md`, and `llms.txt` paths dynamically and printing a compact, step-by-step agent runbook covering (1) `axtape connect <claude|codex|cursor|antigravity>`, (2) skill installation (`npx -y skills add superlucky84/axtape` or direct copy to `~/.agents/skills/axtape/SKILL.md`), (3) stable Chrome extension placement (`~/.axtape/extension` copy or global `npm i -g @axtape/core && axtape extension-path` + `chrome://extensions` Load unpacked instruction for the human), (4) optional Vite `axtape init`, and (5) post-setup usage rules alongside general Chrome extensions.
  - *Rationale*: Lets users delegate the entire axtape setup to their AI coding agent with a single prompt ("Run `npx -y @axtape/core agents help` and set up axtape for me").
  - *Validation*: Phase 16 unit tests (`tests/unit/phase16-agents-help.test.ts`).
- [x] **DC-16 (Confirmed): Tapes carry `startedAt`, `startUrl`, `droppedEvents`, and `seq` on requests.**
  - *Decision*: `startedAt` is the ISO-8601 time that every `t` counts from. `startUrl` is the redacted URL where recording started; once the ring buffer drops events, it is the URL where the oldest retained event happened. `droppedEvents` counts the dropped events and is absent when the list is complete. `recorder.clear()` starts over from the current page and counts what it removed, because a request that was in flight belongs to a removed click. `seq` numbers the `network` events in the order the requests were sent; their times are rounded to milliseconds and cannot tell apart requests of one burst. Recorded URLs keep the hash of a hash router (`#/users/1`, up to a `?`, `#`, or `=`) and drop any other hash. A login puts its token there, also behind a hash route (`#/callback#access_token=…`). Requests to `data:` and `blob:` URLs are not recorded: the URL holds the value. All of them are optional in the schema so older tapes stay readable. Both `LiveObserver` and the production recorder write them.
  - *Rationale*: `env.url` is the URL at *export* time. A tape that goes from `/` to `/detail` with `pushState` was replayed from `/detail`, where its first click target does not exist. `startedAt` lets an adapter that keeps its own event list line it up with the tape without pushing clicks out of the ring buffer.
  - *Limits*: Query values and the hash other than that of a hash router are not recorded (`RQ-7`), so a page that depends on them has to be given with `--url`.
  - *Cost*: `recorder.min.js` grows from 2,483 B to **2,545 B** Brotli against the unchanged 2,560 B gate. One helper for all listeners and shorter handling of timers and `fetch` arguments paid for part of it.
  - *Validation*: Phase 17 unit tests and a real Chrome test.
- [x] **DC-17 (Confirmed): Races are replayed at the network layer of `repro`.**
  - *Decision*: `repro` lets the browser send its `fetch` requests to the local server, holds each answer in the browser at its headers (CDP `Fetch` domain, response stage), and hands the answers over by the rules in §10. `route.fetch()` of Playwright would buffer streamed bodies and send the request from Node instead of from the page. Recorded failure statuses are not faked, because a faked `500` would keep a fixed server `REPRODUCED` forever.
  - *Rationale*: In an experiment with two overlapping searches whose responses arrive in the wrong order, `replayTape()` 0.3.1 reported `CLEAN`; replaying the click intervals alone reproduced the wrong screen 0 out of 10 times; click intervals plus recorded latencies reproduced it 10 out of 10 times.
  - *Rejected*: Framework adapters that delay loader results. They miss a `fetch` called from a component and require the adapter in the app under test.
  - *Limits*: The recorder sees `fetch` only. Races between `XMLHttpRequest`, IndexedDB, or timers are not held. A service worker answers without the network, so its answer cannot be held either and the replay ends as `DIVERGED`. A request without an answer at the time of export is not on the tape; if the same click sent another one to the same path, the replay may mix them up. The exported test holds answers with `route.fetch()`, which needs the whole body, so it cannot test an endless stream.
  - *Validation*: Phase 18 turns the experiment into a real Chrome test, before and after the fix.
- [x] **DC-18 (Confirmed): `--expect` decides, and `REPLAYED` replaces `CLEAN`.**
  - *Decision*: `repro tape.json --expect '#out=b'` reports `REPRODUCED` when the text differs at the end of the replay and `FIXED` when it matches. A tape with neither an expectation nor recorded anomalies ends as `REPLAYED`: the steps ran in order and nothing was judged. Tapes with anomalies are judged as before.
  - *Rationale*: A stale response shows the wrong content without any error, and `CLEAN` reads as "no bug".
  - *Rejected*: Recording on-screen text to compare with. It puts personal data into production tapes and fails whenever local data differs.
  - *Validation*: Phase 18 unit and real Chrome tests, including the exported Playwright test.

---

## 8. v0.2 DX Contracts (`#6`)

### 8.1 Blocking Long-Poll Contract (`GET /__axtape/tape/wait`)
- **Query params**: `timeoutMs` (optional integer, default `60000`, clamped `100..240000`), `sessionId` (optional string).
- **Success (`200`)**: `{ timedOut: false, waitedMs: number, sessionId: string, tape: AxTapeV1 }`.
- **Timeout (`200`)**: `{ timedOut: true, waitedMs: number, activeSessions: SessionInfo[], suggested_action: string }`.
- **Security**: Enforces `isLoopbackAddress(req.socket.remoteAddress)` (returns `403` for non-loopback requests).

### 8.2 Agent Self-Discovery & CLI `--json`
- Root `llms.txt` and `skills/axtape/SKILL.md` are shipped in `@axtape/core` (`package.json` `"files"`).
- `axtape agents help`, `axtape connect`, `axtape init`, `axtape repro`, `axtape bridge`, `axtape extension-path`, and `axtape help` all support `--json`, returning deterministic JSON on both success and failure (exit code `0` on success, non-zero on error).

---

## 9. v0.3 Zero-Install Chrome Extension & Element Pin Contracts

### 9.1 Relay Transport Architecture (CSP & HTTPS Mixed-Content Bypass)

```mermaid
flowchart LR
  subgraph Tab["Any Chrome Tab (HTTPS / Strict CSP / RR7 SSR / MPA)"]
    MAIN["MAIN World\n(client-bundle.js + LiveObserver + <axtape-pill>)"]
    ISO["ISOLATED World\n(content-relay.js)"]
    MAIN <-- "window.postMessage\n(per-tab random channel nonce)" --> ISO
  end

  subgraph Ext["Chrome Extension MV3"]
    BG["background.js Service Worker\n(1:1 tabId <-> WebSocket + heartbeat)"]
    POP["popup.html / popup.js\n(Attach / Auto-attach per origin / Bridge URL)"]
    ISO <-- "chrome.runtime.Port" --> BG
    POP <--> BG
  end

  subgraph Local["Local Machine (127.0.0.1:4848)"]
    BR["AxtapeBridge\n(axtape bridge or auto-started by axtape mcp)"]
    MCP["axtape mcp (stdio)"]
    BG <-- "ws://127.0.0.1:4848/__axtape/ws\n(Origin: chrome-extension://...)" --> BR
    BR <--> MCP
  end
```

- **Pluggable Client Transport (`src/core/client-entry.ts`)**:
  - `window.__AXTAPE_CONFIG__.transport`: `'ws'` (default, Vite/QR) or `'extension'` (uses `window.postMessage` with a shared channel tag/nonce validated against `event.source === window`).
  - Reuses 100% of `LiveObserver`, `layoutAudit`, `scrollMap`, `inspectStyles`, `actAndTrace`, and `<axtape-pill>` with zero duplicated probe logic.
- **Bridge Security for Extensions (`src/bridge/index.ts`, `src/bridge/pairing.ts`)**:
  - `handleUpgrade` allows `Origin: chrome-extension://<32-char-id>` **only** when `isLoopbackAddress(req.socket.remoteAddress)` is `true` and the origin scheme is `chrome-extension:`.
  - Non-loopback requests with `chrome-extension://` are rejected with HTTP `403`.
  - Untrusted web origins (`https://evil.example`) remain rejected with HTTP `403`.
- **Service Worker Lifecycle & Reconnect**:
  - Each attached tab holds an open `chrome.runtime.Port` (`axtape-tab`) with a 20-second keep-alive ping to prevent MV3 service worker suspension while actively attached.
  - If the local bridge restarts, `background.js` reconnects with bounded exponential backoff (`1s` → `15s`) and re-sends `hello` once open.
  - Closing or detaching the tab closes its WebSocket cleanly so `AxtapeBridge` immediately removes the session.

### 9.2 Bridge Health & Auto-Start Contract (`DC-10`)
- **`GET /__axtape/health`** (loopback-only; `403` for non-loopback):
  - Returns `200 { ok: true, service: 'axtape-bridge', version: string, port: number, sessions: number }`.
- **`axtape bridge` CLI**:
  - Flags: `--port <n>` (default `4848`), `--host <ip>` (default `127.0.0.1`), `--lan` (opt-in LAN QR pairing), `--json` (prints startup metadata JSON once bound).
- **`axtape mcp` Auto-Bridge Resolution**:
  1. If `--bridge-url` or `AXTAPE_BRIDGE_URL` is explicitly provided: connect directly to that URL (unless `--auto-bridge` is also passed on a loopback URL).
  2. If omitted:
     - Probe `http://127.0.0.1:4848/__axtape/health` (timeout `400ms`) → reuse if `service === 'axtape-bridge'`.
     - Else probe `http://127.0.0.1:5173/__axtape/sessions` (timeout `400ms`) → reuse running Vite middleware bridge if JSON array returns.
     - Else start an in-process loopback `AxtapeBridge` on `127.0.0.1:4848`; if `EADDRINUSE`, re-probe `http://127.0.0.1:4848/__axtape/health` once and reuse if it is an `axtape-bridge`, or report a structured port-conflict hint.
  - Cleanly close an auto-started embedded bridge when `stdin` closes or on `SIGINT`/`SIGTERM`.

### 9.3 `PinnedTargetContext` & Element Picker Contract (`DC-12`)

```ts
export interface PinnedScrollSample {
  t: number;
  scrollY: number;
  containerScrollTop?: number;
  rect: [number, number, number, number];
  position: string;
  className?: string;
  occludedBy?: string;
}

export interface PinnedTargetContext {
  target: SemanticTarget;
  styles: InspectStylesResult;
  htmlComments?: string[];
  resources?: {
    scripts: string[];
    stylesheets: string[];
  };
  scrollTrace?: PinnedScrollSample[];
}
```

- **HTML Comment Extraction (Generic, Framework/CMS-Agnostic)**:
  - Given a picked `Element`, walk previous sibling nodes and enclosing parent elements (up to depth 6), collecting up to **8** nearest `Node.COMMENT_NODE` texts (deduplicated, whitespace-collapsed, truncated to `<= 200` chars each, and scrubbed with `redactString`).
  - Automatically surfaces template/SSR/CMS debug markers (e.g., `<!-- START {nodeName=tems:tp, id=750, ...} -->`, Vue/Astro/Rails/WordPress debug comments) without any proprietary parser.
- **Resource Summary**:
  - Reads `performance.getEntriesByType('resource')` (fallback: `<script src>` / `<link rel="stylesheet" href>`), keeping `origin + pathname` (redacting query values via existing URL redactor) so local redirected origins (e.g., `http://localhost:8082/js/common.js`) are immediately distinguishable from CDN assets; capped at 20 scripts + 15 stylesheets.
- **Clipboard Pin Format (`Copy Pin`)**:
  - Produces a concise, paste-ready Markdown block (target selector, URL, optional 1-line note, nearest HTML comment(s), and `axtape` session hint) so users can paste an unambiguous pointer + intent directly into any AI chat without dumping raw DOM.

### 9.4 Extension File Layout (`DC-13`)
- Source: `extension/`
  - `extension/manifest.json` (MV3, version synced with `@axtape/core`)
  - `extension/src/background.ts` (tab ↔ WebSocket manager, dynamic content script registration, permission revocation listener, popup RPC)
  - `extension/src/content-relay.ts` (`ISOLATED` world relay between `MAIN` world `client-bundle.js` and `background.ts`)
  - `extension/src/main-bootstrap.ts` (`MAIN` world bootstrap configuring `window.__AXTAPE_CONFIG__ = { transport: 'extension', channelId }` before invoking `client-bundle.js`)
  - `extension/src/popup.html`, `extension/src/popup.ts`, `extension/src/popup.css` (bridge status, attach/detach current tab, per-origin `Auto-attach` toggle, bridge port setting)
  - `extension/src/auto-attach.ts` (pure helper functions for origin normalization, script ID derivation, and reconciliation — unit-testable without Chrome)
- Build output: `dist/extension/` (self-contained unpacked Chrome extension ready for `chrome://extensions` Load Unpacked and `playwright-core` E2E tests).

---

## 10. Race Replay Rules (`DC-17`)

1. **Start**: open `startUrl` (or `env.url` in an older tape) without its redacted query values. A `--url` with only an origin replaces the origin; one with its own path or query is used as is. Before the first step, wait until the page has loaded and nothing but held answers has been in flight for 500 ms.
2. **Turns**: the steps and responses of the tape form one list. Each item waits for the one before it and for the recorded time between them. So the replay keeps the order of responses, and also whether a click came before or after a response. A step also waits for the requests that the page had sent more than 100 ms before it, so that a slow local page does not send them after the click.
3. **Pairing**: a `fetch` of the page takes the first free entry by `seq` that has the same method and path and that was not sent after a later action. Actions are clicks, inputs, and back and forward moves. So a request that is not on the tape, for example one that the page sent before the recorder started, cannot take the entry of a later click. Query strings are not on the tape and are not compared. Requests of iframes are not paired.
4. **Holding**: a response is held for its recorded duration at least, and longer when it is not its turn yet.
5. **Idle time**: a pause without a recorded request in flight is cut to 1 s. A request that a timer of the app sends during such a pause still gets the full time to appear, up to one minute.
6. **Waiting**: a recorded request gets the time it took on the tape, counted from the item before it, plus 5 s. After 500 ms the pointer moves to the next click target, because a page may preload on hover. Then the entry is given up. `onWait` tells about waits of more than a second; the CLI prints them to stderr.
7. **Divergence**: a request that was given up is named in `requests.missing`. The replay goes on, and it ends as `DIVERGED` unless a recorded anomaly happens again. `--ignore-request` leaves out requests and the anomalies that name them. A request that a dropped event may have sent is not required.
8. **Requests that are not on the tape** pass through at once and are counted in `requests.unrecorded`.
9. **Back and forward**: a recorded move that the page made by itself is not repeated. After a click or a response the replay waits 500 ms for its `popstate`. Otherwise it goes to the nearest other history entry with the same path, hash route, and query names, and loads the page only when the history has none.
10. **Input**: the tape has a length only. The replay types that many characters, or enters a valid value in a date, number, range, or select field. A checkbox and a radio button change through their recorded click. The click that a label makes on its control is not repeated.
11. **Verdict**: `--expect` is compared after the page has settled, with whitespace collapsed, and only a text that stays for 200 ms counts. A missing element is a mismatch with `actual: null`.
12. **Targets**: the production recorder stays small by recording short selectors such as `a.chip`, and several elements may fit. The replay uses the one whose text is the recorded one, where `[REDACTED]` fits any text, and of several, the nearest to the recorded place. When no text fits, it waits up to 500 ms, because a text may come later than its element, and then the place alone decides.
13. **Exported test**: it follows rules 1 to 5 and 9 to 12. It leaves out the requests that the replay did not see, and it is not written after a replay that ended as `DIVERGED`.
