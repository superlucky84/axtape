import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, type TestContext } from 'vitest';
import { chromium, type Browser, type Page } from 'playwright-core';
import { replayTape, type ReplayTapeOptions } from '../../dist/repro/index.js';
import type { AxTapeV1 } from '../../dist/core/index.js';
import { resolveChromeExecutable } from './chrome-path.js';
import {
  answersOnDemand,
  changeApp,
  record as recordIn,
  runExported,
  showsText,
  startApp as open,
  type Api,
  type AppOptions,
  type ReplayApp,
} from './replay-app.js';

const answer: Api = (url, res) => void res.end(url.searchParams.get('q') ?? 'x');
type Answer = ReturnType<typeof answersOnDemand>['answer'];
/** Two searches of one page. Only the newest answer may be shown, which `fixed` takes care of. */
const search = (fixed: boolean) => `
  let latest = 0;
  const load = q => {
    const id = ++latest;
    return get('/api/search?q=' + q).then(text => { if (${!fixed} || id === latest) out.textContent = text; });
  };
  on('go', () => load('a')); on('other', () => load('b'));`;

// Every test has its own server, page and tape, so they can run side by side.
describe.concurrent('Phase 19 E2E: replay accuracy', { timeout: 60_000 }, () => {
  let browser: Browser;

  beforeAll(async () => {
    browser = await chromium.launch({
      executablePath: resolveChromeExecutable(),
      headless: true,
      args: ['--no-sandbox', '--disable-gpu'],
    });
  });
  afterAll(() => browser?.close());

  const record = (app: ReplayApp, drive: (page: Page) => Promise<unknown>, start?: string) =>
    recordIn(browser, app, drive, start);

  const outcome = async (app: ReplayApp, tape: AxTapeV1, text: string, options: ReplayTapeOptions = {}) => {
    const result = await replayTape(tape, { url: app.url, expect: { selector: '#out', text }, ...options });
    return `${result.status} ${result.expectation?.actual}${result.divergedReason ? ` ${result.divergedReason}` : ''}`;
  };

  /** Click go, then other. The answer to go arrives last. */
  const staleSearch = async (page: Page, answer: Answer) => {
    await page.click('#go');
    await page.click('#other');
    await answer('b');
    await showsText(page, 'b');
    await answer('a');
    await showsText(page, 'a');
  };

  describe('gives a request only the entry that can be its own', () => {
    const onLoad = "get('/api/search?q=start').then(show);";

    /** Record the bug, then replay it before and after the fix. */
    async function judge(ctx: TestContext, recorded: AppOptions, replayed: (fixed: boolean) => AppOptions) {
      const server = answersOnDemand();
      const app = await open(ctx, { ...recorded, api: server.api });
      void server.answer('start');
      const { tape } = await record(app, async page => {
        await showsText(page, 'start');
        await staleSearch(page, server.answer);
      });
      app.api = answer;
      const outcomes: string[] = [];
      for (const fixed of [false, true]) {
        changeApp(app, replayed(fixed));
        outcomes.push(await outcome(app, tape, 'b'));
      }
      expect(outcomes).toEqual(['REPRODUCED a', 'FIXED b']);
      return tape;
    }

    it('when the recorder started after the first request', async ctx => {
      const appOf = (fixed: boolean) => ({ early: onLoad, script: search(fixed) });
      await judge(ctx, { ...appOf(false), early: `await ${onLoad}` }, appOf);
    });

    it('when an extension attached to a page that was already open', async ctx => {
      const appOf = (fixed: boolean) => ({ early: onLoad, script: search(fixed), live: true });
      await judge(ctx, { ...appOf(false), early: `await ${onLoad}` }, appOf);
    });

    it('when the ring buffer dropped the first request', async ctx => {
      const appOf = (fixed: boolean) => ({ script: `${onLoad} ${search(fixed)}`, options: '{ maxEvents: 4 }' });
      const tape = await judge(ctx, appOf(false), appOf);
      expect(tape.droppedEvents).toBe(1);
    });

    it('when the local build sends the first request twice', async ctx => {
      const appOf = (fixed: boolean) => ({ script: `${onLoad} ${onLoad} ${search(fixed)}` });
      await judge(ctx, { script: `${onLoad} ${search(false)}` }, appOf);
    });

    it('when the answer to a dropped click was still on its way', async ctx => {
      const server = answersOnDemand();
      const app = await open(ctx, {
        html: '<button id="idle">idle</button>',
        script: "on('go', () => get('/api/x?q=1').then(show)); on('other', () => get('/api/x?q=2').then(show));",
        options: '{ maxEvents: 4 }',
        api: server.api,
      });
      const { tape } = await record(app, async page => {
        await page.click('#go');
        await page.click('#idle');
        await server.answer('1');
        await showsText(page, '1');
        await page.click('#other');
        await server.answer('2');
        await showsText(page, '12');
      });
      expect(tape.events.map(e => e.kind)).toEqual(['click', 'network', 'click', 'network']);
      app.api = answer;
      expect(await outcome(app, tape, '2')).toBe('FIXED 2');
    });

    it('when an earlier request had no answer yet at the end of the tape', async ctx => {
      const server = answersOnDemand();
      const app = await open(ctx, { script: search(false), api: server.api });
      const { tape } = await record(app, async page => {
        await page.click('#go');
        await page.click('#other');
        await server.answer('b');
        await showsText(page, 'b');
      });
      app.api = answer;
      expect(await outcome(app, tape, 'b')).toBe('FIXED b');
    });

    it('when the app listens to popstate before the recorder does', async ctx => {
      const app = await open(ctx, {
        early: `const draw = () => get('/api/x?q=' + location.pathname).then(show);
          addEventListener('popstate', () => { draw(); for (const end = Date.now() + 40; Date.now() < end;); });`,
        script: "draw(); on('go', () => { history.pushState(0, '', '/detail'); draw(); });",
        api: answer,
      });
      const { tape } = await record(app, async page => {
        await showsText(page, '/');
        await page.click('#go');
        await showsText(page, '//detail');
        await page.goBack();
        await showsText(page, '//detail/');
      });
      expect(await outcome(app, tape, '//detail/')).toBe('FIXED //detail/');
    });

    it('when a move back sends the same request a moment later', async ctx => {
      const app = await open(ctx, {
        script: `const draw = () => get('/api/x?q=' + location.pathname).then(show); draw();
          on('go', () => { history.pushState(0, '', '/detail'); draw(); });
          addEventListener('popstate', () => setTimeout(draw, 50));`,
        api: answer,
      });
      const { tape } = await record(app, async page => {
        await showsText(page, '/');
        await page.click('#go');
        await showsText(page, '//detail');
        await page.goBack();
        await showsText(page, '//detail/');
      });
      expect(await outcome(app, tape, '//detail/')).toBe('FIXED //detail/');
    });
  });

  it('waits only as long as the page took for a request that never comes, and says so', async ctx => {
    const script = "on('go', () => show('|'));";
    const app = await open(ctx, { script: `${script} fetch('/api/collect', { method: 'POST' });` });
    const { tape } = await record(app, async page => {
      await page.click('#go');
      await page.waitForTimeout(100);
      await page.click('#go');
    });
    // The second click came 30 s after the first, and one request more in between.
    const [request] = tape.events.filter(e => e.kind === 'network');
    const long: AxTapeV1 = structuredClone(tape);
    long.events.at(-1)!.t += 30_000;
    long.events.push({ ...request!, t: long.events.at(-1)!.t + 10, seq: 1 } as typeof request & object);
    changeApp(app, { script });
    const messages: string[] = [];
    const startedAt = Date.now();
    const result = await outcome(app, long, '||', { onWait: message => messages.push(message) });
    expect(Date.now() - startedAt).toBeLessThan(15_000);
    expect(result).toContain('DIVERGED || The page did not send POST /api/collect');
    expect(messages).toEqual([expect.stringMatching(/^Waiting up to \d s for the page to send POST \/api\/collect/)]);
  });

  it('moves the pointer to the next click when that sends a recorded request', async ctx => {
    const appOf = (fixed: boolean) => ({
      script: `let data; document.getElementById('go').onmouseenter = () => { data ??= get('/api/x?q=preloaded'); };
        on('go', () => { ${fixed ? '' : "show('|');"} data.then(show); });`,
    });
    const server = answersOnDemand();
    const app = await open(ctx, { ...appOf(false), api: server.api });
    const { tape } = await record(app, async page => {
      await page.hover('#go');
      await page.waitForTimeout(200);
      await page.click('#go');
      await server.answer('preloaded');
      await showsText(page, '|preloaded');
    });
    app.api = answer;
    expect(await outcome(app, tape, 'preloaded')).toBe('REPRODUCED |preloaded');
    changeApp(app, appOf(true));
    expect(await outcome(app, tape, 'preloaded')).toBe('FIXED preloaded');
  });

  it('clicks after a request that was sent before the click, on a slow device too', async ctx => {
    const appOf = (ms: number) => ({
      script: `let mode = 'old'; on('go', () => setTimeout(() => get('/api/x?q=' + mode).then(show), ${ms}));
        on('other', () => { mode = 'new'; });`,
    });
    const server = answersOnDemand();
    const app = await open(ctx, { ...appOf(20), api: server.api });
    const { tape } = await record(app, async page => {
      await page.click('#go');
      await page.waitForTimeout(250);
      await page.click('#other');
      await server.answer('old');
      await showsText(page, 'old');
    });
    app.api = answer;
    changeApp(app, appOf(700));
    expect(await outcome(app, tape, 'old')).toBe('FIXED old');
  });

  it('does not judge what a service worker answered', async ctx => {
    const server = answersOnDemand();
    const app = await open(ctx, { script: search(false), api: server.api });
    const { tape } = await record(app, page => staleSearch(page, server.answer));
    app.api = (url, res) => {
      res.setHeader('Content-Type', url.pathname === '/api/sw.js' ? 'text/javascript' : 'text/plain');
      res.setHeader('Service-Worker-Allowed', '/');
      res.end(
        "oninstall = () => skipWaiting(); onactivate = e => e.waitUntil(clients.claim());" +
          "onfetch = e => { if (e.request.url.includes('search')) e.respondWith(new Response(new URL(e.request.url).searchParams.get('q'))); };",
      );
    };
    changeApp(app, {
      script: `await navigator.serviceWorker.register('/api/sw.js', { scope: '/' });
        if (!navigator.serviceWorker.controller) await new Promise(r => { navigator.serviceWorker.oncontrollerchange = r; });
        ${search(false)}`,
    });
    expect(await outcome(app, tape, 'b')).toMatch(/^DIVERGED .*A service worker answered GET \/api\/search/);
  });

  it('does not judge by the failure of an ignored request', async ctx => {
    const script = "on('go', () => fetch('/api/collect', { method: 'POST' }));";
    const app = await open(ctx, { script, api: (_url, res) => void res.writeHead(503).end() });
    const { tape } = await record(app, async page => {
      await page.click('#go');
      await page.waitForTimeout(100);
    });
    const replay = (ignoreRequests?: string[]) => replayTape(tape, { url: app.url, ignoreRequests });
    expect(await replay()).toMatchObject({ status: 'REPRODUCED', recordedAnomalyCodes: ['HTTP_ERROR'] });
    expect(await replay(['/api/collect'])).toMatchObject({ status: 'REPLAYED', recordedAnomalyCodes: [], observedAnomalyCodes: [] });
  });

  describe('goes back and forward', () => {
    const LOG = "const draw = () => show(location.pathname + location.search + location.hash + ';'); draw(); onpopstate = draw;";
    const go = (to: string) => `on('go', () => { history.pushState(0, '', '${to}'); draw(); });`;

    it.for<[string, AppOptions, string, string]>([
      ['in a hash router, recorded by the extension', { live: true, script: LOG + go('#/detail') }, '/#/', '/#/;/#/detail;/#/;'],
      ['when only the query changes', { script: LOG + go('?page=2') }, '/', '/;/?page=2;/;'],
      ['when only a value of the query changes', { script: LOG + go('?page=2') }, '/?page=1', '/;/?page=2;/;'],
    ])('%s', async ([, options, start, expected], ctx) => {
      const app = await open(ctx, options);
      const { tape } = await record(app, async page => {
        await page.click('#go');
        await page.waitForTimeout(50);
        await page.goBack();
        await page.waitForTimeout(50);
      }, start);
      expect(tape.events.map(e => (e.kind === 'nav' ? e.to : e.kind)).slice(-2)).toEqual([
        'click',
        app.url + start.replace('=1', '=[REDACTED]'),
      ]);
      expect(await outcome(app, tape, expected)).toBe(`FIXED ${expected}`);
    });

    it('several pages at once', async ctx => {
      const app = await open(ctx, {
        script: `${LOG}${go('#/detail')} on('other', () => { history.pushState(0, '', '#/edit'); draw(); });`,
      });
      const { tape, shown } = await record(app, async page => {
        await page.click('#go');
        await page.click('#other');
        await page.evaluate(() => history.go(-2));
        await page.waitForTimeout(100);
      }, '/#/');
      expect(shown).toBe('/#/;/#/detail;/#/edit;/#/;');
      expect(await outcome(app, tape, shown)).toBe(`FIXED ${shown}`);
    });

    it('once when an answer makes the page do it', async ctx => {
      const app = await open(ctx, {
        script: `history.replaceState(0, '', '/list'); history.pushState(0, '', '/edit'); ${LOG}
          on('go', () => get('/api/save').then(() => setTimeout(() => history.back(), 80)));`,
      });
      const { tape, shown } = await record(app, async page => {
        await page.click('#go');
        await page.waitForTimeout(300);
      });
      expect(shown).toBe('/edit;/list;');
      // The recorded device moved at once, this one takes 80 ms.
      const nav = tape.events.find(e => e.kind === 'nav')!;
      nav.t = tape.events.find(e => e.kind === 'network')!.t;
      expect(await outcome({ ...app, url: `${app.url}/` }, { ...tape, startUrl: app.url }, '/edit;/list;')).toBe(
        'FIXED /edit;/list;',
      );
    });
  });

  it('fills in fields of every kind', async ctx => {
    const app = await open(ctx, {
      html: `<input id="q"><input id="n" type="number"><input id="d" type="date"><input id="r" type="range" min="3" max="9">
        <select id="s"><option>one</option><option>two</option></select><textarea id="t"></textarea>
        <label id="l"><span id="span">Terms</span><input id="c" type="checkbox"></label><input id="v" type="radio">`,
      script: `for (const id of ['q', 'n', 'd', 'r', 's', 't', 'c', 'v']) document.getElementById(id).oninput = e =>
        show(id + '=' + (id === 'c' || id === 'v' ? e.target.checked : e.target.value) + ';');`,
    });
    const { tape } = await record(app, async page => {
      await page.fill('#q', 'secret');
      await page.fill('#q', '');
      await page.fill('#n', '42');
      await page.fill('#d', '2026-12-23');
      await page.fill('#d', '');
      await page.fill('#r', '7');
      await page.selectOption('#s', 'two');
      await page.fill('#t', 'text');
      await page.waitForTimeout(20);
      await page.click('#span');
      await page.waitForTimeout(20);
      await page.click('#c');
      await page.waitForTimeout(20);
      await page.click('#v');
    });
    const expected = 'q=aaaaaa;q=;n=11;d=2000-01-01;d=;r=3;s=two;t=aaaa;c=true;c=false;v=true;';
    expect(await outcome(app, tape, expected)).toBe(`FIXED ${expected}`);
  });

  it.for(['recorder', 'extension'])('knows which path a relative URL has (%s)', async (by, ctx) => {
    const app = await open(ctx, {
      html: '<base href="/shop/">',
      script: "on('go', () => get('api/x').then(show)); on('other', () => get('data:text/plain,secret').then(show));",
      live: by === 'extension',
    });
    app.body = app.body.replace("from '/recorder.js'", `from '${app.url}/recorder.js'`);
    app.api = answer;
    const { tape, shown } = await record(app, async page => {
      await page.click('#go');
      await page.waitForTimeout(100);
      await page.click('#other');
      await page.waitForTimeout(100);
    }, '/deep/page');
    expect(shown).toBe('xsecret');
    expect(tape.events.flatMap(e => (e.kind === 'network' ? [e.path] : []))).toEqual(['/shop/api/x']);
    expect(JSON.stringify(tape)).not.toContain('secret');
    expect(await outcome(app, tape, 'xsecret')).toBe('FIXED xsecret');
  });

  it('replays the tape of an app without a web origin on a local server', async ctx => {
    const app = await open(ctx, {
      script: `const draw = () => show(location.pathname + location.hash + ';'); draw(); onpopstate = draw;
        on('go', () => { location.hash = '/detail'; });`,
    });
    const { tape } = await record(app, async page => {
      await page.click('#go');
      await page.waitForTimeout(100);
      await page.goBack();
    }, '/#/');
    const text = JSON.stringify(tape);
    const inWebView = JSON.parse(text.replaceAll(`${app.url}/`, 'null/android_asset/index.html')) as AxTapeV1;
    expect(inWebView.startUrl).toBe('null/android_asset/index.html#/');
    expect(await outcome(app, inWebView, '/#/;/#/detail;/#/;')).toBe('FIXED /#/;/#/detail;/#/;');
    await expect(replayTape(inWebView)).rejects.toThrow('Pass --url');
  });

  it('does not wait for a request that clear() cut off from the tape', async ctx => {
    const server = answersOnDemand();
    const app = await open(ctx, {
      script: "on('go', () => get('/api/x').then(() => { document.title = 'done'; })); on('other', () => show('|'));",
      api: server.api,
    });
    const { tape } = await record(app, async page => {
      await page.click('#go');
      await page.evaluate(() => (window as unknown as { __rec: { clear(): void } }).__rec.clear());
      await server.answer();
      await page.waitForFunction(() => document.title === 'done');
      await page.click('#other');
    });
    expect(tape.events.map(e => e.kind)).toEqual(['network', 'click']);
    app.api = answer;
    expect(await outcome(app, tape, '|')).toBe('FIXED |');
  });

  describe('exported tests', () => {
    it('are not written when the replay diverged', async ctx => {
      const app = await open(ctx, { script: "on('go', () => get('/api/x').then(show));", api: answer });
      const { tape } = await record(app, async page => {
        await page.click('#go');
        await page.waitForTimeout(100);
      });
      changeApp(app, { script: "on('go', () => show('x'));" });
      const dir = await mkdtemp(path.join(os.tmpdir(), 'axtape-diverged-'));
      ctx.onTestFinished(() => rm(dir, { recursive: true, force: true }));
      const file = path.join(dir, 'x.spec.ts');
      const result = await replayTape(tape, { url: app.url, exportTestPath: file });
      expect(result.status).toBe('DIVERGED');
      expect(result).not.toHaveProperty('exportedTestPath');
      await expect(readFile(file)).rejects.toThrow('ENOENT');
    });

    it('agree with the replay, before and after the fix', async ctx => {
      const log = "const draw = () => show(location.pathname + location.search + location.hash + ';'); draw(); onpopstate = draw;";
      const push = (to: string) => `on('go', () => { history.pushState(0, '', '${to}'); draw(); });`;
      const goBackAndForth = async (page: Page) => {
        await page.click('#go');
        await page.waitForTimeout(50);
        await page.goBack();
        await page.waitForTimeout(50);
        await page.goForward();
        await page.waitForTimeout(50);
      };
      let sendAfter = 20;
      // Each case: the app, what the user did, and the text of the fixed app.
      interface Case {
        app: (fixed: boolean) => AppOptions;
        /** The server answers at once, unless the case takes `answer`. */
        drive: (page: Page, answer: Answer) => Promise<unknown>;
        expect: string;
        start?: string;
      }
      const cases: Record<string, Case> = {
        path: { app: f => ({ script: `${log}${push('/detail')}${f ? '' : "show('!')"}` }), drive: goBackAndForth, expect: '/;/detail;/;/detail;' },
        hash: { app: f => ({ script: `${log}${push('#/detail')}${f ? '' : "show('!')"}` }), drive: goBackAndForth, expect: '/#/;/#/detail;/#/;/#/detail;', start: '/#/' },
        query: {
          app: f => ({ script: `${log}${push('?page=2')} addEventListener('popstate', () => get('/api/x').then(${f ? '() => {}' : 'show'}));` }),
          drive: goBackAndForth,
          expect: '/;/?page=2;/;/?page=2;',
        },
        backByAnswer: {
          app: f => ({
            script: `${log}${push('/edit')} on('other', () => get('/api/x').then(() => { ${f ? '' : "show('!');"} setTimeout(() => history.back(), 120); }));`,
          }),
          drive: async page => {
            await page.click('#go');
            await page.click('#other');
            await page.waitForFunction(() => location.pathname === '/');
            await page.waitForTimeout(50);
          },
          expect: '/;/edit;/;',
        },
        late: {
          app: f => ({ early: "get('/api/search?q=start').then(show);", script: search(f) }),
          drive: async (page, answer) => {
            await answer('start');
            await showsText(page, 'start');
            await staleSearch(page, answer);
          },
          expect: 'b',
        },
        frame: {
          app: f => ({
            html: '<iframe src="/frame"></iframe>',
            script: search(f).replaceAll('/api/search', '/api/x').replace("load('a')", "{ frames[0].fetch('/api/x?q=frame'); load('a'); }"),
          }),
          drive: staleSearch,
          expect: 'b',
        },
        fields: {
          app: f => ({
            html: '<input id="q"><input id="n" type="number"><input id="c" type="checkbox"><select id="s"><option>1</option><option>2</option></select>',
            script: `for (const id of ['q', 'n', 'c', 's']) document.getElementById(id).oninput = e =>
              show(id + (id === 'c' ? e.target.checked : e.target.value) + ';'); ${f ? '' : "show('!');"}`,
          }),
          drive: async page => {
            await page.fill('#q', 'secret');
            await page.fill('#q', '');
            await page.fill('#n', '42');
            await page.click('#c');
            await page.selectOption('#s', '2');
          },
          expect: 'qaaaaaa;q;n11;ctrue;s2;',
        },
        slow: {
          app: f => ({
            script: `let mode = 'old'; on('go', () => setTimeout(() => get('/api/x?q=' + mode).then(show), ${sendAfter}));
              on('other', () => { mode = 'new'; ${f ? '' : "show('!');"} });`,
          }),
          drive: async (page, answer) => {
            await page.click('#go');
            await page.waitForTimeout(250);
            await page.click('#other');
            await answer('old');
            await showsText(page, '!old');
          },
          expect: 'old',
        },
        hover: {
          app: f => ({
            script: `let data; document.getElementById('go').onmouseenter = () => { data ??= get('/api/x?q=p'); };
              on('go', () => { ${f ? '' : "show('|');"} data.then(show); });`,
          }),
          drive: async (page, answer) => {
            await page.hover('#go');
            await page.waitForTimeout(200);
            await page.click('#go');
            await answer('p');
            await showsText(page, '|p');
          },
          expect: 'p',
        },
      };
      const dir = await mkdtemp(path.join(os.tmpdir(), 'axtape-agree-'));
      ctx.onTestFinished(() => rm(dir, { recursive: true, force: true }));
      const names = Object.keys(cases);
      const servers = names.map(() => answersOnDemand());
      const apps = await Promise.all(
        names.map((name, i) =>
          open(ctx, { ...cases[name]!.app(false), api: cases[name]!.drive.length > 1 ? servers[i]!.api : answer }),
        ),
      );
      const tapes = await Promise.all(
        names.map((name, i) =>
          record(apps[i]!, page => cases[name]!.drive(page, servers[i]!.answer), cases[name]!.start),
        ),
      );
      // The local device is slower than the recorded one.
      sendAfter = 700;
      const { events } = tapes[names.indexOf('backByAnswer')]!.tape;
      events.find(e => e.kind === 'nav')!.t = events.find(e => e.kind === 'network')!.t;
      const specs: Record<string, string> = {};
      const judge = async (fixed: boolean) => {
        names.forEach((name, i) => {
          apps[i]!.api = answer;
          changeApp(apps[i]!, cases[name]!.app(fixed));
        });
        const replayed: Record<string, string> = {};
        const replay = async (name: string, i: number) => {
          const exportTestPath = path.join(dir, `${name}.spec.ts`);
          const result = await replayTape(tapes[i]!.tape, {
            url: apps[i]!.url,
            expect: { selector: '#out', text: cases[name]!.expect },
            exportTestPath,
          });
          replayed[name] = `${result.status}${result.divergedReason ?? ''}`;
          specs[name] = await readFile(exportTestPath, 'utf8');
        };
        for (let i = 0; i < names.length; i += 4) {
          await Promise.all(names.slice(i, i + 4).map((name, at) => replay(name, i + at)));
        }
        return { replayed, exported: await runExported(ctx, specs) };
      };
      const all = <T,>(value: T) => Object.fromEntries(names.map(name => [name, value]));
      for (const fixed of [false, true]) {
        const { replayed, exported } = await judge(fixed);
        expect(replayed).toEqual(all(fixed ? 'FIXED' : 'REPRODUCED'));
        expect(exported.passed, exported.output).toEqual(all(fixed));
      }
    }, 180_000);
  });
});
