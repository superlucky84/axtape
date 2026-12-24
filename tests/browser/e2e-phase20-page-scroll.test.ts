import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser, type Page } from 'playwright-core';
import { createServer as createViteServer, type ViteDevServer } from 'vite';
import { AxtapeMcpHandler } from '../../dist/mcp/index.js';
import { axtapeVitePlugin } from '../../dist/vite/index.js';
import type { ScrollMapResult, SessionInfo } from '../../dist/core/index.js';
import { resolveChromeExecutable } from './chrome-path.js';

const BODY = `<head><meta charset="utf-8" /><style>
    body { margin: 0; }
    #tall { width: 1000px; height: 3000px; }
    #list { width: 200px; height: 100px; overflow-y: auto; }
    #rows { height: 400px; }
  </style></head>
  <body><div id="list"><div id="rows"></div></div><div id="tall"></div></body>`;

describe('Phase 20 E2E: scrollMap() reports the position of the page itself', () => {
  let tmpDir: string;
  let viteServer: ViteDevServer;
  let browser: Browser;
  let baseUrl: string;

  beforeAll(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'axtape-phase20-'));
    await writeFile(path.join(tmpDir, 'index.html'), `<!doctype html><html>${BODY}</html>`);
    await writeFile(path.join(tmpDir, 'quirks.html'), `<html>${BODY}</html>`);
    await writeFile(path.join(tmpDir, 'short.html'), '<!doctype html><p>short</p>');

    viteServer = await createViteServer({
      root: tmpDir,
      logLevel: 'silent',
      server: { host: '127.0.0.1', port: 0 },
      plugins: [axtapeVitePlugin()],
    });
    await viteServer.listen();
    const addr = viteServer.httpServer?.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind port');
    baseUrl = `http://127.0.0.1:${addr.port}`;
    browser = await chromium.launch({
      executablePath: resolveChromeExecutable(),
      headless: true,
      args: ['--no-sandbox', '--disable-gpu'],
    });
  });

  afterAll(async () => {
    await browser?.close();
    await viteServer?.close();
    if (tmpDir) await rm(tmpDir, { recursive: true, force: true });
  });

  const open = async (file: string): Promise<Page> => {
    const page = await browser.newPage({ viewport: { width: 390, height: 800 } });
    await page.goto(`${baseUrl}/${file}`);
    await page.waitForFunction(() => '__AXTAPE__' in window);
    return page;
  };
  const scrollMap = (page: Page) =>
    page.evaluate(
      () => (window as unknown as { __AXTAPE__: { scrollMap(): ScrollMapResult } }).__AXTAPE__.scrollMap(),
    );

  it('is part of the axtape_scroll_map answer, apart from the inner containers', async () => {
    const page = await open('');
    const mcp = new AxtapeMcpHandler({ bridgeUrl: baseUrl });
    let sessionId = '';
    await expect
      .poll(async () => {
        const { payload } = await mcp.callTool('axtape_list_sessions');
        sessionId = (payload as { sessions?: SessionInfo[] }).sessions?.[0]?.sessionId ?? '';
        return sessionId;
      })
      .not.toBe('');

    await page.evaluate(() => {
      window.scrollTo(30, 1200);
      document.getElementById('list')!.scrollTop = 50;
    });
    const map = (await mcp.callTool('axtape_scroll_map', { sessionId })).payload as ScrollMapResult;

    expect(map.page).toEqual({
      scrollTop: 1200,
      maxScrollTop: 2300,
      scrollLeft: 30,
      maxScrollLeft: 610,
      clientHeight: 800,
      scrollHeight: 3100,
    });
    expect(map.containers.map(c => [c.target.selector, c.scrollTop])).toEqual([['#list', 50]]);
    await page.close();
  });

  it('is right in a page without a doctype and in one that does not scroll', async () => {
    const quirks = await open('quirks.html');
    expect(await quirks.evaluate(() => document.compatMode)).toBe('BackCompat');
    await quirks.evaluate(() => window.scrollTo(0, 700));
    expect((await scrollMap(quirks)).page).toMatchObject({ scrollTop: 700, maxScrollTop: 2300, clientHeight: 800 });
    await quirks.close();

    const short = await open('short.html');
    expect((await scrollMap(short)).page).toMatchObject({ scrollTop: 0, maxScrollTop: 0, clientHeight: 800 });
    await short.close();
  });
});
