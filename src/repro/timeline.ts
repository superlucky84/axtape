import type { AxTapeEvent, AxTapeV1 } from '../core/index.js';

export type NetworkEvent = Extract<AxTapeEvent, { kind: 'network' }>;
export type StepEvent = Exclude<AxTapeEvent, { kind: 'network' | 'error' }>;

export interface RecordedResponse {
  /** `METHOD /path`, the only part of a request that is on the tape. */
  key: string;
  /** Order in which the requests were sent. */
  seq: number;
  startedAt: number;
  durationMs: number;
  /** `false` when a dropped event may have sent the request, so its absence proves nothing. */
  required: boolean;
}

/** Everything a replay does, in the order it happened: user steps and arriving responses take turns. */
export type TimelineItem = {
  /** Time to let pass after the previous item. */
  waitMs: number;
  /** Idle time cut from the recorded interval. */
  skippedMs: number;
} & ({ step: StepEvent } | { response: RecordedResponse });

/** The longest pause that is replayed while no recorded request is in flight. */
export const MAX_IDLE_MS = 1_000;

/** `ignored` holds paths (`/collect`), prefixes (`/collect/*`), or either with a method in front. */
function isIgnored(key: string, ignored: readonly string[]): boolean {
  const path = key.slice(key.indexOf(' ') + 1);
  return ignored.some(pattern => {
    const subject = pattern.startsWith('/') ? path : key;
    return pattern.endsWith('*') ? subject.startsWith(pattern.slice(0, -1)) : subject === pattern;
  });
}

export function buildTimeline(
  tape: AxTapeV1,
  ignoreRequests: readonly string[] = [],
  keep: (item: { step: StepEvent } | { response: RecordedResponse }) => boolean = () => true,
): TimelineItem[] {
  const responses = new Map<AxTapeEvent, RecordedResponse>();
  for (const ev of tape.events) {
    if (ev.kind !== 'network') continue;
    const key = `${ev.method} ${ev.path}`;
    if (isIgnored(key, ignoreRequests)) continue;
    const startedAt = ev.t - ev.durationMs;
    responses.set(ev, {
      key,
      // Requests of one burst have the same rounded start time, so older tapes only give a guess.
      seq: ev.seq ?? startedAt,
      startedAt,
      durationMs: ev.durationMs,
      required: !tape.droppedEvents || startedAt >= tape.events[0]!.t,
    });
  }

  const busy = [...responses.values()]
    .map(r => [r.startedAt, r.startedAt + r.durationMs] as const)
    .sort((a, b) => a[0] - b[0]);
  const items: TimelineItem[] = [];
  let previous: number | undefined;
  for (const ev of tape.events) {
    const response = responses.get(ev);
    if (!response && (ev.kind === 'network' || ev.kind === 'error')) continue;
    const item = response ? { response } : { step: ev as StepEvent };
    if (!keep(item)) continue;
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
    items.push({ waitMs: to - from - skippedMs, skippedMs, ...item });
  }
  return items;
}

/**
 * Where a replay starts. A `--url` with only an origin moves the recorded page to that origin;
 * one with its own path or query is used as is. Redacted query values are left out: the app
 * would read the placeholder as a real value.
 */
export function resolveStartUrl(tape: AxTapeV1, override?: string): string {
  const recorded = new URL(tape.startUrl ?? tape.env.url);
  const query = recorded.search
    .slice(1)
    .split('&')
    .filter(part => part && !/=(\[REDACTED\]|%5BREDACTED%5D)$/i.test(part))
    .join('&');
  const start = recorded.origin + recorded.pathname + (query && `?${query}`) + recorded.hash;
  if (!override) return start;
  const target = new URL(override);
  if (target.pathname !== '/' || target.search || target.hash) return override;
  return target.origin + start.slice(recorded.origin.length);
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
