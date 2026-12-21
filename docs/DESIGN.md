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
  source: 'dev-live' | 'dev-remote-qr' | 'prod-recorder';
  env: {
    url: string; // origin + pathname (query redacted by default)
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
  | { t: number; kind: 'network'; method: string; path: string; status: number; durationMs: number; ok: boolean }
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
Identifies the active scroll hierarchy (all elements with `overflow-y: auto|scroll` and `scrollHeight > clientHeight`), returning each container's semantic selector, current `scrollTop`/`maxScroll`, and sticky/fixed bars intersecting it. Eliminates the #1 reason AI browser agents fail to scroll inner panels.

### 3.3 `actAndTrace(action)`
Executes or observes a single interaction and returns a causal summary within a short settle window:
1. Pre-check hit-test (`elementsFromPoint`) → flags `CLICK_OCCLUDED` immediately if another node intercepts the pointer.
2. Tracks DOM mutations (`MutationObserver` count/summary), `fetch`/`XHR` starts/completions, and `console.error` / `window.onerror` during the settle window.
3. Flags `DEAD_CLICK` when a button/link click produces zero navigation, zero DOM mutations, zero network activity, and zero state-adapter writes.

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
| `axtape_scroll_map` | Inspect nested scroll containers & sticky overlays on a target session | ~200 tokens |
| `axtape_inspect_styles` | Run CSS X-ray (`inspectStyles`) on a selector: box model, flex/grid chain, stacking context, clipping, contrast | ~250–400 tokens |
| `axtape_act_and_trace` | Trigger a targeted action (click/input/scroll) and return causal trace | ~250 tokens |
| `axtape_save_tape` | Persist the active tape to `.axtape/tapes/<id>.json` for `axtape repro` | ~100 tokens |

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
3. Replays navigation and semantic interactions step-by-step, comparing observed anomalies against the recorded tape (`REPRODUCED` vs `FIXED` vs `DIVERGED`).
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
