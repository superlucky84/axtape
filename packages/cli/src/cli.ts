#!/usr/bin/env node
import readline from 'node:readline';
import { BugtapeMcpHandler, type JsonRpcRequest } from '@bugtape/mcp';
import { replayTape } from '@bugtape/repro';

const [, , subcommand, ...rest] = process.argv;

function getFlag(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : undefined;
}

function printHelp(): void {
  console.log(`bugtape — Live Browser/WebView Pair-Debugger & 2KB Flight Recorder CLI

Commands:
  bugtape mcp [--bridge-url http://127.0.0.1:5173]
      Start the stdio MCP server for Claude Code, Codex CLI, or Antigravity.

  bugtape repro <tape.json> [--url http://127.0.0.1:5173] [--screenshot out.png] [--export-test tests/repro.spec.ts]
      Deterministically replay a bugtape@1 flight tape in Playwright and optionally export a standalone test.
`);
}

if (!subcommand || subcommand === '-h' || subcommand === '--help' || subcommand === 'help') {
  printHelp();
  process.exit(0);
}

if (subcommand === 'mcp') {
  const bridgeUrl = getFlag(rest, '--bridge-url') ?? process.env.BUGTAPE_BRIDGE_URL;
  const handler = new BugtapeMcpHandler({ bridgeUrl });
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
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
          `${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`,
        );
        return;
      }
      const resp = await handler.handleJsonRpc(req);
      if (resp) process.stdout.write(`${JSON.stringify(resp)}\n`);
    });
  });
} else if (subcommand === 'repro') {
  const tapePath = rest[0];
  if (!tapePath || tapePath.startsWith('-')) {
    console.error('Usage: bugtape repro <tape.json> [--url ...] [--screenshot ...] [--export-test ...]');
    process.exit(1);
  }
  const result = await replayTape(tapePath, {
    url: getFlag(rest, '--url'),
    screenshotPath: getFlag(rest, '--screenshot'),
    exportTestPath: getFlag(rest, '--export-test'),
  });
  console.log(JSON.stringify(result, null, 2));
  if (result.status === 'DIVERGED') process.exit(2);
} else {
  console.error(`Unknown subcommand: "${subcommand}"`);
  printHelp();
  process.exit(1);
}
