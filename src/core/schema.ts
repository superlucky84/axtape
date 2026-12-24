export type AxTapeSource = 'dev-live' | 'dev-remote-qr' | 'dev-extension' | 'prod-recorder';

export interface SemanticTarget {
  selector: string;
  role?: string;
  tag: string;
  label?: string;
  rect?: [number, number, number, number];
}

export type AxTapeAnomalyCode =
  | 'CLICK_OCCLUDED'
  | 'FOCUSED_INPUT_HIDDEN_BY_KEYBOARD'
  | 'HORIZONTAL_OVERFLOW'
  | 'CLIPPED_INTERACTIVE'
  | 'DEAD_CLICK'
  | 'HTTP_ERROR'
  | 'HANGING_REQUEST'
  | 'UNCAUGHT_ERROR';

export interface LayoutAnomaly {
  code: AxTapeAnomalyCode;
  severity: 'error' | 'warn';
  target?: SemanticTarget;
  blocker?: SemanticTarget;
  detail: string;
}

export type AxTapeEvent =
  | { t: number; kind: 'nav'; to: string }
  | {
      t: number;
      kind: 'click' | 'tap';
      target: SemanticTarget;
      point: { x: number; y: number };
      occludedBy?: SemanticTarget;
      effect?: { domMutations: number; networkStarted: number; consoleErrors: number };
    }
  | { t: number; kind: 'input'; target: SemanticTarget; length: number; redacted: true }
  | { t: number; kind: 'viewport'; visualHeight: number; keyboardInsetPx: number; focusedOccluded?: boolean }
  | { t: number; kind: 'scroll'; container: SemanticTarget; scrollTop: number; scrollHeight: number }
  | {
      /** When the response headers arrived. */
      t: number;
      kind: 'network';
      /** Order in which the page sent its requests. Absent in tapes made before 0.4. */
      seq?: number;
      method: string;
      path: string;
      status: number;
      durationMs: number;
      ok: boolean;
    }
  | { t: number; kind: 'error'; message: string; source?: string; stackTop?: string };

export interface VisualViewportSnapshot {
  width: number;
  height: number;
  offsetTop: number;
  scale: number;
  keyboardInsetPx: number;
}

export interface AxTapeEnv {
  url: string;
  userAgentFamily: string;
  viewport: { width: number; height: number; dpr: number };
  visualViewport?: VisualViewportSnapshot;
  frameworkHint?: string;
}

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

export interface AxTapeV1 {
  schema: 'axtape@1';
  id: string;
  createdAt: string;
  source: AxTapeSource;
  /** Wall-clock time (ISO-8601) that every event's `t` counts from. Absent in tapes made before 0.4. */
  startedAt?: string;
  /** Redacted page URL a replay starts from: where the oldest event in `events` happened. Absent in tapes made before 0.4. */
  startUrl?: string;
  /** How many older events the ring buffer or `clear()` discarded. Absent when `events` is complete. */
  droppedEvents?: number;
  note?: string;
  env: AxTapeEnv;
  events: AxTapeEvent[];
  anomalies: LayoutAnomaly[];
  pinnedTarget?: PinnedTargetContext;
  adapterTraces?: Record<string, unknown>;
}

export interface LayoutAuditResult {
  url: string;
  viewport: { width: number; height: number; visualHeight?: number; keyboardInsetPx?: number };
  horizontalOverflowPx: number;
  anomalies: LayoutAnomaly[];
  checkedInteractiveCount: number;
}

export interface ScrollPosition {
  scrollTop: number;
  maxScrollTop: number;
  scrollLeft: number;
  maxScrollLeft: number;
  clientHeight: number;
  scrollHeight: number;
}

export interface ScrollContainerInfo extends ScrollPosition {
  target: SemanticTarget;
}

export interface StickyOverlayInfo {
  target: SemanticTarget;
  position: 'fixed' | 'sticky';
  zIndex: string;
}

export interface ScrollMapResult {
  url: string;
  /** Position of the page itself, which is not one of the `containers`. */
  page: ScrollPosition;
  containers: ScrollContainerInfo[];
  stickyOverlays: StickyOverlayInfo[];
}

export interface FlexGridAncestorInfo {
  selector: string;
  display: string;
  flexDirection?: string;
  flexWrap?: string;
  minWidth: string;
  minHeight: string;
  alignItems?: string;
  justifyContent?: string;
  gap?: string;
  gridTemplateColumns?: string;
}

export interface StackingContextInfo {
  selector: string;
  zIndex: string;
  position: string;
  reasons: string[];
}

export interface ClippingAncestorInfo {
  selector: string;
  overflowX: string;
  overflowY: string;
  scrollable: boolean;
  clippedPx: { top: number; right: number; bottom: number; left: number };
}

export interface InspectStylesResult {
  selector: string;
  target: SemanticTarget;
  boxModel: {
    rect: [number, number, number, number];
    margin: string;
    padding: string;
    border: string;
    boxSizing: string;
    display: string;
    position: string;
    zIndex: string;
    visibility: string;
    opacity: number;
    overflowX: string;
    overflowY: string;
    contentOverflow: { xPx: number; yPx: number };
  };
  flexGridChain: FlexGridAncestorInfo[];
  stackingContexts: StackingContextInfo[];
  clippingAncestors: ClippingAncestorInfo[];
  typography: {
    fontSize: string;
    lineHeight: string;
    fontWeight: string;
    color: string;
    effectiveBackgroundColor: string;
    contrastRatio: number | null;
  };
}

export interface ActAndTraceInput {
  action: 'click' | 'input' | 'scroll' | 'focus';
  selector: string;
  value?: string;
  scrollTop?: number;
  settleMs?: number;
}

export interface ActAndTraceResult {
  ok: boolean;
  action: ActAndTraceInput['action'];
  target?: SemanticTarget;
  occludedBy?: SemanticTarget;
  deadClick?: boolean;
  urlBefore: string;
  urlAfter: string;
  effect: {
    domMutations: number;
    networkStarted: number;
    consoleErrors: string[];
  };
  anomalies: LayoutAnomaly[];
  error?: StructuredError;
}

export interface StructuredError {
  code:
    | 'NO_CONNECTED_SESSION'
    | 'SESSION_NOT_FOUND'
    | 'SESSION_DISCONNECTED'
    | 'TARGET_NOT_FOUND'
    | 'RPC_TIMEOUT'
    | 'INVALID_INPUT'
    | 'BRIDGE_UNREACHABLE';
  message: string;
  suggested_action: string;
  candidates?: string[];
}

export interface SessionInfo {
  sessionId: string;
  url: string;
  userAgentFamily: string;
  source: AxTapeSource;
  connectedAt: string;
  lastSeenAt: string;
  viewport: { width: number; height: number; dpr: number };
  anomalyCount: number;
  hasSentTape: boolean;
}

export interface AxTapeAdapter {
  name: string;
  waitForStable?: (timeoutMs?: number) => Promise<{ settled: boolean; reason?: string }>;
  captureTurnTrace?: () => unknown;
}
