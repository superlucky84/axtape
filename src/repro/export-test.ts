import type { AxTapeV1, SemanticTarget } from '../core/index.js';
import { findEntry, goToEntry, pickTarget, placeholderFor } from './page-functions.js';
import {
  MAX_TIMER_MS,
  buildTimeline,
  isSentBefore,
  resolveDestination,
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

/** What a replay found out about the local app. */
interface ReplayFindings {
  /** Positions in `tape.events` of the requests that the page did not send. */
  omit?: ReadonlySet<number>;
  /** Positions of the clicks whose target the pointer has to reach before their turn. */
  hoverFirst?: ReadonlySet<number>;
}

// A tape comes from someone else's browser, so none of its values may end up as code.
const quoted = (value: unknown) =>
  `'${String(value)
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/[\r\n\u2028\u2029]+/g, ' ')}'`;
const inComment = (value: unknown) => String(value).replace(/\s+/g, ' ');
const integer = (value: unknown, fallback = 0) => Math.round(Number(value) || fallback);
/** Source of a function that runs in the page, indented like the code around it. */
const source = (fn: (...args: never[]) => unknown, indent: string) =>
  fn.toString().replace(/\n(?: {4})*/g, line => `\n${indent}${'  '.repeat((line.length - 1) / 4)}`);

type StepItem = Extract<TimelineItem, { step: StepEvent }>;
type ClickEvent = Extract<StepEvent, { kind: 'click' | 'tap' }>;

/** Ids are unique. Any other recorded selector may fit several elements. */
const isUnique = (selector: string) => /^(#[^\s>]+|\[data-testid="[^"]*"\]|html|body)$/.test(selector);

/** An expression for the element that the user meant. */
const locate = ({ selector, label, rect }: SemanticTarget) =>
  isUnique(selector)
    ? `page.locator(${quoted(selector)}).first()`
    : `(await find(${quoted(selector)}, { label: ${quoted(label ?? '')}${rect ? `, rect: [${rect.map(n => integer(n)).join(', ')}]` : ''} }))`;

/** A function that finds the element, and only then begins to act on it. */
const actOn = (target: SemanticTarget, begin: string, act: (target: string) => string) =>
  isUnique(target.selector)
    ? `() => { ${begin}return ${act(locate(target))}; }`
    : `async () => { const target = ${locate(target)}; ${begin}return ${act('target')}; }`;

const typeInto = (ev: Extract<StepEvent, { kind: 'input' }>) => (target: string) =>
  `type(${target}, ${integer(ev.length)})`;

const scroll = (ev: Extract<StepEvent, { kind: 'scroll' }>) => (target: string) =>
  `${target}.evaluate((el, top) => { el.scrollTop = top; }, ${integer(ev.scrollTop)})`;

const FIND_HELPER = [
  `  // Several elements may have the recorded selector.`,
  `  const find = async (selector, target) => {`,
  `    const all = page.locator(selector);`,
  `    await all.first().waitFor({ state: 'attached' });`,
  `    let found;`,
  `    const look = async () => (found = await all.evaluateAll(${source(pickTarget, '    ')}, target)).hasLabel;`,
  `    await expect.poll(look, { intervals: [20], timeout: 500 }).toBe(true).catch(() => {});`,
  `    return all.nth(found.index);`,
  `  };`,
];

const TYPE_HELPER = [
  `  // The tape has the length of what was typed, not the text.`,
  `  const type = async (field, length) => {`,
  `    const value = await field.evaluate(${source(placeholderFor, '    ')}, length);`,
  `    if (typeof value === 'number') await field.selectOption({ index: value });`,
  `    else if (value !== null) await field.fill(value);`,
  `  };`,
];

/** Steps only: nothing on the tape depends on when a response arrives, or on who moved the page. */
function plainSteps(items: StepItem[]): string[] {
  const lines: string[] = [];
  let stepIdx = 0;
  for (const { step: ev } of items) {
    if (ev.kind === 'click' || ev.kind === 'tap') {
      const varName = `target_${stepIdx++}`;
      lines.push(
        `  // Verify interactive target is not occluded before clicking`,
        `  const ${varName} = ${locate(ev.target)};`,
        `  await expect(${varName}).toBeVisible();`,
        `  await ${varName}.click({ trial: true });`,
        `  await ${varName}.click();`,
      );
    } else if (ev.kind === 'input') {
      lines.push(`  await ${typeInto(ev)(locate(ev.target))};`);
    } else if (ev.kind === 'scroll') {
      lines.push(`  await ${scroll(ev)(locate(ev.container))};`);
    }
  }
  return lines;
}

/** Steps and responses take turns as they do in `replayTape()`. */
function timedSteps(tape: AxTapeV1, items: TimelineItem[], url: string, hoverFirst?: ReadonlySet<number>): string[] {
  const actions = items.flatMap((item, turn) => ('step' in item && item.action ? [{ turn, t: item.t }] : []));
  const firstStep = items.find(item => 'step' in item);
  const moves = items.flatMap(item => ('step' in item && item.step.kind === 'nav' ? [item.action!] : []));
  let longest = 0;
  let total = 0;
  let racesWithLoad = false;
  const responses: Array<{ seq: number; line: string }> = [];
  const steps: string[] = [];

  const run = ({ id, step: ev, action }: StepItem, afterInput: boolean): { what: string; code: string; hover?: string } => {
    const begin = action ? `action = ${action}; ` : '';
    if (ev.kind === 'nav') {
      const { place, url: address } = resolveDestination(tape, url, ev.to);
      return {
        what: `move to ${place[0]}${place[1]}`,
        // Typing does not move a page, so then the move follows at once.
        code: `() => move(${action}, [${place.map(quoted).join(', ')}], ${quoted(address)}, ${afterInput ? 1 : 500})`,
      };
    }
    if (ev.kind === 'input') {
      return { what: `input ${ev.target.selector}`, code: actOn(ev.target, begin, typeInto(ev)) };
    }
    if (ev.kind === 'scroll') return { what: `scroll ${ev.container.selector}`, code: actOn(ev.container, '', scroll(ev)) };
    const { target } = ev as ClickEvent;
    return {
      what: `click ${target.selector}`,
      code: actOn(target, begin, el => `${el}.click()`),
      ...(hoverFirst?.has(id) ? { hover: `async () => ${locate(target)}` } : {}),
    };
  };

  items.forEach((item, turn) => {
    const gap = item.waitMs + Math.min(item.skippedMs, MAX_TIMER_MS);
    longest = Math.max(longest, gap);
    total += gap;
    if ('response' in item) {
      const { response } = item;
      longest = Math.max(longest, response.durationMs);
      if (firstStep && item.t > firstStep.t && response.startedAt < firstStep.t) racesWithLoad = true;
      const before = actions.find(action => isSentBefore(response, action));
      responses.push({
        seq: response.seq,
        line:
          `    { request: ${quoted(response.key)}, after: ${response.after}, ` +
          `${before && before.turn < turn ? `before: ${before.turn}, ` : ''}ms: ${integer(response.durationMs)}, turn: ${turn} },`,
      });
    } else {
      const previous = items[turn - 1];
      const { what, code, hover } = run(item, Boolean(previous && 'step' in previous && previous.step.kind === 'input'));
      const pointer = hover === undefined ? '' : `, ${hover}`;
      steps.push(`  await step(${turn}, ${quoted(what)}, ${integer(item.waitMs)}, ${code}${pointer});`);
    }
  });
  responses.sort((a, b) => a.seq - b.seq);

  return [
    `  test.setTimeout(${integer(total) + 60_000});`,
    ``,
    `  // Clicks and fetch responses take turns in the recorded order and with the recorded delays.`,
    `  let turn = 0;`,
    `  // How many clicks, inputs and moves have begun.`,
    `  let action = 0;`,
    `  const waitForTurn = (n, what) =>`,
    `    expect`,
    `      .poll(() => (responses.some(r => r.before <= n) ? 'a request that comes first' : turn), {`,
    `        message: \`turn of: \${what}\`,`,
    `        intervals: [10],`,
    `        timeout: ${integer(longest) + 10_000},`,
    `      })`,
    `      .toBe(n);`,
    `  const step = async (n, what, delayMs, run, hoverFirst) => {`,
    ...(hoverFirst?.size
      ? [
          `    // On its way to a click, the pointer may make the page send a request.`,
          `    if (hoverFirst) void hoverFirst().then(target => target.hover({ timeout: 5000 })).catch(() => {});`,
        ]
      : []),
    `    await waitForTurn(n, what);`,
    `    await page.waitForTimeout(delayMs);`,
    `    await run();`,
    `    turn++;`,
    `  };`,
    ...(items.some(item => 'step' in item && item.step.kind === 'input') ? TYPE_HELPER : []),
    ...(moves.length
      ? [
          `  // Back and forward moves, by the page itself after a click or a response, or else by the test.`,
          `  const moves = [${moves.join(', ')}];`,
          `  await page.exposeFunction('axtapeMoved', () => {`,
          `    if (moves.includes(action + 1)) action++;`,
          `  });`,
          `  await page.addInitScript(() => {`,
          `    if (self === top) addEventListener('popstate', () => window.axtapeMoved(), true);`,
          `  });`,
          `  const move = async (n, place, url, patience) => {`,
          `    const wait = timeout => expect.poll(() => action >= n, { intervals: [10], timeout }).toBe(true);`,
          `    const hasMoved = await wait(patience).then(() => true, () => false);`,
          `    if (hasMoved) return;`,
          `    const entry = await page.evaluate(${source(findEntry, '    ')}, place);`,
          `    if (entry) {`,
          `      await page.evaluate(${source(goToEntry, '      ')}, entry.key);`,
          `      await wait(5000);`,
          `    } else {`,
          `      action = n;`,
          `      await page.goto(url);`,
          `    }`,
          `  };`,
        ]
      : []),
    `  // \`after\`: the action that comes before the request, \`before\`: the turn that has to wait for it.`,
    `  const responses = [`,
    ...responses.map(r => r.line),
    `  ];`,
    `  await page.route('**/*', async route => {`,
    `    const request = route.request();`,
    `    const key = \`\${request.method()} \${new URL(request.url()).pathname}\`;`,
    `    const isPageFetch = request.resourceType() === 'fetch' && request.frame() === page.mainFrame();`,
    `    const index = responses.findIndex(r => isPageFetch && r.request === key && r.after <= action);`,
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
  return renderTest(tape, targetUrl, options);
}

export function renderTest(
  tape: AxTapeV1,
  targetUrl?: string,
  options: GenerateTestOptions & ReplayFindings = {},
): string {
  const url = resolveStartUrl(tape, targetUrl);
  const width = integer(tape.env.viewport.width, 1280);
  const height = integer(tape.env.viewport.height, 720);
  const items = buildTimeline(tape, options.ignoreRequests, item =>
    'response' in item
      ? item.response.required && !options.omit?.has(item.response.id)
      : item.step.kind !== 'viewport',
  );
  const steps = items.filter((item): item is StepItem => 'step' in item);
  const isTimed = steps.length < items.length || steps.some(({ step }) => step.kind === 'nav');

  const occluded = new Map(
    tape.anomalies.flatMap(({ code, target }) =>
      code === 'CLICK_OCCLUDED' && target?.selector ? [[locate(target), target] as const] : [],
    ),
  );
  const usesFind = [
    ...steps.map(({ step }) => ('target' in step ? step.target : 'container' in step ? step.container : undefined)),
    ...occluded.values(),
  ].some(target => target && !isUnique(target.selector));

  const lines: string[] = [
    `// @ts-nocheck: generated code, a part of which runs in the page`,
    `import { test, expect } from '@playwright/test';`,
    ``,
    `// Auto-generated from axtape@1 flight tape: ${inComment(tape.id)}`,
    `// Recorded environment: ${inComment(tape.env.userAgentFamily)} (${width}x${height})`,
    `test(${quoted(`regression: ${tape.note || tape.id}`)}, async ({ page }) => {`,
    `  const consoleErrors = [];`,
    `  page.on('pageerror', err => consoleErrors.push(err.message));`,
    `  await page.setViewportSize({ width: ${width}, height: ${height} });`,
    ...(usesFind ? FIND_HELPER : []),
    ...(isTimed
      ? timedSteps(tape, items, url, options.hoverFirst)
      : [
          ...(steps.some(({ step }) => step.kind === 'input') ? TYPE_HELPER : []),
          `  await page.goto(${quoted(url)}, { waitUntil: 'networkidle' });`,
          ...plainSteps(steps),
        ]),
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
  for (const target of occluded.keys()) {
    lines.push(`  await ${target}.click({ trial: true });`);
  }
  lines.push(`  expect(consoleErrors).toEqual([]);`);
  if (isTimed) lines.push(`  await page.unrouteAll({ behavior: 'ignoreErrors' });`);
  lines.push(`});`, ``);
  return lines.join('\n');
}
