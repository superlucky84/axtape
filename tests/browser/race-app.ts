import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

export type Fix = 'none' | 'ignore-stale' | 'abort';

/**
 * A search box with the classic bug: whichever answer arrives last is shown, even when a newer
 * search was made after it. `fix` selects how the page deals with that.
 */
const page = (fix: Fix, extra: string) => `<!doctype html>
<button id="a" type="button">a</button><button id="b" type="button">b</button>
<button id="clear" type="button">clear</button><p id="out">-</p>
<script type="module">
  import { createFlightRecorder } from '/recorder.js';
  const rec = createFlightRecorder();
  rec.start();
  window.__rec = rec;
  const out = document.getElementById('out');
  let latest = 0;
  let controller;
  const search = async q => {
    const id = ++latest;
    ${fix === 'abort' ? 'controller?.abort(); controller = new AbortController();' : ''}
    try {
      const res = await fetch('/api/search?q=' + q, { signal: controller?.signal });
      const { text } = await res.json();
      ${fix === 'ignore-stale' ? 'if (id !== latest) return;' : ''}
      out.textContent = text;
    } catch (err) {
      if (err.name !== 'AbortError') throw err;
    }
  };
  for (const q of ['a', 'b']) document.getElementById(q).onclick = () => search(q);
  document.getElementById('clear').onclick = () => { out.textContent = 'cleared'; };
  ${extra}
</script>`;

export interface RaceApp {
  url: string;
  fix: Fix;
  /** Extra page code, such as an analytics call that only production makes. */
  extra: string;
  /** Milliseconds the server takes to answer each search. */
  delays: Record<string, number>;
  /** Let the search `q` wait until the returned function is called. */
  hold(q: string): () => void;
  searches: string[];
  close(): Promise<void>;
}

export async function startRaceApp(): Promise<RaceApp> {
  const recorder = await readFile(path.resolve(process.cwd(), 'dist/recorder/recorder.min.js'));
  const holds = new Map<string, Promise<void>>();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname === '/recorder.js') {
      res.setHeader('Content-Type', 'text/javascript');
      res.end(recorder);
    } else if (url.pathname.startsWith('/api/search')) {
      const q = url.searchParams.get('q') ?? '';
      app.searches.push(q);
      const held = holds.get(q);
      holds.delete(q);
      setTimeout(async () => {
        await held;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ text: q }));
      }, app.delays[q] ?? 0);
    } else if (url.pathname.startsWith('/api/')) {
      res.end('{}');
    } else {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(page(app.fix, app.extra));
    }
  });
  const app: RaceApp = {
    url: '',
    fix: 'none',
    extra: '',
    delays: {},
    hold: q => {
      let release = () => {};
      holds.set(q, new Promise(resolve => (release = resolve)));
      return release;
    },
    searches: [],
    close: () =>
      new Promise(resolve => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  app.url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return app;
}
