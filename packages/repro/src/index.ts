import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright-core';
import type { BugTapeV1, LayoutAnomaly } from '@bugtape/core';

export type ReproStatus = 'REPRODUCED' | 'FIXED' | 'DIVERGED' | 'CLEAN';

export interface ReplayTapeOptions {
  /** Override target URL (e.g., local dev server URL instead of recorded prod URL). */
  url?: string;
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
    process.env.BUGTAPE_CHROME_PATH,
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

function escapeSingleQuotes(str: string): string {
  return str.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

export function generatePlaywrightTest(tape: BugTapeV1, targetUrl?: string): string {
  const url = targetUrl || tape.env.url;
  const width = tape.env.viewport.width || 1280;
  const height = tape.env.viewport.height || 720;
  const lines: string[] = [
    `import { test, expect } from '@playwright/test';`,
    ``,
    `// Auto-generated from bugtape@1 flight tape: ${tape.id}`,
    `// Recorded environment: ${tape.env.userAgentFamily} (${width}x${height})`,
    `test('regression: ${escapeSingleQuotes(tape.note || tape.id)}', async ({ page }) => {`,
    `  const consoleErrors: string[] = [];`,
    `  page.on('pageerror', err => consoleErrors.push(err.message));`,
    `  await page.setViewportSize({ width: ${width}, height: ${height} });`,
    `  await page.goto('${escapeSingleQuotes(url)}', { waitUntil: 'networkidle' });`,
  ];

  let stepIdx = 0;
  for (const ev of tape.events) {
    if (ev.kind === 'click' || ev.kind === 'tap') {
      const sel = escapeSingleQuotes(ev.target.selector);
      const varName = `target_${stepIdx++}`;
      lines.push(`  // Verify interactive target is not occluded before clicking`);
      lines.push(`  const ${varName} = page.locator('${sel}').first();`);
      lines.push(`  await expect(${varName}).toBeVisible();`);
      lines.push(`  await ${varName}.click({ trial: true });`);
      lines.push(`  await ${varName}.click();`);
    } else if (ev.kind === 'input') {
      const sel = escapeSingleQuotes(ev.target.selector);
      const dummy = 'a'.repeat(Math.min(Math.max(ev.length, 1), 24));
      lines.push(`  await page.locator('${sel}').first().fill('${dummy}');`);
    } else if (ev.kind === 'scroll') {
      const sel = escapeSingleQuotes(ev.container.selector);
      lines.push(
        `  await page.locator('${sel}').first().evaluate((el, top) => { el.scrollTop = top; }, ${ev.scrollTop});`,
      );
    }
  }

  // Assert recorded layout anomalies no longer recur
  lines.push(
    `  const overflowPx = await page.evaluate(() => Math.max(0, document.documentElement.scrollWidth - window.innerWidth));`,
  );
  lines.push(`  expect(overflowPx).toBeLessThanOrEqual(1);`);

  const occludedTargets = new Set<string>();
  for (const an of tape.anomalies) {
    if (an.code === 'CLICK_OCCLUDED' && an.target?.selector) {
      occludedTargets.add(an.target.selector);
    }
  }
  for (const sel of occludedTargets) {
    lines.push(
      `  await page.locator('${escapeSingleQuotes(sel)}').first().click({ trial: true });`,
    );
  }

  lines.push(`  expect(consoleErrors).toEqual([]);`);
  lines.push(`});`);
  lines.push(``);
  return lines.join('\n');
}

export async function replayTape(
  tapeOrPath: BugTapeV1 | string,
  options: ReplayTapeOptions = {},
): Promise<ReplayTapeResult> {
  const tape: BugTapeV1 =
    typeof tapeOrPath === 'string'
      ? (JSON.parse(await readFile(tapeOrPath, 'utf8')) as BugTapeV1)
      : tapeOrPath;

  if (tape.schema !== 'bugtape@1') {
    throw new Error(`Unsupported tape schema: ${String((tape as { schema?: unknown }).schema)}`);
  }

  const targetUrl = options.url || tape.env.url;
  const executablePath = options.executablePath ?? detectChromeExecutable();
  const browser = await chromium.launch({
    ...(executablePath ? { executablePath } : {}),
    headless: true,
    args: ['--no-sandbox', '--disable-gpu'],
  });

  const observedAnomalies: LayoutAnomaly[] = [];
  let replayedSteps = 0;
  let divergedReason: string | undefined;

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

    await page.goto(targetUrl, { waitUntil: 'networkidle' });

    // Replay recorded interactions (nav, click/tap, input, scroll, viewport)
    for (const ev of tape.events) {
      if (ev.kind === 'nav') {
        try {
          const dest = new URL(ev.to, targetUrl).href;
          await page.goto(dest, { waitUntil: 'networkidle' });
          replayedSteps++;
        } catch {
          divergedReason = `Failed navigating to "${ev.to}".`;
          break;
        }
      } else if (ev.kind === 'viewport') {
        if (ev.keyboardInsetPx > 80) {
          simulatedKeyboardInset = ev.keyboardInsetPx;
        }
        replayedSteps++;
      } else if (ev.kind === 'click' || ev.kind === 'tap') {
        const loc = page.locator(ev.target.selector).first();
        const count = await loc.count();
        if (count === 0) {
          divergedReason = `Target "${ev.target.selector}" not found during replay.`;
          break;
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
            detail: `${ev.target.selector} occluded by ${occlusionCheck.blockerId}`,
          });
        } else {
          await loc.click({ timeout: 3000 });
        }
        replayedSteps++;
      } else if (ev.kind === 'input') {
        const loc = page.locator(ev.target.selector).first();
        if ((await loc.count()) === 0) {
          divergedReason = `Input "${ev.target.selector}" not found during replay.`;
          break;
        }
        await loc.fill('a'.repeat(Math.min(Math.max(ev.length, 1), 24)));
        replayedSteps++;
      } else if (ev.kind === 'scroll') {
        const loc = page.locator(ev.container.selector).first();
        if ((await loc.count()) > 0) {
          await loc.evaluate((el, top) => {
            el.scrollTop = top;
          }, ev.scrollTop);
          replayedSteps++;
        }
      }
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
    const testCode = generatePlaywrightTest(tape, targetUrl);
    await mkdir(path.dirname(path.resolve(options.exportTestPath)), { recursive: true });
    await writeFile(options.exportTestPath, testCode, 'utf8');
    exportedTestPath = path.resolve(options.exportTestPath);
  }

  const recordedCodes = Array.from(new Set(tape.anomalies.map(a => a.code)));
  const observedCodes = Array.from(new Set(observedAnomalies.map(a => a.code)));
  const unverifiableCodes = recordedCodes.filter(c => !VERIFIABLE_ANOMALY_CODES.has(c));
  const verifiableRecorded = recordedCodes.filter(c => VERIFIABLE_ANOMALY_CODES.has(c));

  let status: ReproStatus;
  if (divergedReason) {
    status = 'DIVERGED';
  } else if (recordedCodes.length === 0) {
    status = observedCodes.length === 0 ? 'CLEAN' : 'REPRODUCED';
  } else if (verifiableRecorded.length === 0) {
    status = 'DIVERGED';
    divergedReason = `Recorded anomaly code(s) [${unverifiableCodes.join(', ')}] cannot be verified deterministically without live event hooks.`;
  } else {
    const anyStillPresent = verifiableRecorded.some(c => observedCodes.includes(c));
    status = anyStillPresent ? 'REPRODUCED' : 'FIXED';
  }

  return {
    status,
    tapeId: tape.id,
    targetUrl,
    recordedAnomalyCodes: recordedCodes,
    observedAnomalyCodes: observedCodes,
    observedAnomalies,
    replayedSteps,
    ...(divergedReason ? { divergedReason } : {}),
    ...(unverifiableCodes.length > 0 ? { unverifiableCodes } : {}),
    ...(options.screenshotPath ? { screenshotPath: path.resolve(options.screenshotPath) } : {}),
    ...(exportedTestPath ? { exportedTestPath } : {}),
  };
}
