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

rl.on('line', async line => {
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
  const resp = await handler.handleJsonRpc(req);
  if (resp) {
    process.stdout.write(`${JSON.stringify(resp)}\n`);
  }
});
