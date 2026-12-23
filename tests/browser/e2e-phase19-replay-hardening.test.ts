import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, type TestContext } from 'vitest';
import { chromium, type Browser, type Page } from 'playwright-core';
import { replayTape } from '../../dist/repro/index.js';
import type { AxTapeV1 } from '../../dist/core/index.js';
import { resolveChromeExecutable } from './chrome-path.js';

type Api = (url: URL, res: ServerResponse, req: IncomingMessage) => void;

interface App {
  url: string;
  api: Api;
  body: string;
  /** Paths of the API calls that reached the server. */
  calls: string[];
}

const after = (ms: number, fn: () => void) => void setTimeout(fn, ms);

// Every test has its own server, page and tape, so they can run side by side.
describe.concurrent('Phase 19 E2E: replay hardening', { timeout: 60_000 }, () => {
  let browser: Browser;
  let recorder: Buffer;

  beforeAll(async () => {
    recorder = await readFile(path.resolve(process.cwd(), 'dist/recorder/recorder.min.js'));
    browser = await chromium.launch({
      executablePath: resolveChromeExecutable(),
      headless: true,
      args: ['--no-sandbox', '--disable-gpu'],
    });
  });
  afterAll(() => browser?.close());

  /** `script` runs after the recorder started, with `out`, `on(id, fn)` and `show(text)` in scope. */
  async function open(
    { onTestFinished }: TestContext,
    { html = '', script, api, options = '{}' }: { html?: string; script: string; api: Api; options?: string },
  ): Promise<App> {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname === '/recorder.js') {
        res.setHeader('Content-Type', 'text/javascript');
        res.end(recorder);
      } else if (url.pathname.startsWith('/api/')) {
        app.calls.push(url.pathname + url.search);
        app.api(url, res, req);
      } else {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(url.pathname === '/frame' ? `<script>fetch('/api/x?q=frame')</script>` : app.body);
      }
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
    onTestFinished(
      () =>
        new Promise<void>(resolve => {
          server.close(() => resolve());
          server.closeAllConnections();
        }),
    );
    const app: App = {
      url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
      api,
      calls: [],
      body: `<!doctype html><button id="go">go</button><button id="other">other</button>${html}<p id="out"></p>
<script type="module">
  import { createFlightRecorder } from '/recorder.js';
  window.__rec = createFlightRecorder(${options});
  __rec.start();
  const out = document.getElementById('out');
  const show = text => { out.textContent += text; };
  const on = (id, fn) => { document.getElementById(id).onclick = fn; };
  ${script}
</script>`,
    };
    return app;
  }

  async function record(app: App, drive: (page: Page) => Promise<unknown>) {
    const page = await browser.newPage();
    await page.goto(app.url);
    await page.waitForFunction(() => '__rec' in window);
    await drive(page);
    const shown = (await page.textContent('#out')) ?? '';
    const tape = await page.evaluate(() =>
      (window as unknown as { __rec: { exportTape: () => AxTapeV1 } }).__rec.exportTape(),
    );
    await page.close();
    const calls = app.calls;
    app.calls = [];
    return { tape, shown, calls };
  }

  const shownIn = async (app: App, tape: AxTapeV1) => {
    const result = await replayTape(tape, { url: app.url, expect: { selector: '#out', text: '?' } });
    return `${result.status} ${result.expectation?.actual}`;
  };

  it('keeps apart concurrent requests to one path', async ctx => {
    const app = await open(ctx, {
      script: `on('go', () => { for (const q of 'abc') fetch('/api/x?q=' + q).then(r => r.text()).then(show); });`,
      api: (url, res) => after({ a: 400, b: 250, c: 100 }[url.searchParams.get('q')!]!, () => res.end(url.searchParams.get('q'))),
    });
    const { tape, shown } = await record(app, async page => {
      await page.click('#go');
      await page.waitForTimeout(600);
    });
    expect(shown).toBe('cba');
    app.api = (url, res) => void res.end(url.searchParams.get('q'));
    expect(await shownIn(app, tape)).toBe('REPRODUCED cba');
  });

  it('streams a held response instead of buffering it, even one that never ends', async ctx => {
    const app = await open(ctx, {
      script: `on('go', async () => {
        const reader = (await fetch('/api/x')).body.getReader();
        for (;;) { const { value, done } = await reader.read(); if (done) return; show(new TextDecoder().decode(value)); }
      });
      on('other', () => show('|'));`,
      api: (_url, res) => {
        res.write('1');
        after(150, () => res.write('2'));
      },
    });
    const { tape, shown } = await record(app, async page => {
      await page.click('#go');
      await page.waitForTimeout(400);
      await page.click('#other');
    });
    expect(shown).toBe('12|');
    expect(await shownIn(app, tape)).toBe('REPRODUCED 12|');
  });

  it('follows redirects as one request', async ctx => {
    const app = await open(ctx, {
      script: `on('go', () => { for (const path of ['old', 'y']) fetch('/api/' + path).then(r => r.text()).then(show); });`,
      api: (url, res) => {
        if (url.pathname === '/api/old') res.writeHead(302, { Location: '/api/new' }).end();
        else after(url.pathname === '/api/y' ? 300 : 150, () => res.end(url.pathname.slice(5)));
      },
    });
    const { tape, shown, calls } = await record(app, async page => {
      await page.click('#go');
      await page.waitForTimeout(500);
    });
    expect(shown).toBe('newy');
    expect(calls).toHaveLength(3);
    // Locally the target of the redirect is the slowest of all.
    app.api = (url, res) => {
      if (url.pathname === '/api/old') res.writeHead(302, { Location: '/api/new' }).end();
      else after(url.pathname === '/api/y' ? 0 : 900, () => res.end(url.pathname.slice(5)));
    };
    expect(await shownIn(app, tape)).toBe('REPRODUCED newy');
  });

  it('holds requests to another origin that need a preflight', async ctx => {
    const cors = (res: ServerResponse) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Headers', '*');
    };
    let delay = 250;
    const other = await open(ctx, {
      script: '',
      api: (_url, res, req) => {
        cors(res);
        if (req.method === 'OPTIONS') res.writeHead(204).end();
        else after(delay, () => res.end('cors'));
      },
    });
    const app = await open(ctx, {
      script: `on('go', () => fetch('${other.url}/api/x', { method: 'POST', headers: { 'X-A': '1' }, body: '{}' })
        .then(r => r.text()).then(show)); on('other', () => show('|'));`,
      api: (_url, res) => void res.end(),
    });
    const { tape, shown } = await record(app, async page => {
      await page.click('#go');
      await page.click('#other');
      await page.waitForTimeout(500);
    });
    expect(shown).toBe('|cors');
    delay = 0;
    expect(await shownIn(app, tape)).toBe('REPRODUCED |cors');
  });

  it('replays a click made while the page was still loading its data', async ctx => {
    const app = await open(ctx, {
      script: `fetch('/api/x').then(r => r.text()).then(show); on('go', () => show('|'));`,
      api: (_url, res) => after(500, () => res.end('data')),
    });
    const { tape, shown } = await record(app, async page => {
      await page.click('#go');
      await page.waitForTimeout(700);
    });
    expect(shown).toBe('|data');
    app.api = (_url, res) => void res.end('data');
    expect(await shownIn(app, tape)).toBe('REPRODUCED |data');
  });

  it('types with the recorded rhythm, so a debounce fires as often as it did', async ctx => {
    const app = await open(ctx, {
      html: '<input id="q">',
      script: `let timer; document.getElementById('q').oninput = e => {
        clearTimeout(timer);
        timer = setTimeout(() => fetch('/api/x?q=' + e.target.value).then(r => r.text()).then(show), 300);
      };`,
      api: (url, res) => void res.end(`${url.searchParams.get('q')!.length};`),
    });
    const { tape, shown } = await record(app, async page => {
      await page.locator('#q').pressSequentially('abc', { delay: 60 });
      await page.waitForTimeout(600);
      await page.locator('#q').pressSequentially('d');
      await page.waitForTimeout(600);
    });
    expect(shown).toBe('3;4;');
    expect(await shownIn(app, tape)).toBe('REPRODUCED 3;4;');
    expect(app.calls).toHaveLength(2);
  });

  it('waits for a request that a timer sends during shortened idle time', async ctx => {
    const app = await open(ctx, {
      script: `on('go', () => show('|')); setTimeout(() => fetch('/api/x').then(r => r.text()).then(show), 3000);`,
      api: (_url, res) => void res.end('late'),
    });
    const { tape, shown } = await record(app, async page => {
      await page.click('#go');
      await page.waitForTimeout(3200);
      await page.click('#go');
    });
    expect(shown).toBe('|late|');
    expect(await shownIn(app, tape)).toBe('REPRODUCED |late|');
  });

  it('does not judge a tape by a request that the app aborted', async ctx => {
    const app = await open(ctx, {
      script: `let c; on('go', () => { c = new AbortController(); fetch('/api/x', { signal: c.signal }).catch(() => show('aborted')); });
        on('other', () => c.abort());`,
      api: (_url, res) => after(800, () => res.end('x')),
    });
    const { tape, shown } = await record(app, async page => {
      await page.click('#go');
      await page.waitForTimeout(100);
      await page.click('#other');
    });
    expect(shown).toBe('aborted');
    expect(tape.anomalies.map(a => a.code)).toEqual(['HTTP_ERROR']);
    app.api = (_url, res) => void res.end('x');
    const result = await replayTape(tape, { url: app.url });
    expect(result).toMatchObject({ status: 'REPLAYED', recordedAnomalyCodes: [], requests: { replayed: 1 } });
    expect(await shownIn(app, tape)).toBe('REPRODUCED aborted');
  });

  it('hands over a connection that the local server drops', async ctx => {
    const app = await open(ctx, {
      script: `on('go', () => fetch('/api/x').then(r => r.text()).then(show, () => show('failed')));`,
      api: (_url, res) => void res.end('ok'),
    });
    const { tape } = await record(app, async page => {
      await page.click('#go');
      await page.waitForTimeout(100);
    });
    app.api = (_url, _res, req) => void req.socket.destroy();
    expect(await shownIn(app, tape)).toBe('REPRODUCED failed');
  });

  it('does not mistake a request of an iframe for one of the page', async ctx => {
    const app = await open(ctx, {
      html: '<iframe src="/frame"></iframe>',
      script: `on('go', () => fetch('/api/x?q=page').then(r => r.text()).then(show)); on('other', () => show('|'));`,
      api: (url, res) => after(url.searchParams.get('q') === 'page' ? 200 : 0, () => res.end('page')),
    });
    const { tape } = await record(app, async page => {
      await page.click('#go');
      await page.click('#other');
      await page.waitForTimeout(400);
    });
    app.api = (_url, res) => void res.end('page');
    expect(await shownIn(app, tape)).toBe('REPRODUCED |page');
  });

  it('starts in the middle when the ring buffer dropped the first events', async ctx => {
    const app = await open(ctx, {
      options: '{ maxEvents: 3 }',
      script: `on('go', () => fetch('/api/x').then(r => r.text()).then(show)); on('other', () => show('|'));`,
      api: (_url, res) => after(200, () => res.end('x')),
    });
    const { tape } = await record(app, async page => {
      await page.click('#go');
      await page.waitForTimeout(100);
      await page.click('#other');
      await page.waitForTimeout(300);
      await page.click('#other');
    });
    expect(tape.droppedEvents).toBe(1);
    expect(tape.events.map(e => e.kind)).toEqual(['click', 'network', 'click']);
    // The click that sent the request is gone, so the request cannot be asked for.
    expect(await shownIn(app, tape)).toBe('REPRODUCED ||');
  });

  it('does not click before the page has loaded the code behind the button', async ctx => {
    const app = await open(ctx, {
      script: `await import('/api/late.js'); on('go', () => show('x')); show('ready;');`,
      api: (_url, res) =>
        after(400, () => {
          res.setHeader('Content-Type', 'text/javascript');
          res.end('');
        }),
    });
    const { tape, shown } = await record(app, async page => {
      await page.waitForFunction(() => document.getElementById('out')!.textContent === 'ready;');
      await page.click('#go');
    });
    expect(shown).toBe('ready;x');
    expect(await shownIn(app, tape)).toBe('REPRODUCED ready;x');
  });

  it('holds a response for its recorded duration, so a timeout of the app fires again', async ctx => {
    const app = await open(ctx, {
      script: `on('go', () => {
        const timer = setTimeout(() => show('slow;'), 300);
        fetch('/api/x').then(r => r.text()).then(text => { clearTimeout(timer); show(text); });
      });`,
      api: (_url, res) => after(600, () => res.end('x')),
    });
    const { tape, shown } = await record(app, async page => {
      await page.click('#go');
      await page.waitForTimeout(800);
    });
    expect(shown).toBe('slow;x');
    app.api = (_url, res) => void res.end('x');
    expect(await shownIn(app, tape)).toBe('REPRODUCED slow;x');
  });

  it('judges the text that stays, not one that shows up in between', async ctx => {
    const app = await open(ctx, {
      script: `on('go', () => {
        setTimeout(() => { out.textContent = 'saving'; }, 600);
        setTimeout(() => { out.textContent = 'saved'; }, 720);
      });`,
      api: (_url, res) => void res.end(),
    });
    const { tape } = await record(app, page => page.click('#go'));
    const [transient, final] = await Promise.all(
      ['saving', 'saved'].map(text => replayTape(tape, { url: app.url, expect: { selector: '#out', text } })),
    );
    expect(transient).toMatchObject({ status: 'REPRODUCED', expectation: { actual: 'saved' } });
    expect(final!.status).toBe('FIXED');
  });

  it('diverges with a reason when a recorded click is not possible', async ctx => {
    const script = `on('go', () => show('x'));`;
    const app = await open(ctx, { script, api: (_url, res) => void res.end() });
    const { tape } = await record(app, page => page.click('#go'));
    const original = app.body;
    app.body = original.replace('id="go"', 'id="go" disabled');
    const [disabled, gone] = [
      await replayTape(tape, { url: app.url }),
      await ((app.body = original.replace('id="go"', 'id="gone"').replace(script, '')),
      replayTape({ ...tape, droppedEvents: 7 }, { url: app.url })),
    ];
    expect(disabled.status).toBe('DIVERGED');
    expect(disabled.divergedReason).toMatch(/Could not replay the click on "#go"/);
    expect(gone.status).toBe('DIVERGED');
    expect(gone.divergedReason).toMatch(/"#go" not found during replay\. The tape lacks its first 7 event/);
  });
});
