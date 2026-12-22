import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser } from 'playwright-core';
import { build as viteBuild, createServer as createViteServer, type ViteDevServer } from 'vite';
import type { WaitForTapeResult } from '../../dist/bridge/index.js';
import { initViteProject } from '../../dist/cli/onboarding.js';
import { AxtapeMcpHandler } from '../../dist/mcp/index.js';
import { axtapeVitePlugin } from '../../dist/vite/index.js';
import { resolveChromeExecutable } from './chrome-path.js';

const V02_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>axtape v0.2 E2E Fixture</title>
  </head>
  <body>
    <main>
      <button id="trigger-hang" type="button">Start Slow API</button>
      <button id="trigger-prod-hang" type="button">Prod Recorder Slow API</button>
      <pre id="prod-tape-out"></pre>
    </main>
    <script type="module" src="/main.js"></script>
  </body>
</html>`;

const V02_JS = `
import { createFlightRecorder } from '${path.resolve(process.cwd(), 'dist/recorder/index.js')}';

document.getElementById('trigger-hang')?.addEventListener('click', () => {
  fetch('/api/stalled-payment?token=secret_dev_tok', {
    method: 'POST',
    headers: { Authorization: 'Bearer dev_secret_jwt' },
    body: JSON.stringify({ secret: 'do-not-leak' }),
  }).catch(() => {});
});

document.getElementById('trigger-prod-hang')?.addEventListener('click', async () => {
  const rec = createFlightRecorder({ hangingRequestMs: 120 });
  rec.start();
  fetch('/api/prod-stalled?api_key=prod_secret_999', { method: 'POST' }).catch(() => {});
  await new Promise(r => setTimeout(r, 220));
  const tape = rec.exportTape('prod hanging request');
  rec.stop();
  const out = document.getElementById('prod-tape-out');
  if (out) out.textContent = JSON.stringify(tape);
});
`;

describe('Phase 10 E2E: v0.2 hands-free wait_for_tape, HANGING_REQUEST in Chrome, and axtape init', () => {
  let tmpDir: string;
  let viteServer: ViteDevServer;
  let browser: Browser;
  let baseUrl: string;
  let mcp: AxtapeMcpHandler;
  const openResHandlers: Array<() => void> = [];

  beforeAll(async () => {
    tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'axtape-v02-e2e-')));
    await writeFile(path.join(tmpDir, 'index.html'), V02_HTML, 'utf8');
    await writeFile(path.join(tmpDir, 'main.js'), V02_JS, 'utf8');

    viteServer = await createViteServer({
      root: tmpDir,
      logLevel: 'silent',
      server: { host: '127.0.0.1', port: 0, fs: { allow: [tmpDir, process.cwd()] } },
      plugins: [
        axtapeVitePlugin({ hangingRequestMs: 150 }),
        {
          name: 'mock-stalled-api',
          configureServer(server) {
            server.middlewares.use((req, res, next) => {
              if (req.url?.startsWith('/api/stalled-payment') || req.url?.startsWith('/api/prod-stalled')) {
                // Intentionally hang without responding until server teardown
                const close = () => {
                  if (!res.writableEnded) res.end();
                };
                openResHandlers.push(close);
                return;
              }
              next();
            });
          },
        },
      ],
    });
    await viteServer.listen();

    const addr = viteServer.httpServer?.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind Vite server');
    baseUrl = `http://127.0.0.1:${addr.port}`;
    mcp = new AxtapeMcpHandler({ bridgeUrl: baseUrl });

    browser = await chromium.launch({
      executablePath: resolveChromeExecutable(),
      headless: true,
      args: ['--no-sandbox', '--disable-gpu'],
    });
  });

  afterAll(async () => {
    for (const close of openResHandlers) close();
    await browser?.close();
    await viteServer?.close();
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('wakes axtape_wait_for_tape from a real <axtape-pill> Send to Agent click carrying HANGING_REQUEST', async () => {
    const page = await browser.newPage({ viewport: { width: 1024, height: 700 } });
    await page.goto(baseUrl, { waitUntil: 'networkidle' });

    // Wait for WS session connection
    let connected = false;
    for (let i = 0; i < 30; i++) {
      const res = await mcp.callTool('axtape_list_sessions');
      const sessions = (res.payload as { sessions?: unknown[] }).sessions ?? [];
      if (sessions.length > 0) {
        connected = true;
        break;
      }
      await page.waitForTimeout(100);
    }
    expect(connected).toBe(true);

    // Start hands-free blocking wait BEFORE triggering the hanging fetch & clicking pill
    const waitPromise = mcp.callTool('axtape_wait_for_tape', { timeoutMs: 8000 });

    // Trigger stalled fetch in Chrome and wait past hangingRequestMs (150ms)
    await page.click('#trigger-hang');
    await page.waitForTimeout(260);

    // Human clicks "Send to Agent" inside the Shadow DOM <axtape-pill>
    await page.evaluate(() => {
      const pill = document.querySelector('axtape-pill');
      const btn = pill?.shadowRoot?.querySelector('button#send') as HTMLButtonElement | null;
      if (!btn) throw new Error('Expected #send button inside <axtape-pill> shadowRoot');
      btn.click();
    });

    const waited = await waitPromise;
    expect(waited.isError).toBe(false);
    const payload = waited.payload as WaitForTapeResult;
    expect(payload.timedOut).toBe(false);
    if (!payload.timedOut) {
      const hanging = payload.tape.anomalies.filter(a => a.code === 'HANGING_REQUEST');
      expect(hanging.length).toBeGreaterThanOrEqual(1);
      expect(hanging[0]!.detail).toContain('POST /api/stalled-payment');
      expect(hanging[0]!.detail).not.toContain('secret_dev_tok');
      expect(hanging[0]!.detail).not.toContain('dev_secret_jwt');
    }

    // Verify prod createFlightRecorder also captures redacted HANGING_REQUEST in real Chrome
    await page.click('#trigger-prod-hang');
    await page.waitForFunction(() => {
      const txt = document.getElementById('prod-tape-out')?.textContent;
      return Boolean(txt && txt.includes('axtape@1'));
    });
    const prodTape = JSON.parse((await page.textContent('#prod-tape-out')) || '{}') as {
      anomalies: Array<{ code: string; detail: string }>;
    };
    const prodHang = prodTape.anomalies.filter(a => a.code === 'HANGING_REQUEST');
    expect(prodHang.length).toBe(1);
    expect(prodHang[0]!.detail).toContain('POST /api/prod-stalled');
    expect(prodHang[0]!.detail).not.toContain('prod_secret_999');

    await page.close();
  });

  it('applies axtape init cleanly to a Vite project and confirms 0 B dev runtime in production build', async () => {
    const appDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'axtape-init-e2e-')));
    try {
      await writeFile(
        path.join(appDir, 'package.json'),
        JSON.stringify({ name: 'init-test-app', type: 'module', devDependencies: { vite: '^6.0.0' } }),
        'utf8',
      );
      await writeFile(
        path.join(appDir, 'index.html'),
        `<!doctype html><html><body><div id="app">hi</div><script type="module" src="/main.js"></script></body></html>`,
        'utf8',
      );
      await writeFile(path.join(appDir, 'main.js'), `console.log('hello');\n`, 'utf8');
      await writeFile(
        path.join(appDir, 'vite.config.ts'),
        `import { defineConfig } from 'vite';\n\nexport default defineConfig({\n  plugins: [],\n});\n`,
        'utf8',
      );

      const res = await initViteProject({ cwd: appDir });
      expect(res.status).toBe('updated');
      const cfgText = await readFile(path.join(appDir, 'vite.config.ts'), 'utf8');
      expect(cfgText).toContain(`import { axtapeVitePlugin } from '@axtape/core/vite';`);
      expect(cfgText).toContain(`plugins: [axtapeVitePlugin()]`);
      const { transform } = await import('esbuild');
      const compiled = await transform(cfgText, { loader: 'ts', format: 'esm' });
      expect(compiled.code).toContain('axtapeVitePlugin()');

      // Build production bundle with axtapeVitePlugin() enabled and verify 0 B dev runtime
      await viteBuild({
        root: appDir,
        configFile: false,
        logLevel: 'silent',
        plugins: [axtapeVitePlugin()],
        build: { outDir: path.join(appDir, 'dist') },
      });

      const distHtml = await readFile(path.join(appDir, 'dist/index.html'), 'utf8');
      expect(distHtml).not.toContain('__axtape');
      const assetFiles = await readdir(path.join(appDir, 'dist/assets'));
      for (const f of assetFiles) {
        const content = await readFile(path.join(appDir, 'dist/assets', f), 'utf8');
        expect(content).not.toContain('__AXTAPE__');
        expect(content).not.toContain('axtape-pill');
      }
    } finally {
      await rm(appDir, { recursive: true, force: true });
    }
  });
});
