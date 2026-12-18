#!/usr/bin/env node
import readline from 'node:readline';
import { BugtapeMcpHandler, type JsonRpcRequest } from './index.js';

const urlArgIndex = process.argv.indexOf('--bridge-url');
const bridgeUrl =
  urlArgIndex >= 0 && process.argv[urlArgIndex + 1]
    ? process.argv[urlArgIndex + 1]
    : process.env.BUGTAPE_BRIDGE_URL;

const handler = new BugtapeMcpHandler({ bridgeUrl });

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

// Serialize pipelined JSON-RPC lines so responses preserve order and never interleave.
let queue = Promise.resolve();

rl.on('line', line => {
  queue = queue.then(async () => {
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
    try {
      const resp = await handler.handleJsonRpc(req);
      if (resp) {
        process.stdout.write(`${JSON.stringify(resp)}\n`);
      }
    } catch (err) {
      process.stdout.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: req.id ?? null,
          error: { code: -32603, message: String(err) },
        })}\n`,
      );
    }
  });
});
