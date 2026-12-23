import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { transformSync } from 'esbuild';
import { describe, expect, it } from 'vitest';
import { generatePlaywrightTest } from '../../dist/repro/index.js';
import {
  MAX_IDLE_MS,
  buildTimeline,
  parseExpectation,
  resolveDestination,
  resolveStartUrl,
} from '../../dist/repro/timeline.js';
import type { AxTapeEvent, AxTapeV1 } from '../../dist/core/index.js';

const click = (t: number, selector: string): AxTapeEvent => ({
  t,
  kind: 'click',
  target: { selector, tag: 'button' },
  point: { x: 1, y: 1 },
});
const net = (t: number, durationMs: number, path = '/api/search', status = 200): AxTapeEvent => ({
  t,
  kind: 'network',
  method: 'GET',
  path,
  status,
  durationMs,
  ok: status === 200,
});
const tapeOf = (events: AxTapeEvent[], extra: Partial<AxTapeV1> = {}): AxTapeV1 => ({
  schema: 'axtape@1',
  id: 'bt_race',
  createdAt: '2026-12-23T00:00:00.000Z',
  source: 'prod-recorder',
  startUrl: 'https://shop.example.com/',
  env: {
    url: 'https://shop.example.com/',
    userAgentFamily: 'Chrome 132',
    viewport: { width: 1280, height: 720, dpr: 1 },
  },
  events,
  anomalies: [],
  ...extra,
});
const brief = (tape: AxTapeV1, ignore?: string[]) =>
  buildTimeline(tape, ignore).map(item => [
    'step' in item ? (item.step.kind === 'click' ? item.step.target.selector : item.step.kind) : item.response.key,
    item.waitMs,
  ]);

describe('Phase 18: replay timeline', () => {
  it('lets clicks and responses take turns with the recorded intervals', () => {
    const tape = tapeOf([click(1000, '#a'), click(1080, '#b'), net(1140, 60), net(1600, 600)]);
    expect(brief(tape)).toEqual([
      ['#a', 0],
      ['#b', 80],
      ['GET /api/search', 60],
      ['GET /api/search', 460],
    ]);
  });

  it('shortens idle time only, and says how much it cut', () => {
    const tape = tapeOf([click(0, '#a'), click(30_000, '#b'), net(35_000, 5_000), click(45_000, '#c')]);
    const items = buildTimeline(tape);
    expect(items.map(i => i.waitMs)).toEqual([0, MAX_IDLE_MS, 5_000, MAX_IDLE_MS]);
    expect(items.map(i => i.skippedMs)).toEqual([0, 29_000, 0, 9_000]);
  });

  it('counts overlapping requests once when it measures idle time', () => {
    const tape = tapeOf([click(0, '#a'), click(10_000, '#b'), net(10_100, 6_000), net(10_200, 7_000)]);
    // In flight from 3,200 to 10,000, so 3,200 ms are idle.
    expect(buildTimeline(tape)[1]).toMatchObject({ waitMs: 6_800 + MAX_IDLE_MS, skippedMs: 2_200 });
  });

  it('leaves out errors and ignored requests', () => {
    const tape = tapeOf([
      click(0, '#a'),
      net(50, 40, '/collect'),
      net(60, 40, '/metrics/web/v1'),
      { t: 70, kind: 'error', message: 'x' },
      net(90, 80),
    ]);
    expect(brief(tape, ['/collect', '/metrics/*'])).toEqual([
      ['#a', 0],
      ['GET /api/search', 90],
    ]);
    expect(brief(tape, ['/coll'])).toHaveLength(4);
  });

  it('does not require a request that a dropped event may have sent', () => {
    const events = [click(1000, '#b'), net(1100, 500), net(1200, 100)];
    const required = (tape: AxTapeV1) =>
      buildTimeline(tape).flatMap(i => ('response' in i ? [i.response.required] : []));
    expect(required(tapeOf(events))).toEqual([true, true]);
    expect(required(tapeOf(events, { droppedEvents: 4 }))).toEqual([false, true]);
    // Before 0.4 a tape did not say so. A buffer of 60 or 80 events that is full gives it away.
    const full = [net(1100, 500), ...Array.from({ length: 59 }, (_, i) => click(1200 + i, '#b'))];
    expect(required(tapeOf([click(1000, '#b'), ...full]))).toEqual([true]);
    expect(required(tapeOf([click(1000, '#b'), ...full.slice(0, 59)]))).toEqual([false]);
    expect(required(tapeOf([click(1000, '#b'), ...full.slice(0, 59)], { startedAt: '2026-12-23T00:00:00.000Z' }))).toEqual([true]);
  });

  it('knows after which action of the user a request was sent', () => {
    const input = (t: number, selector: string): AxTapeEvent => ({ t, kind: 'input', target: { selector, tag: 'input' }, length: 1, redacted: true });
    const tape = tapeOf([
      net(90, 90, '/load'),
      click(100, '#q'),
      input(200, '#q'), // Part of the click: a checkbox does both at once.
      input(300, '#q'),
      { t: 400, kind: 'scroll', container: { selector: 'html', tag: 'html' }, scrollTop: 9, scrollHeight: 900 },
      { t: 500, kind: 'nav', to: '/' },
      net(600, 501, '/clicked'), // 1 ms early because of rounding
      net(601, 351, '/typed'),
      net(602, 102, '/moved'),
    ]);
    const items = buildTimeline(tape);
    expect(items.flatMap(i => ('step' in i ? [i.action] : []))).toEqual([1, undefined, 2, undefined, 3]);
    expect(Object.fromEntries(items.flatMap(i => ('response' in i ? [[i.response.key, i.response.after]] : [])))).toEqual({
      'GET /load': 0,
      'GET /clicked': 1,
      'GET /typed': 1,
      'GET /moved': 3,
    });
  });

  it('leaves out the click that a label makes, but no click of the user', () => {
    const on = (t: number, selector: string, tag: string): AxTapeEvent => ({ t, kind: 'click', target: { selector, tag }, point: { x: 1, y: 1 } });
    const selectors = (events: AxTapeEvent[]) =>
      buildTimeline(tapeOf(events)).map(i => ('step' in i && i.step.kind === 'click' ? i.step.target.selector : ''));
    expect(selectors([on(0, 'label.terms', 'label'), on(1, '#terms', 'input')])).toEqual(['label.terms']);
    // Clicks that a busy page handled one right after the other.
    expect(selectors([on(0, '#a', 'button'), on(1, '#b', 'button')])).toEqual(['#a', '#b']);
    expect(selectors([on(0, '#a', 'input'), on(0, '#a', 'input')])).toEqual(['#a', '#a']);
    expect(selectors([on(0, 'label.terms', 'label'), on(90, '#terms', 'input')])).toEqual(['label.terms', '#terms']);
  });

  it('leaves out what never reached the network', () => {
    expect(brief(tapeOf([click(0, '#a'), net(5, 1, 'text/plain,x'), net(6, 1, 'https://a.b/uuid')]))).toEqual([['#a', 0]]);
  });
});

describe('Phase 18: start URL', () => {
  const tape = tapeOf([], {
    startUrl: 'https://shop.example.com/list?tab=[REDACTED]&q=[REDACTED]',
    env: { ...tapeOf([]).env, url: 'https://shop.example.com/detail?id=[REDACTED]' },
  });

  it('moves the recorded page to the given origin', () => {
    expect(resolveStartUrl(tape, 'http://127.0.0.1:5173')).toBe('http://127.0.0.1:5173/list');
    expect(resolveStartUrl(tape, 'http://127.0.0.1:5173/')).toBe('http://127.0.0.1:5173/list');
  });

  it('uses a URL with its own path or query as is', () => {
    expect(resolveStartUrl(tape, 'http://127.0.0.1:5173/list?tab=2')).toBe('http://127.0.0.1:5173/list?tab=2');
    expect(resolveStartUrl(tape, 'http://127.0.0.1:5173/?mode=fixed')).toBe('http://127.0.0.1:5173/?mode=fixed');
    expect(resolveStartUrl(tape, 'http://127.0.0.1:5173/#/list')).toBe('http://127.0.0.1:5173/#/list');
  });

  it('starts at startUrl without the redacted query, and at env.url in an older tape', () => {
    expect(resolveStartUrl(tape)).toBe('https://shop.example.com/list');
    expect(resolveStartUrl({ ...tape, startUrl: undefined })).toBe('https://shop.example.com/detail');
    expect(resolveStartUrl({ ...tape, startUrl: 'http://localhost/a?x=1&y=[REDACTED]' })).toBe('http://localhost/a?x=1');
  });

  it('replays a page of an app without a web origin on a given server only', () => {
    const inApp = (startUrl: string) => ({ ...tape, startUrl });
    expect(() => resolveStartUrl(inApp('null/detail'))).toThrow(/without a web origin.*--url/);
    expect(resolveStartUrl(inApp('null/detail'), 'http://127.0.0.1:5173')).toBe('http://127.0.0.1:5173/detail');
    expect(resolveStartUrl(inApp('null/app/www/index.html#/a'), 'http://127.0.0.1:5173')).toBe('http://127.0.0.1:5173/#/a');
    expect(resolveStartUrl(inApp('https://a.b/list.html'), 'http://127.0.0.1:5173')).toBe('http://127.0.0.1:5173/list.html');
  });

  it('finds the local page of a recorded move', () => {
    const move = (to: string, start = 'http://127.0.0.1:5173/list') => resolveDestination(tape, start, to);
    expect(move('https://shop.example.com/detail?id=[REDACTED]&a=[REDACTED]#/x')).toEqual({
      place: ['/detail', '#/x', 'id&a'],
      url: 'http://127.0.0.1:5173/detail#/x',
    });
    expect(move('/detail').place).toEqual(['/detail', '', '']);
    expect(move('null/detail').url).toBe('http://127.0.0.1:5173/detail');
    // The replay runs the recorded start page somewhere else.
    expect(move('https://shop.example.com/list', 'http://127.0.0.1:5173/demo?x=1').url).toBe('http://127.0.0.1:5173/demo');
  });
});

describe('Phase 18: --expect', () => {
  it.each([
    ['#out=b', '#out', 'b'],
    ['#out=a=b', '#out', 'a=b'],
    ['[data-testid="out"]=b', '[data-testid="out"]', 'b'],
    ['[title="a]=b"] p = 3  items ', '[title="a]=b"] p', '3 items'],
    ["p:has-text('x=y')=ok", "p:has-text('x=y')", 'ok'],
    ['#error=', '#error', ''],
  ])('parses %s', (input, selector, text) => {
    expect(parseExpectation(input)).toEqual({ selector, text });
  });

  it.each(['#out', '=b', '', '[data-x=1]'])('rejects %j', input => {
    expect(() => parseExpectation(input)).toThrow(/Invalid expectation/);
  });
});

describe('Phase 18: exported Playwright test', () => {
  const race = tapeOf([click(1000, '#a'), click(1080, '#b'), net(1140, 60), net(1600, 600), net(1700, 5, '/collect')]);

  it('contains the recorded latencies in the order of the requests, the turns and the expectation', () => {
    const spec = generatePlaywrightTest(race, 'http://127.0.0.1:5173', {
      expect: { selector: '#out', text: "b's" },
      ignoreRequests: ['/collect'],
    });
    expect(spec).toContain(
      "    { request: 'GET /api/search', after: 1, ms: 600, turn: 3 },\n" +
        "    { request: 'GET /api/search', after: 2, ms: 60, turn: 2 },\n  ];",
    );
    expect(spec).toContain("await step(1, 'click #b', 80, () => { action = 2; return page.locator('#b').first().click(); });");
    expect(spec).toContain("await waitForTurn(4, 'the end of the tape');");
    expect(spec).toContain("await expect(page.locator('#out').first()).toHaveText('b\\'s');");
    expect(spec).toContain("page.goto('http://127.0.0.1:5173/', { waitUntil: 'networkidle' })");
    expect(spec).not.toContain('/collect');
    expect(() => transformSync(spec, { loader: 'ts' })).not.toThrow();
  });

  it('does not wait for the network to go idle when the first click came before a response', () => {
    const tape = tapeOf([net(100, 90), click(500, '#a'), net(900, 800)]);
    expect(generatePlaywrightTest(tape)).toContain("{ waitUntil: 'load' }");
  });

  it('stays a plain list of steps when no response is on the tape', () => {
    const spec = generatePlaywrightTest(tapeOf([click(0, '#a')]));
    expect(spec).toContain('await target_0.click();');
    expect(spec).not.toContain('page.route');
  });

  it('never turns a value from the tape into code', () => {
    const evil = "');process.exit(9);//\n;process.exit(9)\u2028process.exit(9);`${process.exit(9)}\\";
    const number = '0);process.exit(9);(' as unknown as number;
    const events: AxTapeEvent[] = [
      click(0, evil),
      { t: 1, kind: 'input', target: { selector: evil, tag: evil }, length: number, redacted: true },
      { t: 2, kind: 'scroll', container: { selector: evil, tag: 'div' }, scrollTop: number, scrollHeight: number },
      { t: 3, kind: 'nav', to: `/${evil}` },
    ];
    const extra: Partial<AxTapeV1> = {
      id: evil,
      note: evil,
      env: { url: 'http://localhost/', userAgentFamily: evil, viewport: { width: number, height: number, dpr: 1 } },
      anomalies: [{ code: 'CLICK_OCCLUDED', severity: 'error', target: { selector: evil, tag: 'a' }, detail: evil }],
    };
    for (const list of [events, [...events, { ...net(9, 5, evil), method: evil } as AxTapeEvent]]) {
      const spec = generatePlaywrightTest(tapeOf(list, extra), undefined, {
        expect: { selector: evil, text: evil },
      });
      const { code } = transformSync(spec, { loader: 'ts', minify: true });
      // Outside of string literals nothing of the tape is left.
      const literals = /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g;
      expect(code).toContain('process.exit(9)');
      expect(code.replace(literals, '""')).not.toContain('process.exit');
    }
  });
});

describe('Phase 18: CLI', () => {
  it('rejects a malformed --expect with a usable hint', async () => {
    const cli = path.resolve('dist/cli/cli.js');
    const err = await promisify(execFile)(process.execPath, [cli, 'repro', 'tape.json', '--expect', '#out', '--json']).then(
      () => undefined,
      (e: { stdout: string }) => JSON.parse(e.stdout) as { error: { code: string; message: string; suggested_action: string } },
    );
    expect(err?.error.code).toBe('INVALID_INPUT');
    expect(err?.error.message).toContain('Invalid expectation "#out"');
    expect(err?.error.suggested_action).toContain("--expect '<selector>=<text>'");
  });
});
