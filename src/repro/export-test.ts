import type { AxTapeV1 } from '../core/index.js';
import {
  buildTimeline,
  resolveStartUrl,
  type Expectation,
  type StepEvent,
  type TimelineItem,
} from './timeline.js';

export interface GenerateTestOptions {
  /** Text the page must show at the end. */
  expect?: Expectation;
  /** Paths of recorded requests that the test must not wait for. */
  ignoreRequests?: readonly string[];
}

// A tape comes from someone else's browser, so none of its values may end up as code.
const quoted = (value: unknown) =>
  `'${String(value)
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/[\r\n\u2028\u2029]+/g, ' ')}'`;
const inComment = (value: unknown) => String(value).replace(/\s+/g, ' ');
const integer = (value: unknown, fallback = 0) => Math.round(Number(value) || fallback);

const ACTION_KINDS = new Set(['click', 'tap', 'input', 'scroll', 'nav']);

function inputAction(ev: Extract<StepEvent, { kind: 'input' }>): string {
  const dummy = 'a'.repeat(Math.min(Math.max(integer(ev.length), 1), 24));
  return `page.locator(${quoted(ev.target.selector)}).first().fill('${dummy}')`;
}

function scrollAction(ev: Extract<StepEvent, { kind: 'scroll' }>): string {
  return `page.locator(${quoted(ev.container.selector)}).first().evaluate((el, top) => { el.scrollTop = top; }, ${integer(ev.scrollTop)})`;
}

/** Steps only: nothing on the tape depends on when a response arrives. */
function plainSteps(items: TimelineItem[]): string[] {
  const lines: string[] = [];
  let stepIdx = 0;
  for (const item of items) {
    if (!('step' in item)) continue;
    const ev = item.step;
    if (ev.kind === 'click' || ev.kind === 'tap') {
      const varName = `target_${stepIdx++}`;
      lines.push(
        `  // Verify interactive target is not occluded before clicking`,
        `  const ${varName} = page.locator(${quoted(ev.target.selector)}).first();`,
        `  await expect(${varName}).toBeVisible();`,
        `  await ${varName}.click({ trial: true });`,
        `  await ${varName}.click();`,
      );
    } else if (ev.kind === 'input') {
      lines.push(`  await ${inputAction(ev)};`);
    } else if (ev.kind === 'scroll') {
      lines.push(`  await ${scrollAction(ev)};`);
    }
  }
  return lines;
}

function timedAction(ev: StepEvent): { what: string; action: string } {
  if (ev.kind === 'nav') {
    const path = new URL(ev.to, 'http://localhost').pathname;
    return {
      what: `back to ${path}`,
      action: `async () => {
    // A click before may have caused this move already.
    const isThere = (url: URL) => url.pathname === ${quoted(path)};
    await page.waitForURL(isThere, { timeout: 500 }).catch(() => page.goBack());
    await page.waitForURL(isThere);
  }`,
    };
  }
  if (ev.kind === 'input') return { what: `input ${ev.target.selector}`, action: `() => ${inputAction(ev)}` };
  if (ev.kind === 'scroll') return { what: `scroll ${ev.container.selector}`, action: `() => ${scrollAction(ev)}` };
  const { selector } = (ev as Extract<StepEvent, { kind: 'click' | 'tap' }>).target;
  return { what: `click ${selector}`, action: `() => page.locator(${quoted(selector)}).first().click()` };
}

/** Steps and responses take turns as they do in `replayTape()`. */
function timedSteps(items: TimelineItem[], url: string): string[] {
  const firstStep = items.findIndex(item => 'step' in item);
  const firstStepAt = items.slice(0, firstStep + 1).reduce((sum, item) => sum + item.waitMs + item.skippedMs, 0);
  let at = 0;
  let longest = 0;
  let total = 0;
  let racesWithLoad = false;
  const responses: Array<{ seq: number; line: string }> = [];
  const steps: string[] = [];
  items.forEach((item, turn) => {
    at += item.waitMs + item.skippedMs;
    longest = Math.max(longest, item.waitMs + item.skippedMs);
    total += item.waitMs + item.skippedMs;
    if ('response' in item) {
      const { key, durationMs, seq } = item.response;
      longest = Math.max(longest, durationMs);
      // Sent before the first step and answered after it.
      if (firstStep >= 0 && turn > firstStep && at - durationMs < firstStepAt) racesWithLoad = true;
      responses.push({
        seq,
        line: `    { request: ${quoted(key)}, ms: ${integer(durationMs)}, turn: ${turn} },`,
      });
    } else {
      const { what, action } = timedAction(item.step);
      steps.push(`  await step(${turn}, ${quoted(what)}, ${integer(item.waitMs)}, ${action});`);
    }
  });
  responses.sort((a, b) => a.seq - b.seq);

  return [
    `  test.setTimeout(${integer(total) + 60_000});`,
    ``,
    `  // Clicks and fetch responses take turns in the recorded order and with the recorded delays.`,
    `  let turn = 0;`,
    `  const waitForTurn = (n: number, what: string) =>`,
    `    expect`,
    `      .poll(() => turn, { message: \`turn of: \${what}\`, intervals: [10], timeout: ${integer(longest) + 10_000} })`,
    `      .toBe(n);`,
    `  const step = async (n: number, what: string, delayMs: number, action: () => Promise<unknown>) => {`,
    `    await waitForTurn(n, what);`,
    `    await page.waitForTimeout(delayMs);`,
    `    await action();`,
    `    turn++;`,
    `  };`,
    `  const responses = [`,
    ...responses.map(r => r.line),
    `  ];`,
    `  await page.route('**/*', async route => {`,
    `    const request = route.request();`,
    `    const key = \`\${request.method()} \${new URL(request.url()).pathname}\`;`,
    `    const index = request.resourceType() === 'fetch' ? responses.findIndex(r => r.request === key) : -1;`,
    `    if (index < 0) return route.fallback();`,
    `    const [recorded] = responses.splice(index, 1);`,
    `    const [response] = await Promise.all([route.fetch(), page.waitForTimeout(recorded.ms)]);`,
    `    await waitForTurn(recorded.turn, \`response to \${key}\`);`,
    `    await route.fulfill({ response });`,
    `    turn++;`,
    `  });`,
    ``,
    `  await page.goto(${quoted(url)}, { waitUntil: '${racesWithLoad ? 'load' : 'networkidle'}' });`,
    ...steps,
    `  await waitForTurn(${items.length}, 'the end of the tape');`,
    `  await page.waitForTimeout(500);`,
  ];
}

export function generatePlaywrightTest(
  tape: AxTapeV1,
  targetUrl?: string,
  options: GenerateTestOptions = {},
): string {
  const url = resolveStartUrl(tape, targetUrl);
  const width = integer(tape.env.viewport.width, 1280);
  const height = integer(tape.env.viewport.height, 720);
  const items = buildTimeline(tape, options.ignoreRequests, item =>
    'response' in item ? item.response.required : ACTION_KINDS.has(item.step.kind),
  );
  const isTimed = items.some(item => 'response' in item);

  const lines: string[] = [
    `import { test, expect } from '@playwright/test';`,
    ``,
    `// Auto-generated from axtape@1 flight tape: ${inComment(tape.id)}`,
    `// Recorded environment: ${inComment(tape.env.userAgentFamily)} (${width}x${height})`,
    `test(${quoted(`regression: ${tape.note || tape.id}`)}, async ({ page }) => {`,
    `  const consoleErrors: string[] = [];`,
    `  page.on('pageerror', err => consoleErrors.push(err.message));`,
    `  await page.setViewportSize({ width: ${width}, height: ${height} });`,
    ...(isTimed
      ? timedSteps(items, url)
      : [`  await page.goto(${quoted(url)}, { waitUntil: 'networkidle' });`, ...plainSteps(items)]),
  ];

  if (options.expect) {
    lines.push(
      `  await expect(page.locator(${quoted(options.expect.selector)}).first()).toHaveText(${quoted(options.expect.text)});`,
    );
  }

  // Assert recorded layout anomalies no longer recur
  lines.push(
    `  const overflowPx = await page.evaluate(() => Math.max(0, document.documentElement.scrollWidth - window.innerWidth));`,
    `  expect(overflowPx).toBeLessThanOrEqual(1);`,
  );
  const occludedTargets = new Set(
    tape.anomalies.flatMap(an => (an.code === 'CLICK_OCCLUDED' && an.target?.selector ? [an.target.selector] : [])),
  );
  for (const sel of occludedTargets) {
    lines.push(`  await page.locator(${quoted(sel)}).first().click({ trial: true });`);
  }
  lines.push(`  expect(consoleErrors).toEqual([]);`);
  if (isTimed) lines.push(`  await page.unrouteAll({ behavior: 'ignoreErrors' });`);
  lines.push(`});`, ``);
  return lines.join('\n');
}
