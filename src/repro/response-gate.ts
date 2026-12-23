import type { CDPSession, Page } from 'playwright-core';
import type { RecordedResponse } from './timeline.js';

interface LiveRequest {
  /** When the page sent it, on the clock of `performance.now()`. */
  sentAt: number;
  /** Id of the answer the browser holds back, once there is one. */
  heldAnswer?: string;
  /** The page may read the answer: it was handed over, or it never had to wait. */
  released: boolean;
  /** The answer was read to its end, or the request failed or was aborted. */
  finished: boolean;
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

/**
 * Holds the answer of every recorded `fetch` in the page until the replay hands it over.
 *
 * The browser itself sends the request and keeps the answer at its headers, so cookies, CORS,
 * redirects, aborts and streamed bodies behave as they do without a replay.
 */
export class ResponseGate {
  /** `fetch` calls of the page that are not on the tape. They were not delayed. */
  unrecorded = 0;
  private readonly live = new Map<string, LiveRequest>();
  private readonly paired = new Map<RecordedResponse, LiveRequest>();
  private readonly unpaired: RecordedResponse[];
  /** Answers that arrived before the browser announced their request. */
  private readonly early = new Map<string, string>();

  private constructor(
    private readonly cdp: CDPSession,
    private readonly mainFrameId: string,
    recorded: readonly RecordedResponse[],
  ) {
    this.unpaired = [...recorded].sort((a, b) => a.seq - b.seq);
  }

  static async attach(page: Page, recorded: readonly RecordedResponse[]): Promise<ResponseGate> {
    const cdp = await page.context().newCDPSession(page);
    const { frameTree } = await cdp.send('Page.getFrameTree');
    const gate = new ResponseGate(cdp, frameTree.frame.id, recorded);

    cdp.on('Network.requestWillBeSent', e => {
      if (e.redirectResponse || OPEN_ENDED.has(e.type ?? '') || !/^https?:/.test(e.request.url)) return;
      const isPageFetch = e.type === 'Fetch' && e.frameId === gate.mainFrameId;
      gate.onSent(e.requestId, isPageFetch && `${e.request.method} ${new URL(e.request.url).pathname}`);
    });
    const onFinished = (e: { requestId: string }) => {
      const request = gate.live.get(e.requestId);
      if (request) request.finished = true;
    };
    cdp.on('Network.loadingFinished', onFinished);
    cdp.on('Network.loadingFailed', onFinished);
    cdp.on('Fetch.requestPaused', e => {
      if (!e.networkId || e.frameId !== gate.mainFrameId || REDIRECTS.has(e.responseStatusCode ?? 0)) {
        void gate.resume(e.requestId);
      } else if (gate.live.has(e.networkId)) {
        gate.onAnswer(gate.live.get(e.networkId)!, e.requestId);
      } else {
        gate.early.set(e.networkId, e.requestId);
      }
    });

    await cdp.send('Network.enable');
    await cdp.send('Fetch.enable', {
      patterns: [{ urlPattern: '*', resourceType: 'Fetch', requestStage: 'Response' }],
    });
    return gate;
  }

  private onSent(id: string, fetchKey: string | false): void {
    const index = fetchKey ? this.unpaired.findIndex(r => r.key === fetchKey) : -1;
    const request: LiveRequest = { sentAt: performance.now(), released: index < 0, finished: false };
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
