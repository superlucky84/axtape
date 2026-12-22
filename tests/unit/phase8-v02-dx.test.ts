import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { brotliCompressSync, constants } from 'node:zlib';
import { transform as esbuildTransform } from 'esbuild';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { AxtapeBridge, type WaitForTapeResult } from '../../dist/bridge/index.js';
import { connectAgent, initViteProject } from '../../dist/cli/onboarding.js';
import { LiveObserver, type AxTapeV1 } from '../../dist/core/index.js';
import { AXTAPE_MCP_TOOLS, AxtapeMcpHandler } from '../../dist/mcp/index.js';
import { createFlightRecorder } from '../../dist/recorder/index.js';

const execFileAsync = promisify(execFile);
const CLI_PATH = path.resolve(process.cwd(), 'dist/cli/cli.js');

const SAMPLE_TAPE: AxTapeV1 = {
  schema: 'axtape@1',
  id: 'bt_wait_test_1',
  createdAt: '2026-12-22T00:00:00.000Z',
  source: 'dev-live',
  note: 'Human clicked Send to Agent',
  env: {
    url: 'http://127.0.0.1:5173/checkout',
    userAgentFamily: 'Chrome 132',
    viewport: { width: 390, height: 844, dpr: 2 },
  },
  events: [],
  anomalies: [],
};

describe('Phase 8 & 9: v0.2 DX (connect, init, wait_for_tape, HANGING_REQUEST, CLI --json, self-discovery)', () => {
  const tempDirs: string[] = [];

  async function makeTmp(): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'axtape-v02-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true });
    }
  });

  describe('1. axtape connect (JSON + Codex TOML safe merging & --dry-run)', () => {
    it('supports --dry-run without writing and merges claude/cursor/antigravity JSON without clobbering existing servers', async () => {
      const tmp = await makeTmp();
      const home = path.join(tmp, 'home');
      const project = path.join(tmp, 'app');
      await mkdir(project, { recursive: true });
      await writeFile(
        path.join(project, '.mcp.json'),
        JSON.stringify(
          {
            customFlag: true,
            mcpServers: {
              github: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'] },
            },
          },
          null,
          2,
        ),
        'utf8',
      );

      // Dry run does not modify file
      const dry = await connectAgent({
        target: 'claude',
        cwd: project,
        homeDir: home,
        bridgeUrl: 'http://127.0.0.1:4173/',
        dryRun: true,
      });
      expect(dry.action).toBe('update');
      expect(dry.applied).toBe(false);
      expect(dry.entry).toEqual({
        command: 'npx',
        args: ['-y', '@axtape/core', 'mcp', '--bridge-url', 'http://127.0.0.1:4173'],
      });
      const beforeDisk = JSON.parse(await readFile(path.join(project, '.mcp.json'), 'utf8'));
      expect(beforeDisk.mcpServers.axtape).toBeUndefined();

      // Real apply preserves existing keys & servers
      const applied = await connectAgent({
        target: 'claude',
        cwd: project,
        homeDir: home,
        bridgeUrl: 'http://127.0.0.1:4173',
      });
      expect(applied.applied).toBe(true);
      const afterDisk = JSON.parse(await readFile(path.join(project, '.mcp.json'), 'utf8'));
      expect(afterDisk.customFlag).toBe(true);
      expect(afterDisk.mcpServers.github.command).toBe('npx');
      expect(afterDisk.mcpServers.axtape).toEqual({
        command: 'npx',
        args: ['-y', '@axtape/core', 'mcp', '--bridge-url', 'http://127.0.0.1:4173'],
      });

      // Second run is idempotent
      const second = await connectAgent({
        target: 'claude',
        cwd: project,
        homeDir: home,
        bridgeUrl: 'http://127.0.0.1:4173',
      });
      expect(second.action).toBe('unchanged');
      expect(second.applied).toBe(false);

      // Cursor & Antigravity create nested config dirs cleanly
      const cursor = await connectAgent({ target: 'cursor', cwd: project, homeDir: home });
      expect(cursor.action).toBe('create');
      expect(cursor.configPath).toBe(path.join(project, '.cursor', 'mcp.json'));
      expect(existsSync(cursor.configPath)).toBe(true);

      const agy = await connectAgent({ target: 'antigravity', cwd: project, homeDir: home });
      expect(agy.action).toBe('create');
      expect(agy.configPath).toBe(path.join(home, '.gemini', 'antigravity', 'mcp_config.json'));
      expect(existsSync(agy.configPath)).toBe(true);
    });

    it('merges Codex TOML [mcp_servers.axtape] while preserving comments and other tables', async () => {
      const tmp = await makeTmp();
      const home = path.join(tmp, 'home');
      const codexDir = path.join(home, '.codex');
      await mkdir(codexDir, { recursive: true });
      const tomlPath = path.join(codexDir, 'config.toml');

      const originalToml = [
        '# Codex user settings',
        'model = "gpt-5"',
        '',
        '[mcp_servers.other]',
        'command = "node"',
        'args = ["other.js"]',
        '',
        '[mcp_servers.axtape]',
        'command = "old"',
        'args = ["stale"]',
        '',
        '[profiles.fast]',
        'reasoning = "low"',
        '',
      ].join('\n');
      await writeFile(tomlPath, originalToml, 'utf8');

      const updated = await connectAgent({
        target: 'codex',
        cwd: tmp,
        homeDir: home,
        bridgeUrl: 'http://127.0.0.1:5174',
      });
      expect(updated.format).toBe('toml');
      expect(updated.action).toBe('update');
      const content = await readFile(tomlPath, 'utf8');
      expect(content).toContain('# Codex user settings');
      expect(content).toContain('[mcp_servers.other]');
      expect(content).toContain('[profiles.fast]');
      expect(content).toContain('command = "npx"');
      expect(content).toContain('args = ["-y", "@axtape/core", "mcp", "--bridge-url", "http://127.0.0.1:5174"]');
      expect(content).not.toContain('command = "old"');

      // Second run is unchanged
      const again = await connectAgent({
        target: 'codex',
        cwd: tmp,
        homeDir: home,
        bridgeUrl: 'http://127.0.0.1:5174',
      });
      expect(again.action).toBe('unchanged');
    });

    it('refuses invalid JSON configs and invalid --bridge-url values safely', async () => {
      const tmp = await makeTmp();
      await writeFile(path.join(tmp, '.mcp.json'), '{ broken json', 'utf8');
      await expect(connectAgent({ target: 'claude', cwd: tmp, homeDir: tmp })).rejects.toThrow(
        /not valid JSON/i,
      );
      await expect(
        connectAgent({ target: 'claude', cwd: tmp, homeDir: tmp, bridgeUrl: 'ftp://bad.host' }),
      ).rejects.toThrow(/Unsupported --bridge-url protocol/i);
    });
  });

  describe('2. axtape init (safe Vite config detection, patching & fallback)', () => {
    it('patches standard defineConfig({ plugins: [...] }) cleanly, respects --dry-run, and is idempotent', async () => {
      const tmp = await makeTmp();
      await writeFile(
        path.join(tmp, 'package.json'),
        JSON.stringify({ name: 'demo', devDependencies: { vite: '^6.0.0' } }),
        'utf8',
      );
      const vitePath = path.join(tmp, 'vite.config.ts');
      const original = [
        `import { defineConfig } from 'vite';`,
        `import react from '@vitejs/plugin-react';`,
        ``,
        `export default defineConfig({`,
        `  plugins: [react()],`,
        `});`,
        ``,
      ].join('\n');
      await writeFile(vitePath, original, 'utf8');

      const dry = await initViteProject({ cwd: tmp, dryRun: true });
      expect(dry.status).toBe('would_update');
      expect(dry.applied).toBe(false);
      expect(dry.hasViteDep).toBe(true);
      expect(dry.hasAxtapeDep).toBe(false);
      expect(await readFile(vitePath, 'utf8')).toBe(original);

      const applied = await initViteProject({ cwd: tmp, remote: true });
      expect(applied.status).toBe('updated');
      expect(applied.applied).toBe(true);
      const patched = await readFile(vitePath, 'utf8');
      expect(patched).toContain(`import { axtapeVitePlugin } from '@axtape/core/vite';`);
      expect(patched).toContain(`plugins: [react(), axtapeVitePlugin({ remote: true })]`);

      const second = await initViteProject({ cwd: tmp });
      expect(second.status).toBe('already_configured');
      expect(second.applied).toBe(false);
    });

    it('falls back to manual_required without corrupting dynamic plugins expressions and preserves comments/CRLF', async () => {
      const tmp = await makeTmp();
      const dynamicPath = path.join(tmp, 'vite.config.js');
      const dynamicCfg = `import { defineConfig } from 'vite';\r\nconst myPlugins = [];\r\n// plugins: [notReal()]\r\nexport default defineConfig({\r\n  plugins: myPlugins,\r\n});\r\n`;
      await writeFile(dynamicPath, dynamicCfg, 'utf8');

      const res = await initViteProject({ cwd: tmp });
      expect(res.status).toBe('manual_required');
      expect(res.applied).toBe(false);
      expect(await readFile(dynamicPath, 'utf8')).toBe(dynamicCfg);

      // Config with no plugins key & CRLF line endings
      const tmp2 = await makeTmp();
      const crlfPath = path.join(tmp2, 'vite.config.mjs');
      const crlfCfg = `import { defineConfig } from 'vite';\r\n// plugins: []\r\nexport default defineConfig({\r\n  server: { port: 3000 },\r\n});\r\n`;
      await writeFile(crlfPath, crlfCfg, 'utf8');

      const res2 = await initViteProject({ cwd: tmp2 });
      expect(res2.status).toBe('updated');
      const patched2 = await readFile(crlfPath, 'utf8');
      expect(patched2).toContain('\r\n');
      expect(patched2).toContain(`plugins: [axtapeVitePlugin()],`);
      expect(patched2).toContain(`server: { port: 3000 }`);
    });
  });

  describe('3. Hands-free axtape_wait_for_tape (long-poll, timeout, security, concurrency)', () => {
    it('ignores stale pre-wait tapes, resolves immediately on new tape_push, supports concurrent waiters & timeout', async () => {
      const bridge = new AxtapeBridge({ host: '127.0.0.1', port: 0 });
      const { baseUrl } = await bridge.listen(0, '127.0.0.1');
      const mcp = new AxtapeMcpHandler({ bridgeUrl: baseUrl });

      try {
        expect(AXTAPE_MCP_TOOLS.some(t => t.name === 'axtape_wait_for_tape')).toBe(true);

        // Connect a mock browser WS session and push a stale tape BEFORE waiting
        const ws = new WebSocket(`${baseUrl.replace('http:', 'ws:')}/__axtape/ws`);
        await new Promise<void>(resolve => ws.once('open', () => resolve()));
        ws.send(JSON.stringify({ type: 'tape_push', tape: { ...SAMPLE_TAPE, id: 'bt_stale_0' } }));
        await new Promise(r => setTimeout(r, 40));

        // Waiting with short timeout must NOT return stale tape; returns structured timeout payload
        const timeoutRes = await mcp.callTool('axtape_wait_for_tape', { timeoutMs: 150 });
        expect(timeoutRes.isError).toBe(false);
        const timeoutPayload = timeoutRes.payload as WaitForTapeResult;
        expect(timeoutPayload.timedOut).toBe(true);
        if (timeoutPayload.timedOut) {
          expect(timeoutPayload.activeSessions.length).toBe(1);
          expect(timeoutPayload.suggested_action).toContain('Send to Agent');
        }

        // Two concurrent waiters wake up immediately when a fresh tape_push arrives
        const wait1 = mcp.callTool('axtape_wait_for_tape', { timeoutMs: 5000 });
        const wait2 = mcp.callTool('axtape_wait_for_tape', { timeoutMs: 5000 });
        await new Promise(r => setTimeout(r, 50));

        ws.send(JSON.stringify({ type: 'tape_push', tape: { ...SAMPLE_TAPE, id: 'bt_fresh_42' } }));
        const [r1, r2] = await Promise.all([wait1, wait2]);

        expect(r1.isError).toBe(false);
        expect(r2.isError).toBe(false);
        const p1 = r1.payload as WaitForTapeResult;
        const p2 = r2.payload as WaitForTapeResult;
        expect(p1.timedOut).toBe(false);
        expect(p2.timedOut).toBe(false);
        if (!p1.timedOut && !p2.timedOut) {
          expect(p1.tape.id).toBe('bt_fresh_42');
          expect(p2.tape.id).toBe('bt_fresh_42');
          expect(p1.waitedMs).toBeLessThan(2000);
        }

        ws.close();
      } finally {
        await bridge.close();
      }
    });

    it('rejects non-loopback HTTP requests to /__axtape/tape/wait with 403 and cleans up aborted waiters', async () => {
      const bridge = new AxtapeBridge({ host: '127.0.0.1', port: 0, lan: true });
      let capturedStatus = 0;
      let capturedBody = '';
      const fakeReq = {
        url: '/__axtape/tape/wait?timeoutMs=500',
        method: 'GET',
        headers: {},
        socket: { remoteAddress: '192.168.1.99' },
      } as unknown as http.IncomingMessage;
      const fakeRes = {
        statusCode: 200,
        setHeader() {},
        end(body?: string) {
          capturedStatus = this.statusCode;
          capturedBody = String(body ?? '');
        },
      } as unknown as http.ServerResponse;

      await bridge.handleHttpRequest(fakeReq, fakeRes);
      expect(capturedStatus).toBe(403);
      expect(capturedBody).toContain('localhost only');

      // Abort signal cleans up immediately
      const ac = new AbortController();
      const waitPromise = bridge.waitForTape({ timeoutMs: 30_000, signal: ac.signal });
      ac.abort();
      const aborted = await waitPromise;
      expect(aborted.timedOut).toBe(true);
      await bridge.close();
    });
  });

  describe('4. HANGING_REQUEST detection in LiveObserver & prod recorder (<= 2.5 KB Brotli)', () => {
    it('emits redacted HANGING_REQUEST in LiveObserver and clears timers on fast settle / stop()', async () => {
      const recordedAnomalies: string[] = [];
      let resolveHang: ((res: Response) => void) | undefined;

      const fakeDoc = {
        addEventListener() {},
        removeEventListener() {},
        activeElement: null,
        documentElement: { scrollWidth: 390, clientWidth: 390 },
        querySelectorAll: () => [],
      } as unknown as Document;

      const fakeWin = {
        innerWidth: 390,
        innerHeight: 844,
        devicePixelRatio: 2,
        location: { href: 'http://127.0.0.1:5173/pay' },
        navigator: { userAgent: 'Chrome/132.0' },
        addEventListener() {},
        removeEventListener() {},
        fetch: (input: RequestInfo | URL) => {
          const url = String(input);
          if (url.includes('/fast')) {
            return Promise.resolve({ ok: true, status: 200 } as Response);
          }
          return new Promise<Response>(resolve => {
            resolveHang = resolve;
          });
        },
      } as unknown as Window;

      const observer = new LiveObserver({
        hangingRequestMs: 80,
        onAnomaly(list) {
          for (const a of list) {
            if (a.code === 'HANGING_REQUEST') recordedAnomalies.push(a.detail);
          }
        },
      });
      observer.start(fakeWin, fakeDoc);

      // Fast request should NOT trigger HANGING_REQUEST
      await fakeWin.fetch('http://127.0.0.1:5173/api/fast');

      // Hanging request with sensitive query token & email in path
      const hangPromise = fakeWin.fetch(
        'http://127.0.0.1:5173/api/users/alice@corp.io/checkout?token=sk_secret_999',
        {
          method: 'POST',
          headers: { Authorization: 'Bearer super_secret_jwt' },
          body: JSON.stringify({ card: '4532-1111-2222-3333' }),
        },
      );

      await new Promise(r => setTimeout(r, 140));
      const tape = observer.exportTape('hanging check', fakeWin, fakeDoc);
      const hanging = tape.anomalies.filter(a => a.code === 'HANGING_REQUEST');
      expect(hanging.length).toBe(1);
      expect(hanging[0]!.detail).toContain('POST');
      expect(hanging[0]!.detail).toContain('[REDACTED]');
      expect(hanging[0]!.detail).not.toContain('alice@corp.io');
      expect(hanging[0]!.detail).not.toContain('sk_secret_999');
      expect(hanging[0]!.detail).not.toContain('super_secret_jwt');
      expect(hanging[0]!.detail).not.toContain('4532');
      expect(recordedAnomalies.length).toBeGreaterThanOrEqual(1);

      resolveHang?.({ ok: true, status: 200 } as Response);
      await hangPromise;

      // Second hanging request cancelled by stop() must NOT emit after stop
      void fakeWin.fetch('http://127.0.0.1:5173/api/after-stop');
      observer.stop();
      await new Promise(r => setTimeout(r, 120));
      const afterStopTape = observer.exportTape(undefined, fakeWin, fakeDoc);
      expect(afterStopTape.anomalies.some(a => a.detail.includes('/api/after-stop'))).toBe(false);
    });

    it('emits redacted HANGING_REQUEST in prod createFlightRecorder while keeping Brotli <= 2.5 KB', async () => {
      const fakeDoc = {
        addEventListener() {},
        removeEventListener() {},
        activeElement: null,
        documentElement: { scrollWidth: 390 },
      } as unknown as Document;

      const fakeWin = {
        innerWidth: 390,
        innerHeight: 844,
        devicePixelRatio: 2,
        location: { href: 'https://shop.example.com/checkout?session=tok_abc' },
        navigator: { userAgent: 'Chrome/132.0' },
        addEventListener() {},
        removeEventListener() {},
        fetch: (input: RequestInfo | URL) => {
          if (String(input).includes('/ok')) return Promise.resolve({ ok: true, status: 200 } as Response);
          return new Promise<Response>(() => {});
        },
      } as unknown as Window;

      const recorder = createFlightRecorder({ hangingRequestMs: 70 });
      recorder.start(fakeWin, fakeDoc);

      await fakeWin.fetch('https://shop.example.com/api/ok');
      void fakeWin.fetch('https://shop.example.com/api/charge/bob@corp.io?api_key=secret_xyz', {
        method: 'POST',
        headers: { Authorization: 'Bearer top_secret' },
        body: 'secret-payload',
      });

      await new Promise(r => setTimeout(r, 120));
      const tape = recorder.exportTape('prod hang', fakeWin, fakeDoc);
      recorder.stop();

      const hanging = tape.anomalies.filter(a => a.code === 'HANGING_REQUEST');
      expect(hanging.length).toBe(1);
      expect(hanging[0]!.detail).toContain('POST');
      expect(hanging[0]!.detail).toContain('[REDACTED]');
      expect(hanging[0]!.detail).not.toContain('bob@corp.io');
      expect(hanging[0]!.detail).not.toContain('secret_xyz');
      expect(hanging[0]!.detail).not.toContain('top_secret');
      expect(hanging[0]!.detail).not.toContain('secret-payload');

      // Strict <= 2.5 KB Brotli budget check
      const minPath = path.resolve(process.cwd(), 'dist/recorder/recorder.min.js');
      const code = await readFile(minPath, 'utf8');
      const brotli = brotliCompressSync(Buffer.from(code, 'utf8'), {
        params: { [constants.BROTLI_PARAM_QUALITY]: 11 },
      });
      expect(brotli.byteLength).toBeLessThanOrEqual(2560);
    });
  });

  describe('5. CLI --json across subcommands & self-discovery assets (llms.txt, skills/axtape/SKILL.md)', () => {
    it('outputs valid JSON for help, connect, init, and structured CLI errors', async () => {
      const tmp = await makeTmp();

      const helpOut = await execFileAsync(process.execPath, [CLI_PATH, 'help', '--json']);
      const helpJson = JSON.parse(helpOut.stdout);
      expect(helpJson.package).toBe('@axtape/core');
      expect(helpJson.commands.map((c: { name: string }) => c.name)).toEqual(
        expect.arrayContaining(['connect', 'init', 'mcp', 'repro', 'help']),
      );

      const connectOut = await execFileAsync(process.execPath, [
        CLI_PATH,
        'connect',
        'claude',
        '--dry-run',
        '--cwd',
        tmp,
        '--json',
      ]);
      const connectJson = JSON.parse(connectOut.stdout);
      expect(connectJson.ok).toBe(true);
      expect(connectJson.dryRun).toBe(true);
      expect(connectJson.target).toBe('claude');

      const initOut = await execFileAsync(process.execPath, [
        CLI_PATH,
        'init',
        '--dry-run',
        '--cwd',
        tmp,
        '--json',
      ]);
      const initJson = JSON.parse(initOut.stdout);
      expect(initJson.ok).toBe(true);
      expect(initJson.status).toBe('no_vite_config');

      // Unknown subcommand with --json returns structured JSON error & non-zero exit
      let failedStdout = '';
      let exitCode = 0;
      try {
        await execFileAsync(process.execPath, [CLI_PATH, 'unknown-cmd', '--json']);
      } catch (err) {
        const e = err as { stdout?: string; code?: number };
        failedStdout = e.stdout ?? '';
        exitCode = e.code ?? 1;
      }
      expect(exitCode).toBe(1);
      const errJson = JSON.parse(failedStdout);
      expect(errJson.ok).toBe(false);
      expect(errJson.error.code).toBe('UNKNOWN_COMMAND');
    });

    it('ships llms.txt and skills/axtape/SKILL.md with accurate v0.2 contracts', async () => {
      const llms = await readFile(path.resolve(process.cwd(), 'llms.txt'), 'utf8');
      const skill = await readFile(path.resolve(process.cwd(), 'skills/axtape/SKILL.md'), 'utf8');

      expect(llms).toContain('axtape_wait_for_tape');
      expect(llms).toContain('HANGING_REQUEST');
      expect(llms).toContain('npx @axtape/core connect');
      expect(llms).toContain('npx @axtape/core init');

      expect(skill).toContain('name: axtape');
      expect(skill).toContain('axtape_wait_for_tape');
      expect(skill).toContain('HANGING_REQUEST');
      expect(skill).toContain('--json');
    });
  });

  describe('6. Review Remediation Regressions (Critical #1/#2 & Warnings #3-#7)', () => {
    it('safely handles defineConfig(({ mode }) => ({ ... })) and returns manual_required for block-body factories', async () => {
      // Arrow expression returning object literal: must patch plugins inside body, NOT destructured params
      const tmpArrow = await makeTmp();
      const arrowPath = path.join(tmpArrow, 'vite.config.ts');
      await writeFile(
        arrowPath,
        [
          `import { defineConfig } from 'vite';`,
          `import react from '@vitejs/plugin-react';`,
          `export default defineConfig(({ mode }) => ({`,
          `  plugins: [`,
          `    react() // inline comment without trailing comma`,
          `  ],`,
          `  define: { __MODE__: JSON.stringify(mode) },`,
          `}));`,
          ``,
        ].join('\n'),
        'utf8',
      );
      const arrowRes = await initViteProject({ cwd: tmpArrow });
      expect(arrowRes.status).toBe('updated');
      const patchedArrow = await readFile(arrowPath, 'utf8');
      expect(patchedArrow).not.toContain('({ plugins: [axtapeVitePlugin()], mode })');
      expect(patchedArrow).toContain('react(), // inline comment without trailing comma');
      // Verify syntactically valid TypeScript via esbuild
      await expect(esbuildTransform(patchedArrow, { loader: 'ts', format: 'esm' })).resolves.toBeTruthy();

      // Block-body arrow factory: must NOT touch destructured params, returns manual_required
      const tmpBlock = await makeTmp();
      const blockPath = path.join(tmpBlock, 'vite.config.ts');
      const blockSrc = [
        `import { defineConfig } from 'vite';`,
        `export default defineConfig(({ command, mode }) => {`,
        `  return { plugins: [] };`,
        `});`,
        ``,
      ].join('\n');
      await writeFile(blockPath, blockSrc, 'utf8');
      const blockRes = await initViteProject({ cwd: tmpBlock });
      expect(blockRes.status).toBe('manual_required');
      expect(await readFile(blockPath, 'utf8')).toBe(blockSrc);

      // Comments-only plugins array + commented-out axtapeVitePlugin + dynamic import() in body
      const tmpComments = await makeTmp();
      const commentsPath = path.join(tmpComments, 'vite.config.ts');
      await writeFile(
        commentsPath,
        [
          `import { defineConfig } from 'vite';`,
          `// axtapeVitePlugin() commented out`,
          `async function helper() {`,
          `  await import('node:fs');`,
          `}`,
          `export default defineConfig({`,
          `  plugins: [ /* placeholder */ ],`,
          `});`,
          ``,
        ].join('\n'),
        'utf8',
      );
      const commentsRes = await initViteProject({ cwd: tmpComments });
      expect(commentsRes.status).toBe('updated');
      const patchedComments = await readFile(commentsPath, 'utf8');
      expect(patchedComments).not.toContain('/* placeholder */,');
      // Static import inserted at top after defineConfig import, NOT inside helper()
      const importIdx = patchedComments.indexOf(`import { axtapeVitePlugin }`);
      const helperIdx = patchedComments.indexOf(`async function helper`);
      expect(importIdx).toBeGreaterThan(0);
      expect(importIdx).toBeLessThan(helperIdx);
      await expect(esbuildTransform(patchedComments, { loader: 'ts', format: 'esm' })).resolves.toBeTruthy();
    });

    it('preserves TOML [[array_of_tables]] after [mcp_servers.axtape] and normalizes quoted headers', async () => {
      const tmp = await makeTmp();
      const home = path.join(tmp, 'home');
      const codexDir = path.join(home, '.codex');
      await mkdir(codexDir, { recursive: true });
      const tomlPath = path.join(codexDir, 'config.toml');

      const toml = [
        `model = "gpt-5"`,
        ``,
        `[mcp_servers."axtape"]`,
        `command = "old"`,
        `args = ["stale"]`,
        ``,
        `[[projects]]`,
        `path = "/workspace/app"`,
        `trust = "trusted"`,
        ``,
        `[[projects]]`,
        `path = "/workspace/other"`,
        ``,
      ].join('\n');
      await writeFile(tomlPath, toml, 'utf8');

      const res = await connectAgent({ target: 'codex', cwd: tmp, homeDir: home });
      expect(res.action).toBe('update');
      const updated = await readFile(tomlPath, 'utf8');
      expect(updated).toContain('[[projects]]');
      expect(updated).toContain('path = "/workspace/app"');
      expect(updated).toContain('path = "/workspace/other"');
      expect(updated).not.toContain('command = "old"');
      expect(updated.match(/\[mcp_servers\.(?:"axtape"|axtape)\]/g)?.length).toBe(1);
    });

    it('wakes pinned-sessionId waitForTape immediately when that WebSocket session closes', async () => {
      const bridge = new AxtapeBridge({ host: '127.0.0.1', port: 0 });
      const { baseUrl } = await bridge.listen(0, '127.0.0.1');
      try {
        const ws = new WebSocket(`${baseUrl.replace('http:', 'ws:')}/__axtape/ws`);
        await new Promise<void>(resolve => ws.once('open', () => resolve()));
        const [session] = bridge.listSessions();
        expect(session).toBeTruthy();

        const waitPromise = bridge.waitForTape({ sessionId: session!.sessionId, timeoutMs: 30_000 });
        await new Promise(r => setTimeout(r, 30));
        ws.close();

        const result = await waitPromise;
        expect(result.timedOut).toBe(true);
        expect(result.waitedMs).toBeLessThan(2000);
        if (result.timedOut) {
          expect(result.suggested_action).toContain('disconnected');
        }
      } finally {
        await bridge.close();
      }
    });

    it('enforces strict CLI flag parsing (--flag=value, flag order, missing value, conflicting scopes)', async () => {
      const tmp = await makeTmp();

      // Flags before positional arg + --bridge-url=value syntax
      const okOut = await execFileAsync(process.execPath, [
        CLI_PATH,
        'connect',
        '--json',
        '--dry-run',
        '--bridge-url=http://127.0.0.1:4321',
        `--cwd=${tmp}`,
        'claude',
      ]);
      const okJson = JSON.parse(okOut.stdout);
      expect(okJson.ok).toBe(true);
      expect(okJson.bridgeUrl).toBe('http://127.0.0.1:4321');

      // Missing value for --config before --json must fail cleanly (never silently write default file)
      let missingStdout = '';
      try {
        await execFileAsync(process.execPath, [CLI_PATH, 'connect', 'claude', '--config', '--json']);
      } catch (err) {
        missingStdout = (err as { stdout?: string }).stdout ?? '';
      }
      const missingJson = JSON.parse(missingStdout);
      expect(missingJson.ok).toBe(false);
      expect(missingJson.error.code).toBe('INVALID_INPUT');
      expect(existsSync(path.join(tmp, '.mcp.json'))).toBe(false);

      // Conflicting --global and --project fails cleanly
      await expect(
        connectAgent({ target: 'claude', cwd: tmp, homeDir: tmp, global: true, project: true }),
      ).rejects.toThrow(/both --global and --project/i);
    });
  });
});

