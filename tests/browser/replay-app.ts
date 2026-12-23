import { execFile } from 'node:child_process';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { TestContext } from 'vitest';
import type { Browser, Page } from 'playwright-core';
import type { AxTapeV1 } from '../../dist/core/index.js';
import { resolveChromeExecutable } from './chrome-path.js';

export type Api = (url: URL, res: ServerResponse, req: IncomingMessage) => void;

export interface ReplayApp {
  url: string;
  api: Api;
  body: string;
  /** API calls that reached the server, as path and query. */
  calls: string[];
}

export interface AppOptions {
  /** Markup between the buttons `#go` and `#other` and the output `#out`. */
  html?: string;
  /** Runs before the recorder starts. */
  early?: string;
  /** Runs after the recorder started. */
  script?: string;
  api?: Api;
  /** Options of the recorder, as source. */
  options?: string;
  /** Records with the `LiveObserver` of the Chrome extension instead of the production recorder. */
  live?: boolean;
}

export const after = (ms: number, fn: () => void) => void setTimeout(fn, ms);

/** A server that answers a call, named by its `q`, when the test says so. No recording depends on speed then. */
export function answersOnDemand() {
  const calls: Array<{ q: string; res: ServerResponse }> = [];
  const api: Api = (url, res) => void calls.push({ q: url.searchParams.get('q') ?? '', res });
  const answer = async (q = '') => {
    for (;;) {
      const index = calls.findIndex(call => call.q === q);
      if (index >= 0) return void calls.splice(index, 1)[0]!.res.end(q || 'x');
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  };
  return { api, answer };
}

export const showsText = (page: Page, text: string) =>
  page.waitForFunction(expected => document.getElementById('out')!.textContent === expected, text);

const FILES: Record<string, string> = {
  '/recorder.js': 'recorder/recorder.min.js',
};

/** Page scripts have `out`, `on(id, fn)`, `show(text)` and `get(path)` in scope. */
function pageOf({ html = '', early = '', script = '', options = '', live = false }: AppOptions): string {
  return `<!doctype html><button id="go">go</button><button id="other">other</button>${html}<p id="out"></p>
<script type="module">
  import { createFlightRecorder } from '/recorder.js';
  ${live ? "import { LiveObserver } from '/core/observer.js';" : ''}
  const out = document.getElementById('out');
  const show = text => { out.textContent += text; };
  const on = (id, fn) => { document.getElementById(id).onclick = fn; };
  const get = path => fetch(path).then(res => res.text());
  ${early}
  window.__rec = ${live ? 'new LiveObserver' : 'createFlightRecorder'}(${options});
  __rec.start();
  ${script}
</script>`;
}

export async function startApp({ onTestFinished }: TestContext, options: AppOptions): Promise<ReplayApp> {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (FILES[url.pathname] || url.pathname.startsWith('/core/')) {
      res.setHeader('Content-Type', 'text/javascript');
      void readFile(path.resolve('dist', FILES[url.pathname] ?? url.pathname.slice(1))).then(file => res.end(file));
    } else if (url.pathname.includes('/api/')) {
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
  const app: ReplayApp = {
    url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    api: options.api ?? ((_url, res) => void res.end()),
    calls: [],
    body: pageOf(options),
  };
  return app;
}

/** The page after a change of the app. */
export const changeApp = (app: ReplayApp, options: AppOptions) => {
  app.body = pageOf(options);
};

export async function record(
  browser: Browser,
  app: ReplayApp,
  drive: (page: Page) => Promise<unknown>,
  start = '/',
): Promise<{ tape: AxTapeV1; shown: string; calls: string[] }> {
  const page = await browser.newPage();
  await page.goto(app.url + start);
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

/** Run exported tests with Playwright. The result says for every name whether it passed. */
export async function runExported(
  { onTestFinished }: TestContext,
  specs: Record<string, string>,
  config: Record<string, unknown> = {},
): Promise<{ passed: Record<string, boolean>; output: string }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'axtape-exported-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  await symlink(path.resolve('node_modules'), path.join(dir, 'node_modules'));
  await Promise.all(Object.entries(specs).map(([name, spec]) => writeFile(path.join(dir, `${name}.spec.ts`), spec)));
  await writeFile(
    path.join(dir, 'playwright.config.mjs'),
    `export default ${JSON.stringify({
      reporter: 'json',
      workers: 4,
      ...config,
      use: { launchOptions: { executablePath: resolveChromeExecutable(), args: ['--no-sandbox'] } },
    })};`,
  );
  const output = await promisify(execFile)(
    process.execPath,
    [path.resolve('node_modules/@playwright/test/cli.js'), 'test'],
    { cwd: dir, maxBuffer: 1e8 },
  ).then(
    ({ stdout }) => stdout,
    (err: { stdout: string }) => err.stdout,
  );
  const { suites } = JSON.parse(output) as { suites: Array<{ file: string; specs: Array<{ ok: boolean }> }> };
  return {
    passed: Object.fromEntries(suites.map(({ file, specs: [spec] }) => [file.replace('.spec.ts', ''), spec!.ok])),
    output,
  };
}
