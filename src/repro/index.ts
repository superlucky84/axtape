import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { Locator } from 'playwright-core';
import type { AxTapeV1, LayoutAnomaly, SemanticTarget } from '../core/index.js';
import { renderTest } from './export-test.js';
import { findEntry, goToEntry, pickTarget, placeholderFor } from './page-functions.js';
import { ResponseGate, waitUntil } from './response-gate.js';
import {
  MAX_TIMER_MS,
  buildTimeline,
  droppedEvents,
  isIgnored,
  isSentBefore,
  normalizeText,
  resolveDestination,
  resolveStartUrl,
  type Expectation,
  type RecordedResponse,
  type StepEvent,
  type TimelineItem,
} from './timeline.js';

export { generatePlaywrightTest, type GenerateTestOptions } from './export-test.js';
export { parseExpectation, type Expectation } from './timeline.js';

/**
 * - `REPRODUCED`: the expected text is missing, or a recorded anomaly happened again.
 * - `FIXED`: the expected text is there, or no recorded anomaly happened again.
 * - `REPLAYED`: the steps ran in the recorded order, and there was nothing to judge them by.
 * - `DIVERGED`: the app did not follow the tape, so the result proves nothing.
 */
export type ReproStatus = 'REPRODUCED' | 'FIXED' | 'REPLAYED' | 'DIVERGED';

export interface ReplayTapeOptions {
  /**
   * Local server to replay against. An origin such as `http://127.0.0.1:5173` opens the recorded
   * page there; a URL with its own path or query is opened as is.
   */
  url?: string;
  /** Text that the page shows once the bug is fixed. Decides between `REPRODUCED` and `FIXED`. */
  expect?: Expectation;
  /** Paths of recorded requests that do not matter, such as `/collect` or `/analytics/*`. */
  ignoreRequests?: readonly string[];
  /** Optional PNG screenshot output path for hybrid visual verification. */
  screenshotPath?: string;
  /**
   * Optional path to export a standalone Playwright regression test (.spec.ts). Nothing is written
   * when the replay ends as `DIVERGED`: the test would not follow the tape either.
   */
  exportTestPath?: string;
  /** Called with a line of text when the replay has to wait for a request that may never come. */
  onWait?: (message: string) => void;
  /** Optional browser executablePath (auto-detects system Chrome if present). */
  executablePath?: string;
}

export interface ReplayTapeResult {
  status: ReproStatus;
  tapeId: string;
  targetUrl: string;
  recordedAnomalyCodes: string[];
  observedAnomalyCodes: string[];
  observedAnomalies: LayoutAnomaly[];
  replayedSteps: number;
  /** The expectation and the text found at the end of the replay (`null`: no such element). */
  expectation?: Expectation & { actual: string | null };
  requests: {
    /** Answers handed over in the recorded order. */
    replayed: number;
    /** Recorded requests that the page did not send, as `METHOD /path`. */
    missing: string[];
    /** `fetch` calls that are not on the tape. */
    unrecorded: number;
  };
  divergedReason?: string;
  unverifiableCodes?: string[];
  screenshotPath?: string;
  exportedTestPath?: string;
}

const VERIFIABLE_ANOMALY_CODES = new Set<string>([
  'CLICK_OCCLUDED',
  'HORIZONTAL_OVERFLOW',
  'CLIPPED_INTERACTIVE',
  'FOCUSED_INPUT_HIDDEN_BY_KEYBOARD',
  'HTTP_ERROR',
  'UNCAUGHT_ERROR',
]);

function detectChromeExecutable(): string | undefined {
  const candidates = [
    process.env.AXTAPE_CHROME_PATH,
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ];
  for (const c of candidates) {
    if (c && existsSync(c)) return c;
  }
  return undefined;
}

/** How long the page may take to send a recorded request or to show a recorded click target. */
const APPEAR_TIMEOUT_MS = 5_000;
/** How long the local server may take to answer. */
const ANSWER_TIMEOUT_MS = 30_000;
const QUIET_MS = 500;
const SETTLE_TIMEOUT_MS = 10_000;

/** The browser reports an aborted `fetch` as a failure, but the app did it on purpose. */
function isAbort(anomaly: LayoutAnomaly): boolean {
  return anomaly.code === 'HTTP_ERROR' && anomaly.detail.includes('AbortError');
}

/** `METHOD /path` of an anomaly that names a request. */
const requestOf = ({ code, detail }: LayoutAnomaly) =>
  /^(HTTP_ERROR|HANGING_REQUEST)$/.test(code) ? detail.split(' ', 2).join(' ').replace(/:$/, '') : undefined;

type Playwright = typeof import('playwright-core');

/**
 * `playwright-core` is an optional peer that only a replay needs. With `npx`, this package lies outside of the
 * project, so look in the project as well.
 */
async function loadChromium(): Promise<Playwright['chromium']> {
  try {
    return (await import('playwright-core')).chromium;
  } catch {
    try {
      const requireFromProject = createRequire(path.resolve('package.json'));
      return (requireFromProject('playwright-core') as Playwright).chromium;
    } catch {
      throw new Error('A replay needs playwright-core. Run `npm install -D playwright-core` in your project.');
    }
  }
}

export async function replayTape(
  tapeOrPath: AxTapeV1 | string,
  options: ReplayTapeOptions = {},
): Promise<ReplayTapeResult> {
  const tape: AxTapeV1 =
    typeof tapeOrPath === 'string'
      ? (JSON.parse(await readFile(tapeOrPath, 'utf8')) as AxTapeV1)
      : tapeOrPath;

  if (tape.schema !== 'axtape@1') {
    throw new Error(`Unsupported tape schema: ${String((tape as { schema?: unknown }).schema)}`);
  }

  const ignoreRequests = options.ignoreRequests ?? [];
  const timeline = buildTimeline(tape, ignoreRequests);
  const targetUrl = resolveStartUrl(tape, options.url);
  const executablePath = options.executablePath ?? detectChromeExecutable();
  const chromium = await loadChromium();
  const browser = await chromium.launch({
    ...(executablePath ? { executablePath } : {}),
    headless: true,
    args: ['--no-sandbox', '--disable-gpu'],
  });

  const observedAnomalies: LayoutAnomaly[] = [];
  let replayedSteps = 0;
  let divergedReason: string | undefined;
  const missing: RecordedResponse[] = [];
  /** Clicks whose target the pointer has to reach before their turn. */
  const hoverFirst = new Set<number>();
  let replayedResponses = 0;
  let unrecorded = 0;
  let expectation: ReplayTapeResult['expectation'];

  const baseWidth = tape.env.viewport.width || 1280;
  const baseHeight = tape.env.viewport.height || 720;
  let simulatedKeyboardInset = tape.env.visualViewport?.keyboardInsetPx ?? 0;

  try {
    const context = await browser.newContext({
      viewport: { width: baseWidth, height: baseHeight },
      deviceScaleFactor: tape.env.viewport.dpr || 1,
    });
    const page = await context.newPage();

    page.on('pageerror', err => {
      observedAnomalies.push({
        code: 'UNCAUGHT_ERROR',
        severity: 'error',
        detail: err.message,
      });
    });

    page.on('response', res => {
      if (res.status() >= 400) {
        let pathname = res.url();
        try {
          pathname = new URL(res.url()).pathname;
        } catch {
          // keep raw
        }
        observedAnomalies.push({
          code: 'HTTP_ERROR',
          severity: 'error',
          detail: `${res.request().method()} ${pathname} -> HTTP ${res.status()}`,
        });
      }
    });

    const gate = await ResponseGate.attach(page, timeline);
    const sleepUntil = (time: number) =>
      new Promise<void>(resolve => setTimeout(resolve, Math.max(0, time - performance.now())));

    /** The element that the user meant. Its text may come a moment after the element. */
    const findTarget = async (target: SemanticTarget, patience = QUIET_MS): Promise<Locator> => {
      const all = page.locator(target.selector);
      let found = await all.evaluateAll(pickTarget, target);
      for (const deadline = performance.now() + patience; !found.hasLabel && performance.now() < deadline; ) {
        await sleepUntil(performance.now() + 20);
        found = await all.evaluateAll(pickTarget, target);
      }
      return all.nth(found.index);
    };

    /** Go to the history entry of a recorded back or forward move without reloading the page. */
    const move = async (to: string, action: number, mayHappenByItself: boolean) => {
      const hasMoved = () => gate.action >= action;
      // A click, or the answer to a request, may have made the page move.
      if (await waitUntil(hasMoved, mayHappenByItself ? QUIET_MS : 0)) return;
      const { place, url } = resolveDestination(tape, targetUrl, to);
      const entry = await page.evaluate(findEntry, place);
      if (entry?.sameDocument) {
        await page.evaluate(goToEntry, entry.key);
        await waitUntil(hasMoved, 1_000);
        gate.action = Math.max(gate.action, action);
        return;
      }
      // A page that loads anew sends its requests at once.
      gate.action = action;
      if (!entry) return void (await page.goto(url, { waitUntil: 'commit' }));
      const loaded = page.waitForEvent('domcontentloaded', { timeout: APPEAR_TIMEOUT_MS });
      await page.evaluate(goToEntry, entry.key);
      await loaded;
    };

    const runStep = async (
      { step: ev, action = 0 }: Extract<TimelineItem, { step: StepEvent }>,
      afterInput: boolean,
    ): Promise<string | undefined> => {
      if (ev.kind === 'nav') {
        try {
          await move(ev.to, action, !afterInput);
        } catch {
          return `Failed navigating to "${ev.to}".`;
        }
        return undefined;
      }
      if (ev.kind === 'viewport') {
        if (ev.keyboardInsetPx > 80) simulatedKeyboardInset = ev.keyboardInsetPx;
        return undefined;
      }
      if (ev.kind === 'scroll') {
        if ((await page.locator(ev.container.selector).count()) === 0) return undefined;
        await (await findTarget(ev.container, 0)).evaluate((el, top) => {
          el.scrollTop = top;
        }, ev.scrollTop);
        return undefined;
      }
      const { selector } = ev.target;
      let loc = page.locator(selector).first();
      try {
        await loc.waitFor({ state: 'attached', timeout: APPEAR_TIMEOUT_MS });
        loc = await findTarget(ev.target);
      } catch {
        return `${ev.kind === 'input' ? 'Input' : 'Target'} "${selector}" not found during replay.`;
      }
      try {
        if (ev.kind === 'input') {
          const value = await loc.evaluate(placeholderFor, ev.length);
          gate.action = Math.max(gate.action, action);
          if (typeof value === 'number') await loc.selectOption({ index: value }, { timeout: 3000 });
          else if (value !== null) await loc.fill(value, { timeout: 3000 });
          return undefined;
        }
        const occlusionCheck = await loc.evaluate(el => {
          const r = el.getBoundingClientRect();
          const cx = r.left + r.width / 2;
          const cy = r.top + r.height / 2;
          const top = document.elementsFromPoint(cx, cy)[0];
          if (top && top !== el && !el.contains(top) && !top.contains(el)) {
            return { occluded: true, blockerId: top.id ? `#${top.id}` : top.tagName.toLowerCase() };
          }
          return { occluded: false };
        });
        gate.action = Math.max(gate.action, action);
        if (occlusionCheck.occluded) {
          observedAnomalies.push({
            code: 'CLICK_OCCLUDED',
            severity: 'error',
            target: ev.target,
            detail: `${selector} occluded by ${occlusionCheck.blockerId}`,
          });
        } else {
          await loc.click({ timeout: 3000 });
        }
        return undefined;
      } catch (err) {
        const [firstLine] = String(err instanceof Error ? err.message : err).split('\n');
        return `Could not replay the ${ev.kind} on "${selector}" (${firstLine}).`;
      }
    };

    // Where the replay is on the clock of the tape.
    const firstEvent = tape.events[0];
    const tapeStart =
      droppedEvents(tape) && firstEvent
        ? firstEvent.t - (firstEvent.kind === 'network' ? firstEvent.durationMs : 0)
        : 0;
    const turns = [{ t: tapeStart, at: performance.now() }];
    const expectedAt = (t: number) => {
      const turn = turns.filter(candidate => candidate.t <= t).at(-1) ?? turns[0]!;
      return turn.at + Math.min(Math.max(0, t - turn.t), MAX_TIMER_MS);
    };
    let hasLoaded = false;
    page.once('load', () => {
      hasLoaded = true;
      if (turns.length === 1) turns[0]!.at = performance.now();
    });
    const deadlineOf = (response: RecordedResponse) =>
      hasLoaded ? expectedAt(response.startedAt) + APPEAR_TIMEOUT_MS : turns[0]!.at + SETTLE_TIMEOUT_MS;

    /** Wait until the page has sent a recorded request, or give it up. */
    const findRequest = async (response: RecordedResponse, next: TimelineItem | undefined) => {
      const mayCome = response.required && !missing.some(m => m.key === response.key);
      const waitingSince = performance.now();
      let hovered = false;
      let told = false;
      while (!gate.find(response) && mayCome && performance.now() < deadlineOf(response)) {
        await sleepUntil(performance.now() + 5);
        if (!hovered && hasLoaded && next && performance.now() > expectedAt(response.startedAt) + QUIET_MS) {
          // The pointer may have sent it on its way to the next click, for example to preload a page.
          hovered = true;
          if ('step' in next && (next.step.kind === 'click' || next.step.kind === 'tap')) {
            const { target } = next.step;
            await findTarget(target, 0).then(el => el.hover({ timeout: 1_000 })).catch(() => {});
            if (await waitUntil(() => gate.find(response) !== undefined, QUIET_MS)) hoverFirst.add(next.id);
          }
        }
        if (!told && performance.now() - waitingSince > 1_000) {
          told = true;
          const seconds = Math.ceil((deadlineOf(response) - performance.now()) / 1000);
          options.onWait?.(`Waiting up to ${seconds} s for the page to send ${response.key}, which is on the tape.`);
        }
      }
      const request = gate.find(response);
      if (!request) {
        gate.retire(response);
        if (response.required) missing.push(response);
      }
      return request;
    };

    await page.goto(targetUrl, { waitUntil: 'commit' });

    // Let the recorded steps and responses take turns (docs/DESIGN.md §10).
    let loaded = false;
    let afterInput = false;
    for (const [index, item] of timeline.entries()) {
      const turnEndedAt = turns.at(-1)!.at;
      if ('step' in item) {
        if (!loaded) {
          await page.waitForLoadState('load', { timeout: SETTLE_TIMEOUT_MS }).catch(() => {});
          await gate.settle(QUIET_MS, SETTLE_TIMEOUT_MS);
          loaded = true;
        }
        if (item.action) {
          for (const response of gate.open(r => isSentBefore(r, item))) await findRequest(response, item);
        }
        await sleepUntil(turnEndedAt + item.waitMs);
        divergedReason = await runStep(item, afterInput);
        if (divergedReason) break;
        replayedSteps++;
        turns.push({ t: item.t, at: performance.now() });
        afterInput = item.step.kind === 'input';
        continue;
      }

      const { response } = item;
      if (missing.includes(response)) continue;
      const nextStep = timeline.slice(index).find(candidate => 'step' in candidate);
      const request = await findRequest(response, nextStep);
      if (!request) continue;
      if (!(await waitUntil(() => Boolean(request.heldAnswer) || request.finished, ANSWER_TIMEOUT_MS))) {
        divergedReason = `The server did not answer ${response.key} within ${ANSWER_TIMEOUT_MS / 1000}s.`;
        break;
      }
      if (request.bypassed) {
        divergedReason =
          `A service worker answered ${response.key}, so the replay could not hold the answer back. ` +
          'Turn the service worker off for the replay, or leave the request out with --ignore-request <path>.';
        break;
      }
      await sleepUntil(Math.max(turnEndedAt + item.waitMs, request.sentAt + response.durationMs));
      turns.push({ t: item.t, at: performance.now() });
      afterInput = false;
      await gate.release(request);
      replayedResponses++;
    }
    unrecorded = gate.unrecorded;
    await page.waitForLoadState('load', { timeout: SETTLE_TIMEOUT_MS }).catch(() => {});
    if (!divergedReason) await gate.settle(QUIET_MS, SETTLE_TIMEOUT_MS);

    if (options.expect) {
      const { selector, text } = options.expect;
      const read = async () => {
        const loc = page.locator(selector).first();
        return (await loc.count()) > 0 ? normalizeText((await loc.textContent()) ?? '') : null;
      };
      let actual = await read();
      // Slow rendering may still bring the text; it counts only if it stays.
      const deadline = performance.now() + (divergedReason ? 0 : 2_000);
      while (performance.now() < deadline) {
        await sleepUntil(performance.now() + 200);
        const before = actual;
        actual = await read();
        if (before === text && actual === text) break;
      }
      expectation = { selector, text, actual };
    }

    // Verify all recorded layout anomaly categories (occlusion, clipping, horizontal overflow, keyboard occlusion)
    const targetsOf = async (code: LayoutAnomaly['code']) => {
      const targets = tape.anomalies.flatMap(a => (a.code === code && a.target?.selector ? [a.target] : []));
      return Promise.all(
        targets.map(async target => ({
          sel: target.selector,
          el: await findTarget(target, 0)
            .then(async loc => ((await loc.count()) > 0 ? loc.elementHandle() : null))
            .catch(() => null),
        })),
      );
    };

    const finalCheck = await page.evaluate(
      ({ occluded, clipped, underKeyboard, kbInset }) => {
        const found: Array<{ code: string; detail: string; selector?: string }> = [];
        const overflow = Math.max(0, Math.round(document.documentElement.scrollWidth - window.innerWidth));
        if (overflow > 1) {
          found.push({ code: 'HORIZONTAL_OVERFLOW', detail: `Horizontal overflow ${overflow}px` });
        }

        for (const { sel, el } of occluded) {
          if (!el) continue;
          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) continue;
          const top = document.elementsFromPoint(r.left + r.width / 2, r.top + r.height / 2)[0];
          if (top && top !== el && !el.contains(top) && !top.contains(el)) {
            found.push({
              code: 'CLICK_OCCLUDED',
              selector: sel,
              detail: `${sel} occluded by ${top.id ? `#${top.id}` : top.tagName.toLowerCase()}`,
            });
          }
        }

        for (const { sel, el } of clipped) {
          if (!el) continue;
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) continue;
          let cur = el.parentElement;
          while (cur && cur.tagName.toLowerCase() !== 'html') {
            const st = window.getComputedStyle(cur);
            const hardClipX = /^(hidden|clip)$/.test(st.overflowX);
            const hardClipY = /^(hidden|clip)$/.test(st.overflowY);
            if (hardClipX || hardClipY) {
              const cr = cur.getBoundingClientRect();
              const top = hardClipY ? Math.max(0, Math.round(cr.top - rect.top)) : 0;
              const bottom = hardClipY ? Math.max(0, Math.round(rect.bottom - cr.bottom)) : 0;
              const left = hardClipX ? Math.max(0, Math.round(cr.left - rect.left)) : 0;
              const right = hardClipX ? Math.max(0, Math.round(rect.right - cr.right)) : 0;
              if (top > 2 || bottom > 2 || left > 2 || right > 2) {
                found.push({
                  code: 'CLIPPED_INTERACTIVE',
                  selector: sel,
                  detail: `${sel} still clipped (top:${top} right:${right} bottom:${bottom} left:${left})`,
                });
                break;
              }
            }
            cur = cur.parentElement;
          }
        }

        if (kbInset > 80) {
          const visibleBottom = window.innerHeight - kbInset;
          for (const { sel, el } of underKeyboard) {
            if (!el) continue;
            (el as HTMLElement).focus();
            const r = el.getBoundingClientRect();
            if (r.bottom > visibleBottom) {
              found.push({
                code: 'FOCUSED_INPUT_HIDDEN_BY_KEYBOARD',
                selector: sel,
                detail: `${sel} bottom (${Math.round(r.bottom)}px) still hidden below simulated visualViewport (${visibleBottom}px)`,
              });
            }
          }
        }

        return found;
      },
      {
        occluded: await targetsOf('CLICK_OCCLUDED'),
        clipped: await targetsOf('CLIPPED_INTERACTIVE'),
        underKeyboard: await targetsOf('FOCUSED_INPUT_HIDDEN_BY_KEYBOARD'),
        kbInset: simulatedKeyboardInset,
      },
    );

    for (const item of finalCheck) {
      observedAnomalies.push({
        code: item.code as LayoutAnomaly['code'],
        severity: item.code === 'HORIZONTAL_OVERFLOW' || item.code === 'CLIPPED_INTERACTIVE' ? 'warn' : 'error',
        ...(item.selector ? { target: { selector: item.selector, tag: 'element' } } : {}),
        detail: item.detail,
      });
    }

    if (options.screenshotPath) {
      await mkdir(path.dirname(path.resolve(options.screenshotPath)), { recursive: true });
      await page.screenshot({ path: options.screenshotPath, fullPage: false });
    }

    await context.close();
  } finally {
    await browser.close();
  }

  const matters = (anomaly: LayoutAnomaly) => {
    const request = requestOf(anomaly);
    return !isAbort(anomaly) && !(request && isIgnored(request, ignoreRequests));
  };
  const recordedCodes = Array.from(new Set(tape.anomalies.filter(matters).map(a => a.code)));
  const observedCodes = Array.from(new Set(observedAnomalies.filter(matters).map(a => a.code)));
  const unverifiableCodes = recordedCodes.filter(c => !VERIFIABLE_ANOMALY_CODES.has(c));
  const verifiableRecorded = recordedCodes.filter(c => VERIFIABLE_ANOMALY_CODES.has(c));

  const missingKeys = Array.from(new Set(missing.map(m => m.key)));
  const recurs = verifiableRecorded.some(c => observedCodes.includes(c));
  if (!divergedReason && missingKeys.length > 0 && (expectation || !recurs)) {
    divergedReason =
      `The page did not send ${missingKeys.join(', ')}, which is on the tape. ` +
      'If that does not matter (analytics, for example), leave it out with --ignore-request <path>.';
  }

  let status: ReproStatus;
  if (divergedReason) {
    status = 'DIVERGED';
  } else if (expectation) {
    status = expectation.actual === expectation.text ? 'FIXED' : 'REPRODUCED';
  } else if (recordedCodes.length === 0) {
    status = 'REPLAYED';
  } else if (verifiableRecorded.length === 0) {
    status = 'DIVERGED';
    divergedReason = `Recorded anomaly code(s) [${unverifiableCodes.join(', ')}] cannot be verified deterministically without live event hooks.`;
  } else {
    status = recurs ? 'REPRODUCED' : 'FIXED';
  }
  if (divergedReason && tape.droppedEvents) {
    divergedReason += ` The tape lacks its first ${tape.droppedEvents} event(s).`;
  }

  let exportedTestPath: string | undefined;
  if (options.exportTestPath && status !== 'DIVERGED') {
    const testCode = renderTest(tape, targetUrl, {
      expect: options.expect,
      ignoreRequests,
      omit: new Set(missing.map(m => m.id)),
      hoverFirst,
    });
    await mkdir(path.dirname(path.resolve(options.exportTestPath)), { recursive: true });
    await writeFile(options.exportTestPath, testCode, 'utf8');
    exportedTestPath = path.resolve(options.exportTestPath);
  }

  return {
    status,
    tapeId: tape.id,
    targetUrl,
    recordedAnomalyCodes: recordedCodes,
    observedAnomalyCodes: observedCodes,
    observedAnomalies,
    replayedSteps,
    ...(expectation ? { expectation } : {}),
    requests: { replayed: replayedResponses, missing: missingKeys, unrecorded },
    ...(divergedReason ? { divergedReason } : {}),
    ...(unverifiableCodes.length > 0 ? { unverifiableCodes } : {}),
    ...(options.screenshotPath ? { screenshotPath: path.resolve(options.screenshotPath) } : {}),
    ...(exportedTestPath ? { exportedTestPath } : {}),
  };
}
