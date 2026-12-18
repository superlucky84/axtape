import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { Plugin } from 'vite';
import { BugtapeBridge } from '@bugtape/bridge';

export interface BugtapeVitePluginOptions {
  /** Show the floating Shadow DOM <bugtape-pill> in dev mode (default: true). */
  showPill?: boolean;
  /** Enable LAN QR pairing for zero-USB mobile / iOS WebView live pairing (default: false). */
  remote?: boolean;
  /** Optional explicit LAN host/IP for QR code URL. */
  lanHost?: string;
  /** Pairing token TTL in ms (default: 15 minutes). */
  pairingTtlMs?: number;
  /** Require ephemeral pairing token even on localhost (for strict testing). */
  requireTokenAlways?: boolean;
  /** Print terminal QR code on server start when remote: true (default: true). */
  printQr?: boolean;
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

    config(userConfig) {
      if (options.remote && userConfig.server?.host === undefined) {
        return { server: { host: true } };
      }
      return undefined;
    },

    configureServer(server) {
      bridge = new BugtapeBridge({
        lan: Boolean(options.remote),
        lanHost: options.lanHost,
        pairingTtlMs: options.pairingTtlMs,
        requireTokenAlways: options.requireTokenAlways,
        tapesDir: options.tapesDir,
        rpcTimeoutMs: options.rpcTimeoutMs,
      });

      if (server.httpServer && 'on' in server.httpServer) {
        const httpServer = server.httpServer as import('node:http').Server;
        bridge.attachToServer(httpServer);

        if (options.remote && options.printQr !== false) {
          httpServer.once('listening', () => {
            const addr = httpServer.address();
            const port = addr && typeof addr === 'object' ? addr.port : 5173;
            void bridge?.issuePairing({ port }).then(info => {
              server.config.logger.info(
                `\n[bugtape] Mobile / iOS WebView QR Pairing (expires ${info.expiresAt}):\n${info.url}\n${info.qrAscii}`,
              );
            });
          });
        }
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
