import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { chromium, type Page } from 'playwright-core';
import type { AxTapeV1, LayoutAnomaly } from '../core/index.js';
import { generatePlaywrightTest } from './export-test.js';
import { ResponseGate, waitUntil } from './response-gate.js';
import {
  buildTimeline,
  normalizeText,
  resolveStartUrl,
  type Expectation,
  type RecordedResponse,
  type StepEvent,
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
  /** Optional path to export a standalone Playwright regression test (.spec.ts). */
  exportTestPath?: string;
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

/** Go to the history entry of a recorded back or forward move without reloading the page. */
async function traverseTo(page: Page, dest: string, afterStep: boolean): Promise<void> {
  const url = new URL(dest, page.url());
  // Tapes hold the hash of a hash router only, and no query.
  const place = url.pathname + url.hash;
  const isThere = () => {
    const { pathname, hash } = new URL(page.url());
    return pathname + (hash.match(/^#!?\/[^?]*/) ?? '') === place;
  };
  // The step before may have caused the move, for example a "back" button in the page.
  if (await waitUntil(isThere, afterStep ? QUIET_MS : 0)) return;
  const found = await page.evaluate(target => {
    interface Entry { index: number; url: string | null; key: string }
    const nav = (window as unknown as {
      navigation: { entries(): Entry[]; currentEntry: Entry; traverseTo(key: string): unknown };
    }).navigation;
    const placeOf = ({ pathname, hash }: URL) => pathname + (hash.match(/^#!?\/[^?]*/) ?? '');
    const from = nav.currentEntry.index;
    const [entry] = nav
      .entries()
      .filter(e => e.url && placeOf(new URL(e.url)) === target)
      .sort((a, b) => Math.abs(a.index - from) - Math.abs(b.index - from) || a.index - b.index);
    if (entry) nav.traverseTo(entry.key);
    return Boolean(entry);
  }, place);
  if (found && (await waitUntil(isThere, APPEAR_TIMEOUT_MS))) return;
  await page.goto(new URL(page.url()).origin + place, { waitUntil: 'commit' });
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
  const recordedResponses = timeline.flatMap(item => ('response' in item ? [item.response] : []));
  const targetUrl = resolveStartUrl(tape, options.url);
  const executablePath = options.executablePath ?? detectChromeExecutable();
  const browser = await chromium.launch({
    ...(executablePath ? { executablePath } : {}),
    headless: true,
    args: ['--no-sandbox', '--disable-gpu'],
  });

  const observedAnomalies: LayoutAnomaly[] = [];
  let replayedSteps = 0;
  let divergedReason: string | undefined;
  const missing: RecordedResponse[] = [];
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

    const runStep = async (ev: StepEvent, afterStep: boolean): Promise<string | undefined> => {
      if (ev.kind === 'nav') {
        try {
          await traverseTo(page, ev.to, afterStep);
        } catch {
          return `Failed navigating to "${ev.to}".`;
        }
        return undefined;
      }
      if (ev.kind === 'viewport') {
        if (ev.keyboardInsetPx > 80) simulatedKeyboardInset = ev.keyboardInsetPx;
        return undefined;
      }
      const { selector } = ev.kind === 'scroll' ? ev.container : ev.target;
      const loc = page.locator(selector).first();
      if (ev.kind === 'scroll') {
        if ((await loc.count()) === 0) return undefined;
        await loc.evaluate((el, top) => {
          el.scrollTop = top;
        }, ev.scrollTop);
        return undefined;
      }
      try {
        await loc.waitFor({ state: 'attached', timeout: APPEAR_TIMEOUT_MS });
      } catch {
        return `${ev.kind === 'input' ? 'Input' : 'Target'} "${selector}" not found during replay.`;
      }
      try {
        if (ev.kind === 'input') {
          await loc.fill('a'.repeat(Math.min(Math.max(ev.length, 1), 24)), { timeout: 3000 });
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

    const gate = await ResponseGate.attach(page, recordedResponses);
    await page.goto(targetUrl, { waitUntil: 'commit' });

    // Let the recorded steps and responses take turns (docs/DESIGN.md §10).
    let turnEndedAt = performance.now();
    let skippedMs = 0;
    let loaded = false;
    let previousWasStep = false;
    const sleepUntil = (time: number) =>
      new Promise<void>(resolve => setTimeout(resolve, Math.max(0, time - performance.now())));
    for (const item of timeline) {
      skippedMs += item.skippedMs;
      if ('step' in item) {
        if (!loaded) {
          await page.waitForLoadState('load', { timeout: SETTLE_TIMEOUT_MS }).catch(() => {});
          await gate.settle(QUIET_MS, SETTLE_TIMEOUT_MS);
          loaded = true;
        }
        await sleepUntil(turnEndedAt + item.waitMs);
        divergedReason = await runStep(item.step, previousWasStep);
        if (divergedReason) break;
        replayedSteps++;
        turnEndedAt = performance.now();
        previousWasStep = true;
        continue;
      }

      const { response } = item;
      const gaveUp = !response.required || missing.some(m => m.key === response.key);
      // A timer of the app that ran during skipped idle time still needs that time.
      const patience = gaveUp ? 0 : item.waitMs + skippedMs + APPEAR_TIMEOUT_MS;
      await waitUntil(() => gate.find(response) !== undefined, patience);
      const request = gate.find(response);
      if (!request) {
        if (response.required) missing.push(response);
        continue;
      }
      if (!(await waitUntil(() => Boolean(request.heldAnswer) || request.finished, ANSWER_TIMEOUT_MS))) {
        divergedReason = `The server did not answer ${response.key} within ${ANSWER_TIMEOUT_MS / 1000}s.`;
        break;
      }
      await sleepUntil(Math.max(turnEndedAt + item.waitMs, request.sentAt + response.durationMs));
      turnEndedAt = performance.now();
      previousWasStep = false;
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
    const occludedTargets = tape.anomalies
      .filter(a => a.code === 'CLICK_OCCLUDED' && a.target?.selector)
      .map(a => a.target!.selector);
    const clippedTargets = tape.anomalies
      .filter(a => a.code === 'CLIPPED_INTERACTIVE' && a.target?.selector)
      .map(a => a.target!.selector);
    const keyboardTargets = tape.anomalies
      .filter(a => a.code === 'FOCUSED_INPUT_HIDDEN_BY_KEYBOARD' && a.target?.selector)
      .map(a => a.target!.selector);

    const finalCheck = await page.evaluate(
      ({ occludedSels, clippedSels, keyboardSels, kbInset }) => {
        const found: Array<{ code: string; detail: string; selector?: string }> = [];
        const overflow = Math.max(0, Math.round(document.documentElement.scrollWidth - window.innerWidth));
        if (overflow > 1) {
          found.push({ code: 'HORIZONTAL_OVERFLOW', detail: `Horizontal overflow ${overflow}px` });
        }

        for (const sel of occludedSels) {
          let el: Element | null = null;
          try {
            el = document.querySelector(sel);
          } catch {
            continue;
          }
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

        for (const sel of clippedSels) {
          let el: Element | null = null;
          try {
            el = document.querySelector(sel);
          } catch {
            continue;
          }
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
          for (const sel of keyboardSels) {
            let el: Element | null = null;
            try {
              el = document.querySelector(sel);
            } catch {
              continue;
            }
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
        occludedSels: occludedTargets,
        clippedSels: clippedTargets,
        keyboardSels: keyboardTargets,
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

  let exportedTestPath: string | undefined;
  if (options.exportTestPath) {
    const testCode = generatePlaywrightTest(tape, targetUrl, {
      expect: options.expect,
      ignoreRequests: [...ignoreRequests, ...missing.map(m => m.key)],
    });
    await mkdir(path.dirname(path.resolve(options.exportTestPath)), { recursive: true });
    await writeFile(options.exportTestPath, testCode, 'utf8');
    exportedTestPath = path.resolve(options.exportTestPath);
  }

  const recordedCodes = Array.from(new Set(tape.anomalies.filter(a => !isAbort(a)).map(a => a.code)));
  const observedCodes = Array.from(new Set(observedAnomalies.map(a => a.code)));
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
