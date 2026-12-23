import { readFileSync } from 'node:fs';
import path from 'node:path';
import { brotliCompressSync, constants } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { LiveObserver } from '../../dist/core/index.js';
import { createFlightRecorder } from '../../dist/recorder/index.js';
import type { AxTapeV1 } from '../../dist/core/index.js';

/** A window whose only event source is `popstate`, so every `go()` records one `nav` event. */
function fakePage(href: string) {
  const listeners = new Map<string, () => void>();
  const location = { href };
  const doc = {
    addEventListener() {},
    removeEventListener() {},
    activeElement: null,
    documentElement: { scrollWidth: 390, clientWidth: 390 },
    querySelectorAll: () => [],
  } as unknown as Document;
  const win = {
    innerWidth: 390,
    innerHeight: 844,
    devicePixelRatio: 2,
    location,
    navigator: { userAgent: 'Chrome/132.0' },
    addEventListener: (type: string, fn: () => void) => listeners.set(type, fn),
    removeEventListener: (type: string) => listeners.delete(type),
    fetch: () => Promise.resolve({ ok: true, status: 200 } as Response),
  } as unknown as Window;
  return {
    win,
    doc,
    /** Move without recording anything, as `history.pushState` does. */
    push(next: string) {
      location.href = next;
    },
    go(next: string) {
      location.href = next;
      listeners.get('popstate')?.();
    },
  };
}

type Page = ReturnType<typeof fakePage>;

const SOURCES = [
  {
    name: 'createFlightRecorder',
    create(page: Page, maxEvents?: number) {
      const rec = createFlightRecorder({ maxEvents });
      return {
        start: () => rec.start(page.win, page.doc),
        stop: () => rec.stop(),
        tape: () => rec.exportTape(undefined, page.win, page.doc) as AxTapeV1,
      };
    },
  },
  {
    name: 'LiveObserver',
    create(page: Page, maxEvents?: number) {
      const obs = new LiveObserver({ maxEvents });
      return {
        start: () => obs.start(page.win, page.doc),
        stop: () => obs.stop(),
        tape: () => obs.exportTape(undefined, page.win, page.doc),
      };
    },
  },
];

describe.each(SOURCES)('Phase 17: tape origin in $name', ({ create }) => {
  it('exports the URL where recording started, not the URL at export time', () => {
    const page = fakePage('https://shop.example.com/');
    const src = create(page);
    src.start();
    page.push('https://shop.example.com/detail');
    const tape = src.tape();
    src.stop();
    expect(tape.startUrl).toBe('https://shop.example.com/');
    expect(tape.env.url).toBe('https://shop.example.com/detail');
    expect(tape).not.toHaveProperty('droppedEvents');
  });

  it('redacts query values and the hash of the start URL', () => {
    const page = fakePage('https://shop.example.com/pay?token=sk_secret_999&uid=42#access_token=abc');
    const src = create(page);
    src.start();
    page.push('https://shop.example.com/done');
    const json = JSON.stringify(src.tape());
    src.stop();
    expect(JSON.parse(json).startUrl).toBe(
      'https://shop.example.com/pay?token=[REDACTED]&uid=[REDACTED]',
    );
    expect(json).not.toContain('sk_secret_999');
    expect(json).not.toContain('access_token=abc');
  });

  it('moves the start to the oldest event it still holds and counts the dropped ones', () => {
    const page = fakePage('https://shop.example.com/');
    const src = create(page, 2);
    src.start();
    page.go('https://shop.example.com/a');
    page.go('https://shop.example.com/b');
    expect(src.tape().startUrl).toBe('https://shop.example.com/');
    page.go('https://shop.example.com/c');
    page.go('https://shop.example.com/d?q=secret');
    page.go('https://shop.example.com/e');
    const tape = src.tape();
    src.stop();
    expect(tape.events).toHaveLength(2);
    expect(tape.droppedEvents).toBe(3);
    expect(tape.startUrl).toBe('https://shop.example.com/d?q=[REDACTED]');
  });

  it('exports the wall-clock time that every event offset counts from', async () => {
    const page = fakePage('https://shop.example.com/');
    const before = Date.now();
    const src = create(page);
    src.start();
    await new Promise(r => setTimeout(r, 30));
    const pressed = Date.now();
    page.go('https://shop.example.com/a');
    const tape = src.tape();
    src.stop();
    const startedAt = Date.parse(tape.startedAt!);
    expect(new Date(startedAt).toISOString()).toBe(tape.startedAt);
    expect(startedAt).toBeGreaterThanOrEqual(before);
    expect(Math.abs(startedAt + tape.events[0]!.t - pressed)).toBeLessThanOrEqual(5);
  });

  it('numbers requests in the order they were sent, not answered', async () => {
    const page = fakePage('https://shop.example.com/');
    const answer = new Map<string, (res: Response) => void>();
    page.win.fetch = input => new Promise(resolve => answer.set(String(input), resolve));
    const src = create(page);
    src.start();
    const calls = ['/a', '/b', '/c'].map(path => page.win.fetch(path));
    for (const path of ['/c', '/a', '/b']) answer.get(path)!({ ok: true, status: 200 } as Response);
    await Promise.all(calls);
    const tape = src.tape();
    src.stop();
    expect(tape.events.map(e => (e.kind === 'network' ? [e.path, e.seq] : e.kind))).toEqual([
      ['/c', 2],
      ['/a', 0],
      ['/b', 1],
    ]);
  });

  it('keeps the first start URL when recording is paused and resumed', () => {
    const page = fakePage('https://shop.example.com/');
    const src = create(page);
    src.start();
    page.go('https://shop.example.com/a');
    src.stop();
    page.push('https://shop.example.com/b');
    src.start();
    const tape = src.tape();
    src.stop();
    expect(tape.events).toHaveLength(1);
    expect(tape.startUrl).toBe('https://shop.example.com/');
  });
});

describe('Phase 17: flight recorder specifics', () => {
  it('starts over from the current page after clear()', () => {
    const page = fakePage('https://shop.example.com/');
    const rec = createFlightRecorder({ maxEvents: 1, captureFetch: false });
    rec.start(page.win, page.doc);
    page.go('https://shop.example.com/a');
    page.go('https://shop.example.com/b');
    page.push('https://shop.example.com/c');
    rec.clear();
    page.push('https://shop.example.com/d');
    const tape = rec.exportTape(undefined, page.win, page.doc);
    rec.stop();
    expect(tape.events).toEqual([]);
    expect(tape.startUrl).toBe('https://shop.example.com/c');
    // A replay from this page lacks what the events before did.
    expect(tape.droppedEvents).toBe(2);
  });

  it('falls back to the current URL when nothing was recorded yet', () => {
    const page = fakePage('https://shop.example.com/early');
    const rec = createFlightRecorder({ captureFetch: false });
    expect(rec.exportTape(undefined, page.win, page.doc).startUrl).toBe(
      'https://shop.example.com/early',
    );
  });

  it('stays within the 2,560 B Brotli gate', () => {
    const code = readFileSync(path.resolve(process.cwd(), 'dist/recorder/recorder.min.js'));
    const size = brotliCompressSync(code, {
      params: { [constants.BROTLI_PARAM_QUALITY]: 11 },
    }).byteLength;
    expect(size).toBeLessThanOrEqual(2560);
  });
});
