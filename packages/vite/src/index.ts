import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { Plugin } from 'vite';
import { BugtapeBridge } from '@bugtape/bridge';

export interface BugtapeVitePluginOptions {
  /** Show the floating Shadow DOM <bugtape-pill> in dev mode (default: true). */
  showPill?: boolean;
  /** Directory where bugtape_save_tape writes tapes (default: .bugtape/tapes). */
  tapesDir?: string;
  /** RPC timeout in ms (default: 5000). */
  rpcTimeoutMs?: number;
}

const CLIENT_SCRIPT_PATH = '/__bugtape/client.js';

function loadClientBundle(): string {
  const require = createRequire(import.meta.url);
  const corePkgPath = require.resolve('@bugtape/core/package.json');
  const bundlePath = path.join(path.dirname(corePkgPath), 'dist', 'client-bundle.js');
  return readFileSync(bundlePath, 'utf8');
}

/**
 * Dev-only Vite plugin (`apply: 'serve'`) that mounts the bugtape WebSocket/HTTP bridge
 * onto Vite's dev server and injects the browser Live Observer runtime.
 * Guaranteed 0 B emitted in production `vite build`.
 */
export function bugtapeVitePlugin(options: BugtapeVitePluginOptions = {}): Plugin {
  let bridge: BugtapeBridge | null = null;
  let cachedClientBundle: string | null = null;

  return {
    name: 'bugtape:dev-bridge',
    apply: 'serve',

    configureServer(server) {
      bridge = new BugtapeBridge({
        tapesDir: options.tapesDir,
        rpcTimeoutMs: options.rpcTimeoutMs,
      });

      if (server.httpServer && 'on' in server.httpServer) {
        bridge.attachToServer(server.httpServer as import('node:http').Server);
      }

      server.middlewares.use((req, res, next) => {
        const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
        if (reqUrl.pathname === CLIENT_SCRIPT_PATH) {
          if (!cachedClientBundle) {
            cachedClientBundle = loadClientBundle();
          }
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
          res.setHeader('Cache-Control', 'no-store');
          res.end(cachedClientBundle);
          return;
        }

        if (reqUrl.pathname.startsWith('/__bugtape/') && bridge) {
          void bridge.handleHttpRequest(req, res).then(handled => {
            if (!handled) next();
          });
          return;
        }

        next();
      });

      server.httpServer?.once('close', () => {
        void bridge?.close();
      });
    },

    transformIndexHtml() {
      const configScript = `window.__BUGTAPE_CONFIG__ = ${JSON.stringify({
        showPill: options.showPill !== false,
      })};`;
      return [
        {
          tag: 'script',
          children: configScript,
          injectTo: 'head-prepend',
        },
        {
          tag: 'script',
          attrs: { src: CLIENT_SCRIPT_PATH, defer: true },
          injectTo: 'head',
        },
      ];
    },
  };
}

export default bugtapeVitePlugin;
