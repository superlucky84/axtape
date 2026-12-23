import type { AxTapeEvent, AxTapeV1 } from '../core/index.js';

export type NetworkEvent = Extract<AxTapeEvent, { kind: 'network' }>;
export type StepEvent = Exclude<AxTapeEvent, { kind: 'network' | 'error' }>;

export interface RecordedResponse {
  /** Position in `tape.events`. */
  id: number;
  /** `METHOD /path`, the only part of a request that is on the tape. */
  key: string;
  /** Order in which the requests were sent. */
  seq: number;
  /** How many actions of the user came before the request was sent. */
  after: number;
  startedAt: number;
  durationMs: number;
  /** `false` when a dropped event may have sent the request, so its absence proves nothing. */
  required: boolean;
}

/** Everything a replay does, in the order it happened: user steps and arriving responses take turns. */
export type TimelineItem = {
  /** Position in `tape.events`. */
  id: number;
  /** Recorded time. */
  t: number;
  /** Time to let pass after the previous item. */
  waitMs: number;
  /** Idle time cut from the recorded interval. */
  skippedMs: number;
} & (
  | {
      step: StepEvent;
      /** Number of this action, from 1. Absent for a step that cannot be told from what the page did by itself. */
      action?: number;
    }
  | { response: RecordedResponse }
);

/** The longest pause that is replayed while no recorded request is in flight. */
export const MAX_IDLE_MS = 1_000;
/** The longest timer of an app that a replay waits for. */
export const MAX_TIMER_MS = 60_000;
/** A page may handle an event, and send a request, this long before the recorder notes the event. */
const NOTED_LATE_MS = 100;

/** Whether the request was sent before the step, and not because of it. */
export function isSentBefore(response: RecordedResponse, step: { t: number }): boolean {
  return response.startedAt < step.t - NOTED_LATE_MS;
}

/** `ignored` holds paths (`/collect`), prefixes (`/collect/*`), or either with a method in front. */
export function isIgnored(key: string, ignored: readonly string[]): boolean {
  const path = key.slice(key.indexOf(' ') + 1);
  return ignored.some(pattern => {
    const subject = pattern.startsWith('/') ? path : key;
    return pattern.endsWith('*') ? subject.startsWith(pattern.slice(0, -1)) : subject === pattern;
  });
}

/** How many events are missing at the start of the tape. Before 0.4 only the size of a full buffer tells. */
export function droppedEvents(tape: AxTapeV1): number {
  return tape.droppedEvents ?? (tape.startedAt === undefined && [60, 80].includes(tape.events.length) ? 1 : 0);
}

/** The steps to replay, each with its number if it is an action of the user. */
function readSteps(events: readonly AxTapeEvent[]): Map<AxTapeEvent, number | undefined> {
  const steps = new Map<AxTapeEvent, number | undefined>();
  let actions = 0;
  let clicked: Extract<StepEvent, { kind: 'click' | 'tap' }> | undefined;
  for (const ev of events) {
    if (ev.kind === 'network' || ev.kind === 'error') continue;
    if (ev.kind === 'viewport' || ev.kind === 'scroll') {
      steps.set(ev, undefined);
    } else if (ev.kind === 'nav') {
      steps.set(ev, ++actions);
    } else if (ev.kind === 'input') {
      // The click on a checkbox changes it at once, so both are one action.
      const isPartOfClick = clicked?.target.selector === ev.target.selector;
      steps.set(ev, isPartOfClick ? undefined : ++actions);
      clicked = undefined;
    } else {
      // A click on a label makes the browser click its control, which the replay must not repeat.
      const isFromLabel =
        clicked &&
        ev.t - clicked.t <= 5 &&
        ev.target.selector !== clicked.target.selector &&
        /^(input|select|textarea|button)$/.test(ev.target.tag) &&
        !/^(input|select|textarea|button|a)$/.test(clicked.target.tag);
      if (!isFromLabel) steps.set(ev, ++actions);
      clicked = ev;
    }
  }
  return steps;
}

export function buildTimeline(
  tape: AxTapeV1,
  ignoreRequests: readonly string[] = [],
  keep: (item: { step: StepEvent } | { response: RecordedResponse }) => boolean = () => true,
): TimelineItem[] {
  const steps = readSteps(tape.events);
  const isCut = droppedEvents(tape) > 0;
  const responses = new Map<AxTapeEvent, RecordedResponse>();
  tape.events.forEach((ev, id) => {
    // A `data:` or `blob:` URL never reaches the network.
    if (ev.kind !== 'network' || !ev.path.startsWith('/')) return;
    const key = `${ev.method} ${ev.path}`;
    if (isIgnored(key, ignoreRequests)) return;
    const startedAt = ev.t - ev.durationMs;
    let after = 0;
    // Both times are rounded.
    for (const [step, action] of steps) if (action && step.t <= startedAt + 1) after = action;
    responses.set(ev, {
      id,
      key,
      // Requests of one burst have the same rounded start time, so older tapes only give a guess.
      seq: ev.seq ?? startedAt,
      after,
      startedAt,
      durationMs: ev.durationMs,
      required: !isCut || startedAt >= tape.events[0]!.t,
    });
  });

  const busy = [...responses.values()]
    .map(r => [r.startedAt, r.startedAt + r.durationMs] as const)
    .sort((a, b) => a[0] - b[0]);
  const items: TimelineItem[] = [];
  let previous: number | undefined;
  tape.events.forEach((ev, id) => {
    const response = responses.get(ev);
    if (!response && !steps.has(ev)) return;
    const action = steps.get(ev);
    const item = response ? { response } : { step: ev as StepEvent, ...(action ? { action } : {}) };
    if (!keep(item)) return;
    const from = previous ?? ev.t;
    const to = Math.max(from, ev.t);
    previous = to;
    let idle = to - from;
    let covered = from;
    for (const [start, end] of busy) {
      const overlap = Math.min(end, to) - Math.max(start, covered);
      if (overlap <= 0) continue;
      idle -= overlap;
      covered = Math.min(end, to);
    }
    const skippedMs = Math.max(0, idle - MAX_IDLE_MS);
    items.push({ id, t: ev.t, waitMs: to - from - skippedMs, skippedMs, ...item });
  });
  return items;
}

/** An app at `capacitor://localhost` or `file://` has no web origin, and its URLs are recorded as `null/path`. */
function parseRecorded(url: string): { url: URL; hasOrigin: boolean } {
  const hasOrigin = !url.startsWith('null/');
  return { url: new URL(hasOrigin ? url : `http://localhost${url.slice(4)}`, 'http://localhost'), hasOrigin };
}

/** Redacted query values are left out: the app would read the placeholder as a real value. */
function readableQuery(url: URL): string {
  const query = url.search
    .slice(1)
    .split('&')
    .filter(part => part && !/=(\[REDACTED\]|%5BREDACTED%5D)$/i.test(part))
    .join('&');
  return query && `?${query}`;
}

const recordedStart = (tape: AxTapeV1) => parseRecorded(tape.startUrl ?? tape.env.url);

/**
 * Where a replay starts. A `--url` with only an origin moves the recorded page to that origin;
 * one with its own path or query is used as is.
 */
export function resolveStartUrl(tape: AxTapeV1, override?: string): string {
  const { url: recorded, hasOrigin } = recordedStart(tape);
  const target = override === undefined ? undefined : new URL(override);
  if (target && (target.pathname !== '/' || target.search || target.hash)) return override!;
  if (!target && !hasOrigin) {
    throw new Error('The tape comes from an app without a web origin. Pass --url with the address of a local server.');
  }
  // `/android_asset/www/index.html` is a place in the app, not on a server.
  const path = !hasOrigin && /\.html?$/.test(recorded.pathname) ? '/' : recorded.pathname;
  return (target ?? recorded).origin + path + readableQuery(recorded) + recorded.hash;
}

export interface Destination {
  /** Path, page of a hash router, and names of the query parameters: what is on the tape of a page. */
  place: [string, string, string];
  /** Address to open when the history does not have the page. */
  url: string;
}

/** Where a recorded back or forward move goes in a replay that started at `startUrl`. */
export function resolveDestination(tape: AxTapeV1, startUrl: string, to: string): Destination {
  const { url } = parseRecorded(to);
  const start = new URL(startUrl);
  const path = url.pathname === recordedStart(tape).url.pathname ? start.pathname : url.pathname;
  return {
    place: [path, url.hash, [...url.searchParams.keys()].join('&')],
    url: start.origin + path + readableQuery(url) + url.hash,
  };
}

export interface Expectation {
  selector: string;
  text: string;
}

/** Parse `<selector>=<text>`. An `=` inside brackets or quotes belongs to the selector. */
export function parseExpectation(input: string): Expectation {
  let depth = 0;
  let quote = '';
  for (let i = 0; i < input.length; i++) {
    const c = input[i]!;
    if (c === '\\') i++;
    else if (quote) quote = c === quote ? '' : quote;
    else if (c === '"' || c === "'") quote = c;
    else if (c === '[' || c === '(') depth++;
    else if (c === ']' || c === ')') depth--;
    else if (c === '=' && depth === 0) {
      const selector = input.slice(0, i).trim();
      if (selector) return { selector, text: normalizeText(input.slice(i + 1)) };
      break;
    }
  }
  throw new Error(`Invalid expectation "${input}". Use '<selector>=<text>', for example '#total=3'.`);
}

export function normalizeText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}
