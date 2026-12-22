import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_BRIDGE_PORT,
  buildAutoAttachScripts,
  buildLoopbackBridgeUrls,
  computeReconnectDelayMs,
  deriveContentScriptIds,
  normalizeAttachableOrigin,
  reconcileAutoAttachOrigins,
  toChromeMatchPattern,
  validateLoopbackBridgePort,
} from '../../extension/src/auto-attach.js';

const execFileAsync = promisify(execFile);
const CLI_PATH = path.resolve(process.cwd(), 'dist/cli/cli.js');
const EXT_DIST_DIR = path.resolve(process.cwd(), 'dist/extension');

describe('Phase 12: MV3 Chrome Extension auto-attach helpers & dist/extension build manifest', () => {
  it('normalizes attachable http/https origins and rejects internal or unsupported schemes', () => {
    expect(normalizeAttachableOrigin('https://local-www.example.com/mynews?cache=N')).toBe(
      'https://local-www.example.com',
    );
    expect(normalizeAttachableOrigin('http://localhost:5173/checkout#top')).toBe(
      'http://localhost:5173',
    );
    expect(normalizeAttachableOrigin('http://127.0.0.1:8080/')).toBe('http://127.0.0.1:8080');

    expect(normalizeAttachableOrigin('chrome://extensions')).toBeNull();
    expect(normalizeAttachableOrigin('chrome-extension://abcdefghijklmnopabcdefghijklmnop/popup.html')).toBeNull();
    expect(normalizeAttachableOrigin('file:///Users/test/index.html')).toBeNull();
    expect(normalizeAttachableOrigin('about:blank')).toBeNull();
    expect(normalizeAttachableOrigin('javascript:alert(1)')).toBeNull();
    expect(normalizeAttachableOrigin('not-a-url')).toBeNull();
    expect(normalizeAttachableOrigin('')).toBeNull();
  });

  it('produces valid port-free Chrome match patterns, stable script IDs, and document_start descriptors', () => {
    expect(toChromeMatchPattern('https://local-www.example.com/path')).toBe(
      'https://local-www.example.com/*',
    );
    expect(toChromeMatchPattern('http://localhost:5173/app')).toBe('http://localhost/*');
    expect(toChromeMatchPattern('http://127.0.0.1:4848')).toBe('http://127.0.0.1/*');
    expect(() => toChromeMatchPattern('chrome://settings')).toThrow(/Unsupported origin/i);

    const ids1 = deriveContentScriptIds('http://localhost:5173');
    const ids2 = deriveContentScriptIds('http://localhost:8082');
    expect(ids1).toEqual(ids2); // same Chrome match pattern (http://localhost/*) -> stable IDs
    expect(ids1.relayId).toMatch(/^axtape-relay-[a-f0-9]{16}$/);
    expect(ids1.mainId).toMatch(/^axtape-main-[a-f0-9]{16}$/);

    const scripts = buildAutoAttachScripts('https://stg-www.example.com');
    expect(scripts).toHaveLength(2);
    expect(scripts[0]).toEqual({
      id: deriveContentScriptIds('https://stg-www.example.com').relayId,
      matches: ['https://stg-www.example.com/*'],
      js: ['content-relay.js'],
      runAt: 'document_start',
      world: 'ISOLATED',
      persistAcrossSessions: true,
    });
    expect(scripts[1]).toEqual({
      id: deriveContentScriptIds('https://stg-www.example.com').mainId,
      matches: ['https://stg-www.example.com/*'],
      js: ['main-bootstrap.js', 'client-bundle.js'],
      runAt: 'document_start',
      world: 'MAIN',
      persistAcrossSessions: true,
    });
  });

  it('reconciles permission revocations accurately and computes scriptIdsToRemove', () => {
    const stored = [
      'https://local-www.example.com',
      'http://localhost:5173',
      'https://revoked.example.com',
      'chrome://invalid',
    ];
    const granted = ['https://local-www.example.com/*', 'http://localhost/*'];
    const result = reconcileAutoAttachOrigins(stored, granted);

    expect(result.activeOrigins).toEqual([
      'https://local-www.example.com',
      'http://localhost:5173',
    ]);
    expect(result.revokedOrigins).toEqual(['https://revoked.example.com']);
    const revokedIds = deriveContentScriptIds('https://revoked.example.com');
    expect(result.scriptIdsToRemove).toEqual([revokedIds.relayId, revokedIds.mainId]);

    // Wildcard scheme permission covers matching origins
    const wildcard = reconcileAutoAttachOrigins(['https://any.example.com'], ['https://*/*']);
    expect(wildcard.activeOrigins).toEqual(['https://any.example.com']);
    expect(wildcard.revokedOrigins).toEqual([]);
  });

  it('enforces loopback-only bridge URLs, validates ports, and bounds reconnect backoff', () => {
    expect(validateLoopbackBridgePort(undefined)).toBe(DEFAULT_BRIDGE_PORT);
    expect(validateLoopbackBridgePort('4848')).toBe(4848);
    expect(validateLoopbackBridgePort(5173)).toBe(5173);
    expect(() => validateLoopbackBridgePort(0)).toThrow(/Invalid bridge port/i);
    expect(() => validateLoopbackBridgePort(70000)).toThrow(/Invalid bridge port/i);
    expect(() => validateLoopbackBridgePort('abc')).toThrow(/Invalid bridge port/i);
    expect(() => validateLoopbackBridgePort(4848.5)).toThrow(/Invalid bridge port/i);

    const urls = buildLoopbackBridgeUrls(4848);
    expect(urls.baseUrl).toBe('http://127.0.0.1:4848');
    expect(urls.healthUrl).toBe('http://127.0.0.1:4848/__axtape/health');
    expect(urls.wsUrl).toBe('ws://127.0.0.1:4848/__axtape/ws');

    expect(computeReconnectDelayMs(0)).toBe(1000);
    expect(computeReconnectDelayMs(1)).toBe(2000);
    expect(computeReconnectDelayMs(2)).toBe(4000);
    expect(computeReconnectDelayMs(3)).toBe(8000);
    expect(computeReconnectDelayMs(4)).toBe(15_000);
    expect(computeReconnectDelayMs(10)).toBe(15_000);
  });

  it('builds a valid, minimal-permission MV3 extension into dist/extension/ and matches axtape extension-path', async () => {
    const expectedFiles = [
      'manifest.json',
      'background.js',
      'content-relay.js',
      'main-bootstrap.js',
      'client-bundle.js',
      'popup.html',
      'popup.js',
      'popup.css',
    ];
    for (const file of expectedFiles) {
      expect(existsSync(path.join(EXT_DIST_DIR, file)), `missing dist/extension/${file}`).toBe(true);
    }

    const pkg = JSON.parse(
      await readFile(path.resolve(process.cwd(), 'package.json'), 'utf8'),
    ) as { version: string };
    const manifest = JSON.parse(
      await readFile(path.join(EXT_DIST_DIR, 'manifest.json'), 'utf8'),
    ) as {
      manifest_version: number;
      version: string;
      permissions: string[];
      optional_host_permissions: string[];
      host_permissions?: string[];
      background: { service_worker: string; type?: string };
      action: { default_popup: string };
    };

    expect(manifest.manifest_version).toBe(3);
    expect(manifest.version).toBe(pkg.version.split('-')[0]);
    expect(manifest.permissions).toEqual(['activeTab', 'scripting', 'storage']);
    expect(manifest.host_permissions).toBeUndefined();
    expect(manifest.optional_host_permissions).toEqual(['http://*/*', 'https://*/*']);
    expect(manifest.background.service_worker).toBe('background.js');
    expect(manifest.action.default_popup).toBe('popup.html');

    // Verify axtape extension-path --json reports exists: true
    const out = await execFileAsync(process.execPath, [CLI_PATH, 'extension-path', '--json']);
    const parsed = JSON.parse(out.stdout) as { ok: boolean; path: string; exists: boolean };
    expect(parsed.ok).toBe(true);
    expect(parsed.path).toBe(EXT_DIST_DIR);
    expect(parsed.exists).toBe(true);
  });
});
