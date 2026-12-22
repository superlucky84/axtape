#!/usr/bin/env node
import readline from 'node:readline';
import { resolveMcpBridge } from '../bridge/index.js';
import { AxtapeMcpHandler, type JsonRpcRequest } from './index.js';

function parseMcpCliArgs(argv: string[]): { bridgeUrl?: string; autoBridge: boolean } {
  let bridgeUrl: string | undefined;
  let autoBridge = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--auto-bridge') {
      autoBridge = true;
      continue;
    }
    if (arg === '--bridge-url') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('Flag "--bridge-url" requires a URL value.');
      }
      bridgeUrl = next;
      i++;
      continue;
    }
    if (arg.startsWith('--bridge-url=')) {
      const val = arg.slice('--bridge-url='.length);
      if (!val) throw new Error('Flag "--bridge-url" requires a non-empty URL value.');
      bridgeUrl = val;
      continue;
    }
    if (arg.startsWith('-')) {
      throw new Error(`Unknown flag "${arg}".`);
    }
  }
  return { bridgeUrl, autoBridge };
}

let parsedArgs: { bridgeUrl?: string; autoBridge: boolean };
try {
  parsedArgs = parseMcpCliArgs(process.argv.slice(2));
} catch (err) {
  console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}

const explicitBridgeUrl = parsedArgs.bridgeUrl ?? process.env.AXTAPE_BRIDGE_URL;
const autoBridge = parsedArgs.autoBridge;

let resolvedBridge: Awaited<ReturnType<typeof resolveMcpBridge>>;
try {
  resolvedBridge = await resolveMcpBridge({ explicitBridgeUrl, autoBridge });
} catch (err) {
  console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}

const handler = new AxtapeMcpHandler({ bridgeUrl: resolvedBridge.bridgeUrl });
const shutdownController = new AbortController();

let closing = false;
const cleanupBridge = async () => {
  if (closing) return;
  closing = true;
  shutdownController.abort();
  await resolvedBridge.close().catch(() => {});
};

process.on('SIGINT', () => {
  void cleanupBridge().then(() => process.exit(0));
});
process.on('SIGTERM', () => {
  void cleanupBridge().then(() => process.exit(0));
});

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

// Serialize non-long-poll JSON-RPC lines while keeping ping & wait_for_tape non-blocking.
let queue = Promise.resolve();

const dispatch = async (req: JsonRpcRequest) => {
  try {
    const resp = await handler.handleJsonRpc(req, shutdownController.signal);
    if (resp && !shutdownController.signal.aborted) {
      process.stdout.write(`${JSON.stringify(resp)}\n`);
    }
  } catch (err) {
    if (!shutdownController.signal.aborted) {
      process.stdout.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: req.id ?? null,
          error: { code: -32603, message: String(err) },
        })}\n`,
      );
    }
  }
};

rl.on('line', line => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req: JsonRpcRequest;
  try {
    req = JSON.parse(trimmed) as JsonRpcRequest;
  } catch {
    process.stdout.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      })}\n`,
    );
    return;
  }
  const isLongPollOrHeartbeat =
    req.method === 'ping' ||
    (req.method === 'tools/call' && req.params?.name === 'axtape_wait_for_tape');
  if (isLongPollOrHeartbeat) {
    void dispatch(req);
  } else {
    queue = queue.then(() => dispatch(req));
  }
});

rl.on('close', () => {
  void cleanupBridge();
});
