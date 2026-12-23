import type { CDPSession, Page } from 'playwright-core';
import { reportMoves } from './page-functions.js';
import type { RecordedResponse, TimelineItem } from './timeline.js';

interface LiveRequest {
  /** When the page sent it, on the clock of `performance.now()`. */
  sentAt: number;
  /** Id of the answer the browser holds back, once there is one. */
  heldAnswer?: string;
  /** The page may read the answer: it was handed over, or it never had to wait. */
  released: boolean;
  /** The answer was read to its end, or the request failed or was aborted. */
  finished: boolean;
  /** The page got the answer from a service worker, which cannot be held back. */
  bypassed: boolean;
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

export async function waitUntil(done: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = performance.now() + timeoutMs;
  while (!done()) {
    if (performance.now() >= deadline) return false;
    await sleep(5);
  }
  return true;
}

/** Requests that stay open by design never tell whether a page has settled. */
const OPEN_ENDED = new Set(['EventSource', 'WebSocket', 'Media', 'Ping']);
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const MOVED = '__axtapeMoved';

/**
 * Holds the answer of every recorded `fetch` in the page until the replay hands it over.
 *
 * The browser itself sends the request and keeps the answer at its headers, so cookies, CORS,
 * redirects, aborts and streamed bodies behave as they do without a replay.
 */
export class ResponseGate {
  /** `fetch` calls of the page that are not on the tape. They were not delayed. */
  unrecorded = 0;
  /** Number of the last action that began. A request of a later action is not expected yet. */
  action = 0;
  private readonly live = new Map<string, LiveRequest>();
  private readonly paired = new Map<RecordedResponse, LiveRequest>();
  private readonly unpaired: RecordedResponse[];
  /** Numbers of the recorded back and forward moves. The page can make them by itself. */
  private readonly moves: ReadonlySet<number>;
  /** Answers that arrived before the browser announced their request. */
  private readonly early = new Map<string, string>();

  private constructor(
    private readonly cdp: CDPSession,
    private readonly mainFrameId: string,
    timeline: readonly TimelineItem[],
  ) {
    this.unpaired = timeline
      .flatMap(item => ('response' in item ? [item.response] : []))
      .sort((a, b) => a.seq - b.seq);
    this.moves = new Set(
      timeline.flatMap(item => ('step' in item && item.step.kind === 'nav' ? [item.action!] : [])),
    );
  }

  static async attach(page: Page, timeline: readonly TimelineItem[]): Promise<ResponseGate> {
    const cdp = await page.context().newCDPSession(page);
    const { frameTree } = await cdp.send('Page.getFrameTree');
    const gate = new ResponseGate(cdp, frameTree.frame.id, timeline);

    cdp.on('Network.requestWillBeSent', e => {
      if (e.redirectResponse || OPEN_ENDED.has(e.type ?? '') || !/^https?:/.test(e.request.url)) return;
      const isPageFetch = e.type === 'Fetch' && e.frameId === gate.mainFrameId;
      gate.onSent(e.requestId, isPageFetch && `${e.request.method} ${new URL(e.request.url).pathname}`);
    });
    cdp.on('Network.loadingFinished', e => {
      const request = gate.live.get(e.requestId);
      if (!request) return;
      request.finished = true;
      request.bypassed = !request.released && !request.heldAnswer;
    });
    cdp.on('Network.loadingFailed', e => {
      const request = gate.live.get(e.requestId);
      if (request) request.finished = true;
    });
    cdp.on('Fetch.requestPaused', e => {
      if (!e.networkId || e.frameId !== gate.mainFrameId || REDIRECTS.has(e.responseStatusCode ?? 0)) {
        void gate.resume(e.requestId);
      } else if (gate.live.has(e.networkId)) {
        gate.onAnswer(gate.live.get(e.networkId)!, e.requestId);
      } else {
        gate.early.set(e.networkId, e.requestId);
      }
    });

    // The same session tells of moves and of requests, so their order is known.
    cdp.on('Runtime.bindingCalled', e => {
      if (e.name === MOVED && gate.moves.has(gate.action + 1)) gate.action++;
    });
    await cdp.send('Runtime.enable');
    await cdp.send('Runtime.addBinding', { name: MOVED });
    await page.addInitScript(reportMoves, MOVED);

    await cdp.send('Network.enable');
    await cdp.send('Fetch.enable', {
      patterns: [{ urlPattern: '*', resourceType: 'Fetch', requestStage: 'Response' }],
    });
    return gate;
  }

  private onSent(id: string, fetchKey: string | false): void {
    const index = fetchKey ? this.unpaired.findIndex(r => r.key === fetchKey && r.after <= this.action) : -1;
    const request: LiveRequest = {
      sentAt: performance.now(),
      released: index < 0,
      finished: false,
      bypassed: false,
    };
    this.live.set(id, request);
    if (index >= 0) this.paired.set(this.unpaired.splice(index, 1)[0]!, request);
    else if (fetchKey) this.unrecorded++;

    const answer = this.early.get(id);
    if (answer) this.onAnswer(request, answer);
    this.early.delete(id);
  }

  private onAnswer(request: LiveRequest, answer: string): void {
    if (request.released) void this.resume(answer);
    else request.heldAnswer = answer;
  }

  private async resume(answer: string): Promise<void> {
    // Fails when the page aborted the request or moved on in the meantime, which needs no answer.
    await this.cdp.send('Fetch.continueRequest', { requestId: answer }).catch(() => {});
  }

  /** The request the page sent for this entry of the tape, if it has sent it. */
  find(recorded: RecordedResponse): LiveRequest | undefined {
    return this.paired.get(recorded);
  }

  /** Entries for which a request may still come, among those that `matches` accepts. */
  open(matches: (recorded: RecordedResponse) => boolean): RecordedResponse[] {
    return this.unpaired.filter(matches);
  }

  /** Give up an entry, so that no later request takes it. */
  retire(recorded: RecordedResponse): void {
    const index = this.unpaired.indexOf(recorded);
    if (index >= 0) this.unpaired.splice(index, 1);
  }

  /** Hand the answer to the page and let the page read it before the replay goes on. */
  async release(request: LiveRequest): Promise<void> {
    request.released = true;
    if (request.heldAnswer) await this.resume(request.heldAnswer);
    // A streamed body may stay open for as long as the page lives.
    await waitUntil(() => request.finished, 250);
  }

  /** Wait until nothing has been loading for `quietMs`. Held answers do not count. */
  async settle(quietMs: number, timeoutMs: number): Promise<void> {
    let quietSince = performance.now();
    await waitUntil(() => {
      const now = performance.now();
      for (const request of this.live.values()) {
        if (request.released && !request.finished) quietSince = now;
      }
      return now - quietSince >= quietMs;
    }, timeoutMs);
  }
}
