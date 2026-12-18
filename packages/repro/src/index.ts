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
  screenshotPath?: string;
  exportedTestPath?: string;
}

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

  for (const ev of tape.events) {
    if (ev.kind === 'click' || ev.kind === 'tap') {
      const sel = escapeSingleQuotes(ev.target.selector);
      lines.push(`  // Verify interactive target is not occluded before clicking`);
      lines.push(`  const target_${ev.t} = page.locator('${sel}').first();`);
      lines.push(`  await expect(target_${ev.t}).toBeVisible();`);
      lines.push(`  await target_${ev.t}.click({ trial: true });`);
      lines.push(`  await target_${ev.t}.click();`);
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
  lines.push(`  const overflowPx = await page.evaluate(() => Math.max(0, document.documentElement.scrollWidth - window.innerWidth));`);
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

  try {
    const context = await browser.newContext({
      viewport: {
        width: tape.env.viewport.width || 1280,
        height: tape.env.viewport.height || 720,
      },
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
        observedAnomalies.push({
          code: 'HTTP_ERROR',
          severity: 'error',
          detail: `${res.request().method()} ${new URL(res.url()).pathname} -> HTTP ${res.status()}`,
        });
      }
    });

    await page.goto(targetUrl, { waitUntil: 'networkidle' });

    // Replay recorded interactions
    for (const ev of tape.events) {
      if (ev.kind === 'click' || ev.kind === 'tap') {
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

    // Run final layout & occlusion verification pass across recorded anomaly targets + viewport
    const finalCheck = await page.evaluate(recordedTargets => {
      const found: Array<{ code: string; detail: string; selector?: string }> = [];
      const overflow = Math.max(0, Math.round(document.documentElement.scrollWidth - window.innerWidth));
      if (overflow > 1) {
        found.push({ code: 'HORIZONTAL_OVERFLOW', detail: `Horizontal overflow ${overflow}px` });
      }
      for (const sel of recordedTargets) {
        const el = document.querySelector(sel);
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
      return found;
    }, tape.anomalies.filter(a => a.code === 'CLICK_OCCLUDED' && a.target?.selector).map(a => a.target!.selector));

    for (const item of finalCheck) {
      observedAnomalies.push({
        code: item.code as LayoutAnomaly['code'],
        severity: item.code === 'HORIZONTAL_OVERFLOW' ? 'warn' : 'error',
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

  let status: ReproStatus;
  if (divergedReason) {
    status = 'DIVERGED';
  } else if (recordedCodes.length === 0) {
    status = observedCodes.length === 0 ? 'CLEAN' : 'REPRODUCED';
  } else {
    const anyStillPresent = recordedCodes.some(c => observedCodes.includes(c));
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
    ...(options.screenshotPath ? { screenshotPath: path.resolve(options.screenshotPath) } : {}),
    ...(exportedTestPath ? { exportedTestPath } : {}),
  };
}
